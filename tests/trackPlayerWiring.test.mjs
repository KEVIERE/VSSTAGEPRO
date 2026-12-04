// Testes da ligação do reprodutor por faixa no motor (src/lib/trackPlayer.ts): a ClipHandle que
// imita o AudioWorkletNode de um clipe (pista e geração em toda mensagem, resposta só para a pista
// certa, aviso velho descartado, ping juntado por rodada, laneError como reprodutor que caiu) e o
// GainShim do clipe virando mensagem 'env'. O último teste liga uma ClipHandle ao processador
// 'track-player' de verdade, num contexto isolado como o tests/trackPlayer.test.mjs.
// Rodar com: node --experimental-strip-types --test tests/trackPlayerWiring.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ClipGainShim, ClipHandle, TrackPlayer, TrackPlayerPool } from '../src/lib/trackPlayer.ts';
import { openSharedStore, sharedStoreOf } from '../src/lib/sharedClipStore.ts';

/** Nó falso: guarda o que o motor manda e deixa responder como o processador. */
function fakeNode() {
  const sent = [];
  const node = {
    sent,
    port: {
      onmessage: null,
      postMessage(m, transfer) { sent.push({ m, transfer }); },
    },
    onprocessorerror: null,
    reply(data) { node.port.onmessage?.({ data }); },
  };
  return node;
}

const lastOf = (node) => node.sent[node.sent.length - 1].m;
const flush = () => new Promise((r) => queueMicrotask(r));

test('ClipHandle: add com pista e geração, e toda mensagem sai com {lane, gen} sem mudar o objeto de quem mandou', () => {
  const node = fakeNode();
  const player = new TrackPlayer(node);
  const h1 = player.addClip({ totalFrames: 100, sampleRate: 48000 });
  const h2 = player.addClip({ totalFrames: 200 });
  assert.ok(h1 instanceof ClipHandle);
  assert.notEqual(h1.lane, h2.lane, 'pistas diferentes');
  assert.deepEqual(node.sent[0].m, { type: 'add', lane: h1.lane, gen: h1.gen, options: { totalFrames: 100, sampleRate: 48000 } });
  const msg = { type: 'seek', offsetSamples: 5, startTime: 1.5 };
  const buf = new ArrayBuffer(8);
  h2.port.postMessage(msg, [buf]);
  const out = node.sent[node.sent.length - 1];
  assert.deepEqual(out.m, { type: 'seek', offsetSamples: 5, startTime: 1.5, lane: h2.lane, gen: h2.gen });
  assert.deepEqual(out.transfer, [buf], 'a lista de transferência passa junto');
  assert.equal(msg.lane, undefined, 'o objeto original não ganha campo');
  // mensagem sem tipo (só startTime), como o motor manda na largada
  h1.port.postMessage({ startTime: 2 });
  assert.deepEqual(lastOf(node), { startTime: 2, lane: h1.lane, gen: h1.gen });
});

test('ClipHandle: resposta vai só para a pista dela; geração velha, pista desconhecida e pista solta são ignoradas', () => {
  const node = fakeNode();
  const player = new TrackPlayer(node);
  const h1 = player.addClip({});
  const h2 = player.addClip({});
  const got1 = [];
  const got2 = [];
  h1.port.onmessage = (ev) => got1.push(ev.data);
  h2.port.onmessage = (ev) => got2.push(ev.data);
  node.reply({ type: 'ready', lane: h2.lane, gen: h2.gen });
  assert.equal(got1.length, 0);
  assert.equal(got2.length, 1);
  assert.equal(got2[0].type, 'ready');
  node.reply({ type: 'ended', lane: h1.lane, gen: h1.gen + 99 });
  node.reply({ type: 'ended', lane: 9999, gen: 1 });
  node.reply({ type: 'ended' });
  assert.equal(got1.length, 0, 'geração velha e pista desconhecida não chegam');
  // depois do 'stop' a pista some: aviso atrasado dela não chega e nada mais sai
  h1.port.postMessage({ type: 'stop' });
  assert.deepEqual(lastOf(node), { type: 'stop', lane: h1.lane, gen: h1.gen });
  assert.equal(h1.dead, true);
  const n = node.sent.length;
  node.reply({ type: 'underrun', lane: h1.lane, gen: h1.gen });
  h1.port.postMessage({ type: 'append', offset: 0 });
  h1.disconnect();
  assert.equal(got1.length, 0);
  assert.equal(node.sent.length, n, 'pista solta não manda mais nada');
  assert.equal(player.size, 1);
});

