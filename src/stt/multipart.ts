/**
 * The `/transcribe` form (BEHAVIOR.md §12.2), built once as bytes: the file part, then the
 * fields in order. Built by the SDK rather than with `FormData` so every runtime sends the
 * same bytes, with a known length, and every retry sends them unchanged.
 */
import { BakbakError } from '../core/errors';
import type { AudioFile } from '../types';

const encoder = new TextEncoder();

/** `audio.wav`, `audio.mp3` or `audio`, by the bytes. */
export function audioName(data: Uint8Array): string {
  const ascii = (from: number, to: number) => String.fromCharCode(...data.subarray(from, to));
  if (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio.wav';
  if (data.length >= 3 && ascii(0, 3) === 'ID3') return 'audio.mp3';
  if (data.length >= 2 && data[0] === 0xff && ((data[1] as number) & 0xe0) === 0xe0) return 'audio.mp3';
  return 'audio';
}

/** The file part's content type, by the name's extension. */
export function contentTypeFor(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  return 'application/octet-stream';
}

/** The file's bytes (a copy only when the input is not already a plain byte view) and its name. */
export async function readFile(file: AudioFile, filename: string | undefined): Promise<[Uint8Array, string]> {
  let data: Uint8Array;
  let own: string | undefined;
  if (typeof Blob !== 'undefined' && file instanceof Blob) {
    data = new Uint8Array(await file.arrayBuffer());
    const name = (file as { name?: unknown }).name;
    if (typeof name === 'string' && name) own = name.split(/[\\/]/).pop();
  } else if (file instanceof ArrayBuffer) {
    data = new Uint8Array(file);
  } else if (ArrayBuffer.isView(file)) {
    data = new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
  } else {
    throw new BakbakError('file must be a Blob or File, an ArrayBuffer, or a Uint8Array (or Buffer).');
  }
  if (data.length === 0) throw new BakbakError('The audio file is empty.');
  return [data, filename || own || audioName(data)];
}

/** Quotes a name for a Content-Disposition parameter as browsers do. */
function quote(value: string): string {
  return value.replace(/"/g, '%22').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The form's bytes and its `Content-Type`. */
export function encodeForm(
  data: Uint8Array,
  filename: string,
  fields: Array<[string, unknown]>,
): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const boundary = `bakbak-${randomHex(16)}`;
  const parts: Uint8Array[] = [
    encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quote(filename)}"\r\n` +
        `Content-Type: ${contentTypeFor(filename)}\r\n\r\n`,
    ),
    data,
  ];
  for (const [name, value] of fields) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    parts.push(
      encoder.encode(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="${quote(name)}"\r\n\r\n${text}`,
      ),
    );
  }
  parts.push(encoder.encode(`\r\n--${boundary}--\r\n`));
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.length;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}
