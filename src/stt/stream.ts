/**
 * `TranscriptionStream`: a real-time speech-to-text stream (BEHAVIOR.md §12.3 to §12.6).
 *
 * One supervisor loop per stream opens connections and, when one ends, asks the core whether
 * to finish, fail or reconnect. Each connection's messages go straight to the core, which
 * queues events for `events()`. `send()` writes at once: there is nothing to wait for, so it
 * returns synchronously, and audio given while reconnecting is kept and sent when the new
 * connection opens.
 */
import type { Config } from '../core/config';
import { APIConnectionError, BakbakError, safeCause, scrub } from '../core/errors';
import { type Deferred, deferred, Signal, startTimer } from '../core/util';
import type { STTEvent } from '../types';
import { openSocket, type Socket } from '../ws/transport';
import { type Connection, StreamCore } from './core';

/** Audio for `send()`: raw samples in the start message's `audio_format`. */
export type AudioInput = Uint8Array | ArrayBuffer | ArrayBufferView;

/** Options of `client.stt.stream()`. */
export interface STTStreamOptions {
  /**
   * Milliseconds of silence in either direction after which the stream pings the server
   * (default 5000). The ping keeps a quiet stream from the server's 20 s idle limit, and a
   * ping with no answer for twice as long drops the connection and reconnects. `null` or 0
   * turns it off.
   */
  heartbeatInterval?: number | null | undefined;
  /** Failed connections in a row before the stream fails; defaults to the client's `maxRetries`. */
  maxRetries?: number | undefined;
  /** Start-message fields the SDK does not model yet. */
  extraBody?: Record<string, unknown> | undefined;
  /** Closes the stream when aborted. */
  signal?: AbortSignal | undefined;
}

/** One connection's socket and its end. */
interface Link {
  socket: Socket;
  /** Resolves with the close code and reason, once. */
  gone: Deferred<[number, string]>;
  /** Messages that arrived before the core took the connection. */
  early: string[];
  conn: Connection<Link> | undefined;
}

const CLOSE_WAIT_MS = 1_000;

function toBytes(audio: AudioInput): Uint8Array {
  if (audio instanceof Uint8Array) return audio;
  if (audio instanceof ArrayBuffer) return new Uint8Array(audio);
  if (ArrayBuffer.isView(audio)) return new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength);
  throw new BakbakError('send(): audio must be a Uint8Array, an ArrayBuffer or a typed array.');
}

/**
 * A real-time transcription stream (`client.stt.stream()`).
 *
 * Send audio with `send()` as it is captured, and read `events()` (or iterate the stream).
 * `end()` says the audio is over; the events go on until `finished`. If the connection drops,
 * the stream reconnects and sends again the audio that was not final yet (BEHAVIOR.md §12.4).
 *
 * ```ts
 * const stream = client.stt.stream({ language_hints: ['hi'] });
 * await stream.connect();
 * mic.on('data', (pcm) => stream.send(pcm)); // 16 kHz 16-bit mono
 * mic.on('end', () => stream.end());
 * for await (const event of stream) {
 *   if (event.type === 'transcript') process.stdout.write(event.final);
 * }
 * ```
 */
export class TranscriptionStream implements AsyncIterable<STTEvent> {
  /** The stream's WebSocket URL. */
  readonly url: string;
  #cfg: Config;
  #core: StreamCore<Link>;
  #wake = new Signal();
  #supervisor: Promise<void> | undefined;
  #first: Deferred<void> | undefined;
  #heartbeat: ReturnType<typeof setTimeout> | undefined;
  #stop = new AbortController();

