import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  Edit2,
  Folder,
  FolderInput,
  FolderOpen,
  Headphones,
  Palette,
  Plus,
  SlidersHorizontal,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useStore } from '@/store';
import { interfaceMissing, masterReservedOutputs } from '@/lib/outputRoute';
import { isCurrentOutput, isTimecodeTrackId, outputOptions, TIMECODE_TRACK_ID } from '@/lib/timecode';
import type { Track } from '@/types';
import type { SelectionScope } from '@/lib/trackSelection';
import ClickMenuItems from '@/components/ClickMenuItems';
import { canDeleteTrack, newTrackPlace } from '@/lib/customTracks';
import { audioEngine } from '@/lib/audioEngine';
import { isUserGroupId } from '@/lib/userGroups';
import { openUserGroupDialog } from '@/lib/userGroupDialog';
import { openVolumeControl } from '@/lib/volumeControlDialog';
import { collectFolderIds } from '@/lib/trackLevelCore';
import { useCloseWhenHidden } from '@/lib/panelScope';

const DAW_COLORS = [
  '#30d158', // Verde
  '#0a84ff', // Azul
  '#ff9f0a', // Laranja
  '#ff453a', // Vermelho
  '#bf5af2', // Roxo
  '#ffd60a', // Amarelo
  '#64d2ff', // Ciano
  '#ff375f', // Rosa
  '#5e5ce6', // Índigo
  '#32d74b', // Verde Limão
  '#ac8e68', // Marrom / Madeira
  '#8e8e93', // Cinza Estúdio
];

// Submenu sempre dentro da janela: sobe o que passaria da borda de baixo, abre para a
// esquerda perto da borda direita e rola por dentro quando a lista é grande (ex.: 26 saídas).
// A altura fica travada enquanto ele está aberto: trocar Mono ↔ Estéreo não muda o tamanho
// (encolher tirava o mouse de cima do submenu e ele fechava).
function useFitInWindow(active: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<React.CSSProperties>({});
  useLayoutEffect(() => {
    const el = ref.current;
    const anchor = el?.parentElement;
    if (!active || !el || !anchor) { setStyle({}); return; }
    const box = anchor.getBoundingClientRect();
    const maxHeight = window.innerHeight - 16;
    const height = Math.min(el.scrollHeight, maxHeight);
    const top = Math.max(8 - box.top, Math.min(0, window.innerHeight - 8 - box.top - height));
    const flip = box.right + 4 + el.offsetWidth > window.innerWidth - 8;
    setStyle({
      top, maxHeight, height, overflowY: 'auto',
      ...(flip ? { left: 'auto', right: '100%', marginLeft: 0, marginRight: 4 } : {}),
    });
  }, [active]);
  return { ref, style };
}

interface TrackContextMenuProps {
  track: Track;
  x: number;
  y: number;
  onClose: () => void;
  /** De onde o menu abriu: cor, saída, mudo e solo valem para a seleção dali (timeline ou mixer). */
  scope?: SelectionScope;
}

