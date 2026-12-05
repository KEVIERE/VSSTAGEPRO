// Travas das teclas da janela do Controle de volume, em funções puras (testadas no Node):
// - Aplicar: nunca com a timeline travada ou a música tocando, nem sem música marcada, alvo vazio
//   ou fora da faixa, ou nada a mudar. Só espera música marcada SEM nenhuma medida guardada: a que
//   tem medida (conferindo os arquivos ou mudada desde a medida) vai às cegas, e o núcleo do
//   Aplicar lê o original dela de novo dentro da vez da música;
// - Fechar sozinha: só o Aplicar da tecla âmbar que deu certo em tudo;
// - Voltar ao original: só a trava (timeline e música tocando). Medida nova chegando ("Analisar de
//   novo") não impede;
// - Desfazer da janela: desfaz só a última mudança feita nela (Aplicar ou Voltar), enquanto nada
//   mudou depois e com a música parada; não é o Desfazer geral do programa;
// - DESLIGAR O IGUALAR: muda o nível das músicas na hora, então também espera a música parar.
// - Enquanto o Aplicar roda (o limitador grava as versões, música por música), tudo o que mexe no
//   som espera ele terminar ou ser cancelado.
import type { LevelMode, ParsedTarget } from './trackLevel.ts';
import {
  alreadyLine, APPLYING_LINE, CHOOSE_TARGET_LINE, LEVEL_MATCH_STOP_LINE, LOCKED_LINE, missingLine, NONE_CHECKED_LINE,
  STOP_TO_APPLY_LINE, targetRangeLine, type TrackNoun,
} from './trackLevelText.ts';

/** Estado de uma música na janela. */
export type RowState = 'measured' | 'silent' | 'muted' | 'failed' | 'measuring' | 'stale' | 'waiting' | 'identifying';
/** Ainda sem a medida que vale agora (esperando, mudou, medindo ou conferindo os arquivos). */
export const PENDING: ReadonlySet<RowState> = new Set<RowState>(['waiting', 'stale', 'measuring', 'identifying']);

/** O que a conta da janela precisa de cada música. */
export interface RowCountInput {
  state: RowState;
  /** Há medida guardada (mesmo que ainda não confira com os arquivos de agora). */
  hasEntry: boolean;
  /** Marcada: entra no Aplicar e na sugestão. */
  checked: boolean;
}

/**
 * Contas das músicas marcadas. `pending`: ainda sem a medida que vale (o "parcial" da sugestão);
 * `blocking`: pendentes sem NENHUMA medida guardada (só estas apagam o Aplicar); `done`: medidas,
 * sem som ou mudas. Desmarcada não conta em nada.
 */
export function rowCounts(rows: ReadonlyArray<RowCountInput>): { pending: number; blocking: number; done: number } {
  let pending = 0;
  let blocking = 0;
  let done = 0;
  for (const r of rows) {
    if (!r.checked) continue;
    if (PENDING.has(r.state)) {
      pending++;
      if (!r.hasEntry) blocking++;
    } else if (r.state === 'measured' || r.state === 'silent' || r.state === 'muted') {
      done++;
    }
  }
  return { pending, blocking, done };
}

/**
 * A música vai ao alvo sem a prévia: marcada, ainda sem a medida que vale, mas com uma medida
 * guardada. O núcleo do Aplicar confere os arquivos e, se a medida não valer, lê o original de novo.
 */
export const appliesBlind = (r: RowCountInput): boolean => r.checked && PENDING.has(r.state) && r.hasEntry;

/** O que trava mexer no som: o Aplicar rodando, timeline travada ou música tocando. */
export function lockReason(s: { timelineLocked: boolean; isPlaying: boolean; applying?: boolean }): string | null {
  if (s.applying) return APPLYING_LINE;
  if (s.timelineLocked) return LOCKED_LINE;
  if (s.isPlaying) return STOP_TO_APPLY_LINE;
  return null;
}

/**
 * Por que o Aplicar está apagado (null: pode aplicar). `pending`: músicas marcadas sem nenhuma
 * medida guardada (rowCounts().blocking); `checked`: quantas estão marcadas (sem ele, não confere).
 */
export function applyBlock(o: {
  lock: string | null;
  checked?: number;
  pending: number;
  parsed: ParsedTarget | null;
  moving: number;
  noun: TrackNoun;
  mode: LevelMode;
}): string | null {
  if (o.lock) return o.lock;
  if (o.checked === 0) return NONE_CHECKED_LINE;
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

/**
 * A janela fecha sozinha depois do Aplicar: só pela tecla âmbar (`closeWhenDone`; o IGUALAR MESMO
 * ASSIM de uma linha deixa aberta), com algo aplicado, sem parar no meio, sem música que falhou e
 * sem música marcada que não foi lida. Nos outros casos fica aberta com o motivo.
 */
export const closesAfterApply = (o: { closeWhenDone: boolean; applied: boolean; stopped: boolean; failed: number; unreadChecked: number }): boolean =>
  o.closeWhenDone && o.applied && !o.stopped && o.failed === 0 && o.unreadChecked === 0;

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
