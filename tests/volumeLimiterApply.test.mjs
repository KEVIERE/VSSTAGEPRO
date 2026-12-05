// Controle de volume de ponta a ponta: applyVolumeTarget (src/lib/volumeLimiterRun.ts) com o vigia
// das versões (volumeVariants.ts), as ações de verdade do store (lidas de src/store.ts, num zustand
// + zundo) e áudio sintético em WAV. Critério de pronto do dono, num projeto parecido com o dele:
// - depois do alvo, toda música marcada fica no alvo ± 0,2 LU (menos a do teto de 3 dB, que fica
//   abaixo só pelo que passou, com aviso e o trecho) e nenhuma que subiu passa de -1 dBTP;
// - descer nunca limita; o limitador só entra na música que passaria e só nos picos;
// - Desfazer, Refazer, Voltar ao original e outro alvo partem do original (nunca limita duas vezes),
//   inclusive depois de salvar e abrir de novo e de restaurar um backup;
// - mexer no ganho do clipe à mão depois de aplicar: aplicar de novo volta ao alvo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, stripTypeScriptTypes } from 'node:module';
import { createStore } from 'zustand/vanilla';
import { temporal } from 'zundo';

const SRC = new URL('../src/', import.meta.url).href;
const STUBS = {
  '@/store': 'export const useStore = globalThis.__store;',
  '@/lib/audioEngine': 'export const audioEngine = { isRunning: () => false, invalidatePrepared: () => {} };',
  '@/lib/audioDecoder': 'export const deviceSampleRate = () => 48000;',
  '@/lib/audioLibrary': [
    'const sources = new Map(); const cleared = [];',
    'export const getClipSource = (id) => sources.get(id) ?? null;',
    'export const registerClipSource = (id, songId, blob) => { sources.set(id, blob); };',
    'export const dropClipBuffer = () => {};',
    'export const getClipAudio = () => null;',
    'export const putClipAudio = () => {};',
    'export const onAudioLibraryCleared = (fn) => { cleared.push(fn); };',
    'export const clearAudioLibrary = () => { sources.clear(); cleared.forEach((f) => f()); };',
  ].join('\n'),
  '@/lib/readyStore': 'export const setSourceTagResolver = () => {}; export const tagSource = () => {};',
  '@/lib/backgroundGate': 'export const acquireBackgroundTurn = async () => ({ release() {}, shouldStop: () => false, stale: () => false, expired: () => false }); export const backgroundWaitReason = () => null;',
  '@/lib/yieldToUi': 'export const yieldToUi = () => Promise.resolve();',
  '@/lib/trackLevelAnalyzer': 'export const makeReader = (...a) => globalThis.__makeReader(...a);',
};
register('data:text/javascript,' + encodeURIComponent(`
const SRC = ${JSON.stringify(SRC)};
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(spec, ctx, next) {
  if (Object.prototype.hasOwnProperty.call(STUBS, spec)) return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[spec]), shortCircuit: true };
  if (spec.startsWith('@/')) return { url: SRC + spec.slice(2) + '.ts', shortCircuit: true };
  return next(spec, ctx);
}`));

const SR = 48000;
const SEC = 8;
const UNIT = 'track-violoes';
const toDb = (g) => 20 * Math.log10(g);
const db = (v) => Math.pow(10, v / 20);

// ---------------------------------------------------------------- áudio em WAV

function wav(chs, bits) {
  const n = chs[0].length;
  const k = chs.length;
  const bytes = bits / 8;
  const buf = new ArrayBuffer(44 + n * k * bytes);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * k * bytes, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, k, true); v.setUint32(24, SR, true);
  v.setUint32(28, SR * k * bytes, true); v.setUint16(32, k * bytes, true); v.setUint16(34, bits, true);
  str(36, 'data'); v.setUint32(40, n * k * bytes, true);
  let p = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < k; c++) { v.setInt16(p, chs[c][i], true); p += 2; }
  return new Blob([buf], { type: 'audio/wav' });
}

