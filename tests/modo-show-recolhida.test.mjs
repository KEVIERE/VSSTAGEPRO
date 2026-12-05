// Modo Show abre com as músicas recolhidas na playlist (pedido do dono, 05/12/2026: "por padrão,
// quando abrir o Modo Show, as músicas devem abrir recolhidas na playlist; o usuário decide
// expandir ou não").
// 1. ao abrir o Modo Show, nenhuma música aberta: nem medley, nem a que tem regiões, nem a que
//    está no ar (antes a lista vinha aberta e a música no ar se abria sozinha);
// 2. só o clique abre ou recolhe (seta da linha ou tecla de todas) e vale enquanto o Modo Show
//    estiver aberto; fechar e abrir de novo volta tudo recolhido, e abrir um projeto (o mesmo, um
//    backup ou um novo) com o Modo Show já aberto também;
// 3. fora do Modo Show a playlist da timeline fica como estava (sem seta e sem partes);
// 4. L (loop da parte) e N (pular parte) seguem valendo com a linha da música no ar recolhida:
//    os atalhos saíram dos pads (que só aparecem com a linha aberta) para o SectionKeys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import { pathToFileURL } from 'node:url';

const srcUrl = (p) => new URL(`../src/${p}`, import.meta.url);
const read = (p) => readFileSync(srcUrl(p), 'utf8');
const require = createRequire(import.meta.url);

