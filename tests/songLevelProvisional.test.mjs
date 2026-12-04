// IGUALAR depois do Aplicar do Controle de volume (src/lib/songLevel.ts): o ganho do clipe mudou,
// a assinatura da medida da banda não bate mais e o vigia vai medir de novo. Até a medida nova, a
// música segura o ajuste de antes (antes ia para ganho 1 de uma vez, um salto de volume no show).
// Mudança de estrutura (clipe movido, arquivo trocado) não aproveita nada. Medida da mixagem
// anterior (RENDER_VERSION) continua valendo até o vigia medir de novo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

const real = (name) => new URL(`../src/lib/${name}.ts`, import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`
const stubs = {
  '@/lib/audioLibrary': 'export const getClipSource = (id) => globalThis.__sources?.[id] ?? null;',
};
const reals = { '@/lib/loudness': ${JSON.stringify(real('loudness'))}, '@/lib/levelTarget': ${JSON.stringify(real('levelTarget'))} };
export async function resolve(spec, ctx, next) {
  if (reals[spec]) return { shortCircuit: true, url: reals[spec] };
  if (stubs[spec]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  return next(spec, ctx);
}
`));

globalThis.__sources = { b1: { size: 1000 }, b2: { size: 2000 }, k1: { size: 500 } };
const {
  RENDER_VERSION, loudnessSignature, loudnessStructure, provisionalLoudness, songLevelGain, usableLoudness, validLoudness,
} = await import('../src/lib/songLevel.ts');

const tracks = [
  { id: 'track-violoes', parentId: null },
  { id: 'violao-1', parentId: 'track-violoes' },
  { id: 'track-click', parentId: null },
];
const clips = [
  { id: 'b1', songId: 's', trackId: 'violao-1', startTime: 0, gain: 1 },
  { id: 'b2', songId: 's', trackId: 'track-violoes', startTime: 0, gain: 0.8 },
  { id: 'k1', songId: 's', trackId: 'track-click', startTime: 0, gain: 1 },
];
const measured = (clipsNow, over = {}) => ({
  lufs: -22, peak: 0.3, sig: loudnessSignature('s', clipsNow, tracks), struct: loudnessStructure('s', clipsNow, tracks),
  render: RENDER_VERSION, ...over,
});
const state = (clipsNow, m) => ({ songs: [{ id: 's' }], clips: clipsNow, tracks, playlist: [], levelMatch: true, levelMatchLufs: -16, songLoudness: { s: m } });

test('Aplicar do Controle de volume: o IGUALAR segura o ajuste de antes até a medida nova', () => {
  const m = measured(clips);
  const before = songLevelGain(state(clips, m), 's');
  assert.ok(before > 1, 'a música sobe com o IGUALAR');
  assert.equal(provisionalLoudness(state(clips, m), 's'), false);
  // o Aplicar sobe os Violões (+6 dB no ganho dos clipes)
  const applied = clips.map((c) => (c.trackId === 'violao-1' ? { ...c, gain: 2, volumeBase: 1, volumeUnits: { 'track-violoes': 2 } } : c));
  const st = state(applied, m);
  assert.equal(validLoudness(st, 's'), null, 'o vigia vai medir de novo');
  assert.equal(usableLoudness(st, 's'), m, 'mas a medida anterior segue valendo');
  assert.equal(provisionalLoudness(st, 's'), true);
  assert.equal(songLevelGain(st, 's'), before, 'sem salto para ganho 1');
  // a medida nova chega: vale ela
  const fresh = measured(applied, { lufs: -20 });
  assert.equal(validLoudness(state(applied, fresh), 's'), fresh);
  assert.equal(provisionalLoudness(state(applied, fresh), 's'), false);
});

test('estrutura nova (clipe movido, arquivo trocado) não aproveita a medida anterior', () => {
  const m = measured(clips);
  const moved = clips.map((c) => (c.id === 'b2' ? { ...c, startTime: 3 } : c));
  assert.equal(usableLoudness(state(moved, m), 's'), null);
  assert.equal(songLevelGain(state(moved, m), 's'), 1);
  globalThis.__sources.b1 = { size: 1001 };
  assert.equal(usableLoudness(state(clips, m), 's'), null, 'outro arquivo');
  globalThis.__sources.b1 = { size: 1000 };
  // o click não é banda: mexer nele não muda nada
  const click = clips.map((c) => (c.id === 'k1' ? { ...c, gain: 0.5, startTime: 9 } : c));
  assert.equal(validLoudness(state(click, m), 's'), m);
  // medida antiga, sem a estrutura guardada: só a assinatura exata vale
  const old = { ...m, struct: undefined };
  const applied = clips.map((c) => (c.id === 'b1' ? { ...c, gain: 2 } : c));
  assert.equal(usableLoudness(state(applied, old), 's'), null);
});

test('mixagem anterior (clipe mono 3 dB abaixo): vale até o vigia medir de novo', () => {
  assert.equal(RENDER_VERSION, 2);
  const m = measured(clips, { render: 1 });
  assert.equal(validLoudness(state(clips, m), 's'), null, 'o vigia mede de novo');
  assert.equal(usableLoudness(state(clips, m), 's'), m, 'até lá, segue');
  assert.ok(songLevelGain(state(clips, m), 's') > 1);
  const none = measured(clips, { render: undefined });
  assert.equal(validLoudness(state(clips, none), 's'), null, 'medida sem versão também é refeita');
});