const decoded = new WeakMap();
/** Canais de um WAV de 16 ou 24 bits (o original ou a versão do limitador). */
async function pcmOf(blob) {
  assert.ok(blob, 'clipe sem áudio');
  if (decoded.has(blob)) return decoded.get(blob);
  const u8 = new Uint8Array(await blob.arrayBuffer());
  const v = new DataView(u8.buffer);
  let p = 12;
  let k = 2;
  let bits = 16;
  let at = -1;
  let size = 0;
  while (p + 8 <= u8.length) {
    const id = String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);
    const len = v.getUint32(p + 4, true);
    if (id === 'fmt ') { k = v.getUint16(p + 10, true); bits = v.getUint16(p + 22, true); }
    if (id === 'data') { at = p + 8; size = len; break; }
    p += 8 + len + (len & 1);
  }
  assert.ok(at > 0, 'WAV sem dados');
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

// ---------------------------------------------------------------- store e módulos

const vm = await import('../src/lib/volumeMatch.ts');
const { buildPlan, unitContext, windowRequests } = await import('../src/lib/trackLevelCore.ts');
const { createMixMeter } = await import('../src/lib/trackLevelRun.ts');

const storeSrc = readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8');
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
  { id: UNIT, name: 'Violões', volume: 1, pan: 0, children: ['violao-1'] },
  { id: 'violao-1', name: 'Violão 1', parentId: UNIT, volume: 1, pan: 0 },
];
const SONGS = [
  // nome, loudness do corpo (no plano), pico do trecho alto (dBTP na saída), onde
  { id: 's1', name: 'Bloco Evidências', body: -20.3, peak: -2, at: 4 },
  { id: 's2', name: 'Guia alta', body: -16, peak: -0.2, at: 2 },
  { id: 's3', name: 'Solo', body: -25, peak: -3, at: 5 },
  { id: 's4', name: 'Balada', body: -18.6, peak: -10, at: 3 },
  { id: 's5', name: 'Quente que desce', body: -17.4, peak: -0.3, at: 6 },
];
const clipOf = (s) => ({
  id: `c-${s.id}`, trackId: 'violao-1', songId: s.id, startTime: 0, duration: SEC, gain: 1,
  name: `Violões ${s.name}`, fileName: `${s.id}.wav`, waveformPeaks: [0.5, 0.5, 0.5],
});

