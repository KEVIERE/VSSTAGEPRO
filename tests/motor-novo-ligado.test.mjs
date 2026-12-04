// Motor novo (reprodutor por faixa) ligado por padrão em todas as versões, 04/12/2026:
// sem a chave ele liga; '0' desliga (suporte); um nó que cai com erro interno desliga até reabrir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readTrackPlayerKey, setTrackPlayerOffHandler, turnOffTrackPlayer, TRACK_PLAYER_LS } from '../src/lib/trackPlayer.ts';

function withStorage(value, fn) {
  const prev = globalThis.localStorage;
  const data = new Map(value === undefined ? [] : [[TRACK_PLAYER_LS, value]]);
  globalThis.localStorage = { getItem: (k) => (data.has(k) ? data.get(k) : null) };
  try { return fn(); } finally { globalThis.localStorage = prev; }
}

test('sem a chave o motor novo vem ligado', () => {
  assert.equal(withStorage(undefined, () => readTrackPlayerKey()), true);
  assert.equal(withStorage('1', () => readTrackPlayerKey()), true);
});

test("chave '0' desliga o motor novo", () => {
  assert.equal(withStorage('0', () => readTrackPlayerKey()), false);
});

test('nó que caiu desliga o motor novo até reabrir e avisa uma vez só', () => {
  const avisos = [];
  setTrackPlayerOffHandler((r) => avisos.push(r));
  turnOffTrackPlayer('processorerror');
  turnOffTrackPlayer('processorerror');
  assert.deepEqual(avisos, ['processorerror']);
  assert.equal(withStorage(undefined, () => readTrackPlayerKey()), false);
  assert.equal(withStorage('1', () => readTrackPlayerKey()), false);
  setTrackPlayerOffHandler(null);
});

test('o pool desliga o motor novo quando um nó cai, e o motor avisa o dono', () => {
  const tp = readFileSync(new URL('../src/lib/trackPlayer.ts', import.meta.url), 'utf8');
  assert.match(tp, /new TrackPlayer\(node, \(p\) => \{\s*\/\/[^\n]*\n\s*turnOffTrackPlayer\('processorerror'\);/);
  const eng = readFileSync(new URL('../src/lib/audioEngine.ts', import.meta.url), 'utf8');
  assert.match(eng, /setTrackPlayerOffHandler\(\(reason\) => reportAppError\('reprodutor_caiu'/);
});
