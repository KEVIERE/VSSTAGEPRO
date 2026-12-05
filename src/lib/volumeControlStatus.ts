// Aviso do canto depois de um Aplicar do Controle de volume que deu certo: a janela fecha sozinha e
// o resumo (quantas músicas, quantas com limitador) e os avisos de cada música (teto, original que
// já passa de -1 dBTP...) ficam aqui, no mesmo canto dos avisos do Separar stems e do click.
// - Sem aviso de música, some sozinho em 10 s; com aviso, fica até o X.
// - Abrir a janela na mesma trilha tira o aviso (a janela mostra o resto); a de outra trilha, não.
// - A marca do Desfazer de cada trilha fica guardada: reaberta logo depois, a janela continua
//   desfazendo a última mudança dela (canUndoHere confere se nada mudou depois).
// - Abrir ou criar outro projeto tira o aviso e esquece as marcas (resetVolumeControlDone, ligado
//   em VolumeControlStatus.tsx).
// Sem store aqui: quem chama passa a marca pronta (testado no Node).
import type { UndoMark } from './volumeControlGates.ts';

export type VolumeControlDoneState = 'idle' | 'done' | 'undone';

export interface VolumeControlDoneStatus {
  state: VolumeControlDoneState;
  unitId: string | null;
  trackName: string;
  text: string;
  notices: string[];
  mark: UndoMark | null;
}

/** Tempos do aviso. Só os testes mudam estes valores. */
export const volumeControlDoneTiming = {
  /** Sem aviso de música: some sozinho depois disto. */
  autoHideMs: 10_000,
  /** Depois do Desfazer pelo aviso: o "Desfeito" fica este tempo. */
  undoneHideMs: 4000,
};

const IDLE: VolumeControlDoneStatus = { state: 'idle', unitId: null, trackName: '', text: '', notices: [], mark: null };

let status: VolumeControlDoneStatus = IDLE;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
const marks = new Map<string, UndoMark>();
const listeners = new Set<() => void>();

function setStatus(next: VolumeControlDoneStatus, hideAfterMs: number | null): void {
  if (hideTimer !== null) { clearTimeout(hideTimer); hideTimer = null; }
  status = next;
  if (hideAfterMs !== null) {
    hideTimer = setTimeout(() => { hideTimer = null; setStatus(IDLE, null); }, hideAfterMs);
  }
  listeners.forEach((l) => l());
}

/** Mostra o resumo do Aplicar que deu certo e guarda a marca do Desfazer da trilha. */
export function showVolumeControlDone(d: { unitId: string; trackName: string; text: string; notices?: ReadonlyArray<string>; mark?: UndoMark | null }): void {
  const notices = [...(d.notices ?? [])];
  const mark = d.mark ?? null;
  if (mark) marks.set(d.unitId, mark);
  setStatus(
    { state: 'done', unitId: d.unitId, trackName: d.trackName, text: d.text, notices, mark },
    notices.length > 0 ? null : volumeControlDoneTiming.autoHideMs,
  );
}

/** Desfeito pelo aviso: troca o texto e some em seguida. A marca da trilha deixa de valer. */
export function markVolumeControlUndone(text: string): void {
  if (status.state === 'idle') return;
  if (status.unitId) marks.delete(status.unitId);
  setStatus({ ...status, state: 'undone', text, notices: [], mark: null }, volumeControlDoneTiming.undoneHideMs);
}

/** Tira o aviso (X). A marca do Desfazer continua guardada. */
export function dismissVolumeControlDone(): void {
  if (status.state === 'idle' && hideTimer === null) return;
  setStatus(IDLE, null);
}

/**
 * A janela passou a mostrar esta trilha: tira o aviso só se ele é dela (a janela mostra o resto). O
 * aviso de outra trilha, com os avisos âmbar das músicas, fica até o X.
 */
export function dismissVolumeControlDoneFor(unitId: string): void {
  if (status.state === 'idle' || status.unitId !== unitId) return;
  dismissVolumeControlDone();
}

/**
 * Projeto aberto ou novo: o aviso sai e as marcas do Desfazer de cada trilha são esquecidas (elas
 * prendiam os clipes e o Desfazer do projeto anterior até fechar o programa).
 */
export function resetVolumeControlDone(): void {
  marks.clear();
  dismissVolumeControlDone();
}

export function getVolumeControlDone(): VolumeControlDoneStatus {
  return status;
}

export function subscribeVolumeControlDone(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** A marca do Desfazer do último Aplicar que fechou a janela desta trilha (null: nenhum). */
export function lastDoneMark(unitId: string): UndoMark | null {
  return marks.get(unitId) ?? null;
}
