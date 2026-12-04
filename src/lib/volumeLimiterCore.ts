// Controle de volume com limitador: as contas puras (sem navegador, testadas direto no Node).
//
// Decisão do dono: "se eu colocar -10 nos violões, quero todos os violões em -10". O ganho de cada
// música vai inteiro até o alvo; a música que passaria de -1 dBTP ao subir recebe um limitador de
// pico real só nela e só nos picos (o mesmo limitador da masterização: limiterGains e
// applyBlockGains de masterDsp.ts, com look-ahead e release duplo). Regras:
//  - descer nunca limita; o modo PICO nunca limita;
//  - a redução tem teto (3 dB por padrão): a música que precisaria de mais limita 3 dB e fica
//    abaixo do alvo pelo que passou, com aviso e o trecho alto (peakAt). "IGUALAR MESMO ASSIM" tira
//    o teto naquela música (aviso acima de 6 dB);
//  - o ganho fica no clipe (as marcas do volumeMatch); o arquivo novo leva só a redução (≤ 1), então
//    a versão em 24 bits nunca corta a onda.
//
// A redução é calculada sobre o que sai da pasta, em blocos de 16 amostras (32 e 64 em músicas
// longas, para caber na memória), e vira uma envoltória na linha do tempo da música: a mesma
// envoltória multiplica cada clipe da unidade (a soma é linear, então multiplicar cada clipe é
// multiplicar a saída). No modo "só esta" (uma filha), a saída é a filha somada com o resto da
// pasta: em cada bloco, a filha pode ser multiplicada até X sem a saída passar do teto, com os
// mesmos limites de trackLevel.ts (desigualdade triangular, picos y da saída, r do resto e c da
// filha):  x·y + |1 - x|·r,   y + |x - 1|·c,   x·c + r.
import { tpKernel, TP_TAPS, kWeighting, dbToGain } from './loudness.ts';
import { FilterChain, limiterGains, loudnessFromBlocks } from './masterDsp.ts';
import { MASTER_TUNING } from './mastering.ts';
import { LIMIT_EPS_DB, PEAK_CEILING_DBTP, maxGainUnderCeiling, outPeakAfterDb, type LevelMode, type LevelRow } from './trackLevel.ts';
import { levelNow, measuredGains, structureSig, type LevelNow, type SourceIdOf } from './trackLevelCache.ts';
import type { PlanInputClip, UnitContext } from './trackLevelCore.ts';
import { unitInputIdOf, type VolumeLimitMark } from './volumeLimitMarks.ts';
import type { TrackLevelEntry } from '../types.ts';

/** Teto padrão da redução do limitador (dB). */
export const LIMIT_CAP_DB = 3;
/** Acima disto (dB de redução) a janela avisa que a música vai soar amassada. */
export const LIMIT_HEAVY_DB = 6;
/** Teto do pico real na saída (dBTP). */
export const LIMIT_CEILING_DBTP = PEAK_CEILING_DBTP;
/**
 * Folga da envoltória abaixo do teto (dB): o rastreio por blocos usa o pico real 4x; a conferência
 * final usa o medidor 8x do programa, que pode achar um pouco mais.
 */
export const ENV_MARGIN_DB = 0.15;
/** Dentro disto do alvo (dB) a música já está no alvo. */
export const AT_TARGET_DB = 0.1;
/** Critério de pronto: a música fica no alvo com esta tolerância (LU). */
export const LIMIT_TOLERANCE_LU = 0.2;
/** Valor que representa ganho 1 na envoltória guardada (16 bits). */
export const ENV_ONE = 65535;

const toDb = (g: number) => (g > 0 ? 20 * Math.log10(g) : -Infinity);

/** Tamanho do bloco do limitador: 16 até 10 min de música, 32 até 20 min, 64 acima. */
export function blockSizeFor(frames: number, sampleRate: number): number {
  const sec = frames / Math.max(1, sampleRate);
  if (sec <= 600) return 16;
  if (sec <= 1200) return 32;
  return 64;
}

// ---------------------------------------------------------------- rastreio em fluxo

const TP_HALF = TP_TAPS / 2;
const TP_HIST = TP_TAPS - 1;

/**
 * Pico real (4x) de cada bloco, de todos os canais juntos, em pedaços de qualquer tamanho: o mesmo
 * resultado de truePeakBlocks (masterDsp.ts) sobre o áudio inteiro. Antes do começo e depois do fim
 * vale silêncio. `floor`: abaixo disso (amostra e vizinha) não interpola entre amostras.
 */
export class BlockPeakStream {
  readonly block: number;
  readonly out: Float32Array;
  private readonly floor: number;
  private readonly hist: Float32Array[];
  private pos = 0;
  private done = 0;

  constructor(channels: number, totalFrames: number, block: number, floor = 0.02) {
    this.block = block;
    this.out = new Float32Array(Math.max(0, Math.ceil(totalFrames / block)));
    this.floor = floor;
    this.hist = Array.from({ length: Math.max(1, channels) }, () => new Float32Array(TP_HIST));
  }

