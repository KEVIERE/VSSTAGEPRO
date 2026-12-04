// Uma música do Controle de volume com limitador, fora da tela (no worker; sem worker, o mesmo
// código roda na tela com pausas). Sem navegador: testado direto no Node.
//
// Passadas, todas janela por janela (só a janela de 5 s fica na memória):
//  A. scan: soma a unidade como ela soa partindo do original (o áudio lido do original, com as
//     envoltórias das outras unidades) e mede o "antes" com o medidor do programa (createMixMeter,
//     o mesmo da análise); junto, o pico real 4x e a potência K por bloco no formato da saída (e, no
//     modo "só esta", o pico do resto e da saída da pasta);
//  solve: o ganho e a envoltória (volumeLimiterCore.solveLimiter);
//  C. measure: mede de novo com o ganho novo e a envoltória (o "depois" e a conferência do teto);
//  B. render: cada clipe inteiro (do começo ao fim do arquivo) × as envoltórias, em 24 bits, mais os
//     picos da onda.
import { createMixMeter, type MixMeter, type MixResult } from './trackLevelRun.ts';
import { INT16_SCALE, mixInto, windowSpan, type PcmChannel, type SongPlan, type WindowPart } from './trackLevelCore.ts';
import {
  BlockPeakStream, BlockPowerStream, ColumnPeaks, applyEnvelope, blockAllowance, encodePcm24, envelopeFrom, solveLimiter,
  type ClipMap, type Envelope,
} from './volumeLimiterCore.ts';

export type OutFormat = 'mono' | 'stereo';

/** Uma envoltória e onde ela cai no arquivo do clipe. */
export interface EnvelopeRef {
  env: Envelope;
  map: ClipMap;
}

export interface SessionSetup {
  plan: SongPlan;
  format: OutFormat;
  block: number;
  /** Abaixo disso (amostra e vizinha) o rastreio não interpola entre amostras (linear). */
  floor: number;
  /** Por clipe do plano (índice): envoltórias que o áudio lido ainda não tem (as das outras unidades). */
  others: EnvelopeRef[][];
}

export interface SolveRequest {
  target: number;
  capDb: number;
  force: boolean;
  /** Teto da envoltória (dBTP), abaixo de -1 pela folga. */
  ceilingDb: number;
  /** Quanto a saída passaria de -1 dBTP com o ganho inteiro, pelo medidor do programa (a decisão do teto igual à prévia). */
  overDb?: number;
}

export interface SessionSolve {
  lufsBefore: number;
  gainDb: number;
  maxDb: number;
  lufsAfter: number;
  capped: boolean;
  shortDb: number;
  /** Null: não precisa limitar. */
  envelope: Envelope | null;
  /** Blocos em que o resto da pasta sozinho já passa do teto (modo "só esta"; o limitador não resolve). */
  restOverBlocks: number;
  /** Blocos em que a saída da pasta já passava do teto no original sem o resto passar sozinho (modo "só esta"). */
  hotBlocks: number;
  /** Segundos da música onde a saída mais passava (0 sem blocos assim). */
  restOverAt: number;
}

/** Teto do rastreio sem interpolar: o pico entre amostras só importa perto do teto depois do ganho. */
export function scanFloorFor(gainHintDb: number | null, ceilingDb: number): number {
  if (gainHintDb === null || !Number.isFinite(gainHintDb)) return 0;
  return Math.min(0.02, Math.pow(10, (ceilingDb - (gainHintDb + 12) - 30) / 20));
}

