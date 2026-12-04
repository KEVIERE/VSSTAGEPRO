// Controle de volume por trilha: a trilha (pasta ou trilha solta) no mesmo volume em todas as
// músicas do projeto. Aqui ficam as contas puras da janela: a linha de cada música, o meio-termo
// sugerido, o ganho de cada música para chegar ao alvo (com o teto de -1 dBTP só na subida) e os
// fatores de cada clipe. Sem dependências do navegador: testado direto no Node.
//
// O teto vale para o que sai da pasta. Na pasta inteira é a própria medida. No modo "só esta" (uma
// filha), a saída é a filha somada com o resto da pasta: o pico da saída com a filha × K e o resto
// × kR fica abaixo de cada um destes limites (desigualdade triangular; vale também para o pico
// real, porque a interpolação é linear), com y = saída, r = resto e c = filha na medida:
//   K·y + |kR - K|·r,   kR·y + |K - kR|·c,   kR·r + K·c.
// Com K = kR o primeiro é exato. Sem mudança desde a medida (K = kR = 1), é o pico medido.
import { LEVEL_CEILING_DBTP } from './levelTarget.ts';
import { boostRoomOf, unitFactorOf, volumeFactorOf, type VolumeMarks } from './volumeMatch.ts';
import type { LevelNow, RouteFormat } from './trackLevelCache.ts';

export { collectFolderIds } from './trackLevelCore.ts';

export type LevelMode = 'lufs' | 'peak';

/**
 * Faixa aceita no alvo. Embaixo, o portão absoluto da norma (-70 LUFS): uma trilha baixa de
 * verdade (um pad a -45 LUFS) tem alvo dela, sem subir até um mínimo arbitrário.
 */
export const TARGET_RANGE: Record<LevelMode, { min: number; max: number }> = {
  lufs: { min: -70, max: -6 },
  peak: { min: -70, max: LEVEL_CEILING_DBTP },
};

/** Teto do pico real na saída (dBTP). */
export const PEAK_CEILING_DBTP = LEVEL_CEILING_DBTP;
/**
 * O teto só segura a subida. O original que já passa de -1 dBTP recebe aviso, mas não é atenuado
 * além do que o alvo pede (quem decide mexer no original é a pessoa). Com false, a regra fica
 * estrita: a música que desce também desce o que faltar para o pico ficar em -1 dBTP.
 */
export const CEILING_ONLY_ON_BOOST: boolean = true;
/** Menos que isto de áudio (segundos) é medida fraca: fica fora da sugestão. */
export const WEAK_ACTIVE_SEC = 3;
/** Diferença que não conta como limite nem como ganho (arredondamento). */
export const LIMIT_EPS_DB = 0.05;

export const toDb = (g: number) => (g > 0 ? 20 * Math.log10(g) : -Infinity);
const fromDb = (d: number) => Math.pow(10, d / 20);

export function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export const roundHalf = (v: number) => Math.round(v * 2) / 2;
export const floorHalf = (v: number) => Math.floor(v * 2 + 1e-9) / 2;

/**
 * Quanto a unidade ainda pode subir nesta música (dB): o menor espaço entre os clipes que soam,
 * até o teto do ganho do clipe (4x, ou o original quando ele já passa disso).
 */
export function boostRoomDb(clips: ReadonlyArray<{ gain?: number } & VolumeMarks>): number {
  let room = Infinity;
  for (const c of clips) {
    if (!((c.gain ?? 1) > 0)) continue;
    room = Math.min(room, toDb(boostRoomOf(c)));
  }
  return Number.isFinite(room) ? Math.max(0, room) : 0;
}

/**
 * Ganho do Controle de volume que está nos clipes da música (dB), "misto" ou nada. `unitId`: só o
 * que esta unidade colocou (modo "só esta"); null: tudo o que o Controle de volume colocou (a
 * pasta inteira, que volta ao original por completo).
 */
export function appliedCvDb(clips: ReadonlyArray<{ gain?: number } & VolumeMarks>, unitId: string | null = null): number | 'mixed' | null {
  const dbs = clips.map((c) => toDb(unitId === null ? volumeFactorOf(c) : unitFactorOf(c, unitId)));
  if (dbs.length === 0 || dbs.every((d) => Math.abs(d) < 0.005)) return null;
  const first = dbs[0];
  return dbs.every((d) => Math.abs(d - first) < 0.01) ? first : 'mixed';
}

