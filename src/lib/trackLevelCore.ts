// Mixagem de uma unidade do Controle de volume (a pasta com as filhas, ou uma filha só) numa
// música, em janelas de 5 s, do jeito que o motor monta o canal da pasta (audioEngine.ts,
// makeClipPlayer e ensureChannel):
//   áudio do clipe × ganho do clipe (clipGainFor: ganho, mudo e solo do clipe)
//   × fader e mudo da filha → pan da filha → soma na pasta → pan da pasta.
// Fica de fora o que vem depois e vale igual para todas as músicas, ou é medido à parte: fader,
// mudo e solo da pasta, solo de trilha, nível da música (IGUALAR), Master e LR mágico (a soma do
// LR mágico entra pelo formato da saída, em trackLevelCache.routeFormat).
// Corte, início e fades seguem o motor (evaluateFadeCurve em 16 rampas, como scheduleClipFade).
// BPM, tom e fatias de medley ficam de fora: a medida usa o arquivo como ele está (aproximação).
// O áudio vem de um leitor injetado: só a janela da vez fica na memória. Sem dependências do
// navegador: roda no worker, na tela e nos testes do Node.
import { evaluateFadeCurve, type FadeCurve } from '../types.ts';
import { faderToGain } from './faderScale.ts';
import { isTimecodeTrackId } from './timecode.ts';

/** Tamanho de cada janela lida e somada (segundos). */
export const WINDOW_SEC = 5;
/** Escala do áudio de 16 bits (a mesma do clip player). */
export const INT16_SCALE = 1 / 32767;

/** Matriz 2x2 de pan: outL = a·L + b·R; outR = c·L + d·R. */
export type PanMatrix = readonly [number, number, number, number];
export const IDENTITY_PAN: PanMatrix = [1, 0, 0, 1];

const clean = (v: number) => (Math.abs(v) < 1e-12 ? 0 : v);

/**
 * StereoPannerNode com entrada estéreo (especificação do Web Audio): com o pan para a esquerda,
 * L passa inteiro e R entra em L com cos(x·π/2); para a direita, o contrário. O clipe mono entra
 * como L = R (o clip player sempre sai em estéreo).
 */
export function panMatrix(pan: number): PanMatrix {
  const p = Math.max(-1, Math.min(1, Number.isFinite(pan) ? pan : 0));
  if (p === 0) return IDENTITY_PAN;
  if (p < 0) {
    const x = ((p + 1) * Math.PI) / 2;
    return [1, clean(Math.cos(x)), 0, clean(Math.sin(x))];
  }
  const x = (p * Math.PI) / 2;
  return [clean(Math.cos(x)), 0, clean(Math.sin(x)), 1];
}

/** Primeiro `inner` (pan da filha), depois `outer` (pan da pasta). */
export function composePan(outer: PanMatrix, inner: PanMatrix): PanMatrix {
  const [a, b, c, d] = outer;
  const [e, f, g, h] = inner;
  return [a * e + b * g, a * f + b * h, c * e + d * g, c * f + d * h];
}

/** Cópia de effectivePan do motor (audioEngine.ts e bounceEngine.ts): o pan que de fato toca. */
export function effectivePan(trackId: string, trackPan: number, lrActive: boolean): number {
  if (isTimecodeTrackId(trackId)) return 0;
  if (!lrActive) return trackPan;
  if (trackId === 'track-guia' || trackId === 'track-click' || trackId === 'track-maestro') return -1;
  return 1;
}

/** Cópia de clipGainFor do motor: solo vence mudo; com algum clipe em solo na música, os outros calam. */
export function audibleClipGain(clip: { gain?: number; mute?: boolean; solo?: boolean }, songClips: ReadonlyArray<{ solo?: boolean }>): number {
  if (clip.solo) return clip.gain ?? 1;
  if (clip.mute) return 0;
  const anySolo = songClips.some((c) => c.solo);
  if (anySolo && !clip.solo) return 0;
  return clip.gain ?? 1;
}

export interface CoreTrack {
  id: string;
  parentId?: string | null;
  children?: string[];
  volume: number;
  pan: number;
  mute?: boolean;
}

/** Fader e mudo da filha (o motor põe isso no ganho do clipe). A própria pasta ou trilha solta: 1. */
export function childGain(track: Pick<CoreTrack, 'volume' | 'mute'> | undefined, isFolder: boolean): number {
  if (isFolder || !track) return 1;
  return track.mute ? 0 : faderToGain(track.volume);
}

