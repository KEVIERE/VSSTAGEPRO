// PDF do show: quem pede a janela (menu Arquivo, linha do show no menu de shows, atalho) e a saída
// do arquivo. A janela só salva o PDF, nunca imprime (a pessoa imprime depois onde quiser). No
// programa (Electron) o PDF sai do printToPDF numa janela escondida e é gravado onde a pessoa
// escolher. Fora do programa (editor no navegador) ou num programa antigo sem o PDF, o "Salvar
// PDF" fica apagado com o motivo escrito.
import type { ShowPdfResult } from './showPdfRuntime.ts';

// ---------- pedido de abrir a janela ----------

/** Pedido da linha "Show Padrão" do menu de shows: a sequência original do projeto. */
export const SHOW_PDF_DEFAULT = '__show-padrao__';

export interface ShowPdfRequest {
  /** null = o show ativo (a sequência viva da Playlist); SHOW_PDF_DEFAULT = o Show Padrão. */
  showId: string | null;
  /** Muda a cada pedido: abrir de novo recomeça a janela. */
  seq: number;
}

let current: ShowPdfRequest | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => { for (const cb of [...listeners]) cb(); };

export function openShowPdf(showId: string | null = null): void {
  seq += 1;
  current = { showId, seq };
  emit();
}

export function closeShowPdf(): void {
  if (!current) return;
  current = null;
  emit();
}

export function showPdfRequest(): ShowPdfRequest | null {
  return current;
}

export function subscribeShowPdf(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

// ---------- nome da banda guardado neste computador ----------

const BAND_KEY = 'vs-stage:pdf-band-name';

export function loadBandName(): string {
  try { return localStorage.getItem(BAND_KEY) ?? ''; } catch { return ''; }
}

export function saveBandName(name: string): void {
  try {
    if (name.trim()) localStorage.setItem(BAND_KEY, name);
    else localStorage.removeItem(BAND_KEY);
  } catch {
    // sem localStorage (janela privada): só não lembra na próxima vez
  }
}

// ---------- saída ----------

type WriteResult = { ok: true } | { ok: false; code: string };

/** O que a janela escondida do PDF devolve (desktop/showPdf.js). */
export interface DesktopPdfRender {
  data: Uint8Array;
  /** Folhas do PDF de verdade (contadas no arquivo que saiu). */
  pages: number;
  sheets: number;
  scale: number;
  cols: number;
  head: number;
  /** Que item vai em qual coluna de qual folha: a prévia monta igual. */
  plan: number[][][];
  splitBlocks?: boolean;
  overflow?: boolean;
}

export interface DesktopPdf {
  exportPickFile: (name: string, kind?: 'wav' | 'pdf') => Promise<{ id: string; path: string; name: string } | null>;
  exportWrite: (id: string, rel: string, data: ArrayBuffer | Uint8Array) => Promise<WriteResult>;
  exportReveal: (id: string, rel: string) => Promise<void>;
  showPdfRender: (html: string) => Promise<DesktopPdfRender>;
}

/** Motivo do "Salvar PDF" apagado no editor aberto no navegador. */
export const PDF_SAVE_ONLY_DESKTOP = 'Salvar PDF só no programa VS Stage do computador.';
/** Motivo do "Salvar PDF" apagado num programa antigo (sem a janela que gera o PDF). */
export const PDF_SAVE_OLD_DESKTOP = 'Atualize o programa VS Stage para salvar o PDF.';

/**
 * Quem salva o PDF a partir do window.vsDesktop: o programa do Mac/Windows com o PDF, ou o motivo
 * de não dar para salvar aqui (nada de cair na impressão do navegador).
 */
export type PdfSaver = { pdf: DesktopPdf; reason: null } | { pdf: null; reason: string };

export function pdfSaver(vsDesktop: unknown): PdfSaver {
  const d = (vsDesktop && typeof vsDesktop === 'object' ? vsDesktop : null) as Partial<DesktopPdf> | null;
  if (!d) return { pdf: null, reason: PDF_SAVE_ONLY_DESKTOP };
  const ok = typeof d.showPdfRender === 'function' && typeof d.exportPickFile === 'function'
    && typeof d.exportWrite === 'function';
  return ok ? { pdf: d as DesktopPdf, reason: null } : { pdf: null, reason: PDF_SAVE_OLD_DESKTOP };
}

/** O pdfSaver desta tela (lê o window.vsDesktop que o programa põe). */
export function showPdfSaver(): PdfSaver {
  return pdfSaver((window as unknown as { vsDesktop?: unknown }).vsDesktop);
}

export interface SavedPdf {
  id: string;
  name: string;
  path: string;
  pages: number;
}

const WRITE_ERRORS: Record<string, string> = {
  disk_full: 'Não há espaço no disco para salvar o PDF. Libere espaço ou escolha outro disco.',
  EACCES: 'O computador não deu permissão para salvar nessa pasta. Escolha outra pasta.',
  EPERM: 'O computador não deu permissão para salvar nessa pasta. Escolha outra pasta.',
  EROFS: 'Esse disco só permite leitura. Escolha outro disco ou pasta.',
  ENOENT: 'A pasta escolhida não foi encontrada. Se era um HD externo, confira se ele continua conectado.',
  EBUSY: 'O arquivo está aberto em outro programa. Feche-o e tente de novo.',
};

/**
 * Escolhe onde salvar e grava o PDF que a prévia já gerou (o mesmo arquivo cujas folhas a janela
 * mostra: nada é montado de novo). null = a pessoa cancelou.
 */
export async function saveShowPdfDesktop(d: DesktopPdf, pdf: { data: Uint8Array; pages: number }, fileName: string): Promise<SavedPdf | null> {
  const picked = await d.exportPickFile(fileName, 'pdf');
  if (!picked) return null;
  const r = await d.exportWrite(picked.id, picked.name, pdf.data);
  if (!r.ok) throw new Error(WRITE_ERRORS[r.code] ?? `Não foi possível salvar o PDF (código ${r.code}).`);
  return { id: picked.id, name: picked.name, path: picked.path, pages: pdf.pages };
}

/** Quadro escondido fora da tela (com tamanho: a página precisa medir as linhas). Só roda o script. */
function hiddenFrame(): HTMLIFrameElement {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('tabindex', '-1');
  frame.title = 'PDF do show';
  frame.style.cssText = 'position:fixed;left:-12000px;top:0;width:826px;height:1200px;border:0;opacity:0;pointer-events:none;';
  return frame;
}

/**
 * Sem o programa (só a prévia): a página do PDF mede e decide as folhas num quadro escondido e
 * devolve o resultado (letra, colunas e a distribuição que a prévia monta).
 */
export function measureShowPdfInBrowser(html: string, token: string, timeoutMs = 60000): Promise<ShowPdfResult> {
  return new Promise((resolve, reject) => {
    const frame = hiddenFrame();
    let timer = 0;
    const finish = (res: ShowPdfResult | null, err?: Error) => {
      window.removeEventListener('message', onMessage);
      window.clearTimeout(timer);
      frame.remove();
      if (res) resolve(res); else reject(err ?? new Error('pdf_sem_resposta'));
    };
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.contentWindow) return;
      const data = e.data as { type?: string; token?: string; result?: ShowPdfResult } | null;
      if (!data || data.type !== 'vs-show-pdf' || data.token !== token || !data.result) return;
      finish(data.result);
    };
    window.addEventListener('message', onMessage);
    timer = window.setTimeout(() => finish(null, new Error('pdf_tempo_esgotado')), timeoutMs);
    frame.srcdoc = html;
    document.body.appendChild(frame);
  });
}
