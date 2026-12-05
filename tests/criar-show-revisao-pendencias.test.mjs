// Pendências da revisão da janela Criar Show:
// 1. a fala do Maestro na pré-escuta para em rampa curta, sem estalo; com o show entrando, a
//    rampa é a mínima e nada toca por cima dele;
// 2. o contexto velho da pré-escuta (placa ou bloco trocado) só fecha depois da rampa e do que
//    ainda está a caminho da caixa;
// 3. com uma janela modal aberta nenhum atalho do programa roda por trás (nem os da captura);
// 4. o cartão "Próxima" do Modo Show mostra o tom e o BPM do ponto de entrada (medley).
// (A prévia de 15 s da janela Criar Show saiu por decisão do dono: ver criar-show-sem-previa.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import {
  PREVIEW_CLOSE_MARGIN_MS, PREVIEW_CLOSE_MAX_TAIL_MS, PREVIEW_FADE_ON_AIR_S, PREVIEW_FADE_S, fadeOutAndStop,
  previewCloseDelayMs, previewFadeSeconds,
} from '../src/lib/previewFade.ts';
import { dispatchKey, modalAllowedCommands, MODAL_WINDOW_SELECTOR } from '../src/lib/shortcuts/dispatchCore.ts';
import { defaultBindings } from '../src/lib/shortcuts/registry.ts';

const srcUrl = (p) => new URL(`../src/${p}`, import.meta.url);
const read = (p) => readFileSync(srcUrl(p), 'utf8');

// ---------------------------------------------------------------- módulos para o node
// O maestroVoice.ts roda de verdade; o que ele importa vira falso (nomes lidos dos imports dele).
// A store, o motor e a placa de som falsos leem globalThis.__mv.
const stub = new Proxy(function () {}, {
  get: (_t, p) => (p === 'then' ? undefined : p === Symbol.toPrimitive ? () => '' : stub),
  apply: () => undefined,
  construct: () => ({}),
});
globalThis.__mvStub = stub;
globalThis.__mv = { state: { transport: { isPlaying: false } }, running: false };

