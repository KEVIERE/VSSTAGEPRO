// Mudador de tom e BPM ao vivo (SoundTouch na thread de áudio) mais leve e fora de fase. Prova:
// - o SoundTouch de agora dá a mesma saída, bit a bit, que o do commit eccfb25 (lido do git), em
//   vários BPM, tons, sinais, tamanhos de pedido, buscas, com e sem histórico, com a leitura direta
//   na fila de entrada e a saída já separada nos dois canais (extractPlanar). A única diferença é
//   de propósito: a busca fina não usa ponto antes do começo da fila (antes lia o que sobrava de
//   outra leitura, ou undefined, que vira NaN);
// - no processador de verdade (AudioWorkletGlobalScope simulado), com 87 pistas ao vivo, as
//   sequências do WSOLA não caem mais todas no mesmo bloco (antes: 87 a 261 num bloco só);
// - cada pista, com a vez repartida, toca exatamente o que o SoundTouch sozinho daria;
// - o passo antecipado nunca lê áudio que ainda não chegou (não guarda silêncio no lugar do som).
// A medida de tempo (CPU por bloco, coleta de memória) fica em scripts/medir-soundtouch.mjs.
// Rodar com: node --experimental-strip-types --test tests/soundtouch-rapido.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { renderStretchHead } from '../src/lib/stretchHead.ts';

