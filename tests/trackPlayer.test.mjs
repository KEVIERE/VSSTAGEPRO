// Testes do reprodutor da faixa ('track-player'): um nó por faixa, com uma pista (ClipLane) por
// clipe e o ganho de cada clipe numa ParamTimeline. Roda fora do navegador, como o
// clipPlayer.test.mjs: SoundTouch + paramTimeline.js + processor num contexto isolado, com um
// relógio de áudio simulado bloco a bloco (128 amostras). Rodar com: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SR = 48000;
const Q = 128;

const soundtouch = readFileSync(new URL('../src/lib/soundtouch.vendor.js', import.meta.url), 'utf8')
  .replace(/export\s*\{[^}]*\}\s*;?/g, '');
const paramTimelineSource = readFileSync(new URL('../src/lib/paramTimeline.js', import.meta.url), 'utf8');
const processorSource = readFileSync(new URL('../src/lib/clipPlayerProcessor.js', import.meta.url), 'utf8');

// Mesma ordem do blob de clipPlayerWorklet.ts: biblioteca, linha do tempo, processors.
function loadSandbox() {
  const sandbox = {
    currentTime: 0,
    sampleRate: SR,
    Float32Array, Int16Array, Int32Array, Math, Number, Atomics, console,
  };
  sandbox.AudioWorkletProcessor = class {
    constructor() {
      const messages = [];
      // avisos juntos de um bloco ('many') chegam um a um, como o TrackPlayer.receive entrega; raw guarda o que saiu da porta
      const raw = [];
      this.port = { onmessage: null, postMessage: (m) => { raw.push(m); if (m && m.type === 'many') messages.push(...m.items); else messages.push(m); }, messages, raw };
    }
  };
  sandbox.procs = {};
  sandbox.registerProcessor = (name, cls) => { sandbox.procs[name] = cls; };
  vm.createContext(sandbox);
  vm.runInContext(soundtouch + '\n' + paramTimelineSource + '\n' + processorSource, sandbox);
  return sandbox;
}

/** Um relógio só para reprodutores de clipe e de faixa, como um AudioContext. */
function makeRig() {
  const sb = loadSandbox();
  const units = [];
  const times = [];
  const wrap = (proc) => {
    const u = {
      proc, left: [], right: [], messages: proc.port.messages,
      send: (m) => proc.port.onmessage && proc.port.onmessage({ data: m }),
    };
    units.push(u);
    return u;
  };
  return {
    sb,
    times,
    get time() { return sb.currentTime; },
    clip(options) {
      return wrap(new sb.procs['clip-player']({ processorOptions: { sampleRate: SR, primeTargetFrames: 1024, ...options } }));
    },
    track() {
      return wrap(new sb.procs['track-player']({ processorOptions: {} }));
    },
    run(quanta) {
      for (let q = 0; q < quanta; q++) {
        times.push(sb.currentTime);
        for (const u of units) {
          const L = new Float32Array(Q);
          const R = new Float32Array(Q);
          u.alive = u.proc.process([], [[L, R]]);
          u.left.push(...L);
          u.right.push(...R);
        }
        sb.currentTime += Q / SR;
      }
    },
    /** Hora (s) da amostra k, como o processor calcula (começo do bloco + i / sampleRate). */
    timeOf(k) {
      return times[Math.floor(k / Q)] + (k % Q) / SR;
    },
  };
}

function ramp(frames, seed = 0) {
  const a = new Int16Array(frames);
  for (let i = 0; i < frames; i++) a[i] = ((i + seed) % 30000) + 1;
  return a;
}
const val = (i, seed = 0) => (((i + seed) % 30000) + 1) / 32767;

function close(a, b, eps = 1e-6) {
  return Math.abs(a - b) < eps;
}

function laneOpts(data, extra = {}) {
  return { left: data, right: data, sampleRate: SR, primeTargetFrames: 1024, ...extra };
}

function envOf(sb, events) {
  const tl = new sb.ParamTimeline(1);
  for (const e of events) tl.apply(e);
  return tl;
}

