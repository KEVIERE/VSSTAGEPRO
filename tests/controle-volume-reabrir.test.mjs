// Controle de volume, pedidos do dono de 05/12, com o núcleo de verdade (applyVolumeTarget, as ações
// do store lidas de src/store.ts, a fila da análise e o salvar e abrir do app do Mac):
// 1. reabrir e mudar o alvo (ex.: -25 para -20) acende o Aplicar na hora, sem medir de novo, só com
//    ganho e com limitador, também depois de salvar e de abrir o projeto; música sem medida nenhuma
//    ainda trava;
// 2. o que a janela espera passa na frente do trabalho invisível no portão, e o aviso de espera só
//    sai em espera real e longa, sem piscar;
// 3. o Aplicar que deu certo fecha a janela (o resumo vai para o aviso do canto); com falha, não;
// 4. Selecionar todas e Desmarcar todas, travadas durante o Aplicar; nenhuma marcada trava o Aplicar.
// E o índice do .vss com a identidade de cada áudio abre nas versões antigas, e o antigo nas novas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire, register, stripTypeScriptTypes } from 'node:module';
import { createStore } from 'zustand/vanilla';
import { temporal } from 'zundo';

const require = createRequire(import.meta.url);
const pf = require('../desktop/projectFiles.js');
const SRC = new URL('../src/', import.meta.url).href;
const STUBS = {
  '@/store': 'export const useStore = globalThis.__store;',
  '@/lib/audioEngine': 'export const audioEngine = { isRunning: () => false, isSettling: () => false, invalidatePrepared: () => {} };',
  '@/lib/audioDecoder': 'export const deviceSampleRate = () => 48000;',
  '@/lib/audioLibrary': [
    'const sources = new Map(); const cleared = [];',
    'export const getClipSource = (id) => sources.get(id) ?? null;',
    'export const registerClipSource = (id, songId, blob) => { sources.set(id, blob); };',
    'export const dropClipBuffer = () => {};',
    'export const getClipAudio = () => null;',
    'export const putClipAudio = () => {};',
    'export const ensureSongLoaded = async () => {};',
    'export const onAudioLibraryCleared = (fn) => { cleared.push(fn); };',
    'export const clearAudioLibrary = () => { sources.clear(); cleared.forEach((f) => f()); };',
  ].join('\n'),
  '@/lib/readyStore': 'export const setSourceTagResolver = () => {}; export const tagSource = () => {};',
  // o núcleo do Aplicar ganha a vez na hora; o portão de verdade é testado à parte (createBackgroundGate)
  '@/lib/backgroundGate': 'export const acquireBackgroundTurn = async () => ({ release() {}, shouldStop: () => false, stale: () => false, expired: () => false }); export const backgroundWaitReason = () => null;',
  '@/lib/yieldToUi': 'export const yieldToUi = () => Promise.resolve(); export const setPlayingCheck = () => {};',
  '@/lib/trackLevelAnalyzer': 'export const makeReader = (...a) => globalThis.__makeReader(...a);',
  '@/lib/bounceEngine': 'export const detectSongKey = (...a) => globalThis.__detect(...a);',
};
register('data:text/javascript,' + encodeURIComponent(`
const SRC = ${JSON.stringify(SRC)};
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(spec, ctx, next) {
  if (Object.prototype.hasOwnProperty.call(STUBS, spec)) return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[spec]), shortCircuit: true };
  if (spec.startsWith('@/')) return { url: SRC + spec.slice(2) + '.ts', shortCircuit: true };
  return next(spec, ctx);
}`));

// o vigia de tom agenda pelo window.setTimeout: aqui, sem os 1,5 s de espera
globalThis.window = { setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 20)), clearTimeout: (t) => clearTimeout(t) };

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 3000) {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) return false;
    await sleep(5);
  }
  return true;
}
/** Diz se a promessa resolveu dentro de `ms`. */
async function settledWithin(p, ms) {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  await sleep(ms);
  return done;
}

const SR = 48000;
const SEC = 8;
const UNIT = 'track-violoes';
const db = (v) => Math.pow(10, v / 20);

// ---------------------------------------------------------------- áudio em WAV

function wav(chs) {
  const n = chs[0].length;
  const k = chs.length;
  const buf = new ArrayBuffer(44 + n * k * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * k * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, k, true); v.setUint32(24, SR, true);
  v.setUint32(28, SR * k * 2, true); v.setUint16(32, k * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * k * 2, true);
  let p = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < k; c++) { v.setInt16(p, chs[c][i], true); p += 2; }
  return new Blob([buf], { type: 'audio/wav' });
}
const decoded = new WeakMap();
async function pcmOf(blob) {
  assert.ok(blob, 'clipe sem áudio');
  if (decoded.has(blob)) return decoded.get(blob);
  const u8 = new Uint8Array(await blob.arrayBuffer());
  const v = new DataView(u8.buffer);
  let p = 12; let k = 2; let bits = 16; let at = -1; let size = 0;
  while (p + 8 <= u8.length) {
    const id = String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);
    const len = v.getUint32(p + 4, true);
    if (id === 'fmt ') { k = v.getUint16(p + 10, true); bits = v.getUint16(p + 22, true); }
    if (id === 'data') { at = p + 8; size = len; break; }
    p += 8 + len + (len & 1);
  }
  const bytes = bits / 8;
  const n = Math.floor(size / (bytes * k));
  const out = Array.from({ length: k }, () => (bits === 16 ? new Int16Array(n) : new Float32Array(n)));
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < k; c++) {
      const q = at + (i * k + c) * bytes;
      if (bits === 16) out[c][i] = v.getInt16(q, true);
      else {
        let s = u8[q] | (u8[q + 1] << 8) | (u8[q + 2] << 16);
        if (s & 0x800000) s -= 0x1000000;
        out[c][i] = s / 8388608;
      }
    }
  }
  decoded.set(blob, out);
  return out;
}
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
}
function noise(n, seed) {
  const r = rng(seed);
  const out = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) { lp = 0.7 * lp + 0.3 * r(); out[i] = r() * 0.6 + lp * 1.6; }
  return out;
}
const int16 = (x) => Int16Array.from(x, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767))));

// ---------------------------------------------------------------- store com as ações de verdade

const vm = await import('../src/lib/volumeMatch.ts');
const storeSrc = read('src/store.ts');
function closeOf(src, openAt) {
  const open = src[openAt];
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  let quote = null;
  for (let i = openAt; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); continue; }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close && --depth === 0) return i;
  }
  throw new Error('sem fechamento');
}
function extractAction(src, name) {
  const start = src.indexOf(`      ${name}: (`);
  assert.ok(start >= 0, `achei ${name}`);
  const setAt = src.indexOf('set(', start);
  return src.slice(start, closeOf(src, setAt + 3) + 1).trim();
}
const ACTIONS = ['commitVolumeTarget', 'clearVolumeMatch', 'setTrackLoudness', 'setTrackLevelOriginal'];

const tracks = [
  { id: UNIT, name: 'Violões', volume: 0.8, pan: 0, children: ['violao-1', 'violao-2'], outputChannel: 0 },
  { id: 'violao-1', name: 'Violão 1', parentId: UNIT, volume: 0.8, pan: 0 },
  { id: 'violao-2', name: 'Violão 2', parentId: UNIT, volume: 0.7, pan: 0.2 },
  { id: 'teclado', name: 'Teclado', volume: 0.8, pan: 0 },
];
// corpo (LUFS da pasta, estéreo) e pico do trecho alto: -25 é só ganho; -20 põe o limitador na s1
const SONGS = [
  { id: 's1', name: 'Desce', body: -20, peak: -8, at: 4 },
  { id: 's2', name: 'Sobe sem limitador', body: -29, peak: -14, at: 2 },
  { id: 's3', name: 'Sobe com limitador', body: -27, peak: -1.5, at: 5 },
  { id: 's4', name: 'Quase no alvo', body: -24.5, peak: -10, at: 3 },
];
const clipsOf = (s) => [
  { id: `a-${s.id}`, trackId: 'violao-1', songId: s.id, startTime: 0, duration: SEC, gain: 1, name: `V1 ${s.name}`, fileName: `${s.id}-1.wav`, waveformPeaks: [0.5] },
  { id: `b-${s.id}`, trackId: 'violao-2', songId: s.id, startTime: 0.5, duration: SEC - 0.5, gain: 0.8, name: `V2 ${s.name}`, fileName: `${s.id}-2.wav`, waveformPeaks: [0.5] },
];

