// Controle de volume: as correções do núcleo do limitador (src/lib/volumeLimiterCore.ts e
// volumeLimiterSession.ts), com sinais sintéticos.
// - a envoltória com milhares de trechos grava em tempo linear (antes voltava do começo a cada amostra);
// - a prévia não deixa passar de -1 dBTP "por um fio" e não transforma subida em descida;
// - o teto da redução decide igual na prévia e no aplicar (pela mesma medida do programa);
// - descer nunca limita;
// - modo "só esta" com o resto passando sozinho: a filha nunca é cortada abaixo do que estava;
// - os avisos sempre com o nome da trilha e da música, sem travessão.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEnvelope, blockAllowance, ENV_MARGIN_DB, envelopeFrom, envelopeGains, LIMIT_CAP_DB, limitNotice, previewLimit,
  quantizeGains, solveLimiter,
} from '../src/lib/volumeLimiterCore.ts';
import { kPowerBlocks, truePeakBlocks } from '../src/lib/masterDsp.ts';
import { makeRow } from '../src/lib/trackLevel.ts';
import { buildPlan, unitContext, windowRequests } from '../src/lib/trackLevelCore.ts';
import { LimiterSession } from '../src/lib/volumeLimiterSession.ts';

const SR = 48000;
const toDb = (g) => 20 * Math.log10(g);
const db = (v) => Math.pow(10, v / 20);

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
}

function noise(n, seed, amp) {
  const r = rng(seed);
  const out = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) { lp = 0.7 * lp + 0.3 * r(); out[i] = amp * (r() * 0.6 + lp * 1.6); }
  return out;
}

function row(songId, lufs, peakDb, peakAt = 155) {
  const level = { lufsS: lufs, lufsM: lufs, peak: db(peakDb), peakM: db(peakDb), peakAt, peakAtM: peakAt, activeSec: 200, short: false, shiftDb: 0, out: null };
  return makeRow({ songId, level, format: 'mono', mode: 'lufs', included: true, boostRoomDb: 12, songSec: 240 });
}

test('envoltória com 3000 trechos numa música de 5 min: grava em tempo linear e com o mesmo ganho', () => {
  const B = 16;
  const frames = 5 * 60 * SR;
  const nb = Math.ceil(frames / B);
  const gains = new Float32Array(nb + 1).fill(1);
  for (let k = 0; k < 3000; k++) {
    const at = Math.floor(((k + 0.5) * nb) / 3000);
    for (let i = 0; i < 4; i++) gains[at + i] = 0.5 + 0.1 * (i % 3);
  }
  const env = envelopeFrom(quantizeGains(gains), B, SR);
  assert.equal(env.runs.length, 3000);
  const prod = new Float32Array(frames).fill(1);
  const t0 = performance.now();
  assert.equal(applyEnvelope(env, [SR, 0, 0, frames], SR, prod, 0, frames), true);
  const ms = performance.now() - t0;
  assert.ok(ms < 2000, `levou ${ms.toFixed(0)} ms`);
  const g = envelopeGains(env);
  const last = g.length - 1;
  for (let s = 0; s < frames; s += 331) {
    const jf = s / B;
    const j = Math.floor(jf);
    const a = g[Math.min(j, last)];
    const b = g[Math.min(j + 1, last)];
    const want = a + (b - a) * (jf - j);
    assert.ok(Math.abs(prod[s] - want) < 1e-6, `amostra ${s}: ${prod[s]} (esperado ${want})`);
  }
});

test('prévia: passar de -1 dBTP por um fio sobe um pouco menos, sem limitador e sem passar do teto', () => {
  // -18,5 com pico -1,47: sobe 0,5 e o pico iria a -0,97 (0,03 dB acima do teto)
  const p = previewLimit(row('x', -18.5, -1.47), -18, 'lufs');
  assert.equal(p.needsLimit, false);
  assert.ok(Math.abs(p.finalPeakDb - -1) < 1e-9, `pico ${p.finalPeakDb}`);
  assert.ok(p.gainDb < 0.5 && p.gainDb > 0.45, `ganho ${p.gainDb}`);
  assert.ok(Math.abs(p.result - -18) <= 0.2, 'dentro da tolerância do alvo');
});

test('prévia: o original que já passa do teto mais do que o teto da redução fica como está (subir não vira descer)', () => {
  // sobe 2 dB, mas o pico já está em +3 dBTP: passaria 6 dB, 3 acima do teto de 3 dB
  const p = previewLimit(row('quente', -20, 3), -18, 'lufs');
  assert.equal(p.capped, true);
  assert.equal(p.needsLimit, false);
  assert.equal(p.gainDb, 0);
  assert.ok(Math.abs(p.shortDb - 2) < 1e-9);
  assert.equal(p.result, -20);
});

