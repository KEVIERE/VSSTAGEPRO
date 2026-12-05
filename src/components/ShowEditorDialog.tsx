import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Check, GripVertical, ListMusic, Music2, Plus, Search, X } from 'lucide-react';
import { useStore } from '@/store';
import { projectPlaylist, syncedShows } from '@/lib/shows';
import { formatClock } from '@/lib/prompterView';
import { playedDuration } from '@/lib/medley';
import { escapeAction, filterSongs, matchedPart, searchEnter, songListMeta, type SongListMeta } from '@/lib/songMeta';
import { comboLabel, detectPlatform, isTextTarget } from '@/lib/shortcuts/combo';
import {
  altArrowStep, autoScrollStep, dragOver, dropSpotAt, escapeCancelsDrag, finishDrop, freshRowKeys, isGhostClick, orderLabel,
  rowDragView, sequenceRowKeys, stepMove, type DropHalf, type SeqDrag,
} from '@/lib/sequenceDrag';

/** Tipo do dado do arraste da sequência: só a lista aceita (a busca e o nome do show não viram texto). */
const SEQ_DRAG_TYPE = 'application/x-vs-show-sequence';
const PLATFORM = detectPlatform();
const MOVE_KEYS = `${comboLabel('Alt+ArrowUp', PLATFORM)} ${comboLabel('Alt+ArrowDown', PLATFORM)}`;

interface Props {
  showId: string | null;
  onClose: () => void;
}

/**
 * O que as linhas chamam. Funções estáveis (a mesma referência a janela toda): as linhas com memo
 * não redesenham por causa delas. Por dentro chamam a versão do último desenho.
 */
interface RowActions {
  /** Põe ou tira a música da sequência (coluna da esquerda); a digitação volta para a busca. */
  toggle: (id: string) => void;
  /** Subir/Descer e Alt+↑/↓: uma posição; o foco acompanha a linha. */
  move: (index: number, delta: -1 | 1, control: 'row' | 'up' | 'down') => void;
  /** Tira a música desta posição; a digitação volta para a busca. */
  removeAt: (index: number) => void;
}

/** Começo e fim do arraste de uma linha da sequência (o mesmo objeto a janela toda). */
interface SeqDnd {
  start: (e: React.DragEvent<HTMLLIElement>, index: number) => void;
  end: () => void;
}

/**
 * Cabeçalho das colunas acima de uma lista que rola: a margem da lista (8 px) mais a barra de
 * rolagem fina (6 px, logic-scroll), que fica sempre reservada ([scrollbar-gutter:stable]). Assim
 * Tom, BPM e Duração ficam alinhados com as linhas em todas as versões (no Windows e no Mac com
 * barras sempre visíveis a barra ocupa espaço; antes ela empurrava as colunas para a esquerda).
 */
const COLUMN_HEAD = 'ml-2 mr-[14px]';
/** Lista que rola: barra fina escura da mesa e espaço da barra sempre reservado. */
const SCROLL_LIST = 'logic-scroll [scrollbar-gutter:stable] flex-1 min-h-0 overflow-y-auto';

/** Dica do cabeçalho: escolher na esquerda e mudar a ordem arrastando na sequência, à direita. */
const HINT = 'Clique nas músicas na ordem em que vão tocar. À direita, arraste para cima ou para baixo para mudar a ordem.';

