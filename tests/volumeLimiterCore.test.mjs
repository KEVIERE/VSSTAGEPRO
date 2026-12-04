// Controle de volume com limitador (src/lib/volumeLimiterCore.ts): rastreio em fluxo igual ao do
// limitador da masterização, quanto cada bloco aguenta (pasta inteira e "só esta"), o ganho com o
// teto de 3 dB de redução e o "igualar mesmo assim", a envoltória guardada (ida e volta), o áudio em
// 24 bits e a prévia por música. O critério de pronto vem com sinais sintéticos: com um pico isolado,
// o pico real fica em até -1 dBTP e o loudness no alvo ± 0,2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AT_TARGET_DB, BlockPeakStream, BlockPowerStream, ColumnPeaks, ENV_MARGIN_DB, LIMIT_CAP_DB, applyEnvelope,
  blockAllowance, blockSizeFor, decodeEnvelope, encodeEnvelope, encodePcm24, envelopeFrom, envelopeGains,
  envelopeKeyOf, envelopeMaxDb, limitNotice, previewLimit, solveLimiter,
} from '../src/lib/volumeLimiterCore.ts';
import { applyBlockGains, kPowerBlocks, truePeakBlocks } from '../src/lib/masterDsp.ts';
import { StereoMeter } from '../src/lib/streamLoudness.ts';
import { makeRow } from '../src/lib/trackLevel.ts';

const db = (v) => Math.pow(10, v / 20);
const toDb = (g) => 20 * Math.log10(g);

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
}

/** Ruído com um pouco de grave (passa-baixas leve), amplitude `amp`. */
function noise(n, seed, amp) {
  const r = rng(seed);
  const out = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) { lp = 0.7 * lp + 0.3 * r(); out[i] = amp * (r() * 0.6 + lp * 1.6); }
  return out;
}

/** Medidor do programa (pico real 8x) num sinal mono lido em mono (L = R). */
function measureMono(x, sr) {
  const m = new StereoMeter(sr);
  m.push(x, x, x.length);
  const r = m.result();
  return { lufs: r.lufsM, peakDb: toDb(r.peakM) };
}

test('rastreio em fluxo: o mesmo pico 4x e a mesma potência K do limitador da masterização', () => {
  const sr = 44100;
  const n = 44100 * 2 + 37;
  const L = noise(n, 7, 0.3);
  const R = noise(n, 9, 0.25);
  for (let i = 0; i < n; i += 997) L[i] = 0.95; // pontas soltas
  for (const floor of [0.02, 0]) {
    const want = truePeakBlocks([L, R], 16, floor);
    const s = new BlockPeakStream(2, n, 16, floor);
    let p = 0;
    const sizes = [1, 5, 11, 4410, 3, 220500, 17];
    for (let k = 0; p < n; k++) {
      const m = Math.min(sizes[k % sizes.length], n - p);
      s.push([L.subarray(p, p + m), R.subarray(p, p + m)], m);
      p += m;
    }
    const got = s.close();
    assert.equal(got.length, want.length);
    for (let j = 0; j < want.length; j++) assert.equal(got[j], want[j], `bloco ${j} (floor ${floor})`);
  }
  const kw = kPowerBlocks([L, R], sr, 16);
  const ks = new BlockPowerStream(2, n, sr, 16);
  let p = 0;
  for (const m of [4410, 7, 16, 32, 1, 100000]) { const k = Math.min(m, n - p); ks.push([L.subarray(p, p + k), R.subarray(p, p + k)], k); p += k; }
  ks.push([L.subarray(p), R.subarray(p)], n - p);
  const kg = ks.close();
  assert.equal(kg.length, kw.length);
  for (let j = 0; j < kw.length; j++) assert.equal(kg[j], kw[j], `potência do bloco ${j}`);
});

test('bloco: 16 amostras até 10 min, 32 até 20 min, 64 acima', () => {
  assert.equal(blockSizeFor(48000 * 300, 48000), 16);
  assert.equal(blockSizeFor(48000 * 900, 48000), 32);
  assert.equal(blockSizeFor(48000 * 1500, 48000), 64);
});

