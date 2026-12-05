// Cliente do worker de análise (src/workers/analysis.worker.ts): o loudness/pico do "volume
// igual" e a IA de tom saem da thread da tela. Esses dois são trabalho de fundo e nunca rodam
// aqui: se o worker cair ou não abrir, outro abre depois de analysisTiming.retryMs e o pedido é
// refeito. Antes, uma falha só passava toda medida seguinte para a tela, inteira e sem parar no
// Play, até fechar o programa. Só a estrutura (botão das regiões, pedido pela pessoa) ainda faz
// a conta aqui quando o último worker caiu.
import { analyze, type AnalysisRequest, type AnalysisResponse } from '@/lib/analysisCore';
import type { StructureModel, StructureSection } from '@/lib/songStructure';
import { copyFloat32, type WorkStep } from '@/lib/workSlicer';

// Sem pedido por esse tempo, o worker é fechado e a memória dele volta.
const IDLE_TERMINATE_MS = 30_000;

/** Tempos do worker. Só os testes mudam estes valores. */
export const analysisTiming = {
  /** Worker que caiu ou não abriu: espera isto antes de abrir outro (não fica abrindo sem parar). */
  retryMs: 10_000,
  /** Enquanto espera, reconfere o Play a cada isto. */
  pollMs: 250,
};
/** Pedido de fundo: vezes no worker (o que caiu no meio é refeito uma vez, num worker novo). */
const BACKGROUND_TRIES = 2;
const WORKER_DOWN = 'worker_error';

let worker: Worker | null = null;
/** O último worker caiu (ou não abriu) e nenhum respondeu depois. */
let broken = false;
let brokenAt = Number.NEGATIVE_INFINITY;
let nextId = 1;
let idleTimer: number | null = null;
const pending = new Map<number, { resolve: (r: AnalysisResponse) => void }>();

function failAll(error: string) {
  for (const [id, p] of pending) p.resolve({ id, ok: false, error });
  pending.clear();
}

function terminate() {
  if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
  worker?.terminate();
  worker = null;
}

function scheduleIdle() {
  if (idleTimer !== null) clearTimeout(idleTimer);
  if (pending.size > 0) return;
  idleTimer = window.setTimeout(() => {
    idleTimer = null;
    if (pending.size === 0) terminate();
  }, IDLE_TERMINATE_MS);
}

function markBroken() {
  broken = true;
  brokenAt = performance.now();
}

/** O worker caiu há pouco: o próximo só abre depois de retryMs. */
function resting(): boolean {
  return broken && performance.now() - brokenAt < analysisTiming.retryMs;
}

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined' || resting()) return null;
  if (worker) return worker;
  try {
    const w = new Worker(new URL('@/workers/analysis.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<AnalysisResponse>) => {
      // um worker respondeu: a estrutura volta a usar o worker
      broken = false;
      const p = pending.get(ev.data.id);
      if (!p) return;
      pending.delete(ev.data.id);
      p.resolve(ev.data);
      scheduleIdle();
    };
    w.onerror = () => {
      // os canais já foram transferidos para o worker: estes pedidos falham. Os de fundo são
      // refeitos uma vez num worker novo, a partir do AudioBuffer (ver inWorker)
      markBroken();
      failAll(WORKER_DOWN);
      terminate();
    };
    worker = w;
    return w;
  } catch {
    markBroken();
    return null;
  }
}

// O AudioBuffer continua dono da memória dele: vai uma cópia, transferida (sem copiar de novo).
// Com step, a cópia vai em pedaços (a música inteira de uma vez segurava a tela uns 50 ms) e
// para no Play.
async function copyChannels(buf: AudioBuffer, step?: WorkStep): Promise<Float32Array[]> {
  if (!step) return Array.from({ length: buf.numberOfChannels }, (_, c) => new Float32Array(buf.getChannelData(c)));
  const out: Float32Array[] = [];
  for (let c = 0; c < buf.numberOfChannels; c++) out.push(await copyFloat32(buf.getChannelData(c), step));
  return out;
}

