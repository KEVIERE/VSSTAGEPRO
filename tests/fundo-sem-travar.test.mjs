// Trabalho de fundo sem travar a tela (05/12): a música tocava pela playlist, o dono abriu o Modo
// Show e a tela deu uma travadinha. Era a IA de tom, que seguia até o fim da música depois do Play,
// com pedaços de 0,25 a 1,7 s na tela (conversão do clipe inteiro, soma da música inteira).
// Aqui fica travado:
// - o render (exportação, LR, medidas) sai IGUAL ao de antes, amostra por amostra, num projeto
//   sintético (o "antes" é o algoritmo antigo, congelado neste arquivo);
// - o contexto de cada clipe vai só até o fim dele e a soma só cobre o trecho dele;
// - cancelar no meio para no próximo pedaço;
// - a IA de tom recebe o cancelamento e, parada pelo Play, não vira falha (analisa de novo);
// - os pedaços cedem a vez ao laço de eventos;
// - passar do tempo máximo da vez é dito pelo portão (expired), não por um relógio do vigia, e
//   vira falha no tom, no volume igual e no total do Controle de volume (não refaz sem fim);
// - com o worker de análise caído, volume igual e tom esperam outro worker, nunca a tela.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';

const SRC = new URL('../src/', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`
const SRC = ${JSON.stringify(SRC)};
const stubs = {
  '@/store': \`
    const listeners = new Set();
    const g = globalThis;
    export const useStore = {
      getState: () => g.__state,
      setState: (patch) => {
        const prev = g.__state;
        g.__state = { ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) };
        listeners.forEach((l) => l(g.__state, prev));
      },
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    };\`,
  '@/lib/audioEngine': \`
    import { faderToGain } from '\${SRC}lib/faderScale.ts';
    export { faderToGain };
    export const MAGIC_SUM_GAIN = 0.5;
    const NON = new Set(['track-bateria', 'track-percussoes', 'track-click', 'track-maestro']);
    const chain = (t, all) => { const out = []; while (t) { out.push(t); t = t.parentId ? all.find((x) => x.id === t.parentId) : undefined; } return out; };
    export const isMelodicTrack = (t, all) => !chain(t, all).some((x) => NON.has(x.id));
    export const channelGainFor = (t, all, v) => (chain(t, all).some((x) => x.mute) ? 0 : faderToGain(v));
    export const clipGainFor = (c) => (c.mute ? 0 : (c.gain ?? 1));
    export const createSafetyLimiter = (ctx) => ctx.createGain();
    export const audioEngine = { isRunning: () => !!globalThis.__engine.running, isSettling: () => false, getOutputSinkId: () => '' };\`,
  '@/lib/audioDecoder': 'export const decodeBlob = async () => { throw new Error("sem decodificar no teste"); }; export const deviceSampleRate = () => 48000;',
  '@/lib/audioAnalysis': \`
    export const analyzeLoudness = async (buf, step) => { globalThis.__analisado = { buf, step }; return { lufs: -14, peak: -1 }; };
    export const analyzeKey = async (buf, step) => { globalThis.__analisado = { buf, step }; return { key: 'C', confident: true }; };\`,
  '@/lib/antiClip': 'export const antiClipActive = (t) => !!t?.antiClip;',
  '@/lib/exportTarget': 'export class DiskFullError extends Error {}; export const openFileTarget = async () => null; export const openFolderTarget = async () => null;',
  '@/lib/songLevel': \`
    export { isFixedLevelTrack } from '\${SRC}lib/levelTarget.ts';
    export const songLevelGain = () => 1;
    export const RENDER_VERSION = 2;
    // __sigCostMs: a assinatura custa tempo de verdade (o vigia marcava o início depois dela)
    export const loudnessSignature = (id) => {
      const ms = globalThis.__sigCostMs || 0;
      const t0 = performance.now();
      while (performance.now() - t0 < ms);
      return 'sig-' + id;
    };
    export const loudnessStructure = (id) => 'est-' + id;
    const mine = (st, id) => (st.songLoudness?.[id]?.sig === 'sig-' + id ? st.songLoudness[id] : null);
    export const validLoudness = mine;
    export const usableLoudness = mine;\`,
  '@/lib/supabaseClient': 'export const supabase = {};',
  '@/lib/localNetwork': 'export const isLocalClient = () => false;',
  '@/lib/localClientApi': 'export const localProducerPost = async () => ({});',
};
const LAME = ${JSON.stringify(new URL('../node_modules/@breezystack/lamejs/dist/lamejs.js', import.meta.url).href)};
// os vigias (tom, volume igual e o total do Controle de volume) recebem medidas falsas; o resto
// do teste usa o bounceEngine de verdade
const fakeBounce = 'export const detectSongKey = (...a) => globalThis.__detect(...a); export const measureSongLoudness = (...a) => globalThis.__measure(...a);';
const WATCHERS = ['/songKeyWatcher.ts', '/songLevelWatcher.ts', '/songTotals.ts'];
export async function resolve(spec, ctx, next) {
  if (spec === '@/lib/bounceEngine' && WATCHERS.some((w) => (ctx.parentURL || '').endsWith(w))) {
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fakeBounce) };
  }
  if (stubs[spec]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  if (spec === '@breezystack/lamejs') return { shortCircuit: true, url: LAME };
  if (spec.startsWith('@/')) {
    const rest = spec.slice(2);
    return next(SRC + rest + (/\\.(js|ts)$/.test(rest) ? '' : '.ts'), ctx);
  }
  return next(spec, ctx);
}
`));

// ---------------------------------------------------------------- Web Audio falso (determinístico)
// Grafo avaliado por inteiro, em 32 bits a cada nó. O que importa aqui: o render de [0, n) não
// depende do tamanho do contexto e fora do trecho do clipe a saída é 0, como no Web Audio.

const SR = 48000;

