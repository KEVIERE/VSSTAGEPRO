// Correções da revisão da janela Criar Show (arrastar na sequência) e das pendências:
// 1. soltar não faz as linhas piscarem: o fadeIn é só da linha que acabou de entrar;
// 2. toda janela modal do programa trava os atalhos por trás (aria-modal), com o Esc dela;
// 4. a marca de soltar antes da 01 aparece inteira (a lista tem folga em cima);
// 5. a marca andar redesenha só as linhas que mudam (memo), não a janela inteira;
// 6. o número de ordem é 01, 02... nas duas colunas;
// 7. barra de rolagem fina da mesa, com o espaço reservado e as colunas do cabeçalho alinhadas;
// 9. Modo Show com medley pausado: nome da parte, próxima parte e tom saem do mesmo ponto.
// (3, a saída da pré-escuta que espera a latência da placa, fica em criar-show-revisao-pendencias.
// A prévia de 15 s saiu da janela: ver criar-show-sem-previa.test.mjs.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { freshRowKeys, rowDragView, sequenceRowKeys, dragOver, dropSpotAt } from '../src/lib/sequenceDrag.ts';
import { dispatchKey, modalAllowedCommands, MODAL_WINDOW_SELECTOR } from '../src/lib/shortcuts/dispatchCore.ts';
import { COMMAND_BY_ID, defaultBindings } from '../src/lib/shortcuts/registry.ts';

const srcUrl = (p) => new URL(`../src/${p}`, import.meta.url);
const read = (p) => readFileSync(srcUrl(p), 'utf8');
const seq = (n) => Array.from({ length: n }, (_, i) => `m${i + 1}`);

// ------------------------------------------------- módulos da janela no node (TSX pelo esbuild)
// A janela de verdade é carregada: o TSX passa pelo esbuild do projeto e o que ela importa de
// pesado (store e shows) vira falso, com os nomes lidos dos imports dela.
const stub = new Proxy(function () {}, {
  get: (_t, p) => (p === 'then' ? undefined : p === Symbol.toPrimitive ? () => '' : stub),
  apply: () => undefined,
  construct: () => ({}),
});
globalThis.__csStub = stub;
const dialogSrc = read('components/ShowEditorDialog.tsx');
const STUBBED = ['@/store', '@/lib/shows'];
const stubs = {
  '@/lib/timeStretch': 'export const bpmAdjustToAlpha = (b) => 120 / (120 + b);',
  './supabaseClient': 'export const supabase = {};',
};
for (const m of dialogSrc.matchAll(/^import\s+\{([^}]*)\}\s+from\s+'([^']+)';/gm)) {
  if (!STUBBED.includes(m[2])) continue;
  const names = m[1].split(',').map((s) => s.trim()).filter((s) => s && !s.startsWith('type '));
  stubs[m[2]] = names.map((n) => `export const ${n.split(/\s+as\s+/)[0]} = globalThis.__csStub;`).join('\n');
}
const esbuildUrl = pathToFileURL(createRequire(import.meta.url).resolve('esbuild')).href;
register('data:text/javascript,' + encodeURIComponent(`
import { existsSync, readFileSync } from 'node:fs';
import esbuild from ${JSON.stringify(esbuildUrl)};
const SRC = ${JSON.stringify(srcUrl('').href)};
const stubs = ${JSON.stringify(stubs)};
export async function resolve(spec, ctx, next) {
  if (stubs[spec] !== undefined) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  const base = spec.startsWith('@/') ? SRC + spec.slice(2)
    : /^\\.\\.?\\//.test(spec) && !/\\.[a-z]+$/i.test(spec) && ctx.parentURL?.startsWith('file:') ? new URL(spec, ctx.parentURL).href
      : null;
  if (base) {
    for (const ext of ['.ts', '.tsx']) {
      if (existsSync(new URL(base + ext))) return { shortCircuit: true, url: base + ext };
    }
  }
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (!url.endsWith('.tsx')) return next(url, ctx);
  const out = esbuild.transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'esm', sourcefile: url });
  return { shortCircuit: true, format: 'module', source: out.code };
}
`));

