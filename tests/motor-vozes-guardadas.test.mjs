// Vozes guardadas, reserva e busca (revisão do passo da busca e do cursor). O processador roda de
// verdade, num contexto isolado (AudioWorkletGlobalScope simulado, blocos de 128 quadros), com o
// relógio de 48 bytes da largada decidida na thread de áudio. Prova:
// - SoundTouch: limpar as filas não zera os vetores (custo fixo, não o tamanho delas) e a voz
//   reaproveitada com as filas sujas de outra leitura (outro BPM e tom, taxa abaixo e acima de 1)
//   toca igual, bit a bit, a uma voz nova;
// - a primeira busca, a primeira troca de BPM e o primeiro salto de loop depois do Play não criam
//   nenhum SoundTouch nem bloco de memória, com a voz guardada que o pool pede depois da largada
//   ('spares'); sem ela, um SoundTouch por pista que soa, todos no mesmo lote. A saída é a mesma;
// - reserva no meio de uma troca de BPM marcada ('retime'): a voz de reserva segue no BPM, no tom e
//   no áudio (ao vivo ou processado) de antes até a hora da troca, igual à referência sem quebra;
// - pista guardada (park) segura uma voz só, na conta da thread, com teto; pista no BPM e tom
//   originais não segura SoundTouch nas guardadas;
// - o pool pede as vozes guardadas depois da largada, um nó por vez, e manda o teto pela memória;
// - o começo processado não disputa a máquina com a música no ar.
// Rodar com: node --experimental-strip-types --test tests/motor-vozes-guardadas.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { parkedSpareBytesFor, SPARE_ROUNDS_MS, SPARE_STEP_MS, TrackPlayerPool } from '../src/lib/trackPlayer.ts';

const SR = 48000;
const Q = 128;
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const stripExports = (s) => s.replace(/export\s*\{[^}]*\}\s*;?/g, '');

const ST_CTOR = 'class SoundTouch {\n  constructor() {\n';
const PLAIN = {
  soundtouch: stripExports(read('src/lib/soundtouch.vendor.js')),
  paramTimeline: read('src/lib/paramTimeline.js'),
  processor: read('src/lib/clipPlayerProcessor.js'),
};
// Os mesmos arquivos com dois contadores: SoundTouch criados e blocos Float32Array criados com tamanho.
function counted(src) {
  assert.ok(src.soundtouch.includes(ST_CTOR), 'o construtor do SoundTouch mudou');
  const st = src.soundtouch.replace(ST_CTOR, `${ST_CTOR}    __count.st++;\n`);
  return {
    soundtouch: st.replaceAll('new Float32Array(', '__f32('),
    paramTimeline: src.paramTimeline,
    processor: src.processor.replaceAll('new Float32Array(', '__f32('),
  };
}
const COUNTED = counted(PLAIN);

function loadSandbox(src) {
  const count = { st: 0, f32: 0 };
  const sandbox = { currentTime: 0, sampleRate: SR, Float32Array, Float64Array, Int16Array, Int32Array, Math, Number, Atomics, console };
  sandbox.__count = count;
  sandbox.__f32 = (...a) => {
    if (typeof a[0] === 'number' && a[0] > 0) count.f32++;
    return new Float32Array(...a);
  };
  sandbox.AudioWorkletProcessor = class {
    constructor() {
      const messages = [];
      this.port = { onmessage: null, postMessage: (m) => { if (m && m.type === 'many') messages.push(...m.items); else messages.push(m); }, messages };
    }
  };
  sandbox.procs = {};
  sandbox.registerProcessor = (name, cls) => { sandbox.procs[name] = cls; };
  vm.createContext(sandbox);
  vm.runInContext(src.soundtouch + '\n' + src.paramTimeline + '\n' + src.processor, sandbox);
  return { sandbox, count };
}

