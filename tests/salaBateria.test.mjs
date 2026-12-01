// A faixa Sala: sala de gravação simulada, no Separar stems.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PIECE_AT, ROOMS, roomImpulse, shapeRoom } from '../src/lib/roomImpulse.ts';

const R = 44100;
/** Segundos para cair 60 dB, medidos entre -5 e -25 dB. */
function queda(x) {
  const e = new Float64Array(x.length + 1);
  for (let i = x.length - 1; i >= 0; i--) e[i] = e[i + 1] + x[i] * x[i];
  const db = (i) => 10 * Math.log10(e[i] / e[0] + 1e-15);
  let a = 0; while (db(a) > -5) a++;
  let b = a; while (db(b) > -25) b++;
  return ((b - a) / R) * 3;
}

test('a sala cai como sala: a viva dura mais que a seca, e a grande mais que a viva', () => {
  const [seca, viva, grande] = ['seca', 'viva', 'grande'].map((r) => queda(roomImpulse(ROOMS[r], 'caixa', R)[0]));
  assert.ok(seca > 0.15 && seca < 0.4, `seca ${seca}`);
  assert.ok(viva > 0.3 && viva < 0.8 && viva > seca, `viva ${viva}`);
  assert.ok(grande > viva, `grande ${grande}`);
});

test('o som chega depois da distância até o microfone, e os dois microfones são diferentes', () => {
  for (const id of Object.keys(PIECE_AT)) {
    const [l, r] = roomImpulse(ROOMS.viva, id, R);
    const pico = l.reduce((m, v, i) => (Math.abs(v) > Math.abs(l[m]) ? i : m), 0) / R;
    assert.ok(pico > 0.006 && pico < 0.03, `${id} ${pico}`);
    let lr = 0, ll = 0, rr = 0;
    for (let i = 2500; i < l.length; i++) { lr += l[i] * r[i]; ll += l[i] * l[i]; rr += r[i] * r[i]; }
    assert.ok(Math.abs(lr / Math.sqrt(ll * rr)) < 0.3, 'estéreo aberto');
  }
});

test('a mesma sala sai igual em qualquer computador', () => {
  assert.deepEqual(roomImpulse(ROOMS.viva, 'bumbo', R)[0].slice(0, 2000), roomImpulse(ROOMS.viva, 'bumbo', R)[0].slice(0, 2000));
});

test('o tratamento deixa a sala no volume pedido, sem estourar e sem número inválido', () => {
  const chs = [0, 1].map(() => Float32Array.from({ length: R }, (_, i) => Math.sin(i / 7) * Math.exp(-((i % 11025) / 2000))));
  shapeRoom(chs, R, 0.05);
  let s = 0;
  for (const x of chs) for (const v of x) { assert.ok(Number.isFinite(v)); s += v * v; }
  assert.ok(Math.abs(Math.sqrt(s / (2 * R)) - 0.05) < 0.003);
});

test('o Separar stems cria a Sala, e a criação do VS não (o dono tirou, para ser mais rápida)', () => {
  const ler = (f) => readFileSync(new URL(`../src/lib/${f}.ts`, import.meta.url), 'utf8');
  assert.match(ler('clipStemSplit'), /simulateDrumRoom\(/);
  assert.doesNotMatch(ler('stemSeparator'), /simulateDrumRoom|'Sala'/);
});

test('bateria inteira no Padrão, em peças só quando o Avançado terminou', () => {
  const s = readFileSync(new URL('../src/lib/stemSeparator.ts', import.meta.url), 'utf8');
  assert.match(s, /const piecesAhead = advancedDone\n/);
  assert.match(s, /advancedDone = how === 'ok'/);
  assert.doesNotMatch(s, /splitDrums/);
});