export default function TrackContextMenu({ track, x, y, onClose, scope = 'timeline' }: TrackContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  // Modo Show aberto com o menu aberto: fecha. Vale para a timeline e para o mixer escondido
  // embaixo dos pads (escondido, voltaria aberto ao sair dele).
  useCloseWhenHidden(onClose);
  const tracks = useStore((s) => s.tracks);
  const count = useStore((s) => s.outputChannelCount);
  const renameTrack = useStore((s) => s.renameTrack);
  const updateUserGroup = useStore((s) => s.updateUserGroup);
  const setTrackColor = useStore((s) => s.setTrackColorLinked);
  const moveTrackToFolder = useStore((s) => s.moveTrackToFolder);
  const setOutputChannel = useStore((s) => s.setOutputChannelLinked);
  const toggleMute = useStore((s) => s.toggleMuteLinked);
  const toggleSolo = useStore((s) => s.toggleSoloLinked);
  const normalizeTrack = useStore((s) => s.normalizeTrack);
  const createTrack = useStore((s) => s.createTrack);
  const deleteTrack = useStore((s) => s.deleteTrack);
  const duplicateTrack = useStore((s) => s.duplicateTrack);
  const timelineLocked = useStore((s) => s.timelineLocked);
  // a música que a timeline mostra: a selecionada ou, sem seleção, a primeira da playlist
  const viewSongId = useStore((s) => s.selectedSongId ?? s.playlist[0]?.songId ?? null);
  // A pasta normaliza os clipes das subfaixas de dentro; a faixa normaliza os próprios.
  const clipCount = useStore((s) => {
    if (!s.tracks.some((t) => t.id === track.id)) return 0;
    const ids = collectFolderIds(s.tracks, track.id);
    return s.clips.filter((c) => ids.has(c.trackId)).length;
  });
  // Controle de volume: abre na própria trilha clicada (uma filha abre nela, no modo "só esta";
  // a pasta continua na lista da janela). Quantas músicas têm áudio nessa trilha.
  const levelSongCount = useStore((s) => {
    if (!s.tracks.some((t) => t.id === track.id)) return 0;
    const ids = collectFolderIds(s.tracks, track.id);
    const songIds = new Set<string>();
    for (const c of s.clips) if (ids.has(c.trackId)) songIds.add(c.songId);
    return songIds.size;
  });

  const [renaming, setRenaming] = useState(false);
  const [nameValue, setNameValue] = useState(track.name);
  const [normalizeTrackOpen, setNormalizeTrackOpen] = useState(false);
  const [normalizeTrackDb, setNormalizeTrackDb] = useState('-2');
  const [activeSubmenu, setActiveSubmenu] = useState<'color' | 'folder' | 'output' | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('Nova trilha');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const isTc = isTimecodeTrackId(track.id);
  // Nova trilha: na pasta desta (logo abaixo dela); Guia, Click e Maestro mandam para Outros
  const newPlace = newTrackPlace(tracks, track.id);
  const newFolder = newPlace ? tracks.find((t) => t.id === newPlace.parentId) : null;
  const deletable = canDeleteTrack(track);
  // clipes desta trilha em todas as músicas (vão junto se ela for excluída)
  const allClips = useStore((s) => s.clips);
  const ownClips = useMemo(() => allClips.filter((c) => c.trackId === track.id), [allClips, track.id]);
  const ownSongCount = new Set(ownClips.map((c) => c.songId)).size;
  // Lista mostrada no submenu de saída: mono ou pares estéreo
  const [stereoView, setStereoView] = useState(!isTc && !!track.outputStereo);
  const colorFit = useFitInWindow(activeSubmenu === 'color');
  const folderFit = useFitInWindow(activeSubmenu === 'folder');
  const outputFit = useFitInWindow(activeSubmenu === 'output');

  useEffect(() => {
    const handleDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };
    document.addEventListener('mousedown', handleDown);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleDown);
      document.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const handleRenameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (nameValue.trim()) {
      // faixa mãe de multigrupo: o nome do grupo acompanha (é ele que vai salvo no projeto)
      if (isUserGroupId(track.id)) updateUserGroup(track.id, { name: nameValue.trim() });
      else renameTrack(track.id, nameValue.trim());
    }
    setRenaming(false);
    onClose();
  };

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    createTrack(track.id, newName);
    onClose();
  };

  const copyTrack = () => {
    duplicateTrack(track.id);
    onClose();
  };

  const removeTrack = () => {
    const ids = ownClips.map((c) => c.id);
    audioEngine.stopClipsLive(ids);
    deleteTrack(track.id);
    for (const songId of new Set(ownClips.map((c) => c.songId))) audioEngine.invalidatePrepared(songId);
    onClose();
  };

  // Pastas disponíveis para enviar
  const availableFolders = tracks.filter((t) => t.isSubgroup && t.id !== track.id && t.id !== TIMECODE_TRACK_ID);
  const currentParent = track.parentId ? tracks.find((t) => t.id === track.parentId) : null;

  // Opções de saída de áudio
  const st = useStore.getState();
  const outputs = outputOptions(track, tracks, count, stereoView, masterReservedOutputs({
    channel: st.masterOutputChannel, stereo: st.masterOutputStereo, magic: st.magicRoutingActive, outputCount: count,
    interfaceMissing: interfaceMissing(st.audioInterface, st.audioInterfaceConnected),
  }));

  // Ajusta posição do menu na tela para não vazar da borda (medido: a altura muda com os itens)
  const menuWidth = 230;
  const [menuHeight, setMenuHeight] = useState(280);
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight;
    if (h && h !== menuHeight) setMenuHeight(h);
  });
  const posX = Math.max(10, Math.min(x, window.innerWidth - menuWidth - 10));
  const posY = Math.max(10, Math.min(y, window.innerHeight - menuHeight - 10));

  return (
    <div
      ref={ref}
      className="fixed z-[350] bg-[#16171d] border border-white/20 rounded-xl shadow-2xl text-xs text-white select-none overflow-visible animate-[fadeIn_100ms_ease-out] w-56 py-1.5"
      style={{ left: posX, top: posY }}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Cabeçalho da Faixa */}
      <div className="px-3 py-1.5 border-b border-white/10 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: track.color }} />
          <span className="font-bold text-white truncate text-xs">{track.name}</span>
        </div>
        <span className="px-1.5 py-0.2 rounded text-[9px] font-extrabold uppercase tracking-wider bg-white/10 text-logic-text-dim shrink-0">
          {isUserGroupId(track.id) ? 'Multigrupo' : track.isSubgroup ? 'Pasta' : 'Faixa'}
        </span>
      </div>

      {/* MULTIGRUPO DO PROJETO: nome, cor, palavras e apagar */}
      {isUserGroupId(track.id) && !renaming && (
        <button
          type="button"
          onClick={() => { const id = track.id; onClose(); if (isUserGroupId(id)) openUserGroupDialog({ mode: 'edit', id }); }}
          title="Nome, cor, palavras do nome do arquivo e apagar o multigrupo"
          className="w-full px-3 py-2 text-left hover:bg-white/10 flex items-center gap-2 text-white/90 hover:text-white transition border-b border-white/10"
        >
          <FolderOpen size={13} className="text-logic-lcd-amber" />
          <span>Editar multigrupo...</span>
        </button>
      )}

      {/* 1. RENOMEAR */}
      {renaming ? (
        <form onSubmit={handleRenameSubmit} className="p-2 border-b border-white/10 flex items-center gap-1.5">
          <input
            type="text"
            autoFocus
            value={nameValue}
            onChange={(e) => setNameValue(e.target.value)}
            className="flex-1 bg-black/60 border border-logic-lcd-green rounded px-2 py-1 text-xs text-white outline-none"
            placeholder="Nome da faixa..."
          />
          <button
            type="submit"
            className="px-2 py-1 bg-logic-lcd-green text-black font-bold text-2xs rounded hover:brightness-110"
          >
            OK
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setRenaming(true)}
          className="w-full px-3 py-2 text-left hover:bg-white/10 flex items-center gap-2 text-white/90 hover:text-white transition"
        >
          <Edit2 size={13} className="text-logic-text-muted" />
          <span>Renomear</span>
        </button>
      )}

      {/* NOVA TRILHA (vazia, na pasta desta) */}
      {newPlace && newFolder && (
        creating ? (
          <form onSubmit={handleCreateSubmit} className="p-2 border-b border-white/10">
            <div className="text-[10px] font-bold uppercase tracking-wider text-logic-text-muted mb-1.5 px-0.5">
              Criar trilha em {newFolder.name}
            </div>
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 min-w-0 bg-black/60 border border-logic-lcd-green rounded px-2 py-1 text-xs text-white outline-none"
                placeholder="Nome da trilha..."
              />
              <button
                type="submit"
                className="px-2 py-1 bg-logic-lcd-green text-black font-bold text-2xs rounded hover:brightness-110"
              >
                Criar
              </button>
            </div>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => { setConfirmDelete(false); setCreating(true); }}
            title={track.isSubgroup ? `Cria uma trilha vazia dentro de ${newFolder.name}` : `Cria uma trilha vazia em ${newFolder.name}, logo abaixo desta`}
            className="w-full px-3 py-2 text-left hover:bg-white/10 flex items-center justify-between gap-2 text-white/90 hover:text-white transition"
          >
            <span className="flex items-center gap-2">
              <Plus size={13} className="text-logic-text-muted" />
              <span>Criar trilha</span>
            </span>
            <span className="text-[9px] text-logic-text-muted truncate">em {newFolder.name}</span>
          </button>
        )
      )}

      {/* DUPLICAR (só as de dentro das pastas: mesmos ajustes e clipes, logo abaixo) */}
      {deletable && (
        <button
          type="button"
          onClick={copyTrack}
          title="Cria uma trilha igual a esta logo abaixo dela (cor, volume e saída), vazia: os áudios não são copiados"
          className="w-full px-3 py-2 text-left hover:bg-white/10 flex items-center justify-between gap-2 text-white/90 hover:text-white transition"
        >
          <span className="flex items-center gap-2">
            <Copy size={13} className="text-logic-text-muted" />
            <span>Duplicar trilha</span>
          </span>
        </button>
      )}

      {/* 2. MUDAR COR (SUBMENU / PALETA) */}
      <div
        className="relative"
        onMouseEnter={() => setActiveSubmenu('color')}
        onMouseLeave={() => setActiveSubmenu(null)}
      >
        <button
          type="button"
          className="w-full px-3 py-2 text-left hover:bg-white/10 flex items-center justify-between text-white/90 hover:text-white transition"
        >
          <div className="flex items-center gap-2">
            <Palette size={13} className="text-logic-text-muted" />
            <span>Mudar Cor</span>
          </div>
          <ChevronRight size={13} className="text-logic-text-muted" />
        </button>

        {activeSubmenu === 'color' && (
          <div ref={colorFit.ref} style={colorFit.style} className="absolute left-full top-0 ml-1 bg-[#1a1b22] border border-white/20 rounded-xl shadow-2xl p-2.5 z-[360] w-48">
            <div className="text-[10px] font-bold uppercase tracking-wider text-logic-text-muted mb-2 px-1">
              Escolher Cor
            </div>
            <div className="grid grid-cols-4 gap-2">
              {DAW_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  onClick={() => {
                    setTrackColor(track.id, color, scope);
                    setActiveSubmenu(null);
                    onClose();
                  }}
                  className="w-8 h-8 rounded-lg border border-white/20 hover:scale-110 hover:border-white transition flex items-center justify-center shadow-md"
                  style={{ backgroundColor: color }}
                  title={color}
                >
                  {track.color === color && <Check size={14} className="text-black font-bold drop-shadow" />}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 3. ENVIAR PARA OUTRA PASTA (Se não for pasta) */}
      {!track.isSubgroup && !isTc && (
        <div
          className="relative"
          onMouseEnter={() => setActiveSubmenu('folder')}
          onMouseLeave={() => setActiveSubmenu(null)}
        >
          <button
            type="button"
            className="w-full px-3 py-2 text-left hover:bg-white/10 flex items-center justify-between text-white/90 hover:text-white transition"
          >
            <div className="flex items-center gap-2">
              <FolderInput size={13} className="text-logic-text-muted" />
              <span>Enviar para Pasta...</span>
            </div>
            <ChevronRight size={13} className="text-logic-text-muted" />
          </button>

          {activeSubmenu === 'folder' && (
            <div ref={folderFit.ref} style={folderFit.style} className="absolute left-full top-0 ml-1 bg-[#1a1b22] border border-white/20 rounded-xl shadow-2xl p-1.5 z-[360] min-w-[200px] max-h-64 overflow-y-auto logic-scroll">
              <div className="text-[10px] font-bold uppercase tracking-wider text-logic-text-muted mb-1 px-2.5 pt-1">
                Escolha a Pasta de Destino:
              </div>



              {/* Lista de pastas existentes */}
              {availableFolders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  onClick={() => {
                    moveTrackToFolder(track.id, folder.id);
                    setActiveSubmenu(null);
                    onClose();
                  }}
                  className={`w-full px-2.5 py-1.5 rounded-lg text-left text-xs flex items-center justify-between hover:bg-white/10 transition ${
                    track.parentId === folder.id ? 'text-logic-lcd-green font-bold bg-white/[0.04]' : 'text-white'
                  }`}
                >
                  <div className="flex items-center gap-2 truncate">
                    <div className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: folder.color }} />
                    <span className="truncate">{folder.name}</span>
                  </div>
                  {track.parentId === folder.id && <Check size={12} className="text-logic-lcd-green shrink-0 ml-1" />}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 4. ROTEAR CANAL DE SAÍDA (Somente para Pastas ou Faixas na Raiz - Faixas filhas seguem a pasta) */}
      {!track.parentId ? (
        <div
          className="relative"
          onMouseEnter={() => setActiveSubmenu('output')}
          onMouseLeave={() => setActiveSubmenu(null)}
        >
          <button
            type="button"
            className="w-full px-3 py-2 text-left hover:bg-white/10 flex items-center justify-between text-white/90 hover:text-white transition"
          >
            <div className="flex items-center gap-2">
              <Volume2 size={13} className="text-logic-text-muted" />
              <span>Canal de Saída...</span>
            </div>
            <ChevronRight size={13} className="text-logic-text-muted" />
          </button>

          {activeSubmenu === 'output' && (
            <div ref={outputFit.ref} style={outputFit.style} onWheel={(e) => e.stopPropagation()} className="absolute left-full top-0 ml-1 bg-[#1a1b22] border border-white/20 rounded-xl shadow-2xl p-1.5 z-[360] min-w-[200px] overflow-y-auto overscroll-contain logic-scroll">
              <div className="text-[10px] font-bold uppercase tracking-wider text-logic-text-muted mb-1 px-2.5 pt-1">
                Roteamento de Saída
              </div>

              {!isTc && (
                <div className="flex gap-1 px-1 pb-1.5 mb-1 border-b border-white/10">
                  {[false, true].map((st) => (
                    <button
                      key={st ? 'stereo' : 'mono'}
                      type="button"
                      onClick={() => setStereoView(st)}
                      className={`flex-1 py-1 rounded-md text-[10px] font-bold uppercase tracking-wide transition ${
                        stereoView === st ? 'bg-logic-accent text-white' : 'bg-white/[0.04] text-logic-text-dim hover:text-white'
                      }`}
                    >
                      {st ? 'Estéreo' : 'Mono'}
                    </button>
                  ))}
                </div>
              )}

              {outputs.map((opt) => {
                const selected = isCurrentOutput(track, opt);
                return (
                  <button
                    key={`${opt.value}-${opt.stereo}`}
                    disabled={opt.disabled}
                    onClick={() => {
                      if (!opt.disabled) {
                        setOutputChannel(track.id, opt.value, opt.stereo, scope);
                        setActiveSubmenu(null);
                        onClose();
                      }
                    }}
                    className={`w-full px-2.5 py-1.5 rounded-lg text-left text-xs flex items-center justify-between transition ${
                      opt.disabled
                        ? 'opacity-30 cursor-not-allowed'
                        : selected
                          ? 'text-logic-lcd-green font-bold bg-white/[0.04]'
                          : 'hover:bg-white/10 text-white'
                    }`}
                  >
                    <span>{opt.value === 0 ? `${opt.label} (Master)` : opt.label}</span>
                    {selected && <Check size={12} className="text-logic-lcd-green shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="px-3 py-1.5 text-2xs text-logic-text-muted flex items-center gap-1.5 border-t border-white/5 bg-white/[0.02]">
          <Volume2 size={12} className="text-logic-text-muted shrink-0" />
          <span className="truncate">
            Saída: segue a pasta <strong className="text-white">{currentParent?.name || 'Mãe'}</strong>
          </span>
        </div>
      )}

      <div className="h-px bg-white/10 my-1" />

      {/* 5. CONTROLE DE VOLUME: esta trilha no mesmo volume em todas as músicas */}
      {!isTc && (
        <button
          type="button"
          disabled={levelSongCount === 0}
          onClick={() => { const id = track.id; onClose(); openVolumeControl({ trackId: id }); }}
          title={levelSongCount === 0 ? 'Esta trilha não tem áudio' : 'Mede o volume desta trilha em todas as músicas e iguala no alvo escolhido'}
          className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 transition ${levelSongCount === 0 ? 'opacity-30 cursor-not-allowed' : 'text-white/90 hover:text-white hover:bg-white/10'}`}
        >
          <span className="flex items-center gap-2">
            <SlidersHorizontal size={13} className="text-logic-lcd-amber" />
            <span>Controle de volume...</span>
          </span>
          <span className="text-[9px] font-mono text-logic-text-muted shrink-0">{levelSongCount} música{levelSongCount === 1 ? '' : 's'}</span>
        </button>
      )}

      {/* 6. NORMALIZAR A FAIXA INTEIRA (todos os clipes dela, em todas as músicas) */}
      {!isTc && (
        normalizeTrackOpen ? (
          <form
            className="px-3 py-2 flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              const db = parseFloat(normalizeTrackDb.replace(',', '.'));
              if (Number.isFinite(db)) normalizeTrack(track.id, Math.min(0, db));
              setNormalizeTrackOpen(false);
              onClose();
            }}
          >
            <span className="text-white/70 whitespace-nowrap">Pico em</span>
            <input
              autoFocus
              type="text"
              inputMode="decimal"
              value={normalizeTrackDb}
              onChange={(e) => setNormalizeTrackDb(e.target.value)}
              className="w-14 bg-black/60 border border-white/20 rounded px-1.5 py-0.5 text-right text-white outline-none focus:border-logic-accent"
            />
            <span className="text-white/70">dB</span>
            <button type="submit" className="ml-1 px-2 py-0.5 rounded bg-logic-accent text-white font-bold hover:brightness-110 transition">OK</button>
          </form>
        ) : (
          <button
            type="button"
            disabled={clipCount === 0}
            onClick={(e) => { e.stopPropagation(); setNormalizeTrackOpen(true); }}
            title={clipCount === 0 ? 'Esta faixa não tem clipes' : `Normalizar os ${clipCount} clipes desta faixa, em todas as músicas`}
            className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 transition ${clipCount === 0 ? 'opacity-30 cursor-not-allowed' : 'text-white/90 hover:text-white hover:bg-white/10'}`}
          >
            <span className="flex items-center gap-2">
              <SlidersHorizontal size={13} className="text-logic-text-muted" />
              <span>Normalizar Faixa Inteira...</span>
            </span>
            <span className="text-[9px] font-mono text-logic-text-muted shrink-0">{clipCount} clipe{clipCount === 1 ? '' : 's'}</span>
          </button>
        )
      )}

      {track.id === 'track-click' && (
        <>
          <div className="h-px bg-white/10 my-1" />
          <ClickMenuItems
            songId={viewSongId}
            onClose={onClose}
            itemClass="w-full px-3 py-2 text-left flex items-center justify-between gap-3 transition text-white/90 hover:text-white hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent"
          />
        </>
      )}

      <div className="h-px bg-white/10 my-1" />

      {/* 5. MUDO / SOLO */}
      <div className="flex items-center px-2 py-1 gap-1">
        <button
          type="button"
          onClick={() => {
            toggleMute(track.id, scope);
            onClose();
          }}
          className={`flex-1 py-1 px-2 rounded-lg text-2xs font-bold transition flex items-center justify-center gap-1.5 border ${
            track.mute
              ? 'bg-logic-lcd-amber/20 border-logic-lcd-amber/50 text-logic-lcd-amber'
              : 'bg-white/[0.04] border-white/10 text-logic-text-dim hover:text-white'
          }`}
        >
          <VolumeX size={12} />
          <span>{track.mute ? 'Desmutar' : 'Mudo'}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            toggleSolo(track.id, scope);
            onClose();
          }}
          className={`flex-1 py-1 px-2 rounded-lg text-2xs font-bold transition flex items-center justify-center gap-1.5 border ${
            track.solo
              ? 'bg-logic-lcd-amber/20 border-logic-lcd-amber/50 text-logic-lcd-amber'
              : 'bg-white/[0.04] border-white/10 text-logic-text-dim hover:text-white'
          }`}
        >
          <Headphones size={12} />
          <span>{track.solo ? 'Tirar Solo' : 'Solo'}</span>
        </button>
      </div>

      {/* EXCLUIR TRILHA (só as de dentro das pastas; leva os clipes dela junto) */}
      {deletable && (
        <>
          <div className="h-px bg-white/10 my-1" />
          {confirmDelete ? (
            <div className="px-3 py-2">
              <div className="text-white/90 leading-snug">
                Excluir <strong className="text-white">{track.name}</strong> e {ownClips.length === 1 ? 'o clipe dela' : `os ${ownClips.length} clipes dela`}
                {ownSongCount > 1 ? ` (${ownSongCount} músicas)` : ''}?
              </div>
              <div className="text-[10px] text-logic-text-muted mt-0.5">Desfazer (⌘Z) traz de volta.</div>
              <div className="flex gap-1.5 mt-2">
                <button
                  type="button"
                  autoFocus
                  onClick={removeTrack}
                  className="flex-1 py-1 rounded-md text-2xs font-bold border border-logic-lcd-red/40 bg-logic-lcd-red/15 text-logic-lcd-red hover:bg-logic-lcd-red/25 transition"
                >
                  Excluir
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="flex-1 py-1 rounded-md text-2xs font-bold border border-white/10 bg-white/[0.04] text-logic-text-dim hover:text-white transition"
                >
                  Manter
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={timelineLocked}
              onClick={() => {
                if (ownClips.length === 0) removeTrack();
                else { setCreating(false); setConfirmDelete(true); }
              }}
              title={timelineLocked ? 'A linha do tempo está travada pelo cadeado' : ownClips.length === 0 ? 'Tira esta trilha vazia' : 'Tira esta trilha e os clipes dela, em todas as músicas'}
              className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 transition ${timelineLocked ? 'opacity-30 cursor-not-allowed' : 'text-white/90 hover:text-logic-lcd-red hover:bg-white/10'}`}
            >
              <span className="flex items-center gap-2">
                <Trash2 size={13} className="text-logic-text-muted" />
                <span>Excluir trilha</span>
              </span>
              {ownClips.length > 0 && (
                <span className="text-[9px] font-mono text-logic-text-muted shrink-0">{ownClips.length} clipe{ownClips.length === 1 ? '' : 's'}</span>
              )}
            </button>
          )}
        </>
      )}
    </div>
  );
}
