// Medidor do Controle de volume por trilha: recebe o sinal da trilha já somado e com pan (L e R,
// do jeito que sai do canal da pasta), em pedaços de qualquer tamanho, e mede numa passada só as
// duas saídas possíveis do canal:
//  - estéreo (par da placa ou Master estéreo): ITU-R BS.1770-4, L e R com peso 1;
//  - mono (saída mono da placa, Master mono, LR mágico): 0,5·(L+R), a soma que o Web Audio faz
//    quando um canal estéreo entra numa saída de um canal só.
// Loudness integrado com os dois portões da norma (-70 LUFS absoluto e -10 LU relativo), blocos de
// 400 ms a cada 100 ms: o silêncio não conta, então a trilha que toca 30 s numa música de 5 min é
// medida pelo trecho em que toca. O filtro K é linear: a soma mono filtrada é 0,5·(zL+zR), sem
// filtrar de novo.
// Pico real (dBTP) de L, de R e da soma mono, em dois passos:
//  1. rastreio: entre cada par de amostras perto do maior pico, 3 pontos de uma sobreamostragem 4x
//     (32 taps por fase, Kaiser 10). Ele lê no máximo 1,63 dB abaixo do passo fino (seno de 20 kHz
//     a 44,1 kHz; ruído e pratos, 0,7 dB). Com 1,7 dB de folga, nenhum ponto que possa passar do
//     maior pico fica de fora;
//  2. passo fino, só nesses candidatos: 8x (64 taps por fase, Kaiser 10) e, perto do maior pico,
//     refino em 1/64 de amostra, com a posição do maior pico. Contra uma referência fina (512 taps,
//     64 fases), em ruído com conteúdo até 20 kHz (o caso mais difícil): erro de até 0,04 dB a
//     44,1 kHz e 0,01 dB a 48 kHz.
// O rastreio deixa o passo fino para poucos pontos: num sinal denso (crista de 6,5 dB) a conta do
// pico ficou cerca de 5 vezes mais rápida, com o mesmo resultado.
// Sem dependências do navegador: roda no worker, na tela (reserva) e nos testes do Node.
import { kWeighting, makeTpKernel, type Biquad } from './loudness.ts';

export const TP_OVERSAMPLE = 8;
export const TP_TAPS_PER_PHASE = 64;
export const TP_KAISER_BETA = 10;
/** Refino perto do maior pico: cada passo da grade 8x vira 8 (1/64 de amostra). */
export const TP_REFINE = 8;
/** Rastreio dos candidatos: 4x, 32 taps por fase, Kaiser 10. */
export const TP_SCAN_OVERSAMPLE = 4;
export const TP_SCAN_TAPS = 32;
export const TP_SCAN_BETA = 10;
/**
 * Folga do rastreio (dB): ele lê no máximo 1,63 dB abaixo do passo fino (seno de 20 kHz a
 * 44,1 kHz). Ponto que o rastreio põe mais que isto abaixo do maior pico não pode passar dele.
 */
export const TP_SCAN_MARGIN_DB = 1.7;
/** Só vale interpolar entre amostras onde o sinal já passa desta fração do maior pico. */
const TP_THRESHOLD = 0.5;
/**
 * O refino só sobe o valor da grade 8x em até 0,17 dB (conteúdo em meia taxa de amostragem):
 * abaixo de 0,26 dB do maior pico (0,97) não pode passar dele.
 */
const TP_REFINE_NEAR = 0.97;
/** Portão absoluto da norma (LUFS). */
export const ABSOLUTE_GATE_LUFS = -70;

const OS = TP_OVERSAMPLE;
const KERNEL = makeTpKernel(TP_TAPS_PER_PHASE, OS, TP_KAISER_BETA);
/** As 3 fases do rastreio intercaladas (t·3 + fase), para uma volta só nos taps. */
const SCAN = (() => {
  const k = makeTpKernel(TP_SCAN_TAPS, TP_SCAN_OVERSAMPLE, TP_SCAN_BETA);
  const out = new Float64Array(TP_SCAN_TAPS * 3);
  for (let t = 0; t < TP_SCAN_TAPS; t++) for (let p = 1; p <= 3; p++) out[t * 3 + p - 1] = k[p][t];
  return out;
})();
const SCAN_HALF = TP_SCAN_TAPS / 2;
const SCAN_CAND = Math.pow(10, -TP_SCAN_MARGIN_DB / 20);
const FINE = makeTpKernel(TP_TAPS_PER_PHASE, OS * TP_REFINE, TP_KAISER_BETA);
const FINE_STEPS = OS * TP_REFINE;
const TAPS = TP_TAPS_PER_PHASE;
const HALF = TAPS / 2;
const ZERO_PAD = new Float32Array(TAPS * 2);

