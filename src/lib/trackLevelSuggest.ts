// Sugestão do Controle de volume e o "antes e depois" da janela (decisões do dono):
// - com 3 músicas ou mais na conta: onde a MAIORIA está, para mexer o mínimo na mix. A janela de
//   3 dB (±1,5 LU) com mais músicas; empate, o menor movimento total; empate de novo, o alvo mais
//   baixo (menos limitador). Alvo = mediana da janela em passos de 0,5 (meio passo para baixo);
// - com menos de 3: pela MIX REAL da música. A trilha fica, em relação ao total da música (todas as
//   trilhas juntas, como o produtor mixou), o mesmo tanto que ficaria com a música no nível de
//   referência do projeto (o alvo do IGUALAR). Com 2 músicas, a mediana das duas;
// - sem o total da música: a referência do instrumento numa saída separada no PA.
// Toda conta parte do ORIGINAL de cada música (sem o ajuste desta unidade e sem o limitador dela):
// a sugestão não muda depois de aplicar e outro alvo nunca acumula ganho.
// Sem dependências do navegador: testado direto no Node.
import { median, PEAK_CEILING_DBTP, statRows, TARGET_RANGE, type LevelMode, type LevelRow } from './trackLevel.ts';
import { levelNow, measuredGains, type LevelNow } from './trackLevelCache.ts';
import type { PlanInputClip, SongPlan, UnitContext } from './trackLevelCore.ts';
import { unitFactorOf, type VolumeMarks } from './volumeMatch.ts';
import { AT_TARGET_DB, LIMIT_HEAVY_DB, type LimitPreview } from './volumeLimiterCore.ts';
import type { VolumeLimitMark } from './volumeLimitMarks.ts';
import type { UnitReference } from './instrumentReference.ts';
import type { TrackLevelEntry } from '../types.ts';

/** Largura da janela da maioria (LU): ±1,5 em volta do alvo. */
export const MAJORITY_WINDOW_LU = 3;
/** Com menos músicas que isto na conta, a sugestão vem da mix da música. */
export const MIN_SONGS_FOR_MAJORITY = 3;
/** A referência do instrumento aparece como dica quando a maioria fica mais longe que isto dela. */
export const REFERENCE_HINT_LU = 6;
/** Diferença que conta como limitador (dB). */
export const LIMIT_SHOWN_DB = 0.05;

/** Passo de 0,5 com o empate (x,25 e x,75) para baixo: mais folga. */
export function toHalfStep(v: number): number {
  const r = -Math.round(-2 * v) / 2;
  return r === 0 ? 0 : r;
}

/** O alvo dentro da faixa aceita (no PICO, nunca acima de -1 dBTP). */
export function clampTarget(v: number, mode: LevelMode): number {
  const { min, max } = TARGET_RANGE[mode];
  const hi = mode === 'peak' ? Math.min(max, PEAK_CEILING_DBTP) : max;
  return Math.max(min, Math.min(hi, v));
}

export interface MajorityPick {
  target: number;
  /** Músicas dentro da janela. */
  members: number;
  /** Músicas na conta. */
  counted: number;
  /** A janela: da mais baixa à mais alta dentro dela. */
  lo: number;
  hi: number;
  median: number;
  /** Soma de |alvo - valor| de todas as músicas da conta. */
  movement: number;
  /** Abaixo da janela (sobem) e acima (descem). */
  up: number;
  down: number;
  /** Maior ajuste dentro da janela. */
  fineMax: number;
}

/**
 * A janela de 3 dB que contém mais músicas (borda inclusiva). A maior contagem sempre aparece numa
 * janela que começa numa música, então basta andar com dois ponteiros na lista ordenada.
 */
export function majorityTarget(set: ReadonlyArray<{ songId: string; value: number }>, mode: LevelMode): MajorityPick | null {
  const n = set.length;
  if (n === 0) return null;
  const sorted = [...set].sort((a, b) => a.value - b.value || (a.songId < b.songId ? -1 : a.songId > b.songId ? 1 : 0));
  const v = sorted.map((r) => r.value);
  let best: MajorityPick | null = null;
  let j = 0;
  for (let i = 0; i < n; i++) {
    if (j < i) j = i;
    while (j + 1 < n && v[j + 1] <= v[i] + MAJORITY_WINDOW_LU + 1e-9) j++;
    const count = j - i + 1;
    if (best && count < best.members) continue;
    const inside = v.slice(i, j + 1);
    const med = median(inside);
    const target = clampTarget(toHalfStep(med), mode);
    let movement = 0;
    for (const x of v) movement += Math.abs(target - x);
    let fineMax = 0;
    for (const x of inside) fineMax = Math.max(fineMax, Math.abs(target - x));
    const cand: MajorityPick = { target, members: count, counted: n, lo: v[i], hi: v[j], median: med, movement, up: i, down: n - 1 - j, fineMax };
    if (!best || count > best.members) { best = cand; continue; }
    if (movement < best.movement - 1e-6) { best = cand; continue; }
    if (Math.abs(movement - best.movement) <= 1e-6 && target < best.target) best = cand;
  }
  return best;
}

