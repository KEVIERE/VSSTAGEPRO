// Começo já processado (passo E5): com BPM ou tom mudado, a largada toca o começo de cada faixa já
// passado pelo SoundTouch em segundo plano e emenda no SoundTouch ao vivo, do estado guardado, sem
// salto de fase nem de tempo. O processador roda de verdade, num contexto isolado
// (AudioWorkletGlobalScope simulado), com o relógio de 48 bytes da largada decidida na thread de
// áudio. Prova:
// - a pista com o começo pronto toca exatamente o mesmo (diferença 0) que a voz ao vivo, inclusive
//   na emenda, em vários BPM, tons, pontos, mono e só com o processamento forçado;
// - blocos de 128 quadros da ordem ao primeiro som, com e sem o começo pronto (busca armada e
//   pista nova armada, 72 e 87 pistas);
// - começo de outro ponto, BPM, tom ou tamanho não é usado (a pista segue ao vivo, igual a antes);
// - a troca de estado é repartida entre os blocos (no máximo 4 por bloco, fora as urgentes);
// - BPM mudado no meio do começo pronto: a voz segue ao vivo no ponto equivalente;
// - o guardado (teto pela memória, prioridade do setlist, variante) e a ligação no motor.
// Rodar com: node --experimental-strip-types --test tests/comeco-processado.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { headInputSpan, renderStretchHead, shareStretchHead, stretchHeadBuffers, stretchHeadBytes, voiceLeadFrames } from '../src/lib/stretchHead.ts';
import {
  clearProcessedStart, configureProcessedStart, dropProcessedSong, getProcessedStart, hasProcessedStart, processedKey,
  processedStartEpoch, processedStartPlan, processedStartStats, putProcessedStart, renderProcessedStart, setProcessedStartRenderer,
} from '../src/lib/processedStart.ts';

const SR = 48000;
const Q = 128;
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const stripExports = (s) => s.replace(/export\s*\{[^}]*\}\s*;?/g, '');
const SRC = stripExports(read('src/lib/soundtouch.vendor.js')) + '\n' + read('src/lib/paramTimeline.js') + '\n' + read('src/lib/clipPlayerProcessor.js');