export class LimiterSession {
  readonly plan: SongPlan;
  readonly format: OutFormat;
  readonly block: number;
  private readonly others: EnvelopeRef[][];
  private readonly withRest: boolean;
  private readonly floor: number;
  // passada A
  private mix: MixMeter | null;
  private unitPeaks: BlockPeakStream | null;
  private restPeaks: BlockPeakStream | null;
  private outPeaks: BlockPeakStream | null;
  private power: BlockPowerStream | null;
  private nextScan = 0;
  private scanned: { c: Float32Array; r: Float32Array | null; y: Float32Array | null; kpow: Float64Array } | null = null;
  // resultado
  private own: Envelope | null = null;
  // passada C
  private check: MixMeter | null = null;
  private checkPlan: SongPlan | null = null;
  private nextCheck = 0;
  // passada B
  private readonly columns = new Map<number, { peaks: ColumnPeaks; channels: number }>();

  constructor(setup: SessionSetup) {
    this.plan = setup.plan;
    this.format = setup.format;
    this.block = setup.block;
    this.floor = setup.floor;
    this.others = setup.others;
    this.withRest = setup.plan.clips.some((c) => c.bus === 1);
    const n = setup.plan.totalFrames;
    const chs = setup.format === 'mono' ? 1 : 2;
    this.mix = createMixMeter(setup.plan);
    this.unitPeaks = new BlockPeakStream(chs, n, setup.block, setup.floor);
    this.power = new BlockPowerStream(chs, n, setup.plan.sampleRate, setup.block);
    this.restPeaks = this.withRest ? new BlockPeakStream(chs, n, setup.block, setup.floor) : null;
    this.outPeaks = this.withRest ? new BlockPeakStream(chs, n, setup.block, setup.floor) : null;
  }

  /** O trecho com as envoltórias que faltam (e a desta unidade, quando `own`), em float. */
  private shaped(parts: ReadonlyArray<WindowPart>, own: boolean): WindowPart[] {
    const plan = this.plan;
    return parts.map((p) => {
      const c = plan.clips[p.clip];
      const refs = [...(this.others[p.clip] ?? [])];
      if (own && this.own && c && c.bus === 0) refs.push({ env: this.own, map: [plan.sampleRate, c.at, c.srcFrame, c.frames] });
      if (!c || refs.length === 0 || p.data.length === 0) return p;
      const n = Math.min(p.frames, p.data[0].length);
      const prod = new Float32Array(n).fill(1);
      let touched = false;
      for (const r of refs) if (applyEnvelope(r.env, r.map, plan.sampleRate, prod, c.srcFrame + p.local, n)) touched = true;
      if (!touched) return p;
      const data = p.data.map((ch) => {
        const scale = ch.BYTES_PER_ELEMENT === 2 ? INT16_SCALE : 1;
        const out = new Float32Array(n);
        for (let i = 0; i < n; i++) out[i] = ch[i] * scale * prod[i];
        return out;
      });
      return { ...p, data };
    });
  }

  private formatChannels(L: Float32Array, R: Float32Array, n: number): Float32Array[] {
    if (this.format === 'stereo') return [L, R];
    const M = new Float32Array(n);
    for (let i = 0; i < n; i++) M[i] = 0.5 * (L[i] + R[i]);
    return [M];
  }

  /** Passada A: uma janela, na ordem. */
  scan(w: number, parts: ReadonlyArray<WindowPart>): void {
    if (!this.mix || !this.unitPeaks || !this.power) throw new Error('rastreio já fechado');
    if (w !== this.nextScan) throw new Error(`janela fora de ordem: ${w}, esperava ${this.nextScan}`);
    this.nextScan++;
    const [from, to] = windowSpan(this.plan, w);
    const n = to - from;
    if (n <= 0) return;
    const shaped = this.shaped(parts, false);
    this.mix.window(w, shaped);
    const mine = shaped.filter((p) => this.plan.clips[p.clip]?.bus !== 1);
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    mixInto(this.plan, mine, L, R);
    const unit = this.formatChannels(L, R, n);
    this.unitPeaks.push(unit, n);
    this.power.push(unit, n);
    if (this.restPeaks && this.outPeaks) {
      const RL = new Float32Array(n);
      const RR = new Float32Array(n);
      mixInto(this.plan, shaped.filter((p) => this.plan.clips[p.clip]?.bus === 1), RL, RR);
      this.restPeaks.push(this.formatChannels(RL, RR, n), n);
      for (let i = 0; i < n; i++) { RL[i] += L[i]; RR[i] += R[i]; }
      this.outPeaks.push(this.formatChannels(RL, RR, n), n);
    }
  }