test('quanto cada bloco aguenta: pasta inteira é C / pico; na filha, os três limites seguram a saída', () => {
  const C = db(-1.15);
  for (const p of [0.1, 0.5, 0.88, 1.2]) assert.ok(Math.abs(blockAllowance(p, 0, p, C) - C / p) < 1e-12, `pico ${p}`);
  assert.equal(blockAllowance(0.5, 0.2, 0, C), Infinity, 'filha em silêncio no bloco: livre');
  assert.equal(blockAllowance(0.9, C + 0.01, 0.3, C), Infinity, 'o resto sozinho passa: a filha não resolve');
  // qualquer multiplicador até X deixa a saída (por qualquer dos limites) no teto
  const r = rng(3);
  for (let k = 0; k < 2000; k++) {
    const c = Math.abs(r()) * 1.6 + 1e-3;
    const rest = Math.abs(r()) * 0.8;
    // y entre |c - r| e c + r (desigualdade triangular)
    const y = Math.abs(c - rest) + (Math.abs(r()) * 2) * Math.min(c, rest);
    const X = blockAllowance(y, rest, c, C);
    if (!Number.isFinite(X)) continue;
    for (let t = 0; t <= 20; t++) {
      const x = (X * t) / 20;
      const bound = Math.min(x * y + Math.abs(1 - x) * rest, y + Math.abs(x - 1) * c, x * c + rest);
      assert.ok(bound <= C + 1e-9, `x=${x} X=${X} y=${y} r=${rest} c=${c}: ${bound}`);
    }
  }
});

/** Um violão a uns -20 LUFS com um trecho bem mais alto (o pico isolado). */
function guitarWithPeak(sr, sec, peakAt, peakAmp) {
  const n = Math.round(sr * sec);
  const x = noise(n, 11, 0.12);
  const at = Math.round(peakAt * sr);
  for (let i = 0; i < Math.round(0.02 * sr); i++) x[at + i] = peakAmp * Math.sin((2 * Math.PI * 220 * i) / sr) * Math.exp(-i / (0.006 * sr));
  return x;
}

function solveMono(x, sr, target, opts = {}) {
  const block = 16;
  const ceilDb = -1 - ENV_MARGIN_DB;
  const peaks = truePeakBlocks([x], block, 0);
  const kpow = kPowerBlocks([x], sr, block);
  const allowance = new Float32Array(peaks.length);
  for (let j = 0; j < peaks.length; j++) allowance[j] = blockAllowance(peaks[j], 0, peaks[j], db(ceilDb));
  return solveLimiter({ allowance, kpow, sampleRate: sr, block, target, capDb: opts.capDb ?? LIMIT_CAP_DB, force: !!opts.force });
}

function render(x, s) {
  const y = Float32Array.from(x);
  if (s.gains) applyBlockGains([y], s.gains, db(s.gainDb), 16);
  else for (let i = 0; i < y.length; i++) y[i] *= db(s.gainDb);
  return y;
}

test('pico isolado: chega ao alvo ± 0,2 com o pico real em até -1 dBTP, limitando só o pico', () => {
  const sr = 48000;
  const x = guitarWithPeak(sr, 20, 12.5, 0.9);
  const before = measureMono(x, sr);
  // sobe até o pico ir a +1 dBTP: 2 dB acima do teto, dentro dos 3 dB de redução
  const target = before.lufs + (1 - before.peakDb);
  const s = solveMono(x, sr, target);
  assert.ok(s.gains, 'precisou do limitador');
  assert.equal(s.capped, false);
  assert.ok(s.maxDb > 1 && s.maxDb <= LIMIT_CAP_DB + 1e-6, `redução ${s.maxDb}`);
  const after = measureMono(render(x, s), sr);
  assert.ok(Math.abs(after.lufs - target) <= 0.2, `loudness ${after.lufs} (alvo ${target})`);
  assert.ok(after.peakDb <= -1 + 1e-6, `pico ${after.peakDb} dBTP`);
  // só o pico: longe dele a envoltória é 1
  let reduced = 0;
  for (let j = 0; j < s.gains.length; j++) if (s.gains[j] < 1) reduced++;
  assert.ok(reduced * 16 < 0.6 * sr, `redução em ${reduced} blocos`);
});

test('teto de 3 dB: fica abaixo do alvo só pelo que passou; "igualar mesmo assim" chega ao alvo', () => {
  const sr = 48000;
  const x = guitarWithPeak(sr, 20, 7.25, 0.95);
  const before = measureMono(x, sr);
  // o pico iria a +7 dBTP: uns 8 dB de redução
  const target = before.lufs + (7 - before.peakDb);
  const capped = solveMono(x, sr, target);
  assert.equal(capped.capped, true);
  assert.ok(Math.abs(capped.maxDb - LIMIT_CAP_DB) < 0.01, `redução ${capped.maxDb}`);
  assert.ok(capped.shortDb > 1, `abaixo ${capped.shortDb}`);
  const a = measureMono(render(x, capped), sr);
  assert.ok(a.peakDb <= -1 + 1e-6, `pico ${a.peakDb}`);
  assert.ok(Math.abs(a.lufs - (target - capped.shortDb)) <= 0.2, `fica onde disse: ${a.lufs} vs ${target - capped.shortDb}`);
  const forced = solveMono(x, sr, target, { force: true });
  assert.equal(forced.capped, false);
  assert.ok(forced.maxDb > 6, `redução ${forced.maxDb}`);
  const b = measureMono(render(x, forced), sr);
  assert.ok(Math.abs(b.lufs - target) <= 0.2, `loudness ${b.lufs}`);
  assert.ok(b.peakDb <= -1 + 1e-6, `pico ${b.peakDb}`);
});

