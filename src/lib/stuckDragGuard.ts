// Arraste preso: o programa só sabia que a pessoa soltou o botão pelo aviso 'pointerup'. Se esse aviso
// se perde (botão solto com a janela sem foco, por cima de um menu do sistema, ou o item redesenhado
// no meio do arraste), o item continuava seguindo o mouse com o botão solto. Vale para todos os
// arrastes de uma vez: região, fala do Maestro IA, clipe, fader, medley.
// O movimento do mouse sempre diz quais botões estão apertados: se o que começou o arraste não está
// mais, o arraste acaba ali, no último ponto em que o botão estava apertado.

interface Press {
  id: number;
  /** Bit deste botão em `buttons` (esquerdo 1, direito 2, meio 4). */
  bit: number;
  path: EventTarget[];
  /** Último ponto com o botão apertado: é onde o arraste acaba. */
  x: number;
  y: number;
  alt: boolean;
  /** A captura do ponteiro se perdeu com o botão apertado: o 'pointerup' pode não chegar ao item. */
  lost: boolean;
}

const BITS = [1, 4, 2];

function isConnected(t: EventTarget): boolean {
  return !('isConnected' in t) || (t as Node).isConnected;
}

/** Liga a guarda numa janela. Devolve quem desliga (testes). */
export function watchStuckDrags(win: Window): () => void {
  let press: Press | null = null;

  const finish = (p: Press) => {
    const init = { pointerId: p.id, pointerType: 'mouse', isPrimary: true, clientX: p.x, clientY: p.y, altKey: p.alt };
    const make = (bubbles: boolean) => new PointerEvent('pointercancel', { ...init, bubbles });
    // item que saiu da tela no meio do arraste: o aviso não sobe mais por ele
    for (const t of p.path) if (!isConnected(t)) t.dispatchEvent(make(false));
    const first = p.path.find(isConnected) ?? win;
    first.dispatchEvent(make(true));
  };

  const down = (ev: PointerEvent) => {
    if (!ev.isTrusted || ev.pointerType === 'touch') return;
    const old = press;
    press = { id: ev.pointerId, bit: BITS[ev.button] ?? 0, path: ev.composedPath(), x: ev.clientX, y: ev.clientY, alt: ev.altKey, lost: false };
    // apertou de novo sem o aviso de ter soltado: o arraste anterior acaba antes
    if (old && old.id === ev.pointerId) finish(old);
  };
  const move = (ev: PointerEvent) => {
    if (!press || !ev.isTrusted || ev.pointerId !== press.id || !press.bit) return;
    if (ev.buttons & press.bit) {
      press.x = ev.clientX;
      press.y = ev.clientY;
      press.alt = ev.altKey;
      return;
    }
    const p = press;
    press = null;
    finish(p);
  };
  const up = (ev: PointerEvent) => {
    if (!press || !ev.isTrusted || ev.pointerId !== press.id) return;
    const p = press;
    press = null;
    // depois do aviso de verdade: quem o recebeu já se desligou
    if (p.lost) setTimeout(() => finish(p), 0);
  };
  const lost = (ev: PointerEvent) => {
    if (press && ev.isTrusted && ev.pointerId === press.id) press.lost = true;
  };

  win.addEventListener('pointerdown', down, true);
  win.addEventListener('pointermove', move, true);
  win.addEventListener('pointerup', up, true);
  win.addEventListener('pointercancel', up, true);
  win.addEventListener('lostpointercapture', lost, true);
  return () => {
    win.removeEventListener('pointerdown', down, true);
    win.removeEventListener('pointermove', move, true);
    win.removeEventListener('pointerup', up, true);
    win.removeEventListener('pointercancel', up, true);
    win.removeEventListener('lostpointercapture', lost, true);
  };
}
