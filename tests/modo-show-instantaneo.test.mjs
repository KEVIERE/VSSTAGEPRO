// Modo Show na hora: as duas metades da tela (timeline com mixer e barras; painel do show) ficam
// montadas e a troca só muda o que está à vista. O lado escondido para de trabalhar com a música
// tocando (seletores da store, medidores, relógio de quadro, cursor, atalhos, janelas no <body>,
// fila das ondas) e volta certo: rolagem, janela visível e valores de agora.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register, stripTypeScriptTypes } from 'node:module';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import * as ps from '../src/lib/panelScope.ts';
import { scrollAfterShow } from '../src/lib/zoomPreview.ts';
import { whenIdleAndFree } from '../src/lib/afterPaint.ts';
import { scopedHandler } from '../src/lib/shortcuts/runtime.ts';
import { dispatchKey } from '../src/lib/shortcuts/dispatchCore.ts';
import { defaultBindings } from '../src/lib/shortcuts/registry.ts';

// o relógio de quadro importa a store do programa: no teste, uma store parada (o relógio do teste
// é o createFrameClock com quadro falso). O panelScope é o mesmo módulo dos testes daqui.
const SRC = new URL('../src/', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`
const SRC = ${JSON.stringify(SRC)};
const stubs = {
  '@/store': 'export const useStore = { getState: () => ({ transport: { isPlaying: false } }), subscribe: () => () => {} };',
};
export async function resolve(spec, ctx, next) {
  if (stubs[spec]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  if (spec.startsWith('@/')) return next(SRC + spec.slice(2) + '.ts', ctx);
  return next(spec, ctx);
}
`));
const fc = await import('../src/lib/frameClock.ts');

const read = (p) => fs.readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
const initialHidden = { mesa: false, show: true, playlist: false, mixer: false };
const microtask = () => new Promise((r) => queueMicrotask(r));

test('escopos: o que some em cada modo', () => {
  const mesa = { playlistMaximized: false, playlistVisible: true, showBpmTower: false, showTunerTower: false };
  assert.equal(ps.scopeHidden('mesa', mesa), false);
  assert.equal(ps.scopeHidden('show', mesa), true, 'fora do Modo Show o painel do show fica escondido');
  assert.equal(ps.scopeHidden('playlist', mesa), false);
  assert.equal(ps.scopeHidden('playlist', { ...mesa, playlistVisible: false }), true, 'lateral fechada');
  assert.equal(ps.scopeHidden('playlist', { ...mesa, playlistVisible: false, showBpmTower: true }), false, 'as torres usam a lateral');
  const show = { ...mesa, playlistMaximized: true, playlistVisible: false };
  assert.equal(ps.scopeHidden('mesa', show), true, 'no Modo Show a timeline e as barras somem');
  assert.equal(ps.scopeHidden('show', show), false);
  assert.equal(ps.scopeHidden('playlist', show), false, 'no Modo Show a playlist sempre aparece');
  assert.equal(ps.scopeHidden('mixer', show), false, 'o mixer nunca congela a store');
  assert.equal(ps.scopeHidden(null, show), false, 'fora de um escopo, nunca');
  assert.deepEqual(ps.hiddenPanels(show, true), { mesa: true, show: false, playlist: false, mixer: true });
  assert.equal(ps.hiddenPanels(show, false).mixer, false, 'pads fechados: o mixer aparece');
  assert.equal(ps.hiddenPanels(mesa, true).mixer, false, 'pads só tomam o lugar do mixer no Modo Show');
});

test('seletor congelado: escondido devolve o último valor sem rodar; na volta lê o de agora', () => {
  let runs = 0;
  const box = { has: false, v: undefined };
  const sel = ps.gateSelector('mesa', box, (s) => { runs++; return s.n * 2; });
  assert.equal(sel({ playlistMaximized: false, n: 1 }), 2);
  assert.equal(sel({ playlistMaximized: true, n: 5 }), 2, 'Modo Show: a timeline fica com o valor de antes');
  assert.equal(sel({ playlistMaximized: true, n: 9 }), 2);
  assert.equal(runs, 1, 'o seletor nem roda com a timeline escondida (a música tocando muda a store 10x/s)');
  assert.equal(sel({ playlistMaximized: false, n: 9 }), 18, 'na volta, a mesma mudança da store lê de novo');
  // nascer escondido (painel do show montado fora do Modo Show): o primeiro valor é calculado
  const box2 = { has: false, v: undefined };
  const showSel = ps.gateSelector('show', box2, (s) => s.n);
  assert.equal(showSel({ playlistMaximized: false, n: 3 }), 3);
  assert.equal(showSel({ playlistMaximized: false, n: 4 }), 3);
  assert.equal(showSel({ playlistMaximized: true, n: 4 }), 4, 'ao abrir o Modo Show, o valor de agora');
});

