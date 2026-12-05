import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FolderOpen, Package, X, FolderCog, FileCog, FileAudio } from 'lucide-react';
import { hasUnsavedChanges, useStore } from '@/store';
import type { Song } from '@/types';
import { loadOpenedProject } from '@/lib/projectQuickSave';
import { rememberProject } from '@/lib/recentProjects';
import { saveProjectBackup } from '@/lib/projectBackups';
import {
  canChooseSaveLocation,
  isFolderSaveSupported,
  openProjectFile,
  openProjectFolder,
  saveProjectAsFolder,
  saveProjectAsPackage,
  vssFileName,
} from '@/lib/projectSaver';
import { friendlyError } from '@/lib/friendlyError';
import { groupReaperProject, importSongGroups, isImportRunning, pickedPaths } from '@/lib/importManager';
import type { SongGroup } from '@/lib/importManager';
import SongGroupsConfirm from '@/components/SongGroupsConfirm';
import { ExportRunPanel, useExportRun } from '@/components/ExportRun';
import {
  pickedInShowOrder,
  RPP_BACK_LABEL,
  RPP_PICKS,
  RPP_SAVE_FAIL_MESSAGE,
  RPP_SAVE_OPTION,
  RPP_UNSAVED_NOTE,
  rppSaveJob,
  rppSaveText,
  songsInShowOrder,
  type RppPick,
} from '@/lib/exportRun';
import { exportOpensFinder } from '@/lib/exportTarget';

type RppShow = { groups: SongGroup[]; notice?: string; projectName: string };

const folderInputProps = { webkitdirectory: '', directory: '', multiple: true } as Record<string, unknown>;
// fechada (ou em Abrir Projeto) a janela não acompanha as músicas: nada a refazer a cada mudança
const NO_SONGS: Song[] = [];
const NO_ORDER: string[] = [];

interface Props {
  mode: 'save' | 'open' | null;
  onClose: () => void;
}

