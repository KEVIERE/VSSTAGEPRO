import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FileText, FolderOpen, Loader2, X } from 'lucide-react';
import { useStore } from '@/store';
import { activeShowName, DEFAULT_SHOW_NAME } from '@/lib/shows';
import { inactiveShowList, showPdfDoc, showPdfFileName, type ShowPdfDoc } from '@/lib/showPdfData';
import {
  buildShowPdfHtml, canGrow, canShrink, scaleLabel, stepScale, type ShowPdfLayout, type ShowPdfResult,
} from '@/lib/showPdf';
import {
  loadBandName, measureShowPdfInBrowser, saveBandName, saveShowPdfDesktop, showPdfSaver,
  SHOW_PDF_DEFAULT, type SavedPdf,
} from '@/lib/showPdfExport';
import { friendlyError } from '@/lib/friendlyError';
// a logo oficial solta (sem o quadrado do ícone), embutida no PDF
import logoSvg from '../../public/logo-solta.svg?raw';

interface Props {
  /** null = o show ativo; SHOW_PDF_DEFAULT = a sequência original do projeto (Show Padrão). */
  showId: string | null;
  onClose: () => void;
}

/** Largura do documento na prévia: a folha A4 (794 px) e a margem cinza de 16 px dos dois lados. */
const DOC_W = 826;
const DOC_H_ONE = 1155;
/** Altura de uma folha na prévia com o vão entre folhas (papel A4 de 1123 px e 16 px de vão). */
const SHEET_STEP = 1139;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Folhas montadas para um pedido da prévia. No programa vêm da janela escondida que gera o PDF
 * (com o próprio PDF, já contado); fora dele (só prévia, sem salvar), de um quadro escondido que
 * mede igual.
 */
interface Paged {
  key: string;
  doc: ShowPdfDoc;
  result: ShowPdfResult;
  /** O PDF pronto (programa do Mac/Windows): é ele que vai para o arquivo ao salvar. */
  data: Uint8Array | null;
}

/** Quadro da prévia: o novo monta escondido e só aparece quando as folhas dele ficam prontas. */
interface Frame {
  key: string;
  html: string;
  ready: boolean;
  height: number;
  error: boolean;
}

const failedResult = (msg: string): ShowPdfResult => ({
  pages: 0, sheets: 0, scale: 1, cols: 1, head: 1, plan: [], splitBlocks: false, overflow: false, height: 0, dpr: 1, error: msg,
});

/**
 * Janela "Exportar PDF do show": nome do show e da banda, letra (automática ou A−/A+), a prévia
 * das folhas e o "Salvar PDF" (só salva o arquivo; a pessoa imprime depois onde quiser). A conta
 * das folhas sai de onde sai o PDF (a janela escondida do programa) e a prévia monta exatamente
 * aquela distribuição: o número mostrado é o do PDF salvo. Fora do programa (ou num programa
 * antigo sem o PDF) o botão fica apagado com o motivo escrito.
 */