/** Modo "só esta": a medida da saída da pasta no formato da saída (linear) e os fatores de agora. */
export interface OutLevel {
  y: number;
  r: number;
  c: number;
  kU: number;
  kR: number;
}

/** Pico da saída da pasta (linear) com a filha × K e o resto × kR, desde a medida. */
export function outPeakBound(o: Pick<OutLevel, 'y' | 'r' | 'c'>, K: number, kR: number): number {
  const b1 = K * o.y + Math.abs(kR - K) * o.r;
  const b2 = kR * o.y + Math.abs(K - kR) * o.c;
  const b3 = kR * o.r + K * o.c;
  return Math.min(b1, b2, b3);
}

/** Uma música na janela. */
export interface LevelRow {
  songId: string;
  /** Tem medida que vale agora. */
  measured: boolean;
  /** LUFS no formato da saída (null: sem medida ou nada acima do portão). */
  lufs: number | null;
  /** Pico real da unidade no formato da saída (dBTP). */
  peakDb: number;
  /**
   * Pico real na saída da pasta (dBTP), o que o teto de -1 dBTP olha: na pasta inteira é o próprio
   * pico; no modo "só esta", a filha somada com o resto.
   */
  outPeakDb: number;
  /** false: o pico da saída é um limite de cima (a filha ou o resto mudou de ganho desde a medida). */
  outExact: boolean;
  /** Modo "só esta": a medida da saída para a conta do teto com o ganho novo. */
  out: OutLevel | null;
  /** O valor comparado: LUFS ou pico, conforme o modo. */
  value: number | null;
  peakAt: number;
  activeSec: number;
  short: boolean;
  /** Medida fraca (pouco áudio): fica fora da sugestão. */
  weak: boolean;
  /** Marcada para aplicar e para a sugestão. */
  included: boolean;
  boostRoomDb: number;
  /** Duração da música (segundos), para dizer se a trilha toca pouco. */
  songSec: number;
}

export function makeRow(o: {
  songId: string;
  level: LevelNow | null;
  format: RouteFormat;
  mode: LevelMode;
  included: boolean;
  boostRoomDb: number;
  songSec: number;
}): LevelRow {
  const l = o.level;
  const mono = o.format === 'mono';
  const lufs = l ? (mono ? l.lufsM : l.lufsS) : null;
  const peakLin = l ? (mono ? l.peakM : l.peak) : 0;
  const peakDb = toDb(peakLin);
  const measured = !!l && lufs !== null && Number.isFinite(peakDb);
  const value = !measured ? null : o.mode === 'lufs' ? lufs : peakDb;
  const activeSec = l?.activeSec ?? 0;
  const short = !!l?.short;
  const out: OutLevel | null = l?.out
    ? { y: mono ? l.out.yM : l.out.y, r: mono ? l.out.rM : l.out.r, c: mono ? l.out.cM : l.out.c, kU: l.out.kU, kR: l.out.kR }
    : null;
  const outPeakDb = out ? toDb(outPeakBound(out, out.kU, out.kR)) : peakDb;
  const outExact = !out || Math.abs(out.kU - out.kR) <= 1e-6 * Math.max(out.kU, out.kR);
  return {
    songId: o.songId, measured, lufs, peakDb, outPeakDb, outExact, out, value,
    peakAt: l ? (mono ? l.peakAtM : l.peakAt) : 0,
    activeSec, short, weak: measured && (activeSec < WEAK_ACTIVE_SEC || short),
    included: o.included, boostRoomDb: o.boostRoomDb, songSec: o.songSec,
  };
}

/** Pico da saída da pasta (dBTP) com mais `gainDb` na unidade. */
export function outPeakAfterDb(r: Pick<LevelRow, 'peakDb' | 'out'>, gainDb: number): number {
  if (!r.out) return r.peakDb + gainDb;
  return toDb(outPeakBound(r.out, r.out.kU * fromDb(gainDb), r.out.kR));
}

/**
 * O maior ganho em [lo, hi] (dB) com a saída da pasta em até -1 dBTP; null se nenhum serve. Na
 * pasta inteira é conta direta; na filha, o limite é procurado de cima para baixo em passos de
 * 0,05 dB e refinado (qualquer ganho que passa no limite é seguro, porque ele fica acima do pico).
 */
