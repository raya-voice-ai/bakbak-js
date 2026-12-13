// Transcribe a whole WAV or MP3 file with k1.
//   BAKBAK_API_KEY=… npx tsx examples/stt-file.ts call.wav [language]
// Without a file, it transcribes a sentence Bakbak speaks first.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Bakbak } from 'bakbak';
import { language, model, voice_id } from './_env.ts';

const client = new Bakbak();
const [path, lang] = process.argv.slice(2);

const result = path
  ? await client.stt.transcribe({ file: await readFile(path), filename: basename(path), language: lang })
  : await client.stt.transcribe({
      file: (
        await client.tts.generate({
          text: 'नमस्ते, मेरा पैकेज आज शाम तक पहुँच जाएगा।',
          voice_id,
          language,
          model,
          output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 16000 },
        })
      ).data,
      language,
    });

console.log(result.transcript);
for (const s of result.segments) console.log(`  [${s.start_ms}-${s.end_ms} ms] ${s.text}`);
console.log(`language=${result.language} duration_ms=${result.duration_ms} request=${result.requestId}`);