function loadSandbox() {
  const sandbox = { currentTime: 0, sampleRate: SR, Float32Array, Int16Array, Int32Array, Math, Number, Atomics, console };
  sandbox.AudioWorkletProcessor = class {
    constructor() {
      const messages = [];
      this.port = { onmessage: null, postMessage: (m) => { if (m && m.type === 'many') messages.push(...m.items); else messages.push(m); }, messages };
    }
  };
  sandbox.procs = {};
  sandbox.registerProcessor = (name, cls) => { sandbox.procs[name] = cls; };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

function makeRig() {
  const sb = loadSandbox();
  const units = [];
  return {
    sb,
    get time() { return sb.currentTime; },
    track() {
      const proc = new sb.procs['track-player']({ processorOptions: {} });
      const u = { proc, left: [], right: [], messages: proc.port.messages, send: (m) => proc.port.onmessage && proc.port.onmessage({ data: m }) };
      units.push(u);
      return u;
    },
    units,
    run(quanta, after) {
      for (let q = 0; q < quanta; q++) {
        for (const u of units) {
          const L = new Float32Array(Q);
          const R = new Float32Array(Q);
          u.proc.process([], [[L, R]]);
          for (let i = 0; i < Q; i++) { u.left.push(L[i]); u.right.push(R[i]); }
        }
        sb.currentTime += Q / SR;
        if (after) after(q);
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
    realGen: () => Atomics.load(i32, 1),
  };
}

const laneOf = (u, id = 1) => u.proc.lanes.get(id).lane;
const firstSoundFrom = (u, from) => { for (let i = from; i < u.left.length; i++) if (u.left[i] !== 0) return i; return -1; };

/** Música de teste: dois senos por lado e ruído (16 bits), diferente em cada semente. */
function music(frames, seed) {
  const L = new Int16Array(frames);
  const R = new Int16Array(frames);
  let s = seed;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
  for (let i = 0; i < frames; i++) {
    const t = i / SR;
    L[i] = Math.round(8000 * Math.sin(2 * Math.PI * 220 * t) + 5000 * Math.sin(2 * Math.PI * 331 * t) + 3000 * rnd());
    R[i] = Math.round(7000 * Math.sin(2 * Math.PI * 277 * t) + 4000 * Math.sin(2 * Math.PI * 440 * t + 1) + 3000 * rnd());
  }
  return [L, R];
}

/** O começo pronto como o motor faz: lê do ponto menos o adiantamento da voz, o trecho que o SoundTouch precisa. */
function headFor(left, right, offset, tempo, pitch, frames = 12000) {
  const total = left.length;
  const start = Math.max(0, offset - voiceLeadFrames(SR, tempo, pitch));
  const cnt = Math.min(total - start, headInputSpan(SR, frames, tempo));
  const l = left.subarray(start, start + cnt);
  const r = right === left ? l : right.subarray(start, start + cnt);
  return renderStretchHead({ left: l, right: r, start, total, sr: SR, tempo, pitch, offset, frames });
}

// ---------------------------------------------------------------------------------------------
// Igual ao ao vivo, quadro a quadro
// ---------------------------------------------------------------------------------------------

/** Uma pista tocando 3 s do ponto X, com ou sem o começo pronto. */
function playLane({ tempo, pitch, X, mono, frames, process = true }, head) {
  const rig = makeRig();
  const u = rig.track();
  const total = 6 * SR;
  const [L, R0] = music(total, 7);
  const R = mono ? L : R0;
  const options = { left: L, right: R, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: X, tempo, pitch, process, fadeInFrames: 1 };
  let h = null;
  if (head) {
    h = head === true ? headFor(L, R, X, tempo, pitch, frames) : head(L, R);
    assert.ok(h, 'começo pronto feito');
    options.head = h;
  }
  u.send({ type: 'add', lane: 1, gen: 1, options });
  const v = laneOf(u).voice;
  const attached = !!v.head;
  u.send({ lane: 1, startTime: 0.2 });
  rig.run(Math.ceil((3.2 * SR) / Q));
  return { u, attached, primedAtAdd: v.primed, voice: laneOf(u).voice, head: h };
}

const EQ_CASES = [
  { name: 'BPM +10%, no meio', tempo: 1.1, pitch: 1, X: Math.floor(1.3 * SR), mono: false, frames: 12000 },
  { name: 'tom +2', tempo: 1, pitch: Math.pow(2, 2 / 12), X: Math.floor(0.7 * SR), mono: false, frames: 12000 },
  { name: 'BPM -10% e tom -3, do começo', tempo: 0.9, pitch: Math.pow(2, -3 / 12), X: 0, mono: false, frames: 12000 },
  { name: 'BPM +20% e tom +1, mono, trecho curto', tempo: 1.2, pitch: Math.pow(2, 1 / 12), X: 2 * SR, mono: true, frames: 2085 },
  { name: 'só o processamento forçado (bateria com tom mudado)', tempo: 1, pitch: 1, X: SR, mono: false, frames: 12000 },
];

for (const c of EQ_CASES) {
  test(`começo pronto toca igual ao ao vivo, inclusive na emenda: ${c.name}`, () => {
    const live = playLane(c, false);
    const ready = playLane(c, true);
    assert.equal(ready.attached, true, 'a voz recebeu o começo pronto');
    assert.equal(ready.primedAtAdd, true, 'pronta na chegada, sem pré-aquecer');
    const a = live.u.left;
    const b = ready.u.left;
    const ar = live.u.right;
    const br = ready.u.right;
    assert.equal(a.length, b.length);
    let sound = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i] || ar[i] !== br[i]) assert.fail(`diferença no quadro ${i} (${a[i]} x ${b[i]})`);
      if (a[i] !== 0) sound++;
    }
    assert.ok(sound > 2.5 * SR, `soou (${sound} quadros)`);
    // a emenda aconteceu: a voz passou para o SoundTouch ao vivo
    assert.equal(ready.voice.head, null);
    assert.equal(ready.voice.headRestored, true);
  });
}

test('busca no meio da música (voz e SoundTouch reaproveitados) com o começo pronto toca igual à busca ao vivo', () => {
  const tempo = 1.15;
  const pitch = Math.pow(2, -1 / 12);
  const X = Math.floor(2.2 * SR);
  const run = (withHead) => {
    const rig = makeRig();
    const u = rig.track();
    const [L, R] = music(5 * SR, 21);
    u.send({ type: 'add', lane: 1, gen: 1, options: { left: L, right: R, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: Math.floor(0.5 * SR), tempo, pitch, process: true, fadeInFrames: 1 } });
    u.send({ lane: 1, startTime: 0 });
    rig.run(80);
    // uma busca antes: a voz que tocava sai em fade e volta para as guardadas
    u.send({ type: 'seek', lane: 1, gen: 1, offsetSamples: Math.floor(3.5 * SR), startTime: rig.time + 0.1, fadeInFrames: 1024, dropPartial: true, tempo, pitch, process: true });
    rig.run(120);
    const spare = laneOf(u).spareVoices.slice();
    const m = { type: 'seek', lane: 1, gen: 1, offsetSamples: X, startTime: rig.time + 0.2, fadeInFrames: 1024, dropPartial: true, tempo, pitch, process: true };
    if (withHead) m.head = headFor(L, R, X, tempo, pitch);
    u.send(m);
    const v = laneOf(u).voice;
    const out = { u, attached: !!v.head, reused: spare.includes(v) && !!v.stEngine };
    rig.run(Math.ceil((2.5 * SR) / Q));
    return out;
  };
  const live = run(false);
  const ready = run(true);
  assert.equal(ready.attached, true);
  assert.equal(live.attached, false);
  assert.equal(ready.reused, true, 'a voz da busca é uma guardada, com o SoundTouch dela');
  assert.equal(live.reused, true);
  for (let i = 0; i < live.u.left.length; i++) {
    if (live.u.left[i] !== ready.u.left[i] || live.u.right[i] !== ready.u.right[i]) assert.fail(`diferença no quadro ${i}`);
  }
  assert.ok(ready.u.left.slice(-SR).some((x) => x !== 0), 'soando depois da emenda');
});