export type TrackSuggestion =
  /** 3 músicas ou mais: a maioria. `refFar`: alvo - referência, quando passa de 6 LU (só LUFS). */
  | { kind: 'majority'; target: number; counted: number; pick: MajorityPick; ref: UnitReference; refFar: number | null }
  /** Menos de 3: pela mix da música (o total medido como o IGUALAR mede). */
  | { kind: 'mix'; target: number; counted: number; offsetDb: number; projectLufs: number; songs: number; ref: UnitReference }
  /** Menos de 3, o total da música ainda sendo medido. */
  | { kind: 'mix-pending'; counted: number; ref: UnitReference }
  /** Menos de 3 e sem o total da música: a referência do instrumento. */
  | { kind: 'reference'; target: number; counted: number; ref: UnitReference }
  /** Menos de 3 no modo PICO: não há referência. */
  | { kind: 'peak-none'; counted: number };

/**
 * A sugestão a partir das linhas do ORIGINAL. `totals`: o total de cada música (LUFS, como o
 * IGUALAR mede); undefined enquanto mede, null quando não dá para medir. `projectLufs`: o nível de
 * referência do projeto (o alvo do IGUALAR). Nenhuma música na conta: null.
 */
export function suggestFor(o: {
  rows: ReadonlyArray<LevelRow>;
  mode: LevelMode;
  ref: UnitReference;
  totals: ReadonlyMap<string, number | null | undefined>;
  projectLufs: number;
}): TrackSuggestion | null {
  const set = statRows(o.rows);
  const n = set.length;
  if (n === 0) return null;
  if (n >= MIN_SONGS_FOR_MAJORITY) {
    const pick = majorityTarget(set.map((r) => ({ songId: r.songId, value: r.value as number })), o.mode) as MajorityPick;
    const d = pick.target - o.ref.lufs;
    const refFar = o.mode === 'lufs' && Math.abs(d) > REFERENCE_HINT_LU + 1e-9 ? d : null;
    return { kind: 'majority', target: pick.target, counted: n, pick, ref: o.ref, refFar };
  }
  if (o.mode === 'peak') return { kind: 'peak-none', counted: n };
  const offsets: number[] = [];
  let measuring = false;
  for (const r of set) {
    const total = o.totals.get(r.songId);
    if (typeof total === 'number' && Number.isFinite(total)) offsets.push((r.value as number) - total);
    else if (total === undefined) measuring = true;
  }
  if (offsets.length === set.length || (offsets.length > 0 && !measuring)) {
    const offsetDb = median(offsets);
    return {
      kind: 'mix', target: clampTarget(toHalfStep(o.projectLufs + offsetDb), 'lufs'), counted: n, offsetDb,
      projectLufs: o.projectLufs, songs: offsets.length, ref: o.ref,
    };
  }
  if (measuring) return { kind: 'mix-pending', counted: n, ref: o.ref };
  return { kind: 'reference', target: clampTarget(o.ref.lufs, 'lufs'), counted: n, ref: o.ref };
}

/** O alvo da sugestão (null quando ela não tem alvo). */
export function suggestionTarget(s: TrackSuggestion | null): number | null {
  if (!s || s.kind === 'peak-none' || s.kind === 'mix-pending') return null;
  return s.target;
}

export interface MoveCounts {
  /** Sobem (abaixo da janela da maioria, ou abaixo do alvo). */
  up: number;
  /** Descem. */
  down: number;
  /** Maior ajuste dentro da janela da maioria (null fora da maioria). */
  fineMax: number | null;
  /** Passam pelo limitador, passam de 6 dB, e ficam abaixo do alvo pelo teto da redução. */
  limited: number;
  heavy: number;
  capped: number;
  maxLimitDb: number;
}

/**
 * Quantas músicas da conta sobem, descem e passam pelo limitador num alvo. Na maioria, sobe e
 * desce é ficar fora da janela; nos outros casos, o sinal do ganho (0,1 dB ou mais).
 */
export function moveCounts(
  target: number,
  rows: ReadonlyArray<LevelRow>,
  previews: ReadonlyMap<string, LimitPreview>,
  pick: MajorityPick | null = null,
): MoveCounts {
  const set = statRows(rows);
  let up = 0;
  let down = 0;
  let limited = 0;
  let heavy = 0;
  let capped = 0;
  let maxLimitDb = 0;
  for (const r of set) {
    const v = r.value as number;
    if (pick) {
      if (v < pick.lo - 1e-9) up++;
      else if (v > pick.hi + 1e-9) down++;
    } else if (target - v >= AT_TARGET_DB) up++;
    else if (v - target >= AT_TARGET_DB) down++;
    const p = previews.get(r.songId);
    if (!p || p.skipped || !(p.limitDb > LIMIT_SHOWN_DB)) continue;
    limited++;
    if (p.limitDb > LIMIT_HEAVY_DB + 1e-9) heavy++;
    if (p.capped) capped++;
    maxLimitDb = Math.max(maxLimitDb, p.limitDb);
  }
  return { up, down, fineMax: pick ? pick.fineMax : null, limited, heavy, capped, maxLimitDb };
}