const names = new Map();
for (const m of read('lib/maestroVoice.ts').matchAll(/^import\s+\{([^}]*)\}\s+from\s+'([^']+)';/gm)) {
  const set = names.get(m[2]) ?? new Set();
  for (const part of m[1].split(',')) {
    const s = part.trim();
    if (s && !s.startsWith('type ')) set.add(s.split(/\s+as\s+/)[0].trim());
  }
  names.set(m[2], set);
}
const custom = {
  '@/store': 'export const useStore = { getState: () => globalThis.__mv.state, subscribe: () => () => {}, setState: () => {} };',
  '@/lib/audioEngine': "export const audioEngine = { isRunning: () => globalThis.__mv.running, getOutputSinkId: () => globalThis.__mv.sink ?? '', currentSampleRate: () => 48000 };",
  '@/lib/engineLatency': "export const engineLatencyHint = () => 'interactive';",
  './supabaseClient': 'export const supabase = {};',
};
const stubs = {};
for (const [spec, set] of names) {
  if (spec === '@/lib/previewFade' || custom[spec]) continue;
  let body = [...set].map((n) => `export const ${n} = globalThis.__mvStub;`).join('\n');
  if (spec === '@/lib/timeStretch') body += '\nexport const bpmAdjustToAlpha = (b) => 120 / (120 + b);';
  stubs[spec] = body;
}
Object.assign(stubs, custom);
const real = {
  '@/lib/previewFade': srcUrl('lib/previewFade.ts').href,
  '@/lib/medley': srcUrl('lib/medley.ts').href,
  '@/lib/grid': srcUrl('lib/grid.ts').href,
  '@/lib/musicKey': srcUrl('lib/musicKey.ts').href,
  '@/lib/musicianApi': srcUrl('lib/musicianApi.ts').href,
  './musicianTypes': srcUrl('lib/musicianTypes.ts').href,
};
register('data:text/javascript,' + encodeURIComponent(`
const real = ${JSON.stringify(real)};
const stubs = ${JSON.stringify(stubs)};
export async function resolve(spec, ctx, next) {
  if (real[spec]) return { shortCircuit: true, url: real[spec] };
  if (stubs[spec] !== undefined) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  return next(spec, ctx);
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
    return {
      context: ctx, buffer: null, onended: null, started: false, stops: [], out: null,
      connect(n) { this.out = n; },
      start() { this.started = true; },
      stop(when) { if (!this.started) throw new Error('InvalidStateError'); this.stops.push(when); },
    };
  }
  createGain() { return { gain: new FakeParam(1), out: null, connect(n) { this.out = n; }, disconnect() { this.out = null; } }; }
  close() { this.state = 'closed'; this.closed++; return Promise.resolve(); }
  resume() { this.state = 'running'; return Promise.resolve(); }
}
globalThis.AudioContext = FakeAudioContext;

const voice = await import('../src/lib/maestroVoice.ts');
const meta = await import('../src/lib/songMeta.ts');
const medley = await import('../src/lib/medley.ts');
const grid = await import('../src/lib/grid.ts');
const musicKey = await import('../src/lib/musicKey.ts');
const musicianApi = await import('../src/lib/musicianApi.ts');
// depois do import: o maestroVoice não liga os avisos do programa do Mac no node
globalThis.window = { setTimeout, clearTimeout };

const buffer = { duration: 15, length: 15 * 48000, numberOfChannels: 2 };
const lastSource = () => {
  const ctx = contexts.at(-1);
  return ctx.lastSource;
};
// guarda a última fonte e o último ganho criados no contexto
for (const k of ['createBufferSource', 'createGain']) {
  const orig = FakeAudioContext.prototype[k];
  FakeAudioContext.prototype[k] = function (...a) {
    const node = orig.apply(this, a);
    if (k === 'createBufferSource') this.lastSource = node; else this.lastGain = node;
    return node;
  };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const offAir = () => { globalThis.__mv.state = { transport: { isPlaying: false } }; globalThis.__mv.running = false; };

// ------------------------------------------------------------------------------- 1. rampa

test('rampa: o ganho desce até zero em 15 ms e a fonte para no fim dela, não na hora', () => {
  const g = new FakeParam(1);
  const stops = [];
  const end = fadeOutAndStop(10, g, { stop: (w) => stops.push(w) }, PREVIEW_FADE_S);
  assert.ok(PREVIEW_FADE_S >= 0.01 && PREVIEW_FADE_S <= 0.02, 'rampa curta, de 10 a 20 ms');
  assert.equal(end, 10 + PREVIEW_FADE_S);
  assert.deepEqual(g.events, [['cancel', 10], ['set', 1, 10], ['ramp', 0, 10 + PREVIEW_FADE_S]]);
  assert.deepEqual(stops, [10 + PREVIEW_FADE_S]);
  // show no ar: rampa mínima, bem menor que o bloco de largada do motor (50 ms)
  assert.equal(previewFadeSeconds(true), PREVIEW_FADE_ON_AIR_S);
  assert.ok(PREVIEW_FADE_ON_AIR_S > 0 && PREVIEW_FADE_ON_AIR_S <= 0.005);
  assert.equal(previewFadeSeconds(false), PREVIEW_FADE_S);
  // fonte que ainda não começou não aceita stop: sem erro
  assert.doesNotThrow(() => fadeOutAndStop(10, new FakeParam(1), { stop() { throw new Error('InvalidStateError'); } }, PREVIEW_FADE_S));
  // sem ganho (nó antigo): para na hora, como antes
  const now = [];
  fadeOutAndStop(3, null, { stop: (w) => now.push(w) }, PREVIEW_FADE_S);
  assert.deepEqual(now, [undefined]);
});

test('prévia: ■ (stopPreview) desce em rampa; o som passa por um ganho próprio até a placa', () => {
  offAir();
  let ended = 0;
  voice.playPreview(buffer, () => { ended++; });
  const ctx = contexts.at(-1);
  const src = lastSource();
  const gain = ctx.lastGain;
  assert.equal(src.started, true);
  assert.equal(src.out, gain, 'fonte -> ganho');
  assert.equal(gain.out, ctx.destination, 'ganho -> placa');
  voice.stopPreview();
  assert.deepEqual(src.stops, [10 + PREVIEW_FADE_S], 'para no fim da rampa, não seco');
  assert.deepEqual(gain.gain.events.at(-1), ['ramp', 0, 10 + PREVIEW_FADE_S]);
  // o fim chega pela fonte (onended), como antes
  src.onended?.();
  assert.equal(ended, 1);
});

test('prévia: o show entrou (store ou motor no ar): rampa mínima, sem tocar por cima', () => {
  offAir();
  voice.playPreview(buffer);
  let src = lastSource();
  globalThis.__mv.running = true; // o motor largou antes de a store avisar
  voice.stopPreview();
  assert.deepEqual(src.stops, [10 + PREVIEW_FADE_ON_AIR_S]);

  offAir();
  voice.playPreview(buffer);
  src = lastSource();
  globalThis.__mv.state = { transport: { isPlaying: true } };
  voice.stopPreview();
  assert.deepEqual(src.stops, [10 + PREVIEW_FADE_ON_AIR_S]);

  // a opção "quick" era só da prévia de 15 s da janela Criar Show: saiu
  assert.doesNotMatch(read('lib/maestroVoice.ts'), /quick/);

  // com a música no ar a prévia nem começa (regra de antes)
  globalThis.__mv.state = { transport: { isPlaying: true } };
  let ended = 0;
  const before = contexts.at(-1).lastSource;
  voice.playPreview(buffer, () => { ended++; });
  assert.equal(ended, 1);
  assert.equal(contexts.at(-1).lastSource, before, 'nenhuma fonte nova');
  offAir();
});

test('fala do Maestro: a mesma pré-escuta, só a rampa muda (dono, troca de fala e fim seguem iguais)', () => {
  offAir();
  const owner = voice.claimPreview();
  assert.equal(voice.isPreviewCurrent(owner), true);
  voice.playPreview(buffer, undefined, owner);
  const first = lastSource();
  // outra fala com o mesmo dono: a anterior desce em rampa e a nova começa já
  voice.playPreview(buffer, undefined, owner);
  const second = lastSource();
  assert.deepEqual(first.stops, [10 + PREVIEW_FADE_S]);
  assert.equal(second.started, true);
  assert.deepEqual(second.stops, []);
  // dono vencido: não toca e avisa o fim na hora
  voice.stopPreview();
  let ended = 0;
  voice.playPreview(buffer, () => { ended++; }, owner);
  assert.equal(ended, 1);
  assert.match(read('lib/maestroVoice.ts'),/if \(owner !== undefined && owner !== previewOwner\) \{ onEnd\?\.\(\); return; \}/);
});

// ------------------------------------------------------- 2. contexto velho fecha depois da rampa

test('fechar a saída: espera a rampa mais o que ainda está a caminho da caixa (latência do contexto)', () => {
  const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg ?? ''} ${a} != ${b}`);
  near(previewCloseDelayMs(15, 0.01, 0.06), 15 + 70 + PREVIEW_CLOSE_MARGIN_MS);
  near(previewCloseDelayMs(-5, 0.01, 0.06), 70 + PREVIEW_CLOSE_MARGIN_MS, 'rampa acabada no relógio: o som dela ainda está saindo');
  assert.equal(previewCloseDelayMs(15), 15 + PREVIEW_CLOSE_MARGIN_MS, 'latência não informada conta zero');
  assert.equal(previewCloseDelayMs(Number.NaN, Number.NaN, -1), PREVIEW_CLOSE_MARGIN_MS);
  assert.equal(previewCloseDelayMs(0, 5, 5), PREVIEW_CLOSE_MAX_TAIL_MS + PREVIEW_CLOSE_MARGIN_MS, 'valor estranho da placa tem teto');
});

