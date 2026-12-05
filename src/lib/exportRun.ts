// Andamento de uma exportação, sem React: progresso, disco cheio, cancelar, pronto e erro.
// A janela Exportar áudio e o "Projeto .RPP" da janela Salvar Projeto correm o mesmo runExport
// por aqui (src/components/ExportRun.tsx mostra as telas).
import type { BounceMode, DiskFullInfo, ExportProgress, ExportRequest, ExportResult, runExport } from '@/lib/bounceEngine';
import { friendlyError } from '@/lib/friendlyError';
import type { ProjectState } from '@/types';

export type DiskChoice = 'continue' | 'stop';
export type ExportRunPhase = 'idle' | 'working' | 'done' | 'error';

export interface ExportRunView {
  phase: ExportRunPhase;
  progress: ExportProgress | null;
  diskFull: DiskFullInfo | null;
  cancelling: boolean;
  result: ExportResult | null;
  error: string;
}

export interface ExportRunActions {
  /** Roda a exportação. Fechar a escolha de pasta sem escolher volta para 'idle'. */
  start: (req: ExportRequest, state: ProjectState, failMessage?: string) => Promise<void>;
  cancel: () => void;
  answerDisk: (choice: DiskChoice) => void;
  /** Volta para 'idle' (exportando, não faz nada). */
  reset: () => void;
}

export type ExportRun = ExportRunView & ExportRunActions;

export const IDLE_RUN: ExportRunView = { phase: 'idle', progress: null, diskFull: null, cancelling: false, result: null, error: '' };

export const EXPORT_FAIL_MESSAGE = 'Não foi possível exportar o áudio. Tente de novo.';
export const RPP_SAVE_FAIL_MESSAGE = 'Não foi possível salvar o projeto .RPP. Tente de novo.';

export type Exporter = typeof runExport;

/** O andamento de uma exportação (o teste passa um runExport de mentira). */
export function createExportRun(onChange: (view: ExportRunView) => void, exporter: Exporter): ExportRunActions & { readonly view: ExportRunView } {
  let view = IDLE_RUN;
  let cancelled = false;
  let diskResolve: ((c: DiskChoice) => void) | null = null;
  const set = (patch: Partial<ExportRunView>) => {
    view = { ...view, ...patch };
    onChange(view);
  };
  return {
    get view() { return view; },
    async start(req, state, failMessage = EXPORT_FAIL_MESSAGE) {
      if (view.phase === 'working') return;
      cancelled = false;
      set({ ...IDLE_RUN, phase: 'working' });
      try {
        const res = await exporter(req, state, {
          onProgress: (p) => set({ progress: p }),
          onDiskFull: (info) => new Promise<DiskChoice>((resolve) => {
            diskResolve = resolve;
            set({ diskFull: info });
          }),
          cancelled: () => cancelled,
        });
        if (!res) { set({ ...IDLE_RUN }); return; }
        set({ phase: 'done', result: res, diskFull: null });
      } catch (e) {
        console.error('[bounce] erro ao exportar:', e);
        const specific = (e instanceof Error && e.message) ? e.message : '';
        set({ phase: 'error', error: specific || friendlyError(e, failMessage), diskFull: null });
      }
    },
    cancel() {
      cancelled = true;
      set({ cancelling: true });
    },
    answerDisk(choice) {
      const resolve = diskResolve;
      diskResolve = null;
      set({ diskFull: null });
      resolve?.(choice);
    },
    reset() {
      if (view.phase === 'working') return;
      cancelled = false;
      set({ ...IDLE_RUN });
    },
  };
}

/** Textos de cada janela: "exportar" na Exportar áudio, "salvar" no Projeto .RPP da Salvar Projeto. */
export const RUN_TEXTS = {
  export: {
    working: 'Exportando...',
    done: 'Exportação concluída',
    stopped: 'Exportação encerrada',
    cancelled: 'Exportação cancelada',
    paused: 'A exportação está pausada.',
    resume: 'A exportação segue de onde parou.',
  },
  rpp: {
    working: 'Salvando o projeto .RPP...',
    done: 'Projeto .RPP salvo',
    stopped: 'Salvamento do .RPP encerrado',
    cancelled: 'Salvamento do .RPP cancelado',
    paused: 'O salvamento do .RPP está pausado.',
    resume: 'O salvamento segue de onde parou.',
  },
} as const;

export type RunKind = keyof typeof RUN_TEXTS;
export type RunTexts = (typeof RUN_TEXTS)[RunKind];

export interface ExportFormat {
  mode: BounceMode;
  title: string;
  text: string;
}

/**
 * Formatos da janela Exportar áudio. O projeto .RPP saiu daqui (pedido do dono, 05/12): fica na
 * janela Salvar Projeto, abaixo dos formatos do VS Stage.
 */