test('o teto da redução decide pela medida do programa (a mesma da prévia); descer nunca limita', () => {
  const sr = SR;
  const x = noise(sr * 12, 21, 0.1);
  for (let i = 0; i < Math.round(0.02 * sr); i++) x[6 * sr + i] = 0.8 * Math.sin((2 * Math.PI * 220 * i) / sr) * Math.exp(-i / (0.006 * sr));
  const block = 16;
  const peaks = truePeakBlocks([x], block, 0);
  const kpow = kPowerBlocks([x], sr, block);
  const allowance = new Float32Array(peaks.length);
  for (let j = 0; j < peaks.length; j++) allowance[j] = blockAllowance(peaks[j], 0, peaks[j], db(-1 - ENV_MARGIN_DB));
  const solve = (target, overDb, force = false) => solveLimiter({ allowance, kpow, sampleRate: sr, block, target, capDb: LIMIT_CAP_DB, force, overDb });
  const base = solve(-60, 0).lufsBefore;
  // descer: nem com o pico no teto
  const down = solve(base - 2, 1);
  assert.equal(down.gains, null);
  assert.ok(Math.abs(down.gainDb - -2) < 1e-9);
  // passou 3,5 do teto pela medida do programa: fica 0,5 abaixo do alvo, como a prévia diz
  const up = base + 6;
  const capped = solve(up, 3.5);
  assert.equal(capped.capped, true);
  assert.ok(Math.abs(capped.gainDb - 5.5) < 1e-9, `ganho ${capped.gainDb}`);
  assert.ok(capped.gains, 'limita os picos');
  // 2,9 pela medida: chega ao alvo (a conta dos blocos não muda a decisão)
  const ok = solve(up, 2.9);
  assert.equal(ok.capped, false);
  assert.ok(Math.abs(ok.lufsAfter - up) <= 0.01, `loudness ${ok.lufsAfter}`);
  // "IGUALAR MESMO ASSIM": sem o teto
  assert.equal(solve(up, 3.5, true).capped, false);
  // o original já passava 3,5 dB (6 + 3,5 no ganho inteiro... 9,5 - 6): nem dá para ficar onde estava subindo
  const blocked = solve(up, 9.5);
  assert.equal(blocked.capped, true);
  assert.equal(blocked.gains, null);
  assert.equal(blocked.gainDb, 0);
  assert.ok(Math.abs(blocked.shortDb - 6) < 1e-9);
});

test('modo "só esta" com o resto passando sozinho: a filha sobe, mas nunca é cortada abaixo de como estava', () => {
  const tracks = [
    { id: 'pasta', volume: 1, pan: 0, children: ['f1', 'f2'] },
    { id: 'f1', parentId: 'pasta', volume: 1, pan: 0 },
    { id: 'f2', parentId: 'pasta', volume: 1, pan: 0 },
  ];
  const clips = [
    { id: 'a', trackId: 'f1', songId: 's1', startTime: 0, duration: 6, gain: 1 },
    { id: 'b', trackId: 'f2', songId: 's1', startTime: 0, duration: 6, gain: 1 },
  ];
  const n = 6 * SR;
  const a = noise(n, 5, 0.05);
  const b = noise(n, 9, 0.05);
  // o resto (f2) passa de -1 dBTP sozinho em 3 s
  for (let i = 0; i < Math.round(0.03 * SR); i++) b[3 * SR + i] = 0.99 * Math.sin((2 * Math.PI * 300 * i) / SR);
  const int16 = (x) => Int16Array.from(x, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767))));
  const files = { a: [int16(a)], b: [int16(b)] };
  const ctx = unitContext(tracks, 'f1', false);
  const plan = buildPlan(ctx, 's1', clips, SR, 1);
  const s = new LimiterSession({ plan, format: 'mono', block: 16, floor: 0, others: plan.clips.map(() => []) });
  for (let w = 0; w < plan.windows; w++) {
    s.scan(w, windowRequests(plan, w).map((q) => ({
      clip: q.clip, local: q.local, offset: q.offset, frames: q.frames,
      data: files[q.clipId].map((ch) => ch.slice(q.srcFrame, q.srcFrame + q.frames)),
    })));
  }
  const before = s.scanEnd();
  const sol = s.solve({ target: before.lufsM + 6, capDb: 3, force: true, ceilingDb: -1 - ENV_MARGIN_DB });
  assert.ok(sol.restOverBlocks > 0);
  assert.ok(Math.abs(sol.restOverAt - 3) < 0.05, `onde o resto passa: ${sol.restOverAt}`);
  assert.ok(sol.envelope, 'limita a filha onde ela empurra a saída');
  // nos blocos em que o resto passa, a filha fica pelo menos como estava (ganho × envoltória ≥ 1)
  const g = envelopeGains(sol.envelope);
  const G = db(sol.gainDb);
  const from = Math.floor((3 * SR) / 16);
  const to = Math.ceil((3.03 * SR) / 16);
  for (let j = from; j < to; j++) assert.ok(G * g[j] >= 1 - 1e-3, `bloco ${j}: ${G * g[j]}`);
});

test('avisos: sempre com o nome da trilha e da música, sem travessão', () => {
  const base = { trackName: 'Violões', songName: 'X', peakAt: 155, maxDb: 0, forced: false };
  const blocked = limitNotice({ ...base, shortDb: 2, blocked: true });
  assert.match(blocked, /^Violões da música X: o original já passa de -1 dBTP no trecho de 2:35\. Ficou como estava, 2,0 dB abaixo do alvo/);
  const trim = limitNotice({ ...base, shortDb: 0.3, peakTrim: true });
  assert.match(trim, /^Violões da música X: ficou 0,3 dB abaixo do alvo para o pico não passar de -1 dBTP\.$/);
  const rest = limitNotice({ ...base, shortDb: 0, restOver: true, restAt: 61 });
  assert.equal(rest, 'Violões da música X: o resto da pasta sozinho já passa de -1 dBTP em 1:01; o limitador desta trilha não resolve isso.');
  const capped = limitNotice({ ...base, shortDb: 1.5, maxDb: 3 });
  assert.equal(capped, 'Violões da música X: trecho bem mais alto em 2:35 (solo?). Ficou 1,5 dB abaixo do alvo para não amassar.');
  for (const t of [blocked, trim, rest, capped]) assert.doesNotMatch(t, /—/);
  assert.equal(limitNotice({ ...base, shortDb: 0 }), null);
});
