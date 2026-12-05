// PDF do show: os dados (mesma lista da playlist do show), o escape do HTML, a banda vazia, nada de
// CSS que corte texto, a decisão das folhas (regra do ajuste automático e dos botões A− / A+), o
// atalho registrado e as opções do printToPDF. A medida das alturas de verdade roda no Chromium
// (roteiro de teste fora do repositório); aqui a decisão recebe alturas de mentira.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register, createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const real = (p) => new URL(`../src/${p}`, import.meta.url).href;
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// '@/...' para o node: os módulos puros vêm do próprio src; o cliente do Supabase e o estique de
// tempo viram falsos (não entram na conta do BPM e do tom).
register('data:text/javascript,' + encodeURIComponent(`
const real = ${JSON.stringify({
  '@/lib/medley': real('lib/medley.ts'),
  '@/lib/grid': real('lib/grid.ts'),
  '@/lib/musicKey': real('lib/musicKey.ts'),
  '@/lib/musicianApi': real('lib/musicianApi.ts'),
  './musicianTypes': real('lib/musicianTypes.ts'),
  '@/lib/songMeta': real('lib/songMeta.ts'),
  '@/lib/formatTime': real('lib/formatTime.ts'),
  '@/lib/exportPlan': real('lib/exportPlan.ts'),
  '@/lib/shows': real('lib/shows.ts'),
  '@/lib/blocks': real('lib/blocks.ts'),
})};
const stubs = {
  './supabaseClient': 'export const supabase = {};',
  '@/lib/timeStretch': 'export const bpmAdjustToAlpha = (b) => 120 / (120 + b);',
};
export async function resolve(spec, ctx, next) {
  if (real[spec]) return { shortCircuit: true, url: real[spec] };
  if (stubs[spec]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  return next(spec, ctx);
}
`));

const { showPdfDoc, showPdfFileName, inactiveShowList } = await import('../src/lib/showPdfData.ts');
const { switchShow } = await import('../src/lib/shows.ts');
const { resolveBlocks, orderBlocks } = await import('../src/lib/blocks.ts');
const pdfExport = await import('../src/lib/showPdfExport.ts');
const { saveShowPdfDesktop, pdfSaver, PDF_SAVE_ONLY_DESKTOP, PDF_SAVE_OLD_DESKTOP } = pdfExport;
const { songListMeta } = await import('../src/lib/songMeta.ts');
const { playedDuration } = await import('../src/lib/medley.ts');
const { formatTime } = await import('../src/lib/formatTime.ts');
const pdf = await import('../src/lib/showPdf.ts');
const { planShowSheets, MIN_NAME_EM_TWO_COLS } = await import('../src/lib/showPdfPlan.ts');
const { COMMAND_BY_ID } = await import('../src/lib/shortcuts/registry.ts');

const LOGO = read('public/logo-solta.svg');

// ---------- dados ----------

/** showTotalSeconds da playlist (ShowRundown.tsx), sem o React: o mesmo texto, sem os tipos. */
async function loadShowTotalSeconds() {
  const ts = (await import('typescript')).default;
  const src = read('src/components/ShowRundown.tsx');
  const m = src.match(/export function showTotalSeconds[\s\S]*?\n}\n/);
  assert.ok(m, 'showTotalSeconds continua em ShowRundown.tsx');
  const js = ts.transpileModule(m[0].replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  return new Function('playedDuration', `${js}\nreturn showTotalSeconds;`)(playedDuration);
}

const song = (id, over = {}) => ({ id, name: `Música ${id}`, bpm: 120, bpmDetected: true, bpmAdjust: 0, tuner: 0, duration: 200, ...over });
const entry = (songId, order, over = {}) => ({ id: `e-${songId}-${order}`, songId, order, duration: 200, ...over });

test('dados: número seguido, nome da entrada, BPM e tom da lista, barra de bloco quando o bloco muda', async () => {
  const songs = [
    song('a', { name: 'Evidências', bpm: 92, musicKey: 'G', duration: 187 }),
    song('b', { name: 'Asa Branca', bpm: 140, bpmAdjust: 6, musicKey: 'Em', tuner: 2, duration: 245 }),
    song('c', { name: 'Sem Tom', bpm: 100, bpmMissing: true, bpmDetected: false, duration: 61 }),
    song('d', { name: 'Detectada', bpm: 80, duration: 3725 }),
    song('e', { name: 'Medley', duration: 420, medley: [
      { id: 'p1', name: 'Parte 1', start: 0, enabled: false },
      { id: 'p2', name: 'Parte 2', start: 120, tuner: 3 },
    ] }),
  ];
  const blocks = [{ id: 'b1', name: 'Abertura' }, { id: 'b2', name: 'Forró & cia' }];
  const playlist = [
    entry('a', 0, { blockId: 'b1', duration: 187 }),
    entry('b', 1, { blockId: 'b1', duration: 245, name: 'Asa Branca (ao vivo)' }),
    entry('c', 2, { duration: 61 }),
    entry('d', 3, { blockId: 'b2', duration: 3725 }),
    entry('e', 4, { blockId: 'b2', duration: 420 }),
    entry('a', 5, { blockId: 'b1', duration: 187 }),
    entry('sumiu', 6, { duration: 30 }),
  ];
  const songKeys = { d: { key: 'Bb' } };
  const doc = showPdfDoc({ showName: 'Show de Sábado', bandName: 'Banda X', playlist, songs, blocks, songKeys });

  assert.equal(doc.songCount, 7);
  const kinds = doc.items.map((it) => (it.kind === 'block' ? `[${it.name}]` : it.num));
  // barra quando o bloco muda (o b1 volta no fim: barra de novo); música sem bloco não ganha barra
  assert.deepEqual(kinds, ['[Abertura]', '01', '02', '03', '[Forró & cia]', '04', '05', '[Abertura]', '06', '07']);
  const songsOut = doc.items.filter((it) => it.kind === 'song');
  assert.equal(songsOut[1].name, 'Asa Branca (ao vivo)', 'o nome é o da entrada da playlist');
  for (const [i, sg] of songs.entries()) {
    const meta = songListMeta(sg, songKeys);
    assert.equal(songsOut[i].bpm, meta.bpm || '?');
    assert.equal(songsOut[i].key, meta.key || '?');
  }
  assert.equal(songsOut[2].bpm, '?', 'BPM faltando sai "?"');
  assert.equal(songsOut[2].key, '?', 'tom faltando sai "?"');
  assert.equal(songsOut[3].key, songListMeta(songs[3], songKeys).key, 'tom detectado (songKeys)');
  assert.equal(songsOut[6].name, '', 'música que não existe mais: sem nome inventado');
  assert.equal(songsOut[6].key, '?');
  assert.equal(songsOut[3].time, '1:02:05');
  assert.equal(songsOut[2].time, '1:01');

  // duração do bloco: soma das músicas dele na lista inteira (como a playlist)
  const bars = doc.items.filter((it) => it.kind === 'block');
  const secs = (id) => playedDuration(songs.find((s) => s.id === id), playlist.find((p) => p.songId === id).duration);
  const fmt = formatTime;
  // (a Asa Branca com +6 BPM fica mais curta: o tempo é o tocado)
  assert.equal(bars[0].time, fmt(secs('a') + secs('b') + secs('a')));
  assert.ok(secs('b') < 245);
  assert.equal(bars[1].time, fmt(3725 + secs('e')));

  // total igual ao da playlist (showTotalSeconds)
  const showTotalSeconds = await loadShowTotalSeconds();
  assert.equal(doc.totalTime, fmt(showTotalSeconds(playlist, songs)));
});

