// Testes da troca de música no reprodutor por faixa (chave vs_track_player, passo 6):
// - largada armada: a pista só confirma ('armed') com o áudio da largada nela; a hora só vale
//   depois de todas confirmarem, todas largam juntas e nenhuma pula áudio;
// - teto de segurança: pista sem áudio não segura as outras e entra alinhada depois;
// - uma mensagem por nó (batch) na troca;
// - pista reaproveitada (armada de novo, sem 'add');
// - preparo com snapshot mudado derruba só a pista afetada (songSwitch.splitReusable).
// O processador roda num contexto isolado, como em tests/trackPlayer.test.mjs.
// Rodar com: node --experimental-strip-types --test tests/trocaMusica.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { TrackPlayer, TrackPlayerPool } from '../src/lib/trackPlayer.ts';
import { armDelayFor, sameLane, splitReusable, waitArmed } from '../src/lib/songSwitch.ts';

const SR = 48000;
const Q = 128;

const soundtouch = readFileSync(new URL('../src/lib/soundtouch.vendor.js', import.meta.url), 'utf8')
  .replace(/export\s*\{[^}]*\}\s*;?/g, '');
const paramTimelineSource = readFileSync(new URL('../src/lib/paramTimeline.js', import.meta.url), 'utf8');
const processorSource = readFileSync(new URL('../src/lib/clipPlayerProcessor.js', import.meta.url), 'utf8');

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

/** Nós 'track-player' de verdade com um relógio de áudio simulado bloco a bloco. */
function makeRig() {
  const sb = loadSandbox();
  const units = [];
  const times = [];
  return {
    sb,
    times,
    get time() { return sb.currentTime; },
    track() {
      const proc = new sb.procs['track-player']({ processorOptions: {} });
      const u = { proc, left: [], messages: proc.port.messages, send: (m) => proc.port.onmessage && proc.port.onmessage({ data: m }) };
      units.push(u);
      return u;
    },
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
const close = (a, b) => Math.abs(a - b) < 1e-6;

/** Relógio de largada como o TrackPlayerPool escreve. */
function makeClock() {
  const buffer = new SharedArrayBuffer(16);
  return {
    buffer,
    launch(arm, at) {
      new Float64Array(buffer, 8, 1)[0] = at;
      Atomics.store(new Int32Array(buffer, 0, 1), 0, arm);
    },
  };
}

const of = (u, type) => u.messages.filter((m) => m.type === type);
const firstSound = (u) => u.left.findIndex((x) => x !== 0);

test('largada armada: só confirma com o áudio da largada; a hora vale para todas juntas e nenhuma pula áudio', () => {
  const rig = makeRig();
  const clock = makeClock();
  const a = rig.track();
  const b = rig.track();
  a.send({ type: 'clock', buffer: clock.buffer });
  b.send({ type: 'clock', buffer: clock.buffer });
  const ARM = 7;
  const offset = 1000;
  const dataA = ramp(SR);
  const dataB = ramp(SR, 333);
  // A: áudio já na pista. B: só o tamanho; o áudio chega depois, como do disco.
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: dataA, sampleRate: SR, primeTargetFrames: 1024, offsetSamples: offset, arm: ARM } });
  b.send({ type: 'add', lane: 1, gen: 1, options: { totalFrames: SR, sampleRate: SR, primeTargetFrames: 1024, offsetSamples: offset, arm: ARM, armDelay: 0.01 } });
  rig.run(4);
  assert.equal(of(a, 'armed').length, 1, 'A confirma: o áudio da largada já está nela');
  assert.equal(of(a, 'armed')[0].arm, ARM);
  assert.equal(of(b, 'armed').length, 0, 'B não confirma sem o áudio');
  assert.equal(of(a, 'ready').length + of(b, 'ready').length, 0, "'ready' não sai numa pista armada");
  assert.equal(firstSound(a), -1, 'armada fica calada, sem hora');
  // o áudio de B chega
  b.send({ type: 'append', lane: 1, gen: 1, offset: 0, left: dataB, right: dataB });
  rig.run(2);
  assert.equal(of(b, 'armed').length, 1, 'B confirma com o áudio');
  // todas confirmaram: a hora é marcada agora, uma só, pelo relógio compartilhado
  const T = rig.time + 0.02;
  clock.launch(ARM, T);
  rig.run(40);
  const kA = firstSound(a);
  const kB = firstSound(b);
  assert.ok(kA > 0 && kB > 0, 'as duas soam');
  assert.ok(Math.abs(rig.timeOf(kA) - T) < 1 / SR + 1e-9, `A entra na hora (${rig.timeOf(kA)} x ${T})`);
  assert.ok(Math.abs(rig.timeOf(kB) - (T + 0.01)) < 1 / SR + 1e-9, 'B entra na hora dela (10 ms depois)');
  // nenhuma pulou áudio: o primeiro som é o quadro do ponto de largada
  for (let i = 0; i < 300; i++) {
    assert.ok(close(a.left[kA + i], val(offset + i)), `A sem pulo no quadro ${i}`);
    assert.ok(close(b.left[kB + i], val(offset + i, 333)), `B sem pulo no quadro ${i}`);
  }
  assert.equal(of(a, 'late').length + of(b, 'late').length, 0, 'nenhuma ordem atrasada');
  assert.equal(of(a, 'started').length, 1, "'started' depois de soar");
  assert.equal(of(b, 'started').length, 1);
});

