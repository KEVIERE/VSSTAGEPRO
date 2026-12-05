// Controle de volume com limitador: aplica um alvo numa unidade (a pasta, ou uma filha no modo "só
// esta") em várias músicas, partindo sempre do original.
// - Música que chega ao alvo sem a saída passar de -1 dBTP (ou que desce): só o ganho do clipe,
//   inteiro, sem limitador.
// - Música que passaria: o ganho inteiro e um limitador de pico real só nela e só nos picos (a
//   envoltória), gravado numa versão do arquivo em WAV de 24 bits. O teto da redução (3 dB por
//   padrão) segura a música abaixo do alvo, com aviso; "IGUALAR MESMO ASSIM" tira o teto nela.
// - O original fica guardado (volumeVariants) e o áudio troca pela marca do clipe: Desfazer, voltar
//   ao original e outro alvo devolvem o original, mesmo depois de salvar e reabrir. Nunca limita
//   duas vezes: a conta sai sempre do original com as envoltórias das outras unidades.
// - Uma música por vez, pelo portão de fundo; as contas no worker (sem worker, aqui, com pausas).
//   Música começou a tocar, cancelou ou o projeto mudou: para e nada muda. Tudo muda de uma vez no
//   fim (um passo só no Desfazer).
// Passadas de cada música (volumeLimiterSession): rastreio do original (A), conta do ganho e da
// envoltória, conferência com o medidor do programa (C, com nova tentativa se o pico passar) e a
// gravação de cada clipe inteiro (B).
import { useStore } from '@/store';
import { acquireBackgroundTurn, backgroundWaitReason, type BackgroundLease } from '@/lib/backgroundGate';
import { getClipSource } from '@/lib/audioLibrary';
import { deviceSampleRate } from '@/lib/audioDecoder';
import { wavHeaderPcm24 } from '@/lib/wavEncoder';
import { yieldToUi } from '@/lib/yieldToUi';
import { makeReader } from '@/lib/trackLevelAnalyzer';
import { buildPlan, unitContext, type PcmChannel, type SongPlan, type UnitContext } from '@/lib/trackLevelCore';
import { entryFromResult, identifySource, knownSourceId, levelNow, measuredGains, structureSig, type SourceIdOf } from '@/lib/trackLevelCache';
import { abortError, isAbort, MeasureFailure, runSongMeasure, transferList, type MeterPort, type MixResult } from '@/lib/trackLevelRun';
import { BUSY_NOTICE_MS, waitNotice, type WaitNotice } from '@/lib/trackLevelQueue';
import { LIMIT_EPS_DB, makeRow, maxGainUnderCeiling, outPeakBound, toDb } from '@/lib/trackLevel';
import {
  AT_TARGET_DB, blockSizeFor, encodeEnvelope, ENV_MARGIN_DB, envelopeKeyOf, envelopeMaxDb, inputSigOf, LIMIT_CAP_DB,
  LIMIT_CEILING_DBTP, LIMIT_HEAVY_DB, limitNotice, previewLimit, unitInputLine, unitLimits, type Envelope, type InputLine,
} from '@/lib/volumeLimiterCore';
import {
  LimiterSession, runSessionCall, scanFloorFor, type EnvelopeRef, type SessionCall, type SessionSetup, type SessionSolve,
} from '@/lib/volumeLimiterSession';
import { limitWith, type LimitMap, type VolumeLimitMark, type VolumeLimitUnitMark } from '@/lib/volumeLimitMarks';
import { applyVolumeTargetChanges, unitFactorOf, type VolumeTargetChange } from '@/lib/volumeMatch';
import {
  envelopeByKey, markMemoryVersion, memoryVersionBytes, originalBlob, registerEnvelope, registerOriginal, registerVersion,
  rememberMeasure, rememberOriginal, setVersionBuilder, versionDir, versionOf,
} from '@/lib/volumeVariants';
import type { AudioClip, TrackLevelEntry, TrackLevelTarget } from '@/types';
import type { VolumeLimiterRequest, VolumeLimiterResponse } from '@/workers/volumeLimiter.worker';

// ---------------------------------------------------------------- tipos públicos

export interface VolumeTargetSong {
  songId: string;
  /** "IGUALAR MESMO ASSIM": sem o teto da redução nesta música. */
  force?: boolean;
}

export type VolumeTargetPhase = 'waiting' | 'reading' | 'checking' | 'writing';

export interface VolumeTargetProgress {
  unitId: string;
  /** Músicas prontas e o total. */
  done: number;
  total: number;
  /** Música sendo ajustada agora. */
  songId: string | null;
  phase: VolumeTargetPhase | null;
  /** Andamento de tudo (0 a 1). */
  fraction: number;
  /** Esperando a vez: outro trabalho na frente ('busy') ou a música abrindo ('show'). */
  waiting: WaitNotice;
}

export type VolumeTargetStatus = 'unchanged' | 'gain' | 'limited' | 'skipped' | 'failed';

export interface VolumeTargetSongResult {
  songId: string;
  status: VolumeTargetStatus;
  /** Ganho aplicado sobre o de agora (dB). */
  gainDb: number;
  /** Maior redução do limitador desta unidade (dB; 0: sem limitador). */
  limitDb: number;
  /** Medida antes (o original, no formato da saída) e depois (LUFS). */
  lufsBefore: number | null;
  lufsAfter: number | null;
  /** Pico real na saída depois (dBTP). */
  peakAfterDb: number | null;
  /** O teto da redução segurou a música abaixo do alvo. */
  capped: boolean;
  /** Quanto ficou abaixo do alvo por causa do teto (dB). */
  shortDb: number;
  /** "IGUALAR MESMO ASSIM" passou do teto. */
  forced: boolean;
  /** Redução acima de 6 dB. */
  heavy: boolean;
  /** Segundos da música onde fica o trecho mais alto. */
  peakAt: number;
  /** Modo "só esta": o resto da pasta sozinho já passa de -1 dBTP (o limitador da filha não resolve). */
  restOver: boolean;
  /** Aviso da música (teto ou redução forte), com o nome da trilha e da música. */
  notice: string | null;
  error: string | null;
}

export interface VolumeTargetReport {
  /** O projeto mudou (um passo no Desfazer). */
  applied: boolean;
  /** Por que parou antes de mudar (nada mudou). */
  stopped: 'play' | 'canceled' | 'changed' | null;
  message: string | null;
  songs: VolumeTargetSongResult[];
  notices: string[];
}

export interface VolumeTargetRequest {
  unitId: string;
  target: TrackLevelTarget;
  songs: ReadonlyArray<VolumeTargetSong>;
  /** Teto da redução (dB); padrão 3. */
  capDb?: number;
  onProgress?: (p: VolumeTargetProgress) => void;
  signal?: AbortSignal;
}