  push(chs: ReadonlyArray<Float32Array>, n: number): void {
    if (n <= 0) return;
    const end = this.pos + n;
    const last = end - 1 - TP_HALF;
    for (let c = 0; c < this.hist.length; c++) {
      const w = new Float32Array(TP_HIST + n);
      w.set(this.hist[c], 0);
      w.set(chs[c].subarray(0, n), TP_HIST);
      if (last >= this.done) this.scan(w, this.pos - TP_HIST, this.done, last);
      this.hist[c] = w.slice(w.length - TP_HIST);
    }
    this.pos = end;
    if (last + 1 > this.done) this.done = last + 1;
  }

  /** Fecha o fluxo (o fim é silêncio) e devolve os picos por bloco. */
  close(): Float32Array {
    const end = this.pos;
    if (this.done < end) {
      for (let c = 0; c < this.hist.length; c++) {
        const w = new Float32Array(TP_HIST + TP_HALF + 1);
        w.set(this.hist[c], 0);
        this.scan(w, end - TP_HIST, this.done, end - 1);
      }
      this.done = end;
    }
    return this.out;
  }

  private scan(w: Float32Array, g0: number, from: number, to: number): void {
    const h1 = tpKernel[1], h2 = tpKernel[2], h3 = tpKernel[3];
    const out = this.out;
    const block = this.block;
    const floor = this.floor;
    const lastBlock = out.length - 1;
    for (let i = from; i <= to; i++) {
      const li = i - g0;
      const x0 = w[li];
      let v = x0 < 0 ? -x0 : x0;
      const x1 = w[li + 1];
      const b = x1 < 0 ? -x1 : x1;
      if (v > floor || b > floor) {
        const base = li - TP_HALF + 1;
        let a1 = 0, a2 = 0, a3 = 0;
        for (let t = 0; t < TP_TAPS; t++) { const s = w[base + t]; a1 += s * h1[t]; a2 += s * h2[t]; a3 += s * h3[t]; }
        if (a1 < 0) a1 = -a1;
        if (a2 < 0) a2 = -a2;
        if (a3 < 0) a3 = -a3;
        if (a1 > v) v = a1;
        if (a2 > v) v = a2;
        if (a3 > v) v = a3;
      }
      let j = (i / block) | 0;
      if (j > lastBlock) j = lastBlock;
      if (j >= 0 && v > out[j]) out[j] = v;
    }
  }
}

/**
 * Potência ponderada K de cada bloco (canais somados), em pedaços de qualquer tamanho: o mesmo de
 * kPowerBlocks (masterDsp.ts) sobre o áudio inteiro, na mesma ordem de soma.
 */
export class BlockPowerStream {
  readonly block: number;
  readonly out: Float64Array;
  private readonly chains: FilterChain[];
  /** Soma do bloco aberto (`cur`) de cada canal. */
  private readonly carry: Float64Array;
  private cur = 0;
  private pos = 0;

  constructor(channels: number, totalFrames: number, sampleRate: number, block: number) {
    this.block = block;
    this.out = new Float64Array(Math.max(0, Math.ceil(totalFrames / block)));
    this.chains = Array.from({ length: Math.max(1, channels) }, () => new FilterChain(kWeighting(sampleRate)));
    this.carry = new Float64Array(this.chains.length);
  }

  push(chs: ReadonlyArray<Float32Array>, n: number): void {
    if (n <= 0) return;
    const block = this.block;
    const out = this.out;
    const lastBlock = out.length - 1;
    let jEnd = this.cur;
    for (let c = 0; c < this.chains.length; c++) {
      const tmp = new Float32Array(n);
      tmp.set(chs[c].subarray(0, n));
      this.chains[c].run(tmp, 0, n);
      let j = this.cur;
      let acc = this.carry[c];
      let next = (j + 1) * block - this.pos;
      for (let i = 0; i < n; i++) {
        if (i === next) {
          if (j <= lastBlock) out[j] += acc;
          acc = 0;
          j++;
          next += block;
        }
        const y = tmp[i];
        acc += y * y;
      }
      if (n === next) {
        if (j <= lastBlock) out[j] += acc;
        acc = 0;
        j++;
      }
      this.carry[c] = acc;
      jEnd = j;
    }
    this.cur = jEnd;
    this.pos += n;
  }

  /** Fecha o fluxo (o último bloco pela metade entra) e devolve as potências por bloco. */
  close(): Float64Array {
    if (this.pos > this.cur * this.block && this.cur < this.out.length) {
      for (let c = 0; c < this.carry.length; c++) this.out[this.cur] += this.carry[c];
    }
    this.carry.fill(0);
    this.cur = Math.ceil(this.pos / this.block);
    return this.out;
  }
}