test('duas pistas sobrepostas com envelopes diferentes somam igual a dois clip-players com esses ganhos', () => {
  const rig = makeRig();
  const a = ramp(SR, 0);
  const b = ramp(SR, 77);
  const cpA = rig.clip({ left: a, right: a });
  const cpB = rig.clip({ left: b, right: b });
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: laneOpts(a) });
  node.send({ type: 'add', lane: 2, gen: 1, options: laneOpts(b) });
  const envA = [{ op: 'set', value: 0.5, time: 0 }];
  const envB = [{ op: 'set', value: 0, time: 0.02 }, { op: 'ramp', value: 1, time: 0.2 }, { op: 'ramp', value: 0.25, time: 0.4 }];
  node.send({ type: 'env', lane: 1, events: envA });
  node.send({ type: 'env', lane: 2, events: envB });
  const startA = { startTime: 0.01 };
  const seekB = { type: 'seek', offsetSamples: SR / 4, startTime: 0.02, fadeInFrames: 1 };
  cpA.send({ ...startA });
  cpB.send({ ...seekB });
  node.send({ lane: 1, ...startA });
  node.send({ lane: 2, ...seekB });
  rig.run(170);
  const gA = envOf(rig.sb, envA);
  const gB = envOf(rig.sb, envB);
  let worst = 0;
  let energy = 0;
  for (let k = 0; k < node.left.length; k++) {
    const t = rig.timeOf(k);
    const wantL = cpA.left[k] * gA.valueAt(t) + cpB.left[k] * gB.valueAt(t);
    const wantR = cpA.right[k] * gA.valueAt(t) + cpB.right[k] * gB.valueAt(t);
    worst = Math.max(worst, Math.abs(node.left[k] - wantL), Math.abs(node.right[k] - wantR));
    energy += node.left[k] * node.left[k];
  }
  assert.ok(worst < 1e-6, `diferença máxima ${worst}`);
  assert.ok(energy > 1, 'as duas pistas soam');
});

test('salto na pista A e troca de BPM/tom na pista B no mesmo bloco: as duas valem', () => {
  const rig = makeRig();
  const a = ramp(SR * 2, 0);
  const b = ramp(SR * 2, 50);
  const cpA = rig.clip({ left: a, right: a });
  const cpB = rig.clip({ left: b, right: b });
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: laneOpts(a) });
  node.send({ type: 'add', lane: 2, gen: 1, options: laneOpts(b) });
  for (const u of [cpA, cpB]) u.send({ startTime: 0 });
  node.send({ type: 'batch', items: [{ lane: 1, startTime: 0 }, { lane: 2, startTime: 0 }] });
  rig.run(20);
  const at = 0.5;
  const jump = { type: 'jump', at, resumeAt: at, offsetSamples: SR / 10, crossfadeFrames: 256 };
  const retime = { type: 'retime', at, offsetSamples: SR, crossfadeFrames: 256, tempo: 1, pitch: 1 };
  cpA.send({ ...jump });
  cpB.send({ ...retime });
  node.send({ type: 'batch', items: [{ lane: 1, ...jump }, { lane: 2, ...retime }] });
  rig.run(Math.ceil((SR * 0.8) / Q));
  for (let k = 0; k < node.left.length; k++) {
    assert.ok(close(node.left[k], cpA.left[k] + cpB.left[k]), `amostra ${k} igual à soma dos clip-players`);
  }
  const atIdx = Math.round(at * SR);
  const k = atIdx + 1000;
  assert.ok(close(node.left[k], val(SR / 10 + 1000, 0) + val(SR + 1000, 50)), 'as duas trocas aconteceram no mesmo instante');
  assert.ok(close(node.left[atIdx - 10], val(atIdx - 10, 0) + val(atIdx - 10, 50)), 'antes da troca, as duas seguem');
});

test('soltar a pista A não muda o som da pista B', () => {
  const rig = makeRig();
  const a = ramp(SR, 3);
  const b = ramp(SR, 900);
  const cpA = rig.clip({ left: a, right: a });
  const cpB = rig.clip({ left: b, right: b });
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: laneOpts(a) });
  node.send({ type: 'add', lane: 2, gen: 1, options: laneOpts(b) });
  for (const u of [cpA, cpB]) u.send({ startTime: 0 });
  node.send({ lane: 1, startTime: 0 });
  node.send({ lane: 2, startTime: 0 });
  rig.run(20);
  node.send({ type: 'drop', lane: 1 });
  rig.run(30);
  assert.equal(node.proc.lanes.has(1), false, 'pista A saiu');
  for (let k = 0; k < 20 * Q; k++) assert.ok(close(node.left[k], cpA.left[k] + cpB.left[k]));
  for (let k = 20 * Q; k < node.left.length; k++) {
    assert.equal(node.left[k], cpB.left[k], `amostra ${k} só da pista B`);
    assert.equal(node.right[k], cpB.right[k]);
  }
  // mensagem atrasada para a pista que saiu não quebra nada
  assert.doesNotThrow(() => node.send({ type: 'append', lane: 1, offset: 0, left: a, right: a }));
});