class FakeAudioBuffer {
  constructor({ length, numberOfChannels, sampleRate }) {
    this.length = length;
    this.numberOfChannels = numberOfChannels;
    this.sampleRate = sampleRate;
    this.ch = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  get duration() { return this.length / this.sampleRate; }
  getChannelData(c) { return this.ch[c]; }
  copyToChannel(src, c, offset = 0) {
    const n = Math.max(0, Math.min(src.length, this.length - offset));
    this.ch[c].set(src.subarray(0, n), offset);
  }
}

class FakeParam {
  constructor(v) { this.value = v; this.events = []; }
  setValueAtTime(v, t) { this.events.push({ t, v, ramp: false }); return this; }
  linearRampToValueAtTime(v, t) { this.events.push({ t, v, ramp: true }); return this; }
  at(time) {
    if (this.events.length === 0) return this.value;
    let prev = null;
    for (const e of this.events) {
      if (e.t <= time) { prev = e; continue; }
      if (e.ramp && prev) return prev.v + (e.v - prev.v) * ((time - prev.t) / (e.t - prev.t));
      break;
    }
    return prev ? prev.v : this.value;
  }
}

class FakeNode {
  constructor(ctx) {
    this.ctx = ctx;
    this.ins = [];
    this.channelCount = 2;
    this.channelCountMode = 'max';
    this.channelInterpretation = 'speakers';
    this.cache = null;
  }
  connect(dest, output = 0, input = 0) { dest.ins.push({ node: this, output, input }); return dest; }
  disconnect() {}
  inputMix() {
    const n = this.ctx.length;
    const parts = this.ins.map((c) => c.node.out());
    let chans = parts.reduce((m, p) => Math.max(m, p.length), 1);
    if (this.channelCountMode === 'explicit') chans = this.channelCount;
    else if (this.channelCountMode === 'clamped-max') chans = Math.min(chans, this.channelCount);
    const res = Array.from({ length: chans }, () => new Float32Array(n));
    for (const p of parts) {
      for (let c = 0; c < chans; c++) {
        const src = p.length === 1 ? p[0] : p[c];
        if (!src) continue;
        const dst = res[c];
        for (let i = 0; i < n; i++) dst[i] += src[i];
      }
    }
    return res;
  }
  out() {
    if (!this.cache) this.cache = this.process();
    return this.cache;
  }
  process() { return this.inputMix(); }
}

class FakeSource extends FakeNode {
  constructor(ctx) {
    super(ctx);
    this.buffer = null;
    this.playbackRate = new FakeParam(1);
    this.when = null;
    this.offset = 0;
  }
  start(when = 0, offset = 0) { this.when = when; this.offset = offset; }
  process() {
    const n = this.ctx.length;
    const b = this.buffer;
    const chs = Array.from({ length: b.numberOfChannels }, () => new Float32Array(n));
    if (this.when === null) return chs;
    const s0 = Math.round(this.when * SR);
    const o0 = Math.round(this.offset * b.sampleRate);
    for (let c = 0; c < b.numberOfChannels; c++) {
      const src = b.getChannelData(c);
      for (let f = Math.max(0, s0); f < n; f++) {
        const k = f - s0 + o0;
        if (k >= src.length) break;
        chs[c][f] = src[k];
      }
    }
    return chs;
  }
}

class FakeGain extends FakeNode {
  constructor(ctx) { super(ctx); this.gain = new FakeParam(1); }
  process() {
    const inp = this.inputMix();
    const g = this.gain;
    const auto = g.events.length > 0;
    return inp.map((ch) => {
      const o = new Float32Array(ch.length);
      for (let i = 0; i < ch.length; i++) o[i] = ch[i] * (auto ? g.at(i / SR) : g.value);
      return o;
    });
  }
}

class FakePanner extends FakeNode {
  constructor(ctx) { super(ctx); this.pan = new FakeParam(0); this.channelCountMode = 'clamped-max'; }
  process() {
    const inp = this.inputMix();
    const p = Math.max(-1, Math.min(1, this.pan.value));
    const n = this.ctx.length;
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    if (inp.length === 1) {
      const x = (p + 1) / 2;
      const gl = Math.cos((x * Math.PI) / 2);
      const gr = Math.sin((x * Math.PI) / 2);
      for (let i = 0; i < n; i++) { L[i] = inp[0][i] * gl; R[i] = inp[0][i] * gr; }
    } else {
      const x = p <= 0 ? p + 1 : p;
      const gl = Math.cos((x * Math.PI) / 2);
      const gr = Math.sin((x * Math.PI) / 2);
      for (let i = 0; i < n; i++) {
        if (p <= 0) { L[i] = inp[0][i] + inp[1][i] * gl; R[i] = inp[1][i] * gr; }
        else { L[i] = inp[0][i] * gl; R[i] = inp[1][i] + inp[0][i] * gr; }
      }
    }
    return [L, R];
  }
}

const contexts = [];
class FakeOfflineAudioContext {
  constructor(channels, length, sampleRate) {
    this.length = length;
    this.sampleRate = sampleRate;
    this.destination = new FakeNode(this);
    this.destination.channelCountMode = 'explicit';
    this.destination.channelCount = channels;
    this.rendered = false;
    contexts.push(this);
  }
  createGain() { return new FakeGain(this); }
  createStereoPanner() { return new FakePanner(this); }
  createBufferSource() { return new FakeSource(this); }
  createBuffer(ch, len, sr) { return new FakeAudioBuffer({ length: len, numberOfChannels: ch, sampleRate: sr }); }
  async startRendering() {
    await new Promise((r) => setTimeout(r, 0));
    this.rendered = true;
    const chs = this.destination.out();
    const b = new FakeAudioBuffer({ length: this.length, numberOfChannels: chs.length, sampleRate: this.sampleRate });
    chs.forEach((ch, c) => b.getChannelData(c).set(ch));
    return b;
  }
}

// Worker falso do BPM/tom: "estica" de um jeito fixo (o mesmo nas duas versões)
class FakeWorker {
  constructor() { this.onmessage = null; this.onerror = null; }
  postMessage(msg) {
    const { id, left, right, tempo, pitch } = msg;
    const conv = (ch) => {
      const n = Math.max(1, Math.round(ch.length / tempo));
      const out = new Float32Array(n);
      const k = pitch === 1 ? 1 : 0.9;
      for (let i = 0; i < n; i++) out[i] = (ch[Math.min(ch.length - 1, Math.floor(i * tempo))] / 32767) * k;
      return out;
    };
    const l = conv(left);
    const r = right === left ? l : conv(right);
    setTimeout(() => this.onmessage?.({ data: { id, ok: true, left: l, right: r } }), 1);
  }
  terminate() {}
}

globalThis.AudioBuffer = FakeAudioBuffer;
globalThis.OfflineAudioContext = FakeOfflineAudioContext;
globalThis.Worker = FakeWorker;
// timers longos (worker parado, vigia) não seguram o fim do teste
globalThis.window = {
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (ms >= 1000) t.unref?.(); return t; },
  clearTimeout: (t) => clearTimeout(t),
};
globalThis.__engine = { running: false };
globalThis.__state = {
  transport: { isPlaying: false, currentSongId: null, nextSongId: null },
  loadingSongIds: [],
  importProgress: null,
  magicRoutingActive: false,
  masterAntiClip: true,
  setSongLoading() {},
  setSongIncomplete() {},
};