// ---------------------------------------------------------------- quanto cada bloco aguenta

/**
 * Quanto a unidade pode multiplicar o ganho de agora num bloco (linear) sem a saída passar de `C`,
 * com os picos reais do bloco: y da saída (unidade + resto), r do resto e c da unidade. Na pasta
 * inteira (sem resto): y = c = pico da unidade, r = 0, e a conta dá C / pico. Infinity: o bloco não
 * limita (unidade em silêncio, ou o resto sozinho já passa do teto, que o limitador da unidade não
 * resolve; quem chama avisa).
 */
export function blockAllowance(y: number, r: number, c: number, C: number): number {
  if (!(c > 0)) return Infinity;
  if (r >= C) return Infinity;
  // x·y + |1 - x|·r ≤ C e x·c + r ≤ C valem desde x = 0 (r < C): de 0 até a1 e a3
  const a1 = y <= C ? (y + r > 0 ? (C + r) / (y + r) : Infinity) : (C - r) / (y - r);
  const a3 = (C - r) / c;
  let hi = a1 > a3 ? a1 : a3;
  // y + |x - 1|·c ≤ C: um intervalo em volta de 1, que emenda se encostar
  if (y <= C) {
    const d = (C - y) / c;
    if (1 - d <= hi && 1 + d > hi) hi = 1 + d;
  }
  return hi;
}

// ---------------------------------------------------------------- ganho e redução

export interface SolveInput {
  /** Quanto a unidade pode multiplicar o ganho de agora em cada bloco (linear; Infinity: livre). */
  allowance: Float32Array;
  /** Potência K da unidade (no formato da saída) em cada bloco, com o ganho de agora. */
  kpow: Float64Array;
  sampleRate: number;
  block: number;
  /** Alvo (LUFS). */
  target: number;
  /** Teto da redução (dB). */
  capDb: number;
  /** "IGUALAR MESMO ASSIM": sem o teto da redução. */
  force: boolean;
  /**
   * Quanto a saída passaria de -1 dBTP com o ganho inteiro até o alvo, pelo medidor do programa
   * (dB). Com ele o teto da redução decide igual à prévia (previewLimit): passa do teto quando isto
   * passa de capDb, e aí o ganho fica em `alvo - (isto - capDb)`. Sem ele, decide pelos blocos.
   */
  overDb?: number;
}

export interface SolveResult {
  /** Loudness de agora pela conta dos blocos (LUFS). */
  lufsBefore: number;
  /** Ganho sobre o de agora (dB): o inteiro até o alvo, fora o que o teto da redução segurou. */
  gainDb: number;
  /** Envoltória do limitador (nb + 1 valores entre 0 e 1, já em 16 bits); null: não precisa limitar. */
  gains: Float32Array | null;
  /** Maior redução (dB, positivo). */
  maxDb: number;
  /** Loudness depois, pela conta dos blocos (LUFS). */
  lufsAfter: number;
  /** O teto da redução segurou a música abaixo do alvo. */
  capped: boolean;
  /** Quanto ficou abaixo do alvo (dB; 0 quando chegou). */
  shortDb: number;
}

const ITER_MAX = 14;
const LUFS_STEP_TOL = 0.002;

/**
 * O ganho e a envoltória para a unidade chegar ao alvo. Descer, ou subir sem passar do teto em
 * bloco nenhum: sem limitador. Subir passando: o limitador segura os blocos altos e o ganho sobe o
 * que for preciso para o loudness (que o limitador diminui um pouco) chegar ao alvo. Passou do teto
 * da redução sem "igualar mesmo assim": a redução fica no teto e a música fica abaixo do alvo.
 */