test('avisos de troca e whileVisible: desliga ao esconder, religa ao voltar', () => {
  const seen = [];
  const off = ps.onPanelVisibility((scope, hidden) => seen.push(`${scope}:${hidden}`));
  try {
    let starts = 0;
    let stops = 0;
    const stop = ps.whileVisible('mesa', () => { starts++; return () => { stops++; }; });
    assert.equal(starts, 1, 'à vista: liga na hora');
    ps.setPanelsHidden({ mesa: true, show: false });
    assert.deepEqual(seen, ['mesa:true', 'show:false']);
    assert.equal(ps.panelHiddenNow('mesa'), true);
    assert.equal(ps.panelHiddenNow('show'), false);
    assert.equal(stops, 1, 'escondeu: desliga');
    ps.setPanelsHidden({ mesa: true, show: false, playlist: false });
    assert.equal(seen.length, 2, 'só avisa o que mudou');
    ps.setPanelsHidden({ mesa: false, show: true });
    assert.equal(starts, 2, 'voltou: liga de novo');
    stop();
    assert.equal(stops, 2);
    ps.setPanelsHidden({ mesa: true });
    ps.setPanelsHidden({ mesa: false });
    assert.equal(starts, 2, 'desligado de vez não religa');

    // sem escopo (fora das partes escondíveis): liga uma vez e fica
    let free = 0;
    const stopFree = ps.whileVisible(null, () => { free++; });
    ps.setPanelsHidden({ mesa: true });
    ps.setPanelsHidden({ mesa: false });
    assert.equal(free, 1);
    stopFree();

    // nascer escondido: só liga quando aparece
    let showStarts = 0;
    const stopShow = ps.whileVisible('show', () => { showStarts++; });
    assert.equal(showStarts, 0);
    ps.setPanelsHidden({ show: false, mesa: true });
    assert.equal(showStarts, 1);
    stopShow();
  } finally {
    off();
    ps.setPanelsHidden(initialHidden);
  }
});

test('acompanhamento: a store e os pads gravam o que está escondido, uma vez só', () => {
  let state = { playlistMaximized: false, playlistVisible: true };
  const subs = new Set();
  const store = { getState: () => state, subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); } };
  let padsOn = false;
  const padSubs = new Set();
  const pads = { visible: () => padsOn, subscribe: (fn) => { padSubs.add(fn); return () => padSubs.delete(fn); } };
  const set = (patch) => { state = { ...state, ...patch }; for (const fn of subs) fn(state); };
  const stop = ps.startPanelScopes(store, pads);
  try {
    assert.equal(ps.startPanelScopes(store, pads), stop, 'liga uma vez só');
    assert.equal(subs.size, 1);
    set({ playlistMaximized: true });
    assert.equal(ps.panelHiddenNow('mesa'), true);
    assert.equal(ps.panelHiddenNow('show'), false);
    assert.equal(ps.panelHiddenNow('mixer'), false);
    padsOn = true;
    for (const fn of padSubs) fn();
    assert.equal(ps.panelHiddenNow('mixer'), true, 'pads no lugar do mixer: os medidores do mixer param');
    set({ playlistMaximized: false, playlistVisible: false });
    assert.deepEqual(
      ['mesa', 'show', 'playlist', 'mixer'].map((s) => ps.panelHiddenNow(s)),
      [false, true, true, false],
    );
  } finally {
    stop();
    ps.setPanelsHidden(initialHidden);
  }
  assert.equal(subs.size, 0);
  assert.equal(padSubs.size, 0);
});

