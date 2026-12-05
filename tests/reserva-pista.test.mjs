// Passo 8: reserva automática da pista que quebra (reprodutor por faixa). O processador roda de
// verdade, num contexto isolado (AudioWorkletGlobalScope simulado, blocos de 128 quadros), com o
// relógio de 48 bytes da largada decidida na thread de áudio. Prova:
// - a pista derrubada no meio da música volta no MESMO bloco do aviso ('laneFailover'), no quadro
//   exato em que estaria, com fade de 256 quadros que parte da última amostra entregue (sem estalo);
//   antes (commit eccfb25, lido do git) ela saía com laneError e ficava muda até a tela recriar;
// - com SoundTouch (BPM e tom mudados) a reserva toca igual a uma busca para o ponto nominal;
// - salto de loop já marcado continua valendo na reserva, no mesmo quadro;
// - pista armada que quebra antes da largada segue armada e larga pelo relógio compartilhado, igual
//   bit a bit à pista que não quebrou, sem contar duas vezes na conta das confirmadas;
// - a busca que quebra a pista vale do mesmo jeito na reserva;
// - defeito que se repete: depois de FAILOVER_MAX reservas, a pista sai com laneError, como antes;
// - erro fora das pistas não derruba o nó (só se repetir NODE_FAULT_MAX blocos seguidos);
// - na tela, a ClipHandle recebe o aviso e segue viva (o motor só registra).
// Rodar com: node --experimental-strip-types --test tests/reserva-pista.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { TrackPlayer } from '../src/lib/trackPlayer.ts';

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

// Antes do passo 8: o processador do commit em que a branch nasceu (clone raso pula a comparação).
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
  // bloco em que cada aviso saiu: durante o bloco q vale q; entre blocos, o próximo
  sandbox.__block = 0;
  sandbox.AudioWorkletProcessor = class {
    constructor() {
      const messages = [];
      const blocks = [];
      this.port = {
        onmessage: null,
        // avisos juntos de um bloco ('many') chegam um a um, como o TrackPlayer.receive entrega
        postMessage: (m) => {
          const items = m && m.type === 'many' ? m.items : [m];
          for (const x of items) { messages.push(x); blocks.push(sandbox.__block); }
        },
        messages,
        blocks,
      };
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
  const wrap = (proc) => {
    const u = {
      proc, left: [], right: [], messages: proc.port.messages,
      send: (m) => proc.port.onmessage && proc.port.onmessage({ data: m }),
      of: (type) => proc.port.messages.filter((m) => m && m.type === type),
      blockOf: (m) => proc.port.blocks[proc.port.messages.indexOf(m)],
    };
    units.push(u);
    return u;
  };
  return {
    sb,
    times,
    get time() { return sb.currentTime; },
    get blocks() { return times.length; },
    clip(options) {
      return wrap(new sb.procs['clip-player']({ processorOptions: { sampleRate: SR, primeTargetFrames: 1024, ...options } }));
    },
    track() {
      return wrap(new sb.procs['track-player']({ processorOptions: {} }));
    },
    /** Roda `quanta` blocos; `each(q)` antes de cada um (para quebrar uma pista num bloco certo). */
    run(quanta, each) {
      for (let q = 0; q < quanta; q++) {
        sb.__block = times.length;
        if (each) each(times.length);
        times.push(sb.currentTime);
        for (const u of units) {
          const L = new Float32Array(Q);
          const R = new Float32Array(Q);
          u.alive = u.proc.process([], [[L, R]]);
          u.left.push(...L);
          u.right.push(...R);
        }
        sb.currentTime += Q / SR;
        sb.__block = times.length;
      }
    },
    /** Constante do processador (FAILOVER_FADE_FRAMES etc.). */
    constant(name) {
      return vm.runInContext(`typeof ${name} === 'undefined' ? undefined : ${name}`, sb);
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
    armed: () => Atomics.load(i32, 7) & 0xffff,
  };
}

/** Senoide em 16 bits (música de verdade não tem degrau: dá para medir estalo). */
function sine(frames, freq, amp = 0.5) {
  const a = new Int16Array(frames);
  for (let i = 0; i < frames; i++) a[i] = Math.round(amp * 32767 * Math.sin((2 * Math.PI * freq * i) / SR));
  return a;
}
const close = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
const laneOf = (u, id = 1) => u.proc.lanes.get(id).lane;
const opts = (data, extra = {}) => ({ left: data, right: data, sampleRate: SR, primeTargetFrames: 2048, ...extra });
/** Maior salto de uma amostra para a seguinte em [from, to). */
function maxStep(arr, from, to) {
  let m = 0;
  for (let k = Math.max(1, from); k < to; k++) m = Math.max(m, Math.abs(arr[k] - arr[k - 1]));
  return m;
}
/** A voz principal da pista quebra na próxima leitura (o estado dela ficou inválido). */
function breakVoice(u, id = 1, message = 'voz quebrada') {
  const v = laneOf(u, id).voice;
  v.read = () => { throw new Error(message); };
  return v;
}

/**
 * Duas pistas tocando desde 0 num nó (leitura direta) e, ao lado, dois clip-players com o mesmo áudio
 * que nunca quebram (a referência). A pista 1 quebra no bloco K.
 */
function directScenario(src, K) {
  const rig = makeRig(src);
  const a = sine(SR * 4, 220, 0.5);
  const b = sine(SR * 4, 330, 0.3);
  const cpA = rig.clip({ left: a, right: a });
  const cpB = rig.clip({ left: b, right: b });
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: opts(a) });
  node.send({ type: 'add', lane: 2, gen: 1, options: opts(b) });
  for (const u of [cpA, cpB]) u.send({ startTime: 0 });
  node.send({ lane: 1, startTime: 0 });
  node.send({ lane: 2, startTime: 0 });
  let broken = null;
  rig.run(K + 300, (q) => { if (q === K) broken = breakVoice(node); });
  return { rig, node, cpA, cpB, broken };
}