const store = createStore(temporal((set, get) => {
  const body = stripTypeScriptTypes(`({\n${ACTIONS.map((n) => extractAction(storeSrc, n)).join(',\n')}\n})`);
  const build = new Function('set', 'get', 'applyVolumeTargetChanges', 'clearVolumeUnitsInClips', `return ${body};`);
  return {
    tracks, songs: SONGS.map((s) => ({ id: s.id, name: s.name, duration: SEC })), clips: SONGS.flatMap(clipsOf),
    playlist: SONGS.map((s, i) => ({ songId: s.id, order: i, name: s.name })),
    trackLoudness: {}, trackLevelTargets: {}, trackLevelOriginals: {}, lrMasterActive: false,
    transport: { isPlaying: false, currentSongId: null, nextSongId: null }, selectedSongId: null, importProgress: null,
    songKeys: {},
    setSongDetectedKey: (id, v) => set((s) => ({ songKeys: { ...s.songKeys, [id]: v } })),
    setImportProgress: (p) => set({ importProgress: p }),
    ...build(set, get, vm.applyVolumeTargetChanges, vm.clearVolumeUnitsInClips),
  };
}, { partialize: (s) => ({ clips: s.clips }), equality: (a, b) => a.clips === b.clips }));
globalThis.__store = store;

const lib = await import('@/lib/audioLibrary');
globalThis.__makeReader = (_songId, _rate, opts = {}) => {
  const srcOf = (id) => (opts.sourceOf ?? lib.getClipSource)(id);
  return {
    read: async (q) => (await pcmOf(srcOf(q.clipId))).map((ch) => ch.slice(q.srcFrame, q.srcFrame + q.frames)),
    layout: async (id) => {
      const b = srcOf(id);
      if (!b) return null;
      const chs = await pcmOf(b);
      return { frames: chs[0].length, channels: chs.length };
    },
    release() {},
  };
};

const core = await import('../src/lib/trackLevelCore.ts');
const cache = await import('../src/lib/trackLevelCache.ts');
const runLib = await import('../src/lib/trackLevelRun.ts');
const tl = await import('../src/lib/trackLevel.ts');
const lc = await import('../src/lib/volumeLimiterCore.ts');
const sug = await import('../src/lib/trackLevelSuggest.ts');
const gates = await import('../src/lib/volumeControlGates.ts');
const text = await import('../src/lib/trackLevelText.ts');
const status = await import('../src/lib/volumeControlStatus.ts');
const { createTrackLevelQueue, songsInOrder, waitNotice, BUSY_NOTICE_MS } = await import('../src/lib/trackLevelQueue.ts');
const { createBackgroundGate } = await import('../src/lib/backgroundGate.ts');
const { readPackageTail, packageTrailer, VSC_MAGIC } = await import('../src/lib/vssPackage.ts');

for (const [i, s] of SONGS.entries()) {
  for (const [j, c] of clipsOf(s).entries()) {
    const n = Math.round(c.duration * SR);
    const k = 0.1 * db(s.body + 3) * 1.2;
    const l = noise(n, 11 + i * 7 + j * 101).map((v) => v * k);
    const r = noise(n, 12 + i * 7 + j * 101).map((v) => v * k);
    // o trecho alto só no violão 1
    if (j === 0) {
      const at = s.at * SR;
      for (let q = 0; q < Math.round(0.03 * SR); q++) { const v = db(s.peak) * Math.sin((2 * Math.PI * 1000 * q) / SR); l[at + q] = v; r[at + q] = v; }
    }
    lib.registerClipSource(c.id, s.id, wav([int16(l), int16(r)]));
  }
}

const run = await import('@/lib/volumeLimiterRun');
const hooks = await import('@/lib/projectHooks');
await import('@/lib/volumeVariants');
const saver = await import('../src/lib/projectSaver.ts');
const settle = () => new Promise((r) => setTimeout(r, 30));

// ---------------------------------------------------------------- a fila de verdade, a vez na hora

let measures = 0;
const sourceIdOf = (clipId) => cache.knownSourceId(lib.getClipSource(clipId) ?? null);
const queue = createTrackLevelQueue({
  getState: () => store.getState(),
  setTrackLoudness: (u, s, e) => store.getState().setTrackLoudness(u, s, e),
  acquireTurn: async () => ({ release() {}, shouldStop: () => false, stale: () => false }),
  rate: () => SR,
  sourceOf: (clipId) => lib.getClipSource(clipId) ?? null,
  identify: (blob) => cache.identifySource(blob),
  idOf: sourceIdOf,
  measure: async (_songId, plan) => {
    measures++;
    const meter = runLib.createMixMeter(plan);
    for (let w = 0; w < plan.windows; w++) {
      const parts = [];
      for (const q of core.windowRequests(plan, w)) {
        const chs = await pcmOf(lib.getClipSource(q.clipId));
        parts.push({ clip: q.clip, local: q.local, offset: q.offset, frames: q.frames, data: chs.map((ch) => ch.slice(q.srcFrame, q.srcFrame + q.frames)) });
      }
      meter.window(w, parts);
    }
    return meter.result();
  },
  fileCache: { get: () => null, put: () => {} },
  now: () => Date.now(),
  clock: () => performance.now(),
});

// ---------------------------------------------------------------- a janela (a mesma conta da VolumeControlDialog)

const noun = text.trackNoun(UNIT, 'Violões');
const NO_PLAN = { p: null, moves: false, blind: false };
/** Estado da janela aberta com o alvo digitado: estado de cada música, quem muda e a trava do Aplicar. */
function windowState(targetText, { excluded = new Set(), format = 'stereo', mode = 'lufs' } = {}) {
  const st = store.getState();
  const ctx = core.unitContext(st.tracks, UNIT, st.lrMasterActive);
  const views = [];
  for (const song of songsInOrder(st)) {
    const songClips = st.clips.filter((c) => c.songId === song.id);
    const s2 = { clips: songClips, trackLoudness: st.trackLoudness, trackLevelOriginals: st.trackLevelOriginals };
    const job = cache.songJob(s2, ctx, song.id, SR, sourceIdOf);
    if (job.plan.unitClipIds.length === 0) continue;
    const soundingIds = new Set(job.plan.clips.filter((c) => c.bus === 0).map((c) => c.id));
    const unitClips = songClips.filter((c) => job.plan.unitClipIds.includes(c.id));
    const muted = !unitClips.some((c) => soundingIds.has(c.id));
    const failure = muted || job.level ? null : queue.failureFor(UNIT, song.id, job.sig);
    let state;
    if (muted) state = 'muted';
    else if (job.level) state = (format === 'mono' ? job.level.lufsM : job.level.lufsS) === null ? 'silent' : 'measured';
    else if (failure) state = 'failed';
    else if (job.sig === null) state = 'identifying';
    else state = job.entry ? 'stale' : 'waiting';
    const line = lc.unitInputLine(s2, ctx, song.id, SR, sourceIdOf);
    views.push({ song, state, job, unitClips, limited: line.limited, orig: sug.originalLevel(line, ctx, song.id, songClips, UNIT) });
  }
  const included = (v) => !excluded.has(v.song.id);
  const row = (v, level) => tl.makeRow({ songId: v.song.id, level, format, mode, included: included(v), boostRoomDb: Infinity, songSec: SEC });
  const nowRows = views.map((v) => row(v, v.job.level));
  const origRows = views.map((v) => row(v, v.orig));
  const rc = gates.rowCounts(views.map((v) => ({ state: v.state, hasEntry: !!v.job.entry, checked: included(v) })));
  const parsed = targetText.trim() ? tl.parseTarget(targetText, mode) : null;
  const target = parsed && 'value' in parsed ? parsed.value : null;
  const remembered = st.trackLevelTargets?.[UNIT] ?? null;
  const sameRoute = !!remembered && remembered.format === format;
  const plans = views.map((v, i) => {
    const orig = origRows[i];
    const now = nowRows[i];
    if (target === null || !now.included) return NO_PLAN;
    if (gates.appliesBlind({ state: v.state, hasEntry: !!v.job.entry, checked: true })) return { p: null, moves: true, blind: true };
    if (!now.measured || now.value === null) return NO_PLAN;
    if (v.limited && mode === 'lufs' && sameRoute && sug.appliedHere(v.job.plan, v.unitClips, UNIT, target, false, now)) return NO_PLAN;
    if (orig.measured) {
      const p = lc.previewLimit(orig, target, mode, { capDb: lc.LIMIT_CAP_DB, force: false });
      return { p, moves: sug.songMoves(p.result, now.value), blind: false };
    }
    return { p: null, moves: v.limited || Math.abs(now.value - target) >= lc.AT_TARGET_DB, blind: true };
  });
  const moving = views.filter((_, i) => plans[i].moves).map((v) => v.song.id);
  const checkable = views.filter((v) => v.state !== 'muted');
  const checkedCount = checkable.filter(included).length;
  const block = gates.applyBlock({
    lock: null, checked: checkable.length > 0 ? checkedCount : undefined, pending: rc.blocking, parsed, moving: moving.length, noun, mode,
  });
  return { states: Object.fromEntries(views.map((v) => [v.song.id, v.state])), plans, moving, rc, block };
}
const allStates = (w, state) => Object.values(w.states).every((s) => s === state);

