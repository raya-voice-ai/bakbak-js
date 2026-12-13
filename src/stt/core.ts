/**
 * The real-time stream's state, without any I/O (BEHAVIOR.md §12.3 to §12.5).
 *
 * The driver (`stream.ts`) owns the sockets and timers; this core decides everything else:
 *
 * - what to write on a connection, in order (`takeOutgoing`): the start message, then the
 *   audio and control messages from the connection's cursor on;
 * - what a server message means (`onText`): events, the final point, a failure;
 * - what to do when a connection ends (`onClose`) or fails to open (`onConnectFailed`):
 *   finish, fail, or reconnect after a delay;
 * - when to ping (`heartbeat`).
 *
 * Every position is a byte offset into the audio the caller has given, counted from the
 * start of the stream across all connections. Audio from the final point on is kept, so a
 * new connection can be sent everything that was not yet final.
 */
import type { Logger } from '../core/config';
import {
  APIConnectionError,
  BakbakError,
  isObject,
  makeStreamError,
  WebSocketClosedError,
} from '../core/errors';
import { now, retryDelayMs } from '../core/util';
import type { STTEvent, Token, TranscriptEvent } from '../types';

/** Bytes per sample of each audio format the server accepts (its aliases too). */
const SAMPLE_BYTES: Record<string, number> = {
  pcm_s16le: 2,
  s16le: 2,
  pcm_s16: 2,
  pcm_f32le: 4,
  f32le: 4,
  pcm_f32: 4,
  mulaw: 1,
  alaw: 1,
};
const TIME_FIELDS = ['audio_ms', 'start_ms', 'end_ms'];
/** §12.4: the most audio kept for sending again. */
export const REPLAY_LIMIT_SECONDS = 30;
/** §12.4: a connection open this long is healthy even if the server said nothing. */
export const HEALTHY_AFTER_MS = 10_000;

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Bytes per frame (all channels of one sample) and samples per second. */
export function frameSize(start: Record<string, unknown>): [frame: number, rate: number] {
  const fmt = start.audio_format;
  const width = (typeof fmt === 'string' ? SAMPLE_BYTES[fmt.toLowerCase()] : undefined) ?? 2;
  return [width * positiveInt(start.num_channels, 1), positiveInt(start.sample_rate, 16_000)];
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined;
}

/** The audio the stream keeps, from `start` (a stream position) on, in one growable buffer. */
class Kept {
  #buf = new Uint8Array(0);
  #head = 0;
  #tail = 0;
  /** The stream position of the first byte kept. */
  start = 0;

  get end(): number {
    return this.start + this.#tail - this.#head;
  }

