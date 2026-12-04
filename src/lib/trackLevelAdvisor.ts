// Conselheiro do Controle de volume: regras locais (sem IA paga) que olham as medidas da trilha em
// todas as músicas e dizem o que chama atenção antes de aplicar. Os textos levam o nome da trilha.
// As linhas (`rows`) são as do ORIGINAL de cada música (sem o ajuste desta unidade); o que toca
// agora vem em `nowRows`. O alvo digitado sempre chega: a música que passaria de -1 dBTP ao subir
// ganha o limitador de pico real só nela. Por isso nenhuma regra fala de alvo inalcançável; os
// avisos são do limitador (teto da redução, redução acima de 6 dB, click). Nenhuma regra sugere
// igualar todas as trilhas.
// Puras e testáveis no Node.
import { median, PEAK_CEILING_DBTP, statRows, WEAK_ACTIVE_SEC, type LevelMode, type LevelRow, type Suggestion } from './trackLevel.ts';
import type { UnitRoute } from './trackLevelCache.ts';
import { LIMIT_SHOWN_DB, suggestionTarget, type TrackSuggestion } from './trackLevelSuggest.ts';
import { LIMIT_CAP_DB, LIMIT_HEAVY_DB, type LimitPreview } from './volumeLimiterCore.ts';
import {
  cappedLine, cappedNote, clickLimitLine, deltaUnit, fmt1, fmtHalf, fmtSec, fmtSigned, fmtTime, forcedNote, heavyLimitLine,
  limitedNowNote, limitNote, ofTrack, overAfterNote, referenceFarLine, theTrack, valueText, type TrackNoun,
} from './trackLevelText.ts';

export const OUTLIER_LU = 3;
export const FAR_OUTLIER_LU = 6;
/** A trilha toca menos que isto da música: a medida vale só para o trecho em que toca. */
export const LITTLE_PLAY_FRACTION = 0.1;
/** Pico isolado: (pico - LUFS) passa a mediana disso em mais que isto. */
export const ISOLATED_PEAK_DB = 8;
/** Click: o pico varia menos que o LUFS menos isto. */
export const CLICK_PEAK_MARGIN = 2;
/** Sugestão abaixo disto: trilha baixa de propósito. */
export const QUIET_TARGET_LUFS = -30;
/** Distância do alvo lembrado que vale aviso. */
export const OFF_TARGET_DB = 0.5;
/** Pico na saída acima disto (dBFS), com o fader da pasta acima de 0 dB. */
export const OUTPUT_PEAK_DBFS = -0.1;

export type NoteLevel = 'info' | 'warn' | 'alert';

export type NoteAction =
  | { kind: 'measure-peak'; label: string }
  | { kind: 'use-target'; label: string; value: number }
  | { kind: 'level-match-off'; label: string };

export interface AdvisorNote {
  id: string;
  level: NoteLevel;
  text: string;
  action?: NoteAction;
}

export interface AdvisorChild {
  id: string;
  name: string;
  mute: boolean;
  /** Fader da filha em dB (0 = unidade). */
  faderDb: number;
}

/** O limitador desta unidade como está agora numa música (a marca do clipe). */
export interface LimitNow {
  /** Maior redução (dB). */
  maxDb: number;
  /** Quanto ficou abaixo do alvo pelo teto da redução (dB). */
  shortDb: number;
  /** "IGUALAR MESMO ASSIM". */
  forced: boolean;
  /** Segundos da música onde fica o trecho mais alto. */
  peakAt: number;
}