test('placa trocada com 70 ms de saída: o contexto velho só fecha depois da rampa chegar à caixa', async () => {
  offAir();
  voice.playPreview(buffer);
  const ctx = contexts.at(-1);
  ctx.baseLatency = 0.01;
  ctx.outputLatency = 0.06;
  const first = lastSource();
  globalThis.__mv.sink = 'placa-2';
  try {
    // a fala seguinte vai para a placa nova; a de antes desce em rampa no contexto velho
    voice.playPreview(buffer);
    assert.notEqual(contexts.at(-1), ctx);
    assert.deepEqual(first.stops, [10 + PREVIEW_FADE_S]);
    // fechar com 15 + 40 = 55 ms pegaria a caixa ainda tocando a fala em volume cheio
    await wait(PREVIEW_FADE_S * 1000 + PREVIEW_CLOSE_MARGIN_MS + 30);
    assert.equal(ctx.closed, 0, 'a rampa ainda não chegou à caixa: não fecha');
    await wait(400);
    assert.equal(ctx.closed, 1);
  } finally {
    voice.stopPreview();
    globalThis.__mv.sink = '';
  }
});

test('contexto velho suspenso: nada sai na caixa, fecha na hora', () => {
  offAir();
  globalThis.__mv.sink = 'placa-3';
  try {
    voice.playPreview(buffer);
    const sus = contexts.at(-1);
    voice.stopPreview();
    sus.state = 'suspended';
    globalThis.__mv.sink = '';
    voice.playPreview(buffer);
    assert.notEqual(contexts.at(-1), sus);
    assert.equal(sus.closed, 1);
  } finally {
    voice.stopPreview();
    globalThis.__mv.sink = '';
  }
});