  push(data: Uint8Array): void {
    if (this.#buf.length - this.#tail < data.length) {
      const size = this.#tail - this.#head;
      const need = size + data.length;
      if (need <= this.#buf.length * 0.75) {
        this.#buf.copyWithin(0, this.#head, this.#tail); // compact: at least a quarter is free after
      } else {
        // A plain Uint8Array, never a Buffer: `ws` masks a Buffer it is given in place.
        const grown = new Uint8Array(Math.max(need * 2, 65_536));
        grown.set(this.#buf.subarray(this.#head, this.#tail));
        this.#buf = grown;
      }
      this.#head = 0;
      this.#tail = size;
    }
    this.#buf.set(data, this.#tail);
    this.#tail += data.length;
  }

  /** Releases everything before stream position `pos`. */
  dropTo(pos: number): void {
    const n = Math.min(pos, this.end) - this.start;
    if (n <= 0) return;
    this.#head += n;
    this.start += n;
    if (this.#head === this.#tail) this.#head = this.#tail = 0;
  }

  /** Releases everything; the next audio starts at `pos`. */
  clear(pos: number): void {
    this.#buf = new Uint8Array(0);
    this.#head = this.#tail = 0;
    this.start = pos;
  }

  /** A view of stream positions [from, to). Valid until the next push. */
  view(from: number, to: number): Uint8Array {
    return this.#buf.subarray(this.#head + from - this.start, this.#head + to - this.start);
  }
}

/** A control message at a place in the audio. */
interface Mark {
  id: number;
  pos: number;
  kind: 'finalize' | 'end';
}

/** One WebSocket connection's state. */
export interface Connection<T = unknown> {
  id: number;
  transport: T;
  openedAt: number;
  /** The stream position its audio starts at. */
  base: number;
  /** The stream position written up to. */
  cursor: number;
  startSent: boolean;
  marksSent: Set<number>;
  healthy: boolean;
  failure: BakbakError | undefined;
  dead: boolean;
  pings: string[];
  nextPing: number;
  pingOutAt: number | undefined;
  lastSent: number;
  lastRecv: number;
}

/** What to do after a connection ended or failed to open; `delay` in milliseconds. */
export interface Decision {
  action: 'done' | 'fail' | 'reconnect';
  delay: number;
}

const DONE: Decision = { action: 'done', delay: 0 };
const FAIL: Decision = { action: 'fail', delay: 0 };

export interface CoreOptions {
  maxRetries: number;
  /** Milliseconds; undefined turns the heartbeat off. */
  heartbeatInterval: number | undefined;
  logger?: Logger | undefined;
  clock?: () => number;
}

/** The state of one real-time stream (all its connections). */
export class StreamCore<T = unknown> {
  readonly startWire: string;
  readonly frame: number;
  readonly bytesPerSecond: number;
  /** §12.3: at most one second of audio per message, cut at whole frames. */
  readonly maxMessage: number;
  readonly replayLimit: number;
  readonly maxRetries: number;
  readonly heartbeatInterval: number | undefined;
  readonly clock: () => number;
  readonly logger: Logger | undefined;

  position = 0;
  #kept = new Kept();
  #finalPoint = 0;
  #marks: Mark[] = [];
  #markIds = 0;

  /** `end()` was called. */
  ended = false;
  finished = false;
  /** `close()` was called. */
  closed = false;
  error: BakbakError | undefined;
  failures = 0;
  conn: Connection<T> | undefined;
  connections = 0;
  reconnects = 0;

  readonly events: STTEvent[] = [];
  #all: string[] = [];
  #turn: string[] = [];

  constructor(start: Record<string, unknown>, options: CoreOptions) {
    this.startWire = JSON.stringify(start);
    const [frame, rate] = frameSize(start);
    this.frame = frame;
    this.bytesPerSecond = rate * frame;
    this.maxMessage = this.bytesPerSecond;
    this.replayLimit = REPLAY_LIMIT_SECONDS * this.bytesPerSecond;
    this.maxRetries = options.maxRetries;
    this.heartbeatInterval = options.heartbeatInterval || undefined;
    this.clock = options.clock ?? now;
    this.logger = options.logger;
  }

  // ---------------------------------------------------------------- state

  /** Nothing more will happen: finished, failed or closed. */
  get over(): boolean {
    return this.finished || this.closed || this.error !== undefined;
  }

  get transcript(): string {
    return this.#all.join('');
  }

  /** Milliseconds of audio the caller has given. */
  get audioMs(): number {
    return Math.floor((this.position * 1000) / this.bytesPerSecond);
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.logger?.debug?.(`stt stream: ${message}`, fields);
  }

  checkInput(what: string): void {
    if (this.error) throw this.error;
    if (this.closed) throw new BakbakError(`${what}: the stream is closed.`);
    if (this.finished) throw new BakbakError(`${what}: the stream has finished.`);
    if (this.ended) throw new BakbakError(`${what}: end() was called, so the stream takes no more audio.`);
  }

  // ---------------------------------------------------------------- input from the caller

  addAudio(data: Uint8Array): void {
    this.checkInput('send()');
    if (data.length === 0) return;
    this.#kept.push(data);
    this.position += data.length;
    const excess = this.#kept.end - this.#kept.start - this.replayLimit;
    if (excess > 0) {
      // Keep at most the limit (§12.4), cutting at a whole frame.
      let start = this.#kept.start + excess;
      start += (this.frame - (start % this.frame)) % this.frame;
      this.#kept.dropTo(start);
    }
  }

  addFinalize(): void {
    this.checkInput('finalize()');
    this.#marks.push({ id: ++this.#markIds, pos: this.position, kind: 'finalize' });
  }

  /** Records the end of the audio; false if it was already recorded. */
  addEnd(): boolean {
    if (this.ended && this.error === undefined && !this.closed) return false;
    this.checkInput('end()');
    this.ended = true;
    this.#marks.push({ id: ++this.#markIds, pos: this.position, kind: 'end' });
    return true;
  }

  /** The caller closed the stream: drop everything. Returns the open connection, to close. */
  close(): Connection<T> | undefined {
    this.closed = true;
    this.events.length = 0;
    this.#release();
    const conn = this.conn;
    this.conn = undefined;
    return conn;
  }

  #release(): void {
    this.#kept.clear(this.position);
    this.#marks = [];
  }

  // ---------------------------------------------------------------- writing

  /** A connection opened; it starts with the oldest audio kept. */
  opened(transport: T): Connection<T> {
    this.connections += 1;
    const t = this.clock();
    const conn: Connection<T> = {
      id: this.connections,
      transport,
      openedAt: t,
      base: this.#kept.start,
      cursor: this.#kept.start,
      startSent: false,
      marksSent: new Set(),
      healthy: false,
      failure: undefined,
      dead: false,
      pings: [],
      nextPing: 1,
      pingOutAt: undefined,
      lastSent: t,
      lastRecv: t,
    };
    this.#finalPoint = this.#kept.start;
    this.conn = conn;
    return conn;
  }

  /**
   * Everything not yet written on `conn`, in order. Byte messages are views of the kept
   * audio: send them before the next `addAudio`.
   */
  takeOutgoing(conn: Connection<T>): Array<string | Uint8Array> {
    if (conn !== this.conn || this.closed) return [];
    const out: Array<string | Uint8Array> = [];
    if (!conn.startSent) {
      out.push(this.startWire);
      conn.startSent = true;
    }
    if (conn.pings.length) {
      out.push(...conn.pings);
      conn.pings = [];
    }
    if (conn.cursor < this.#kept.start) conn.cursor = this.#kept.start; // the cap released it
    for (const mark of this.#marks) {
      if (conn.marksSent.has(mark.id)) continue;
      if (mark.pos > conn.cursor) this.#audioTo(conn, mark.pos, out);
      out.push(mark.kind === 'finalize' ? '{"type":"finalize"}' : '');
      conn.marksSent.add(mark.id);
    }
    this.#audioTo(conn, this.position, out);
    if (out.length) conn.lastSent = this.clock();
    return out;
  }

  #audioTo(conn: Connection<T>, end: number, out: Array<string | Uint8Array>): void {
    while (conn.cursor < end) {
      const upto = Math.min(end, conn.cursor + this.maxMessage);
      out.push(this.#kept.view(conn.cursor, upto));
      conn.cursor = upto;
    }
  }

  // ---------------------------------------------------------------- reading

  /** Handles a server message. True when the connection should be closed now (an error). */
  onText(conn: Connection<T>, text: string): boolean {
    if (conn !== this.conn || this.closed) return false;
    conn.lastRecv = this.clock();
    conn.pingOutAt = undefined; // any message shows the path works
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      message = undefined;
    }
    if (!isObject(message)) {
      this.debug('ignoring a message that is not a JSON object');
      return false;
    }
    const code = num(message.error_code);
    if (code) {
      conn.failure = makeStreamError(message, code);
      this.debug('error message', { connection: conn.id, status: code, errorType: message.error_type });
      return true;
    }
    conn.healthy = true;
    const offset = (conn.base * 1000) / this.bytesPerSecond;
    if (typeof message.type === 'string') {
      if (message.type !== 'pong') {
        this.events.push({ type: 'model_event', kind: message.type, data: shiftFields(message, offset) });
      }
      return false;
    }
    const finalMs = num(message.final_audio_proc_ms);
    const totalMs = num(message.total_audio_proc_ms);
    if (finalMs !== undefined) this.#advance(conn, finalMs);
    const finalAt = finalMs === undefined ? undefined : Math.round(finalMs + offset);
    const totalAt = totalMs === undefined ? undefined : Math.round(totalMs + offset);
    const finished = message.finished === true;
    if (Array.isArray(message.tokens)) this.#readTokens(message.tokens, offset, finalAt, totalAt, finished);
    if (finished) {
      this.finished = true;
      this.events.push({ type: 'finished', transcript: this.transcript });
      this.#release();
    }
    return false;
  }

  #readTokens(
    tokens: unknown[],
    offset: number,
    finalAudioMs: number | undefined,
    totalAudioMs: number | undefined,
    finished: boolean,
  ): void {
    let run: Token[] = [];
    const flush = () => {
      if (!run.length) return;
      let final = '';
      let partial = '';
      for (const t of run) {
        if (t.is_final) final += t.text;
        else partial += t.text;
      }
      const event: TranscriptEvent = {
        type: 'transcript',
        tokens: run,
        final,
        partial,
        finalAudioMs,
        totalAudioMs,
      };
      this.events.push(event);
      run = [];
    };
    for (const raw of tokens) {
      if (!isObject(raw) || typeof raw.text !== 'string') continue;
      const text = raw.text;
      if (text === '<end>' || text === '<fin>') {
        flush();
        const turn = this.#turn.join('');
        if (text === '<end>') {
          this.events.push({ type: 'end_of_turn', transcript: turn });
          this.#turn = [];
        } else {
          this.events.push({ type: 'finalized', transcript: turn });
          const i = this.#marks.findIndex((m) => m.kind === 'finalize');
          if (i >= 0) this.#marks.splice(i, 1);
        }
        continue;
      }
      const token = makeToken(raw, text, offset);
      run.push(token);
      if (token.is_final) {
        this.#all.push(text);
        this.#turn.push(text);
      }
    }
    flush();
    if (tokens.length === 0 && !finished) {
      // Only moves the final point, or clears partial words shown before.
      this.events.push({
        type: 'transcript',
        tokens: [],
        final: '',
        partial: '',
        finalAudioMs,
        totalAudioMs,
      });
    }
  }

