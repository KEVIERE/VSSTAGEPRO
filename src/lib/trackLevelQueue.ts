// Fila da análise do Controle de volume, sem depender do navegador: o store, o portão de fundo, o
// leitor dos arquivos e o medidor chegam de fora (trackLevelAnalyzer liga os de verdade; os testes
// ligam falsos). Regras:
// - uma unidade por vez; analisar outra (ou cancelar) para a anterior, que não grava mais nada;
// - uma música por vez, pelo portão de fundo: com Play, música abrindo ou clique recente, para
//   entre as janelas de 5 s e a música volta para a fila (não é falha);
// - antes de medir, a identidade do conteúdo de cada arquivo (5 fatias de 8 KB, sem o portão, uma
//   por vez): é ela que diz se a medida guardada ainda vale;
// - "Analisar de novo" (force) mede tudo de novo sem apagar nada: a medida antiga fica na tela e é
//   trocada quando a nova chega. As falhas antigas são esquecidas;
// - a medida de um clipe sozinho, inteiro e sem fade vai para o cache por arquivo deste computador;
//   sem force, o cache por arquivo poupa a medida.
import type { ProjectState, Song, TrackLevelEntry } from '../types.ts';
import { collectFolderIds, folderOf, unitContext, type SongPlan } from './trackLevelCore.ts';
import {
  cacheableSource, entryFromFileLevel, entryFromResult, fileLevelFrom, fileLevelKey, songJob, soleSimpleClip, type SongJob, type SourceIdOf,
} from './trackLevelCache.ts';
import type { FileLevelCache } from './trackLevelFileCache.ts';
import { isAbort, MeasureFailure, type FailureKind, type MixResult } from './trackLevelRun.ts';

export type QueueState = Pick<ProjectState, 'songs' | 'playlist' | 'tracks' | 'clips' | 'lrMasterActive' | 'trackLoudness'> & {
  transport: { isPlaying: boolean };
};

/** A vez no portão de fundo. */
export interface Turn {
  release(): void;
  /** Play, música abrindo ou clique: parar entre as janelas. */
  shouldStop(): boolean;
  /** O projeto trocou: o resultado não vale mais. */
  stale(): boolean;
}

export interface QueueDeps {
  getState(): QueueState;
  setTrackLoudness(unitId: string, songId: string, entry: TrackLevelEntry): void;
  acquireTurn(): Promise<Turn>;
  rate(): number;
  /** Arquivo do clipe; null: sem arquivo. */
  sourceOf(clipId: string): Blob | null;
  /** Lê a identidade do conteúdo (impressão digital). */
  identify(blob: Blob): Promise<string>;
  /** Identidade já conhecida; null: ainda não lida. */
  idOf: SourceIdOf;
  measure(songId: string, plan: SongPlan, shouldStop: () => boolean): Promise<MixResult>;
  fileCache: FileLevelCache;
  /** Relógio de parede (ms), para o cache por arquivo. */
  now(): number;
  /** Relógio de medir tempo gasto (ms). */
  clock(): number;
  /** Pausa entre os arquivos identificados com a música tocando (ms). */
  pace?(ms: number): Promise<void>;
  warn?(message: string, err: unknown): void;
}

export interface SongFailure {
  kind: FailureKind;
  clipId: string | null;
  fileName: string;
  /** Assinatura da estrutura na hora da falha: mudou, tenta de novo. */
  sig: string;
}

export interface AnalysisProgress {
  unitId: string;
  done: number;
  total: number;
  /** Música sendo medida agora. */
  currentSongId: string | null;
  /** Esperando a vez: música tocando ('play') ou o programa ocupado ('busy'). */
  waiting: 'play' | 'busy' | null;
  /** Segundos que faltam (só depois da primeira música medida). */
  etaSec: number | null;
  /** "Analisar de novo": as medidas antigas ficam na tela até a nova chegar. */
  force: boolean;
}

/** Músicas na ordem da playlist e, depois, as que não estão nela. */
export function songsInOrder(state: Pick<ProjectState, 'songs' | 'playlist'>): Song[] {
  const byId = new Map(state.songs.map((s) => [s.id, s]));
  const out: Song[] = [];
  const seen = new Set<string>();
  for (const p of [...state.playlist].sort((a, b) => a.order - b.order)) {
    const s = byId.get(p.songId);
    if (s && !seen.has(s.id)) { out.push(s); seen.add(s.id); }
  }
  for (const s of state.songs) if (!seen.has(s.id)) { out.push(s); seen.add(s.id); }
  return out;
}