test('pré-escuta: placa da música e nenhum contexto fechando seco', () => {
  // a saída da prévia não mudou de placa (espera decisão do dono)
  const mv = read('lib/maestroVoice.ts');
  assert.match(mv, /const sink = audioEngine\.getOutputSinkId\(\);/);
  // nenhum contexto da prévia fecha seco: todos esperam a rampa
  const preview = mv.slice(mv.indexOf('// Pré-escuta: toca a fala sem passar pelo mixer.'), mv.indexOf('// Prévia do texto escrito'));
  assert.doesNotMatch(preview, /previewCtx\.close\(\)/);
  assert.doesNotMatch(preview, /src\.stop\(\)/);
});

// --------------------------------------------------------------- 3. atalhos com janela aberta

const modal = (pass = null) => ({ getAttribute: (n) => (n === 'data-shortcuts-pass' ? pass : null) });
const docWith = (...modals) => ({ querySelectorAll: (sel) => (sel === MODAL_WINDOW_SELECTOR ? modals : []) });

test('janela modal: quais atalhos valem (nenhum, os que ela deixa, o que todas deixam)', () => {
  assert.equal(modalAllowedCommands(docWith()), null, 'sem janela: vale tudo');
  assert.equal(modalAllowedCommands(undefined), null, 'sem documento (node)');
  assert.deepEqual([...modalAllowedCommands(docWith(modal()))], []);
  assert.deepEqual([...modalAllowedCommands(docWith(modal('edit.undo edit.redo')))].sort(), ['edit.redo', 'edit.undo']);
  assert.deepEqual([...modalAllowedCommands(docWith(modal('edit.undo edit.redo'), modal('edit.undo')))], ['edit.undo']);
  assert.equal(modalAllowedCommands({ querySelectorAll() { throw new Error('x'); } }), null);
});