test('o SoundTouch dá a mesma saída com qualquer tamanho de pedido (o começo é feito em pedaços de 4096)', () => {
  // o começo pronto em 4096 contra a voz ao vivo em 128: o mesmo, quadro a quadro, no teste acima;
  // aqui, dois comprimentos de começo do mesmo ponto: o maior começa igual ao menor
  const [L, R] = music(3 * SR, 11);
  const a = headFor(L, R, SR, 1.1, Math.pow(2, 1 / 12), 3000);
  const b = headFor(L, R, SR, 1.1, Math.pow(2, 1 / 12), 9000);
  for (let i = 0; i < 3000; i++) {
    assert.equal(a.left[i], b.left[i]);
    assert.equal(a.right[i], b.right[i]);
  }
  assert.equal(a.from, SR - voiceLeadFrames(SR, 1.1, Math.pow(2, 1 / 12)));
});

// ---------------------------------------------------------------------------------------------
// Começo que não serve
// ---------------------------------------------------------------------------------------------

test('começo de outro ponto, BPM, tom ou tamanho não é usado: a pista toca ao vivo, igual a antes', () => {
  const c = { tempo: 1.1, pitch: 1, X: SR, mono: false, frames: 12000 };
  const live = playLane(c, false);
  const wrong = {
    ponto: (L, R) => headFor(L, R, SR + 1, 1.1, 1),
    bpm: (L, R) => headFor(L, R, SR, 1.12, 1),
    tom: (L, R) => headFor(L, R, SR, 1.1, Math.pow(2, 1 / 12)),
    tamanho: (L, R) => ({ ...headFor(L, R, SR, 1.1, 1), total: 5 * SR }),
    leitura: (L, R) => ({ ...headFor(L, R, SR, 1.1, 1), from: SR - 10 }),
  };
  for (const [name, make] of Object.entries(wrong)) {
    const r = playLane(c, make);
    assert.equal(r.attached, false, `${name}: não usado`);
    for (let i = 0; i < live.u.left.length; i++) {
      if (live.u.left[i] !== r.u.left[i]) assert.fail(`${name}: diferença no quadro ${i}`);
    }
  }
});

test('trecho que não cobre o que o SoundTouch lê: nenhum começo (a pista fica ao vivo)', () => {
  const [L, R] = music(2 * SR, 3);
  const start = SR - voiceLeadFrames(SR, 1.1, 1);
  // só 1000 quadros a partir do começo da leitura: falta o resto
  assert.equal(renderStretchHead({ left: L.subarray(start, start + 1000), right: R.subarray(start, start + 1000), start, total: L.length, sr: SR, tempo: 1.1, pitch: 1, offset: SR, frames: 12000 }), null);
  // perto do fim: o que passa do clipe é silêncio, não falta
  const near = headFor(L, R, L.length - 3000, 1.1, 1, 12000);
  assert.ok(near, 'começo perto do fim do clipe');
});

// ---------------------------------------------------------------------------------------------
// Blocos até soar
// ---------------------------------------------------------------------------------------------

// silêncio nos primeiros 2 s e som depois: o primeiro quadro diferente de zero é o do ponto novo
function songData(frames, seed) {
  const a = new Int16Array(frames);
  for (let i = 2 * SR; i < frames; i++) a[i] = ((i + seed) % 20000) + 500;
  return a;
}

/**
 * Busca armada para todas as pistas, num lote por nó, como o seekArmed e o armBundleSend mandam:
 * `nodes` faixas com `perNode` pistas cada, todas soando no ponto novo (2,5 s). withHead: cada
 * busca leva o começo pronto do ponto dela.
 */
function seekLaunch({ tempo, nodes, perNode }, withHead) {
  const rig = makeRig();
  const clock = makeClock48();
  const lanes = [];
  for (let n = 0; n < nodes; n++) {
    const u = rig.track();
    u.send({ type: 'clock', buffer: clock.buffer });
    for (let id = 1; id <= perNode; id++) {
      const d = songData(4 * SR, n * 31 + id);
      u.send({ type: 'add', lane: id, gen: 1, options: { left: d, right: d, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: Math.floor(0.5 * SR), tempo, pitch: 1, process: true } });
      lanes.push({ u, id, d });
    }
  }
  for (const l of lanes) l.u.send({ lane: l.id, startTime: rig.time });
  rig.run(60);
  const ARM = 5;
  clock.open(ARM);
  const off = Math.floor(2.5 * SR);
  const byNode = new Map();
  for (const l of lanes) {
    const m = { type: 'seek', lane: l.id, gen: 1, offsetSamples: off, fadeInFrames: 1024, dropPartial: true, tempo, pitch: 1, process: true, arm: ARM, armDelay: 0, hold: true };
    if (withHead) m.head = headFor(l.d, l.d, off, tempo, 1);
    if (!byNode.has(l.u)) byNode.set(l.u, []);
    byNode.get(l.u).push(m);
  }
  const marks = rig.units.map((u) => u.left.length);
  for (const [u, items] of byNode) u.send({ type: 'batch', items });
  const attached = lanes.filter((l) => laneOf(l.u, l.id).voice.head).length;
  clock.publish(ARM, lanes.length, rig.time, rig.time + 1.5);
  let k = -1;
  for (let q = 0; q < 1000 && k < 0; q++) {
    rig.run(1);
    rig.units.forEach((u, i) => {
      const f = firstSoundFrom(u, marks[i]);
      if (f >= 0 && (k < 0 || f - marks[i] < k)) k = f - marks[i];
    });
  }
  return { blocks: Math.floor(k / Q), ms: (k / SR) * 1000, attached, lanes: lanes.length };
}