const { useStore } = await import('@/store');
const engine = await import('@/lib/audioEngine');
const bounce = await import('../src/lib/bounceEngine.ts');
const { processClipAudioAsync, bpmAdjustToAlpha } = await import('../src/lib/timeStretch.ts');
const lib = await import('../src/lib/audioLibrary.ts');
const { limitInPlace, ANTI_CLIP_CEILING } = await import('../src/lib/peakLimiter.js');
const { splitByAntiClip } = await import('../src/lib/antiClipMix.ts');
const { isMedley, medleySlices, isSliceEnabled, sliceParams } = await import('../src/lib/medley.ts');
const { isTimecodeTrackId } = await import('../src/lib/timecode.ts');
const { isFixedLevelTrack } = await import('../src/lib/levelTarget.ts');
const slicer = await import('../src/lib/workSlicer.ts');

// ---------------------------------------------------------------- o algoritmo de antes, congelado
// Cópia do renderSliceOffline/renderOffline de antes desta mudança: um contexto do tamanho da
// música por clipe, soma da música inteira, conversões e limitador de uma vez.

function songLengthAntes(song, clips) {
  const songClips = clips.filter((c) => c.songId === song.id && !isTimecodeTrackId(c.trackId));
  return Math.max(songClips.reduce((m, c) => Math.max(m, c.startTime + lib.clipPlayLength(c)), 0), 1);
}

async function sliceAntes(song, sliceStart, sliceEnd, bpmAdjust, tuner, tracks, clips, o) {
  const { lrMasterActive = false, trackFilter, applyMasterLimiter = false, masterVolume = 0.8, channelLevel = 1, magicOff = false } = o;
  const alpha = bpmAdjustToAlpha(bpmAdjust);
  const sliceDurSec = Math.max(0.05, sliceEnd - sliceStart);
  const totalFrames = Math.max(1, Math.ceil(sliceDurSec * alpha * SR));
  const cents = tuner * 100;
  const respectMuteSolo = !trackFilter;
  const magic = !magicOff && !!useStore.getState().magicRoutingActive;
  const songClips = clips.filter((c) => c.songId === song.id && !isTimecodeTrackId(c.trackId));
  const wanted = [];
  for (const clip of songClips) {
    const clipEnd = clip.startTime + lib.clipPlayLength(clip);
    if (clipEnd <= sliceStart || clip.startTime >= sliceEnd) continue;
    const track = tracks.find((t) => t.id === clip.trackId);
    if (trackFilter && !trackFilter(track)) continue;
    wanted.push({ clip, track });
  }
  const accL = new Float32Array(totalFrames);
  const accR = new Float32Array(totalFrames);
  const renderInto = async (items, dstL, dstR) => {
    for (const { clip, track } of items) {
      const ctx = new OfflineAudioContext(2, totalFrames, SR);
      const clipPlayLen = lib.clipPlayLength(clip);
      const melodic = engine.isMelodicTrack(track, tracks);
      const localStart = Math.max(0, sliceStart - clip.startTime);
      const localEnd = Math.min(clipPlayLen, sliceEnd - clip.startTime);
      if (localEnd - localStart <= 0.0005) continue;
      const c = melodic ? cents : 0;
      const audio = lib.getClipPlayAudio(clip);
      const sr = audio.sampleRate;
      const processing = Math.abs(alpha - 1) >= 1e-3 || Math.abs(c) >= 1;
      const from = Math.max(0, Math.floor((localStart - (processing ? 0.25 : 0)) * sr));
      const to = Math.min(audio.length, Math.max(from + 1, Math.ceil(localEnd * sr)));
      const part = from === 0 && to === audio.length ? audio : { sampleRate: sr, length: to - from, channels: audio.channels.map((ch) => ch.subarray(from, to)) };
      const processed = await processClipAudioAsync(ctx, part, alpha, c);
      const lead = Math.max(0, localStart - from / sr) * alpha;
      const target = track.parentId ? tracks.find((t) => t.id === track.parentId) ?? track : track;
      const gain = ctx.createGain();
      const panner = ctx.createStereoPanner();
      const magicSum = magic && !isTimecodeTrackId(target.id) ? engine.MAGIC_SUM_GAIN : 1;
      const songLevel = isFixedLevelTrack(target.id, tracks) ? 1 : channelLevel;
      gain.gain.value = (respectMuteSolo ? engine.channelGainFor(target, tracks, target.volume) : engine.faderToGain(target.volume)) * magicSum * songLevel;
      panner.pan.value = bounce.effectivePan(target.id, target.pan, lrMasterActive);
      gain.connect(panner);
      panner.connect(ctx.destination);
      const source = ctx.createBufferSource();
      source.buffer = processed;
      const clipGain = ctx.createGain();
      clipGain.channelCount = 2;
      clipGain.channelCountMode = 'explicit';
      const trackVolumeGain = track.parentId ? (respectMuteSolo ? engine.channelGainFor(track, tracks, track.volume) : engine.faderToGain(track.volume)) : 1;
      const baseGain = trackVolumeGain * engine.clipGainFor(clip, songClips);
      bounce.scheduleClipEnvelope(clipGain.gain, clip, baseGain, (clip.startTime - sliceStart) * alpha, clipPlayLen * alpha, alpha);
      source.connect(clipGain);
      if (track.parentId) {
        const clipPan = ctx.createStereoPanner();
        clipPan.pan.value = bounce.effectivePan(track.id, track.pan, lrMasterActive);
        clipGain.connect(clipPan);
        clipPan.connect(gain);
      } else {
        clipGain.connect(gain);
      }
      const when = Math.max(0, (clip.startTime - sliceStart) * alpha);
      const offset = Math.min(lead, Math.max(0, processed.duration - 1 / SR));
      if (offset > 0) source.start(when, offset);
      else source.start(when);
      const rendered = await ctx.startRendering();
      const l = rendered.getChannelData(0);
      const r = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : l;
      const n = Math.min(totalFrames, rendered.length);
      for (let i = 0; i < n; i++) { dstL[i] += l[i]; dstR[i] += r[i]; }
    }
  };
  const { plain, groups } = splitByAntiClip(wanted, ({ track }) => {
    const target = track.parentId ? tracks.find((t) => t.id === track.parentId) ?? track : track;
    return target.antiClip ? target.id : null;
  });
  await renderInto(plain, accL, accR);
  if (groups.length > 0) {
    const chL = new Float32Array(totalFrames);
    const chR = new Float32Array(totalFrames);
    for (const group of groups) {
      chL.fill(0);
      chR.fill(0);
      await renderInto(group, chL, chR);
      limitInPlace([chL, chR], SR, { ceiling: ANTI_CLIP_CEILING });
      for (let i = 0; i < totalFrames; i++) { accL[i] += chL[i]; accR[i] += chR[i]; }
    }
  }
  const mixed = new AudioBuffer({ length: totalFrames, numberOfChannels: 2, sampleRate: SR });
  mixed.copyToChannel(accL, 0);
  mixed.copyToChannel(accR, 1);
  if (!applyMasterLimiter) return mixed;
  const master = new OfflineAudioContext(2, totalFrames, SR);
  const src = master.createBufferSource();
  src.buffer = mixed;
  const makeup = master.createGain();
  makeup.gain.value = engine.faderToGain(masterVolume);
  const limiter = engine.createSafetyLimiter(master);
  src.connect(makeup);
  makeup.connect(limiter);
  limiter.connect(master.destination);
  src.start(0);
  const out = await master.startRendering();
  if (useStore.getState().masterAntiClip) {
    const sides = [out.getChannelData(0), out.getChannelData(1)];
    limitInPlace(sides, SR);
    sides.forEach((ch, c) => out.copyToChannel(ch, c));
  }
  return out;
}

