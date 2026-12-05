// Decisão das folhas do PDF do show: qual tamanho de letra, quantas colunas e que linha vai em
// qual coluna de qual folha, a partir das alturas MEDIDAS no próprio Chromium (ver
// showPdfRuntime.ts). Sem DOM e sem nada de fora: a função vai escrita dentro da página do PDF
// (planShowSheets.toString()), por isso tudo o que ela usa fica dentro dela.

export type SheetItemKind = 'bar' | 'song';

/** Uma forma possível da folha: tamanho da letra e número de colunas, com o que foi medido nela. */
export interface SheetPlanConfig {
  /** 1 ou 2 colunas por folha. */
  cols: number;
  /** Tamanho da letra da lista (1 = normal). */
  scale: number;
  /** Altura de cada item, na ordem; a barra de bloco medida como primeira da coluna (sem o vão de cima). */
  heights: number[];
  /** Quanto a barra de bloco cresce quando não é a primeira da coluna (o vão antes dela). */
  barGap: number;
  /** Altura útil de uma coluna na folha 1 (abaixo do cabeçalho das colunas). */
  capFirst: number;
  /** Altura útil de uma coluna nas folhas seguintes (cabeçalho menor). */
  capNext: number;
  /** Largura do nome da música medida em "em" da letra do nome (quantas letras cabem por linha). */
  nameEm: number;
}

export interface SheetPlanInput {
  kinds: SheetItemKind[];
  /** Na ordem de preferência (a mais legível primeiro). */
  configs: SheetPlanConfig[];
  /**
   * 'auto': a regra do ajuste automático (menos folhas; entre as formas com esse número de folhas,
   * as que não partem bloco; numa folha, a primeira da lista; em mais folhas, a letra maior).
   * 'manual': tamanho escolhido à mão, configs = [1 coluna, 2 colunas].
   * 'fixed': uma forma só, só distribui.
   */
  mode: 'auto' | 'manual' | 'fixed';
  /** Folga tirada da altura útil de cada coluna (px). */
  safety?: number;
  /** Duas colunas só quando o nome tem pelo menos esta largura (em). */
  minNameEmTwoCols?: number;
}

export interface SheetPlan {
  /** Índice da forma escolhida em configs. */
  config: number;
  /** Folhas -> colunas -> índices dos itens. */
  sheets: number[][][];
  /** Algum bloco ficou partido entre colunas ou folhas. */
  splitBlocks: boolean;
  /** Algum item sozinho é mais alto que a coluna (não há como caber; a folha cresce). */
  overflow: boolean;
}

/** Largura mínima do nome, em "em", para usar duas colunas (cerca de 9 letras maiúsculas por linha). */
export const MIN_NAME_EM_TWO_COLS = 6.5;