export function solveLimiter(o: SolveInput): SolveResult {
  const { allowance, kpow, sampleRate: sr, block } = o;
  const lufsBefore = loudnessFromBlocks(kpow, sr, undefined, block);
  const wanted = o.target - lufsBefore;
  const free: SolveResult = { lufsBefore, gainDb: wanted, gains: null, maxDb: 0, lufsAfter: o.target, capped: false, shortDb: 0 };
  if (!Number.isFinite(lufsBefore)) return { ...free, gainDb: 0, lufsAfter: lufsBefore };
  let minX = Infinity;
  for (let j = 0; j < allowance.length; j++) if (allowance[j] < minX) minX = allowance[j];
  if (wanted <= 0 || !(minX < Infinity) || dbToGain(wanted) <= minX) return free;
  const minXDb = toDb(minX);
  const inv = new Float32Array(allowance.length);
  for (let j = 0; j < allowance.length; j++) inv[j] = allowance[j] === Infinity ? 0 : 1 / allowance[j];
  const run = (gDb: number) => {
    const G = dbToGain(gDb);
    const g = quantizeGains(limiterGains(inv, sr, G, 1, MASTER_TUNING.limiter, block));
    const last = g.length - 1;
    const lufs = loudnessFromBlocks(kpow, sr, (j) => {
      const a = g[j];
      const b = g[j + 1 > last ? last : j + 1];
      return G * G * ((a * a + a * b + b * b) / 3);
    }, block);
    return { gDb, g, lufs };
  };
  const capAt = minXDb + o.capDb;
  const byMeter = typeof o.overDb === 'number' && Number.isFinite(o.overDb);
  if (byMeter) {
    // a mesma decisão da prévia: o ganho fica abaixo do alvo pelo que passou do teto
    const over = o.overDb as number;
    if (!o.force && over > o.capDb) {
      const gCap = wanted - (over - o.capDb);
      // subir nunca vira descer: sem espaço nem para ficar onde está, fica como está (com aviso)
      if (gCap <= LIMIT_EPS_DB) return { ...free, gainDb: 0, lufsAfter: lufsBefore, capped: true, shortDb: wanted };
      if (dbToGain(gCap) <= minX) return { ...free, gainDb: gCap, lufsAfter: lufsBefore + gCap, capped: true, shortDb: wanted - gCap };
      return finish(run(gCap), true);
    }
  } else if (!o.force && wanted - minXDb > o.capDb) {
    // a redução máxima é o ganho acima do bloco mais apertado: G - minX (dB)
    return finish(run(capAt), true);
  }
  // secante a partir de baixo: dL/dG fica entre 0 e 1 (bloco limitado não sobe)
  let lo = run(wanted);
  if (o.target - lo.lufs <= LUFS_STEP_TOL) return finish(lo, false);
  let hi: ReturnType<typeof run> | null = null;
  let prev = lo;
  let cur = run(wanted + (o.target - lo.lufs));
  for (let it = 0; it < ITER_MAX; it++) {
    const err = o.target - cur.lufs;
    if (Math.abs(err) <= LUFS_STEP_TOL) break;
    if (err > 0) lo = cur; else hi = cur;
    const slope = (cur.lufs - prev.lufs) / (cur.gDb - prev.gDb || 1e-9);
    let nextDb = cur.gDb + err / Math.min(1, Math.max(0.05, Number.isFinite(slope) ? slope : 1));
    if (hi && (nextDb >= hi.gDb || nextDb <= lo.gDb)) nextDb = (lo.gDb + hi.gDb) / 2;
    if (!hi && nextDb <= lo.gDb) nextDb = lo.gDb + Math.max(err, 0.01);
    if (nextDb > wanted + 48) nextDb = wanted + 48;
    prev = cur;
    cur = run(nextDb);
  }
  // fica o que não passa do alvo, se chegou perto o bastante; senão o mais perto
  const best = Math.abs(o.target - cur.lufs) <= LUFS_STEP_TOL ? cur : hi && Math.abs(o.target - hi.lufs) < Math.abs(o.target - lo.lufs) ? hi : lo;
  if (!byMeter && !o.force && best.gDb - minXDb > o.capDb + 1e-9) return finish(run(capAt), true);
  return finish(best, false);

  function finish(r: { gDb: number; g: Float32Array; lufs: number }, capped: boolean): SolveResult {
    let min = 1;
    for (let j = 0; j < r.g.length; j++) if (r.g[j] < min) min = r.g[j];
    const short = o.target - r.lufs;
    return {
      lufsBefore, gainDb: r.gDb, gains: r.g, maxDb: Math.max(0, -toDb(min)), lufsAfter: r.lufs,
      capped, shortDb: capped && short > 0 ? short : 0,
    };
  }
}

/** A envoltória em 16 bits, sempre para baixo (nunca mais alto que o que o limitador pediu). */
export function quantizeGains(g: Float32Array): Float32Array {
  const out = new Float32Array(g.length);
  for (let j = 0; j < g.length; j++) {
    const v = g[j];
    out[j] = v >= 1 ? 1 : v <= 0 ? 0 : Math.floor(v * ENV_ONE) / ENV_ONE;
  }
  return out;
}

// ---------------------------------------------------------------- envoltória guardada

/** Envoltória de uma unidade numa música: valor = v / 65535 nos trechos; fora deles, 1. */
export interface Envelope {
  block: number;
  /** Taxa da linha do tempo da envoltória. */
  rate: number;
  /** Valores (blocos + 1). */
  length: number;
  runs: Array<{ start: number; values: Uint16Array }>;
}

/** Envoltória esparsa a partir dos ganhos por bloco (só os trechos com redução). */
export function envelopeFrom(gains: Float32Array, block: number, rate: number): Envelope {
  const runs: Envelope['runs'] = [];
  const n = gains.length;
  let j = 0;
  while (j < n) {
    if (gains[j] >= 1) { j++; continue; }
    let k = j;
    while (k < n && gains[k] < 1) k++;
    const values = new Uint16Array(k - j);
    // os ganhos já vêm em 16 bits (quantizeGains), guardados em float: a folga de 0,01 desfaz o
    // arredondamento do float sem nunca subir um degrau inteiro
    for (let i = j; i < k; i++) values[i - j] = Math.max(0, Math.min(ENV_ONE - 1, Math.floor(gains[i] * ENV_ONE + 0.01)));
    runs.push({ start: j, values });
    j = k;
  }
  return { block, rate, length: n, runs };
}

