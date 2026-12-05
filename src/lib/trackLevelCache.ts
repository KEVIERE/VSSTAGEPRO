// Cache das medidas do Controle de volume, em dois níveis, e o formato da saída de cada unidade.
//  1. Unidade × música (trackLoudness[unidade][música], no projeto): a medida com a assinatura da
//     estrutura (conteúdo dos arquivos, cortes, fades, pans, taxa, LR) e o ganho de cada clipe na
//     hora da medida. Mudança só de ganho, igual em todos os clipes (o próprio Aplicar, o fader de
//     uma filha única), desloca a medida sem medir de novo. Mudança desigual (um clipe só, um mudo)
//     mede de novo.
//  2. Por arquivo (trackLevelFileCache, neste computador): a medida do arquivo inteiro com ganho 1
//     e pan 0. Vale quando o arquivo aparece sozinho, inteiro, sem fade e sem pan numa música (o
//     caso comum das pastas com uma trilha só), em qualquer música de qualquer projeto.
// O arquivo de cada clipe entra pela identidade do conteúdo (tamanho e impressão digital de 5
// fatias), não pelo nome: o Masterizar com IA troca o áudio e mantém nome e tamanho, e a medida
// antiga não pode continuar valendo. Desfazer o Masterizar volta o arquivo antigo, e a medida
// antiga volta a valer.
// Sem dependências do navegador.
import type { FileLevel, TrackLevelEntry, TrackLevelTarget } from '../types.ts';
import type { MixResult } from './trackLevelRun.ts';
import { audibleClipGain, buildPlan, playLengthOf, type PlanInputClip, type SongPlan, type UnitContext } from './trackLevelCore.ts';
import { normalizeMasterOutput } from './outputRoute.ts';
import { NO_OUTPUT, OFF_LABEL, outputLabel } from './timecode.ts';

/** Sobe quando a forma de medir muda: as medidas guardadas são refeitas. */
export const MEASURE_VERSION = 'trilha-lufs-3';
/** Abaixo disso a medida deslocada não vale (o portão de -70 LUFS pode mudar o que entra). */
export const MIN_SHIFTED_LUFS = -60;
/** Erro relativo aceito para dizer que todos os clipes mudaram o mesmo tanto. */
export const UNIFORM_TOLERANCE = 1e-6;
/** O atalho por arquivo só vale para clipes com pelo menos isto de áudio (segundos). */
export const FILE_CACHE_MIN_SEC = 3;
/** Limite de arquivos guardados neste computador. */
export const FILE_CACHE_LIMIT = 1500;

const num = (v: number) => (Number.isFinite(v) ? Number(v.toFixed(4)).toString() : String(v));