/** Evento de mentira (como o de atalhos-teclado.test.mjs). */
function ev(key, opts = {}) {
  return {
    key, code: opts.code, metaKey: !!opts.meta, ctrlKey: !!opts.ctrl, altKey: false, shiftKey: false,
    repeat: false, defaultPrevented: false, target: null, prevented: false, stopped: false,
    preventDefault() { this.prevented = true; this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
  };
}

test('dispatchKey com janela modal: só o que ela deixa; o Delete da captura não roda', () => {
  const b = defaultBindings();
  const calls = [];
  const handlers = {
    'maestro.deleteCue': [() => { calls.push('cue'); }],
    'edit.deleteClips': [() => { calls.push('clips'); }],
    'transport.stop': [() => { calls.push('stop'); }],
    'edit.undo': [() => { calls.push('undo'); }],
  };
  const env = (phase, only) => ({ platform: 'mac', bindings: b, phase, handlers: (id) => handlers[id] ?? [], only });
  const none = new Set();
  assert.equal(dispatchKey(ev('Delete', { code: 'Delete' }), env('capture', none)), null);
  assert.equal(dispatchKey(ev('Escape'), env('bubble', none)), null);
  const undoOnly = new Set(['edit.undo']);
  assert.equal(dispatchKey(ev('z', { code: 'KeyZ', meta: true }), env('bubble', undoOnly)), 'edit.undo');
  assert.equal(dispatchKey(ev('Delete', { code: 'Delete' }), env('capture', undoOnly)), null);
  assert.deepEqual(calls, ['undo']);
  // sem janela: como antes
  assert.equal(dispatchKey(ev('Delete', { code: 'Delete' }), env('capture', null)), 'maestro.deleteCue');
});

test('runtime: com janela modal aberta nenhum atalho roda por trás (teclado e menu); fechou, volta', async () => {
  const listeners = { capture: [], bubble: [] };
  let menu = null;
  Object.assign(globalThis.window, {
    addEventListener(type, fn, cap) { if (type === 'keydown') listeners[cap ? 'capture' : 'bubble'].push(fn); },
    removeEventListener(type, fn, cap) { const l = listeners[cap ? 'capture' : 'bubble']; const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); },
    vsDesktop: { onMenuCommand(cb) { menu = cb; return () => { menu = null; }; } },
  });
  let modals = [];
  globalThis.document = { querySelectorAll: (sel) => (sel === MODAL_WINDOW_SELECTOR ? modals : []) };
  const rt = await import('../src/lib/shortcuts/runtime.ts');
  const off = rt.installShortcuts();
  const calls = [];
  const offs = [
    rt.registerCommand('maestro.deleteCue', () => { calls.push('cue'); }),
    rt.registerCommand('edit.deleteClips', () => { calls.push('clips'); }),
    rt.registerCommand('transport.stop', () => { calls.push('stop'); }),
    rt.registerCommand('transport.playPause', () => { calls.push('play'); }),
    rt.registerCommand('edit.undo', () => { calls.push('undo'); }),
    rt.registerCommand('view.showMode', () => { calls.push('showMode'); }),
  ];
  const mod = rt.platform === 'mac' ? { meta: true } : { ctrl: true };
  const press = (key, opts = {}) => {
    const e = ev(key, opts);
    for (const l of [...listeners.capture]) l(e);
    if (!e.stopped) for (const l of [...listeners.bubble]) l(e);
    return e;
  };
  try {
    // janela modal aberta (Criar Show): Delete, Esc, Espaço e ⌘Z não mexem em nada por trás
    modals = [modal()];
    assert.equal(rt.modalWindowIsOpen(), true);
    const esc = press('Escape');
    press('Delete', { code: 'Delete' });
    press(' ', { code: 'Space' });
    press('z', { code: 'KeyZ', ...mod });
    assert.deepEqual(calls, []);
    assert.equal(esc.prevented, false, 'o Esc fica livre para a janela fechar');
    // ⌘M pelo menu do sistema também não troca o Modo Show por trás
    menu?.('view.showMode');
    assert.deepEqual(calls, []);

    // janela que deixa o Desfazer (Volume): só ele passa
    modals = [modal('edit.undo edit.redo')];
    press('z', { code: 'KeyZ', ...mod });
    press('Delete', { code: 'Delete' });
    assert.deepEqual(calls, ['undo']);

    // fechou: tudo volta como antes (o Delete da fala vem antes, na captura)
    modals = [];
    calls.length = 0;
    assert.equal(rt.modalWindowIsOpen(), false);
    press('Delete', { code: 'Delete' });
    press('Escape');
    assert.deepEqual(calls, ['cue', 'stop']);
    await wait(350); // trava do caminho duplo do menu
    menu?.('view.showMode');
    assert.deepEqual(calls, ['cue', 'stop', 'showMode']);
  } finally {
    offs.forEach((f) => f());
    off();
    delete globalThis.document;
  }
});