test('pista com SoundTouch que entra bem depois confirma sem o áudio e soa na hora dela', () => {
  // 04/12: música com BPM mudado e falas do Maestro espalhadas (clipes curtos depois dos 18 s).
  // A pista distante só pré-aquecia com o áudio do começo dela, que o disco traz perto da hora:
  // não confirmava, e a largada da música inteira esperava o prazo de 1,5 s, sem som.
  const rig = makeRig();
  const clock = makeClock();
  const perto = rig.track();
  const longe = rig.track();
  perto.send({ type: 'clock', buffer: clock.buffer });
  longe.send({ type: 'clock', buffer: clock.buffer });
  const ARM = 9;
  const FAR = 0.5;
  perto.send({ type: 'add', lane: 1, gen: 1, options: { totalFrames: SR, sampleRate: SR, primeTargetFrames: 1024, arm: ARM, tempo: 1.1 } });
  longe.send({ type: 'add', lane: 1, gen: 1, options: { totalFrames: SR, sampleRate: SR, primeTargetFrames: 1024, arm: ARM, armDelay: 2 + FAR, tempo: 1.1 } });
  rig.run(3);
  assert.equal(of(longe, 'armed').length, 1, 'a distante confirma sem o áudio');
  assert.equal(of(perto, 'armed').length, 0, 'a de perto continua esperando o áudio da largada');
  perto.send({ type: 'append', lane: 1, gen: 1, offset: 0, left: ramp(SR), right: ramp(SR) });
  rig.run(12);
  assert.equal(of(perto, 'armed').length, 1, 'a de perto confirma com o áudio');
  const T = rig.time + 0.01;
  clock.launch(ARM, T);
  rig.run(Math.ceil(((2 + FAR) * SR) / Q) - 40);
  assert.equal(firstSound(longe), -1, 'a distante fica calada até perto da hora dela');
  // o áudio dela chega do disco perto da hora: pré-aquece e entra no tempo
  longe.send({ type: 'append', lane: 1, gen: 1, offset: 0, left: ramp(SR, 77), right: ramp(SR, 77) });
  rig.run(80);
  const k = firstSound(longe);
  assert.ok(k > 0, 'a distante soa');
  const t = rig.timeOf(k);
  assert.ok(t >= T + 2 + FAR - 1 / SR && t < T + 2 + FAR + 0.01, `entra na hora dela (${t} x ${T + 2 + FAR})`);
  assert.equal(of(longe, 'started').length, 1);
});

test('pista distante com o áudio já chegado não gasta a vez de pré-aquecer das que seguram a largada', () => {
  // 10 falas distantes (já com áudio) entram antes na lista do nó; 4 pistas de perto seguram a
  // largada. A vez de pré-aquecer (3 por bloco) fica toda com as de perto.
  const rig = makeRig();
  const u = rig.track();
  const ARM = 12;
  const data = ramp(SR);
  for (let i = 1; i <= 10; i++) {
    u.send({ type: 'add', lane: i, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 2048, arm: ARM, armDelay: 5 + i, tempo: 1.1 } });
  }
  for (let i = 11; i <= 14; i++) {
    u.send({ type: 'add', lane: i, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 2048, arm: ARM, tempo: 1.1 } });
  }
  let quanta = 0;
  while (of(u, 'armed').length < 14 && quanta < 60) { rig.run(1); quanta++; }
  assert.equal(of(u, 'armed').length, 14, 'todas confirmam');
  // 4 pistas x 4 vezes ou mais (2048 quadros, até 512 por vez) / 3 por bloco: 8 blocos medidos.
  // Com as distantes gastando a vez eram 20.
  assert.ok(quanta <= 10, `as de perto confirmam em ${quanta} blocos (as distantes não roubam a vez)`);
});

test('largada por mensagem (sem memória compartilhada) também larga junto e sem pulo', () => {
  const rig = makeRig();
  const a = rig.track();
  const data = ramp(SR);
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 3 } });
  a.send({ type: 'add', lane: 2, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 3, armDelay: 0.5 } });
  rig.run(3);
  assert.equal(of(a, 'armed').length, 2);
  const T = rig.time + 0.01;
  a.send({ type: 'launch', arm: 3, at: T });
  rig.run(10);
  const k = firstSound(a);
  assert.ok(Math.abs(rig.timeOf(k) - T) < 1 / SR + 1e-9);
  assert.ok(close(a.left[k], val(0)));
  assert.equal(of(a, 'late').length, 0);
});