/** Hash curto de um texto (dois FNV-1a de 32 bits). */
export function hashText(s: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

// ---------------------------------------------------------------- identidade do arquivo

const FP_SLICE = 8192;
const FP_POINTS = [0.1, 0.3, 0.5, 0.7, 0.9];

/** Impressão digital do arquivo: hash de 5 fatias de 8 KB (a 10, 30, 50, 70 e 90% do arquivo). */
export async function fileFingerprint(blob: Blob): Promise<string> {
  const size = blob.size;
  let a = 0x811c9dc5;
  let b = 0x9747b28c;
  for (const p of FP_POINTS) {
    const from = Math.max(0, Math.min(size - FP_SLICE, Math.floor(size * p)));
    const bytes = new Uint8Array(await blob.slice(from, Math.min(size, from + FP_SLICE)).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) {
      a = Math.imul(a ^ bytes[i], 0x01000193);
      b = Math.imul(b ^ bytes[i], 0x5bd1e995) ^ (b >>> 13);
    }
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** Clipe sem arquivo (ainda não ligado, ou perdido): entra assim na assinatura. */
export const NO_SOURCE = 'sem-arquivo';
/** Marca da identidade de um arquivo que não abriu nem para conferir. */
export const UNREADABLE_SOURCE = 'ilegivel-';

const sourceIds = new WeakMap<Blob, string>();
let sourceRev = 0;
let unreadable = 0;
const sourceListeners = new Set<() => void>();

/** Identidade do conteúdo já conhecida ("tamanho:impressão"), ou null enquanto não foi lida. */
export function knownSourceId(blob: Blob | null | undefined): string | null {
  if (!blob) return NO_SOURCE;
  return sourceIds.get(blob) ?? null;
}

/** A identidade vale para o cache por arquivo (conteúdo lido de verdade). */
export const cacheableSource = (id: string | null): id is string => !!id && id !== NO_SOURCE && !id.includes(UNREADABLE_SOURCE);

/**
 * Lê a impressão digital do arquivo (uma vez por Blob) e avisa quem mostra as medidas. Arquivo
 * que não abre ganha uma identidade só dele: a medida tenta ler, falha e a janela mostra o erro
 * (sem conferir de novo sem parar), e nada é aproveitado de outro arquivo.
 */
export async function identifySource(blob: Blob): Promise<string> {
  const known = sourceIds.get(blob);
  if (known) return known;
  let id: string;
  try {
    id = `${blob.size}:${await fileFingerprint(blob)}`;
  } catch {
    id = `${blob.size}:${UNREADABLE_SOURCE}${++unreadable}`;
  }
  sourceIds.set(blob, id);
  sourceRev++;
  sourceListeners.forEach((l) => l());
  return id;
}

/** Identidade lida de verdade: "tamanho:impressão" (16 dígitos hexadecimais). */
const SOURCE_ID_FORMAT = /^\d+:[0-9a-f]{16}$/;

/**
 * Passa a identidade já lida para o pedaço novo do MESMO conteúdo (salvar e abrir o projeto trocam
 * o Blob de cada clipe; sem isto, toda medida esperava a conferência dos arquivos de novo). Só quem
 * gravou os bytes como estavam pode chamar: o tamanho tem que bater com a identidade, e identidade
 * de arquivo que não abriu ou de clipe sem arquivo não passa. Nunca troca uma identidade já lida.
 * Em lote, com um aviso só (cada aviso recalcula as linhas da janela). Devolve quantas adotou.
 */
export function adoptSourceIds(pairs: Iterable<readonly [Blob | null | undefined, string | null | undefined]>): number {
  let n = 0;
  for (const [to, id] of pairs) {
    if (!to || typeof id !== 'string' || !cacheableSource(id) || !SOURCE_ID_FORMAT.test(id) || sourceIds.has(to) || !id.startsWith(`${to.size}:`)) continue;
    sourceIds.set(to, id);
    n++;
  }
  if (n > 0) {
    sourceRev++;
    sourceListeners.forEach((l) => l());
  }
  return n;
}

export const sourceIdsRevision = () => sourceRev;
export function onSourceIds(fn: () => void): () => void {
  sourceListeners.add(fn);
  return () => { sourceListeners.delete(fn); };
}

/** Identidade do arquivo de cada clipe; null: ainda não lida (a assinatura espera). */
export type SourceIdOf = (clipId: string) => string | null;

// ---------------------------------------------------------------- assinatura e ganhos

/** Clipes que entram na medida da unidade nesta música: os dela e, no modo "só esta", os do resto. */
function measuredClips<T extends PlanInputClip>(ctx: UnitContext, songId: string, clips: ReadonlyArray<T>): { unit: T[]; rest: T[] } {
  const unit: T[] = [];
  const rest: T[] = [];
  for (const c of clips) {
    if (c.songId !== songId) continue;
    if (ctx.trackIds.has(c.trackId)) unit.push(c);
    else if (ctx.restIds.has(c.trackId)) rest.push(c);
  }
  const byId = (a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { unit: unit.sort(byId), rest: rest.sort(byId) };
}

/**
 * Assinatura da estrutura da unidade numa música: o que muda o som sem ser ganho. O ganho fica de
 * fora (vai em `gains`) para que aplicar não obrigue a medir de novo. Null enquanto o conteúdo de
 * algum arquivo não foi identificado.
 */
export function structureSig(ctx: UnitContext, songId: string, clips: ReadonlyArray<PlanInputClip>, sampleRate: number, idOf: SourceIdOf): string | null {
  const { unit, rest } = measuredClips(ctx, songId, clips);
  const parts = [MEASURE_VERSION, String(sampleRate), num(ctx.folderPan), ctx.lrMasterActive ? 'lr' : '-'];
  for (const [mark, list] of [['u', unit], ['r', rest]] as const) {
    for (const c of list) {
      const src = idOf(c.id);
      if (src === null) return null;
      parts.push([
        mark, c.id, c.trackId, src, num(c.startTime), num(c.trimStart ?? 0), num(c.trimEnd ?? 0),
        num(c.duration), num(c.fadeIn ?? 0), num(c.fadeOut ?? 0), c.fadeCurveIn ?? 'linear', c.fadeCurveOut ?? 'linear',
        num(ctx.trackPan.get(c.trackId) ?? 0),
      ].join(','));
    }
  }
  return hashText(parts.join('|'));
}

/**
 * Ganho de cada clipe na música: o do clipe (mudo e solo inclusos) × fader e mudo da filha. `rest`:
 * os clipes do resto da pasta (modo "só esta").
 */
export function measuredGains(ctx: UnitContext, songId: string, clips: ReadonlyArray<PlanInputClip>, which: 'unit' | 'rest' = 'unit'): Record<string, number> {
  const songClips = clips.filter((c) => c.songId === songId);
  const ids = which === 'unit' ? ctx.trackIds : ctx.restIds;
  const out: Record<string, number> = {};
  for (const c of songClips) {
    if (!ids.has(c.trackId)) continue;
    out[c.id] = audibleClipGain(c, songClips) * (ctx.trackGain.get(c.trackId) ?? 1);
  }
  return out;
}

/**
 * Quanto os ganhos mudaram desde a medida, igual em todos os clipes (multiplicador). Null quando
 * mudaram desigual, ou um clipe entrou, saiu ou voltou do mudo: precisa medir de novo.
 */
export function uniformRatio(was: Record<string, number>, now: Record<string, number>): number | null {
  const ids = new Set([...Object.keys(was), ...Object.keys(now)]);
  let k: number | null = null;
  for (const id of ids) {
    const a = was[id] ?? 0;
    const b = now[id] ?? 0;
    if (a === 0 && b === 0) continue;
    if (!(a > 0) || !(b > 0)) return null;
    const r = b / a;
    if (k === null) k = r;
    else if (Math.abs(r - k) > UNIFORM_TOLERANCE * k) return null;
  }
  return k === null || Math.abs(k - 1) <= UNIFORM_TOLERANCE ? 1 : k;
}

/**
 * Saída da pasta no modo "só esta", para a conta do teto: os picos da medida (linear) da saída
 * (y), do resto (r) e da filha (c), e quanto a filha (kU) e o resto (kR) mudaram desde a medida.
 */
export interface OutMeasure {
  y: number; yM: number;
  r: number; rM: number;
  c: number; cM: number;
  kU: number; kR: number;
}

/** A medida como ela vale agora. */
export interface LevelNow {
  lufsS: number | null;
  lufsM: number | null;
  peak: number;
  peakM: number;
  peakAt: number;
  peakAtM: number;
  activeSec: number;
  short: boolean;
  /** Quanto a medida foi deslocada por mudança uniforme de ganho (dB). */
  shiftDb: number;
  /** Modo "só esta": a saída da pasta. Null na pasta inteira (a saída é a própria medida). */
  out: OutMeasure | null;
}

/**
 * A medida guardada, deslocada pela mudança de ganho desde a medida. Null quando precisa medir de
 * novo: estrutura diferente, ganho que mudou desigual entre os clipes (da unidade ou do resto),
 * clipe que saiu ou voltou do mudo, ou medida deslocada perto do portão de -70 LUFS.
 */
export function levelNow(
  entry: TrackLevelEntry | null | undefined,
  sigNow: string | null,
  gainsNow: Record<string, number>,
  restGainsNow: Record<string, number> = {},
): LevelNow | null {
  if (!entry || entry.v !== 3 || sigNow === null || entry.sig !== sigNow || !entry.gains) return null;
  const kU = uniformRatio(entry.gains, gainsNow);
  if (kU === null) return null;
  const withRest = typeof entry.outPeak === 'number' && typeof entry.restPeak === 'number';
  const kR = uniformRatio(entry.restGains ?? {}, restGainsNow);
  if (kR === null) return null;
  const out: OutMeasure | null = withRest
    ? {
      y: entry.outPeak as number, yM: entry.outPeakM ?? 0,
      r: entry.restPeak as number, rM: entry.restPeakM ?? 0,
      c: entry.peak, cM: entry.peakM, kU, kR,
    }
    : null;
  const base = {
    peakAt: entry.peakAt, peakAtM: entry.peakAtM, activeSec: entry.activeSec, short: !!entry.short, out,
  };
  if (kU === 1) return { ...base, lufsS: entry.lufsS, lufsM: entry.lufsM, peak: entry.peak, peakM: entry.peakM, shiftDb: 0 };
  const shift = 20 * Math.log10(kU);
  const move = (v: number | null): number | null | undefined => {
    if (v === null) return undefined;
    const moved = v + shift;
    return v < MIN_SHIFTED_LUFS || moved < MIN_SHIFTED_LUFS ? undefined : moved;
  };
  const lufsS = move(entry.lufsS);
  const lufsM = move(entry.lufsM);
  if (lufsS === undefined || lufsM === undefined) return null;
  return { ...base, lufsS, lufsM, peak: entry.peak * kU, peakM: entry.peakM * kU, shiftDb: shift };
}

/** Tudo o que a janela e a análise precisam saber da unidade numa música. */
export interface SongJob {
  songId: string;
  plan: SongPlan;
  /** Null: o conteúdo de algum arquivo ainda não foi identificado. */
  sig: string | null;
  gains: Record<string, number>;
  restGains: Record<string, number>;
  /** Medida guardada (pode não valer mais). */
  entry: TrackLevelEntry | null;
  /** A medida como vale agora; null: precisa medir (ou não há o que medir). */
  level: LevelNow | null;
}

export function songJob(
  st: { clips: ReadonlyArray<PlanInputClip>; trackLoudness?: Record<string, Record<string, TrackLevelEntry>> },
  ctx: UnitContext,
  songId: string,
  rate: number,
  idOf: SourceIdOf,
): SongJob {
  const plan = buildPlan(ctx, songId, st.clips, rate);
  const sig = structureSig(ctx, songId, st.clips, rate, idOf);
  const gains = measuredGains(ctx, songId, st.clips, 'unit');
  const restGains = measuredGains(ctx, songId, st.clips, 'rest');
  const entry = st.trackLoudness?.[ctx.unitId]?.[songId] ?? null;
  return { songId, plan, sig, gains, restGains, entry, level: levelNow(entry, sig, gains, restGains) };
}

const finiteOrNull = (v: number): number | null => (Number.isFinite(v) ? v : null);

/** Medida nova (do medidor) virando a entrada guardada. */
export function entryFromResult(
  r: MixResult,
  plan: SongPlan,
  sig: string,
  gains: Record<string, number>,
  restGains: Record<string, number> = {},
): TrackLevelEntry {
  const at = (frame: number) => (frame >= 0 ? (plan.originFrame + frame) / plan.sampleRate : 0);
  const rest = r.out && r.rest
    ? { restGains, outPeak: r.out.peakS, outPeakM: r.out.peakM, restPeak: r.rest.peakS, restPeakM: r.rest.peakM }
    : Object.keys(restGains).length ? { restGains } : {};
  return {
    v: 3, sig, gains,
    lufsS: finiteOrNull(r.lufsS), lufsM: finiteOrNull(r.lufsM),
    peak: r.peakS, peakM: r.peakM, peakAt: at(r.peakFrameS), peakAtM: at(r.peakFrameM),
    activeSec: r.activeSec, ...(r.short ? { short: true } : {}),
    ...rest,
  };
}

// ---------------------------------------------------------------- formato da saída

export type RouteFormat = 'mono' | 'stereo';

export interface UnitRoute {
  /** Como a medida é lida: mono 0,5·(L+R) ou estéreo L e R. */
  format: RouteFormat;
  /** Para onde a pasta vai: saída da placa, Master ou lugar nenhum. */
  dest: 'direct' | 'master' | 'off';
  /** LR mágico: tudo no Master, cada lado somado em mono. */
  magic: boolean;
  /** Selo: "Saída 5 · mono", "Saída 5/6 · estéreo", "Master L/R", "Desligado". */
  label: string;
  /** Pasta por onde a unidade sai. */
  folderId: string;
  /** A unidade é uma filha: segue a rota da pasta. */
  followsFolder: boolean;
}

export interface RouteState {
  tracks: ReadonlyArray<{ id: string; parentId?: string | null; outputChannel?: number; outputStereo?: boolean }>;
  magicRoutingActive?: boolean;
  masterOutputChannel?: number;
  masterOutputStereo?: boolean;
}

/**
 * Formato da saída da unidade, como o motor roteia (routeChannel e resolveRoute):
 *  - LR mágico: tudo vai ao Master e cada lado leva a soma mono da trilha (com MAGIC_SUM_GAIN 0,5,
 *    que dá exatamente 0,5·(L+R) depois do pan ±1): mono;
 *  - saída da placa: o par estéreo leva L e R; a saída mono leva 0,5·(L+R);
 *  - Master: segue o formato do Master (par estéreo ou saída mono);
 *  - desligada: não toca; a medida é lida em estéreo (com aviso na janela).
 * O LR do Master (lrMasterActive) não muda o formato: o pan ±1 que ele põe já entra na medida
 * (unitContext), e a leitura do lado que leva o som dá o nível real dele.
 * A filha segue a pasta. Vale a saída escolhida no projeto, mesmo com a placa do show desligada
 * (em casa o motor toca no Master, mas o ajuste é para o show).
 */
export function routeFormat(s: RouteState, folderId: string, unitId = folderId): UnitRoute {
  const folder = s.tracks.find((t) => t.id === folderId);
  const followsFolder = unitId !== folderId;
  const master = normalizeMasterOutput(s.masterOutputChannel, s.masterOutputStereo);
  const masterRoute = (): UnitRoute => ({
    format: master.stereo ? 'stereo' : 'mono', dest: 'master', magic: false,
    label: master.stereo ? outputLabel(0) : `${outputLabel(0)} · mono`, folderId, followsFolder,
  });
  if (s.magicRoutingActive) return { format: 'mono', dest: 'master', magic: true, label: `${outputLabel(0)} · LR mágico`, folderId, followsFolder };
  const out = folder?.outputChannel ?? 0;
  if (out === NO_OUTPUT) return { format: 'stereo', dest: 'off', magic: false, label: OFF_LABEL, folderId, followsFolder };
  if (out > 0) {
    const stereo = !!folder?.outputStereo;
    return { format: stereo ? 'stereo' : 'mono', dest: 'direct', magic: false, label: `${outputLabel(out, stereo)} · ${stereo ? 'estéreo' : 'mono'}`, folderId, followsFolder };
  }
  return masterRoute();
}

// ---------------------------------------------------------------- cache por arquivo

/** Chave do arquivo no cache deste computador: identidade do conteúdo e taxa da medida. */
export const fileLevelKey = (sourceId: string, rate: number) => `${sourceId}|${rate}`;

/**
 * O clipe da música serve para o cache por arquivo? Só quando ele é o único da unidade na música,
 * sem resto da pasta tocando junto, toca o arquivo inteiro (sem corte), sem fade, sem pan e com
 * pelo menos 3 s.
 */
export function soleSimpleClip(plan: SongPlan, clips: ReadonlyArray<PlanInputClip>): PlanInputClip | null {
  if (plan.clips.length !== 1 || plan.unitClipIds.length !== 1 || plan.restCount !== 0) return null;
  const pc = plan.clips[0];
  const c = clips.find((x) => x.id === pc.id);
  if (!c) return null;
  if ((c.trimStart ?? 0) !== 0 || (c.trimEnd ?? 0) !== 0) return null;
  if (pc.fadeInFrames !== 0 || pc.fadeOutFrames !== 0) return null;
  const [a, b, cc, d] = pc.m;
  if (a !== 1 || b !== 0 || cc !== 0 || d !== 1) return null;
  if (playLengthOf(c) < FILE_CACHE_MIN_SEC) return null;
  return c;
}

/** A medida da música (clipe único e simples) vira a medida do arquivo, com ganho 1. */
export function fileLevelFrom(entry: TrackLevelEntry, plan: SongPlan, now: number): FileLevel | null {
  const g = plan.clips[0]?.gain ?? 0;
  if (!(g > 0)) return null;
  const shift = -20 * Math.log10(g);
  const start = plan.originFrame / plan.sampleRate;
  return {
    v: 1, rate: plan.sampleRate, frames: plan.clips[0].frames,
    lufsS: entry.lufsS === null ? null : entry.lufsS + shift,
    lufsM: entry.lufsM === null ? null : entry.lufsM + shift,
    peak: entry.peak / g, peakM: entry.peakM / g,
    peakAt: Math.max(0, entry.peakAt - start), peakAtM: Math.max(0, entry.peakAtM - start),
    activeSec: entry.activeSec, ...(entry.short ? { short: true } : {}), at: now,
  };
}

/** A medida do arquivo aplicada ao clipe desta música: ganho e início do clipe. */
export function entryFromFileLevel(
  file: FileLevel,
  plan: SongPlan,
  sig: string,
  gains: Record<string, number>,
  restGains: Record<string, number> = {},
): TrackLevelEntry | null {
  const g = plan.clips[0]?.gain ?? 0;
  if (!(g > 0) || file.v !== 1 || file.rate !== plan.sampleRate || file.frames !== plan.clips[0].frames) return null;
  const shift = 20 * Math.log10(g);
  const moved = (v: number | null) => (v === null ? null : v + shift);
  const lufsS = moved(file.lufsS);
  const lufsM = moved(file.lufsM);
  // perto do portão de -70 a medida deslocada não vale: mede de verdade
  const safe = (before: number | null, after: number | null) => before !== null && after !== null && before >= MIN_SHIFTED_LUFS && after >= MIN_SHIFTED_LUFS;
  if (g !== 1 && !(safe(file.lufsS, lufsS) && safe(file.lufsM, lufsM))) return null;
  const start = plan.originFrame / plan.sampleRate;
  return {
    v: 3, sig, gains, lufsS, lufsM,
    peak: file.peak * g, peakM: file.peakM * g,
    peakAt: start + file.peakAt, peakAtM: start + file.peakAtM,
    activeSec: file.activeSec, ...(file.short ? { short: true } : {}),
    ...(Object.keys(restGains).length ? { restGains } : {}),
  };
}

/** Os arquivos guardados, sem passar do limite: saem primeiro os medidos há mais tempo. */
export function pruneFileLevels(files: Record<string, FileLevel> | undefined, limit = FILE_CACHE_LIMIT): Record<string, FileLevel> {
  const entries = Object.entries(files ?? {});
  if (entries.length <= limit) return files ?? {};
  entries.sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0));
  return Object.fromEntries(entries.slice(0, limit));
}

export interface TrackLevelData {
  trackLoudness?: Record<string, Record<string, TrackLevelEntry>>;
  trackLevelTargets?: Record<string, TrackLevelTarget>;
  /** Medida do original das músicas limitadas (o "antes" do limitador). */
  trackLevelOriginals?: Record<string, Record<string, TrackLevelEntry>>;
}

/**
 * O que vai para o arquivo do projeto: só trilhas e músicas que ainda existem e só os campos que
 * têm alguma coisa.
 */
export function pruneTrackLevels(s: TrackLevelData & { tracks: ReadonlyArray<{ id: string }>; songs: ReadonlyArray<{ id: string }> }): TrackLevelData {
  const trackIds = new Set(s.tracks.map((t) => t.id));
  const songIds = new Set(s.songs.map((x) => x.id));
  const out: TrackLevelData = {};
  const keep = (all: Record<string, Record<string, TrackLevelEntry>> | undefined) => {
    const kept: Record<string, Record<string, TrackLevelEntry>> = {};
    for (const [unitId, bySong] of Object.entries(all ?? {})) {
      if (!trackIds.has(unitId)) continue;
      const songs = Object.entries(bySong ?? {}).filter(([songId]) => songIds.has(songId));
      if (songs.length) kept[unitId] = Object.fromEntries(songs);
    }
    return kept;
  };
  const loud = keep(s.trackLoudness);
  if (Object.keys(loud).length) out.trackLoudness = loud;
  const targets = Object.entries(s.trackLevelTargets ?? {}).filter(([unitId]) => trackIds.has(unitId));
  if (targets.length) out.trackLevelTargets = Object.fromEntries(targets);
  const originals = keep(s.trackLevelOriginals);
  if (Object.keys(originals).length) out.trackLevelOriginals = originals;
  return out;
}
