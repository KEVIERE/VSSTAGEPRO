// PDF do show: monta um documento HTML autossuficiente (CSS, logo e o script de paginação dentro)
// com a playlist do show em folhas A4. O mesmo HTML vai na prévia da janela (iframe) e na janela
// escondida do Electron (printToPDF, que gera o arquivo): a prévia mostra exatamente as folhas do
// PDF. Puro (só imports relativos e de tipo): roda igual no node dos testes.
import type { ShowPdfDoc, ShowPdfItem } from './showPdfData.ts';
import { MIN_NAME_EM_TWO_COLS, planShowSheets } from './showPdfPlan.ts';
import { showPdfRuntime, type ShowPdfLayout, type ShowPdfRuntimeConfig } from './showPdfRuntime.ts';

export type { ShowPdfLayout, ShowPdfRedo, ShowPdfResult } from './showPdfRuntime.ts';

/**
 * Mínimo legível de palco: letra 65% = nome da música com 11 px na folha A4 de 794 px de largura
 * (8,3 pt, em negrito, preto no branco). É o menor corpo de texto impresso que ainda se lê bem a
 * um braço de distância (estante, chão do palco perto do pé); abaixo de 8 pt vira letra de rodapé
 * de contrato. BPM, tom e tempo ficam com 9,4 px e a barra do bloco com 8,5 px em maiúsculas.
 */
export const SHOW_PDF_MIN_SCALE = 0.65;
/** Teto dos botões de letra: nome com 34 px (25 pt), para ler de longe. */
export const SHOW_PDF_MAX_SCALE = 2;
/** Passos do ajuste automático, do tamanho normal até o mínimo legível. */
export const SHOW_PDF_AUTO_SCALES = [1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.65];
/** Tamanho do nome da música na letra 100% (px na folha de 794 px). */
export const SHOW_PDF_NAME_PX = 17;

/** Política de segurança da página do PDF: nada de rede, só o estilo e o script que vão nela. */
export const SHOW_PDF_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:";

export interface ShowPdfBuildOptions {
  /** SVG da logo oficial (public/logo-solta.svg), como texto. */
  logoSvg: string;
  layout?: ShowPdfLayout;
  /** Marca das mensagens da página para a janela (a prévia ignora a resposta de um HTML antigo). */
  token?: string;
}

/** Escape de HTML para texto e atributo. */
export function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** JSON que pode ir dentro de <script> sem fechar a tag nem quebrar a linha. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Logo com os ids marcados (__VSLOGO__-nome): a página troca a marca por um prefixo por cópia,
 * porque a logo aparece em toda folha e ids repetidos fariam uma cópia usar os filtros da outra.
 */
export function scopedLogoSvg(svg: string): string {
  return String(svg ?? '')
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\bid="([^"]+)"/g, 'id="__VSLOGO__-$1"')
    .replace(/url\(#([^)]+)\)/g, 'url(#__VSLOGO__-$1)')
    .replace(/href="#([^"]+)"/g, 'href="#__VSLOGO__-$1"')
    .replace(/<svg\b/, '<svg aria-hidden="true" focusable="false"')
    .trim();
}

/** "Letra 85%". */
export function scaleLabel(scale: number): string {
  return `Letra ${Math.round(scale * 100)}%`;
}

/** A+ e A−: de 10 em 10% (85% vai a 90% ou 80%), entre o mínimo legível e o teto. */
export function stepScale(scale: number, dir: 1 | -1): number {
  const pct = Math.round(scale * 100);
  const next = dir > 0 ? Math.floor(pct / 10) * 10 + 10 : Math.ceil(pct / 10) * 10 - 10;
  const min = Math.round(SHOW_PDF_MIN_SCALE * 100);
  const max = Math.round(SHOW_PDF_MAX_SCALE * 100);
  return Math.min(max, Math.max(min, next)) / 100;
}

export function canGrow(scale: number): boolean {
  return Math.round(scale * 100) < Math.round(SHOW_PDF_MAX_SCALE * 100);
}

export function canShrink(scale: number): boolean {
  return Math.round(scale * 100) > Math.round(SHOW_PDF_MIN_SCALE * 100);
}