async function renderAntes(song, tracks, clips, o = {}) {
  if (isMedley(song)) {
    const bufs = [];
    for (const s of medleySlices(song).filter(isSliceEnabled)) {
      const p = sliceParams(song, s);
      bufs.push(await sliceAntes(song, s.start, s.end, p.bpmAdjust, p.tuner, tracks, clips, o));
    }
    if (bufs.length === 1) return bufs[0];
    const out = new AudioBuffer({ length: bufs.reduce((s, b) => s + b.length, 0), numberOfChannels: 2, sampleRate: bufs[0].sampleRate });
    let off = 0;
    for (const b of bufs) {
      for (let c = 0; c < Math.min(2, b.numberOfChannels); c++) out.copyToChannel(b.getChannelData(c), c, off);
      off += b.length;
    }
    return out;
  }
  return sliceAntes(song, 0, songLengthAntes(song, clips), song.bpmAdjust || 0, song.tuner || 0, tracks, clips, o);
}

// ---------------------------------------------------------------- projeto sintético

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
function pcm(seconds, channels, amp, seed, freq) {
  const n = Math.round(seconds * SR);
  const r = rng(seed);
  return Array.from({ length: channels }, (_, c) => {
    const a = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const v = freq ? amp * Math.sin((2 * Math.PI * freq * i) / SR + c) : amp * (r() * 2 - 1);
      a[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    }
    return a;
  });
}

const track = (id, over = {}) => ({ id, name: id, volume: 0.8, pan: 0, mute: false, solo: false, parentId: null, ...over });
const TRACKS = [
  track('track-guia'),
  track('track-baixo', { volume: 0.6, pan: -0.3 }),
  track('track-teclado', { pan: 0.2 }),
  track('tec-pad', { volume: 0.7, pan: 0.5, parentId: 'track-teclado' }),
  track('track-violao', { volume: 1, antiClip: true }),
  track('track-bateria'),
];
const clip = (id, trackId, startTime, duration, over = {}) => ({ id, name: id, songId: 's1', trackId, startTime, duration, ...over });
const CLIPS = [
  clip('g1', 'track-guia', 0, 2.0),
  clip('b1', 'track-baixo', 0.35, 1.0, { fadeIn: 0.1, fadeOut: 0.25, fadeCurveOut: 's-curve', gain: 1.2 }),
  clip('k1', 'tec-pad', 1.3, 0.9, { trimStart: 0.1, fadeIn: 0.05, fadeCurveIn: 'exponential' }),
  clip('v1', 'track-violao', 0.2, 1.5),
  clip('v2', 'track-violao', 0.9, 1.2),
  clip('d1', 'track-bateria', 0, 2.4),
];
const AUDIO = {
  g1: pcm(2.0, 1, 0.5, 1, 220),
  b1: pcm(1.0, 2, 0.7, 2, 55),
  k1: pcm(0.9, 2, 0.4, 3),
  v1: pcm(1.5, 2, 0.9, 4, 330),
  v2: pcm(1.2, 1, 0.8, 5, 440),
  d1: pcm(2.4, 1, 0.3, 6),
};
for (const c of CLIPS) {
  const channels = AUDIO[c.id];
  lib.putClipAudio(c.id, 's1', { channels, sampleRate: SR, length: channels[0].length });
}
const SONG = { id: 's1', name: 'S1', bpmAdjust: 0, tuner: 0, duration: 2.5 };
const STATE = { tracks: TRACKS, clips: CLIPS, lrMasterActive: false, masterVolume: 0.8 };

function sameSamples(got, want, label) {
  assert.equal(got.length, want.length, `${label}: tamanho`);
  assert.equal(got.numberOfChannels, want.numberOfChannels, `${label}: canais`);
  let energy = 0;
  for (let c = 0; c < want.numberOfChannels; c++) {
    const x = got.getChannelData(c);
    const y = want.getChannelData(c);
    for (let i = 0; i < y.length; i++) {
      if (x[i] !== y[i]) assert.fail(`${label}: canal ${c}, amostra ${i}: ${x[i]} em vez de ${y[i]}`);
      energy += y[i] * y[i];
    }
  }
  assert.ok(energy > 1, `${label}: o render tem som de verdade`);
}

const unity = TRACKS.map((t) => ({ ...t, volume: 0.8, antiClip: false }));

// ---------------------------------------------------------------- resultado igual

test('LR com limitador do master e anti-clip: igual ao de antes, amostra por amostra', async () => {
  const want = await renderAntes(SONG, TRACKS, CLIPS, { applyMasterLimiter: true });
  contexts.length = 0;
  const got = await bounce.renderLrMasterForSong(SONG, STATE);
  sameSamples(got, want, 'LR');
  // o anti-clip do grupo agiu de verdade (soma do violão passa do teto)
  const peak = Math.max(...want.getChannelData(0).map(Math.abs));
  assert.ok(peak <= 1, 'pico limitado');
  // cada clipe renderiza só até onde ele acaba (o baixo acaba em 1,35 s; a música vai até 2,4 s)
  const total = Math.ceil(2.4 * SR);
  const lengths = contexts.filter((c) => c.rendered && c.length > 1).map((c) => c.length);
  assert.ok(lengths.some((n) => n <= Math.ceil(1.35 * SR) + 256), `contexto do tamanho do clipe: ${lengths}`);
  assert.ok(lengths.every((n) => n <= total));
});