/**
 * Largada a frio (pista nova, armada): o 'add' leva o áudio, a armação e, withHead, o começo pronto.
 * shared: o áudio vem numa mensagem 'stream' logo atrás do 'add', como no transporte compartilhado.
 */
function coldLaunch({ tempo, nodes, perNode }, withHead, stream = false) {
  const rig = makeRig();
  const clock = makeClock48();
  for (let n = 0; n < nodes; n++) rig.track().send({ type: 'clock', buffer: clock.buffer });
  rig.run(4);
  const ARM = 9;
  clock.open(ARM);
  const off = Math.floor(2.5 * SR);
  const total = 4 * SR;
  const marks = rig.units.map((u) => u.left.length);
  rig.units.forEach((u, n) => {
    const items = [];
    for (let id = 1; id <= perNode; id++) {
      const d = songData(total, n * 31 + id);
      const options = { sampleRate: SR, primeTargetFrames: 2048, offsetSamples: off, tempo, pitch: 1, process: true, fadeInFrames: 512, arm: ARM, armDelay: 0 };
      if (stream) options.totalFrames = total;
      else { options.left = d; options.right = d; }
      if (withHead) options.head = headFor(d, d, off, tempo, 1);
      items.push({ type: 'add', lane: id, gen: 1, options });
      if (stream) items.push({ type: 'stream', lane: id, gen: 1, total, stereo: true, pieces: [{ offset: 0, left: d, right: d }] });
    }
    u.send({ type: 'batch', items });
  });
  const confirmed = rig.units.reduce((n, u) => n + [...u.proc.lanes.values()].filter((e) => e.lane.readyPosted).length, 0);
  clock.publish(ARM, nodes * perNode, rig.time, rig.time + 1.5);
  let k = -1;
  for (let q = 0; q < 1000 && k < 0; q++) {
    rig.run(1);
    rig.units.forEach((u, i) => {
      const f = firstSoundFrom(u, marks[i]);
      if (f >= 0 && (k < 0 || f - marks[i] < k)) k = f - marks[i];
    });
  }
  return { blocks: Math.floor(k / Q), ms: (k / SR) * 1000, confirmed };
}

const SEEK72 = { tempo: 1.1, nodes: 24, perNode: 3 }; // 72 pistas soando, SoundTouch ao vivo
const SEEK87 = { tempo: 1.1, nodes: 29, perNode: 3 }; // 87 pistas soando

test('busca armada com o começo pronto: soa em até 2 blocos (antes: a cota de pré-aquecimento)', () => {
  const live72 = seekLaunch(SEEK72, false);
  const head72 = seekLaunch(SEEK72, true);
  const live87 = seekLaunch(SEEK87, false);
  const head87 = seekLaunch(SEEK87, true);
  assert.equal(head72.attached, 72);
  assert.equal(head87.attached, 87);
  assert.equal(live87.attached, 0);
  // a largada sai LAUNCH_AHEAD_QUANTA (2) blocos depois da ordem, com todas confirmadas na chegada
  assert.ok(head72.blocks <= 2, `72 pistas com o começo pronto: ${head72.blocks} blocos`);
  assert.ok(head87.blocks <= 2, `87 pistas com o começo pronto: ${head87.blocks} blocos`);
  // ao vivo: 3 vozes pré-aquecem por bloco (PUMP_BUDGET), 87 pistas são ~29 blocos
  assert.ok(live72.blocks >= 20, `72 pistas ao vivo: ${live72.blocks} blocos`);
  assert.ok(live87.blocks >= 25, `87 pistas ao vivo: ${live87.blocks} blocos (${live87.ms.toFixed(1)} ms)`);
});

test('largada a frio (pista nova armada) com o começo pronto: confirma na chegada e soa em até 2 blocos', () => {
  const live = coldLaunch(SEEK87, false);
  const head = coldLaunch(SEEK87, true);
  assert.equal(head.confirmed, 87, 'todas confirmaram na chegada do add');
  assert.equal(live.confirmed, 0);
  assert.ok(head.blocks <= 2, `com o começo pronto: ${head.blocks} blocos`);
  assert.ok(live.blocks >= 25, `ao vivo: ${live.blocks} blocos (${live.ms.toFixed(1)} ms)`);
});

