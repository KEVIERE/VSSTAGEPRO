// Clique que sobra de um arrasto (knob de pan, fader). Solto fora da peça, o navegador manda o
// click ao ancestral comum do mousedown e do mouseup: o canal (que ficava só ele marcado) ou o
// fundo do mixer (que tirava a seleção inteira). Quem arrasta avisa ao soltar; quem trata o clique
// do canal e do fundo confere aqui e ignora esse clique.

/** Tempo máximo entre soltar o arrasto e o click que o navegador manda (vem logo em seguida). */
const WINDOW_MS = 400;

let pending: { x: number; y: number; at: number } | null = null;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** Fim de um arrasto que mexeu: o click que o navegador manda no mesmo ponto não conta. */
export function swallowDragClick(up: { clientX: number; clientY: number }, at: number = nowMs()): void {
  pending = { x: up.clientX, y: up.clientY, at };
}

/**
 * O clique de agora é o que sobrou de um arrasto? Vale uma vez só, no mesmo ponto em que o mouse
 * foi solto e logo depois dele: um clique novo, em outro lugar ou mais tarde, conta normal.
 */
export function isDragClick(e: { clientX: number; clientY: number }, at: number = nowMs()): boolean {
  const p = pending;
  if (!p) return false;
  if (at - p.at > WINDOW_MS || at < p.at) { pending = null; return false; }
  if (Math.abs(e.clientX - p.x) > 1 || Math.abs(e.clientY - p.y) > 1) return false;
  pending = null;
  return true;
}