// ---------------------------------------------------------------------------------------------
// Pista derrubada no meio da música
// ---------------------------------------------------------------------------------------------

test('pista derrubada no meio: a reserva assume no mesmo bloco do aviso, no quadro exato, com fade da última amostra', () => {
  const K = 300;
  const { rig, node, cpA, cpB, broken } = directScenario(NOW, K);
  const T = rig.constant('FAILOVER_FADE_FRAMES');
  assert.equal(T, 256);
  // o aviso: um só, da pista 1, no bloco em que ela quebrou
  const fo = node.of('laneFailover');
  assert.equal(fo.length, 1, 'um aviso de reserva');
  assert.equal(fo[0].lane, 1);
  assert.equal(fo[0].gen, 1);
  assert.equal(fo[0].message, 'voz quebrada');
  assert.equal(fo[0].count, 1);
  const aviso = node.blockOf(fo[0]);
  assert.equal(aviso, K, 'o aviso sai no bloco da quebra');
  // ponto exato: a voz de reserva lê do quadro em que a voz quebrada estaria pelo relógio
  assert.equal(fo[0].frame, K * Q);
  assert.equal(node.of('laneError').length, 0, 'sem laneError: a pista não saiu');
  assert.ok(node.proc.lanes.has(1));
  assert.notEqual(laneOf(node).voice, broken, 'a voz quebrada saiu de uso');
  assert.equal(laneOf(node).spareVoices.includes(broken), false, 'e não é reaproveitada');
  // a parte da pista 1 na saída do nó, quadro a quadro: no bloco do aviso já é a reserva (fade-in
  // de 0 a 1 em T quadros) somada à última amostra entregue descendo até zero; depois, igual à
  // referência que nunca quebrou
  const last = cpA.left[K * Q - 1];
  let firstReserve = -1;
  for (let i = 0; i < 200 * Q; i++) {
    const k = K * Q + i;
    const part = node.left[k] - cpB.left[k];
    const want = i < T ? last * (1 - i / T) + cpA.left[k] * (i / T) : cpA.left[k];
    assert.ok(close(part, want), `quadro ${k} (${i} depois da quebra): ${part}, esperado ${want}`);
    if (firstReserve < 0 && i > 0 && i < T && Math.abs(part - last * (1 - i / T)) > 1e-4) firstReserve = k;
  }
  const blocksAfter = Math.floor(firstReserve / Q) - aviso;
  assert.ok(firstReserve >= 0 && blocksAfter <= 1, `a reserva soa ${blocksAfter} bloco(s) depois do aviso`);
  assert.equal(blocksAfter, 0, 'no mesmo bloco do aviso');
  // sem estalo: o maior salto entre amostras na emenda fica no do próprio sinal (mais 1/256 do fade)
  const ref = cpA.left.map((x, k) => x + cpB.left[k]);
  const from = K * Q - 512;
  const to = K * Q + 1024;
  const stepNode = maxStep(node.left, from, to);
  const stepRef = maxStep(ref, from, to);
  assert.ok(stepNode <= stepRef + 1 / T + 1e-6, `salto ${stepNode} na emenda, ${stepRef} no sinal`);
  // a outra pista não sentiu nada
  for (let k = 0; k < node.left.length; k += 97) {
    if (k >= K * Q && k < K * Q + T) continue;
    assert.ok(close(node.left[k], cpA.left[k] + cpB.left[k]), `quadro ${k}`);
  }
  assert.equal(node.alive, true);
});