/** Os ganhos por bloco de volta (para conferir e para os testes). */
export function envelopeGains(env: Envelope): Float32Array {
  const out = new Float32Array(env.length).fill(1);
  for (const r of env.runs) for (let i = 0; i < r.values.length; i++) out[r.start + i] = r.values[i] / ENV_ONE;
  return out;
}

/** Maior redução da envoltória (dB, positivo). */
export function envelopeMaxDb(env: Envelope): number {
  let min = ENV_ONE;
  for (const r of env.runs) for (let i = 0; i < r.values.length; i++) if (r.values[i] < min) min = r.values[i];
  return Math.max(0, -toDb(min / ENV_ONE));
}

const ENV_MAGIC = 0x31455643; // "CVE1"

/** A envoltória em bytes (para o arquivo do projeto). */
export function encodeEnvelope(env: Envelope): ArrayBuffer {
  let size = 20;
  for (const r of env.runs) size += 8 + r.values.length * 2 + ((r.values.length * 2) % 4);
  const buf = new ArrayBuffer(size);
  const dv = new DataView(buf);
  dv.setUint32(0, ENV_MAGIC, true);
  dv.setUint32(4, env.block, true);
  dv.setUint32(8, env.rate, true);
  dv.setUint32(12, env.length, true);
  dv.setUint32(16, env.runs.length, true);
  let p = 20;
  for (const r of env.runs) {
    dv.setUint32(p, r.start, true);
    dv.setUint32(p + 4, r.values.length, true);
    p += 8;
    for (let i = 0; i < r.values.length; i++) { dv.setUint16(p, r.values[i], true); p += 2; }
    p += (r.values.length * 2) % 4;
  }
  return buf;
}

/** Lê a envoltória guardada; null quando os bytes não são uma envoltória que valha. */
export function decodeEnvelope(buf: ArrayBuffer): Envelope | null {
  try {
    if (buf.byteLength < 20) return null;
    const dv = new DataView(buf);
    if (dv.getUint32(0, true) !== ENV_MAGIC) return null;
    const block = dv.getUint32(4, true);
    const rate = dv.getUint32(8, true);
    const length = dv.getUint32(12, true);
    const count = dv.getUint32(16, true);
    if (!(block > 0) || !(rate > 0) || !(length > 0)) return null;
    const runs: Envelope['runs'] = [];
    let p = 20;
    let end = 0;
    for (let k = 0; k < count; k++) {
      if (p + 8 > buf.byteLength) return null;
      const start = dv.getUint32(p, true);
      const len = dv.getUint32(p + 4, true);
      p += 8;
      if (start < end || start + len > length || p + len * 2 > buf.byteLength) return null;
      const values = new Uint16Array(len);
      for (let i = 0; i < len; i++) { values[i] = dv.getUint16(p, true); p += 2; }
      p += (len * 2) % 4;
      runs.push({ start, values });
      end = start + len;
    }
    return { block, rate, length, runs };
  } catch {
    return null;
  }
}

/** Hash curto de bytes (dois FNV-1a de 32 bits). */
export function hashBytes(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let a = 0x811c9dc5;
  let b = 0x9747b28c;
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i], 0x01000193);
    b = Math.imul(b ^ bytes[i], 0x5bd1e995) ^ (b >>> 13);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** Chave da envoltória: o conteúdo dela. */
export const envelopeKeyOf = (bytes: ArrayBuffer) => `e${hashBytes(bytes)}`;

/** Onde a envoltória cai no arquivo do clipe: [taxa, quadro do plano, quadro do arquivo, quadros]. */
export type ClipMap = [number, number, number, number];

/** Leitura em sequência dos valores da envoltória (o cursor só anda para a frente, e volta se pedir). */
class EnvelopeCursor {
  private k = 0;
  private readonly env: Envelope;
  constructor(env: Envelope) {
    this.env = env;
  }
  value(j: number): number {
    const runs = this.env.runs;
    if (runs.length === 0) return 1;
    if (j >= this.env.length) j = this.env.length - 1;
    if (j < 0) j = 0;
    // a leitura vai e volta um bloco (j e j + 1): volta só o que precisa, nunca do começo (com
    // milhares de trechos, voltar do começo a cada amostra deixava a gravação quadrática)
    let k = this.k < runs.length ? this.k : runs.length - 1;
    while (k > 0 && runs[k].start > j) k--;
    while (k < runs.length - 1 && runs[k].start + runs[k].values.length <= j) k++;
    this.k = k;
    const r = runs[k];
    if (r.start > j || r.start + r.values.length <= j) return 1;
    return r.values[j - r.start] / ENV_ONE;
  }
}