// ------------------------------------------- playlist de verdade no node (TSX pelo esbuild)
// O PlaylistPanel e o useCollapsedRows rodam de verdade. A store é uma de mentira (lê
// globalThis.__pl.state); o que a playlist importa de pesado vira falso. As partes do medley e os
// pads de seção viram uma marca, para ver se a linha abriu; os atalhos das partes (SectionKeys,
// sem desenho) viram outra marca, para ver se ficam montados com a linha recolhida.
const PANEL_URL = srcUrl('components/PlaylistPanel.tsx').href;
const reactUrl = pathToFileURL(require.resolve('react')).href;
const formatTimeUrl = srcUrl('lib/formatTime.ts').href;
const mark = (name) => `import { createElement } from ${JSON.stringify(reactUrl)}; export const ${name} = () => createElement('div', { 'data-marca': ${JSON.stringify(name)} });`;
const stubs = {
  '@/store': `
    const api = { getState: () => globalThis.__pl.state, subscribe: () => () => {} };
    export const BLOCK_COLORS = ['#3366ff'];
    export const useStore = Object.assign((sel) => sel(api.getState()), api);
  `,
  '@/lib/samplePads': 'export const getPadsState = () => ({ visible: false }); export const subscribePads = () => () => {}; export const togglePadsPanel = () => {};',
  '@/components/ShowRundown': `export { formatTime } from ${JSON.stringify(formatTimeUrl)}; export const toneLabel = (t) => String(t); export const bpmLabel = () => '120';`,
  '@/components/AdjustmentsTower': 'export const SongAdjuster = () => null;',
  '@/components/ImportVSDialog': 'export default function ImportVSDialog() { return null; }',
  '@/components/SectionPads': `${mark('SectionPads')} export const SectionKeys = ({ song }) => createElement('i', { 'data-atalhos': song.id });`,
  '@/components/MedleySlices': mark('MedleySlices'),
  '@/components/SegmentDisplay': `import { createElement } from ${JSON.stringify(reactUrl)}; export default function SegmentDisplay({ text }) { return createElement('span', null, text); }`,
  '@/lib/importManager': 'export const groupDroppedEntries = async () => []; export const importSongGroups = () => {}; export const takeDroppedEntries = () => [];',
  '@/lib/playProgress': 'export const getLiveProgressPct = () => 0;',
  '@/lib/frameClock': 'export const useLiveFill = () => {};',
  '@/lib/transportControl': 'export const stopPlayback = () => {};',
  // atalhos: guarda quem registrou cada comando (globalThis.__cmds), para chamar como a tecla chamaria
  '@/lib/shortcuts/runtime': `
    export const useCommand = () => {};
    export const registerCommand = (id, fn) => {
      const m = (globalThis.__cmds ??= new Map());
      m.set(id, fn);
      return () => { if (m.get(id) === fn) m.delete(id); };
    };
  `,
  '@/lib/panelScope': `export const usePanelScope = () => 'playlist'; export const panelHiddenNow = (scope) => scope === 'playlist' && !!globalThis.__playlistHidden;`,
  '@/lib/audioEngine': 'export const audioEngine = { isRunning: () => false, isUserSeeking: () => false, getCurrentTime: () => 0 };',
  // projeto aberto ou novo: a store limpa a biblioteca de áudio e avisa quem está em globalThis.__cleared
  '@/lib/audioLibrary': `
    export const onAudioLibraryCleared = (fn) => {
      const s = (globalThis.__cleared ??= new Set());
      s.add(fn);
      return () => { s.delete(fn); };
    };
  `,
  '@/lib/timeStretch': 'export const bpmAdjustToAlpha = () => 1;',
};
// No desenho do servidor o useSyncExternalStore sem getServerSnapshot dá erro; para a playlist,
// o React do teste lê o mesmo valor do cliente (getPadsState().visible). O useLayoutEffect vira
// useEffect (no servidor nenhum dos dois roda; só tira o aviso do React).
const reactForPanel = `
  import R from ${JSON.stringify(reactUrl)};
  export default R;
  export const { memo, useState, useRef, useEffect, useMemo, useCallback, useReducer, createElement, Fragment } = R;
  export const useLayoutEffect = R.useEffect;
  export const useSyncExternalStore = (sub, get, server) => R.useSyncExternalStore(sub, get, server ?? get);
`;
// Ganchos de mentira para os arquivos importados com "?harness": o desenho no servidor não roda
// efeitos, e aqui o que importa é o efeito (registrar L e N, ouvir o projeto aberto). O estado e
// os efeitos ficam em globalThis.__hooks (ver mountHooks abaixo).
const reactHarness = `
  import R from ${JSON.stringify(reactUrl)};
  export default R;
  const H = () => globalThis.__hooks;
  export const useMemo = (fn) => fn();
  export const useRef = (v) => ({ current: v });
  export const useCallback = (fn) => fn;
  export const useEffect = (fn) => { H().effects.push(fn); };
  export const useReducer = (reducer, arg, init) => {
    const h = H();
    const i = h.i++;
    if (!(i in h.cells)) h.cells[i] = init ? init(arg) : arg;
    return [h.cells[i], (a) => { h.cells[i] = reducer(h.cells[i], a); }];
  };
`;
const esbuildUrl = pathToFileURL(require.resolve('esbuild')).href;
register('data:text/javascript,' + encodeURIComponent(`
import { existsSync, readFileSync } from 'node:fs';
import esbuild from ${JSON.stringify(esbuildUrl)};
const SRC = ${JSON.stringify(srcUrl('').href)};
const PANEL = ${JSON.stringify(PANEL_URL)};
const stubs = ${JSON.stringify(stubs)};
const reactForPanel = ${JSON.stringify(reactForPanel)};
const reactHarness = ${JSON.stringify(reactHarness)};
export async function resolve(spec, ctx, next) {
  if (spec === 'react' && ctx.parentURL === PANEL) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(reactForPanel) };
  if (spec === 'react' && ctx.parentURL?.endsWith('?harness')) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(reactHarness) };
  if (stubs[spec] !== undefined) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  if (spec.startsWith('@/')) {
    for (const ext of ['.ts', '.tsx']) {
      if (existsSync(new URL(SRC + spec.slice(2) + ext))) return { shortCircuit: true, url: SRC + spec.slice(2) + ext };
    }
  }
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (!url.startsWith('file:') || !new URL(url).pathname.endsWith('.tsx')) return next(url, ctx);
  const out = esbuild.transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'esm', sourcefile: url });
  return { shortCircuit: true, format: 'module', source: out.code };
}
`));

const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const rows = await import('../src/lib/useCollapsedRows.ts');
const { default: PlaylistPanel } = await import('../src/components/PlaylistPanel.tsx');
// os mesmos arquivos de verdade, com os ganchos de mentira (os efeitos rodam)
const rowsHarness = await import('../src/lib/useCollapsedRows.ts?harness');
const padsHarness = await import('../src/components/SectionPads.tsx?harness');

/** Monta um componente (ou hook) com os ganchos de mentira: desenha, roda os efeitos e desmonta. */
function mountHooks(fn) {
  const h = { cells: {}, i: 0, effects: [] };
  const cleanups = [];
  const render = () => {
    globalThis.__hooks = h;
    h.i = 0;
    h.effects = [];
    return fn();
  };
  let out = render();
  for (const e of h.effects) {
    const off = e();
    if (typeof off === 'function') cleanups.push(off);
  }
  return {
    get out() { return out; },
    rerender() { out = render(); return out; },
    unmount() { cleanups.splice(0).forEach((off) => off()); },
  };
}