test('largada a frio com o áudio chegando logo atrás do add: confirma na chegada do áudio, não antes', () => {
  const head = coldLaunch(SEEK87, true, true);
  assert.equal(head.confirmed, 87, 'confirmadas na chegada do stream');
  assert.ok(head.blocks <= 2, `${head.blocks} blocos`);
  // sem o áudio de onde o SoundTouch continua, a pista não confirma (senão a voz ao vivo ficaria sem dado)
  const rig = makeRig();
  const clock = makeClock48();
  const u = rig.track();
  u.send({ type: 'clock', buffer: clock.buffer });
  clock.open(4);
  const total = 4 * SR;
  const off = Math.floor(2.5 * SR);
  const d = songData(total, 1);
  const h = headFor(d, d, off, 1.1, 1);
  u.send({ type: 'add', lane: 1, gen: 1, options: { totalFrames: total, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: off, tempo: 1.1, pitch: 1, process: true, arm: 4, armDelay: 0, head: h } });
  assert.equal(laneOf(u).readyPosted, false, 'sem áudio: não confirma');
  // só até o fim do trecho pronto: ainda falta de onde o SoundTouch continua
  u.send({ type: 'stream', lane: 1, gen: 1, total, stereo: true, pieces: [{ offset: 0, left: d.subarray(0, h.state.srcPos), right: d.subarray(0, h.state.srcPos) }] });
  assert.equal(laneOf(u).readyPosted, false, 'sem o áudio da continuação: não confirma');
  u.send({ type: 'append', lane: 1, gen: 1, offset: h.state.srcPos, left: d.subarray(h.state.srcPos), right: d.subarray(h.state.srcPos) });
  rig.run(1);
  assert.equal(laneOf(u).readyPosted, true, 'com o áudio: confirma');
});

// ---------------------------------------------------------------------------------------------
// Troca de estado repartida
// ---------------------------------------------------------------------------------------------

test('a troca para o ao vivo é repartida: no máximo 4 por bloco, a partir de 0,1 s antes da largada, e a saída fica igual', () => {
  const N = 60;
  const frames = 2048; // 16 blocos de começo pronto; urgente nos últimos 1024 quadros
  const tempo = 1.1;
  const pitch = Math.pow(2, 2 / 12);
  const X = SR;
  const total = 3 * SR;
  const run = (withHead) => {
    const rig = makeRig();
    const u = rig.track();
    for (let id = 1; id <= N; id++) {
      const [L, R] = music(total, id * 13);
      const options = { left: L, right: R, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: X, tempo, pitch, process: true, fadeInFrames: 1 };
      if (withHead) options.head = headFor(L, R, X, tempo, pitch, frames);
      u.send({ type: 'add', lane: id, gen: 1, options });
    }
    // começa daqui a 0,2 s: as vozes ao vivo têm tempo de pré-aquecer, e a troca só começa 0,1 s antes
    for (let id = 1; id <= N; id++) u.send({ lane: id, startTime: 0.2 });
    const voices = [];
    for (let id = 1; id <= N; id++) voices.push(laneOf(u, id).voice);
    const perBlock = [];
    let before = 0;
    rig.run(Math.ceil((0.8 * SR) / Q), () => {
      const now = voices.filter((v) => v.headRestored).length;
      perBlock.push({ t: rig.time, n: now - before });
      before = now;
    });
    return { u, perBlock, voices };
  };
  const live = run(false);
  const ready = run(true);
  // nenhuma antes de 0,1 s da largada
  for (const b of ready.perBlock) if (b.t < 0.1 - 1e-9) assert.equal(b.n, 0, `troca antes da hora em ${b.t}`);
  // no máximo 4 por bloco (a largada ainda não chegou: nenhuma urgente)
  for (const b of ready.perBlock) assert.ok(b.n <= 4, `${b.n} trocas num bloco`);
  assert.equal(ready.perBlock.filter((b) => b.n > 0).length, 15, '60 pistas em 15 blocos');
  assert.ok(ready.voices.every((v) => v.headRestored && v.head === null), 'todas trocadas e no ao vivo');
  // e a saída somada do nó é a mesma, quadro a quadro
  for (let i = 0; i < live.u.left.length; i++) {
    if (live.u.left[i] !== ready.u.left[i] || live.u.right[i] !== ready.u.right[i]) assert.fail(`diferença no quadro ${i}`);
  }
});