test('volume igual (BPM e tom mudados, passa pelo worker): igual ao de antes', async () => {
  const song = { ...SONG, bpmAdjust: 8, tuner: -2 };
  const isBand = (t) => !isFixedLevelTrack(t.id, unity);
  const want = await renderAntes(song, unity, CLIPS, { trackFilter: isBand, magicOff: true });
  globalThis.__analisado = null;
  await bounce.measureSongLoudness(song, STATE);
  sameSamples(globalThis.__analisado.buf, want, 'volume igual');
  assert.equal(typeof globalThis.__analisado.step, 'function', 'a cópia para o worker também vai em pedaços');
});

test('IA de tom (só melódicas, sem BPM/tom): igual ao de antes', async () => {
  const plain = { ...SONG, bpmAdjust: 0, tuner: 0, medley: undefined };
  const want = await renderAntes(plain, unity, CLIPS, { trackFilter: (t) => engine.isMelodicTrack(t, unity) });
  globalThis.__analisado = null;
  await bounce.detectSongKey(SONG, STATE);
  sameSamples(globalThis.__analisado.buf, want, 'tom');
});

test('medley com fatias de BPM e tom diferentes (e uma desmarcada): igual ao de antes', async () => {
  const song = { ...SONG, medley: [{ start: 0, bpmAdjust: 4 }, { start: 1.1, tuner: 1 }, { start: 1.8, enabled: false }, { start: 2.1, bpmAdjust: -6 }] };
  const want = await renderAntes(song, TRACKS, CLIPS, { applyMasterLimiter: true });
  const got = await bounce.renderLrMasterForSong(song, STATE);
  sameSamples(got, want, 'medley');
});

test('limitador em pedaços: igual ao limitInPlace, bit a bit (estéreo e mono)', async () => {
  const r = rng(9);
  const mk = (n) => Float32Array.from({ length: n }, (_, i) => (r() * 2 - 1) * (i % 7000 < 1500 ? 2.5 : 0.4));
  for (const chans of [2, 1]) {
    const a = Array.from({ length: chans }, () => mk(50_000));
    const b = a.map((ch) => Float32Array.from(ch));
    const g1 = limitInPlace(a, SR, { ceiling: ANTI_CLIP_CEILING });
    const g2 = await bounce.limitInPlaceSliced(b, SR, { ceiling: ANTI_CLIP_CEILING }, slicer.createSlicer());
    assert.equal(g2, g1);
    a.forEach((ch, c) => ch.forEach((v, i) => { if (!Object.is(v, b[c][i])) assert.fail(`canal ${c}, ${i}`); }));
  }
});

test('conversão e soma em pedaços: mesmas contas de antes (clipAudioToBuffer e o laço de soma)', async () => {
  // a conversão que roda de verdade (clipAudioToBufferSliced) contra a de antes, inteira
  const chans = pcm(3, 2, 1, 11);
  const audio = { channels: chans, sampleRate: SR, length: chans[0].length };
  const want = lib.clipAudioToBuffer(audio);
  const got = await lib.clipAudioToBufferSliced(audio, slicer.createSlicer());
  for (let c = 0; c < 2; c++) {
    const x = got.getChannelData(c);
    const y = want.getChannelData(c);
    assert.equal(x.length, y.length);
    y.forEach((v, i) => { if (!Object.is(v, x[i])) assert.fail(`conversão: canal ${c}, ${i}`); });
  }
  const ref = want.getChannelData(0);

  const l = Float32Array.from(ref, (v) => v * 0.3);
  const r = Float32Array.from(ref, (v) => -v * 0.7);
  const a1 = Float32Array.from(ref);
  const a2 = Float32Array.from(ref, (v) => v / 3);
  const b1 = Float32Array.from(a1);
  const b2 = Float32Array.from(a2);
  for (let i = 0; i < a1.length; i++) { a1[i] += l[i]; a2[i] += r[i]; }
  await slicer.addStereo(b1, b2, l, r, 0, b1.length, slicer.createSlicer());
  a1.forEach((v, i) => { if (!Object.is(v, b1[i]) || !Object.is(a2[i], b2[i])) assert.fail(`soma ${i}`); });
});