export const STOPPED_PLAY_LINE = 'Parei porque a música começou a tocar. Nada mudou.';
export const STOPPED_CANCEL_LINE = 'Ajuste cancelado. Nada mudou.';
export const STOPPED_CHANGED_LINE = 'O projeto mudou durante o ajuste. Nada mudou.';

// ---------------------------------------------------------------- worker

const IDLE_TERMINATE_MS = 30_000;
/** Falhas seguidas do worker até desistir dele (antes disso, um worker novo na próxima música). */
const WORKER_FAILS_MAX = 2;
let worker: Worker | null = null;
let broken = false;
let workerFails = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextId = 1;
let nextSeq = 1;
type Waiter = { resolve: (v: unknown) => void; reject: (e: Error) => void };
const waiting = new Map<number, Waiter>();

function workerError(): Error {
  const e = new Error('o worker do limitador parou');
  e.name = 'WorkerError';
  return e;
}

function terminate(): void {
  if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
  worker?.terminate();
  worker = null;
}

function scheduleIdle(): void {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { idleTimer = null; if (waiting.size === 0) terminate(); }, IDLE_TERMINATE_MS);
}

function getWorker(): Worker | null {
  if (broken || typeof Worker === 'undefined') return null;
  if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
  if (worker) return worker;
  try {
    const w = new Worker(new URL('@/workers/volumeLimiter.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<VolumeLimiterResponse>) => {
      const waiter = waiting.get(ev.data.seq);
      if (!waiter) return;
      waiting.delete(ev.data.seq);
      workerFails = 0;
      if (ev.data.ok) waiter.resolve(ev.data.value);
      else waiter.reject(new Error(ev.data.error));
    };
    w.onerror = () => {
      // uma falha (falta de memória numa música enorme, por exemplo) não condena o worker para
      // sempre: a próxima conta abre outro; só depois de falhas seguidas as contas ficam na tela
      workerFails++;
      if (workerFails >= WORKER_FAILS_MAX) broken = true;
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

/** Uma música no limitador (worker ou aqui). */
interface LimiterPort {
  call<T>(call: SessionCall, transfer?: Transferable[]): Promise<T>;
  close(): void;
}

function workerPort(setup: SessionSetup): LimiterPort | null {
  const w = getWorker();
  if (!w) return null;
  const id = nextId++;
  const post = (msg: VolumeLimiterRequest, transfer: Transferable[] = []) => new Promise<unknown>((resolve, reject) => {
    if (broken || !worker) { reject(workerError()); return; }
    waiting.set(msg.seq, { resolve, reject });
    worker.postMessage(msg, transfer);
  });
  const begun = post({ type: 'begin', id, seq: nextSeq++, setup });
  begun.catch(() => { /* quem chama recebe o erro no próximo pedido */ });
  return {
    async call<T>(call: SessionCall, transfer: Transferable[] = []): Promise<T> {
      await begun;
      return (await post({ type: 'call', id, seq: nextSeq++, call }, transfer)) as T;
    },
    close() {
      if (worker && !broken) worker.postMessage({ type: 'end', id, seq: nextSeq++ } satisfies VolumeLimiterRequest);
      scheduleIdle();
    },
  };
}

/** Sem worker: a mesma sessão aqui, cedendo a vez à tela entre os pedidos. */
function localPort(setup: SessionSetup): LimiterPort {
  const s = new LimiterSession(setup);
  return {
    async call<T>(call: SessionCall): Promise<T> {
      const { value } = runSessionCall(s, call);
      await yieldToUi();
      return value as T;
    },
    close() { /* nada guardado fora da sessão */ },
  };
}

function buffersOf(data: ReadonlyArray<PcmChannel>): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  for (const ch of data) if (ch.buffer instanceof ArrayBuffer) seen.add(ch.buffer);
  return [...seen];
}

function scanMeter(port: LimiterPort): MeterPort {
  return {
    window: async (w, parts) => { await port.call({ method: 'scan', args: [w, parts] }, transferList(parts)); },
    end: () => port.call<MixResult>({ method: 'scanEnd', args: [] }),
    abort: () => { /* a sessão sai no close */ },
  };
}

function checkMeter(port: LimiterPort): MeterPort {
  return {
    window: async (w, parts) => { await port.call({ method: 'checkWindow', args: [w, parts] }, transferList(parts)); },
    end: () => port.call<MixResult>({ method: 'checkEnd', args: [] }),
    abort: () => { /* a sessão sai no close */ },
  };
}

/** O medidor contando as janelas, para o andamento. */
function counted(m: MeterPort, total: number, tick: (fraction: number) => void): MeterPort {
  let n = 0;
  return {
    window: async (w, parts) => {
      await m.window(w, parts);
      n++;
      tick(total > 0 ? n / total : 1);
    },
    end: () => m.end(),
    abort: () => m.abort(),
  };
}

// ---------------------------------------------------------------- arquivo da versão

/** Versão que fica na memória quando o disco do app não está disponível (bytes). */
const MEMORY_VERSION_MAX = 512 * 1024 * 1024;
/** Todas as versões na memória juntas (bytes): acima disso, pede espaço no disco em vez de travar o programa. */
const MEMORY_TOTAL_MAX = 1024 * 1024 * 1024;
const ROOM_SPARE_BYTES = 64 * 1024 * 1024;

class LimitFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LimitFailure';
  }
}

interface VersionFile {
  write(bytes: ArrayBuffer): Promise<void>;
  finish(): Promise<Blob>;
  abort(): Promise<void>;
}

async function hasRoom(size: number): Promise<boolean> {
  try {
    const e = await navigator.storage.estimate();
    if (!e.quota) return true;
    return e.quota - (e.usage ?? 0) > size * 1.2 + ROOM_SPARE_BYTES;
  } catch {
    return true;
  }
}

/** Arquivo novo da versão no disco do app (OPFS); sem disco ou sem espaço, na memória. */
async function openVersionFile(key: string, size: number): Promise<VersionFile> {
  const dir = await versionDir();
  if (dir && await hasRoom(size)) {
    const name = `${key}.wav`;
    try {
      const handle = await dir.getFileHandle(name, { create: true });
      const w = await handle.createWritable();
      return {
        write: (bytes) => w.write(bytes),
        finish: async () => {
          await w.close();
          return handle.getFile();
        },
        abort: async () => {
          await w.abort().catch(() => { /* já fechado */ });
          await dir.removeEntry(name).catch(() => { /* não chegou a existir */ });
        },
      };
    } catch {
      /* disco do app indisponível: cai para a memória */
    }
  }
  if (size > MEMORY_VERSION_MAX || memoryVersionBytes() + size > MEMORY_TOTAL_MAX) {
    throw new LimitFailure('Sem espaço para gravar o áudio limitado desta música. Libere espaço no disco e tente de novo.');
  }
  const parts: ArrayBuffer[] = [];
  return {
    write: async (bytes) => { parts.push(bytes); },
    finish: async () => {
      const blob = new Blob(parts, { type: 'audio/wav' });
      markMemoryVersion(blob);
      return blob;
    },
    abort: async () => { parts.length = 0; },
  };
}

type Reader = ReturnType<typeof makeReader>;

/** Passada B: o arquivo inteiro do clipe × as envoltórias, em WAV de 24 bits, e os picos da onda. */
async function renderVersion(o: {
  port: LimiterPort;
  reader: Reader;
  plan: SongPlan;
  index: number;
  clip: AudioClip;
  key: string;
  columns: number;
  shouldStop: () => boolean;
  progress: (fraction: number) => void;
}): Promise<{ blob: Blob; peaks: number[] }> {
  const lay = await o.reader.layout(o.clip.id);
  if (!lay || !(lay.frames > 0)) throw new MeasureFailure('unreadable', o.clip.id);
  const channels = Math.max(1, Math.min(2, lay.channels));
  const file = await openVersionFile(o.key, 44 + lay.frames * channels * 3);
  try {
    await file.write(wavHeaderPcm24(lay.frames, channels, o.plan.sampleRate));
    await o.port.call({ method: 'renderBegin', args: [o.index, lay.frames, o.columns, channels] });
    const step = o.plan.windowFrames;
    for (let s = 0; s < lay.frames; s += step) {
      if (o.shouldStop()) throw abortError();
      const n = Math.min(step, lay.frames - s);
      const data = await o.reader.read({ clip: o.index, clipId: o.clip.id, local: 0, offset: 0, frames: n, srcFrame: s });
      const bytes = await o.port.call<ArrayBuffer>({ method: 'renderChunk', args: [o.index, s, data, n] }, buffersOf(data));
      await file.write(bytes);
      o.progress((s + n) / lay.frames);
    }
    const peaks = await o.port.call<number[]>({ method: 'renderEnd', args: [o.index] });
    return { blob: await file.finish(), peaks };
  } catch (err) {
    await file.abort();
    throw err;
  }
}

// ---------------------------------------------------------------- contas de cada música

const round2 = (v: number) => Math.round(v * 100) / 100;
const idNow: SourceIdOf = (clipId) => knownSourceId(getClipSource(clipId));

type State = ReturnType<typeof useStore.getState>;

/** O que a música vai mudar, guardado até o fim (tudo muda junto). */
interface Prepared {
  songId: string;
  /** Plano, ganhos e marcas na hora da conta: mudou, a conta não vale. */
  fp: string;
  sources: Map<string, Blob | null>;
  changes: VolumeTargetChange[];
  /** Medida do original (trackLevelOriginals): entrada nova, null para tirar, undefined para não mexer. */
  before: TrackLevelEntry | null | undefined;
  /** Medida depois (trackLoudness); null: não mexe (o ganho só desloca a medida de agora). */
  after: TrackLevelEntry | null;
  result: VolumeTargetSongResult;
}

function emptyResult(songId: string): VolumeTargetSongResult {
  return {
    songId, status: 'skipped', gainDb: 0, limitDb: 0, lufsBefore: null, lufsAfter: null, peakAfterDb: null,
    capped: false, shortDb: 0, forced: false, heavy: false, peakAt: 0, restOver: false, notice: null, error: null,
  };
}

function fingerprint(st: State, ctx: UnitContext, songId: string, rate: number): { fp: string; sources: Map<string, Blob | null> } {
  const plan = buildPlan(ctx, songId, st.clips, rate);
  const ids = [...new Set([...plan.unitClipIds, ...plan.clips.map((c) => c.id)])].sort();
  const byId = new Map(st.clips.map((c) => [c.id, c]));
  const marks = ids.map((id) => {
    const c = byId.get(id);
    return [id, c?.gain ?? 1, c?.volumeBase ?? null, c?.volumeUnits ?? null, c?.volumeLimit?.key ?? null];
  });
  return { fp: JSON.stringify([plan, marks]), sources: new Map(ids.map((id) => [id, getClipSource(id)])) };
}

function stillSame(p: Prepared, unitId: string): boolean {
  const st = useStore.getState();
  if (!st.tracks.some((t) => t.id === unitId)) return false;
  const now = fingerprint(st, unitContext(st.tracks, unitId, st.lrMasterActive), p.songId, deviceSampleRate());
  if (now.fp !== p.fp) return false;
  for (const [id, blob] of p.sources) if (now.sources.get(id) !== blob) return false;
  return true;
}

/** Lê a identidade dos arquivos da unidade e do resto da pasta na música (as assinaturas esperam por ela). */
async function identifyClips(unitId: string, songId: string): Promise<void> {
  const st = useStore.getState();
  const ctx = unitContext(st.tracks, unitId, st.lrMasterActive);
  for (const c of st.clips) {
    if (c.songId !== songId || !(ctx.trackIds.has(c.trackId) || ctx.restIds.has(c.trackId))) continue;
    const blob = getClipSource(c.id);
    if (blob && knownSourceId(blob) === null) await identifySource(blob).catch(() => null);
  }
}

const lufsOf = (r: MixResult, mono: boolean): number | null => {
  const v = mono ? r.lufsM : r.lufsS;
  return Number.isFinite(v) ? v : null;
};

/** Pico da saída da pasta (dBTP) com a unidade × 10^(gainDb/20): na pasta inteira, o da unidade. */
function outPeakDb(r: MixResult, mono: boolean, gainDb = 0): number {
  const c = mono ? r.peakM : r.peakS;
  if (!r.out || !r.rest) return toDb(c) + gainDb;
  const y = mono ? r.out.peakM : r.out.peakS;
  const rest = mono ? r.rest.peakM : r.rest.peakS;
  return toDb(outPeakBound({ y, r: rest, c }, Math.pow(10, gainDb / 20), 1));
}

/**
 * O maior ganho (dB, sobre o da medida `r`) entre `lo` e `hi` com a saída em até -1 dBTP; null se
 * nem `lo` serve. Na pasta inteira é exato; na filha, pelo limite da saída (seguro).
 */
function gainUnderCeiling(r: MixResult, mono: boolean, hi: number, lo: number): number | null {
  const c = mono ? r.peakM : r.peakS;
  const out = r.out && r.rest
    ? { y: mono ? r.out.peakM : r.out.peakS, r: mono ? r.rest.peakM : r.rest.peakS, c, kU: 1, kR: 1 }
    : null;
  return maxGainUnderCeiling({ peakDb: toDb(c), out }, hi, lo);
}

/**
 * A unidade já está neste alvo nesta música: a mesma marca (alvo, plano e escolha do teto) e a
 * medida de agora no alvo, com o pico onde ficou. A marca sozinha não basta: o ganho do clipe
 * mexido à mão, o fader da pasta ou o resto da pasta mudam o som sem mudar a marca.
 */
function sameAsApplied(st: State, ctx: UnitContext, plan: SongPlan, unitId: string, target: TrackLevelTarget, force: boolean, rate: number): boolean {
  if (target.mode !== 'lufs' || st.trackLevelTargets?.[unitId]?.format !== target.format) return false;
  const byId = new Map(st.clips.map((c) => [c.id, c]));
  const mine = plan.clips.filter((pc) => pc.bus === 0);
  if (mine.length === 0) return false;
  const marks: VolumeLimitUnitMark[] = [];
  const marksOk = mine.every((pc) => {
    const m = byId.get(pc.id)?.volumeLimit?.units[unitId];
    if (!m || Math.abs(m.target - target.value) > 1e-9) return false;
    const [r, at, src, frames] = m.map;
    if (r !== plan.sampleRate || at !== pc.at || src !== pc.srcFrame || frames !== pc.frames) return false;
    marks.push(m);
    return m.forced ? force : m.shortDb ? !force : true;
  });
  if (!marksOk) return false;
  const songId = plan.songId;
  const level = levelNow(
    st.trackLoudness?.[unitId]?.[songId], structureSig(ctx, songId, st.clips, rate, idNow),
    measuredGains(ctx, songId, st.clips, 'unit'), measuredGains(ctx, songId, st.clips, 'rest'),
  );
  const row = makeRow({
    songId, level, format: target.format, mode: 'lufs', included: true, boostRoomDb: Infinity,
    songSec: st.songs.find((s) => s.id === songId)?.duration ?? 0,
  });
  if (!row.measured || row.value === null) return false;
  const short = Math.max(0, ...marks.map((m) => m.shortDb ?? 0));
  const peakOk = Math.max(LIMIT_CEILING_DBTP, ...marks.map((m) => m.peakDb ?? LIMIT_CEILING_DBTP)) + LIMIT_EPS_DB;
  return Math.abs(row.value - (target.value - short)) <= AT_TARGET_DB && row.outPeakDb <= peakOk;
}

interface SongCtx {
  unitId: string;
  songId: string;
  target: TrackLevelTarget;
  capDb: number;
  force: boolean;
  shouldStop: () => boolean;
  progress: (phase: VolumeTargetPhase, fraction: number) => void;
}

/** Rastreio dos picos desligado: a medida da mistura de agora não usa os picos por bloco. */
const NO_TRACKING_FLOOR = Number.POSITIVE_INFINITY;

/**
 * A mistura de agora da unidade na música, a mesma medida da análise da janela (o mesmo medidor,
 * o áudio como toca agora). Só a passada de medida: sem envoltória a mais (o arquivo lido já é o
 * que toca) e sem o rastreio fino dos picos.
 */
async function measureMix(o: SongCtx, plan: SongPlan, rate: number, mono: boolean): Promise<MixResult> {
  const setup: SessionSetup = {
    plan, format: mono ? 'mono' : 'stereo', block: blockSizeFor(plan.totalFrames, rate), floor: NO_TRACKING_FLOOR,
    others: plan.clips.map(() => []),
  };
  const port = workerPort(setup) ?? localPort(setup);
  const reader = makeReader(o.songId, rate);
  try {
    return await runSongMeasure({
      plan, read: reader.read, shouldStop: o.shouldStop,
      meter: counted(scanMeter(port), plan.windows, (f) => o.progress('reading', 0.4 * f)),
    });
  } finally {
    reader.release();
    port.close();
  }
}

async function processSong(o: SongCtx): Promise<Prepared> {
  await identifyClips(o.unitId, o.songId);
  let st = useStore.getState();
  const rate = deviceSampleRate();
  const ctx = unitContext(st.tracks, o.unitId, st.lrMasterActive);
  const plan = buildPlan(ctx, o.songId, st.clips, rate);
  const { fp, sources } = fingerprint(st, ctx, o.songId, rate);
  const song = st.songs.find((s) => s.id === o.songId);
  const unitClips = st.clips.filter((c) => c.songId === o.songId && ctx.trackIds.has(c.trackId));
  const make = (r: Partial<VolumeTargetSongResult>, rest: Partial<Omit<Prepared, 'result'>> = {}): Prepared => ({
    songId: o.songId, fp, sources, changes: [], before: undefined, after: null, ...rest, result: { ...emptyResult(o.songId), ...r },
  });
  if (!plan.clips.some((c) => c.bus === 0)) return make({ status: 'skipped' });
  const mono = o.target.format === 'mono';
  let line = unitInputLine(st, ctx, o.songId, rate, idNow);
  if (!line.limited && !line.level && line.sig !== null) {
    // Aplicar às cegas numa música sem a medida que vale (a rodinha de um clipe, um clipe novo):
    // mede a mistura de agora, como a janela mediria, e segue pela prévia. Sem isto o limitador
    // partia da base e gravava o mesmo fator em todos os clipes, e o equilíbrio entre eles saía
    // diferente do Aplicar feito depois de medir
    const r = await measureMix(o, plan, rate, mono);
    // mudou durante a medida: a música volta para a fila e a próxima tentativa parte do estado novo
    if (!stillSame(make({}), o.unitId)) throw abortError();
    useStore.getState().setTrackLoudness(o.unitId, o.songId, entryFromResult(r, plan, line.sig, line.gains, line.restGains));
    st = useStore.getState();
    line = unitInputLine(st, ctx, o.songId, rate, idNow);
  }
  const row = makeRow({
    songId: o.songId, level: line.level, format: o.target.format, mode: o.target.mode, included: true,
    boostRoomDb: Infinity, songSec: song?.duration ?? 0,
  });
  const preview = row.measured ? previewLimit(row, o.target.value, o.target.mode, { capDb: o.capDb, force: o.force }) : null;
  const trackName = st.tracks.find((t) => t.id === o.unitId)?.name ?? 'Trilha';
  if (preview && !line.limited) {
    if (preview.capped && !preview.needsLimit) {
      // o original já passa de -1 dBTP mais do que o teto da redução: subir amassaria, fica como está
      return make({
        status: 'unchanged', lufsBefore: row.lufs, lufsAfter: row.lufs, peakAfterDb: row.outPeakDb, peakAt: row.peakAt,
        capped: true, shortDb: preview.shortDb,
        notice: limitNotice({
          trackName, songName: song?.name || 'sem nome', peakAt: row.peakAt, shortDb: preview.shortDb, maxDb: 0, forced: false, blocked: true,
        }),
      });
    }
    if (preview.atTarget) {
      return make({ status: 'unchanged', lufsBefore: row.lufs, lufsAfter: row.lufs, peakAfterDb: row.outPeakDb, peakAt: row.peakAt });
    }
    if (!preview.needsLimit) {
      const k = Math.pow(10, preview.gainDb / 20);
      return make({
        status: 'gain', gainDb: preview.gainDb, lufsBefore: row.lufs, lufsAfter: row.lufs === null ? null : row.lufs + preview.gainDb,
        peakAfterDb: preview.finalPeakDb, peakAt: row.peakAt,
      }, {
        changes: unitClips.map((c) => ({ clipId: c.id, factor: unitFactorOf(c, o.unitId) * k })),
      });
    }
  }
  if (line.limited && sameAsApplied(st, ctx, plan, o.unitId, o.target, o.force, rate)) {
    return make({ status: 'unchanged', lufsBefore: row.lufs, peakAt: row.peakAt });
  }
  return limitSong(o, { st, ctx, plan, rate, line, mono, preview, unitClips, fp, sources, songName: song?.name ?? '' });
}

interface LimitEnv {
  st: State;
  ctx: UnitContext;
  plan: SongPlan;
  rate: number;
  line: InputLine;
  mono: boolean;
  preview: ReturnType<typeof previewLimit> | null;
  unitClips: AudioClip[];
  fp: string;
  sources: Map<string, Blob | null>;
  songName: string;
}

/** A música com rastreio: o ganho e, se precisar, o limitador e a versão nova de cada clipe. */
async function limitSong(o: SongCtx, e: LimitEnv): Promise<Prepared> {
  const { st, ctx, rate, mono } = e;
  const byId = new Map(st.clips.map((c) => [c.id, c]));
  const trackName = st.tracks.find((t) => t.id === o.unitId)?.name ?? 'Trilha';
  // a conta parte da base: a unidade sem o ganho que ela mesma colocou (o original como o produtor
  // mixou). Assim "descer" e "subir" valem em relação ao original, nunca ao alvo anterior, e o
  // ganho final é absoluto
  const baseClips = applyVolumeTargetChanges(st.clips, o.unitId, e.unitClips.map((c) => ({ clipId: c.id, factor: 1 })));
  const plan = buildPlan(ctx, o.songId, baseClips, rate);
  const nowDb = Math.max(...e.unitClips.map((c) => toDb(unitFactorOf(c, o.unitId))));
  const curDb = Number.isFinite(nowDb) ? nowDb : 0;

  // o que entra: o original de cada clipe limitado, com as envoltórias das outras unidades
  const fromOriginal = new Map<string, Blob>();
  const origIdOf = new Map<string, string>();
  const others: EnvelopeRef[][] = [];
  for (const pc of plan.clips) {
    const c = byId.get(pc.id) as AudioClip;
    const refs: EnvelopeRef[] = [];
    if (pc.bus === 0) {
      if (c.volumeLimit) {
        const blob = originalBlob(c.volumeLimit.orig);
        if (!blob) throw new LimitFailure(`Não achei o arquivo original de "${c.name}". Use Voltar ao original e aplique de novo.`);
        fromOriginal.set(c.id, blob);
        origIdOf.set(c.id, c.volumeLimit.orig);
        for (const [u, m] of Object.entries(c.volumeLimit.units)) {
          if (u === o.unitId) continue;
          const env = await envelopeByKey(m.env);
          if (!env) throw new LimitFailure(`Não achei a redução guardada de "${c.name}". Use Voltar ao original e aplique de novo.`);
          refs.push({ env, map: m.map });
        }
      } else {
        // sem limitador ainda: o arquivo de agora é o original
        const blob = getClipSource(c.id);
        const id = blob ? knownSourceId(blob) ?? await identifySource(blob).catch(() => null) : null;
        if (!blob || !id) throw new LimitFailure(`O áudio de "${c.name}" ainda não está num arquivo. Salve o projeto e tente de novo.`);
        origIdOf.set(c.id, id);
      }
    }
    others.push(refs);
  }

  const ceiling0 = LIMIT_CEILING_DBTP - ENV_MARGIN_DB;
  const setup: SessionSetup = {
    plan, format: mono ? 'mono' : 'stereo', block: blockSizeFor(plan.totalFrames, rate),
    // a prévia dá o ganho sobre o de agora; o rastreio é na base
    floor: scanFloorFor(e.preview ? e.preview.gainDb + curDb : null, ceiling0), others,
  };
  const port = workerPort(setup) ?? localPort(setup);
  const reader = makeReader(o.songId, rate, {
    sourceOf: (clipId) => fromOriginal.get(clipId) ?? getClipSource(clipId),
    useMemory: (clipId) => !fromOriginal.has(clipId),
  });
  try {
    // A: o original (o "antes")
    const before = await runSongMeasure({
      plan, read: reader.read, shouldStop: o.shouldStop,
      meter: counted(scanMeter(port), plan.windows, (f) => o.progress('reading', 0.4 * f)),
    });
    const lufsBefore = lufsOf(before, mono);
    const unitPeak = mono ? before.peakM : before.peakS;
    if (!(unitPeak > 0) || (o.target.mode === 'lufs' && lufsBefore === null)) {
      return { ...emptyPrepared(o, e), result: { ...emptyResult(o.songId), status: 'skipped', error: 'Sem som acima do mínimo da medida.' } };
    }

    // o ganho e a envoltória, sobre a base. Descer nunca limita; o modo PICO nunca limita
    const lufsMode = o.target.mode === 'lufs';
    const wanted = lufsMode ? o.target.value - (lufsBefore as number) : o.target.value - toDb(unitPeak);
    const raise = lufsMode && wanted > 0;
    // quanto a saída passaria de -1 dBTP com o ganho inteiro (a mesma conta da prévia): decide o teto
    const overDb = outPeakDb(before, mono, wanted) - LIMIT_CEILING_DBTP;
    let ceiling = ceiling0;
    const solveAt = (ceilingDb: number) => port.call<SessionSolve>({
      method: 'solve', args: [{ target: o.target.value, capDb: o.capDb, force: o.force, ceilingDb, overDb }],
    });
    let solve: SessionSolve | null = raise ? await solveAt(ceiling) : null;
    let own: Envelope | null = solve?.envelope ?? null;
    let gainDb = solve ? solve.gainDb : wanted;
    // nem dava para ficar onde estava (o original já passa do teto mais do que o teto da redução)
    const blocked = !!solve && solve.capped && !own && !(solve.gainDb > 0);
    // modo "só esta" com o resto passando sozinho: a saída não fica pior do que estava, mas o
    // limitador da filha não traz o resto para -1 dBTP
    const restOver = !!solve && solve.restOverBlocks > 0;
    const hotOut = !!solve && !restOver && solve.hotBlocks > 0;
    const restAt = solve?.restOverAt;
    const allowedDb = restOver || hotOut ? Math.max(LIMIT_CEILING_DBTP, outPeakDb(before, mono)) : LIMIT_CEILING_DBTP;
    const withRest = plan.clips.some((c) => c.bus === 1);

    // C: conferência com o medidor do programa (na pasta sem limitador, a medida da base já é exata);
    // o pico passou, baixa o teto da envoltória e refaz
    let check: MixResult | null = null;
    if (raise && !blocked) {
      for (let tries = 0; ; tries++) {
        let peakNow: number;
        if (own || withRest) {
          await port.call({ method: 'checkBegin', args: [gainDb] });
          check = await runSongMeasure({
            plan, read: reader.read, shouldStop: o.shouldStop,
            meter: counted(checkMeter(port), plan.windows, (f) => o.progress('checking', 0.4 + 0.3 * f)),
          });
          peakNow = outPeakDb(check, mono);
        } else {
          check = null;
          peakNow = outPeakDb(before, mono, gainDb);
        }
        const over = peakNow - allowedDb;
        if (over <= 1e-6 || tries >= 3) break;
        ceiling -= over + 0.05;
        solve = await solveAt(ceiling);
        own = solve.envelope;
        gainDb = solve.gainDb;
      }
    }

    // acerto fino pelo ganho do clipe: o que o medidor do programa achou contra o alvo, sem a saída
    // passar do teto (o que faltar fica abaixo do alvo, com aviso)
    const measuredAt = check ? lufsOf(check, mono) : lufsBefore === null ? null : lufsBefore + gainDb;
    let delta = 0;
    let peakTrim = false;
    if (lufsMode && check && own && measuredAt !== null) {
      const want = o.target.value - measuredAt;
      if (Math.abs(want) >= 0.005) delta = want;
    }
    if (raise && !blocked) {
      const ref = check ?? before;
      const at = check ? 0 : gainDb;
      if (allowedDb > LIMIT_CEILING_DBTP) {
        if (delta > 0) delta = 0;
      } else {
        const fit = gainUnderCeiling(ref, mono, at + delta, at - 48);
        const room = (fit ?? at - 48) - at;
        if (room < delta - 1e-6) {
          peakTrim = delta - room > LIMIT_EPS_DB || !own;
          delta = room;
        }
      }
    }
    const finalDb = gainDb + delta;
    const peakFrame = mono ? before.peakFrameM : before.peakFrameS;
    const peakAt = peakFrame >= 0 ? (plan.originFrame + peakFrame) / plan.sampleRate : 0;
    const lufsAfter = lufsMode ? (measuredAt === null ? null : measuredAt + delta) : lufsBefore === null ? null : lufsBefore + finalDb;
    const maxDb = own ? envelopeMaxDb(own) : 0;
    const capped = !!solve?.capped && !o.force;
    const shortDb = lufsMode && lufsAfter !== null && o.target.value - lufsAfter > LIMIT_EPS_DB ? o.target.value - lufsAfter : 0;
    const forced = !!own && o.force && maxDb > o.capDb + LIMIT_EPS_DB;
    const peakAfter = check ? outPeakDb(check, mono, delta) : outPeakDb(before, mono, finalDb);

    // a envoltória desta unidade (chave pelo conteúdo)
    let ownMark: Omit<VolumeLimitUnitMark, 'map'> | null = null;
    if (own) {
      const bytes = encodeEnvelope(own);
      const env = envelopeKeyOf(bytes);
      registerEnvelope(env, own, bytes);
      ownMark = {
        env, maxDb: round2(maxDb), target: o.target.value, peakAt: round2(peakAt),
        ...(forced ? { forced: true } : {}), ...(shortDb > 0 ? { shortDb: round2(shortDb) } : {}),
        ...(Number.isFinite(peakAfter) ? { peakDb: round2(peakAfter) } : {}),
      };
    }

    // B: a versão de cada clipe que muda de áudio
    const limits = new Map<string, { limit: VolumeLimitMark | null; peaks?: number[] }>();
    const idAfter = new Map<string, string | null>();
    const renders: Array<{ index: number; clip: AudioClip; key: string; next: VolumeLimitMark }> = [];
    for (let i = 0; i < plan.clips.length; i++) {
      const pc = plan.clips[i];
      if (pc.bus !== 0) continue;
      const c = byId.get(pc.id) as AudioClip;
      const orig = origIdOf.get(c.id) as string;
      const mark: VolumeLimitUnitMark | null = ownMark ? { ...ownMark, map: [plan.sampleRate, pc.at, pc.srcFrame, pc.frames] as LimitMap } : null;
      const next = limitWith(c.volumeLimit, orig, o.unitId, mark, c.volumeLimit ? undefined : c.waveformPeaks);
      if (!next) {
        if (c.volumeLimit) {
          // volta ao original: a identidade dele precisa estar lida para a medida valer na hora
          const ob = fromOriginal.get(c.id);
          if (ob && knownSourceId(ob) === null) await identifySource(ob).catch(() => null);
          limits.set(c.id, { limit: null });
          idAfter.set(c.id, c.volumeLimit.orig);
        }
        continue;
      }
      limits.set(c.id, { limit: next });
      if (next.key === c.volumeLimit?.key) continue;
      if (!c.volumeLimit) registerOriginal(orig, getClipSource(c.id) as Blob, c.fileName || c.name);
      if (!versionOf(next.key)) renders.push({ index: i, clip: c, key: next.key, next });
    }
    for (let r = 0; r < renders.length; r++) {
      const { index, clip, key } = renders[r];
      const columns = (clip.volumeLimit?.origPeaks ?? clip.waveformPeaks)?.length
        || Math.min(24000, Math.max(8000, Math.round(clip.duration * 100)));
      const made = await renderVersion({
        port, reader, plan, index, clip, key, columns, shouldStop: o.shouldStop,
        progress: (f) => o.progress('writing', 0.7 + 0.3 * ((r + f) / renders.length)),
      });
      registerVersion(key, made.blob, made.peaks);
    }
    for (const [clipId, l] of limits) {
      if (!l.limit) continue;
      const c = byId.get(clipId) as AudioClip;
      if (l.limit.key === c.volumeLimit?.key) continue;
      const v = versionOf(l.limit.key);
      if (!v) throw new LimitFailure(`Não consegui gravar o áudio limitado de "${c.name}".`);
      if (v.peaks?.length) l.peaks = v.peaks;
      idAfter.set(clipId, knownSourceId(v.blob) ?? await identifySource(v.blob));
    }

    // as mudanças: o fator absoluto (sobre a base) em todos os clipes da unidade; a marca e a onda
    // nos que soam
    const k = Math.pow(10, finalDb / 20);
    const kAtCheck = Math.pow(10, gainDb / 20);
    const changes: VolumeTargetChange[] = [];
    const changesAtCheck: VolumeTargetChange[] = [];
    for (const c of e.unitClips) {
      const l = limits.get(c.id);
      const limitPart = l ? { limit: l.limit, ...(l.peaks ? { peaks: l.peaks } : {}) } : {};
      changes.push({ clipId: c.id, factor: k, ...limitPart });
      changesAtCheck.push({ clipId: c.id, factor: kAtCheck, ...(l ? { limit: l.limit } : {}) });
    }

    // medidas: a de depois (com a assinatura dos arquivos novos) e a do original (na base)
    const idOfAfter: SourceIdOf = (clipId) => (idAfter.has(clipId) ? idAfter.get(clipId) ?? null : idNow(clipId));
    const clipsAfter = applyVolumeTargetChanges(st.clips, o.unitId, changes);
    const sigAfter = structureSig(ctx, o.songId, clipsAfter, rate, idOfAfter);
    const restGains = measuredGains(ctx, o.songId, baseClips, 'rest');
    const gainsBase = measuredGains(ctx, o.songId, baseClips, 'unit');
    let after: TrackLevelEntry | null = null;
    if (sigAfter) {
      after = check
        ? entryFromResult(check, plan, sigAfter, measuredGains(ctx, o.songId, applyVolumeTargetChanges(st.clips, o.unitId, changesAtCheck), 'unit'), restGains)
        : entryFromResult(before, plan, sigAfter, gainsBase, restGains);
    }
    const limitsAfter = unitLimits(clipsAfter, ctx, o.songId);
    const sigIn = limitsAfter ? inputSigOf(clipsAfter, ctx, o.songId, rate, idOfAfter) : null;
    const beforeEntry = sigIn ? entryFromResult(before, plan, sigIn, gainsBase, restGains) : null;

    const audioChanged = [...limits.entries()].some(([clipId, l]) => (l.limit?.key ?? null) !== (byId.get(clipId)?.volumeLimit?.key ?? null));
    const sameGain = e.unitClips.every((c) => Math.abs(toDb(unitFactorOf(c, o.unitId)) - finalDb) < AT_TARGET_DB);
    const status: VolumeTargetStatus = own ? 'limited' : sameGain && !audioChanged ? 'unchanged' : 'gain';
    return {
      songId: o.songId, fp: e.fp, sources: e.sources, changes: status === 'unchanged' ? [] : changes,
      before: beforeEntry ?? undefined, after,
      result: {
        ...emptyResult(o.songId), status, gainDb: finalDb - curDb, limitDb: round2(maxDb), lufsBefore, lufsAfter, peakAfterDb: peakAfter,
        capped: capped && shortDb > 0, shortDb, forced, heavy: maxDb > LIMIT_HEAVY_DB, peakAt, restOver,
        notice: limitNotice({
          trackName, songName: e.songName || 'sem nome', peakAt, shortDb, maxDb, forced, blocked,
          peakTrim: peakTrim && !(capped && !blocked), restOver, hotOut, restAt,
        }),
      },
    };
  } finally {
    reader.release();
    port.close();
  }
}

function emptyPrepared(o: SongCtx, e: LimitEnv): Omit<Prepared, 'result'> {
  return { songId: o.songId, fp: e.fp, sources: e.sources, changes: [], before: undefined, after: null };
}

/** Texto da falha de uma música, com o nome do arquivo. */
function failureText(err: unknown): string {
  if (err instanceof LimitFailure) return err.message;
  if (err instanceof MeasureFailure) {
    const clip = err.clipId ? useStore.getState().clips.find((c) => c.id === err.clipId) : undefined;
    const file = clip?.fileName || clip?.name || 'um arquivo';
    if (err.kind === 'missing') return `Não achei o arquivo "${file}".`;
    if (err.kind === 'format') return `Não consegui ler o formato de "${file}".`;
    if (err.kind === 'memory') return `Faltou memória para ler "${file}".`;
    return `Não consegui ler "${file}".`;
  }
  return 'Não consegui ajustar esta música.';
}

// ---------------------------------------------------------------- a vez no portão

type StopReason = 'play' | 'canceled' | 'changed';

/**
 * Espera a vez no portão, na frente do trabalho invisível (o Aplicar é o que a janela espera);
 * música começando a tocar ou cancelar desistem da espera. O aviso segue a mesma regra da análise
 * (waitNotice): só espera real e longa, com o motivo certo, e depois de avisar fica até a vez chegar.
 */
function waitTurn(onWait: (w: WaitNotice) => void, stopReason: () => StopReason | null): Promise<BackgroundLease | StopReason> {
  return new Promise((resolve) => {
    let done = false;
    const started = Date.now();
    let shown: WaitNotice = null;
    const timer = setInterval(() => {
      if (done) return;
      const why = stopReason();
      if (why) {
        done = true;
        clearInterval(timer);
        resolve(why);
        return;
      }
      const next = waitNotice({
        playing: useStore.getState().transport.isPlaying,
        elapsedMs: Date.now() - started,
        busyMs: BUSY_NOTICE_MS,
        reason: backgroundWaitReason(),
        shown,
      });
      if (next === shown) return;
      shown = next;
      onWait(next);
    }, 200);
    acquireBackgroundTurn({ priority: 'foreground' }).then((lease) => {
      if (done) { lease.release(); return; }
      done = true;
      clearInterval(timer);
      resolve(lease);
    }, () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      resolve('canceled');
    });
  });
}

