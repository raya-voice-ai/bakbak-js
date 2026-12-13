/**
 * Runs every conformance/stt/*.json scenario against real local servers, following the
 * "Speech-to-text scenarios" section of conformance/README.md. Streams run once with the
 * `ws` transport and, on Node 22+, again with Node's global WebSocket (undici).
 */
import { createHash } from 'node:crypto';
import http, { STATUS_CODES } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { Bakbak, type STTEvent, type STTStreamParams, type TranscribeParams } from '../../src/index';
import {
  deepEqual,
  type ExpectedError,
  expectError,
  expectSleeps,
  loadScenarios,
  recordingSleep,
} from '../helpers';

// ---------------------------------------------------------------- scenario shapes

interface Multipart {
  fields: Array<[string, string]>;
  file: { filename: string; content_type: string; sha256: string };
}

interface Exchange {
  expect_request: { method: string; path: string; headers?: Record<string, string>; multipart: Multipart };
  response:
    | { status: number; headers: Record<string, string>; json: unknown }
    | { status: number; headers: Record<string, string>; body_base64: string }
    | { network_error: true };
}

interface TranscribeScenario {
  id: string;
  kind: 'transcribe';
  description: string;
  call: { file: { base64: string; filename?: string }; params: Record<string, unknown> };
  exchanges: Exchange[];
  expect: { result?: Record<string, unknown>; error?: ExpectedError; sleeps: Array<[number, number]> };
}

type Step =
  | { recv_start: Record<string, unknown> }
  | { recv_audio: { from: number; bytes: number; max_message?: number } }
  | { recv: Record<string, unknown> }
  | { recv_end: true }
  | { send: Record<string, unknown> }
  | { close: { code: number; reason?: string } }
  | { drop: true }
  | { expect_close: { code: number } };

type Connection =
  | { expect_headers?: Record<string, string>; script: Step[] }
  | { reject: { status: number; headers: Record<string, string>; json: unknown } };

type Op =
  | { op: 'connect' }
  | { op: 'send_audio'; bytes: number; chunk?: number }
  | { op: 'finalize' }
  | { op: 'end' }
  | { op: 'close' }
  | { op: 'wait_event'; type: string; count?: number };

interface StreamScenario {
  id: string;
  kind: 'stream';
  description: string;
  params: Record<string, unknown>;
  options?: { max_retries?: number };
  connections: Connection[];
  client: Op[];
  expect: {
    events?: Array<Record<string, unknown>>;
    transcript?: string;
    error?: ExpectedError;
    connect_error?: ExpectedError;
    connections?: number;
    sleeps?: Array<[number, number]>;
  };
}

const all = loadScenarios<TranscribeScenario | StreamScenario>('stt');
const transcribeScenarios = all.filter((s): s is TranscribeScenario => s.kind === 'transcribe');
const streamScenarios = all.filter((s): s is StreamScenario => s.kind === 'stream');

/** The audio of every stream scenario: the byte at stream position p is p % 251. */
function pattern(from: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (from + i) % 251;
  return out;
}

interface Server {
  baseURL: string;
  readonly count: number;
  problems: string[];
  done: Promise<unknown>[];
  close(): Promise<void>;
}

let current: Server | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

// ---------------------------------------------------------------- whole files

function parseMultipart(contentType: string, body: Buffer): Multipart | string {
  const boundary = /boundary=([^;]+)/.exec(contentType)?.[1];
  if (!boundary) return `no boundary in ${contentType}`;
  const text = body.toString('latin1');
  const sections = text.split(`--${boundary}`);
  if (sections.at(-1)?.trim() !== '--') return 'no closing boundary';
  const fields: Array<[string, string]> = [];
  let file: Multipart['file'] | undefined;
  for (const section of sections.slice(1, -1)) {
    const split = section.indexOf('\r\n\r\n');
    const head = section.slice(2, split);
    const payload = Buffer.from(section.slice(split + 4, -2), 'latin1');
    const name = /name="([^"]*)"/.exec(head)?.[1];
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1];
    if (name === 'file') {
      file = {
        filename: filename ?? '',
        content_type: type ?? '',
        sha256: createHash('sha256').update(payload).digest('hex'),
      };
    } else {
      fields.push([name ?? '', payload.toString('utf8')]);
    }
  }
  if (!file) return 'no file part';
  return { fields, file };
}