test('referência do produtor: MP3 igual com blocos pequenos; WAV 16 bits em pedaços igual byte a byte', async () => {
  const audio = await import('../src/lib/prompterAudio.ts');
  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const RATE = 22050;
  const r = rng(21);
  const samples = Float32Array.from({ length: RATE * 12 + 777 }, (_, i) => 0.5 * Math.sin(i / 17) + 0.3 * (r() - 0.5) + (i % 9000 === 0 ? 1.4 : 0));
  // antes: blocos de 1152 * 64 amostras
  const enc = new Mp3Encoder(1, RATE, 48);
  const parts = [];
  const CHUNK = 1152 * 64;
  const pcm = new Int16Array(CHUNK);
  for (let start = 0; start < samples.length; start += CHUNK) {
    const n = Math.min(CHUNK, samples.length - start);
    for (let i = 0; i < n; i++) {
      const v = Math.max(-1, Math.min(1, samples[start + i]));
      pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    const out = enc.encodeBuffer(n === CHUNK ? pcm : pcm.subarray(0, n));
    if (out.length) parts.push(new Uint8Array(out));
  }
  const tail = enc.flush();
  if (tail.length) parts.push(new Uint8Array(tail));
  const want = Buffer.concat(parts);
  const got = Buffer.from(await (await audio.encodeMonoMp3(samples, RATE)).arrayBuffer());
  assert.ok(want.length > 1000);
  assert.ok(got.equals(want), 'o MP3 sai igual, byte a byte');

  const buf = new FakeAudioBuffer({ length: 70_001, numberOfChannels: 2, sampleRate: 48000 });
  buf.getChannelData(0).forEach((_, i, a) => { a[i] = Math.sin(i / 7) * 1.3; });
  buf.getChannelData(1).forEach((_, i, a) => { a[i] = (r() - 0.5) * 2.2; });
  const a = Buffer.from(audio.encodeWav16(buf));
  const b = Buffer.from(await audio.encodeWav16Sliced(buf, slicer.createSlicer()));
  assert.ok(a.equals(b), 'o WAV sai igual, byte a byte');
  // e para no Play
  let stop = false;
  const p = audio.encodeWav16Sliced(buf, slicer.createSlicer(() => stop));
  stop = true;
  await assert.rejects(p, { name: 'AbortError' });
});

// ---------------------------------------------------------------- cancelar no meio

test('cancelar no meio para no próximo pedaço (não no fim da música)', async () => {
  let calls = 0;
  const cancelled = () => ++calls > 5;
  await assert.rejects(bounce.renderLrMasterForSong(SONG, STATE, cancelled), { name: 'AbortError' });
  assert.equal(calls, 6, 'parou na primeira vez que viu o cancelamento');

  // a IA de tom também: antes ela não recebia o cancelamento e ia até o fim
  calls = 0;
  contexts.length = 0;
  await assert.rejects(bounce.detectSongKey(SONG, STATE, cancelled), { name: 'AbortError' });
  assert.equal(calls, 6);
  assert.ok(contexts.filter((c) => c.rendered).length < CLIPS.length, 'não renderizou a música inteira');
});

test('Play no meio da conversão de um clipe longo: para em menos de um pedaço', async () => {
  const [long] = pcm(60, 1, 0.5, 12);
  const audio = { channels: [long], sampleRate: SR, length: long.length };
  let stop = false;
  let pieces = 0;
  const step = slicer.createSlicer(() => stop);
  const counting = async () => { pieces++; if (pieces === 3) stop = true; await step(); };
  const t0 = performance.now();
  await assert.rejects(lib.clipAudioToBufferSliced(audio, counting), { name: 'AbortError' });
  assert.equal(pieces, 3, 'parou no pedaço em que o Play chegou');
  assert.ok(performance.now() - t0 < 1000);
});

test('a análise que termina depois do Play também para (a cópia para o worker confere)', async () => {
  let stop = false;
  globalThis.__analisado = null;
  await bounce.measureSongLoudness(SONG, STATE, () => stop);
  stop = true;
  await assert.rejects(globalThis.__analisado.step(), { name: 'AbortError' });
});

// ---------------------------------------------------------------- pedaços com respiro

test('pedaços cedem a vez ao laço de eventos (nenhum segura a tela por muito tempo)', async () => {
  const { setPlayingCheck } = await import('../src/lib/yieldToUi.ts');
  const [src] = pcm(240, 1, 0.5, 13); // 4 min de áudio
  // cada vez que o pedaço cede a vez, o yieldToUi pergunta se há música tocando: conta as voltas
  let yields = 0;
  setPlayingCheck(() => { yields++; return false; });
  let turns = 0;
  let on = true;
  const tick = () => { turns++; if (on) setImmediate(tick); };
  setImmediate(tick);
  // tempo seguido de trabalho entre duas voltas (o que seguraria a tela)
  const base = slicer.createSlicer();
  let lastResume = performance.now();
  const runs = [];
  const step = async () => {
    const before = performance.now();
    const k = yields;
    await base();
    if (yields !== k) {
      runs.push(before - lastResume);
      lastResume = performance.now();
    }
  };
  try {
    const t0 = performance.now();
    const buf = await lib.clipAudioToBufferSliced({ channels: [src], sampleRate: SR, length: src.length }, step);
    const dst = buf.getChannelData(0);
    await slicer.addStereo(dst, dst, dst, dst, 0, dst.length, step);
    const took = performance.now() - t0;
    // 4 min convertidos e somados: centenas de ms de conta no total, divididos em voltas
    assert.ok(yields >= Math.floor(took / 25), `${yields} voltas em ${took.toFixed(0)} ms`);
    assert.ok(turns >= 5, `o laço de eventos rodou no meio (${turns} vezes)`);
    // orçamento de 4 ms por pedaço (medido: mediana de 4,1 ms num i9). A folga cobre a máquina
    // de teste carregada (os arquivos de teste rodam em paralelo)
    runs.sort((a, b) => a - b);
    const median = runs[runs.length >> 1];
    assert.ok(median < 12, `pedaço típico ${median.toFixed(1)} ms`);
  } finally {
    on = false;
    setPlayingCheck(() => false);
  }
});

test('orçamento de tempo: cede a vez a cada ~4 ms de trabalho, nem antes nem depois', async () => {
  const { setPlayingCheck } = await import('../src/lib/yieldToUi.ts');
  let yields = 0;
  setPlayingCheck(() => { yields++; return false; });
  const realNow = performance.now;
  // relógio de mentira: cada pedaço "leva" 1 ms. Começa logo à frente do de verdade, para a conta
  // da última volta (que é de todos os pedaços) voltar ao normal uns 50 ms depois do teste
  let clock = realNow.call(performance) + 10;
  performance.now = () => clock;
  try {
    const step = slicer.createSlicer();
    await step(); // a primeira volta zera a conta
    yields = 0;
    for (let i = 0; i < 40; i++) {
      clock += 1;
      await step();
    }
    assert.equal(yields, 10, '40 ms de trabalho em pedaços de 1 ms: 10 voltas');
  } finally {
    performance.now = realNow;
    setPlayingCheck(() => false);
    await new Promise((r) => setTimeout(r, 60));
  }
});

test('o render inteiro cede a vez entre os clipes e dentro deles', async () => {
  let turns = 0;
  let on = true;
  const tick = () => { turns++; if (on) setImmediate(tick); };
  setImmediate(tick);
  await bounce.renderLrMasterForSong(SONG, STATE);
  on = false;
  assert.ok(turns >= CLIPS.length, `${turns} voltas para ${CLIPS.length} clipes`);
});

// ---------------------------------------------------------------- IA de tom no vigia

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 4000) {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) return false;
    await sleep(5);
  }
  return true;
}
function deferred() {
  let resolve; let reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
/** Medida longa que só termina se for cancelada (como um render que confere a cada pedaço). */
function endsOnlyWhenCancelled(cancelled) {
  return new Promise((resolve, reject) => {
    const t = setInterval(() => {
      if (!cancelled()) return;
      clearInterval(t);
      reject(new DOMException('Exportação cancelada', 'AbortError'));
    }, 1);
  });
}

test('IA de tom: Play no meio para a análise, não vira falha e ela é refeita depois', async () => {
  const { gateTiming } = await import('@/lib/backgroundGate');
  Object.assign(gateTiming, { inputIdleMs: 30, openSettleMs: 30, pollMs: 10, showRecheckMs: 2000 });
  const { startSongKeyWatcher } = await import('../src/lib/songKeyWatcher.ts');
  useStore.setState({
    songs: [{ id: 'k', name: 'K' }],
    playlist: [{ songId: 'k' }],
    clips: [{ id: 'c1', songId: 'k' }],
    tracks: [],
    transport: { isPlaying: false, currentSongId: 'k', nextSongId: null },
    selectedSongId: 'k',
    songKeys: {},
    setSongDetectedKey: (id, v) => useStore.setState((s) => ({ songKeys: { ...s.songKeys, [id]: v } })),
  });
  const play = (isPlaying) => useStore.setState((s) => ({ transport: { ...s.transport, isPlaying } }));
  const calls = [];
  globalThis.__detect = (song, st, cancelled) => {
    const d = deferred();
    calls.push({ song, cancelled, d });
    return d.promise;
  };
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  const off = startSongKeyWatcher();
  try {
    assert.ok(await until(() => calls.length === 1), 'parado: analisa');
    assert.equal(typeof calls[0].cancelled, 'function', 'a análise recebe quando parar');
    assert.equal(calls[0].cancelled(), false);

    play(true);
    assert.equal(calls[0].cancelled(), true, 'Play no meio: a análise para no próximo pedaço');
    calls[0].d.reject(new DOMException('Exportação cancelada', 'AbortError'));
    await sleep(200);
    assert.equal(calls.length, 1, 'tocando: não analisa de novo');
    assert.equal(warned.length, 0, 'parar pelo Play não é falha');
    assert.equal(useStore.getState().songKeys.k, undefined);

    play(false);
    assert.ok(await until(() => calls.length === 2), 'parou: a mesma música é analisada de novo');
    calls[1].d.resolve({ key: 'Am', confident: true });
    assert.ok(await until(() => useStore.getState().songKeys.k?.key === 'Am'));
    assert.equal(useStore.getState().songKeys.k.sig, 'est-k');
  } finally {
    off();
    console.warn = warn;
  }
});

test('IA de tom: análise que passa do tempo máximo da vez vira falha (não refaz para sempre)', async () => {
  const { gateTiming } = await import('@/lib/backgroundGate');
  const { startSongKeyWatcher } = await import('../src/lib/songKeyWatcher.ts');
  const prevLease = gateTiming.leaseMaxMs;
  gateTiming.leaseMaxMs = 150;
  useStore.setState({
    songs: [{ id: 'w', name: 'W' }],
    playlist: [{ songId: 'w' }],
    clips: [{ id: 'c9', songId: 'w' }],
    transport: { isPlaying: false, currentSongId: 'w', nextSongId: null },
    selectedSongId: 'w',
    songKeys: {},
  });
  let n = 0;
  globalThis.__detect = (song, st, cancelled) => { n++; return endsOnlyWhenCancelled(cancelled); };
  // a assinatura custa mais que a demora em ver a parada: com o relógio do vigia (que começava
  // depois dela) a conta dava menos que o tempo máximo e a análise recomeçava do zero
  globalThis.__sigCostMs = 30;
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  const off = startSongKeyWatcher();
  try {
    assert.ok(await until(() => n === 1), 'analisa');
    assert.ok(await until(() => warned.some((w) => w.startsWith('[tom]'))), 'passou do tempo: vira falha');
    await sleep(400);
    assert.equal(n, 1, 'não recomeça a mesma análise sem fim');
  } finally {
    off();
    gateTiming.leaseMaxMs = prevLease;
    globalThis.__sigCostMs = 0;
    console.warn = warn;
  }
});

test('portão: expired() só acende quando o próprio portão tomou a vez', async () => {
  const { createBackgroundGate } = await import('@/lib/backgroundGate');
  const deps = { now: () => performance.now(), showBusy: () => false, subscribe: () => () => {}, engineBusy: () => false, importBusy: () => false };
  const timing = { inputIdleMs: 0, openSettleMs: 0, pressedMaxMs: 200, pollMs: 5, showRecheckMs: 2000, softCapMs: 300, leaseMaxMs: 60 };
  const gate = createBackgroundGate(deps, timing);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const a = await gate.acquire();
    assert.equal(a.expired(), false);
    a.release();
    await sleep(100);
    assert.equal(a.expired(), false, 'devolvida a tempo: não passou do tempo');
    const b = await gate.acquire();
    await sleep(100);
    assert.equal(b.expired(), true, 'o portão tomou a vez');
    assert.equal(b.shouldStop(), true);
    b.release();
  } finally {
    console.warn = warn;
  }
});