/** Algum trecho da envoltória cai entre os blocos [a, b]? */
function touches(env: Envelope, a: number, b: number): boolean {
  for (const r of env.runs) {
    if (r.start > b) return false;
    if (r.start + r.values.length >= a) return true;
  }
  return false;
}

/**
 * Multiplica `prod[i]` pelo ganho da envoltória no quadro `s0 + i` do arquivo (taxa `rateNow`),
 * onde o mapa do clipe cobre; fora do trecho tocado, nada muda. Dentro do bloco o ganho é
 * interpolado como applyBlockGains. Devolve false quando nada foi multiplicado (trecho sem redução).
 */
export function applyEnvelope(env: Envelope, map: ClipMap, rateNow: number, prod: Float32Array, s0: number, n: number): boolean {
  const [rate, at, src, frames] = map;
  const ratio = rate / rateNow;
  const B = env.block;
  // quadros do arquivo (na taxa de agora) cobertos pelo mapa
  const from = Math.max(s0, Math.ceil(src / ratio));
  const to = Math.min(s0 + n, Math.ceil((src + frames) / ratio));
  if (to <= from) return false;
  const t0 = at + from * ratio - src;
  const t1 = at + (to - 1) * ratio - src;
  if (!touches(env, Math.floor(t0 / B), Math.floor(t1 / B) + 1)) return false;
  const cur = new EnvelopeCursor(env);
  for (let s = from; s < to; s++) {
    const t = at + s * ratio - src;
    const jf = t / B;
    const j = Math.floor(jf);
    const g0 = cur.value(j);
    const g1 = cur.value(j + 1);
    prod[s - s0] *= g0 + (g1 - g0) * (jf - j);
  }
  return true;
}

// ---------------------------------------------------------------- áudio em 24 bits

/**
 * Quadros em 24 bits intercalados (little-endian), de canais Int16 (ou float) × o ganho de cada
 * quadro. Int16 × 1 vira exatamente o mesmo número em 24 bits (nada se perde onde não limita).
 * Também devolve o maior valor absoluto (-1..1) de cada quadro nos dois primeiros canais, para os
 * picos da onda.
 */
export function encodePcm24(chs: ReadonlyArray<Int16Array | Float32Array>, gains: Float32Array | null, n: number, channels: number): { bytes: ArrayBuffer; abs: Float32Array } {
  const bytes = new ArrayBuffer(n * channels * 3);
  const u8 = new Uint8Array(bytes);
  const abs = new Float32Array(n);
  let p = 0;
  for (let i = 0; i < n; i++) {
    const g = gains ? gains[i] : 1;
    let peak = 0;
    for (let c = 0; c < channels; c++) {
      const ch = chs[c] ?? chs[0];
      const raw = i < ch.length ? ch[i] : 0;
      const isInt = ch.BYTES_PER_ELEMENT === 2;
      let v = Math.round(isInt ? raw * 256 * g : raw * 8388608 * g);
      if (v > 8388607) v = 8388607;
      else if (v < -8388608) v = -8388608;
      u8[p++] = v & 0xff;
      u8[p++] = (v >> 8) & 0xff;
      u8[p++] = (v >> 16) & 0xff;
      if (c < 2) {
        const a = (v < 0 ? -v : v) / 8388608;
        if (a > peak) peak = a;
      }
    }
    abs[i] = peak;
  }
  return { bytes, abs };
}

/** Picos da onda em fluxo: coluna i = maior |x| em [floor(i/n·len), ceil((i+1)/n·len)), como waveformPeaks. */
export class ColumnPeaks {
  readonly peaks: Float32Array;
  private readonly len: number;
  constructor(columns: number, totalFrames: number) {
    this.peaks = new Float32Array(Math.max(1, columns));
    this.len = Math.max(1, totalFrames);
  }
  push(abs: Float32Array, s0: number, n: number): void {
    const cols = this.peaks.length;
    const len = this.len;
    for (let i = Math.max(0, Math.floor((s0 * cols) / len) - 1); i < cols; i++) {
      const start = Math.floor((i / cols) * len);
      if (start >= s0 + n) break;
      const end = Math.min(Math.ceil(((i + 1) / cols) * len), len);
      if (end <= s0) continue;
      const a = Math.max(start, s0);
      const b = Math.min(end, s0 + n);
      let m = this.peaks[i];
      for (let s = a; s < b; s++) if (abs[s - s0] > m) m = abs[s - s0];
      this.peaks[i] = m;
    }
  }
}

// ---------------------------------------------------------------- prévia por música

