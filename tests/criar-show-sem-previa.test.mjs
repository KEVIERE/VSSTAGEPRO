// Janela Criar Show sem a prévia de 15 s (decisão do dono, 05/12: "pode tirar, vai pesar mais").
// 1. a janela não tem mais o botão de prévia nem a barra dela, e nada da prévia é importado;
// 2. src/lib/songPreview.ts não existe e ninguém importa;
// 3. arrastar na sequência da direita (para cima e para baixo), Subir/Descer e a busca seguem;
// 4. a fala do Maestro tocando na pré-escuta para (rampa mínima) quando o show entra no ar,
//    por qualquer caminho que ligue transport.isPlaying (Play, pad, controle remoto).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { PREVIEW_FADE_ON_AIR_S, PREVIEW_FADE_S } from '../src/lib/previewFade.ts';
import { dragOver, dropSpotAt, finishDrop, rowDragView, stepMove } from '../src/lib/sequenceDrag.ts';

const srcUrl = (p) => new URL(`../src/${p}`, import.meta.url);
const read = (p) => readFileSync(srcUrl(p), 'utf8');
const seq = (n) => Array.from({ length: n }, (_, i) => `m${i + 1}`);
const dialogSrc = read('components/ShowEditorDialog.tsx');
const voiceSrc = read('lib/maestroVoice.ts');

// ------------------------------------------------------------------ módulos para o node
// A janela (TSX pelo esbuild do projeto) e o maestroVoice.ts rodam de verdade. A store é uma de
// mentira com subscribe e setState de verdade (lê globalThis.__mv); o resto do que o maestroVoice
// importa vira falso, com os nomes lidos dos imports dele.
const stub = new Proxy(function () {}, {
  get: (_t, p) => (p === 'then' ? undefined : p === Symbol.toPrimitive ? () => '' : stub),
  apply: () => undefined,
  construct: () => ({}),
});
globalThis.__spStub = stub;
globalThis.__mv = { state: { transport: { isPlaying: false, isPaused: false } }, running: false };

const importNames = (src) => {
  const out = new Map();
  for (const m of src.matchAll(/^import\s+\{([^}]*)\}\s+from\s+'([^']+)';/gm)) {
    const set = out.get(m[2]) ?? new Set();
    for (const part of m[1].split(',')) {
      const s = part.trim();
      if (s && !s.startsWith('type ')) set.add(s.split(/\s+as\s+/)[0].trim());
    }
    out.set(m[2], set);
  }
  return out;
};
const custom = {
  '@/store': `
    const listeners = new Set();
    const api = {
      getState: () => globalThis.__mv.state,
      setState: (patch) => {
        const prev = globalThis.__mv.state;
        const next = { ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) };
        globalThis.__mv.state = next;
        listeners.forEach((l) => l(next, prev));
      },
      subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    };
    globalThis.__mvListeners = listeners;
    export const useStore = Object.assign((sel) => sel(api.getState()), api);
  `,
  '@/lib/audioEngine': "export const audioEngine = { isRunning: () => globalThis.__mv.running, getOutputSinkId: () => '', currentSampleRate: () => 48000 };",
  '@/lib/engineLatency': "export const engineLatencyHint = () => 'interactive';",
  '@/lib/shows': 'export const projectPlaylist = () => []; export const syncedShows = () => [];',
  './supabaseClient': 'export const supabase = {};',
};
const KEEP_REAL = new Set(['@/lib/previewFade', '@/lib/medley']);
const stubs = {};
for (const [spec, set] of importNames(voiceSrc)) {
  if (KEEP_REAL.has(spec) || custom[spec]) continue;
  let body = [...set].map((n) => `export const ${n} = globalThis.__spStub;`).join('\n');
  if (spec === '@/lib/timeStretch') body = body.replace('export const bpmAdjustToAlpha = globalThis.__spStub;', '');
  stubs[spec] = body;
}
// a medley real (a janela e o songMeta usam) pede o bpmAdjustToAlpha
stubs['@/lib/timeStretch'] = `${stubs['@/lib/timeStretch'] ?? ''}\nexport const bpmAdjustToAlpha = (b) => 120 / (120 + b);`;
Object.assign(stubs, custom);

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

