// Transcribe audio in real time over the k1 stream.
//   BAKBAK_API_KEY=… npx tsx examples/stt-realtime.ts call.wav
// The WAV must be 16-bit PCM (8 to 48 kHz, mono or stereo). It is sent at real-time pace, 20 ms
// at a time, as a microphone or a phone call would send it, and the text is printed as it
// arrives: final words plainly, the words still being decided in brackets. Without a file, it
// streams a sentence Bakbak speaks first.
import { readFile } from 'node:fs/promises';
import { Bakbak } from 'bakbak';
import { language, model, voice_id } from './_env.ts';

const client = new Bakbak();
const path = process.argv[2];
const wav = path
  ? new Uint8Array(await readFile(path))
  : (
      await client.tts.generate({
        text: 'नमस्ते, मेरा पैकेज आज शाम तक पहुँच जाएगा। क्या आप समय बदल सकते हैं?',
        voice_id,
        language,
        model,
        output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 16000 },
      })
    ).data;

// Find the fmt and data chunks of the WAV.
const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
let rate = 16000;
let channels = 1;
let pcm = wav.subarray(44);
for (let at = 12; at + 8 <= wav.length; ) {
  const id = String.fromCharCode(...wav.subarray(at, at + 4));
  const size = view.getUint32(at + 4, true);
  if (id === 'fmt ') {
    channels = view.getUint16(at + 10, true);
    rate = view.getUint32(at + 12, true);
    if (view.getUint16(at + 22, true) !== 16) throw new Error('this example sends 16-bit PCM WAV files');
  } else if (id === 'data') {
    pcm = wav.subarray(at + 8, at + 8 + size);
    break;
  }
  at += 8 + size + (size % 2);
}

const stream = client.stt.stream({
  sample_rate: rate,
  num_channels: channels,
  language_hints: [language],
  enable_endpoint_detection: true,
});
await stream.connect(); // before the first audio, so it pays no handshake

const step = ((rate * channels * 2) / 1000) * 20;
const microphone = (async () => {
  for (let i = 0; i < pcm.length; i += step) {
    stream.send(pcm.subarray(i, i + step));
    await new Promise((r) => setTimeout(r, 20));
  }
  stream.end();
})();

for await (const event of stream) {
  if (event.type === 'transcript') process.stdout.write(`\r${stream.transcript}[${event.partial}]`);
  else if (event.type === 'end_of_turn') console.log(`\n— end of turn: ${JSON.stringify(event.transcript)}`);
  else if (event.type === 'finished') console.log(`\n${event.transcript}`);
}
await microphone;