test('nó com pistas e nenhuma viva: só silêncio e nenhum trabalho de pista; acorda 1 s antes da largada', () => {
  const rig = makeRig();
  const a = ramp(SR * 3, 0);
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: laneOpts(a) });
  node.send({ type: 'add', lane: 2, gen: 1, options: laneOpts(a) });
  node.send({ lane: 1, startTime: 10 });
  node.send({ lane: 2, startTime: 10 });
  rig.run(1); // pré-aquecimento e 'ready'
  const calls = { 1: 0, 2: 0 };
  let firstCall = null;
  for (const id of [1, 2]) {
    const lane = node.proc.lanes.get(id).lane;
    const orig = lane.process;
    lane.process = function (outs) {
      calls[id]++;
      if (firstCall === null) firstCall = rig.time;
      return orig.call(this, outs);
    };
  }
  const before = node.left.length;
  rig.run(60);
  assert.equal(calls[1] + calls[2], 0, 'nenhuma pista trabalhou');
  for (let k = before; k < node.left.length; k++) assert.equal(node.left[k], 0);
  assert.equal(node.proc.live.length, 0);
  // largada marcada para daqui a 1,5 s na pista 1: o nó acorda sozinho 1 s antes
  const start = rig.time + 1.5;
  node.send({ lane: 1, startTime: start });
  rig.run(Math.ceil((SR * 1.8) / Q));
  assert.ok(calls[1] > 0, 'a pista 1 voltou a trabalhar');
  assert.equal(calls[2], 0, 'a pista 2 continua parada');
  assert.ok(firstCall >= start - 1 - Q / SR && firstCall <= start - 1 + Q / SR, `acordou em ${firstCall}, largada ${start}`);
  const s = Math.ceil(start * SR) + 10;
  assert.ok(node.left[s] !== 0, 'a pista 1 soa na hora marcada');
});

test('pista com memória compartilhada toca o que a tela escreveu', () => {
  const rig = makeRig();
  const SLOT = 1 << 14;
  const total = SLOT * 3 + 500;
  const full = ramp(total);
  const left = new Int16Array(new SharedArrayBuffer(total * 2));
  const slots = Math.ceil(total / SLOT);
  const ready = new Int32Array(new SharedArrayBuffer((slots + 1) * 4));
  const node = rig.track();
  node.send({ type: 'add', lane: 7, gen: 2, options: { totalFrames: total, sampleRate: SR, primeTargetFrames: 1024 } });
  node.send({ type: 'stream', lane: 7, total, stereo: false, shared: { left, right: left, ready } });
  left.set(full.subarray(0, SLOT));
  Atomics.store(ready, 0, 1);
  node.send({ lane: 7, startTime: 0 });
  rig.run(Math.ceil((SLOT + 2000) / Q));
  assert.ok(close(node.left[100], val(100)));
  assert.equal(node.left[SLOT + 1000], 0, 'pedaço ainda não escrito toca como silêncio');
  const under = node.messages.find((m) => m.type === 'underrun');
  assert.ok(under && under.lane === 7 && under.gen === 2, 'aviso sai com a pista e a geração');
  left.set(full.subarray(SLOT), SLOT);
  for (let c = 1; c < slots; c++) Atomics.store(ready, c, 1);
  Atomics.store(ready, slots, 1);
  rig.run(Math.ceil(SLOT / Q));
  const k = Math.ceil((SLOT + 2000) / Q) * Q + 300;
  assert.ok(close(node.left[k], val(k)), 'continua alinhada ao relógio');
  assert.ok(node.messages.some((m) => m.type === 'recovered' && m.lane === 7));
});