test('antes (eccfb25): a mesma quebra soltava a pista com laneError e ela ficava muda até a tela recriar', { skip: !BEFORE }, () => {
  const K = 300;
  const { node, cpB } = directScenario(BEFORE, K);
  assert.equal(node.of('laneError').length, 1);
  assert.equal(node.of('laneFailover').length, 0);
  assert.equal(node.proc.lanes.has(1), false, 'a pista saiu');
  // só a pista 2 soa depois da quebra: o buraco da pista 1 dura até o motor recriá-la pela tela
  // (aviso pela fila de mensagens, pista nova, áudio pedido de novo, largada atrasada)
  for (let k = K * Q; k < node.left.length; k++) assert.equal(node.left[k], cpB.left[k], `quadro ${k}`);
});

// ---------------------------------------------------------------------------------------------
// SoundTouch ao vivo, salto de loop
// ---------------------------------------------------------------------------------------------

test('com BPM e tom mudados: a reserva toca igual a uma busca para o ponto nominal da voz quebrada', () => {
  const tempo = 1.08;
  const pitch = Math.pow(2, 2 / 12);
  const K = 400;
  const data = sine(SR * 6, 196, 0.5);
  const o = opts(data, { tempo, pitch, process: true });
  // pista que quebra no bloco K
  const rigA = makeRig();
  const a = rigA.track();
  a.send({ type: 'add', lane: 1, gen: 1, options: o });
  a.send({ lane: 1, startTime: 0 });
  rigA.run(K + 200, (q) => { if (q === K) breakVoice(a); });
  // a mesma pista, sem quebrar, recebe no bloco K a busca para o ponto em que a voz estaria
  const P = Math.round(K * Q * tempo);
  const rigB = makeRig();
  const b = rigB.track();
  b.send({ type: 'add', lane: 1, gen: 1, options: o });
  b.send({ lane: 1, startTime: 0 });
  rigB.run(K);
  b.send({ type: 'seek', lane: 1, offsetSamples: P, startTime: rigB.time, fadeInFrames: 256, tempo, pitch, process: true });
  rigB.run(200);
  const fo = a.of('laneFailover');
  assert.equal(fo.length, 1);
  assert.equal(a.blockOf(fo[0]), K);
  assert.equal(fo[0].frame, P, 'ponto nominal: quadros de saída vezes o andamento');
  assert.ok(laneOf(a).voice.filter, 'a reserva segue com SoundTouch');
  // até a quebra, iguais; depois do fade (256), a reserva = a busca, quadro a quadro
  for (let k = 0; k < K * Q; k += 7) assert.equal(a.left[k], b.left[k], `antes da quebra, quadro ${k}`);
  let energy = 0;
  for (let k = K * Q + 256; k < a.left.length; k++) {
    assert.ok(close(a.left[k], b.left[k]), `quadro ${k}: ${a.left[k]} contra ${b.left[k]}`);
    energy += a.left[k] * a.left[k];
  }
  assert.ok(energy > 100, 'a reserva soa');
  // e sem estalo na emenda
  const stepA = maxStep(a.left, K * Q - 256, K * Q + 1024);
  const stepRef = maxStep(a.left, (K - 40) * Q, (K - 1) * Q);
  assert.ok(stepA <= stepRef + 1 / 256 + 1e-3, `salto ${stepA} na emenda, ${stepRef} no sinal`);
});

