import { memo, useState, useRef, useEffect, useSyncExternalStore } from 'react';
import { useStore } from '@/store';
import { useHoverDismiss } from '@/lib/useHoverDismiss';
import ImportVSDialog from '@/components/ImportVSDialog';
import ProjectBackupsDialog from '@/components/ProjectBackupsDialog';
import ShowsMenu from '@/components/ShowsMenu';
import { DEFAULT_SHOW_NAME } from '@/lib/shows';
import { Loader2, Check, AlertTriangle, ChevronRight, FolderOpen, Package, Palette } from 'lucide-react';
import { isSaveWaitingStop, openRecentProject, SAVE_CANCELLING, SAVE_WHEN_STOPPED, saveCurrentProject, subscribeSaveWaiting } from '@/lib/projectQuickSave';
import { confirmLeaveProject } from '@/lib/unsavedChanges';
import { autoOpenEnabled, clearRecentProjects, listRecentProjects, setAutoOpenEnabled, type RecentProject } from '@/lib/recentProjects';
import NetworkModeButton, { useModeSwitch } from '@/components/network/NetworkModeButton';
import type { LiveBroadcast } from '@/lib/useLiveBroadcast';
import type { LocalBroadcast } from '@/lib/useLocalBroadcast';
import { audioEngine } from '@/lib/audioEngine';
import { clipPlayLength } from '@/lib/audioLibrary';
import { glueSelectedClips } from '@/lib/clipGlue';
import { openRouteReviewForSong } from '@/lib/routeReviewActions';
import { SKINS, chooseSkin, currentSkin, subscribeSkin, type SkinId } from '@/lib/skins';

import { openUserGroupDialog } from '@/lib/userGroupDialog';
import { openVolumeControl } from '@/lib/volumeControlDialog';
import { getBindings, openKeyCommands, shortcutLabel, subscribeBindings, useCommand } from '@/lib/shortcuts/runtime';
import { useCloseWhenHidden } from '@/lib/panelScope';
import { openShowPdf } from '@/lib/showPdfExport';

interface MenuItem {
  label?: string;
  shortcut?: string;
  action?: () => void;
  separator?: boolean;
  recent?: boolean;
  /** Abre ao lado a janelinha de escolher a skin */
  skins?: boolean;
  checked?: boolean;
  /** Item apagado (não clica); o motivo aparece no lugar do atalho */
  disabled?: boolean;
}

interface MenuDef {
  label: string;
  items: MenuItem[];
}

