// Bancada do SoundTouch ao vivo (ferramenta de desenvolvimento, não vai no app).
//
//   node scripts/medir-soundtouch.mjs [opções]
//
// Opções:
//   --antes <pasta>    soundtouch.vendor.js e clipPlayerProcessor.js de comparação (padrão: os do
//                      commit eccfb25, lidos do git)
//   --pistas <n>       pistas tocando ao mesmo tempo (padrão: 40)
//   --bpm <fator>      andamento (padrão: 1.08, BPM +8%)
//   --tom <semitons>   tom (padrão: 2)
//   --rodadas <n>      rodadas de cada lado, intercaladas (padrão: 3; vale a mediana)
//
// Roda o processador de verdade (o mesmo script do AudioWorklet) num contexto isolado, com o
// AudioWorkletGlobalScope simulado, e mede o tempo de CPU de cada bloco de 128 quadros com todas as
// pistas tocando pelo SoundTouch ao vivo. Mede também o pré-aquecimento de uma voz (busca + 2048
// quadros), o preparo em segundo plano (como o timeStretch.worker) e a coleta de memória. Os dois
// lados rodam no mesmo processo, um depois do outro, várias vezes.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PerformanceObserver } from 'node:perf_hooks';
import vm from 'node:vm';

const SR = 48000;
const Q = 128;
const BUDGET_US = (Q / SR) * 1e6;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BEFORE_REV = 'eccfb2524362e1a2f56229a86fe1c43d70e6403b';

