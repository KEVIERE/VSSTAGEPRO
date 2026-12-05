// Leitor de letra: o WAV da faixa Guia (dezenas de MB) ia ao processo principal numa mensagem só e
// segurava a tela de 159 a 188 ms por música. Agora vai em partes de 1 a 2 MB, com a tela livre
// entre elas; o principal junta as partes num arquivo temporário (lyricsWavFiles.js), o leitor lê
// o arquivo (lyricsReader.transcribe com caminho) e o arquivo sai no fim, também em erro.
// Programa antigo, sem as funções de partes: a tela manda a mensagem única, como antes.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const { createLyricsWavFiles } = require('../desktop/lyricsWavFiles.js');
const { transcribeLyricsWav, LYRICS_WAV_PART_BYTES } = await import('../src/lib/lyricsWavSend.ts');

const MB = 1024 * 1024;
const dirs = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-letra-teste-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const bytes = (n, seed = 7) => {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = x >>> 24; }
  return out;
};

/** Programa novo de mentira: guarda cada parte como chegou e junta no "principal". */
function fakeDesk({ withParts = true } = {}) {
  const calls = [];
  const parts = [];
  const desk = {
    lyricsTranscribe: async (wav, opts) => { calls.push(['one', wav, opts]); return { segments: [], seconds: 1 }; },
  };
  if (withParts) {
    desk.lyricsWavBegin = async () => { calls.push(['begin']); return 'cod1'; };
    desk.lyricsWavPart = async (id, part) => { calls.push(['part', id]); parts.push(part); return parts.reduce((s, p) => s + p.byteLength, 0); };
    desk.lyricsTranscribeFile = async (id, opts) => { calls.push(['file', id, opts]); return { segments: [{ text: 'ok' }], seconds: 2 }; };
  }
  return { desk, calls, parts };
}

// ---------------------------------------------------------------- tela (lyricsWavSend.ts)

test('tela: o WAV de 46 MB vai em partes de 1 a 2 MB, cada uma num buffer só dela, e chega igual', async () => {
  const wav = bytes(46 * MB + 321);
  const { desk, calls, parts } = fakeDesk();
  let steps = 0;
  const res = await transcribeLyricsWav(desk, wav.buffer, { separate: false }, { step: async () => { steps++; } });
  assert.deepEqual(res, { segments: [{ text: 'ok' }], seconds: 2 });
  assert.equal(parts.length, Math.ceil(wav.byteLength / LYRICS_WAV_PART_BYTES));
  assert.ok(LYRICS_WAV_PART_BYTES >= 1 * MB && LYRICS_WAV_PART_BYTES <= 2 * MB);
  for (const [i, p] of parts.entries()) {
    // ArrayBuffer próprio: uma vista sobre o WAV inteiro levaria os 46 MB em cada mensagem
    assert.ok(p instanceof ArrayBuffer, `parte ${i} é um ArrayBuffer`);
    assert.ok(p.byteLength <= 2 * MB, `parte ${i} com ${p.byteLength} bytes`);
    if (i < parts.length - 1) assert.ok(p.byteLength >= 1 * MB, `parte ${i} com ${p.byteLength} bytes`);
  }
  const joined = new Uint8Array(wav.byteLength);
  let at = 0;
  for (const p of parts) { joined.set(new Uint8Array(p), at); at += p.byteLength; }
  assert.equal(at, wav.byteLength);
  assert.ok(Buffer.from(joined).equals(Buffer.from(wav)), 'o principal recebe os mesmos bytes');
  // a tela ganha a vez depois de cada parte; a letra é pedida uma vez, no fim, pelo código do envio
  assert.equal(steps, parts.length);
  assert.deepEqual(calls[0], ['begin']);
  assert.deepEqual(calls.at(-1), ['file', 'cod1', { separate: false }]);
  assert.ok(calls.slice(1, -1).every((c) => c[0] === 'part' && c[1] === 'cod1'));
  assert.equal(calls.filter((c) => c[0] === 'one').length, 0, 'a mensagem única não é usada');
});

