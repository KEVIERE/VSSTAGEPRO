// Travas das teclas da janela do Controle de volume, em funções puras (testadas no Node):
// - Aplicar: nunca com a timeline travada ou a música tocando, nem com música por medir, alvo vazio
//   ou fora da faixa, ou nada a mudar;
// - Voltar ao original: só a trava (timeline e música tocando). Medida nova chegando ("Analisar de
//   novo") não impede;
// - Desfazer da janela: desfaz só a última mudança feita nela (Aplicar ou Voltar), enquanto nada
//   mudou depois e com a música parada; não é o Desfazer geral do programa;
// - DESLIGAR O IGUALAR: muda o nível das músicas na hora, então também espera a música parar.
// - Enquanto o Aplicar roda (o limitador grava as versões, música por música), tudo o que mexe no
//   som espera ele terminar ou ser cancelado.
import type { LevelMode, ParsedTarget } from './trackLevel.ts';
import {
  alreadyLine, APPLYING_LINE, CHOOSE_TARGET_LINE, LEVEL_MATCH_STOP_LINE, LOCKED_LINE, missingLine, STOP_TO_APPLY_LINE,
  targetRangeLine, type TrackNoun,
} from './trackLevelText.ts';

/** O que trava mexer no som: o Aplicar rodando, timeline travada ou música tocando. */
export function lockReason(s: { timelineLocked: boolean; isPlaying: boolean; applying?: boolean }): string | null {
  if (s.applying) return APPLYING_LINE;
  if (s.timelineLocked) return LOCKED_LINE;
  if (s.isPlaying) return STOP_TO_APPLY_LINE;
  return null;
}

/** Por que o Aplicar está apagado (null: pode aplicar). */
export function applyBlock(o: {
  lock: string | null;
  pending: number;
  parsed: ParsedTarget | null;
  moving: number;
  noun: TrackNoun;
  mode: LevelMode;
}): string | null {
  if (o.lock) return o.lock;
  if (o.pending > 0) return missingLine(o.pending);
  if (!o.parsed || 'error' in o.parsed) {
    if (o.parsed && o.parsed.error === 'range') return targetRangeLine(o.parsed.min, o.parsed.max, o.mode);
    return CHOOSE_TARGET_LINE;
  }
  if (o.moving === 0) return alreadyLine(o.noun);
  return null;
}

export const NOTHING_TO_RESTORE_LINE = 'Nada do Controle de volume para tirar nas músicas marcadas.';

/** Por que o Voltar ao original está apagado (null: pode voltar). */
export function restoreBlock(o: { lock: string | null; count: number }): string | null {
  if (o.lock) return o.lock;
  return o.count > 0 ? null : NOTHING_TO_RESTORE_LINE;
}

/** A última mudança desta janela: o topo do Desfazer logo depois dela e os clipes que ela deixou. */
export interface UndoMark {
  past: unknown;
  clips: unknown;
}

/** O Desfazer da janela vale: a mudança dela ainda é a última do programa e a música está parada. */
export function canUndoHere(o: { lock: string | null; mark: UndoMark | null; pastTop: unknown; clips: unknown }): boolean {
  return o.lock === null && o.mark !== null && o.mark.past !== undefined && o.mark.past === o.pastTop && o.mark.clips === o.clips;
}

/** Por que o DESLIGAR O IGUALAR está apagado (null: pode desligar). */
export function levelMatchOffBlock(s: { timelineLocked: boolean; isPlaying: boolean; applying?: boolean }): string | null {
  if (s.applying) return APPLYING_LINE;
  if (s.timelineLocked) return LOCKED_LINE;
  if (s.isPlaying) return LEVEL_MATCH_STOP_LINE;
  return null;
}