// Placa de som de mentira: guarda as rampas, as paradas e os fechamentos.
class FakeParam {
  constructor(v) { this.value = v; this.events = []; }
  cancelScheduledValues(t) { this.events.push(['cancel', t]); }
  setValueAtTime(v, t) { this.events.push(['set', v, t]); }
  linearRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); }
}
const contexts = [];
class FakeAudioContext {
  constructor() { this.state = 'running'; this.currentTime = 10; this.closed = 0; this.destination = { name: 'placa' }; contexts.push(this); }
  createBufferSource() {
    const ctx = this;
    const node = {
      context: ctx, buffer: null, onended: null, started: false, stops: [], out: null,
      connect(n) { this.out = n; },
      start() { this.started = true; },
      stop(when) { if (!this.started) throw new Error('InvalidStateError'); this.stops.push(when); },
    };
    ctx.lastSource = node;
    return node;
  }
  createGain() {
    const node = { gain: new FakeParam(1), out: null, connect(n) { this.out = n; }, disconnect() { this.out = null; } };
    this.lastGain = node;
    return node;
  }
  close() { this.state = 'closed'; this.closed++; return Promise.resolve(); }
  resume() { this.state = 'running'; return Promise.resolve(); }
}
globalThis.AudioContext = FakeAudioContext;

const voice = await import('../src/lib/maestroVoice.ts');
const { useStore } = await import('@/store');
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const dialog = await import('../src/components/ShowEditorDialog.tsx');
const songMeta = await import('../src/lib/songMeta.ts');
// depois do import: o maestroVoice não liga os avisos do programa do Mac no node
globalThis.window = { setTimeout, clearTimeout };

const buffer = { duration: 4, length: 4 * 48000, numberOfChannels: 1 };
const listeners = () => globalThis.__mvListeners.size;
const offAir = () => {
  globalThis.__mv.state = { transport: { isPlaying: false, isPaused: false } };
  globalThis.__mv.running = false;
};
const showStarts = () => useStore.setState((s) => ({ transport: { ...s.transport, isPlaying: true, isPaused: false } }));

// ------------------------------------------------------------- 1 e 2. a prévia saiu inteira

/** Arquivos de código de uma pasta (com as subpastas). */
function codeFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) out.push(...codeFiles(new URL(`${name}/`, dir)));
    else if (/\.(tsx?|m?js)$/.test(name)) out.push(url);
  }
  return out;
}

