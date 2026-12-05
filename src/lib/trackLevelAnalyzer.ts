// Análise do Controle de volume: mede uma unidade (pasta com as filhas, ou uma filha só) em todas
// as músicas do projeto.
// - Só roda com a janela aberta e para quando ela fecha (nada de vigia permanente gastando CPU).
// - Uma música por vez, pelo portão de fundo (acquireBackgroundTurn): com Play, música abrindo ou
//   clique recente, para entre as janelas de 5 s e a música volta para a fila. A tela mostra
//   "Pausado" ou "Esperando a vez".
// - Leitura de cada clipe, do mais barato ao mais caro: o áudio que já está na memória, a cópia
//   pronta no disco, o WAV direto (workers gerais em segundo plano, que nunca passam na frente da
//   música no ar) e, por último, a conversão uma vez (MP3/M4A), que deixa a cópia pronta.
// - A soma e a medida rodam num worker; sem worker, o mesmo código roda aqui, com pausas.
// - O resultado fica no projeto (trackLoudness), e o do arquivo inteiro no cache deste computador
//   (trackLevelFileCache).
// A fila (ordem, portão, Play no meio, falhas, progresso) está em trackLevelQueue, testada no Node
// com store, portão e medidor falsos; aqui ficam só as peças de verdade.
import { useStore } from '@/store';
import { acquireBackgroundTurn, backgroundWaitReason } from '@/lib/backgroundGate';
import { getClipAudio, getClipSource, openClipAudio, type ClipAudio } from '@/lib/audioLibrary';
import { deviceSampleRate } from '@/lib/audioDecoder';
import { canReadWavDirect, readWavRangeBackground, wavLayoutAtRate } from '@/lib/wavReader';
import { fullCopyName, openEntryRange, readyDir, type ReadyRangeFile } from '@/lib/readyStore';
import { yieldToUi } from '@/lib/yieldToUi';
import type { SongPlan, WindowPart } from '@/lib/trackLevelCore';
import { identifySource, knownSourceId } from '@/lib/trackLevelCache';
import { fileLevelCache } from '@/lib/trackLevelFileCache';
import {
  localMeterPort, MeasureFailure, runSongMeasure, transferList,
  type FailureKind, type MeterPort, type MixResult, type PartReader,
} from '@/lib/trackLevelRun';
import { createTrackLevelQueue } from '@/lib/trackLevelQueue';
import type { TrackLevelWorkerRequest, TrackLevelWorkerResponse } from '@/workers/trackLevel.worker';

export { songsInOrder, type AnalysisProgress, type SongFailure } from '@/lib/trackLevelQueue';

const IDLE_TERMINATE_MS = 30_000;
/** Áudio inteiro guardado ao mesmo tempo, quando não há onde deixar a cópia pronta. */
const MAX_FULL_IN_MEMORY = 2;

// ---------------------------------------------------------------- worker de medida

let worker: Worker | null = null;
let broken = false;
let nextId = 1;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
type Waiter = { resolve: (r: TrackLevelWorkerResponse) => void; reject: (e: Error) => void };
const waiting = new Map<number, Waiter>();

function workerError(): Error {
  const e = new Error('o worker de medida parou');
  e.name = 'WorkerError';
  return e;
}

function terminate() {
  if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
  worker?.terminate();
  worker = null;
}

function scheduleIdle() {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { idleTimer = null; if (waiting.size === 0) terminate(); }, IDLE_TERMINATE_MS);
}