/** Largura das colunas de número, BPM, tom e tempo pelo maior texto delas (em "em"). */
function columnWidths(items: ShowPdfItem[]) {
  let num = 2;
  let bpm = 3;
  let key = 3;
  let time = 4;
  for (const it of items) {
    if (it.kind !== 'song') continue;
    num = Math.max(num, it.num.length);
    bpm = Math.max(bpm, it.bpm.length);
    key = Math.max(key, it.key.length);
    time = Math.max(time, it.time.length);
  }
  return {
    wn: (num * 0.62 + 0.25).toFixed(2),
    wb: (bpm * 0.6 + 0.55).toFixed(2),
    wk: (key * 0.66 + 1.05).toFixed(2),
    // o rótulo "TEMPO" (letra menor, espaçada) também precisa caber: no mínimo 3,1 em
    wt: Math.max(3.1, time * 0.6 + 0.35).toFixed(2),
  };
}

const CSS = `
@page { size: A4; margin: 0; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
html, body { margin: 0; padding: 0; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", "Segoe UI", Arial, sans-serif;
  color: #15171a; background: #fff;
  -webkit-font-smoothing: antialiased;
}
#vs-src { display: none; }
.sheet {
  --s: 1; --h: 1; --cols: 1;
  --name: calc(17px * var(--s));
  --meta: calc(14.5px * var(--s));
  --numf: calc(12.5px * var(--s));
  --gap: calc(9px * var(--s));
  --grid: calc(var(--numf) * var(--wn)) minmax(0, 1fr) calc(var(--meta) * var(--wb)) calc(var(--meta) * var(--wk)) calc(var(--meta) * var(--wt));
  position: relative; width: 210mm; min-height: calc(297mm - 4px); background: #fff;
  display: flex; flex-direction: column; overflow: visible;
}
.sheet + .sheet { break-before: page; page-break-before: always; }
.sheet.measure { min-height: 0; }
.measure-root { position: absolute; left: -12000px; top: 0; visibility: hidden; pointer-events: none; }
/* Na medida, todo texto que quebra linha tem 2 px a menos de largura: se a impressão desenhar a
   letra um tiquinho mais larga, a linha medida já quebrou antes (a medida nunca fica menor). */
.measure-root .nm, .measure-root .bn, .measure-root .show, .measure-root .band { padding-right: 2px; }

.hd { flex: none; background: #16181b; color: #fff; display: flex; align-items: center; }
.hd .ttl { flex: 1 1 auto; min-width: 0; }
.hd .show, .hd .band { overflow-wrap: anywhere; word-break: normal; }
.hd .logo svg { display: block; width: 100%; height: auto; }
.hd1 { gap: calc(16px * var(--h)); padding: calc(16px * var(--h)) 12mm calc(15px * var(--h)); border-bottom: max(1px, calc(3px * var(--h))) solid #f5a623; }
.hd1 .logo { flex: none; width: calc(82px * var(--h)); }
.hd1 .show { font-size: calc(27px * var(--h)); font-weight: 800; line-height: 1.12; letter-spacing: -0.01em; }
.hd1 .band { margin-top: calc(6px * var(--h)); font-size: calc(12px * var(--h)); font-weight: 700; line-height: 1.3; letter-spacing: 0.22em; text-transform: uppercase; color: #f5a623; }
.hd1 .sum { flex: none; text-align: right; padding-left: calc(14px * var(--h)); border-left: 1px solid rgba(255, 255, 255, 0.16); }
.hd1 .sum .n { font-size: calc(11px * var(--h)); line-height: 1.3; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; color: #b9b4a8; }
.hd1 .sum .t { margin-top: calc(3px * var(--h)); font-size: calc(25px * var(--h)); font-weight: 700; line-height: 1.05; font-variant-numeric: tabular-nums; }
.hd2 { gap: calc(11px * var(--h)); padding: calc(9px * var(--h)) 12mm; border-bottom: max(1px, calc(2px * var(--h))) solid #f5a623; }
.hd2 .logo { flex: none; width: calc(40px * var(--h)); }
.hd2 .ttl { display: flex; flex-wrap: wrap; align-items: center; column-gap: calc(12px * var(--h)); row-gap: 2px; }
.hd2 .show { font-size: calc(15px * var(--h)); font-weight: 800; line-height: 1.2; }
.hd2 .band { font-size: calc(10px * var(--h)); font-weight: 700; line-height: 1.3; letter-spacing: 0.2em; text-transform: uppercase; color: #f5a623; }
.hd2 .sum { flex: none; font-size: calc(11px * var(--h)); line-height: 1.3; color: #b9b4a8; font-variant-numeric: tabular-nums; }

.bd {
  flex: 1 1 auto; display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
  column-gap: 8mm; align-items: start; padding: calc(13px * var(--h)) 12mm 8px;
}
.col { display: flex; flex-direction: column; min-width: 0; }
.ch {
  display: grid; grid-template-columns: var(--grid); column-gap: var(--gap); align-items: end;
  padding-bottom: calc(4px * var(--s)); border-bottom: 1.5px solid #16181b;
  font-size: max(7px, calc(9.5px * var(--s))); font-weight: 700; letter-spacing: 0.1em;
  text-transform: uppercase; color: #77736b; line-height: 1.2;
}
.ch .r, .row .r { text-align: right; }
.ch .c { text-align: center; }
/* Altura da linha sem depender da medida das fontes: toda célula tem altura de linha fixa e fica
   no meio (alinhar pela linha de base arredonda diferente na tela e na impressão). */
.row {
  display: grid; grid-template-columns: var(--grid); column-gap: var(--gap); align-items: center;
  padding: calc(6.5px * var(--s)) 0; border-bottom: 1px solid #e6e3dc;
  /* a letra da linha vale para toda célula (a do tom também): a altura cresce e encolhe junto */
  font-size: var(--meta); line-height: 1.2;
}
.row .n { font-family: ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; font-size: var(--numf); line-height: 1.2; color: #8f8a80; }
.row .nm { min-width: 0; font-size: var(--name); font-weight: 700; line-height: 1.18; color: #111214; overflow-wrap: anywhere; word-break: normal; }
.row .bpm { font-size: var(--meta); color: #2b2d31; font-variant-numeric: tabular-nums; }
.row .k { display: flex; justify-content: center; }
.row .k span {
  display: block; min-width: 2.3em; text-align: center; padding: 0.1em 0.32em 0.06em;
  /* nunca abaixo de 1 px: borda fina demais arredonda diferente na tela e na impressão */
  border: max(1px, calc(1.5px * var(--s))) solid #f5a623;
  border-radius: calc(3px * var(--s)); font-size: calc(var(--meta) * 0.94); font-weight: 700; line-height: 1.15; color: #15171a;
}
.row .tm { font-size: var(--meta); font-weight: 700; font-variant-numeric: tabular-nums; color: #15171a; }
.row .miss { color: #a29d93; }
.row .k .miss { border-style: dashed; border-color: #d9c49a; }
.bar { padding-top: calc(13px * var(--s)); font-size: calc(13px * var(--s)); line-height: 1.25; }
.bar.first { padding-top: calc(6px * var(--s)); }
.bar > div {
  display: flex; align-items: center; gap: calc(10px * var(--s)); background: #f3f2ef;
  border-left: 4px solid #f5a623; padding: calc(5px * var(--s)) calc(9px * var(--s));
}
.bar .bn {
  flex: 1 1 auto; min-width: 0; font-size: calc(13px * var(--s)); font-weight: 800; line-height: 1.25;
  letter-spacing: 0.12em; text-transform: uppercase; color: #8a5a00; overflow-wrap: anywhere; word-break: normal;
}
.bar .bt { flex: none; font-size: calc(12.5px * var(--s)); line-height: 1.25; font-weight: 700; color: #8a5a00; font-variant-numeric: tabular-nums; }
.ft {
  flex: none; display: flex; justify-content: space-between; align-items: center; gap: 12px;
  margin: 0 12mm; padding: 7px 0 8mm; border-top: 1px solid #dedad2;
  font-size: 9px; line-height: 1.3; letter-spacing: 0.05em; color: #8b877e;
}
.ft b { font-weight: 700; color: #5c5850; }
@media screen {
  html { background: #2b2e33; }
  body { background: #2b2e33; padding: 16px; }
  .sheet { margin: 0 auto 16px; box-shadow: 0 3px 14px rgba(0, 0, 0, 0.5); }
  .sheet:last-child { margin-bottom: 0; }
}
@media print {
  html, body { background: #fff; padding: 0; }
  .sheet { margin: 0; box-shadow: none; }
}
`;