test('dados: show vazio e entradas estranhas', () => {
  const doc = showPdfDoc({ showName: 'Vazio', bandName: '', playlist: [], songs: [], blocks: [] });
  assert.equal(doc.songCount, 0);
  assert.equal(doc.totalTime, '0:00');
  assert.deepEqual(doc.items, []);
  const odd = showPdfDoc({
    showName: 'X', bandName: '', blocks: [],
    songs: [song('a', { duration: NaN })],
    playlist: [entry('a', 0, { duration: Infinity }), null, entry('a', 1, { duration: -5 })],
  });
  assert.equal(odd.songCount, 2);
  assert.equal(odd.totalTime, '0:00');
  assert.deepEqual(odd.items.map((it) => it.num), ['01', '02']);
});

/** Barras e músicas como texto ("[Bloco 01 3:20]", "Charlie"), para comparar com a timeline. */
const lineup = (doc) => doc.items.map((it) => (it.kind === 'block' ? `[${it.name} ${it.time}]` : it.name));

test('show não ativo: mesmos blocos, barras e nomes que a timeline mostra ao ativar o show', () => {
  const songs = [
    song('a', { name: 'Alfa' }), song('b', { name: 'Bravo' }), song('c', { name: 'Charlie' }), song('d', { name: 'Delta' }),
  ];
  // Show Padrão: Alfa e Bravo no bloco 1, Charlie e Delta no bloco 2 (nomes automáticos)
  const blocks = [{ id: 'b1', name: 'Bloco 01', order: 0 }, { id: 'b2', name: 'Bloco 02', order: 1 }];
  const base = [
    entry('a', 0, { name: 'Alfa', blockId: 'b1' }), entry('b', 1, { name: 'Bravo', blockId: 'b1' }),
    entry('c', 2, { name: 'Charlie', blockId: 'b2' }), entry('d', 3, { name: 'Delta', blockId: 'b2' }),
  ];
  // Show criado em outra ordem (C, A, D, B): cada entrada copiou o bloco da música (entriesForSongs)
  const mixed = [
    entry('c', 0, { name: 'Charlie', blockId: 'b2' }), entry('a', 1, { name: 'Alfa', blockId: 'b1' }),
    entry('d', 2, { name: 'Delta', blockId: 'b2' }), entry('b', 3, { name: 'Bravo', blockId: 'b1' }),
  ];
  const shows = [{ id: 'x', name: 'Misturado', playlist: mixed }];
  // como a timeline mostra o show ativado (activateShow: switchShow + resolveBlocks + orderBlocks)
  const timeline = (state, id) => {
    const patch = switchShow(state, id);
    const playlist = resolveBlocks(patch.playlist);
    return showPdfDoc({ showName: 'S', bandName: '', playlist, songs, blocks: orderBlocks(state.blocks, playlist) });
  };
  const pdfOf = (entries, state) => {
    const l = inactiveShowList(entries, songs, state.blocks);
    return showPdfDoc({ showName: 'S', bandName: '', playlist: l.playlist, songs, blocks: l.blocks });
  };

  // outro show, com o Show Padrão ativo
  const padrao = { playlist: base, shows, activeShowId: null, defaultPlaylist: null, songs, blocks };
  const pdf = pdfOf(mixed, padrao);
  assert.deepEqual(lineup(pdf), lineup(timeline(padrao, 'x')));
  assert.deepEqual(lineup(pdf), ['[Bloco 01 3:20]', 'Charlie', '[Bloco 02 10:00]', 'Alfa', 'Delta', 'Bravo']);

  // Show Padrão com o show misturado ativo (os blocos do store foram renumerados para ele)
  const live = resolveBlocks(mixed);
  const ativo = { playlist: live, shows, activeShowId: 'x', defaultPlaylist: base, songs, blocks: orderBlocks(blocks, live) };
  const padraoPdf = pdfOf(base, ativo);
  assert.deepEqual(lineup(padraoPdf), lineup(timeline(ativo, null)));
  assert.deepEqual(lineup(padraoPdf), ['[Bloco 01 6:40]', 'Alfa', 'Bravo', '[Bloco 02 6:40]', 'Charlie', 'Delta']);

  // música que saiu do projeto não entra; lista estranha não quebra
  const semB = inactiveShowList(mixed, songs.filter((sg) => sg.id !== 'b'), blocks);
  assert.deepEqual(semB.playlist.map((p) => p.songId), ['c', 'a', 'd']);
  assert.deepEqual(inactiveShowList(null, songs, blocks).playlist, []);
});

