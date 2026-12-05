/**
 * Arrastar na sequência da janela Criar Show: pegar a música 10 e soltar na 1 direto.
 * Tudo aqui é puro (testado no node). A linha arrastada é a POSIÇÃO dela na sequência, nunca o id:
 * com a mesma música duas vezes, o id não diz qual das duas está na mão.
 */

/** A marca de soltar fica antes ou depois da linha alvo. */
export type DropHalf = 'before' | 'after';

/** Onde a linha arrastada cai: antes ou depois da linha `target` (posições da sequência de agora). */
export interface DropSpot {
  target: number;
  half: DropHalf;
}

/** Arraste em andamento: `from` é a posição da linha na mão; `over`, onde ela cairia (null: em lugar nenhum). */
export interface SeqDrag {
  from: number;
  over: DropSpot | null;
}

/** Posição final de quem sai de `from` e cai antes/depois de `target` (a regra da playlist da timeline). */
export function dropIndex(from: number, target: number, half: DropHalf): number {
  const at = half === 'before' ? target : target + 1;
  return at > from ? at - 1 : at;
}

/** Soltar ali muda a ordem? Na própria linha, e na borda que encosta nela, não muda nada. */
export function dropChangesOrder(from: number, target: number, half: DropHalf): boolean {
  return dropIndex(from, target, half) !== from;
}

/** Move o item da posição `from` para a posição final `to`. Nada muda: devolve a mesma lista. */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (!Number.isInteger(from) || !Number.isInteger(to)) return list;
  if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return list;
  const next = list.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/** Solta a linha `from` antes/depois de `target`. Fora da lista ou sem mudança: a mesma lista. */
export function dropInSequence<T>(list: T[], from: number, target: number, half: DropHalf): T[] {
  if (target < 0 || target >= list.length) return list;
  return moveItem(list, from, dropIndex(from, target, half));
}

/**
 * Linha e metade sob o ponteiro. `rows`: o alto e o baixo de cada linha, na ordem da sequência.
 * Acima da primeira cai antes dela; abaixo da última, depois dela; no vão entre duas, na mais perto.
 */
export function dropSpotAt(rows: ReadonlyArray<{ top: number; bottom: number }>, y: number): DropSpot | null {
  if (rows.length === 0) return null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (y < r.top) return { target: i, half: 'before' };
    if (y <= r.bottom) return { target: i, half: y < (r.top + r.bottom) / 2 ? 'before' : 'after' };
  }
  return { target: rows.length - 1, half: 'after' };
}

/** O arraste passou por `spot`: devolve o mesmo objeto quando nada mudou (a janela não redesenha). */
export function dragOver(drag: SeqDrag | null, spot: DropSpot | null): SeqDrag | null {
  if (!drag) return null;
  // onde soltar não muda nada, a marca some: ela só aparece onde a música vai de fato
  const over = spot && dropChangesOrder(drag.from, spot.target, spot.half) ? spot : null;
  if (over === drag.over) return drag;
  if (over && drag.over && over.target === drag.over.target && over.half === drag.over.half) return drag;
  return { from: drag.from, over };
}

/** Soltar: a sequência nova (ou a mesma, se o arraste não estava sobre um lugar que muda a ordem). */
export function finishDrop<T>(list: T[], drag: SeqDrag | null): T[] {
  if (!drag?.over) return list;
  return dropInSequence(list, drag.from, drag.over.target, drag.over.half);
}

/** Subir/Descer e Alt+↑/Alt+↓: uma posição por vez. */
export function stepMove<T>(list: T[], index: number, delta: -1 | 1): T[] {
  return moveItem(list, index, index + delta);
}

/** Alt+↑ / Alt+↓ na linha com foco: -1, 1 ou null (outra tecla). Sem ⌘/Ctrl/Shift junto. */
export function altArrowStep(e: { key: string; altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }): -1 | 1 | null {
  if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return null;
  if (e.key === 'ArrowUp') return -1;
  if (e.key === 'ArrowDown') return 1;
  return null;
}

/** Faixa perto da borda da lista que rola sozinha durante o arraste, e o passo máximo por quadro. */
export const AUTO_SCROLL_EDGE = 40;
export const AUTO_SCROLL_MAX = 14;

/**
 * Quanto rolar neste quadro com o ponteiro em `y` numa lista de `top` a `bottom` (pixels da tela):
 * negativo sobe, positivo desce, 0 no meio. Mais rápido quanto mais perto da borda.
 */
export function autoScrollStep(y: number, top: number, bottom: number, edge = AUTO_SCROLL_EDGE, max = AUTO_SCROLL_MAX): number {
  if (!(bottom > top)) return 0;
  const zone = Math.min(edge, (bottom - top) / 3);
  if (zone <= 0) return 0;
  const intoTop = top + zone - y;
  if (intoTop > 0) return -Math.ceil(max * Math.min(1, intoTop / zone));
  const intoBottom = y - (bottom - zone);
  if (intoBottom > 0) return Math.ceil(max * Math.min(1, intoBottom / zone));
  return 0;
}

/** Depois de soltar (ou cancelar) um arraste, o clique que o navegador ainda manda é ignorado por este tempo. */
export const GHOST_CLICK_MS = 300;

/** O clique chegou logo depois de um arraste terminar: é o clique fantasma do soltar, não um clique. */
export function isGhostClick(now: number, dragEndedAt: number, ms = GHOST_CLICK_MS): boolean {
  return dragEndedAt > 0 && now - dragEndedAt >= 0 && now - dragEndedAt < ms;
}

/** Esc com um arraste na mão (ou que acabou de terminar): só cancela o arraste, não fecha a janela. */
export function escapeCancelsDrag(dragging: boolean, now: number, dragEndedAt: number): boolean {
  return dragging || isGhostClick(now, dragEndedAt);
}

/** Chave estável da linha: o id e quantas vezes a mesma música já apareceu antes dela. */
export function sequenceRowKeys(ids: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return ids.map((id) => {
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return `${id}#${n}`;
  });
}

/**
 * Linhas que acabaram de entrar na sequência: só elas fazem o fadeIn. `shown`: as chaves do último
 * desenho. Mover não cria chave nova (sequenceRowKeys é estável na troca de ordem), então nenhuma
 * linha que andou anima. Com a animação fixa na linha, o React reinseria os nós que andaram e o
 * navegador recomeçava o fadeIn deles: levar a 10 para a 1 fazia a 1 até a 9 piscarem.
 */
export function freshRowKeys(shown: ReadonlySet<string>, keys: readonly string[]): Set<string> {
  const fresh = new Set<string>();
  for (const k of keys) if (!shown.has(k)) fresh.add(k);
  return fresh;
}

/** O que o arraste muda numa linha: se ela está na mão e a marca de soltar dela (null: nenhuma). */
export interface RowDragView {
  held: boolean;
  mark: DropHalf | null;
}

/**
 * A parte do arraste que chega a uma linha. A linha só redesenha quando isto muda: a marca andar
 * de uma linha para a outra redesenha as duas, não a lista inteira.
 */
export function rowDragView(drag: SeqDrag | null, index: number): RowDragView {
  return {
    held: drag?.from === index,
    mark: drag?.over?.target === index ? drag.over.half : null,
  };
}

/** Número da ordem na sequência: 01, 02... */
export function orderLabel(index: number): string {
  return String(index + 1).padStart(2, '0');
}
