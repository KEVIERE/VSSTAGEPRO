// Telas do andamento de uma exportação (progresso, disco cheio, cancelar, pronto, erro). Usadas
// pela janela Exportar áudio e pelo "Projeto .RPP" da janela Salvar Projeto: as duas correm o
// mesmo runExport (src/lib/exportRun.ts) e mostram as mesmas telas.
import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, AlertTriangle, HardDrive, FolderSearch, RefreshCw } from 'lucide-react';
import { runExport, type DiskFullInfo, type ExportProgress, type ExportResult } from '@/lib/bounceEngine';
import { formatBytes } from '@/lib/exportTarget';
import { createExportRun, fileManagerName, IDLE_RUN, RUN_TEXTS, type ExportRun, type ExportRunView, type RunKind, type RunTexts } from '@/lib/exportRun';

export function useExportRun(): ExportRun {
  const [view, setView] = useState<ExportRunView>(IDLE_RUN);
  const ctl = useRef<ReturnType<typeof createExportRun> | null>(null);
  if (!ctl.current) ctl.current = createExportRun(setView, runExport);
  const { start, cancel, answerDisk, reset } = ctl.current;
  return { ...view, start, cancel, answerDisk, reset };
}

/**
 * Botão extra da tela de pronto (o .RPP da Salvar Projeto volta aos formatos em vez de só fechar).
 * primary: ele fica aceso e o Fechar apagado; note: aviso logo acima dos botões.
 */
export interface RunBack {
  label: string;
  onClick: () => void;
  primary?: boolean;
  note?: string;
}

/** Telas do andamento (nada em 'idle'). */
export function ExportRunPanel({ run, kind = 'export', onClose, onRetry, back }: { run: ExportRun; kind?: RunKind; onClose: () => void; onRetry: () => void; back?: RunBack }) {
  const texts = RUN_TEXTS[kind];
  if (run.phase === 'working') {
    return run.diskFull
      ? <DiskFullView info={run.diskFull} texts={texts} onStop={() => run.answerDisk('stop')} onContinue={() => run.answerDisk('continue')} />
      : <WorkingView progress={run.progress} cancelling={run.cancelling} texts={texts} onCancel={run.cancel} />;
  }
  if (run.phase === 'done' && run.result) return <DoneView result={run.result} texts={texts} onClose={onClose} back={back} />;
  if (run.phase === 'error') {
    return (
      <div className="py-2">
        <div className="flex items-start gap-3 mb-5">
          <AlertTriangle size={20} className="shrink-0 text-red-400 mt-0.5" />
          <div className="text-sm text-logic-text leading-relaxed">{run.error}</div>
        </div>
        <div className="flex justify-end gap-2">
          <button className="logic-btn" onClick={onRetry}>Tentar de novo</button>
          <button className="logic-btn-accent" onClick={onClose}>Fechar</button>
        </div>
      </div>
    );
  }
  return null;
}

function ProgressBar({ fraction, tone = 'accent' }: { fraction: number; tone?: 'accent' | 'amber' }) {
  const pct = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
  return (
    <div className="h-2.5 w-full rounded-full bg-logic-bg-deep border border-logic-border-dark overflow-hidden">
      <div
        className={`h-full rounded-full transition-[width] duration-500 ease-out ${tone === 'amber' ? 'bg-logic-lcd-amber' : 'bg-logic-accent'}`}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function WorkingView({ progress, cancelling, texts, onCancel }: { progress: ExportProgress | null; cancelling: boolean; texts: RunTexts; onCancel: () => void }) {
  const pct = Math.round((progress?.fraction ?? 0) * 100);
  return (
    <div className="py-2">
      <div className="flex items-baseline justify-between mb-2">
        <span className="text-sm font-medium">{progress ? texts.working : `Escolha no ${fileManagerName()} onde salvar...`}</span>
        <span className="text-sm tabular-nums text-logic-accent font-semibold">{pct}%</span>
      </div>
      <ProgressBar fraction={progress?.fraction ?? 0} />
      <div className="mt-3 min-h-[40px] text-xs text-logic-text-muted leading-relaxed">
        {progress && (
          <>
            <div className="truncate text-logic-text">{progress.label}</div>
            <div>
              {progress.saved} de {progress.total} {progress.total === 1 ? 'arquivo salvo' : 'arquivos salvos'} · {progress.location}
            </div>
          </>
        )}
      </div>
      <div className="flex justify-end mt-4">
        <button className="logic-btn" disabled={cancelling} onClick={onCancel}>
          {cancelling ? 'Cancelando ao fim da faixa atual...' : 'Cancelar'}
        </button>
      </div>
    </div>
  );
}

function DiskFullView({ info, texts, onStop, onContinue }: { info: DiskFullInfo; texts: RunTexts; onStop: () => void; onContinue: () => void }) {
  const [free, setFree] = useState<number | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let alive = true;
    const check = async () => {
      setChecking(true);
      const v = await info.checkFree().catch(() => null);
      if (alive) { setFree(v); setChecking(false); }
    };
    check();
    const t = window.setInterval(check, 3000);
    return () => { alive = false; window.clearInterval(t); };
  }, [info]);

  const enough = free !== null && free > info.needed * 1.05;
  return (
    <div className="py-1">
      <div className="flex items-start gap-3 mb-4">
        <div className="shrink-0 w-10 h-10 rounded-full bg-logic-lcd-amber/15 flex items-center justify-center">
          <HardDrive size={20} className="text-logic-lcd-amber" />
        </div>
        <div>
          <div className="text-sm font-semibold mb-1">O disco ficou sem espaço</div>
          <div className="text-xs text-logic-text-muted leading-relaxed">
            {texts.paused} Já foram salvos {info.saved} de {info.total} arquivos.
            O próximo, <span className="text-logic-text">{info.file}</span>, precisa de cerca de {formatBytes(info.needed)}.
          </div>
        </div>
      </div>

      <ProgressBar fraction={info.total ? info.saved / info.total : 0} tone="amber" />

      <div className="mt-4 p-3 rounded border border-logic-border-dark bg-logic-bg-deep text-xs leading-relaxed">
        <div className="flex items-center justify-between mb-1">
          <span className="text-logic-text-muted">Espaço livre agora</span>
          <span className="flex items-center gap-1.5 tabular-nums font-semibold">
            {checking && <RefreshCw size={11} className="animate-spin text-logic-text-muted" />}
            <span className={enough ? 'text-emerald-400' : 'text-logic-lcd-amber'}>
              {free === null ? 'não disponível' : formatBytes(free)}
            </span>
          </span>
        </div>
        <div className="text-logic-text-muted">
          {enough
            ? 'Já há espaço suficiente para o próximo arquivo. Clique em Continuar.'
            : `Apague arquivos que não usa ou esvazie a Lixeira e clique em Continuar. ${texts.resume}`}
        </div>
      </div>

      <p className="mt-3 text-2xs text-logic-text-muted">
        Encerrar mantém os arquivos que já foram salvos. O arquivo que estava sendo gravado é apagado, para não ficar pela metade.
      </p>

      <div className="flex justify-end gap-2 mt-4">
        <button className="logic-btn" onClick={onStop}>Encerrar</button>
        <button className="logic-btn-accent" onClick={onContinue}>Continuar</button>
      </div>
    </div>
  );
}