export interface AdvisorInput {
  noun: TrackNoun;
  /** Pasta por onde a unidade sai (decide Click, Guia...). */
  folderId: string;
  mode: LevelMode;
  /** O ORIGINAL de cada música. */
  rows: ReadonlyArray<LevelRow>;
  songName: (songId: string) => string;
  /** A sugestão da janela (o meio-termo antigo também serve: só o alvo dele conta). */
  suggestion: TrackSuggestion | Suggestion | null;
  /** Alvo do campo (null: vazio). */
  target: number | null;
  route: UnitRoute;
  /** A pasta segue o nível da música do IGUALAR (não é Guia, Click nem Maestro). */
  followsSongLevel: boolean;
  levelMatch: {
    on: boolean;
    /** Faixa do ganho do IGUALAR entre as músicas (dB). */
    minDb?: number;
    maxDb?: number;
    /** O IGUALAR está medindo de novo. */
    measuring?: boolean;
  };
  /** Fader da pasta em dB e o ANTI-CLIP dela. */
  folderFaderDb: number;
  antiClip: boolean;
  /** Filhas da unidade (vazio na trilha solta e no modo "só esta"). */
  children: ReadonlyArray<AdvisorChild>;
  /** Músicas com algum clipe em solo. */
  soloSongs: ReadonlySet<string>;
  /** Último alvo aplicado e se ainda há ganho do Controle de volume (desta unidade) nos clipes. */
  remembered?: { value: number; mode: LevelMode; format: 'mono' | 'stereo' } | null;
  hasVolumeMatch: boolean;
  /** O que toca agora em cada música (padrão: `rows`). */
  nowRows?: ReadonlyArray<LevelRow>;
  /** Prévia do alvo do campo nas músicas que mudam ao aplicar. */
  previews?: ReadonlyMap<string, LimitPreview> | null;
  /** O limitador desta unidade como está agora em cada música. */
  limitsNow?: ReadonlyMap<string, LimitNow> | null;
  /** Teto da redução (dB; padrão 3). */
  capDb?: number;
}

export interface AdvisorResult {
  /** Avisos gerais, o IGUALAR primeiro. */
  general: AdvisorNote[];
  /** Notas de cada música, a mais grave primeiro. */
  bySong: Map<string, AdvisorNote[]>;
  /** Desvio robusto (MAD) das músicas da conta. */
  mad: number | null;
}

const RANK: Record<NoteLevel, number> = { alert: 0, warn: 1, info: 2 };
const byLevel = (a: AdvisorNote, b: AdvisorNote) => RANK[a.level] - RANK[b.level];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const many = (t: TrackNoun) => t.gender !== null && t.plural;
/** "saem" / "sai". */
const leave = (t: TrackNoun) => (many(t) ? 'saem' : 'sai');

/** O alvo da sugestão, nova ou antiga (null: sem alvo). */
function targetOf(s: TrackSuggestion | Suggestion | null): number | null {
  if (!s) return null;
  return 'kind' in s ? suggestionTarget(s) : s.target;
}