  /** Fim da passada A: a medida do original (o "antes"). */
  scanEnd(): MixResult {
    if (!this.mix || !this.unitPeaks || !this.power) throw new Error('rastreio já fechado');
    if (this.nextScan !== this.plan.windows) throw new Error('faltaram janelas no rastreio');
    const meter = this.mix.result();
    this.scanned = {
      c: this.unitPeaks.close(),
      r: this.restPeaks ? this.restPeaks.close() : null,
      y: this.outPeaks ? this.outPeaks.close() : null,
      kpow: this.power.close(),
    };
    this.mix = null;
    this.unitPeaks = null;
    this.restPeaks = null;
    this.outPeaks = null;
    this.power = null;
    return meter;
  }

  /** O ganho e a envoltória para o alvo (pode ser chamado de novo com outro teto). */
  solve(q: SolveRequest): SessionSolve {
    const s = this.scanned;
    if (!s) throw new Error('rastreio não terminou');
    const C = Math.pow(10, q.ceilingDb / 20);
    const nb = s.c.length;
    const allowance = new Float32Array(nb);
    let restOverBlocks = 0;
    let hotBlocks = 0;
    let restWorst = 0;
    let restWorstBlock = -1;
    for (let j = 0; j < nb; j++) {
      const c = s.c[j];
      if (s.r && s.y) {
        const r = s.r[j];
        const y = s.y[j];
        if (c > 0 && (r >= C || y > C)) {
          // a saída da pasta já passava do teto neste bloco no original (o resto sozinho, ou os
          // dois juntos): a filha não resolve sem ser esmagada (o resto manda na saída). Ela não
          // piora: o teto do bloco vira o maior entre o teto, a saída de antes e o resto, e a filha
          // nunca é cortada abaixo de como estava
          if (r >= C) restOverBlocks++;
          else hotBlocks++;
          const v = r >= C ? r : y;
          if (v > restWorst) { restWorst = v; restWorstBlock = j; }
          allowance[j] = blockAllowance(y, r, c, Math.max(C, y, r) * 1.0001);
        } else {
          allowance[j] = blockAllowance(y, r, c, C);
        }
      } else {
        allowance[j] = blockAllowance(c, 0, c, C);
      }
    }
    const r = solveLimiter({
      allowance, kpow: s.kpow, sampleRate: this.plan.sampleRate, block: this.block,
      target: q.target, capDb: q.capDb, force: q.force, overDb: q.overDb,
    });
    this.own = r.gains ? envelopeFrom(r.gains, this.block, this.plan.sampleRate) : null;
    return {
      lufsBefore: r.lufsBefore, gainDb: r.gainDb, maxDb: r.maxDb, lufsAfter: r.lufsAfter, capped: r.capped, shortDb: r.shortDb,
      envelope: this.own, restOverBlocks, hotBlocks,
      restOverAt: restWorstBlock >= 0 ? (this.plan.originFrame + restWorstBlock * this.block) / this.plan.sampleRate : 0,
    };
  }

  /** Passada C: começa a medida com a unidade × `gainDb` e a envoltória. */
  checkBegin(gainDb: number): void {
    const k = Math.pow(10, gainDb / 20);
    this.checkPlan = { ...this.plan, clips: this.plan.clips.map((c) => (c.bus === 0 ? { ...c, gain: c.gain * k } : c)) };
    this.check = createMixMeter(this.checkPlan);
    this.nextCheck = 0;
  }

  checkWindow(w: number, parts: ReadonlyArray<WindowPart>): void {
    if (!this.check) throw new Error('conferência não começou');
    if (w !== this.nextCheck) throw new Error(`janela fora de ordem: ${w}, esperava ${this.nextCheck}`);
    this.nextCheck++;
    this.check.window(w, this.shaped(parts, true));
  }