const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const dialog = await import('../src/components/ShowEditorDialog.tsx');
const medley = await import('../src/lib/medley.ts');
const songMeta = await import('../src/lib/songMeta.ts');
const grid = await import('../src/lib/grid.ts');
const musicKey = await import('../src/lib/musicKey.ts');
const musicianApi = await import('../src/lib/musicianApi.ts');

const noop = () => {};
const actions = { toggle: noop, move: noop, removeAt: noop };
const dnd = { start: noop, end: noop };
const meta = { key: 'G', bpm: '120' };

/** Props de uma linha da sequência como a janela monta (sequence.map). */
function seqRowProps(ids, i, drag, fresh, shared = {}) {
  const keys = sequenceRowKeys(ids);
  const view = rowDragView(drag, i);
  return {
    index: i, name: ids[i], meta: shared.meta ?? meta, seconds: 200, last: i === ids.length - 1,
    held: view.held, mark: view.mark, dragging: drag !== null, fresh: fresh.has(keys[i]),
    actions, dnd,
  };
}
const renderRow = (props) => renderToStaticMarkup(createElement(dialog.SequenceRow, props));
const renderLib = (props) => renderToStaticMarkup(createElement(dialog.LibraryRow, {
  id: 's1', name: 'Música', pos: -1, part: null, meta, seconds: 200, actions, ...props,
}));
const FADE = 'animate-[fadeIn_150ms_ease-out]';

// ------------------------------------------------------------------- 1. linhas não piscam

test('fadeIn só na linha que acabou de entrar; mover (arraste ou Alt+↓) não anima ninguém', () => {
  const before = seq(12);
  const shown = new Set(sequenceRowKeys(before));
  // a 10 solta antes da 1: as chaves são as mesmas, nenhuma linha é nova
  const moved = ['m10', ...before.filter((x) => x !== 'm10')];
  assert.equal(freshRowKeys(shown, sequenceRowKeys(moved)).size, 0);
  // Alt+↓ repetido: a linha que desce também não anima
  const down = ['m2', 'm1', ...before.slice(2)];
  assert.equal(freshRowKeys(shown, sequenceRowKeys(down)).size, 0);
  // música nova no fim: só ela
  assert.deepEqual([...freshRowKeys(shown, sequenceRowKeys([...before, 'm13']))], ['m13#0']);
  // a mesma música outra vez: só a segunda entrada é nova
  assert.deepEqual([...freshRowKeys(shown, sequenceRowKeys([...before, 'm3']))], ['m3#1']);
  // tirou e pôs de volta: volta como nova
  const without = new Set(sequenceRowKeys(before.filter((x) => x !== 'm5')));
  assert.deepEqual([...freshRowKeys(without, sequenceRowKeys(before))], ['m5#0']);
  // primeiro desenho com o show aberto: todas entram
  assert.equal(freshRowKeys(new Set(), sequenceRowKeys(before)).size, 12);
});