test('salto de loop já marcado: a reserva mantém o salto e toca igual à referência, quadro a quadro', () => {
  const rig = makeRig();
  const a = sine(SR * 4, 247, 0.5);
  const cp = rig.clip({ left: a, right: a });
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: opts(a) });
  cp.send({ startTime: 0 });
  node.send({ lane: 1, startTime: 0 });
  rig.run(100);
  // loop: em 1,0 s volta para 0,25 s, cruzando em 256 quadros
  const jump = { type: 'jump', at: 1.0, resumeAt: 1.0, offsetSamples: SR / 4, crossfadeFrames: 256 };
  cp.send({ ...jump });
  node.send({ lane: 1, ...jump });
  const K = 200;
  rig.run(400, (q) => { if (q === K) breakVoice(node); });
  assert.equal(node.of('laneFailover').length, 1);
  assert.ok(laneOf(node).voice !== null);
  const j0 = Math.round(1.0 * SR);
  // depois do fade da reserva tudo igual ao clip-player que não quebrou, inclusive o salto
  for (let k = K * Q + 256; k < node.left.length; k++) {
    assert.ok(close(node.left[k], cp.left[k]), `quadro ${k}: ${node.left[k]} contra ${cp.left[k]}`);
  }
  // o salto aconteceu: logo depois de 1,0 s toca o que estava em 0,25 s
  const k = j0 + 1000;
  assert.ok(close(node.left[k], a[SR / 4 + 1000] / 32767), 'voltou para 0,25 s no quadro certo');
});

// ---------------------------------------------------------------------------------------------
// Pista armada: largada pelo relógio compartilhado
// ---------------------------------------------------------------------------------------------

/** Pista com SoundTouch armada (troca de música) e largada decidida pelo relógio de 48 bytes. */
function armedScenario(breakIt) {
  const rig = makeRig();
  const clock = makeClock48();
  const node = rig.track();
  node.send({ type: 'clock', buffer: clock.buffer });
  const data = sine(SR * 3, 262, 0.5);
  const ARM = 9;
  clock.open(ARM);
  node.send({ type: 'add', lane: 1, gen: 1, options: opts(data, { tempo: 1.1, pitch: 1, process: true, arm: ARM, offsetSamples: SR / 2, fadeInFrames: 1024 }) });
  // a voz armada quebra no pré-aquecimento, antes de confirmar
  if (breakIt) laneOf(node).voice.pump = () => { throw new Error('pré-aquecimento quebrou'); };
  clock.publish(ARM, 1, rig.time, rig.time + 1.5);
  rig.run(120);
  return { rig, clock, node };
}