function makeRig(src = COUNTED) {
  const { sandbox: sb, count } = loadSandbox(src);
  const units = [];
  return {
    sb,
    count,
    get time() { return sb.currentTime; },
    /** Valor de uma variável ou classe do escopo do processador (parkedSpareBytes, Voice...). */
    get(name) { return vm.runInContext(name, sb); },
    track(processorOptions = {}) {
      const proc = new sb.procs['track-player']({ processorOptions });
      const u = { proc, left: [], messages: proc.port.messages, send: (m) => proc.port.onmessage && proc.port.onmessage({ data: m }) };
      units.push(u);
      return u;
    },
    run(quanta, each) {
      for (let q = 0; q < quanta; q++) {
        if (each) each(q);
        for (const u of units) {
          const L = new Float32Array(Q);
          const R = new Float32Array(Q);
          u.proc.process([], [[L, R]]);
          for (let i = 0; i < Q; i++) u.left.push(L[i]);
        }
        sb.currentTime += Q / SR;
      }
    },
  };
}

function makeClock48() {
  const buffer = new SharedArrayBuffer(48);
  const i32 = new Int32Array(buffer, 0, 12);
  const f64 = new Float64Array(buffer, 0, 6);
  return {
    buffer,
    open(arm) { Atomics.store(i32, 7, (arm & 0xffff) << 16); },
    publish(arm, expected, at, deadline) {
      f64[1] = at;
      f64[4] = deadline;
      Atomics.store(i32, 6, expected);
      Atomics.store(i32, 0, arm);
    },
    real: () => f64[2],
    realGen: () => Atomics.load(i32, 1),
  };
}

/** Sinal de música em 16 bits (duas senoides e um pouco de ruído), diferente por `seed`. */
function music(frames, seed) {
  const a = new Int16Array(frames);
  let s = seed * 7919 + 1;
  for (let i = 0; i < frames; i++) {
    s = (s * 16807) % 2147483647;
    const t = i / SR;
    a[i] = Math.round(32767 * (0.3 * Math.sin(2 * Math.PI * (180 + seed * 7) * t) + 0.15 * Math.sin(2 * Math.PI * 431 * t) + 0.05 * (s / 2147483647 - 0.5)));
  }
  return a;
}
const laneOf = (u, id = 1) => u.proc.lanes.get(id).lane;
const close = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
const energy = (arr, from, to) => { let e = 0; for (let i = from; i < to; i++) e += arr[i] * arr[i]; return e; };
function sameOutput(a, b, label) {
  assert.equal(a.length, b.length, `${label}: tamanho`);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) assert.fail(`${label}: quadro ${i}: ${a[i]} x ${b[i]}`);
}

// ---------------------------------------------------------------------------------------------
// SoundTouch: limpar a fila não zera o vetor, e a saída fica a mesma
// ---------------------------------------------------------------------------------------------

test('SoundTouch: limpar a fila não mexe no vetor (custo fixo, não o tamanho da fila)', () => {
  const rig = makeRig(PLAIN);
  const Fifo = rig.get('FifoSampleBuffer');
  const f = new Fifo();
  f.ensureCapacity(30000);
  f._vector.fill(7);
  f.put(1000);
  f.receive(200);
  f.clear();
  assert.equal(f.frameCount, 0);
  assert.equal(f.position, 0);
  assert.equal(f._vector.length, 60000, 'a fila guarda o tamanho');
  assert.equal(f._vector[0], 7, 'nada foi zerado');
  assert.equal(f._vector[59999], 7);
});

/** Lê `frames` quadros de uma voz como a pista lê: pré-aquece e depois blocos de 128. */
function playVoice(v, frames) {
  const out = new Float32Array(frames * 2);
  for (let k = 0; k < 64 && !v.primed; k++) v.pump();
  const L = new Float32Array(Q);
  const R = new Float32Array(Q);
  for (let at = 0; at < frames; at += Q) {
    const n = Math.min(Q, frames - at);
    v.read(L, R, 0, n);
    for (let i = 0; i < n; i++) { out[(at + i) * 2] = L[i]; out[(at + i) * 2 + 1] = R[i]; }
  }
  return out;
}