test('linha da sequência de verdade: com fresh anima, sem fresh (depois de mover) não', () => {
  const ids = seq(12);
  const shown = new Set(sequenceRowKeys(ids));
  const moved = ['m10', ...ids.filter((x) => x !== 'm10')];
  const fresh = freshRowKeys(shown, sequenceRowKeys(moved));
  const html = moved.map((_, i) => renderRow(seqRowProps(moved, i, null, fresh))).join('');
  assert.ok(!html.includes(FADE), 'nenhuma linha reinserida pelo React recomeça o fadeIn');
  // o número de ordem já sai da posição nova
  assert.match(renderRow(seqRowProps(moved, 0, null, fresh)), />01</);
  assert.match(renderRow(seqRowProps(moved, 0, null, fresh)), />m10</);
  // linha nova: anima
  const added = [...ids, 'm13'];
  const freshAdded = freshRowKeys(shown, sequenceRowKeys(added));
  assert.ok(renderRow(seqRowProps(added, 12, null, freshAdded)).includes(FADE));
  assert.ok(!renderRow(seqRowProps(added, 0, null, freshAdded)).includes(FADE));
  // a janela guarda as chaves do último desenho depois de pintar (não durante o desenho)
  assert.match(dialogSrc, /const fresh = freshRowKeys\(shownKeys\.current, rowKeys\);\s*useLayoutEffect\(\(\) => \{ shownKeys\.current = new Set\(rowKeys\); \}, \[rowKeys\]\);/);
  assert.doesNotMatch(dialogSrc, /cursor-grabbing animate-\[fadeIn/, 'a animação não fica fixa na linha');
});

// --------------------------------------------------- 5. memo: a marca redesenha só duas linhas

/** Quantas linhas o React.memo redesenharia (alguma prop diferente por Object.is). */
function rowsThatRender(ids, dragA, dragB) {
  const none = new Set();
  let n = 0;
  for (let i = 0; i < ids.length; i++) {
    const a = seqRowProps(ids, i, dragA, none);
    const b = seqRowProps(ids, i, dragB, none);
    if (Object.keys(a).some((k) => !Object.is(a[k], b[k]))) n++;
  }
  return n;
}

test('linhas com memo: a marca de soltar andar redesenha as duas linhas dela, não a lista', () => {
  assert.equal(dialog.SequenceRow.$$typeof, Symbol.for('react.memo'));
  assert.equal(dialog.LibraryRow.$$typeof, Symbol.for('react.memo'));
  assert.equal(dialog.SequenceRow.compare, null, 'comparação rasa do React (Object.is em cada prop)');
  assert.equal(dialog.LibraryRow.compare, null);
  const ids = seq(100);
  const rows = Array.from({ length: 100 }, (_, i) => ({ top: i * 32, bottom: (i + 1) * 32 }));
  const start = { from: 50, over: null };
  const a = dragOver(start, dropSpotAt(rows, 10 * 32 + 5)); // antes da 11
  const b = dragOver(a, dropSpotAt(rows, 11 * 32 + 5)); // antes da 12 (rolagem automática)
  assert.equal(rowsThatRender(ids, a, b), 2);
  const c = dragOver(b, dropSpotAt(rows, 11 * 32 + 30)); // depois da 12: só a metade mudou
  assert.equal(rowsThatRender(ids, b, c), 1);
  assert.equal(dragOver(c, dropSpotAt(rows, 11 * 32 + 29)), c, 'mesmo lugar: nem redesenha a janela');
  // as funções e o arraste que as linhas recebem são os mesmos a janela toda
  assert.match(dialogSrc, /const actions = useMemo<RowActions>\(\(\) => \(\{[\s\S]*?\}\), \[\]\);/);
  assert.match(dialogSrc, /const dnd = useMemo\(\(\) => \{[\s\S]*?\n {2}\}, \[\]\);/);
  // a coluna da esquerda não recebe nada do arraste
  const lib = dialogSrc.slice(dialogSrc.indexOf('<LibraryRow'), dialogSrc.indexOf('/>', dialogSrc.indexOf('<LibraryRow')));
  assert.doesNotMatch(lib, /drag/);
  assert.match(lib, /actions=\{actions\}/);
  // o trecho da busca e a posição na sequência são calculados uma vez, não a cada linha e desenho
  assert.match(dialogSrc, /const partById = useMemo\(/);
  assert.match(dialogSrc, /const firstPos = useMemo\(/);
  assert.doesNotMatch(dialogSrc, /sequence\.indexOf\(/);
});

test('linha na mão e marca: marcada, com a marca âmbar antes ou depois', () => {
  const ids = seq(10);
  const drag = { from: 9, over: { target: 0, half: 'before' } };
  const held = renderRow(seqRowProps(ids, 9, drag, new Set()));
  assert.match(held, /aria-grabbed="true"/);
  assert.match(held, /ring-logic-lcd-amber\/50/);
  const target = renderRow(seqRowProps(ids, 0, drag, new Set()));
  assert.match(target, /-top-px/);
  assert.match(target, /bg-logic-lcd-amber/);
  const other = renderRow(seqRowProps(ids, 5, drag, new Set()));
  assert.doesNotMatch(other, /-top-px|-bottom-px/);
  assert.doesNotMatch(other, /aria-grabbed/);
});

// ------------------------------------------------------- 6. número de ordem nas duas colunas

test('número de ordem 01, 02... também no círculo da coluna da esquerda', () => {
  assert.match(renderLib({ pos: 0 }), />01</);
  assert.match(renderLib({ pos: 9 }), />10</);
  assert.doesNotMatch(renderLib({ pos: -1 }), />0?1</);
  assert.match(renderToStaticMarkup(createElement(dialog.SequenceRow, seqRowProps(seq(3), 1, null, new Set()))), />02</);
});

// ------------------------------------------------ 4 e 7. marca inteira e barra de rolagem

test('marca antes da 01 inteira: a lista tem em cima a folga da bolinha', () => {
  const ol = dialogSrc.slice(dialogSrc.indexOf('<ol'), dialogSrc.indexOf('<ol') + 300);
  assert.match(ol, /className=\{`\$\{SCROLL_LIST\} px-2 pt-1 pb-2`\}/);
  // a marca fica 1 px acima da linha e a bolinha 3 px acima da marca: 4 px = pt-1
  const mark = dialogSrc.slice(dialogSrc.indexOf('function DropMark'));
  assert.match(mark, /'-top-px'/);
  assert.match(mark, /-top-\[3px\]/);
  assert.ok(1 + 3 <= 4);
});

test('lista longa: barra fina escura da mesa, espaço dela reservado e cabeçalho alinhado', () => {
  assert.match(dialogSrc, /const SCROLL_LIST = 'logic-scroll \[scrollbar-gutter:stable\] flex-1 min-h-0 overflow-y-auto';/);
  // as duas listas usam
  assert.match(dialogSrc, /<div className=\{`\$\{SCROLL_LIST\} px-2 pb-2`\}>/);
  assert.match(dialogSrc, /className=\{`\$\{SCROLL_LIST\} px-2 pt-1 pb-2`\}/);
  assert.doesNotMatch(dialogSrc, /flex-1 min-h-0 overflow-y-auto px-2/, 'nenhuma lista sem a barra da mesa');
  // recuo do cabeçalho = margem da lista (px-2 = 8 px) + largura da barra logic-scroll
  const css = readFileSync(srcUrl('index.css'), 'utf8');
  const bar = Number(/\.logic-scroll::-webkit-scrollbar \{\s*width: (\d+)px;/.exec(css)?.[1]);
  assert.equal(bar, 6);
  const head = /const COLUMN_HEAD = 'ml-2 mr-\[(\d+)px\]';/.exec(dialogSrc);
  assert.ok(head, 'cabeçalho com recuo próprio');
  assert.equal(Number(head[1]), 8 + bar);
  assert.equal((dialogSrc.match(/\$\{COLUMN_HEAD\}/g) ?? []).length, 2, 'os dois cabeçalhos');
});

// --------------------------------------------- 2. toda janela modal trava os atalhos por trás

/** Arquivos .tsx de src/components (com as subpastas). */
function componentFiles(dir = srcUrl('components/')) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) out.push(...componentFiles(new URL(`${name}/`, dir)));
    else if (name.endsWith('.tsx')) out.push(url);
  }
  return out;
}

// Telas com fundo escuro de janela que ficam sem aria-modal, cada uma com o motivo.
const OVERLAY_EXCEPTIONS = {
  'ShowsMenu.tsx': 'outro trabalho (PDF do show) está nele: "Criar projeto a partir do show" fica para combinar',
  'KeyCommandsDialog.tsx': 'trava própria no runtime (openKeyCommands): nenhum comando dispara com ela aberta',
  'UpdateBanner.tsx': 'atualização obrigatória não é janela aberta pelo usuário; o Esc e o Espaço continuam parando a música',
  'SongLyricsEditor.tsx': 'Área do Produtor, página da web fora do programa (sem os atalhos dele)',
  'OutreachTemplates.tsx': 'painel admin da web, fora do programa',
};

test('varredura: toda janela com fundo escuro no programa é modal (aria-modal) ou está na lista de exceções', () => {
  const missing = [];
  for (const url of componentFiles()) {
    const src = readFileSync(url, 'utf8');
    const overlays = (src.match(/fixed inset-0[^"`]*bg-black\//g) ?? []).length;
    const modals = (src.match(/aria-modal="true"/g) ?? []).length;
    const name = url.pathname.split('/').pop();
    if (overlays > modals && !OVERLAY_EXCEPTIONS[name]) missing.push(name);
  }
  assert.deepEqual(missing, []);
});

// As janelas desta rodada: o que cada uma deixa passar (vazio: nada).
const DIALOGS = {
  'ProjectDialogs.tsx': '',
  'AudioDeviceDialog.tsx': '',
  'ShowManagerDialog.tsx': '',
  'BounceDialog.tsx': '',
  'AiStemSeparatorDialog.tsx': '',
  'ImportVSDialog.tsx': '',
  'MissingAudioDialog.tsx': '',
  'ProjectBackupsDialog.tsx': '',
  'network/LocalNetworkDialog.tsx': '',
  'network/NetworkModeButton.tsx': '',
  'prompter/PrompterDialog.tsx': 'transport.playPause',
};

/** Evento de mentira (como o de atalhos-teclado.test.mjs). */
function ev(key, opts = {}) {
  return {
    key, code: opts.code, metaKey: !!opts.meta, ctrlKey: false, altKey: false, shiftKey: false,
    repeat: false, defaultPrevented: false, target: null, prevented: false, stopped: false,
    preventDefault() { this.prevented = true; this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
  };
}

test('cada janela: marca modal no painel e só passa o que ela declara (Esc, Delete, Backspace, Espaço, 1)', () => {
  const b = defaultBindings();
  for (const [file, pass] of Object.entries(DIALOGS)) {
    const src = read(`components/${file}`);
    assert.match(src, /role="dialog"\s*aria-modal="true"/, `${file}: painel com role="dialog" aria-modal="true"`);
    const declared = /data-shortcuts-pass="([^"]*)"/.exec(src)?.[1] ?? '';
    assert.equal(declared, pass, `${file}: o que deixa passar`);
    // a janela aberta na tela, com a marca de verdade dela
    const modal = { getAttribute: (n) => (n === 'data-shortcuts-pass' ? declared || null : null) };
    const only = modalAllowedCommands({ querySelectorAll: (sel) => (sel === MODAL_WINDOW_SELECTOR ? [modal] : []) });
    assert.ok(only, `${file}: a trava vê a janela`);
    const ran = [];
    const handlers = (id) => [() => { ran.push(id); }];
    const press = (key, code) => {
      for (const phase of ['capture', 'bubble']) dispatchKey(ev(key, { code }), { platform: 'mac', bindings: b, handlers, phase, only });
    };
    press('Escape', 'Escape');
    press('Delete', 'Delete');
    press('Backspace', 'Backspace');
    press(' ', 'Space');
    press('1', 'Digit1');
    const allowed = new Set(pass.split(/\s+/).filter(Boolean));
    assert.deepEqual(ran.filter((id) => !allowed.has(id)), [], `${file}: nada roda por trás`);
    for (const id of allowed) assert.ok(COMMAND_BY_ID.has(id), `${file}: ${id} existe`);
    if (allowed.has('transport.playPause')) assert.deepEqual(ran, ['transport.playPause'], `${file}: o Espaço passa, o Esc não para a música`);
  }
});

test('Esc: cada janela fecha (ou desiste da pergunta) por conta própria, já que o atalho do programa não roda mais', () => {
  const esc = /key [!=]== 'Escape'/;
  for (const file of Object.keys(DIALOGS)) {
    if (file === 'MissingAudioDialog.tsx') continue; // nunca fechou no Esc: o X é "Cancelar abertura"
    assert.match(read(`components/${file}`), esc, `${file}: trata o Esc`);
  }
  // Gerenciador do show: primeiro desiste de tirar do ar, depois fecha
  assert.match(read('components/ShowManagerDialog.tsx'), /if \(confirmStop\) setConfirmStop\(false\);\s*else onClose\(\);/);
  // Exportar áudio: o Esc é o X (exportando, não fecha)
  const bounce = read('components/BounceDialog.tsx');
  assert.match(bounce, /closeRef\.current = handleClose;/);
  assert.match(bounce, /const handleClose = \(\) => \{ if \(busy\) return;/);
  // Backups: desiste da restauração pedida antes de fechar
  assert.match(read('components/ProjectBackupsDialog.tsx'), /if \(confirmId\) setConfirmId\(null\);\s*else onClose\(\);/);
  // Rede local: do assistente volta para a rede
  assert.match(read('components/network/LocalNetworkDialog.tsx'), /if \(view === 'assistant'\) setView\('main'\);\s*else onClose\(\);/);
  // a dica dos atalhos do Esc continua valendo
  assert.match(read('lib/shortcuts/registry.ts'), /Uma janela aberta fecha antes\./);
});

// ------------------------------------------------- 9. Modo Show com medley pausado

const medleySong = (over = {}) => ({
  id: 'md', name: 'Medley', bpm: 120, bpmDetected: true, bpmAdjust: 0, tuner: 0, duration: 200, musicKey: 'G',
  medley: [
    { id: 'p1', name: 'Um', start: 0, tuner: 0, bpmAdjust: 0 },
    { id: 'p2', name: 'Dois', start: 60, tuner: 2, bpmAdjust: 12 },
    { id: 'p3', name: 'Três', start: 120, tuner: 5, bpmAdjust: -20 },
  ],
  ...over,
});

/** O que o cartão Tocando mostra num ponto: nome da parte, próxima parte, tom e BPM. */
function card(s, at) {
  const sl = medley.currentAndNextSlice(s, at);
  const p = medley.paramsAt(s, at);
  const bpm = musicianApi.effectiveBpm(grid.bpmAt(s, at) || s.bpm, s.bpmDetected, p.bpmAdjust);
  return { part: sl.current?.name ?? null, next: sl.next?.name ?? null, key: musicKey.songKeyLabel({ musicKey: s.musicKey, tuner: p.tuner }), bpm: String(bpm) };
}

test('medley pausado na parte 3: nome, próxima parte, tom e BPM saem todos da parte 3', () => {
  const s = medleySong();
  const paused = { isPlaying: false, isPaused: true, currentTime: 130 };
  const at = medley.showPointOf(s, paused);
  assert.equal(at, 130);
  const c = card(s, at);
  assert.equal(c.part, 'Três');
  assert.equal(c.next, null);
  // tom e BPM da parte 3 (G +5 semitons = C; 120 - 20 = 100)
  assert.deepEqual({ key: c.key, bpm: c.bpm }, { key: 'C', bpm: '100' });
  // o 0 de antes misturava: nome da parte 1 com o tom da parte 3
  assert.equal(card(s, 0).part, 'Um');
  assert.notEqual(card(s, 0).key, c.key);
  // tocando: o cursor
  assert.equal(medley.showPointOf(s, { isPlaying: true, isPaused: false, currentTime: 70 }), 70);
  // sem cursor (parado, ou no 0): onde o Play entra, a primeira parte marcada
  const skipFirst = medleySong({ medley: medleySong().medley.map((p) => (p.id === 'p1' ? { ...p, enabled: false } : p)) });
  assert.equal(medley.showPointOf(skipFirst, { isPlaying: false, isPaused: false, currentTime: 0 }), 60);
  assert.equal(medley.showPointOf(skipFirst, { isPlaying: false, isPaused: true, currentTime: 0 }), 60);
  assert.equal(card(skipFirst, medley.showPointOf(skipFirst, { isPlaying: false, isPaused: false, currentTime: 0 })).part, 'Dois');
  // e bate com a lista da janela Criar Show (songListMeta, no ponto de entrada)
  const entry = card(skipFirst, 60);
  assert.deepEqual({ key: entry.key, bpm: entry.bpm }, songMeta.songListMeta(skipFirst, {}));
  // música comum: nada muda
  assert.equal(medley.showPointOf({ id: 'x', duration: 100 }, { isPlaying: false, isPaused: false, currentTime: 0 }), 0);
  assert.equal(medley.showPointOf(undefined, { isPlaying: false, isPaused: true, currentTime: 12 }), 12);
});

test('Modo Show: o nome da parte (selShowSlices) e o tom do cartão (useSongMeta) usam o mesmo ponto', () => {
  const panel = read('components/ShowModePanel.tsx');
  assert.match(panel, /const sl = currentAndNextSlice\(song, showPointOf\(song, t\)\);/);
  assert.match(panel, /t = st\.transport\.isPlaying && audioEngine\.isRunning\(\) \? audioEngine\.getCurrentTime\(\) : showPointOf\(song, st\.transport\);/);
  // o cartão Próxima segue no ponto de entrada (B4)
  assert.match(panel, /const nextMetaAt = current && slices\.next \? slices\.next\.start : entryPoint\(next\);/);
});