test('pista armada que quebra antes da largada: segue armada, larga pelo relógio compartilhado e toca igual, bit a bit', () => {
  const ok = armedScenario(false);
  const broke = armedScenario(true);
  const fo = broke.node.of('laneFailover');
  assert.equal(fo.length, 1);
  assert.equal(broke.node.blockOf(fo[0]), 0, 'a reserva assume no primeiro bloco');
  assert.equal(fo[0].frame, SR / 2, 'no ponto da largada');
  assert.equal(broke.node.of('laneError').length, 0);
  // confirmou uma vez só e a largada saiu pelas confirmadas, não pelo prazo
  assert.equal(broke.node.of('armed').length, 1, "um 'armed' só");
  assert.equal(broke.clock.armed(), 1, 'a conta das confirmadas não dobrou');
  assert.equal(broke.clock.realGen(), 9);
  assert.equal(broke.clock.real(), ok.clock.real(), 'mesma hora de largada da pista que não quebrou');
  assert.ok(broke.clock.real() < 0.1, 'largou pelas confirmadas, longe do prazo de 1,5 s');
  let energy = 0;
  for (let k = 0; k < ok.node.left.length; k++) {
    assert.equal(broke.node.left[k], ok.node.left[k], `quadro ${k}`);
    energy += ok.node.left[k] * ok.node.left[k];
  }
  assert.ok(energy > 10, 'as duas soam depois da largada');
});

// ---------------------------------------------------------------------------------------------
// Mensagem que quebra a pista
// ---------------------------------------------------------------------------------------------

test('busca que quebra a pista: a reserva assume e a busca vale nela, como na pista que não quebrou', () => {
  const run = (breakIt) => {
    const rig = makeRig();
    const a = sine(SR * 4, 233, 0.5);
    const node = rig.track();
    node.send({ type: 'add', lane: 1, gen: 1, options: opts(a) });
    node.send({ lane: 1, startTime: 0 });
    rig.run(150);
    if (breakIt) {
      const lane = laneOf(node);
      const orig = lane.makeVoice;
      let once = true;
      lane.makeVoice = function (offset) {
        if (once) { once = false; throw new Error('busca quebrou'); }
        return orig.call(this, offset);
      };
    }
    node.send({ type: 'seek', lane: 1, offsetSamples: 2 * SR, startTime: rig.time, fadeInFrames: 1024 });
    const at = rig.blocks;
    rig.run(150);
    return { node, at };
  };
  const ok = run(false);
  const broke = run(true);
  const fo = broke.node.of('laneFailover');
  assert.equal(fo.length, 1);
  assert.equal(fo[0].message, 'busca quebrou');
  assert.equal(broke.node.of('laneError').length, 0);
  // a busca valeu: depois do fade-in (1024), igual à pista que não quebrou, quadro a quadro
  for (let k = ok.at * Q + 1024; k < ok.node.left.length; k++) {
    assert.ok(close(broke.node.left[k], ok.node.left[k]), `quadro ${k}`);
  }
  assert.ok(Math.abs(broke.node.left[ok.at * Q + 2000]) > 0, 'toca o ponto novo');
  const stepB = maxStep(broke.node.left, ok.at * Q - 256, ok.at * Q + 2048);
  const stepRef = maxStep(ok.node.left, (ok.at - 40) * Q, (ok.at - 1) * Q);
  assert.ok(stepB <= stepRef + 1 / 256 + 1e-3, `salto ${stepB} na emenda, ${stepRef} no sinal`);
});

test('mensagem ruim (quebra de novo na reserva): sai com laneError e sem aviso de reserva', () => {
  const rig = makeRig();
  const a = sine(SR, 220);
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 4, options: opts(a) });
  node.send({ lane: 1, startTime: 0 });
  rig.run(20);
  // 'rendered' sem áudio quebra em qualquer pista
  node.send({ type: 'rendered', lane: 1 });
  assert.equal(node.of('laneFailover').length, 0);
  const errs = node.of('laneError');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].gen, 4);
  assert.equal(node.proc.lanes.has(1), false);
  rig.run(2);
  assert.equal(node.alive, true);
});