test('tela: programa antigo (sem as funções de partes) manda a mensagem única, como antes', async () => {
  const wav = bytes(3 * MB).buffer;
  const { desk, calls } = fakeDesk({ withParts: false });
  const res = await transcribeLyricsWav(desk, wav, { separate: false }, { step: async () => {} });
  assert.deepEqual(res, { segments: [], seconds: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'one');
  assert.equal(calls[0][1], wav, 'o mesmo WAV, sem cópia');
  assert.deepEqual(calls[0][2], { separate: false });
  assert.deepEqual(await transcribeLyricsWav({}, wav, {}), { why: 'unsupported' });
});

test('tela: o Play no meio do envio para entre as partes e não pede a letra (não é falha)', async () => {
  const wav = bytes(10 * MB).buffer;
  const { desk, calls, parts } = fakeDesk();
  let playing = false;
  const res = await transcribeLyricsWav(desk, wav, { separate: false }, {
    step: async () => { if (parts.length === 2) playing = true; },
    stop: () => playing,
  });
  assert.deepEqual(res, { why: 'canceled' });
  assert.equal(parts.length, 2);
  assert.equal(calls.filter((c) => c[0] === 'file').length, 0);
});

test('tela: sem passo injetado, cada parte sai numa tarefa nova (a tela desenha entre elas)', async () => {
  const wav = bytes(5 * MB).buffer;
  const { desk, parts } = fakeDesk();
  // conta as voltas do laço de eventos durante o envio: com as partes todas na mesma tarefa
  // (só microtarefas), o contador não andaria
  let ticks = 0;
  let on = true;
  const spin = () => { if (!on) return; ticks++; setImmediate(spin); };
  setImmediate(spin);
  const seen = [];
  const origPart = desk.lyricsWavPart;
  desk.lyricsWavPart = async (id, p) => { seen.push(ticks); return origPart(id, p); };
  await transcribeLyricsWav(desk, wav, { separate: false });
  on = false;
  assert.equal(parts.length, Math.ceil((5 * MB) / LYRICS_WAV_PART_BYTES));
  assert.ok(parts.length >= 3);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] > seen[i - 1], `parte ${i} numa volta nova (${seen.join(',')})`);
});