function MenuBar({ onOpenShowManager, onOpenPrompter, onOpenLocal, broadcast, local, pendingRequests, trialBadge, onOpenAiSeparator }: {
  onOpenAiSeparator?: () => void;
  onOpenShowManager: () => void; onOpenPrompter: () => void; onOpenLocal: () => void;
  broadcast: LiveBroadcast; local: LocalBroadcast; pendingRequests: number;
  trialBadge?: React.ReactNode;
}) {
  const modeSwitch = useModeSwitch(broadcast, local, onOpenLocal);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const openMenuRef = useRef(openMenu);
  openMenuRef.current = openMenu;
  const [importOpen, setImportOpen] = useState(false);
  const [backupsOpen, setBackupsOpen] = useState(false);
  const newProject = useStore((s) => s.newProject);
  const toggleMixer = useStore((s) => s.toggleMixer);
  const togglePlaylist = useStore((s) => s.togglePlaylist);
  const togglePlaylistMaximized = useStore((s) => s.togglePlaylistMaximized);
  const removeSong = useStore((s) => s.removeSong);
  const duplicatePlaylistEntry = useStore((s) => s.duplicatePlaylistEntry);
  const selectedSongId = useStore((s) => s.selectedSongId);
  const setSaveDialogOpen = useStore((s) => s.setSaveDialogOpen);
  const setOpenDialogOpen = useStore((s) => s.setOpenDialogOpen);
  const setAudioDeviceDialogOpen = useStore((s) => s.setAudioDeviceDialogOpen);
  const setBounceDialogOpen = useStore((s) => s.setBounceDialogOpen);
  const toggleDawMode = useStore((s) => s.toggleDawMode);
  const projectName = useStore((s) => s.projectName);
  const saveStatus = useStore((s) => s.saveStatus);
  const activeShowId = useStore((s) => s.activeShowId);
  const activeShowName = useStore((s) => s.shows.find((sh) => sh.id === s.activeShowId)?.name ?? DEFAULT_SHOW_NAME);
  const timelineLocked = useStore((s) => s.timelineLocked);
  const toggleTimelineLocked = useStore((s) => s.toggleTimelineLocked);
  const skin = useSyncExternalStore(subscribeSkin, currentSkin);
  const saveWaitingStop = useSyncExternalStore(subscribeSaveWaiting, isSaveWaitingStop);
  // Mesma regra da tecla S na timeline: com a música do corte tocando, dividir deixava as faixas
  // cortadas mudas até o fim (a parte 2 é um clipe novo que o motor não liga no meio do play).
  const splitBlocked = useStore((s) => {
    const sid = s.selectedSongId ?? s.playlist[0]?.songId;
    return !!sid && s.transport.isPlaying && s.transport.currentSongId === sid;
  });

  const [recent, setRecent] = useState<RecentProject[]>([]);
  const [recentOpen, setRecentOpen] = useState(false);
  const [skinsOpen, setSkinsOpen] = useState(false);
  const [autoOpen, setAutoOpen] = useState(autoOpenEnabled);
  // Os atalhos dos itens vêm da janela "Atalhos de teclado" (⌘ no Mac, Ctrl no Windows) e
  // redesenham a barra quando o usuário troca algum.
  useSyncExternalStore(subscribeBindings, getBindings);
  const sc = shortcutLabel;
  // Itens deste menu que ganham atalho do usuário (as janelas são daqui)
  useCommand('file.importVS', () => { setImportOpen(true); });
  useCommand('file.backups', () => { setBackupsOpen(true); });
  useCommand('file.autoOpenLast', () => { const v = !autoOpenEnabled(); setAutoOpenEnabled(v); setAutoOpen(v); });
  useCommand('tools.localNetwork', () => { modeSwitch.choose('local'); });
  useCommand('tools.showOnline', () => { if (local.mode === 'online') onOpenShowManager(); else modeSwitch.choose('online'); });
  // Modo Show aberto com um menu ou janela da barra aberta: fecha. Escondido, o menu seguia
  // tomando o Esc do Modo Show (o Esc daria só "fechar menu", sem Stop) e tudo voltava aberto.
  useCloseWhenHidden(() => {
    setOpenMenu(null);
    setImportOpen(false);
    setBackupsOpen(false);
  }, openMenu !== null || importOpen || backupsOpen);
  const hover = useHoverDismiss(openMenu !== null, () => setOpenMenu(null));
  const hoverProps = (label: string) => ({
    onMouseEnter: () => {
      hover.cancel();
      if (openMenu !== null && openMenu !== label) setOpenMenu(label);
    },
    onMouseLeave: () => { if (openMenu !== null) hover.schedule(); },
  });

  useEffect(() => {
    setRecentOpen(false);
    setSkinsOpen(false);
    if (openMenu === 'Arquivo') listRecentProjects().then(setRecent);
  }, [openMenu]);

  const handleImportVS = () => {
    setImportOpen(true);
    setOpenMenu(null);
  };

  // Trocar o projeto aberto: com alteração não salva, pergunta Salvar / Não salvar / Cancelar antes
  const handleNewProject = () => {
    setOpenMenu(null);
    void confirmLeaveProject().then((ok) => { if (ok) newProject(); });
  };

  const undo = () => { useStore.temporal.getState().undo(); setOpenMenu(null); };
  const redo = () => { useStore.temporal.getState().redo(); setOpenMenu(null); };

  const openSave = () => { setSaveDialogOpen(true); setOpenMenu(null); };
  const openOpen = () => {
    setOpenMenu(null);
    void confirmLeaveProject().then((ok) => { if (ok) setOpenDialogOpen(true); });
  };
  const openAudio = () => { setAudioDeviceDialogOpen(true); setOpenMenu(null); };

  const menus: MenuDef[] = [
    {
      label: 'Arquivo',
      items: [
        { label: 'Importar VS...', shortcut: sc('file.importVS'), action: handleImportVS },
        {
          label: 'Criar VS a partir de Música (IA)...',
          shortcut: sc('file.aiCreateVS'),
          action: () => {
            setOpenMenu(null);
            onOpenAiSeparator?.();
          },
        },
        { separator: true },
        { label: 'Novo Projeto', shortcut: sc('file.new'), action: handleNewProject },
        { label: 'Salvar Projeto...', shortcut: sc('file.saveAs'), action: openSave },
        { label: 'Abrir Projeto...', shortcut: sc('file.open'), action: openOpen },
        { label: 'Aberto Recentemente', recent: true },
        { label: 'Salvar', shortcut: sc('file.save'), action: () => { setOpenMenu(null); saveCurrentProject(); } },
        { label: 'Histórico de Backups...', shortcut: sc('file.backups'), action: () => { setBackupsOpen(true); setOpenMenu(null); } },
        {
          label: 'Abrir o Último Projeto ao Iniciar', checked: autoOpen, shortcut: sc('file.autoOpenLast'),
          action: () => { setAutoOpenEnabled(!autoOpen); setAutoOpen(!autoOpen); setOpenMenu(null); },
        },
        { separator: true },
        // a playlist do show ativo em PDF (outro show: pela linha dele no menu de shows)
        { label: 'Exportar PDF do Show...', shortcut: sc('file.exportShowPdf'), action: () => { setOpenMenu(null); openShowPdf(null); } },
        { separator: true },
        { label: 'Dispositivo de Áudio...', shortcut: sc('settings.audioDevice'), action: openAudio },
        { separator: true },
        { label: 'Teleprompter...', shortcut: sc('tools.teleprompter'), action: () => { onOpenPrompter(); setOpenMenu(null); } },
        { label: 'Rede Local...', checked: local.mode === 'local', shortcut: sc('tools.localNetwork'), action: () => { setOpenMenu(null); modeSwitch.choose('local'); } },
        {
          label: 'Show Online...', checked: local.mode === 'online', shortcut: sc('tools.showOnline'),
          action: () => { setOpenMenu(null); if (local.mode === 'online') onOpenShowManager(); else modeSwitch.choose('online'); },
        },
      ],
    },
    {
      label: 'Editar',
      items: [
        { label: 'Desfazer', shortcut: sc('edit.undo'), action: undo },
        { label: 'Refazer', shortcut: sc('edit.redo'), action: redo },
        { separator: true },
        // multigrupo do projeto (Metais, Orquestra, Backs...): pasta nova com canal no mixer
        { label: 'Novo multigrupo...', action: () => { setOpenMenu(null); openUserGroupDialog({ mode: 'create' }); } },
        { separator: true },
        {
          label: 'Selecionar Todos os Clipes',
          shortcut: sc('edit.selectAllClips'),
          action: () => {
            const st = useStore.getState();
            const sid = st.selectedSongId ?? st.playlist[0]?.songId;
            if (sid) {
              const songClips = st.clips.filter((c) => c.songId === sid);
              st.selectClips(songClips.map((c) => c.id));
            }
            setOpenMenu(null);
          },
        },
        {
          label: 'Dividir Clipes no Cursor',
          shortcut: splitBlocked ? 'Pare para dividir' : sc('edit.split'),
          disabled: splitBlocked,
          action: () => {
            const st = useStore.getState();
            const sid = st.selectedSongId ?? st.playlist[0]?.songId;
            // dividir só com a música parada (ou em pausa), como na timeline
            const playing = !!sid && st.transport.isPlaying && st.transport.currentSongId === sid;
            if (sid && !st.timelineLocked && !playing) {
              const songClips = st.clips.filter((c) => c.songId === sid);
              const cursor = st.transport.currentTime;
              const crossing = songClips.filter((c) => cursor > c.startTime && cursor < c.startTime + clipPlayLength(c));
              const sel = crossing.filter((c) => st.selectedClipIds.includes(c.id));
              const targetIds = sel.length > 0 ? sel.map((c) => c.id) : crossing.map((c) => c.id);
              if (targetIds.length > 0 && st.splitClipsAt(targetIds, cursor)) {
                audioEngine.invalidatePrepared(sid);
              }
            }
            setOpenMenu(null);
          },
        },
        {
          label: 'Excluir Clipes Selecionados',
          shortcut: sc('edit.deleteClips'),
          action: () => {
            const st = useStore.getState();
            if (st.selectedClipIds.length > 0 && !st.timelineLocked) {
              const ids = [...st.selectedClipIds];
              audioEngine.stopClipsLive(ids);
              st.removeClips(ids);
              const sid = st.selectedSongId ?? st.playlist[0]?.songId;
              if (sid) audioEngine.invalidatePrepared(sid);
            }
            setOpenMenu(null);
          },
        },
        {
          label: 'Agrupar Clipes',
          shortcut: sc('edit.group'),
          action: () => {
            const st = useStore.getState();
            if (st.selectedClipIds.length >= 2) st.groupClips(st.selectedClipIds);
            setOpenMenu(null);
          },
        },
        {
          label: 'Emendar Clipes (Unir)',
          shortcut: sc('edit.glue'),
          action: () => {
            void glueSelectedClips();
            setOpenMenu(null);
          },
        },
        {
          label: 'Desagrupar Clipes',
          shortcut: sc('edit.ungroup'),
          action: () => {
            const st = useStore.getState();
            if (st.selectedClipIds.length > 0) st.ungroupClips(st.selectedClipIds);
            setOpenMenu(null);
          },
        },
        { separator: true },
        {
          label: 'Conferir Faixas desta Música...',
          action: () => {
            const st = useStore.getState();
            openRouteReviewForSong(st.selectedSongId ?? st.playlist[0]?.songId);
            setOpenMenu(null);
          },
        },
        {
          // botão geral: sem trilha pedida, a janela abre na pasta da trilha selecionada
          label: 'Controle de volume das trilhas...',
          action: () => {
            setOpenMenu(null);
            openVolumeControl({});
          },
        },
        { label: 'Duplicar Música', shortcut: sc('playlist.duplicateSong'), action: () => { if (selectedSongId) duplicatePlaylistEntry(selectedSongId); setOpenMenu(null); } },
        { label: 'Excluir Música', shortcut: sc('playlist.removeSong'), action: () => { if (selectedSongId) removeSong(selectedSongId); setOpenMenu(null); } },
        { separator: true },
        { label: 'Atalhos de Teclado...', shortcut: sc('app.keyCommands'), action: () => { setOpenMenu(null); openKeyCommands(); } },
      ],
    },
    {
      label: 'Visualizar',
      items: [
        { label: 'Mostrar/Ocultar Mixer', shortcut: sc('view.mixer'), action: () => { toggleMixer(); setOpenMenu(null); } },
        { label: 'Mostrar/Ocultar Playlist', shortcut: sc('view.playlist'), action: () => { togglePlaylist(); setOpenMenu(null); } },
        { label: 'Maximizar Playlist', shortcut: sc('view.showMode'), action: () => { togglePlaylistMaximized(); setOpenMenu(null); } },
        { label: 'Mostrar/Ocultar Controles de Clipe', shortcut: sc('view.clipControls'), action: () => { toggleDawMode(); setOpenMenu(null); } },
        { separator: true },
        {
          label: timelineLocked ? 'Destravar Timeline' : 'Travar Timeline (Cadeado)',
          checked: timelineLocked,
          shortcut: sc('timeline.lock'),
          action: () => { toggleTimelineLocked(); setOpenMenu(null); },
        },
        { separator: true },
        { label: 'Skins', skins: true },
      ],
    },
  ];

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener('mousedown', handler);
    // Esc com um menu aberto só fecha o menu (sem o preventDefault o atalho geral dava Stop na música)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && openMenuRef.current) { e.preventDefault(); setOpenMenu(null); } };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    <div ref={menuRef} className="flex items-center h-7 bg-logic-bg-deep border-b border-logic-border-dark text-xs select-none">
      {menus.map((menu) => (
        <div key={menu.label} className="relative" {...hoverProps(menu.label)}>
          <button
            className={`px-3 h-7 flex items-center hover:bg-logic-bg-panel-light transition-colors duration-100
              ${openMenu === menu.label ? 'bg-logic-bg-panel-light' : ''}`}
            onClick={() => setOpenMenu(openMenu === menu.label ? null : menu.label)}
          >
            {menu.label}
          </button>
          {openMenu === menu.label && (
            <div className="absolute left-0 top-7 z-50 min-w-56 bg-logic-bg-panel border border-logic-border-light shadow-logic-raised rounded-b">
              {menu.items.map((item, i) =>
                item.separator ? (
                  <div key={i} className="h-px bg-logic-border-dark my-1" />
                ) : item.skins ? (
                  <div
                    key={i}
                    className="relative"
                    onMouseEnter={() => setSkinsOpen(true)}
                    onMouseLeave={() => setSkinsOpen(false)}
                  >
                    <button
                      className={`w-full flex items-center justify-between px-3 py-1.5 text-left transition-colors duration-75
                        ${skinsOpen ? 'bg-logic-accent text-white' : 'hover:bg-logic-accent hover:text-white'}`}
                      onClick={() => setSkinsOpen((v) => !v)}
                    >
                      <span className="flex items-center gap-1.5">
                        <Palette size={11} className="opacity-80" />
                        {item.label}
                      </span>
                      <ChevronRight size={12} className="opacity-70" />
                    </button>
                    {skinsOpen && (
                      <SkinMenu current={skin} onPick={(id) => { chooseSkin(id); setOpenMenu(null); }} />
                    )}
                  </div>
                ) : item.recent ? (
                  <div
                    key={i}
                    className="relative"
                    onMouseEnter={() => setRecentOpen(true)}
                    onMouseLeave={() => setRecentOpen(false)}
                  >
                    <button
                      className={`w-full flex items-center justify-between px-3 py-1.5 text-left transition-colors duration-75
                        ${recentOpen ? 'bg-logic-accent text-white' : 'hover:bg-logic-accent hover:text-white'}`}
                      onClick={() => setRecentOpen((v) => !v)}
                    >
                      <span>{item.label}</span>
                      <ChevronRight size={12} className="opacity-70" />
                    </button>
                    {recentOpen && (
                      <RecentMenu
                        items={recent}
                        onPick={(r) => {
                          setOpenMenu(null);
                          void confirmLeaveProject().then((ok) => { if (ok) void openRecentProject(r); });
                        }}
                        onClear={() => { void clearRecentProjects(); setRecent([]); }}
                      />
                    )}
                  </div>
                ) : (
                  <button
                    key={i}
                    disabled={item.disabled}
                    className="w-full flex items-center justify-between px-3 py-1.5 text-left
                      hover:bg-logic-accent hover:text-white transition-colors duration-75
                      disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-inherit disabled:cursor-default"
                    onClick={() => { if (!item.disabled) item.action?.(); }}
                  >
                    <span className="flex items-center gap-1.5">
                      {item.checked !== undefined && (
                        <Check size={11} className={item.checked ? 'opacity-100' : 'opacity-0'} />
                      )}
                      {item.label}
                    </span>
                    {item.shortcut && (
                      <span className="text-logic-text-muted ml-4 text-2xs">{item.shortcut}</span>
                    )}
                  </button>
                )
              )}
            </div>
          )}
        </div>
      ))}

      <button
        className="px-3 h-7 flex items-center hover:bg-logic-bg-panel-light transition-colors duration-100 font-medium"
        style={{ color: '#e8e8e8' }}
        onClick={() => { setBounceDialogOpen(true); setOpenMenu(null); }}
        title="Exportar áudio"
      >
        Exportar
      </button>

      <div {...hoverProps('Shows')}>
        <ShowsMenu
          open={openMenu === 'Shows'}
          onToggle={() => setOpenMenu(openMenu === 'Shows' ? null : 'Shows')}
          onClose={() => setOpenMenu(null)}
        />
      </div>

      <div className="flex-1 min-w-0 flex justify-center px-3">
        {saveStatus?.kind === 'error' ? (
          <span className="flex items-center gap-1.5 truncate text-2xs text-logic-lcd-red" role="alert">
            <AlertTriangle size={11} className="shrink-0" />{saveStatus.message}
          </span>
        ) : saveStatus?.kind === 'saving' ? (
          <span className="flex items-center gap-1.5 truncate text-2xs text-logic-text-dim" role="status">
            <Loader2 size={11} className="animate-spin shrink-0" />{saveStatus.message === SAVE_CANCELLING ? SAVE_CANCELLING : 'Salvando...'}
          </span>
        ) : saveWaitingStop ? (
          <span className="flex items-center gap-1.5 truncate text-2xs text-logic-lcd-amber" role="status">
            <span className="w-1.5 h-1.5 rounded-full bg-logic-lcd-amber shrink-0" />{SAVE_WHEN_STOPPED}
          </span>
        ) : saveStatus?.kind === 'saved' ? (
          <span className="flex items-center gap-1.5 truncate text-2xs text-logic-lcd-green" role="status">
            <Check size={11} className="shrink-0" />Salvo
          </span>
        ) : (
          <span className="flex items-center gap-4 min-w-0 text-2xs text-logic-text-muted" title={saveStatus?.message ?? projectName}>
            <span className="truncate">Projeto: <span className="text-logic-text-dim">{projectName}</span></span>
            <span className="truncate">
              Show: <span key={activeShowName} className={`inline-block animate-[fadeIn_200ms_ease-out] ${activeShowId ? 'text-logic-accent' : 'text-logic-text-dim'}`}>{activeShowName}</span>
            </span>
          </span>
        )}
      </div>

      {trialBadge}

      <NetworkModeButton
        broadcast={broadcast} local={local} pendingRequests={pendingRequests}
        onOpenShowManager={() => { onOpenShowManager(); setOpenMenu(null); }}
        onOpenLocal={() => { onOpenLocal(); setOpenMenu(null); }}
        onChoose={(m) => { setOpenMenu(null); modeSwitch.choose(m); }}
      />
      {modeSwitch.dialog}

      <ImportVSDialog open={importOpen} onClose={() => setImportOpen(false)} onOpenAiSeparator={onOpenAiSeparator} />

      {/* Salvar como e Abrir ficam no App (ProjectDialogsHost): a barra de menu fica escondida no
          Modo Show, e a janela precisa abrir lá também (⌘⇧S, ⌘O, aviso de projeto não salvo). */}

      <ProjectBackupsDialog open={backupsOpen} onClose={() => setBackupsOpen(false)} />
    </div>
  );
}