const failKey = (unitId: string, songId: string) => `${unitId}\u0000${songId}`;
/** Espera antes de dizer na tela que a análise está esperando a vez. */
const WAIT_NOTICE_MS = 150;
const PLAYING_PACE_MS = 15;

export function createTrackLevelQueue(deps: QueueDeps) {
  // ------------------------------------------------------------ falhas
  const failures = new Map<string, SongFailure>();
  let failuresRev = 0;
  const failureListeners = new Set<() => void>();
  const touchFailures = () => { failuresRev++; failureListeners.forEach((l) => l()); };
  const failureFor = (unitId: string, songId: string, sig: string | null): SongFailure | null => {
    if (sig === null) return null;
    const f = failures.get(failKey(unitId, songId));
    return f && f.sig === sig ? f : null;
  };
  const clearFailures = (unitId: string) => {
    let changed = false;
    for (const k of [...failures.keys()]) if (k.startsWith(`${unitId}\u0000`)) { failures.delete(k); changed = true; }
    if (changed) touchFailures();
  };

  // ------------------------------------------------------------ progresso
  let progress: AnalysisProgress | null = null;
  const listeners = new Set<() => void>();
  const setProgress = (p: AnalysisProgress | null) => { progress = p; listeners.forEach((l) => l()); };

  let token = 0;

  const jobOf = (st: QueueState, unitId: string, songId: string): SongJob => {
    const ctx = unitContext(st.tracks, unitId, st.lrMasterActive);
    return songJob(st, ctx, songId, deps.rate(), deps.idOf);
  };

  /** A música precisa de medida (ou, com force, de medida nova)? */
  const wants = (job: SongJob, unitId: string, force: boolean) =>
    job.plan.clips.length > 0 && (force || !job.level) && !failureFor(unitId, job.songId, job.sig);

  /** Lê a identidade dos arquivos da unidade e do resto da pasta, música por música. */
  async function identify(unitId: string, songIds: ReadonlyArray<string>, alive: () => boolean): Promise<void> {
    const st = deps.getState();
    const folderIds = collectFolderIds(st.tracks, folderOf(st.tracks, unitId));
    for (const songId of songIds) {
      for (const c of st.clips) {
        if (!alive()) return;
        if (c.songId !== songId || !folderIds.has(c.trackId) || deps.idOf(c.id) !== null) continue;
        const blob = deps.sourceOf(c.id);
        if (!blob) continue;
        try {
          await deps.identify(blob);
        } catch (err) {
          deps.warn?.('[controle de volume] não consegui conferir o arquivo', err);
        }
        if (deps.pace && deps.getState().transport.isPlaying) await deps.pace(PLAYING_PACE_MS);
      }
    }
  }

  /** Espera a vez, avisando na tela se demorar (música tocando ou programa ocupado). */
  async function waitTurn(base: Omit<AnalysisProgress, 'waiting'>, alive: () => boolean): Promise<Turn> {
    let got = false;
    const mark = () => {
      if (got || !alive()) return;
      setProgress({ ...base, waiting: deps.getState().transport.isPlaying ? 'play' : 'busy' });
    };
    const timer = setTimeout(mark, WAIT_NOTICE_MS);
    const ticker = setInterval(mark, 1000);
    try {
      return await deps.acquireTurn();
    } finally {
      got = true;
      clearTimeout(timer);
      clearInterval(ticker);
    }
  }

  /**
   * Mede a unidade em todas as músicas que ainda não têm medida válida (com force, em todas), na
   * ordem da playlist.
   */
  async function analyzeUnit(unitId: string, options?: { force?: boolean }): Promise<void> {
    const mine = ++token;
    const alive = () => mine === token;
    const force = !!options?.force;
    if (force) clearFailures(unitId);
    const rate = deps.rate();
    const order = songsInOrder(deps.getState()).map((s) => s.id);
    setProgress({ unitId, done: 0, total: 0, currentSongId: null, waiting: null, etaSec: null, force });
    await identify(unitId, order, alive);
    if (!alive()) return;
    // Trabalho de cada música: o trecho que passa no medidor mais o áudio lido de cada clipe
    // (segundos). A previsão usa o tempo gasto por unidade de trabalho nas músicas já medidas.
    const first = deps.getState();
    const workBySong = new Map<string, number>();
    const todo: string[] = [];
    for (const songId of order) {
      const job = jobOf(first, unitId, songId);
      if (!wants(job, unitId, force)) continue;
      todo.push(songId);
      const readFrames = job.plan.clips.reduce((sum, c) => sum + c.frames, 0);
      workBySong.set(songId, Math.max(1, (job.plan.totalFrames + readFrames) / rate));
    }
    const total = todo.length;
    if (total === 0) { if (alive()) setProgress(null); return; }
    let done = 0;
    let secPerWork: number | null = null;
    const workOf = (songId: string) => workBySong.get(songId) ?? 1;
    const eta = (from: number) => (secPerWork === null ? null : todo.slice(from).reduce((sum, id) => sum + workOf(id) * (secPerWork as number), 0));
    const base = (i: number) => ({ unitId, done, total, currentSongId: todo[i] ?? null, etaSec: eta(i), force });
    setProgress({ ...base(0), waiting: null });
    try {
      for (let i = 0; i < todo.length && alive();) {
        const songId = todo[i];
        const turn = await waitTurn(base(i), alive);
        let retry = false;
        try {
          if (!alive()) break;
          setProgress({ ...base(i), waiting: null });
          const st = deps.getState();
          let job = jobOf(st, unitId, songId);
          if (job.sig === null) {
            // arquivo novo desde o começo: confere e monta de novo
            await identify(unitId, [songId], alive);
            job = jobOf(deps.getState(), unitId, songId);
          }
          if (alive() && job.sig !== null && wants(job, unitId, force)) {
            retry = await measureSong(unitId, job, turn, force, alive, (spentMs) => {
              const work = workOf(songId);
              const spent = spentMs / 1000;
              secPerWork = secPerWork === null ? spent / work : (secPerWork + spent / work) / 2;
            });
          }
        } finally {
          turn.release();
        }
        if (retry) continue;
        i++;
        done++;
        if (alive()) setProgress({ ...base(i), waiting: null });
      }
    } finally {
      if (alive()) setProgress(null);
    }
  }

  /** Mede uma música. true: o Play veio no meio (ou o worker caiu), a música volta para a fila. */
  async function measureSong(unitId: string, job: SongJob, turn: Turn, force: boolean, alive: () => boolean, spent: (ms: number) => void): Promise<boolean> {
    const st = deps.getState();
    const sig = job.sig as string;
    const rate = job.plan.sampleRate;
    const sole = soleSimpleClip(job.plan, st.clips);
    const soleId = sole ? deps.idOf(sole.id) : null;
    const fileKey = cacheableSource(soleId) ? fileLevelKey(soleId, rate) : null;
    const known = fileKey && !force ? deps.fileCache.get(fileKey) : null;
    const fromFile = known ? entryFromFileLevel(known, job.plan, sig, job.gains, job.restGains) : null;
    if (fromFile) {
      if (alive() && !turn.stale()) deps.setTrackLoudness(unitId, job.songId, fromFile);
      return false;
    }
    const t0 = deps.clock();
    try {
      const r = await deps.measure(job.songId, job.plan, () => !alive() || turn.shouldStop());
      if (alive() && !turn.stale()) {
        const entry = entryFromResult(r, job.plan, sig, job.gains, job.restGains);
        deps.setTrackLoudness(unitId, job.songId, entry);
        const fl = fileKey ? fileLevelFrom(entry, job.plan, deps.now()) : null;
        if (fileKey && fl) deps.fileCache.put(fileKey, fl);
        spent(deps.clock() - t0);
      }
      return false;
    } catch (err) {
      if (!alive() || turn.stale()) return false;
      if ((isAbort(err) && turn.shouldStop()) || (err as Error)?.name === 'WorkerError') return true;
      const f = err instanceof MeasureFailure ? err : new MeasureFailure('unreadable', null, String(err));
      const clip = f.clipId ? st.clips.find((c) => c.id === f.clipId) : undefined;
      failures.set(failKey(unitId, job.songId), { kind: f.kind, clipId: f.clipId, fileName: clip?.fileName || clip?.name || 'um arquivo', sig });
      touchFailures();
      deps.warn?.('[controle de volume] não consegui medir', err);
      return false;
    }
  }

  return {
    analyzeUnit,
    /** Para a análise em andamento (janela fechada, unidade trocada). */
    cancel(): void {
      token++;
      setProgress(null);
    },
    progress: (): AnalysisProgress | null => progress,
    onProgress(fn: () => void): () => void {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    failureFor,
    failuresRevision: () => failuresRev,
    onFailures(fn: () => void): () => void {
      failureListeners.add(fn);
      return () => { failureListeners.delete(fn); };
    },
    /** Músicas desta unidade que ainda faltam medir. */
    pendingSongs(unitId: string): string[] {
      const st = deps.getState();
      return songsInOrder(st).map((s) => s.id).filter((id) => wants(jobOf(st, unitId, id), unitId, false));
    },
  };
}

export type TrackLevelQueue = ReturnType<typeof createTrackLevelQueue>;
