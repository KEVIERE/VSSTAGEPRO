// Busca com a música tocando (cursor na régua, clique na grade), passo 7: o som vai junto com o
// cursor. O processador roda de verdade, num contexto isolado (AudioWorkletGlobalScope simulado),
// com o relógio de 48 bytes da largada decidida na thread de áudio. Prova:
// - o tempo, em blocos de 128 quadros, da chegada da ordem ao primeiro som do ponto novo, antes
//   (commit eccfb25, lido do git quando o histórico existe) e depois;
// - a pista que entra logo depois do ponto (até 2 s) segura a busca só até o áudio da entrada estar
//   nela (com ele já na memória, não atrasa nada) e entra inteira e alinhada; sem segurar, o começo
//   dela saía cortado quando o disco atrasava;
// - o envelope do ponto novo vale desde o primeiro quadro, sem estalo (fade-out 256, fade-in 1024);
// - a voz trocada é reaproveitada (o mesmo SoundTouch) e toca igual a uma voz nova;
// - os 'armed' da chegada saem numa mensagem só e já contam no relógio.
// Rodar com: node --experimental-strip-types --test tests/busca-cursor.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { holdsSeekEntry, holdsSeekLaunch, SEEK_HOLD_AHEAD_S, SEEK_HOLD_ENTRY_S } from '../src/lib/songSwitch.ts';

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

