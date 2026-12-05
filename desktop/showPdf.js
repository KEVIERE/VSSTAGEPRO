// PDF do show: a tela monta o HTML (src/lib/showPdf.ts) e aqui ele vira PDF numa janela
// escondida, com o printToPDF do Chromium. A página se pagina sozinha (mede as linhas e monta as
// folhas A4); depois de imprimir, as folhas do PDF são contadas e, se a impressão saiu com mais
// folhas que a conta da página, ela refaz com mais folga e imprime de novo. A tela recebe o PDF
// pronto, a distribuição das folhas (que a prévia monta igual) e o número de folhas do PDF de
// verdade. Vale no Electron 32 (Mac Catalina) e no 33 (Mac e Windows): as opções abaixo existem
// nos dois.
const { BrowserWindow } = require('electron');

/** A4, fundo impresso (cabeçalho grafite), sem margem do Chromium: a página cuida das margens. */
const PDF_OPTIONS = Object.freeze({
  pageSize: 'A4',
  landscape: false,
  printBackground: true,
  preferCSSPageSize: true,
  displayHeaderFooter: false,
  // printToPDF: margens em polegadas (o padrão seria 0,4" = 1 cm)
  margins: Object.freeze({ top: 0, bottom: 0, left: 0, right: 0 }),
});

const MAX_HTML = 8 * 1024 * 1024;
// o Chromium não abre endereço maior que 2 MB (um show com milhares de músicas): erro claro em vez
// de página em branco
const MAX_URL = 2 * 1024 * 1024 - 1024;
const TIMEOUT_MS = 30000;
const PARTITION = 'vs-show-pdf';

/**
 * Folga a mais em cada nova tentativa quando o PDF sai com mais folhas que a página contou:
 * px a mais em cada linha (o arredondamento da impressão vai somando linha a linha) e px a menos
 * em cada coluna.
 */
const REDO_EXTRA = Object.freeze([
  Object.freeze({ item: 1, safety: 6 }),
  Object.freeze({ item: 2.5, safety: 16 }),
  Object.freeze({ item: 5, safety: 32 }),
]);

// webContents das janelas do PDF (o registro de quedas do programa separa a queda delas)
const pdfContents = new WeakSet();

/** A queda desta página é a da janela escondida do PDF do show? */
function isShowPdfContents(wc) {
  return !!wc && pdfContents.has(wc);
}

const clampZoom = (z) => Math.min(5, Math.max(0.25, z));

/** Escala da tela principal (Retina 2, Windows 125% = 1,25...). */
function screenScale() {
  try {
    const { screen } = require('electron');
    const f = screen && typeof screen.getPrimaryDisplay === 'function' ? Number(screen.getPrimaryDisplay().scaleFactor) : 1;
    return f > 0 ? f : 1;
  } catch {
    return 1;
  }
}

/**
 * Opções da janela escondida. O zoom desfaz a escala da tela: a página mede com 1 pixel de tela
 * por pixel CSS, como a impressão desenha (com escala 1,5 a medida arredondaria diferente e o PDF
 * sairia com uma folha a mais).
 */
function windowOptions(scaleFactor = 1) {
  const sf = Number(scaleFactor) > 0 ? Number(scaleFactor) : 1;
  return {
    show: false,
    width: 900,
    height: 1200,
    skipTaskbar: true,
    focusable: false,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      // sessão própria só na memória: as regras daqui não mexem na sessão da janela do programa
      partition: PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      javascript: true,
      webSecurity: true,
      // escondida, a página não pode ser freada: os relógios dela esperam a paginação
      backgroundThrottling: false,
      spellcheck: false,
      zoomFactor: clampZoom(1 / sf),
    },
  };
}