test('SoundTouch: voz reaproveitada com as filas sujas de outra leitura toca igual a uma nova, bit a bit (24 casos)', () => {
  const rig = makeRig(PLAIN);
  const Voice = rig.get('Voice');
  const makeData = rig.get('makeData');
  const L = music(SR * 6, 3);
  const R = music(SR * 6, 5);
  const data = makeData(L, R, L.length);
  // taxa abaixo e acima de 1 (a ordem das filas troca), tom e BPM juntos, e só o processamento forçado
  const params = [[1.1, 1], [0.9, 1], [1, Math.pow(2, 3 / 12)], [1, Math.pow(2, -4 / 12)], [1.08, Math.pow(2, 2 / 12)], [1, 1]];
  // 144 com BPM 0,9 lê a partir de -600 (o adiantamento da voz), 0, um ponto qualquer e um perto do fim
  const offsets = [144, 0, 12345, 200001];
  let cases = 0;
  for (const [tempo, pitch] of params) {
    for (const off of offsets) {
      const fresh = playVoice(new Voice(data, SR, tempo, pitch, off, 2048, true), 30000);
      // a voz já tocou com outro BPM e tom (filas cheias de outra leitura), saiu de uso e recomeça
      const used = new Voice(data, SR, tempo > 1 ? 0.85 : 1.2, pitch > 1 ? 0.8 : 1.25, 90000, 2048, true);
      playVoice(used, 40000);
      used.park();
      assert.ok(used.stEngine._outputBuffer._vector.some((x) => x !== 0), 'filas sujas de verdade');
      const again = playVoice(used.reset(data, SR, tempo, pitch, off, 2048, true), 30000);
      sameOutput(again, fresh, `BPM ${tempo}, tom ${pitch.toFixed(3)}, ponto ${off}`);
      assert.ok(energy(fresh, 0, fresh.length) > 1, 'tocou');
      cases++;
    }
  }
  assert.equal(cases, 24);
});

// ---------------------------------------------------------------------------------------------
// Primeira ação depois do Play: nada criado com a voz guardada
// ---------------------------------------------------------------------------------------------

/**
 * Três faixas com duas pistas cada, BPM e tom mudados (SoundTouch ao vivo), largadas pelo relógio. Já
 * tocando, a primeira ação: busca para 8 s ('busca'), troca de BPM ('bpm') ou salto de loop ('loop').
 * withSpares: o pool mandou 'spares' a cada nó depois da largada (um nó por vez).
 */
function firstAfterPlay(action, withSpares) {
  const rig = makeRig();
  const clock = makeClock48();
  const tempo = 1.08;
  const pitch = Math.pow(2, 1 / 12);
  const nodes = [];
  clock.open(7);
  for (let n = 0; n < 3; n++) {
    const u = rig.track();
    u.send({ type: 'clock', buffer: clock.buffer });
    for (let id = 1; id <= 2; id++) {
      const d = music(SR * 20, n * 10 + id);
      u.send({ type: 'add', lane: id, gen: 1, options: { left: d, right: d, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: 0, tempo, pitch, process: true, arm: 7, fadeInFrames: 1024 } });
    }
    nodes.push(u);
  }
  clock.publish(7, 6, rig.time, rig.time + 1.5);
  // as duas rodadas do pool (SPARE_ROUNDS_MS depois da largada), um nó por bloco; a segunda só faz
  // crescer as filas da guardada se as da voz que soa cresceram
  const round = () => {
    if (withSpares) for (const u of nodes) { u.send({ type: 'spares' }); rig.run(1); }
    else rig.run(nodes.length);
  };
  rig.run(Math.round((SPARE_ROUNDS_MS[0] / 1000) * SR / Q));
  const T1 = clock.real();
  for (const u of nodes) for (const id of [1, 2]) assert.ok(laneOf(u, id).voice.heard, 'todas tocando');
  round();
  rig.run(Math.round(((SPARE_ROUNDS_MS[1] - SPARE_ROUNDS_MS[0]) / 1000) * SR / Q));
  round();
  rig.count.st = 0;
  rig.count.f32 = 0;
  const marks = nodes.map((u) => u.left.length);
  if (action === 'busca') {
    clock.open(8);
    for (const u of nodes) u.send({ type: 'batch', items: [1, 2].map((id) => ({ type: 'seek', lane: id, gen: 1, offsetSamples: 8 * SR, fadeInFrames: 1024, dropPartial: true, tempo, pitch, process: true, arm: 8, armDelay: 0, hold: true })) });
    clock.publish(8, 6, rig.time, rig.time + 1.5);
  } else if (action === 'bpm') {
    const at = rig.time + 0.06;
    const offsetSamples = Math.round((at - T1) * SR * tempo);
    for (const u of nodes) u.send({ type: 'batch', items: [1, 2].map((id) => ({ type: 'retime', lane: id, tempo: 1.15, pitch, process: true, offsetSamples, at, crossfadeFrames: 512 })) });
  } else {
    const at = rig.time + 0.3;
    for (const u of nodes) u.send({ type: 'batch', items: [1, 2].map((id) => ({ type: 'jump', lane: id, at, resumeAt: at, offsetSamples: SR, crossfadeFrames: 256 })) });
  }
  rig.run(300);
  return { st: rig.count.st, f32: rig.count.f32, out: nodes.map((u, i) => u.left.slice(marks[i])) };
}