export function maxGainUnderCeiling(r: Pick<LevelRow, 'peakDb' | 'out'>, hi: number, lo = 0): number | null {
  const C = PEAK_CEILING_DBTP + 1e-9;
  if (!(hi >= lo)) return null;
  if (!r.out) {
    const g = Math.min(hi, PEAK_CEILING_DBTP - r.peakDb);
    return g >= lo ? g : null;
  }
  const ok = (g: number) => outPeakAfterDb(r, g) <= C;
  if (ok(hi)) return hi;
  const step = 0.05;
  for (let g = hi - step; g > lo - step; g -= step) {
    const at = Math.max(lo, g);
    if (!ok(at)) continue;
    // entre at (serve) e at + step (não serve): refina
    let a = at;
    let b = Math.min(hi, at + step);
    for (let i = 0; i < 30; i++) {
      const m = (a + b) / 2;
      if (ok(m)) a = m; else b = m;
    }
    return a;
  }
  return null;
}

/** Quanto a unidade pode subir sem a saída da pasta passar de -1 dBTP (dB, de 0 até `hi`). */
export const peakRoomDb = (r: Pick<LevelRow, 'peakDb' | 'out'>, hi: number) => maxGainUnderCeiling(r, hi, 0) ?? 0;

/** As músicas que entram nas contas: medidas, marcadas e com medida forte. */
export function statRows(rows: ReadonlyArray<LevelRow>): LevelRow[] {
  return rows.filter((r) => r.measured && r.included && !r.weak && r.value !== null);
}

/** Até onde a música chega subindo, sem a saída passar de -1 dBTP nem do teto do ganho. */
export function reachOf(r: LevelRow): number {
  return (r.value as number) + Math.min(peakRoomDb(r, r.boostRoomDb), r.boostRoomDb);
}

export interface Suggestion {
  loudest: LevelRow;
  quietest: LevelRow;
  /** Mediana das músicas da conta. */
  median: number;
  /** Diferença entre a mais alta e a mais baixa. */
  spread: number;
  /** Meio-termo sugerido (múltiplo de 0,5). */
  target: number;
  /** O meio-termo ficou abaixo da mediana: por causa do pico ou do teto do ganho. */
  lowered: 'peak' | 'boost' | null;
  /** Músicas na conta. */
  counted: number;
}

/**
 * Meio-termo: a mediana, arredondada a 0,5, mas nunca acima do nível que 70% das músicas alcançam
 * sem passar de -1 dBTP na saída (P30 do alcance, arredondado para baixo). No modo PICO, também
 * nunca acima de -1 dBTP. Menos de 2 músicas na conta: sem sugestão.
 */
export function suggestTarget(rows: ReadonlyArray<LevelRow>, mode: LevelMode): Suggestion | null {
  const set = statRows(rows);
  if (set.length < 2) return null;
  let loudest = set[0];
  let quietest = set[0];
  for (const r of set) {
    if ((r.value as number) > (loudest.value as number)) loudest = r;
    if ((r.value as number) < (quietest.value as number)) quietest = r;
  }
  const med = median(set.map((r) => r.value as number));
  const reach = set.map((r) => reachOf(r)).sort((a, b) => a - b);
  const p30 = reach[Math.floor(0.3 * reach.length)];
  const byMedian = roundHalf(med);
  const byReach = floorHalf(p30);
  let target = Math.min(byMedian, byReach);
  if (mode === 'peak') target = Math.min(target, PEAK_CEILING_DBTP);
  const { min, max } = TARGET_RANGE[mode];
  target = Math.max(min, Math.min(max, target));
  let lowered: Suggestion['lowered'] = null;
  if (target < byMedian - 1e-9) {
    if (mode === 'peak' && byReach >= byMedian) {
      lowered = 'peak';
    } else {
      // o que segura a maioria das músicas que não chegam à mediana
      let peak = 0;
      let boost = 0;
      for (const r of set) {
        if (reachOf(r) >= byMedian) continue;
        if (peakRoomDb(r, r.boostRoomDb) < r.boostRoomDb) peak++;
        else boost++;
      }
      lowered = boost > peak ? 'boost' : 'peak';
    }
  }
  return { loudest, quietest, median: med, spread: (loudest.value as number) - (quietest.value as number), target, lowered, counted: set.length };
}

export type ParsedTarget = { value: number } | { error: 'empty' | 'range'; min: number; max: number };

/**
 * Lê o alvo digitado ("-18", "18", "-18,5 LUFS", "-6 dBTP"). Volume é sempre negativo. Fora da
 * faixa não é cortado em silêncio: volta o erro, para a janela dizer a faixa.
 */