async function applyMoving(value, w) {
  const report = await run.applyVolumeTarget({
    unitId: UNIT, target: { value, mode: 'lufs', format: 'stereo', at: Date.now(), forced: [] },
    songs: w.moving.map((songId) => ({ songId })), capDb: lc.LIMIT_CAP_DB,
  });
  await settle();
  return report;
}
/** A mesma conta do runApply: a janela fecha sozinha? */
function closes(report, w, closeWhenDone = true) {
  const failed = report.songs.filter((s) => s.status === 'failed').length;
  const unreadChecked = Object.values(w.states).filter((s) => s === 'failed').length;
  return gates.closesAfterApply({ closeWhenDone, applied: report.applied, stopped: !!report.stopped, failed, unreadChecked });
}

// ---------------------------------------------------------------- app do Mac falso (arquivo de verdade)

function fakeDesktop(file) {
  const elements = new Map();
  globalThis.document = {
    createElement: () => { const el = { style: {}, id: '', files: null, remove() { elements.delete(el.id); } }; return el; },
    body: { appendChild: (el) => { elements.set(el.id, el); } },
  };
  globalThis.window.vsDesktop = {
    projectGiveFile: async (filePath, selector) => {
      const el = elements.get(selector.slice(1));
      el.files = [new File([fs.readFileSync(filePath)], path.basename(filePath), { lastModified: fs.statSync(filePath).mtimeMs })];
      return true;
    },
    projectPickSave: async () => ({ path: file, name: path.basename(file) }),
    projectInfo: (p) => pf.info(p),
    projectWriteTail: (p, o) => pf.writeTail(p, o),
    projectWriteOpen: (p) => pf.writeOpen(p),
    projectWriteData: (id, d) => pf.writeData(id, d),
    projectWriteCopy: (id, s, b, n) => pf.writeCopy(id, s, b, n),
    projectWriteClose: (id) => pf.writeClose(id),
    projectWriteAbort: (id) => pf.writeAbort(id),
    projectAppendOpen: (p, o) => pf.appendOpen(p, o),
    projectAppendData: (id, d) => pf.appendData(id, d),
    projectAppendCopy: (id, s, b, n) => pf.appendCopy(id, s, b, n),
    projectAppendClose: (id, m) => pf.appendClose(id, m),
    projectAppendAbort: (id) => pf.appendAbort(id),
  };
}
/** O estado que vai para o arquivo: o do store mais o resto que o manifest lê. */
function projectState(extra = {}) {
  const st = store.getState();
  return {
    projectName: 'Show', blocks: [], shows: [], activeShowId: null, defaultPlaylist: null, timelineOrder: [],
    mixerVisible: true, playlistVisible: true, playlistMaximized: false, timelineVisible: true,
    mixerHeight: 200, zoomH: 50, zoomV: 1, lyricMaps: {}, lyricStyle: null, musicianBook: null,
    tracks: st.tracks, songs: st.songs, clips: st.clips, playlist: st.playlist, lrMasterActive: st.lrMasterActive,
    trackLoudness: st.trackLoudness, trackLevelTargets: st.trackLevelTargets, trackLevelOriginals: st.trackLevelOriginals,
    ...extra,
  };
}
function manifestOf(file) {
  const buf = fs.readFileSync(file);
  const len = buf.readUInt32LE(buf.length - 12);
  const start = buf.readDoubleLE(buf.length - 20);
  return JSON.parse(buf.subarray(start, start + len).toString('utf8'));
}
/** Abre o .vss como o programa (applyLoadedProject): pedaços novos, partes de fora de volta, Desfazer limpo. */
async function openProject(file, saved) {
  const loaded = await saver.readPackage(file, () => {});
  lib.clearAudioLibrary();
  store.setState({ clips: saved.clips, ...saved.levels });
  store.temporal.getState().clear();
  for (const c of store.getState().clips) {
    const src = loaded.sources.get(c.id);
    if (src) lib.registerClipSource(c.id, c.songId, src);
  }
  hooks.projectExtras().forEach((x) => x.loaded(loaded.manifest, loaded.sources));
  await settle();
  return loaded;
}
const snapshot = () => {
  const st = store.getState();
  return JSON.parse(JSON.stringify({ clips: st.clips, levels: { trackLevelTargets: st.trackLevelTargets, trackLevelOriginals: st.trackLevelOriginals, trackLoudness: st.trackLoudness } }));
};

// ================================================================ funções puras

test('conta das marcadas: só música sem NENHUMA medida guardada trava o Aplicar; desmarcada não conta', () => {
  const r = (state, hasEntry, checked = true) => ({ state, hasEntry, checked });
  const rc = gates.rowCounts([
    r('measured', true), r('stale', true), r('identifying', true), r('measuring', true),
    r('waiting', false), r('identifying', false), r('silent', true), r('muted', false),
    r('waiting', false, false), r('stale', true, false), r('failed', true),
  ]);
  // pendentes marcadas: stale, identifying, measuring (com medida) e waiting, identifying (sem medida)
  assert.deepEqual(rc, { pending: 5, blocking: 2, done: 3 });
  // vai às cegas: marcada, pendente e com medida guardada
  assert.equal(gates.appliesBlind(r('stale', true)), true);
  assert.equal(gates.appliesBlind(r('identifying', true)), true);
  assert.equal(gates.appliesBlind(r('identifying', true, false)), false, 'desmarcada fica de fora');
  assert.equal(gates.appliesBlind(r('waiting', false)), false, 'sem medida espera a análise');
  assert.equal(gates.appliesBlind(r('measured', true)), false, 'medida que vale usa a prévia');
});

test('trava do Aplicar: a trava vem antes; nenhuma marcada diz para marcar; sem `checked` continua como antes', () => {
  const ok = { lock: null, pending: 0, parsed: { value: -20 }, moving: 4, noun, mode: 'lufs' };
  assert.equal(gates.applyBlock(ok), null);
  assert.equal(gates.applyBlock({ ...ok, checked: 4 }), null);
  assert.equal(gates.applyBlock({ ...ok, checked: 0, moving: 0 }), text.NONE_CHECKED_LINE);
  assert.equal(text.NONE_CHECKED_LINE, 'Nenhuma música marcada: marque as que vão mudar (ou Selecionar todas).');
  assert.equal(gates.applyBlock({ ...ok, checked: 0, lock: text.STOP_TO_APPLY_LINE }), text.STOP_TO_APPLY_LINE, 'música tocando vem primeiro');
  assert.equal(gates.applyBlock({ ...ok, checked: 3, pending: 1 }), text.missingLine(1));
  assert.equal(gates.applyBlock({ ...ok, moving: 0 }), text.alreadyLine(noun), 'chamada antiga, sem checked');
});

test('fechar sozinha: só a tecla âmbar, aplicado, sem parar, sem falha e sem marcada sem leitura', () => {
  const ok = { closeWhenDone: true, applied: true, stopped: false, failed: 0, unreadChecked: 0 };
  assert.equal(gates.closesAfterApply(ok), true);
  assert.equal(gates.closesAfterApply({ ...ok, closeWhenDone: false }), false, 'IGUALAR MESMO ASSIM de uma linha deixa aberta');
  assert.equal(gates.closesAfterApply({ ...ok, applied: false }), false, 'nada mudou');
  assert.equal(gates.closesAfterApply({ ...ok, stopped: true }), false, 'parou no meio');
  assert.equal(gates.closesAfterApply({ ...ok, failed: 1 }), false, 'música que falhou');
  assert.equal(gates.closesAfterApply({ ...ok, unreadChecked: 1 }), false, 'marcada que não foi lida');
});

test('identidade do arquivo passa para o pedaço novo do mesmo conteúdo: só a que confere, em lote, um aviso só', async () => {
  const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 13 + 5) % 251);
  const a = new Blob([bytes]);
  const id = await cache.identifySource(a);
  assert.match(id, /^70000:[0-9a-f]{16}$/);
  const copy = new Blob([bytes]);
  assert.equal(cache.knownSourceId(copy), null, 'Blob novo começa sem identidade');
  const rev0 = cache.sourceIdsRevision();
  assert.equal(cache.adoptSourceIds([[copy, id]]), 1);
  assert.equal(cache.knownSourceId(copy), id);
  assert.equal(cache.sourceIdsRevision(), rev0 + 1);
  // recusa: tamanho diferente, arquivo que não abriu, sem arquivo, lixo, número
  const other = new Blob([bytes.slice(0, 100)]);
  assert.equal(cache.adoptSourceIds([[other, id], [other, `100:${cache.UNREADABLE_SOURCE}3`], [other, cache.NO_SOURCE], [other, '100:zz'], [other, 100], [null, id]]), 0);
  assert.equal(cache.knownSourceId(other), null);
  // nunca troca uma identidade já lida
  const lidaId = await cache.identifySource(other);
  assert.equal(cache.adoptSourceIds([[other, `100:${'0'.repeat(16)}`]]), 0);
  assert.equal(cache.knownSourceId(other), lidaId);
  // salvar um show inteiro: 236 clipes, um aviso só (cada aviso recalcula as linhas da janela)
  let calls = 0;
  const off = cache.onSourceIds(() => { calls++; });
  const pairs = Array.from({ length: 236 }, () => [new Blob([bytes]), id]);
  const rev1 = cache.sourceIdsRevision();
  assert.equal(cache.adoptSourceIds(pairs), 236);
  off();
  assert.equal(calls, 1);
  assert.equal(cache.sourceIdsRevision(), rev1 + 1);
});

