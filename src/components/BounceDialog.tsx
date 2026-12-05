import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { X, Music, FolderOpen, Info } from 'lucide-react';
import { useStore } from '@/store';
import type { BounceMode } from '@/lib/bounceEngine';
import { exportOpensFinder } from '@/lib/exportTarget';
import { exportFormats, fileManagerName, pickedInShowOrder, songsInShowOrder } from '@/lib/exportRun';
import { ExportRunPanel, useExportRun } from '@/components/ExportRun';

// Escolha do que exportar; o andamento (progresso, disco cheio, pronto, erro) fica no ExportRun.
// O projeto .RPP saiu daqui: fica na janela Salvar Projeto, abaixo dos formatos do VS Stage.
type Step = 'scope' | 'song' | 'mode';

export default function BounceDialog() {
  const open = useStore((s) => s.bounceDialogOpen);
  const close = useStore((s) => s.setBounceDialogOpen);
  const songs = useStore((s) => s.songs);
  const playlistOrder = useStore((s) => s.playlistOrder);

  const [step, setStep] = useState<Step>('scope');
  const [scope, setScope] = useState<'musica' | 'projeto' | null>(null);
  const [songIds, setSongIds] = useState<string[]>([]);
  const run = useExportRun();

  const orderedSongs = useMemo(() => songsInShowOrder(songs, playlistOrder), [songs, playlistOrder]);

  // Esc fecha como o X (exportando, não fecha). Com a janela aberta (aria-modal) os atalhos do
  // programa não rodam por trás: antes o Backspace apagava os clipes selecionados.
  const closeRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.repeat) return;
      e.preventDefault();
      closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;

  const busy = run.phase === 'working';
  // ids marcados na ordem do show, ignorando músicas que saíram do projeto
  const checked = new Set(songIds);
  const pickedIds = pickedInShowOrder(orderedSongs, songIds);
  const fileManager = fileManagerName();
  const multiSongs = scope === 'projeto' || pickedIds.length > 1;
  const toggleSong = (id: string) =>
    setSongIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const allChecked = orderedSongs.length > 0 && pickedIds.length === orderedSongs.length;
  const reset = () => {
    setStep('scope'); setScope(null); setSongIds([]); run.reset();
  };
  const handleClose = () => { if (busy) return; reset(); close(false); };
  closeRef.current = handleClose;

  // Fechar a escolha de pasta sem escolher volta para os formatos (o passo continua 'mode').
  const runBounce = (mode: BounceMode) =>
    run.start({ scope: scope ?? 'projeto', songIds: scope === 'musica' ? pickedIds : undefined, mode }, useStore.getState());

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60" onClick={handleClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Exportar áudio"
        className="bg-logic-bg-panel border border-logic-border-light rounded-lg shadow-2xl w-[520px] max-w-[92vw] p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-semibold tracking-wide">EXPORTAR ÁUDIO</h2>
          {!busy && (
            <button className="p-1 hover:bg-logic-bg-elevated rounded" onClick={handleClose} aria-label="Fechar">
              <X size={16} />
            </button>
          )}
        </div>

        {run.phase === 'idle' && step === 'scope' && (
          <div className="space-y-2">
            <p className="text-xs text-logic-text-muted mb-3">O que você quer exportar?</p>
            <ChoiceButton icon={<Music size={18} className="text-logic-accent" />} title="Exportar música"
              text="Marque uma ou mais músicas e o formato" onClick={() => { setScope('musica'); setStep('song'); }} />
            <ChoiceButton icon={<FolderOpen size={18} className="text-logic-accent" />} title="Exportar projeto inteiro"
              text="Uma pasta com todas as músicas" onClick={() => { setScope('projeto'); setStep('mode'); }} />
          </div>
        )}

        {run.phase === 'idle' && step === 'song' && (
          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-logic-text-muted">Marque as músicas que quer exportar</p>
              {orderedSongs.length > 0 && (
                <button
                  className="text-2xs text-logic-accent hover:underline"
                  onClick={() => setSongIds(allChecked ? [] : orderedSongs.map((s) => s.id))}
                >
                  {allChecked ? 'Desmarcar todas' : 'Marcar todas'}
                </button>
              )}
            </div>
            <div className="max-h-64 overflow-y-auto border border-logic-border-dark rounded">
              {orderedSongs.length === 0 && (
                <div className="p-3 text-xs text-logic-text-muted">Nenhuma música no projeto.</div>
              )}
              {orderedSongs.map((s) => (
                <label
                  key={s.id}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm cursor-pointer select-none hover:bg-logic-bg-elevated border-b border-logic-border-dark last:border-b-0 ${checked.has(s.id) ? 'bg-logic-bg-elevated' : ''}`}
                >
                  <input
                    type="checkbox"
                    className="accent-logic-accent shrink-0"
                    checked={checked.has(s.id)}
                    onChange={() => toggleSong(s.id)}
                  />
                  <span className="truncate">{s.name}</span>
                </label>
              ))}
            </div>
            <div className="flex items-center justify-between gap-2 mt-4">
              <span className="text-xs text-logic-text-muted tabular-nums">
                {pickedIds.length} {pickedIds.length === 1 ? 'marcada' : 'marcadas'}
              </span>
              <div className="flex gap-2">
                <button className="logic-btn" onClick={() => setStep('scope')}>Voltar</button>
                <button className="logic-btn-accent" disabled={pickedIds.length === 0} onClick={() => setStep('mode')}>Continuar</button>
              </div>
            </div>
          </div>
        )}

        {run.phase === 'idle' && step === 'mode' && (
          <div className="space-y-2">
            <p className="text-xs text-logic-text-muted mb-3">Em qual formato?</p>
            {exportOpensFinder() ? (
              <p className="text-2xs text-logic-text-muted mb-1">Ao escolher o formato, o {fileManager} abre para você escolher onde salvar.</p>
            ) : (
              <div className="flex items-start gap-2 p-3 rounded border border-logic-border-dark bg-logic-bg-deep text-xs text-logic-text-muted">
                <Info size={14} className="mt-0.5 shrink-0 text-logic-lcd-amber" />
                <span>
                  Você está usando o app dentro da pré-visualização, então o {fileManager} não pode ser aberto aqui.
                  Os arquivos serão salvos na pasta <strong className="text-logic-text">Downloads</strong> do navegador.
                  Para escolher a pasta, use o app do Mac ou abra em uma aba própria do Chrome ou Edge.
                </span>
              </div>
            )}
            {exportFormats(scope, multiSongs).map((f) => (
              <ChoiceButton key={f.mode} title={f.title} text={f.text} onClick={() => { void runBounce(f.mode); }} />
            ))}
            <p className="text-2xs text-logic-text-muted pt-1">
              O projeto .RPP (Reaper) fica em Arquivo, Salvar Projeto, abaixo dos formatos do VS Stage.
            </p>
            <div className="flex justify-start mt-4">
              <button className="logic-btn" onClick={() => setStep(scope === 'musica' ? 'song' : 'scope')}>Voltar</button>
            </div>
          </div>
        )}

        <ExportRunPanel run={run} onClose={handleClose} onRetry={reset} />
      </div>
    </div>
  );
}

function ChoiceButton({ icon, title, text, onClick }: { icon?: ReactNode; title: string; text: string; onClick: () => void }) {
  return (
    <button
      className="w-full flex items-center gap-3 p-3 rounded border border-logic-border-light hover:bg-logic-bg-elevated hover:border-logic-accent/60 transition-colors text-left"
      onClick={onClick}
    >
      {icon}
      <div>
        <div className="text-sm font-medium">{title}</div>
        <div className="text-xs text-logic-text-muted">{text}</div>
      </div>
    </button>
  );
}