export interface LimitPreview {
  songId: string;
  /** Fica de fora (desmarcada ou sem medida). */
  skipped: boolean;
  /** Ganho do clipe (dB): o inteiro até o alvo, fora o que o teto da redução segurou. */
  gainDb: number;
  /** Redução máxima do limitador (dB; 0: sem limitador). */
  limitDb: number;
  /** Precisa do limitador. */
  needsLimit: boolean;
  /** Onde a música fica (no modo); null quando fica de fora. */
  result: number | null;
  /** Quanto fica abaixo do alvo (dB; 0 quando chega). */
  shortDb: number;
  /** O teto da redução segurou (sem "igualar mesmo assim"). */
  capped: boolean;
  /** "IGUALAR MESMO ASSIM" ligado e passou do teto. */
  forced: boolean;
  /** Redução acima de 6 dB: vai soar amassada. */
  heavy: boolean;
  /** Já está no alvo (dentro de 0,1 dB): nada muda. */
  atTarget: boolean;
  /** Segundos da música onde fica o trecho mais alto. */
  peakAt: number;
  /** Pico real na saída depois (dBTP), pela medida; com limitador, o teto. */
  finalPeakDb: number;
}

/**
 * O que acontece com uma música no alvo, antes de processar (a conta exata sai do processamento:
 * o limitador tira um pouco de loudness e o ganho sobe um pouco mais para compensar). A linha é a
 * do original (a medida guardada antes do limitador, nunca a da versão limitada).
 */
export function previewLimit(row: LevelRow, target: number, mode: LevelMode, opts: { capDb?: number; force?: boolean } = {}): LimitPreview {
  const capDb = opts.capDb ?? LIMIT_CAP_DB;
  const base: LimitPreview = {
    songId: row.songId, skipped: true, gainDb: 0, limitDb: 0, needsLimit: false, result: null, shortDb: 0,
    capped: false, forced: false, heavy: false, atTarget: false, peakAt: row.peakAt, finalPeakDb: row.outPeakDb,
  };
  if (!row.included || !row.measured || row.value === null || !Number.isFinite(target)) return base;
  const wanted = target - row.value;
  const done = { ...base, skipped: false, gainDb: wanted, result: target, atTarget: Math.abs(wanted) <= AT_TARGET_DB };
  if (mode === 'peak' || wanted <= 0) return { ...done, finalPeakDb: outPeakAfterDb(row, wanted) };
  const peakAfter = outPeakAfterDb(row, wanted);
  const over = peakAfter - LIMIT_CEILING_DBTP;
  if (!(over > 0)) return { ...done, finalPeakDb: peakAfter };
  if (!(over > LIMIT_EPS_DB)) {
    // passa por um fio: sobe um pouco menos (fica dentro da tolerância do alvo), sem limitador
    const gainDb = maxGainUnderCeiling(row, wanted, wanted - 1) ?? wanted - over;
    return { ...done, gainDb, result: row.value + gainDb, atTarget: Math.abs(gainDb) <= AT_TARGET_DB, finalPeakDb: LIMIT_CEILING_DBTP };
  }
  if (!opts.force && over > capDb) {
    const gainDb = wanted - (over - capDb);
    if (gainDb <= LIMIT_EPS_DB) {
      // o original já passa de -1 dBTP mais do que o teto da redução: subir amassaria, fica como está
      return {
        ...done, gainDb: 0, result: row.value, shortDb: wanted, capped: true, atTarget: false,
        finalPeakDb: row.outPeakDb,
      };
    }
    return {
      ...done, gainDb, limitDb: capDb, needsLimit: true, result: row.value + gainDb, shortDb: over - capDb,
      capped: true, atTarget: false, finalPeakDb: LIMIT_CEILING_DBTP,
    };
  }
  return {
    ...done, limitDb: over, needsLimit: true, forced: !!opts.force && over > capDb, heavy: over > LIMIT_HEAVY_DB,
    finalPeakDb: LIMIT_CEILING_DBTP,
  };
}

const fmt1 = (v: number) => (Math.round(v * 10) / 10).toFixed(1).replace('.', ',');