const loudnessOf = (power: number) => -0.691 + 10 * Math.log10(power);
/** Potência média de um bloco no portão absoluto. */
const ABS_GATE_POWER = Math.pow(10, (ABSOLUTE_GATE_LUFS + 0.691) / 10);

export interface MeterResult {
  /** Loudness integrado da saída estéreo (LUFS); -Infinity sem nada acima dos portões. */
  lufsS: number;
  /** Loudness integrado da saída mono 0,5·(L+R) (LUFS). */
  lufsM: number;
  /** Pico real de L e R (linear): o maior dos dois. */
  peakS: number;
  /** Pico real da soma mono (linear). */
  peakM: number;
  /** Quadro (desde o começo do que foi medido) do maior pico; -1 sem sinal. */
  peakFrameS: number;
  peakFrameM: number;
  /** Segundos que passaram pelos portões (blocos aprovados × 0,1 s, saída estéreo). */
  activeSec: number;
  /** Menos de 400 ms no total: um bloco só, com o portão de -70. */
  short: boolean;
  /** Quadros recebidos. */
  frames: number;
}

/**
 * Pico real de um canal em fluxo. Antes do começo e depois do fim o sinal é silêncio (é o que sai
 * do canal antes do primeiro clipe e depois do último), então a interpolação também vale na borda.
 * Guarda a cauda do pedaço anterior para interpolar na emenda: pedaços de qualquer tamanho dão o
 * mesmo resultado.
 */
export class TruePeakStream {
  /** Maior valor (amostra ou entre amostras), linear. */
  peak = 0;
  /** Quadro do maior valor. */
  frame = -1;
  /** Posições que passaram pelo rastreio 4x e pelo passo fino (para os testes medirem o trabalho). */
  scanned = 0;
  refined = 0;
  /** As últimas TAPS-1 amostras recebidas (começa com o silêncio de antes do começo). */
  private hist = new Float32Array(TAPS - 1);
  /** Amostras já recebidas. */
  private seen = 0;
  /** Próxima posição a interpolar (entre a amostra g e g+1). */
  private next = -HALF;
  private closed = false;
  /** false: só a maior amostra (sem interpolar). */
  private readonly interpolate: boolean;

  constructor(interpolate = true) {
    this.interpolate = interpolate;
  }

  push(x: Float32Array, n: number): void {
    if (n <= 0 || this.closed) return;
    // As amostras do pedaço entram primeiro: o limiar e o rastreio comparam com o maior valor já
    // visto (amostra ou entre amostras). Pular um ponto que fica abaixo dele não muda o resultado,
    // então pedaços de qualquer tamanho dão o mesmo pico.
    let peak = this.peak;
    let frame = this.frame;
    for (let i = 0; i < n; i++) {
      const v = x[i] < 0 ? -x[i] : x[i];
      if (v > peak) { peak = v; frame = this.seen + i; }
    }
    const end = this.seen + n;
    // a posição g usa as amostras g-HALF+1 .. g+HALF
    const last = end - 1 - HALF;
    if (this.interpolate && last >= this.next) {
      // tudo em zero até aqui: entre as amostras também dá zero
      if (peak > 0) {
        const H = TAPS - 1;
        const base = this.seen - H;
        const ext = new Float32Array(H + n);
        ext.set(this.hist, 0);
        ext.set(n === x.length ? x : x.subarray(0, n), H);
        let scanned = 0;
        let refined = 0;
        for (let g = this.next; g <= last; g++) {
          const j = g - base;
          const a0 = ext[j] < 0 ? -ext[j] : ext[j];
          const a1 = ext[j + 1] < 0 ? -ext[j + 1] : ext[j + 1];
          const top = a0 >= a1 ? a0 : a1;
          if (top < peak * TP_THRESHOLD) continue;
          // 1. rastreio 4x: os 3 pontos entre as amostras numa volta só
          scanned++;
          const r0 = j - SCAN_HALF + 1;
          let q1 = 0, q2 = 0, q3 = 0;
          for (let t = 0, k = 0; t < TP_SCAN_TAPS; t++, k += 3) {
            const v = ext[r0 + t];
            q1 += v * SCAN[k];
            q2 += v * SCAN[k + 1];
            q3 += v * SCAN[k + 2];
          }
          let est = top;
          if (q1 > est || -q1 > est) est = q1 < 0 ? -q1 : q1;
          if (q2 > est || -q2 > est) est = q2 < 0 ? -q2 : q2;
          if (q3 > est || -q3 > est) est = q3 < 0 ? -q3 : q3;
          if (est < peak * SCAN_CAND) continue;
          // 2. passo fino
          refined++;
          const s0 = j - HALF + 1;
          // grade 8x entre as amostras g e g+1 (ponto 0 = amostra g, ponto OS = amostra g+1)
          let best = a0 >= a1 ? a0 : a1;
          let bp = a0 >= a1 ? 0 : OS;
          for (let p = 1; p < OS; p++) {
            const h = KERNEL[p];
            let acc = 0;
            for (let t = 0; t < TAPS; t++) acc += ext[s0 + t] * h[t];
            const a = acc < 0 ? -acc : acc;
            if (a > best) { best = a; bp = p; }
          }
          if (best > peak * TP_REFINE_NEAR) {
            // perto do maior pico: o topo está entre os vizinhos do melhor ponto da grade
            const lo = Math.max(1, (bp - 1) * TP_REFINE + 1);
            const hi = Math.min(FINE_STEPS - 1, (bp + 1) * TP_REFINE - 1);
            for (let q = lo; q <= hi; q++) {
              if (q % TP_REFINE === 0) continue;
              const h = FINE[q];
              let acc = 0;
              for (let t = 0; t < TAPS; t++) acc += ext[s0 + t] * h[t];
              const a = acc < 0 ? -acc : acc;
              if (a > best) best = a;
            }
          }
          if (best > peak) { peak = best; frame = g < 0 ? 0 : g; }
        }
        this.scanned += scanned;
        this.refined += refined;
      }
      this.next = last + 1;
    }
    // cauda: as últimas TAPS-1 amostras
    const H = TAPS - 1;
    if (n >= H) {
      this.hist.set(x.subarray(n - H, n), 0);
    } else {
      this.hist.copyWithin(0, n, H);
      this.hist.set(x.subarray(0, n), H - n);
    }
    this.seen = end;
    this.peak = peak;
    this.frame = frame;
  }

