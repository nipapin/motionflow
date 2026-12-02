import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

function load(file) {
  const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
  const exports = {};
  new Function('exports', outputText)(exports);
  return exports;
}

const { galVoiceoverCatalog, resolveGalVoiceoverInput } = load('lib/gal-voiceover.ts');
const { wavDuration } = load('lib/gal-voiceover-audio.ts');

test('every Gemini voice returned to Gal has a playable preview file', () => {
  assert.equal(galVoiceoverCatalog.length, 30);
  assert.equal(new Set(galVoiceoverCatalog.map(voice => voice.id)).size, 30);
  for (const voice of galVoiceoverCatalog) {
    const audio = readFileSync(new URL('../public' + voice.previewPath, import.meta.url));
    assert.ok(audio.length > 1024, voice.id);
    assert.ok(audio.subarray(0, 3).toString() === 'ID3' || (audio[0] === 255 && (audio[1] & 224) === 224), voice.id);
  }
});

test('Gemini sends voice and trimmed directions separately and rejects invalid settings', () => {
  assert.deepEqual(resolveGalVoiceoverInput({ voice_id: 'Kore', style: ' Calm ' }, 'Hello'), {
    input: { text: 'Hello', voice: 'Kore', style: 'Calm', output_format: 'wav' },
  });
  assert.deepEqual(resolveGalVoiceoverInput({ voice_id: 'Kore' }, 'Hello').input, {
    text: 'Hello', voice: 'Kore', output_format: 'wav',
  });
  assert.ok(resolveGalVoiceoverInput({ voice_id: 'unlisted' }, 'Hello').error);
  assert.ok(resolveGalVoiceoverInput({ voice_id: 'Kore', style: 'x'.repeat(301) }, 'Hello').error);
});

function chunk(name, body) {
  const head = Buffer.alloc(8);
  head.write(name);
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
}

test('WAV duration uses the PCM byte rate with intervening chunks and rejects incomplete delivery', () => {
  const format = Buffer.alloc(16);
  format.writeUInt16LE(1, 0);
  format.writeUInt16LE(1, 2);
  format.writeUInt32LE(24000, 4);
  format.writeUInt32LE(48000, 8);
  format.writeUInt16LE(2, 12);
  format.writeUInt16LE(16, 14);
  const chunks = Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', format), chunk('JUNK', Buffer.from('x')), chunk('data', Buffer.alloc(12000))]);
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(chunks.length, 4);
  const wave = Buffer.concat([header, chunks]);
  assert.equal(wavDuration(wave), 0.25);
  assert.equal(wavDuration(wave.subarray(0, -1)), undefined);
  assert.equal(wavDuration(Buffer.from('invalid audio')), undefined);
});