/** A trilha e todas as de dentro (filhas, netas...), sem entrar em laço se houver ciclo. */
export function collectFolderIds(tracks: ReadonlyArray<{ id: string; children?: string[]; parentId?: string | null }>, rootId: string): Set<string> {
  const ids = new Set<string>([rootId]);
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop()!;
    const kids = new Set<string>(byId.get(id)?.children ?? []);
    for (const t of tracks) if (t.parentId === id) kids.add(t.id);
    for (const k of kids) {
      if (ids.has(k)) continue;
      ids.add(k);
      stack.push(k);
    }
  }
  return ids;
}

/** A pasta (trilha com saída própria) de uma trilha: sobe pelos pais. */
export function folderOf(tracks: ReadonlyArray<{ id: string; parentId?: string | null }>, trackId: string): string {
  const byId = new Map(tracks.map((t) => [t.id, t]));
  let id = trackId;
  for (let depth = 0; depth < 16; depth++) {
    const parent = byId.get(id)?.parentId;
    if (!parent || !byId.has(parent)) return id;
    id = parent;
  }
  return id;
}

export interface UnitContext {
  /** Unidade medida: a pasta (ou trilha solta), ou uma filha no modo "só esta". */
  unitId: string;
  /** Pasta por onde a unidade sai (a rota e o pan dela valem para a unidade). */
  folderId: string;
  trackIds: Set<string>;
  /**
   * Modo "só esta": as outras trilhas da pasta (o resto). Elas somam com a filha na saída da pasta,
   * e o teto de -1 dBTP vale para essa soma. Na pasta inteira, vazio.
   */
  restIds: Set<string>;
  /** Por trilha: fader e mudo da filha (1 na própria pasta). Netas contam como filhas. */
  trackGain: Map<string, number>;
  /** Por trilha: pan efetivo (0 na própria pasta: ela só tem o pan do canal). */
  trackPan: Map<string, number>;
  /** Por trilha: pan da filha seguido do pan da pasta. */
  trackMatrix: Map<string, PanMatrix>;
  /** Pan efetivo da pasta. */
  folderPan: number;
  lrMasterActive: boolean;
}

export function unitContext(tracks: ReadonlyArray<CoreTrack>, unitId: string, lrMasterActive: boolean): UnitContext {
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const folderId = folderOf(tracks, unitId);
  const folderPan = effectivePan(folderId, byId.get(folderId)?.pan ?? 0, lrMasterActive);
  const outer = panMatrix(folderPan);
  const trackIds = collectFolderIds(tracks, unitId);
  const restIds = new Set<string>();
  if (unitId !== folderId) for (const id of collectFolderIds(tracks, folderId)) if (!trackIds.has(id)) restIds.add(id);
  const trackGain = new Map<string, number>();
  const trackPan = new Map<string, number>();
  const trackMatrix = new Map<string, PanMatrix>();
  for (const id of [...trackIds, ...restIds]) {
    const t = byId.get(id);
    const isFolder = id === folderId;
    trackGain.set(id, childGain(t, isFolder));
    const pan = isFolder ? 0 : effectivePan(id, t?.pan ?? 0, lrMasterActive);
    trackPan.set(id, pan);
    trackMatrix.set(id, isFolder ? outer : composePan(outer, panMatrix(pan)));
  }
  return { unitId, folderId, trackIds, restIds, trackGain, trackPan, trackMatrix, folderPan, lrMasterActive };
}

export interface PlanInputClip {
  id: string;
  trackId: string;
  songId: string;
  startTime: number;
  duration: number;
  trimStart?: number;
  trimEnd?: number;
  gain?: number;
  mute?: boolean;
  solo?: boolean;
  fadeIn?: number;
  fadeOut?: number;
  fadeCurveIn?: FadeCurve;
  fadeCurveOut?: FadeCurve;
}

export interface PlanClip {
  id: string;
  trackId: string;
  /** Primeiro quadro do clipe no plano (desde a origem). */
  at: number;
  /** Quadro do arquivo onde o trecho tocado começa (corte do início). */
  srcFrame: number;
  /** Quadros tocados. */
  frames: number;
  /** Ganho do clipe (clipGainFor) × fader e mudo da filha. */
  gain: number;
  /** Pan da filha e da pasta. */
  m: PanMatrix;
  /** 0: clipe da unidade; 1: clipe do resto da pasta (modo "só esta"). */
  bus: 0 | 1;
  fadeInFrames: number;
  fadeOutFrames: number;
  fadeCurveIn: FadeCurve;
  fadeCurveOut: FadeCurve;
}

