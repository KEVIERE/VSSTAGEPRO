import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePanelActive } from '@/lib/panelScope';

/**
 * Janela, menu ou aviso que vai direto no <body> (fora da faixa que rola, ver cada uso). Fica no
 * <body>, então esconder o painel de onde ela saiu não esconde ela: na parte da tela escondida
 * pelo Modo Show (src/lib/panelScope.ts) ela sai da tela junto com o painel, e volta com ele.
 * Fora de uma parte escondível, é o createPortal de sempre.
 */
export default function PanelPortal({ children }: { children: ReactNode }) {
  const active = usePanelActive();
  return active ? createPortal(children, document.body) : null;
}