/** Projeto de uma música só para os vigias (com tom à mão: o vigia de tom não entra). */
function oneSong(id, extra = {}) {
  useStore.setState({
    levelMatch: false,
    songs: [{ id, name: id.toUpperCase(), musicKey: 'C' }],
    playlist: [{ songId: id }],
    clips: [{ id: `c-${id}`, songId: id, trackId: 'track-baixo' }],
    tracks: [],
    transport: { isPlaying: false, currentSongId: id, nextSongId: null },
    selectedSongId: id,
    songLoudness: {},
    setSongLoudness: (sid, m) => useStore.setState((s) => ({ songLoudness: { ...s.songLoudness, [sid]: m } })),
    ...extra,
  });
}

test('volume igual: medida que passa do tempo máximo vira falha mesmo com a assinatura cara', async () => {
  const { gateTiming } = await import('@/lib/backgroundGate');
  const { startSongLevelWatcher } = await import('../src/lib/songLevelWatcher.ts');
  const prevLease = gateTiming.leaseMaxMs;
  gateTiming.leaseMaxMs = 150;
  oneSong('v', { levelMatch: true });
  let n = 0;
  globalThis.__measure = (song, st, cancelled) => { n++; return endsOnlyWhenCancelled(cancelled); };
  globalThis.__sigCostMs = 30;
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  const off = startSongLevelWatcher();
  try {
    assert.ok(await until(() => n === 1), 'mede');
    assert.ok(await until(() => warned.some((w) => w.startsWith('[volume igual]'))), 'passou do tempo: vira falha');
    await sleep(400);
    assert.equal(n, 1, 'não recomeça a mesma medida sem fim');
  } finally {
    off();
    useStore.setState({ levelMatch: false });
    gateTiming.leaseMaxMs = prevLease;
    globalThis.__sigCostMs = 0;
    console.warn = warn;
  }
});

test('Controle de volume: total que passa do tempo máximo vira falha (antes media de novo sem fim)', async () => {
  const { gateTiming } = await import('@/lib/backgroundGate');
  const totals = await import('../src/lib/songTotals.ts');
  const prevLease = gateTiming.leaseMaxMs;
  gateTiming.leaseMaxMs = 150;
  oneSong('t');
  let n = 0;
  globalThis.__measure = (song, st, cancelled) => { n++; return endsOnlyWhenCancelled(cancelled); };
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    assert.equal(totals.songTotal(useStore.getState(), 't'), undefined, 'falta medir');
    totals.requestSongTotals(['t']);
    assert.ok(await until(() => n === 1), 'mede');
    assert.ok(await until(() => warned.some((w) => w.startsWith('[controle de volume]'))), 'passou do tempo: vira falha');
    await sleep(400);
    assert.equal(n, 1, 'não mede de novo sem fim com a janela aberta');
    assert.equal(totals.songTotal(useStore.getState(), 't'), null, 'fica como "não deu para medir"');
  } finally {
    totals.cancelSongTotals();
    gateTiming.leaseMaxMs = prevLease;
    console.warn = warn;
  }
});

