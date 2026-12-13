import type { Config, RequestOptions } from '../core/config';
import { APIError, BakbakError, isObject } from '../core/errors';
import { Attempt, fetchOk, retriesOf, timeoutOf, toSDKError, waitToRetry } from '../core/http';
import { encodeForm, readFile } from '../stt/multipart';
import { type STTStreamOptions, TranscriptionStream } from '../stt/stream';
import type { Segment, STTStreamParams, TranscribeParams, Transcription } from '../types';

const DEFAULT_MODEL = 'k1';
const DEFAULT_HEARTBEAT_MS = 5_000;
/**
 * fetch cannot tell when an upload ends, and the read timeout runs from there (BEHAVIOR.md
 * §12.2): each attempt's allowance grows by the time the body takes at this slow rate.
 */
const SLOW_UPLOAD_BYTES_PER_SECOND = 100_000;

function transcription(res: Response, text: string): Transcription {
  const requestId = res.headers.get('x-request-id') ?? undefined;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!isObject(body) || typeof body.transcript !== 'string') {
    throw new APIError('The API returned a transcription the SDK cannot read.', {
      status: res.status,
      requestId,
      body: body ?? (text || undefined),
    });
  }
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined);
  return {
    transcript: body.transcript,
    status: str(body.status),
    language: str(body.language),
    duration_ms: int(body.duration_ms),
    segments: Array.isArray(body.segments) ? (body.segments.filter(isObject) as Segment[]) : [],
    requestId,
    body,
  };
}

function heartbeatMs(value: number | null | undefined): number | undefined {
  if (value === undefined) return DEFAULT_HEARTBEAT_MS;
  if (value === null || value === 0) return undefined;
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new BakbakError(
      `heartbeatInterval must be a positive number of milliseconds, or null; got ${value}.`,
    );
  }
  return value;
}

/** `client.stt`: speech to text with k1. */
export class STT {
  #cfg: Config;

  /** @internal */
  constructor(cfg: Config) {
    this.#cfg = cfg;
  }

  /**
   * Transcribes a whole WAV or MP3 file, up to 32 MiB (`POST /transcribe`). Sends `model:
   * 'k1'` unless another is named. Retries connection failures, timeouts and retryable
   * statuses; the form is built once and sent unchanged on every attempt.
   *
   * ```ts
   * const result = await client.stt.transcribe({ file: await readFile('call.wav'), language: 'hi' });
   * console.log(result.transcript);
   * ```
   */
  async transcribe(params: TranscribeParams, options?: RequestOptions): Promise<Transcription> {
    const cfg = this.#cfg;
    const { file, filename, model, language, style, ...rest } = params;
    const [data, name] = await readFile(file, filename);
    const fields = new Map<string, unknown>([['model', model || DEFAULT_MODEL]]);
    if (language != null) fields.set('language', language);
    if (style != null) fields.set('style', style);
    for (const [key, value] of Object.entries(rest)) if (value != null) fields.set(key, value);
    for (const [key, value] of Object.entries(options?.extraBody ?? {}))
      if (value != null) fields.set(key, value);
    const { body, contentType } = encodeForm(data, name, [...fields]);
    const timeout = timeoutOf(cfg, options) + (body.length / SLOW_UPLOAD_BYTES_PER_SECOND) * 1000;
    const maxRetries = retriesOf(cfg, options);
    const signal = options?.signal;
    for (let retry = 0; ; retry++) {
      const attempt = new Attempt(timeout, signal);
      try {
        const res = await fetchOk(
          cfg,
          { method: 'POST', path: '/transcribe', body, contentType, accept: 'application/json' },
          options,
          attempt,
        );
        const result = transcription(res, await res.text());
        cfg.logger?.debug?.('transcribe: done', {
          requestId: result.requestId,
          bytes: data.length,
          durationMs: result.duration_ms,
        });
        return result;
      } catch (thrown) {
        const err = toSDKError(thrown, attempt, signal, cfg.apiKey);
        attempt.dispose();
        if (!(await waitToRetry(cfg, err, retry, maxRetries, signal, 'transcribe'))) throw err;
      } finally {
        attempt.dispose();
      }
    }
  }

  /**
   * A real-time transcription stream (`/v1/speech-to-text/stream`). Nothing is opened until
   * `connect()` or the first `send()`. The start message carries `model`, `audio_format`,
   * `sample_rate` and `num_channels` always (defaults `k1`, `pcm_s16le`, 16000, 1).
   */
  stream(params: STTStreamParams = {}, options: STTStreamOptions = {}): TranscriptionStream {
    const start: Record<string, unknown> = {
      model: DEFAULT_MODEL,
      audio_format: 'pcm_s16le',
      sample_rate: 16_000,
      num_channels: 1,
    };
    for (const [key, value] of Object.entries({ ...params, ...options.extraBody })) {
      if (value !== undefined && value !== null) start[key] = value;
    }
    delete start.api_key;
    const maxRetries = options.maxRetries ?? this.#cfg.maxRetries;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new BakbakError(`maxRetries must be a non-negative integer, got ${maxRetries}.`);
    }
    return new TranscriptionStream(this.#cfg, start, {
      heartbeatInterval: heartbeatMs(options.heartbeatInterval),
      maxRetries,
      signal: options.signal,
    });
  }
}