test('ClipHandle: estacionar só marca; disconnect() sem destino solta a pista', () => {
  const node = fakeNode();
  const player = new TrackPlayer(node);
  const h = player.addClip({});
  const gain = h.makeGain(() => 0);
  assert.equal(h.connect(gain), gain);
  assert.equal(h.connected, true);
  const n = node.sent.length;
  h.disconnect(gain);
  assert.equal(h.connected, false);
  assert.equal(node.sent.length, n, 'estacionar não manda mensagem');
  h.connect(gain);
  h.disconnect();
  assert.deepEqual(lastOf(node), { type: 'drop', lane: h.lane, gen: h.gen });
  assert.equal(h.dead, true);
});

test('ping: um por rodada para o nó; o pong vira um pong por pista só para quem perguntou', () => {
  const node = fakeNode();
  const player = new TrackPlayer(node);
  const hs = [player.addClip({}), player.addClip({}), player.addClip({})];
  const got = hs.map(() => []);
  hs.forEach((h, i) => { h.port.onmessage = (ev) => got[i].push(ev.data); });
  const before = node.sent.length;
  hs[0].port.postMessage({ type: 'ping', round: 7 });
  hs[1].port.postMessage({ type: 'ping', round: 7 });
  const pings = node.sent.slice(before).map((s) => s.m);
  assert.deepEqual(pings, [{ type: 'ping', round: 7 }], 'um ping só, sem pista');
  const lane = (h, extra) => ({ lane: h.lane, gen: h.gen, peak: 0.25, runs: 3, startIn: null, primed: true, drained: false, underrun: false, total: 10, filled: 5, ...extra });
  node.reply({ type: 'pong', round: 7, runs: 9, now: 1.5, lanes: [lane(hs[0]), lane(hs[1], { gen: hs[1].gen + 1 }), lane(hs[2])] });
  assert.equal(got[0].length, 1);
  assert.deepEqual(
    { type: got[0][0].type, round: got[0][0].round, peak: got[0][0].peak, runs: got[0][0].runs, now: got[0][0].now, filled: got[0][0].filled },
    { type: 'pong', round: 7, peak: 0.25, runs: 3, now: 1.5, filled: 5 },
  );
  assert.equal(got[1].length, 0, 'geração velha no pong não responde');
  assert.equal(got[2].length, 0, 'quem não perguntou não recebe');
  // rodada nova manda ping de novo
  hs[2].port.postMessage({ type: 'ping', round: 8 });
  assert.deepEqual(lastOf(node), { type: 'ping', round: 8 });
});

test('laneError: a pista cai com o tratamento de reprodutor que parou (onFail e onprocessorerror) e some', () => {
  const node = fakeNode();
  const player = new TrackPlayer(node);
  const failed = [];
  const h1 = player.addClip({}, (h) => failed.push(h));
  const h2 = player.addClip({}, (h) => failed.push(h));
  let diag = 0;
  h1.onprocessorerror = () => { diag++; };
  node.reply({ type: 'laneError', lane: h1.lane, gen: h1.gen + 1, message: 'velho' });
  assert.equal(failed.length, 0, 'laneError de geração velha não derruba a pista nova');
  node.reply({ type: 'laneError', lane: h1.lane, gen: h1.gen, message: 'boom' });
  assert.deepEqual(failed, [h1]);
  assert.equal(diag, 1);
  assert.equal(h1.dead, true);
  const n = node.sent.length;
  h1.port.postMessage({ type: 'seek' });
  assert.equal(node.sent.length, n);
  node.reply({ type: 'laneError', lane: h1.lane, gen: h1.gen, message: 'de novo' });
  assert.equal(failed.length, 1, 'avisa uma vez só');
  assert.equal(h2.dead, false);
});

test('o nó inteiro caiu: todas as pistas recebem o erro e o nó sai de uso', () => {
  const node = fakeNode();
  let gone = null;
  const player = new TrackPlayer(node, (p) => { gone = p; });
  const failed = [];
  const h1 = player.addClip({}, (h) => failed.push(h));
  const h2 = player.addClip({}, (h) => failed.push(h));
  node.onprocessorerror(new Error('x'));
  assert.equal(gone, player);
  assert.equal(player.dead, true);
  assert.deepEqual(failed.sort((a, b) => a.lane - b.lane), [h1, h2]);
});