export interface SongPlan {
  songId: string;
  sampleRate: number;
  /** Quadro da música onde o plano começa: o início do primeiro clipe que soa. */
  originFrame: number;
  /** Quadros do plano, desde a origem até o fim do último clipe. */
  totalFrames: number;
  windowFrames: number;
  windows: number;
  /** Clipes que soam (ganho acima de zero): os da unidade e, no modo "só esta", os do resto. */
  clips: PlanClip[];
  /** Todos os clipes da unidade nesta música, soando ou não. */
  unitClipIds: string[];
  /** Clipes do resto que tocam no trecho da unidade (bus 1 em `clips`). */
  restCount: number;
}

/** Mesma conta de clipPlayLength (audioLibrary). */
export function playLengthOf(clip: { duration: number; trimStart?: number; trimEnd?: number }): number {
  return Math.max(0.05, clip.duration - (clip.trimStart ?? 0) - (clip.trimEnd ?? 0));
}

type Placed = Omit<PlanClip, 'at'> & { start: number };

function placeClips(ctx: UnitContext, songClips: ReadonlyArray<PlanInputClip>, list: ReadonlyArray<PlanInputClip>, bus: 0 | 1, sampleRate: number): Placed[] {
  const placed: Placed[] = [];
  for (const c of list) {
    const gain = audibleClipGain(c, songClips) * (ctx.trackGain.get(c.trackId) ?? 1);
    if (!(gain > 0)) continue;
    const frames = Math.round(playLengthOf(c) * sampleRate);
    if (frames <= 0) continue;
    placed.push({
      id: c.id,
      trackId: c.trackId,
      start: Math.round(c.startTime * sampleRate),
      srcFrame: Math.max(0, Math.round((c.trimStart ?? 0) * sampleRate)),
      frames,
      gain,
      m: ctx.trackMatrix.get(c.trackId) ?? IDENTITY_PAN,
      bus,
      fadeInFrames: Math.max(0, Math.round((c.fadeIn ?? 0) * sampleRate)),
      fadeOutFrames: Math.max(0, Math.round((c.fadeOut ?? 0) * sampleRate)),
      fadeCurveIn: c.fadeCurveIn ?? 'linear',
      fadeCurveOut: c.fadeCurveOut ?? 'linear',
    });
  }
  return placed;
}

/**
 * Plano da unidade numa música: quadros, corte, ganho atual, pans e fades de cada clipe. O trecho
 * medido vai do primeiro clipe da unidade que soa ao fim do último. No modo "só esta" entram
 * também os clipes do resto da pasta que tocam nesse trecho (bus 1), para medir a saída da pasta.
 */
export function buildPlan(ctx: UnitContext, songId: string, clips: ReadonlyArray<PlanInputClip>, sampleRate: number, windowSec = WINDOW_SEC): SongPlan {
  const songClips = clips.filter((c) => c.songId === songId);
  const unit = songClips.filter((c) => ctx.trackIds.has(c.trackId));
  const windowFrames = Math.max(1, Math.round(windowSec * sampleRate));
  const placed = placeClips(ctx, songClips, unit, 0, sampleRate);
  const unitClipIds = unit.map((c) => c.id);
  if (placed.length === 0) return { songId, sampleRate, originFrame: 0, totalFrames: 0, windowFrames, windows: 0, clips: [], unitClipIds, restCount: 0 };
  const originFrame = Math.min(...placed.map((c) => c.start));
  const end = Math.max(...placed.map((c) => c.start + c.frames));
  const totalFrames = end - originFrame;
  const rest = ctx.restIds.size === 0 ? [] : placeClips(ctx, songClips, songClips.filter((c) => ctx.restIds.has(c.trackId)), 1, sampleRate)
    .filter((c) => c.start < end && c.start + c.frames > originFrame);
  const planClips: PlanClip[] = [...placed, ...rest].map(({ start, ...c }) => ({ ...c, at: start - originFrame }));
  return {
    songId, sampleRate, originFrame, totalFrames, windowFrames, windows: Math.ceil(totalFrames / windowFrames), clips: planClips, unitClipIds,
    restCount: rest.length,
  };
}

/**
 * O motor agenda as curvas de fade (menos a linear) em 16 rampas lineares (scheduleClipFade); a
 * medida segue o mesmo desenho. A exportação usa 8 rampas: diferença desprezível no loudness.
 */
export const FADE_STEPS = 16;