  /** n amostras de silêncio, sem fazer a conta onde ela daria zero. */
  silence(n: number): void {
    if (n <= 0 || this.closed) return;
    const pad = Math.min(n, ZERO_PAD.length);
    this.push(ZERO_PAD, pad);
    const rest = n - pad;
    if (rest <= 0) return;
    // daqui em diante só há zeros em volta: entre as amostras também dá zero
    this.seen += rest;
    this.hist.fill(0);
    this.next = this.seen - HALF;
  }

  /** Fim do sinal: o silêncio depois do último clipe fecha as últimas posições. */
  close(): void {
    if (this.closed) return;
    this.push(ZERO_PAD, TAPS);
    this.closed = true;
  }
}

interface FilterState { x1: number; x2: number; y1: number; y2: number }
const freshState = (): FilterState => ({ x1: 0, x2: 0, y1: 0, y2: 0 });

/** Medidor de L e R já com pan (saída estéreo) e da soma mono, na mesma passada. */
export class StereoMeter {
  readonly sampleRate: number;
  private readonly shelf: Biquad;
  private readonly hp: Biquad;
  private sL = freshState();
  private hL = freshState();
  private sR = freshState();
  private hR = freshState();
  /** Quadros de cada trecho de 100 ms; o bloco de 400 ms tem 4 trechos. */
  private readonly hop: number;
  private segS: number[] = [];
  private segM: number[] = [];
  private accS = 0;
  private accM = 0;
  private fill = 0;
  private totalS = 0;
  private totalM = 0;
  private frames = 0;
  private readonly tpL: TruePeakStream;
  private readonly tpR: TruePeakStream;
  private readonly tpM: TruePeakStream;
  private done = false;

  /**
   * `truePeak: false` mede o pico só nas amostras, sem interpolar: serve aos testes longos de
   * loudness (sinais da EBU Tech 3341), onde o pico real não é o que se confere. A análise do
   * programa sempre mede o pico real.
   */
  constructor(sampleRate: number, opts?: { truePeak?: boolean }) {
    this.sampleRate = sampleRate;
    const tp = opts?.truePeak !== false;
    this.tpL = new TruePeakStream(tp);
    this.tpR = new TruePeakStream(tp);
    this.tpM = new TruePeakStream(tp);
    [this.shelf, this.hp] = kWeighting(sampleRate);
    this.hop = Math.max(1, Math.round(0.1 * sampleRate));
  }

