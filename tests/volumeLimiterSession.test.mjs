// Uma música do Controle de volume com limitador (src/lib/volumeLimiterSession.ts), do jeito que o
// worker roda: rastreio janela por janela partindo do original, o ganho e a envoltória, a
// conferência com o medidor do programa e o arquivo novo de cada clipe em 24 bits. Critério de
// pronto com sinais sintéticos: a pasta (e a filha no modo "só esta") chega ao alvo ± 0,2 e a saída
// da pasta não passa de -1 dBTP, conferido também no áudio gravado.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPlan, unitContext, windowRequests } from '../src/lib/trackLevelCore.ts';
import { createMixMeter } from '../src/lib/trackLevelRun.ts';
import { LimiterSession, runSessionCall, scanFloorFor } from '../src/lib/volumeLimiterSession.ts';
import { ENV_MARGIN_DB, envelopeFrom } from '../src/lib/volumeLimiterCore.ts';

const SR = 48000;
const toDb = (g) => 20 * Math.log10(g);
const db = (v) => Math.pow(10, v / 20);

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
}

function guitar(sec, seed, amp, soloAt = -1, soloAmp = 0) {
  const n = Math.round(sec * SR);
  const r = rng(seed);
  const out = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) { lp = 0.7 * lp + 0.3 * r(); out[i] = amp * (r() * 0.6 + lp * 1.6); }
  if (soloAt >= 0) {
    const at = Math.round(soloAt * SR);
    for (let i = 0; i < Math.round(0.03 * SR); i++) out[at + i] = soloAmp * Math.sin((2 * Math.PI * 330 * i) / SR) * Math.exp(-i / (0.01 * SR));
  }
  return out;
}

const int16 = (x) => Int16Array.from(x, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767))));

const tracks = [
  { id: 'track-violoes', volume: 1, pan: 0, children: ['violao-1', 'violao-2'] },
  { id: 'violao-1', parentId: 'track-violoes', volume: 0.9, pan: -0.3 },
  { id: 'violao-2', parentId: 'track-violoes', volume: 0.8, pan: 0.4 },
];
// "a": estéreo, com um trecho bem mais alto (solo) em 3,2 s; "b": mono, com corte no começo
const clips = [
  { id: 'a', trackId: 'violao-1', songId: 's1', startTime: 0.5, duration: 8, gain: 1 },
  { id: 'b', trackId: 'violao-2', songId: 's1', startTime: 1.0, duration: 7.5, trimStart: 0.4, gain: 0.9 },
];
const files = {
  a: [int16(guitar(8, 3, 0.1, 3.2, 0.92)), int16(guitar(8, 4, 0.1, 3.2, 0.85))],
  b: [int16(guitar(7.5, 5, 0.09))],
};

/** As partes de uma janela, lidas dos arquivos como o leitor do programa (cópia do trecho, em 16 bits). */
const partsOf = (plan, w, src = files) => windowRequests(plan, w).map((q) => ({
  clip: q.clip, local: q.local, offset: q.offset, frames: q.frames,
  data: src[q.clipId].map((ch) => ch.slice(q.srcFrame, q.srcFrame + q.frames)),
}));

function run(plan, target, opts = {}) {
  const src = opts.src ?? files;
  const s = new LimiterSession({ plan, format: 'mono', block: 16, floor: opts.floor ?? 0, others: plan.clips.map(() => []) });
  for (let w = 0; w < plan.windows; w++) s.scan(w, partsOf(plan, w, src));
  const before = s.scanEnd();
  const sol = s.solve({ target, capDb: opts.capDb ?? 3, force: !!opts.force, ceilingDb: -1 - ENV_MARGIN_DB });
  s.checkBegin(sol.gainDb);
  for (let w = 0; w < plan.windows; w++) s.checkWindow(w, partsOf(plan, w, src));
  const after = s.checkEnd();
  return { s, before, sol, after };
}