test('runtime e App: a trava fica no tratador único e no ⌘M do menu; a dica "Uma janela aberta fecha antes" segue', () => {
  const rt = read('lib/shortcuts/runtime.ts');
  assert.match(rt, /if \(recording \|\| dialogOpen\) return;\s*\/\/[^\n]*\n\s*const only = modalShortcutsAllowed\(\);\s*if \(only && only\.size === 0\) return;/);
  assert.match(rt, /const allowed = modalShortcutsAllowed\(\);\s*if \(allowed && !allowed\.has\(id\)\) return;/);
  const app = read('App.tsx');
  assert.match(app, /function toggleShowMode\(\) \{[\s\S]*?if \(modalWindowIsOpen\(\)\) return;/);
  // a janela de Volume deixava o Desfazer/Refazer passar de propósito: continua
  assert.match(read('components/VolumeControlDialog.tsx'), /aria-modal="true"[^>]*data-shortcuts-pass="edit\.undo edit\.redo"/);
  // a Criar Show é modal (a trava vale para ela)
  assert.match(read('components/ShowEditorDialog.tsx'), /role="dialog"\s*aria-modal="true"/);
  const reg = read('lib/shortcuts/registry.ts');
  assert.match(reg, /Uma janela aberta fecha antes\./);
});

// ------------------------------------------------------------- 4. cartão "Próxima" no medley

const song = (over = {}) => ({
  id: 's1', name: 'Medley', bpm: 120, bpmDetected: true, bpmAdjust: 0, tuner: 0, duration: 200, musicKey: 'G', ...over,
});

/** O que o cartão do Modo Show mostra num ponto da música (useSongMeta, sem React). */
function cardMeta(s, at) {
  const p = medley.paramsAt(s, at);
  const bpm = musicianApi.effectiveBpm(grid.bpmAt(s, at) || s.bpm, s.bpmDetected, p.bpmAdjust);
  return { key: musicKey.songKeyLabel({ musicKey: s.musicKey, tuner: p.tuner }), bpm: bpm ? String(bpm) : '' };
}

test('cartão Próxima: medley mostra o tom e o BPM da primeira parte marcada, igual à janela Criar Show', () => {
  const next = song({
    medley: [
      { id: 'p1', name: 'Um', start: 0, enabled: false, tuner: 5, bpmAdjust: -20 },
      { id: 'p2', name: 'Dois', start: 60, tuner: 2, bpmAdjust: 12 },
    ],
  });
  assert.equal(medley.entryPoint(next), 60);
  const atEntry = cardMeta(next, medley.entryPoint(next));
  assert.deepEqual(atEntry, meta.songListMeta(next, {}));
  assert.deepEqual(atEntry, { key: 'A', bpm: '132' });
  // o 0 de antes mostrava a parte pulada
  assert.notDeepEqual(cardMeta(next, 0), atEntry);
  // música comum: o ponto de entrada é o começo (nada muda)
  assert.equal(medley.entryPoint(song()), 0);
  assert.equal(medley.entryPoint(undefined), 0);
  const panel = read('components/ShowModePanel.tsx');
  assert.match(panel, /const nextMetaAt = current && slices\.next \? slices\.next\.start : entryPoint\(next\);/);
});