function getWorker(): Worker | null {
  if (broken || typeof Worker === 'undefined') return null;
  if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
  if (worker) return worker;
  try {
    const w = new Worker(new URL('@/workers/trackLevel.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<TrackLevelWorkerResponse>) => {
      const waiter = waiting.get(ev.data.id);
      if (!waiter) return;
      waiting.delete(ev.data.id);
      if (ev.data.type === 'error') waiter.reject(new Error(ev.data.error));
      else waiter.resolve(ev.data);
    };
    w.onerror = () => {
      broken = true;
      for (const waiter of waiting.values()) waiter.reject(workerError());
      waiting.clear();
      terminate();
    };
    worker = w;
    return w;
  } catch {
    broken = true;
    return null;
  }
}

/** Sessão de uma música no worker; null sem worker. */
function workerPort(plan: SongPlan): MeterPort | null {
  const w = getWorker();
  if (!w) return null;
  const id = nextId++;
  const ask = (msg: TrackLevelWorkerRequest, transfer: Transferable[] = []) => new Promise<TrackLevelWorkerResponse>((resolve, reject) => {
    if (broken || !worker) { reject(workerError()); return; }
    waiting.set(id, { resolve, reject });
    worker.postMessage(msg, transfer);
  });
  w.postMessage({ type: 'begin', id, plan } satisfies TrackLevelWorkerRequest);
  return {
    async window(wi: number, parts: WindowPart[]) {
      await ask({ type: 'window', id, w: wi, parts }, transferList(parts));
    },
    async end(): Promise<MixResult> {
      const r = await ask({ type: 'end', id });
      scheduleIdle();
      if (r.type !== 'result') throw new Error('resposta inesperada do worker');
      return r.result;
    },
    abort() {
      waiting.delete(id);
      worker?.postMessage({ type: 'abort', id } satisfies TrackLevelWorkerRequest);
      scheduleIdle();
    },
  };
}

// ---------------------------------------------------------------- leitura dos clipes

type Source =
  | { kind: 'memory'; audio: ClipAudio }
  | { kind: 'copy'; file: ReadyRangeFile }
  | { kind: 'wav'; blob: Blob };

function classify(err: unknown): FailureKind {
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'NotAllowedError') return 'missing';
  if (name === 'EncodingError') return 'format';
  if (name === 'QuotaExceededError' || name === 'RangeError') return 'memory';
  return 'unreadable';
}

export interface ReaderOptions {
  /** O arquivo de cada clipe (padrão: o que está tocando). O limitador lê o original guardado. */
  sourceOf?: (clipId: string) => Blob | null;
  /** Pode usar o áudio aberto na memória (padrão: sim). Não pode quando o arquivo pedido não é o aberto. */
  useMemory?: (clipId: string) => boolean;
}

/** Leitor dos trechos de cada clipe na taxa do plano. Só o trecho da janela fica na memória. */
export function makeReader(songId: string, rate: number, opts: ReaderOptions = {}): {
  read: PartReader;
  /** Quadros (na taxa do plano) e canais do arquivo inteiro do clipe; null se não dá para saber. */
  layout(clipId: string): Promise<{ frames: number; channels: number } | null>;
  release(): void;
} {
  const sources = new Map<string, Promise<Source>>();
  let heldFull = 0;
  const sourceOf = opts.sourceOf ?? ((clipId: string) => getClipSource(clipId));
  const open = async (clipId: string): Promise<Source> => {
    const mem = opts.useMemory && !opts.useMemory(clipId) ? null : getClipAudio(clipId);
    if (mem && mem.sampleRate === rate) return { kind: 'memory', audio: mem };
    const blob = sourceOf(clipId);
    if (!blob) throw new MeasureFailure('missing', clipId);
    const dir = await readyDir().catch(() => null);
    const readyCopy = async () => {
      if (!dir) return null;
      const f = await openEntryRange(dir, fullCopyName(songId, clipId, blob, rate)).catch(() => null);
      return f && f.sampleRate === rate && f.frames === f.fullFrames ? f : null;
    };
    const copy = await readyCopy();
    if (copy) return { kind: 'copy', file: copy };
    if (await canReadWavDirect(blob, rate).catch(() => false)) return { kind: 'wav', blob };
    // MP3, M4A ou WAV que não abre direto: converte uma vez e deixa a cópia pronta no disco
    let audio: ClipAudio;
    try {
      audio = await openClipAudio(songId, clipId, blob, { waitForCopy: true });
    } catch (err) {
      throw new MeasureFailure(classify(err), clipId, String(err));
    }
    const again = await readyCopy();
    if (again) return { kind: 'copy', file: again };
    if (audio.sampleRate !== rate) throw new MeasureFailure('format', clipId);
    // sem onde guardar a cópia: segura o áudio inteiro, no máximo dois por música
    if (heldFull >= MAX_FULL_IN_MEMORY) throw new MeasureFailure('memory', clipId);
    heldFull++;
    return { kind: 'memory', audio };
  };
  const opened = (clipId: string) => {
    let p = sources.get(clipId);
    if (!p) {
      p = open(clipId);
      sources.set(clipId, p);
    }
    return p;
  };
  const layout = async (clipId: string) => {
    const src = await opened(clipId);
    if (src.kind === 'memory') return { frames: src.audio.length, channels: Math.min(2, src.audio.channels.length) };
    if (src.kind === 'copy') return { frames: src.file.frames, channels: src.file.channelCount };
    return wavLayoutAtRate(src.blob, rate).catch(() => null);
  };
  const read: PartReader = async (q) => {
    const src = await opened(q.clipId);
    if (src.kind === 'memory') {
      // as partes da janela são pedidas todas juntas: sem ceder a vez, as cópias de dezenas de
      // clipes saíam numa tarefa só (uns 20 ms com 55 clipes num i9). Cada uma vai na sua vez
      await yieldToUi();
      const a = src.audio;
      const from = Math.min(a.length, q.srcFrame);
      const to = Math.min(a.length, q.srcFrame + q.frames);
      // cópia do trecho: o que vai para o worker é transferido e não pode levar o áudio da biblioteca
      return a.channels.slice(0, 2).map((ch) => ch.slice(from, to));
    }
    if (src.kind === 'copy') {
      try {
        return await src.file.read(q.srcFrame, q.frames);
      } catch (err) {
        throw new MeasureFailure(classify(err), q.clipId, String(err));
      }
    }
    const data = await readWavRangeBackground(src.blob, rate, q.srcFrame, q.frames).catch(() => null);
    if (!data || data.length === 0) throw new MeasureFailure('unreadable', q.clipId);
    return data;
  };
  return { read, layout, release: () => sources.clear() };
}