const SR = 48000;
const Q = 128;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const stripExports = (s) => s.replace(/export\s*\{[^}]*\}\s*;?/g, '');
const NOW = {
  soundtouch: stripExports(read('src/lib/soundtouch.vendor.js')),
  paramTimeline: read('src/lib/paramTimeline.js'),
  processor: read('src/lib/clipPlayerProcessor.js'),
};
const BEFORE_REV = 'eccfb2524362e1a2f56229a86fe1c43d70e6403b';
function fromGit(path) {
  try {
    return execFileSync('git', ['show', `${BEFORE_REV}:${path}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 24 });
  } catch {
    return null;
  }
}
const beforeSt = fromGit('src/lib/soundtouch.vendor.js');
const beforeProc = fromGit('src/lib/clipPlayerProcessor.js');
const NO_GIT = !beforeSt || !beforeProc ? 'sem o histórico do git' : false;

// O SoundTouch de antes com a mesma guarda de ponto negativo (pula o ponto, como o NaN já pulava).
const GUARD_AT = '        tempOffset = correlationOffset + _SCAN_OFFSETS[scanCount][j];\n        if (tempOffset >= this.seekLength) {\n          break;\n        }\n';
function guarded(src) {
  assert.ok(src.includes(GUARD_AT), 'o trecho da busca do eccfb25 mudou');
  return src.replace(GUARD_AT, `${GUARD_AT}        if (tempOffset < 0) { j = j + 1; continue; }\n`);
}

/** As classes do SoundTouch num contexto isolado. */
function loadSoundTouch(src) {
  const sb = { Float32Array, Float64Array, Math, Number };
  vm.createContext(sb);
  vm.runInContext(`${src}\nthis.SoundTouch = SoundTouch; this.SimpleFilter = SimpleFilter;`, sb);
  return sb;
}

// ---------------------------------------------------------------------------------------------
// Mesma saída do SoundTouch de antes
// ---------------------------------------------------------------------------------------------

function signal(kind, n, seed) {
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  let s = seed;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    if (kind === 'música') {
      l[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 331 * t) + 0.1 * rnd();
      r[i] = 0.25 * Math.sin(2 * Math.PI * 277 * t + 1) + 0.1 * rnd();
    } else if (kind === 'grave invertido') {
      // 23 Hz com os lados opostos: as correlações grossas ficam todas negativas e a busca fina
      // cai em volta do 0 (o caso dos pontos negativos)
      l[i] = 0.5 * Math.sin(2 * Math.PI * 23 * t);
      r[i] = -l[i];
    } else if (kind === 'com silêncio') {
      const on = Math.floor(t * 3) % 2 === 0;
      l[i] = on ? 0.4 * rnd() : 0;
      r[i] = on ? 0.3 * Math.sin(2 * Math.PI * 97 * t) : 0;
    } else {
      l[i] = rnd();
      r[i] = rnd();
    }
  }
  return [l, r];
}

/**
 * Saída inteira de um SoundTouch (as mesmas janelas da voz) para um sinal. directIn: a fonte escreve
 * direto na fila de entrada; planarOut: metade dos pedidos sai por extractPlanar.
 */
function render(M, sig, { tempo, pitch, chunks, history, seeks, directIn, planarOut }) {
  const [l, r] = sig;
  const n = l.length;
  const src = {
    position: 0,
    writesAtOffset: !!directIn,
    extract(t, k, p, at = 0) {
      this.position = p;
      const avail = Math.min(k, Math.max(0, n + 32768 - p));
      for (let i = 0; i < avail; i++) {
        const j = p + i;
        t[2 * (at + i)] = j >= 0 && j < n ? l[j] : 0;
        t[2 * (at + i) + 1] = j >= 0 && j < n ? r[j] : 0;
      }
      return avail;
    },
  };
  const eng = new M.SoundTouch(SR);
  eng.stretch.setParameters(SR, 82, 28, 12);
  const f = new M.SimpleFilter(src, eng);
  if (history !== undefined) f.historyBufferSize = history;
  eng.tempo = tempo;
  eng.pitch = pitch;
  const out = [];
  const buf = new Float32Array(8192 * 2);
  const pl = new Float32Array(8200);
  const pr = new Float32Array(8200);
  let ci = 0;
  let total = 0;
  let si = 0;
  f.sourcePosition = 0;
  for (let guard = 0; guard < 100000; guard++) {
    if (seeks && si < seeks.length && total >= seeks[si][0]) { f.sourcePosition = seeks[si][1]; si++; }
    const want = chunks[ci++ % chunks.length];
    let got;
    if (planarOut && f.extractPlanar && ci % 2) {
      got = f.extractPlanar(pl, pr, 3, want);
      for (let i = 0; i < got; i++) { out.push(pl[3 + i]); out.push(pr[3 + i]); }
    } else {
      got = f.extract(buf, want);
      for (let i = 0; i < got * 2; i++) out.push(buf[i]);
    }
    total += got;
    if (got === 0) break;
  }
  return Float32Array.from(out);
}

function sameBits(a, b) {
  if (a.length !== b.length) return `tamanho ${a.length} x ${b.length}`;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return `amostra ${i}: ${a[i]} x ${b[i]}`;
  return null;
}

const CASES = [];
{
  const kinds = ['música', 'grave invertido', 'com silêncio', 'ruído'];
  const tempos = [0.8, 1, 1.08, 1.25];
  const tones = [-5, 0, 2, 7];
  const chunkSets = [[128], [512], [4096], [128, 77, 1000, 3, 512]];
  let k = 0;
  for (const kind of kinds) for (const tempo of tempos) for (const tone of tones) {
    CASES.push({
      kind, tempo, pitch: Math.pow(2, tone / 12), tone,
      chunks: chunkSets[k % chunkSets.length],
      history: k % 2 ? 0 : undefined,
      seeks: k % 3 === 0 ? [[30000, 70000], [60000, 1000]] : null,
      directIn: k % 4 < 2,
      planarOut: k % 5 < 3,
    });
    k++;
  }
}

test('SoundTouch de agora = o do eccfb25 com a guarda de ponto negativo, bit a bit (64 casos)', { skip: NO_GIT }, () => {
  const A = loadSoundTouch(guarded(stripExports(beforeSt)));
  const B = loadSoundTouch(NOW.soundtouch);
  const sigs = new Map();
  for (const c of CASES) {
    if (!sigs.has(c.kind)) sigs.set(c.kind, signal(c.kind, 3 * SR, 11));
    const sig = sigs.get(c.kind);
    const a = render(A, sig, { ...c, directIn: false, planarOut: false });
    const b = render(B, sig, c);
    const diff = sameBits(a, b);
    assert.equal(diff, null, `${c.kind}, BPM x${c.tempo}, tom ${c.tone}, pedidos ${c.chunks.join(',')}, histórico ${c.history}: ${diff}`);
    assert.ok(a.length > 2 * SR, 'saiu som');
  }
});

test('em música, o SoundTouch de agora = o do eccfb25 sem mudança nenhuma, bit a bit', { skip: NO_GIT }, () => {
  const A = loadSoundTouch(stripExports(beforeSt));
  const B = loadSoundTouch(NOW.soundtouch);
  const sig = signal('música', 3 * SR, 5);
  for (const c of CASES.filter((x) => x.kind === 'música')) {
    const diff = sameBits(render(A, sig, { ...c, directIn: false, planarOut: false }), render(B, sig, c));
    assert.equal(diff, null, `BPM x${c.tempo}, tom ${c.tone}: ${diff}`);
  }
});

test('a guarda de ponto negativo é a única diferença, e o caso dela existe (grave invertido)', { skip: NO_GIT }, () => {
  // Antes, a busca fina em volta do 0 lia antes do começo da fila: o que sobrava de outra leitura
  // (a saída dependia de onde a fila estava na memória) ou undefined (NaN, pulado; e com o ponto -1
  // escolhido, NaN na saída). Agora o ponto é pulado sempre.
  const raw = loadSoundTouch(stripExports(beforeSt));
  const fixed = loadSoundTouch(guarded(stripExports(beforeSt)));
  const B = loadSoundTouch(NOW.soundtouch);
  const sig = signal('grave invertido', 4 * SR, 11);
  const c = { tempo: 0.95, pitch: Math.pow(2, -5 / 12), chunks: [128], history: undefined, seeks: [[30000, 70000], [60000, 1000]] };
  const before = render(raw, sig, c);
  const now = render(B, sig, { ...c, directIn: true, planarOut: true });
  assert.notEqual(sameBits(before, render(fixed, sig, c)), null, 'o sinal passa pelo ponto negativo');
  assert.equal(sameBits(now, render(fixed, sig, c)), null);
  for (let i = 0; i < now.length; i++) assert.ok(Number.isFinite(now[i]), `amostra ${i} finita`);
});

// ---------------------------------------------------------------------------------------------
// Processador: sequências fora de fase
// ---------------------------------------------------------------------------------------------

function loadSandbox(src) {
  const sandbox = { currentTime: 0, currentFrame: 0, sampleRate: SR, Float32Array, Float64Array, Int16Array, Int32Array, Math, Number, Atomics, console };
  sandbox.AudioWorkletProcessor = class {
    constructor() {
      const messages = [];
      this.port = { onmessage: null, postMessage: (m) => { if (m && m.type === 'many') messages.push(...m.items); else messages.push(m); }, messages };
    }
  };
  sandbox.procs = {};
  sandbox.registerProcessor = (name, cls) => { sandbox.procs[name] = cls; };
  vm.createContext(sandbox);
  vm.runInContext(`${src.soundtouch}\n${src.paramTimeline}\n${src.processor}`, sandbox);
  // conta as sequências do WSOLA (uma busca de sobreposição por sequência)
  sandbox.seqCount = { n: 0 };
  vm.runInContext('{ const o = Stretch.prototype.seekBestOverlapPosition; Stretch.prototype.seekBestOverlapPosition = function () { seqCount.n++; return o.call(this); }; }', sandbox);
  return sandbox;
}

/** Música de teste (16 bits), por tabela: rápida de montar para muitas pistas. */
const TABLE = (() => { const t = new Float64Array(4096); for (let i = 0; i < t.length; i++) t[i] = Math.sin((2 * Math.PI * i) / t.length); return t; })();
function music16(frames, seed) {
  const L = new Int16Array(frames);
  const R = new Int16Array(frames);
  const a = 37 + seed;
  const b = 59 + 2 * seed;
  let s = seed + 1;
  for (let i = 0; i < frames; i++) {
    s = (s * 16807) % 2147483647;
    const noise = (s / 2147483647 - 0.5) * 3000;
    L[i] = Math.round(9000 * TABLE[(i * a) & 4095] + 4000 * TABLE[(i * 7) & 4095] + noise);
    R[i] = Math.round(8000 * TABLE[(i * b) & 4095] + noise);
  }
  return [L, R];
}

/** N pistas tocando juntas pelo SoundTouch ao vivo. Devolve as sequências de cada bloco e as saídas. */
function playMany(src, { n, tempo, pitch, seconds, blocks, keep = 0, songs }) {
  const sb = loadSandbox(src);
  const units = [];
  for (let k = 0; k < n; k++) {
    const [L, R] = songs ? songs[k] : music16(seconds * SR, k);
    const proc = new sb.procs['track-player']({ processorOptions: {} });
    const send = (m) => proc.port.onmessage({ data: m });
    send({ type: 'add', lane: 1, gen: 1, options: { left: L, right: R, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: 0, tempo, pitch, process: true, fadeInFrames: 1 } });
    send({ lane: 1, startTime: 0.2 });
    units.push({ proc, left: k < keep ? [] : null, right: k < keep ? [] : null });
  }
  const per = [];
  for (let q = 0; q < blocks; q++) {
    sb.seqCount.n = 0;
    for (const u of units) {
      const L = new Float32Array(Q);
      const R = new Float32Array(Q);
      u.proc.process([], [[L, R]]);
      if (u.left) for (let i = 0; i < Q; i++) { u.left.push(L[i]); u.right.push(R[i]); }
    }
    per.push(sb.seqCount.n);
    sb.currentTime += Q / SR;
    sb.currentFrame += Q;
  }
  return { sb, units, per };
}

// a partir da largada (0,2 s = bloco 75) mais a primeira rodada do pré-aquecimento
const AFTER = 80;

test('87 pistas ao vivo: as sequências não caem mais todas no mesmo bloco', () => {
  const cfgs = [
    { tempo: 1.08, tone: 2, limit: 6 },
    { tempo: 0.9, tone: -5, limit: 10 },
    { tempo: 1, tone: 7, limit: 7 },
  ];
  for (const c of cfgs) {
    const { per } = playMany(NOW, { n: 87, tempo: c.tempo, pitch: Math.pow(2, c.tone / 12), seconds: 8, blocks: 1400 });
    const after = per.slice(AFTER);
    const max = Math.max(...after);
    const mean = after.reduce((a, b) => a + b, 0) / after.length;
    // a procura média é de 3,3 a 5 sequências por bloco; o teto fica perto dela
    assert.ok(max <= c.limit, `BPM x${c.tempo}, tom ${c.tone}: ${max} sequências num bloco (média ${mean.toFixed(2)})`);
    assert.ok(mean > 2.5, `o trabalho é o mesmo, só repartido (média ${mean.toFixed(2)})`);
  }
});

test('antes (eccfb25): as 87 pistas faziam a sequência no mesmo bloco', { skip: NO_GIT }, () => {
  const BEFORE = { soundtouch: stripExports(beforeSt), paramTimeline: NOW.paramTimeline, processor: beforeProc };
  const { per } = playMany(BEFORE, { n: 87, tempo: 1.08, pitch: Math.pow(2, 2 / 12), seconds: 8, blocks: 700 });
  const max = Math.max(...per.slice(AFTER));
  assert.ok(max >= 87, `antes: ${max} sequências num bloco`);
});

test('com a vez repartida, cada pista toca exatamente o que o SoundTouch sozinho daria', () => {
  const n = 24;
  const tempo = 1.08;
  const pitch = Math.pow(2, 2 / 12);
  const seconds = 5;
  const songs = [];
  for (let k = 0; k < n; k++) songs.push(music16(seconds * SR, k));
  const { units, per } = playMany(NOW, { n, tempo, pitch, seconds, blocks: Math.ceil((3.2 * SR) / Q), keep: n, songs });
  // houve passo antecipado (a vez foi usada) e o trabalho ficou repartido
  assert.ok(Math.max(...per.slice(AFTER)) <= 3, `no máximo 3 sequências por bloco com ${n} pistas`);
  const start = Math.round(0.2 * SR);
  const frames = Math.floor(2.9 * SR);
  for (let k = 0; k < n; k++) {
    const [L, R] = songs[k];
    const ref = renderStretchHead({ left: L, right: R, start: 0, total: L.length, sr: SR, tempo, pitch, offset: 0, frames });
    assert.ok(ref, 'referência feita');
    const u = units[k];
    // o primeiro quadro entra com ganho 0 (fadeInFrames 1)
    for (let i = 1; i < frames; i++) {
      if (u.left[start + i] !== ref.left[i] || u.right[start + i] !== ref.right[i]) {
        assert.fail(`pista ${k}, quadro ${i}: ${u.left[start + i]} x ${ref.left[i]}`);
      }
    }
    assert.ok(u.proc.lanes.get(1).lane.voice.stepFrames > 0, `pista ${k} usou o passo antecipado`);
  }
});

test('o passo antecipado não lê áudio que ainda não chegou (nada de silêncio guardado)', () => {
  const tempo = 1.08;
  const pitch = Math.pow(2, 2 / 12);
  const total = 6 * SR;
  const [L, R] = music16(total, 3);
  // referência: o áudio inteiro desde o começo
  const ref = renderStretchHead({ left: L, right: R, start: 0, total, sr: SR, tempo, pitch, offset: 0, frames: Math.floor(4 * SR) });
  // a pista só tem os primeiros 2,5 s; o resto chega um pouco antes de a leitura na hora precisar dele
  const sb = loadSandbox(NOW);
  const proc = new sb.procs['track-player']({ processorOptions: {} });
  const send = (m) => proc.port.onmessage({ data: m });
  const have = Math.floor(2.5 * SR);
  send({ type: 'add', lane: 1, gen: 1, options: { left: L.slice(0, have), right: R.slice(0, have), totalFrames: total, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: 0, tempo, pitch, process: true, fadeInFrames: 1 } });
  send({ lane: 1, startTime: 0.2 });
  const lane = proc.lanes.get(1).lane;
  const outL = [];
  let refused = 0;
  let delivered = false;
  for (let q = 0; q < Math.ceil((4.3 * SR) / Q); q++) {
    const v = lane.voice;
    const f = v.filter;
    if (!delivered && f && v.primed) {
      const nextRead = f._sourcePosition + 2 * f.inputTarget();
      // o passo antecipado já queria ler além do que chegou: tem de recusar
      if (nextRead > have && v.readyFrames() < v.stepFrames + 256) {
        assert.equal(v.wantsAhead(), false, 'não pede o passo sem o áudio dele');
        refused++;
      }
      // a leitura na hora vai precisar no próximo bloco: o resto chega agora
      if (v.readyFrames() <= 2 * Q && f._sourcePosition + f.inputTarget() > have) {
        send({ type: 'append', lane: 1, offset: have, left: L.slice(have), right: R.slice(have) });
        delivered = true;
      }
    }
    const oL = new Float32Array(Q);
    const oR = new Float32Array(Q);
    proc.process([], [[oL, oR]]);
    for (let i = 0; i < Q; i++) outL.push(oL[i]);
    sb.currentTime += Q / SR;
    sb.currentFrame += Q;
  }
  assert.ok(delivered, 'o resto chegou');
  assert.ok(refused > 0, `o passo foi recusado enquanto faltava áudio (${refused} blocos)`);
  const start = Math.round(0.2 * SR);
  for (let i = 1; i < ref.frames; i++) {
    if (outL[start + i] !== ref.left[i]) assert.fail(`quadro ${i}: ${outL[start + i]} x ${ref.left[i]}`);
  }
  assert.ok(!proc.port.messages.some((m) => m && m.type === 'underrun'), 'sem falta de dado');
});