// ------------------------------------------------------------------------ show de teste
const songs = [
  {
    id: 'medley', name: 'Medley Forró', duration: 300, bpm: 120, bpmAdjust: 0, tuner: 0,
    medley: [{ id: 'p1', name: 'Parte 1', start: 0 }, { id: 'p2', name: 'Parte 2', start: 120 }, { id: 'p3', name: 'Parte 3', start: 210 }],
    regions: [{ id: 'r0', name: 'Intro', start: 0, end: 20, color: '#ff0000', loop: false }],
  },
  {
    id: 'regioes', name: 'Com Regiões', duration: 200, bpm: 100, bpmAdjust: 0, tuner: 0,
    regions: [
      { id: 'r1', name: 'Refrão', start: 10, end: 40, color: '#00ff00', loop: false },
      { id: 'r2', name: 'Final', start: 40, end: 80, color: '#0000ff', loop: false },
    ],
  },
  { id: 'simples', name: 'Simples', duration: 180, bpm: 90, bpmAdjust: 0, tuner: 0 },
];
const noop = () => {};
function showState(transport = {}) {
  return {
    playlist: songs.map((s) => ({ songId: s.id, name: s.name, duration: s.duration })),
    blocks: [], selectedSongId: null, songs,
    // a música do medley está no ar (antes era a que abria sozinha)
    transport: { currentSongId: 'medley', nextSongId: 'regioes', playFlow: 'continuo', isPlaying: true, currentTime: 0, ...transport },
    playlistVisible: true, showBpmTower: false, showTunerTower: false, mixerVisible: true,
    incompleteSongIds: [], instantPrep: null, playlistMaximized: false,
    queuedRegion: null, sectionKeys: false,
    selectSong: noop, createBlock: noop, setNextSong: noop, toggleMixer: noop, setBlockColor: noop, deleteBlock: noop, togglePlaylistMaximized: noop,
    updateSongRegion: noop, setQueuedRegion: noop, toggleSectionKeys: noop,
  };
}
globalThis.__pl = { state: showState() };
const renderPanel = (maximized) => renderToStaticMarkup(createElement(PlaylistPanel, { maximized }));
const count = (html, s) => html.split(s).length - 1;
const EXPANDABLE = ['medley', 'regioes'];

// ------------------------------------------------------------------- 1. abre recolhida

test('Modo Show aberto: todas as músicas recolhidas, inclusive o medley no ar', () => {
  const html = renderPanel(true);
  assert.equal(count(html, 'aria-expanded="false"'), 2, 'medley e a música com regiões têm a seta, fechada');
  assert.equal(count(html, 'aria-expanded="true"'), 0, 'nenhuma linha aberta');
  assert.ok(!html.includes('data-marca="MedleySlices"'), 'partes do medley escondidas');
  assert.ok(!html.includes('data-marca="SectionPads"'), 'pads de seção da música no ar escondidos');
  assert.match(html, /title="Expandir todas as músicas"/, 'a tecla de todas oferece expandir');
  assert.match(html, /No ar/, 'a música está mesmo no ar no desenho');
});

test('parada, tocando ou trocando de música: nada abre sozinho', () => {
  for (const transport of [{ isPlaying: false }, { currentSongId: 'regioes', nextSongId: null }, { currentSongId: 'medley' }]) {
    globalThis.__pl.state = showState(transport);
    const html = renderPanel(true);
    assert.equal(count(html, 'aria-expanded="true"'), 0, JSON.stringify(transport));
    assert.ok(!html.includes('data-marca='), JSON.stringify(transport));
  }
  globalThis.__pl.state = showState();
});

test('fora do Modo Show a playlist da timeline fica como estava: sem seta e sem partes', () => {
  const html = renderPanel(false);
  assert.equal(count(html, 'aria-expanded='), 0);
  assert.ok(!html.includes('data-marca='));
  assert.ok(!html.includes('Expandir todas as músicas'));
  assert.ok(!html.includes('data-atalhos='), 'fora do Modo Show L e N não são da playlist (como antes)');
  assert.match(html, /Medley Forró/);
});

test('o hook nasce sem nenhuma aberta, no primeiro desenho', () => {
  let seen = null;
  function Probe({ open }) {
    seen = rows.useCollapsedRows(open).expanded;
    return null;
  }
  renderToStaticMarkup(createElement(Probe, { open: true }));
  assert.equal(seen.size, 0);
  assert.equal(rows.useCollapsedRows.length, 1, 'recebe só se o Modo Show está aberto (nada da música no ar)');
});

// ------------------------------------------------------- 2. clique do usuário e reabrir