export function planShowSheets(input: SheetPlanInput): SheetPlan {
  const kinds = input.kinds;
  const safety = typeof input.safety === 'number' && input.safety > 0 ? input.safety : 0;
  const minEm = typeof input.minNameEmTwoCols === 'number' ? input.minNameEmTwoCols : 6.5;

  // Grupos: uma barra de bloco e as músicas até a próxima barra; músicas antes da primeira barra
  // formam um grupo sem barra (que pode quebrar à vontade: não é um bloco).
  const groups: Array<{ start: number; end: number; bar: boolean }> = [];
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] === 'bar' || groups.length === 0) groups.push({ start: i, end: i + 1, bar: kinds[i] === 'bar' });
    else groups[groups.length - 1].end = i + 1;
  }

  function layout(cfg: SheetPlanConfig, keepBlocks: boolean) {
    const h = cfg.heights;
    const perSheet = Math.max(1, Math.floor(cfg.cols));
    const cap = (k: number) => (k < perSheet ? cfg.capFirst : cfg.capNext) - safety;
    const columns: number[][] = [[]];
    let k = 0;
    let used = 0;
    let overflow = false;
    let splitBlocks = false;
    const newColumn = () => { columns.push([]); k++; used = 0; };
    const itemH = (i: number, top: boolean) => h[i] + (kinds[i] === 'bar' && !top ? cfg.barGap : 0);
    const groupH = (g: { start: number; end: number }, top: boolean) => {
      let sum = 0;
      for (let i = g.start; i < g.end; i++) sum += itemH(i, top && i === g.start);
      return sum;
    };

    for (const g of groups) {
      // bloco inteiro na coluna seguinte quando não cabe no resto desta e cabe inteiro numa nova
      if (keepBlocks && g.bar && used > 0 && used + groupH(g, false) > cap(k) && groupH(g, true) <= cap(k + 1)) newColumn();
      const firstCol = k;
      for (let i = g.start; i < g.end; i++) {
        let hi = itemH(i, used === 0);
        // a barra nunca fica sozinha no fim da coluna: vai junto com a primeira música do bloco
        const need = hi + (kinds[i] === 'bar' && i + 1 < g.end ? h[i + 1] : 0);
        if (used > 0 && used + need > cap(k)) {
          newColumn();
          hi = itemH(i, true);
        }
        if (used === 0 && hi > cap(k)) overflow = true;
        columns[k].push(i);
        used += hi;
      }
      if (g.bar && k !== firstCol) splitBlocks = true;
    }

    const sheets: number[][][] = [];
    for (let c = 0; c < columns.length; c += perSheet) {
      const sheet = columns.slice(c, c + perSheet);
      while (sheet.length < perSheet) sheet.push([]);
      sheets.push(sheet);
    }
    return { sheets, splitBlocks, overflow };
  }

  // Blocos inteiros sempre que isso não custar uma folha a mais.
  function best(cfg: SheetPlanConfig) {
    const whole = layout(cfg, true);
    const loose = layout(cfg, false);
    return whole.sheets.length <= loose.sheets.length ? whole : loose;
  }

  const readable = (cfg: SheetPlanConfig) => cfg.cols < 2 || !(cfg.nameEm < minEm);
  const configs = input.configs;
  if (configs.length === 0) return { config: -1, sheets: [[[]]], splitBlocks: false, overflow: false };

  if (input.mode === 'fixed') {
    const r = best(configs[0]);
    return { config: 0, sheets: r.sheets, splitBlocks: r.splitBlocks, overflow: r.overflow };
  }

  if (input.mode === 'manual') {
    const one = best(configs[0]);
    const twoCfg = configs[1];
    const two = twoCfg && readable(twoCfg) ? best(twoCfg) : null;
    // 1 coluna se ela não precisar de mais folhas que 2 colunas
    const useTwo = !!two && (two.sheets.length < one.sheets.length || (one.overflow && !two.overflow));
    const r = useTwo && two ? two : one;
    return { config: useTwo ? 1 : 0, sheets: r.sheets, splitBlocks: r.splitBlocks, overflow: r.overflow };
  }

  // auto: o menor número de folhas possível. Entre as formas com esse número de folhas, primeiro
  // as que não partem bloco; numa folha só, a ordem da regra (1 coluna do maior para o menor,
  // depois 2 colunas: a primeira da lista); em mais folhas, a de letra maior (empate: 1 coluna,
  // que vem antes na lista).
  const results = configs.map((cfg) => (readable(cfg) ? best(cfg) : null));
  const anyFits = results.some((r) => !!r && !r.overflow);
  const usable = (i: number) => {
    const r = results[i];
    return !!r && !(anyFits && r.overflow);
  };
  let fewest = Infinity;
  for (let i = 0; i < results.length; i++) if (usable(i)) fewest = Math.min(fewest, results[i]!.sheets.length);
  const same: number[] = [];
  for (let i = 0; i < results.length; i++) if (usable(i) && results[i]!.sheets.length === fewest) same.push(i);
  const whole: number[] = [];
  for (const i of same) if (!results[i]!.splitBlocks) whole.push(i);
  const pool = whole.length > 0 ? whole : same;
  let pick = pool.length > 0 ? pool[0] : 0;
  if (fewest > 1) {
    for (const i of pool) if (configs[i].scale > configs[pick].scale + 1e-9) pick = i;
  }
  const r = results[pick] ?? best(configs[pick]);
  return { config: pick, sheets: r.sheets, splitBlocks: r.splitBlocks, overflow: r.overflow };
}