function DoneView({ result, texts, onClose, back }: { result: ExportResult; texts: RunTexts; onClose: () => void; back?: RunBack }) {
  const complete = result.status === 'done';
  const title = complete ? texts.done : result.status === 'stopped' ? texts.stopped : texts.cancelled;
  const files = `${result.saved} ${result.saved === 1 ? 'arquivo' : 'arquivos'}`;
  const songsText = result.songsTotal > 1 ? ` de ${result.songsSaved} ${result.songsSaved === 1 ? 'música' : 'músicas'}` : '';

  return (
    <div className="py-1">
      <div className="flex flex-col items-center text-center mb-5">
        <div className={`w-14 h-14 rounded-full flex items-center justify-center mb-3 animate-[fadeIn_.3s_ease-out] ${complete ? 'bg-emerald-500/15' : 'bg-logic-lcd-amber/15'}`}>
          {complete
            ? <CheckCircle2 size={30} className="text-emerald-400" />
            : <AlertTriangle size={28} className="text-logic-lcd-amber" />}
        </div>
        <div className="text-base font-semibold mb-1">{title}</div>
        <div className="text-xs text-logic-text-muted leading-relaxed max-w-[400px]">
          {complete
            ? `${files}${songsText} salvos em ${result.location}.`
            : `Foram salvos ${result.saved} de ${result.total} arquivos em ${result.location}.`}
        </div>
      </div>

      {result.incomplete.length > 0 && (
        <SongList title="Ficaram faltando (total ou em parte)" names={result.incomplete} />
      )}
      {result.empty.length > 0 && (
        <SongList title="Sem áudio para exportar" names={result.empty} />
      )}

      {back?.note && (
        <div className="flex items-start gap-2 p-3 rounded border border-logic-border-dark bg-logic-bg-deep text-xs text-logic-text-muted leading-relaxed">
          <span className="console-led is-on-amber shrink-0 mt-1.5" aria-hidden />
          <span>{back.note}</span>
        </div>
      )}

      <div className="flex justify-end gap-2 mt-4">
        {result.reveal && (
          <button className="logic-btn flex items-center gap-1.5" onClick={() => { result.reveal?.().catch(() => {}); }}>
            <FolderSearch size={14} /> Mostrar no {fileManagerName()}
          </button>
        )}
        {back && (
          <button className={back.primary ? 'logic-btn-accent' : 'logic-btn'} onClick={back.onClick}>{back.label}</button>
        )}
        <button className={back?.primary ? 'logic-btn' : 'logic-btn-accent'} onClick={onClose}>Fechar</button>
      </div>
    </div>
  );
}

function SongList({ title, names }: { title: string; names: string[] }) {
  return (
    <div className="mb-3">
      <div className="text-2xs uppercase tracking-wide text-logic-text-muted mb-1">{title}</div>
      <div className="max-h-28 overflow-y-auto rounded border border-logic-border-dark bg-logic-bg-deep">
        {names.map((n, i) => (
          <div key={`${n}-${i}`} className="px-3 py-1.5 text-xs border-b border-logic-border-dark last:border-b-0 truncate">{n}</div>
        ))}
      </div>
    </div>
  );
}
