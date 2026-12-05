import { useCallback, useEffect, useReducer } from 'react';
import { onAudioLibraryCleared } from '@/lib/audioLibrary';

/**
 * Músicas abertas (expandidas) na playlist do Modo Show: partes do medley e pads de seção.
 *
 * Pedido do dono (05/12/2026): ao abrir o Modo Show todas as músicas vêm recolhidas e o usuário
 * decide o que expandir. Nada abre sozinho, nem a música que entra no ar; só o clique (a seta da
 * linha ou a tecla de todas no cabeçalho) abre ou recolhe, e a escolha vale enquanto o Modo Show
 * estiver aberto. Fechar e abrir de novo (⌘M ou interruptor) volta tudo recolhido. Abrir um
 * projeto (arquivo ou backup) ou criar um novo também: o projeto salvo no Modo Show chega
 * recolhido mesmo com o Modo Show já aberto e com as mesmas músicas. Fica só na memória: a lista
 * antiga de recolhidas no localStorage saiu.
 *
 * Guarda as ABERTAS (e não as recolhidas): música que entra na playlist com o Modo Show aberto já
 * nasce recolhida, sem conta nenhuma.
 */
export type OpenRows = ReadonlySet<string>;

export const NO_OPEN_ROWS: OpenRows = new Set<string>();

export interface RowsState {
  /** Modo Show aberto neste estado; quando muda, tudo volta a ficar recolhido */
  showOpen: boolean;
  open: OpenRows;
}

export type RowsAction =
  | { type: 'mode'; showOpen: boolean }
  /** projeto aberto ou novo: tudo recolhido, no mesmo modo */
  | { type: 'project' }
  | { type: 'toggle'; songId: string }
  | { type: 'setAll'; songIds: readonly string[]; open: boolean };

export function initialRows(showOpen: boolean): RowsState {
  return { showOpen, open: NO_OPEN_ROWS };
}

export function rowsReducer(state: RowsState, action: RowsAction): RowsState {
  switch (action.type) {
    case 'mode':
      // abrir ou fechar o Modo Show: todas recolhidas de novo
      if (action.showOpen === state.showOpen) return state;
      return initialRows(action.showOpen);
    case 'project':
      // o projeto salvo no Modo Show pode chegar com o Modo Show já aberto: o modo não muda, mas
      // as músicas (às vezes as mesmas, com os mesmos ids) chegam recolhidas
      return state.open.size === 0 ? state : initialRows(state.showOpen);
    case 'toggle': {
      const next = new Set(state.open);
      if (next.has(action.songId)) next.delete(action.songId);
      else next.add(action.songId);
      return { ...state, open: next };
    }
    case 'setAll': {
      const next = new Set(state.open);
      for (const id of action.songIds) {
        if (action.open) next.add(id);
        else next.delete(id);
      }
      return next.size === state.open.size ? state : { ...state, open: next };
    }
    default:
      return state;
  }
}

/** Todas as músicas que podem abrir estão recolhidas (a tecla de todas mostra "Expandir"). */
export function allRowsClosed(open: OpenRows, songIds: readonly string[]): boolean {
  return songIds.length > 0 && songIds.every((id) => !open.has(id));
}

const OLD_KEY = 'playlistCollapsed';

export function useCollapsedRows(showOpen: boolean) {
  const [state, dispatch] = useReducer(rowsReducer, showOpen, initialRows);

  // Troca de modo já neste desenho (e não num efeito depois): a playlist do Modo Show aparece
  // recolhida no primeiro quadro, sem piscar aberta. O React refaz o desenho antes de mostrar.
  let current = state;
  if (state.showOpen !== showOpen) {
    current = rowsReducer(state, { type: 'mode', showOpen });
    dispatch({ type: 'mode', showOpen });
  }

  // a lista de recolhidas da versão anterior não vale mais
  useEffect(() => {
    try { localStorage.removeItem(OLD_KEY); } catch { /* sem localStorage */ }
  }, []);

  // Projeto aberto (arquivo ou backup) ou novo: a store limpa a biblioteca de áudio logo antes de
  // trocar o projeto (loadProject e newProject) e avisa nessa hora. O recolhimento entra no mesmo
  // desenho do projeto novo, sem mostrar as linhas abertas do anterior.
  useEffect(() => onAudioLibraryCleared(() => dispatch({ type: 'project' })), []);

  const toggle = useCallback((songId: string) => dispatch({ type: 'toggle', songId }), []);
  const setAll = useCallback((songIds: readonly string[], open: boolean) => dispatch({ type: 'setAll', songIds, open }), []);

  return { expanded: current.open, toggle, setAll };
}