export function exportFormats(scope: 'musica' | 'projeto' | null, multiSongs: boolean): ExportFormat[] {
  const list: ExportFormat[] = [
    { mode: 'lr', title: 'LR Master', text: multiSongs ? 'Um WAV estéreo por música.' : 'Um único WAV estéreo com o mix final.' },
  ];
  if (multiSongs) {
    list.push({
      mode: 'show-continuo',
      title: 'Show Completo em Áudio Único',
      text: scope === 'projeto'
        ? 'Um único arquivo WAV estéreo com todas as músicas do show em sequência contínua (uma emendada na outra).'
        : 'Um único arquivo WAV estéreo com as músicas marcadas em sequência contínua, na ordem do show.',
    });
  }
  list.push({ mode: 'multipista', title: 'Multipista', text: 'Uma pasta por música com um WAV para cada faixa que tem áudio, com o nome da faixa.' });
  return list;
}

/** Botão "Projeto .RPP" da janela Salvar Projeto. */
export const RPP_SAVE_OPTION = {
  title: 'Projeto .RPP (Reaper)',
  text: 'Uma pasta com o projeto .RPP e os áudios de cada faixa, para abrir no Reaper: as músicas do show uma atrás da outra, com 3 segundos entre elas e uma região de início e fim em cada uma. O Maestro vai como faixa de áudio.',
  note: 'Não troca o projeto do VS Stage: continue salvando nele para guardar o show.',
} as const;

/** O que vai no .RPP da Salvar Projeto: o show inteiro ou só as músicas marcadas (como era na Exportar áudio). */
export type RppPick = 'projeto' | 'musica';

export const RPP_PICKS: { pick: RppPick; label: string }[] = [
  { pick: 'projeto', label: 'Show inteiro' },
  { pick: 'musica', label: 'Músicas marcadas' },
];

/** Texto do botão .RPP conforme a escolha (uma música marcada ou várias, como na Exportar áudio de antes). */
export function rppSaveText(pick: RppPick, picked: number): string {
  if (pick === 'projeto') return RPP_SAVE_OPTION.text;
  return picked > 1
    ? 'Uma pasta com o projeto .RPP e os áudios de cada faixa, para abrir no Reaper: as músicas marcadas uma atrás da outra, na ordem do show, com 3 segundos entre elas e uma região de início e fim em cada uma. O Maestro vai como faixa de áudio.'
    : 'Uma pasta com o projeto .RPP e os áudios de cada faixa da música marcada, para abrir no Reaper, com uma região de início e fim. O Maestro vai como faixa de áudio.';
}

/**
 * O que o "Projeto .RPP" da Salvar Projeto exporta, com o nome digitado na janela.
 * Sem músicas marcadas: o projeto inteiro (as músicas do show ativo, na ordem dele), pasta
 * "<nome> - PROJETO RPP". Com músicas marcadas: só elas, na ordem recebida (pasta "<música> -
 * PROJETO RPP" com uma, "<nome> - MÚSICAS SELECIONADAS - PROJETO RPP" com várias).
 */
export function rppSaveJob(state: ProjectState, projectName: string, songIds?: string[]): { req: ExportRequest; state: ProjectState } {
  const req: ExportRequest = songIds && songIds.length > 0
    ? { scope: 'musica', songIds: [...songIds], mode: 'projeto-rpp' }
    : { scope: 'projeto', mode: 'projeto-rpp' };
  return { req, state: { ...state, projectName } };
}

/** Músicas na ordem do show (playlistOrder); as que não estão nela vão para o fim. */
export function songsInShowOrder<T extends { id: string }>(songs: T[], playlistOrder: string[]): T[] {
  const order = new Map(playlistOrder.map((id, i) => [id, i]));
  return [...songs].sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
}

/** Ids marcados na ordem do show, ignorando músicas que saíram do projeto. */
export function pickedInShowOrder(ordered: { id: string }[], ids: string[]): string[] {
  const checked = new Set(ids);
  return ordered.filter((s) => checked.has(s.id)).map((s) => s.id);
}

/** Pronto do .RPP na Salvar Projeto: volta para os formatos (dá para salvar em pasta ou .vss em seguida). */
export const RPP_BACK_LABEL = 'Voltar aos formatos';
export const RPP_UNSAVED_NOTE = 'As alterações do show ainda não foram salvas no VS Stage: o .RPP é só uma cópia para o Reaper. Para guardar o show, volte aos formatos e salve em pasta ou em arquivo .vss.';

/**
 * Nome do gerenciador de arquivos do sistema, para os textos da exportação: "Finder" no Mac,
 * "Explorador de Arquivos" no Windows (o mesmo código roda nos dois instaladores).
 */
export function fileManagerName(agent: string = systemAgent()): string {
  // "Win32"/"Windows NT"/"Win64"; um /Win/ solto pegaria o "Darwin" de algum agente do Mac
  return /\bWin(?:dows|32|64)\b/i.test(agent) ? 'Explorador de Arquivos' : 'Finder';
}

function systemAgent(): string {
  if (typeof navigator === 'undefined') return '';
  return `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`;
}