test('teto: waitArmed devolve quem não confirmou e não espera além do teto', async () => {
  let ok1;
  const p1 = new Promise((r) => { ok1 = r; });
  const p2 = Promise.resolve();
  const never = new Promise(() => {});
  setTimeout(() => ok1(), 10);
  const t0 = Date.now();
  const { late, aborted } = await waitArmed([p1, p2, never], 80, undefined, 5);
  const ms = Date.now() - t0;
  assert.deepEqual(late, [2]);
  assert.equal(aborted, false);
  assert.ok(ms >= 70 && ms < 400, `esperou até o teto (${ms} ms)`);
  // todas confirmando: sai na hora, sem esperar o teto
  const t1 = Date.now();
  const r2 = await waitArmed([Promise.resolve(), new Promise((r) => setTimeout(r, 5))], 1500, undefined, 5);
  assert.deepEqual(r2.late, []);
  assert.ok(Date.now() - t1 < 200, 'não esperou o teto');
  // Stop no meio: desiste
  let stop = false;
  setTimeout(() => { stop = true; }, 15);
  const r3 = await waitArmed([never], 1500, () => stop, 5);
  assert.equal(r3.aborted, true);
});

test('teto: pista sem áudio larga com as outras e entra alinhada quando o áudio chega; ordem que chega depois da largada entra alinhada', () => {
  const rig = makeRig();
  const clock = makeClock();
  const a = rig.track();
  const late = rig.track();
  const joiner = rig.track();
  for (const u of [a, late, joiner]) u.send({ type: 'clock', buffer: clock.buffer });
  const data = ramp(SR * 2);
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 9 } });
  late.send({ type: 'add', lane: 1, gen: 1, options: { totalFrames: SR * 2, sampleRate: SR, primeTargetFrames: 1024, arm: 9 } });
  rig.run(3);
  assert.equal(of(late, 'armed').length, 0, 'sem áudio, não confirma');
  // passou o teto: as outras largam
  const T = rig.time + 0.01;
  clock.launch(9, T);
  rig.run(20);
  const kA = firstSound(a);
  assert.ok(Math.abs(rig.timeOf(kA) - T) < 1 / SR + 1e-9, 'a pronta larga na hora');
  assert.ok(close(a.left[kA], val(0)), 'e sem pulo');
  assert.equal(firstSound(late), -1, 'a atrasada fica calada enquanto o áudio não chega');
  // o áudio chega: ela entra no ponto em que a música está (alinhada às outras)
  late.send({ type: 'append', lane: 1, gen: 1, offset: 0, left: data, right: data });
  // a pista atrasada que recebeu a ordem de armar depois da largada também entra alinhada
  joiner.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 9 } });
  rig.run(10);
  for (const u of [late, joiner]) {
    const k = firstSound(u);
    assert.ok(k > kA, 'entra depois');
    const pos = Math.round((rig.timeOf(k) - T) * SR);
    // a mesma posição da pista pronta no mesmo instante (fade de entrada de 256 quadros no 'joiner')
    assert.ok(close(a.left[k], val(pos)), 'referência');
    const gain = u.left[k] / val(pos);
    assert.ok(gain >= 0 && gain <= 1 + 1e-6, `alinhada ao relógio da música (ganho ${gain})`);
    const k2 = k + 300;
    assert.ok(close(u.left[k2], a.left[k2]), `no tempo das outras (${u.left[k2]} x ${a.left[k2]})`);
  }
  assert.ok(!a.messages.some((m) => m.type === 'late'), 'a pronta não registrou atraso');
  assert.ok(!joiner.messages.some((m) => m.type === 'late' && m.launch), "entrada tardia não é 'launch' (não é erro da thread)");
});

test('nó que nasce depois da largada (relógio já gravado) larga a pista alinhada e confirma o relógio', () => {
  const rig = makeRig();
  const clock = makeClock();
  const a = rig.track();
  a.send({ type: 'clock', buffer: clock.buffer });
  assert.equal(of(a, 'clockOk').length, 1, 'confirma o relógio');
  const data = ramp(SR * 2);
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 11 } });
  rig.run(3);
  const T = rig.time + 0.01;
  clock.launch(11, T);
  rig.run(10);
  // o nó novo só lê 'clock' e 'add' depois que a largada já foi gravada (thread de áudio lotada)
  const fresh = rig.track();
  fresh.send({ type: 'clock', buffer: clock.buffer });
  fresh.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 11 } });
  rig.run(10);
  const k = firstSound(fresh);
  assert.ok(k > 0, 'a pista do nó novo soa (não fica armada e muda)');
  // o nó novo começou a contar blocos 13 depois do primeiro
  const shift = 13 * Q;
  const k2 = k + 300;
  assert.ok(close(fresh.left[k2], a.left[k2 + shift]), `no tempo das outras (${fresh.left[k2]} x ${a.left[k2 + shift]})`);
});

