// Modo Show: a timeline fica montada escondida e não redesenha pela store. O áudio aberto das
// músicas que já foram soltas não pode ficar preso nas ondas dela: a biblioteca de áudio avisa
// (uma vez por microtask) quando o áudio de algum clipe entra ou sai da memória, e a onda larga a
// referência no mesmo desenho. Escondida e sem áudio, a onda não pede resumo nem leitura do disco.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';

const SRC = new URL('../src/', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`
const SRC = ${JSON.stringify(SRC)};
const stubs = {
  '@/store': 'export const useStore = { getState: () => ({ setSongLoading() {}, setSongIncomplete() {} }) };',
  '@/lib/audioDecoder': 'export const decodeBlob = async () => { throw new Error("sem decodificar no teste"); }; export const deviceSampleRate = () => 48000;',
};
export async function resolve(spec, ctx, next) {
  if (stubs[spec]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  if (spec.startsWith('@/')) return next(SRC + spec.slice(2) + '.ts', ctx);
  return next(spec, ctx);
}
`));

const lib = await import('../src/lib/audioLibrary.ts');
const read = (p) => fs.readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
const audio = (n = 16) => ({ channels: [new Int16Array(n)], sampleRate: 48000, length: n });
const afterMicrotasks = () => new Promise((r) => setTimeout(r, 0));

/** Duas músicas abertas, com o arquivo de cada clipe registrado (o que pode ser solto). */
function openTwoSongs() {
  lib.clearAudioLibrary();
  for (const [clip, song] of [['a1', 'A'], ['a2', 'A'], ['a3', 'A'], ['b1', 'B']]) {
    lib.registerClipSource(clip, song, new Blob([new Uint8Array(4)]));
    lib.putClipAudio(clip, song, audio());
  }
}

test('retainSongs estrito: soltar uma música inteira avisa uma vez, depois da microtask', async () => {
  openTwoSongs();
  let calls = 0;
  const off = lib.subscribeClipBuffers(() => { calls++; });
  try {
    await afterMicrotasks();
    calls = 0;
    lib.retainSongs(['B'], { strict: true });
    assert.equal(calls, 0, 'o aviso não sai no meio da troca de música');
    await afterMicrotasks();
    assert.equal(calls, 1, 'três clipes soltos, um aviso só');
    assert.equal(lib.getClipAudio('a1'), null);
    assert.equal(lib.getClipAudio('a3'), null);
    assert.ok(lib.getClipAudio('b1'), 'a música protegida continua aberta');
    lib.retainSongs(['B'], { strict: true });
    await afterMicrotasks();
    assert.equal(calls, 1, 'nada mudou: sem aviso');
  } finally {
    off();
  }
});

test('releaseClipAudio: vários clipes no mesmo instante, um aviso; música protegida não avisa', async () => {
  openTwoSongs();
  lib.retainSongs(['B']);
  let calls = 0;
  const off = lib.subscribeClipBuffers(() => { calls++; });
  try {
    await afterMicrotasks();
    calls = 0;
    lib.releaseClipAudio('a1');
    lib.releaseClipAudio('a2');
    lib.releaseClipAudio('b1');
    assert.equal(calls, 0);
    await afterMicrotasks();
    assert.equal(calls, 1, 'dois clipes soltos juntos, um aviso');
    assert.equal(lib.getClipAudio('a1'), null);
    assert.ok(lib.getClipAudio('b1'), 'protegida: o áudio fica');
    lib.releaseClipAudio('a1');
    lib.releaseClipAudio('b1');
    await afterMicrotasks();
    assert.equal(calls, 1, 'já solto ou protegido: nada muda, sem aviso');
    // abrir de novo também avisa (a onda volta a desenhar das amostras)
    lib.putClipAudio('a1', 'A', audio());
    await afterMicrotasks();
    assert.equal(calls, 2);
  } finally {
    off();
  }
  lib.putClipAudio('a2', 'A', audio());
  await afterMicrotasks();
  assert.equal(calls, 2, 'desligado: não avisa mais');
});

test('esquecer, cortar e limpar a biblioteca também avisam', async () => {
  openTwoSongs();
  let calls = 0;
  const off = lib.subscribeClipBuffers(() => { calls++; });
  try {
    await afterMicrotasks();
    calls = 0;
    lib.dropClipBuffer('b1');
    await afterMicrotasks();
    assert.equal(calls, 1, 'dropClipBuffer');
    lib.forgetClipAudio('a1');
    await afterMicrotasks();
    assert.equal(calls, 2, 'forgetClipAudio');
    lib.pruneAudioLibrary(new Set(), new Set(['a2']), Date.now() + lib.PENDING_CLIP_GRACE_MS + 1);
    await afterMicrotasks();
    assert.equal(calls, 3, 'pruneAudioLibrary');
    assert.equal(lib.getClipAudio('a2'), null);
    lib.putClipAudio('x', 'X', audio());
    await afterMicrotasks();
    calls = 0;
    lib.clearAudioLibrary();
    await afterMicrotasks();
    assert.equal(calls, 1, 'clearAudioLibrary');
    lib.clearAudioLibrary();
    await afterMicrotasks();
    assert.equal(calls, 1, 'biblioteca já vazia: sem aviso');
  } finally {
    off();
  }
});

test('onda: lê o áudio pelo aviso da biblioteca e, escondida sem áudio, não pede nada ao disco', () => {
  const wave = read('components/ClipWaveform.tsx');
  assert.match(wave, /import \{ getClipAudio, subscribeClipBuffers, type ClipAudio \} from '@\/lib\/audioLibrary';/);
  assert.match(wave, /const audioSnapshot = useCallback\(\(\) => \(songLoading \? null : getClipAudio\(clip\.id\)\), \[songLoading, clip\.id\]\);/);
  assert.match(wave, /const audio = useSyncExternalStore\(subscribeClipBuffers, audioSnapshot\);/);
  assert.doesNotMatch(wave, /const audio = songLoading \? null : getClipAudio\(clip\.id\);/, 'nada de ler o áudio só quando a store redesenha');
  // os blocos, o canvas do gesto e o índice das ondas recebem o mesmo `audio` (largam juntos)
  assert.match(wave, /audio=\{audio\}/);
  assert.match(wave, /useLiveWave\(\s*\{ clip, audio, /);
  assert.match(wave, /const indexAudio = audio && /);
  // escondida e sem áudio: parada
  assert.match(wave, /const parked = !audio && panelHiddenNow\(scope\);/);
  assert.match(wave, /useEffect\(\(\) => \{\s*if \(parked\) return;\s*if \(wantFine\) requestFinePeaks\(clip, !songLoading\);/);
  assert.match(wave, /preciseClipId=\{precise && !parked \? clip\.id : null\}/);
  // só enquanto parada, espera a timeline voltar para desenhar de novo
  assert.match(wave, /useEffect\(\(\) => \{\s*if \(!parked\) return;\s*const off = onPanelVisibility\(\(changed, hidden\) => \{\s*if \(changed === scope && !hidden\) wake\(\(n\) => n \+ 1\);/);
  assert.match(wave, /\}, \[parked, scope\]\);/);
});