for (const action of ['busca', 'bpm', 'loop']) {
  test(`primeira ${action === 'busca' ? 'busca' : action === 'bpm' ? 'troca de BPM' : 'volta de loop'} depois do Play: nenhum SoundTouch nem bloco criado com a voz guardada, e a mesma saída`, () => {
    const withSpares = firstAfterPlay(action, true);
    const without = firstAfterPlay(action, false);
    assert.equal(withSpares.st, 0, 'nenhum SoundTouch criado');
    assert.equal(withSpares.f32, 0, 'nenhum bloco de memória criado (filas já do tamanho certo)');
    // sem a voz guardada: um SoundTouch por pista que soa, no mesmo lote (o que a revisão achou)
    assert.equal(without.st, 6);
    assert.ok(without.f32 >= 6 * 3, `blocos criados sem a voz guardada: ${without.f32}`);
    for (let n = 0; n < 3; n++) {
      sameOutput(withSpares.out[n], without.out[n], `faixa ${n + 1}`);
      assert.ok(energy(withSpares.out[n], 150 * Q, 300 * Q) > 10, 'soa depois da ação');
    }
  });
}

test("'spares': só a pista que soa com SoundTouch e tem áudio pela frente ganha voz guardada, na vez da thread", () => {
  const rig = makeRig();
  const u = rig.track();
  const long = music(SR * 20, 1);
  const short = music(SR * 3, 2);
  const opts = (d, extra) => ({ left: d, right: d, sampleRate: SR, primeTargetFrames: 2048, ...extra });
  u.send({ type: 'add', lane: 1, gen: 1, options: opts(long, { tempo: 1.1, pitch: 1, process: true }) });
  u.send({ type: 'add', lane: 2, gen: 1, options: opts(short, { tempo: 1.1, pitch: 1, process: true }) });
  u.send({ type: 'add', lane: 3, gen: 1, options: opts(long, {}) });
  u.send({ type: 'add', lane: 4, gen: 1, options: opts(long, { tempo: 1.1, pitch: 1, process: true }) });
  for (const id of [1, 2, 3]) u.send({ lane: id, startTime: rig.time });
  // a 4 só entra daqui a 10 s
  u.send({ lane: 4, startTime: rig.time + 10 });
  rig.run(40);
  u.send({ type: 'spares' });
  assert.equal(laneOf(u, 1).spareVoices.length, 1, 'longa com SoundTouch soando');
  assert.equal(laneOf(u, 2).spareVoices.length, 0, 'curta: menos de 4 s pela frente');
  assert.equal(laneOf(u, 3).spareVoices.length, 0, 'leitura direta: voz nova não custa nada');
  assert.equal(laneOf(u, 4).spareVoices.length, 0, 'ainda não soa');
  const spare = laneOf(u, 1).spareVoices[0];
  const cur = laneOf(u, 1).voice;
  assert.equal(spare.data, null, 'guardada, sem o áudio');
  for (const k of ['_inputBuffer', '_intermediateBuffer', '_outputBuffer']) {
    const mine = spare.stEngine[k]._vector.length;
    const theirs = cur.stEngine[k]._vector.length;
    assert.ok(mine >= theirs && mine <= theirs + 2 * 512 + 2, `${k}: ${mine} x ${theirs} (as da voz que soa e a folga)`);
  }
  // a voz que soa cresceu as filas: o próximo aviso só faz crescer as da guardada, sem criar outra
  cur.stEngine._outputBuffer.ensureCapacity((spare.stEngine._outputBuffer._vector.length >> 1) + 100);
  u.send({ type: 'spares' });
  assert.equal(laneOf(u, 1).spareVoices.length, 1);
  assert.equal(laneOf(u, 1).spareVoices[0], spare, 'a mesma voz guardada');
  assert.ok(spare.stEngine._outputBuffer._vector.length >= cur.stEngine._outputBuffer._vector.length);
  // de novo: já tem, nada muda
  u.send({ type: 'spares' });
  assert.equal(laneOf(u, 1).spareVoices.length, 1);
  // a vez da thread: no máximo 4 por bloco
  const rig2 = makeRig();
  const w = rig2.track();
  for (let id = 1; id <= 7; id++) {
    w.send({ type: 'add', lane: id, gen: 1, options: opts(music(SR * 20, id), { tempo: 1.1, pitch: 1, process: true }) });
    w.send({ lane: id, startTime: rig2.time });
  }
  rig2.run(40);
  const count = () => Array.from(w.proc.lanes.values()).filter((e) => e.lane.spareVoices.length > 0).length;
  w.send({ type: 'spares' });
  assert.equal(count(), 4, 'quatro neste bloco');
  w.send({ type: 'spares' });
  assert.equal(count(), 4, 'o resto espera o próximo bloco');
  rig2.run(1);
  w.send({ type: 'ping', round: 1 });
  assert.equal(count(), 7, 'o ping da conferência completa');
});