/** O arquivo inteiro de um clipe pela sessão, em pedaços de 0,7 s, lido de volta em float. */
function renderClip(s, ci, id) {
  const src = files[id];
  const len = src[0].length;
  const channels = src.length;
  s.renderBegin(ci, len, 800, channels);
  const out = Array.from({ length: channels }, () => new Float32Array(len));
  const step = Math.round(0.7 * SR);
  for (let from = 0; from < len; from += step) {
    const n = Math.min(step, len - from);
    const bytes = s.renderChunk(ci, from, src.map((ch) => ch.slice(from, from + n)), n);
    const u8 = new Uint8Array(bytes);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < channels; c++) {
        const p = (i * channels + c) * 3;
        let v = u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16);
        if (v & 0x800000) v -= 0x1000000;
        out[c][from + i] = v / 8388608;
      }
    }
  }
  return { data: out, peaks: s.renderEnd(ci) };
}

test('pasta inteira: o "antes" é a medida da análise; o solo segura, a pasta chega ao alvo e nada passa de -1 dBTP', () => {
  const ctx = unitContext(tracks, 'track-violoes', false);
  const plan = buildPlan(ctx, 's1', clips, SR, 1);
  const meter = createMixMeter(plan);
  for (let w = 0; w < plan.windows; w++) meter.window(w, partsOf(plan, w));
  const want = meter.result();
  // sobe até o pico da saída (mono) ir a +1,5 dBTP: 2,5 dB acima do teto
  const target = want.lufsM + (1.5 - toDb(want.peakM));
  const { s, before, sol, after } = run(plan, target);
  assert.deepEqual(before, want, 'o antes é a medida de sempre');
  assert.ok(sol.envelope, 'precisou do limitador');
  assert.equal(sol.capped, false);
  assert.ok(sol.maxDb > 2 && sol.maxDb <= 3, `redução ${sol.maxDb}`);
  assert.ok(Math.abs(after.lufsM - target) <= 0.2, `loudness ${after.lufsM} (alvo ${target})`);
  assert.ok(toDb(after.peakM) <= -1 + 1e-6, `pico ${toDb(after.peakM)}`);
  // o que vai para o disco: cada clipe inteiro × a envoltória, somado de novo com o ganho novo
  const a = renderClip(s, 0, 'a');
  const b = renderClip(s, 1, 'b');
  assert.equal(a.peaks.length, 800);
  const k = db(sol.gainDb);
  const planG = { ...plan, clips: plan.clips.map((c) => ({ ...c, gain: c.gain * k })) };
  const m2 = createMixMeter(planG);
  for (let w = 0; w < plan.windows; w++) m2.window(w, partsOf(planG, w, { a: a.data, b: b.data }));
  const got = m2.result();
  assert.ok(Math.abs(got.lufsM - target) <= 0.2, `no arquivo: loudness ${got.lufsM}`);
  assert.ok(toDb(got.peakM) <= -1 + 1e-3, `no arquivo: pico ${toDb(got.peakM)}`);
  // o trecho cortado do começo de "b" (não toca) sai igual ao original
  for (let i = 0; i < Math.round(0.4 * SR); i++) assert.equal(b.data[0][i] * 32768, files.b[0][i]);
  // longe do solo, o áudio também é o original
  const t = Math.round(6.5 * SR);
  assert.equal(a.data[0][t] * 32768, files.a[0][t]);
});

test('teto de 3 dB e "igualar mesmo assim" pela sessão', () => {
  const plan = buildPlan(unitContext(tracks, 'track-violoes', false), 's1', clips, SR, 1);
  const probe = run(plan, -60);
  const target = probe.before.lufsM + (6 - toDb(probe.before.peakM));
  const capped = run(plan, target);
  assert.equal(capped.sol.capped, true);
  assert.ok(Math.abs(capped.sol.maxDb - 3) < 0.01);
  assert.ok(Math.abs(capped.after.lufsM - (target - capped.sol.shortDb)) <= 0.2);
  assert.ok(toDb(capped.after.peakM) <= -1 + 1e-6);
  const forced = run(plan, target, { force: true });
  assert.equal(forced.sol.capped, false);
  assert.ok(forced.sol.maxDb > 6);
  assert.ok(Math.abs(forced.after.lufsM - target) <= 0.2, `loudness ${forced.after.lufsM}`);
  assert.ok(toDb(forced.after.peakM) <= -1 + 1e-6, `pico ${toDb(forced.after.peakM)}`);
});