test('batch por faixa: a troca manda uma mensagem por nó, com pistas, áudio, envelope e armação', async () => {
  const made = [];
  const prev = globalThis.AudioWorkletNode;
  globalThis.AudioWorkletNode = function () {
    const sent = [];
    const n = { sent, port: { onmessage: null, postMessage(m, transfer) { sent.push({ m, transfer }); } }, onprocessorerror: null, connect: (d) => d, disconnect() {} };
    made.push(n);
    return n;
  };
  try {
    const ctx = { createStereoPanner: () => ({ pan: { value: 0 }, connect: (d) => d, disconnect() {} }) };
    const pool = new TrackPlayerPool(ctx);
    assert.ok(pool.clock, 'com SharedArrayBuffer há relógio compartilhado');
    const dest = {};
    const handles = [];
    pool.batch(() => {
      for (const id of ['baixo', 'bateria']) {
        const { player } = pool.ensure(id, dest, false);
        for (let i = 0; i < 3; i++) {
          const h = player.addClip({ totalFrames: 100, arm: 5 });
          const buf = new ArrayBuffer(8);
          h.port.postMessage({ type: 'append', offset: 0 }, [buf]);
          h.makeGain(() => 0).gain.setValueAtTime(0.5, 0);
          h.port.postMessage({ type: 'seek', offsetSamples: 0, arm: 5 });
          handles.push(h);
        }
      }
    });
    await new Promise((r) => queueMicrotask(r));
    assert.equal(made.length, 2);
    for (const n of made) {
      const msgs = n.sent.map((s) => s.m).filter((m) => m.type !== 'clock');
      assert.equal(msgs.length, 1, 'uma mensagem só por nó');
      assert.equal(msgs[0].type, 'batch');
      const types = msgs[0].items.map((x) => x.type);
      assert.equal(types.filter((t) => t === 'add').length, 3);
      assert.equal(types.filter((t) => t === 'env').length, 3, 'o envelope vai junto');
      assert.equal(types.filter((t) => t === 'seek').length, 3);
      assert.equal(n.sent.find((s) => s.m.type === 'batch').transfer.length, 3, 'os blocos transferidos passam juntos');
    }
    // nó que ainda não confirmou o relógio ('clockOk'): a largada vai também por mensagem
    const before0 = made.map((n) => n.sent.length);
    pool.launch(4, 1);
    assert.deepEqual(made.map((n) => n.sent.length), before0.map((x) => x + 1));
    assert.deepEqual(made.map((n) => n.sent.at(-1).m), [{ type: 'launch', arm: 4, at: 1 }, { type: 'launch', arm: 4, at: 1 }]);
    // relógio confirmado: a largada não passa pela fila de mensagens
    for (const n of made) n.port.onmessage({ data: { type: 'clockOk' } });
    const before = made.map((n) => n.sent.length);
    pool.launch(5, 1.25);
    assert.deepEqual(made.map((n) => n.sent.length), before);
    assert.equal(Atomics.load(new Int32Array(pool.clock, 0, 1), 0), 5);
    assert.equal(new Float64Array(pool.clock, 8, 1)[0], 1.25);
    // sem memória compartilhada: uma mensagem 'launch' por nó
    const pool2 = new TrackPlayerPool(ctx, false);
    assert.equal(pool2.clock, null);
    pool2.ensure('voz', dest, false);
    pool2.ensure('teclado', dest, false);
    pool2.launch(6, 2);
    assert.deepEqual(made.slice(2).map((n) => n.sent.map((s) => s.m)), [[{ type: 'launch', arm: 6, at: 2 }], [{ type: 'launch', arm: 6, at: 2 }]]);
  } finally {
    globalThis.AudioWorkletNode = prev;
  }
});

test('batch: o mesmo buffer transferido duas vezes entra uma vez só na lista (sem conta quadrática)', async () => {
  const prev = globalThis.AudioWorkletNode;
  const sent = [];
  globalThis.AudioWorkletNode = function () {
    return { port: { onmessage: null, postMessage(m, transfer) { sent.push({ m, transfer }); } }, onprocessorerror: null, connect: (d) => d, disconnect() {} };
  };
  try {
    const ctx = { createStereoPanner: () => ({ pan: { value: 0 }, connect: (d) => d, disconnect() {} }) };
    const pool = new TrackPlayerPool(ctx);
    const bufs = Array.from({ length: 400 }, () => new ArrayBuffer(8));
    pool.batch(() => {
      const { player } = pool.ensure('voz', {}, false);
      const h = player.addClip({ totalFrames: 100 });
      for (const b of bufs) h.port.postMessage({ type: 'append', offset: 0 }, [b]);
      // o mesmo pedaço de novo (reenvio): não pode entrar duas vezes na lista de transferência
      h.port.postMessage({ type: 'append', offset: 0 }, [bufs[7]]);
    });
    await new Promise((r) => queueMicrotask(r));
    const b = sent.find((s) => s.m.type === 'batch');
    assert.ok(b, 'uma mensagem de lote');
    assert.equal(b.transfer.length, bufs.length);
    assert.equal(new Set(b.transfer).size, bufs.length);
  } finally {
    globalThis.AudioWorkletNode = prev;
  }
});

test('batch: o processador cria e arma todas as pistas da faixa numa mensagem só', () => {
  const rig = makeRig();
  const u = rig.track();
  const node = {
    port: { onmessage: null, postMessage: (m) => u.send(m) },
    onprocessorerror: null,
  };
  const player = new TrackPlayer(node);
  // respostas do processador voltam ao TrackPlayer
  u.proc.port.postMessage = (m) => node.port.onmessage && node.port.onmessage({ data: m });
  const armed = [];
  const data = ramp(SR);
  player.beginBatch();
  const hs = [0, 1, 2].map(() => player.addClip({ left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 4 }));
  for (const h of hs) h.port.onmessage = (ev) => { if (ev.data.type === 'armed') armed.push(h.lane); };
  player.endBatch();
  rig.run(3);
  assert.deepEqual(armed.sort(), hs.map((h) => h.lane).sort(), 'as três confirmam');
});

