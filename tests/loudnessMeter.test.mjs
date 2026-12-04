// Medidor do Controle de volume (src/lib/streamLoudness.ts): loudness integrado ITU-R BS.1770-4
// com os portões da norma e pico real por sobreamostragem 8x, medido em L/R (saída estéreo) e na
// soma mono 0,5·(L+R) (saída mono da placa). Sinais sintéticos conhecidos:
//  - casos 1 a 5 da EBU Tech 3341 (estéreo, 48 kHz), ±0,1 LU;
//  - seno de 1 kHz a -20 dBFS: -23,0 LUFS num canal só (mono), como manda a norma;
//  - mono x estéreo: mesma medida em estéreo, 3,01 LU de diferença numa saída mono;
//  - pico real contra uma referência fina (512 taps, 32 fases), a 44,1 e 48 kHz;
//  - o rastreio 4x manda ao passo fino só uma fração das posições e dá o mesmo pico;
//  - pedaços de qualquer tamanho dão o mesmo número; trecho curto; silêncio ignorado pelo portão.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  StereoMeter, PeakMeter, ABSOLUTE_GATE_LUFS, TP_OVERSAMPLE, TP_TAPS_PER_PHASE, TP_KAISER_BETA, TP_REFINE,
  TP_SCAN_OVERSAMPLE, TP_SCAN_TAPS, TP_SCAN_MARGIN_DB,
} from '../src/lib/streamLoudness.ts';
import { integratedLoudness, makeTpKernel } from '../src/lib/loudness.ts';

const db = (g) => 20 * Math.log10(g);
const lin = (d) => 10 ** (d / 20);

/** Gerador determinístico (o mesmo número em qualquer máquina). */
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
}

/** Seno de 1 kHz com nível por trechos [[dBFS, segundos], ...], fase contínua, em pedaços. */
function* sineSegments(sr, segments, chunk = 48000, freq = 1000) {
  let i = 0;
  for (const [dbfs, sec] of segments) {
    const a = lin(dbfs);
    let left = Math.round(sec * sr);
    while (left > 0) {
      const n = Math.min(chunk, left);
      const x = new Float32Array(n);
      for (let k = 0; k < n; k++) x[k] = a * Math.sin((2 * Math.PI * freq * (i + k)) / sr);
      i += n;
      left -= n;
      yield x;
    }
  }
}

function sine(sr, dbfs, sec, freq = 1000) {
  const out = new Float32Array(Math.round(sec * sr));
  let at = 0;
  for (const x of sineSegments(sr, [[dbfs, sec]], 1 << 16, freq)) { out.set(x, at); at += x.length; }
  return out;
}