function headerFirst(doc: ShowPdfDoc): string {
  const count = `${doc.songCount} ${doc.songCount === 1 ? 'música' : 'músicas'}`;
  const band = doc.bandName.trim();
  return `<header class="hd hd1"><div class="logo" data-logo></div><div class="ttl">`
    + `<div class="show">${escapeHtml(doc.showName)}</div>`
    + (band ? `<div class="band">${escapeHtml(band)}</div>` : '')
    + `</div><div class="sum"><div class="n">${escapeHtml(count)}</div><div class="t">${escapeHtml(doc.totalTime)}</div></div></header>`;
}

function headerNext(doc: ShowPdfDoc): string {
  const band = doc.bandName.trim();
  const count = `${doc.songCount} ${doc.songCount === 1 ? 'música' : 'músicas'}`;
  return `<header class="hd hd2"><div class="logo" data-logo></div><div class="ttl">`
    + `<span class="show">${escapeHtml(doc.showName)}</span>`
    + (band ? `<span class="band">${escapeHtml(band)}</span>` : '')
    + `</div><div class="sum">${escapeHtml(count)} · ${escapeHtml(doc.totalTime)}</div></header>`;
}

function itemHtml(it: ShowPdfItem): string {
  if (it.kind === 'block') {
    return `<div class="it bar"><div><span class="bn">${escapeHtml(it.name)}</span><span class="bt">${escapeHtml(it.time)}</span></div></div>`;
  }
  const miss = (v: string) => (v === '?' ? ' miss' : '');
  return `<div class="it row"><span class="n">${escapeHtml(it.num)}</span>`
    + `<span class="nm">${escapeHtml(it.name)}</span>`
    + `<span class="bpm r${miss(it.bpm)}">${escapeHtml(it.bpm)}</span>`
    + `<span class="k"><span class="${miss(it.key).trim()}">${escapeHtml(it.key)}</span></span>`
    + `<span class="tm r">${escapeHtml(it.time)}</span></div>`;
}