test('descer e subir sem passar do teto: sem limitador, o ganho inteiro', () => {
  const sr = 48000;
  const x = noise(sr * 5, 4, 0.05);
  const before = measureMono(x, sr);
  const down = solveMono(x, sr, before.lufs - 4);
  assert.equal(down.gains, null);
  assert.ok(Math.abs(down.gainDb + 4) < 0.05);
  const up = solveMono(x, sr, before.lufs + 3);
  assert.equal(up.gains, null);
  assert.ok(Math.abs(up.gainDb - 3) < 0.05);
});

test('envoltória: ida e volta em bytes, chave pelo conteúdo e o mesmo ganho de applyBlockGains no clipe', () => {
  const sr = 48000;
  const x = guitarWithPeak(sr, 6, 2, 0.9);
  const s = solveMono(x, sr, measureMono(x, sr).lufs + 7, { force: true });
  const env = envelopeFrom(s.gains, 16, sr);
  assert.ok(env.runs.length >= 1);
  const bytes = encodeEnvelope(env);
  const back = decodeEnvelope(bytes);
  assert.deepEqual(Array.from(envelopeGains(back)), Array.from(s.gains));
  assert.equal(envelopeKeyOf(bytes), envelopeKeyOf(encodeEnvelope(back)));
  assert.ok(Math.abs(envelopeMaxDb(back) - s.maxDb) < 1e-3);
  assert.equal(decodeEnvelope(new ArrayBuffer(8)), null);
  // clipe que começa no quadro 1000 do plano e toca o arquivo a partir do quadro 500
  const at = 1000, src = 500, frames = x.length - 1000;
  const want = new Float32Array(x.length).fill(1);
  applyBlockGains([want], s.gains, 1, 16);
  const prod = new Float32Array(x.length + 500).fill(1);
  applyEnvelope(back, [sr, at, src, frames], sr, prod, 0, prod.length);
  for (let s2 = 0; s2 < prod.length; s2++) {
    const t = at + s2 - src;
    const inside = s2 >= src && s2 < src + frames;
    const g = inside ? want[t] : 1;
    assert.ok(Math.abs(prod[s2] - g) < 2e-5, `quadro ${s2}: ${prod[s2]} vs ${g}`);
  }
});

test('24 bits: Int16 × 1 sai igual (× 256); com ganho, arredonda e nunca passa do teto', () => {
  const ch = new Int16Array([0, 1, -1, 32767, -32768, 1000]);
  const { bytes, abs } = encodePcm24([ch], null, ch.length, 1);
  const u8 = new Uint8Array(bytes);
  const read = (i) => { const v = u8[i * 3] | (u8[i * 3 + 1] << 8) | (u8[i * 3 + 2] << 16); return v & 0x800000 ? v - 0x1000000 : v; };
  for (let i = 0; i < ch.length; i++) assert.equal(read(i), ch[i] * 256);
  assert.ok(Math.abs(abs[3] - 32767 / 32768) < 1e-6);
  const half = encodePcm24([ch], new Float32Array(ch.length).fill(0.5), ch.length, 1);
  const u = new Uint8Array(half.bytes);
  const v3 = u[9] | (u[10] << 8) | (u[11] << 16);
  assert.equal(v3, Math.round(32767 * 256 * 0.5));
  // estéreo intercalado a partir de um canal só: os dois lados iguais
  const st = new Uint8Array(encodePcm24([ch], null, 2, 2).bytes);
  assert.deepEqual(Array.from(st.subarray(0, 6)), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(st.subarray(6, 12)), [0, 1, 0, 0, 1, 0]);
});

test('picos da onda em fluxo: os mesmos de waveformPeaks no áudio inteiro', () => {
  const len = 10007, cols = 333;
  const abs = Float32Array.from(noise(len, 5, 1), Math.abs);
  const want = new Float32Array(cols);
  for (let i = 0; i < cols; i++) {
    const start = Math.floor((i / cols) * len);
    const end = Math.min(Math.ceil(((i + 1) / cols) * len), len);
    let m = 0;
    for (let j = start; j < end; j++) if (abs[j] > m) m = abs[j];
    want[i] = m;
  }
  const cp = new ColumnPeaks(cols, len);
  for (let p = 0; p < len; p += 1234) cp.push(abs.subarray(p, Math.min(len, p + 1234)), p, Math.min(1234, len - p));
  assert.deepEqual(Array.from(cp.peaks), Array.from(want));
});

