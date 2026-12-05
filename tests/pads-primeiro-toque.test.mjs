// Primeiro toque num pad com música tocando: antes a saída dos pads só abria (ou voltava a rodar)
// no toque, porque o bloco curto dela mudaria a placa no meio da música. O primeiro toque pagava a
// abertura (uns 175 ms medidos no M2). Agora, com música tocando, ela abre no bloco do motor, que
// não muda a placa, e já roda antes do toque; na primeira parada, troca para o bloco curto.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const lat = await import('../src/lib/engineLatency.ts');
const player = fs.readFileSync(new URL('../src/lib/padPlayer.ts', import.meta.url), 'utf8');

test('bloco ao abrir: parado, o curto; tocando, o do motor', () => {
  assert.equal(lat.padHintNow(false, 'playback'), 'interactive');
  assert.equal(lat.padHintNow(true, 'playback'), 'playback');
  assert.equal(lat.padHintNow(true, 'interactive'), 'interactive');
});

test('só bloco menor que o do motor encurta a placa', () => {
  assert.equal(lat.shortensCard('interactive', 'playback'), true);
  assert.equal(lat.shortensCard('playback', 'playback'), false);
  assert.equal(lat.shortensCard('interactive', 'interactive'), false);
  assert.equal(lat.shortensCard('playback', 'interactive'), false);
  assert.equal(lat.shortensCard('balanced', 'playback'), true);
});

test('troca para o bloco curto só com a música parada há 2 s, sem pad tocando e sem cauda soando', () => {
  const fn = player.slice(player.indexOf('function retireStaleOutput'), player.indexOf('/** Confere o bloco da saída'));
  assert.match(fn, /o\.hint === padLatencyHint\(\)\) return false;/);
  assert.match(fn, /performance\.now\(\) - playingSeenAt < SWAP_AFTER_STOP_MS/);
  assert.match(fn, /peakOf\(data\) >= 1e-5\) return false;/);
  assert.match(player, /const SWAP_AFTER_STOP_MS = 2000;/);
});

test('reverb e curva de proteção calculados uma vez, não no toque', () => {
  assert.match(player, /const \{ l, r \} = reverbImpulse\(ctx\.sampleRate\);/);
  assert.match(player, /if \(!reverbIr \|\| reverbIr\.rate !== rate\)/);
  assert.match(player, /if \(!clipCurveCache\) clipCurveCache = padClipCurve\(\);/);
});