test('pista reaproveitada: armada de novo no ponto da outra largada, sem pista nova e sem pulo', () => {
  const rig = makeRig();
  const clock = makeClock();
  const u = rig.track();
  u.send({ type: 'clock', buffer: clock.buffer });
  const data = ramp(SR * 2);
  u.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 1 } });
  rig.run(2);
  clock.launch(1, rig.time + 0.005);
  rig.run(20);
  assert.ok(firstSound(u) > 0, 'tocou a primeira vez');
  // Stop: calada (como o retainForReuse) e depois Play de novo de outro ponto, armada
  u.send({ type: 'seek', lane: 1, gen: 1, offsetSamples: 0, silent: true, dropPartial: true });
  rig.run(10);
  const mark = u.left.length;
  const offset = 24000;
  u.send({ type: 'seek', lane: 1, gen: 1, offsetSamples: offset, fadeInFrames: 1, dropPartial: true, arm: 2 });
  rig.run(2);
  assert.equal(of(u, 'armed').filter((m) => m.arm === 2).length, 1, 'confirma de novo, com o áudio que já tinha');
  assert.ok(u.left.slice(mark).every((x) => x === 0), 'calada até a largada');
  const T = rig.time + 0.01;
  clock.launch(2, T);
  rig.run(20);
  // primeiro quadro na hora da largada (a rampa de 1 quadro deixa esse em 0; o seguinte já é cheio)
  const k = u.left.findIndex((x, i) => i >= mark && rig.timeOf(i) >= T - 1e-9);
  assert.equal(u.left[k], 0, 'rampa de entrada de 1 quadro');
  assert.ok(u.left.slice(mark, k).every((x) => x === 0), 'nada antes da hora');
  for (let i = 1; i < 200; i++) assert.ok(close(u.left[k + i], val(offset + i)), `sem pulo no quadro ${i}`);
  assert.equal(of(u, 'late').length, 0);
  assert.equal(u.proc.laneList.length, 1, 'a mesma pista, sem criar outra');
});

test('snapshot mudado derruba só a pista afetada; o resto fica para o próximo Play', () => {
  const audioA = {};
  const audioB = {};
  const audioC = {};
  const snap = (audio, trimStart = 0, duration = 10, trackId = 't') => ({ audio, trimStart, duration, trackId });
  const before = new Map([
    ['a', snap(audioA)], ['b', snap(audioB)], ['c', snap(audioC)], ['d', snap(audioA, 0, 10, 'voz')], ['e', snap(audioC)], ['f', snap(audioC)],
  ]);
  const now = new Map([
    ['a', snap(audioA)], // igual: fica (volume, fade, BPM e tom não contam)
    ['b', snap(audioB, 1.5)], // corte do início mudou: cai
    ['c', snap({})], // áudio trocado: cai
    ['d', snap(audioA, 0, 10, 'baixo')], // mudou de faixa: cai
    ['f', snap(audioC)], // igual, mas a pista quebrou: cai
    // 'e' saiu da música: cai
  ]);
  const pending = ['a', 'b', 'c', 'd', 'e', 'f'].map((clipId) => ({ clipId }));
  const { keep, drop } = splitReusable(pending, before, now, (p) => p.clipId === 'f');
  assert.deepEqual(keep.map((p) => p.clipId), ['a']);
  assert.deepEqual(drop.map((p) => p.clipId), ['b', 'c', 'd', 'e', 'f']);
  // duas pistas para o mesmo clipe: só uma fica
  const twice = splitReusable([{ clipId: 'a' }, { clipId: 'a' }], before, now);
  assert.equal(twice.keep.length, 1);
  assert.equal(twice.drop.length, 1);
  assert.equal(sameLane(snap(audioA, 0, 10), snap(audioA, 0, 10 + 1e-9)), true, 'arredondamento não derruba');
  assert.equal(sameLane(undefined, snap(audioA)), false);
  assert.equal(armDelayFor(10, 4, 0.5), 3);
  assert.equal(armDelayFor(2, 4, 1), 0);
});

/** Relógio de largada de 24 bytes, como o TrackPlayerPool de hoje (com a hora real decidida). */
function makeClock24() {
  const buffer = new SharedArrayBuffer(24);
  return {
    buffer,
    launch(arm, at) {
      new Float64Array(buffer, 8, 1)[0] = at;
      Atomics.store(new Int32Array(buffer, 0, 1), 0, arm);
    },
    real: () => new Float64Array(buffer, 16, 1)[0],
    realGen: () => Atomics.load(new Int32Array(buffer, 0, 2), 1),
  };
}