/** Documento HTML completo do PDF do show. */
export function buildShowPdfHtml(doc: ShowPdfDoc, opts: ShowPdfBuildOptions): string {
  const items = Array.isArray(doc.items) ? doc.items : [];
  const w = columnWidths(items);
  const cfg: ShowPdfRuntimeConfig = {
    layout: opts.layout ?? { mode: 'auto' },
    autoScales: SHOW_PDF_AUTO_SCALES,
    minNameEmTwoCols: MIN_NAME_EM_TWO_COLS,
    headerGrow: 0.4,
    headerMin: 0.9,
    headerMax: 1.4,
    // nome de show enorme: o cabeçalho da folha 1 nunca passa de 40% da folha (encolhe até 35%)
    headerMaxShare: 0.4,
    headerFloor: 0.35,
    safety: 1.5,
    token: opts.token ?? '',
    logo: scopedLogoSvg(opts.logoSvg),
  };
  const title = doc.showName.trim() || 'Show';
  return '<!doctype html>\n<html lang="pt-BR">\n<head>\n<meta charset="utf-8">\n'
    + `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(SHOW_PDF_CSP)}">\n`
    + `<title>${escapeHtml(title)}</title>\n`
    + `<style>:root { --wn: ${w.wn}; --wb: ${w.wb}; --wk: ${w.wk}; --wt: ${w.wt}; }${CSS}</style>\n`
    + '</head>\n<body>\n<div id="vs-src">'
    + headerFirst(doc)
    + headerNext(doc)
    + '<div class="ch"><span>Nº</span><span>Música</span><span class="r">BPM</span><span class="c">Tom</span><span class="r">Tempo</span></div>'
    + '<footer class="ft"><span>feito no <b>VS Stage</b></span><span class="pg"></span></footer>'
    + `<div id="vs-items">${items.map(itemHtml).join('')}</div>`
    + '</div>\n<div id="vs-sheets"></div>\n'
    + `<script>(${showPdfRuntime.toString()})(${planShowSheets.toString()}, ${scriptJson(cfg)});</script>\n`
    + '</body>\n</html>\n';
}