test('aviso do canto: some sozinho sem aviso de música; com aviso fica até o X; a marca do Desfazer fica', async () => {
  const prev = { ...status.volumeControlDoneTiming };
  Object.assign(status.volumeControlDoneTiming, { autoHideMs: 40, undoneHideMs: 30 });
  try {
    let n = 0;
    const off = status.subscribeVolumeControlDone(() => { n++; });
    const mark = { past: {}, clips: [] };
    status.showVolumeControlDone({ unitId: UNIT, trackName: 'Violões', text: 'Aplicado nos Violões de 4 músicas.', mark });
    assert.equal(status.getVolumeControlDone().state, 'done');
    assert.equal(status.lastDoneMark(UNIT), mark);
    assert.ok(await until(() => status.getVolumeControlDone().state === 'idle', 500), 'sem aviso: some sozinho');
    status.showVolumeControlDone({ unitId: UNIT, trackName: 'Violões', text: 'x', notices: ['Violões da música A: teto'], mark });
    await sleep(80);
    assert.equal(status.getVolumeControlDone().state, 'done', 'com aviso: fica');
    assert.deepEqual(status.getVolumeControlDone().notices, ['Violões da música A: teto']);
    status.dismissVolumeControlDone();
    assert.equal(status.getVolumeControlDone().state, 'idle');
    assert.equal(status.lastDoneMark(UNIT), mark, 'fechar o aviso não perde o Desfazer da janela');
    status.showVolumeControlDone({ unitId: UNIT, trackName: 'Violões', text: 'x', notices: ['a'], mark });
    status.markVolumeControlUndone(text.undoneLine(noun));
    assert.equal(status.getVolumeControlDone().state, 'undone');
    assert.equal(status.lastDoneMark(UNIT), null, 'desfeito: a marca sai');
    assert.ok(await until(() => status.getVolumeControlDone().state === 'idle', 500));
    off();
    assert.ok(n >= 6);
  } finally {
    Object.assign(status.volumeControlDoneTiming, prev);
  }
});

test('aviso do canto: a janela de outra trilha não o apaga; outro projeto tira o aviso e esquece as marcas do Desfazer', () => {
  const mark = { past: {}, clips: [] };
  const markTeclado = { past: {}, clips: [] };
  status.showVolumeControlDone({ unitId: UNIT, trackName: 'Violões', text: 'x', notices: ['Violões da música A: teto'], mark });
  status.dismissVolumeControlDoneFor('teclado');
  assert.equal(status.getVolumeControlDone().state, 'done', 'janela do Teclado: o aviso dos Violões fica até o X');
  assert.deepEqual(status.getVolumeControlDone().notices, ['Violões da música A: teto']);
  status.dismissVolumeControlDoneFor(UNIT);
  assert.equal(status.getVolumeControlDone().state, 'idle', 'janela dos Violões: sai (a janela mostra o resto)');
  assert.equal(status.lastDoneMark(UNIT), mark, 'a marca do Desfazer fica');
  // abrir ou criar outro projeto
  status.showVolumeControlDone({ unitId: 'teclado', trackName: 'Teclado', text: 'y', mark: markTeclado });
  status.showVolumeControlDone({ unitId: UNIT, trackName: 'Violões', text: 'x', notices: ['a'], mark });
  status.resetVolumeControlDone();
  assert.equal(status.getVolumeControlDone().state, 'idle', 'o aviso da trilha antiga sai do canto');
  assert.equal(status.lastDoneMark(UNIT), null, 'as marcas do projeto anterior são soltas');
  assert.equal(status.lastDoneMark('teclado'), null);
  // ligado no mesmo gancho de abrir ou criar projeto do portão de fundo (a biblioteca de áudio limpa)
  assert.match(read('src/components/VolumeControlStatus.tsx'), /\nonAudioLibraryCleared\(resetVolumeControlDone\);/);
});

// ================================================================ a janela, lida do código