test('largada na hora com muitas pistas: as que a cota não alcançou trocam como urgentes, sem mudar a saída', () => {
  const N = 40;
  const frames = 1536; // 12 blocos de começo pronto; urgente nos últimos 1024 quadros (depois de 4 blocos)
  const tempo = 0.9;
  const pitch = Math.pow(2, -2 / 12);
  const X = Math.floor(0.6 * SR);
  const total = 2 * SR;
  const lanes = [];
  for (let id = 1; id <= N; id++) {
    const [L, R] = music(total, id * 17);
    lanes.push({ id, L, R, head: headFor(L, R, X, tempo, pitch, frames) });
  }
  const options = (l) => ({ left: l.L, right: l.R, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: X, tempo, pitch, process: true, fadeInFrames: 1, head: l.head });
  const quanta = Math.ceil((0.3 * SR) / Q);
  // todas no mesmo nó, largando já
  const rig = makeRig();
  const u = rig.track();
  for (const l of lanes) u.send({ type: 'add', lane: l.id, gen: 1, options: options(l) });
  for (const l of lanes) u.send({ lane: l.id, startTime: 0 });
  const voices = lanes.map((l) => laneOf(u, l.id).voice);
  const perBlock = [];
  let before = 0;
  rig.run(quanta, () => {
    const now = voices.filter((v) => v.headRestored).length;
    perBlock.push({ n: now - before, left: Math.min(...voices.map((v) => v.headLeft() || Infinity)) });
    before = now;
  });
  // cota de 4 por bloco enquanto falta mais de 1024 quadros; depois, todas as que sobraram de uma vez
  for (let q = 0; q < 3; q++) assert.equal(perBlock[q].n, 4, `bloco ${q}`);
  const urgent = perBlock.findIndex((b) => b.n > 4);
  assert.ok(urgent >= 3 && urgent <= 5, `urgentes no bloco ${urgent}`);
  assert.equal(perBlock.reduce((s, b) => s + b.n, 0), N);
  assert.ok(voices.every((v) => v.head === null && v.headRestored), 'todas no ao vivo');
  // referência: cada pista sozinha (troca no primeiro bloco), somadas na mesma ordem do nó
  const sumL = new Float32Array(quanta * Q);
  const sumR = new Float32Array(quanta * Q);
  for (const l of lanes) {
    const r = makeRig();
    const v = r.track();
    v.send({ type: 'add', lane: 1, gen: 1, options: options(l) });
    v.send({ lane: 1, startTime: 0 });
    r.run(quanta);
    for (let i = 0; i < sumL.length; i++) { sumL[i] += v.left[i]; sumR[i] += v.right[i]; }
  }
  let sound = 0;
  for (let i = 0; i < sumL.length; i++) {
    if (sumL[i] !== u.left[i] || sumR[i] !== u.right[i]) assert.fail(`diferença no quadro ${i}`);
    if (sumL[i] !== 0) sound++;
  }
  assert.ok(sound > 0.25 * SR, 'soou');
});

// ---------------------------------------------------------------------------------------------
// BPM e tom mudados no meio do começo pronto
// ---------------------------------------------------------------------------------------------

test('BPM mudado no meio do começo pronto: mesmo valor não mexe; outro valor segue ao vivo no ponto equivalente', () => {
  const rig = makeRig();
  const u = rig.track();
  const [L, R] = music(4 * SR, 5);
  const X = SR;
  const h = headFor(L, R, X, 1.1, 1);
  u.send({ type: 'add', lane: 1, gen: 1, options: { left: L, right: R, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: X, tempo: 1.1, pitch: 1, process: true, fadeInFrames: 1, head: h } });
  u.send({ lane: 1, startTime: 0 });
  rig.run(20);
  const v = laneOf(u).voice;
  assert.ok(v.head && v.headPos > 0, 'tocando o começo pronto');
  // o motor repete o mesmo BPM: a voz continua a mesma
  u.send({ lane: 1, gen: 1, tempo: 1.1, pitch: 1, process: true });
  assert.equal(laneOf(u).voice, v);
  const pos = v.headPos;
  // outro BPM: voz nova ao vivo, do ponto equivalente do original, sem o começo pronto
  u.send({ lane: 1, gen: 1, tempo: 1.2, pitch: 1, process: true });
  const w = laneOf(u).voice;
  assert.notEqual(w, v);
  assert.equal(w.head, null);
  assert.equal(w.tempo, 1.2);
  const expected = Math.floor(X + pos * 1.1);
  assert.equal(w.pos - w.leadFrames(), expected - w.leadFrames(), 'mesmo ponto do original');
  rig.run(200);
  const tail = u.left.slice(-SR / 4);
  assert.ok(tail.some((x) => x !== 0), 'segue soando');
});

// ---------------------------------------------------------------------------------------------
// O guardado
// ---------------------------------------------------------------------------------------------

function fakeHead(frames, mono = false) {
  const left = new Float32Array(frames);
  const st = { slope: 0, prevL: 0, prevR: 0, mid: new Float32Array(10), midEmpty: false, skip: 0, fin: new Float32Array(20), fmid: new Float32Array(0), fout: new Float32Array(30), capIn: 10, capMid: 0, capOut: 15, srcPos: 0, srcAt: 0 };
  return { offset: 0, from: 0, frames, tempo: 1.1, pitch: 1, sr: SR, total: SR, left, right: mono ? left : new Float32Array(frames), state: st };
}