export default function ShowEditorDialog({ showId, onClose }: Props) {
  const songs = useStore((s) => s.songs);
  const songKeys = useStore((s) => s.songKeys);
  const createShow = useStore((s) => s.createShow);
  const updateShow = useStore((s) => s.updateShow);
  const activateShow = useStore((s) => s.activateShow);
  const [sequence, setSequence] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const queryRef = useRef(query);
  queryRef.current = query;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Arraste na sequência. A linha na mão é a POSIÇÃO dela (a mesma música pode estar duas vezes).
  // O ref acompanha o estado para os eventos do arraste, que chegam dezenas de vezes por segundo.
  const [drag, setDrag] = useState<SeqDrag | null>(null);
  const dragRef = useRef<SeqDrag | null>(null);
  /** Quando o último arraste terminou (performance.now): o clique fantasma do soltar é ignorado. */
  const dragEndedAt = useRef(0);
  const listRef = useRef<HTMLOListElement>(null);
  /** Rolagem automática: ponteiro na lista (y da tela) e o quadro pedido. */
  const autoScroll = useRef({ raf: 0, y: 0, inside: false });
  /** Depois de Subir/Descer ou Alt+↑/↓, o foco volta para a linha que andou. */
  const focusAfterMove = useRef<{ index: number; control: 'row' | 'up' | 'down' } | null>(null);

  const dnd = useMemo(() => {
    const set = (next: SeqDrag | null) => {
      if (dragRef.current === next) return;
      dragRef.current = next;
      setDrag(next);
    };
    /** Alto e baixo de cada linha da sequência, na ordem dela. */
    const rows = () => {
      const ol = listRef.current;
      if (!ol) return [];
      return Array.from(ol.querySelectorAll<HTMLElement>('[data-seq-index]'), (el) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      });
    };
    const markAt = (y: number) => {
      const cur = dragRef.current;
      if (cur) set(dragOver(cur, dropSpotAt(rows(), y)));
    };
    const stopScroll = () => {
      const a = autoScroll.current;
      a.inside = false;
      if (a.raf) cancelAnimationFrame(a.raf);
      a.raf = 0;
    };
    // perto da borda de cima/baixo a lista rola sozinha; as linhas andam sob o ponteiro e a marca acompanha
    const tick = () => {
      const a = autoScroll.current;
      a.raf = 0;
      const ol = listRef.current;
      if (!ol || !dragRef.current || !a.inside) return;
      const r = ol.getBoundingClientRect();
      const step = autoScrollStep(a.y, r.top, r.bottom);
      if (step) {
        const before = ol.scrollTop;
        ol.scrollTop = before + step;
        if (ol.scrollTop !== before) markAt(a.y);
      }
      a.raf = requestAnimationFrame(tick);
    };
    /** Fim do arraste (soltou, cancelou com Esc ou soltou fora): nada muda além do que o soltar fez. */
    const end = () => {
      stopScroll();
      if (dragRef.current === null) return;
      dragEndedAt.current = performance.now();
      set(null);
    };
    return {
      end,
      start(e: React.DragEvent<HTMLLIElement>, index: number) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(SEQ_DRAG_TYPE, String(index));
        const d: SeqDrag = { from: index, over: null };
        dragRef.current = d;
        // a marca da linha na mão entra no quadro seguinte: a imagem do arraste sai com a linha normal
        requestAnimationFrame(() => { if (dragRef.current === d) setDrag(d); });
      },
      over(e: React.DragEvent<HTMLOListElement>) {
        // arquivo ou outra coisa arrastada: a lista não aceita
        if (!dragRef.current) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const a = autoScroll.current;
        a.y = e.clientY;
        a.inside = true;
        if (!a.raf) a.raf = requestAnimationFrame(tick);
        markAt(e.clientY);
      },
      leave(e: React.DragEvent<HTMLOListElement>) {
        if (!dragRef.current) return;
        const r = listRef.current?.getBoundingClientRect();
        // passou de uma linha para outra dentro da lista: continua
        if (r && e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom) return;
        stopScroll();
        set(dragOver(dragRef.current, null));
      },
      drop(e: React.DragEvent<HTMLOListElement>) {
        const cur = dragRef.current;
        if (!cur) return;
        e.preventDefault();
        // o lugar exato do soltar (o último dragover pode ter ficado uns pixels para trás)
        const final = dragOver(cur, dropSpotAt(rows(), e.clientY));
        if (final?.over) {
          setNotice(null);
          setSequence((seq) => finishDrop(seq, final));
        }
        end();
      },
    };
  }, []);

  const editing = showId !== null;

  useEffect(() => {
    const st = useStore.getState();
    const show = showId ? syncedShows(st).find((sh) => sh.id === showId) : null;
    setSequence(show ? show.playlist.map((p) => p.songId) : []);
    setName(show ? show.name : `Show ${st.shows.length + 1}`);
  }, [showId]);

  // o cursor entra na busca ao abrir, mesmo se o menu que abriu a janela devolver o foco depois
  useEffect(() => {
    const id = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);

  // Janela aberta: as teclas ficam nela. Os atalhos do programa ouvem no window (fase de bolha) e
  // rodariam por trás da janela: Espaço tocaria a música, Backspace apagaria os clipes selecionados,
  // Esc pararia a música. Este ouvinte no document vem depois dos da janela (React) e antes dele.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      const inSearch = e.target === searchRef.current;
      const inText = isTextTarget(e.target as HTMLElement | null);
      // Esc com uma música na mão: cancela o arraste sem mudar nada (não limpa a busca nem fecha)
      if (e.key === 'Escape' && escapeCancelsDrag(dragRef.current !== null, performance.now(), dragEndedAt.current)) {
        e.preventDefault();
        dnd.end();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        // segurar o Esc não pode limpar a busca e logo depois fechar a janela
        if (e.repeat) return;
        if (escapeAction(queryRef.current, inSearch || !inText) === 'limpar') {
          setQuery('');
          setNotice(null);
          searchRef.current?.focus({ preventScroll: true });
          return;
        }
        onCloseRef.current();
        return;
      }
      // letra ou número com o foco num botão da janela: vai para a busca
      if (!inText && e.key.length === 1 && e.key !== ' ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        searchRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Rede de segurança do arraste: se o fim dele não chegar (linha que saiu da tela no meio), o
  // primeiro movimento do mouse sem botão apertado encerra. Fechar a janela para a rolagem.
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: MouseEvent) => { if (e.buttons === 0) dnd.end(); };
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('dragend', dnd.end, true);
    return () => {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('dragend', dnd.end, true);
    };
  }, [dragging, dnd]);
  useEffect(() => () => dnd.end(), [dnd]);

  // a linha que andou pelo teclado continua com o foco (mover a linha na página tira o foco dela)
  useLayoutEffect(() => {
    const f = focusAfterMove.current;
    if (!f) return;
    focusAfterMove.current = null;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-seq-index="${f.index}"]`);
    if (!row) return;
    const btn = f.control === 'row' ? null : row.querySelector<HTMLElement>(`[data-seq-control="${f.control}"]:not(:disabled)`);
    (btn ?? row).focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }, [sequence]);

  const library = useMemo(() => {
    const order = projectPlaylist(useStore.getState()).map((p) => p.songId);
    const rank = new Map(order.map((id, i) => [id, i]));
    return [...songs].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
  }, [songs]);

  const results = useMemo(() => filterSongs(library, query), [library, query]);
  const searching = query.trim().length > 0;

  const byId = useMemo(() => new Map(songs.map((s) => [s.id, s])), [songs]);
  const metaById = useMemo(() => new Map(songs.map((s) => [s.id, songListMeta(s, songKeys)])), [songs, songKeys]);
  const secondsById = useMemo(() => new Map(songs.map((s) => [s.id, playedDuration(s, s.duration)])), [songs]);
  const total = useMemo(() => sequence.reduce((sum, id) => sum + (secondsById.get(id) ?? 0), 0), [sequence, secondsById]);
  /** Primeira posição de cada música na sequência (o número no círculo da coluna da esquerda). */
  const firstPos = useMemo(() => {
    const m = new Map<string, number>();
    sequence.forEach((id, i) => { if (!m.has(id)) m.set(id, i); });
    return m;
  }, [sequence]);
  /** Trecho da música que bateu com a busca (só buscando); calculado só quando a busca muda. */
  const partById = useMemo(
    () => (searching ? new Map(results.map((s) => [s.id, matchedPart(s, query)])) : null),
    [searching, results, query],
  );

  /** Mexer na sequência apaga o aviso antigo do cabeçalho. */
  const editSequence = (fn: (seq: string[]) => string[]) => {
    setNotice(null);
    setSequence(fn);
  };

  const toggle = (id: string) =>
    editSequence((seq) => seq.includes(id) ? seq.filter((x) => x !== id) : [...seq, id]);

  /** Subir/Descer e Alt+↑/↓: uma posição; o foco acompanha a linha. */
  const move = (index: number, delta: -1 | 1, control: 'row' | 'up' | 'down') => {
    const to = index + delta;
    if (to < 0 || to >= sequence.length) return;
    focusAfterMove.current = { index: to, control };
    editSequence((seq) => stepMove(seq, index, delta));
  };

  /** Tira a música desta posição (com a mesma música duas vezes, só esta sai). */
  const removeAt = (index: number) => editSequence((seq) => seq.filter((_, k) => k !== index));

  /** Depois de clicar numa música, a digitação continua na busca. */
  const backToSearch = () => searchRef.current?.focus({ preventScroll: true });

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (e.repeat) return;
    // com um resultado só, o Enter põe a música no fim da sequência; nunca tira
    const pick = searchEnter(query, results, sequence);
    if (!pick) return;
    if (pick.added) editSequence((seq) => (seq.includes(pick.id) ? seq : [...seq, pick.id]));
    else setNotice(`"${byId.get(pick.id)?.name ?? 'A música'}" já está na sequência.`);
    // a próxima digitação troca a busca em vez de somar a ela
    e.currentTarget.select();
  };

  const canSave = sequence.length > 0 && name.trim().length > 0;
  const rowKeys = useMemo(() => sequenceRowKeys(sequence), [sequence]);
  // fadeIn só na linha que acabou de entrar: mover não anima (nem pisca) ninguém
  const shownKeys = useRef<ReadonlySet<string>>(new Set());
  const fresh = freshRowKeys(shownKeys.current, rowKeys);
  useLayoutEffect(() => { shownKeys.current = new Set(rowKeys); }, [rowKeys]);

  // As linhas recebem sempre as mesmas funções; elas chamam a versão deste desenho.
  const latest = useRef<RowActions | null>(null);
  latest.current = {
    toggle: (id) => { toggle(id); backToSearch(); },
    move,
    removeAt: (index) => { removeAt(index); backToSearch(); },
  };
  const actions = useMemo<RowActions>(() => ({
    toggle: (id) => latest.current?.toggle(id),
    move: (index, delta, control) => latest.current?.move(index, delta, control),
    removeAt: (index) => latest.current?.removeAt(index),
  }), []);

  /** Clique que chega logo depois de soltar um arraste: é do soltar, não escolhe, não move e não tira música. */
  const swallowGhostClick = (e: React.MouseEvent) => {
    if (dragRef.current || isGhostClick(performance.now(), dragEndedAt.current)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const save = () => {
    if (!canSave) return;
    if (editing) {
      updateShow(showId, { name, songIds: sequence });
    } else {
      activateShow(createShow(name, sequence));
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[220] flex items-center justify-center bg-black/60 animate-[fadeIn_150ms_ease-out]">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={editing ? 'Editar Show' : 'Criar Show'}
        className="console-face w-[880px] max-w-[94vw] h-[600px] max-h-[90vh] flex flex-col rounded-lg border border-black shadow-2xl overflow-hidden"
        onClickCapture={swallowGhostClick}
      >
        <div className="flex items-center gap-3 px-4 py-3 border-b border-black/60 shrink-0">
          <span className="console-well w-8 h-8 shrink-0 flex items-center justify-center text-logic-lcd-amber">
            <ListMusic size={16} />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="font-stage text-[15px] font-semibold tracking-wide text-logic-text leading-tight">{editing ? 'Editar Show' : 'Criar Show'}</h2>
            <p
              className={`mt-1 text-[11px] truncate ${notice ? 'text-logic-lcd-amber' : 'text-logic-text-muted'}`}
              title={notice ?? undefined}
              role={notice ? 'status' : undefined}
            >
              {notice ?? HINT}
            </p>
          </div>
          <button
            type="button"
            className="console-key w-6 h-6 shrink-0 flex items-center justify-center"
            onClick={onClose}
            title="Fechar (Esc)"
            aria-label="Fechar"
          >
            <X size={13} />
          </button>
        </div>

        <div className="flex-1 min-h-0 grid grid-cols-2 divide-x divide-black/60">
          <div className="flex flex-col min-h-0">
            <div className="px-4 pt-2.5 pb-1.5 flex items-center justify-between">
              <span className="console-legend uppercase">Músicas do projeto</span>
              <span className="font-stage text-[12px] tabular-nums text-logic-text-muted">
                {searching ? `${results.length} de ${library.length}` : library.length}
              </span>
            </div>
            <div className="console-well flex items-center gap-1.5 mx-2 mb-1.5 px-2.5 h-8 shrink-0 !rounded-[4px] ring-1 ring-transparent focus-within:ring-logic-accent transition-shadow">
              <Search size={12} className="text-logic-text-muted shrink-0" />
              <input
                ref={searchRef}
                autoFocus
                type="text"
                value={query}
                onChange={(e) => { setQuery(e.target.value); setNotice(null); }}
                onKeyDown={onSearchKey}
                placeholder="Pesquisar música"
                aria-label="Pesquisar música"
                className="flex-1 min-w-0 bg-transparent text-xs text-logic-text placeholder:text-logic-text-muted outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => { setQuery(''); setNotice(null); backToSearch(); }}
                  className="text-logic-text-muted hover:text-white p-0.5 rounded"
                  title="Limpar a busca (Esc)"
                  aria-label="Limpar a busca"
                >
                  <X size={12} />
                </button>
              )}
            </div>
            {results.length > 0 && (
              <div className={`flex items-center gap-2.5 ${COLUMN_HEAD} px-2 pb-1`}>
                <span className="w-5 shrink-0" />
                <span className="flex-1 min-w-0 console-legend !text-[10px] uppercase">Música</span>
                <MetaHeader />
              </div>
            )}
            <div className={`${SCROLL_LIST} px-2 pb-2`}>
              {library.length === 0 && (
                <p className="px-2 py-6 text-center text-xs text-logic-text-muted">Importe músicas para montar um show.</p>
              )}
              {library.length > 0 && results.length === 0 && (
                <p className="px-2 py-6 text-center text-xs text-logic-text-muted">Nenhuma música encontrada.</p>
              )}
              {results.map((song) => (
                <LibraryRow
                  key={song.id}
                  id={song.id}
                  name={song.name}
                  pos={firstPos.get(song.id) ?? -1}
                  part={partById?.get(song.id) ?? null}
                  meta={metaById.get(song.id)}
                  seconds={secondsById.get(song.id) ?? 0}
                  actions={actions}
                />
              ))}
            </div>
          </div>

          <div className="flex flex-col min-h-0">
            <div className="px-4 pt-2.5 pb-1.5 flex items-center justify-between">
              <span className="console-legend uppercase">Sequência · {sequence.length}</span>
              <span className="font-stage text-[12px] tabular-nums text-logic-text-muted">{formatClock(total)}</span>
            </div>
            {sequence.length > 0 && (
              <div className={`flex items-center gap-2.5 ${COLUMN_HEAD} px-2 pb-1`}>
                <span className="w-3 shrink-0 -mr-1.5" />
                <span className="w-5 shrink-0" />
                <span className="flex-1 min-w-0 console-legend !text-[10px] uppercase">Música</span>
                <MetaHeader />
                <span className="w-16 shrink-0" />
              </div>
            )}
            {/* pt-1: a marca de soltar antes da 01 (com a bolinha, 4 px acima da linha) aparece inteira */}
            <ol
              ref={listRef}
              aria-label="Sequência do show"
              className={`${SCROLL_LIST} px-2 pt-1 pb-2`}
              onDragOver={dnd.over}
              onDragLeave={dnd.leave}
              onDrop={dnd.drop}
            >
              {sequence.length === 0 && (
                <li className="h-full flex flex-col items-center justify-center gap-2 text-xs text-logic-text-muted">
                  <Music2 size={20} className="opacity-50" />
                  Nenhuma música escolhida ainda.
                </li>
              )}
              {sequence.map((id, i) => {
                const song = byId.get(id);
                const view = rowDragView(drag, i);
                return (
                  <SequenceRow
                    key={rowKeys[i]}
                    index={i}
                    name={song?.name ?? null}
                    meta={metaById.get(id)}
                    seconds={secondsById.get(id) ?? 0}
                    last={i === sequence.length - 1}
                    held={view.held}
                    mark={view.mark}
                    dragging={dragging}
                    fresh={fresh.has(rowKeys[i])}
                    actions={actions}
                    dnd={dnd}
                  />
                );
              })}
            </ol>
          </div>
        </div>

        <div className="flex items-center gap-3 px-4 py-3 border-t border-black/60 shrink-0">
          <label className="console-legend uppercase shrink-0" htmlFor="vs-show-name">Nome do show</label>
          <input
            id="vs-show-name"
            className="console-well flex-1 min-w-0 h-7 px-2.5 text-xs text-logic-text !rounded-[4px] outline-none ring-1 ring-transparent focus:ring-logic-accent transition-shadow"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.repeat) save(); }}
            maxLength={80}
          />
          <button type="button" className="console-key h-7 px-3 text-[11px]" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="console-key is-lit-amber h-7 px-3 text-[11px] flex items-center gap-1.5"
            onClick={save}
            disabled={!canSave}
          >
            <Check size={12} />
            {editing ? 'Salvar' : 'Criar'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Música da coluna da esquerda. Com memo: o arraste na sequência (a marca muda quase a cada quadro
 * na rolagem automática) não redesenha a biblioteca. `pos`: primeira posição na sequência (-1: fora).
 */
export const LibraryRow = memo(function LibraryRow({ id, name, pos, part, meta, seconds, actions }: {
  id: string;
  name: string;
  pos: number;
  part: string | null;
  meta: SongListMeta | undefined;
  seconds: number;
  actions: RowActions;
}) {
  const picked = pos >= 0;
  return (
    <div
      className={`flex items-center rounded text-xs transition-colors duration-100
        ${picked ? 'bg-logic-lcd-amber/10 text-logic-text' : 'text-logic-text-dim hover:bg-white/[0.04] hover:text-logic-text'}`}
    >
      <button
        type="button"
        onClick={() => actions.toggle(id)}
        className="flex-1 min-w-0 flex items-center gap-2.5 pl-2 pr-2 py-1.5 text-left"
      >
        <span className={`w-5 h-5 shrink-0 flex items-center justify-center rounded-full font-stage text-[11px] font-bold tabular-nums transition-all duration-150
          ${picked ? 'bg-logic-lcd-amber text-black scale-100' : 'border border-logic-border-light text-transparent scale-90'}`}>
          {picked ? orderLabel(pos) : <Plus size={10} />}
        </span>
        <span className="flex-1 min-w-0 truncate">
          {name}
          {part && <span className="text-logic-text-muted"> · {part}</span>}
        </span>
        <MetaCells meta={meta} seconds={seconds} />
      </button>
    </div>
  );
});

/**
 * Linha da sequência. A chave do arraste é a POSIÇÃO (`index`), nunca o id: a mesma música pode
 * estar duas vezes. Com memo: a marca de soltar andar de uma linha para outra redesenha só as duas
 * (rowDragView), não a lista inteira. `fresh`: acabou de entrar (só ela faz o fadeIn; mover não).
 */
export const SequenceRow = memo(function SequenceRow({
  index, name, meta, seconds, last, held, mark, dragging, fresh, actions, dnd,
}: {
  index: number;
  /** null: a música saiu do projeto. */
  name: string | null;
  meta: SongListMeta | undefined;
  seconds: number;
  last: boolean;
  held: boolean;
  mark: DropHalf | null;
  dragging: boolean;
  fresh: boolean;
  actions: RowActions;
  dnd: SeqDnd;
}) {
  return (
    <li
      data-seq-index={index}
      tabIndex={-1}
      draggable
      onDragStart={(e) => dnd.start(e, index)}
      onDragEnd={dnd.end}
      onKeyDown={(e) => {
        const step = altArrowStep(e);
        if (step === null) return;
        e.preventDefault();
        e.stopPropagation();
        actions.move(index, step, 'row');
      }}
      aria-grabbed={held || undefined}
      className={`group relative flex items-center gap-2.5 px-2 py-1.5 rounded text-xs outline-none cursor-grab active:cursor-grabbing
        focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-logic-lcd-amber/70
        ${fresh ? 'animate-[fadeIn_150ms_ease-out]' : ''}
        ${held ? 'bg-logic-lcd-amber/[0.08] ring-1 ring-inset ring-logic-lcd-amber/50 opacity-60' : dragging ? '' : 'hover:bg-white/[0.04]'}`}
    >
      {mark && <DropMark half={mark} />}
      <span
        className={`w-3 shrink-0 -mr-1.5 flex items-center justify-center transition-opacity
          ${held ? 'text-logic-lcd-amber opacity-100' : 'text-logic-text-muted opacity-0 group-hover:opacity-70 group-focus-within:opacity-70'}`}
        title={`Arraste para mudar a ordem (${MOVE_KEYS})`}
        aria-hidden
      >
        <GripVertical size={11} />
      </span>
      <span className={`w-5 shrink-0 text-right font-stage text-[12px] font-bold tabular-nums text-logic-lcd-amber ${held ? 'console-glow' : ''}`}>{orderLabel(index)}</span>
      <span className="flex-1 min-w-0 truncate text-logic-text">{name ?? 'Música removida'}</span>
      {name !== null && <MetaCells meta={meta} seconds={seconds} />}
      <span className={`w-16 shrink-0 flex items-center justify-end gap-0.5 transition-opacity ${dragging ? 'opacity-0' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}>
        <IconBtn label={`Subir (${comboLabel('Alt+ArrowUp', PLATFORM)})`} control="up" disabled={index === 0} onClick={() => actions.move(index, -1, 'up')}><ArrowUp size={11} /></IconBtn>
        <IconBtn label={`Descer (${comboLabel('Alt+ArrowDown', PLATFORM)})`} control="down" disabled={last} onClick={() => actions.move(index, 1, 'down')}><ArrowDown size={11} /></IconBtn>
        <IconBtn label="Tirar do show" onClick={() => actions.removeAt(index)}><X size={11} /></IconBtn>
      </span>
    </li>
  );
});