/** "2:35" a partir de segundos. */
export function clockText(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Aviso de uma música que o limitador segurou ou amassou, sempre com o nome da trilha e da música:
 * "Violões da música X: trecho bem mais alto em 2:35 (solo?). Ficou 1,5 dB abaixo do alvo para não amassar."
 */
export function limitNotice(o: {
  trackName: string; songName: string; peakAt: number; shortDb: number; maxDb: number; forced: boolean;
  /** Nem dava para ficar onde estava: o original já passa de -1 dBTP mais do que o teto da redução. */
  blocked?: boolean;
  /** Ficou abaixo só para o pico não passar de -1 dBTP (a conferência final achou um pico maior). */
  peakTrim?: boolean;
  /** Modo "só esta": o resto da pasta sozinho já passa de -1 dBTP (o limitador da trilha não resolve). */
  restOver?: boolean;
  /** Modo "só esta": a saída da pasta já passava de -1 dBTP no original (a trilha ficou como estava nesse trecho). */
  hotOut?: boolean;
  /** Segundos onde a saída passa (modo "só esta"). */
  restAt?: number;
}): string | null {
  const head = `${o.trackName} da música ${o.songName}`;
  if (o.blocked) {
    return `${head}: o original já passa de -1 dBTP no trecho de ${clockText(o.peakAt)}. Ficou como estava, ${fmt1(o.shortDb)} dB abaixo do alvo, para não amassar.`;
  }
  const at = clockText(o.restAt ?? o.peakAt);
  const rest = o.restOver
    ? ` O resto da pasta sozinho já passa de -1 dBTP em ${at}; o limitador desta trilha não resolve isso.`
    : o.hotOut ? ` A pasta já passava de -1 dBTP no original em ${at}; nesse trecho esta trilha ficou como estava.` : '';
  if (o.shortDb > LIMIT_EPS_DB && o.peakTrim) {
    return `${head}: ficou ${fmt1(o.shortDb)} dB abaixo do alvo para o pico não passar de -1 dBTP.${rest}`;
  }
  if (o.shortDb > LIMIT_EPS_DB) {
    return `${head}: trecho bem mais alto em ${clockText(o.peakAt)} (solo?). Ficou ${fmt1(o.shortDb)} dB abaixo do alvo para não amassar.${rest}`;
  }
  if (o.forced && o.maxDb > LIMIT_HEAVY_DB) {
    return `${head}: igualada mesmo assim, com ${fmt1(o.maxDb)} dB de redução no trecho de ${clockText(o.peakAt)}. Pode soar amassada.${rest}`;
  }
  if (rest) return `${head}: ${rest.charAt(1).toLowerCase()}${rest.slice(2)}`;
  return null;
}

// ---------------------------------------------------------------- linha do original

type LimitClip = PlanInputClip & { volumeLimit?: VolumeLimitMark };

/** A unidade limita a música: algum clipe dela nesta música tem a marca do limitador dela. */
export function unitLimits(clips: ReadonlyArray<LimitClip>, ctx: UnitContext, songId: string): boolean {
  return clips.some((c) => c.songId === songId && ctx.trackIds.has(c.trackId) && !!c.volumeLimit?.units[ctx.unitId]);
}

/**
 * Assinatura da entrada da unidade (o som dela sem a redução dela mesma): o clipe que esta unidade
 * limita entra pela identidade do original (com as envoltórias das outras unidades, uma identidade
 * virtual); os outros, pelo arquivo de agora. Dá o mesmo antes e depois de aplicar, então a medida
 * do original continua valendo enquanto nada mais mudar.
 */
export function inputSigOf(clips: ReadonlyArray<LimitClip>, ctx: UnitContext, songId: string, rate: number, idOf: SourceIdOf): string | null {
  const byId = new Map(clips.map((c) => [c.id, c]));
  const inputId: SourceIdOf = (clipId) => {
    const c = byId.get(clipId);
    const virtual = c && ctx.trackIds.has(c.trackId) && c.volumeLimit?.units[ctx.unitId] ? unitInputIdOf(c.volumeLimit, ctx.unitId) : null;
    return virtual ?? idOf(clipId);
  };
  return structureSig(ctx, songId, clips, rate, inputId);
}

/** A entrada da unidade numa música: o que o alvo novo usa (nunca a medida já limitada). */
export interface InputLine {
  /** A unidade limita a música agora. */
  limited: boolean;
  /** Assinatura da entrada; null enquanto falta identificar algum arquivo. */
  sig: string | null;
  gains: Record<string, number>;
  restGains: Record<string, number>;
  /** A medida guardada, sem deslocar: com limitador, a do original (o "antes" da tela). */
  entry: TrackLevelEntry | null;
  /** A medida da entrada como vale agora (com o ganho de agora); null: precisa medir. */
  level: LevelNow | null;
}

/**
 * A linha da entrada: sem limitador desta unidade, a medida de sempre (trackLoudness); com ele, a
 * medida do original (trackLevelOriginals) pela assinatura da entrada.
 */
export function unitInputLine(
  st: {
    clips: ReadonlyArray<LimitClip>;
    trackLoudness?: Record<string, Record<string, TrackLevelEntry>>;
    trackLevelOriginals?: Record<string, Record<string, TrackLevelEntry>>;
  },
  ctx: UnitContext,
  songId: string,
  rate: number,
  idOf: SourceIdOf,
): InputLine {
  const limited = unitLimits(st.clips, ctx, songId);
  const sig = limited ? inputSigOf(st.clips, ctx, songId, rate, idOf) : structureSig(ctx, songId, st.clips, rate, idOf);
  const gains = measuredGains(ctx, songId, st.clips, 'unit');
  const restGains = measuredGains(ctx, songId, st.clips, 'rest');
  const entry = (limited ? st.trackLevelOriginals : st.trackLoudness)?.[ctx.unitId]?.[songId] ?? null;
  return { limited, sig, gains, restGains, entry, level: levelNow(entry, sig, gains, restGains) };
}