function lowpass(x, sr, fc) {
  const K = Math.tan((Math.PI * fc) / sr), Q = Math.SQRT1_2, a0 = 1 + K / Q + K * K;
  const b0 = (K * K) / a0, b1 = 2 * b0, b2 = b0, a1 = (2 * (K * K - 1)) / a0, a2 = (1 - K / Q + K * K) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

/** Ruído com o nível RMS pedido (dBFS), filtrado em 8 kHz para parecer instrumento. */
function noise(sr, dbfsRms, sec, seed) {
  const r = rng(seed);
  const x = lowpass(Float32Array.from({ length: Math.round(sec * sr) }, r), sr, 8000);
  let p = 0;
  for (const v of x) p += v * v;
  const k = lin(dbfsRms) / Math.sqrt(p / x.length);
  for (let i = 0; i < x.length; i++) x[i] *= k;
  return x;
}

/** Mede L e R entregues em pedaços com os tamanhos da lista (repetida). */
function measure(sr, L, R, { sizes = [sr], truePeak = true } = {}) {
  const m = new StereoMeter(sr, { truePeak });
  let at = 0;
  let k = 0;
  while (at < L.length) {
    const n = Math.min(sizes[k++ % sizes.length], L.length - at);
    m.push(L.subarray(at, at + n), R.subarray(at, at + n), n);
    at += n;
  }
  return m.result();
}

const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${got} (esperado ${want} ±${tol})`);

test('EBU Tech 3341, casos 1 a 5 (estéreo, 48 kHz, 1 kHz): integrado a ±0,1 LU', () => {
  const sr = 48000;
  const cases = [
    ['caso 1', [[-23, 20]], -23],
    ['caso 2', [[-33, 20]], -33],
    ['caso 3', [[-36, 10], [-23, 60], [-36, 10]], -23],
    ['caso 4', [[-72, 10], [-36, 10], [-23, 60], [-36, 10], [-72, 10]], -23],
    ['caso 5', [[-26, 20], [-20, 20.1], [-26, 20]], -23],
  ];
  for (const [name, segs, want] of cases) {
    // loudness longo: o pico real não entra na conferência (fica no teste dele, abaixo)
    const m = new StereoMeter(sr, { truePeak: false });
    for (const x of sineSegments(sr, segs)) m.push(x, x, x.length);
    const r = m.result();
    near(r.lufsS, want, 0.1, name);
    assert.equal(r.short, false);
  }
});

test('seno de 1 kHz a -20 dBFS: -23,0 LUFS em mono pela norma; os dois lados a -20 dBFS somam -20,0 LUFS', () => {
  const sr = 48000;
  const x = sine(sr, -20, 5);
  const r = measure(sr, x, x);
  // saída mono da placa: 0,5·(L+R) com L = R é o próprio seno, um canal só
  near(r.lufsM, -23.0, 0.1, 'saída mono');
  // a mesma conta pelo medidor da música inteira (canal único)
  near(integratedLoudness([x], sr), -23.0, 0.1, 'canal único (medidor do IGUALAR)');
  // estéreo: a norma soma a energia dos dois canais (+3,01 dB)
  near(r.lufsS, -20.0, 0.1, 'estéreo com L e R a -20 dBFS');
  // pico real de um seno de 1 kHz: o próprio pico, -20 dBTP
  near(db(r.peakS), -20, 0.02, 'pico real estéreo');
  near(db(r.peakM), -20, 0.02, 'pico real mono');
  near(r.activeSec, 5, 0.31, 'tempo que passou pelos portões');
});

test('mono x estéreo: a mesma medida em estéreo; numa saída mono o estéreo aberto fica 3,01 LU abaixo', () => {
  const sr = 48000;
  const left = noise(sr, -20, 10, 11);
  const right = noise(sr, -20, 10, 77);
  const mono = measure(sr, left, left);
  const wide = measure(sr, left, right);
  // em estéreo a energia é a mesma: 0,00 LU de diferença
  near(mono.lufsS - wide.lufsS, 0, 0.05, 'estéreo');
  // na soma mono os lados descorrelacionados somam em potência: -3,01 dB
  near(mono.lufsM - wide.lufsM, 3.01, 0.05, 'saída mono');
  // contrafase: some na saída mono, continua em estéreo
  const inv = Float32Array.from(left, (v) => -v);
  const anti = measure(sr, left, inv);
  near(anti.lufsS, mono.lufsS, 0.01, 'contrafase em estéreo');
  assert.equal(anti.lufsM, -Infinity);
  assert.equal(anti.peakM, 0);
  assert.equal(anti.peakFrameM, -1);
});

// Referência fina para o pico real: sinc com janela de Kaiser de 512 taps e 32 fases, com o mesmo
// silêncio antes e depois do sinal que o medidor considera.
const REF_TAPS = 512;
const REF_PHASES = 32;
const REF_KERNEL = makeTpKernel(REF_TAPS, REF_PHASES, 12);
function refPeak(sig) {
  const x = new Float64Array(sig.length + 2 * REF_TAPS);
  x.set(sig, REF_TAPS);
  let peak = 0;
  for (const v of sig) peak = Math.max(peak, Math.abs(v));
  const th = peak * 0.3;
  for (let i = REF_TAPS / 2 - 1; i <= x.length - REF_TAPS / 2 - 1; i++) {
    if (Math.abs(x[i]) < th && Math.abs(x[i + 1]) < th) continue;
    const base = i - REF_TAPS / 2 + 1;
    for (let p = 1; p < REF_PHASES; p++) {
      const h = REF_KERNEL[p];
      let acc = 0;
      for (let t = 0; t < REF_TAPS; t++) acc += x[base + t] * h[t];
      if (Math.abs(acc) > peak) peak = Math.abs(acc);
    }
  }
  return peak;
}

test('pico real 8x (64 taps por fase, Kaiser 10, refino em 1/64) fica a 0,1 dB da referência fina a 44,1 e 48 kHz', () => {
  assert.equal(TP_OVERSAMPLE, 8);
  assert.equal(TP_TAPS_PER_PHASE, 64);
  assert.equal(TP_KAISER_BETA, 10);
  assert.equal(TP_REFINE, 8);
  for (const sr of [44100, 48000]) {
    const r = rng(sr);
    const len = Math.round(sr / 5);
    const sigs = [];
    for (let t = 0; t < 3; t++) {
      sigs.push(['ruído até 20 kHz', lowpass(Float32Array.from({ length: len }, r), sr, 20000)]);
      const n = Float32Array.from({ length: len }, r);
      const lp = lowpass(n, sr, 6000);
      sigs.push(['prato 6 a 20 kHz', lowpass(Float32Array.from(n, (v, i) => v - lp[i]), sr, 20000)]);
      const c = new Float32Array(len);
      for (let i = 500 + t * 131; i < len; i += 997) c[i] = r() > 0 ? 1 : -1;
      sigs.push(['estalos até 18 kHz', lowpass(lowpass(c, sr, 18000), sr, 18000)]);
    }
    let worstUnder = 0;
    let worstOver = 0;
    for (const [name, x] of sigs) {
      const zero = new Float32Array(x.length);
      const got = measure(sr, x, zero, { sizes: [4410, 77, 30000] });
      const ref = refPeak(x);
      const d = db(ref) - db(got.peakS);
      worstUnder = Math.max(worstUnder, d);
      worstOver = Math.max(worstOver, -d);
      assert.ok(d <= 0.1, `${sr} Hz ${name}: ${db(got.peakS).toFixed(3)} dBTP contra ${db(ref).toFixed(3)} da referência`);
      assert.ok(-d <= 0.1, `${sr} Hz ${name}: passou da referência em ${(-d).toFixed(3)} dB`);
      // a soma mono com R em silêncio é metade de L: 6,02 dB abaixo
      near(db(got.peakS) - db(got.peakM), 20 * Math.log10(2), 1e-6, `${sr} Hz ${name}: pico mono`);
    }
    // a 48 kHz a margem até a meia taxa é maior: o erro fica bem menor
    if (sr === 48000) assert.ok(worstUnder <= 0.05 && worstOver <= 0.05, `48 kHz: ${worstUnder} / ${worstOver}`);
  }
});

// Passo fino em todas as posições (sem o rastreio 4x): 64 fases de 1/64 de amostra, 64 taps.
const FULL_KERNEL = makeTpKernel(TP_TAPS_PER_PHASE, TP_OVERSAMPLE * TP_REFINE, TP_KAISER_BETA);
function fineEverywhere(sig) {
  const T = TP_TAPS_PER_PHASE;
  const x = new Float64Array(sig.length + 2 * T);
  x.set(sig, T);
  let peak = 0;
  for (const v of sig) peak = Math.max(peak, Math.abs(v));
  const th = peak * 0.5;
  for (let i = T / 2 - 1; i <= x.length - T / 2 - 1; i++) {
    if (Math.abs(x[i]) < th && Math.abs(x[i + 1]) < th) continue;
    const base = i - T / 2 + 1;
    for (let p = 1; p < TP_OVERSAMPLE * TP_REFINE; p++) {
      const h = FULL_KERNEL[p];
      let acc = 0;
      for (let t = 0; t < T; t++) acc += x[base + t] * h[t];
      if (Math.abs(acc) > peak) peak = Math.abs(acc);
    }
  }
  return peak;
}

test('rastreio 4x: o passo fino vai só aos candidatos, com o mesmo pico do passo fino em toda parte', () => {
  assert.equal(TP_SCAN_OVERSAMPLE, 4);
  assert.equal(TP_SCAN_TAPS, 32);
  assert.equal(TP_SCAN_MARGIN_DB, 1.7);
  for (const sr of [44100, 48000]) {
    // sinal denso (mix comprimido, crista perto de 6 dB) e um com conteúdo até 20 kHz
    const r = rng(sr + 1);
    const dense = lowpass(Float32Array.from({ length: sr }, r), sr, 9000);
    let p = 0;
    for (const v of dense) p += v * v;
    const k = 3 / Math.sqrt(p / dense.length);
    for (let i = 0; i < dense.length; i++) dense[i] = 0.7 * Math.tanh(dense[i] * k);
    const bright = lowpass(Float32Array.from({ length: sr / 2 }, r), sr, 20000);
    for (const [name, x] of [['denso', dense], ['até 20 kHz', bright]]) {
      const zero = new Float32Array(x.length);
      const m = new StereoMeter(sr);
      let at = 0;
      for (const n of [3000, 17, 44100, 999]) {
        if (at >= x.length) break;
        const len = Math.min(n, x.length - at);
        m.push(x.subarray(at, at + len), zero.subarray(at, at + len), len);
        at += len;
      }
      if (at < x.length) m.push(x.subarray(at), zero.subarray(at), x.length - at);
      const work = m.work();
      const got = m.result();
      const full = fineEverywhere(x);
      near(db(got.peakS), db(full), 0.005, `${sr} Hz ${name}: rastreio x passo fino em toda parte`);
      assert.ok(work.scanned > 0, `${sr} Hz ${name}: rastreou`);
      if (name === 'denso') {
        // num sinal denso quase toda posição passa do limiar de 50%: o passo fino fica numa fração
        assert.ok(work.refined < work.scanned * 0.25, `${sr} Hz ${name}: ${work.refined} de ${work.scanned}`);
      }
    }
  }
});

test('PeakMeter mede o mesmo pico real do StereoMeter (saída da pasta e resto, sem loudness)', () => {
  const sr = 48000;
  const L = noise(sr, -16, 3, 11);
  const R = noise(sr, -19, 3, 12);
  const full = measure(sr, L, R, { sizes: [7000, 333] });
  const pm = new PeakMeter();
  let at = 0;
  for (const n of [1, 4096, 48000, 77]) {
    const len = Math.min(n, L.length - at);
    pm.push(L.subarray(at, at + len), R.subarray(at, at + len), len);
    at += len;
  }
  pm.push(L.subarray(at), R.subarray(at), L.length - at);
  pm.silence(sr);
  const got = pm.result();
  near(db(got.peakS), db(full.peakS), 1e-6, 'pico estéreo');
  near(db(got.peakM), db(full.peakM), 1e-6, 'pico mono');
  assert.deepEqual(new PeakMeter().result(), { peakS: 0, peakM: 0 });
});

test('pedaços irregulares e silêncio em bloco dão o mesmo resultado de um pedaço só', () => {
  const sr = 48000;
  const L = noise(sr, -18, 12, 7);
  const R = noise(sr, -21, 12, 99);
  const one = measure(sr, L, R, { sizes: [L.length] });
  for (const sizes of [[4800], [1000, 7, 33333, 480, 12, 9001]]) {
    const r = measure(sr, L, R, { sizes });
    near(r.lufsS, one.lufsS, 1e-9, `${sizes} estéreo`);
    near(r.lufsM, one.lufsM, 1e-9, `${sizes} mono`);
    near(db(r.peakS), db(one.peakS), 1e-6, `${sizes} pico`);
    near(db(r.peakM), db(one.peakM), 1e-6, `${sizes} pico mono`);
    assert.equal(r.peakFrameS, one.peakFrameS);
    assert.equal(r.peakFrameM, one.peakFrameM);
    assert.equal(r.activeSec, one.activeSec);
    assert.equal(r.frames, one.frames);
  }
  // silence(n) é o mesmo que entregar n zeros
  const a = noise(sr, -18, 3, 5);
  const b = noise(sr, -24, 3, 6);
  const gap = 2 * sr + 1234;
  const withZeros = new StereoMeter(sr);
  const withSilence = new StereoMeter(sr);
  withZeros.push(a, a, a.length);
  withSilence.push(a, a, a.length);
  const zeros = new Float32Array(gap);
  withZeros.push(zeros, zeros, gap);
  withSilence.silence(gap);
  withZeros.push(b, b, b.length);
  withSilence.push(b, b, b.length);
  const z = withZeros.result();
  const s = withSilence.result();
  near(s.lufsS, z.lufsS, 1e-6, 'silêncio estéreo');
  near(s.lufsM, z.lufsM, 1e-6, 'silêncio mono');
  near(db(s.peakS), db(z.peakS), 1e-6, 'silêncio pico');
  assert.equal(s.peakFrameS, z.peakFrameS);
  assert.equal(s.activeSec, z.activeSec);
  assert.equal(s.frames, z.frames);
});

test('trecho curto (menos de 400 ms): um bloco só com o portão de -70 LUFS', () => {
  const sr = 48000;
  const x = sine(sr, -20, 0.3);
  const r = measure(sr, x, x);
  assert.equal(r.short, true);
  near(r.lufsS, -20, 0.1, 'curto estéreo');
  near(r.lufsM, -23, 0.1, 'curto mono');
  near(r.activeSec, 0.3, 1e-9, 'tempo');
  const quiet = sine(sr, -75, 0.3);
  const q = measure(sr, quiet, quiet);
  assert.equal(q.short, true);
  assert.ok(-75 < ABSOLUTE_GATE_LUFS);
  assert.equal(q.lufsS, -Infinity);
  assert.equal(q.activeSec, 0);
});

test('silêncio: sem loudness, sem pico e sem tempo ativo', () => {
  const sr = 44100;
  const empty = new StereoMeter(sr).result();
  assert.equal(empty.lufsS, -Infinity);
  assert.equal(empty.frames, 0);
  const z = new Float32Array(5 * sr);
  const r = measure(sr, z, z);
  assert.equal(r.lufsS, -Infinity);
  assert.equal(r.lufsM, -Infinity);
  assert.equal(r.peakS, 0);
  assert.equal(r.peakFrameS, -1);
  assert.equal(r.activeSec, 0);
  assert.equal(r.short, false);
  const m = new StereoMeter(sr);
  m.silence(300 * sr);
  const s = m.result();
  assert.equal(s.lufsS, -Infinity);
  assert.equal(s.frames, 300 * sr);
});

test('30 s de violão numa música de 5 min: o silêncio não conta (portões)', () => {
  const sr = 48000;
  const m = new StereoMeter(sr, { truePeak: false });
  for (const x of sineSegments(sr, [[-20, 30]])) m.push(x, x, x.length);
  m.silence(270 * sr);
  const r = m.result();
  near(r.lufsS, -20, 0.05, 'só o trecho que toca');
  near(r.activeSec, 30, 0.1, 'tempo ativo');
  assert.equal(r.frames, 300 * sr);
  // a média sem portão (a música inteira) daria 10 dB a menos
  assert.ok(r.lufsS - (-20 - 10) > 9.9);
});

test('posição do maior pico (quadro), também depois de silêncio em bloco', () => {
  const sr = 48000;
  const L = new Float32Array(sr);
  const R = new Float32Array(sr);
  L[12345] = 0.5;
  R[20000] = 0.25;
  const r = measure(sr, L, R, { sizes: [1000, 333] });
  near(r.peakS, 0.5, 1e-6, 'pico do impulso');
  assert.equal(r.peakFrameS, 12345);
  assert.equal(r.peakFrameM, 12345);
  near(r.peakM, 0.25, 1e-6, 'pico mono');
  // 10 s de silêncio antes: o quadro conta desde o começo do que foi medido
  const m = new StereoMeter(sr);
  m.silence(10 * sr);
  m.push(L, R, L.length);
  const s = m.result();
  assert.equal(s.peakFrameS, 10 * sr + 12345);
});