// Antes desta parte: o processador e o SoundTouch do commit em que a branch nasceu. Clone raso
// (sem o histórico) pula a comparação; os números ficam anotados nos testes.
const BEFORE_REV = 'eccfb2524362e1a2f56229a86fe1c43d70e6403b';
function fromGit(path) {
  try {
    return execFileSync('git', ['show', `${BEFORE_REV}:${path}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 24 });
  } catch {
    return null;
  }
}
const beforeProc = fromGit('src/lib/clipPlayerProcessor.js');
const beforeSt = fromGit('src/lib/soundtouch.vendor.js');
const BEFORE = beforeProc && beforeSt ? { soundtouch: stripExports(beforeSt), paramTimeline: NOW.paramTimeline, processor: beforeProc } : null;

function loadSandbox(src) {
  const sandbox = { currentTime: 0, sampleRate: SR, Float32Array, Int16Array, Int32Array, Math, Number, Atomics, console };
  sandbox.AudioWorkletProcessor = class {
    constructor() {
      const messages = [];
      const raw = [];
      this.port = { onmessage: null, postMessage: (m) => { raw.push(m); if (m && m.type === 'many') messages.push(...m.items); else messages.push(m); }, messages, raw };
    }
  };
  sandbox.procs = {};
  sandbox.registerProcessor = (name, cls) => { sandbox.procs[name] = cls; };
  vm.createContext(sandbox);
  vm.runInContext(src.soundtouch + '\n' + src.paramTimeline + '\n' + src.processor, sandbox);
  return sandbox;
}

function makeRig(src = NOW) {
  const sb = loadSandbox(src);
  const units = [];
  const times = [];
  return {
    sb,
    get time() { return sb.currentTime; },
    track() {
      const proc = new sb.procs['track-player']({ processorOptions: {} });
      const u = { proc, left: [], first: times.length, messages: proc.port.messages, raw: proc.port.raw, send: (m) => proc.port.onmessage && proc.port.onmessage({ data: m }) };
      units.push(u);
      return u;
    },
    units,
    run(quanta) {
      for (let q = 0; q < quanta; q++) {
        times.push(sb.currentTime);
        for (const u of units) {
          const L = new Float32Array(Q);
          const R = new Float32Array(Q);
          u.proc.process([], [[L, R]]);
          u.left.push(...L);
        }
        sb.currentTime += Q / SR;
      }
    },
    // hora do quadro k da saída do nó u
    timeOf(u, k) { return times[u.first + Math.floor(k / Q)] + (k % Q) / SR; },
  };
}

function makeClock48() {
  const buffer = new SharedArrayBuffer(48);
  const i32 = new Int32Array(buffer, 0, 12);
  const f64 = new Float64Array(buffer, 0, 6);
  return {
    buffer,
    // a conta das confirmadas passa a ser desta largada (o motor faz antes de mandar as ordens)
    open(arm) { Atomics.store(i32, 7, (arm & 0xffff) << 16); },
    publish(arm, expected, at, deadline) {
      f64[1] = at;
      f64[4] = deadline;
      Atomics.store(i32, 6, expected);
      Atomics.store(i32, 0, arm);
    },
    real: () => f64[2],
    realGen: () => Atomics.load(i32, 1),
    armed: () => Atomics.load(i32, 7) & 0xffff,
  };
}

function ramp(frames, seed = 0) {
  const a = new Int16Array(frames);
  for (let i = 0; i < frames; i++) a[i] = ((i + seed) % 30000) + 1;
  return a;
}
const val = (i, seed = 0) => (((i + seed) % 30000) + 1) / 32767;
const close = (a, b, tol = 1e-6) => Math.abs(a - b) < tol;
const of = (u, type) => u.messages.filter((m) => m.type === type);
const firstSoundFrom = (u, from) => { for (let i = from; i < u.left.length; i++) if (u.left[i] !== 0) return i; return -1; };
const laneOf = (u, id = 1) => u.proc.lanes.get(id).lane;

// ---------------------------------------------------------------------------------------------
// Blocos até soar
// ---------------------------------------------------------------------------------------------

// silêncio nos primeiros 2 s e som depois: o ponto antigo (0,5 s) é mudo e o novo (2,5 s) soa, então
// o primeiro quadro diferente de zero é o primeiro som do ponto novo
function songData(frames, seed) {
  const a = new Int16Array(frames);
  for (let i = 2 * SR; i < frames; i++) a[i] = ((i + seed) % 20000) + 500;
  return a;
}

/**
 * Uma música tocando no ponto antigo e a busca armada para todas as pistas, num lote por nó, como o
 * seekArmed manda. Pistas: 'soa' (toca no ponto novo), 'acabou' (já terminou), 'perto' (entra 0,5 s
 * depois) e 'longe' (entra 5 s depois). withHold: o motor de agora (só as que soam seguram, pela
 * regra holdsSeekLaunch); sem ele, o de antes (todas seguram e todas entram na conta).
 */
function seekScenario(src, { tempo, nodes, sounding, ended, near, far }, withHold) {
  const rig = makeRig(src);
  const clock = makeClock48();
  const processAll = tempo !== 1;
  const lanes = [];
  for (let n = 0; n < nodes; n++) {
    const u = rig.track();
    u.send({ type: 'clock', buffer: clock.buffer });
    let id = 1;
    const add = (kind, total) => {
      const d = songData(total, n * 31 + id);
      u.send({ type: 'add', lane: id, gen: 1, options: { left: d, right: d, sampleRate: SR, primeTargetFrames: 2048, offsetSamples: Math.floor(0.5 * SR), tempo, pitch: 1, process: processAll } });
      lanes.push({ u, id, kind, total });
      id++;
    };
    for (let i = 0; i < sounding; i++) add('soa', 4 * SR);
    for (let i = 0; i < ended; i++) add('acabou', SR);
    for (let i = 0; i < near; i++) add('perto', 4 * SR);
    for (let i = 0; i < far; i++) add('longe', 4 * SR);
  }
  for (const l of lanes) l.u.send({ lane: l.id, startTime: rig.time });
  rig.run(60);
  const ARM = 5;
  clock.open(ARM);
  const byNode = new Map();
  let expected = 0;
  for (const l of lanes) {
    const offsetSamples = l.kind === 'soa' ? Math.floor(2.5 * SR) : l.kind === 'acabou' ? l.total : 0;
    const armDelay = l.kind === 'perto' ? 0.5 : l.kind === 'longe' ? 5 : 0;
    const hold = holdsSeekLaunch(offsetSamples, l.total, armDelay);
    // a que entra logo depois segura só até o áudio da entrada estar nela (já está: confirma na chegada)
    const entry = holdsSeekEntry(offsetSamples, l.total, armDelay);
    if (!withHold || hold || entry) expected++;
    const m = { type: 'seek', lane: l.id, gen: 1, offsetSamples, fadeInFrames: 1024, dropPartial: true, tempo, pitch: 1, process: processAll, arm: ARM, armDelay };
    if (withHold) { m.hold = hold || entry; m.prime = !entry; }
    if (!byNode.has(l.u)) byNode.set(l.u, []);
    byNode.get(l.u).push(m);
  }
  const marks = rig.units.map((u) => u.left.length);
  for (const [u, items] of byNode) u.send({ type: 'batch', items });
  clock.publish(ARM, expected, rig.time, rig.time + 1.5);
  let k = -1;
  for (let q = 0; q < 1000 && k < 0; q++) {
    rig.run(1);
    rig.units.forEach((u, i) => {
      const f = firstSoundFrom(u, marks[i]);
      if (f >= 0 && (k < 0 || f - marks[i] < k)) k = f - marks[i];
    });
  }
  return { blocks: Math.floor(k / Q), ms: (k / SR) * 1000, expected, lanes: lanes.length };
}

const CASES = {
  semBpm: { tempo: 1, nodes: 12, sounding: 3, ended: 1, near: 1, far: 1 }, // 72 pistas
  bpm72: { tempo: 1.1, nodes: 12, sounding: 3, ended: 1, near: 1, far: 1 }, // 72 pistas, SoundTouch ao vivo
  bpm87: { tempo: 1.1, nodes: 29, sounding: 1, ended: 1, near: 0, far: 1 }, // 29 faixas soando, 87 pistas
};

test('busca: blocos até soar depois desta parte (2, 14 e 12)', () => {
  const semBpm = seekScenario(NOW, CASES.semBpm, true);
  const bpm72 = seekScenario(NOW, CASES.bpm72, true);
  const bpm87 = seekScenario(NOW, CASES.bpm87, true);
  // só as pistas que soam no ponto novo e as que entram logo depois (com o áudio já nelas, confirmam
  // na chegada) entram na conta da largada
  assert.equal(semBpm.expected, 48);
  assert.equal(bpm87.expected, 29);
  // sem BPM e sem tom: a ordem chega, as pistas confirmam na chegada e a largada sai 2 blocos à
  // frente (LAUNCH_AHEAD_QUANTA). Antes: 3 blocos.
  assert.ok(semBpm.blocks <= 2, `sem BPM/tom: ${semBpm.blocks} blocos`);
  // com SoundTouch ao vivo, o limite é a cota de pré-aquecimento por bloco (PUMP_BUDGET), só das
  // pistas que soam. Antes: 82 blocos (219 ms) nos dois casos.
  assert.ok(bpm72.blocks <= 14, `BPM, 72 pistas: ${bpm72.blocks} blocos (${bpm72.ms.toFixed(1)} ms)`);
  assert.ok(bpm87.blocks <= 12, `BPM, 87 pistas: ${bpm87.blocks} blocos (${bpm87.ms.toFixed(1)} ms)`);
});

test('busca: mesmo com todas as pistas segurando, o processador novo larga bem antes (2, 18 e 12)', () => {
  const semBpm = seekScenario(NOW, CASES.semBpm, false);
  const bpm72 = seekScenario(NOW, CASES.bpm72, false);
  const bpm87 = seekScenario(NOW, CASES.bpm87, false);
  assert.ok(semBpm.blocks <= 2, `sem BPM/tom: ${semBpm.blocks}`);
  assert.ok(bpm72.blocks <= 18, `BPM, 72 pistas: ${bpm72.blocks}`);
  assert.ok(bpm87.blocks <= 12, `BPM, 87 pistas: ${bpm87.blocks}`);
});

test('busca: antes desta parte (processador do eccfb25) levava 3, 82 e 82 blocos', { skip: !BEFORE && 'sem o histórico do git' }, () => {
  const semBpm = seekScenario(BEFORE, CASES.semBpm, false);
  const bpm72 = seekScenario(BEFORE, CASES.bpm72, false);
  const bpm87 = seekScenario(BEFORE, CASES.bpm87, false);
  assert.equal(semBpm.blocks, 3, 'sem BPM/tom');
  assert.equal(bpm72.blocks, 82, 'BPM, 72 pistas (219 ms)');
  assert.equal(bpm87.blocks, 82, 'BPM, 87 pistas (219 ms)');
  // e o de agora, no mesmo cenário (todas na conta antes, só as que soam agora)
  const now72 = seekScenario(NOW, CASES.bpm72, true);
  assert.ok(now72.blocks * 5 < bpm72.blocks, `${now72.blocks} x ${bpm72.blocks}`);
});

// ---------------------------------------------------------------------------------------------
// Quem segura a largada
// ---------------------------------------------------------------------------------------------

test('holdsSeekLaunch: segura só a pista que soa no ponto novo ou entra em até 100 ms', () => {
  assert.equal(SEEK_HOLD_AHEAD_S, 0.1);
  assert.equal(holdsSeekLaunch(1000, 48000, 0), true, 'o ponto cai dentro do clipe');
  assert.equal(holdsSeekLaunch(0, 48000, 0.05), true, 'entra logo depois: não daria tempo de o áudio chegar sozinho');
  assert.equal(holdsSeekLaunch(0, 48000, 0.1), true);
  assert.equal(holdsSeekLaunch(0, 48000, 0.5), false, 'entra depois: arma sem segurar');
  assert.equal(holdsSeekLaunch(48000, 48000, 0), false, 'já acabou');
  assert.equal(holdsSeekLaunch(60000, 48000, 0), false);
});

test('holdsSeekEntry: a que entra entre 100 ms e 2 s depois segura só até o áudio da entrada chegar', () => {
  assert.equal(SEEK_HOLD_ENTRY_S, 2);
  assert.equal(holdsSeekEntry(0, 48000, 0.1), false, 'essa já segura pronta para soar (holdsSeekLaunch)');
  assert.equal(holdsSeekEntry(0, 48000, 0.5), true);
  assert.equal(holdsSeekEntry(0, 48000, 2), true);
  assert.equal(holdsSeekEntry(0, 48000, 2.5), false, 'mais adiante: o leitor antecipado traz a tempo');
  assert.equal(holdsSeekEntry(48000, 48000, 0.5), false, 'já acabou');
});

/**
 * Duas faixas: A soa no ponto novo; B entra 0,5 s depois dele e ainda não tem áudio (vem do disco).
 * mode 'agora': B segura só até o áudio da entrada chegar (hold, prime: false), como o motor manda;
 * 'semSegurar': B arma sem segurar (a rodada anterior); 'antes': B segura pronta para soar (eccfb25).
 * withData: o áudio de B já está nela antes da busca (o caso comum, tocando).
 */
function lateLaneScenario(mode, withData = false) {
  const rig = makeRig();
  const clock = makeClock48();
  const a = rig.track();
  const b = rig.track();
  a.send({ type: 'clock', buffer: clock.buffer });
  b.send({ type: 'clock', buffer: clock.buffer });
  const dataA = ramp(3 * SR);
  const dataB = ramp(3 * SR, 333);
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: dataA, sampleRate: SR, primeTargetFrames: 1024 } });
  b.send({ type: 'add', lane: 1, gen: 1, options: withData ? { left: dataB, sampleRate: SR, primeTargetFrames: 1024 } : { totalFrames: 3 * SR, sampleRate: SR, primeTargetFrames: 1024 } });
  a.send({ lane: 1, startTime: rig.time });
  rig.run(20);
  const ARM = 3;
  const offA = SR;
  const offB = 0;
  const delayB = 0.5;
  clock.open(ARM);
  const markA = a.left.length;
  const markB = b.left.length;
  const seekA = { type: 'seek', lane: 1, gen: 1, offsetSamples: offA, fadeInFrames: 1, dropPartial: true, arm: ARM, armDelay: 0 };
  const seekB = { type: 'seek', lane: 1, gen: 1, offsetSamples: offB, fadeInFrames: 1, dropPartial: true, arm: ARM, armDelay: delayB };
  if (mode !== 'antes') {
    seekA.hold = holdsSeekLaunch(offA, 3 * SR, 0);
    const entry = mode === 'agora' && holdsSeekEntry(offB, 3 * SR, delayB);
    seekB.hold = holdsSeekLaunch(offB, 3 * SR, delayB) || entry;
    seekB.prime = !entry;
  }
  a.send({ type: 'batch', items: [seekA] });
  b.send({ type: 'batch', items: [seekB] });
  const expected = mode === 'semSegurar' ? 1 : 2;
  const deadline = rig.time + 0.3;
  clock.publish(ARM, expected, rig.time, deadline);
  return { rig, clock, a, b, markA, markB, offA, offB, delayB, dataB, deadline };
}

test('busca: a pista que entra logo depois, ainda sem áudio, segura só até ele chegar e entra inteira e alinhada', () => {
  const s = lateLaneScenario('agora');
  const { rig, clock, a, b } = s;
  // sem o áudio de B a largada espera (nada sai do ponto novo cortado)
  rig.run(5);
  assert.equal(clock.realGen(), 0, 'ainda sem largada');
  assert.equal(of(b, 'armed').length, 0);
  // o áudio de B chega do disco: B confirma no bloco seguinte e a largada sai
  const markData = a.left.length;
  b.send({ type: 'append', lane: 1, gen: 1, offset: 0, left: s.dataB, right: s.dataB });
  rig.run(4);
  assert.equal(clock.realGen(), 3, 'largada decidida');
  const T = clock.real();
  const kA = a.left.findIndex((x, i) => i >= s.markA && rig.timeOf(a, i) >= T - 1e-9);
  assert.ok(kA >= 0 && kA - markData <= 3 * Q, `A soa em até 3 blocos depois do áudio de B (${kA - markData} quadros)`);
  rig.run(Math.ceil((s.delayB + 0.1) * SR / Q));
  const kB = b.left.findIndex((x, i) => i >= s.markB && rig.timeOf(b, i) >= T + s.delayB - 1e-9);
  assert.ok(b.left.slice(s.markB, kB).every((x) => x === 0), 'B calada até a entrada dela');
  assert.equal(b.left[kB], 0, 'rampa de entrada de 1 quadro');
  // B começa do começo (offB), sem nada cortado
  for (let i = 1; i < 300; i++) assert.ok(close(b.left[kB + i], val(s.offB + i, 333)), `B inteira e alinhada no quadro ${i}`);
  for (let i = 1; i < 300; i++) assert.ok(close(a.left[kA + i], val(s.offA + i)), `A sem pulo no quadro ${i}`);
  assert.equal(of(a, 'late').length + of(b, 'late').length, 0, 'nenhuma ordem atrasada');
  assert.equal(of(b, 'underrun').length, 0, 'B sem falta de dado');
});

test('busca: com o áudio já na pista, a que entra logo depois confirma na chegada e não atrasa nada', () => {
  const s = lateLaneScenario('agora', true);
  const { rig, clock, a, b } = s;
  // confirmou junto com a ordem, antes de qualquer bloco de som
  assert.equal(of(b, 'armed').length, 1);
  assert.equal(clock.armed(), 2);
  rig.run(3);
  assert.equal(clock.realGen(), 3);
  const T = clock.real();
  const kA = a.left.findIndex((x, i) => i >= s.markA && rig.timeOf(a, i) >= T - 1e-9);
  assert.ok(kA >= 0 && kA - s.markA <= 3 * Q, `A soa em até 3 blocos (${kA - s.markA} quadros)`);
  rig.run(Math.ceil((s.delayB + 0.1) * SR / Q));
  const kB = b.left.findIndex((x, i) => i >= s.markB && rig.timeOf(b, i) >= T + s.delayB - 1e-9);
  for (let i = 1; i < 300; i++) assert.ok(close(b.left[kB + i], val(s.offB + i, 333)), `B alinhada no quadro ${i}`);
});

test('busca: sem segurar (rodada anterior), o começo da que entra logo depois saía cortado quando o disco atrasava', () => {
  const s = lateLaneScenario('semSegurar');
  const { rig, clock, b } = s;
  rig.run(3);
  assert.equal(clock.realGen(), 3, 'largou sem esperar B');
  const T = clock.real();
  // o áudio de B só chega 100 ms depois da entrada dela
  while (rig.time < T + s.delayB + 0.1) rig.run(1);
  b.send({ type: 'append', lane: 1, gen: 1, offset: 0, left: s.dataB, right: s.dataB });
  rig.run(20);
  const kB = b.left.findIndex((x, i) => i >= s.markB && rig.timeOf(b, i) >= T + s.delayB - 1e-9);
  // os primeiros ~100 ms da entrada saíram mudos e a posição andou: o começo ficou cortado
  assert.ok(b.left.slice(kB, kB + 4000).every((x) => x === 0), 'começo da entrada mudo');
  const k = b.left.findIndex((x, i) => i > kB && x !== 0);
  assert.ok(k - kB >= 4000, `som só ${k - kB} quadros depois da entrada`);
  assert.ok(close(b.left[k + 10], val(s.offB + (k - kB) + 10, 333), 1e-4), 'e já no ponto de depois do corte');
  assert.ok(of(b, 'underrun').length >= 1);
});

test('busca: antes, a pista sem áudio segurava o som de todas até o prazo', () => {
  const s = lateLaneScenario('antes');
  const { rig, clock, a } = s;
  rig.run(Math.ceil(0.4 * SR / Q));
  assert.equal(clock.realGen(), 3);
  // depois do fade-out (256 quadros) da voz do ponto antigo
  const k = firstSoundFrom(a, s.markA + 256);
  assert.ok(rig.timeOf(a, k) >= s.deadline - 1e-9, `muda até o prazo (1,5 s no programa): ${rig.timeOf(a, k)} x ${s.deadline}`);
});

// ---------------------------------------------------------------------------------------------
// Envelope e estalo
// ---------------------------------------------------------------------------------------------

test('busca: o ponto novo soa com o envelope dele desde o primeiro quadro, sem estalo', () => {
  const rig = makeRig();
  const clock = makeClock48();
  const u = rig.track();
  u.send({ type: 'clock', buffer: clock.buffer });
  // seno de 220 Hz (sem degrau no próprio sinal)
  const frames = 4 * SR;
  const data = new Int16Array(frames);
  for (let i = 0; i < frames; i++) data[i] = Math.round(Math.sin((2 * Math.PI * 220 * i) / SR) * 0.8 * 32767);
  u.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024 } });
  // no ponto antigo o clipe soa em 0,3
  u.send({ type: 'env', lane: 1, events: [{ op: 'set', value: 0.3, time: 0 }] });
  u.send({ lane: 1, startTime: rig.time });
  rig.run(40);
  assert.ok(u.left.some((x) => x !== 0), 'tocando no ponto antigo');
  const ARM = 4;
  const off = 2 * SR + 1234;
  clock.open(ARM);
  const mark = u.left.length;
  const asked = rig.time;
  // ordem e envelope do ponto novo (0,8), marcado no relógio provisório (a hora pedida), num lote só
  u.send({ type: 'batch', items: [
    { type: 'seek', lane: 1, gen: 1, offsetSamples: off, fadeInFrames: 1024, dropPartial: true, arm: ARM, armDelay: 0, hold: true },
    { type: 'env', lane: 1, arm: ARM, events: [{ op: 'cancel', time: asked }, { op: 'set', value: 0.8, time: asked }] },
  ] });
  clock.publish(ARM, 1, asked, asked + 1.5);
  rig.run(40);
  assert.equal(clock.realGen(), ARM);
  const T = clock.real();
  const k = u.left.findIndex((x, i) => i >= mark && rig.timeOf(u, i) >= T - 1e-9);
  assert.ok(k - mark <= 2 * Q, `soa em até 2 blocos (${k - mark} quadros)`);
  // fade-out de 256 quadros da voz que soava, com o ganho do ponto antigo, e silêncio até a hora
  assert.ok(u.left.slice(mark + 256, k).every((x) => x === 0), 'nada do ponto antigo depois do fade-out');
  // o envelope novo (0,8) já no primeiro bloco, vezes o fade-in de 1024 quadros (não o 0,3 antigo)
  for (let i = 0; i < 1024; i++) {
    const want = (data[off + i] / 32767) * 0.8 * (i / 1024);
    assert.ok(close(u.left[k + i], want, 1e-5), `quadro ${i}: ${u.left[k + i]} x ${want}`);
  }
  for (let i = 1024; i < 2048; i++) assert.ok(close(u.left[k + i], (data[off + i] / 32767) * 0.8, 1e-5), `quadro ${i}`);
  // sem estalo: de um quadro para o outro, nada maior que o próprio seno (0,64 x 2 pi 220/48000 ~ 0,018)
  let worst = 0;
  for (let i = mark - 1; i < k + 2048; i++) worst = Math.max(worst, Math.abs(u.left[i + 1] - u.left[i]));
  assert.ok(worst < 0.03, `maior salto entre quadros: ${worst}`);
});

// ---------------------------------------------------------------------------------------------
// Voz reaproveitada
// ---------------------------------------------------------------------------------------------

test('busca: a voz trocada é reaproveitada (o mesmo SoundTouch) e toca igual a uma voz nova', () => {
  const rig = makeRig();
  const a = rig.track();
  const data = ramp(5 * SR, 77);
  const opts = { left: data, sampleRate: SR, primeTargetFrames: 2048, tempo: 1.1, pitch: 1, process: true, fadeInFrames: 1 };
  a.send({ type: 'add', lane: 1, gen: 1, options: { ...opts } });
  a.send({ lane: 1, startTime: rig.time + 0.02 });
  rig.run(40);
  const lane = laneOf(a);
  const v0 = lane.voice;
  assert.ok(v0.heard, 'a primeira voz tocou');
  const eng0 = v0.stEngine;
  assert.ok(eng0, 'com SoundTouch');
  // busca 1: a voz que soava sai em fade-out e, no fim dele, vai para as guardadas
  a.send({ type: 'seek', lane: 1, gen: 1, offsetSamples: SR, fadeInFrames: 1, dropPartial: true, tempo: 1.1, pitch: 1, process: true, startTime: rig.time + 0.05 });
  assert.equal(lane.fadeOutVoice, v0);
  rig.run(40);
  assert.ok(lane.spareVoices.includes(v0), 'guardada depois do fade-out');
  // busca 2, e ao mesmo tempo uma pista nova no mesmo ponto, noutro nó
  const b = rig.track();
  const off = 2 * SR + 555;
  const Ts = rig.time + 0.05;
  const markA = a.left.length;
  a.send({ type: 'seek', lane: 1, gen: 1, offsetSamples: off, fadeInFrames: 1, dropPartial: true, tempo: 1.1, pitch: 1, process: true, startTime: Ts });
  b.send({ type: 'add', lane: 1, gen: 1, options: { ...opts, offsetSamples: off } });
  b.send({ lane: 1, startTime: Ts });
  assert.equal(lane.voice, v0, 'a mesma voz');
  assert.equal(lane.voice.stEngine, eng0, 'o mesmo SoundTouch');
  rig.run(80);
  // depois do fade-out da voz trocada (256 quadros), as duas saídas são iguais quadro a quadro
  let energy = 0;
  for (let j = 512; j < b.left.length; j++) {
    assert.ok(close(a.left[markA + j], b.left[j], 1e-7), `quadro ${j}: ${a.left[markA + j]} x ${b.left[j]}`);
    energy += Math.abs(b.left[j]);
  }
  assert.ok(energy > 100, 'tocou');
  // dez buscas seguidas: nenhuma voz nova além das guardadas
  const seen = new Set([lane.voice, lane.fadeOutVoice, ...lane.spareVoices].filter(Boolean));
  for (let n = 0; n < 10; n++) {
    a.send({ type: 'seek', lane: 1, gen: 1, offsetSamples: SR + n * 4800, fadeInFrames: 1, dropPartial: true, tempo: 1.1, pitch: 1, process: true, startTime: rig.time });
    rig.run(8);
    for (const v of [lane.voice, lane.fadeOutVoice, ...lane.spareVoices]) if (v) seen.add(v);
  }
  assert.ok(seen.size <= 4, `vozes usadas em 10 buscas: ${seen.size}`);
});

test('busca: a pista que já acabou não monta SoundTouch nem confirma', () => {
  const rig = makeRig();
  const clock = makeClock48();
  const u = rig.track();
  u.send({ type: 'clock', buffer: clock.buffer });
  const data = ramp(SR);
  u.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 2048, tempo: 1.1, pitch: 1, process: true } });
  rig.run(2);
  clock.open(8);
  u.send({ type: 'seek', lane: 1, gen: 1, offsetSamples: SR, fadeInFrames: 1024, dropPartial: true, tempo: 1.1, pitch: 1, process: true, arm: 8, armDelay: 0, hold: holdsSeekLaunch(SR, SR, 0) });
  const v = laneOf(u).voice;
  assert.equal(v.endSkip, true);
  assert.equal(v.filter, null, 'sem filtro do SoundTouch');
  clock.publish(8, 0, rig.time, rig.time + 1.5);
  rig.run(10);
  assert.equal(clock.armed(), 0, 'não entra na conta');
  assert.equal(of(u, 'armed').length, 0);
  assert.ok(u.left.every((x) => x === 0));
});

test("busca: os 'armed' da chegada saem numa mensagem só e já contam no relógio", () => {
  const rig = makeRig();
  const clock = makeClock48();
  const u = rig.track();
  u.send({ type: 'clock', buffer: clock.buffer });
  for (let id = 1; id <= 6; id++) {
    const d = ramp(2 * SR, id * 100);
    u.send({ type: 'add', lane: id, gen: 1, options: { left: d, sampleRate: SR, primeTargetFrames: 1024 } });
    u.send({ lane: id, startTime: rig.time });
  }
  rig.run(10);
  clock.open(9);
  const before = u.raw.length;
  const items = [];
  for (let id = 1; id <= 6; id++) items.push({ type: 'seek', lane: id, gen: 1, offsetSamples: SR, fadeInFrames: 1024, dropPartial: true, arm: 9, armDelay: 0, hold: true });
  u.send({ type: 'batch', items });
  // tudo na chegada, antes de qualquer bloco de som
  const sent = u.raw.slice(before);
  assert.equal(sent.length, 1, 'uma mensagem para a tela');
  assert.equal(sent[0].type, 'many');
  assert.equal(sent[0].items.filter((m) => m.type === 'armed' && m.arm === 9).length, 6);
  assert.equal(clock.armed(), 6, 'contadas no relógio na chegada');
  clock.publish(9, 6, rig.time, rig.time + 1.5);
  rig.run(1);
  assert.equal(clock.realGen(), 9, 'a largada sai no primeiro bloco depois da ordem');
});

// ---------------------------------------------------------------------------------------------
// Motor e tela
// ---------------------------------------------------------------------------------------------

test('seekArmed: seguram as pistas que soam no ponto novo e, só até o áudio chegar, as que entram logo depois', () => {
  const src = read('src/lib/audioEngine.ts');
  const fn = src.slice(src.indexOf('private async seekArmed('), src.indexOf('if (!decided) {', src.indexOf('private async seekArmed(')));
  assert.match(fn, /const hold = holdsSeekLaunch\(offsetSamples, active\.bufferLength, armDelay\);/);
  assert.match(fn, /const entry = holdsSeekEntry\(offsetSamples, active\.bufferLength, armDelay\);/);
  assert.match(fn, /if \(hold \|\| entry\) \{\n\s*waits\.push\(this\.armLane\(active\.node, arm\)\);\n\s*ids\.push\(clip\.id\);\n\s*lanes\.push\(/);
  assert.match(fn, /process, arm, armDelay, hold: hold \|\| entry, prime: !entry,/);
});

test('régua: a busca sai no pointerdown, antes de gravar no store; a grade busca antes de redesenhar', () => {
  const panel = read('src/components/TimelinePanel.tsx');
  const drag = panel.slice(panel.indexOf('const startCursorDrag'), panel.indexOf('const handleRulerPointerDown'));
  const down = drag.slice(0, drag.indexOf('const queue'));
  const seek = down.indexOf('audioEngine.seekTo(startTime);');
  assert.ok(seek > 0, 'busca no pointerdown');
  assert.ok(seek < down.indexOf('setCurrentTime(startTime);'), 'antes de gravar no store');
  // clique parado: nada a fazer no soltar; tremida de menos de 3 px não mexe no cursor
  assert.equal(drag.split('if (soundAt !== null && !dragging) return;').length - 1, 2);
  const up = drag.slice(drag.indexOf('const up = (ev: PointerEvent) => {'));
  assert.ok(up.indexOf('audioEngine.seekTo(finalT);') < up.indexOf('setCurrentTime(finalT);'));
  assert.match(panel, /onClick = \(\) => \{\n\s*if \(useStore\.getState\(\)\.transport\.isPlaying && song\) audioEngine\.seekTo\(clickTime\);\n\s*setCurrentTime\(clickTime\);/);
  // o clique na grade não mede as linhas da tela: só o arrasto (retângulo de seleção)
  const marquee = panel.slice(panel.indexOf('const startMarquee'), panel.indexOf('const handleMoveStart'));
  assert.match(marquee, /if \(!active\) measureRows\(\);/);
});