  /** Moves the final point and releases the audio before it. */
  #advance(conn: Connection<T>, finalMs: number): void {
    const bytes = Math.floor((finalMs * this.bytesPerSecond) / 1000);
    let point = conn.base + Math.floor(bytes / this.frame) * this.frame;
    point = Math.min(point, conn.cursor);
    if (point <= this.#finalPoint) return;
    this.#finalPoint = point;
    this.#kept.dropTo(point);
  }

  // ---------------------------------------------------------------- connections ending

  /** A connection ended. Decide: done, failed for good, or reconnect. */
  onClose(conn: Connection<T>, code: number, reason: string): Decision {
    if (conn !== this.conn) return DONE; // an old connection; the decision was taken
    this.conn = undefined;
    if (this.over) return DONE;
    let error: BakbakError;
    if (conn.failure) {
      error = conn.failure;
    } else if (conn.dead) {
      error = new APIConnectionError(
        `The stream stopped answering: no reply to a heartbeat ping within ${(2 * (this.heartbeatInterval ?? 0)) / 1000} s.`,
      );
    } else if (code === 1008 || code === 1009) {
      error = new WebSocketClosedError(
        `The server closed the stream with code ${code}${reason ? `: ${reason}` : ''}.`,
        { closeCode: code, retryable: false },
      );
    } else {
      error = new APIConnectionError(`The connection closed before the stream finished (code ${code}).`);
    }
    const healthy = conn.healthy || this.clock() - conn.openedAt >= HEALTHY_AFTER_MS;
    return this.#afterFailure(error, healthy);
  }