export function parseTarget(text: string, mode: LevelMode): ParsedTarget {
  const { min, max } = TARGET_RANGE[mode];
  const v = parseFloat(text.replace(',', '.').replace(/lufs|dbtp|db|lu/gi, '').trim());
  if (!Number.isFinite(v)) return { error: 'empty', min, max };
  const value = v > 0 ? -v : v;
  if (value < min - 1e-9 || value > max + 1e-9) return { error: 'range', min, max };
  return { value };
}

export type LimitReason = 'peak' | 'boost' | null;

export interface Proposal {
  songId: string;
  /** Ganho em dB para a música (0 quando fica de fora). */
  gainDb: number;
  /** Onde a música fica depois do ganho (no modo); null quando fica de fora. */
  result: number | null;
  /** O que segurou a subida antes do alvo ('peak': o teto de -1 dBTP na saída). */
  limited: LimitReason;
  /** Quanto ficou abaixo do alvo, 0 quando chegou. */
  shortBy: number;
  /** Pico real na saída da pasta depois do ganho (dBTP; limite de cima no modo "só esta"). */
  finalPeakDb: number;
  /** Desceu, mas o pico na saída continua acima de -1 dBTP. */
  overPeak: boolean;
  /** Fica de fora: desmarcada ou sem medida. O ganho dela não muda. */
  skipped: boolean;
}

/**
 * Ganho de cada música para chegar ao alvo. Descer: o ganho é o que o alvo pede (com aviso se o
 * pico na saída continua acima de -1 dBTP; na regra estrita, desce até caber). Subir: até o alvo,
 * sem a saída da pasta passar de -1 dBTP nem o ganho passar do teto.
 */
export function proposeGains(rows: ReadonlyArray<LevelRow>, target: number, mode: LevelMode, ceilingOnlyOnBoost = CEILING_ONLY_ON_BOOST): Proposal[] {
  return rows.map((r) => {
    if (!r.included || !r.measured || r.value === null || !Number.isFinite(target)) {
      return { songId: r.songId, gainDb: 0, result: null, limited: null, shortBy: 0, finalPeakDb: r.outPeakDb, overPeak: false, skipped: true };
    }
    const wanted = target - r.value;
    let gainDb = wanted;
    let limited: LimitReason = null;
    if (wanted > 0) {
      const byPeak = peakRoomDb(r, wanted);
      const cap = Math.min(byPeak, r.boostRoomDb);
      if (cap < wanted) {
        gainDb = cap;
        if (wanted - cap > LIMIT_EPS_DB) limited = byPeak <= r.boostRoomDb ? 'peak' : 'boost';
      }
    }
    if (!ceilingOnlyOnBoost && outPeakAfterDb(r, gainDb) > PEAK_CEILING_DBTP + 1e-9) {
      // regra estrita: o pico na saída passa do teto mesmo com o ganho pedido; desce até caber
      const fit = maxGainUnderCeiling(r, gainDb, gainDb - 60);
      if (fit !== null) {
        if (gainDb - fit > LIMIT_EPS_DB) limited = 'peak';
        gainDb = fit;
      }
    }
    const finalPeakDb = outPeakAfterDb(r, gainDb);
    const result = r.value + gainDb;
    return {
      songId: r.songId, gainDb, result, limited, shortBy: limited ? Math.abs(target - result) : 0, finalPeakDb,
      overPeak: gainDb <= 0 && finalPeakDb > PEAK_CEILING_DBTP + 1e-9, skipped: false,
    };
  });
}

/** Proposta que muda alguma coisa (ganho de pelo menos 0,05 dB). */
export const moves = (p: Proposal) => !p.skipped && Math.abs(p.gainDb) >= LIMIT_EPS_DB;

/**
 * Fator de cada clipe da unidade: o mesmo em todos os clipes da música (o equilíbrio entre as
 * filhas continua), relativo ao ganho que o clipe tem agora.
 */
export function matchEntries(
  proposals: ReadonlyArray<Proposal>,
  clips: ReadonlyArray<{ id: string; songId: string; trackId: string }>,
  unitIds: ReadonlySet<string>,
): Array<{ clipId: string; factor: number }> {
  const bySong = new Map(proposals.filter(moves).map((p) => [p.songId, fromDb(p.gainDb)]));
  const out: Array<{ clipId: string; factor: number }> = [];
  for (const c of clips) {
    if (!unitIds.has(c.trackId)) continue;
    const k = bySong.get(c.songId);
    if (k !== undefined) out.push({ clipId: c.id, factor: k });
  }
  return out;
}
