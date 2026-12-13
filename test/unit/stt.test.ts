/**
 * Speech to text beyond the shared scenarios: the core's bookkeeping, the heartbeat against
 * real sockets, file inputs, the start message and closing.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { Bakbak, BakbakError, type STTEvent } from '../../src/index';
import { StreamCore } from '../../src/stt/core';
import { audioName, contentTypeFor, encodeForm, readFile } from '../../src/stt/multipart';

const START = { model: 'k1', audio_format: 'pcm_s16le', sample_rate: 16000, num_channels: 1 };
const FINISHED = JSON.stringify({
  tokens: [],
  final_audio_proc_ms: 0,
  total_audio_proc_ms: 0,
  finished: true,
});

function core(options: { heartbeatInterval?: number; maxRetries?: number; clock?: () => number } = {}) {
  return new StreamCore<object>(START, {
    maxRetries: options.maxRetries ?? 2,
    heartbeatInterval: options.heartbeatInterval,
    clock: options.clock,
  });
}

function bytesOf(items: Array<string | Uint8Array>): number[] {
  return items.filter((x): x is Uint8Array => typeof x !== 'string').map((x) => x.length);
}

describe('stt core', () => {
  it('caps the replay at whole frames', () => {
    const c = core();
    const limit = 30 * 32000;
    c.addAudio(new Uint8Array(limit + 3).fill(1));
    const conn = c.opened({});
    const sent = bytesOf(c.takeOutgoing(conn)).reduce((a, b) => a + b, 0);
    expect(sent).toBeLessThanOrEqual(limit);
    expect(conn.base % 2).toBe(0);
    expect(conn.base + sent).toBe(limit + 3);
  });

  it('keeps exactly the bytes from the final point, through many pushes and drops', () => {
    const c = core();
    let conn = c.opened({});
    c.takeOutgoing(conn);
    let position = 0;
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let round = 0; round < 300; round++) {
      const n = 2 * (1 + rand(4000));
      const chunk = new Uint8Array(n);
      for (let i = 0; i < n; i++) chunk[i] = (position + i) % 251;
      c.addAudio(chunk);
      position += n;
      c.takeOutgoing(conn);
      if (rand(3) === 0) {
        const finalMs = Math.floor(((position - conn.base) / 32) * (rand(100) / 100));
        c.onText(conn, JSON.stringify({ tokens: [], final_audio_proc_ms: finalMs }));
      }
      if (rand(25) === 0) {
        c.onClose(conn, 1006, '');
        conn = c.opened({});
        const items = c.takeOutgoing(conn).filter((x): x is Uint8Array => typeof x !== 'string');
        let at = conn.base;
        for (const item of items) {
          for (let i = 0; i < item.length; i++) {
            if (item[i] !== (at + i) % 251) throw new Error(`byte ${at + i} is wrong after round ${round}`);
          }
          expect(item.length).toBeLessThanOrEqual(32000);
          at += item.length;
        }
        expect(at).toBe(position);
      }
    }
  });

  it('reads the frame size from the start message', () => {
    const c = new StreamCore(
      { ...START, audio_format: 'pcm_f32le', sample_rate: 8000, num_channels: 2 },
      { maxRetries: 2, heartbeatInterval: undefined },
    );
    expect(c.frame).toBe(8);
    expect(c.maxMessage).toBe(64000);
  });

  it('offsets times on a new connection by the final point', () => {
    const c = core();
    const conn = c.opened({});
    c.addAudio(new Uint8Array(32000));
    expect(bytesOf(c.takeOutgoing(conn))).toEqual([32000]);
    c.onText(conn, JSON.stringify({ tokens: [], final_audio_proc_ms: 250 }));
    expect(c.onClose(conn, 1006, '')).toEqual({ action: 'reconnect', delay: 0 });
    const conn2 = c.opened({});
    expect(conn2.base).toBe(8000);
    expect(bytesOf(c.takeOutgoing(conn2))).toEqual([24000]);
    c.onText(
      conn2,
      JSON.stringify({
        tokens: [{ text: 'a', start_ms: 10, end_ms: 20, is_final: true }],
        final_audio_proc_ms: 30,
      }),
    );
    expect(c.popEvent()).toMatchObject({ type: 'transcript', tokens: [] });
    expect(c.popEvent()).toMatchObject({
      type: 'transcript',
      tokens: [{ text: 'a', start_ms: 260, end_ms: 270, is_final: true }],
      final: 'a',
      finalAudioMs: 280,
    });
  });

  it('pings when quiet and declares a silent peer dead', () => {
    let t = 0;
    const c = core({ heartbeatInterval: 5000, clock: () => t });
    const conn = c.opened({});
    c.takeOutgoing(conn);
    expect(c.heartbeat(conn)).toBe(5000);
    t = 5000;
    expect(c.heartbeat(conn)).toBe(5000);
    expect(c.takeOutgoing(conn)).toEqual(['{"type":"ping","id":1}']);
    t = 6000;
    expect(c.heartbeat(conn)).toBe(9000);
    t = 15000;
    expect(c.heartbeat(conn)).toBeUndefined();
    expect(conn.dead).toBe(true);
    expect(c.onClose(conn, 1006, '').action).toBe('reconnect');
  });

  it('takes any message as the answer, and never makes a pong an event', () => {
    let t = 0;
    const c = core({ heartbeatInterval: 5000, clock: () => t });
    const conn = c.opened({});
    c.takeOutgoing(conn);
    t = 5000;
    c.heartbeat(conn);
    c.takeOutgoing(conn);
    t = 6000;
    c.onText(conn, '{"type":"pong","id":1}');
    expect(conn.pingOutAt).toBeUndefined();
    expect(c.popEvent()).toBeUndefined();
    expect(c.heartbeat(conn)).toBe(4000);
  });

  it('backs off after unhealthy failures, then fails', () => {
    const c = core({ maxRetries: 1, clock: () => 0 });
    let conn = c.opened({});
    const first = c.onClose(conn, 1006, '');
    expect(first.action).toBe('reconnect');
    expect(first.delay).toBeGreaterThan(0);
    conn = c.opened({});
    expect(c.onClose(conn, 1006, '').action).toBe('fail');
    expect(c.error?.retryable).toBe(true);
  });

  it('refuses input after end() and close()', () => {
    const c = core();
    c.addAudio(new Uint8Array(2));
    expect(c.addEnd()).toBe(true);
    expect(c.addEnd()).toBe(false);
    expect(() => c.addAudio(new Uint8Array(2))).toThrow(/end\(\)/);
    c.close();
    expect(() => c.addFinalize()).toThrow(/closed/);
  });

  it('splits tokens around <end> and <fin>', () => {
    const c = core();
    const conn = c.opened({});
    c.addFinalize();
    c.onText(
      conn,
      JSON.stringify({
        tokens: [
          { text: ' a', is_final: true },
          { text: '<end>', is_final: true },
          { text: ' b', is_final: true },
          { text: '<fin>', is_final: true },
          { text: ' c', is_final: false },
        ],
      }),
    );
    const types = [];
    for (let e = c.popEvent(); e; e = c.popEvent()) types.push(e);
    expect(types).toMatchObject([
      { type: 'transcript', final: ' a' },
      { type: 'end_of_turn', transcript: ' a' },
      { type: 'transcript', final: ' b' },
      { type: 'finalized', transcript: ' b' },
      { type: 'transcript', final: '', partial: ' c' },
    ]);
    expect(c.transcript).toBe(' a b');
  });
});

describe('stt files', () => {
  const WAV = new Uint8Array([
    ...new TextEncoder().encode('RIFF\x24\x00\x00\x00WAVEfmt '),
    ...new Uint8Array(28),
  ]);

  it('names and types files by their bytes and names', () => {
    expect(audioName(WAV)).toBe('audio.wav');
    expect(audioName(new Uint8Array([0x49, 0x44, 0x33, 4]))).toBe('audio.mp3');
    expect(audioName(new Uint8Array([0xff, 0xfb, 0x90]))).toBe('audio.mp3');
    expect(audioName(new TextEncoder().encode('OggS'))).toBe('audio');
    expect(contentTypeFor('a.WAV')).toBe('audio/wav');
    expect(contentTypeFor('a.mp3')).toBe('audio/mpeg');
    expect(contentTypeFor('a.ogg')).toBe('application/octet-stream');
  });

  it('reads blobs, files and views', async () => {
    expect(await readFile(new File([WAV], 'dir/call.wav'), undefined)).toEqual([WAV, 'call.wav']);
    expect((await readFile(new Blob([WAV]), undefined))[1]).toBe('audio.wav');
    const big = new Uint8Array(100);
    big.set(WAV, 10);
    const [data, name] = await readFile(big.subarray(10, 10 + WAV.length), 'x.wav');
    expect(data).toEqual(WAV);
    expect(name).toBe('x.wav');
    expect((await readFile(WAV.buffer, undefined))[1]).toBe('audio.wav');
  });

  it('refuses empty and unknown inputs', async () => {
    await expect(readFile(new Uint8Array(0), undefined)).rejects.toThrow(/empty/);
    await expect(readFile('call.wav' as unknown as Uint8Array, undefined)).rejects.toThrow(BakbakError);
  });

  it('builds the form: the file first, names quoted', () => {
    const { body, contentType } = encodeForm(new Uint8Array([1, 2, 3]), 'a"b\r\n.wav', [
      ['model', 'k1'],
      ['n', 2],
    ]);
    const boundary = contentType.split('boundary=')[1];
    const text = new TextDecoder('latin1').decode(body);
    expect(text.startsWith(`--${boundary}\r\n`)).toBe(true);
    expect(text).toContain('filename="a%22b%0D%0A.wav"');
    expect(text).toContain('Content-Type: audio/wav');
    expect(text.indexOf('name="file"')).toBeLessThan(text.indexOf('name="model"'));
    expect(text.indexOf('name="model"')).toBeLessThan(text.indexOf('name="n"'));
    expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
  });
});

// ---------------------------------------------------------------- against a real socket

type Handler = (ws: WsSocket, index: number, received: unknown[]) => void;

interface TestServer {
  baseURL: string;
  connections: number;
  received: unknown[];
  close(): Promise<void>;
}

let server: TestServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function serve(handler: Handler): Promise<TestServer> {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const httpServer = http.createServer((_, res) => res.writeHead(404).end());
  const state: TestServer = {
    baseURL: '',
    connections: 0,
    received: [],
    close: async () => {
      for (const c of wss.clients) c.terminate();
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
  httpServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => handler(ws, state.connections++, state.received));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  state.baseURL = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
  return state;
}

/** Connection 1 reads but never answers; later ones answer pings and finish on the end message. */
const silentThenNormal: Handler = (ws, index, received) => {
  ws.on('message', (data: Buffer, isBinary: boolean) => {
    if (isBinary) return;
    const text = data.toString();
    const message = text ? JSON.parse(text) : { end: true };
    received.push({ index, ...message });
    if (index === 0) return;
    if (text === '') ws.send(FINISHED);
    else if (message.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: message.id }));
  });
};