test('largada com a hora já vencida (thread de áudio parou): todas entram juntas mais tarde, sem pular áudio', () => {
  const rig = makeRig();
  const clock = makeClock24();
  const a = rig.track();
  const b = rig.track();
  a.send({ type: 'clock', buffer: clock.buffer });
  b.send({ type: 'clock', buffer: clock.buffer });
  const offset = 500;
  const data = ramp(SR * 2);
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, offsetSamples: offset, arm: 21 } });
  b.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, offsetSamples: offset, arm: 21, armDelay: 0.01 } });
  rig.run(3);
  assert.equal(of(a, 'armed').length + of(b, 'armed').length, 2);
  // a tela marcou a hora 1 s antes de a thread de áudio ver a ordem (o caso do dono: 1012 ms)
  const asked = rig.time - 1;
  clock.launch(21, asked);
  const seenAt = rig.time;
  rig.run(30);
  const real = clock.real();
  assert.equal(clock.realGen(), 21, 'a hora real foi gravada no relógio');
  assert.ok(Math.abs(real - (seenAt + 0.02)) < 1e-9, `hora nova = vista + 20 ms (${real})`);
  const kA = firstSound(a);
  const kB = firstSound(b);
  assert.ok(Math.abs(rig.timeOf(kA) - real) < 1 / SR + 1e-9, 'A entra na hora nova');
  assert.ok(Math.abs(rig.timeOf(kB) - (real + 0.01)) < 1 / SR + 1e-9, 'B mantém os 10 ms dela em relação a A');
  for (let i = 0; i < 300; i++) {
    assert.ok(close(a.left[kA + i], val(offset + i)), `A sem pulo no quadro ${i}`);
    assert.ok(close(b.left[kB + i], val(offset + i)), `B sem pulo no quadro ${i}`);
  }
  assert.equal(of(a, 'late').length + of(b, 'late').length, 0, 'nenhuma pista pulou áudio');
  const launched = [...of(a, 'launched'), ...of(b, 'launched')];
  assert.equal(launched.length, 1, 'só o nó que decidiu avisa o motor');
  assert.equal(launched[0].arm, 21);
  assert.ok(Math.abs(launched[0].at - real) < 1e-12 && Math.abs(launched[0].asked - asked) < 1e-12);
});

test('largada em dia: a hora pedida vale, sem adiar', () => {
  const rig = makeRig();
  const clock = makeClock24();
  const a = rig.track();
  a.send({ type: 'clock', buffer: clock.buffer });
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: ramp(SR), sampleRate: SR, primeTargetFrames: 1024, arm: 4 } });
  rig.run(3);
  const T = rig.time + 0.05;
  clock.launch(4, T);
  rig.run(30);
  assert.equal(clock.real(), T);
  assert.equal(of(a, 'launched')[0].at, T);
  assert.ok(Math.abs(rig.timeOf(firstSound(a)) - T) < 1 / SR + 1e-9);
});

test("avisos de várias pistas no mesmo bloco saem numa mensagem só ('many')", () => {
  const rig = makeRig();
  const a = rig.track();
  for (let i = 1; i <= 8; i++) a.send({ type: 'add', lane: i, gen: 1, options: { left: ramp(SR), sampleRate: SR, primeTargetFrames: 1024, arm: 5 } });
  rig.run(1);
  assert.equal(of(a, 'armed').length, 8, 'as oito confirmam');
  const raw = a.proc.port.raw.filter((m) => m.type === 'armed' || m.type === 'many');
  assert.equal(raw.length, 1, 'uma mensagem pela porta');
  assert.equal(raw[0].type, 'many');
  assert.deepEqual(Array.from(raw[0].items, (m) => m.lane), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('pré-aquecimento do SoundTouch dividido entre os blocos: no máximo 3 vozes por bloco, a que entra já não espera', () => {
  const rig = makeRig();
  const a = rig.track();
  const b = rig.track();
  const opts = { left: ramp(SR * 2), sampleRate: SR, primeTargetFrames: 1024, tempo: 1.1, pitch: 1, process: true };
  for (let i = 1; i <= 6; i++) a.send({ type: 'add', lane: i, gen: 1, options: { ...opts, arm: 8 } });
  for (let i = 1; i <= 6; i++) b.send({ type: 'add', lane: i, gen: 1, options: { ...opts, arm: 8 } });
  const started = () => [a, b].flatMap((u) => u.proc.laneList.map((e) => e.lane.voice)).filter((v) => v.primeFill > 0 || v.primed).length;
  rig.run(1);
  assert.equal(started(), 3, 'só 3 das 12 vozes trabalharam no primeiro bloco (os dois nós dividem a conta)');
  rig.run(40);
  assert.equal(of(a, 'armed').length + of(b, 'armed').length, 12, 'todas acabam confirmando');
  // pista que entra já (busca com hora, sem armar) pré-aquece fora da conta
  const c = rig.track();
  for (let i = 1; i <= 5; i++) c.send({ type: 'add', lane: i, gen: 1, options: { ...opts } });
  for (let i = 1; i <= 5; i++) c.send({ lane: i, startTime: rig.time + 0.01 });
  rig.run(1);
  assert.equal(c.proc.laneList.filter((e) => e.lane.voice.primeFill > 0 || e.lane.voice.primed).length, 5, 'as cinco pré-aquecem no mesmo bloco');
});

test("pista guardada ('park') fica sem voz e sem rodar; a próxima busca armada a traz de volta", () => {
  const rig = makeRig();
  const clock = makeClock24();
  const u = rig.track();
  u.send({ type: 'clock', buffer: clock.buffer });
  const data = ramp(SR * 2);
  u.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, tempo: 1.1, process: true } });
  u.send({ lane: 1, startTime: rig.time });
  rig.run(10);
  u.send({ type: 'park', lane: 1, gen: 1, dropPartial: true });
  const mark = u.left.length;
  rig.run(5);
  const e = u.proc.laneList[0];
  assert.equal(e.lane.voice, null, 'sem voz (nada de SoundTouch pré-aquecendo à toa)');
  assert.equal(u.proc.live.length, 0, 'fora da lista viva');
  assert.ok(u.left.slice(mark).every((x) => x === 0), 'calada');
  u.send({ lane: 1, tempo: 1.2 });
  u.send({ type: 'seek', lane: 1, gen: 1, offsetSamples: 300, fadeInFrames: 1, tempo: 1, pitch: 1, process: false, arm: 6 });
  rig.run(2);
  assert.equal(of(u, 'armed').filter((m) => m.arm === 6).length, 1);
  const T = rig.time + 0.01;
  clock.launch(6, T);
  rig.run(10);
  const k = u.left.findIndex((x, i) => i >= mark && x !== 0);
  assert.ok(close(u.left[k], val(301)) || close(u.left[k], val(300)), 'volta do ponto pedido');
});