const args = process.argv.slice(2);
const opt = { antes: null, pistas: 40, bpm: 1.08, tom: 2, rodadas: 3 };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--antes') opt.antes = args[++i];
  else if (a === '--pistas') opt.pistas = Number(args[++i]);
  else if (a === '--bpm') opt.bpm = Number(args[++i]);
  else if (a === '--tom') opt.tom = Number(args[++i]);
  else if (a === '--rodadas') opt.rodadas = Number(args[++i]);
}
const pitch = Math.pow(2, opt.tom / 12);
const strip = (s) => s.replace(/export\s*\{[^}]*\}\s*;?/g, '');
const readNow = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
function readBefore(rel) {
  if (opt.antes) return readFileSync(`${opt.antes}/${rel.split('/').pop()}`, 'utf8');
  return execFileSync('git', ['show', `${BEFORE_REV}:${rel}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 24 });
}
const paramTimeline = readNow('src/lib/paramTimeline.js');
const SIDES = [
  { name: opt.antes ? `antes (${opt.antes})` : 'antes (eccfb25)', st: strip(readBefore('src/lib/soundtouch.vendor.js')), proc: readBefore('src/lib/clipPlayerProcessor.js') },
  { name: 'depois (esta pasta)', st: strip(readNow('src/lib/soundtouch.vendor.js')), proc: readNow('src/lib/clipPlayerProcessor.js') },
];

// coleta de memória do processo inteiro (as rodadas são uma de cada vez); vale a que começou na
// parte medida (depois de montar as pistas e do aquecimento)
const gcSeen = [];
new PerformanceObserver((list) => { for (const e of list.getEntries()) gcSeen.push(e); }).observe({ entryTypes: ['gc'] });
const settle = () => new Promise((r) => setTimeout(r, 30));

function sandbox(side) {
  const sb = { currentTime: 0, currentFrame: 0, sampleRate: SR, Float32Array, Int16Array, Int32Array, Math, Number, Atomics, console };
  sb.AudioWorkletProcessor = class { constructor() { this.port = { onmessage: null, postMessage: () => {} }; } };
  sb.procs = {};
  sb.registerProcessor = (n, c) => { sb.procs[n] = c; };
  vm.createContext(sb);
  vm.runInContext(`${side.st}\n${paramTimeline}\n${side.proc}\nthis.ST = SoundTouch; this.SF = SimpleFilter;`, sb);
  return sb;
}

/** Música de teste (16 bits): dois senos por lado e ruído, diferente em cada semente. */
function music(frames, seed) {
  const L = new Int16Array(frames);
  const R = new Int16Array(frames);
  let s = seed;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
  const a = 2 * Math.PI * (180 + seed) / SR;
  const b = 2 * Math.PI * 331 / SR;
  const c = 2 * Math.PI * 277 / SR;
  const d = 2 * Math.PI * (400 + seed) / SR;
  for (let i = 0; i < frames; i++) {
    L[i] = Math.round(8000 * Math.sin(a * i) + 5000 * Math.sin(b * i) + 3000 * rnd());
    R[i] = Math.round(7000 * Math.sin(c * i) + 4000 * Math.sin(d * i + 1) + 3000 * rnd());
  }
  return [L, R];
}
const SONG_S = 24;
const songs = [];
for (let k = 0; k < opt.pistas; k++) songs.push(music(SONG_S * SR, k + 3));

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

/** Todas as pistas tocando juntas pelo SoundTouch ao vivo: tempo de CPU de cada bloco. */
function playBlocks(side) {
  const sb = sandbox(side);
  const units = [];
  for (let k = 0; k < opt.pistas; k++) {
    const p = new sb.procs['track-player']({ processorOptions: {} });
    const send = (m) => p.port.onmessage({ data: m });
    send({ type: 'add', lane: 1, gen: 1, options: { left: songs[k][0], right: songs[k][1], sampleRate: SR, primeTargetFrames: 2048, offsetSamples: 0, tempo: opt.bpm, pitch, process: true, fadeInFrames: 1 } });
    send({ lane: 1, startTime: 0.05 });
    units.push(p);
  }
  const L = new Float32Array(Q);
  const R = new Float32Array(Q);
  const out = [[L, R]];
  const times = [];
  const total = Math.floor(((SONG_S - 4) * SR) / Q);
  const warm = 1500;
  let measuredFrom = 0;
  for (let q = 0; q < total; q++) {
    if (q === warm) measuredFrom = performance.now();
    const t0 = process.hrtime.bigint();
    for (let k = 0; k < units.length; k++) units[k].process([], out);
    const dt = Number(process.hrtime.bigint() - t0) / 1000;
    if (q >= warm) times.push(dt);
    sb.currentTime += Q / SR;
    sb.currentFrame += Q;
  }
  const sorted = times.slice().sort((a, b) => a - b);
  // O sistema pede o som em pedaços de vários blocos (1024 quadros = 8 blocos, 21 ms): o que estoura
  // é o pedaço inteiro passar do tempo dele.
  let worstWin = 0;
  let overWin = 0;
  let wins = 0;
  for (let i = 0; i + WIN <= times.length; i += WIN) {
    let s = 0;
    for (let j = 0; j < WIN; j++) s += times[i + j];
    if (s > worstWin) worstWin = s;
    if (s > WIN * BUDGET_US) overWin++;
    wins++;
  }
  return {
    mean: times.reduce((a, b) => a + b, 0) / times.length,
    p50: pct(sorted, 0.5),
    p99: pct(sorted, 0.99),
    max: sorted[sorted.length - 1],
    over: times.filter((t) => t > BUDGET_US).length / times.length,
    worstWin,
    overWin: overWin / wins,
    measuredFrom,
  };
}
const WIN = 8;

/** Pré-aquecimento de uma voz: SoundTouch zerado num ponto novo e 2048 quadros (o que o pump faz). */
function primeCost(side) {
  const sb = sandbox(side);
  const [l, r] = songs[0];
  const k = 1 / 32767;
  const n = l.length;
  const src = {
    position: 0,
    writesAtOffset: true,
    extract(t, num, pos, at = 0) {
      this.position = pos;
      let w = at * 2;
      for (let i = 0; i < num; i++, w += 2) { const j = pos + i; t[w] = j >= 0 && j < n ? l[j] * k : 0; t[w + 1] = j >= 0 && j < n ? r[j] * k : 0; }
      return num;
    },
  };
  const eng = new sb.ST(SR);
  eng.stretch.setParameters(SR, 82, 28, 12);
  const f = new sb.SF(src, eng);
  f.historyBufferSize = 0;
  eng.tempo = opt.bpm;
  eng.pitch = pitch;
  const buf = new Float32Array(1024);
  const out = [];
  for (let rep = 0; rep < 1500; rep++) {
    const t0 = process.hrtime.bigint();
    f.sourcePosition = (rep * 7919) % ((SONG_S - 2) * SR);
    let got = 0;
    while (got < 2048) { const g = f.extract(buf, 512); got += g; if (!g) break; }
    if (rep >= 300) out.push(Number(process.hrtime.bigint() - t0) / 1000);
  }
  out.sort((a, b) => a - b);
  return pct(out, 0.5);
}

/** Preparo em segundo plano (como o timeStretch.worker): a faixa inteira, histórico padrão, 4096 por vez. */
function renderSpeed(side) {
  const sb = sandbox(side);
  const [l, r] = songs[0];
  const n = l.length;
  const k = 1 / 32767;
  const src = {
    position: 0,
    writesAtOffset: true,
    extract(t, num, pos, at = 0) {
      this.position = pos;
      const av = Math.min(num, Math.max(0, n + 32768 - pos));
      let w = at * 2;
      for (let i = 0; i < av; i++, w += 2) { const p = i + pos; t[w] = p < n ? l[p] * k : 0; t[w + 1] = p < n ? r[p] * k : 0; }
      return av;
    },
  };
  const st = new sb.ST();
  st.stretch.setParameters(SR, 82, 28, 12);
  st.tempo = opt.bpm;
  st.pitch = pitch;
  const f = new sb.SF(src, st);
  const buf = new Float32Array(8192);
  const expected = Math.ceil(n / opt.bpm);
  let total = 0;
  const t0 = process.hrtime.bigint();
  while (total < expected) { const got = f.extract(buf, 4096); if (got <= 0) break; total += got; }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return (SONG_S * 1000) / ms;
}

const med = (a) => { const b = a.slice().sort((x, y) => x - y); return b[b.length >> 1]; };
const res = SIDES.map(() => ({ mean: [], p50: [], p99: [], max: [], over: [], worstWin: [], overWin: [], prime: [], render: [], gcN: [], gcMs: [] }));
console.log(`${opt.pistas} pistas, BPM x${opt.bpm}, tom ${opt.tom >= 0 ? '+' : ''}${opt.tom}, ${opt.rodadas} rodadas de cada lado (orçamento do bloco: ${BUDGET_US.toFixed(0)} us)`);
for (let r = 0; r < opt.rodadas; r++) {
  for (let s = 0; s < SIDES.length; s++) {
    const i = r % 2 ? SIDES.length - 1 - s : s;
    await settle();
    gcSeen.length = 0;
    const b = playBlocks(SIDES[i]);
    await settle();
    const gcs = gcSeen.filter((e) => e.startTime >= b.measuredFrom);
    res[i].gcN.push(gcs.length);
    res[i].gcMs.push(gcs.reduce((a, e) => a + e.duration, 0));
    for (const key of ['mean', 'p50', 'p99', 'max', 'over', 'worstWin', 'overWin']) res[i][key].push(b[key]);
    res[i].prime.push(primeCost(SIDES[i]));
    res[i].render.push(renderSpeed(SIDES[i]));
  }
}
for (let s = 0; s < SIDES.length; s++) {
  const x = res[s];
  console.log(`\n${SIDES[s].name}`);
  console.log(`  CPU por bloco (${opt.pistas} pistas): média ${med(x.mean).toFixed(0)} us, p50 ${med(x.p50).toFixed(0)}, p99 ${med(x.p99).toFixed(0)}, máx ${med(x.max).toFixed(0)}`);
  console.log(`  blocos acima do orçamento: ${(100 * med(x.over)).toFixed(1)}%`);
  console.log(`  pedaço de 1024 quadros (8 blocos, ${((WIN * BUDGET_US) / 1000).toFixed(1)} ms): pior ${(med(x.worstWin) / 1000).toFixed(1)} ms, acima do tempo ${(100 * med(x.overWin)).toFixed(1)}%`);
  console.log(`  coleta de memória tocando: ${med(x.gcN)} vezes, ${med(x.gcMs).toFixed(0)} ms`);
  console.log(`  pré-aquecimento de uma voz (2048 quadros): ${med(x.prime).toFixed(0)} us`);
  console.log(`  preparo em segundo plano: ${med(x.render).toFixed(0)}x o tempo real`);
}