export function advise(input: AdvisorInput): AdvisorResult {
  const { noun: t, mode, rows } = input;
  const general: AdvisorNote[] = [];
  const bySong = new Map<string, AdvisorNote[]>();
  const add = (songId: string, note: AdvisorNote) => {
    const list = bySong.get(songId) ?? [];
    list.push(note);
    bySong.set(songId, list);
  };
  const set = statRows(rows);
  const values = set.map((r) => r.value as number);
  const med = values.length ? median(values) : NaN;
  const mad = values.length >= 2 ? median(values.map((v) => Math.abs(v - med))) : null;
  const unit = deltaUnit(mode);
  const nowRows = input.nowRows ?? rows;
  const capDb = input.capDb ?? LIMIT_CAP_DB;
  const nameOf = (id: string) => input.songName(id) || 'sem nome';

  // 7. IGUALAR (primeiro na lista)
  if (input.levelMatch.on && input.followsSongLevel) {
    if (input.route.dest === 'direct') {
      const range = input.levelMatch.minDb !== undefined && input.levelMatch.maxDb !== undefined
        ? ` (de ${fmtSigned(input.levelMatch.minDb)} a ${fmtSigned(input.levelMatch.maxDb)} dB)` : '';
      general.push({
        id: 'level-match-direct', level: 'alert',
        text: `O IGUALAR está ligado: na ${input.route.label.split(' · ')[0]} ${theTrack(t)} ${many(t) ? 'mudam' : 'muda'} junto com o nível de cada música${range}. Para o técnico de PA receber ${theTrack(t)} no mesmo volume, desligue o IGUALAR.`,
        action: { kind: 'level-match-off', label: 'DESLIGAR O IGUALAR' },
      });
    } else if (input.route.dest === 'master') {
      general.push({
        id: 'level-match-master', level: 'info',
        text: `Com o IGUALAR ligado, cada música sobe ou desce inteira no Master: ${theTrack(t)} ${many(t) ? 'continuam iguais' : 'continua igual'} em relação à banda.`,
      });
    }
    if (input.levelMatch.measuring) {
      general.push({
        id: 'level-match-measuring', level: 'info',
        text: 'O IGUALAR está medindo de novo as músicas que mudaram. Até a medida nova, cada uma segue com o ajuste de antes; depois o nível dela pode mudar um pouco.',
      });
    }
  }

  if (input.route.dest === 'off') {
    general.push({ id: 'route-off', level: 'warn', text: `${cap(theTrack(t))} ${many(t) ? 'estão' : 'está'} sem saída (Desligado): a medida vale para quando ${many(t) ? 'voltarem' : 'voltar'} a tocar.` });
  }

  // 10. rota trocada desde o último Aplicar
  const rem = input.remembered;
  if (rem && input.hasVolumeMatch && rem.format !== input.route.format) {
    const name = (f: 'mono' | 'stereo') => (f === 'mono' ? 'mono' : 'estéreo');
    general.push({ id: 'route-changed', level: 'warn', text: `O alvo foi aplicado com a saída em ${name(rem.format)}; agora ela é ${name(input.route.format)}. Aplique de novo.` });
  }

  // 1. tipo de instrumento
  if (input.folderId === 'track-click' && mode === 'lufs' && set.length >= 2) {
    const peaks = set.map((r) => r.peakDb);
    const peakSpread = Math.max(...peaks) - Math.min(...peaks);
    const lufsSpread = Math.max(...values) - Math.min(...values);
    if (peakSpread < lufsSpread - CLICK_PEAK_MARGIN) {
      general.push({
        id: 'click-peak', level: 'info',
        text: `${cap(theTrack(t))} tem o mesmo pico em todas as músicas, mas o LUFS varia ${fmt1(lufsSpread)} LU (subdivisão e acentos). Para o click, igualar pelo pico mantém cada batida no mesmo nível.`,
        action: { kind: 'measure-peak', label: 'MEDIR PELO PICO' },
      });
    }
  }
  const sugTarget = targetOf(input.suggestion);
  if (mode === 'lufs' && sugTarget !== null && sugTarget < QUIET_TARGET_LUFS && set.length > 0) {
    const crest = median(set.map((r) => r.peakDb - (r.value as number)));
    const maxSafe = PEAK_CEILING_DBTP - crest - 1;
    general.push({
      id: 'quiet-target', level: 'info',
      text: `Sugestão abaixo de ${QUIET_TARGET_LUFS} LUFS: normal para trilha de apoio. Com alvo até ${valueText(maxSafe, 'lufs')}, ${theTrack(t)} ${many(t) ? 'sobem' : 'sobe'} sem limitador na maioria das músicas.`,
    });
  }
  // referência do instrumento como dica: a maioria longe dela
  const sug = input.suggestion;
  if (mode === 'lufs' && sug && 'kind' in sug && sug.kind === 'majority' && sug.refFar !== null) {
    general.push({
      id: 'reference-far', level: 'info',
      text: referenceFarLine(t, sug.target, sug.ref.lufs, sug.ref.kind === 'outro' ? null : sug.ref.label),
      action: { kind: 'use-target', label: `USAR ${fmtHalf(sug.ref.lufs)}`, value: sug.ref.lufs },
    });
  }

  // 6. limitador no alvo do campo: o teto da redução, redução forte e o click
  const target = input.target;
  const active = input.previews && target !== null && Number.isFinite(target)
    ? [...input.previews.values()].filter((p) => !p.skipped) : [];
  if (target !== null && active.length > 0) {
    const capped = active.filter((p) => p.capped);
    if (capped.length > 0) {
      general.push({ id: 'capped', level: 'warn', text: cappedLine(t, target, mode, capped.map((p) => nameOf(p.songId)), capDb) });
    }
    const heavy = active.filter((p) => p.heavy);
    if (heavy.length > 0) general.push({ id: 'heavy-limit', level: 'warn', text: heavyLimitLine(t, heavy.map((p) => nameOf(p.songId)), true) });
    const clickNoted = general.some((n) => n.id === 'click-peak');
    if (input.folderId === 'track-click' && mode === 'lufs' && !clickNoted && active.some((p) => p.limitDb > LIMIT_SHOWN_DB)) {
      general.push({ id: 'click-limit', level: 'info', text: clickLimitLine(t, target, mode), action: { kind: 'measure-peak', label: 'MEDIR PELO PICO' } });
    }
  }

  // 8. pico na saída com o fader da pasta acima de 0 dB (no modo "só esta", a saída é a filha
  // somada com o resto da pasta). A música que muda conta com o pico de depois.
  if (input.folderFaderDb > 0.05) {
    const finals: number[] = [];
    for (const r of nowRows) {
      const p = input.previews?.get(r.songId);
      if (p && !p.skipped) finals.push(p.finalPeakDb);
      else if (r.measured) finals.push(r.outPeakDb);
    }
    const worst = finals.length ? Math.max(...finals) : -Infinity;
    const out = worst + input.folderFaderDb;
    if (out > OUTPUT_PEAK_DBFS) {
      general.push(input.antiClip
        ? { id: 'output-peak', level: 'warn', text: `O fader ${ofTrack(t)} está em ${fmtSigned(input.folderFaderDb)} dB: o pico na saída chega a ${fmtSigned(out)} dBFS e o ANTI-CLIP segura.` }
        : { id: 'output-peak', level: 'alert', text: `O fader ${ofTrack(t)} está em ${fmtSigned(input.folderFaderDb)} dB: o pico na saída chega a ${fmtSigned(out)} dBFS e pode distorcer (ANTI-CLIP desligado).` });
    }
  }

  // 9. estado das filhas
  for (const c of input.children) {
    if (c.mute) general.push({ id: `child-mute-${c.id}`, level: 'info', text: `${c.name} está mudo: a medida conta ${theTrack(t)} como ${leave(t)} hoje.` });
    else if (Math.abs(c.faderDb) >= 0.05) general.push({ id: `child-fader-${c.id}`, level: 'info', text: `${c.name} está com o fader em ${fmtSigned(c.faderDb)} dB: a medida conta ${theTrack(t)} como ${leave(t)} hoje.` });
  }

  // notas de cada música
  const crestMed = set.length >= 2 ? median(set.map((r) => r.peakDb - (r.lufs as number))) : NaN;
  const remOk = !!rem && input.hasVolumeMatch && rem.mode === mode && rem.format === input.route.format;
  const nowById = new Map(nowRows.map((r) => [r.songId, r]));
  for (const r of rows) {
    if (input.soloSongs.has(r.songId)) add(r.songId, { id: 'solo', level: 'info', text: 'Há clipe em solo nesta música: a medida segue o solo.' });
    // limitador: o que vai acontecer (prévia) ou, sem mudança, como está
    const p = input.previews?.get(r.songId);
    const lim = input.limitsNow?.get(r.songId) ?? null;
    let overAfter = false;
    if (p && !p.skipped) {
      if (p.capped) add(r.songId, { id: 'capped', level: 'warn', text: cappedNote(p.peakAt, p.shortDb, true) });
      else if (p.forced) add(r.songId, { id: 'forced', level: p.heavy ? 'alert' : 'warn', text: forcedNote(p.limitDb, true) });
      else if (p.limitDb > LIMIT_SHOWN_DB) add(r.songId, { id: p.heavy ? 'limit-heavy' : 'limit', level: p.heavy ? 'alert' : 'info', text: limitNote(p.limitDb) });
      else if (!p.needsLimit && p.finalPeakDb > PEAK_CEILING_DBTP + LIMIT_SHOWN_DB) {
        overAfter = true;
        add(r.songId, { id: 'over-after', level: 'info', text: overAfterNote(p.finalPeakDb) });
      }
    } else if (lim) {
      if (lim.shortDb > LIMIT_SHOWN_DB) add(r.songId, { id: 'capped-now', level: 'warn', text: cappedNote(lim.peakAt, lim.shortDb, false) });
      else if (lim.forced && lim.maxDb > LIMIT_SHOWN_DB) add(r.songId, { id: 'forced-now', level: lim.maxDb > LIMIT_HEAVY_DB ? 'alert' : 'warn', text: forcedNote(lim.maxDb, false) });
      else if (lim.maxDb > LIMIT_SHOWN_DB) add(r.songId, { id: 'limited-now', level: lim.maxDb > LIMIT_HEAVY_DB ? 'warn' : 'info', text: limitedNowNote(lim.maxDb) });
    }
    if (!r.measured || r.value === null) continue;
    // 3. pouco áudio
    if (r.activeSec < WEAK_ACTIVE_SEC || r.short) {
      add(r.songId, { id: 'weak', level: 'warn', text: `Muito pouco áudio (${fmtSec(r.activeSec)}): a medida é fraca e fica fora da sugestão` });
    } else if (r.songSec > 0 && r.activeSec < LITTLE_PLAY_FRACTION * r.songSec) {
      add(r.songId, { id: 'little', level: 'info', text: `Toca pouco nesta música (${fmtTime(r.activeSec)}): a medida vale para o trecho em que toca` });
    }
    // 2. fora da curva
    if (Number.isFinite(med) && set.length >= 3 && !r.weak) {
      const d = r.value - med;
      const side = d > 0 ? 'acima' : 'abaixo';
      if (Math.abs(d) > FAR_OUTLIER_LU) add(r.songId, { id: 'far', level: 'alert', text: `Muito fora da curva: ${fmt1(Math.abs(d))} ${unit} ${side} do normal ${ofTrack(t)}` });
      else if (Math.abs(d) > OUTLIER_LU) add(r.songId, { id: 'outlier', level: 'warn', text: `Fora da curva: ${fmt1(Math.abs(d))} ${unit} ${side} do normal ${ofTrack(t)}` });
    }
    // 4. pico isolado
    if (Number.isFinite(crestMed) && r.lufs !== null && r.peakDb - r.lufs - crestMed > ISOLATED_PEAK_DB) {
      add(r.songId, { id: 'isolated', level: 'warn', text: `Pico isolado em ${fmtTime(r.peakAt)}: confira se é um estalo (ao subir, é ele que passa pelo limitador)` });
    }
    // 5. original saturado
    if (r.peakDb >= 0) add(r.songId, { id: 'saturated', level: 'alert', text: `O original chega a ${fmtSigned(r.peakDb)} dBTP (pode ter distorção gravada)` });
    else if (r.peakDb >= PEAK_CEILING_DBTP) {
      if (!overAfter) add(r.songId, { id: 'over-ceiling', level: 'info', text: 'O original já passa de -1 dBTP' });
    } else if (r.out && r.outPeakDb >= PEAK_CEILING_DBTP) {
      // filha abaixo do teto, mas a saída da pasta (com as outras trilhas) já passa dele
      add(r.songId, { id: 'out-over-ceiling', level: 'info', text: `Na saída da pasta, com as outras trilhas, o pico já chega a ${fmtSigned(r.outPeakDb)} dBTP` });
    }
    // 11. fora do alvo aplicado antes (a que ficou abaixo pelo teto da redução já tem a nota dela)
    const now = nowById.get(r.songId);
    const heldByCap = !!lim && lim.shortDb > LIMIT_SHOWN_DB;
    if (remOk && rem && r.included && !heldByCap && now && now.measured && now.value !== null && Math.abs(now.value - rem.value) > OFF_TARGET_DB) {
      add(r.songId, { id: 'off-target', level: 'info', text: `fora do alvo aplicado antes (${valueText(rem.value, mode)})` });
    }
  }
  for (const list of bySong.values()) list.sort(byLevel);
  // IGUALAR fica no topo; o resto pela gravidade
  const lm = general.filter((n) => n.id.startsWith('level-match'));
  const rest = general.filter((n) => !n.id.startsWith('level-match')).sort(byLevel);
  return { general: [...lm, ...rest], bySong, mad };
}