export interface Spread {
  spread: number;
  /** A música mais alta e a mais baixa. */
  loudest: string;
  quietest: string;
}

/** Diferença entre a música mais alta e a mais baixa (null com menos de 2). */
export function spreadOf(items: ReadonlyArray<{ songId: string; value: number | null }>): Spread | null {
  let hi: { songId: string; value: number } | null = null;
  let lo: { songId: string; value: number } | null = null;
  let n = 0;
  for (const it of items) {
    if (it.value === null || !Number.isFinite(it.value)) continue;
    n++;
    if (!hi || it.value > hi.value) hi = { songId: it.songId, value: it.value };
    if (!lo || it.value < lo.value) lo = { songId: it.songId, value: it.value };
  }
  if (n < 2 || !hi || !lo) return null;
  return { spread: hi.value - lo.value, loudest: hi.songId, quietest: lo.songId };
}

/**
 * A medida do ORIGINAL da unidade numa música: a entrada (sem o limitador desta unidade) com o
 * ganho de cada clipe sem o fator desta unidade. Null quando não vale (estrutura mudou, ganho
 * desigual entre os clipes, sem medida).
 */
export function originalLevel(
  line: { entry: TrackLevelEntry | null; sig: string | null; restGains: Record<string, number> },
  ctx: UnitContext,
  songId: string,
  songClips: ReadonlyArray<PlanInputClip & VolumeMarks>,
  unitId: string,
): LevelNow | null {
  if (!line.entry || line.sig === null) return null;
  const base = songClips.map((c) => (ctx.trackIds.has(c.trackId) ? { ...c, gain: (c.gain ?? 1) / unitFactorOf(c, unitId) } : c));
  return levelNow(line.entry, line.sig, measuredGains(ctx, songId, base, 'unit'), line.restGains);
}

/** A música muda ao aplicar: o que vai ficar difere do que está agora (0,1 dB ou mais). */
export function songMoves(result: number | null, now: number | null): boolean {
  if (result === null) return false;
  if (now === null) return true;
  return Math.abs(result - now) >= AT_TARGET_DB;
}

type LimitClip = { id: string; volumeLimit?: VolumeLimitMark };

/**
 * A unidade já está neste alvo nesta música, com o mesmo plano e a mesma escolha do teto: o
 * Aplicar não mexe nela (a mesma conta do núcleo do limitador; só vale no modo LUFS, com a mesma
 * saída do alvo lembrado, o que a janela confere).
 */
export function appliedHere(
  plan: Pick<SongPlan, 'sampleRate' | 'clips'>,
  unitClips: ReadonlyArray<LimitClip>,
  unitId: string,
  target: number,
  force: boolean,
  now?: Pick<LevelRow, 'measured' | 'value' | 'outPeakDb'>,
): boolean {
  const byId = new Map(unitClips.map((c) => [c.id, c]));
  const mine = plan.clips.filter((pc) => pc.bus === 0);
  if (mine.length === 0) return false;
  const marks: Array<{ shortDb?: number; peakDb?: number }> = [];
  const same = mine.every((pc) => {
    const m = byId.get(pc.id)?.volumeLimit?.units[unitId];
    if (!m || Math.abs(m.target - target) > 1e-9) return false;
    const [r, at, src, frames] = m.map;
    if (r !== plan.sampleRate || at !== pc.at || src !== pc.srcFrame || frames !== pc.frames) return false;
    marks.push(m);
    return m.forced ? force : m.shortDb ? !force : true;
  });
  if (!same || !now) return same;
  // a marca sozinha não basta: o ganho mexido à mão, o fader da pasta ou o resto da pasta mudam o
  // som sem mudar a marca. Vale a medida de agora no alvo e o pico onde ficou
  if (!now.measured || now.value === null) return false;
  const short = Math.max(0, ...marks.map((m) => m.shortDb ?? 0));
  const peakOk = Math.max(PEAK_CEILING_DBTP, ...marks.map((m) => m.peakDb ?? PEAK_CEILING_DBTP)) + LIMIT_SHOWN_DB;
  return Math.abs(now.value - (target - short)) <= AT_TARGET_DB && now.outPeakDb <= peakOk;
}

/** O limitador desta unidade numa música como está agora (a maior redução entre os clipes). */
export interface UnitLimitNow {
  maxDb: number;
  shortDb: number;
  forced: boolean;
  peakAt: number;
  /** Alvo com que foi aplicado (LUFS). */
  target: number;
}

export function unitLimitNow(unitClips: ReadonlyArray<LimitClip>, unitId: string): UnitLimitNow | null {
  let best: UnitLimitNow | null = null;
  for (const c of unitClips) {
    const u = c.volumeLimit?.units[unitId];
    if (!u) continue;
    if (!best || u.maxDb > best.maxDb) {
      best = { maxDb: u.maxDb, shortDb: Math.max(0, u.shortDb ?? 0), forced: !!u.forced, peakAt: u.peakAt ?? 0, target: u.target };
    }
  }
  return best;
}