const CELL = 'shrink-0 text-right font-stage tabular-nums';

/** Títulos das colunas de tom, BPM e duração, alinhados com MetaCells. */
function MetaHeader() {
  const cell = `${CELL} console-legend !text-[10px] uppercase`;
  return (
    <span className="shrink-0 flex items-center gap-1.5" aria-hidden>
      <span className={`w-7 ${cell}`}>Tom</span>
      <span className={`w-7 ${cell}`}>BPM</span>
      <span className={`w-11 ${cell}`}>Duração</span>
    </span>
  );
}

/** Tom (âmbar, como no Modo Show), BPM e duração em colunas estreitas, na fonte dos mostradores. */
function MetaCells({ meta, seconds }: { meta: SongListMeta | undefined; seconds: number }) {
  return (
    <span className="shrink-0 flex items-center gap-1.5">
      <span className={`w-7 ${CELL} text-[12px] font-semibold text-logic-lcd-amber`} title="Tom">{meta?.key || '-'}</span>
      <span className={`w-7 ${CELL} text-[12px] text-logic-text-muted`} title="BPM">{meta?.bpm || '-'}</span>
      <span className={`w-11 ${CELL} text-[12px] text-logic-text-muted`} title="Duração">{formatClock(seconds)}</span>
    </span>
  );
}

/** Marca de soltar: linha âmbar acesa antes ou depois da linha (não empurra a lista). */
function DropMark({ half }: { half: 'before' | 'after' }) {
  return (
    <span
      aria-hidden
      className={`pointer-events-none absolute left-1 right-1 h-0.5 rounded-full bg-logic-lcd-amber text-logic-lcd-amber ${half === 'before' ? '-top-px' : '-bottom-px'}`}
      style={{ boxShadow: '0 0 6px currentColor' }}
    >
      <span className="absolute -left-1 -top-[3px] w-2 h-2 rounded-full border-2 border-logic-lcd-amber bg-black" />
    </span>
  );
}

function IconBtn({ label, onClick, disabled, control, children }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  /** Subir/Descer: o foco volta para este botão depois de a linha andar. */
  control?: 'up' | 'down';
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className="w-5 h-5 flex items-center justify-center rounded text-logic-text-dim hover:text-logic-text hover:bg-black/40 transition-colors disabled:opacity-30 disabled:pointer-events-none"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      data-seq-control={control}
    >
      {children}
    </button>
  );
}