async function collect(stream: AsyncIterable<STTEvent>): Promise<STTEvent[]> {
  const events: STTEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('stt stream', () => {
  it('drops a silent connection on the heartbeat and reconnects', async () => {
    server = await serve(silentThenNormal);
    const client = new Bakbak({ apiKey: 'k', baseURL: server.baseURL });
    const stream = client.stt.stream({}, { heartbeatInterval: 50 });
    stream.send(new Uint8Array(3200));
    await stream.connect();
    const started = Date.now();
    while (server.connections < 2 && Date.now() - started < 5000) await new Promise((r) => setTimeout(r, 10));
    stream.end();
    const events = await collect(stream);
    expect(events.at(-1)?.type).toBe('finished');
    expect(stream.reconnects).toBe(1);
    expect(server.received).toContainEqual({ index: 0, type: 'ping', id: 1 });
  });

  it('keeps a connection whose pings are answered', async () => {
    server = await serve((ws, index, received) => silentThenNormal(ws, index + 1, received));
    const client = new Bakbak({ apiKey: 'k', baseURL: server.baseURL });
    const stream = client.stt.stream({}, { heartbeatInterval: 30 });
    await stream.connect();
    await new Promise((r) => setTimeout(r, 300));
    stream.end();
    const events = await collect(stream);
    expect(events.map((e) => e.type)).toEqual(['finished']);
    expect(stream.reconnects).toBe(0);
    const ids = server.received
      .filter((m) => (m as { type?: string }).type === 'ping')
      .map((m) => (m as { id: number }).id);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    expect(ids).toEqual(ids.map((_, i) => i + 1));
  });

  it('copies the audio it is given', async () => {
    const audio: Buffer[] = [];
    server = await serve((ws) => {
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) audio.push(Buffer.from(data));
        else if (data.length === 0) ws.send(FINISHED);
      });
    });
    const client = new Bakbak({ apiKey: 'k', baseURL: server.baseURL });
    const stream = client.stt.stream({}, { heartbeatInterval: null });
    const buf = new Uint8Array(640).fill(7);
    stream.send(buf); // before the connection is open: kept
    buf.fill(9);
    stream.send(buf);
    stream.end();
    await collect(stream);
    const all = Buffer.concat(audio);
    expect(all.length).toBe(1280);
    expect(all.subarray(0, 640).every((b) => b === 7)).toBe(true);
    expect(all.subarray(640).every((b) => b === 9)).toBe(true);
  });

  it('sends the start message with the defaults and never the key', async () => {
    server = await serve((ws, _index, received) => {
      ws.once('message', (data: Buffer) => {
        received.push(JSON.parse(data.toString()));
        ws.close(1000);
      });
    });
    const client = new Bakbak({ apiKey: 'k', baseURL: server.baseURL, maxRetries: 0 });
    const stream = client.stt.stream(
      { language_hints: ['hi'], sample_rate: 8000 },
      { extraBody: { api_key: 'x', new_field: 1 }, heartbeatInterval: null },
    );
    await stream.connect();
    await expect(collect(stream)).rejects.toThrow(/closed before the stream finished/);
    expect(server.received).toEqual([
      {
        model: 'k1',
        audio_format: 'pcm_s16le',
        sample_rate: 8000,
        num_channels: 1,
        language_hints: ['hi'],
        new_field: 1,
      },
    ]);
  });

  it('closes at once while waiting to retry', async () => {
    const httpServer = http.createServer((_, res) => res.writeHead(404).end());
    httpServer.on('upgrade', (_req, socket) => {
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\nretry-after: 30\r\ncontent-type: application/json\r\n' +
          'content-length: 2\r\nconnection: close\r\n\r\n{}',
      );
    });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const baseURL = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
    try {
      const client = new Bakbak({ apiKey: 'k', baseURL });
      const stream = client.stt.stream({}, { heartbeatInterval: null });
      stream.send(new Uint8Array(320));
      await new Promise((r) => setTimeout(r, 100)); // now in the 30 s Retry-After wait
      const started = Date.now();
      await stream.close();
      expect(Date.now() - started).toBeLessThan(500);
      expect(() => stream.send(new Uint8Array(2))).toThrow(/closed/);
      expect(await collect(stream)).toEqual([]);
    } finally {
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('closes when its signal is aborted', async () => {
    server = await serve(() => {});
    const client = new Bakbak({ apiKey: 'k', baseURL: server.baseURL });
    const controller = new AbortController();
    const stream = client.stt.stream({}, { signal: controller.signal, heartbeatInterval: null });
    await stream.connect();
    controller.abort();
    await new Promise((r) => setTimeout(r, 20));
    expect(stream.connected).toBe(false);
    expect(() => stream.end()).toThrow(/closed/);
  });

  it('checks its options and needs a connection before events', async () => {
    const client = new Bakbak({ apiKey: 'k', baseURL: 'http://localhost:1' });
    expect(() => client.stt.stream({}, { heartbeatInterval: -1 })).toThrow(BakbakError);
    expect(() => client.stt.stream({}, { maxRetries: 1.5 })).toThrow(BakbakError);
    const stream = client.stt.stream();
    await expect(stream.events().next()).rejects.toThrow(/not open/);
  });
});
