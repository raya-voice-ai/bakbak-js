/** A language code. Known values are listed; any other string is passed through to the API. */
export type Language =
  | 'hi'
  | 'mr'
  | 'te'
  | 'kn'
  | 'bn'
  | 'as'
  | 'gu'
  | 'ne'
  | 'ml'
  | 'ta'
  | 'pa'
  | 'en'
  | 'en-in'
  | 'en-us'
  | (string & {});

/** A model: `standard` (the API's default) or `m1`. Must match the voice's model. */
export type Model = 'standard' | 'm1' | (string & {});

/** Audio container. Streaming (SSE and WebSocket) accepts only `raw`. */
export type Container = 'raw' | 'wav' | 'mp3' | (string & {});

/** Raw sample encoding, mono. Required for `raw` and `wav`; omit it for `mp3`. */
export type Encoding = 'pcm_f32le' | 'pcm_s16le' | 'pcm_mulaw' | 'pcm_alaw' | (string & {});

/** Samples per second. The API's default is 24000. */
export type SampleRate = 8000 | 16000 | 22050 | 24000 | (number & {});

/** The `output_format` request field. */
export interface OutputFormat {
  container: Container;
  encoding?: Encoding | undefined;
  sample_rate?: SampleRate | undefined;
}

/**
 * A synthesis request, in the API's own field names. Without `output_format` the
 * whole-file endpoint returns 24 kHz WAV and the streams send 24 kHz 32-bit float PCM.
 */
export interface TTSParams {
  /** 1 to 5,000 characters. Hindi must be in Devanagari. */
  text: string;
  /** A voice id from `client.voices.list()`. */
  voice_id: string;
  language: Language;
  model?: Model | undefined;
  /**
   * 0.5 to 1.5; default 1.0. Changes `standard` voices only: `m1` voices accept it and speak
   * at their own pace.
   */
  speed?: number | undefined;
  output_format?: OutputFormat | undefined;
}

/** Request fields a WebSocket handle or context applies to every request it sends. */
export type TTSDefaults = Partial<Omit<TTSParams, 'text'>>;

/** One voice of the catalog. */
export interface Voice {
  id: string;
  name: string;
  language: Language;
  model: Model;
  [field: string]: unknown;
}

/** The voice catalog, after the client-side `model`/`language` filters. */
export interface VoiceList {
  voices: Voice[];
  count: number;
}

/** Client-side filters of `client.voices.list()`. */
export interface VoiceFilter {
  model?: Model | undefined;
  language?: Language | undefined;
}

// ---------------------------------------------------------------- speech to text

/** A speech-to-text model. `k1` is the default the SDK sends. */
export type STTModel = 'k1' | (string & {});

/** A language k1 transcribes. Any other string is passed through (the API answers 422). */
export type STTLanguage =
  | 'as'
  | 'bn'
  | 'en'
  | 'gu'
  | 'hi'
  | 'kn'
  | 'ml'
  | 'mr'
  | 'or'
  | 'pa'
  | 'ta'
  | 'te'
  | (string & {});

/** The script k1 writes: `formatted` (the default), `mixed`, `native` or `auto`. */
export type STTStyle = 'formatted' | 'mixed' | 'native' | 'auto' | (string & {});

/** Raw audio a real-time stream accepts. */
export type STTAudioFormat = 'pcm_s16le' | 'pcm_f32le' | 'mulaw' | 'alaw' | (string & {});

/** Audio for `client.stt.transcribe()`: bytes, or a `Blob`/`File`. */
export type AudioFile = Blob | ArrayBuffer | ArrayBufferView;

/** `client.stt.transcribe()`: a whole WAV or MP3 file, up to 32 MiB. */
export interface TranscribeParams {
  file: AudioFile;
  /**
   * The name sent with the file. Defaults to a `File`'s name, else `audio.wav` or `audio.mp3`
   * by the bytes. The server reads only the bytes; the name is for its logs.
   */
  filename?: string | undefined;
  /** `k1` (the default). */
  model?: STTModel | undefined;
  /** The audio's language, if known; k1 detects it otherwise. */
  language?: STTLanguage | undefined;
  style?: STTStyle | undefined;
}

/** A stretch of a transcription, by utterance. */
export interface Segment {
  start_ms: number;
  end_ms: number;
  text: string;
  language?: string | undefined;
  [field: string]: unknown;
}

/** The result of `client.stt.transcribe()`, under the API's field names. */
export interface Transcription {
  transcript: string;
  status: string | undefined;
  language: string | undefined;
  duration_ms: number | undefined;
  segments: Segment[];
  /** `X-Request-Id`; quote it to support. */
  requestId: string | undefined;
  /** The response as parsed JSON, with any field the SDK does not model. */
  body: Record<string, unknown>;
}

/** k1's options in a stream's start message. */
export interface K1Options {
  style?: STTStyle | undefined;
  /** Model events (`speech_start`, `utterance`, `turn`) as `model_event` events. */
  events?: boolean | undefined;
  [option: string]: unknown;
}

/** The start message of a real-time stream, in the API's field names. */
export interface STTStreamParams {
  model?: STTModel | undefined;
  /** `pcm_s16le` (the default), `pcm_f32le`, `mulaw` or `alaw`. */
  audio_format?: STTAudioFormat | undefined;
  /** 8000 to 48000; default 16000. */
  sample_rate?: number | undefined;
  /** 1 (the default) or 2, interleaved. */
  num_channels?: number | undefined;
  language_hints?: STTLanguage[] | undefined;
  language_hints_strict?: boolean | undefined;
  /** An `end_of_turn` event at each end of a turn. */
  enable_endpoint_detection?: boolean | undefined;
  /** 500 to 3000. */
  max_endpoint_delay_ms?: number | undefined;
  k1?: K1Options | undefined;
}

/** A recognised word or piece of one, under the API's field names. */
export interface Token {
  text: string;
  is_final: boolean;
  /** On the stream's timeline: milliseconds of the audio sent, across reconnects. */
  start_ms?: number | undefined;
  end_ms?: number | undefined;
  confidence?: number | undefined;
  language?: string | undefined;
}

/** New words. */
export interface TranscriptEvent {
  type: 'transcript';
  /** This message's tokens (`<end>` and `<fin>` excluded). */
  tokens: Token[];
  /** The text of its final tokens, joined. Final text never changes. */
  final: string;
  /** The text of its non-final tokens, joined; it replaces the previous `partial`. */
  partial: string;
  /** Audio up to here is final. */
  finalAudioMs: number | undefined;
  /** Audio processed so far. */
  totalAudioMs: number | undefined;
}

/** The speaker finished a turn (with `enable_endpoint_detection`). */
export interface EndOfTurnEvent {
  type: 'end_of_turn';
  /** The final text of the turn. */
  transcript: string;
}

/** The answer to `finalize()`: everything sent before it is final. */
export interface FinalizedEvent {
  type: 'finalized';
  /** The final text of the current turn so far (a finalize does not end the turn). */
  transcript: string;
}

/** The last event, after `end()`. */
export interface FinishedEvent {
  type: 'finished';
  /** All final text of the stream. */
  transcript: string;
}

/** A message from the model with a `type`, e.g. `speech_start` (with `k1: { events: true }`). */
export interface ModelEvent {
  type: 'model_event';
  kind: string;
  /** The message, with its `audio_ms`, `start_ms` and `end_ms` on the stream's timeline. */
  data: Record<string, unknown>;
}

/** An event of a real-time stream. */
export type STTEvent = TranscriptEvent | EndOfTurnEvent | FinalizedEvent | FinishedEvent | ModelEvent;