test('Controle de volume: Play no meio ou janela fechada não vira falha; mede de novo depois', async () => {
  const totals = await import('../src/lib/songTotals.ts');
  oneSong('u');
  const play = (isPlaying) => useStore.setState((s) => ({ transport: { ...s.transport, isPlaying } }));
  const calls = [];
  globalThis.__measure = (song, st, cancelled) => {
    const d = deferred();
    calls.push({ cancelled, d });
    return d.promise;
  };
  const abort = () => new DOMException('Exportação cancelada', 'AbortError');
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    totals.requestSongTotals(['u']);
    assert.ok(await until(() => calls.length === 1), 'mede');
    play(true);
    assert.equal(calls[0].cancelled(), true, 'Play: para no próximo pedaço');
    calls[0].d.reject(abort());
    await sleep(150);
    assert.equal(calls.length, 1, 'tocando: espera');
    assert.equal(totals.songTotal(useStore.getState(), 'u'), undefined, 'não virou falha');
    play(false);
    assert.ok(await until(() => calls.length === 2), 'parou: mede de novo');
    // janela fechada no meio: também não é falha
    totals.cancelSongTotals();
    assert.equal(calls[1].cancelled(), true);
    calls[1].d.reject(abort());
    await sleep(50);
    assert.equal(totals.songTotal(useStore.getState(), 'u'), undefined);
    totals.requestSongTotals(['u']);
    assert.ok(await until(() => calls.length === 3), 'janela aberta de novo: mede');
    calls[2].d.resolve({ lufs: -12, peak: 0.9 });
    assert.ok(await until(() => totals.songTotal(useStore.getState(), 'u') === -12));
    assert.equal(warned.length, 0);
  } finally {
    totals.cancelSongTotals();
    console.warn = warn;
  }
});

test('worker de análise caiu: o fundo nunca faz a conta na tela; espera, abre outro e refaz', async () => {
  const analysis = await import('../src/lib/audioAnalysis.ts');
  const prevWorker = globalThis.Worker;
  const prevTiming = { ...analysis.analysisTiming };
  const made = [];
  let crashNext = false;
  let creatable = true;
  class AnalysisWorker {
    constructor() {
      if (!creatable) throw new Error('sem worker');
      this.onmessage = null;
      this.onerror = null;
      made.push(this);
    }
    postMessage(msg) {
      if (crashNext) {
        crashNext = false;
        setTimeout(() => this.onerror?.({}), 1);
        return;
      }
      // só o worker responde -20: a conta na tela daria outro número
      setTimeout(() => this.onmessage?.({ data: { id: msg.id, ok: true, kind: 'loudness', lufs: -20, peak: 0.5 } }), 1);
    }
    terminate() {}
  }
  globalThis.Worker = AnalysisWorker;
  Object.assign(analysis.analysisTiming, { retryMs: 80, pollMs: 5 });
  const buf = new FakeAudioBuffer({ length: 4800, numberOfChannels: 2, sampleRate: SR });
  buf.getChannelData(0).fill(0.25);
  try {
    // caiu com o pedido dentro: espera o tempo, abre outro worker e refaz a partir do buffer
    crashNext = true;
    const t0 = performance.now();
    assert.deepEqual(await analysis.analyzeLoudness(buf, slicer.createSlicer()), { lufs: -20, peak: 0.5 });
    assert.equal(made.length, 2, 'abriu outro worker');
    assert.ok(performance.now() - t0 >= 70, 'esperou antes de abrir outro');

    // Play durante a espera: para (AbortError), sem abrir worker e sem conta na tela
    crashNext = true;
    let stop = false;
    const p = analysis.analyzeLoudness(buf, slicer.createSlicer(() => stop));
    await sleep(20);
    stop = true;
    await assert.rejects(p, { name: 'AbortError' });
    assert.equal(made.length, 2);

    // o worker não abre mais: erro (o vigia marca a falha), nunca a conta na tela
    creatable = false;
    await assert.rejects(analysis.analyzeLoudness(buf, slicer.createSlicer()), /worker_error/);
  } finally {
    globalThis.Worker = prevWorker;
    Object.assign(analysis.analysisTiming, prevTiming);
  }
});

// ---------------------------------------------------------------- vigias no código

test('código: tom com cancelamento, nada de limitador ou soma inteira de uma vez no render', () => {
  const read = (p) => fs.readFileSync(new URL(`../src/lib/${p}`, import.meta.url), 'utf8');
  const watcher = read('songKeyWatcher.ts');
  assert.match(watcher, /detectSongKey\(song, st, turn\.shouldStop\)/);
  assert.match(watcher, /if \(stopped\) \{ again = true; break; \}/);
  const src = read('bounceEngine.ts');
  assert.match(src, /export async function detectSongKey\(song: Song, state: ProjectState, cancelled: \(\) => boolean = \(\) => false\)/);
  assert.doesNotMatch(src, /\blimitInPlace\(/, 'limitador da música inteira de uma vez');
  assert.doesNotMatch(src, /for \(let i = 0; i < (n|totalFrames); i\+\+\)/, 'soma da música inteira de uma vez');
  assert.doesNotMatch(src, /const yieldToUi = \(\) => new Promise/, 'espera própria com setTimeout 0');
  // tempo máximo da vez: quem diz é o portão, não um relógio do vigia
  for (const p of ['songKeyWatcher.ts', 'songLevelWatcher.ts', 'songTotals.ts']) {
    const s = read(p);
    assert.match(s, /turn\.expired\(\)/, p);
    assert.doesNotMatch(s, /startedAt|gateTiming/, `${p} sem relógio próprio`);
  }
  assert.match(read('songTotals.ts'), /isAbort\(err\) && !turn\.expired\(\)/);
  // um quadro MP3 por chamada ao codificador (o pedaço passa dos 4 ms por uma chamada inteira)
  assert.match(read('prompterAudio.ts'), /const MP3_CHUNK = 1152;/);
  // a conversão que vale é a do audioLibrary (a cópia no workSlicer só era usada no teste)
  assert.doesNotMatch(read('workSlicer.ts'), /int16ToFloatInto/);
  // volume igual e tom nunca fazem a conta na tela, nem com o worker caído
  const an = read('audioAnalysis.ts');
  assert.match(an, /export async function analyzeLoudness[^]*?await inWorker\(/);
  assert.match(an, /export async function analyzeKey[^]*?await inWorker\(/);
  for (const p of ['workSlicer.ts', 'songKeyWatcher.ts', 'songLevelWatcher.ts', 'songTotals.ts', 'backgroundGate.ts', 'prompterAudio.ts', 'timeStretch.ts', 'audioAnalysis.ts']) {
    assert.doesNotMatch(read(p), /—/, `${p} sem travessão`);
  }
});