test('erro numa pista: avisa uma vez (laneError), solta só ela e a outra segue tocando', () => {
  const rig = makeRig();
  const a = ramp(SR, 0);
  const b = ramp(SR, 400);
  const cpB = rig.clip({ left: b, right: b });
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: laneOpts(a) });
  node.send({ type: 'add', lane: 2, gen: 1, options: laneOpts(b) });
  cpB.send({ startTime: 0 });
  node.send({ lane: 1, startTime: 0 });
  node.send({ lane: 2, startTime: 0 });
  rig.run(5);
  node.proc.lanes.get(1).lane.process = () => { throw new Error('quebrou'); };
  rig.run(20);
  const errs = node.messages.filter((m) => m.type === 'laneError');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].lane, 1);
  assert.equal(errs[0].message, 'quebrou');
  assert.equal(node.proc.lanes.has(1), false);
  assert.equal(node.alive, true, 'o nó continua vivo');
  for (let k = 5 * Q; k < node.left.length; k++) assert.equal(node.left[k], cpB.left[k], `amostra ${k} da pista B`);
});

test('ping responde por nó, com o estado de cada pista, e zera os contadores', () => {
  const rig = makeRig();
  const a = ramp(SR, 0);
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 3, options: laneOpts(a) });
  node.send({ type: 'add', lane: 2, gen: 4, options: laneOpts(a) });
  node.send({ lane: 1, startTime: 0 });
  node.send({ lane: 2, startTime: 5 });
  rig.run(10);
  node.send({ type: 'ping', round: 3 });
  const pong = node.messages.find((m) => m.type === 'pong');
  assert.ok(pong);
  assert.equal(pong.round, 3);
  assert.equal(pong.runs, 10);
  assert.equal(pong.lanes.length, 2);
  const l1 = pong.lanes.find((l) => l.lane === 1);
  const l2 = pong.lanes.find((l) => l.lane === 2);
  assert.equal(l1.runs, 10);
  assert.ok(l1.peak > 0);
  assert.equal(l1.primed, true);
  assert.equal(l1.drained, false);
  assert.equal(l1.underrun, false);
  assert.equal(l1.total, SR);
  assert.ok(l1.filled > 0);
  // como no clip-player (que conta runs também no atalho parado): pista sã e parada responde
  // todos os blocos do nó, embora só tenha trabalhado no pré-aquecimento
  assert.equal(l2.runs, 10, 'pista parada conta os blocos do nó');
  assert.equal(l2.peak, 0);
  assert.ok(close(l2.startIn, 5 - rig.time, 1e-9));
  assert.ok(node.messages.some((m) => m.type === 'ready' && m.lane === 1 && m.gen === 3));
  rig.run(3);
  node.send({ type: 'ping', round: 4 });
  const pong2 = node.messages.filter((m) => m.type === 'pong')[1];
  assert.equal(pong2.runs, 3);
  assert.equal(pong2.lanes.find((l) => l.lane === 1).runs, 3);
  assert.equal(pong2.lanes.find((l) => l.lane === 2).runs, 3, 'pista parada: só os blocos desde o último ping');
  // pista nova, ainda sem bloco rodado: runs 0
  node.send({ type: 'add', lane: 3, gen: 1, options: laneOpts(a) });
  node.send({ type: 'ping', round: 5 });
  const pong3 = node.messages.filter((m) => m.type === 'pong')[2];
  assert.equal(pong3.lanes.find((l) => l.lane === 3).runs, 0);
  assert.equal(pong3.lanes.find((l) => l.lane === 2).runs, 0);
});

test('batch com um item que quebra: laneError só daquela pista e os itens seguintes valem', () => {
  const rig = makeRig();
  const a = ramp(SR, 0);
  const b = ramp(SR, 21);
  const cpB = rig.clip({ left: b, right: b });
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 5, options: laneOpts(a) });
  node.send({ type: 'add', lane: 2, gen: 6, options: laneOpts(b) });
  cpB.send({ startTime: 0 });
  // 'rendered' sem left quebra dentro do ClipLane; a largada da pista 2 vem depois no mesmo batch
  assert.doesNotThrow(() => node.send({ type: 'batch', items: [{ type: 'rendered', lane: 1 }, { lane: 2, startTime: 0 }] }));
  rig.run(20);
  const errs = node.messages.filter((m) => m.type === 'laneError');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].lane, 1);
  assert.equal(errs[0].gen, 5);
  assert.equal(node.proc.lanes.has(1), false, 'só a pista com erro saiu');
  assert.equal(node.proc.lanes.get(2).lane.startTime, 0, 'a largada da pista 2 valeu');
  for (let k = 0; k < node.left.length; k++) assert.equal(node.left[k], cpB.left[k], `amostra ${k} da pista 2`);
  // 'add' com opções que o ClipLane não aceita também vira laneError, sem derrubar o nó
  node.send({ type: 'add', lane: 9, gen: 2, options: { sampleRate: SR, get primeTargetFrames() { throw new Error('opção ruim'); } } });
  const errs2 = node.messages.filter((m) => m.type === 'laneError');
  assert.equal(errs2.length, 2);
  assert.equal(errs2[1].lane, 9);
  assert.equal(errs2[1].gen, 2);
  assert.equal(node.proc.lanes.has(9), false);
  rig.run(2);
  assert.equal(node.alive, true, 'o nó continua vivo');
});