test('guardado: teto pela memória da máquina', () => {
  assert.deepEqual(processedStartPlan(undefined), { seconds: 0.25, bytes: 64 * 1024 * 1024 });
  assert.deepEqual(processedStartPlan(8 * 1024 ** 3), { seconds: 0.25, bytes: 64 * 1024 * 1024 });
  assert.deepEqual(processedStartPlan(12 * 1024 ** 3), { seconds: 0.25, bytes: 128 * 1024 * 1024 });
  assert.deepEqual(processedStartPlan(16 * 1024 ** 3), { seconds: 0.5, bytes: 256 * 1024 * 1024 });
  // 87 faixas de 0,25 s a 48 kHz cabem algumas vezes nos 64 MB de uma máquina de 8 GB
  const one = stretchHeadBytes(headFor(...music(SR, 1), 0, 1.1, 1, 12000));
  assert.ok(one < 300 * 1024, `um clipe ocupa ${one} bytes`);
  assert.ok((64 * 1024 * 1024) / (one * 87) >= 3, 'pelo menos 3 músicas de 87 faixas');
});

test('guardado: chave, teto, prioridade do setlist e variante', () => {
  clearProcessedStart();
  const h = fakeHead(1000);
  const bytes = stretchHeadBytes(h);
  assert.equal(bytes, 1000 * 4 * 2 + (10 + 20 + 0 + 30) * 4);
  assert.equal(stretchHeadBytes(fakeHead(1000, true)), 1000 * 4 + 60 * 4, 'mono guarda um lado só');
  configureProcessedStart({ seconds: 0.25, bytes: bytes * 4 });
  const rank = (id) => ({ sel: 0, next: 1, other: 2, last: 3 })[id] ?? 9;
  const k = (i) => processedKey(`c${i}|src|48000|0|0`, 1.1, 1, true, SR);
  assert.equal(k(1), 'c1|src|48000|0|0|1.1|1|1|48000');
  assert.ok(putProcessedStart(k(1), 'other', 'v', fakeHead(1000), rank));
  assert.ok(putProcessedStart(k(2), 'other', 'v', fakeHead(1000), rank));
  assert.ok(putProcessedStart(k(3), 'next', 'v', fakeHead(1000), rank));
  assert.ok(putProcessedStart(k(4), 'next', 'v', fakeHead(1000), rank));
  assert.equal(processedStartStats().clips, 4);
  const e0 = processedStartEpoch();
  // a selecionada entra e a menos importante sai inteira
  assert.ok(putProcessedStart(k(5), 'sel', 'v', fakeHead(1000), rank));
  assert.equal(hasProcessedStart(k(1)), false);
  assert.equal(hasProcessedStart(k(2)), false, 'a que começou a sair sai inteira');
  assert.ok(processedStartEpoch() > e0);
  assert.equal(processedStartStats().clips, 3);
  // uma menos importante entra só no espaço livre, sem tirar as de cima
  assert.ok(putProcessedStart(k(6), 'last', 'v', fakeHead(1000), rank), 'cabe no espaço livre');
  assert.equal(putProcessedStart(k(7), 'last', 'v', fakeHead(1000), rank), false);
  assert.equal(hasProcessedStart(k(7)), false);
  assert.ok(hasProcessedStart(k(3)) && hasProcessedStart(k(4)) && hasProcessedStart(k(5)) && hasProcessedStart(k(6)));
  // BPM ou tom da música mudou: os começos dela feitos antes saem
  assert.ok(putProcessedStart(k(9), 'next', 'v2', fakeHead(1000), rank));
  assert.equal(hasProcessedStart(k(3)), false);
  assert.equal(hasProcessedStart(k(4)), false);
  assert.equal(getProcessedStart(k(9)).frames, 1000);
  dropProcessedSong('sel');
  assert.equal(hasProcessedStart(k(5)), false);
  // chave desligada: solta tudo e não guarda mais
  configureProcessedStart({ seconds: 0.25, bytes: 0 });
  assert.equal(processedStartStats().bytes, 0);
  assert.equal(putProcessedStart(k(10), 'sel', 'v', fakeHead(10), rank), false);
  clearProcessedStart();
});

test('guardado: o começo vem em memória compartilhada (a pista lê sem cópia) e o worker transfere os blocos', async () => {
  const [L, R] = music(SR, 2);
  setProcessedStartRenderer(async (input) => renderStretchHead(input));
  try {
    const start = Math.max(0, 1000 - voiceLeadFrames(SR, 1.1, 1));
    const cnt = headInputSpan(SR, 4000, 1.1);
    const input = { left: L.subarray(start, start + cnt), right: R.subarray(start, start + cnt), start, total: L.length, sr: SR, tempo: 1.1, pitch: 1, offset: 1000, frames: 4000 };
    const h = await renderProcessedStart(input);
    const plain = renderStretchHead(input);
    assert.ok(h.left.buffer instanceof SharedArrayBuffer);
    assert.equal(h.state.fin.buffer, h.left.buffer, 'um bloco só');
    assert.deepEqual(Array.from(h.left), Array.from(plain.left));
    assert.deepEqual(Array.from(h.state.fout), Array.from(plain.state.fout));
    assert.equal(h.state.srcPos, plain.state.srcPos);
    const shared = shareStretchHead(plain);
    assert.equal(stretchHeadBytes(shared), stretchHeadBytes(plain));
    // o worker devolve transferindo cada bloco uma vez
    const bufs = stretchHeadBuffers(plain);
    assert.equal(new Set(bufs).size, bufs.length);
  } finally {
    setProcessedStartRenderer(null);
  }
});