function fadeCurveAt(curve: FadeCurve, fraction: number, isFadeIn: boolean): number {
  if (curve === 'linear') return evaluateFadeCurve('linear', fraction, isFadeIn);
  const pos = Math.max(0, Math.min(1, fraction)) * FADE_STEPS;
  const k = Math.min(FADE_STEPS - 1, Math.floor(pos));
  const a = evaluateFadeCurve(curve, k / FADE_STEPS, isFadeIn);
  const b = evaluateFadeCurve(curve, (k + 1) / FADE_STEPS, isFadeIn);
  return a + (b - a) * (pos - k);
}

/**
 * Ganho do fade no quadro `t` do trecho tocado, como o motor agenda: a saída começa no fim da
 * entrada quando os dois se cruzam e anda no ritmo do fade inteiro (pode não chegar a zero).
 */
export function fadeGainAt(clip: Pick<PlanClip, 'frames' | 'fadeInFrames' | 'fadeOutFrames' | 'fadeCurveIn' | 'fadeCurveOut'>, t: number): number {
  let g = 1;
  if (clip.fadeInFrames > 0 && t < clip.fadeInFrames) g *= fadeCurveAt(clip.fadeCurveIn, t / clip.fadeInFrames, true);
  if (clip.fadeOutFrames > 0) {
    const outStart = Math.max(clip.fadeInFrames, clip.frames - clip.fadeOutFrames);
    if (t >= outStart) g *= fadeCurveAt(clip.fadeCurveOut, (t - outStart) / clip.fadeOutFrames, false);
  }
  return g;
}

/** Quadros [de, até) da janela `w` no plano. */
export function windowSpan(plan: SongPlan, w: number): [number, number] {
  const from = w * plan.windowFrames;
  return [from, Math.min(plan.totalFrames, from + plan.windowFrames)];
}

/** Um trecho de clipe que a janela precisa: `frames` quadros do arquivo a partir de `srcFrame`. */
export interface PartRequest {
  /** Índice do clipe em plan.clips. */
  clip: number;
  clipId: string;
  /** Quadro dentro do trecho tocado do clipe. */
  local: number;
  /** Onde o trecho entra na janela. */
  offset: number;
  frames: number;
  /** Quadro do arquivo. */
  srcFrame: number;
}

/** Os trechos de clipe que tocam na janela `w`. */
export function windowRequests(plan: SongPlan, w: number): PartRequest[] {
  const [from, to] = windowSpan(plan, w);
  const out: PartRequest[] = [];
  plan.clips.forEach((c, i) => {
    const a = Math.max(from, c.at);
    const b = Math.min(to, c.at + c.frames);
    if (b <= a) return;
    const local = a - c.at;
    out.push({ clip: i, clipId: c.id, local, offset: a - from, frames: b - a, srcFrame: c.srcFrame + local });
  });
  return out;
}

export type PcmChannel = Int16Array | Float32Array;

/** Trecho lido: um ou dois canais (mono vai igual para os dois lados). */
export interface WindowPart {
  clip: number;
  local: number;
  offset: number;
  frames: number;
  data: PcmChannel[];
}

/**
 * Soma os trechos da janela em L e R (que já devem ter o tamanho da janela), com ganho, fades e
 * pan de cada clipe. Trecho mais curto que o pedido (fim do arquivo) soma só o que veio.
 */
export function mixInto(plan: SongPlan, parts: ReadonlyArray<WindowPart>, L: Float32Array, R: Float32Array): void {
  for (const p of parts) {
    const c = plan.clips[p.clip];
    if (!c || !p.data.length) continue;
    const l = p.data[0];
    const r = p.data[1] ?? l;
    const scale = l.BYTES_PER_ELEMENT === 2 ? INT16_SCALE : 1;
    const count = Math.min(p.frames, l.length, r.length, L.length - p.offset);
    if (count <= 0) continue;
    const [ma, mb, mc, md] = c.m;
    const off = p.offset;
    const fadeFree = c.fadeInFrames <= p.local
      && (c.fadeOutFrames === 0 || p.local + count <= Math.max(c.fadeInFrames, c.frames - c.fadeOutFrames));
    const base = c.gain * scale;
    if (fadeFree) {
      const a = ma * base, b = mb * base, cc = mc * base, d = md * base;
      for (let i = 0; i < count; i++) {
        const x = l[i], y = r[i];
        L[off + i] += a * x + b * y;
        R[off + i] += cc * x + d * y;
      }
    } else {
      for (let i = 0; i < count; i++) {
        const g = base * fadeGainAt(c, p.local + i);
        const x = l[i] * g, y = r[i] * g;
        L[off + i] += ma * x + mb * y;
        R[off + i] += mc * x + md * y;
      }
    }
  }
}