  /** Opening a connection failed. */
  onConnectFailed(error: BakbakError): Decision {
    if (this.closed || this.error) return DONE;
    return this.#afterFailure(error, false);
  }

  #afterFailure(error: BakbakError, healthy: boolean): Decision {
    if (!error.retryable) {
      this.fail(error);
      return FAIL;
    }
    if (healthy) {
      this.failures = 0;
      this.reconnects += 1;
      this.debug('connection lost; reconnecting now', { error: error.message });
      return { action: 'reconnect', delay: 0 };
    }
    this.failures += 1;
    if (this.failures > this.maxRetries) {
      this.fail(error);
      return FAIL;
    }
    this.reconnects += 1;
    const delay = retryDelayMs(error, this.failures);
    this.debug('connection failed; retrying', {
      error: error.message,
      retry: this.failures,
      delayMs: Math.round(delay),
    });
    return { action: 'reconnect', delay };
  }

  /** The stream failed for good. */
  fail(error: BakbakError): void {
    if (this.error === undefined && !this.closed) {
      this.error = error;
      this.#release();
    }
  }

  // ---------------------------------------------------------------- heartbeat (§12.5)

  /**
   * Queues a ping on `conn` if one is due, or marks it dead. Returns the milliseconds until
   * the next check (undefined: no heartbeat, or nothing more to do).
   */
  heartbeat(conn: Connection<T>): number | undefined {
    const interval = this.heartbeatInterval;
    if (interval === undefined || conn !== this.conn || this.closed || conn.dead) return undefined;
    const t = this.clock();
    if (conn.pingOutAt !== undefined) {
      if (t - conn.pingOutAt >= 2 * interval) {
        conn.dead = true;
        return undefined;
      }
      return conn.pingOutAt + 2 * interval - t;
    }
    const due = Math.min(conn.lastSent, conn.lastRecv) + interval;
    if (t >= due) {
      conn.pings.push(`{"type":"ping","id":${conn.nextPing}}`);
      conn.nextPing += 1;
      conn.pingOutAt = t;
      return interval;
    }
    return due - t;
  }

  popEvent(): STTEvent | undefined {
    return this.events.shift();
  }
}

function makeToken(entry: Record<string, unknown>, text: string, offset: number): Token {
  const start = num(entry.start_ms);
  const end = num(entry.end_ms);
  const token: Token = {
    text,
    is_final: entry.is_final === true,
    start_ms: start === undefined ? undefined : Math.round(start + offset),
    end_ms: end === undefined ? undefined : Math.round(end + offset),
    confidence:
      typeof entry.confidence === 'number' && Number.isFinite(entry.confidence)
        ? entry.confidence
        : undefined,
    language: typeof entry.language === 'string' ? entry.language : undefined,
  };
  return token;
}

function shiftFields(message: Record<string, unknown>, offset: number): Record<string, unknown> {
  const data = { ...message };
  if (offset) {
    for (const name of TIME_FIELDS) {
      const value = data[name];
      if (typeof value === 'number' && Number.isFinite(value)) data[name] = Math.round(value + offset);
    }
  }
  return data;
}