test("a hora real da largada chega ao motor uma vez ('launched' pelo TrackPlayerPool), mesmo com vários nós", () => {
  const rig = makeRig();
  const units = [rig.track(), rig.track()];
  const prev = globalThis.AudioWorkletNode;
  let i = 0;
  globalThis.AudioWorkletNode = function () {
    const u = units[i++];
    const node = { port: { onmessage: null, postMessage: (m) => u.send(m) }, onprocessorerror: null, connect: (d) => d, disconnect() {} };
    u.proc.port.postMessage = (m) => node.port.onmessage && node.port.onmessage({ data: m });
    return node;
  };
  try {
    const ctx = { createStereoPanner: () => ({ pan: { value: 0 }, connect: (d) => d, disconnect() {} }) };
    const pool = new TrackPlayerPool(ctx);
    const got = [];
    pool.onLaunched = (arm, at, asked) => got.push({ arm, at, asked });
    const dest = {};
    const data = ramp(SR);
    for (const id of ['voz', 'baixo']) pool.ensure(id, dest, false).player.addClip({ left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 3 });
    rig.run(3);
    pool.launch(3, rig.time - 0.5);
    rig.run(3);
    assert.equal(got.length, 1, 'um aviso só');
    assert.equal(got[0].arm, 3);
    assert.ok(got[0].at > got[0].asked + 0.4, 'a hora foi adiada (a pedida já tinha passado)');
  } finally {
    globalThis.AudioWorkletNode = prev;
  }
});

/** Relógio de 48 bytes do TrackPlayerPool: a thread de áudio decide a largada quando todas confirmam. */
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

test('largada decidida no áudio: sai 2 blocos depois da última confirmação, todas juntas, sem pulo e sem a tela esperar', () => {
  const rig = makeRig();
  const clock = makeClock48();
  const a = rig.track();
  const b = rig.track();
  a.send({ type: 'clock', buffer: clock.buffer });
  b.send({ type: 'clock', buffer: clock.buffer });
  const offset = 700;
  const data = ramp(SR * 2);
  clock.open(31);
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, offsetSamples: offset, arm: 31 } });
  b.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, offsetSamples: offset, arm: 31, armDelay: 0.01 } });
  // a tela pede "agora" logo depois do lote, sem esperar nenhum 'armed'
  const asked = rig.time;
  clock.publish(31, 2, asked, asked + 1.5);
  rig.run(40);
  assert.equal(clock.realGen(), 31, 'a largada foi decidida');
  assert.equal(clock.armed(), 2, 'as duas pistas entraram na conta');
  const real = clock.real();
  // decidida no bloco em que a última confirmou: a hora é o começo do bloco 2 à frente
  const k = rig.times.findIndex((t) => Math.abs(t + 2 * Q / SR - real) < 1e-9);
  assert.ok(k >= 0, `hora real no começo de um bloco, 2 blocos à frente (${real})`);
  assert.ok(real >= asked, 'nunca antes da hora pedida');
  const kA = firstSound(a);
  const kB = firstSound(b);
  assert.ok(Math.abs(rig.timeOf(kA) - real) < 1 / SR + 1e-9, 'A entra na hora real');
  assert.ok(Math.abs(rig.timeOf(kB) - (real + 0.01)) < 1 / SR + 1e-9, 'B mantém os 10 ms dela');
  for (let i = 0; i < 300; i++) {
    assert.ok(close(a.left[kA + i], val(offset + i)), `A sem pulo no quadro ${i}`);
    assert.ok(close(b.left[kB + i], val(offset + i)), `B sem pulo no quadro ${i}`);
  }
  assert.equal(of(a, 'late').length + of(b, 'late').length, 0, 'nenhuma pista pulou áudio');
  const launched = [...of(a, 'launched'), ...of(b, 'launched')];
  assert.equal(launched.length, 1, 'só o nó que decidiu avisa');
  assert.equal(launched[0].expected, 2);
  assert.equal(launched[0].armed, 2);
  assert.equal(launched[0].deadline, false);
});