const store = createStore(temporal((set, get) => {
  const body = stripTypeScriptTypes(`({\n${ACTIONS.map((n) => extractAction(storeSrc, n)).join(',\n')}\n})`);
  const build = new Function('set', 'get', 'applyVolumeTargetChanges', 'clearVolumeUnitsInClips', `return ${body};`);
  return {
    tracks, songs: SONGS.map((s) => ({ id: s.id, name: s.name, duration: SEC })), clips: SONGS.map(clipOf),
    trackLoudness: {}, trackLevelTargets: {}, trackLevelOriginals: {}, lrMasterActive: false,
    transport: { isPlaying: false, currentSongId: null }, importProgress: null,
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

/** A saída da pasta como o programa mede (plano, ganhos e o áudio de agora de cada clipe). */
async function measure(songId, clips = store.getState().clips, srcOf = (id) => lib.getClipSource(id)) {
  const plan = buildPlan(unitContext(tracks, UNIT, false), songId, clips, SR);
  const meter = createMixMeter(plan);
  for (let w = 0; w < plan.windows; w++) {
    const parts = [];
    for (const q of windowRequests(plan, w)) {
      const chs = await pcmOf(srcOf(q.clipId));
      parts.push({ clip: q.clip, local: q.local, offset: q.offset, frames: q.frames, data: chs.map((ch) => ch.slice(q.srcFrame, q.srcFrame + q.frames)) });
    }
    meter.window(w, parts);
  }
  const r = meter.result();
  return { lufs: r.lufsS, peak: toDb(r.peakS) };
}

// cada música: ruído de violão no loudness pedido e um trecho bem mais alto (o "solo") no pico pedido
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
const originals = new Map();
for (const [i, s] of SONGS.entries()) {
  const n = SEC * SR;
  const L = noise(n, 11 + i * 7);
  const R = noise(n, 12 + i * 7);
  const clip = clipOf(s);
  const probe = wav([int16(L.map((v) => v * 0.1)), int16(R.map((v) => v * 0.1))], 16);
  const m0 = await measure(s.id, [clip], () => probe);
  const k = 0.1 * db(s.body - m0.lufs);
  const planGain = buildPlan(unitContext(tracks, UNIT, false), s.id, [clip], SR).clips[0].gain;
  const amp = db(s.peak) / planGain;
  const at = s.at * SR;
  const burst = (x) => {
    const y = x.map((v) => v * k);
    for (let j = 0; j < Math.round(0.025 * SR); j++) y[at + j] = amp * Math.sin((2 * Math.PI * 1000 * j) / SR);
    return y;
  };
  const blob = wav([int16(burst(L)), int16(burst(R))], 16);
  originals.set(clip.id, blob);
  lib.registerClipSource(clip.id, s.id, blob);
}

const run = await import('@/lib/volumeLimiterRun');
const hooks = await import('@/lib/projectHooks');
await import('@/lib/volumeVariants');
const { loudnessStructure } = await import('@/lib/songLevel');

const base = new Map();
for (const s of SONGS) base.set(s.id, await measure(s.id));

const target = (value) => ({ value, mode: 'lufs', format: 'stereo', at: 0 });
const apply = (value, songs = SONGS.map((s) => ({ songId: s.id }))) => run.applyVolumeTarget({ unitId: UNIT, target: target(value), songs });
const clipIds = SONGS.map((s) => `c-${s.id}`);
const settle = () => new Promise((r) => setTimeout(r, 20));

/** Confere o critério de pronto num alvo: cada música no alvo (ou abaixo só pelo teto) e o pico. */
async function checkTarget(value, report, why) {
  for (const s of SONGS) {
    const r = report.songs.find((x) => x.songId === s.id);
    const now = await measure(s.id);
    const b = base.get(s.id);
    const up = value - b.lufs > 0;
    if (r.capped) {
      assert.ok(r.shortDb > 0.05 && r.notice, `${why} ${s.name}: teto com aviso`);
      assert.match(r.notice, new RegExp(`^Violões da música ${s.name}: `));
      assert.ok(Math.abs(now.lufs - (value - r.shortDb)) <= 0.2, `${why} ${s.name}: ficou onde disse (${now.lufs}, ${value - r.shortDb})`);
    } else {
      assert.ok(Math.abs(now.lufs - value) <= 0.2, `${why} ${s.name}: ${now.lufs.toFixed(2)} LUFS (alvo ${value})`);
    }
    if (up) assert.ok(now.peak <= -1 + 1e-3, `${why} ${s.name}: pico ${now.peak.toFixed(3)} dBTP`);
    else assert.ok(now.peak <= b.peak + 1e-3, `${why} ${s.name}: desceu sem subir o pico`);
    // o limitador só entra em quem sobe e passaria
    const c = store.getState().clips.find((x) => x.songId === s.id);
    if (!up) assert.equal(c.volumeLimit, undefined, `${why} ${s.name}: descer nunca limita`);
  }
}

test('projeto como o do dono: todas no alvo, a do solo no teto com aviso, nenhuma que subiu passa de -1 dBTP', async () => {
  // o projeto parecido com o do dono
  assert.ok(base.get('s1').lufs > -21 && base.get('s1').lufs < -19 && Math.abs(base.get('s1').peak - -2) < 0.6, JSON.stringify(base.get('s1')));
  const struct = loudnessStructure('s1', store.getState().clips, tracks);
  const report = await apply(-18);
  assert.equal(report.applied, true);
  assert.equal(report.stopped, null);
  await checkTarget(-18, report, '-18');
  const by = Object.fromEntries(report.songs.map((r) => [r.songId, r]));
  assert.equal(by.s1.status, 'limited');
  assert.equal(by.s1.capped, false);
  assert.equal(by.s3.capped, true, 'o solo passaria 3 dB do teto da redução');
  assert.match(by.s3.notice, /trecho bem mais alto em 0:05 \(solo\?\)/);
  assert.equal(by.s2.status, 'gain');
  assert.equal(by.s5.status, 'gain', 'a quente que desce só desce');
  for (const r of report.songs) if (r.notice) assert.doesNotMatch(r.notice, /—/);
  // o áudio limitado é outro arquivo (WAV 24 bits); o original fica guardado
  const c1 = store.getState().clips.find((c) => c.id === 'c-s1');
  assert.ok(c1.volumeLimit);
  assert.notEqual(lib.getClipSource('c-s1'), originals.get('c-s1'));
  // para o IGUALAR, o limitador é como um ajuste de ganho: a estrutura da música não muda
  assert.equal(loudnessStructure('s1', store.getState().clips, tracks), struct);
});

test('aplicar o mesmo alvo de novo não mexe; Desfazer volta o áudio e o ganho originais; Refazer volta o limitado', async () => {
  const after = await measure('s1');
  const again = await apply(-18);
  assert.ok(again.songs.every((r) => r.status === 'unchanged'), JSON.stringify(again.songs.map((r) => r.status)));
  store.temporal.getState().undo();
  await settle();
  for (const s of SONGS) {
    assert.equal(lib.getClipSource(`c-${s.id}`), originals.get(`c-${s.id}`), `${s.name}: o arquivo original`);
    const now = await measure(s.id);
    assert.ok(Math.abs(now.lufs - base.get(s.id).lufs) < 1e-6 && Math.abs(now.peak - base.get(s.id).peak) < 1e-6, `${s.name}: como antes`);
  }
  store.temporal.getState().redo();
  await settle();
  const redo = await measure('s1');
  assert.ok(Math.abs(redo.lufs - after.lufs) < 1e-6 && Math.abs(redo.peak - after.peak) < 1e-6);
});

test('outro alvo parte sempre do original: nunca limita duas vezes, e a mesma conta dá a mesma versão', async () => {
  const key18 = store.getState().clips.find((c) => c.id === 'c-s1').volumeLimit.key;
  // -20: Bloco Evidências mal sobe, não passa mais do teto: volta ao arquivo original, só com ganho
  const r20 = await apply(-20);
  await checkTarget(-20, r20, '-20');
  assert.equal(store.getState().clips.find((c) => c.id === 'c-s1').volumeLimit, undefined);
  assert.equal(lib.getClipSource('c-s1'), originals.get('c-s1'));
  // -16 e de volta a -18: a versão de -18 é a mesma de antes (a conta sai do original)
  await checkTarget(-16, await apply(-16), '-16');
  const r18 = await apply(-18);
  await checkTarget(-18, r18, '-18 de novo');
  assert.equal(store.getState().clips.find((c) => c.id === 'c-s1').volumeLimit.key, key18);
});

test('ganho do clipe mexido à mão depois de aplicar: aplicar de novo volta ao alvo', async () => {
  store.setState((s) => ({ clips: s.clips.map((c) => (c.id === 'c-s1' ? vm.withManualGain(c, c.gain * db(-3)) : c)) }));
  const moved = await measure('s1');
  assert.ok(moved.lufs < -20.5);
  const r = await apply(-18, [{ songId: 's1' }]);
  assert.notEqual(r.songs[0].status, 'unchanged');
  const now = await measure('s1');
  assert.ok(Math.abs(now.lufs - -18) <= 0.2, `${now.lufs}`);
  assert.ok(now.peak <= -1 + 1e-3, `${now.peak}`);
  // o ganho à mão vira o novo original; de volta ao ganho de antes (1) para os próximos passos
  store.setState((s) => ({ clips: s.clips.map((c) => (c.id === 'c-s1' ? vm.withManualGain(c, 1) : c)) }));
  await apply(-18, [{ songId: 's1' }]);
  const back = await measure('s1');
  assert.ok(Math.abs(back.lufs - -18) <= 0.2, `${back.lufs}`);
});

test('"IGUALAR MESMO ASSIM" na música do solo: chega ao alvo, sem passar de -1 dBTP', async () => {
  const r = await apply(-18, [{ songId: 's3', force: true }]);
  assert.equal(r.songs[0].capped, false);
  assert.equal(r.songs[0].forced, true);
  const now = await measure('s3');
  assert.ok(Math.abs(now.lufs - -18) <= 0.2, `${now.lufs}`);
  assert.ok(now.peak <= -1 + 1e-3, `${now.peak}`);
});

/** Salvar: o manifesto das partes de fora, o áudio de cada clipe e os arquivos do Controle de volume. */
function save() {
  const st = store.getState();
  const manifest = Object.assign({}, ...hooks.projectExtras().map((x) => x.manifest()));
  const files = new Map();
  // no arquivo salvo cada áudio é outro Blob (um pedaço do pacote), com o mesmo conteúdo
  for (const c of st.clips) files.set(c.id, lib.getClipSource(c.id).slice(0));
  for (const a of hooks.projectExtras().flatMap((x) => x.assets())) files.set(a.id, a.current().slice(0));
  return { manifest: JSON.parse(JSON.stringify(manifest)), clips: JSON.parse(JSON.stringify(st.clips)), files, st: { trackLevelTargets: st.trackLevelTargets, trackLevelOriginals: st.trackLevelOriginals, trackLoudness: st.trackLoudness } };
}

/** Abrir: como applyLoadedProject (limpa a biblioteca, troca o estado, registra o áudio e chama as partes de fora). */
function reopen(saved) {
  lib.clearAudioLibrary();
  store.setState({ clips: saved.clips, ...saved.st });
  store.temporal.getState().clear();
  for (const c of store.getState().clips) lib.registerClipSource(c.id, c.songId, saved.files.get(c.id));
  hooks.projectExtras().forEach((x) => x.loaded(saved.manifest, saved.files));
}

test('salvar e abrir: o áudio limitado volta igual, e Voltar ao original devolve o original e o ganho', async () => {
  const before = new Map();
  for (const s of SONGS) before.set(s.id, await measure(s.id));
  reopen(save());
  await settle();
  for (const s of SONGS) {
    const now = await measure(s.id);
    assert.ok(Math.abs(now.lufs - before.get(s.id).lufs) < 1e-6, `${s.name}: o mesmo som depois de abrir`);
  }
  store.getState().clearVolumeMatch(clipIds, [UNIT]);
  await settle();
  for (const s of SONGS) {
    const now = await measure(s.id);
    const b = base.get(s.id);
    assert.equal(store.getState().clips.find((c) => c.songId === s.id).volumeLimit, undefined);
    assert.ok(Math.abs(now.lufs - b.lufs) < 1e-6 && Math.abs(now.peak - b.peak) < 1e-6, `${s.name}: original depois de abrir (${now.lufs} vs ${b.lufs})`);
  }
  // e o alvo de novo, depois de abrir, sai do original
  await checkTarget(-18, await apply(-18), '-18 depois de abrir');
});

test('salvar com a troca esperando a música parar: ao abrir, a troca termina com o original certo', async () => {
  // a música 1 tocando: voltar ao original fica para quando ela parar
  store.setState({ transport: { isPlaying: true, currentSongId: 's1' } });
  store.getState().clearVolumeMatch(['c-s1'], [UNIT]);
  await settle();
  assert.notEqual(lib.getClipSource('c-s1'), originals.get('c-s1'), 'ainda toca a versão');
  const saved = save();
  store.setState({ transport: { isPlaying: false, currentSongId: null } });
  reopen(saved);
  await settle();
  const now = await measure('s1');
  const b = base.get('s1');
  assert.ok(Math.abs(now.lufs - b.lufs) < 1e-6 && Math.abs(now.peak - b.peak) < 1e-6, `o original (${now.lufs} vs ${b.lufs})`);
});

test('restaurar um backup: o registro e o áudio de cada clipe voltam; Voltar ao original continua funcionando', async () => {
  await apply(-18);
  const limitedClips = JSON.parse(JSON.stringify(store.getState().clips));
  const sources = new Map(store.getState().clips.map((c) => [c.id, lib.getClipSource(c.id)]));
  // como restoreProjectBackup: guarda, limpa a biblioteca (loadProject), devolve o áudio por clipe
  const putBack = hooks.projectExtras().map((x) => x.snapshot?.()).filter(Boolean);
  lib.clearAudioLibrary();
  store.setState({ clips: limitedClips });
  for (const [id, b] of sources) lib.registerClipSource(id, id.slice(2), b);
  putBack.forEach((f) => f());
  await settle();
  // o backup volta com o som de antes (as versões que cada clipe já tinha)
  const s1 = await measure('s1');
  assert.ok(Math.abs(s1.lufs - -18) <= 0.2 && s1.peak <= -1 + 1e-3, `${s1.lufs} ${s1.peak}`);
  store.getState().clearVolumeMatch(clipIds, [UNIT]);
  await settle();
  for (const s of SONGS) {
    const now = await measure(s.id);
    const b = base.get(s.id);
    assert.ok(Math.abs(now.lufs - b.lufs) < 1e-6 && Math.abs(now.peak - b.peak) < 1e-6, `${s.name}: o original voltou (${now.lufs} vs ${b.lufs})`);
  }
});
