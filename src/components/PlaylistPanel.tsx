import { memo, useState, useRef, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { useStore, BLOCK_COLORS } from '@/store';
import {
  ListMusic, Plus, Music2, Flag,
  FlagTriangleRight, Link, SlidersHorizontal, Loader2, AlertTriangle, FolderDown, Gauge, AudioWaveform,
  ChevronRight, ChevronsDownUp, ChevronsUpDown, CheckCircle2, Search, X, LayoutGrid,
} from 'lucide-react';
import { getPadsState, subscribePads, togglePadsPanel } from '@/lib/samplePads';
import { formatTime, toneLabel, bpmLabel } from '@/components/ShowRundown';
import { SongAdjuster } from '@/components/AdjustmentsTower';
import ImportVSDialog from '@/components/ImportVSDialog';
import { SectionKeys, SectionPads } from '@/components/SectionPads';
import { MedleySlices } from '@/components/MedleySlices';
import { isMedley, playedDuration } from '@/lib/medley';
import { allRowsClosed, useCollapsedRows } from '@/lib/useCollapsedRows';
import { groupDroppedEntries, importSongGroups, takeDroppedEntries } from '@/lib/importManager';
import { getLiveProgressPct } from '@/lib/playProgress';
import { useLiveFill } from '@/lib/frameClock';
import { stopPlayback } from '@/lib/transportControl';
import SegmentDisplay from '@/components/SegmentDisplay';
import type { Block, PlaylistEntry, Song } from '@/types';
import { useCommand } from '@/lib/shortcuts/runtime';

const isFileDrag = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
const NARROW_TOWER_W = 104;

type DropPos = { type: 'top' | 'song' | 'block' | 'blockInsert'; id: string | null; half: 'before' | 'after' };
/** Marca de soltar desta linha: linha azul (mover música) ou âmbar (mover bloco), em cima ou embaixo. */
type DropMark = 'song-before' | 'song-after' | 'insert-before' | 'insert-after' | null;

const hasDetails = (sg: Song | undefined) => !!sg && (isMedley(sg) || (sg.regions?.length ?? 0) > 0);

function DropLine({ active }: { active: boolean }) {
  return <div className={`h-0.5 -my-px transition-colors ${active ? 'bg-logic-accent' : 'bg-transparent'}`} />;
}

/**
 * Ações das linhas, sempre as mesmas funções (lêem o estado de agora por uma ref): assim a linha
 * em memo não redesenha só porque o painel redesenhou.
 */
interface RowActions {
  select: (songId: string) => void;
  rowDragStart: (e: React.DragEvent, index: number, songId: string) => void;
  rowDragOver: (e: React.DragEvent<HTMLDivElement>, index: number, songId: string) => void;
  /** soltar sobre uma linha ou cabeçalho: resolve pela posição marcada no arrasto */
  drop: (e: React.DragEvent) => void;
  dragEnd: () => void;
  startRename: (entry: PlaylistEntry) => void;
  songMenu: (e: React.MouseEvent, songId: string) => void;
  toggleRow: (songId: string) => void;
  setRenameValue: (v: string) => void;
  submitRename: () => void;
  cancelRename: (name: string) => void;
  blockDragStart: (e: React.DragEvent, blockId: string) => void;
  blockDragOver: (e: React.DragEvent, blockId: string) => void;
  selectBlock: (blockId: string) => void;
  startBlockRename: (block: Block) => void;
  blockMenu: (e: React.MouseEvent, blockId: string) => void;
  setBlockRenameValue: (v: string) => void;
  commitBlockRename: (blockId: string) => void;
  cancelBlockRename: () => void;
}

interface PlaylistRowProps {
  entry: PlaylistEntry;
  index: number;
  song: Song | undefined;
  /** "Entra em": soma do que toca antes desta música */
  start: number;
  isCurrent: boolean;
  isNext: boolean;
  isSelected: boolean;
  isPlayed: boolean;
  /** próxima com a música tocando: mostra a ampulheta */
  countdown: boolean;
  missing: boolean;
  collapsed: boolean;
  wide: boolean;
  wideCols: string;
  showBpmTower: boolean;
  showTunerTower: boolean;
  renaming: boolean;
  renameValue: string;
  dropMark: DropMark;
  /** cabeçalho do bloco antes desta música (só na primeira visível do bloco) */
  block: Block | null;
  blockDuration: number;
  blockRenaming: boolean;
  blockRenameValue: string;
  blockRing: boolean;
  actions: RowActions;
}

// Uma música da playlist (com o cabeçalho do bloco, quando é a primeira dele). Em memo: no Play, na
// troca da próxima ou da seleção, só as linhas que mudam de estado redesenham, não a lista inteira.
const PlaylistRow = memo(function PlaylistRow({
  entry, index, song, start, isCurrent, isNext, isSelected, isPlayed, countdown, missing, collapsed,
  wide, wideCols, showBpmTower, showTunerTower, renaming, renameValue, dropMark,
  block, blockDuration, blockRenaming, blockRenameValue, blockRing, actions,
}: PlaylistRowProps) {
  const canExpand = hasDetails(song);
  const expanded = canExpand && !collapsed;
  const audioStatus = missing ? (
    <span title="Arquivo de áudio não encontrado no computador." className="inline-flex flex-shrink-0 text-logic-lcd-red">
      <AlertTriangle size={wide ? 14 : 11} />
    </span>
  ) : null;

  return (
    <div>
      {block && (
        <div
          data-selectable="block"
          draggable
          onDragStart={(e) => actions.blockDragStart(e, block.id)}
          onDragOver={(e) => actions.blockDragOver(e, block.id)}
          onDrop={actions.drop}
          onDragEnd={actions.dragEnd}
          className={`cue-block relative flex items-center gap-1.5 border-b ${wide ? 'px-6 h-9 mt-2' : 'px-2 h-7'} border-black ${blockRing ? 'ring-1 ring-logic-accent' : ''}`}
          style={{ backgroundColor: block.color, borderLeft: `4px solid ${blockEdge(block.color)}` }}
          onClick={() => actions.selectBlock(block.id)}
          onDoubleClick={(e) => {
            e.stopPropagation();
            actions.startBlockRename(block);
          }}
          onContextMenu={(e) => actions.blockMenu(e, block.id)}
        >
          <div className={`flex-1 min-w-0 flex items-center gap-1.5 justify-center ${wide ? 'px-16' : ''}`}>
            <FlagTriangleRight size={10} className="flex-shrink-0" style={{ color: blockInk(block.color) }} />
            {blockRenaming ? (
              <input
                autoFocus
                value={blockRenameValue}
                onChange={(e) => actions.setBlockRenameValue(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onBlur={() => actions.commitBlockRename(block.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') actions.commitBlockRename(block.id);
                  else if (e.key === 'Escape') actions.cancelBlockRename();
                }}
                className="flex-1 min-w-0 bg-logic-bg-deep text-xs text-white px-1 py-0.5 rounded border border-logic-accent outline-none text-center"
              />
            ) : (
              <span className={`font-stage font-bold truncate ${wide ? 'text-[15px] uppercase tracking-[0.12em]' : 'text-[13px] tracking-wide'}`} style={{ color: blockInk(block.color) }}>
                {block.name}
              </span>
            )}
          </div>
          <span className={`font-stage font-semibold text-[12px] tabular-nums opacity-75 flex-shrink-0 ${wide ? 'absolute right-6 top-1/2 -translate-y-1/2 text-[13px]' : ''}`} style={{ color: blockInk(block.color) }}>
            {formatTime(blockDuration)}
          </span>
        </div>
      )}

      {/* Song row */}
      <div
        data-selectable="song"
        data-song-id={entry.songId}
        draggable
        onDragStart={(e) => actions.rowDragStart(e, index, entry.songId)}
        onDragOver={(e) => actions.rowDragOver(e, index, entry.songId)}
        onDrop={actions.drop}
        onDragEnd={actions.dragEnd}
        onClick={() => actions.select(entry.songId)}
        onDoubleClick={() => actions.startRename(entry)}
        onContextMenu={(e) => actions.songMenu(e, entry.songId)}
        className={`cue-row group flex flex-col border-b border-black/60 cursor-pointer transition-colors duration-75 relative
          ${isCurrent ? 'is-current' : isNext ? 'is-next' : isSelected ? 'is-selected' : ''}
          ${isPlayed && !isSelected ? 'opacity-45 hover:opacity-80' : ''}
          ${dropMark === 'song-before' ? 'border-t-2 border-t-logic-accent' : dropMark === 'song-after' ? 'border-b-2 border-b-logic-accent' : ''}
          ${dropMark === 'insert-before' ? 'border-t-2 border-t-logic-lcd-amber' : dropMark === 'insert-after' ? 'border-b-2 border-b-logic-lcd-amber' : ''}`}
      >
        {wide && !renaming ? (
          <div className="relative grid items-center gap-3 px-6 h-14 tabular-nums" style={{ gridTemplateColumns: wideCols }}>
            {/* LED da linha: verde tocando, âmbar próxima */}
            <span className={`console-led is-lg absolute left-[9px] top-1/2 -translate-y-1/2 ${isCurrent ? 'is-on-green' : isNext ? 'is-on-amber' : ''}`} />
            <span className="flex items-center gap-1">
              <SegmentDisplay
                text={String(index + 1).padStart(2, '0')}
                label={`Música ${index + 1}`}
                ghost={isCurrent || isNext}
                className={`h-[17px] ${isCurrent ? 'text-logic-lcd-green' : isNext ? 'text-logic-lcd-amber' : 'text-logic-text-muted'}`}
              />
              {canExpand && (
                <button
                  className="w-5 h-5 rounded flex items-center justify-center text-logic-text-muted hover:text-logic-text hover:bg-white/10 transition-colors"
                  onClick={(e) => { e.stopPropagation(); actions.toggleRow(entry.songId); }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  aria-expanded={expanded}
                  title={expanded ? 'Recolher' : 'Expandir'}
                >
                  <ChevronRight size={14} className={`transition-transform duration-200 ${expanded ? 'rotate-90' : ''}`} />
                </button>
              )}
            </span>
            <span className={`text-lg font-semibold truncate ${isCurrent ? 'text-logic-lcd-green console-glow' : isNext ? 'text-logic-lcd-amber console-glow' : isSelected ? 'text-white' : 'text-logic-text'}`}>
              {entry.name}
              {audioStatus && <span className="ml-2 align-middle">{audioStatus}</span>}
              {isCurrent && <span className="console-display console-glow ml-3 px-1.5 py-px align-middle font-stage text-[12px] font-semibold tracking-wide text-logic-lcd-green">No ar</span>}
              {isNext && <span className="console-display console-glow ml-3 px-1.5 py-px align-middle font-stage text-[12px] font-semibold tracking-wide text-logic-lcd-amber">Próxima</span>}
            </span>
            <span className="font-stage text-[14px] text-right text-logic-text-dim">{bpmLabel(song)}</span>
            <span className={`font-stage text-[14px] text-right ${song && song.tuner !== 0 ? 'text-logic-lcd-amber' : 'text-logic-text-dim'}`}>{song ? toneLabel(song.tuner) : '-'}</span>
            <span className="font-stage text-[15px] font-semibold text-right text-logic-text">{formatTime(playedDuration(song, entry.duration))}</span>
            <span className="font-stage text-[14px] text-right text-logic-text-muted">{formatTime(start)}</span>
            {showBpmTower && <div className="flex justify-center"><SongAdjuster songId={entry.songId} kind="bpm" value={song?.bpmAdjust ?? 0} /></div>}
            {showTunerTower && <div className="flex justify-center"><SongAdjuster songId={entry.songId} kind="tuner" value={song?.tuner ?? 0} /></div>}
          </div>
        ) : (
        <div className="flex items-center gap-2 px-2 h-10">
          <span className={`console-led flex-shrink-0 ${isCurrent ? 'is-on-green' : isNext ? 'is-on-amber' : ''}`} />
          <span className={`font-stage text-[12px] tabular-nums text-right flex-shrink-0 w-4 ${isSelected ? 'text-white' : 'text-logic-text-muted'}`}>{index + 1}</span>

          {renaming ? (
            <input
              autoFocus
              value={renameValue}
              onChange={(e) => actions.setRenameValue(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={actions.submitRename}
              onKeyDown={(e) => { if (e.key === 'Enter') actions.submitRename(); else if (e.key === 'Escape') { e.preventDefault(); actions.cancelRename(entry.name); } }}
              onClick={(e) => e.stopPropagation()}
              className="flex-1 bg-logic-bg-deep text-xs text-white px-1 py-0.5 rounded border border-logic-accent outline-none min-w-0"
            />
          ) : (
            <div className="flex-1 min-w-0 flex items-center">
              <span className={`text-sm font-bold truncate block text-left ${isCurrent ? 'text-logic-lcd-green console-glow' : isNext ? 'text-logic-lcd-amber console-glow' : isSelected ? 'text-white' : 'text-logic-text'}`}>
                {entry.name}
              </span>
              {audioStatus && <span className="ml-1">{audioStatus}</span>}
              {song && (
                <span className={`font-stage text-[12px] tabular-nums ml-auto flex-shrink-0 pl-1 ${isSelected ? 'text-white' : 'text-logic-text-muted'}`}>{formatTime(song.duration)}</span>
              )}
            </div>
          )}
          {showBpmTower && <div className="flex justify-center flex-shrink-0 border-l border-logic-border-dark/60 h-full items-center" style={{ width: NARROW_TOWER_W - 8 }}><SongAdjuster songId={entry.songId} kind="bpm" value={song?.bpmAdjust ?? 0} /></div>}
          {showTunerTower && <div className="flex justify-center flex-shrink-0 border-l border-logic-border-dark/60 h-full items-center" style={{ width: NARROW_TOWER_W - 8 }}><SongAdjuster songId={entry.songId} kind="tuner" value={song?.tuner ?? 0} /></div>}
        </div>
        )}

        {wide && expanded && isCurrent && song && <SectionPads song={song} />}
        {wide && expanded && song && isMedley(song) && (
          <MedleySlices song={song} songNumber={index + 1} showStart={start} isCurrent={isCurrent} cols={wideCols} showBpm={showBpmTower} showTuner={showTunerTower} />
        )}
        {wide && isCurrent && <CurrentProgressBar />}
        {wide && countdown && song && (
          <NextCountdownBar />
        )}
      </div>
    </div>
  );
});

function PlaylistPanel({ onOpenAiSeparator, maximized }: { onOpenAiSeparator?: () => void; maximized?: boolean } = {}) {
  const playlist = useStore((s) => s.playlist);
  const blocks = useStore((s) => s.blocks);
  const selectedSongId = useStore((s) => s.selectedSongId);
  const currentSongIdSel = useStore((s) => s.transport.currentSongId);
  const nextSongIdSel = useStore((s) => s.transport.nextSongId);
  const playFlow = useStore((s) => s.transport.playFlow);
  const isPlaying = useStore((s) => s.transport.isPlaying);
  const transport = { currentSongId: currentSongIdSel, nextSongId: nextSongIdSel, playFlow, isPlaying };
  const songs = useStore((s) => s.songs);
  // O App passa o modo que a tela mostra (ele segue a store em segundo plano): a playlist troca de
  // largura no mesmo quadro que o resto da tela. Sem o App, lê a store.
  const playlistMaximized = useStore((s) => maximized ?? s.playlistMaximized);
  // Modo Show abre com todas as músicas recolhidas; só o clique do usuário abre (nem a que entra no ar)
  const { expanded: expandedRows, toggle: toggleRow, setAll: setAllRows } = useCollapsedRows(playlistMaximized);
  const playlistVisible = useStore((s) => s.playlistVisible);
  const showBpmTower = useStore((s) => s.showBpmTower);
  const showTunerTower = useStore((s) => s.showTunerTower);

  const selectSong = useStore((s) => s.selectSong);
  const createBlock = useStore((s) => s.createBlock);
  const setNextSong = useStore((s) => s.setNextSong);
  const mixerVisible = useStore((s) => s.mixerVisible);
  const incompleteSongIds = useStore((s) => s.incompleteSongIds);
  const instantPrep = useStore((s) => s.instantPrep);
  const toggleMixer = useStore((s) => s.toggleMixer);
  const padsVisible = useSyncExternalStore(subscribePads, () => getPadsState().visible);
  const setBlockColor = useStore((s) => s.setBlockColor);
  const deleteBlock = useStore((s) => s.deleteBlock);

  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragBlockId, setDragBlockId] = useState<string | null>(null);
  const [dropPos, setDropPos] = useState<DropPos | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renamingBlockId, setRenamingBlockId] = useState<string | null>(null);
  const [renameBlockValue, setRenameBlockValue] = useState('');
  const [songMenu, setSongMenu] = useState<{ x: number; y: number; songId: string; confirmDelete?: boolean } | null>(null);
  const songMenuRef = useRef<HTMLDivElement>(null);
  const [blockMenu, setBlockMenu] = useState<{ x: number; y: number; blockId: string } | null>(null);
  const [colorPickerBlock, setColorPickerBlock] = useState<string | null>(null);
  const blockMenuRef = useRef<HTMLDivElement>(null);
  const colorPickerRef = useRef<HTMLDivElement>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [fileDragOver, setFileDragOver] = useState(false);
  const fileDragDepth = useRef(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  // atalho do usuário para Pesquisar música: faz o mesmo que a lupa (abre e já põe o cursor no campo)
  useCommand('playlist.search', () => {
    setSearchOpen((open) => { if (open) setSearchQuery(''); return !open; });
  });

  // O estado de agora para as ações das linhas (as funções delas não mudam entre os desenhos).
  const live = useRef({ dragIndex, dragBlockId, dropPos, playlist, blocks, renamingId, renameValue, renameBlockValue, toggleRow });
  live.current = { dragIndex, dragBlockId, dropPos, playlist, blocks, renamingId, renameValue, renameBlockValue, toggleRow };

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (blockMenuRef.current && !blockMenuRef.current.contains(e.target as Node)) setBlockMenu(null);
      if (songMenuRef.current && !songMenuRef.current.contains(e.target as Node)) setSongMenu(null);
      if (colorPickerRef.current && !colorPickerRef.current.contains(e.target as Node)) setColorPickerBlock(null);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  const fileDragHandlers = {
    onDragEnterCapture: (e: React.DragEvent) => {
      if (!isFileDrag(e)) return;
      fileDragDepth.current++;
      setFileDragOver(true);
    },
    onDragLeaveCapture: (e: React.DragEvent) => {
      if (!isFileDrag(e)) return;
      fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
      if (fileDragDepth.current === 0) setFileDragOver(false);
    },
    onDragOverCapture: (e: React.DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    // captura antes das linhas da lista, que tratam só o reordenar músicas
    onDropCapture: (e: React.DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      fileDragDepth.current = 0;
      setFileDragOver(false);
      const entries = takeDroppedEntries(e.dataTransfer);
      void groupDroppedEntries(entries).then(importSongGroups);
    },
  };

  const actions = useMemo(() => {
    const clearDrag = () => { setDropPos(null); setDragIndex(null); setDragBlockId(null); };
    // O dragover chega dezenas de vezes por segundo mesmo com o mouse parado: com a mesma posição,
    // devolve o mesmo objeto e o painel não redesenha.
    const markDrop = (type: DropPos['type'], id: string | null, half: DropPos['half']) => {
      setDropPos((p) => (p && p.type === type && p.id === id && p.half === half ? p : { type, id, half }));
    };
    // resolve a ação de soltar a partir da posição marcada durante o drag
    const resolveDrop = () => {
      const { dropPos, dragIndex, dragBlockId, playlist, blocks } = live.current;
      if (!dropPos) return;
      if (dragIndex !== null) {
        const dragEntry = playlist[dragIndex];
        const without = playlist.filter((_, i) => i !== dragIndex);
        let insertIdx: number;

        if (dropPos.type === 'top') {
          insertIdx = 0;
        } else if (dropPos.type === 'song') {
          const tIdx = playlist.findIndex((p) => p.songId === dropPos.id);
          if (tIdx === -1) { clearDrag(); return; }
          const origPos = dropPos.half === 'before' ? tIdx : tIdx + 1;
          insertIdx = origPos > dragIndex ? origPos - 1 : origPos;
        } else if (dropPos.type === 'block') {
          // soltou sobre o cabeçalho de um bloco: vira a 1ª música do bloco
          const block = blocks.find((b) => b.id === dropPos.id);
          if (block) {
            const firstInBlock = playlist.find((p) => p.blockId === block.id);
            useStore.getState().moveSongTo(dragEntry.songId, firstInBlock?.songId ?? null, block.id);
          }
          clearDrag();
          return;
        } else {
          clearDrag();
          return;
        }

        if (insertIdx < 0) insertIdx = 0;
        if (insertIdx > without.length) insertIdx = without.length;
        const beforeSongId = without[insertIdx]?.songId ?? null;
        if (beforeSongId !== dragEntry.songId) {
          // a música herda o bloco da música que fica logo acima dela
          const prev = insertIdx > 0 ? without[insertIdx - 1] : null;
          useStore.getState().moveSongTo(dragEntry.songId, beforeSongId, prev?.blockId ?? null);
        }
      } else if (dragBlockId) {
        let beforeSongId: string | null = null;
        if (dropPos.type === 'top') {
          beforeSongId = playlist[0]?.songId ?? null;
        } else if (dropPos.type === 'blockInsert' || dropPos.type === 'song') {
          const tIdx = playlist.findIndex((p) => p.songId === dropPos.id);
          if (tIdx === -1) { clearDrag(); return; }
          beforeSongId = dropPos.half === 'before' ? dropPos.id : (playlist[tIdx + 1]?.songId ?? null);
        } else if (dropPos.type === 'block') {
          // soltou sobre o cabeçalho de outro bloco: posiciona antes da 1ª música dele
          if (dragBlockId !== dropPos.id) {
            beforeSongId = playlist.find((p) => p.blockId === dropPos.id)?.songId ?? null;
          } else { clearDrag(); return; }
        }
        useStore.getState().moveBlockTo(dragBlockId, beforeSongId);
      }
      clearDrag();
    };
    const submitRename = () => {
      const { renamingId, renameValue } = live.current;
      if (renamingId && renameValue.trim()) {
        useStore.getState().renameSong(renamingId, renameValue.trim());
      }
      setRenamingId(null);
    };
    const commitBlockRename = (blockId: string) => {
      const n = live.current.renameBlockValue.trim();
      if (n) useStore.getState().renameBlock(blockId, n);
      setRenamingBlockId(null);
    };
    const halfOf = (e: React.DragEvent<HTMLElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      return e.clientY - rect.top < rect.height / 2 ? 'before' : 'after';
    };
    const row: RowActions = {
      select: (songId) => useStore.getState().selectSong(songId),
      rowDragStart: (e, index, songId) => {
        if (live.current.dragBlockId) { e.preventDefault(); return; }
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', songId);
        setDragIndex(index);
      },
      rowDragOver: (e, index, songId) => {
        const { dragIndex, dragBlockId } = live.current;
        if (dragIndex !== null) {
          if (dragIndex === index) return;
          e.preventDefault();
          markDrop('song', songId, halfOf(e));
        } else if (dragBlockId) {
          // arrastando um bloco: permite soltá-lo entre as músicas
          e.preventDefault();
          markDrop('blockInsert', songId, halfOf(e));
        }
      },
      drop: (e) => { e.preventDefault(); e.stopPropagation(); resolveDrop(); },
      dragEnd: clearDrag,
      startRename: (entry) => { setRenamingId(entry.songId); setRenameValue(entry.name); },
      songMenu: (e, songId) => {
        e.preventDefault();
        useStore.getState().selectSong(songId);
        setSongMenu({ x: e.clientX, y: e.clientY, songId });
      },
      toggleRow: (songId) => live.current.toggleRow(songId),
      setRenameValue,
      submitRename,
      cancelRename: (name) => { setRenameValue(name); setRenamingId(null); },
      blockDragStart: (e, blockId) => {
        e.stopPropagation();
        setDragBlockId(blockId);
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', blockId);
      },
      blockDragOver: (e, blockId) => {
        if (!live.current.dragBlockId) return;
        e.preventDefault();
        e.stopPropagation();
        markDrop('block', blockId, 'before');
      },
      selectBlock: (blockId) => useStore.getState().selectBlock(blockId),
      startBlockRename: (block) => { setRenamingBlockId(block.id); setRenameBlockValue(block.name); },
      blockMenu: (e, blockId) => {
        e.preventDefault();
        setBlockMenu({ x: e.clientX, y: e.clientY, blockId });
      },
      setBlockRenameValue: setRenameBlockValue,
      commitBlockRename,
      cancelBlockRename: () => setRenamingBlockId(null),
    };
    return { row, clearDrag, markDrop, resolveDrop };
  }, []);
  const { clearDrag, markDrop, resolveDrop } = actions;

  // Música por id e as somas de tempo, uma vez por mudança da lista (antes: um find por linha e
  // uma volta na lista inteira para cada bloco, a cada desenho do painel).
  const songById = useMemo(() => {
    const m = new Map<string, Song>();
    for (const sg of songs) if (!m.has(sg.id)) m.set(sg.id, sg);
    return m;
  }, [songs]);
  const timing = useMemo(() => {
    const starts: number[] = [];
    const blockDurations = new Map<string, number>();
    let total = 0;
    for (const p of playlist) {
      starts.push(total);
      const d = playedDuration(songById.get(p.songId), p.duration);
      total += d;
      if (p.blockId) blockDurations.set(p.blockId, (blockDurations.get(p.blockId) ?? 0) + d);
    }
    return { starts, blockDurations, total };
  }, [playlist, songById]);

  const currentSongId = transport.currentSongId;
  const nextSongId = transport.nextSongId;

  const togglePlaylistMaximized = useStore((s) => s.togglePlaylistMaximized);
  // Na troca de modo a largura vai de px para 100% de uma vez: animar refaria o layout da playlist
  // inteira a cada quadro por 200 ms. A animação fica só para quando a largura estreita muda.
  const prevMaximized = useRef(playlistMaximized);
  const modeJustChanged = prevMaximized.current !== playlistMaximized;
  useLayoutEffect(() => { prevMaximized.current = playlistMaximized; }, [playlistMaximized]);

  if (!playlistVisible && !playlistMaximized) return null;

  const { starts, blockDurations, total: totalShow } = timing;
  const currentIndex = currentSongId && transport.isPlaying ? playlist.findIndex((p) => p.songId === currentSongId) : -1;
  const wide = playlistMaximized;
  const wideCols = `48px minmax(0,1fr) 72px 80px 72px 72px${showBpmTower ? ' 112px' : ''}${showTunerTower ? ' 112px' : ''}`;
  const towerCount = (showBpmTower ? 1 : 0) + (showTunerTower ? 1 : 0);
  const narrowWidth = 360 + towerCount * NARROW_TOWER_W;
  const expandableIds = playlist.filter((p) => hasDetails(songById.get(p.songId))).map((p) => p.songId);
  const allCollapsed = allRowsClosed(expandedRows, expandableIds);
  // L e N das partes da música no ar valem com a linha dela recolhida (os pads só aparecem aberta)
  // e mesmo com a busca escondendo a linha
  const liveSong = wide && currentIndex >= 0 && currentSongId ? songById.get(currentSongId) : undefined;
  const liveKeysSong = liveSong && (liveSong.regions?.length ?? 0) > 0 ? liveSong : undefined;
  // teclas pequenas do cabeçalho: acendem quando a função está ligada
  const hdrKey = (lit = '') => `console-key w-6 h-6 flex items-center justify-center shrink-0 disabled:opacity-30 ${lit}`;

  const query = searchQuery.trim().toLowerCase();
  // Compara com a última música VISÍVEL (não a anterior na lista completa), senão uma busca que
  // esconde a 1ª música de um bloco deixaria o cabeçalho do bloco sem aparecer.
  let prevVisibleEntry: PlaylistEntry | null = null;
  const rows = playlist.map((entry, index) => {
    if (query && !entry.name.toLowerCase().includes(query)) return null;
    const block = entry.blockId ? blocks.find((b) => b.id === entry.blockId) ?? null : null;
    const showBlock = !!block && (!prevVisibleEntry || prevVisibleEntry.blockId !== block.id);
    prevVisibleEntry = entry;
    const isCurrent = entry.songId === currentSongId && transport.isPlaying;
    const isNext = entry.songId === nextSongId;
    const dropMark: DropMark = dropPos?.id === entry.songId
      ? dropPos.type === 'song' ? (dropPos.half === 'before' ? 'song-before' : 'song-after')
        : dropPos.type === 'blockInsert' ? (dropPos.half === 'before' ? 'insert-before' : 'insert-after') : null
      : null;
    return (
      <PlaylistRow
        key={entry.songId}
        entry={entry}
        index={index}
        song={songById.get(entry.songId)}
        start={starts[index]}
        isCurrent={isCurrent}
        isNext={isNext}
        isSelected={selectedSongId === entry.songId}
        isPlayed={currentIndex >= 0 && index < currentIndex}
        countdown={isNext && transport.isPlaying}
        missing={incompleteSongIds.includes(entry.songId)}
        collapsed={!expandedRows.has(entry.songId)}
        wide={wide}
        wideCols={wideCols}
        showBpmTower={showBpmTower}
        showTunerTower={showTunerTower}
        renaming={renamingId === entry.songId}
        renameValue={renamingId === entry.songId ? renameValue : ''}
        dropMark={dropMark}
        block={showBlock ? block : null}
        blockDuration={showBlock && block ? blockDurations.get(block.id) ?? 0 : 0}
        blockRenaming={showBlock && !!block && renamingBlockId === block.id}
        blockRenameValue={showBlock && !!block && renamingBlockId === block.id ? renameBlockValue : ''}
        blockRing={showBlock && !!block && dropPos?.type === 'block' && dropPos.id === block.id && dragIndex !== null}
        actions={actions.row}
      />
    );
  });

  return (
    <div
      {...fileDragHandlers}
      className={`relative flex flex-col h-full bg-logic-bg-panel border-r border-logic-border-dark ${modeJustChanged ? '' : 'transition-[width] duration-200'} ${playlistMaximized ? 'w-full' : 'flex-shrink-0'}`}
      style={playlistMaximized ? undefined : { width: narrowWidth }}
    >
      {liveKeysSong && <SectionKeys song={liveKeysSong} />}
      {fileDragOver && (
        <div className="pointer-events-none absolute inset-2 z-40 flex flex-col items-center justify-center gap-2 rounded border-2 border-dashed border-logic-accent bg-logic-bg-deep/90 text-logic-text">
          <FolderDown size={28} className="text-logic-accent animate-bounce" />
          <span className="text-sm font-medium">Solte para importar</span>
          <span className="text-2xs text-logic-text-dim px-4 text-center">Cada pasta vira uma música no repertório</span>
        </div>
      )}
      {/* Header */}
      <div className="console-rail flex items-center px-3 h-10 relative">
        <div className="flex items-center min-w-0">
          <ListMusic size={13} className="text-logic-text-dim mr-2 flex-shrink-0" />
          <span className="font-stage text-[14px] font-semibold tracking-wide text-logic-text whitespace-nowrap flex-shrink-0">Playlist do show</span>
        </div>
        <div className="flex items-center gap-1 ml-auto pl-2 flex-shrink-0">
          <button
            className={hdrKey(searchOpen ? 'is-lit-blue' : '')}
            onClick={() => {
              setSearchOpen(!searchOpen);
              if (searchOpen) setSearchQuery('');
            }}
            title={searchOpen ? 'Fechar busca' : 'Pesquisar música'}
          >
            <Search size={14} />
          </button>
          <button
            className={hdrKey()}
            onClick={() => { if (selectedSongId) createBlock(selectedSongId); }}
            disabled={!selectedSongId}
            title={selectedSongId ? 'Criar Bloco a partir da música selecionada' : 'Selecione uma música para criar um bloco'}
          >
            <Flag size={14} />
          </button>
          {playlistMaximized && expandableIds.length > 0 && (
            <button
              className={hdrKey()}
              onClick={() => setAllRows(expandableIds, allCollapsed)}
              title={allCollapsed ? 'Expandir todas as músicas' : 'Recolher todas as músicas'}
            >
              {allCollapsed ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}
            </button>
          )}
          {playlistMaximized && (
            <button
              className={hdrKey(mixerVisible && !padsVisible ? 'is-lit-blue' : '')}
              onClick={toggleMixer}
              title={mixerVisible && !padsVisible ? 'Fechar Mixer (M)' : 'Abrir Mixer (M)'}
              aria-pressed={mixerVisible && !padsVisible}
            >
              <SlidersHorizontal size={14} />
            </button>
          )}
          {playlistMaximized && (
            <button
              className={hdrKey(padsVisible ? 'is-lit-amber' : '')}
              onClick={togglePadsPanel}
              title={padsVisible ? 'Fechar os pads e voltar ao mixer (P)' : 'Abrir os pads no lugar do mixer (P)'}
              aria-pressed={padsVisible}
              aria-label="Pads"
            >
              <LayoutGrid size={14} />
            </button>
          )}
          <button
            className={hdrKey()}
            onClick={() => setImportOpen(true)}
            title="Importar VS"
          >
            <Plus size={14} />
          </button>
          <button
            className={hdrKey(nextSongId ? 'is-lit-amber' : '')}
            onClick={() => {
              if (transport.playFlow === 'uma-uma') return;
              setNextSong(selectedSongId && selectedSongId !== nextSongId ? selectedSongId : null);
            }}
            title={transport.playFlow === 'uma-uma' ? 'Fluxo Uma a Uma: sem próxima engatilhada' : selectedSongId === nextSongId ? 'Remover Próxima' : 'Definir Selecionada como Próxima'}
          >
            <Link size={14} />
          </button>
          {/* o Modo Show liga e desliga pelo interruptor da barra de cima e do painel do show */}
          <ImportVSDialog open={importOpen} onClose={() => setImportOpen(false)} onOpenAiSeparator={onOpenAiSeparator} />
        </div>
      </div>

      {searchOpen && (
        <div className="console-well flex items-center gap-1.5 mx-2 my-1.5 px-2.5 h-8 !rounded-[4px] animate-[fadeIn_150ms_ease-out]">
          <Search size={12} className="text-logic-text-muted shrink-0" />
          <input
            autoFocus
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filtrar músicas do repertório..."
            className="flex-1 bg-transparent text-xs text-logic-text placeholder:text-logic-text-muted outline-none"
          />
          {searchQuery && (
            <button onClick={() => setSearchQuery('')} className="text-logic-text-muted hover:text-white p-0.5 rounded">
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {instantPrep?.ready && (
        <div
          className="flex items-center gap-2 px-3 h-6 bg-logic-bg-deep border-b border-logic-border-dark text-2xs whitespace-nowrap overflow-hidden animate-[fadeIn_200ms_ease-out]"
          title={instantPrep.failed ? 'Essas músicas tocam normalmente, só levam um instante a mais para começar' : 'Todas as músicas começam na hora'}
        >
          <CheckCircle2 size={11} className="flex-shrink-0 text-logic-lcd-green" />
          <span className="flex-shrink-0 text-logic-lcd-green">Pronto para o show</span>
          {!!instantPrep.failed && (
            <span className="min-w-0 truncate text-logic-lcd-amber">
              {instantPrep.failed === 1 ? '1 música abre no Play' : `${instantPrep.failed} músicas abrem no Play`}
            </span>
          )}
        </div>
      )}

      {instantPrep && !instantPrep.ready && (
        <div
          className="relative flex items-center gap-2 px-3 h-6 bg-logic-bg-deep border-b border-logic-border-dark text-2xs text-logic-text-muted whitespace-nowrap overflow-hidden animate-[fadeIn_200ms_ease-out]"
          title="Deixando o começo de cada música pronto para o Play sair na hora"
        >
          <Loader2 size={10} className="animate-spin flex-shrink-0" />
          <span className="flex-shrink-0">Preparando o show</span>
          {instantPrep.name && <span className="min-w-0 truncate text-logic-text-dim">{instantPrep.name}</span>}
          <span className="ml-auto pl-2 flex-shrink-0 font-mono tabular-nums text-logic-text-dim">
            {instantPrep.done} de {instantPrep.total} prontas
          </span>
          <span
            className="absolute left-0 bottom-0 h-px bg-logic-lcd-green/60 transition-[width] duration-300"
            style={{ width: `${(instantPrep.done / Math.max(1, instantPrep.total)) * 100}%` }}
          />
        </div>
      )}

      {wide && playlist.length > 0 && (
        <div className="console-rail console-legend grid items-center gap-3 px-6 h-8" style={{ gridTemplateColumns: wideCols }}>
          <span>#</span><span>Música</span><span className="text-right">BPM</span><span className="text-right">Tom</span><span className="text-right">Duração</span><span className="text-right">Entra em</span>
          {showBpmTower && <span className="text-center text-logic-lcd-amber/80">Ajuste BPM</span>}
          {showTunerTower && <span className="text-center text-logic-lcd-amber/80">Tuner</span>}
        </div>
      )}

      {!wide && towerCount > 0 && playlist.length > 0 && (
        <div className="console-rail console-legend flex items-center gap-2 px-2 h-7">
          <span className="flex-1">Música</span>
          {showBpmTower && <span className="flex items-center justify-center gap-1 text-logic-lcd-amber/80" style={{ width: NARROW_TOWER_W - 8 }}><Gauge size={11} /> BPM</span>}
          {showTunerTower && <span className="flex items-center justify-center gap-1 text-logic-lcd-amber/80" style={{ width: NARROW_TOWER_W - 8 }}><AudioWaveform size={11} /> Tuner</span>}
        </div>
      )}

      {/* List */}
      <div
        className="flex-1 overflow-y-auto logic-scroll"
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            selectSong(null);
            useStore.getState().selectBlock(null);
          }
        }}
      >
        {playlist.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full text-logic-text-muted text-xs gap-2 px-4">
            <Music2 size={24} className="opacity-30" />
            <span className="text-center">Nenhuma música na playlist</span>
            <span className="text-2xs text-center opacity-60">Clique em + para importar VS ou arraste pastas para cá</span>
          </div>
        ) : (
          <div onDragOver={(e) => { if (dragIndex !== null || dragBlockId) e.preventDefault(); }}>

            {/* zona de soltar no topo: acima de qualquer bloco */}
            <div
              onDragOver={(e) => {
                if (dragIndex === null && !dragBlockId) return;
                e.preventDefault();
                markDrop('top', null, 'before');
              }}
              onDrop={(e) => { e.preventDefault(); resolveDrop(); }}
              onDragEnd={clearDrag}
              className={dropPos?.type === 'top' ? 'h-2' : 'h-0'}
            >
              <DropLine active={dropPos?.type === 'top'} />
            </div>

            {rows}

            {/* zona de soltar no fim da lista */}
            <div
              onDragOver={(e) => {
                if (dragIndex === null && !dragBlockId) return;
                e.preventDefault();
                markDrop('song', playlist[playlist.length - 1]?.songId ?? null, 'after');
              }}
              onDrop={(e) => { e.preventDefault(); resolveDrop(); }}
              onDragEnd={clearDrag}
              className={dropPos?.type === 'song' && dropPos.half === 'after' && dropPos.id === playlist[playlist.length - 1]?.songId ? 'h-2' : 'h-0'}
            >
              <DropLine active={dropPos?.type === 'song' && dropPos.half === 'after' && dropPos.id === playlist[playlist.length - 1]?.songId} />
            </div>
          </div>
        )}
      </div>

      {/* Footer */}
      {!wide && <div className="console-rail console-legend flex items-center justify-between gap-2 px-3 h-7 border-t border-black">
        <span>{playlist.length} {playlist.length === 1 ? 'música' : 'músicas'}</span>
        <span className="tabular-nums">Total {formatTime(totalShow)}</span>
        <span>{blocks.length} {blocks.length === 1 ? 'bloco' : 'blocos'}</span>
      </div>}

      {/* Song context menu */}
      {songMenu && (
        <div
          ref={songMenuRef}
          className="fixed z-[100] min-w-44 py-1 bg-logic-bg-panel border border-logic-border-light shadow-logic-raised rounded text-xs"
          style={{ left: Math.min(songMenu.x, window.innerWidth - 190), top: Math.min(songMenu.y, window.innerHeight - 110) }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            className="w-full text-left px-3 py-1.5 hover:bg-logic-accent hover:text-white transition-colors"
            onClick={() => {
              const entry = playlist.find((p) => p.songId === songMenu.songId);
              if (entry) {
                setRenamingId(entry.songId);
                setRenameValue(entry.name);
              }
              setSongMenu(null);
            }}
          >
            Renomear
          </button>
          <button
            className="w-full text-left px-3 py-1.5 hover:bg-logic-accent hover:text-white transition-colors"
            onClick={() => { useStore.getState().duplicatePlaylistEntry(songMenu.songId); setSongMenu(null); }}
          >
            Duplicar
          </button>
          <div className="h-px bg-logic-border-dark my-1" />
          <button
            className={`w-full text-left px-3 py-1.5 transition-colors ${songMenu.confirmDelete ? 'bg-logic-lcd-red text-white' : 'text-logic-lcd-red hover:bg-logic-lcd-red hover:text-white'}`}
            onClick={() => {
              // pede um segundo clique: excluir tira a música (e os áudios dela) do projeto
              if (!songMenu.confirmDelete) { setSongMenu({ ...songMenu, confirmDelete: true }); return; }
              const st = useStore.getState();
              if (st.transport.isPlaying && st.transport.currentSongId === songMenu.songId) stopPlayback();
              st.removeSong(songMenu.songId);
              setSongMenu(null);
            }}
            title="Tira a música do projeto e de todos os shows (⌘Z desfaz)"
          >
            {songMenu.confirmDelete ? 'Clique de novo para excluir' : 'Excluir'}
          </button>
        </div>
      )}

      {/* Block context menu */}
      {blockMenu && (
        <div
          ref={blockMenuRef}
          className="fixed z-[100] min-w-44 bg-logic-bg-panel border border-logic-border-light shadow-logic-raised rounded text-xs"
          style={{ left: blockMenu.x, top: blockMenu.y }}
        >
          <button
            className="w-full text-left px-3 py-1.5 hover:bg-logic-accent hover:text-white transition-colors"
            onClick={() => {
              const b = blocks.find((b) => b.id === blockMenu.blockId);
              if (b) {
                setRenamingBlockId(b.id);
                setRenameBlockValue(b.name);
              }
              setBlockMenu(null);
            }}
          >
            Renomear
          </button>
          <button
            className="w-full text-left px-3 py-1.5 hover:bg-logic-accent hover:text-white transition-colors"
            onClick={() => { setColorPickerBlock(blockMenu.blockId); setBlockMenu(null); }}
          >
            Mudar Cor
          </button>
          <div className="h-px bg-logic-border-dark my-1" />
          <button
            className="w-full text-left px-3 py-1.5 hover:bg-logic-lcd-red hover:text-white transition-colors"
            onClick={() => { deleteBlock(blockMenu.blockId); setBlockMenu(null); }}
          >
            Excluir Bloco
          </button>
        </div>
      )}

      {/* Color picker */}
      {colorPickerBlock && (
        <div
          ref={colorPickerRef}
          className="fixed z-[100] p-2 bg-logic-bg-panel border border-logic-border-light shadow-logic-raised rounded"
          style={{ left: blockMenu?.x ?? 100, top: (blockMenu?.y ?? 100) + 60 }}
        >
          <div className="grid grid-cols-5 gap-1.5">
            {BLOCK_COLORS.map((color) => (
              <button
                key={color}
                className={`w-6 h-6 rounded border hover:scale-110 transition-transform ${blocks.find((b) => b.id === colorPickerBlock)?.color === color ? 'ring-2 ring-white ring-offset-1 ring-offset-logic-bg-panel border-transparent' : 'border-logic-border-light'}`}
                style={{ backgroundColor: color }}
                onClick={() => { setBlockColor(colorPickerBlock, color); setColorPickerBlock(null); }}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// memo: com as funções do App estáveis, a playlist só redesenha pelo que ela mesma assina.
export default memo(PlaylistPanel);

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1, 7), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function blockInk(hex: string): string {
  return luminance(hex) > 0.18 ? '#111111' : '#ffffff';
}

function blockEdge(hex: string): string {
  const n = parseInt(hex.slice(1, 7), 16);
  const lighten = luminance(hex) < 0.03;
  const ch = (v: number) => Math.round(lighten ? v + (255 - v) * 0.3 : v * 0.65).toString(16).padStart(2, '0');
  return `#${ch((n >> 16) & 255)}${ch((n >> 8) & 255)}${ch(n & 255)}`;
}

// Barras ao vivo pelo relógio de quadro único (frameClock): andam a cada quadro só com a música
// tocando, com a mesma conta de sempre (getLiveProgressPct, o relógio do áudio). O preenchimento vai
// por transform, sem refazer o layout a cada quadro; os LEDs por cima (.led-bar::after) ficam parados.
function CurrentProgressBar() {
  const barRef = useRef<HTMLDivElement>(null);
  useLiveFill(barRef, getLiveProgressPct);

  return (
    <div className="led-bar h-1.5 text-logic-lcd-green">
      <div ref={barRef} className="led-bar-fill w-full will-change-transform" style={{ transform: 'translateX(-100%)' }} />
    </div>
  );
}

// Barra de regresso do painel Próxima: enche da direita para a esquerda, como ampulheta com a
// mesma conta da barra da música que está tocando (inclusive em medleys).
function NextCountdownBar() {
  const barRef = useRef<HTMLDivElement>(null);
  useLiveFill(barRef, getLiveProgressPct, true);

  return (
    <div className="led-bar h-1.5 text-logic-lcd-amber">
      <div ref={barRef} className="led-bar-fill w-full will-change-transform" style={{ transform: 'translateX(100%)' }} />
    </div>
  );
}