test('janela: Selecionar todas e Desmarcar todas travadas durante o Aplicar; só a tecla âmbar fecha; o aviso vai para o canto', () => {
  const src = read('src/components/VolumeControlDialog.tsx');
  assert.match(src, /disabled=\{busy \|\| checkedCount === checkable\.length\}\s*onClick=\{selectAll\}/);
  assert.match(src, /disabled=\{busy \|\| checkedCount === 0\}\s*onClick=\{clearAll\}/);
  assert.match(src, /\{SELECT_ALL_KEY\}/);
  assert.match(src, /\{CLEAR_ALL_KEY\}/);
  assert.deepEqual([text.SELECT_ALL_KEY, text.CLEAR_ALL_KEY], ['Selecionar todas', 'Desmarcar todas']);
  // as duas teclas não mexem durante o Aplicar, mesmo se chamadas
  assert.match(src, /const selectAll = \(\) => \{\s*if \(busy\) return;/);
  assert.match(src, /const clearAll = \(\) => \{\s*if \(busy\) return;/);
  // Desmarcar todas não desmarca a muda (ela não tem caixa para voltar e o Voltar ao original segue nela)
  const clearAllFn = src.slice(src.indexOf('const clearAll = () => {'), src.indexOf('\n  };', src.indexOf('const clearAll = () => {')));
  assert.match(clearAllFn, /setExcluded\(new Set\(checkable\.map\(\(v\) => v\.song\.id\)\)\)/);
  assert.doesNotMatch(clearAllFn, /views\.map/);
  // a tecla âmbar é a única acesa em âmbar; as de marcar são cinza de mesa
  const keys = [...src.matchAll(/className="console-key h-5 px-1\.5 text-2xs text-white\/80 shrink-0 disabled:opacity-40"/g)];
  assert.equal(keys.length, 2);
  // só o Aplicar da tecla âmbar fecha a janela
  const closing = [...src.matchAll(/runApply\([^;]*, true\)/g)];
  assert.equal(closing.length, 1);
  assert.match(src, /const apply = \(\) => \{\s*if \(!canApply \|\| target === null\) return;\s*void runApply\([^;]*, true\);/);
  assert.match(src, /closesAfterApply\(\{ closeWhenDone, applied: report\.applied, stopped: !!report\.stopped, failed: failed\.length, unreadChecked \}\)/);
  assert.match(src, /showVolumeControlDone\(\{[\s\S]*?\}\);\s*closeVolumeControl\(\);\s*return;/);
  // o aviso do canto sai só quando a janela mostra a mesma trilha (abrir de outra não apaga)
  assert.doesNotMatch(src, /dismissVolumeControlDone\(\)/, 'nada de tirar o aviso de qualquer trilha');
  const body = src.slice(src.indexOf('function UnitBody('), src.indexOf('function VolumeControlWindow('));
  assert.match(body, /useEffect\(\(\) => \{ dismissVolumeControlDoneFor\(unitId\); \}, \[unitId\]\);/);
  // a conta da janela: às cegas antes de exigir a medida, e só a música sem medida trava
  const plans = src.slice(src.indexOf('const plans = useMemo('), src.indexOf('const moving = views'));
  assert.ok(plans.indexOf('appliesBlind(') > 0 && plans.indexOf('appliesBlind(') < plans.indexOf('!now.measured'));
  assert.match(src, /pending: rc\.blocking/);
  // espera longa: o andamento fica e ganha o motivo certo (nada de trocar a linha por "ocupado")
  assert.match(src, /withWaitTag\(progressLine\([^;]*\), progress\.waiting\)/);
  assert.doesNotMatch(src, /BUSY_LINE/);
  assert.equal(text.BUSY_LINE, undefined);
  // o Aplicar mostra a espera com o mesmo texto da análise
  assert.match(src, /applyingLine\(noun, \{[\s\S]*?waiting: applying\.p\.waiting,/);
  // aviso do canto montado na pilha, depois do click
  const app = read('src/App.tsx');
  assert.match(app, /<ClickStatus \/>\s*<VolumeControlStatus \/>/);
  for (const f of ['src/components/VolumeControlStatus.tsx', 'src/lib/volumeControlStatus.ts']) {
    const s = read(f);
    assert.doesNotMatch(s, /\u2014/, `${f} sem travessão`);
    assert.doesNotMatch(s, /#[0-9a-fA-F]{3,6}\b/, `${f} sem cor fixa`);
  }
  assert.match(read('src/components/VolumeControlStatus.tsx'), /console-face/);
});

test('salvar e abrir passam a identidade adiante só pelo índice do que foi gravado', () => {
  const s = read('src/lib/projectSaver.ts');
  const fn = (name) => s.slice(s.indexOf(name), s.indexOf('\n}\n', s.indexOf(name)));
  assert.match(fn('async function slicesFromIndex('), /adoptIndexIds\(written\.index, sources\)/);
  assert.match(fn('export async function readPackage('), /adoptIndexIds\(manifest\.assets, sources\)/);
  const move = fn('async function moveSourcesToPath(');
  assert.ok(move.indexOf('adoptSourceIds(') < move.indexOf('registerClipSource('), 'antes de trocar a fonte');
  // só o que vai byte a byte (o próprio arquivo do clipe), nunca o refeito da memória
  assert.match(fn('function verbatimSid('), /data !== getClipSource\(clipId\)/);
});

// ================================================================ o portão: a janela na frente

const fast = () => ({
  inputIdleMs: 40, openSettleMs: 20, pressedMaxMs: 200, pollMs: 10, showRecheckMs: 2000, softCapMs: 300, leaseMaxMs: 60_000, foregroundLingerMs: 30,
});
function fakeDeps() {
  const listeners = new Set();
  const d = {
    show: false, engine: false, importing: false,
    now: () => performance.now(),
    showBusy: () => d.show,
    engineBusy: () => d.engine,
    importBusy: () => d.importing,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  return d;
}

test('portão: o que a janela espera passa na frente do trabalho invisível (sem interromper quem já trabalha)', async () => {
  const gate = createBackgroundGate(fakeDeps(), fast());
  const order = [];
  const tom = await gate.acquire();
  const fundo = gate.acquire().then((l) => { order.push('fundo'); return l; });
  const janela = gate.acquire({ priority: 'foreground' }).then((l) => { order.push('janela'); return l; });
  assert.equal(await settledWithin(janela, 40), false, 'quem já tem a vez termina');
  tom.release();
  let lj = await janela;
  // a janela pede a próxima música logo depois de devolver: o fundo não entra no meio
  for (let i = 0; i < 3; i++) {
    lj.release();
    lj = await gate.acquire({ priority: 'foreground' });
    order.push('janela');
  }
  // mesmo com um intervalo curto entre uma música e outra
  lj.release();
  await sleep(5);
  lj = await gate.acquire({ priority: 'foreground' });
  order.push('janela');
  assert.equal(await settledWithin(fundo, 50), false, 'com a janela trabalhando, o fundo espera');
  lj.release();
  (await fundo).release();
  assert.deepEqual(order, ['janela', 'janela', 'janela', 'janela', 'janela', 'fundo']);
});

test('portão: fundo ainda esperando a calma devolve o lugar à janela; depois dela o fundo volta sozinho', async () => {
  const gate = createBackgroundGate(fakeDeps(), fast());
  await sleep(30);
  const order = [];
  gate.noteInput();
  const fundo = gate.acquire().then((l) => { order.push('fundo'); return l; });
  await sleep(5);
  const janela = gate.acquire({ priority: 'foreground' }).then((l) => { order.push('janela'); return l; });
  const lj = await janela;
  lj.release();
  const lf = await fundo;
  lf.release();
  assert.deepEqual(order, ['janela', 'fundo']);
  // pedidos só de fundo continuam na ordem em que chegaram
  const seq = [];
  const a = gate.acquire().then((l) => { seq.push('a'); return l; });
  const b = gate.acquire().then((l) => { seq.push('b'); return l; });
  (await a).release();
  (await b).release();
  assert.deepEqual(seq, ['a', 'b']);
});

test('portão: o motivo da espera; "queue" só com outro trabalho segurando a vez', async () => {
  const d = fakeDeps();
  const gate = createBackgroundGate(d, fast());
  assert.equal(gate.waitReason(), 'input', 'logo depois de abrir o projeto');
  await sleep(40);
  assert.equal(gate.waitReason(), null);
  const l = await gate.acquire();
  assert.equal(gate.waitReason(), 'queue');
  gate.noteInput();
  assert.equal(gate.waitReason(), 'queue', 'alguém trabalhando vem antes do clique');
  l.release();
  assert.equal(gate.waitReason(), 'input', 'só o clique recente: não é estar ocupado');
  await sleep(60);
  assert.equal(gate.waitReason(), null);
  d.show = true;
  assert.equal(gate.waitReason(), 'show');
  d.show = false;
});

// ================================================================ a fila da análise: aviso que não pisca

const qTracks = [
  { id: 'track-violoes', name: 'Violões', volume: 0.8, pan: 0, parentId: null, children: ['v1'] },
  { id: 'v1', name: 'Violão 1', volume: 0.8, pan: 0, parentId: 'track-violoes' },
];
const qResult = (lufs) => ({
  lufsS: lufs, lufsM: lufs - 3, peakS: 0.5, peakM: 0.4, peakFrameS: 100, peakFrameM: 100, activeSec: 10, short: false, frames: 80000, out: null, rest: null,
});
function queueHarness({ songs = ['s1', 's2'], acquire, busyNoticeMs = 60, measureMs = 0, withReason = true } = {}) {
  let st = {
    songs: songs.map((id) => ({ id, name: id })), playlist: songs.map((songId, order) => ({ songId, order })), tracks: qTracks,
    clips: songs.map((s) => ({ id: `c-${s}`, trackId: 'v1', songId: s, startTime: 0, duration: 10, fileName: `${s}.wav` })),
    lrMasterActive: false, trackLoudness: {}, transport: { isPlaying: false },
  };
  const blobs = new Map(st.clips.map((c) => [c.id, { name: c.id }]));
  const ids = new Map();
  const reason = { value: 'input' };
  const grants = [];
  const opts = [];
  const seen = [];
  const q = createTrackLevelQueue({
    getState: () => st,
    setTrackLoudness: (u, s, e) => { st = { ...st, trackLoudness: { ...st.trackLoudness, [u]: { ...(st.trackLoudness[u] ?? {}), [s]: e } } }; },
    acquireTurn: acquire ?? ((o) => {
      opts.push(o);
      return new Promise((resolve) => grants.push(() => resolve({ release() {}, shouldStop: () => false, stale: () => false })));
    }),
    // sem o motivo: como a análise de verdade fica enquanto trackLevelAnalyzer não liga o portão
    ...(withReason ? { waitReason: () => reason.value } : {}),
    busyNoticeMs,
    rate: () => 8000,
    sourceOf: (id) => blobs.get(id) ?? null,
    identify: async (b) => { const id = `arquivo:${b.name}`; ids.set(b, id); return id; },
    idOf: (id) => { const b = blobs.get(id); return b ? ids.get(b) ?? null : 'sem-arquivo'; },
    measure: async () => { if (measureMs) await sleep(measureMs); return qResult(-20); },
    fileCache: { get: () => null, put() {} },
    now: () => Date.now(),
    clock: () => performance.now(),
  });
  q.onProgress(() => {
    const p = q.progress();
    const w = p ? p.waiting : 'fim';
    if (seen[seen.length - 1] !== w) seen.push(w);
  });
  return { q, grants, opts, seen, reason, play: (v) => { st = { ...st, transport: { isPlaying: v } }; } };
}

test('aviso de espera: a calma do mouse nunca vira "ocupado"; outro trabalho na frente só depois do tempo, e sem piscar', async () => {
  const h = queueHarness();
  const done = h.q.analyzeUnit(UNIT);
  assert.ok(await until(() => h.grants.length === 1));
  // esperando só a calma depois do clique: 250 ms (mais que os 60 ms do aviso) e nada de ocupado
  await sleep(250);
  assert.ok(!h.seen.includes('busy'), `calma do mouse não é ocupado (${h.seen})`);
  h.grants[0]();
  assert.ok(await until(() => h.grants.length === 2));
  // agora outro trabalho segura a vez
  h.reason.value = 'queue';
  await sleep(20);
  assert.ok(!h.seen.includes('busy'), 'antes do tempo, nada');
  assert.ok(await until(() => h.seen.includes('busy'), 1000), 'espera real e longa: avisa');
  // o outro devolveu e a espera agora é só a calma: o aviso não pisca, fica até a vez chegar
  h.reason.value = 'input';
  await sleep(80);
  assert.equal(h.seen[h.seen.length - 1], 'busy');
  h.grants[1]();
  await done;
  assert.deepEqual(h.seen.filter((w) => w === 'busy'), ['busy'], `um aviso só (${h.seen})`);
  assert.equal(h.seen[h.seen.length - 1], 'fim');
  // a janela pede a vez na frente do trabalho invisível
  assert.deepEqual(h.opts, [{ priority: 'foreground' }, { priority: 'foreground' }]);
});

test('aviso de espera, a regra: tocando logo; antes do tempo nada; outro trabalho na frente; a música abrindo; a calma nunca', () => {
  const w = (o) => waitNotice({ playing: false, elapsedMs: 5000, busyMs: BUSY_NOTICE_MS, reason: null, shown: null, ...o });
  assert.equal(BUSY_NOTICE_MS, 3000);
  assert.equal(w({ playing: true, elapsedMs: 0 }), 'play');
  assert.equal(w({ reason: 'queue', elapsedMs: 2999 }), null, 'antes do tempo, nada');
  assert.equal(w({ reason: 'queue' }), 'busy');
  assert.equal(w({ reason: 'show' }), 'show', 'a música abrindo não é "outro trabalho na frente"');
  assert.equal(w({ reason: 'input' }), null, 'a calma do mouse não é espera');
  assert.equal(w({ reason: null }), null, 'sem motivo conhecido (análise sem o portão ligado), nada');
  // já avisou: fica até a vez chegar, sem piscar; o motivo pode trocar, nunca volta a vazio
  assert.equal(w({ reason: 'input', shown: 'busy' }), 'busy');
  assert.equal(w({ reason: null, shown: 'show' }), 'show');
  assert.equal(w({ reason: 'show', shown: 'busy' }), 'show');
  assert.equal(w({ reason: 'input', shown: 'play' }), null, 'o Play parou: o "Pausado" sai');
});

test('aviso de espera: sem o motivo do portão, rolar a lista ou clicar por mais que o tempo nunca vira "ocupado"', async () => {
  const h = queueHarness({ withReason: false, busyNoticeMs: 30 });
  const done = h.q.analyzeUnit(UNIT);
  assert.ok(await until(() => h.grants.length === 1));
  // espera longa (mais que 6 vezes o tempo do aviso) só de calma do mouse
  await sleep(200);
  h.grants[0]();
  assert.ok(await until(() => h.grants.length === 2));
  await sleep(120);
  h.grants[1]();
  await done;
  assert.ok(!h.seen.includes('busy') && !h.seen.includes('show'), `nenhum aviso (${h.seen})`);
});

test('aviso de espera: a música abrindo (sem o Play) tem o motivo dela, nunca "outro trabalho na frente"', async () => {
  const h = queueHarness({ songs: ['s1'] });
  h.reason.value = 'show';
  const done = h.q.analyzeUnit(UNIT);
  assert.ok(await until(() => h.seen.includes('show'), 1000), `avisa a música (${h.seen})`);
  h.grants[0]();
  await done;
  assert.ok(!h.seen.includes('busy'), `${h.seen}`);
  assert.ok(!h.seen.includes('play'));
});

test('aviso de espera: com a música tocando, "Pausado" logo (150 ms)', async () => {
  const h = queueHarness({ songs: ['s1'] });
  h.play(true);
  const done = h.q.analyzeUnit(UNIT);
  assert.ok(await until(() => h.seen.includes('play'), 400));
  h.play(false);
  h.grants[0]();
  await done;
  assert.ok(!h.seen.includes('busy'));
});

test('portão + fila: com o tom refazendo músicas sem parar, a janela mede todas em seguida (não alterna)', async () => {
  const gate = createBackgroundGate(fakeDeps(), { ...fast(), inputIdleMs: 0, openSettleMs: 0 });
  const log = [];
  let stop = false;
  const tom = (async () => {
    while (!stop) {
      const l = await gate.acquire();
      log.push('tom');
      await sleep(15);
      l.release();
      await sleep(1);
    }
  })();
  await sleep(40);
  const h = queueHarness({
    songs: ['s1', 's2', 's3', 's4', 's5'],
    measureMs: 10,
    acquire: (o) => gate.acquire(o).then((l) => { log.push('janela'); return l; }),
  });
  await h.q.analyzeUnit(UNIT);
  stop = true;
  await tom;
  const first = log.indexOf('janela');
  assert.ok(first >= 0);
  assert.deepEqual(log.slice(first, first + 5), ['janela', 'janela', 'janela', 'janela', 'janela'], log.join(' '));
});

// ================================================================ reabrir e mudar o alvo (núcleo de verdade)

test('reabrir depois do Aplicar só com ganho: o alvo novo acende o Aplicar na hora, sem medir de novo', async () => {
  await queue.analyzeUnit(UNIT);
  assert.equal(measures, 4, 'primeira análise');
  const w0 = windowState('-25');
  assert.equal(w0.block, null);
  const r = await applyMoving(-25, w0);
  assert.equal(r.applied, true);
  assert.deepEqual(r.songs.map((s) => s.status), ['gain', 'gain', 'gain', 'gain']);
  assert.equal(closes(r, w0), true, 'deu certo: a janela fecha sozinha');
  measures = 0;
  const w = windowState('-20');
  assert.ok(allStates(w, 'measured'), JSON.stringify(w.states));
  assert.equal(w.block, null, 'Aplicar aceso');
  assert.equal(w.moving.length, 4);
  await queue.analyzeUnit(UNIT);
  assert.equal(measures, 0, 'nada medido de novo');
});

test('reabrir depois do Aplicar com limitador: o alvo novo acende o Aplicar na hora, sem medir de novo', async () => {
  const r = await applyMoving(-20, windowState('-20'));
  assert.equal(r.applied, true);
  assert.ok(r.songs.some((s) => s.status === 'limited'), 'uma música com limitador');
  measures = 0;
  const w = windowState('-22');
  assert.ok(allStates(w, 'measured'), JSON.stringify(w.states));
  assert.equal(w.block, null);
  assert.equal(w.moving.length, 4);
  await queue.analyzeUnit(UNIT);
  assert.equal(measures, 0);
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-cv-reabrir-'));
const vss = path.join(dir, 'Show.vss');
let savedAt = null;

test('salvar pelo app do Mac: os pedaços novos herdam a identidade; nada de "Faltam N" nem medida refeita', async () => {
  fakeDesktop(vss);
  const before = new Map(store.getState().clips.map((c) => [c.id, sourceIdOf(c.id)]));
  const oldBlobs = new Map(store.getState().clips.map((c) => [c.id, lib.getClipSource(c.id)]));
  await saver.saveProjectAsPackage(projectState(), 'Show', () => {});
  for (const c of store.getState().clips) {
    assert.notEqual(lib.getClipSource(c.id), oldBlobs.get(c.id), `${c.id}: o clipe lê do arquivo novo`);
    assert.equal(sourceIdOf(c.id), before.get(c.id), `${c.id}: mesma identidade, sem conferir de novo`);
  }
  const m = manifestOf(vss);
  for (const c of store.getState().clips) {
    const a = m.assets.find((x) => x.clipId === c.id);
    assert.equal(a.sid, before.get(c.id), `${c.id}: o índice leva a identidade`);
  }
  measures = 0;
  const w = windowState('-23');
  assert.ok(allStates(w, 'measured'), JSON.stringify(w.states));
  assert.equal(w.block, null);
  // ⌘S de novo só com a letra mudada (troca só o fim do arquivo): continua valendo
  await saver.quickSave(projectState({ lyricMaps: { s1: [{ id: 'l', time: 1, text: 'nova' }] } }), { kind: 'path', path: vss, name: 'Show.vss' }, () => {});
  const w2 = windowState('-23');
  assert.ok(allStates(w2, 'measured'), JSON.stringify(w2.states));
  assert.ok(manifestOf(vss).assets.filter((a) => !a.clipId.includes(':')).every((a) => typeof a.sid === 'string'));
  await queue.analyzeUnit(UNIT);
  assert.equal(measures, 0);
  savedAt = snapshot();
});

test('abrir o projeto salvo: a identidade vem do índice; o Aplicar acende na hora e nada é medido', async () => {
  measures = 0;
  const file = new File([fs.readFileSync(vss)], 'Show.vss');
  await openProject(file, savedAt);
  const w = windowState('-23');
  assert.ok(allStates(w, 'measured'), JSON.stringify(w.states));
  assert.equal(w.block, null);
  await queue.analyzeUnit(UNIT);
  assert.equal(measures, 0);
});

test('projeto de versão antiga (sem a identidade no índice): conferindo os arquivos, o Aplicar já acende; depois, nada medido', async () => {
  // o mesmo arquivo sem o campo novo, como as versões anteriores gravam
  const buf = fs.readFileSync(vss);
  const tail = await readPackageTail(new Blob([buf]));
  const m = JSON.parse(buf.subarray(tail.manifestStart, tail.manifestStart + tail.manifestLen).toString('utf8'));
  for (const a of m.assets) delete a.sid;
  const mb = Buffer.from(JSON.stringify(m));
  const old = Buffer.concat([buf.subarray(0, tail.manifestStart), mb, Buffer.from(packageTrailer(tail.manifestStart, mb.length))]);
  measures = 0;
  await openProject(new File([old], 'Antigo.vss'), savedAt);
  const w = windowState('-23');
  assert.ok(allStates(w, 'identifying'), JSON.stringify(w.states));
  assert.equal(w.rc.blocking, 0);
  assert.equal(w.block, null, 'nada de "Faltam 4": a medida guardada basta para aplicar');
  assert.equal(w.moving.length, 4, 'vão ao alvo às cegas');
  assert.ok(w.plans.every((p) => p.blind));
  await queue.analyzeUnit(UNIT);
  assert.equal(measures, 0, 'só conferiu os arquivos');
  assert.ok(allStates(windowState('-23'), 'measured'));
});

test('Aplicar às cegas (ainda conferindo os arquivos) dá certo e fecha a janela; o resultado é o mesmo de medir antes', async () => {
  await openProject(new File([fs.readFileSync(vss)], 'Show.vss'), savedAt);
  const measured = windowState('-21');
  const viaPreview = await applyMoving(-21, measured);
  const after = Object.fromEntries(store.getState().clips.map((c) => [c.id, { gain: c.gain, key: c.volumeLimit?.key ?? null }]));
  // de novo, abrindo pelo arquivo antigo: tudo conferindo
  const buf = fs.readFileSync(vss);
  const tail = await readPackageTail(new Blob([buf]));
  const m = JSON.parse(buf.subarray(tail.manifestStart, tail.manifestStart + tail.manifestLen).toString('utf8'));
  for (const a of m.assets) delete a.sid;
  const mb = Buffer.from(JSON.stringify(m));
  await openProject(new File([Buffer.concat([buf.subarray(0, tail.manifestStart), mb, Buffer.from(packageTrailer(tail.manifestStart, mb.length))])], 'Antigo.vss'), savedAt);
  const blind = windowState('-21');
  assert.ok(allStates(blind, 'identifying'));
  const r = await applyMoving(-21, blind);
  assert.equal(r.applied, true);
  assert.equal(r.songs.filter((s) => s.status === 'failed').length, 0);
  assert.equal(closes(r, blind), true, 'deu certo: fecha');
  assert.equal(closes(r, blind, false), false, 'IGUALAR MESMO ASSIM de uma linha: fica aberta');
  const blindAfter = Object.fromEntries(store.getState().clips.map((c) => [c.id, { gain: c.gain, key: c.volumeLimit?.key ?? null }]));
  assert.deepEqual(blindAfter, after, 'mesmo ganho e mesma versão limitada');
  assert.equal(viaPreview.applied, true);
});

test('Aplicar com música que falhou: a janela fica aberta com o motivo', async () => {
  const w = windowState('-24');
  assert.equal(w.block, null);
  // o arquivo de uma música sumiu
  lib.registerClipSource('a-s2', 's2', null);
  const r = await applyMoving(-24, w);
  const failed = r.songs.filter((s) => s.status === 'failed');
  assert.equal(failed.length, 1);
  assert.equal(closes(r, w), false);
  lib.registerClipSource('a-s2', 's2', (await saver.readPackage(new File([fs.readFileSync(vss)], 'Show.vss'), () => {})).sources.get('a-s2'));
});

test('Aplicar às cegas com a rodinha num clipe e um clipe novo: o mesmo equilíbrio entre os clipes do Aplicar feito depois de medir', async () => {
  const keep = keepOf(store.getState());
  const sourcesOf = () => new Map(store.getState().clips.map((c) => [c.id, lib.getClipSource(c.id)]));
  const sources0 = sourcesOf();
  const restore = (s, src) => {
    store.setState(s);
    store.temporal.getState().clear();
    for (const c of s.clips) lib.registerClipSource(c.id, c.songId, src.get(c.id) ?? null);
  };
  const s2Clips = () => store.getState().clips.filter((c) => c.songId === 's2').map((c) => ({
    id: c.id, gain: c.gain, base: c.volumeBase ?? null, unit: c.volumeUnits?.[UNIT] ?? null, limit: c.volumeLimit?.key ?? null,
  }));
  try {
    // ponto de partida: o alvo aplicado na s2 (as marcas nos dois clipes), sem limitador
    await queue.analyzeUnit(UNIT);
    const r0 = await applyMoving(-23.5, { moving: ['s2'] });
    assert.equal(r0.songs[0].status, 'gain');
    // a rodinha no violão 1 (tira as marcas só dele) e um clipe novo no violão 2, sem marca
    store.setState((s) => ({
      clips: [
        ...s.clips.map((c) => (c.id === 'a-s2' ? vm.withManualGain(c, c.gain * db(1.5)) : c)),
        { id: 'n-s2', trackId: 'violao-2', songId: 's2', startTime: 1, duration: 4, gain: 0.9, name: 'Novo', fileName: 'novo.wav', waveformPeaks: [0.5] },
      ],
    }));
    const n = Math.round(4 * SR);
    lib.registerClipSource('n-s2', 's2', wav([int16(noise(n, 501).map((v) => v * 0.05)), int16(noise(n, 502).map((v) => v * 0.05))]));
    const ctx = core.unitContext(store.getState().tracks, UNIT, false);
    assert.equal(lc.unitInputLine(store.getState(), ctx, 's2', SR, sourceIdOf).limited, false, 's2 sem limitador');
    const base = keepOf(store.getState());
    const baseSources = sourcesOf();
    const ganhos = new Set(store.getState().clips.filter((c) => c.songId === 's2').map((c) => vm.unitFactorOf(c, UNIT).toFixed(6)));
    assert.ok(ganhos.size > 1, 'fatores desiguais entre os clipes');

    // B: às cegas (a janela ainda não mediu de novo)
    const wB = windowState('-22');
    assert.ok(['identifying', 'stale'].includes(wB.states.s2), wB.states.s2);
    assert.equal(wB.block, null, 'o Aplicar acende');
    assert.ok(wB.moving.includes('s2'));
    const before = measures;
    const rB = await applyMoving(-22, { moving: ['s2'] });
    assert.equal(rB.songs[0].status, 'gain');
    assert.equal(measures, before, 'a análise da janela não rodou');
    const blind = s2Clips();
    assert.equal(windowState('-22').states.s2, 'measured', 'a medida de agora ficou guardada');

    // A: a janela mede antes, depois aplica
    restore(base, baseSources);
    await queue.analyzeUnit(UNIT);
    const wA = windowState('-22');
    assert.equal(wA.states.s2, 'measured');
    const rA = await applyMoving(-22, { moving: ['s2'] });
    assert.equal(rA.songs[0].status, 'gain');
    const measured = s2Clips();

    assert.equal(blind.length, 3);
    for (const [i, a] of measured.entries()) {
      const b = blind[i];
      assert.equal(b.id, a.id);
      assert.ok(Math.abs(20 * Math.log10(b.gain / a.gain)) < 0.01, `${a.id}: ganho ${b.gain} às cegas, ${a.gain} medindo antes`);
      assert.equal(b.base === null, a.base === null, `${a.id}: a mesma marca`);
      if (a.base !== null) assert.ok(Math.abs(b.base - a.base) < 1e-9);
      assert.equal(b.unit === null, a.unit === null, `${a.id}: o mesmo fator da unidade`);
      if (a.unit !== null) assert.ok(Math.abs(20 * Math.log10(b.unit / a.unit)) < 0.01, `${a.id}: fator ${b.unit} contra ${a.unit}`);
      assert.equal(b.limit, a.limit);
    }
    assert.ok(Math.abs(rB.songs[0].lufsAfter - rA.songs[0].lufsAfter) < 0.01);
  } finally {
    restore(keep, sources0);
    await settle();
  }
});

/** Os campos do store que o teste da rodinha guarda e volta. */
function keepOf(st) {
  return { clips: st.clips, trackLoudness: st.trackLoudness, trackLevelOriginals: st.trackLevelOriginals, trackLevelTargets: st.trackLevelTargets };
}

test('música sem medida nenhuma ainda trava ("Falta 1"); desmarcada, não; nenhuma marcada diz para marcar', async () => {
  const st = store.getState();
  const s5 = { id: 's5', name: 'Nova', duration: SEC };
  const clips5 = clipsOf(s5).map((c) => ({ ...c, songId: 's5' }));
  store.setState({ songs: [...st.songs, s5], playlist: [...st.playlist, { songId: 's5', order: 9, name: 'Nova' }], clips: [...st.clips, ...clips5] });
  for (const c of clips5) lib.registerClipSource(c.id, 's5', new Blob([await lib.getClipSource(c.id.replace('s5', 's4')).arrayBuffer()]));
  const w = windowState('-24');
  assert.equal(w.states.s5, 'identifying');
  assert.equal(w.rc.blocking, 1);
  assert.equal(w.block, text.missingLine(1));
  assert.equal(windowState('-24', { excluded: new Set(['s5']) }).block, null, 'desmarcada: o resto aplica');
  const none = windowState('-24', { excluded: new Set(['s1', 's2', 's3', 's4', 's5']) });
  assert.equal(none.block, text.NONE_CHECKED_LINE);
  // a análise mede a nova; aí destrava
  await queue.analyzeUnit(UNIT);
  assert.equal(windowState('-24').states.s5, 'measured');
});

// ================================================================ o arquivo: campo novo opcional

/** Leitura das versões anteriores (o laço de readPackage antes do `sid`): só clipId, offset e size. */
async function oldReader(file) {
  const tail = await readPackageTail(file);
  const manifest = JSON.parse(await file.slice(tail.manifestStart, tail.manifestStart + tail.manifestLen).text());
  const sources = new Map();
  for (const a of manifest.assets ?? []) {
    if (!a.size) continue;
    const begin = VSC_MAGIC.length + a.offset;
    if (begin + a.size > tail.manifestStart) continue;
    sources.set(a.clipId, file.slice(begin, begin + a.size));
  }
  return { manifest, sources };
}

test('projeto salvo com a identidade abre na leitura antiga (o campo é ignorado) e o antigo abre na nova', async () => {
  const file = new File([fs.readFileSync(vss)], 'Show.vss');
  const fresh = await saver.readPackage(file, () => {});
  const old = await oldReader(file);
  assert.ok(old.manifest.assets.some((a) => typeof a.sid === 'string'), 'o arquivo tem o campo novo');
  assert.deepEqual([...old.sources.keys()].sort(), [...fresh.sources.keys()].sort());
  for (const [id, blob] of old.sources) {
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), Buffer.from(await fresh.sources.get(id).arrayBuffer()), `${id}: mesmos bytes`);
  }
  // o antigo (sem o campo) na leitura nova: abre igual e nada é adotado
  const bytes = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) % 251);
  const manifest = { projectName: 'Velho', tracks: [], songs: [], clips: [], assets: [{ clipId: 'c1', path: 'x.wav', offset: 0, size: bytes.length }] };
  const mb = Buffer.from(JSON.stringify(manifest));
  const pkg = Buffer.concat([Buffer.from(VSC_MAGIC), bytes, mb, Buffer.from(packageTrailer(VSC_MAGIC.length + bytes.length, mb.length))]);
  const loaded = await saver.readPackage(new File([pkg], 'Velho.vss'), () => {});
  assert.deepEqual(Buffer.from(await loaded.sources.get('c1').arrayBuffer()), Buffer.from(bytes));
  assert.equal(cache.knownSourceId(loaded.sources.get('c1')), null, 'sem o campo: confere o arquivo como sempre');
  // campo estragado (tamanho errado, lixo, número): ignorado, sem erro
  for (const sid of [`4999:${'a'.repeat(16)}`, 'qualquer coisa', 123, `5000:${cache.UNREADABLE_SOURCE}1`]) {
    const m2 = Buffer.from(JSON.stringify({ ...manifest, assets: [{ ...manifest.assets[0], sid }] }));
    const p2 = Buffer.concat([Buffer.from(VSC_MAGIC), bytes, m2, Buffer.from(packageTrailer(VSC_MAGIC.length + bytes.length, m2.length))]);
    const l2 = await saver.readPackage(new File([p2], 'Estragado.vss'), () => {});
    assert.equal(cache.knownSourceId(l2.sources.get('c1')), null, `sid ${sid} não vale`);
  }
});

test('⌘S sem mudança continua "Nada mudou" quando a identidade de um áudio é lida depois do salvar; vai junto no próximo salvar de verdade', async () => {
  const file2 = path.join(dir, 'Show2.vss');
  fakeDesktop(file2);
  // um áudio ainda sem a identidade lida na hora de salvar (Blob novo, mesmo conteúdo)
  const src0 = lib.getClipSource('b-s4');
  lib.registerClipSource('b-s4', 's4', new Blob([await src0.arrayBuffer()]));
  assert.equal(sourceIdOf('b-s4'), null);
  await saver.saveProjectAsPackage(projectState(), 'Show2', () => {});
  const sidOf = () => manifestOf(file2).assets.find((a) => a.clipId === 'b-s4').sid;
  assert.equal(sidOf(), undefined, 'gravado sem a identidade');
  assert.equal(sourceIdOf('b-s4'), null, 'o pedaço novo também não tem');
  const target = { kind: 'path', path: file2, name: 'Show2.vss' };
  const stat = () => { const s = fs.statSync(file2); return [s.size, s.mtimeMs]; };
  assert.equal((await saver.quickSave(projectState(), target, () => {})).unchanged, true, 'nada mudou');
  // a janela do Controle de volume confere o arquivo depois do salvar
  await cache.identifySource(lib.getClipSource('b-s4'));
  assert.notEqual(sourceIdOf('b-s4'), null);
  const was = stat();
  const again = await saver.quickSave(projectState(), target, () => {});
  assert.equal(again.unchanged, true, 'a identidade lida depois não é mudança: "Nada mudou"');
  assert.deepEqual(stat(), was, 'o arquivo não foi regravado');
  assert.equal(sidOf(), undefined);
  // o próximo salvar de verdade leva a identidade junto
  const real = await saver.quickSave(projectState({ lyricMaps: { s4: [{ id: 'l', time: 1, text: 'nova' }] } }), target, () => {});
  assert.notEqual(real.unchanged, true);
  assert.equal(sidOf(), sourceIdOf('b-s4'));
  assert.equal((await saver.quickSave(projectState({ lyricMaps: { s4: [{ id: 'l', time: 1, text: 'nova' }] } }), target, () => {})).unchanged, true);
});

// ================================================================ o tom não é refeito por ajuste de volume

test('assinatura do tom sem ganho: não muda com o ganho nem com o limitador; muda com corte, posição, mudo e clipe novo', async () => {
  const { loudnessStructure, loudnessSignature } = await import('@/lib/songLevel');
  const ts = [{ id: 'teclado', parentId: null }];
  lib.registerClipSource('k1', 'k', new Blob([new Uint8Array(1000)]));
  const base = [{ id: 'k1', trackId: 'teclado', songId: 'k', startTime: 0, trimStart: 0, trimEnd: 0, gain: 1, mute: false }];
  const s0 = loudnessStructure('k', base, ts);
  assert.equal(loudnessStructure('k', [{ ...base[0], gain: 2.26 }], ts), s0, 'ganho do Controle de volume');
  assert.notEqual(loudnessSignature('k', [{ ...base[0], gain: 2.26 }], ts), loudnessSignature('k', base, ts), 'a do IGUALAR muda');
  // limitado: o arquivo do clipe é a versão; a estrutura usa o tamanho do original
  lib.registerClipSource('k1', 'k', new Blob([new Uint8Array(3333)]));
  const limited = [{ ...base[0], gain: 1.4, volumeLimit: { orig: `1000:${'b'.repeat(16)}`, key: 'lim-1', units: {} } }];
  assert.equal(loudnessStructure('k', limited, ts), s0, 'limitador');
  lib.registerClipSource('k1', 'k', new Blob([new Uint8Array(1000)]));
  assert.notEqual(loudnessStructure('k', [{ ...base[0], trimStart: 1 }], ts), s0, 'corte');
  assert.notEqual(loudnessStructure('k', [{ ...base[0], startTime: 2 }], ts), s0, 'posição');
  assert.notEqual(loudnessStructure('k', [{ ...base[0], mute: true }], ts), s0, 'mudo');
  lib.registerClipSource('k2', 'k', new Blob([new Uint8Array(10)]));
  assert.notEqual(loudnessStructure('k', [...base, { ...base[0], id: 'k2' }], ts), s0, 'clipe novo');
});

// o vigia do tom está num arquivo em que outra correção ainda trabalha: este teste passa a valer
// quando ele usar a assinatura sem ganho (pendência descrita na entrega)
const watcherSrc = read('src/lib/songKeyWatcher.ts');
const WATCHER_READY = /loudnessStructure\(/.test(watcherSrc);
test('IA de tom: ajuste de volume não refaz o tom; a assinatura antiga vale; mudar o corte refaz', {
  skip: WATCHER_READY ? false : 'pendente: songKeyWatcher.ts ainda compara pela assinatura com ganho',
}, async () => {
  const { loudnessSignature } = await import('@/lib/songLevel');
  const { startSongKeyWatcher } = await import('@/lib/songKeyWatcher');
  const calls = [];
  globalThis.__detect = async (song) => { calls.push(song.id); return { key: 'G', confident: true }; };
  const st0 = store.getState();
  const kClips = [
    { id: 'kt1', trackId: 'teclado', songId: 'k', startTime: 0, duration: 4, gain: 1, trimStart: 0, trimEnd: 0 },
    { id: 'kt2', trackId: 'teclado', songId: 'kold', startTime: 0, duration: 4, gain: 1, trimStart: 0, trimEnd: 0 },
  ];
  lib.registerClipSource('kt1', 'k', new Blob([new Uint8Array(500)]));
  lib.registerClipSource('kt2', 'kold', new Blob([new Uint8Array(600)]));
  // só as duas músicas do teste no vigia; a "kold" já tem o tom guardado pela assinatura antiga (com ganho)
  store.setState({
    songs: [{ id: 'k', name: 'K' }, { id: 'kold', name: 'Velha' }],
    playlist: [{ songId: 'k', order: 0 }, { songId: 'kold', order: 1 }],
    clips: kClips,
    songKeys: { kold: { key: 'D', sig: loudnessSignature('kold', kClips, st0.tracks) } },
  });
  const off = startSongKeyWatcher();
  try {
    assert.ok(await until(() => store.getState().songKeys.k?.key === 'G'), 'detecta o tom');
    await sleep(300);
    assert.deepEqual(calls, ['k'], 'a assinatura antiga vale: não refaz');
    // o Aplicar do Controle de volume muda só o ganho (e o limitador)
    store.setState((s) => ({ clips: s.clips.map((c) => ({ ...c, gain: 2.3 })) }));
    await sleep(300);
    assert.deepEqual(calls, ['k'], 'ganho não refaz o tom');
    store.setState((s) => ({ clips: s.clips.map((c) => (c.id === 'kt1' ? { ...c, trimStart: 1 } : c)) }));
    assert.ok(await until(() => calls.length === 2), 'corte refaz');
    assert.equal(store.getState().songKeys.kold.key, 'D');
  } finally {
    off();
    store.setState({ songs: st0.songs, playlist: st0.playlist, clips: st0.clips });
  }
});