function formatOpenedAt(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? `Hoje, ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
    : d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
}

/** Janelinha ao lado de Visualizar > Skins: cada skin com uma amostra das cores dela. */
function SkinMenu({ current, onPick }: { current: SkinId; onPick: (id: SkinId) => void }) {
  return (
    <div className="absolute left-full top-0 -mt-1 ml-px z-50 w-80 p-1.5 bg-logic-bg-panel border border-logic-border-light shadow-logic-raised rounded animate-[fadeIn_120ms_ease-out]">
      <p className="px-1.5 pt-0.5 pb-1.5 text-2xs uppercase tracking-wider text-logic-text-muted">Aparência do programa</p>
      {SKINS.map((s) => {
        const on = s.id === current;
        const [panel, screen, lit] = s.swatch;
        return (
          <button
            key={s.id}
            className={`group w-full flex items-center gap-2.5 px-1.5 py-1.5 rounded text-left transition-colors duration-75
              ${on ? 'bg-logic-accent/20' : 'hover:bg-logic-accent hover:text-white'}`}
            onClick={() => onPick(s.id)}
            aria-pressed={on}
          >
            {/* amostra: painel, a tela em cima, duas teclas acesas e um medidor */}
            <span className="relative w-14 h-9 shrink-0 rounded-[4px] overflow-hidden border border-black/70" style={{ background: panel }} aria-hidden="true">
              <span className="absolute left-1 right-1 top-1 h-2.5 rounded-[2px]" style={{ background: screen }} />
              <span className="absolute left-1.5 bottom-1 w-2.5 h-3 rounded-[2px]" style={{ background: lit }} />
              <span className="absolute left-5 bottom-1 w-2.5 h-3 rounded-[2px] opacity-60" style={{ background: lit }} />
              <span className="absolute right-1.5 bottom-1 w-1 h-4 rounded-[1px] bg-[#3ee26e]" />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block font-medium">{s.label}</span>
              <span className="block text-2xs leading-tight text-logic-text-muted group-hover:text-white/80">{s.hint}</span>
            </span>
            <Check size={13} className={`shrink-0 ${on ? 'opacity-100 text-logic-accent' : 'opacity-0'}`} />
          </button>
        );
      })}
    </div>
  );
}

function RecentMenu({ items, onPick, onClear }: {
  items: RecentProject[]; onPick: (r: RecentProject) => void; onClear: () => void;
}) {
  return (
    <div className="absolute left-full top-0 -mt-1 ml-px z-50 w-72 py-1 bg-logic-bg-panel border border-logic-border-light shadow-logic-raised rounded animate-[fadeIn_120ms_ease-out]">
      {items.length === 0 ? (
        <p className="px-3 py-2 text-logic-text-muted">Nenhum projeto aberto recentemente.</p>
      ) : (
        <>
          {items.map((r) => (
            <button
              key={r.id}
              className="group w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-logic-accent hover:text-white transition-colors duration-75"
              onClick={() => onPick(r)}
              title={r.label}
            >
              {r.target.kind === 'folder'
                ? <FolderOpen size={12} className="shrink-0 text-logic-accent group-hover:text-white" />
                : <Package size={12} className="shrink-0 text-logic-accent group-hover:text-white" />}
              <span className="flex-1 min-w-0 truncate">{r.name}</span>
              <span className="shrink-0 text-2xs text-logic-text-muted group-hover:text-white/80">{formatOpenedAt(r.openedAt)}</span>
            </button>
          ))}
          <div className="h-px bg-logic-border-dark my-1" />
          <button
            className="w-full px-3 py-1.5 text-left text-logic-text-dim hover:bg-logic-accent hover:text-white transition-colors duration-75"
            onClick={onClear}
          >
            Limpar lista
          </button>
        </>
      )}
    </div>
  );
}

// memo: com as funções do App estáveis, a barra só redesenha quando o que ela mostra muda.
export default memo(MenuBar);
