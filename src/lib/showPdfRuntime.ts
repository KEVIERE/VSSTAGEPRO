// Script que roda DENTRO da página do PDF do show (janela escondida do Electron que gera o PDF e
// quadros da prévia): mede as alturas reais das linhas no próprio Chromium, pede a decisão das
// folhas ao planShowSheets e monta folhas A4 explícitas. Só monta e responde: nunca abre a
// impressão do navegador. Vai escrito na página com showPdfRuntime.toString(): nada aqui pode usar
// o que está fora da função.
import type { SheetItemKind, SheetPlan, SheetPlanConfig, SheetPlanInput } from './showPdfPlan.ts';

export type ShowPdfLayout =
  | { mode: 'auto' }
  | { mode: 'manual'; scale: number }
  | { mode: 'fixed'; scale: number; cols: number }
  /**
   * A distribuição pronta (a que a janela do PDF mediu e imprimiu): só monta as folhas, sem medir
   * nem decidir nada. É assim que a prévia mostra exatamente as folhas do PDF salvo.
   */
  | { mode: 'plan'; scale: number; cols: number; head: number; sheets: number[][][] };

export interface ShowPdfRuntimeConfig {
  layout: ShowPdfLayout;
  /** Tamanhos do ajuste automático, do maior para o menor (o último é o mínimo legível). */
  autoScales: number[];
  minNameEmTwoCols: number;
  /** Cabeçalho cresce com a letra, mas devagar: 1 + (letra - 1) * grow, entre min e max. */
  headerGrow: number;
  headerMin: number;
  headerMax: number;
  /** Parte da folha que o cabeçalho da folha 1 pode ocupar; acima disso ele encolhe (sem cortar). */
  headerMaxShare: number;
  /** Menor fator do cabeçalho quando ele encolhe. */
  headerFloor: number;
  /** Folga inicial de cada coluna (px). */
  safety: number;
  token: string;
  /** Logo em SVG com os ids marcados por __VSLOGO__ (cada cópia ganha um prefixo próprio). */
  logo: string;
}

export interface ShowPdfResult {
  /** Folhas de papel que o PDF vai ter. */
  pages: number;
  /** Folhas montadas (igual a pages, a não ser que uma linha sozinha passe da folha). */
  sheets: number;
  scale: number;
  cols: number;
  /** Fator do cabeçalho usado (cresce com a letra; encolhe quando o nome do show é enorme). */
  head: number;
  /** Que item vai em qual coluna de qual folha: a prévia monta exatamente isto (modo 'plan'). */
  plan: number[][][];
  splitBlocks: boolean;
  overflow: boolean;
  /** Altura da página inteira (para a prévia ajustar o quadro). */
  height: number;
  /** devicePixelRatio da página na hora da medida (a janela do PDF mede com 1, como a impressão). */
  dpr: number;
  error?: string;
}

/** Folga a mais pedida pela janela do PDF quando a impressão saiu com mais folhas que a conta. */
export interface ShowPdfRedo {
  /** px a mais na altura de cada linha e barra. */
  item?: number;
  /** px a menos na altura útil de cada coluna. */
  safety?: number;
}