  /** Um pedaço: L e R em float (-1..1), já com ganho, fades e pan. */
  push(L: Float32Array, R: Float32Array, n = Math.min(L.length, R.length)): void {
    if (n <= 0 || this.done) return;
    const M = new Float32Array(n);
    for (let i = 0; i < n; i++) M[i] = 0.5 * (L[i] + R[i]);
    this.tpL.push(L, n);
    this.tpR.push(R, n);
    this.tpM.push(M, n);
    const a = this.shelf;
    const b = this.hp;
    const sL = this.sL, hL = this.hL, sR = this.sR, hR = this.hR;
    let lx1 = sL.x1, lx2 = sL.x2, ly1 = sL.y1, ly2 = sL.y2;
    let lu1 = hL.x1, lu2 = hL.x2, lv1 = hL.y1, lv2 = hL.y2;
    let rx1 = sR.x1, rx2 = sR.x2, ry1 = sR.y1, ry2 = sR.y2;
    let ru1 = hR.x1, ru2 = hR.x2, rv1 = hR.y1, rv2 = hR.y2;
    let accS = this.accS, accM = this.accM, fill = this.fill;
    let totalS = this.totalS, totalM = this.totalM;
    const hop = this.hop;
    for (let i = 0; i < n; i++) {
      const l = L[i];
      const yl = a.b0 * l + a.b1 * lx1 + a.b2 * lx2 - a.a1 * ly1 - a.a2 * ly2;
      lx2 = lx1; lx1 = l; ly2 = ly1; ly1 = yl;
      const zl = b.b0 * yl + b.b1 * lu1 + b.b2 * lu2 - b.a1 * lv1 - b.a2 * lv2;
      lu2 = lu1; lu1 = yl; lv2 = lv1; lv1 = zl;
      const r = R[i];
      const yr = a.b0 * r + a.b1 * rx1 + a.b2 * rx2 - a.a1 * ry1 - a.a2 * ry2;
      rx2 = rx1; rx1 = r; ry2 = ry1; ry1 = yr;
      const zr = b.b0 * yr + b.b1 * ru1 + b.b2 * ru2 - b.a1 * rv1 - b.a2 * rv2;
      ru2 = ru1; ru1 = yr; rv2 = rv1; rv1 = zr;
      const eS = zl * zl + zr * zr;
      const zm = 0.5 * (zl + zr);
      const eM = zm * zm;
      accS += eS; accM += eM;
      totalS += eS; totalM += eM;
      if (++fill === hop) {
        this.segS.push(accS);
        this.segM.push(accM);
        accS = 0; accM = 0; fill = 0;
      }
    }
    sL.x1 = lx1; sL.x2 = lx2; sL.y1 = ly1; sL.y2 = ly2;
    hL.x1 = lu1; hL.x2 = lu2; hL.y1 = lv1; hL.y2 = lv2;
    sR.x1 = rx1; sR.x2 = rx2; sR.y1 = ry1; sR.y2 = ry2;
    hR.x1 = ru1; hR.x2 = ru2; hR.y1 = rv1; hR.y2 = rv2;
    this.accS = accS; this.accM = accM; this.fill = fill;
    this.totalS = totalS; this.totalM = totalM;
    this.frames += n;
  }

  /**
   * n quadros de silêncio (trecho sem clipe da trilha). O primeiro segundo passa pelo filtro, para
   * a cauda dele terminar; depois o filtro já está em zero e o resto só conta tempo.
   */
  silence(n: number): void {
    if (n <= 0 || this.done) return;
    const ring = Math.min(n, this.sampleRate);
    for (let done = 0; done < ring;) {
      const k = Math.min(ring - done, 1 << 14);
      const z = new Float32Array(k);
      this.push(z, z, k);
      done += k;
    }
    const rest = n - ring;
    if (rest <= 0) return;
    for (const st of [this.sL, this.hL, this.sR, this.hR]) { st.x1 = 0; st.x2 = 0; st.y1 = 0; st.y2 = 0; }
    this.tpL.silence(rest);
    this.tpR.silence(rest);
    this.tpM.silence(rest);
    let left = rest;
    // completa o trecho de 100 ms em andamento e conta os trechos inteiros de silêncio
    const toFill = Math.min(left, this.hop - this.fill);
    this.fill += toFill;
    left -= toFill;
    if (this.fill === this.hop) {
      this.segS.push(this.accS);
      this.segM.push(this.accM);
      this.accS = 0; this.accM = 0; this.fill = 0;
      const whole = Math.floor(left / this.hop);
      for (let i = 0; i < whole; i++) { this.segS.push(0); this.segM.push(0); }
      left -= whole * this.hop;
      this.fill = left;
    }
    this.frames += rest;
  }

