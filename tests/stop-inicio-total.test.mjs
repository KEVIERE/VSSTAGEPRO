// Stop é stop: para e volta ao início da música, mesmo com regiões marcadas. Antes o Stop voltava
// ao começo da região em que o cursor estava (previousRegionStart), e o dono reclamou: "quando der
// stop, é stop. É pro início total."
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';

const real = (p) => new URL(`../src/${p}`, import.meta.url).href;

// O store e o motor viram falsos que leem globalThis.__stop na hora da chamada.
register('data:text/javascript,' + encodeURIComponent(`
const real = ${JSON.stringify({
  '@/lib/playFlow': real('lib/playFlow.ts'),
  '@/lib/regions': real('lib/regions.ts'),
  '@/lib/medley': real('lib/medley.ts'),
})};
const stubs = {
  '@/store': 'export const useStore = { getState: () => globalThis.__stop.store.getState(), setState: (x) => globalThis.__stop.store.setState(x), subscribe: (fn) => globalThis.__stop.store.subscribe(fn) };',
  '@/lib/audioEngine': 'export const audioEngine = new Proxy({}, { get: (_, k) => globalThis.__stop.engine[k] });',
  '@/lib/audioRecorder': 'export const audioRecorder = { stop: async () => null }; export const saveRecordingToMaestro = async () => {};',
  '@/lib/timeStretch': 'export const bpmAdjustToAlpha = () => 1;',
};
export async function resolve(spec, ctx, next) {
  if (real[spec]) return { shortCircuit: true, url: real[spec] };
  if (stubs[spec]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  return next(spec, ctx);
}
`));

function makeStore(init) {
  let state = init;
  return {
    getState: () => state,
    setState: (patch) => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }; },
    subscribe: () => () => {},
  };
}

/** Música com três regiões, tocando no meio da segunda (ou parada nela). */
function setup({ playing, at }) {
  const calls = [];
  const store = makeStore({
    transport: { isPlaying: playing, isPaused: false, isStopped: !playing, currentSongId: 'a', nextSongId: null, currentTime: at, playFlow: 'continuo' },
    selectedSongId: 'a',
    recordingMaestro: null,
    songs: [{
      id: 'a', duration: 240,
      regions: [
        { id: 'r1', name: 'Intro', start: 0, end: 20, loop: false },
        { id: 'r2', name: 'Refrão', start: 60, end: 90, loop: true },
        { id: 'r3', name: 'Final', start: 200, end: 240, loop: false },
      ],
    }],
  });
  const st = store.getState();
  Object.assign(st, {
    setRecordingMaestro: () => {},
    setQueuedRegion: (r) => calls.push(['fila', r]),
    stop: (t = 0) => { calls.push(['stop', t]); store.setState((s) => ({ transport: { ...s.transport, isPlaying: false, isStopped: true, currentTime: t } })); },
  });
  globalThis.__stop = {
    store,
    engine: {
      isRunning: () => playing,
      getCurrentTime: () => at,
      stopAll: () => calls.push(['motor parou']),
    },
  };
  return { store, calls };
}

const tc = await import('../src/lib/transportControl.ts');

test('Stop tocando no meio de uma região volta ao 0, não ao começo da região', () => {
  const { store, calls } = setup({ playing: true, at: 75 });
  tc.stopPlayback();
  assert.equal(store.getState().transport.currentTime, 0);
  assert.deepEqual(calls.find((c) => c[0] === 'stop'), ['stop', 0]);
  assert.ok(calls.some((c) => c[0] === 'motor parou'));
  assert.deepEqual(calls.find((c) => c[0] === 'fila'), ['fila', null]);
});

test('Stop parado dentro de uma região também vai ao 0', () => {
  const { store } = setup({ playing: false, at: 210 });
  tc.stopPlayback();
  assert.equal(store.getState().transport.currentTime, 0);
});

test('A volta à região anterior saiu do código: nada mais usa previousRegionStart', () => {
  const tcSrc = fs.readFileSync(new URL('../src/lib/transportControl.ts', import.meta.url), 'utf8');
  const regSrc = fs.readFileSync(new URL('../src/lib/regions.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(tcSrc, /previousRegionStart/);
  assert.doesNotMatch(regSrc, /previousRegionStart|STOP_BACK_TOLERANCE/);
  assert.match(tcSrc, /st\.stop\(0\);/);
});