test('nome do arquivo: sem caracteres proibidos, nunca vazio', () => {
  assert.equal(showPdfFileName('Show de Sábado'), 'Show de Sábado.pdf');
  const bad = showPdfFileName('a\\b/c:d*e?f"g<h>i|j');
  assert.doesNotMatch(bad.replace(/\.pdf$/, ''), /[\\/:*?"<>|]/);
  assert.equal(showPdfFileName(''), 'Show.pdf');
  assert.equal(showPdfFileName('   '), 'Show.pdf');
  assert.equal(showPdfFileName('Fim. . '), 'Fim.pdf');
  assert.doesNotMatch(showPdfFileName('linha\nnova\ttab'), /[\n\t]/);
  assert.ok(showPdfFileName('x'.repeat(400)).length <= 124);
});

// ---------- HTML ----------

const sample = (over = {}) => showPdfDoc({
  showName: 'Show', bandName: 'Banda', blocks: [{ id: 'b1', name: 'Bloco' }],
  songs: [song('a'), song('b')],
  playlist: [entry('a', 0, { blockId: 'b1' }), entry('b', 1)],
  ...over,
});

test('HTML: escape de nome do show, da banda, do bloco e da música', () => {
  const evil = '<script>alert(1)</script>"\'&';
  const doc = showPdfDoc({
    showName: evil, bandName: evil, blocks: [{ id: 'b1', name: evil }],
    songs: [song('a', { name: evil })], playlist: [entry('a', 0, { blockId: 'b1', name: evil })],
  });
  const html = pdf.buildShowPdfHtml(doc, { logoSvg: LOGO });
  assert.ok(!html.includes('<script>alert'), 'nenhuma tag do usuário vira tag');
  assert.equal(html.split('</script>').length - 1, 1, 'só o script da paginação');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;'));
  assert.equal(pdf.escapeHtml('<a href="x">\'&'), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
  assert.equal(pdf.escapeHtml(null), '');
});

test('HTML: banda vazia não imprime nada no lugar', () => {
  for (const bandName of ['', '   ']) {
    const html = pdf.buildShowPdfHtml(sample({ bandName }), { logoSvg: LOGO });
    assert.ok(!html.includes('class="band"'), `banda ${JSON.stringify(bandName)}`);
  }
  const html = pdf.buildShowPdfHtml(sample({ bandName: 'Os Tais' }), { logoSvg: LOGO });
  assert.equal(html.split('class="band"').length - 1, 2, 'cabeçalho da folha 1 e o das seguintes');
});

test('HTML: nenhum CSS que corte ou esconda texto', () => {
  const html = pdf.buildShowPdfHtml(sample(), { logoSvg: LOGO });
  const style = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  for (const bad of [/text-overflow/, /ellipsis/, /nowrap/, /line-clamp/, /overflow\s*:\s*(hidden|clip)/, /\.\.\.|…/]) {
    assert.doesNotMatch(style, bad);
  }
  assert.match(style, /\.row \.nm \{[^}]*overflow-wrap: anywhere/, 'nome longo quebra linha');
  assert.match(style, /\.bar \.bn \{[^}]*overflow-wrap: anywhere/, 'nome do bloco longo quebra linha');
  assert.match(style, /@page \{ size: A4; margin: 0; \}/);
  // nenhuma borda que muda com a letra fica abaixo de 1 px (65% de 1,5 px = 0,975 px arredondava
  // diferente na tela e na impressão e o PDF saía com uma folha a mais)
  assert.match(style, /\.row \.k span \{[^}]*border: max\(1px, calc\(1\.5px \* var\(--s\)\)\) solid #f5a623/);
  const scaled = [...style.matchAll(/border(?:-(?:top|bottom|left|right))?:\s*([^;]*calc\([^;]*);/g)].map((m) => m[1]);
  assert.ok(scaled.length >= 3);
  for (const b of scaled) assert.match(b, /^max\(1px, calc\(/, `borda sem piso de 1 px: ${b}`);
  // sem coluna de hora de início; as colunas do PlaylistPanel largo
  assert.match(html, /<span>Nº<\/span><span>Música<\/span><span class="r">BPM<\/span><span class="c">Tom<\/span><span class="r">Tempo<\/span>/);
  assert.doesNotMatch(html, /In[ií]cio/);
});

test('HTML: logo oficial embutida, ids marcados por cópia, nada de rede', () => {
  const html = pdf.buildShowPdfHtml(sample(), { logoSvg: LOGO });
  assert.match(html, /Content-Security-Policy" content="default-src &#39;none&#39;/);
  assert.doesNotMatch(html, /\bsrc="https?:|href="https?:|url\(https?:/);
  const scoped = pdf.scopedLogoSvg(LOGO);
  const ids = [...LOGO.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  for (const id of ids) assert.ok(scoped.includes(`id="__VSLOGO__-${id}"`), id);
  assert.doesNotMatch(scoped, /url\(#(?!__VSLOGO__-)/);
  assert.doesNotMatch(scoped, /<\?xml/);
  assert.match(scoped, /^<svg aria-hidden="true"/);
});

test('letra: passos de 10%, piso no mínimo legível e teto em 200%', () => {
  assert.equal(pdf.SHOW_PDF_MIN_SCALE, 0.65);
  assert.equal(pdf.SHOW_PDF_MAX_SCALE, 2);
  assert.equal(pdf.stepScale(1, 1), 1.1);
  assert.equal(pdf.stepScale(1, -1), 0.9);
  assert.equal(pdf.stepScale(0.85, 1), 0.9);
  assert.equal(pdf.stepScale(0.85, -1), 0.8);
  assert.equal(pdf.stepScale(0.7, -1), 0.65);
  assert.equal(pdf.stepScale(0.65, -1), 0.65);
  assert.equal(pdf.stepScale(0.65, 1), 0.7);
  assert.equal(pdf.stepScale(1.95, 1), 2);
  assert.equal(pdf.stepScale(2, 1), 2);
  assert.equal(pdf.canShrink(0.65), false);
  assert.equal(pdf.canShrink(0.7), true);
  assert.equal(pdf.canGrow(2), false);
  assert.equal(pdf.canGrow(1.9), true);
  assert.equal(pdf.scaleLabel(0.85), 'Letra 85%');
  assert.deepEqual(pdf.SHOW_PDF_AUTO_SCALES, [1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.65]);
});

// ---------- decisão das folhas ----------

const CAP_FIRST = 900;
const CAP_NEXT = 1000;
const SONG_H = 30;
const BAR_H = 34;
const AUTO = pdf.SHOW_PDF_AUTO_SCALES;

/** Forma de mentira: a altura acompanha a letra; o nome em 2 colunas tem 10 em na letra 100%. */
function shape(kinds, cols, scale, over = {}) {
  return {
    cols, scale,
    heights: kinds.map((k) => (k === 'bar' ? BAR_H : SONG_H) * scale),
    barGap: 13 * scale,
    capFirst: CAP_FIRST,
    capNext: CAP_NEXT,
    nameEm: cols === 1 ? 30 / scale : 10 / scale,
    ...over,
  };
}

/** A mesma ordem da página: 1 coluna do maior para o menor, depois 2 colunas. */
function autoShapes(kinds, over) {
  const out = [];
  for (const cols of [1, 2]) for (const s of AUTO) out.push(shape(kinds, cols, s, over));
  return out;
}

const songsOnly = (n) => Array.from({ length: n }, () => 'song');

/** Confere a distribuição: tudo em ordem, uma vez só, nenhuma coluna passa da altura. */
function checkLayout(plan, cfg, kinds, safety = 0) {
  const flat = plan.sheets.flat(2);
  assert.deepEqual(flat, kinds.map((_, i) => i), 'cada linha uma vez, na ordem (nenhuma partida ou repetida)');
  plan.sheets.forEach((sheet, si) => {
    assert.equal(sheet.length, cfg.cols, 'toda folha com o número de colunas da forma');
    sheet.forEach((col, ci) => {
      const cap = (si === 0 ? cfg.capFirst : cfg.capNext) - safety;
      const used = col.reduce((a, i, pos) => a + cfg.heights[i] + (kinds[i] === 'bar' && pos > 0 ? cfg.barGap : 0), 0);
      if (col.length > 1) assert.ok(used <= cap + 1e-9, `folha ${si + 1} coluna ${ci + 1}: ${used} > ${cap}`);
      // a barra de bloco nunca fica sozinha no fim da coluna
      const last = col[col.length - 1];
      if (col.length && kinds[last] === 'bar' && kinds[last + 1] === 'song') {
        const nextColHasIt = flat.indexOf(last + 1) > flat.indexOf(last);
        assert.ok(!nextColHasIt || col.includes(last + 1), 'barra órfã no fim da coluna');
      }
    });
  });
}

/** Menor número de folhas entre as formas legíveis. */
function minSheets(kinds, shapes) {
  return Math.min(...shapes
    .filter((c) => c.cols < 2 || c.nameEm >= MIN_NAME_EM_TWO_COLS)
    .map((c) => planShowSheets({ kinds, configs: [c], mode: 'fixed' }).sheets.length));
}

test('automático: 1 coluna no tamanho normal quando cabe', () => {
  const kinds = songsOnly(28);
  const configs = autoShapes(kinds);
  const plan = planShowSheets({ kinds, configs, mode: 'auto' });
  assert.equal(plan.config, 0);
  assert.equal(plan.sheets.length, 1);
  assert.equal(configs[plan.config].cols, 1);
  assert.equal(configs[plan.config].scale, 1);
  checkLayout(plan, configs[plan.config], kinds);
});

test('automático: letra menor antes de 2 colunas', () => {
  // 35 x 30 = 1050 > 900; a 85%: 35 x 25,5 = 892,5
  const kinds = songsOnly(35);
  const configs = autoShapes(kinds);
  const plan = planShowSheets({ kinds, configs, mode: 'auto' });
  assert.equal(plan.sheets.length, 1);
  assert.deepEqual([configs[plan.config].cols, configs[plan.config].scale], [1, 0.85]);
  checkLayout(plan, configs[plan.config], kinds);
});

test('automático: 2 colunas quando 1 coluna no mínimo legível não cabe numa folha', () => {
  // 1 coluna a 65%: 70 x 19,5 = 1365 > 900; 2 colunas a 100%: 35 x 30 = 1050 > 900; a 85%: 892,5
  const kinds = songsOnly(70);
  const configs = autoShapes(kinds);
  const plan = planShowSheets({ kinds, configs, mode: 'auto' });
  assert.equal(plan.sheets.length, 1);
  assert.deepEqual([configs[plan.config].cols, configs[plan.config].scale], [2, 0.85]);
  checkLayout(plan, configs[plan.config], kinds);
});

test('automático: mais folhas só quando nada cabe; com N folhas, a forma mais legível', () => {
  // 2 colunas a 65%: 46 linhas por coluna na folha 1 e 51 nas seguintes (92, 194, 296, 398)
  for (const [n, want] of [[100, 2], [200, 3], [350, 4]]) {
    const kinds = songsOnly(n);
    const configs = autoShapes(kinds);
    const plan = planShowSheets({ kinds, configs, mode: 'auto' });
    assert.equal(plan.sheets.length, want, `${n} músicas`);
    assert.equal(plan.sheets.length, minSheets(kinds, configs), 'o menor número de folhas possível');
    // com mais de uma folha: nenhuma forma de letra maior cabe no mesmo número de folhas
    for (const [i, c] of configs.entries()) {
      const r = planShowSheets({ kinds, configs: [c], mode: 'fixed' });
      if (r.sheets.length === plan.sheets.length) assert.ok(c.scale <= configs[plan.config].scale, `forma ${i} (${c.cols}c ${c.scale}) também caberia`);
    }
    checkLayout(plan, configs[plan.config], kinds);
  }
  // 100 músicas: 1 coluna a 65% em 2 folhas (900 + 1000 = 97 linhas) não basta; 2 folhas em 2 colunas
  const kinds = songsOnly(100);
  const configs = autoShapes(kinds);
  const plan = planShowSheets({ kinds, configs, mode: 'auto' });
  assert.deepEqual([configs[plan.config].cols, configs[plan.config].scale], [2, 1]);
});

/** Blocos seguidos: uma barra e as músicas de cada um. */
const blocksOf = (sizes) => sizes.flatMap((n) => ['bar', ...songsOnly(n)]);
const fixedOf = (kinds, cfg) => planShowSheets({ kinds, configs: [cfg], mode: 'fixed' });

test('automático: com o mesmo número de folhas, bloco inteiro e letra maior antes de 1 coluna miúda', () => {
  // 4 blocos de 22: em 1 coluna só a 65% cabe em 2 folhas, partindo bloco; 2 colunas a 100% cabem
  // nas mesmas 2 folhas sem partir nenhum
  const kinds = blocksOf([22, 22, 22, 22]);
  const configs = autoShapes(kinds);
  const small = configs.find((c) => c.cols === 1 && c.scale === 0.65);
  const smallPlan = fixedOf(kinds, small);
  assert.deepEqual([smallPlan.sheets.length, smallPlan.splitBlocks], [2, true], 'o caso: 1 coluna a 65% parte bloco em 2 folhas');
  const plan = planShowSheets({ kinds, configs, mode: 'auto' });
  assert.equal(plan.sheets.length, 2);
  assert.equal(plan.splitBlocks, false);
  assert.deepEqual([configs[plan.config].cols, configs[plan.config].scale], [2, 1]);
  checkLayout(plan, configs[plan.config], kinds);

  // 9 blocos de 11: 2 colunas a 100%, 95% e 90% partem bloco; 85% cabe nas mesmas 2 folhas inteiro
  const k2 = blocksOf(Array(9).fill(11));
  const c2 = autoShapes(k2);
  const p2 = planShowSheets({ kinds: k2, configs: c2, mode: 'auto' });
  assert.equal(p2.sheets.length, 2);
  assert.equal(p2.splitBlocks, false);
  assert.deepEqual([c2[p2.config].cols, c2[p2.config].scale], [2, 0.85]);
  // entre as formas com 2 folhas sem partir bloco, nenhuma tem letra maior
  for (const c of c2) {
    const r = fixedOf(k2, c);
    if (r.sheets.length === 2 && !r.splitBlocks) assert.ok(c.scale <= 0.85, `${c.cols}c ${c.scale}`);
  }
  checkLayout(p2, c2[p2.config], k2);
});

test('automático: numa folha, 2 colunas sem partir bloco antes de letra maior partindo', () => {
  // 3 blocos de 17: 1 coluna não cabe numa folha; 2 colunas de 100% a 85% partem um bloco entre
  // as colunas; a 80% os três cabem inteiros na mesma folha
  const kinds = blocksOf([17, 17, 17]);
  const configs = autoShapes(kinds);
  const at85 = fixedOf(kinds, configs.find((c) => c.cols === 2 && c.scale === 0.85));
  assert.deepEqual([at85.sheets.length, at85.splitBlocks], [1, true], 'o caso: 85% parte bloco');
  const plan = planShowSheets({ kinds, configs, mode: 'auto' });
  assert.equal(plan.sheets.length, 1);
  assert.equal(plan.splitBlocks, false);
  assert.deepEqual([configs[plan.config].cols, configs[plan.config].scale], [2, 0.8]);
  checkLayout(plan, configs[plan.config], kinds);
  // sem bloco nenhum para partir, continua a ordem da regra (1 coluna primeiro, letra maior primeiro)
  const loose = songsOnly(35);
  const lc = autoShapes(loose);
  const lp = planShowSheets({ kinds: loose, configs: lc, mode: 'auto' });
  assert.deepEqual([lc[lp.config].cols, lc[lp.config].scale], [1, 0.85]);
});

test('automático: 2 colunas só com o nome largo o bastante', () => {
  const kinds = songsOnly(70);
  // nome estreito em 2 colunas (5 em): fica em 1 coluna, com mais folhas
  const configs = autoShapes(kinds, { nameEm: 5 }).map((c) => (c.cols === 1 ? { ...c, nameEm: 30 } : c));
  const plan = planShowSheets({ kinds, configs, mode: 'auto' });
  assert.equal(configs[plan.config].cols, 1);
  assert.equal(plan.sheets.length, 2);
});

test('bloco inteiro na coluna seguinte quando cabe e não custa folha', () => {
  // 25 músicas (750) + bloco de 6 (34 + 180 = 214): o bloco não cabe no resto da coluna
  const kinds = [...songsOnly(25), 'bar', ...songsOnly(6), 'bar', ...songsOnly(3)];
  const cfg = shape(kinds, 2, 1);
  const plan = planShowSheets({ kinds, configs: [cfg], mode: 'fixed' });
  assert.equal(plan.splitBlocks, false);
  assert.deepEqual(plan.sheets[0][1].slice(0, 7), [25, 26, 27, 28, 29, 30, 31], 'o bloco começa a coluna 2 inteiro');
  checkLayout(plan, cfg, kinds);
});

test('bloco maior que a coluna: parte, mas nenhuma linha é partida e a barra não fica órfã', () => {
  const kinds = ['bar', ...songsOnly(40), 'bar', ...songsOnly(5)];
  const cfg = shape(kinds, 1, 1);
  const plan = planShowSheets({ kinds, configs: [cfg], mode: 'fixed' });
  assert.equal(plan.splitBlocks, true);
  assert.equal(plan.overflow, false);
  checkLayout(plan, cfg, kinds);
  // barra que não cabe com a 1ª música dela vai junto para a coluna seguinte
  const tight = ['song', 'bar', 'song'];
  const small = shape(tight, 1, 1, { capFirst: 70, capNext: 70 });
  const p2 = planShowSheets({ kinds: tight, configs: [small], mode: 'fixed' });
  assert.deepEqual(p2.sheets.map((s) => s[0]), [[0], [1, 2]]);
});

test('bloco solto só quando manter inteiro custaria uma folha a mais', () => {
  // coluna de 300 e três blocos de barra + 5 (184 no alto da coluna, 197 depois de outro):
  // inteiros dariam 3 folhas (um bloco por folha); soltos cabem em 2 (291 + 287)
  const kinds = ['bar', ...songsOnly(5), 'bar', ...songsOnly(5), 'bar', ...songsOnly(5)];
  const cfg = shape(kinds, 1, 1, { capFirst: 300, capNext: 300 });
  const p = planShowSheets({ kinds, configs: [cfg], mode: 'fixed' });
  assert.equal(p.sheets.length, 2);
  assert.equal(p.splitBlocks, true);
  checkLayout(p, cfg, kinds);
  // sobrando espaço numa folha: o bloco fica inteiro
  const fits = [...songsOnly(19), 'bar', ...songsOnly(9)];
  const cfg2 = shape(fits, 1, 1, { capFirst: 900, capNext: 900 });
  const p2 = planShowSheets({ kinds: fits, configs: [cfg2], mode: 'fixed' });
  assert.equal(p2.sheets.length, 1);
  assert.equal(p2.splitBlocks, false);
});

test('A+ / A−: a letra escolhida vale; o que não cabe vai para a folha seguinte', () => {
  const kinds = songsOnly(28);
  const counts = [];
  for (const s of [0.8, 1, 1.1, 1.3, 1.5, 1.7, 2]) {
    // nome largo: 2 colunas só ajudam até a letra ficar grande demais para elas
    const configs = [shape(kinds, 1, s), shape(kinds, 2, s)];
    const plan = planShowSheets({ kinds, configs, mode: 'manual' });
    checkLayout(plan, configs[plan.config], kinds);
    counts.push([s, configs[plan.config].cols, plan.sheets.length]);
  }
  // 28 x 30 x s: até 900 numa folha de 1 coluna; 2 colunas (14 linhas) cabem até 2,14
  // e o nome em 2 colunas (10 / s em) fica legível até 1,5
  assert.deepEqual(counts, [
    [0.8, 1, 1], [1, 1, 1], [1.1, 2, 1], [1.3, 2, 1], [1.5, 2, 1], [1.7, 1, 2], [2, 1, 2],
  ]);
  // 45 músicas a 200%: 1 coluna (nome estreito demais para 2) em 3 folhas (15 + 16 + 16)
  const k45 = songsOnly(45);
  const big = [shape(k45, 1, 2), shape(k45, 2, 2)];
  const p45 = planShowSheets({ kinds: k45, configs: big, mode: 'manual' });
  assert.equal(p45.config, 0);
  assert.equal(p45.sheets.length, 3);
  checkLayout(p45, big[0], k45);
});

test('A+ / A−: 1 coluna sempre que ela não precisar de mais folhas que 2 colunas', () => {
  const kinds = songsOnly(10);
  const configs = [shape(kinds, 1, 1.3), shape(kinds, 2, 1.3)];
  assert.equal(planShowSheets({ kinds, configs, mode: 'manual' }).config, 0);
  // 2 colunas ilegíveis: nunca, mesmo poupando folha
  const many = songsOnly(60);
  const narrow = [shape(many, 1, 1.2), shape(many, 2, 1.2, { nameEm: 4 })];
  const p = planShowSheets({ kinds: many, configs: narrow, mode: 'manual' });
  assert.equal(p.config, 0);
  assert.equal(p.sheets.length, 3);
});

test('linha mais alta que a coluna: avisa e não some', () => {
  const kinds = ['song', 'song'];
  const cfg = shape(kinds, 1, 1, { heights: [30, 2000] });
  const plan = planShowSheets({ kinds, configs: [cfg], mode: 'fixed' });
  assert.equal(plan.overflow, true);
  assert.deepEqual(plan.sheets.flat(2), [0, 1]);
});

test('o planejador roda sozinho, escrito dentro da página (toString)', () => {
  const isolated = new Function(`return (${planShowSheets.toString()});`)();
  const kinds = [...songsOnly(25), 'bar', ...songsOnly(60), 'bar', ...songsOnly(30)];
  const configs = autoShapes(kinds);
  for (const mode of ['auto', 'fixed']) {
    assert.deepEqual(isolated({ kinds, configs, mode, safety: 1.5 }), planShowSheets({ kinds, configs, mode, safety: 1.5 }));
  }
  // o script da página compila (nada de tipo sobrando)
  const html = pdf.buildShowPdfHtml(sample(), { logoSvg: LOGO });
  const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new Function(script));
});

// ---------- entradas ----------

test('atalho "Exportar PDF do Show..." registrado como o Exportar áudio', () => {
  const def = COMMAND_BY_ID.get('file.exportShowPdf');
  assert.ok(def);
  assert.equal(def.name, 'Exportar PDF do Show...');
  assert.equal(def.group, 'Arquivo');
  assert.deepEqual(def.defaults, []);
  assert.equal(def.noRepeat, true);
  assert.match(read('src/lib/shortcuts/appCommands.ts'), /on\('file\.exportShowPdf', \(\) => \{ openShowPdf\(null\); \}\);/);
  const menu = read('src/components/MenuBar.tsx');
  assert.match(menu, /label: 'Exportar PDF do Show\.\.\.', shortcut: sc\('file\.exportShowPdf'\)/);
  const shows = read('src/components/ShowsMenu.tsx');
  assert.match(shows, /<RowAction label="Exportar PDF" onClick=\{\(\) => \{ openShowPdf\(sh\.id\); onClose\(\); \}\}><FileText size=\{11\} \/><\/RowAction>/);
  assert.match(read('src/App.tsx'), /<ShowPdfHost \/>/);
});

test('janela: Esc fecha, Enter salva, foco no nome da banda, prévia isolada', () => {
  const src = read('src/components/ShowPdfDialog.tsx');
  assert.match(src, /aria-modal="true"/);
  assert.match(src, /e\.key === 'Escape'/);
  assert.match(src, /e\.key === 'Enter'/);
  assert.match(src, /bandRef\.current\?\.focus\(\)/);
  assert.match(src, /sandbox="allow-scripts"/);
  assert.doesNotMatch(src, /allow-same-origin/);
  assert.match(src, /A−/);
  assert.match(src, /A\+/);
  assert.match(src, /Automático/);
});

// ---------- Electron ----------

const require = createRequire(import.meta.url);
const desktopPdf = require('../desktop/showPdf.js');

test('printToPDF: A4, fundo impresso, sem margens do Chromium, tamanho da página pelo CSS', () => {
  assert.deepEqual({ ...desktopPdf.PDF_OPTIONS, margins: { ...desktopPdf.PDF_OPTIONS.margins } }, {
    pageSize: 'A4', landscape: false, printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false,
    margins: { top: 0, bottom: 0, left: 0, right: 0 },
  });
  assert.ok(Object.isFrozen(desktopPdf.PDF_OPTIONS));
  const w = desktopPdf.windowOptions();
  assert.equal(w.show, false);
  assert.equal(w.webPreferences.sandbox, true);
  assert.equal(w.webPreferences.contextIsolation, true);
  assert.equal(w.webPreferences.nodeIntegration, false);
  assert.equal(w.webPreferences.webviewTag, false);
  assert.ok(!w.webPreferences.preload, 'sem preload: a página não fala com o programa');
  assert.ok(!String(w.webPreferences.partition).startsWith('persist:'), 'sessão só na memória');
});

/** PDF de mentira com n folhas (como o Chromium escreve: a árvore /Pages e um /Page por folha). */
const fakePdf = (n) => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Pages /Kids [] /Count ${n} >>\nendobj\n`
  + Array.from({ length: n }, (_, i) => `${i + 2} 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n`).join(''), 'latin1');

/**
 * BrowserWindow de mentira: guarda o que foi pedido. pdfs: as folhas de cada impressão, na ordem;
 * redos: o que a página responde a cada "refaz"; dpr: a escala que a página vê até o zoom mudar.
 */
function fakeWindow({ ready = { pages: 2, sheets: 2, scale: 0.9, cols: 1 }, failLoad = false, pdfs = null, redos = [], dpr = 1 } = {}) {
  const calls = { pdf: null, prints: 0, destroyed: false, url: '', opened: null, permission: null, redo: [], zoom: [] };
  let zoom = 1;
  const wc = {
    session: { setPermissionRequestHandler: (fn) => { calls.permission = fn; } },
    setWindowOpenHandler: (fn) => { calls.opened = fn(); },
    on() {}, once() {},
    getZoomFactor: () => zoom,
    setZoomFactor: (z) => { zoom = z; calls.zoom.push(z); },
    executeJavaScript: async (code) => {
      if (code.includes('__vsShowPdfRedo')) {
        calls.redo.push(JSON.parse(code.slice(code.indexOf('(') + 1, code.lastIndexOf(')'))));
        return redos.shift() ?? ready;
      }
      if (code.includes('devicePixelRatio')) return dpr * zoom;
      return ready;
    },
    printToPDF: async (o) => {
      calls.pdf = o;
      calls.prints++;
      return pdfs ? fakePdf(pdfs.shift()) : Buffer.from('%PDF-1.4');
    },
  };
  const w = {
    webContents: wc,
    loadURL: async (u) => { calls.url = u; if (failLoad) throw new Error('falhou'); },
    isDestroyed: () => calls.destroyed,
    destroy: () => { calls.destroyed = true; },
  };
  return { w, calls };
}

test('printToPDF: janela escondida sempre fechada, opções certas, nada sai da página', async () => {
  const { w, calls } = fakeWindow();
  let made = null;
  const r = await desktopPdf.renderShowPdf('<!doctype html><p>oi</p>', { createWindow: (o) => { made = o; return w; } });
  assert.equal(r.pages, 2);
  assert.equal(String(r.data), '%PDF-1.4');
  assert.equal(calls.pdf, desktopPdf.PDF_OPTIONS);
  assert.equal(made.show, false);
  assert.ok(calls.url.startsWith('data:text/html;charset=utf-8,'));
  assert.deepEqual(calls.opened, { action: 'deny' });
  let allowed = null;
  calls.permission(null, 'media', (v) => { allowed = v; });
  assert.equal(allowed, false);
  assert.equal(calls.destroyed, true);

  const bad = fakeWindow({ failLoad: true });
  await assert.rejects(desktopPdf.renderShowPdf('<p>x</p>', { createWindow: () => bad.w }));
  assert.equal(bad.calls.destroyed, true, 'fecha a janela mesmo com erro');

  const none = fakeWindow({ ready: { pages: 0, error: 'quebrou' } });
  await assert.rejects(desktopPdf.renderShowPdf('<p>x</p>', { createWindow: () => none.w }), /pdf_paginacao:quebrou/);
  assert.equal(none.calls.destroyed, true);

  await assert.rejects(desktopPdf.renderShowPdf('', { createWindow: () => { throw new Error('não devia abrir'); } }), /pdf_html_invalido/);
});

test('PDF: as folhas são contadas no arquivo que saiu', () => {
  assert.equal(desktopPdf.countPdfPages(fakePdf(1)), 1);
  assert.equal(desktopPdf.countPdfPages(fakePdf(7)), 7);
  assert.equal(desktopPdf.countPdfPages(Buffer.from('%PDF-1.4 << /Type /Pages /Count 3 >>')), 3, 'sem os objetos à vista: o /Count');
  assert.equal(desktopPdf.countPdfPages(Buffer.from('%PDF-1.4')), 0);
  assert.equal(desktopPdf.countPdfPages(null), 0);
});

test('PDF com uma folha a mais que a conta: refaz com mais folga, imprime de novo e devolve o número do PDF', async () => {
  // a página contou 1 folha; a impressão saiu com 2 (só o rodapé na segunda); com folga, 1 e 1
  const one = { pages: 1, sheets: 1, scale: 0.65, cols: 1, head: 0.9, plan: [[[0, 1, 2]]], dpr: 1 };
  const moved = { ...one, plan: [[[0, 1]]] };
  const { w, calls } = fakeWindow({ ready: one, pdfs: [2, 1], redos: [moved] });
  const r = await desktopPdf.renderShowPdf('<p>x</p>', { createWindow: () => w, scaleFactor: 1 });
  assert.equal(calls.prints, 2, 'imprimiu de novo depois de refazer');
  assert.deepEqual(calls.redo, [desktopPdf.REDO_EXTRA[0]]);
  assert.equal(r.pages, 1);
  assert.equal(desktopPdf.countPdfPages(r.data), 1, 'o PDF entregue é o da última impressão');
  assert.deepEqual(r.plan, moved.plan, 'a prévia recebe a distribuição que foi impressa');
  assert.equal(calls.destroyed, true);

  // nunca diz menos folhas que o PDF tem: sem jeito de caber, devolve o número do PDF
  const stuck = fakeWindow({ ready: { ...one, pages: 2, sheets: 2 }, pdfs: [3, 3, 3, 3], redos: [
    { ...one, pages: 2, sheets: 2, plan: [[[0]], [[1, 2]]] },
    { ...one, pages: 2, sheets: 2, plan: [[[0]], [[1]], [[2]]] },
    { ...one, pages: 2, sheets: 2, plan: [[[0, 1]], [[2]]] },
  ] });
  const r2 = await desktopPdf.renderShowPdf('<p>x</p>', { createWindow: () => stuck.w, scaleFactor: 1 });
  assert.equal(r2.pages, 3);
  assert.equal(stuck.calls.redo.length, desktopPdf.REDO_EXTRA.length, 'tenta até a última folga');

  // bateu de primeira: uma impressão só, nada refeito
  const ok = fakeWindow({ ready: one, pdfs: [1] });
  const r3 = await desktopPdf.renderShowPdf('<p>x</p>', { createWindow: () => ok.w, scaleFactor: 1 });
  assert.deepEqual([r3.pages, ok.calls.prints, ok.calls.redo.length], [1, 1, 0]);
});

test('escala de tela (Windows 125%, 150%, Retina): a janela do PDF mede com 1 pixel por pixel CSS', async () => {
  assert.equal(desktopPdf.windowOptions().webPreferences.zoomFactor, 1);
  for (const sf of [1.25, 1.5, 1.75, 2]) {
    assert.ok(Math.abs(desktopPdf.windowOptions(sf).webPreferences.zoomFactor * sf - 1) < 1e-9, `escala ${sf}`);
  }
  // o zoom de abertura não pegou (a página viu 1,5): acerta o zoom e mede de novo antes de imprimir
  const ready = { pages: 1, sheets: 1, scale: 1, cols: 1, head: 1, plan: [[[0]]], dpr: 1.5 };
  const { w, calls } = fakeWindow({ ready, dpr: 1.5, pdfs: [1], redos: [{ ...ready, dpr: 1 }] });
  let made = null;
  const r = await desktopPdf.renderShowPdf('<p>x</p>', { createWindow: (o) => { made = o; return w; }, scaleFactor: 1.5 });
  assert.ok(Math.abs(made.webPreferences.zoomFactor - 1 / 1.5) < 1e-9);
  assert.equal(calls.zoom.length, 1);
  assert.ok(Math.abs(calls.zoom[0] - 1 / 1.5) < 1e-9);
  assert.deepEqual(calls.redo, [{}], 'mediu de novo com a escala certa');
  assert.equal(r.pages, 1);
});

test('queda da página do PDF: registrada como dela, não como a tela do programa', async () => {
  const { w } = fakeWindow();
  await desktopPdf.renderShowPdf('<p>x</p>', { createWindow: () => w, scaleFactor: 1 });
  assert.equal(desktopPdf.isShowPdfContents(w.webContents), true);
  assert.equal(desktopPdf.isShowPdfContents({}), false);
  assert.equal(desktopPdf.isShowPdfContents(null), false);
  const main = read('desktop/main.js');
  assert.match(main, /app\.on\('render-process-gone', \(_event, wc, d\) => \{\n\s*\/\/[^\n]*\n\s*if \(require\('\.\/showPdf'\)\.isShowPdfContents\(wc\)\) \{\n\s*problemLog\.record\('queda_processo', `A página do PDF do show caiu/);
});

test('salvar: grava o PDF que a prévia mostrou, sem montar de novo', async () => {
  const written = [];
  const d = {
    exportPickFile: async (name, kind) => ({ id: 'p1', path: '/x', name, kind }),
    exportWrite: async (id, rel, data) => { written.push({ id, rel, data }); return { ok: true }; },
    exportReveal: async () => {},
    showPdfRender: async () => { throw new Error('não devia montar de novo'); },
  };
  const data = fakePdf(2);
  const saved = await saveShowPdfDesktop(d, { data, pages: 2 }, 'Show.pdf');
  assert.deepEqual(saved, { id: 'p1', name: 'Show.pdf', path: '/x', pages: 2 });
  assert.equal(written.length, 1);
  assert.equal(written[0].data, data);
  const cancel = await saveShowPdfDesktop({ ...d, exportPickFile: async () => null }, { data, pages: 2 }, 'Show.pdf');
  assert.equal(cancel, null);
  await assert.rejects(saveShowPdfDesktop({ ...d, exportWrite: async () => ({ ok: false, code: 'disk_full' }) }, { data, pages: 2 }, 'Show.pdf'), /espaço no disco/);
});

/** Código sem os comentários (o que vira tela e o que roda). */
const noComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');

test('salvar: só o programa salva; no navegador ou num programa antigo o botão fica apagado com o motivo', () => {
  const full = {
    exportPickFile: async () => null,
    exportWrite: async () => ({ ok: true }),
    exportReveal: async () => {},
    showPdfRender: async () => { throw new Error('x'); },
  };
  // programa com o PDF: salva por ele, sem motivo de bloqueio
  const ok = pdfSaver(full);
  assert.equal(ok.pdf, full);
  assert.equal(ok.reason, null);
  // editor aberto no navegador (sem window.vsDesktop): só o motivo
  for (const none of [undefined, null, '', 0, 'programa']) {
    assert.deepEqual(pdfSaver(none), { pdf: null, reason: PDF_SAVE_ONLY_DESKTOP }, String(none));
  }
  // programa antigo com a tela nova (sem showPdfRender ou sem a gravação): o mesmo, nunca imprime
  const { showPdfRender: _r, ...old } = full;
  assert.deepEqual(pdfSaver(old), { pdf: null, reason: PDF_SAVE_OLD_DESKTOP });
  assert.deepEqual(pdfSaver({ ...full, showPdfRender: 'sim' }), { pdf: null, reason: PDF_SAVE_OLD_DESKTOP });
  const { exportWrite: _w, ...noWrite } = full;
  assert.deepEqual(pdfSaver(noWrite), { pdf: null, reason: PDF_SAVE_OLD_DESKTOP });
  assert.deepEqual(pdfSaver({}), { pdf: null, reason: PDF_SAVE_OLD_DESKTOP });
  assert.match(PDF_SAVE_ONLY_DESKTOP, /^Salvar PDF só no programa VS Stage do computador\.$/);
  for (const why of [PDF_SAVE_ONLY_DESKTOP, PDF_SAVE_OLD_DESKTOP]) assert.doesNotMatch(why, /imprim|impress/i);

  const src = read('src/components/ShowPdfDialog.tsx');
  assert.match(src, /const saver = useMemo\(\(\) => showPdfSaver\(\), \[\]\);\n\s*const desktop = saver\.pdf;\n\s*const blocked = saver\.reason;/);
  // botão apagado e o motivo escrito no rodapé, num visor da mesa
  assert.match(src, /disabled=\{busy \|\| empty \|\| failed \|\| !!blocked\}/);
  assert.match(src, /aria-describedby=\{blocked \? 'vs-pdf-blocked' : undefined\}/);
  assert.match(src, /\{blocked && \([\s\S]{0,120}<div id="vs-pdf-blocked" className="console-well [^"]*" role="note">\n\s*<span className="console-led shrink-0" aria-hidden \/>\n\s*<span className="truncate" title=\{blocked\}>\{blocked\}<\/span>/);
  // clique e Enter não fazem nada sem o programa; o salvar só passa pelo programa
  assert.match(src, /const save = useCallback\(\(\) => \{\n\s*if \(busy \|\| empty \|\| blocked\) return;/);
  assert.match(src, /const doSave = useCallback\(async \(\) => \{\n\s*\/\/[^\n]*\n\s*if \(!desktop \|\| !current \|\| current\.result\.error \|\| busy\) return;/);
  // a prévia continua sem o programa (medida num quadro escondido, sem impressão)
  assert.match(src, /result: await measureShowPdfInBrowser\(j\.html, j\.key\)/);
  // "Mostrar na pasta" depois de salvar continua
  assert.match(src, /desktop\.exportReveal\(saved\.id, saved\.name\)/);
  assert.match(src, /<FolderOpen size=\{12\} \/> Mostrar na pasta/);
});

test('sem impressão: a janela só tem "Salvar PDF" e a página nunca abre a impressão do navegador', () => {
  const src = read('src/components/ShowPdfDialog.tsx');
  // um rótulo só, no programa e fora dele
  assert.match(src, /<FileText size=\{15\} \/>\}\n\s*Salvar PDF\n\s*<\/button>/);
  assert.equal((noComments(src).match(/Salvar PDF/g) || []).length, 1);
  // nenhum texto ou código da janela fala em imprimir (os comentários podem explicar a decisão)
  assert.doesNotMatch(noComments(src), /imprim|impress|print/i);
  // nenhum caminho de impressão do navegador em nenhum arquivo do PDF
  const files = [
    'src/components/ShowPdfDialog.tsx', 'src/components/ShowPdfHost.tsx', 'src/lib/showPdfExport.ts',
    'src/lib/showPdfRuntime.ts', 'src/lib/showPdf.ts', 'desktop/showPdf.js',
  ];
  for (const f of files) {
    assert.doesNotMatch(read(f), /window\.print\b|\.print\(\)|autoPrint|printShowPdfInBrowser|vs-show-pdf-printed|allow-modals/, f);
  }
  assert.equal(pdfExport.printShowPdfInBrowser, undefined);
  assert.match(read('src/lib/showPdfExport.ts'), /frame\.setAttribute\('sandbox', 'allow-scripts'\);/);
  // o HTML do PDF não leva a impressão nem com o pedido antigo (opção ignorada)
  for (const html of [
    pdf.buildShowPdfHtml(sample(), { logoSvg: LOGO, token: 'x' }),
    pdf.buildShowPdfHtml(sample(), { logoSvg: LOGO, token: 'x', autoPrint: true }),
  ]) {
    assert.doesNotMatch(html, /\.print\(|autoPrint|vs-show-pdf-printed/);
  }
  // o printToPDF do programa (que gera o arquivo) continua
  assert.match(read('desktop/showPdf.js'), /wc\.printToPDF\(PDF_OPTIONS\)/);
});

test('janela: a prévia mostra a distribuição do PDF, vazio e remontando com aviso certo', () => {
  const src = read('src/components/ShowPdfDialog.tsx');
  // as folhas vêm da janela do PDF (no programa) e a prévia monta exatamente aquela distribuição
  assert.match(src, /desktop\.showPdfRender\(j\.html\)/);
  assert.match(src, /layout: \{ mode: 'plan', scale: r\.scale, cols: r\.cols, head: r\.head, sheets: r\.plan \}/);
  assert.match(src, /saveShowPdfDesktop\(desktop, \{ data: current\.data, pages: current\.result\.pages \}/);
  // show de outro: a lista como a timeline mostra ao ativar
  assert.match(src, /inactiveShowList\(entries, songs, blocks\)/);
  // quadro novo monta escondido e só aparece pronto
  assert.match(src, /visibility: f\.ready \? 'visible' : 'hidden'/);
  assert.match(src, /'Remontando as folhas\.\.\.'/);
  assert.match(src, /'Sem músicas para exportar'/);
  assert.match(src, /const led = empty \|\| failed \? '' : onScreen \? 'is-on-green' : 'is-on-amber animate-pulse'/);
  // sem músicas: os botões de letra ficam desligados
  assert.match(src, /const sizeLocked = empty \|\|/);
  assert.match(src, /disabled=\{empty\}/);
  // a janela não é carregada à parte (pedaço que some com o site atualizado derrubava o editor)
  const host = read('src/components/ShowPdfHost.tsx');
  assert.doesNotMatch(host, /\blazy\(/);
  assert.match(host, /^import ShowPdfDialog from '@\/components\/ShowPdfDialog';$/m);
});

test('menu de shows: as ações não tiram lugar do nome fora do mouse', () => {
  const src = read('src/components/ShowsMenu.tsx');
  assert.match(src, /actions && <span className="hidden group-hover:flex group-focus-within:flex items-center gap-0\.5"/);
  assert.doesNotMatch(src, /opacity-0 group-hover:opacity-100/);
});

test('salvar no Windows: raiz de disco, pen drive e pasta de rede são válidas; sair da pasta não', () => {
  const exportFiles = require('../desktop/exportFiles.js');
  const path = require('node:path');
  const w = path.win32;
  const inside = (root, file) => exportFiles.isInside(root, w.resolve(root, file), w);
  assert.equal(inside('E:\\', 'Show.pdf'), true, 'raiz do pen drive');
  assert.equal(inside('\\\\SERVIDOR\\Publico\\', 'Show.pdf'), true, 'pasta de rede');
  assert.equal(inside('D:\\Shows', 'Show.pdf'), true);
  assert.equal(inside('D:\\Shows', ''), true);
  assert.equal(inside('D:\\Shows', '..algo.pdf'), true, 'nome começando com dois pontos');
  assert.equal(inside('D:\\Shows', '..\\Outra\\Show.pdf'), false);
  assert.equal(inside('D:\\Shows', 'C:\\Windows\\x.pdf'), false);
  assert.equal(inside('E:\\', 'F:\\x.pdf'), false);
  // Mac e Linux continuam iguais
  const p = path.posix;
  assert.equal(exportFiles.isInside('/', p.resolve('/', 'Show.pdf'), p), true);
  assert.equal(exportFiles.isInside('/Volumes/PEN', p.resolve('/Volumes/PEN', 'Show.pdf'), p), true);
  assert.equal(exportFiles.isInside('/Volumes/PEN', p.resolve('/Volumes/PEN', '../x.pdf'), p), false);
});

test('salvar: diálogo de PDF e canal registrado no programa', () => {
  const main = read('desktop/main.js');
  assert.match(main, /handle\('showPdfRender'/);
  assert.match(main, /handle\('exportPickFile', \(name, kind\) => exportFiles\.pickFile\(win, name, kind\)\)/);
  assert.match(read('desktop/preload.js'), /showPdfRender: call\('showPdfRender'\)/);
  assert.match(read('desktop/exportFiles.js'), /pdf: \{ title: 'Salvar PDF do show', fallback: 'Show\.pdf', filter: \{ name: 'Documento PDF', extensions: \['pdf'\] \} \}/);
});