// ---------------------------------------------------------------- aplicar

const MAX_SONG_TRIES = 5;
let queue: Promise<unknown> = Promise.resolve();

/**
 * Aplica o alvo na unidade, nas músicas pedidas (na ordem). Tudo muda de uma vez no fim (um passo
 * no Desfazer): o ganho, o limitador e o áudio de cada clipe, a medida do original
 * (trackLevelOriginals, gravada antes de o áudio trocar) e a medida de depois (trackLoudness).
 */
export function applyVolumeTarget(req: VolumeTargetRequest): Promise<VolumeTargetReport> {
  const run = queue.catch(() => null).then(() => runTarget(req));
  queue = run;
  return run;
}

async function runTarget(req: VolumeTargetRequest): Promise<VolumeTargetReport> {
  const capDb = req.capDb ?? LIMIT_CAP_DB;
  const total = req.songs.length;
  const results: VolumeTargetSongResult[] = [];
  const prepared: Prepared[] = [];
  let done = 0;
  const progress = (songId: string | null, phase: VolumeTargetPhase | null, songFraction: number, waitingFor: WaitNotice = null) => {
    req.onProgress?.({
      unitId: req.unitId, done, total, songId, phase,
      fraction: total > 0 ? Math.min(1, (done + songFraction) / total) : 1, waiting: waitingFor,
    });
  };
  const stopped = (why: StopReason): VolumeTargetReport => ({
    applied: false, stopped: why,
    message: why === 'play' ? STOPPED_PLAY_LINE : why === 'canceled' ? STOPPED_CANCEL_LINE : STOPPED_CHANGED_LINE,
    songs: results, notices: [],
  });
  const stopReason = (): StopReason | null => {
    if (req.signal?.aborted) return 'canceled';
    if (useStore.getState().transport.isPlaying) return 'play';
    return null;
  };

  for (const s of req.songs) {
    for (let tries = 1; ; tries++) {
      const why = stopReason();
      if (why) return stopped(why);
      progress(s.songId, 'waiting', 0);
      const turn = await waitTurn((w) => progress(s.songId, 'waiting', 0, w), stopReason);
      if (typeof turn === 'string') return stopped(turn);
      let retry = false;
      try {
        const alive = () => !req.signal?.aborted;
        const p = await processSong({
          unitId: req.unitId, songId: s.songId, target: req.target, capDb, force: !!s.force,
          shouldStop: () => !alive() || turn.shouldStop(),
          progress: (phase, f) => progress(s.songId, phase, f),
        });
        if (turn.stale()) return stopped('changed');
        prepared.push(p);
        results.push(p.result);
      } catch (err) {
        if (req.signal?.aborted) return stopped('canceled');
        if (turn.stale()) return stopped('changed');
        if (useStore.getState().transport.isPlaying) return stopped('play');
        if (isAbort(err) || (err as Error)?.name === 'WorkerError') {
          retry = tries < MAX_SONG_TRIES;
          if (!retry) results.push({ ...emptyResult(s.songId), status: 'failed', error: 'O programa ficou ocupado. Tente de novo.' });
        } else {
          console.warn('[controle de volume] não consegui ajustar a música', err);
          results.push({ ...emptyResult(s.songId), status: 'failed', error: failureText(err) });
        }
      } finally {
        turn.release();
      }
      if (!retry) break;
    }
    done++;
    progress(null, null, 0);
  }

  // tudo de uma vez: confere que nada mudou desde as contas
  const why = stopReason();
  if (why) return stopped(why);
  for (const p of prepared) if (!stillSame(p, req.unitId)) return stopped('changed');
  const st = useStore.getState();
  const changes = prepared.flatMap((p) => p.changes);
  for (const p of prepared) {
    // a medida do original fica (o Desfazer pode voltar a marca; ela vale pela assinatura)
    if (!p.before) continue;
    rememberOriginal(req.unitId, p.songId, st.trackLevelOriginals?.[req.unitId]?.[p.songId]);
    st.setTrackLevelOriginal(req.unitId, p.songId, p.before);
    rememberOriginal(req.unitId, p.songId, p.before);
  }
  for (const p of prepared) if (p.after) rememberMeasure(req.unitId, p.songId, st.trackLoudness?.[req.unitId]?.[p.songId]);
  st.commitVolumeTarget(req.unitId, changes, { target: req.target });
  for (const p of prepared) {
    if (!p.after) continue;
    useStore.getState().setTrackLoudness(req.unitId, p.songId, p.after);
    rememberMeasure(req.unitId, p.songId, p.after);
  }
  return {
    applied: changes.length > 0, stopped: null, message: null, songs: results,
    notices: results.map((r) => r.notice).filter((n): n is string => !!n),
  };
}