test('roteiro: clique abre e recolhe, tecla de todas, fechar e abrir o Modo Show volta recolhido', () => {
  const { rowsReducer: r, initialRows, allRowsClosed } = rows;
  let s = initialRows(true);
  assert.equal(s.open.size, 0, 'abre recolhida');
  assert.ok(allRowsClosed(s.open, EXPANDABLE));

  s = r(s, { type: 'toggle', songId: 'medley' });
  assert.deepEqual([...s.open], ['medley'], 'clique na seta abre só ela');
  assert.ok(!allRowsClosed(s.open, EXPANDABLE), 'a tecla de todas passa a recolher');
  s = r(s, { type: 'toggle', songId: 'medley' });
  assert.equal(s.open.size, 0, 'segundo clique recolhe');

  s = r(s, { type: 'setAll', songIds: EXPANDABLE, open: true });
  assert.deepEqual([...s.open].sort(), [...EXPANDABLE].sort(), 'expandir todas');
  const same = r(s, { type: 'setAll', songIds: EXPANDABLE, open: true });
  assert.equal(same, s, 'repetir não cria estado novo (não redesenha)');
  s = r(s, { type: 'setAll', songIds: EXPANDABLE, open: false });
  assert.equal(s.open.size, 0, 'recolher todas');

  // a escolha vale enquanto o Modo Show está aberto: o mesmo modo não mexe em nada
  s = r(s, { type: 'toggle', songId: 'regioes' });
  assert.equal(r(s, { type: 'mode', showOpen: true }), s);
  // música que entra na playlist com o Modo Show aberto nasce recolhida
  assert.ok(!s.open.has('nova'));

  // fechar e abrir de novo: tudo recolhido
  s = r(s, { type: 'mode', showOpen: false });
  assert.equal(s.open.size, 0);
  s = r(s, { type: 'mode', showOpen: true });
  assert.equal(s.open.size, 0, 'reabrir o Modo Show volta tudo recolhido');
  assert.equal(s.showOpen, true);
});

test('abrir projeto com o Modo Show já aberto (mesmas músicas, backup ou novo): tudo recolhido', () => {
  const { rowsReducer: r, initialRows } = rows;
  let s = r(r(initialRows(true), { type: 'toggle', songId: 'medley' }), { type: 'toggle', songId: 'regioes' });
  s = r(s, { type: 'project' });
  assert.equal(s.open.size, 0, 'as mesmas músicas (mesmos ids) chegam recolhidas');
  assert.equal(s.showOpen, true, 'o Modo Show segue aberto');
  assert.equal(r(s, { type: 'project' }), s, 'já recolhida: não cria estado novo');

  // o hook de verdade ouve o projeto aberto (a store limpa a biblioteca de áudio antes de trocar)
  globalThis.__cleared = new Set();
  const m = mountHooks(() => rowsHarness.useCollapsedRows(true));
  assert.equal(m.out.expanded.size, 0);
  assert.equal(globalThis.__cleared.size, 1, 'o hook ouve a troca de projeto');
  m.out.toggle('medley');
  m.out.setAll(['regioes'], true);
  assert.deepEqual([...m.rerender().expanded].sort(), ['medley', 'regioes']);
  // projeto salvo no Modo Show aberto com o Modo Show já aberto: o modo não muda
  for (const fn of globalThis.__cleared) fn();
  assert.equal(m.rerender().expanded.size, 0, 'projeto aberto: tudo recolhido');
  m.out.toggle('regioes');
  assert.deepEqual([...m.rerender().expanded], ['regioes'], 'depois o usuário abre de novo o que quiser');
  m.unmount();
  assert.equal(globalThis.__cleared.size, 0, 'desmontado, para de ouvir');
});

