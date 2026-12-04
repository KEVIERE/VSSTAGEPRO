// Medida de uma música do Controle de volume, janela por janela, sem depender do navegador:
//  - createMixMeter(plan): soma as partes de cada janela (ganho, fades e pans) e mede (o mesmo
//    código roda no worker e, sem worker, na tela). No modo "só esta" soma também o resto da
//    pasta à parte e mede o pico real da saída da pasta e do resto;
//  - runSongMeasure: lê as partes de cada janela em paralelo, manda para o medidor com no máximo
//    uma janela em voo (enquanto o medidor calcula, a próxima já está sendo lida) e para entre as
//    janelas quando pedem (Play, projeto trocado). Um clipe que não abre derruba a música inteira:
//    medida sem um pedaço da trilha estaria errada.
import { PeakMeter, StereoMeter, type MeterResult } from './streamLoudness.ts';
import { mixInto, windowRequests, windowSpan, type PartRequest, type PcmChannel, type SongPlan, type WindowPart } from './trackLevelCore.ts';

export type FailureKind = 'missing' | 'unreadable' | 'format' | 'memory';

/** A música não pôde ser medida por causa de um clipe. */
export class MeasureFailure extends Error {
  readonly kind: FailureKind;
  readonly clipId: string | null;
  constructor(kind: FailureKind, clipId: string | null, message?: string) {
    super(message ?? kind);
    this.name = 'MeasureFailure';
    this.kind = kind;
    this.clipId = clipId;
  }
}

export function abortError(): Error {
  const e = new Error('Análise pausada');
  e.name = 'AbortError';
  return e;
}

export const isAbort = (err: unknown) => (err as { name?: string } | null)?.name === 'AbortError';

/** Pico real (linear) de L e R (S) e da soma mono (M). */
export interface PeakPair { peakS: number; peakM: number }

/**
 * Medida da unidade e, no modo "só esta", o pico da saída da pasta (a filha mais o resto) e do
 * resto sozinho, no trecho da filha. Na pasta inteira out e rest ficam null: a saída é a unidade.
 */
export interface MixResult extends MeterResult {
  out: PeakPair | null;
  rest: PeakPair | null;
}

export interface MixMeter {
  /** Uma janela, na ordem. Sem partes: silêncio. */
  window(w: number, parts: ReadonlyArray<WindowPart>): void;
  result(): MixResult;
}

export function createMixMeter(plan: SongPlan): MixMeter {
  const meter = new StereoMeter(plan.sampleRate);
  const withRest = plan.clips.some((c) => c.bus === 1);
  const out = withRest ? new PeakMeter() : null;
  const rest = withRest ? new PeakMeter() : null;
  let next = 0;
  return {
    window(w, parts) {
      if (w !== next) throw new Error(`janela fora de ordem: ${w}, esperava ${next}`);
      next++;
      const [from, to] = windowSpan(plan, w);
      const n = to - from;
      if (n <= 0) return;
      const mine = withRest ? parts.filter((p) => plan.clips[p.clip]?.bus !== 1) : parts;
      const others = withRest ? parts.filter((p) => plan.clips[p.clip]?.bus === 1) : [];
      let L: Float32Array | null = null;
      let R: Float32Array | null = null;
      if (mine.length > 0) {
        L = new Float32Array(n);
        R = new Float32Array(n);
        mixInto(plan, mine, L, R);
        meter.push(L, R, n);
      } else {
        meter.silence(n);
      }
      if (!out || !rest) return;
      if (others.length === 0) {
        rest.silence(n);
        if (L && R) out.push(L, R, n);
        else out.silence(n);
        return;
      }
      const RL = new Float32Array(n);
      const RR = new Float32Array(n);
      mixInto(plan, others, RL, RR);
      rest.push(RL, RR, n);
      if (L && R) {
        // saída da pasta: a filha mais o resto (L e R da filha já foram medidos, podem ser somados)
        for (let i = 0; i < n; i++) { L[i] += RL[i]; R[i] += RR[i]; }
        out.push(L, R, n);
      } else {
        out.push(RL, RR, n);
      }
    },
    result: () => ({ ...meter.result(), out: out ? out.result() : null, rest: rest ? rest.result() : null }),
  };
}

/** Onde as janelas são medidas (worker ou a própria tela). */
export interface MeterPort {
  /** Resolve quando a janela foi medida (o "ack"). */
  window(w: number, parts: WindowPart[]): Promise<void>;
  end(): Promise<MixResult>;
  abort(): void;
}

/** O medidor na própria tela, com uma pausa entre as janelas para a tela respirar. */
export function localMeterPort(plan: SongPlan, breathe?: () => Promise<void>): MeterPort {
  const m = createMixMeter(plan);
  return {
    async window(w, parts) {
      m.window(w, parts);
      if (breathe) await breathe();
    },
    end: async () => m.result(),
    abort: () => { /* nada guardado */ },
  };
}

/** Lê um trecho de clipe: 1 ou 2 canais. Lança MeasureFailure quando não dá. */
export type PartReader = (req: PartRequest) => Promise<PcmChannel[]>;

export async function runSongMeasure(o: {
  plan: SongPlan;
  read: PartReader;
  meter: MeterPort;
  shouldStop: () => boolean;
}): Promise<MixResult> {
  const { plan, read, meter, shouldStop } = o;
  let inflight: Promise<void> | null = null;
  try {
    for (let w = 0; w < plan.windows; w++) {
      if (shouldStop()) throw abortError();
      const parts = await Promise.all(windowRequests(plan, w).map(async (q): Promise<WindowPart> => {
        const data = await read(q);
        if (!data || data.length === 0) throw new MeasureFailure('unreadable', q.clipId);
        return { clip: q.clip, local: q.local, offset: q.offset, frames: q.frames, data };
      }));
      if (inflight) await inflight;
      if (shouldStop()) throw abortError();
      inflight = meter.window(w, parts);
      inflight.catch(() => { /* quem espera trata */ });
    }
    if (inflight) await inflight;
    return await meter.end();
  } catch (err) {
    meter.abort();
    throw err;
  }
}

/** Os buffers das partes, sem repetir (mono usa o mesmo canal dos dois lados): para transferir ao worker. */
export function transferList(parts: ReadonlyArray<WindowPart>): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  for (const p of parts) for (const ch of p.data) if (ch.buffer instanceof ArrayBuffer) seen.add(ch.buffer);
  return [...seen];
}
