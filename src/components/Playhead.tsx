import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { useStore } from '@/store';
import { audioEngine } from '@/lib/audioEngine';
import { frameClock, useFrame } from '@/lib/frameClock';

/** Largura da área que pega o cursor com o mouse: estreita, para não tapar as bordas dos clipes. */
const GRAB_PX = 7;

export default function Playhead({ songId, onGrab }: { songId: string; onGrab?: (e: ReactPointerEvent<HTMLElement>) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const shown = useRef('');

  // Relógio de quadro único (src/lib/frameClock.ts): anda a cada quadro com a música tocando e,
  // parado, acorda só quando o transporte muda (Stop, cursor arrastado ou levado pelo atalho).
  // Antes o cursor tinha um requestAnimationFrame próprio que rodava todo quadro, até parado. Com a
  // timeline escondida pelo Modo Show ele nem assina; ao voltar, o primeiro quadro já o põe no lugar.
  useFrame(() => {
    const st = useStore.getState();
    const live = st.transport.isPlaying && st.transport.currentSongId === songId && audioEngine.isRunning() && !audioEngine.isUserSeeking();
    const t = live ? audioEngine.getHeardTime() : st.transport.currentTime;
    // Posição em segundos vezes o zoom da variável CSS do conteúdo (--vs-zoom): no zoom o cursor
    // já sai no lugar certo no mesmo quadro (também no zoom ao vivo, que muda só a variável),
    // sem esperar o próximo quadro nem reiniciar o laço.
    const next = `translateX(calc(var(--vs-zoom) * ${Math.max(0, t)}px))`;
    if (!ref.current || next === shown.current) return;
    shown.current = next;
    ref.current.style.transform = next;
  });
  // outra música na timeline: o cursor vai para o lugar dela já no primeiro quadro
  useEffect(() => { shown.current = ''; frameClock().wake(); }, [songId]);

  const under = (e: { clientX: number; clientY: number }) =>
    document.elementsFromPoint(e.clientX, e.clientY).find((el) => !ref.current?.contains(el)) ?? null;
  const keys = (e: ReactMouseEvent<HTMLElement>) => ({
    bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY,
    altKey: e.altKey, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
  });

  // Botão direito e clique duplo em cima do cursor são de quem está por baixo (o clipe, a régua das falas).
  const passMenu = (e: ReactMouseEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    under(e)?.dispatchEvent(new MouseEvent('contextmenu', keys(e)));
  };
  const passDouble = (e: ReactMouseEvent<HTMLElement>) => {
    e.stopPropagation();
    under(e)?.dispatchEvent(new MouseEvent('dblclick', keys(e)));
  };
  // Na régua das falas do Maestro e nas alças de corte e fade, o gesto é delas: o cursor não toma a frente.
  const grabLine = (e: ReactPointerEvent<HTMLElement>) => {
    const el = under(e);
    if (e.button === 0 && el?.closest('[data-narration-lane], [class*="cursor-ew-resize"], button, input')) {
      e.preventDefault();
      e.stopPropagation();
      el.dispatchEvent(new PointerEvent('pointerdown', { ...keys(e), pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary, button: 0, buttons: 1 }));
      return;
    }
    onGrab?.(e);
  };
  // Arquivo arrastado por cima: a trilha de baixo é que recebe.
  const letFilesThrough = () => {
    ref.current?.querySelectorAll<HTMLElement>('[data-grab]').forEach((el) => { el.style.pointerEvents = 'none'; });
    window.setTimeout(() => ref.current?.querySelectorAll<HTMLElement>('[data-grab]').forEach((el) => { el.style.pointerEvents = ''; }), 2000);
  };

  return (
    <div
      ref={ref}
      data-playhead
      className="absolute top-0 bottom-0 left-0 w-px bg-logic-lcd-amber pointer-events-none z-30 will-change-transform"
    >
      <div className="w-2.5 h-3 bg-logic-lcd-amber -ml-[4px] rounded-b-sm" />
      {onGrab && (
        <>
          <div
            className="absolute top-0 bottom-0 pointer-events-auto cursor-ew-resize"
            style={{ width: GRAB_PX, left: -(GRAB_PX - 1) / 2 }}
            data-grab
            onPointerDown={grabLine}
            onDoubleClick={passDouble}
            onContextMenu={passMenu}
            onDragEnter={letFilesThrough}
          />
          <div
            className="absolute top-0 -left-[8px] w-[17px] h-4 pointer-events-auto cursor-ew-resize"
            title="Arraste para levar o cursor. Alt: sem encaixar na grade."
            data-grab
            onPointerDown={onGrab}
            onDoubleClick={passDouble}
            onContextMenu={passMenu}
            onDragEnter={letFilesThrough}
          />
        </>
      )}
    </div>
  );
}