test('ganho constante no bloco não passa por env.fill; rampa passa, e o som fica igual', () => {
  const rig = makeRig();
  const a = ramp(SR, 5);
  const cp = rig.clip({ left: a, right: a });
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: laneOpts(a) });
  // set 0,8 em 0; rampa até 0,2 entre 0,1 e 0,15; set 0 em 0,2; set 1 em 0,25
  const events = [
    { op: 'set', value: 0.8, time: 0 },
    { op: 'set', value: 0.8, time: 0.1 },
    { op: 'ramp', value: 0.2, time: 0.15 },
    { op: 'set', value: 0, time: 0.2 },
    { op: 'set', value: 1, time: 0.25 },
  ];
  node.send({ type: 'env', lane: 1, events });
  cp.send({ startTime: 0 });
  node.send({ lane: 1, startTime: 0 });
  const env = node.proc.lanes.get(1).env;
  const fills = [];
  const orig = env.fill;
  env.fill = function (out, t, frames, sr) { fills.push(t); return orig.call(this, out, t, frames, sr); };
  rig.run(Math.ceil((SR * 0.3) / Q));
  const g = envOf(rig.sb, events);
  for (let k = 0; k < node.left.length; k++) {
    const want = cp.left[k] * g.valueAt(rig.timeOf(k));
    assert.ok(close(node.left[k], want), `amostra ${k}: ${node.left[k]} esperado ${want}`);
  }
  // fill só nos blocos com rampa ou com evento dentro do bloco
  for (const t of fills) {
    const end = t + (Q - 1) / SR;
    const inRamp = t < 0.15 && end >= 0.1;
    const hasEvent = events.some((e) => e.time > t && e.time <= end);
    assert.ok(inRamp || hasEvent, `fill num bloco de ganho constante (${t})`);
  }
  assert.ok(fills.length > 0 && fills.length < 40, `fill em ${fills.length} blocos`);
});

test('busca numa pista parada enquanto o nó toca outras: entra adiantada pelo atraso, no tempo certo', () => {
  const rig = makeRig();
  const a = ramp(SR * 2, 0);
  const b = ramp(SR * 2, 11);
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: laneOpts(a) });
  node.send({ type: 'add', lane: 2, gen: 1, options: laneOpts(b) });
  node.send({ lane: 1, startTime: 0 });
  rig.run(40);
  const t0 = (20 * Q) / SR;
  // a ordem pedia a pista 2 tocando desde t0 no ponto SR/4; chegou 20 blocos depois
  node.send({ type: 'seek', lane: 2, offsetSamples: SR / 4, startTime: t0, fadeInFrames: 1 });
  rig.run(100);
  assert.ok(node.messages.some((m) => m.type === 'late' && m.lane === 2), 'avisa o atraso');
  for (const k of [40 * Q + 1000, 40 * Q + 3000, 40 * Q + 9000]) {
    const want = val(k, 0) + val(SR / 4 + (k - 20 * Q), 11);
    assert.ok(close(node.left[k], want), `amostra ${k}: ${node.left[k]} esperado ${want}`);
  }
});

test('shutdown solta todas as pistas e encerra o nó; clip-player continua registrado', () => {
  const rig = makeRig();
  assert.equal(typeof rig.sb.procs['clip-player'], 'function');
  assert.equal(typeof rig.sb.procs['track-player'], 'function');
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: laneOpts(ramp(SR)) });
  node.send({ lane: 1, startTime: 0 });
  rig.run(2);
  node.send({ type: 'shutdown' });
  rig.run(1);
  assert.equal(node.alive, false);
  assert.equal(node.proc.lanes.size, 0);
});