// ---------------------------------------------------------------- versão que falta

/**
 * Refaz a versão da marca de um clipe que não está no registro (o vigia pede): o original × as
 * envoltórias da marca, sem conta nova.
 */
async function rebuildVersion(clip: AudioClip): Promise<void> {
  const lim = clip.volumeLimit;
  if (!lim || versionOf(lim.key)) return;
  const orig = originalBlob(lim.orig);
  if (!orig) throw new LimitFailure('sem o original');
  const refs: EnvelopeRef[] = [];
  for (const m of Object.values(lim.units)) {
    const env = await envelopeByKey(m.env);
    if (!env) throw new LimitFailure('sem a envoltória');
    refs.push({ env, map: m.map });
  }
  const rate = deviceSampleRate();
  const windowFrames = Math.max(1, Math.round(5 * rate));
  // plano mínimo: só o clipe, para a passada de gravação (sem limitador novo)
  const plan: SongPlan = {
    songId: clip.songId, sampleRate: rate, originFrame: 0, totalFrames: 1, windowFrames, windows: 1,
    clips: [{
      id: clip.id, trackId: clip.trackId, at: 0, srcFrame: 0, frames: 1, gain: 1, m: [1, 0, 0, 1], bus: 0,
      fadeInFrames: 0, fadeOutFrames: 0, fadeCurveIn: 'linear', fadeCurveOut: 'linear',
    }],
    unitClipIds: [clip.id], restCount: 0,
  };
  const setup: SessionSetup = { plan, format: 'stereo', block: 16, floor: 0, others: [refs] };
  const lease = await acquireBackgroundTurn();
  const port = workerPort(setup) ?? localPort(setup);
  const reader = makeReader(clip.songId, rate, { sourceOf: () => orig, useMemory: () => false });
  try {
    const columns = clip.waveformPeaks?.length || Math.min(24000, Math.max(8000, Math.round(clip.duration * 100)));
    // a música começou a tocar ou o programa precisou da vez: para (quem pediu tenta de novo depois)
    const made = await renderVersion({
      port, reader, plan, index: 0, clip, key: lim.key, columns,
      shouldStop: () => lease.shouldStop() || lease.stale(), progress: () => { /* em segundo plano */ },
    });
    if (lease.stale()) throw abortError();
    registerVersion(lim.key, made.blob, made.peaks);
  } finally {
    reader.release();
    port.close();
    lease.release();
  }
}

setVersionBuilder(rebuildVersion);

/** A linha da entrada da unidade numa música (sem a redução dela): a prévia usa esta, nunca a medida limitada. */
export function inputLineOf(unitId: string, songId: string): InputLine {
  const st = useStore.getState();
  return unitInputLine(st, unitContext(st.tracks, unitId, st.lrMasterActive), songId, deviceSampleRate(), idNow);
}