// ---------------------------------------------------------------------------------------------
// Reserva no meio de uma troca de BPM marcada
// ---------------------------------------------------------------------------------------------

function breakVoice(u, id = 1) {
  const v = laneOf(u, id).voice;
  v.read = () => { throw new Error('voz quebrada'); };
  return v;
}

/**
 * A pista toca ao vivo (BPM t0, tom p0) ou o processado (rendered); a troca para t1/p1 está marcada
 * para 20 blocos depois do bloco K, em que a voz principal quebra. A referência não quebra: no bloco K
 * recebe a busca para o ponto nominal da voz com o BPM, o tom e o áudio de antes, e a mesma troca.
 */
function retimeBreak(rendered) {
  const t0 = 1.08;
  const p0 = Math.pow(2, 2 / 12);
  const t1 = 0.94;
  const p1 = Math.pow(2, -1 / 12);
  const K = 300;
  const data = music(SR * 10, 4);
  const proc = rendered ? music(Math.ceil((SR * 10) / t0), 9) : null;
  const at = ((K + 20) * Q) / SR;
  const offAt = Math.round(at * SR * t0);
  const retime = { type: 'retime', lane: 1, tempo: t1, pitch: p1, process: true, offsetSamples: offAt, at, crossfadeFrames: 512 };
  const renderedMsg = { type: 'rendered', lane: 1, left: proc, right: proc, tempo: t0, pitch: p0, leadFrames: 0 };
  const start = (u) => {
    u.send({ type: 'add', lane: 1, gen: 1, options: { left: data, right: data, sampleRate: SR, primeTargetFrames: 2048, tempo: t0, pitch: p0, process: true } });
    if (rendered) {
      u.send(renderedMsg);
      // a voz passa a ler o processado (como depois do render da música)
      u.send({ type: 'seek', lane: 1, offsetSamples: 0, startTime: 0, fadeInFrames: 1, tempo: t0, pitch: p0, process: true });
    }
    u.send({ lane: 1, startTime: 0 });
  };
  const rigA = makeRig(PLAIN);
  const a = rigA.track();
  start(a);
  rigA.run(K - 10);
  a.send(retime);
  let recovered = null;
  rigA.run(10 + 200, (q) => {
    if (q === 10) breakVoice(a);
    if (q === 11) recovered = laneOf(a).voice;
  });
  const rigB = makeRig(PLAIN);
  const b = rigB.track();
  start(b);
  rigB.run(K - 10);
  b.send(retime);
  rigB.run(10);
  const P = Math.round(K * Q * t0);
  if (rendered) b.send(renderedMsg);
  b.send({ type: 'seek', lane: 1, offsetSamples: P, startTime: rigB.time, fadeInFrames: 256, tempo: t0, pitch: p0, process: true });
  b.send(retime);
  rigB.run(200);
  return { a, b, K, recovered, t0, p0, at };
}