// ---------------------------------------------------------------------------------------------
// Defeito que se repete, erro fora das pistas
// ---------------------------------------------------------------------------------------------

test('defeito que se repete: duas reservas na janela, a terceira quebra sai com laneError', () => {
  const rig = makeRig();
  const a = sine(SR * 4, 220);
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: opts(a) });
  node.send({ lane: 1, startTime: 0 });
  assert.equal(rig.constant('FAILOVER_MAX'), 2);
  rig.run(300, (q) => { if (q === 50 || q === 120 || q === 200) breakVoice(node); });
  const fo = node.of('laneFailover');
  assert.equal(fo.length, 2);
  assert.deepEqual(fo.map((m) => m.count), [1, 2]);
  assert.deepEqual(fo.map((m) => node.blockOf(m)), [50, 120]);
  const errs = node.of('laneError');
  assert.equal(errs.length, 1);
  assert.equal(node.blockOf(errs[0]), 200);
  assert.equal(node.proc.lanes.has(1), false, 'a terceira: a pista sai e o motor recria pela tela');
  // fora da janela (10 s) a conta recomeça
  const rig2 = makeRig();
  const b = sine(SR * 30, 220);
  const n2 = rig2.track();
  n2.send({ type: 'add', lane: 1, gen: 1, options: opts(b) });
  n2.send({ lane: 1, startTime: 0 });
  const late = Math.ceil((11 * SR) / Q);
  rig2.run(late + 200, (q) => { if (q === 50 || q === 120 || q === late + 100) breakVoice(n2); });
  assert.equal(n2.of('laneFailover').length, 3);
  assert.equal(n2.of('laneError').length, 0);
});

test('erro fora das pistas: o nó segue tocando e avisa uma vez; só cai se repetir 8 blocos seguidos', () => {
  const rig = makeRig();
  const a = sine(SR * 2, 220);
  const node = rig.track();
  node.send({ type: 'add', lane: 1, gen: 1, options: opts(a) });
  node.send({ lane: 1, startTime: 0 });
  rig.run(20);
  const proc = node.proc;
  const orig = proc.refreshLive;
  let fails = 1;
  proc.refreshLive = function (now) {
    if (fails > 0) { fails--; throw new Error('lista viva quebrou'); }
    return orig.call(this, now);
  };
  proc.dirty = true;
  rig.run(20);
  assert.equal(node.alive, true, 'o nó não caiu');
  const nf = node.of('nodeFault');
  assert.equal(nf.length, 1);
  assert.equal(nf[0].message, 'lista viva quebrou');
  // voltou a tocar no bloco seguinte, no tempo certo
  const k = 30 * Q;
  assert.ok(close(node.left[k], a[k] / 32767), 'a pista segue no quadro certo');
  // erro que não passa: 7 blocos seguram, o 8º derruba (processorerror, caminho de antes)
  assert.equal(rig.constant('NODE_FAULT_MAX'), 8);
  fails = 1000;
  proc.dirty = true;
  const L = new Float32Array(Q);
  const R = new Float32Array(Q);
  for (let i = 0; i < 7; i++) assert.equal(proc.process([], [[L, R]]), true, `bloco ${i + 1} seguro`);
  assert.throws(() => proc.process([], [[L, R]]), /lista viva quebrou/);
  assert.equal(node.of('nodeFault').length, 2, 'um aviso por sequência');
});

// ---------------------------------------------------------------------------------------------
// Na tela
// ---------------------------------------------------------------------------------------------