  checkEnd(): MixResult {
    if (!this.check) throw new Error('conferência não começou');
    const r = this.check.result();
    this.check = null;
    return r;
  }

  /** Passada B: começa o arquivo novo do clipe `clip` (índice no plano). */
  renderBegin(clip: number, totalFrames: number, columns: number, channels: number): void {
    this.columns.set(clip, { peaks: new ColumnPeaks(columns, totalFrames), channels: Math.max(1, Math.min(2, channels)) });
  }

  /** Um pedaço do arquivo (quadros `srcFrom` em diante) × as envoltórias, em 24 bits intercalado. */
  renderChunk(clip: number, srcFrom: number, data: ReadonlyArray<PcmChannel>, n: number): ArrayBuffer {
    const col = this.columns.get(clip);
    const c = this.plan.clips[clip];
    if (!col || !c) throw new Error('arquivo não começou');
    const refs = [...(this.others[clip] ?? [])];
    if (this.own && c.bus === 0) refs.push({ env: this.own, map: [this.plan.sampleRate, c.at, c.srcFrame, c.frames] });
    let prod: Float32Array | null = null;
    if (refs.length) {
      const p = new Float32Array(n).fill(1);
      let touched = false;
      for (const r of refs) if (applyEnvelope(r.env, r.map, this.plan.sampleRate, p, srcFrom, n)) touched = true;
      if (touched) prod = p;
    }
    const silent = data.length === 0 ? [new Int16Array(n)] : data;
    const { bytes, abs } = encodePcm24(silent, prod, n, col.channels);
    col.peaks.push(abs, srcFrom, n);
    return bytes;
  }

  /** Fim do arquivo do clipe: os picos da onda. */
  renderEnd(clip: number): number[] {
    const col = this.columns.get(clip);
    this.columns.delete(clip);
    return col ? Array.from(col.peaks.peaks) : [];
  }
}

/** Pedidos aceitos pela sessão (worker ou tela). */
export type SessionCall =
  | { method: 'scan'; args: [number, WindowPart[]] }
  | { method: 'scanEnd'; args: [] }
  | { method: 'solve'; args: [SolveRequest] }
  | { method: 'checkBegin'; args: [number] }
  | { method: 'checkWindow'; args: [number, WindowPart[]] }
  | { method: 'checkEnd'; args: [] }
  | { method: 'renderBegin'; args: [number, number, number, number] }
  | { method: 'renderChunk'; args: [number, number, PcmChannel[], number] }
  | { method: 'renderEnd'; args: [number] };

/** Executa um pedido e diz o que pode ser transferido de volta (sem cópia). */
export function runSessionCall(s: LimiterSession, call: SessionCall): { value: unknown; transfer: Transferable[] } {
  switch (call.method) {
    case 'scan': s.scan(call.args[0], call.args[1]); return { value: true, transfer: [] };
    case 'scanEnd': return { value: s.scanEnd(), transfer: [] };
    case 'solve': return { value: s.solve(call.args[0]), transfer: [] };
    case 'checkBegin': s.checkBegin(call.args[0]); return { value: true, transfer: [] };
    case 'checkWindow': s.checkWindow(call.args[0], call.args[1]); return { value: true, transfer: [] };
    case 'checkEnd': return { value: s.checkEnd(), transfer: [] };
    case 'renderBegin': s.renderBegin(call.args[0], call.args[1], call.args[2], call.args[3]); return { value: true, transfer: [] };
    case 'renderChunk': {
      const bytes = s.renderChunk(call.args[0], call.args[1], call.args[2], call.args[3]);
      return { value: bytes, transfer: [bytes] };
    }
    case 'renderEnd': return { value: s.renderEnd(call.args[0]), transfer: [] };
    default: throw new Error('pedido desconhecido');
  }
}