test('songPreview.ts não existe e nenhum arquivo do programa ou dos testes importa ele', () => {
  assert.equal(existsSync(srcUrl('lib/songPreview.ts')), false);
  const importers = [];
  const self = new URL(import.meta.url).pathname;
  for (const url of [...codeFiles(srcUrl('')), ...codeFiles(new URL('./', import.meta.url))]) {
    if (url.pathname === self) continue;
    if (/from\s+['"][^'"]*songPreview(\.ts)?['"]|import\(\s*['"][^'"]*songPreview/.test(readFileSync(url, 'utf8'))) importers.push(url.pathname.split('/').slice(-2).join('/'));
  }
  assert.deepEqual(importers, []);
});

test('janela: sem botão de prévia, sem barra dela e sem o que ela importava', () => {
  for (const gone of ['PreviewButton', 'PreviewBar', 'Ouvir 15 segundos', 'Parar a prévia', 'togglePreview', 'previewBlockReason', 'pvPhase', 'blockNow', 'ownerRef']) {
    assert.ok(!dialogSrc.includes(gone), `ainda tem ${gone}`);
  }
  // nada da pré-escuta, do motor ou dos pads: a janela não ouve mais o transporte nem os pads
  for (const spec of ['@/lib/songPreview', '@/lib/maestroVoice', '@/lib/audioEngine', '@/lib/samplePads', '@/lib/friendlyError']) {
    assert.ok(!dialogSrc.includes(`'${spec}'`), `ainda importa ${spec}`);
  }
  assert.doesNotMatch(dialogSrc, /transport\.isPlaying|useSyncExternalStore|subscribePads/);
  // a pré-escuta perdeu o que era só da janela
  assert.doesNotMatch(voiceSrc, /export function releasePreview/);
  assert.doesNotMatch(voiceSrc, /quick/);
  // a rampa também não tem mais a opção "pedida" (era da prévia de 15 s)
  assert.doesNotMatch(read('lib/previewFade.ts'), /quick|ou pedida/);
});

const noop = () => {};
const actions = { toggle: noop, move: noop, removeAt: noop };
const dnd = { start: noop, end: noop };
const meta = { key: 'G', bpm: '120' };
const buttons = (html) => (html.match(/<button/g) ?? []).length;

test('linhas de verdade: esquerda só escolhe a música; direita só tem Subir, Descer e Tirar', () => {
  const lib = renderToStaticMarkup(createElement(dialog.LibraryRow, {
    id: 's1', name: 'Asa Branca', pos: 2, part: null, meta, seconds: 200, actions,
  }));
  assert.equal(buttons(lib), 1, 'um botão: pôr ou tirar da sequência');
  assert.match(lib, />03</);
  assert.match(lib, />G</);
  assert.match(lib, />120</);
  assert.doesNotMatch(lib, /prévia|Ouvir|Preparando/i);

  const row = renderToStaticMarkup(createElement(dialog.SequenceRow, {
    index: 0, name: 'Asa Branca', meta, seconds: 200, last: false, held: false, mark: null, dragging: false, fresh: false, actions, dnd,
  }));
  assert.equal(buttons(row), 3);
  assert.match(row, /aria-label="Subir \(/);
  assert.match(row, /aria-label="Descer \(/);
  assert.match(row, /aria-label="Tirar do show"/);
  assert.match(row, /draggable="true"/);
  assert.match(row, /title="Arraste para mudar a ordem \(/);
  assert.doesNotMatch(row, /prévia|Ouvir|Preparando/i);
});

test('cabeçalhos alinhados sem a coluna do botão de prévia', () => {
  // esquerda: círculo, música e Tom/BPM/Duração, com o mesmo recuo das linhas (pl-2 pr-2)
  assert.match(dialogSrc, /\$\{COLUMN_HEAD\} px-2 pb-1`\}>\s*<span className="w-5 shrink-0" \/>\s*<span className="flex-1[^"]*">Música<\/span>\s*<MetaHeader \/>\s*<\/div>/);
  assert.match(dialogSrc, /className="flex-1 min-w-0 flex items-center gap-2\.5 pl-2 pr-2 py-1\.5 text-left"/);
  // direita: alça, número, música, Tom/BPM/Duração e os botões (w-16)
  assert.match(dialogSrc, /<MetaHeader \/>\s*<span className="w-16 shrink-0" \/>\s*<\/div>/);
});

// -------------------------------------------------------- 3. arrastar e busca continuam

test('arrastar na sequência da direita: a 10 sobe para a 1, a 1 desce para o fim; Subir/Descer', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ top: i * 32, bottom: (i + 1) * 32 }));
  // pega a 10 e solta na metade de cima da 1
  const up = dragOver({ from: 9, over: null }, dropSpotAt(rows, 5));
  assert.deepEqual(finishDrop(seq(12), up), ['m10', ...seq(12).filter((x) => x !== 'm10')]);
  // pega a 1 e solta depois da última
  const down = dragOver({ from: 0, over: null }, dropSpotAt(rows, 12 * 32 - 3));
  assert.deepEqual(finishDrop(seq(12), down), [...seq(12).slice(1), 'm1']);
  // linha na mão marcada; a marca âmbar fica antes da 1
  assert.equal(rowDragView(up, 9).held, true);
  assert.equal(rowDragView(up, 0).mark, 'before');
  assert.deepEqual(stepMove(seq(3), 2, -1), ['m1', 'm3', 'm2']);
  // a lista da direita continua recebendo o arraste e o soltar aplica a função pura
  assert.match(dialogSrc, /onDragOver=\{dnd\.over\}\s*onDragLeave=\{dnd\.leave\}\s*onDrop=\{dnd\.drop\}/);
  assert.match(dialogSrc, /setSequence\(\(seq\) => finishDrop\(seq, final\)\)/);
  assert.match(dialogSrc, /onClickCapture=\{swallowGhostClick\}/);
  // a dica do cabeçalho ensina o arraste à direita
  assert.match(dialogSrc, /À direita, arraste para cima ou para baixo para mudar a ordem\./);
});

test('busca: campo "Pesquisar música", sem acento, Enter põe a única música encontrada', () => {
  assert.match(dialogSrc, /placeholder="Pesquisar música"/);
  assert.match(dialogSrc, /const results = useMemo\(\(\) => filterSongs\(library, query\), \[library, query\]\);/);
  const lib = [{ id: 'a', name: 'São João' }, { id: 'b', name: 'Asa Branca' }];
  const found = songMeta.filterSongs(lib, 'sao joao');
  assert.deepEqual(found.map((s) => s.id), ['a']);
  assert.deepEqual(songMeta.searchEnter('sao joao', found, []), { id: 'a', added: true });
  // a janela segue modal: os atalhos do programa não rodam por trás
  assert.match(dialogSrc, /role="dialog"\s*aria-modal="true"/);
});

// ------------------------------------------- 4. a fala do Maestro para quando o show entra

test('fala do Maestro tocando: o show entrou (isPlaying virou true), ela para com a rampa mínima', () => {
  offAir();
  let ended = 0;
  let told = 0;
  const off = voice.subscribePreview(() => { told++; });
  try {
    assert.equal(listeners(), 0, 'sem fala tocando, ninguém ouve a store');
    voice.playPreview(buffer, () => { ended++; });
    const ctx = contexts.at(-1);
    const src = ctx.lastSource;
    const gain = ctx.lastGain;
    assert.equal(src.started, true);
    assert.equal(listeners(), 1, 'um vigia só enquanto a fala toca');
    told = 0;
    showStarts();
    assert.deepEqual(src.stops, [10 + PREVIEW_FADE_ON_AIR_S], 'para no fim da rampa mínima, não por cima do show');
    assert.deepEqual(gain.gain.events.at(-1), ['ramp', 0, 10 + PREVIEW_FADE_ON_AIR_S]);
    assert.equal(told, 1, 'quem mostra o ▶/■ fica sabendo');
    assert.equal(listeners(), 0, 'o vigia sai junto');
    // o fim chega pela fonte, como no ■
    src.onended?.();
    assert.equal(ended, 1);
  } finally {
    off();
    offAir();
  }
});

test('fala com dono (seletor de voz, Narração): o show entrar invalida o dono e não deixa vigia', () => {
  offAir();
  const owner = voice.claimPreview();
  voice.playPreview(buffer, undefined, owner);
  const src = contexts.at(-1).lastSource;
  // retomar depois de pausar também é o show entrando
  useStore.setState({ transport: { isPlaying: false, isPaused: true } });
  assert.deepEqual(src.stops, [], 'pausar não é entrar no ar');
  showStarts();
  assert.deepEqual(src.stops, [10 + PREVIEW_FADE_ON_AIR_S]);
  assert.equal(voice.isPreviewCurrent(owner), false);
  assert.equal(listeners(), 0);
  // com a música no ar a fala nem começa (regra de antes): nada novo toca nem vigia
  let ended = 0;
  voice.playPreview(buffer, () => { ended++; });
  assert.equal(ended, 1);
  assert.equal(listeners(), 0);
  offAir();
});

test('outra mudança na store não para a fala; ■ e fim natural tiram o vigia', () => {
  offAir();
  voice.playPreview(buffer);
  let src = contexts.at(-1).lastSource;
  useStore.setState({ songs: [] });
  useStore.setState((s) => ({ transport: { ...s.transport } }));
  assert.deepEqual(src.stops, [], 'show parado: a fala continua');
  assert.equal(listeners(), 1);
  // ■ (rampa normal, show parado)
  voice.stopPreview();
  assert.deepEqual(src.stops, [10 + PREVIEW_FADE_S]);
  assert.equal(listeners(), 0);
  // a fala acabou sozinha
  voice.playPreview(buffer);
  src = contexts.at(-1).lastSource;
  assert.equal(listeners(), 1);
  src.onended?.();
  assert.equal(listeners(), 0);
  // depois do fim, o show entrar não mexe em nada
  showStarts();
  assert.deepEqual(src.stops, []);
  offAir();
});

test('fala trocada por outra: um vigia só, e ele segue a fala nova', () => {
  offAir();
  voice.playPreview(buffer);
  const first = contexts.at(-1).lastSource;
  voice.playPreview(buffer);
  const second = contexts.at(-1).lastSource;
  assert.notEqual(first, second);
  assert.equal(listeners(), 1);
  // o fim atrasado da primeira (onended depois da rampa) não tira o vigia da segunda
  first.onended?.();
  assert.equal(listeners(), 1);
  showStarts();
  assert.deepEqual(second.stops, [10 + PREVIEW_FADE_ON_AIR_S]);
  assert.equal(listeners(), 0);
  offAir();
});

test('contexto suspenso: o show entra antes da fala começar, ela não toca e o fim chega uma vez', async () => {
  offAir();
  // o contexto da pré-escuta fecha; o próximo nasce suspenso e só volta quando o teste mandar
  contexts.at(-1).state = 'closed';
  const Original = globalThis.AudioContext;
  let wake = null;
  globalThis.AudioContext = class extends FakeAudioContext {
    constructor() { super(); this.state = 'suspended'; }
    resume() { return new Promise((r) => { wake = () => { this.state = 'running'; r(); }; }); }
  };
  let ended = 0;
  try {
    voice.playPreview(buffer, () => { ended++; });
    const ctx = contexts.at(-1);
    const src = ctx.lastSource;
    assert.equal(ctx.state, 'suspended');
    assert.equal(src.started, false, 'esperando o contexto voltar');
    assert.equal(listeners(), 1);
    showStarts();
    assert.equal(listeners(), 0, 'o vigia sai junto');
    assert.equal(ended, 0, 'o contexto ainda não voltou');
    wake();
    await new Promise((r) => setImmediate(r));
    assert.equal(src.started, false, 'parada antes de começar: não toca por cima do show');
    assert.equal(ended, 1, 'o fim chega e quem mostra o ■ apaga');
    await new Promise((r) => setImmediate(r));
    assert.equal(ended, 1, 'uma vez só');
  } finally {
    globalThis.AudioContext = Original;
    offAir();
  }
});