/** ClipHandle ligada ao processador de verdade (como em trackPlayerWiring.test.mjs). */
function realTrackNode() {
  const node = { port: { onmessage: null, postMessage: null }, onprocessorerror: null };
  const sandbox = { currentTime: 0, sampleRate: SR, Float32Array, Int16Array, Int32Array, Math, Number, Atomics, console };
  sandbox.AudioWorkletProcessor = class {
    constructor() {
      this.port = { onmessage: null, postMessage: (m) => node.port.onmessage?.({ data: m }) };
    }
  };
  sandbox.procs = {};
  sandbox.registerProcessor = (name, cls) => { sandbox.procs[name] = cls; };
  vm.createContext(sandbox);
  vm.runInContext(NOW.soundtouch + '\n' + NOW.paramTimeline + '\n' + NOW.processor, sandbox);
  const proc = new sandbox.procs['track-player']({ processorOptions: {} });
  node.port.postMessage = (m) => proc.port.onmessage({ data: m });
  const left = [];
  return {
    node, sandbox, proc, left,
    run(quanta) {
      for (let q = 0; q < quanta; q++) {
        const L = new Float32Array(Q);
        const R = new Float32Array(Q);
        proc.process([], [[L, R]]);
        left.push(...L);
        sandbox.currentTime += Q / SR;
      }
    },
  };
}

test('na tela: a ClipHandle recebe o aviso de reserva e segue viva, com o mesmo ganho, sem recriar nada', async () => {
  const rig = realTrackNode();
  const player = new TrackPlayer(rig.node);
  const data = new Int16Array(SR * 2).fill(16384);
  const failed = [];
  const h = player.addClip({ left: data, right: data, totalFrames: SR * 2, sampleRate: SR, primeTargetFrames: 1024 }, (x) => failed.push(x));
  let diag = 0;
  h.onprocessorerror = () => { diag++; };
  const got = [];
  h.port.onmessage = (ev) => got.push(ev.data);
  const g = h.makeGain(() => rig.sandbox.currentTime);
  g.gain.value = 0.5;
  await new Promise((r) => queueMicrotask(r));
  h.port.postMessage({ startTime: 0 });
  rig.run(40);
  rig.proc.lanes.get(h.lane).lane.voice.read = () => { throw new Error('quebrou'); };
  rig.run(40);
  const fo = got.filter((d) => d.type === 'laneFailover');
  assert.equal(fo.length, 1, 'o aviso chegou pela pista');
  assert.equal(fo[0].lane, h.lane);
  assert.equal(failed.length, 0, 'nada a recriar');
  assert.equal(diag, 0);
  assert.equal(h.dead, false);
  assert.equal(player.size, 1);
  // o ganho do clipe (envelope do nó) seguiu valendo na reserva
  const k = 70 * Q;
  assert.ok(Math.abs(rig.left[k] - 0.5 * (16384 / 32767)) < 1e-4, `ganho 0,5 depois da reserva (${rig.left[k]})`);
  // erro fora das pistas: o TrackPlayer repassa (o pool leva ao motor com a faixa)
  const faults = [];
  player.onFault = (m) => faults.push(m);
  rig.node.port.onmessage({ data: { type: 'nodeFault', message: 'x' } });
  assert.deepEqual(faults, ['x']);
});

test('ligação no motor: o aviso de reserva e o erro do nó vão ao registro do dono (reportAppError)', () => {
  const engine = read('src/lib/audioEngine.ts');
  const pool = read('src/lib/trackPlayer.ts');
  assert.match(engine, /type === 'laneFailover'\) this\.noteLaneFailover\(songId, clipId, ev\.data\)/);
  assert.match(engine, /private noteLaneFailover[\s\S]{0,700}reportAppError\('reprodutor_caiu'/);
  assert.match(engine, /private noteNodeFault[\s\S]{0,500}reportAppError\('reprodutor_caiu'/);
  assert.match(engine, /onNodeFault = \(trackId, message\) => this\.noteNodeFault\(trackId, message\)/);
  assert.match(pool, /player\.onFault = \(message\) => this\.onNodeFault\?\.\(trackId, message\)/);
  // o tipo usado existe no servidor (a função app-error recusa tipo desconhecido)
  assert.match(read('supabase/functions/_shared/problemAlert.ts'), /reprodutor_caiu:/);
});