test('a playlist liga o hook ao Modo Show e a linha só abre pelo que o usuário abriu', () => {
  const panel = read('components/PlaylistPanel.tsx');
  assert.match(panel, /useCollapsedRows\(playlistMaximized\)/);
  assert.doesNotMatch(panel, /useCollapsedRows\(isPlaying/, 'a música no ar não abre a linha');
  assert.match(panel, /collapsed=\{!expandedRows\.has\(entry\.songId\)\}/);
  assert.match(panel, /onClick=\{\(\) => setAllRows\(expandableIds, allCollapsed\)\}/);
  // os pads só com a linha aberta; os atalhos L e N com ela aberta ou recolhida
  assert.match(panel, /\{wide && expanded && isCurrent && song && <SectionPads song=\{song\} \/>\}/);
  assert.match(panel, /\{liveKeysSong && <SectionKeys song=\{liveKeysSong\} \/>\}/);
  const hook = read('lib/useCollapsedRows.ts');
  assert.doesNotMatch(hook, /localStorage\.(getItem|setItem)/, 'a escolha não fica salva para a próxima abertura');
  assert.doesNotMatch(hook, /currentSong|isPlaying|transport/);
  assert.match(hook, /useEffect\(\(\) => onAudioLibraryCleared\(\(\) => dispatch\(\{ type: 'project' \}\)\), \[\]\);/);
  assert.ok(existsSync(srcUrl('lib/useCollapsedRows.ts')));
  // os pads não registram atalho nenhum: tudo no SectionKeys (que vem antes deles no arquivo)
  const sections = read('components/SectionPads.tsx');
  const padsBody = sections.slice(sections.indexOf('export function SectionPads('));
  assert.ok(sections.indexOf('export function SectionKeys(') < sections.indexOf('export function SectionPads('));
  assert.doesNotMatch(padsBody, /registerCommand\(/);
});

// ------------------------------------------------- 4. L e N com a linha no ar recolhida

test('linha no ar recolhida: os atalhos das partes ficam montados (os pads não)', () => {
  // medley no ar, recolhido
  let html = renderPanel(true);
  assert.equal(count(html, 'data-atalhos="medley"'), 1, 'L e N da música no ar');
  assert.ok(!html.includes('data-marca="SectionPads"'));
  // troca de música: os atalhos seguem a que entrou no ar, que também chega recolhida
  globalThis.__pl.state = showState({ currentSongId: 'regioes', nextSongId: null });
  html = renderPanel(true);
  assert.equal(count(html, 'data-atalhos='), 1);
  assert.match(html, /data-atalhos="regioes"/);
  assert.equal(count(html, 'aria-expanded="true"'), 0);
  // música no ar sem partes: as teclas ficam livres (como antes, sem pads não havia atalho)
  globalThis.__pl.state = showState({ currentSongId: 'simples', nextSongId: null });
  assert.ok(!renderPanel(true).includes('data-atalhos='));
  // parada: nenhuma música no ar (como antes)
  globalThis.__pl.state = showState({ isPlaying: false });
  assert.ok(!renderPanel(true).includes('data-atalhos='));
  globalThis.__pl.state = showState();
});

test('SectionKeys de verdade: com os atalhos ligados registra L e N, e eles agem na música no ar', () => {
  const calls = [];
  const state = {
    ...showState({ currentSongId: 'regioes', currentTime: 15 }),
    sectionKeys: true,
    updateSongRegion: (songId, regionId, patch) => calls.push(['loop', songId, regionId, patch]),
    setQueuedRegion: (q) => calls.push(['fila', q]),
  };
  globalThis.__pl.state = state;
  globalThis.__cmds = new Map();
  globalThis.__playlistHidden = false;
  const song = songs.find((s) => s.id === 'regioes');
  const m = mountHooks(() => padsHarness.SectionKeys({ song }));
  assert.equal(m.out, null, 'sem desenho');
  assert.deepEqual([...globalThis.__cmds.keys()].sort(), ['show.regionLoop', 'show.regionSkip']);

  const key = { repeat: false, key: 'l', preventDefault() {}, stopPropagation() {} };
  assert.notEqual(globalThis.__cmds.get('show.regionLoop')(key), false, 'L age');
  assert.deepEqual(calls.at(-1), ['loop', 'regioes', 'r1', { loop: true }], 'liga o loop da parte no ar');
  assert.notEqual(globalThis.__cmds.get('show.regionSkip')({ ...key, key: 'n' }), false, 'N age');
  assert.deepEqual(calls.at(-1), ['fila', { songId: 'regioes', regionId: 'r2' }], 'engatilha a parte seguinte');
  // tecla segurada (repetição) não repete o comando
  assert.equal(globalThis.__cmds.get('show.regionLoop')({ ...key, repeat: true }), false);
  // playlist escondida (saiu do Modo Show com a lateral fechada): a tecla segue para quem está à vista
  globalThis.__playlistHidden = true;
  assert.equal(globalThis.__cmds.get('show.regionSkip')({ ...key, key: 'n' }), false);
  globalThis.__playlistHidden = false;

  m.unmount();
  assert.equal(globalThis.__cmds.size, 0, 'desmontado (música saiu do ar), solta L e N');

  // atalhos das partes desligados: nenhuma tecla tomada
  globalThis.__pl.state = { ...state, sectionKeys: false };
  const off = mountHooks(() => padsHarness.SectionKeys({ song }));
  assert.equal(globalThis.__cmds.size, 0);
  off.unmount();
  globalThis.__pl.state = showState();
});