  /** @internal Created by `client.stt.stream()`. */
  constructor(
    cfg: Config,
    start: Record<string, unknown>,
    options: { heartbeatInterval: number | undefined; maxRetries: number; signal?: AbortSignal | undefined },
  ) {
    this.#cfg = cfg;
    this.url = `${cfg.baseURL.replace(/^http/i, 'ws')}/v1/speech-to-text/stream`;
    this.#core = new StreamCore<Link>(start, {
      maxRetries: options.maxRetries,
      heartbeatInterval: options.heartbeatInterval,
      logger: cfg.logger,
    });
    const signal = options.signal;
    if (signal) {
      if (signal.aborted) this.#core.close();
      else signal.addEventListener('abort', () => void this.close(), { once: true });
    }
  }

  /** Whether a connection is open right now. */
  get connected(): boolean {
    return this.#core.conn !== undefined;
  }

  /** All final text so far. */
  get transcript(): string {
    return this.#core.transcript;
  }

  /** Milliseconds of audio given to `send()` so far. */
  get audioMs(): number {
    return this.#core.audioMs;
  }

  /** How many times the stream opened a new connection after one failed. */
  get reconnects(): number {
    return this.#core.reconnects;
  }

  /**
   * Opens the WebSocket and sends the start message now, so the first audio pays no
   * handshake. Optional: the first `send()` connects too. Rejects with the error of a
   * refused upgrade (after retries); a refusal of the stream itself (400, 402, 429, 503)
   * arrives afterwards, from `events()`.
   */
  async connect(): Promise<this> {
    const core = this.#core;
    if (core.error) throw core.error;
    if (core.closed) throw new BakbakError('connect(): the stream is closed.');
    this.#start();
    await this.#first?.promise;
    if (core.connections === 0 && core.error) throw core.error;
    return this;
  }

  /**
   * Sends audio, in the start message's `audio_format`. Any size works: the stream splits it
   * into messages of at most one second. The bytes are copied, so the buffer can be reused.
   * While the stream is reconnecting, the audio is kept and sent once it is back.
   *
   * @throws BakbakError after `end()` or `close()`; the stream's error once it has failed.
   */
  send(audio: AudioInput): void {
    this.#core.addAudio(toBytes(audio));
    this.#start();
    this.#flush();
  }

  /** Makes everything sent so far final. A `finalized` event answers it. */
  finalize(): void {
    this.#core.addFinalize();
    this.#start();
    this.#flush();
  }

  /** No more audio. The remaining speech is finalised, and the events end with `finished`. */
  end(): void {
    if (this.#core.addEnd()) {
      this.#start();
      this.#flush();
    }
  }

  /**
   * The stream's events, in order, until `finished`. Rejects with the stream's error, after
   * the events before it, if it fails for good.
   */
  async *events(): AsyncGenerator<STTEvent, void, undefined> {
    const core = this.#core;
    for (;;) {
      const event = core.popEvent();
      if (event) {
        yield event;
        continue;
      }
      if (core.error) throw core.error;
      if (core.over) return;
      if (!this.#supervisor)
        throw new BakbakError('events(): the stream is not open; call connect() or send() first.');
      await this.#wake.wait();
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<STTEvent> {
    return this.events();
  }

  /**
   * Stops now: closes the WebSocket without ending the audio. Events not yet read are
   * dropped. To get every word, call `end()` and read until `finished` instead.
   */
  async close(): Promise<void> {
    const conn = this.#core.close();
    this.#stop.abort();
    this.#stopHeartbeat();
    this.#wake.notify();
    this.#first?.resolve();
    const waits: Promise<unknown>[] = [];
    if (conn) {
      this.#closeLink(conn.transport);
      waits.push(conn.transport.gone.promise);
    }
    if (this.#supervisor) waits.push(this.#supervisor);
    if (!waits.length) return;
    // Never wait long for an unresponsive peer (BEHAVIOR.md §6.4).
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(waits),
      new Promise<void>((resolve) => {
        timer = startTimer(resolve, CLOSE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (conn) this.#drop(conn.transport);
  }

  // ---------------------------------------------------------------- internals

  #debug(message: string, fields?: Record<string, unknown>): void {
    this.#cfg.logger?.debug?.(`stt stream: ${message}`, fields);
  }

  #start(): void {
    if (this.#supervisor || this.#core.over) return;
    this.#first = deferred<void>();
    this.#supervisor = this.#supervise();
  }

  async #supervise(): Promise<void> {
    const core = this.#core;
    try {
      while (!core.over) {
        let link: Link;
        try {
          link = await this.#open();
        } catch (thrown) {
          const decision = core.onConnectFailed(this.#asConnectionError(thrown));
          this.#wake.notify();
          if (decision.action !== 'reconnect') break;
          await this.#sleep(decision.delay);
          continue;
        }
        if (core.over) {
          this.#closeLink(link);
          break;
        }
        const conn = core.opened(link);
        link.conn = conn;
        this.#flush();
        this.#first?.resolve();
        for (const text of link.early.splice(0)) this.#onMessage(link, text);
        this.#armHeartbeat(conn);
        const [code, reason] = await link.gone.promise;
        this.#stopHeartbeat();
        const decision = core.onClose(conn, code, reason);
        this.#wake.notify();
        if (decision.action !== 'reconnect') break;
        if (decision.delay > 0) await this.#sleep(decision.delay);
      }
    } catch (err) {
      // Never leave a waiting caller without an outcome.
      this.#debug('the supervisor failed', { error: err instanceof Error ? err.message : String(err) });
      core.fail(
        new BakbakError('The stream failed unexpectedly.', { cause: safeCause(err, this.#cfg.apiKey) }),
      );
    } finally {
      this.#first?.resolve();
      this.#wake.notify();
    }
  }

  async #sleep(ms: number): Promise<void> {
    try {
      await this.#cfg.sleep(ms, this.#stop.signal);
    } catch {
      // close() ends the wait; the loop sees the stream is over.
    }
  }

  async #open(): Promise<Link> {
    const cfg = this.#cfg;
    const started = performance.now();
    const link = { gone: deferred<[number, string]>(), early: [], conn: undefined } as unknown as Link;
    link.socket = await openSocket(
      {
        url: this.url,
        apiKey: cfg.apiKey,
        headers: cfg.headers,
        impl: cfg.webSocket,
        runtime: cfg.runtime,
        connectTimeout: cfg.connectTimeout,
        logger: cfg.logger,
        fetch: cfg.fetch,
      },
      {
        onMessage: (data) => this.#onMessage(link, data),
        onBinary: () => this.#debug('ignored a binary message'),
        onClose: (code, reason) => link.gone.resolve([code, reason]),
      },
    );
    this.#debug('connected', { ms: Math.round(performance.now() - started) });
    return link;
  }

  #asConnectionError(err: unknown): BakbakError {
    if (err instanceof BakbakError) return err;
    const message = err instanceof Error ? err.message : String(err);
    return new APIConnectionError(scrub(`WebSocket connection failed: ${message}`, this.#cfg.apiKey), {
      cause: safeCause(err, this.#cfg.apiKey),
    });
  }

  #onMessage(link: Link, text: string): void {
    const conn = link.conn;
    if (!conn) {
      link.early.push(text);
      return;
    }
    const core = this.#core;
    const closeNow = core.onText(conn, text);
    this.#wake.notify();
    if (closeNow || (core.finished && conn === core.conn)) this.#closeLink(link);
  }

  /** Writes everything the current connection has not been sent yet. */
  #flush(): void {
    const conn = this.#core.conn;
    if (!conn) return;
    const socket = conn.transport.socket;
    for (const item of this.#core.takeOutgoing(conn)) {
      try {
        socket.send(item); // both transports copy the bytes before returning
      } catch (err) {
        // The audio is kept: the next connection sends it again.
        this.#debug('send failed; dropping the connection', {
          connection: conn.id,
          error: err instanceof Error ? err.message : String(err),
        });
        this.#drop(conn.transport);
        return;
      }
    }
  }

  #armHeartbeat(conn: Connection<Link>): void {
    const tick = () => {
      this.#heartbeat = undefined;
      const wait = this.#core.heartbeat(conn);
      if (conn.dead) {
        this.#debug('no answer to a heartbeat ping; dropping the connection', { connection: conn.id });
        this.#drop(conn.transport);
        return;
      }
      if (conn.pings.length) this.#flush();
      if (wait !== undefined) this.#heartbeat = startTimer(tick, wait);
    };
    tick();
  }

  #stopHeartbeat(): void {
    clearTimeout(this.#heartbeat);
    this.#heartbeat = undefined;
  }

  /** Closes with 1000, and drops the connection if the peer does not answer in time. */
  #closeLink(link: Link): void {
    try {
      link.socket.close(1000, '');
    } catch {
      // Already closing.
    }
    startTimer(() => this.#drop(link), CLOSE_WAIT_MS);
  }

  /** Drops the connection now: a dead peer would never answer a close frame. */
  #drop(link: Link): void {
    try {
      link.socket.terminate();
    } catch {
      // Already gone.
    }
    link.gone.resolve([1006, '']);
  }
}