for (const rendered of [false, true]) {
  test(`reserva antes da hora de uma troca de BPM marcada: a voz de reserva segue ${rendered ? 'no processado' : 'ao vivo'} de antes até o salto, igual à referência`, () => {
    const { a, b, K, recovered, t0, p0, at } = retimeBreak(rendered);
    assert.equal(a.messages.filter((m) => m && m.type === 'laneFailover').length, 1);
    // a reserva assumiu nos valores da voz que quebrou, não nos da troca marcada
    assert.equal(recovered.rendered, rendered);
    if (rendered) assert.equal(recovered.tempoScale, t0);
    else { assert.equal(recovered.tempo, t0); assert.equal(recovered.pitch, p0); }
    // depois do fade da reserva (256), igual à referência, inclusive no salto para o BPM novo
    let e = 0;
    for (let k = K * Q + 256; k < a.left.length; k++) {
      if (!close(a.left[k], b.left[k])) assert.fail(`quadro ${k}: ${a.left[k]} x ${b.left[k]}`);
      e += a.left[k] * a.left[k];
    }
    assert.ok(e > 10, 'soa');
    assert.ok(Math.round(at * SR) < a.left.length, 'o salto ficou dentro do trecho comparado');
    assert.equal(laneOf(a).voice.tempo === 0.94 || laneOf(a).voice.tempoScale === 0.94, true, 'depois do salto, BPM novo');
  });
}

// ---------------------------------------------------------------------------------------------
// Pista guardada: uma voz, na conta da thread, com teto
// ---------------------------------------------------------------------------------------------

test('pista guardada (park): uma voz guardada só, na conta da thread e dentro do teto; o Play seguinte reaproveita a que ficou com o SoundTouch', () => {
  const rig = makeRig();
  const clock = makeClock48();
  // teto para uma voz e meia: das três pistas, só uma guarda o SoundTouch
  const u = rig.track({ parkedSpareBytes: 400 * 1024 });
  u.send({ type: 'clock', buffer: clock.buffer });
  const tempo = 1.1;
  for (let id = 1; id <= 3; id++) {
    u.send({ type: 'add', lane: id, gen: 1, options: { left: music(SR * 20, id), right: music(SR * 20, id + 5), sampleRate: SR, primeTargetFrames: 2048, tempo, pitch: 1, process: true } });
    u.send({ lane: id, startTime: rig.time });
  }
  rig.run(100);
  u.send({ type: 'spares' });
  // uma busca: a voz que soava vira fade-out e depois guardada
  for (let id = 1; id <= 3; id++) u.send({ type: 'seek', lane: id, offsetSamples: 5 * SR, startTime: rig.time, fadeInFrames: 256, tempo, pitch: 1, process: true });
  rig.run(20);
  // no ar a pista guarda até duas (SPARE_VOICES): a segunda entra pelo mesmo caminho das vozes que saem
  const Voice = rig.get('Voice');
  const makeData = rig.get('makeData');
  for (let id = 1; id <= 3; id++) {
    const lane = laneOf(u, id);
    assert.equal(lane.spareVoices.length, 1);
    lane.recycle(new Voice(makeData(null, null, 0), SR, tempo, 1, 0, 2048, true));
    assert.equal(lane.spareVoices.length, 2, 'no ar: duas');
  }
  for (let id = 1; id <= 3; id++) u.send({ type: 'park', lane: id, dropPartial: true });
  const kept = [1, 2, 3].map((id) => laneOf(u, id).spareVoices);
  for (const s of kept) assert.equal(s.length, 1, 'guardada: uma só');
  const heavy = kept.filter((s) => s[0].stEngine).length;
  assert.equal(heavy, 1, 'só uma cabe no teto; as outras soltam o SoundTouch');
  const bytes = rig.get('parkedSpareBytes');
  assert.ok(bytes > 100 * 1024 && bytes <= 400 * 1024, `conta das paradas: ${bytes}`);
  // Play: a pista com o SoundTouch guardado não cria nada; as outras criam um cada
  rig.count.st = 0;
  clock.open(9);
  u.send({ type: 'batch', items: [1, 2, 3].map((id) => ({ type: 'seek', lane: id, gen: 1, offsetSamples: 0, fadeInFrames: 1024, dropPartial: true, tempo, pitch: 1, process: true, arm: 9, armDelay: 0 })) });
  assert.equal(rig.count.st, 2);
  assert.equal(rig.get('parkedSpareBytes'), 0, 'tocando de novo: fora da conta');
  clock.publish(9, 3, rig.time, rig.time + 1.5);
  rig.run(60);
  for (let id = 1; id <= 3; id++) assert.ok(laneOf(u, id).voice.heard, `pista ${id} tocando`);
  // guardada e solta: a conta volta a zero
  for (let id = 1; id <= 3; id++) u.send({ type: 'park', lane: id });
  assert.ok(rig.get('parkedSpareBytes') > 0);
  for (let id = 1; id <= 3; id++) u.send({ type: 'drop', lane: id });
  assert.equal(rig.get('parkedSpareBytes'), 0);
});