/** Cada tipo de pedido sem o número (o Omit comum juntaria os tipos e perderia os campos de cada um). */
type NewRequest = AnalysisRequest extends infer R ? (R extends AnalysisRequest ? Omit<R, 'id'> : never) : never;

/**
 * onScreen: sem worker, faz a conta aqui (só o que a pessoa pediu; o último worker caiu e ela não
 * arrisca outro com os canais dentro). Sem onScreen, devolve WORKER_DOWN.
 */
function run(req: NewRequest, onScreen: boolean): Promise<AnalysisResponse> {
  const id = nextId++;
  const full = { ...req, id } as AnalysisRequest;
  const here = (): AnalysisResponse => (onScreen ? analyze(full) : { id, ok: false, error: WORKER_DOWN });
  const w = onScreen && broken ? null : getWorker();
  if (!w) return Promise.resolve(here());
  if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
  return new Promise((resolve) => {
    pending.set(id, { resolve });
    try {
      w.postMessage(full, full.channels.map((ch) => ch.buffer));
    } catch {
      pending.delete(id);
      resolve(here());
    }
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * Pedido de fundo (volume igual, tom): só no worker. Worker caído: espera abrir outro (o step
 * para a espera no Play, com AbortError) e refaz a partir do AudioBuffer, que continua inteiro.
 * Caiu de novo: devolve o erro (o vigia marca a falha pela assinatura do áudio).
 */
async function inWorker(buf: AudioBuffer, step: WorkStep | undefined, make: (channels: Float32Array[]) => NewRequest): Promise<AnalysisResponse> {
  let res: AnalysisResponse = { id: 0, ok: false, error: WORKER_DOWN };
  if (typeof Worker === 'undefined') return res;
  for (let i = 0; i < BACKGROUND_TRIES; i++) {
    while (resting()) {
      await sleep(analysisTiming.pollMs);
      await step?.();
    }
    res = await run(make(await copyChannels(buf, step)), false);
    if (res.ok || res.error !== WORKER_DOWN) break;
  }
  return res;
}

/** Loudness integrado (LUFS) e pico real do mix, calculados fora da thread da tela. */
export async function analyzeLoudness(buf: AudioBuffer, step?: WorkStep): Promise<{ lufs: number; peak: number }> {
  const res = await inWorker(buf, step, (channels) => ({ kind: 'loudness', channels, sampleRate: buf.sampleRate }));
  if (!res.ok) throw new Error(res.error);
  if (res.kind !== 'loudness') throw new Error('analysis_mismatch');
  return { lufs: res.lufs, peak: res.peak };
}

/** Tom da música pelo mix melódico, calculado fora da thread da tela. */
export async function analyzeKey(buf: AudioBuffer, step?: WorkStep): Promise<{ key: string; confident: boolean } | null> {
  const res = await inWorker(buf, step, (channels) => ({ kind: 'key', channels, sampleRate: buf.sampleRate }));
  if (!res.ok) throw new Error(res.error);
  if (res.kind !== 'key') throw new Error('analysis_mismatch');
  return res.key;
}

/** Estrutura da música (regiões automáticas), fora da thread da tela. Os canais vão transferidos. */
export async function analyzeSongStructure(
  audio: { mix: Float32Array; voice: Float32Array | null; solos: Float32Array | null; sampleRate: number },
  edges: number[],
  model: StructureModel | null,
): Promise<StructureSection[]> {
  const channels = [audio.mix];
  const voiceAt = audio.voice ? channels.push(audio.voice) - 1 : -1;
  const solosAt = audio.solos ? channels.push(audio.solos) - 1 : -1;
  const res = await run({ kind: 'structure', channels, sampleRate: audio.sampleRate, edges, voiceAt, solosAt, model }, true);
  if (!res.ok) throw new Error(res.error);
  if (res.kind !== 'structure') throw new Error('analysis_mismatch');
  return res.sections;
}
