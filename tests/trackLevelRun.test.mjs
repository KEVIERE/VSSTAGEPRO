// Medida de uma música do Controle de volume (src/lib/trackLevelRun.ts e o worker
// src/workers/trackLevel.worker.ts): a medida por janelas dá o mesmo que medir a soma inteira de
// uma vez; um clipe que não abre derruba a música; as leituras de cada janela vão em paralelo, só
// uma janela fica em voo no medidor e a análise para entre as janelas quando pedem.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { buildPlan, unitContext, windowRequests, INT16_SCALE } from '../src/lib/trackLevelCore.ts';
import {
  MeasureFailure, createMixMeter, isAbort, localMeterPort, runSongMeasure, transferList,
} from '../src/lib/trackLevelRun.ts';
import { StereoMeter } from '../src/lib/streamLoudness.ts';

const SR = 48000;
const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${got} (esperado ${want} ±${tol})`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tracks = [
  { id: 'track-violoes', volume: 0.8, pan: 0.2, children: ['violao-1', 'violao-2'] },
  { id: 'violao-1', parentId: 'track-violoes', volume: 0.8, pan: -0.5 },
  { id: 'violao-2', parentId: 'track-violoes', volume: 0.6, pan: 0.4 },
];
// "a": estéreo em float; "b": mono em 16 bits, com corte no início
const clips = [
  { id: 'a', trackId: 'violao-1', songId: 's1', startTime: 0.3, duration: 3.2, gain: 0.9 },
  { id: 'b', trackId: 'violao-2', songId: 's1', startTime: 1.7, duration: 2.6, trimStart: 0.25 },
];

function noise(n, seed, amp) {
  const out = new Float32Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = ((s / 4294967296) - 0.5) * 2 * amp;
  }
  return out;
}

const files = {
  a: [noise(Math.round(3.2 * SR), 11, 0.4), noise(Math.round(3.2 * SR), 12, 0.3)],
  b: [Int16Array.from(noise(Math.round(2.6 * SR), 13, 0.5), (v) => Math.round(v * 32767))],
};

/** Leitor como o do programa: devolve uma cópia do trecho pedido. */
const readFile = async (q) => files[q.clipId].map((ch) => ch.slice(q.srcFrame, q.srcFrame + q.frames));

/** Plano com janelas de 1 s: a música de teste passa por várias janelas e corta clipes no meio. */
const makePlan = () => buildPlan(unitContext(tracks, 'track-violoes', false), 's1', clips, SR, 1);

/** A soma inteira de uma vez, à mão (pan e ganho do plano), medida num StereoMeter só. */
function measureWhole(plan) {
  const L = new Float32Array(plan.totalFrames);
  const R = new Float32Array(plan.totalFrames);
  for (const c of plan.clips) {
    const data = files[c.id];
    const scale = data[0].BYTES_PER_ELEMENT === 2 ? INT16_SCALE : 1;
    const [ma, mb, mc, md] = c.m;
    for (let t = 0; t < c.frames; t++) {
      const x = data[0][c.srcFrame + t] * scale;
      const y = (data[1] ?? data[0])[c.srcFrame + t] * scale;
      L[c.at + t] += c.gain * (ma * x + mb * y);
      R[c.at + t] += c.gain * (mc * x + md * y);
    }
  }
  const m = new StereoMeter(SR);
  m.push(L, R, L.length);
  return m.result();
}

/** Medidor espião: anota o que acontece e mede de verdade. */
function spyPort(plan, delayMs = 0, log = []) {
  const inner = createMixMeter(plan);
  const spy = {
    windows: 0, ended: 0, aborted: 0, inFlight: 0, maxInFlight: 0, log,
    async window(w, parts) {
      spy.windows++;
      spy.inFlight++;
      spy.maxInFlight = Math.max(spy.maxInFlight, spy.inFlight);
      log.push(`medidor ${w} começa`);
      if (delayMs) await sleep(delayMs);
      inner.window(w, parts);
      log.push(`medidor ${w} acaba`);
      spy.inFlight--;
    },
    async end() { spy.ended++; return inner.result(); },
    abort() { spy.aborted++; },
  };
  return spy;
}

test('a medida por janelas é a mesma da soma inteira medida de uma vez', async () => {
  const plan = makePlan();
  assert.equal(plan.clips.length, 2);
  assert.ok(plan.windows >= 4, `várias janelas (${plan.windows})`);
  const cut = Array.from({ length: plan.windows }, (_, w) => windowRequests(plan, w)).flat().filter((q) => q.local > 0);
  assert.ok(cut.length >= 2, 'clipes cortados entre as janelas');
  let breaths = 0;
  const port = localMeterPort(plan, async () => { breaths++; });
  const got = await runSongMeasure({ plan, read: readFile, meter: port, shouldStop: () => false });
  const want = measureWhole(plan);
  assert.equal(breaths, plan.windows, 'uma pausa para a tela por janela');
  near(got.lufsS, want.lufsS, 1e-6, 'LUFS estéreo');
  near(got.lufsM, want.lufsM, 1e-6, 'LUFS mono');
  near(got.peakS, want.peakS, 1e-6 * want.peakS, 'pico estéreo');
  near(got.peakM, want.peakM, 1e-6 * want.peakM, 'pico mono');
  assert.equal(got.peakFrameS, want.peakFrameS, 'lugar do pico');
  near(got.activeSec, want.activeSec, 1e-9, 'tempo que passou no portão');
  assert.ok(Number.isFinite(got.lufsS) && got.lufsS > -40 && got.lufsS < 0, `medida com som (${got.lufsS})`);
  assert.equal(got.out, null, 'pasta inteira: a saída é a própria medida');
  assert.equal(got.rest, null);
});

test('modo "só esta": a filha é medida sozinha e a saída da pasta (filha + resto) tem o pico dela', async () => {
  const ctx = unitContext(tracks, 'violao-1', false);
  assert.deepEqual([...ctx.trackIds], ['violao-1']);
  assert.deepEqual([...ctx.restIds].sort(), ['track-violoes', 'violao-2']);
  const plan = buildPlan(ctx, 's1', clips, SR, 1);
  assert.deepEqual(plan.unitClipIds, ['a']);
  assert.deepEqual(plan.clips.map((c) => [c.id, c.bus]), [['a', 0], ['b', 1]]);
  assert.equal(plan.restCount, 1);
  // o trecho medido é o da filha (o resto entra só onde toca junto)
  assert.equal(plan.originFrame, Math.round(0.3 * SR));
  assert.equal(plan.totalFrames, Math.round(3.2 * SR));
  const got = await runSongMeasure({ plan, read: readFile, meter: localMeterPort(plan), shouldStop: () => false });
  // a filha sozinha: o mesmo da soma só dela
  const childOnly = measureWhole({ ...plan, clips: plan.clips.filter((c) => c.bus === 0) });
  near(got.lufsS, childOnly.lufsS, 1e-6, 'LUFS da filha');
  near(got.peakS, childOnly.peakS, 1e-6 * childOnly.peakS, 'pico da filha');
  // a saída da pasta e o resto, no trecho da filha
  const outAll = measureWhole(plan);
  const restOnly = measureWhole({ ...plan, clips: plan.clips.filter((c) => c.bus === 1) });
  near(got.out.peakS, outAll.peakS, 1e-6 * outAll.peakS, 'pico da saída da pasta');
  near(got.out.peakM, outAll.peakM, 1e-6 * outAll.peakM, 'pico mono da saída da pasta');
  near(got.rest.peakS, restOnly.peakS, 1e-6 * restOnly.peakS, 'pico do resto');
  near(got.rest.peakM, restOnly.peakM, 1e-6 * restOnly.peakM, 'pico mono do resto');
  assert.ok(got.out.peakS > got.peakS, 'a saída passa da filha sozinha');
  // o resto que não toca junto com a filha fica de fora
  const apart = clips.map((c) => (c.id === 'b' ? { ...c, startTime: 10 } : c));
  const alone = buildPlan(ctx, 's1', apart, SR, 1);
  assert.equal(alone.restCount, 0);
  assert.deepEqual(alone.clips.map((c) => c.id), ['a']);
});

test('um clipe que não abre derruba a música inteira', async () => {
  const plan = makePlan();
  const missing = async (q) => {
    if (q.clipId === 'b') throw new MeasureFailure('missing', 'b');
    return readFile(q);
  };
  const port = spyPort(plan);
  await assert.rejects(
    runSongMeasure({ plan, read: missing, meter: port, shouldStop: () => false }),
    (err) => err instanceof MeasureFailure && err.kind === 'missing' && err.clipId === 'b',
  );
  assert.equal(port.aborted, 1, 'o medidor descarta a sessão');
  assert.equal(port.ended, 0, 'nenhum resultado parcial');

  const empty = async (q) => (q.clipId === 'a' ? [] : readFile(q));
  const port2 = spyPort(plan);
  await assert.rejects(
    runSongMeasure({ plan, read: empty, meter: port2, shouldStop: () => false }),
    (err) => err instanceof MeasureFailure && err.kind === 'unreadable' && err.clipId === 'a',
  );
  assert.equal(port2.aborted, 1);
  assert.equal(port2.ended, 0);
});

test('lê os clipes da janela em paralelo e deixa só uma janela em voo no medidor', async () => {
  const plan = makePlan();
  const log = [];
  let active = 0;
  let maxActive = 0;
  const slowRead = async (q) => {
    active++;
    maxActive = Math.max(maxActive, active);
    log.push(`lê ${q.clipId}@${q.srcFrame}`);
    await sleep(3);
    active--;
    return readFile(q);
  };
  const port = spyPort(plan, 15, log);
  const got = await runSongMeasure({ plan, read: slowRead, meter: port, shouldStop: () => false });
  assert.equal(maxActive, 2, 'os dois clipes da mesma janela são lidos ao mesmo tempo');
  assert.equal(port.maxInFlight, 1, 'nunca duas janelas no medidor');
  assert.equal(port.windows, plan.windows);
  assert.equal(port.ended, 1);
  // enquanto o medidor calcula a janela 0, a janela 1 já está sendo lida
  const start0 = log.indexOf('medidor 0 começa');
  const end0 = log.indexOf('medidor 0 acaba');
  assert.ok(start0 >= 0 && end0 > start0);
  assert.ok(log.slice(start0, end0).some((e) => e.startsWith('lê ')), 'leitura da próxima janela durante a medida');
  const want = measureWhole(plan);
  near(got.lufsS, want.lufsS, 1e-6, 'mesma medida com leitura lenta');
});

test('para entre as janelas quando pedem (Play): AbortError e nada guardado', async () => {
  const plan = makePlan();
  const port = spyPort(plan);
  let stop = false;
  const read = async (q) => {
    if (port.windows >= 1) stop = true;
    return readFile(q);
  };
  await assert.rejects(runSongMeasure({ plan, read, meter: port, shouldStop: () => stop }), (err) => isAbort(err));
  assert.equal(port.windows, 1, 'a janela seguinte não foi medida');
  assert.equal(port.aborted, 1);
  assert.equal(port.ended, 0);

  let reads = 0;
  const port2 = spyPort(plan);
  await assert.rejects(
    runSongMeasure({ plan, read: async (q) => { reads++; return readFile(q); }, meter: port2, shouldStop: () => true }),
    (err) => isAbort(err),
  );
  assert.equal(reads, 0, 'parado antes de começar: nada é lido');
  assert.equal(port2.windows, 0);
});

test('transferList manda cada buffer uma vez só', () => {
  const mono = new Int16Array(10);
  const l = new Float32Array(10);
  const r = new Float32Array(10);
  const shared = new Float32Array(new SharedArrayBuffer(40));
  const parts = [
    { clip: 0, local: 0, offset: 0, frames: 10, data: [mono, mono] },
    { clip: 1, local: 0, offset: 0, frames: 10, data: [l, r] },
    { clip: 2, local: 0, offset: 0, frames: 10, data: [l.subarray(0, 5)] },
    { clip: 3, local: 0, offset: 0, frames: 10, data: [shared] },
  ];
  const list = transferList(parts);
  assert.equal(list.length, 3);
  assert.ok(list.includes(mono.buffer) && list.includes(l.buffer) && list.includes(r.buffer));
});

test('worker: begin, janelas com ack, resultado no fim; sessão perdida vira erro', async () => {
  let src = stripTypeScriptTypes(fs.readFileSync(new URL('../src/workers/trackLevel.worker.ts', import.meta.url), 'utf8'));
  src = src.replace(/import\s*\{([^}]*)\}\s*from\s*'@\/lib\/trackLevelRun';?/, 'const {$1} = __deps;');
  assert.ok(!/\bimport\b[^\n]*from/.test(src), 'sem imports sobrando');
  const out = [];
  // a resposta passa por cópia estruturada, como no postMessage de verdade
  const self = { postMessage: (m) => out.push(structuredClone(m)), onmessage: null };
  vm.runInNewContext(src, { self, __deps: { createMixMeter }, Map, String });
  const send = (data) => self.onmessage({ data });

  const plan = makePlan();
  send({ type: 'begin', id: 1, plan });
  for (let w = 0; w < plan.windows; w++) {
    const parts = await Promise.all(windowRequests(plan, w).map(async (q) => ({
      clip: q.clip, local: q.local, offset: q.offset, frames: q.frames, data: await readFile(q),
    })));
    send({ type: 'window', id: 1, w, parts });
    assert.deepEqual(out.at(-1), { type: 'ack', id: 1, w });
  }
  send({ type: 'end', id: 1 });
  const res = out.at(-1);
  assert.equal(res.type, 'result');
  near(res.result.lufsS, measureWhole(plan).lufsS, 1e-6, 'resultado do worker');

  send({ type: 'end', id: 1 });
  assert.deepEqual(out.at(-1), { type: 'error', id: 1, error: 'sessao' }, 'sessão encerrada');

  send({ type: 'begin', id: 2, plan });
  send({ type: 'window', id: 2, w: 1, parts: [] });
  assert.equal(out.at(-1).type, 'error');
  assert.match(out.at(-1).error, /fora de ordem/);
  send({ type: 'end', id: 2 });
  assert.deepEqual(out.at(-1), { type: 'error', id: 2, error: 'sessao' }, 'erro descarta a sessão');

  send({ type: 'begin', id: 3, plan });
  send({ type: 'abort', id: 3 });
  const before = out.length;
  send({ type: 'window', id: 3, w: 0, parts: [] });
  assert.equal(out.length, before + 1);
  assert.deepEqual(out.at(-1), { type: 'error', id: 3, error: 'sessao' }, 'abort descarta a sessão');
});