/** Mede a unidade numa música (plano pronto). AbortError quando é preciso parar. */
async function measurePlan(songId: string, plan: SongPlan, shouldStop: () => boolean): Promise<MixResult> {
  const reader = makeReader(songId, plan.sampleRate);
  const meter = workerPort(plan) ?? localMeterPort(plan, yieldToUi);
  try {
    return await runSongMeasure({ plan, read: reader.read, meter, shouldStop });
  } finally {
    reader.release();
  }
}

// ---------------------------------------------------------------- fila com as peças de verdade

/** Identidade do arquivo de cada clipe (conteúdo), quando já foi lida. */
export const sourceIdOf = (clipId: string): string | null => knownSourceId(getClipSource(clipId) ?? null);

const queue = createTrackLevelQueue({
  getState: () => useStore.getState(),
  setTrackLoudness: (unitId, songId, entry) => useStore.getState().setTrackLoudness(unitId, songId, entry),
  acquireTurn: (opts) => acquireBackgroundTurn(opts),
  waitReason: () => backgroundWaitReason(),
  rate: () => deviceSampleRate(),
  sourceOf: (clipId) => getClipSource(clipId) ?? null,
  identify: (blob) => identifySource(blob),
  idOf: sourceIdOf,
  measure: measurePlan,
  fileCache: fileLevelCache,
  now: () => Date.now(),
  clock: () => performance.now(),
  pace: (ms) => new Promise((r) => setTimeout(r, ms)),
  warn: (message, err) => console.warn(message, err),
});

/**
 * Mede a unidade em todas as músicas que ainda não têm medida válida, na ordem da playlist.
 * `force` (Analisar de novo) mede todas de novo, sem apagar as medidas antes.
 */
export const analyzeUnit = queue.analyzeUnit;
/** Para a análise em andamento (janela fechada, unidade trocada). */
export const cancelTrackAnalysis = queue.cancel;
export const analysisProgress = queue.progress;
export const onAnalysisProgress = queue.onProgress;
export const failureFor = queue.failureFor;
export const failuresRevision = queue.failuresRevision;
export const onFailures = queue.onFailures;
export const pendingSongs = queue.pendingSongs;