export default function ProjectDialogs({ mode, onClose }: Props) {
  const setExportProgress = useStore((s) => s.setExportProgress);
  const setProjectName = useStore((s) => s.setProjectName);
  const setSaveTarget = useStore((s) => s.setSaveTarget);
  const markProjectSaved = useStore((s) => s.markProjectSaved);
  const exportMessage = useStore((s) => s.exportProgress?.message);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const controller = useRef<AbortController | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const rppInput = useRef<HTMLInputElement>(null);
  const [rppShow, setRppShow] = useState<RppShow | null>(null);
  const [rppReading, setRppReading] = useState(false);
  // Salvar o projeto em .RPP (Reaper): o mesmo andamento da janela Exportar áudio
  const rppSave = useExportRun();
  const resetRppSave = rppSave.reset;
  const rppSaving = rppSave.phase === 'working';
  // O que vai no .RPP: o show inteiro ou só as músicas marcadas (como era na Exportar áudio)
  const [rppPick, setRppPick] = useState<RppPick>('projeto');
  const [rppSongIds, setRppSongIds] = useState<string[]>([]);
  const songs = useStore((s) => (mode === 'save' ? s.songs : NO_SONGS));
  const playlistOrder = useStore((s) => (mode === 'save' ? s.playlistOrder : NO_ORDER));
  const orderedSongs = useMemo(() => songsInShowOrder(songs, playlistOrder), [songs, playlistOrder]);

  useEffect(() => {
    if (!mode) return;
    setError(null);
    setBusy(false);
    setRppShow(null);
    setRppReading(false);
    resetRppSave();
    setRppPick('projeto');
    setRppSongIds([]);
    setName(useStore.getState().projectName || 'Sem Nome');
  }, [mode, resetRppSave]);

  // Fechar a janela também limpa o andamento do .RPP (salvando, não fecha)
  const closeDialog = () => {
    resetRppSave();
    onClose();
  };
  const closeRef = useRef(closeDialog);
  closeRef.current = closeDialog;

  useEffect(() => {
    if (!mode) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy && !rppSaving) closeRef.current();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [mode, busy, rppSaving]);

  if (!mode) return null;

  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setCancelling(false);
    controller.current = new AbortController();
    setError(null);
    try {
      const doneMessage = await fn();
      setExportProgress({ active: false, message: doneMessage });
      window.setTimeout(() => {
        if (useStore.getState().exportProgress?.message === doneMessage) setExportProgress(null);
      }, 4000);
      onClose();
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') {
        setExportProgress(null);
        onClose();
        return;
      }
      const msg = friendlyError(err, 'A operação não foi concluída. Tente de novo.');
      setError(msg);
      setExportProgress(null);
    } finally {
      controller.current = null;
      setBusy(false);
    }
  };

  const progress = (message: string) => setExportProgress({ active: true, message });

  // Projeto do REAPER: cada região ou marcador vira uma música de um projeto novo.
  const onRppFolder = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    setError(null);
    setRppReading(true);
    try {
      const show = await groupReaperProject(pickedPaths(files));
      if (!show) {
        setError('Não achei arquivo .RPP nessa pasta.');
        return;
      }
      setRppShow(show);
    } catch (err) {
      setError(friendlyError(err, 'Não consegui ler o projeto .RPP. Tente de novo.'));
    } finally {
      setRppReading(false);
    }
  };

  const startRpp = (show: RppShow) => {
    if (isImportRunning()) {
      setError('Já tem uma importação em andamento. Espere terminar ou cancele antes de abrir o projeto .RPP.');
      return;
    }
    // só agora o projeto atual é trocado: cancelar antes disso não apaga nada
    useStore.getState().newProject();
    setProjectName(show.projectName);
    onClose();
    void importSongGroups(show.groups);
  };

  const projectName = name.trim() || 'Sem Nome';
  const load = loadOpenedProject;

  const title = mode === 'save' ? 'Salvar Projeto' : 'Abrir Projeto';
  const folderSaveSupported = mode === 'open' || isFolderSaveSupported();
  const chooseLocation = canChooseSaveLocation();
  // salvando em .RPP (ou já terminou): a janela mostra só o andamento, como na Exportar áudio
  const rppActive = mode === 'save' && rppSave.phase !== 'idle';
  const rppPicked = pickedInShowOrder(orderedSongs, rppSongIds);
  const rppNeedsSongs = rppPick === 'musica' && rppPicked.length === 0;
  const saveRpp = () => {
    if (rppNeedsSongs) return;
    setError(null);
    const job = rppSaveJob(useStore.getState(), projectName, rppPick === 'musica' ? rppPicked : undefined);
    void rppSave.start(job.req, job.state, RPP_SAVE_FAIL_MESSAGE);
  };
  // Pronto: o .RPP não salva o show no VS Stage. Com alteração pendente (inclusive quando a janela
  // abriu pelo "Salvar alterações?" de fechar ou trocar de projeto), o botão aceso volta aos formatos.
  const vsUnsaved = rppSave.phase === 'done' && hasUnsavedChanges(useStore.getState());
  const rppBack = { label: RPP_BACK_LABEL, onClick: resetRppSave, primary: vsUnsaved, note: vsUnsaved ? RPP_UNSAVED_NOTE : undefined };

  return (
    <div className="fixed inset-0 z-[220] flex items-center justify-center bg-black/60">
      {/* aria-modal: nenhum atalho do programa roda por trás (o Esc fecha só esta janela, sem sair do Modo Show) */}
      {/* com a lista de marcar do .RPP aberta, a janela pode passar da altura da tela: os formatos rolam, o título e o rodapé ficam */}
      <div role="dialog" aria-modal="true" aria-label={title} className="w-[560px] max-w-[92vw] max-h-[94vh] flex flex-col bg-logic-bg-panel border border-logic-border-light shadow-logic-raised rounded">
        <div className="flex items-center justify-between px-4 py-3 border-b border-logic-border-dark">
          <h2 className="text-sm font-medium text-logic-text">{title}</h2>
          <button
            className="w-6 h-6 flex items-center justify-center text-logic-text-dim hover:text-logic-text hover:bg-logic-bg-panel-light rounded transition-colors disabled:opacity-40"
            onClick={closeDialog}
            disabled={busy || rppSaving}
            aria-label="Fechar"
          >
            <X size={14} />
          </button>
        </div>

        {mode === 'save' && !rppActive && (
          <div className="px-4 pt-4">
            <label className="block text-[11px] text-logic-text-dim mb-1.5" htmlFor="vs-project-name">Nome do projeto</label>
            <input
              id="vs-project-name"
              className="w-full px-2.5 py-1.5 text-xs rounded bg-logic-bg-deep border border-logic-border-dark text-logic-text focus:outline-none focus:border-logic-accent transition-colors"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={busy}
              maxLength={120}
              autoFocus
            />
          </div>
        )}

        {mode === 'open' && (
          <input ref={rppInput} type="file" className="hidden" onChange={(e) => void onRppFolder(e)} {...folderInputProps} />
        )}

        {rppActive ? (
          <div className="p-4">
            <ExportRunPanel run={rppSave} kind="rpp" onClose={closeDialog} onRetry={resetRppSave} back={rppBack} />
          </div>
        ) : mode === 'open' && rppShow ? (
          <div className="p-4">
            <SongGroupsConfirm
              groups={rppShow.groups}
              notice={rppShow.notice}
              intro={(count) => `Projeto "${rppShow.projectName}": cria um projeto novo com ${count}, nesta ordem:`}
              confirmLabel={(count) => `Criar projeto com ${count}`}
              cancelLabel="Voltar"
              onCancel={() => { setRppShow(null); setError(null); }}
              onConfirm={() => startRpp(rppShow)}
            />
          </div>
        ) : (
        <div className="p-4 grid grid-cols-2 gap-3 min-h-0 overflow-y-auto">
          {mode === 'save' && <SectionLabel>Formatos do VS Stage</SectionLabel>}
          <button
            className="group flex flex-col items-start gap-2 p-4 rounded border border-logic-border-light bg-logic-bg-elevated hover:bg-logic-bg-panel-light transition-colors text-left disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={busy || !folderSaveSupported}
            onClick={() => run(async () => {
              if (mode === 'save') {
                const saved = useStore.getState();
                void saveProjectBackup(saved);
                const target = await saveProjectAsFolder(saved, projectName, progress, controller.current?.signal);
                setProjectName(projectName);
                setSaveTarget(target);
                markProjectSaved({ ...saved, projectName });
                void rememberProject(projectName, target);
                return `Projeto "${projectName}" salvo em pasta.`;
              }
              return load(await openProjectFolder(progress));
            })}
          >
            <div className="flex items-center gap-2 text-logic-accent">
              {mode === 'save' ? <FolderCog size={18} /> : <FolderOpen size={18} />}
              <span className="text-sm font-medium text-logic-text">
                {mode === 'save' ? 'Salvar em pasta' : 'Abrir pasta'}
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-logic-text-dim">
              {mode === 'save'
                ? 'Cria uma pasta com o arquivo do projeto e todos os áudios em WAV sem compressão, organizados por música e nomeados pelas tracks.'
                : 'Aponte para a pasta do projeto. O programa carrega o arquivo e todos os áudios de dentro dela.'}
            </p>
            {!folderSaveSupported && (
              <p className="text-[10px] text-logic-lcd-amber">
                Disponível com o VS Stage aberto em janela própria (Chrome, Edge, Arc ou Brave).
              </p>
            )}
          </button>

          <button
            className="group flex flex-col items-start gap-2 p-4 rounded border border-logic-border-light bg-logic-bg-elevated hover:bg-logic-bg-panel-light transition-colors text-left disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={busy}
            onClick={() => run(async () => {
              if (mode === 'save') {
                const saved = useStore.getState();
                void saveProjectBackup(saved);
                const { target, missingCount } = await saveProjectAsPackage(saved, projectName, progress, controller.current?.signal);
                setProjectName(projectName);
                setSaveTarget(target);
                markProjectSaved({ ...saved, projectName });
                void rememberProject(projectName, target);
                if (missingCount > 0) {
                  return `Projeto "${projectName}" salvo! Aviso: ${missingCount} ${missingCount === 1 ? 'áudio estava indisponível' : 'áudios estavam indisponíveis'} e foi(ram) salvo(s) sem o arquivo.`;
                }
                return target
                  ? `Projeto "${projectName}" salvo.`
                  : `"${vssFileName(projectName)}" salvo na pasta Downloads.`;
              }
              return load(await openProjectFile(progress));
            })}
          >
            <div className="flex items-center gap-2 text-logic-accent">
              {mode === 'save' ? <FileCog size={18} /> : <Package size={18} />}
              <span className="text-sm font-medium text-logic-text">
                {mode === 'save' ? 'Arquivo único .vss' : 'Abrir arquivo .vss'}
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-logic-text-dim">
              {mode === 'save'
                ? `Guarda o projeto e todos os áudios originais sem perda de qualidade em um só arquivo ${vssFileName(projectName)}. Prático para levar ou enviar.`
                : 'Abra um projeto compacto .vss com todos os áudios dentro.'}
            </p>
            {mode === 'save' && !chooseLocation && (
              <p className="text-[10px] text-logic-text-muted">
                O arquivo será salvo na sua pasta Downloads.
              </p>
            )}
          </button>

          {/* Projeto do Reaper: veio da janela Exportar áudio (pedido do dono, 05/12), abaixo dos formatos do VS Stage */}
          {mode === 'save' && (
            <>
              <SectionLabel>Para abrir no Reaper</SectionLabel>
              {/* show inteiro ou só as músicas marcadas, como era na Exportar áudio */}
              <div className="col-span-2 flex items-center gap-2" role="radiogroup" aria-label="O que vai no projeto .RPP">
                {RPP_PICKS.map(({ pick, label }) => (
                  <button
                    key={pick}
                    type="button"
                    role="radio"
                    aria-checked={rppPick === pick}
                    className={`console-key h-7 px-3 text-[11px] disabled:opacity-50 ${rppPick === pick ? 'is-lit-amber' : ''}`}
                    disabled={busy}
                    onClick={() => setRppPick(pick)}
                  >
                    {label}
                  </button>
                ))}
                {rppPick === 'musica' && orderedSongs.length > 0 && (
                  <span className="ml-auto flex items-center gap-2 text-[11px] text-logic-text-dim">
                    <span className="tabular-nums">{rppPicked.length} {rppPicked.length === 1 ? 'marcada' : 'marcadas'}</span>
                    <button
                      type="button"
                      className="text-logic-accent hover:underline disabled:opacity-50"
                      disabled={busy}
                      onClick={() => setRppSongIds(rppPicked.length === orderedSongs.length ? [] : orderedSongs.map((s) => s.id))}
                    >
                      {rppPicked.length === orderedSongs.length ? 'Desmarcar todas' : 'Marcar todas'}
                    </button>
                  </span>
                )}
              </div>
              {rppPick === 'musica' && (
                <RppSongPicker songs={orderedSongs} picked={rppPicked} disabled={busy} onChange={setRppSongIds} />
              )}
              <button
                className="col-span-2 group flex flex-col items-start gap-2 p-4 rounded border border-logic-border-light bg-logic-bg-elevated hover:bg-logic-bg-panel-light transition-colors text-left disabled:opacity-50 disabled:cursor-not-allowed"
                disabled={busy || rppNeedsSongs}
                onClick={saveRpp}
              >
                <div className="flex items-center gap-2 text-logic-accent">
                  <FileAudio size={18} />
                  <span className="text-sm font-medium text-logic-text">{RPP_SAVE_OPTION.title}</span>
                </div>
                <p className="text-[11px] leading-relaxed text-logic-text-dim">{rppSaveText(rppPick, rppPicked.length)}</p>
                <p className="text-[10px] text-logic-text-muted">
                  {RPP_SAVE_OPTION.note}
                  {!exportOpensFinder() && ' Aqui no navegador, a pasta vai em .zip para a pasta Downloads.'}
                </p>
                {rppNeedsSongs && (
                  <p className="text-[10px] text-logic-lcd-amber">Marque ao menos uma música acima.</p>
                )}
              </button>
            </>
          )}

          {mode === 'open' && (
            <button
              className="col-span-2 group flex flex-col items-start gap-2 p-4 rounded border border-logic-border-light bg-logic-bg-elevated hover:bg-logic-bg-panel-light transition-colors text-left disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={busy || rppReading}
              onClick={() => rppInput.current?.click()}
            >
              <div className="flex items-center gap-2 text-logic-accent">
                <FileAudio size={18} />
                <span className="text-sm font-medium text-logic-text">Abrir projeto .RPP</span>
              </div>
              <p className="text-[11px] leading-relaxed text-logic-text-dim">
                {rppReading
                  ? 'Lendo o projeto .RPP...'
                  : 'Escolha a pasta do projeto (a que tem o arquivo .RPP). Cada região ou marcador do show vira uma música, já com os cortes e o andamento.'}
              </p>
            </button>
          )}
        </div>
        )}

        {busy && exportMessage && (
          <div className="mx-4 mb-3 flex items-center gap-2 text-[11px] text-logic-text-dim">
            <div className="w-2 h-2 rounded-full bg-logic-accent animate-pulse flex-shrink-0" />
            <span className="truncate">{exportMessage}</span>
          </div>
        )}

        {error && (
          <div className="mx-4 mb-3 px-3 py-2 bg-logic-lcd-red/15 border border-logic-lcd-red/40 rounded text-[11px] text-logic-lcd-red">
            {error}
          </div>
        )}

        {/* salvando em .RPP, os botões ficam no andamento (Cancelar, Fechar, Tentar de novo) */}
        {!rppActive && (
          <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-logic-border-dark">
            <button
              className="px-3 py-1.5 text-xs rounded bg-logic-bg-deep text-logic-text border border-logic-border-dark hover:bg-logic-bg-panel-light transition-colors disabled:opacity-50"
              onClick={() => { if (busy) { controller.current?.abort(); setCancelling(true); } else closeDialog(); }}
              disabled={busy && (mode !== 'save' || cancelling)}
            >
              {busy ? (cancelling ? 'Cancelando...' : 'Cancelar salvamento') : 'Cancelar'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Lista de marcar do .RPP (músicas na ordem do show), a mesma da Exportar áudio. */
function RppSongPicker({ songs, picked, disabled, onChange }: { songs: Song[]; picked: string[]; disabled: boolean; onChange: (ids: string[]) => void }) {
  const checked = new Set(picked);
  return (
    <div className="col-span-2 max-h-36 overflow-y-auto rounded border border-logic-border-dark bg-logic-bg-deep" role="group" aria-label="Músicas do projeto .RPP">
      {songs.length === 0 && (
        <div className="p-3 text-[11px] text-logic-text-dim">Nenhuma música no projeto.</div>
      )}
      {songs.map((s) => (
        <label
          key={s.id}
          className={`w-full flex items-center gap-2.5 px-3 py-1.5 text-xs cursor-pointer select-none hover:bg-logic-bg-elevated border-b border-logic-border-dark last:border-b-0 ${checked.has(s.id) ? 'bg-logic-bg-elevated text-logic-text' : 'text-logic-text-dim'}`}
        >
          <input
            type="checkbox"
            className="accent-logic-accent shrink-0"
            checked={checked.has(s.id)}
            disabled={disabled}
            onChange={() => onChange(checked.has(s.id) ? picked.filter((id) => id !== s.id) : [...picked, s.id])}
          />
          <span className="truncate">{s.name}</span>
        </label>
      ))}
    </div>
  );
}

/** Título de grupo da janela Salvar Projeto (formatos do VS Stage; Reaper). */
function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="col-span-2 flex items-center gap-2 -mb-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-logic-text-dim">
      <span className="w-1.5 h-1.5 rounded-full bg-logic-lcd-amber/80 shrink-0" aria-hidden />
      <span>{children}</span>
      <span className="h-px flex-1 bg-logic-border-dark" aria-hidden />
    </div>
  );
}