test('largada decidida no áudio: pista sem áudio não segura as outras além do prazo; confirmação de largada anterior não conta', () => {
  const rig = makeRig();
  const clock = makeClock48();
  const a = rig.track();
  const b = rig.track();
  a.send({ type: 'clock', buffer: clock.buffer });
  b.send({ type: 'clock', buffer: clock.buffer });
  // B confirma uma largada antiga (30): não pode valer para a 31
  clock.open(30);
  b.send({ type: 'add', lane: 2, gen: 1, options: { left: ramp(SR), sampleRate: SR, primeTargetFrames: 1024, arm: 30 } });
  rig.run(4);
  assert.equal(clock.armed(), 1, 'a 30 contou a pista dela');
  clock.open(31);
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: ramp(SR), sampleRate: SR, primeTargetFrames: 1024, arm: 31 } });
  // pista da 31 sem áudio nenhum ainda
  b.send({ type: 'add', lane: 3, gen: 1, options: { sampleRate: SR, totalFrames: SR, primeTargetFrames: 1024, arm: 31 } });
  const asked = rig.time;
  const deadline = asked + 0.05;
  clock.publish(31, 2, asked, deadline);
  rig.run(8);
  assert.notEqual(clock.realGen(), 31, 'antes do prazo, 1 de 2: espera');
  assert.equal(clock.armed(), 1, 'só A conta para a 31 (a confirmação da 30 ficou de fora)');
  rig.run(40);
  assert.equal(clock.realGen(), 31, 'no prazo a largada sai');
  const launched = [...of(a, 'launched'), ...of(b, 'launched')];
  assert.equal(launched.length, 1);
  assert.equal(launched[0].deadline, true);
  assert.equal(launched[0].armed, 1);
  assert.ok(clock.real() >= deadline, 'saiu no prazo, não antes');
  assert.ok(Math.abs(rig.timeOf(firstSound(a)) - clock.real()) < 1 / SR + 1e-9, 'A larga na hora decidida');
});

test('largada decidida no áudio: a mesma pista confirmando duas vezes conta uma; a mensagem de reserva não adianta a largada', () => {
  const rig = makeRig();
  const clock = makeClock48();
  const a = rig.track();
  a.send({ type: 'clock', buffer: clock.buffer });
  clock.open(41);
  const data = ramp(SR);
  a.send({ type: 'add', lane: 1, gen: 1, options: { left: data, sampleRate: SR, primeTargetFrames: 1024, arm: 41 } });
  a.send({ type: 'add', lane: 2, gen: 1, options: { sampleRate: SR, totalFrames: SR, primeTargetFrames: 1024, arm: 41 } });
  clock.publish(41, 2, rig.time, rig.time + 1.5);
  rig.run(3);
  // busca armada de novo na pista 1 (mesma largada): confirma outra vez
  a.send({ type: 'seek', lane: 1, offsetSamples: 10, arm: 41 });
  // reserva por mensagem com a hora pedida já vencida: o relógio decide, ela não larga nada
  a.send({ type: 'launch', arm: 41, at: rig.time - 0.1 });
  rig.run(6);
  assert.equal(clock.armed(), 1, 'a pista 1 conta uma vez só');
  assert.notEqual(clock.realGen(), 41, 'a pista 2 sem áudio ainda segura a largada');
  assert.equal(firstSound(a), -1, 'nada tocou antes da decisão');
  // o áudio da pista 2 chega: a largada sai
  a.send({ type: 'stream', lane: 2, left: data, total: SR, ranges: [[0, SR]] });
  rig.run(12);
  assert.equal(clock.realGen(), 41);
  assert.equal(of(a, 'launched')[0].armed, 2);
});

test('TrackPlayerPool: openLaunch zera a conta e launchWhenArmed grava esperadas, prazo e hora antes da geração', () => {
  const pool = new TrackPlayerPool({ createStereoPanner: () => ({ pan: { value: 0 }, connect: (d) => d, disconnect() {} }) });
  assert.equal(pool.decidesLaunch, true);
  const i32 = new Int32Array(pool.clock, 0, 12);
  const f64 = new Float64Array(pool.clock, 0, 6);
  Atomics.store(i32, 7, (9 << 16) | 5);
  pool.openLaunch(10);
  assert.equal(Atomics.load(i32, 7), 10 << 16);
  assert.equal(pool.launchWhenArmed(10, 3, 1.25, 2.75), true);
  assert.equal(Atomics.load(i32, 0), 10);
  assert.equal(Atomics.load(i32, 6), 3);
  assert.equal(f64[1], 1.25);
  assert.equal(f64[4], 2.75);
  const old = new TrackPlayerPool({}, false);
  assert.equal(old.decidesLaunch, false, 'sem memória compartilhada: larga por mensagem');
  assert.equal(old.launchWhenArmed(1, 1, 0, 1), false);
});