async function startHttp(exchanges: Exchange[]): Promise<Server> {
  const state = { count: 0, problems: [] as string[] };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const n = state.count++;
      const exchange = exchanges[n];
      if (!exchange) {
        state.problems.push(`unexpected attempt ${n + 1}`);
        req.socket.destroy();
        return;
      }
      const exp = exchange.expect_request;
      if (req.method !== exp.method) state.problems.push(`attempt ${n + 1}: method ${req.method}`);
      if (req.url !== exp.path) state.problems.push(`attempt ${n + 1}: path ${req.url}`);
      for (const [name, value] of Object.entries(exp.headers ?? {})) {
        if (req.headers[name] !== value) state.problems.push(`attempt ${n + 1}: header ${name}`);
      }
      const form = parseMultipart(req.headers['content-type'] ?? '', Buffer.concat(chunks));
      if (typeof form === 'string') state.problems.push(`attempt ${n + 1}: ${form}`);
      else if (!deepEqual(form, exp.multipart))
        state.problems.push(
          `attempt ${n + 1}: form ${JSON.stringify(form)} != ${JSON.stringify(exp.multipart)}`,
        );
      const response = exchange.response;
      if ('network_error' in response) {
        req.socket.destroy();
        return;
      }
      res.writeHead(response.status, response.headers);
      if ('json' in response) res.end(JSON.stringify(response.json));
      else res.end(Buffer.from(response.body_base64, 'base64'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://localhost:${port}`,
    get count() {
      return state.count;
    },
    problems: state.problems,
    done: [],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('conformance: speech to text, whole files', () => {
  it('has scenarios', () => {
    expect(transcribeScenarios.length).toBeGreaterThan(0);
  });

  for (const scenario of transcribeScenarios) {
    it(`${scenario.id}: ${scenario.description}`, async () => {
      const server = await startHttp(scenario.exchanges);
      current = server;
      const sleeps: number[] = [];
      const client = new Bakbak({
        apiKey: 'test-key',
        baseURL: server.baseURL,
        maxRetries: 2,
        sleep: recordingSleep(sleeps),
      });
      const params = {
        file: new Uint8Array(Buffer.from(scenario.call.file.base64, 'base64')),
        ...scenario.call.params,
      } as TranscribeParams;
      if (scenario.call.file.filename !== undefined) params.filename = scenario.call.file.filename;
      let result: Record<string, unknown> | undefined;
      let error: unknown;
      try {
        const t = await client.stt.transcribe(params);
        result = {
          transcript: t.transcript,
          status: t.status ?? null,
          language: t.language ?? null,
          duration_ms: t.duration_ms ?? null,
          segments: t.segments,
          request_id: t.requestId ?? null,
        };
      } catch (err) {
        error = err;
      }
      expect(server.problems).toEqual([]);
      expect(server.count, 'attempts').toBe(scenario.exchanges.length);
      if (scenario.expect.error) {
        expect(result, 'expected an error, got a result').toBeUndefined();
        expectError(error, scenario.expect.error);
      } else {
        if (error) throw error;
        for (const [key, value] of Object.entries(scenario.expect.result ?? {})) {
          expect(result?.[key], key).toEqual(value);
        }
      }
      expectSleeps(sleeps, scenario.expect.sleeps);
    });
  }
});

// ---------------------------------------------------------------- real-time streams

type Message = { text: string } | { bytes: Buffer };

class Inbox {
  messages: Message[] = [];
  waiters: Array<() => void> = [];
  closed: number | undefined;
  push(message: Message): void {
    this.messages.push(message);
    for (const w of this.waiters.splice(0)) w();
  }
  onClose(code: number): void {
    this.closed = code;
    for (const w of this.waiters.splice(0)) w();
  }
  async next(timeoutMs: number): Promise<Message | 'closed' | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (this.messages.length === 0) {
      if (this.closed !== undefined) return 'closed';
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.messages.shift();
  }
}

async function runScript(ws: WsSocket, n: number, steps: Step[], problems: string[]): Promise<void> {
  const inbox = new Inbox();
  ws.on('message', (data: Buffer, isBinary: boolean) => {
    inbox.push(isBinary ? { bytes: Buffer.from(data) } : { text: data.toString() });
  });
  ws.on('close', (code: number) => inbox.onClose(code));
  let leftover = Buffer.alloc(0);
  const text = async (where: string): Promise<string | undefined> => {
    const m = await inbox.next(5_000);
    if (m === undefined || m === 'closed') {
      problems.push(
        `${where}: ${m === 'closed' ? 'the client closed the connection' : 'no message within 5 s'}`,
      );
      return undefined;
    }
    if ('bytes' in m) {
      problems.push(`${where}: a binary message of ${m.bytes.length} bytes, expected text`);
      return undefined;
    }
    return m.text;
  };
  for (const [i, step] of steps.entries()) {
    const where = `connection ${n + 1} step ${i + 1}`;
    if ('recv_start' in step || 'recv' in step) {
      const expected = 'recv_start' in step ? step.recv_start : step.recv;
      const raw = await text(where);
      if (raw === undefined) return;
      let msg: unknown;
      try {
        msg = JSON.parse(raw);
      } catch {
        msg = raw;
      }
      if (!deepEqual(msg, expected)) {
        problems.push(`${where}: ${raw} != ${JSON.stringify(expected)}`);
        return;
      }
    } else if ('recv_end' in step) {
      const raw = await text(where);
      if (raw === undefined) return;
      if (raw !== '') problems.push(`${where}: ${JSON.stringify(raw)}, expected the empty end message`);
    } else if ('recv_audio' in step) {
      const { from, bytes, max_message: limit } = step.recv_audio;
      let got = leftover;
      while (got.length < bytes) {
        const m = await inbox.next(5_000);
        if (m === undefined || m === 'closed') {
          problems.push(`${where}: ${got.length} of ${bytes} audio bytes, then ${m ?? 'nothing for 5 s'}`);
          return;
        }
        if ('text' in m) {
          problems.push(
            `${where}: text ${JSON.stringify(m.text)} after ${got.length} of ${bytes} audio bytes`,
          );
          return;
        }
        if (limit !== undefined && m.bytes.length > limit)
          problems.push(`${where}: a message of ${m.bytes.length} bytes`);
        got = Buffer.concat([got, m.bytes]);
      }
      leftover = got.subarray(bytes);
      const want = pattern(from, bytes);
      const data = got.subarray(0, bytes);
      if (!data.equals(want)) {
        const at = data.findIndex((b, k) => b !== want[k]);
        problems.push(`${where}: audio differs at stream position ${from + at}`);
      }
    } else if ('send' in step) {
      ws.send(JSON.stringify(step.send));
    } else if ('close' in step) {
      ws.close(step.close.code, step.close.reason ?? '');
      return;
    } else if ('drop' in step) {
      ws.terminate();
      return;
    } else {
      const deadline = Date.now() + 5_000;
      while (inbox.closed === undefined && Date.now() < deadline) {
        const m = await inbox.next(deadline - Date.now());
        if (m === undefined) break;
      }
      if (inbox.closed === undefined) problems.push(`${where}: the client did not close within 5 s`);
      else if (inbox.closed !== step.expect_close.code)
        problems.push(`${where}: closed with ${inbox.closed}, expected ${step.expect_close.code}`);
      return;
    }
  }
}

function refusal(reject: { status: number; headers: Record<string, string>; json: unknown }): string {
  const body = JSON.stringify(reject.json);
  const headers = {
    ...reject.headers,
    'content-length': String(Buffer.byteLength(body)),
    connection: 'close',
  };
  const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
  return `HTTP/1.1 ${reject.status} ${STATUS_CODES[reject.status]}\r\n${lines.join('\r\n')}\r\n\r\n${body}`;
}

const PATH = '/v1/speech-to-text/stream';

async function startWs(connections: Connection[], transport: 'ws' | 'global'): Promise<Server> {
  const state = { count: 0, problems: [] as string[], done: [] as Promise<unknown>[] };
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const sockets = new Set<Socket>();
  // As in ws.test.ts: the global WebSocket hides a refused upgrade, so the client asks with
  // a plain GET, and undici repeats a refused upgrade once by itself.
  let lastRefusal: string | undefined;
  let repeatExpected = false;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url?.split('?')[0] === PATH) {
      repeatExpected = false;
      if (lastRefusal) res.socket?.end(lastRefusal);
      else res.writeHead(426, { 'content-type': 'application/json' }).end('{"message":"Upgrade Required"}');
      return;
    }
    state.problems.push('unexpected plain HTTP request');
    res.writeHead(500).end();
  });
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('upgrade', (req, socket: Socket, head) => {
    if (repeatExpected && lastRefusal) {
      repeatExpected = false;
      socket.end(lastRefusal);
      return;
    }
    const n = state.count++;
    const spec = connections[n];
    if (!spec) {
      state.problems.push(`unexpected connection ${n + 1}`);
      socket.destroy();
      return;
    }
    if (req.url?.split('?')[0] !== PATH) state.problems.push(`connection ${n + 1}: path ${req.url}`);
    if ('reject' in spec) {
      lastRefusal = refusal(spec.reject);
      repeatExpected = transport === 'global';
      socket.end(lastRefusal);
      return;
    }
    lastRefusal = undefined;
    for (const [name, value] of Object.entries(spec.expect_headers ?? {})) {
      if (req.headers[name.toLowerCase()] !== value)
        state.problems.push(`connection ${n + 1}: header ${name}`);
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.done.push(runScript(ws, n, spec.script, state.problems));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://localhost:${port}`,
    get count() {
      return state.count;
    },
    problems: state.problems,
    done: state.done,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** An event as the fixtures write it: snake_case names, no undefined values. */
function asFixture(event: STTEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (value === undefined) continue;
    const name = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    out[name] =
      key === 'tokens'
        ? (value as Array<Record<string, unknown>>).map((t) =>
            Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)),
          )
        : value;
  }
  return out;
}

const nodeMajor = Number(process.versions.node.split('.')[0]);
const transports: Array<'ws' | 'global'> = nodeMajor >= 22 ? ['ws', 'global'] : ['ws'];

for (const transport of transports) {
  describe(`conformance: speech to text, real time (${transport} transport)`, () => {
    it('has scenarios', () => {
      expect(streamScenarios.length).toBeGreaterThan(0);
    });

    for (const scenario of streamScenarios) {
      it(`${scenario.id}: ${scenario.description}`, async () => {
        const server = await startWs(scenario.connections, transport);
        current = server;
        const sleeps: number[] = [];
        const client = new Bakbak({
          apiKey: 'test-key',
          baseURL: server.baseURL,
          maxRetries: scenario.options?.max_retries ?? 2,
          sleep: recordingSleep(sleeps),
          webSocket: transport,
        });
        const stream = client.stt.stream(scenario.params as STTStreamParams, { heartbeatInterval: null });
        const reader = stream.events();
        const events: STTEvent[] = [];
        let error: unknown;
        let connectError: unknown;
        let position = 0;
        try {
          for (const op of scenario.client) {
            if (op.op === 'connect') {
              try {
                await stream.connect();
              } catch (err) {
                connectError = err;
                break;
              }
            } else if (op.op === 'send_audio') {
              const end = position + op.bytes;
              const chunk = op.chunk ?? op.bytes;
              while (position < end) {
                const n = Math.min(chunk, end - position);
                stream.send(pattern(position, n));
                position += n;
              }
            } else if (op.op === 'finalize') {
              stream.finalize();
            } else if (op.op === 'end') {
              stream.end();
            } else if (op.op === 'close') {
              await stream.close();
            } else {
              let seen = 0;
              while (seen < (op.count ?? 1)) {
                const next = await reader.next();
                if (next.done) break;
                events.push(next.value);
                if (next.value.type === op.type) seen++;
              }
            }
          }
        } catch (err) {
          error = err;
        }
        try {
          for (;;) {
            const next = await reader.next();
            if (next.done) break;
            events.push(next.value);
          }
        } catch (err) {
          error ??= err;
        }
        if (connectError !== undefined && error === connectError) error = undefined;
        const transcript = stream.transcript;
        await stream.close();
        await Promise.race([Promise.all(server.done), new Promise((r) => setTimeout(r, 6_000))]);

        expect(server.problems).toEqual([]);
        const exp = scenario.expect;
        const actual = events.map(asFixture);
        const wanted = exp.events ?? [];
        expect(
          actual.map((e) => e.type),
          JSON.stringify(actual),
        ).toEqual(wanted.map((e) => e.type));
        wanted.forEach((want, i) => {
          for (const [key, value] of Object.entries(want)) {
            const got = actual[i]?.[key];
            const expected =
              key === 'tokens'
                ? (value as Array<Record<string, unknown>>).map((t) =>
                    Object.fromEntries(Object.entries(t).filter(([, v]) => v !== null)),
                  )
                : value;
            expect(got, `event ${i + 1} ${key}`).toEqual(expected);
          }
        });
        if (exp.transcript !== undefined) expect(transcript, 'transcript').toBe(exp.transcript);
        if (exp.connect_error) expectError(connectError, exp.connect_error);
        else if (connectError) throw connectError;
        if (exp.error) expectError(error, exp.error);
        else if (!exp.connect_error && error) throw error;
        if (exp.connections !== undefined) expect(server.count, 'connections').toBe(exp.connections);
        expectSleeps(sleeps, exp.sleeps ?? []);
      });
    }
  });
}