// ---------------------------------------------------------------------------------------------
// Ligação no motor
// ---------------------------------------------------------------------------------------------

function method(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `achei ${signature.trim()}`);
  const end = src.indexOf('\n  }\n', start);
  assert.ok(end > start, `fim de ${signature.trim()}`);
  return src.slice(start, end + 4);
}

test('motor: o começo pronto é feito no fundo e vai com a largada, a busca e o preparo', () => {
  const engine = read('src/lib/audioEngine.ts');
  // mesma chave do reprodutor por faixa; desligada, solta tudo
  const sync = method(engine, '  private syncStartCache(): boolean {');
  assert.match(sync, /configureProcessedStart\(on \? this\.headPlan : \{ seconds: this\.headPlan\.seconds, bytes: 0 \}\)/);
  assert.match(method(engine, '  private startWarm() {'), /this\.headPlan = processedStartPlan\(desktop\?\.totalMemory\);/);
  // no aquecimento, depois do começo cru de cada música, uma música por volta
  const warm = method(engine, '  private async warmStep() {');
  assert.equal(warm.split('if (await this.warmHeads(songId, pos, rank, playing)) return;').length - 1, 2);
  // portão: parada, só com o fundo livre; tocando, só a selecionada e a próxima, depois de a música
  // no ar receber todo o áudio, com pausa do tamanho do trabalho
  const heads = method(engine, '  private async warmHeads(');
  assert.match(heads, /if \(!processFor\(params\)\) return false;/);
  assert.match(heads, /playing \? songId !== st\.selectedSongId && songId !== st\.transport\.nextSongId : !\(await this\.gateFree\(\)\)/);
  assert.match(heads, /\(playing && !this\.onAirFeedsIdle\(\)\)/);
  assert.match(heads, /this\.isSettling\(\)/);
  assert.match(heads, /if \(playing\) await new Promise\(\(res\) => setTimeout\(res, Math\.max\(HEAD_PAUSE_MIN_MS, spent\)\)\);/);
  assert.match(heads, /putProcessedStart\(key, songId, variant, head, rank\)/);
  assert.match(method(engine, '  private async gateFree('), /import\('@\/lib\/backgroundGate'\)/);
  // a largada armada (preparo), a busca e a largada a frio levam o começo do ponto delas
  const send = method(engine, '  private armBundleSend(');
  assert.match(send, /head: this\.processedHeadFor\(clip, p\.sampleRate, p\.bufferLength, offsetSamples, tempo, pitch, process\)/);
  const seek = engine.slice(engine.indexOf('private async seekArmed('), engine.indexOf('if (!decided) {', engine.indexOf('private async seekArmed(')));
  assert.match(seek, /process, arm, armDelay, hold: hold \|\| entry, prime: !entry,\n\s*\/\/[^\n]*\n\s*head: this\.processedHeadFor\(clip, active\.sampleRate, active\.bufferLength, offsetSamples, tempo, pitch, process\)/);
  assert.match(engine, /const stretched = !this\.trackModeFor\(songId\) && wantsStretchedHead\(song\)/, 'sem a leitura do disco no clique');
  assert.match(engine, /\.\.\.\(head \? \{ head \} : \{\}\),\n\s*\.\.\.\(armCold \? \{ arm: armCold, armDelay \} : \{\}\),/);
  assert.equal(engine.split('...(head ? { head } : {}),').length - 1, 3, 'largada a frio e os dois preparos');
  // projeto trocado: o guardado sai
  assert.match(engine, /onAudioLibraryCleared\(\(\) => \{[\s\S]*?clearProcessedStart\(\);[\s\S]*?\}\);/);
  // o worker faz o começo e devolve transferindo
  const worker = read('src/workers/timeStretch.worker.ts');
  assert.match(worker, /ev\.data\.kind === 'head'/);
  assert.match(worker, /postMessage\(\{ id, ok: true, head \}, stretchHeadBuffers\(head\)\)/);
  // o processador: nenhuma troca de estado fora da cota, e a confirmação espera o áudio da continuação
  const proc = read('src/lib/clipPlayerProcessor.js');
  assert.match(proc, /v1\.headLeft\(\) <= HEAD_RESTORE_URGENT \|\| takeRestore\(\)\)\) v1\.restoreHead\(\);/);
  assert.match(proc, /if \(v\.filter\) return this\.headDataOk\(v\);/);
});