test('pista no BPM e tom originais: as guardadas soltam o SoundTouch; o teto vem das opções do nó', () => {
  const rig = makeRig();
  const u = rig.track({ parkedSpareBytes: 5 * 1024 * 1024 });
  assert.equal(rig.get('parkedSpareCap'), 5 * 1024 * 1024);
  u.send({ type: 'add', lane: 1, gen: 1, options: { left: music(SR * 20, 1), sampleRate: SR, primeTargetFrames: 2048, tempo: 1.1, pitch: 1, process: true } });
  u.send({ lane: 1, startTime: rig.time });
  rig.run(60);
  u.send({ type: 'spares' });
  const lane = laneOf(u);
  assert.ok(lane.spareVoices[0].stEngine);
  // volta ao BPM original tocando: a guardada solta o SoundTouch, e a voz que sai de uso também
  const old = lane.voice;
  u.send({ type: 'seek', lane: 1, offsetSamples: 3 * SR, startTime: rig.time, fadeInFrames: 256, tempo: 1, pitch: 1, process: false });
  assert.equal(lane.spareVoices.every((v) => !v.stEngine), true);
  rig.run(20);
  assert.ok(lane.spareVoices.includes(old), 'a voz do fade-out foi guardada');
  assert.equal(old.stEngine, null, 'sem o SoundTouch');
  assert.equal(lane.voice.filter, null, 'lendo direto');
});

// ---------------------------------------------------------------------------------------------
// Pool: o pedido das vozes guardadas e o teto pela memória
// ---------------------------------------------------------------------------------------------

test('parkedSpareBytesFor: 16 MB até 4 GB, 32 MB até 8 GB, 64 MB acima', () => {
  const GB = 1024 ** 3;
  assert.equal(parkedSpareBytesFor(4 * GB), 16 * 1024 * 1024);
  assert.equal(parkedSpareBytesFor(8 * GB), 32 * 1024 * 1024);
  assert.equal(parkedSpareBytesFor(16 * GB), 64 * 1024 * 1024);
  assert.equal(parkedSpareBytesFor(undefined), 32 * 1024 * 1024, 'sem a medida: como 8 GB');
});