test('tela: a leitura da letra usa o envio em partes e para com o Play', () => {
  const src = read('src/lib/useReferenceAutoSync.ts');
  assert.match(src, /import \{ transcribeLyricsWav \} from '@\/lib\/lyricsWavSend';/);
  assert.match(src, /const res = await transcribeLyricsWav\(desk, wav, \{ separate: false \}, \{ stop \}\);/);
  assert.doesNotMatch(src, /desk\.lyricsTranscribe!\(/);
});

// ---------------------------------------------------------------- principal (lyricsWavFiles.js)

test('principal: as partes viram um arquivo igual ao WAV, que sai depois da leitura', async () => {
  const dir = tmpDir();
  const files = createLyricsWavFiles({ dir });
  const wav = bytes(5 * MB + 17, 3);
  const id = await files.begin();
  assert.match(id, /^[0-9a-f]{32}$/);
  // ArrayBuffer (o que a tela manda), Uint8Array com deslocamento e Buffer
  const a = wav.slice(0, 2 * MB).buffer;
  const b = new Uint8Array(wav.buffer, 2 * MB, 2 * MB);
  const c = Buffer.from(wav.buffer, 4 * MB);
  assert.equal(await files.part(id, a), 2 * MB);
  assert.equal(await files.part(id, b), 4 * MB);
  assert.equal(await files.part(id, c), wav.byteLength);
  let seenPath = null;
  const res = await files.withFile(id, async (file) => {
    seenPath = file;
    assert.equal(path.dirname(file), dir);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'só o usuário lê');
    assert.ok(fs.readFileSync(file).equals(Buffer.from(wav)));
    return { segments: [1], seconds: 3 };
  });
  assert.deepEqual(res, { segments: [1], seconds: 3 });
  assert.equal(fs.existsSync(seenPath), false, 'o arquivo sai no fim');
  assert.equal(files.pending(), 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('principal: partes mandadas sem esperar a anterior entram na ordem', async () => {
  const dir = tmpDir();
  const files = createLyricsWavFiles({ dir });
  const wav = bytes(40 * 64 * 1024, 11);
  const id = await files.begin();
  const sends = [];
  for (let at = 0; at < wav.byteLength; at += 64 * 1024) sends.push(files.part(id, wav.slice(at, at + 64 * 1024).buffer));
  await Promise.all(sends);
  await files.withFile(id, async (file) => { assert.ok(fs.readFileSync(file).equals(Buffer.from(wav))); });
});

test('principal: erro na leitura também apaga o arquivo; código desconhecido não lê nada', async () => {
  const dir = tmpDir();
  const files = createLyricsWavFiles({ dir });
  const id = await files.begin();
  await files.part(id, bytes(1000).buffer);
  await assert.rejects(files.withFile(id, async () => { throw new Error('leitor caiu'); }), /leitor caiu/);
  assert.deepEqual(fs.readdirSync(dir), []);
  let called = false;
  assert.deepEqual(await files.withFile(id, async () => { called = true; }), { why: 'lyrics_wav_unknown' });
  assert.equal(called, false);
  await assert.rejects(files.part('nao-existe', bytes(10).buffer), /lyrics_wav_unknown/);
  await assert.rejects(files.part(await files.begin(), 'texto'), /lyrics_wav_bad_part/);
  files.dropAllSync();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('principal: envio pela metade sai no próximo começo, por tempo parado e ao fechar', async () => {
  const dir = tmpDir();
  const files = createLyricsWavFiles({ dir, idleMs: 40 });
  // Play no meio: a tela parou de mandar; o próximo envio começa e o antigo sai
  const old = await files.begin();
  await files.part(old, bytes(500).buffer);
  const fresh = await files.begin();
  assert.equal(files.pending(), 1);
  assert.deepEqual(fs.readdirSync(dir), [`vs-letra-${fresh}.wav`]);
  // ninguém mais mandou nada: sai sozinho
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(files.pending(), 0);
  assert.deepEqual(fs.readdirSync(dir), []);
  // programa fechando
  const files2 = createLyricsWavFiles({ dir });
  await files2.part(await files2.begin(), bytes(10).buffer);
  files2.dropAllSync();
  assert.equal(files2.pending(), 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('principal: passou do teto, o envio é recusado e o arquivo sai', async () => {
  const dir = tmpDir();
  const files = createLyricsWavFiles({ dir, maxBytes: 1000 });
  const id = await files.begin();
  await files.part(id, bytes(600).buffer);
  await assert.rejects(files.part(id, bytes(600).buffer), /lyrics_wav_too_big/);
  assert.equal(files.pending(), 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('principal: canais ligados no main.js e no preload.js; leitura no conjunto pesado; limpa ao fechar', () => {
  const main = read('desktop/main.js');
  const preload = read('desktop/preload.js');
  assert.match(main, /const HEAVY = new Set\(\[[^\]]*'lyricsTranscribeFile'/);
  assert.match(main, /handle\('lyricsWavBegin', \(\) => lyricsWav\.begin\(\)\);/);
  assert.match(main, /handle\('lyricsWavPart', \(id, data\) => lyricsWav\.part\(String\(id\), data\)\);/);
  assert.match(main, /handle\('lyricsTranscribeFile', \(id, opts\) => lyricsWav\.withFile\(String\(id\), \(file\) => lyricsReader\(\)\.transcribe\(file, \{ separate: !!opts\?\.separate \}\)\)\);/);
  // o caminho do arquivo nunca vem da tela
  assert.match(main, /handle\('lyricsTranscribe', \(wav, opts\) => \(typeof wav === 'string' \? \{ why: 'bad_input' \}/);
  assert.match(main, /app\.on\('before-quit'[\s\S]*lyricsWav\.dropAllSync\(\);/);
  for (const n of ['lyricsWavBegin', 'lyricsWavPart', 'lyricsTranscribeFile', 'lyricsTranscribe']) {
    assert.match(preload, new RegExp(`${n}: call\\('${n}'\\),`), n);
  }
});

// ---------------------------------------------------------------- leitor (lyricsReader.js)

/** WAV PCM 16 bits estéreo de `sec` segundos a 44,1 kHz, só com o cabeçalho certo e silêncio. */
function wavFile(sec) {
  const dataLen = Math.round(sec * 44100) * 4;
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + dataLen, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22);
  head.writeUInt32LE(44100, 24); head.writeUInt32LE(44100 * 4, 28); head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(dataLen, 40);
  return Buffer.concat([head, Buffer.alloc(dataLen)]);
}

test('leitor: lê o WAV pelo caminho, sem copiar, e não apaga o arquivo de quem chamou', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir();
  // Python de mentira: confere o motor (-c) e, na leitura, devolve o --in que recebeu e o tamanho
  const fake = path.join(dir, 'python-falso.sh');
  fs.writeFileSync(fake, [
    '#!/bin/sh',
    'if [ "$2" = "-c" ]; then exit 0; fi',
    'in=""; out=""',
    'while [ $# -gt 0 ]; do case "$1" in --in) in="$2"; shift;; --out) out="$2"; shift;; esac; shift; done',
    'size=$(wc -c < "$in" | tr -d " ")',
    'printf \'{"segments":[{"in":"%s","bytes":%s}]}\' "$in" "$size" > "$out"',
    'echo \'{"ok": true, "seconds": 1}\'',
  ].join('\n'), { mode: 0o755 });
  const modelDir = path.join(dir, 'modelo');
  fs.mkdirSync(modelDir);
  fs.writeFileSync(path.join(modelDir, 'model.bin'), 'x');
  process.env.VS_LYRICS_PYTHON = fake;
  process.env.VS_LYRICS_MODEL_DIR = modelDir;
  const reader = require('../desktop/lyricsReader.js');
  const wav = wavFile(2.5);
  const file = path.join(dir, 'guia.wav');
  fs.writeFileSync(file, wav);
  assert.equal(await reader.wavFileSeconds(file), 2.5);
  assert.equal(await reader.wavFileSeconds(path.join(dir, 'nao-existe.wav')), 0);

  const byPath = await reader.transcribe(file, { separate: false });
  assert.deepEqual(byPath, { segments: [{ in: file, bytes: wav.length }], seconds: 1 });
  assert.ok(fs.existsSync(file), 'quem criou o arquivo é quem apaga');

  // os bytes (tela antiga) continuam lidos por uma cópia na pasta de trabalho, que sai no fim
  const byBytes = await reader.transcribe(wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.length), { separate: false });
  assert.equal(byBytes.segments[0].bytes, wav.length);
  assert.notEqual(byBytes.segments[0].in, file);
  assert.equal(fs.existsSync(path.dirname(byBytes.segments[0].in)), false, 'a pasta de trabalho sai');
});

test('leitor: Play ou cancelamento antes de o Python abrir (pasta e cabeçalho no meio): a leitura não começa', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir();
  const work = tmpDir(); // temporário do leitor neste teste: a pasta de trabalho tem de sair
  const calls = path.join(dir, 'leituras.txt');
  // Python de mentira: confere o motor (-c) e, na leitura, anota que abriu
  const fake = path.join(dir, 'python-falso.sh');
  fs.writeFileSync(fake, [
    '#!/bin/sh',
    'if [ "$2" = "-c" ]; then exit 0; fi',
    `echo abriu >> "${calls}"`,
    'out=""',
    'while [ $# -gt 0 ]; do case "$1" in --out) out="$2"; shift;; esac; shift; done',
    'printf \'{"segments":[]}\' > "$out"',
    'echo \'{"ok": true, "seconds": 1}\'',
  ].join('\n'), { mode: 0o755 });
  const modelDir = path.join(dir, 'modelo');
  fs.mkdirSync(modelDir);
  fs.writeFileSync(path.join(modelDir, 'model.bin'), 'x');
  const before = { py: process.env.VS_LYRICS_PYTHON, model: process.env.VS_LYRICS_MODEL_DIR, tmp: process.env.TMPDIR };
  process.env.VS_LYRICS_PYTHON = fake;
  process.env.VS_LYRICS_MODEL_DIR = modelDir;
  process.env.TMPDIR = work;
  const opened = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0);
  try {
    const reader = require('../desktop/lyricsReader.js');
    const file = path.join(dir, 'guia.wav');
    fs.writeFileSync(file, wavFile(1));

    // 1. Play chega com a leitura já pedida e o Python ainda fechado (antes, o cancel() não tinha
    // o que parar e o Python abria logo depois, com a música tocando)
    const reading = reader.transcribe(file, { separate: false });
    reader.setPlaying(true);
    assert.deepEqual(await reading, { why: 'canceled' });

    // 2. Com a música tocando, leitura nova não começa
    assert.deepEqual(await reader.transcribe(file, { separate: false }), { why: 'canceled' });
    reader.setPlaying(false);

    // 3. Cancelamento da tela (lyricsTranscribeCancel) com a pasta sendo criada vale do mesmo jeito.
    // Só microtarefas no laço: a pasta (disco) não fica pronta antes de o cancel() valer.
    const second = reader.transcribe(file, { separate: false });
    let hit = false;
    for (let i = 0; i < 1000 && !hit; i++) { hit = reader.cancel(); if (!hit) await Promise.resolve(); }
    assert.ok(hit, 'cancel() vale antes de o Python abrir');
    assert.deepEqual(await second, { why: 'canceled' });
    assert.equal(reader.cancel(), false, 'nada em curso depois do fim');

    // 4. Pedido junto com outro ainda na preparação: espera a vez (busy) e não apaga o cancelamento
    const first = reader.transcribe(file, { separate: false });
    const other = reader.transcribe(file, { separate: false });
    assert.deepEqual(await other, { why: 'busy' });
    assert.deepEqual(await first, { segments: [], seconds: 1 });

    assert.equal(opened(), 1, 'o Python abriu só na leitura sem Play nem cancelamento');
    assert.deepEqual(fs.readdirSync(work), [], 'nenhuma pasta vs-letra-* ficou no temporário');
    assert.ok(fs.existsSync(file), 'quem criou o arquivo é quem apaga');
  } finally {
    for (const [k, v] of [['VS_LYRICS_PYTHON', before.py], ['VS_LYRICS_MODEL_DIR', before.model], ['TMPDIR', before.tmp]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