export default function ShowPdfDialog({ showId, onClose }: Props) {
  const shows = useStore((s) => s.shows);
  const activeShowId = useStore((s) => s.activeShowId);
  const livePlaylist = useStore((s) => s.playlist);
  const songs = useStore((s) => s.songs);
  const blocks = useStore((s) => s.blocks);
  const songKeys = useStore((s) => s.songKeys);
  const defaultPlaylist = useStore((s) => s.defaultPlaylist);

  const isDefault = showId === SHOW_PDF_DEFAULT;
  const isActive = showId === null || showId === activeShowId || (isDefault && !activeShowId);
  const otherShow = isActive || isDefault ? null : shows.find((sh) => sh.id === showId) ?? null;
  const originalName = isActive
    ? activeShowName({ shows, activeShowId })
    : isDefault ? DEFAULT_SHOW_NAME : otherShow?.name ?? '';
  const gone = !isActive && !isDefault && !otherShow;
  // Show ativo: a sequência viva da Playlist e os blocos do store. Outro show (ou o padrão com
  // outro ativo): a sequência guardada, como a timeline mostra quando ele é ativado (só as músicas
  // que existem, blocos resolvidos e renumerados pela posição).
  const list = useMemo(() => {
    if (isActive) return { playlist: livePlaylist, blocks };
    const entries = isDefault ? defaultPlaylist ?? [] : otherShow?.playlist ?? [];
    return inactiveShowList(entries, songs, blocks);
  }, [isActive, isDefault, livePlaylist, defaultPlaylist, otherShow, songs, blocks]);

  const [showName, setShowName] = useState(originalName);
  const [bandName, setBandName] = useState(loadBandName);
  // a prévia segue o que se digita com um respiro (não remonta as folhas a cada tecla)
  const [names, setNames] = useState({ show: originalName, band: bandName });
  const [size, setSize] = useState<'auto' | number>('auto');
  const [paged, setPaged] = useState<Paged | null>(null);
  const [frames, setFrames] = useState<Frame[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [saved, setSaved] = useState<SavedPdf | null>(null);
  const [pendingSave, setPendingSave] = useState(false);
  const [previewW, setPreviewW] = useState(420);
  const bandRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const frameEls = useRef(new Map<string, HTMLIFrameElement>());
  const tokenSeq = useRef(0);
  // quem salva o PDF (o programa) ou o motivo de não dar para salvar aqui
  const saver = useMemo(() => showPdfSaver(), []);
  const desktop = saver.pdf;
  const blocked = saver.reason;

  // o show escolhido sumiu (excluído com a janela aberta): fecha
  useEffect(() => { if (gone) onClose(); }, [gone, onClose]);

  // (mesmos nomes: mesmo objeto, a prévia não é montada de novo)
  const settleNames = useCallback((show: string, band: string) => {
    setNames((n) => (n.show === show && n.band === band ? n : { show, band }));
  }, []);
  useEffect(() => {
    const t = window.setTimeout(() => settleNames(showName, bandName), 250);
    return () => window.clearTimeout(t);
  }, [showName, bandName, settleNames]);

  // nome da banda lembrado neste computador para os próximos PDFs
  useEffect(() => { saveBandName(bandName); }, [bandName]);

  // o cursor entra no nome da banda ao abrir (mesmo se o menu que abriu devolver o foco depois)
  useEffect(() => {
    const id = requestAnimationFrame(() => bandRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);

  const previewDoc = useMemo(() => showPdfDoc({
    // nome do show vazio: o nome de verdade (o PDF nunca sai sem nome)
    showName: names.show.trim() || originalName,
    bandName: names.band.trim(),
    playlist: list.playlist, songs, blocks: list.blocks, songKeys,
  }), [names, originalName, list, songs, songKeys]);
  const empty = list.playlist.length === 0;

  // Pedido de folhas: o documento e a letra de agora (Automático ou a escolhida).
  const layoutKey = size === 'auto' ? 'auto' : String(size);
  const job = useMemo(() => {
    tokenSeq.current += 1;
    const key = `previa-${tokenSeq.current}`;
    const layout: ShowPdfLayout = size === 'auto' ? { mode: 'auto' } : { mode: 'manual', scale: size };
    return { key, doc: previewDoc, html: buildShowPdfHtml(previewDoc, { logoSvg, layout, token: key }) };
    // layoutKey resume a letra escolhida
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewDoc, layoutKey]);

  // Um pedido por vez, sempre o mais novo: com cliques seguidos em A+ só a última letra é montada.
  const wantRef = useRef<typeof job | null>(null);
  const doneRef = useRef('');
  const runningRef = useRef(false);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);
  const pump = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    try {
      for (;;) {
        const j = wantRef.current;
        if (!j || j.key === doneRef.current || !aliveRef.current) break;
        doneRef.current = j.key;
        let next: Paged;
        try {
          if (desktop) {
            const r = await desktop.showPdfRender(j.html);
            next = {
              key: j.key,
              doc: j.doc,
              data: r.data,
              result: {
                pages: r.pages, sheets: r.sheets, scale: r.scale, cols: r.cols, head: r.head, plan: r.plan,
                splitBlocks: !!r.splitBlocks, overflow: !!r.overflow, height: 0, dpr: 1,
              },
            };
          } else {
            next = { key: j.key, doc: j.doc, data: null, result: await measureShowPdfInBrowser(j.html, j.key) };
          }
        } catch (err) {
          next = { key: j.key, doc: j.doc, data: null, result: failedResult(friendlyError(err, 'Não foi possível montar as folhas.')) };
        }
        if (!aliveRef.current) break;
        if (wantRef.current === j) setPaged(next);
      }
    } finally {
      runningRef.current = false;
    }
  }, [desktop]);
  useEffect(() => {
    wantRef.current = empty ? null : job;
    void pump();
  }, [job, empty, pump]);

  // A prévia monta a distribuição que veio (a mesma do PDF), num quadro novo que só aparece pronto.
  useEffect(() => {
    if (!paged || paged.result.error || !paged.result.plan.length) return;
    const r = paged.result;
    const html = buildShowPdfHtml(paged.doc, {
      logoSvg,
      layout: { mode: 'plan', scale: r.scale, cols: r.cols, head: r.head, sheets: r.plan },
      token: `tela-${paged.key}`,
    });
    // (fica o quadro à mostra; um outro ainda montando é trocado por este)
    setFrames((fs) => [...fs.filter((f) => f.ready).slice(-1), { key: paged.key, html, ready: false, height: 0, error: false }]);
  }, [paged]);

  // Resposta dos quadros da prévia: o novo aparece e os anteriores saem. A escuta entra antes de
  // qualquer quadro poder responder (layout effect): nenhuma resposta se perde.
  useLayoutEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { type?: string; token?: string; result?: ShowPdfResult } | null;
      if (!data || data.type !== 'vs-show-pdf' || typeof data.token !== 'string' || !data.token.startsWith('tela-') || !data.result) return;
      const key = data.token.slice(5);
      const el = frameEls.current.get(key);
      if (!el || e.source !== el.contentWindow) return;
      const res = data.result;
      setFrames((fs) => {
        const i = fs.findIndex((f) => f.key === key);
        if (i < 0) return fs;
        return [{ ...fs[i], ready: true, height: res.height || 0, error: !!res.error }, ...fs.slice(i + 1)];
      });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // largura da área da prévia: a folha inteira cabe na largura
  useLayoutEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    const measure = () => setPreviewW(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // As folhas de agora: do documento e da letra de agora, e já à mostra na prévia.
  const settled = names.show === showName && names.band === bandName;
  const current = paged && paged.key === job.key ? paged : null;
  const fresh = !!current && settled;
  const failed = fresh && !!current!.result.error;
  const shownFrame = [...frames].reverse().find((f) => f.ready) ?? null;
  const onScreen = fresh && !failed && shownFrame?.key === current!.key;
  const result = fresh && !failed ? current!.result : null;
  const pages = result ? result.pages : 0;
  // Automático: a letra só aparece com a conta de agora
  const shownScale: number | null = size === 'auto' ? (result ? result.scale : null) : size;

  const doSave = useCallback(async () => {
    // só o programa salva o PDF (fora dele o botão fica apagado com o motivo)
    if (!desktop || !current || current.result.error || busy) return;
    setBusy(true);
    setNotice(null);
    setSaved(null);
    try {
      const fileName = showPdfFileName(current.doc.showName);
      // o arquivo é o PDF que a prévia mostra (gerado e contado na janela escondida)
      if (!current.data) throw new Error('Não foi possível gerar o PDF. Tente de novo.');
      const done = await saveShowPdfDesktop(desktop, { data: current.data, pages: current.result.pages }, fileName);
      if (!done) return;
      setSaved(done);
      setNotice({ kind: 'ok', text: `PDF salvo: ${done.name} (${plural(done.pages, 'folha', 'folhas')}).` });
    } catch (err) {
      setNotice({ kind: 'error', text: friendlyError(err, 'Não foi possível gerar o PDF. Tente de novo.') });
    } finally {
      setBusy(false);
    }
  }, [current, busy, desktop]);

  const save = useCallback(() => {
    if (busy || empty || blocked) return;
    // nome digitado agora ou folhas ainda montando: espera as folhas novas e salva com elas
    if (!fresh) {
      settleNames(showName, bandName);
      setPendingSave(true);
      return;
    }
    void doSave();
  }, [busy, empty, blocked, fresh, showName, bandName, doSave, settleNames]);

  useEffect(() => {
    if (!pendingSave || !fresh) return;
    setPendingSave(false);
    // as folhas novas não montaram: não salva (o status mostra o erro)
    if (!failed) void doSave();
  }, [pendingSave, fresh, failed, doSave]);

  // Com a janela aberta as teclas são dela: Esc fecha, Enter salva (fora de botão), e nenhum
  // atalho do programa (Espaço toca, Delete apaga música...) dispara por trás.
  const keyRef = useRef({ save, onClose, busy });
  keyRef.current = { save, onClose, busy };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!keyRef.current.busy) keyRef.current.onClose();
        return;
      }
      if (e.key === 'Enter' && !e.isComposing) {
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'BUTTON' || t.isContentEditable)) return;
        e.preventDefault();
        keyRef.current.save();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const k = Math.min(1, Math.max(0.2, (previewW - 24) / DOC_W));
  // altura do documento da prévia: a que o quadro mediu ou a das folhas da distribuição
  const frameH = (f: Frame | null) => {
    if (!f) return DOC_H_ONE;
    const sheetsN = f.key === paged?.key ? paged.result.plan.length : 0;
    return Math.max(f.height, sheetsN > 0 ? 16 + sheetsN * SHEET_STEP : 0, DOC_H_ONE);
  };
  const docH = frameH(shownFrame);
  const sizeLocked = empty || (size === 'auto' && !result);
  const grow = (dir: 1 | -1) => {
    const base = size === 'auto' ? result?.scale : size;
    if (base === undefined || base === null) return;
    setSize(stepScale(base, dir));
  };
  const status = empty
    ? 'Sem músicas para exportar'
    : failed
      ? 'Não foi possível montar as folhas.'
      : onScreen
        ? `${plural(pages, 'folha', 'folhas')} · ${plural(result!.cols, 'coluna', 'colunas')}`
        : paged || shownFrame ? 'Remontando as folhas...' : 'Montando as folhas...';
  const led = empty || failed ? '' : onScreen ? 'is-on-green' : 'is-on-amber animate-pulse';

  return (
    <div
      className="fixed inset-0 z-[210] flex items-center justify-center bg-black/60"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vs-pdf-title"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div className="console-face w-[960px] max-w-[calc(100vw-2rem)] h-[min(760px,calc(100vh-2rem))] rounded-lg border border-black shadow-2xl font-stage text-white flex flex-col overflow-hidden animate-[fadeIn_120ms_ease-out]">
        <div className="flex items-center gap-2 px-3 h-11 shrink-0 border-b border-black">
          <FileText size={14} className="text-logic-lcd-amber" aria-hidden />
          <span id="vs-pdf-title" className="console-legend uppercase text-logic-lcd-amber">Exportar PDF do show</span>
          <span className="flex-1" />
          <button
            className="console-key h-6 w-6 flex items-center justify-center"
            onClick={onClose}
            disabled={busy}
            title="Fechar (Esc)"
            aria-label="Fechar"
          >
            <X size={12} />
          </button>
        </div>

        <div className="flex-1 min-h-0 grid grid-cols-[300px_minmax(0,1fr)]">
          <div className="flex flex-col gap-4 p-4 border-r border-black overflow-y-auto">
            <div>
              <label className="access-label" htmlFor="vs-pdf-show">Nome do show</label>
              <input
                id="vs-pdf-show"
                className="access-field is-plain !h-9 !text-[13px]"
                value={showName}
                onChange={(e) => setShowName(e.target.value)}
                maxLength={120}
                spellCheck={false}
              />
              <p className="mt-1 text-[11px] leading-snug text-white/50">Vale só para o PDF: o show continua com o nome dele.</p>
            </div>
            <div>
              <label className="access-label" htmlFor="vs-pdf-band">Nome da banda</label>
              <input
                id="vs-pdf-band"
                ref={bandRef}
                className="access-field is-plain !h-9 !text-[13px]"
                value={bandName}
                onChange={(e) => setBandName(e.target.value)}
                maxLength={120}
                spellCheck={false}
              />
              <p className="mt-1 text-[11px] leading-snug text-white/50">Fica guardado neste computador para os próximos PDFs. Vazio: não sai no PDF.</p>
            </div>

            <div className="flex flex-col gap-2">
              <span className="console-legend uppercase">Tamanho da letra</span>
              <div className="flex items-center gap-1.5">
                <button
                  className="console-key h-8 w-9 text-[13px]"
                  onClick={() => grow(-1)}
                  disabled={sizeLocked || shownScale === null || !canShrink(shownScale)}
                  title={shownScale !== null && !canShrink(shownScale) ? 'Esta é a menor letra que dá para ler no palco' : 'Diminuir a letra'}
                  aria-label="Diminuir a letra"
                >
                  A−
                </button>
                <span className="console-display h-8 flex-1 flex items-center justify-center text-[12px] font-semibold text-logic-lcd-amber" aria-live="polite">
                  {empty ? 'Letra' : shownScale === null ? 'Letra ...' : scaleLabel(shownScale)}
                </span>
                <button
                  className="console-key h-8 w-9 text-[15px]"
                  onClick={() => grow(1)}
                  disabled={sizeLocked || shownScale === null || !canGrow(shownScale)}
                  title={shownScale !== null && !canGrow(shownScale) ? 'Esta é a maior letra' : 'Aumentar a letra'}
                  aria-label="Aumentar a letra"
                >
                  A+
                </button>
              </div>
              <button
                className={`console-key h-8 px-2 text-[12px] ${size === 'auto' && !empty ? 'is-lit-amber' : ''}`}
                onClick={() => setSize('auto')}
                disabled={empty}
                aria-pressed={size === 'auto'}
                title="Maior letra que cabe no menor número de folhas"
              >
                Automático
              </button>
              <div className="console-well flex items-center gap-2 px-2.5 h-8 text-[12px]" role="status">
                <span className={`console-led shrink-0 ${led}`} />
                <span className="truncate" title={failed ? current!.result.error : status}>{status}</span>
              </div>
              <p className="text-[11px] leading-snug text-white/50">
                {size === 'auto'
                  ? 'Automático: a maior letra que cabe numa folha; se não couber, duas colunas e depois mais folhas.'
                  : 'Letra escolhida: o que não couber vai para a folha seguinte. Nenhum nome é cortado.'}
              </p>
            </div>

            <div className="mt-auto text-[11px] text-white/60 tabular-nums">
              {plural(previewDoc.songCount, 'música', 'músicas')} · {previewDoc.totalTime}
            </div>
          </div>

          <div ref={previewRef} className="console-well !rounded-none min-w-0 min-h-0 overflow-y-auto overflow-x-hidden p-3">
            {empty ? (
              <p className="h-full flex items-center justify-center text-xs text-white/60">Este show não tem músicas.</p>
            ) : (
              <div className="mx-auto relative" style={{ width: DOC_W * k, height: docH * k }}>
                {frames.map((f) => (
                  <iframe
                    key={f.key}
                    ref={(el) => { if (el) frameEls.current.set(f.key, el); else frameEls.current.delete(f.key); }}
                    title={f.ready ? 'Prévia do PDF do show' : 'Prévia do PDF do show (montando)'}
                    aria-hidden={!f.ready}
                    sandbox="allow-scripts"
                    srcDoc={f.html}
                    scrolling="no"
                    tabIndex={-1}
                    style={{
                      position: 'absolute', left: 0, top: 0, width: DOC_W, height: frameH(f), border: 0,
                      transform: `scale(${k})`, transformOrigin: 'top left', display: 'block',
                      visibility: f.ready ? 'visible' : 'hidden', pointerEvents: 'none',
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="access-foot flex items-center gap-2 px-4 h-14 shrink-0">
          <div className="flex-1 min-w-0 flex items-center gap-2">
            {blocked && (
              // fora do programa: o motivo do "Salvar PDF" apagado, num visor da mesa
              <div id="vs-pdf-blocked" className="console-well flex items-center gap-2 px-2.5 h-8 min-w-0 text-[12px] text-white/80" role="note">
                <span className="console-led shrink-0" aria-hidden />
                <span className="truncate" title={blocked}>{blocked}</span>
              </div>
            )}
            {notice && (
              <span className={`text-[12px] leading-snug ${notice.kind === 'error' ? 'text-logic-lcd-red' : 'text-white/80'}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
                {notice.text}
              </span>
            )}
            {saved && desktop && typeof desktop.exportReveal === 'function' && (
              <button
                className="console-key h-7 px-2 text-[11px] flex items-center gap-1 shrink-0"
                onClick={() => { void desktop.exportReveal(saved.id, saved.name).catch(() => {}); }}
              >
                <FolderOpen size={12} /> Mostrar na pasta
              </button>
            )}
          </div>
          <button className="console-key h-9 px-3 text-[12px]" onClick={onClose} disabled={busy}>
            {saved ? 'Fechar' : 'Cancelar'}
          </button>
          <button
            className="access-key !w-auto !h-9 px-5 !text-[15px]"
            onClick={save}
            disabled={busy || empty || failed || !!blocked}
            title={blocked ?? undefined}
            aria-describedby={blocked ? 'vs-pdf-blocked' : undefined}
          >
            {busy || pendingSave ? <Loader2 size={15} className="animate-spin" /> : <FileText size={15} />}
            Salvar PDF
          </button>
        </div>
      </div>
    </div>
  );
}