export function showPdfRuntime(plan: (input: SheetPlanInput) => SheetPlan, cfg: ShowPdfRuntimeConfig): void {
  const win = window as unknown as {
    __vsShowPdf?: ShowPdfResult;
    __vsShowPdfReady?: Promise<ShowPdfResult>;
    __vsShowPdfRedo?: (extra?: ShowPdfRedo) => Promise<ShowPdfResult>;
  };
  let resolveReady: (r: ShowPdfResult) => void = () => {};
  win.__vsShowPdfReady = new Promise<ShowPdfResult>((r) => { resolveReady = r; });

  const doc = document;
  const PAGE_H = (297 * 96) / 25.4;

  function post(msg: Record<string, unknown>) {
    try {
      if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*');
    } catch {
      // sem quem ouvir: nada a fazer
    }
  }

  function publish(res: ShowPdfResult) {
    win.__vsShowPdf = res;
    doc.documentElement.setAttribute('data-pages', String(res.pages));
    post({ type: 'vs-show-pdf', token: cfg.token, result: res });
  }

  function failed(msg: string): ShowPdfResult {
    return {
      pages: 0, sheets: 0, scale: 1, cols: 1, head: 1, plan: [], splitBlocks: false, overflow: false,
      height: 0, dpr: window.devicePixelRatio || 1, error: msg,
    };
  }

  const errorText = (e: unknown) => (e && (e as Error).message ? (e as Error).message : String(e));

  /**
   * Monta as folhas. null: a página ainda não tem tamanho (quadro escondido); tentar de novo.
   * extraItem / extraSafety: folga a mais (a janela do PDF pede quando a impressão não bateu).
   */
  function run(extraItem: number, extraSafety: number): ShowPdfResult | null {
    const src = doc.getElementById('vs-src');
    const out = doc.getElementById('vs-sheets');
    if (!src || !out) throw new Error('pagina_incompleta');
    const tpl = (sel: string) => src.querySelector(sel) as HTMLElement;
    const items = Array.prototype.slice.call(src.querySelectorAll('#vs-items > .it')) as HTMLElement[];
    const kinds: SheetItemKind[] = items.map((el) => (el.classList.contains('bar') ? 'bar' : 'song'));
    let logoCount = 0;

    const headerFactor = (s: number) => Math.min(cfg.headerMax, Math.max(cfg.headerMin, 1 + (s - 1) * cfg.headerGrow));
    const px = (v: string) => parseFloat(v) || 0;
    // Nas folhas de medida a logo vai vazia: a mesma tag <svg> (mesmo viewBox, mesmo tamanho na
    // folha) sem os desenhos e filtros, que custam quase um segundo de layout em 32 folhas.
    const svgTag = /<svg\b[^>]*>/.exec(cfg.logo);
    const logoBox = svgTag ? svgTag[0].split('__VSLOGO__').join('vslgm') + '</svg>' : '';

    /** light: folha só para medir (logo vazia). */
    function makeSheet(scale: number, cols: number, first: boolean, measure: boolean, head: number, light = measure) {
      const sheet = doc.createElement('div');
      sheet.className = measure ? 'sheet measure' : 'sheet';
      sheet.style.setProperty('--s', String(scale));
      sheet.style.setProperty('--h', String(head));
      sheet.style.setProperty('--cols', String(cols));
      const hd = tpl(first ? '.hd1' : '.hd2').cloneNode(true) as HTMLElement;
      const slots = hd.querySelectorAll('[data-logo]');
      for (let i = 0; i < slots.length; i++) {
        logoCount++;
        // o SVG da logo é o arquivo oficial (nada vindo do usuário); cada cópia com ids próprios
        slots[i].innerHTML = light && logoBox ? logoBox : cfg.logo.split('__VSLOGO__').join('vslg' + logoCount);
      }
      sheet.appendChild(hd);
      const bd = doc.createElement('div');
      bd.className = 'bd';
      const columns: HTMLElement[] = [];
      for (let c = 0; c < cols; c++) {
        const col = doc.createElement('div');
        col.className = 'col';
        col.appendChild(tpl('.ch').cloneNode(true));
        bd.appendChild(col);
        columns.push(col);
      }
      sheet.appendChild(bd);
      const ft = tpl('.ft').cloneNode(true) as HTMLElement;
      sheet.appendChild(ft);
      return { sheet, hd, bd, columns, ft };
    }

    /** Monta as folhas da distribuição na página. */
    function build(sheets: number[][][], scale: number, cols: number, head: number): HTMLElement[] {
      out!.textContent = '';
      const els: HTMLElement[] = [];
      sheets.forEach((columns, si) => {
        const s = makeSheet(scale, cols, si === 0, false, head);
        columns.forEach((list, ci) => {
          list.forEach((idx, pos) => {
            const c = items[idx].cloneNode(true) as HTMLElement;
            if (pos === 0 && c.classList.contains('bar')) c.classList.add('first');
            s.columns[ci].appendChild(c);
          });
        });
        out!.appendChild(s.sheet);
        els.push(s.sheet);
      });
      return els;
    }

    /**
     * Papéis de cada folha e o rodapé "folha X de Y". Uma folha mais alta que o papel (uma linha
     * sozinha maior que a folha) ocupa mais de um papel: o rodapé dela fica no último e a conta
     * segue os papéis, igual ao PDF.
     */
    function paper(els: HTMLElement[]): number {
      const spans = els.map((el) => Math.max(1, Math.ceil((el.getBoundingClientRect().height - 0.5) / PAGE_H)));
      let total = 0;
      for (const n of spans) total += n;
      let at = 0;
      els.forEach((el, i) => {
        at += spans[i];
        const pg = el.querySelector('.ft .pg');
        if (pg) pg.textContent = 'folha ' + at + ' de ' + total;
      });
      return total;
    }

    const layout = cfg.layout;

    // ---------- distribuição pronta: só monta ----------
    if (layout.mode === 'plan') {
      const cols = layout.cols === 2 ? 2 : 1;
      const sheets = Array.isArray(layout.sheets) ? layout.sheets : [];
      // cada item uma vez, na ordem, e nenhuma coluna além das da folha: senão algo sumiria
      let next = 0;
      let valid = sheets.length > 0;
      for (const sh of sheets) {
        if (!Array.isArray(sh) || sh.length > cols) { valid = false; break; }
        for (const col of sh) {
          if (!Array.isArray(col)) { valid = false; break; }
          for (const idx of col) {
            if (idx !== next) valid = false;
            next++;
          }
        }
      }
      if (!valid || next !== items.length) throw new Error('plano_invalido');
      const head = layout.head > 0 ? layout.head : headerFactor(layout.scale);
      const els = build(sheets, layout.scale, cols, head);
      const pages = paper(els);
      return {
        pages, sheets: els.length, scale: layout.scale, cols, head, plan: sheets, splitBlocks: false, overflow: false,
        height: Math.ceil(doc.documentElement.scrollHeight), dpr: window.devicePixelRatio || 1,
      };
    }

    const shapes: Array<{ scale: number; cols: number }> = [];
    if (layout.mode === 'auto') {
      for (const cols of [1, 2]) for (const s of cfg.autoScales) shapes.push({ scale: s, cols });
    } else if (layout.mode === 'manual') {
      shapes.push({ scale: layout.scale, cols: 1 }, { scale: layout.scale, cols: 2 });
    } else {
      shapes.push({ scale: layout.scale, cols: layout.cols === 2 ? 2 : 1 });
    }

    // ---------- medição: tudo montado fora da folha ----------
    const root = doc.createElement('div');
    root.className = 'measure-root';
    doc.body.appendChild(root);
    let sheetH = 0;
    let configs: SheetPlanConfig[] = [];
    const headOf: Record<string, number> = {};
    try {
      // altura de uma folha vazia (um pouco menor que o papel, para o rodapé nunca passar para a folha seguinte)
      const bare = doc.createElement('div');
      bare.className = 'sheet';
      root.appendChild(bare);
      sheetH = bare.getBoundingClientRect().height;
      // Quadro ainda sem desenho (escondido, aba em segundo plano): tudo mede zero e a conta sairia
      // com uma folha só e tudo amontoado. Espera o quadro ter tamanho e mede de novo.
      if (!(sheetH > PAGE_H * 0.5)) return null;

      // Cabeçalho: cresce com a letra, mas nunca passa de uma parte da folha. Um nome de show
      // enorme encolhe a letra do cabeçalho (nada é cortado) em vez de empurrar a lista para fora.
      const headerH = (h: number) => {
        const m = makeSheet(1, 1, true, true, h);
        root.appendChild(m.sheet);
        const v = m.hd.getBoundingClientRect().height;
        root.removeChild(m.sheet);
        return v;
      };
      const limit = sheetH * cfg.headerMaxShare;
      const headFor = (s: number) => {
        const h0 = headerFactor(s);
        const key = String(h0);
        if (headOf[key] !== undefined) return headOf[key];
        let h = h0;
        let H = headerH(h);
        let tooBig = h0;
        for (let i = 0; i < 12 && H > limit && h > cfg.headerFloor; i++) {
          tooBig = h;
          h = Math.max(cfg.headerFloor, h * Math.min(0.95, Math.max(0.5, limit / H)));
          H = headerH(h);
        }
        // encolheu: chega perto do maior fator que ainda cabe (entre o que cabe e o que passou)
        if (h < h0 && H <= limit) {
          for (let i = 0; i < 6 && tooBig - h > 0.01; i++) {
            const mid = (h + tooBig) / 2;
            if (headerH(mid) <= limit) h = mid; else tooBig = mid;
          }
        }
        headOf[key] = h;
        return h;
      };

      const scales: number[] = [];
      for (const sh of shapes) if (scales.indexOf(sh.scale) < 0) scales.push(sh.scale);
      const capSheets = scales.map((s) => ({
        first: makeSheet(s, 1, true, false, headFor(s), true),
        next: makeSheet(s, 1, false, false, headFor(s), true),
      }));
      const itemSheets = shapes.map((sh) => {
        const m = makeSheet(sh.scale, sh.cols, true, true, headFor(sh.scale));
        const clones = items.map((el) => {
          const c = el.cloneNode(true) as HTMLElement;
          if (c.classList.contains('bar')) c.classList.add('first');
          m.columns[0].appendChild(c);
          return c;
        });
        // a mesma barra sem ser a primeira da coluna: a diferença é o vão antes dela
        const barIdx = kinds.indexOf('bar');
        const gapProbe = barIdx >= 0 ? (items[barIdx].cloneNode(true) as HTMLElement) : null;
        if (gapProbe) m.columns[0].appendChild(gapProbe);
        return { m, clones, barIdx, gapProbe };
      });
      for (const c of capSheets) { root.appendChild(c.first.sheet); root.appendChild(c.next.sheet); }
      for (const it of itemSheets) root.appendChild(it.m.sheet);

      const bodyHeight = (bd: HTMLElement) => {
        const st = getComputedStyle(bd);
        return bd.getBoundingClientRect().height - px(st.paddingTop) - px(st.paddingBottom);
      };
      const capOf = scales.map((_, i) => ({ first: bodyHeight(capSheets[i].first.bd), next: bodyHeight(capSheets[i].next.bd) }));
      configs = itemSheets.map((it, i) => {
        const sh = shapes[i];
        const cap = capOf[scales.indexOf(sh.scale)];
        const ch = it.m.columns[0].firstElementChild as HTMLElement;
        const chH = ch.getBoundingClientRect().height + px(getComputedStyle(ch).marginBottom);
        const measured = it.clones.map((c) => c.getBoundingClientRect().height);
        const heights = measured.map((h) => h + extraItem);
        const barGap = it.gapProbe ? Math.max(0, it.gapProbe.getBoundingClientRect().height - measured[it.barIdx]) : 0;
        let nameEm = Infinity;
        const nm = it.m.columns[0].querySelector('.row .nm') as HTMLElement | null;
        if (nm) {
          const fs = px(getComputedStyle(nm).fontSize);
          if (fs > 0) nameEm = nm.getBoundingClientRect().width / fs;
        }
        return { cols: sh.cols, scale: sh.scale, heights, barGap, capFirst: cap.first - chH, capNext: cap.next - chH, nameEm };
      });
    } finally {
      doc.body.removeChild(root);
    }
    // o que foi medido fica à vista para conferir (roteiro de teste)
    (window as unknown as { __vsShowPdfMeasure?: unknown }).__vsShowPdfMeasure = { kinds, configs, sheetH, extraItem, extraSafety };

    /** Fator do cabeçalho já medido para a letra (o mesmo da medição). */
    const headFor0 = (s: number): number => {
      const h0 = headerFactor(s);
      const h = headOf[String(h0)];
      return h !== undefined ? h : h0;
    };

    // ---------- montagem; se alguma folha passar da altura, mais folga e de novo ----------
    let safety = cfg.safety + extraSafety;
    let picked: SheetPlan | null = null;
    let sheetEls: HTMLElement[] = [];
    let mode: 'auto' | 'manual' | 'fixed' = layout.mode;
    let fixedCfg: SheetPlanConfig[] = configs;
    for (let attempt = 0; attempt < 5; attempt++) {
      picked = plan({ kinds, configs: fixedCfg, mode, safety, minNameEmTwoCols: cfg.minNameEmTwoCols });
      const shape = fixedCfg[Math.max(0, picked.config)];
      sheetEls = build(picked.sheets, shape.scale, shape.cols, headFor0(shape.scale));
      // a folha tem a altura mínima de uma folha vazia; maior que isso = algo passou do fim
      let worst = 0;
      for (const el of sheetEls) worst = Math.max(worst, el.getBoundingClientRect().height - sheetH);
      if (worst <= 0.5 || picked.overflow) break;
      // a medida não bateu com a montagem: a mesma forma, com a folga do que passou
      safety += worst + 1;
      fixedCfg = [shape];
      mode = 'fixed';
    }
    if (!picked) throw new Error('sem_plano');
    const shape = fixedCfg[Math.max(0, picked.config)];
    const pages = paper(sheetEls);
    return {
      pages,
      sheets: sheetEls.length,
      scale: shape.scale,
      cols: shape.cols,
      head: headFor0(shape.scale),
      plan: picked.sheets,
      splitBlocks: picked.splitBlocks,
      overflow: picked.overflow,
      height: Math.ceil(doc.documentElement.scrollHeight),
      dpr: window.devicePixelRatio || 1,
    };
  }

  // A janela do PDF pede de novo, com mais folga, quando a impressão sai com mais folhas que a
  // conta (ou depois de acertar o zoom da janela). Devolve o resultado novo.
  win.__vsShowPdfRedo = (extra?: ShowPdfRedo) => new Promise<ShowPdfResult>((resolve) => {
    setTimeout(() => {
      let res: ShowPdfResult;
      try {
        res = run(Number(extra && extra.item) || 0, Number(extra && extra.safety) || 0) || failed('pagina_sem_tamanho');
      } catch (e) {
        res = failed(errorText(e));
      }
      publish(res);
      resolve(res);
    }, 30);
  });

  let started = false;
  let tries = 0;
  const first = (res: ShowPdfResult) => {
    publish(res);
    resolveReady(res);
  };
  const attempt = () => {
    try {
      const res = run(0, 0);
      if (res) { first(res); return; }
      // sem tamanho: de novo daqui a pouco (até uns 30 s; em segundo plano o relógio fica mais lento)
      tries++;
      if (tries < 200) { setTimeout(attempt, 150); return; }
      throw new Error('pagina_sem_tamanho');
    } catch (e) {
      first(failed(errorText(e)));
    }
  };
  const start = () => {
    if (started) return;
    started = true;
    attempt();
  };
  const fonts = (doc as Document & { fonts?: { ready?: Promise<unknown> } }).fonts;
  if (fonts && fonts.ready) fonts.ready.then(start, start);
  setTimeout(start, 1500);
}