test("pool: depois da largada, 'spares' a cada nó, um por vez, em duas rodadas; o nó nasce com o teto", async () => {
  const made = [];
  const prevNode = globalThis.AudioWorkletNode;
  const prevDesk = globalThis.vsDesktop;
  globalThis.vsDesktop = { totalMemory: 4 * 1024 ** 3 };
  globalThis.AudioWorkletNode = function (_ctx, name, opts) {
    const sent = [];
    const n = { name, opts, sent, port: { onmessage: null, postMessage(m) { sent.push({ m, t: performance.now() }); } }, onprocessorerror: null, connect: (d) => d, disconnect() {} };
    made.push(n);
    return n;
  };
  try {
    const pool = new TrackPlayerPool({ createStereoPanner: () => ({ pan: { value: 0 }, connect: (d) => d, disconnect() {} }) });
    const dest = {};
    pool.ensure('a', dest, false);
    pool.ensure('b', dest, false);
    pool.ensure('c', dest, false);
    assert.equal(made.length, 3);
    for (const n of made) assert.equal(n.opts.processorOptions.parkedSpareBytes, 16 * 1024 * 1024, 'teto de máquina de 4 GB');
    const spares = (n) => n.sent.filter((x) => x.m && x.m.type === 'spares');
    // a largada decidida chega por um nó
    made[1].port.onmessage({ data: { type: 'launched', arm: 5, at: 1, asked: 1 } });
    await new Promise((r) => setTimeout(r, SPARE_ROUNDS_MS[0] - 100));
    assert.equal(made.reduce((s, n) => s + spares(n).length, 0), 0, 'nada antes da primeira rodada');
    await new Promise((r) => setTimeout(r, 100 + 3 * SPARE_STEP_MS + 60));
    for (const n of made) assert.equal(spares(n).length, 1, 'primeira rodada: um pedido por nó');
    const times = made.map((n) => spares(n)[0].t).sort((x, y) => x - y);
    assert.ok(times[1] - times[0] >= SPARE_STEP_MS - 2 && times[2] - times[1] >= SPARE_STEP_MS - 2, `um nó por vez: ${times.map((t) => (t - times[0]).toFixed(1)).join(', ')} ms`);
    await new Promise((r) => setTimeout(r, SPARE_ROUNDS_MS[1] - SPARE_ROUNDS_MS[0] + 3 * SPARE_STEP_MS + 60));
    for (const n of made) assert.equal(spares(n).length, 2, 'segunda rodada');
    // o mesmo 'launched' repetido por outro nó não pede de novo
    made[2].port.onmessage({ data: { type: 'launched', arm: 5, at: 1, asked: 1 } });
    await new Promise((r) => setTimeout(r, SPARE_ROUNDS_MS[0] + 3 * SPARE_STEP_MS + 60));
    for (const n of made) assert.equal(spares(n).length, 2);
  } finally {
    globalThis.AudioWorkletNode = prevNode;
    if (prevDesk === undefined) delete globalThis.vsDesktop;
    else globalThis.vsDesktop = prevDesk;
  }
});

// ---------------------------------------------------------------------------------------------
// Motor: o começo processado não disputa a máquina com a música no ar
// ---------------------------------------------------------------------------------------------

function method(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `achei ${signature.trim()}`);
  const end = src.indexOf('\n  }\n', start);
  return src.slice(start, end + 4);
}

test('começo processado tocando: nunca o da música no ar, nem durante o render dela, nem com até 4 threads', () => {
  const engine = read('src/lib/audioEngine.ts');
  const gate = method(engine, '  private headsWhilePlaying(songId: string): boolean {');
  assert.match(gate, /if \(threads <= 4\) return false;/);
  assert.match(gate, /if \(songId === this\.currentSongId\) return false;/);
  assert.match(gate, /if \(this\.renderingSongs\.size > 0 \|\| this\.renderTimers\.size > 0\) return false;/);
  assert.match(gate, /return !\(this\.currentSongId && this\.needsRender\(this\.currentSongId\)\);/);
  const heads = method(engine, '  private async warmHeads(');
  // na entrada e a cada clipe (o render pode começar no meio)
  assert.equal(heads.split('if (playing && !this.headsWhilePlaying(songId)) return').length - 1, 2);
  assert.ok(heads.indexOf('if (playing && !this.headsWhilePlaying(songId)) return false;') < heads.indexOf('await this.gateFree()'), 'antes de qualquer espera');
});