test('GainShim do clipe: as chamadas de AudioParam viram uma mensagem env da pista, na ordem, antes da próxima mensagem', async () => {
  const node = fakeNode();
  const player = new TrackPlayer(node);
  const h = player.addClip({});
  let now = 1;
  const g = h.makeGain(() => now);
  assert.ok(g instanceof ClipGainShim);
  const n = node.sent.length;
  g.gain.value = 0.5;
  g.gain.setValueAtTime(0, 2);
  g.gain.linearRampToValueAtTime(1, 3);
  g.gain.cancelAndHoldAtTime(2.5);
  g.gain.setValueAtTime(0.2, 0.5); // no passado: sai puxado para "agora"
  assert.equal(node.sent.length, n, 'nada sai antes do fim da tarefa');
  await flush();
  const env = node.sent.slice(n).map((s) => s.m);
  assert.equal(env.length, 1, 'uma mensagem só');
  assert.deepEqual(env[0], {
    type: 'env', lane: h.lane, gen: h.gen, events: [
      { op: 'set', value: 0.5, time: 1 },
      { op: 'set', value: 0, time: 2 },
      { op: 'ramp', value: 1, time: 3, now: 1 },
      { op: 'hold', time: 2.5 },
      { op: 'set', value: 0.2, time: 1 },
    ],
  });
  // o envelope pendente sai antes de qualquer outra mensagem da pista
  now = 2;
  g.gain.cancelScheduledValues(now);
  h.port.postMessage({ startTime: 4 });
  const tail = node.sent.slice(n + 1).map((s) => s.m);
  assert.deepEqual(tail, [
    { type: 'env', lane: h.lane, gen: h.gen, events: [{ op: 'cancel', time: 2 }] },
    { startTime: 4, lane: h.lane, gen: h.gen },
  ]);
  await flush();
  assert.equal(node.sent.length, n + 3, 'a fila já foi esvaziada');
  // a leitura responde como o AudioParam (espelho do lado do app)
  assert.equal(typeof g.gain.value, 'number');
  // connect/disconnect do ganho não quebram (o motor chama num GainNode)
  assert.doesNotThrow(() => { g.connect({}); g.disconnect(); });
});

test('memória compartilhada com a porta virtual: o stream sai pela pista e o bloco fica guardado por ClipHandle', () => {
  const node = fakeNode();
  const player = new TrackPlayer(node);
  const h1 = player.addClip({});
  const h2 = player.addClip({});
  const store = openSharedStore(h1.port, 100, true);
  const m = lastOf(node);
  assert.equal(m.type, 'stream');
  assert.equal(m.lane, h1.lane);
  assert.equal(m.gen, h1.gen);
  assert.equal(m.shared.left, store.left, 'o bloco vai compartilhado, sem cópia');
  assert.equal(sharedStoreOf(h1.port), store);
  assert.equal(sharedStoreOf(h2.port), null, 'cada pista tem o seu');
});

// ---------- ClipHandle ligada ao processador de verdade ----------

const SR = 48000;
const Q = 128;