/** Folhas do PDF que o Chromium gerou (cada folha é um objeto /Type /Page). */
function countPdfPages(data) {
  if (!data) return 0;
  const text = Buffer.from(data).toString('latin1');
  const pages = (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
  if (pages > 0) return pages;
  // sem os objetos à vista: o total da árvore de folhas (o /Count da raiz é o maior)
  let max = 0;
  const re = /\/Count\s+(\d+)/g;
  let m;
  while ((m = re.exec(text))) max = Math.max(max, Number(m[1]) || 0);
  return max;
}

/** Espera a página terminar a paginação (a promessa __vsShowPdfReady dela). */
function waitReady(wc) {
  return wc.executeJavaScript('window.__vsShowPdfReady', true);
}

/** Pede à página para medir e montar de novo (com folga a mais). */
function redo(wc, extra) {
  return wc.executeJavaScript(`window.__vsShowPdfRedo(${JSON.stringify(extra || {})})`, true);
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Mesma letra, colunas, cabeçalho e distribuição: a página montou igual. */
function samePlan(a, b) {
  return a.scale === b.scale && a.cols === b.cols && a.head === b.head
    && JSON.stringify(a.plan || null) === JSON.stringify(b.plan || null);
}

function checkResult(result) {
  if (!result || result.error || !(result.pages > 0)) {
    throw new Error(`pdf_paginacao:${result && result.error ? result.error : 'sem_folhas'}`);
  }
  return result;
}

/**
 * Página medida com outra escala que 1 (o zoom da janela não pegou, ou a janela foi parar num
 * monitor de outra escala): acerta o zoom e espera a página ver a escala nova.
 */
async function settleScale(wc, dpr) {
  if (!(dpr > 0) || Math.abs(dpr - 1) < 0.005) return false;
  if (typeof wc.setZoomFactor !== 'function') return false;
  const now = typeof wc.getZoomFactor === 'function' ? Number(wc.getZoomFactor()) || 1 : 1;
  wc.setZoomFactor(clampZoom(now / dpr));
  for (let i = 0; i < 20; i++) {
    const seen = Number(await wc.executeJavaScript('window.devicePixelRatio', true));
    if (Math.abs(seen - 1) < 0.005) break;
    await delay(50);
  }
  return true;
}

/**
 * HTML do PDF do show -> { data: bytes do PDF, pages: folhas do PDF de verdade, scale, cols,
 * head, plan (que item vai em qual coluna de qual folha) }. A janela é sempre fechada no fim,
 * mesmo com erro.
 */
async function renderShowPdf(html, opts = {}) {
  if (typeof html !== 'string' || html.length === 0 || html.length > MAX_HTML) throw new Error('pdf_html_invalido');
  const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  if (url.length > MAX_URL) throw new Error('pdf_html_grande');
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : TIMEOUT_MS;
  const createWindow = opts.createWindow || ((o) => new BrowserWindow(o));
  const scaleFactor = Number(opts.scaleFactor) > 0 ? Number(opts.scaleFactor) : screenScale();
  const w = createWindow(windowOptions(scaleFactor));
  let timer = null;
  try {
    const wc = w.webContents;
    pdfContents.add(wc);
    // nada sai daqui: sem janela nova, sem navegar, sem pedir permissão
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('will-redirect', (e) => e.preventDefault());
    if (wc.session && typeof wc.session.setPermissionRequestHandler === 'function') {
      wc.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    }
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('pdf_tempo_esgotado')), timeoutMs);
    });
    const gone = new Promise((_, reject) => {
      wc.once('render-process-gone', () => reject(new Error('pdf_pagina_caiu')));
    });
    // a janela fecha no fim e pode avisar "caiu" depois: sem aviso de promessa sem dono
    timeout.catch(() => {});
    gone.catch(() => {});
    const race = (p) => Promise.race([p, timeout, gone]);

    await race(w.loadURL(url));
    let result = checkResult(await race(waitReady(wc)));
    if (await race(settleScale(wc, Number(result.dpr)))) result = checkResult(await race(redo(wc, {})));

    // imprime, conta as folhas do PDF e, se passou da conta, refaz com mais folga
    let data = null;
    let real = 0;
    let tries = 0;
    for (;;) {
      data = await race(wc.printToPDF(PDF_OPTIONS));
      real = countPdfPages(data);
      if (!(real > result.pages)) break;
      // mais folga até a distribuição mudar (a mesma distribuição imprimiria igual)
      let changed = false;
      while (!changed && tries < REDO_EXTRA.length) {
        const next = checkResult(await race(redo(wc, REDO_EXTRA[tries])));
        tries++;
        changed = !samePlan(next, result);
        result = next;
      }
      if (!changed) break;
    }
    return {
      data,
      // o número que a tela mostra é sempre o do PDF de verdade
      pages: real > 0 ? real : result.pages,
      measuredPages: result.pages,
      sheets: result.sheets,
      scale: result.scale,
      cols: result.cols,
      head: result.head,
      plan: result.plan,
      splitBlocks: !!result.splitBlocks,
      overflow: !!result.overflow,
      dpr: result.dpr,
      retries: tries,
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (!w.isDestroyed()) w.destroy();
  }
}

module.exports = { renderShowPdf, countPdfPages, isShowPdfContents, PDF_OPTIONS, REDO_EXTRA, windowOptions };