test('modo "só esta": a filha chega ao alvo e a saída da pasta (filha + resto) não passa de -1 dBTP', () => {
  const ctx = unitContext(tracks, 'violao-1', false);
  const plan = buildPlan(ctx, 's1', clips, SR, 1);
  assert.equal(plan.restCount, 1);
  // solo mais baixo: o original fica abaixo do teto e só a subida passaria
  const src = { a: [int16(guitar(8, 3, 0.1, 3.2, 0.45)), int16(guitar(8, 4, 0.1, 3.2, 0.42))], b: files.b };
  const probe = run(plan, -60, { src });
  assert.ok(probe.before.out, 'mede a saída da pasta');
  assert.ok(toDb(probe.before.out.peakM) < -3);
  const target = probe.before.lufsM + (1 - toDb(probe.before.out.peakM));
  const { sol, after } = run(plan, target, { src });
  assert.ok(sol.envelope);
  assert.equal(sol.capped, false, `redução ${sol.maxDb}`);
  assert.equal(sol.restOverBlocks, 0);
  assert.ok(Math.abs(after.lufsM - target) <= 0.2, `loudness da filha ${after.lufsM} (alvo ${target})`);
  assert.ok(toDb(after.out.peakM) <= -1 + 1e-6, `pico da saída ${toDb(after.out.peakM)}`);
});

test('outra unidade já limitou: a envoltória dela entra no que é lido do original e no arquivo novo', () => {
  const plan = buildPlan(unitContext(tracks, 'track-violoes', false), 's1', clips, SR, 1);
  // uma envoltória "de outra unidade": -6 dB no segundo 2 da música
  const nb = Math.ceil(plan.totalFrames / 16);
  const g = new Float32Array(nb + 1).fill(1);
  for (let j = Math.floor((2 * SR) / 16); j < Math.floor((3 * SR) / 16); j++) g[j] = 0.5;
  const other = envelopeFrom(g, 16, SR);
  const c0 = plan.clips[0];
  const others = plan.clips.map((c) => (c.id === 'a' ? [{ env: other, map: [SR, c0.at, c0.srcFrame, c0.frames] }] : []));
  const s = new LimiterSession({ plan, format: 'mono', block: 16, floor: 0, others });
  for (let w = 0; w < plan.windows; w++) s.scan(w, partsOf(plan, w));
  s.scanEnd();
  s.solve({ target: -80, capDb: 3, force: false, ceilingDb: -1.15 });
  const a = renderClip(s, 0, 'a');
  // descer não limita: o arquivo novo é o original × a envoltória da outra unidade
  const inside = c0.srcFrame + Math.round(2.5 * SR) - c0.at;
  assert.ok(Math.abs(a.data[0][inside] - (files.a[0][inside] / 32768) * 0.5) < 1e-6);
  const outside = c0.srcFrame + Math.round(5 * SR) - c0.at;
  assert.equal(a.data[0][outside] * 32768, files.a[0][outside]);
});

test('pedidos pela porta do worker e o piso do rastreio', () => {
  const plan = buildPlan(unitContext(tracks, 'track-violoes', false), 's1', clips, SR, 1);
  const s = new LimiterSession({ plan, format: 'stereo', block: 16, floor: 0, others: plan.clips.map(() => []) });
  for (let w = 0; w < plan.windows; w++) assert.equal(runSessionCall(s, { method: 'scan', args: [w, partsOf(plan, w)] }).value, true);
  const before = runSessionCall(s, { method: 'scanEnd', args: [] }).value;
  assert.ok(Number.isFinite(before.lufsS));
  assert.throws(() => s.scan(0, []), /fechado/);
  assert.equal(scanFloorFor(null, -1.15), 0);
  assert.ok(scanFloorFor(6, -1.15) < 0.02 && scanFloorFor(6, -1.15) > 0);
  assert.equal(scanFloorFor(-30, -1.15), 0.02);
});