  /** Encerra a medida (o que vier depois é ignorado) e devolve o resultado. */
  result(): MeterResult {
    if (!this.done) {
      this.done = true;
      this.tpL.close();
      this.tpR.close();
      this.tpM.close();
    }
    const tpS = this.tpL.peak >= this.tpR.peak ? this.tpL : this.tpR;
    const base = {
      peakS: tpS.peak,
      peakM: this.tpM.peak,
      peakFrameS: tpS.peak > 0 ? tpS.frame : -1,
      peakFrameM: this.tpM.peak > 0 ? this.tpM.frame : -1,
      frames: this.frames,
    };
    if (this.frames === 0) return { ...base, lufsS: -Infinity, lufsM: -Infinity, activeSec: 0, short: false };
    if (this.segS.length < 4) {
      // trecho curto: um bloco só com o que existe, com o portão absoluto
      const gateShort = (total: number) => {
        const p = total / this.frames;
        return p > ABS_GATE_POWER ? loudnessOf(p) : -Infinity;
      };
      const lufsS = gateShort(this.totalS);
      return { ...base, lufsS, lufsM: gateShort(this.totalM), activeSec: Number.isFinite(lufsS) ? this.frames / this.sampleRate : 0, short: true };
    }
    const s = gatedLoudness(this.segS, this.hop);
    const m = gatedLoudness(this.segM, this.hop);
    return { ...base, lufsS: s.lufs, lufsM: m.lufs, activeSec: (s.count * this.hop) / this.sampleRate, short: false };
  }

  /** Trabalho do pico real até aqui (posições rastreadas e com passo fino), dos 3 canais. */
  work(): { scanned: number; refined: number } {
    const all = [this.tpL, this.tpR, this.tpM];
    return {
      scanned: all.reduce((s, t) => s + t.scanned, 0),
      refined: all.reduce((s, t) => s + t.refined, 0),
    };
  }
}

/**
 * Só o pico real de um sinal estéreo (L, R e a soma mono 0,5·(L+R)), sem loudness. Mede a saída
 * da pasta e o resto da pasta quando o Controle de volume trabalha numa trilha filha: o teto de
 * -1 dBTP vale para o que sai da pasta, não para a filha sozinha.
 */
export class PeakMeter {
  private readonly tpL = new TruePeakStream(true);
  private readonly tpR = new TruePeakStream(true);
  private readonly tpM = new TruePeakStream(true);
  private done = false;

  push(L: Float32Array, R: Float32Array, n = Math.min(L.length, R.length)): void {
    if (n <= 0 || this.done) return;
    const M = new Float32Array(n);
    for (let i = 0; i < n; i++) M[i] = 0.5 * (L[i] + R[i]);
    this.tpL.push(L, n);
    this.tpR.push(R, n);
    this.tpM.push(M, n);
  }

  silence(n: number): void {
    if (n <= 0 || this.done) return;
    this.tpL.silence(n);
    this.tpR.silence(n);
    this.tpM.silence(n);
  }

  /** Encerra e devolve os picos (linear): peakS = maior de L e R, peakM = soma mono. */
  result(): { peakS: number; peakM: number } {
    if (!this.done) {
      this.done = true;
      this.tpL.close();
      this.tpR.close();
      this.tpM.close();
    }
    return { peakS: Math.max(this.tpL.peak, this.tpR.peak), peakM: this.tpM.peak };
  }
}

/** Blocos de 4 trechos (400 ms, passo de 100 ms), portão absoluto e relativo (BS.1770-4). */
function gatedLoudness(segs: number[], hop: number): { lufs: number; count: number } {
  const blocks = segs.length - 3;
  if (blocks <= 0) return { lufs: -Infinity, count: 0 };
  const div = 4 * hop;
  const power = new Float64Array(blocks);
  for (let b = 0; b < blocks; b++) power[b] = (segs[b] + segs[b + 1] + segs[b + 2] + segs[b + 3]) / div;
  let sum = 0;
  let count = 0;
  for (let b = 0; b < blocks; b++) if (power[b] > ABS_GATE_POWER) { sum += power[b]; count++; }
  if (count === 0) return { lufs: -Infinity, count: 0 };
  // portão relativo: 10 LU abaixo da média dos blocos que passaram no absoluto
  const relative = (sum / count) * Math.pow(10, -10 / 10);
  sum = 0;
  count = 0;
  for (let b = 0; b < blocks; b++) if (power[b] > ABS_GATE_POWER && power[b] > relative) { sum += power[b]; count++; }
  return count === 0 ? { lufs: -Infinity, count: 0 } : { lufs: loudnessOf(sum / count), count };
}