function realTrackNode() {
  const soundtouch = readFileSync(new URL('../src/lib/soundtouch.vendor.js', import.meta.url), 'utf8')
    .replace(/export\s*\{[^}]*\}\s*;?/g, '');
  const paramTimelineSource = readFileSync(new URL('../src/lib/paramTimeline.js', import.meta.url), 'utf8');
  const processorSource = readFileSync(new URL('../src/lib/clipPlayerProcessor.js', import.meta.url), 'utf8');
  const node = { port: { onmessage: null, postMessage: null }, onprocessorerror: null };
  const sandbox = { currentTime: 0, sampleRate: SR, Float32Array, Int16Array, Int32Array, Math, Number, Atomics, console };
  sandbox.AudioWorkletProcessor = class {
    constructor() {
      // o que o processador manda chega ao nó (como na thread principal)
      this.port = { onmessage: null, postMessage: (m) => node.port.onmessage?.({ data: m }) };
    }
  };
  sandbox.procs = {};
  sandbox.registerProcessor = (name, cls) => { sandbox.procs[name] = cls; };
  vm.createContext(sandbox);
  vm.runInContext(soundtouch + '\n' + paramTimelineSource + '\n' + processorSource, sandbox);
  const proc = new sandbox.procs['track-player']({ processorOptions: {} });
  node.port.postMessage = (m) => proc.port.onmessage({ data: m });
  const left = [];
  return {
    node, sandbox, left,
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

test('ClipHandle no track-player de verdade: o ganho do GainShim vale no som e o ping responde por pista', async () => {
  const rig = realTrackNode();
  const player = new TrackPlayer(rig.node);
  const data = new Int16Array(SR).fill(16384);
  const h = player.addClip({ left: data, right: data, totalFrames: SR, sampleRate: SR, primeTargetFrames: 1024 });
  const got = [];
  h.port.onmessage = (ev) => got.push(ev.data);
  const g = h.makeGain(() => rig.sandbox.currentTime);
  g.gain.value = 0.5;
  h.port.postMessage({ startTime: 0 });
  rig.run(40);
  const k = 30 * Q;
  assert.ok(Math.abs(rig.left[k] - 0.5 * (16384 / 32767)) < 1e-4, `ganho 0,5 aplicado (${rig.left[k]})`);
  assert.ok(got.some((d) => d.type === 'ready'), 'ready chegou pela pista');
  h.port.postMessage({ type: 'ping', round: 1 });
  const pong = got.find((d) => d.type === 'pong');
  assert.ok(pong, 'pong chegou');
  assert.equal(pong.round, 1);
  assert.ok(pong.runs > 0);
  assert.ok(pong.peak > 0);
  // fade de 12 ms do Stop pelo shim e depois o stop: a pista some do nó
  const now = rig.sandbox.currentTime;
  g.gain.cancelScheduledValues(now);
  g.gain.setValueAtTime(g.gain.value, now);
  g.gain.linearRampToValueAtTime(0, now + 0.012);
  await flush();
  rig.run(10);
  assert.equal(rig.left[rig.left.length - 1], 0, 'calou depois do fade');
  h.port.postMessage({ type: 'stop' });
  assert.equal(h.dead, true);
});

test('TrackPlayer.shutdown: manda shutdown ao nó, solta as pistas caladas, sem aviso de erro', () => {
  const node = fakeNode();
  const player = new TrackPlayer(node);
  const fails = [];
  const h1 = player.addClip({}, (h) => fails.push(h));
  const h2 = player.addClip({}, (h) => fails.push(h));
  player.shutdown();
  assert.deepEqual(lastOf(node), { type: 'shutdown' });
  assert.equal(player.dead, true);
  assert.equal(player.size, 0);
  assert.equal(h1.dead, true);
  assert.equal(h2.dead, true);
  assert.equal(fails.length, 0, 'o motor não recria nada');
  const n = node.sent.length;
  h1.port.postMessage({ type: 'stop' });
  assert.equal(node.sent.length, n, 'pista solta não manda mais nada');
  assert.equal(node.port.onmessage, null);
});

test('TrackPlayerPool: release e clear desligam o nó e tiram a entrada; releaseIdle só solta faixa sem pista e fora da lista', async () => {
  const made = [];
  const prev = globalThis.AudioWorkletNode;
  globalThis.AudioWorkletNode = function () {
    const n = fakeNode();
    n.disconnected = 0;
    n.connect = (d) => d;
    n.disconnect = () => { n.disconnected++; };
    made.push(n);
    return n;
  };
  try {
    const panner = () => ({ pan: { value: 0 }, connect: (d) => d, disconnect() { this.off = true; } });
    const ctx = { createStereoPanner: panner };
    const pool = new TrackPlayerPool(ctx);
    const dest = {};
    const a = pool.ensure('a', dest, false);
    const b = pool.ensure('b', dest, true);
    const c = pool.ensure('c', dest, false);
    assert.equal(pool.size, 3);
    const hb = b.player.addClip({});
    // a sem pista e fora da lista: sai; b tem pista: fica; c está na lista: fica
    pool.releaseIdle(new Set(['c']));
    assert.equal(pool.size, 2);
    assert.equal(a.player.dead, true);
    assert.deepEqual(lastOf(made[0]), { type: 'shutdown' });
    assert.ok(made[0].disconnected > 0, 'nó desligado');
    assert.equal(b.player.dead, false);
    // ensure depois do release cria nó novo
    const a2 = pool.ensure('a', dest, false);
    assert.notEqual(a2.player, a.player);
    // clear com atraso: a entrada sai na hora, o desligamento espera
    pool.clear(5);
    assert.equal(pool.size, 0);
    assert.equal(b.player.dead, false, 'ainda não desligou');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(b.player.dead, true);
    assert.equal(c.player.dead, true);
    assert.equal(hb.dead, true);
    assert.equal(b.panner.off, true, 'pan desligado');
  } finally {
    globalThis.AudioWorkletNode = prev;
  }
});

test('ParamShim: o espelho é podado a cada chamada e a leitura segue certa', () => {
  let now = 0.5;
  const node = fakeNode();
  const player = new TrackPlayer(node);
  const h = player.addClip({});
  const g = h.makeGain(() => now);
  for (let i = 0; i < 1000; i++) {
    now = 1 + i * 0.1;
    g.gain.cancelScheduledValues(now);
    g.gain.setValueAtTime(g.gain.value, now);
    g.gain.linearRampToValueAtTime((i % 2) ? 1 : 0.5, now + 0.05);
  }
  assert.ok(g.gain.mirror.size <= 4, `espelho curto (${g.gain.mirror.size})`);
  now += 0.025;
  // meio da última rampa (de 0,5 para 1): 0,75
  assert.ok(Math.abs(g.gain.value - 0.75) < 1e-9, `leitura no meio da rampa (${g.gain.value})`);
  now += 1;
  assert.equal(g.gain.value, 1);
});