test('useStore com escopo: fora de um escopo e no mixer é o hook de antes; dentro, assina pela store do escopo', () => {
  const calls = [];
  const state = { playlistMaximized: true, n: 7 };
  const hook = (sel) => { calls.push(sel); return sel(state); };
  hook.getState = () => state;
  hook.getInitialState = () => state;
  hook.subscribe = () => () => {};
  hook.temporal = 'desfazer';
  const useScoped = ps.withPanelScope(hook);
  assert.equal(useScoped.getState(), state, 'getState, setState, subscribe e o desfazer continuam no mesmo objeto');
  assert.equal(useScoped.temporal, 'desfazer');
  const pick = (s) => s.n;
  const Probe = () => String(useScoped(pick));
  const render = (scope) => renderToString(
    scope === undefined ? createElement(Probe) : createElement(ps.PanelScopeContext.Provider, { value: scope }, createElement(Probe)),
  );
  assert.equal(render(undefined), '7');
  assert.equal(calls.at(-1), pick, 'sem escopo: o hook de sempre, com o mesmo seletor');
  assert.equal(render('mixer'), '7');
  assert.equal(calls.at(-1), pick, 'no mixer: o hook de sempre');
  const before = calls.length;
  assert.equal(render('mesa'), '7', 'nascer escondido calcula o primeiro valor');
  assert.equal(calls.length, before, 'na timeline: não passa pelo hook do zustand (assina pela store do escopo)');
  const Whole = () => String(useScoped().n);
  assert.equal(renderToString(createElement(Whole)), '7', 'sem seletor: o estado inteiro, como antes');
  // a store do programa passa por ele; dentro de um escopo, o mesmo useSyncExternalStore do zustand 5
  assert.match(read('store.ts'), /export const useStore = withPanelScope\(create<Store>\(\)\(/);
  const src = read('lib/panelScope.ts');
  assert.match(src, /frozen\.rendering = true;\s*try \{\s*return useSyncExternalStore\(api\.subscribe, \(\) => gated\(api\.getState\(\)\), \(\) => sel\(api\.getInitialState\(\)\)\);\s*\} finally \{\s*frozen\.rendering = false;/);
});

test('store do escopo: escondido não chama ninguém; a volta chama; sem assinantes sai da store', () => {
  let state = { playlistMaximized: false, n: 1 };
  const storeSubs = new Set();
  const store = {
    getState: () => state,
    getInitialState: () => ({ playlistMaximized: false, n: 0 }),
    subscribe: (fn) => { storeSubs.add(fn); return () => storeSubs.delete(fn); },
  };
  const set = (patch) => { const prev = state; state = { ...state, ...patch }; for (const fn of [...storeSubs]) fn(state, prev); };
  const api = ps.scopedStoreApi(store, 'mesa');
  assert.equal(api.getState(), state);
  assert.equal(api.getInitialState().n, 0);
  let a = 0;
  let b = 0;
  const offA = api.subscribe(() => { a++; });
  const offB = api.subscribe(() => { b++; });
  assert.equal(storeSubs.size, 1, 'um ouvinte só na store para o escopo inteiro');
  set({ n: 2 });
  assert.deepEqual([a, b], [1, 1], 'à vista: repassa para cada componente');
  set({ playlistMaximized: true });
  set({ n: 3 });
  set({ n: 4 });
  assert.deepEqual([a, b], [1, 1], 'Modo Show: a timeline escondida não é chamada nem na troca, nem tocando');
  set({ playlistMaximized: false });
  assert.deepEqual([a, b], [2, 2], 'a mudança que mostra a timeline chega (cada um confere o seletor)');
  offA();
  assert.equal(storeSubs.size, 1);
  offB();
  assert.equal(storeSubs.size, 0, 'sem assinantes: sai da store');
  api.subscribe(() => {})();
  assert.equal(storeSubs.size, 0);
  // o painel do show: nasce escondido e só ouve no Modo Show
  const show = ps.scopedStoreApi(store, 'show');
  let s = 0;
  const offS = show.subscribe(() => { s++; });
  set({ n: 5 });
  assert.equal(s, 0);
  set({ playlistMaximized: true });
  assert.equal(s, 1);
  offS();
});

test('seletor no desenho lê sempre o de agora; fora do desenho, escondido, fica congelado', () => {
  const box = { has: false, v: undefined, rendering: false };
  const hidden = { playlistMaximized: true, n: 10 };
  // à vista, com a prop 1
  assert.equal(ps.gateSelector('mesa', box, (s) => s.n + 1)({ playlistMaximized: false, n: 10 }), 11);
  // escondida, o pai redesenha com a prop 2: no desenho, o valor de agora com o seletor novo
  const withProp2 = ps.gateSelector('mesa', box, (s) => s.n + 2);
  box.rendering = true;
  assert.equal(withProp2(hidden), 12, 'componente escondido que redesenha por props não lê valor velho');
  box.rendering = false;
  // fora do desenho (conferência do React depois do commit): o guardado, sem rodar o seletor
  let runs = 0;
  const counted = ps.gateSelector('mesa', box, (s) => { runs++; return s.n + 2; });
  assert.equal(counted({ ...hidden, n: 99 }), 12);
  assert.equal(runs, 0);
});

test('fechar ao esconder: chama no escopo certo, fora do laço de avisos, e nunca depois de desligar', async () => {
  try {
    let closed = 0;
    const off = ps.closeWhenHidden('mesa', () => { closed++; });
    ps.setPanelsHidden({ show: false });
    await microtask();
    assert.equal(closed, 0, 'outro escopo: não fecha');
    ps.setPanelsHidden({ mesa: true });
    assert.equal(closed, 0, 'não fecha dentro do aviso (que roda dentro do set da store)');
    await microtask();
    assert.equal(closed, 1, 'Modo Show: fecha');
    ps.setPanelsHidden({ mesa: false });
    await microtask();
    assert.equal(closed, 1, 'voltar não fecha de novo');
    ps.setPanelsHidden({ mesa: true });
    off();
    await microtask();
    assert.equal(closed, 1, 'desligado antes da microtask: não chama');
    ps.setPanelsHidden({ mesa: false });
    // sem escopo (fora das partes escondíveis): nunca
    let free = 0;
    const offFree = ps.closeWhenHidden(null, () => { free++; });
    ps.setPanelsHidden({ mesa: true, show: false, playlist: true, mixer: true });
    await microtask();
    assert.equal(free, 0);
    offFree();
  } finally {
    ps.setPanelsHidden(initialHidden);
  }
  // o hook só escuta com a janela aberta
  const src = read('lib/panelScope.ts');
  assert.match(src, /export function useCloseWhenHidden\(onClose: \(\) => void, open = true\): void \{[\s\S]*?if \(!open\) return;\s*return closeWhenHidden\(scope, \(\) => ref\.current\(\)\);\s*\}, \[scope, open\]\);/);
});

test('janelas, menus e edições abertos fecham quando a parte da tela some', () => {
  const uses = [
    ['components/LanePopover.tsx', /useCloseWhenHidden\(\(\) => closeRef\.current\(\)\);/],
    ['components/RegionLane.tsx', /useCloseWhenHidden\(\(\) => closeRef\.current\(\)\);/],
    ['components/MedleyLane.tsx', /useCloseWhenHidden\(\(\) => closeRef\.current\(\)\);/],
    ['components/NarrationLane.tsx', /useCloseWhenHidden\(onClose\);/],
    ['components/MaestroInputMenu.tsx', /useCloseWhenHidden\(onClose\);/],
    ['components/TrackContextMenu.tsx', /useCloseWhenHidden\(onClose\);/],
    ['components/NarrationDialog.tsx', /useCloseWhenHidden\(\(\) => closeRef\.current\(\)\);/],
    ['components/CountInDialog.tsx', /useCloseWhenHidden\(\(\) => closeRef\.current\(\)\);/],
    ['components/OutputMenu.tsx', /useCloseWhenHidden\(\(\) => setOpen\(false\), open\);/],
    ['components/TransportBar.tsx', /useCloseWhenHidden\(\(\) => setEditing\(false\), editing\);/],
    ['components/ShowModePanel.tsx', /useCloseWhenHidden\(\(\) => setSearchQuery\(''\), searchQuery !== ''\);/],
  ];
  for (const [file, re] of uses) assert.match(read(file), re, file);
  // os dois menus da grade (mudança de andamento e Ajustar fim)
  assert.equal((read('components/TimelineGrid.tsx').match(/useCloseWhenHidden\(onClose\);/g) ?? []).length, 2);
  // menu do espaço vazio das faixas, janelinha do BPM manual e menu da curva do fade
  const tl = read('components/TimelinePanel.tsx');
  assert.equal((tl.match(/useCloseWhenHidden\(onClose\);/g) ?? []).length, 2);
  assert.match(tl, /useCloseWhenHidden\(\(\) => setMenuPos\(null\), menuPos !== null\);/);
  // menus da barra de cima, Importar VS e Cópias de segurança
  assert.match(read('components/MenuBar.tsx'), /useCloseWhenHidden\(\(\) => \{\s*setOpenMenu\(null\);\s*setImportOpen\(false\);\s*setBackupsOpen\(false\);\s*\}, openMenu !== null \|\| importOpen \|\| backupsOpen\);/);
  // o monitoramento do microfone sai ao desmontar o menu de entrada do Maestro
  assert.match(read('components/MaestroInputMenu.tsx'), /useEffect\(\(\) => \(\) => \{ if \(!audioRecorder\.recording\) audioRecorder\.stopMonitoring\(\); \}, \[\]\);/);
  // a sugestão da IA fica guardada, mas escondida não toma o Enter nem o Esc
  assert.match(read('components/AiRouteSuggestion.tsx'), /const onKey = \(e: KeyboardEvent\) => \{[\s\S]*?if \(panelHiddenNow\(scope\)\) return;\s*if \(e\.key === 'Escape'\)/);
  // painel do show: campo da duração e "CONFIRMA?" fecham ao sair do Modo Show
  assert.match(read('components/ShowModePanel.tsx'), /useEffect\(\(\) => \{\s*if \(visible\) return;\s*setEditing\(false\);\s*setConfirmReset\(false\);\s*\}, \[visible\]\);/);
});

test('atalho de parte escondida: a tecla segue para a ação à vista', () => {
  try {
    const calls = [];
    // a timeline foi registrada por último (mais de dentro): vem primeiro na lista
    const hiddenFirst = [
      scopedHandler('mesa', () => { calls.push('timeline'); }),
      scopedHandler('show', () => { calls.push('show'); }),
    ];
    const env = { platform: 'mac', bindings: defaultBindings(), phase: 'bubble', handlers: (id) => (id === 'edit.deleteClips' ? hiddenFirst : []) };
    const ev = () => ({ key: 'Delete', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: false, target: null, preventDefault() { this.defaultPrevented = true; } });
    // fora do Modo Show: a timeline (registrada antes) fica com a tecla
    assert.equal(dispatchKey(ev(), env), 'edit.deleteClips');
    assert.deepEqual(calls, ['timeline']);
    // no Modo Show: a timeline escondida devolve "não fiz" e a tecla vai para o painel do show
    ps.setPanelsHidden({ mesa: true, show: false });
    const e = ev();
    assert.equal(dispatchKey(e, env), 'edit.deleteClips');
    assert.deepEqual(calls, ['timeline', 'show']);
    assert.equal(e.defaultPrevented, true);
    // as duas escondidas: ninguém toma a tecla
    ps.setPanelsHidden({ show: true });
    const free = ev();
    assert.equal(dispatchKey(free, env), null);
    assert.equal(free.defaultPrevented, false);
    // sem escopo: a própria ação
    assert.equal(scopedHandler(null, () => 'feito')(ev()), 'feito');
  } finally {
    ps.setPanelsHidden(initialHidden);
  }
});

test('relógio de quadro escondido: sai da assinatura e cancela o quadro; na volta acorda e desenha', () => {
  try {
    let nextId = 1;
    const pending = new Map();
    const cancelled = [];
    const clock = fc.createFrameClock({
      raf: (cb) => { const id = nextId++; pending.set(id, cb); return id; },
      caf: (id) => { cancelled.push(id); pending.delete(id); },
      isActive: () => true,
    });
    const frame = (now) => { const cbs = [...pending.values()]; pending.clear(); for (const cb of cbs) cb(now); };
    const seen = [];
    const stop = ps.whileVisible('mesa', () => clock.subscribe((now) => seen.push(now)));
    assert.equal(clock.running(), true, 'assinar pede um quadro');
    frame(1);
    frame(2);
    assert.deepEqual(seen, [1, 2], 'tocando: anda a cada quadro');
    ps.setPanelsHidden({ mesa: true });
    assert.equal(clock.running(), false, 'escondida: sem assinante, o quadro pedido é cancelado');
    assert.equal(cancelled.length, 1);
    frame(3);
    assert.deepEqual(seen, [1, 2], 'nada roda escondido');
    ps.setPanelsHidden({ mesa: false });
    assert.equal(clock.running(), true, 'voltou: acorda um quadro');
    frame(4);
    assert.deepEqual(seen, [1, 2, 4], 'e desenha no primeiro quadro da volta');
    stop();
    assert.equal(clock.running(), false);
  } finally {
    ps.setPanelsHidden(initialHidden);
  }
});

test('App: tudo montado, a troca do Modo Show só muda a classe dos invólucros', () => {
  const app = read('App.tsx');
  const director = app.slice(app.indexOf('export function DirectorApp('));
  assert.doesNotMatch(director, /s\.playlistMaximized/, 'o App não redesenha na troca');
  assert.match(director, /<MesaBars>\s*<MenuBar[\s\S]*?<TransportBar \/>\s*<\/MesaBars>/);
  assert.match(director, /<ShowWorkspace showName=\{broadcast\.showName\} openAiSeparator=\{openAiSeparator\} \/>/);
  assert.match(director, /<ProjectDialogsHost \/>/, 'Salvar como e Abrir também no Modo Show');
  assert.doesNotMatch(read('components/MenuBar.tsx'), /<ProjectDialogs/);
  // barras: escondidas, não desmontadas
  const bars = app.slice(app.indexOf('const MesaBars = memo('), app.indexOf('function ProjectDialogsHost('));
  assert.match(bars, /<div className=\{playlistMaximized \? 'hidden' : 'contents'\}>\s*<PanelScopeContext\.Provider value="mesa">\{children\}/);
  // miolo: um de cada, em posições fixas
  const ws = app.slice(app.indexOf('const ShowWorkspace = memo('), app.indexOf('startPanelScopes(useStore'));
  for (const tag of ['<PlaylistPanel ', '<TimelinePanel ', '<MixerPanel ', '<ShowModePanel ']) {
    assert.equal(app.split(tag).length - 1, 1, `${tag.trim()} só uma vez`);
    assert.ok(ws.includes(tag), `${tag.trim()} no miolo`);
  }
  assert.match(ws, /<div className=\{playlistMaximized \? 'hidden' : 'contents'\}>\s*<PanelScopeContext\.Provider value="mesa">\s*<TimelinePanel \/>/);
  assert.match(ws, /<div className=\{playlistMaximized \? 'contents' : 'hidden'\}>\s*<PanelScopeContext\.Provider value="show">\s*<ShowModePanel showName=\{showName\} \/>/);
  assert.match(ws, /<PanelScopeContext\.Provider value="mixer">\s*<MixerPanel fit=\{playlistMaximized\} concealed=\{showPads\} \/>/);
  assert.doesNotMatch(app, /playlistMaximized \? <ShowModePanel/, 'nada de trocar um painel pelo outro');
  // o painel do show monta escondido depois da abertura (ou no primeiro ⌘M)
  assert.match(ws, /\{\(showMounted \|\| playlistMaximized\) && \(/);
  assert.match(ws, /if \(playlistMaximized\) \{ setShowMounted\(true\); return; \}/, 'o ⌘M monta na hora');
  assert.match(ws, /return whenIdleAndFree\(\(\) => setShowMounted\(true\), \(\) => useStore\.getState\(\)\.loadingSongIds\.length > 0\);/);
  assert.doesNotMatch(ws, /afterPaint\(/, 'sem prazo: nunca no meio da carga das músicas');
  // as teclas dos pads continuam só no Modo Show
  assert.match(ws, /\{playlistMaximized && <ShowPadsKeys \/>\}/);
  // o acompanhamento liga antes de qualquer componente assinar a store
  assert.match(app, /^startPanelScopes\(useStore, \{ visible: \(\) => getPadsState\(\)\.visible, subscribe: subscribePads \}\);$/m);
});

test('lado escondido parado: relógio de quadro, cursor, medidores, atalhos e janelas', () => {
  assert.match(read('lib/frameClock.ts'), /useEffect\(\(\) => whileVisible\(scope, \(\) => frameClock\(\)\.subscribe\(\(now\) => ref\.current\(now\)\)\), \[scope\]\);/);
  const playhead = read('components/Playhead.tsx');
  assert.match(playhead, /useFrame\(\(\) => \{/, 'o cursor anda no relógio único (que dorme parado e escondido)');
  assert.doesNotMatch(playhead.replace(/\/\/[^\n]*/g, ''), /requestAnimationFrame/);
  assert.match(read('components/MeterMask.tsx'), /return whileVisible\(scope, \(\) => \{\s*apply\(\);\s*return subscribeMeters\(apply\);\s*\}\);/);
  for (const [file, n] of [['EstudioPieces', 2], ['GrafitePieces', 1], ['OficinaPieces', 2]]) {
    const src = read(`components/${file}.tsx`);
    assert.equal((src.match(/return whileVisible\(scope, \(\) => \{\s*return bindMeter\(/g) ?? []).length, n, file);
  }
  assert.match(read('components/MixerPanel.tsx'), /return whileVisible\(scope, \(\) => \{\s*apply\(\);\s*const off = subscribeMeters\(apply\);/, 'mostrador de nível do mixer');
  // atalhos: escondido devolve "não fiz" e a tecla segue para quem está à vista
  const runtime = read('lib/shortcuts/runtime.ts');
  assert.match(runtime, /registerCommand\(id, scopedHandler\(scope, \(e\) => ref\.current\(e\)\), priority\);/);
  assert.match(runtime, /return \(e\) => \(panelHiddenNow\(scope\) \? false : fn\(e\)\);/);
  assert.match(runtime, /\}, \[id, priority, enabled, scope\]\);/);
  assert.match(read('components/NarrationLane.tsx'), /if \(panelHiddenNow\(scope\)\) return false;/, 'Delete da faixa de narração');
  // L e N das partes: a playlist escondida ao sair do Modo Show (lateral fechada) não toma a tecla
  const sections = read('components/SectionPads.tsx');
  assert.equal((sections.match(/if \(e\.repeat \|\| panelHiddenNow\(scope\)\) return false;/g) ?? []).length, 2);
  assert.match(sections, /\}, \[sectionKeys, song\.id, scope\]\);/);
  // janelas no <body> saem junto com o painel
  assert.match(read('components/PanelPortal.tsx'), /return active \? createPortal\(children, document\.body\) : null;/);
  for (const file of ['RegionLane', 'NarrationLane', 'MedleyLane', 'TimelineGrid', 'AutoRegionsStatus', 'LanePopover', 'MaestroInputMenu', 'ImportVSDialog', 'TimelinePanel']) {
    const src = read(`components/${file}.tsx`);
    assert.doesNotMatch(src, /createPortal/, `${file} usa o PanelPortal`);
    assert.match(src, /<PanelPortal>/, file);
  }
  // fila das ondas: espera a timeline voltar
  const wave = read('components/ClipWaveform.tsx');
  assert.match(wave, /if \(panelHiddenNow\('mesa'\)\) \{\s*waitTimelineShown\(\);\s*return;\s*\}/);
  assert.match(wave, /if \(scope !== 'mesa' \|\| hidden\) return;/);
});

test('volta do Modo Show: rolagem e janela da timeline como estavam, antes da pintura', () => {
  const tl = read('components/TimelinePanel.tsx');
  // escondida (sem tamanho), a janela visível e o seguir o cursor não mexem em nada
  assert.ok((tl.match(/clientWidth === 0\) return;/g) ?? []).length >= 4, 'janela, seguir, barra de baixo e volta');
  assert.match(tl, /if \(el\.clientWidth === 0\) return;\n\s*lastScroll\.current = \{ left: el\.scrollLeft, top: el\.scrollTop, songId: songIdRef\.current \};/);
  // trocar de música à vista, sem rolar, também passa a rolagem guardada para a música nova
  assert.match(tl, /useLayoutEffect\(\(\) => \{\s*const el = scrollRef\.current;\s*if \(!el \|\| el\.clientWidth === 0\) return;\s*lastScroll\.current = \{ left: el\.scrollLeft, top: el\.scrollTop, songId: shownSongId \};\s*\}, \[shownSongId\]\);/);
  const restore = tl.slice(tl.indexOf('const restoreAfterShow = useCallback('), tl.indexOf('}, [syncHeaders, updateVisible]);', tl.indexOf('const restoreAfterShow')));
  assert.match(restore, /const \{ left, top \} = scrollAfterShow\(lastScroll\.current, songIdRef\.current\);/);
  assert.match(restore, /if \(el\.scrollLeft !== left\) el\.scrollLeft = left;/);
  assert.match(restore, /if \(el\.scrollTop !== top\) el\.scrollTop = top;/);
  assert.match(restore, /syncHeaders\(\);\s*updateVisible\(\);/);
  assert.match(tl, /<WhenShownAgain onShown=\{restoreAfterShow\} \/>/);
  assert.match(tl, /<WhenShownAgain onShown=\{updateNow\} \/>/, 'barra de rolagem de baixo');
  const again = tl.slice(tl.indexOf('function WhenShownAgain('), tl.indexOf('function AfterVisibleCommit('));
  assert.match(again, /useLayoutEffect\(\(\) => \{\s*if \(active && !was\.current\) onShown\(\);/, 'antes da pintura, só na volta');
});

test('rolagem na volta do Modo Show: a mesma música fica onde estava; outra música começa do início', () => {
  const last = { left: 840, top: 120, songId: 'a' };
  assert.deepEqual(scrollAfterShow(last, 'a'), { left: 840, top: 120 }, 'mesma música: a rolagem de antes');
  assert.deepEqual(scrollAfterShow(last, 'b'), { left: 0, top: 120 }, 'trocou no show: começo da música, faixas onde estavam');
  assert.deepEqual(scrollAfterShow(last, null), { left: 0, top: 120 }, 'sem música');
  assert.deepEqual(scrollAfterShow({ left: 0, top: 0, songId: null }, null), { left: 0, top: 0 });
});

test('mixer: a rolagem dos canais volta ao começo a cada troca do Modo Show, também sob os pads', () => {
  const mixer = read('components/MixerPanel.tsx');
  assert.match(mixer, /<div ref=\{scrollRef\} className="vs-mixer-scroll /);
  const fx = mixer.slice(mixer.indexOf('const scrollFit = useRef(fit);'), mixer.indexOf('if (!mixerVisible) {', mixer.indexOf('const scrollFit = useRef(fit);')));
  assert.match(fx, /if \(scrollFit\.current !== fit\) \{\s*scrollFit\.current = fit;\s*scrollReset\.current = true;\s*\}/, 'trocou de modo: marca');
  assert.match(fx, /if \(!el \|\| el\.clientWidth === 0\) return;\s*scrollReset\.current = false;\s*if \(el\.scrollLeft !== 0\) el\.scrollLeft = 0;/, 'zera quando tem largura');
  assert.match(fx, /\}, \[fit, concealed, mixerVisible\]\);/, 'pads saindo da frente também confere');
  assert.match(fx, /^const scrollFit[\s\S]*useLayoutEffect\(/, 'no layout, antes da pintura');
});

test('montar escondido numa folga de verdade, sem prazo, e só sem música carregando', () => {
  const idle = [];
  const timers = [];
  const deps = {
    idle: (cb) => { idle.push(cb); return idle.length; },
    cancelIdle: (id) => { idle[id - 1] = null; },
    setTimer: (cb, ms) => { timers.push({ cb, ms }); return timers.length; },
    clearTimer: (id) => { timers[id - 1] = null; },
  };
  const runIdle = () => { const cb = idle.at(-1); idle[idle.length - 1] = null; cb?.(); };
  const runTimer = () => { const t = timers.at(-1); timers[timers.length - 1] = null; t?.cb(); };
  let loading = true;
  let mounted = 0;
  whenIdleAndFree(() => { mounted++; }, () => loading, 500, deps);
  assert.equal(idle.length, 1, 'pede a folga sem prazo');
  assert.equal(timers.length, 0, 'nenhum prazo: sem folga, não monta');
  runIdle();
  assert.equal(mounted, 0, 'música carregando: espera');
  assert.equal(timers.at(-1).ms, 500);
  runTimer();
  assert.equal(idle.length, 2, 'depois da espera, pede outra folga');
  loading = false;
  runIdle();
  assert.equal(mounted, 1, 'folga e nada carregando: monta');
  // cancelar antes da folga: não monta
  const cancel = whenIdleAndFree(() => { mounted++; }, () => false, 500, deps);
  cancel();
  assert.equal(idle.at(-1), null);
  assert.equal(mounted, 1);
  // cancelar durante a espera de música carregando: não pede mais nada
  const cancelBusy = whenIdleAndFree(() => { mounted++; }, () => true, 500, deps);
  runIdle();
  cancelBusy();
  assert.equal(timers.at(-1), null);
  assert.equal(mounted, 1);
  // sem requestIdleCallback: tenta a cada 50 ms
  const noIdle = { ...deps, idle: undefined };
  whenIdleAndFree(() => { mounted++; }, () => false, 500, noIdle);
  assert.equal(timers.at(-1).ms, 50);
  runTimer();
  assert.equal(mounted, 2);
});

test('mixer: um só, sem VU e placa no Modo Show, escondido embaixo dos pads', () => {
  const mixer = read('components/MixerPanel.tsx');
  assert.match(mixer, /function MixerPanel\(\{ fit = false, concealed = false \}/);
  assert.match(mixer, /className=\{`console-face console-screws \$\{concealed \? 'hidden' : 'flex'\} flex-col/);
  assert.match(mixer, /\$\{concealed \? 'hidden' : 'flex'\} items-center justify-center h-7/, 'barra do mixer fechado também');
  assert.match(mixer, /maxHeight: '60vh'/, 'o mesmo limite de antes (era 60% da tela inteira)');
  assert.match(mixer, /const box = fit && mixerVisible \? fitBox \?\? lastFitBox : null;/, 'entra no Modo Show já na escala medida');
  assert.match(mixer, /\{!fit && skin === 'analogica' && <MasterVuPanel \/>\}/);
  assert.match(mixer, /\{!fit && skin === 'analogica' && <BrandPlate \/>\}/);
});

test('canais de topo do mixer: guardados pela lista de faixas, mesmo array quando nada mudou', () => {
  const src = read('components/MixerPanel.tsx');
  const start = src.indexOf('let channelsMemo');
  const end = src.indexOf('/**', start);
  assert.ok(start > 0 && end > start);
  const js = stripTypeScriptTypes(src.slice(start, end)).replace(/\bexport\s+/g, '');
  let orders = 0;
  const routableTrackIds = (tracks) => { orders++; return tracks.map((t) => t.id).reverse(); };
  const topChannelIds = new Function('routableTrackIds', `${js}\nreturn topChannelIds;`)(routableTrackIds);
  const tracks = [{ id: 'a' }, { id: 'b', parentId: 'a' }, { id: 'c' }];
  const ids = topChannelIds(tracks);
  assert.deepEqual(ids, ['c', 'a'], 'na ordem do projeto, sem as filhas');
  assert.equal(topChannelIds(tracks), ids);
  assert.equal(orders, 1, 'mesma lista de faixas: não refaz');
  const moved = tracks.map((t) => (t.id === 'c' ? { ...t, volume: 0.5 } : t));
  assert.equal(topChannelIds(moved), ids, 'mexer no fader: o mesmo array (o mixer não redesenha)');
  assert.equal(orders, 2);
  assert.deepEqual(topChannelIds([...tracks, { id: 'd' }]), ['d', 'c', 'a']);
});

test('Modo Show escondido não gasta: relógio, cronômetro e tom/BPM só andam à vista', () => {
  const show = read('components/ShowModePanel.tsx');
  assert.match(show, /const visible = usePanelActive\(\);\s*const clock = useClock\(visible\);/);
  assert.match(show, /function useClock\(active: boolean\) \{[\s\S]*?if \(!active\) return;/);
  // cronômetro: confere 4x por segundo, redesenha só quando o texto muda
  assert.match(show, /const now = useNow\(running && visible, \(t\) => \(clock\.run \? clockLabel\(remainingSec\(clock\.run, t\)\) : ''\)\);/);
  assert.match(show, /if \(text === shown\) return;/);
  // tom e BPM: releitura só onde o valor muda com o tempo, e nunca o da música anterior
  assert.match(show, /const varies = !!song && \(hasSliceParams\(song\) \|\| \(song\.tempoSegments\?\.length \?\? 0\) > 1\);/);
  assert.match(show, /if \(at !== 'live' \|\| !varies \|\| !active\) return;/);
  assert.match(show, /const p = params && params\.of === of \? params : \{/);
  // o painel aparece no mesmo quadro do clique (sem o esmaecer de 200 ms)
  const aside = show.match(/<aside className="console-face console-screws[^"]*"/)[0];
  assert.doesNotMatch(aside, /animate-\[fadeIn/);
  // aparecer e sumir não redesenha o painel inteiro: o relógio do topo e o tom/BPM dos cartões
  // ligam e desligam sozinhos
  const panel = show.slice(show.indexOf('function ShowModePanel('), show.indexOf('export default memo(ShowModePanel);'));
  assert.doesNotMatch(panel, /usePanelActive\(\)/);
  assert.match(panel, /<ShowClock \/>/);
  assert.doesNotMatch(panel, /useSongMeta\(/);
  const clockFn = show.slice(show.indexOf('function ShowClock('), show.indexOf('// Nome curto da placa'));
  assert.match(clockFn, /const visible = usePanelActive\(\);\s*const clock = useClock\(visible\);/);
  const card = show.slice(show.indexOf('function SongCard('), show.indexOf('function ShowModePanel('));
  assert.match(card, /const visible = usePanelActive\(\);\s*const meta = useSongMeta\(song, at, visible\);/);
  assert.match(panel, /song=\{current\}\s*at="live"/);
  assert.match(panel, /song=\{nextMetaSong\}\s*at=\{nextMetaAt\}/);
});

test('primeiro quadro na volta: hora, "falta no show" e "falta da música" já com o valor de agora', () => {
  const show = read('components/ShowModePanel.tsx');
  // a leitura ao aparecer vai no layout (antes da pintura), não num useEffect
  assert.match(show, /function useClock\(active: boolean\) \{\s*const \[text, setText\] = useState\(clockNow\);\s*useLayoutEffect\(\(\) => \{\s*if \(!active\) return;\s*setText\(clockNow\(\)\);/);
  const now = show.slice(show.indexOf('function useNow('), show.indexOf('// Campo da duração do show'));
  assert.match(now, /useLayoutEffect\(\(\) => \{\s*if \(!active\) return;/);
  assert.match(now, /tick\(\);\s*const id = window\.setInterval\(tick, 250\);/);
  assert.doesNotMatch(now, /useEffect\(/);
  const remaining = read('lib/useSongRemaining.ts');
  assert.match(remaining, /const active = usePanelActive\(\);\s*useLayoutEffect\(\(\) => \{\s*if \(active\) publish\(remainingNow\(\)\);/);
  assert.match(remaining, /useFrame\(\(\) => \{\s*publish\(remainingNow\(\)\);\s*\}\);/, 'tocando, o relógio de quadro de sempre');
});

test('menu de saída do canal: não assina a lista de faixas inteira', () => {
  const menu = read('components/OutputMenu.tsx');
  assert.doesNotMatch(menu, /useStore\(\(s\) => s\.tracks\)/);
  assert.match(menu, /options=\{\(stereo\) => outputOptions\(track, useStore\.getState\(\)\.tracks, count, stereo,/);
});