/** Linha da janela a partir de LUFS e pico (dBTP) medidos em mono. */
function row(songId, lufs, peakDb, peakAt = 155) {
  const level = { lufsS: lufs, lufsM: lufs, peak: db(peakDb), peakM: db(peakDb), peakAt, peakAtM: peakAt, activeSec: 200, short: false, shiftDb: 0, out: null };
  return makeRow({ songId, level, format: 'mono', mode: 'lufs', included: true, boostRoomDb: 12, songSec: 240 });
}

test('prévia num projeto como o do dono: todas no alvo, menos as do teto de 3 dB, e nada passa de -1 dBTP', () => {
  const rows = [
    row('haverá sinais', -14.0, 0), row('arrasta pé', -13.5, 0), row('sala de reboco', -15.0, 0), row('baião', -14.5, 0),
    row('bloco evidências', -20.3, -2), row('balada', -18.8, -4.5), row('valsa', -16.2, -3.1), row('xote', -17.0, -1.2),
  ];
  const target = -16;
  const out = rows.map((r) => previewLimit(r, target, 'lufs'));
  for (const p of out) {
    assert.equal(p.skipped, false);
    assert.ok(p.finalPeakDb <= -1 + 1e-9 || p.gainDb <= 0, `${p.songId}: pico ${p.finalPeakDb}`);
    if (p.capped) {
      assert.ok(Math.abs(p.result + p.shortDb - target) < 1e-9, `${p.songId} abaixo pelo que passou`);
      assert.equal(p.limitDb, LIMIT_CAP_DB);
    } else {
      assert.ok(Math.abs(p.result - target) < 1e-9, `${p.songId} no alvo`);
    }
  }
  const by = Object.fromEntries(out.map((p) => [p.songId, p]));
  // as de pico em 0 dBTP descem: nunca limitam
  for (const s of ['haverá sinais', 'arrasta pé', 'sala de reboco', 'baião']) {
    assert.equal(by[s].needsLimit, false);
    assert.ok(by[s].gainDb < 0);
  }
  // BLOCO EVIDÊNCIAS (-20,3 LUFS, pico -2): subiria 4,3 dB, o pico iria a +2,3: 3,3 dB de redução
  assert.equal(by['bloco evidências'].needsLimit, true);
  assert.equal(by['bloco evidências'].capped, true);
  assert.ok(Math.abs(by['bloco evidências'].shortDb - 0.3) < 1e-9);
  // a balada sobe 2,8 dB com 1,3 dB de redução: chega
  assert.equal(by.balada.needsLimit, false, 'pico -4,5 + 2,8 = -1,7: sem limitador');
  assert.equal(by.xote.needsLimit, true);
  assert.ok(Math.abs(by.xote.limitDb - 0.8) < 1e-9);
  // "igualar mesmo assim" na que segurou: chega ao alvo
  const forced = previewLimit(rows[4], target, 'lufs', { force: true });
  assert.equal(forced.capped, false);
  assert.equal(forced.forced, true);
  assert.ok(Math.abs(forced.result - target) < 1e-9);
  // modo PICO nunca limita; já no alvo
  assert.equal(previewLimit(rows[4], -3, 'peak').needsLimit, false);
  assert.equal(previewLimit(row('x', -16.05, -6), target, 'lufs').atTarget, true);
  assert.equal(AT_TARGET_DB, 0.1);
});

test('aviso com o nome da trilha, a música e o trecho alto', () => {
  assert.equal(
    limitNotice({ trackName: 'Violões', songName: 'X', peakAt: 155, shortDb: 1.5, maxDb: 3, forced: false }),
    'Violões da música X: trecho bem mais alto em 2:35 (solo?). Ficou 1,5 dB abaixo do alvo para não amassar.',
  );
  assert.match(limitNotice({ trackName: 'Violões', songName: 'X', peakAt: 61, shortDb: 0, maxDb: 7.2, forced: true }), /7,2 dB de redução no trecho de 1:01/);
  assert.equal(limitNotice({ trackName: 'Violões', songName: 'X', peakAt: 61, shortDb: 0, maxDb: 2, forced: false }), null);
  for (const t of [limitNotice({ trackName: 'A', songName: 'B', peakAt: 1, shortDb: 2, maxDb: 3, forced: false })]) assert.doesNotMatch(t, /—/);
});
