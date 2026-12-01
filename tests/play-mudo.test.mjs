// Play mudo com a barra andando e os medidores parados: a leitura do áudio falhava ou travava no
// preparo, e o motor guardava os reprodutores vazios e tocava com eles em todo Play.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DiskStreamer, PRIORITY_ON_AIR } from '../src/lib/audioStreamer.ts';

const SR = 48000;
const leitor = (read) => ({ sampleRate: SR, length: SR * 4, channelCount: 1, read });
const trecho = async (s, n) => [new Int16Array(Math.min(n, SR * 4 - s))];
const porta = () => { const msgs = []; return { msgs, postMessage: (m) => msgs.push(m) }; };

test('leitura presa solta a vaga: a outra música recebe o áudio e a presa é marcada como falha', async () => {
  const ds = new DiskStreamer({ concurrency: 2, readTimeoutMs: 40 });
  const presa = ds.start(porta(), leitor(() => new Promise(() => {})), { from: 0, priority: PRIORITY_ON_AIR });
  const p = porta();
  const boa = ds.start(p, leitor(trecho), { from: 0, priority: PRIORITY_ON_AIR });
  await Promise.all([presa.done, boa.done]);
  assert.equal(presa.failed, true);
  assert.equal(boa.failed, false);
  assert.ok(p.msgs.some((m) => m.type === 'append'));
});

test('falha passageira do disco não derruba a faixa', async () => {
  let n = 0;
  const ds = new DiskStreamer({ concurrency: 1 });
  const h = ds.start(porta(), leitor((s, c) => (n++ < 2 ? Promise.reject(new Error('disco')) : trecho(s, c))), { from: 0, priority: PRIORITY_ON_AIR });
  await h.done;
  assert.equal(h.failed, false);
});

test('trecho do meio que volta vazio conta como falha, não como faixa entregue', async () => {
  const ds = new DiskStreamer({ concurrency: 1 });
  const h = ds.start(porta(), leitor(async () => [new Int16Array(0)]), { from: 0, priority: PRIORITY_ON_AIR });
  await h.done;
  assert.equal(h.failed, true);
});

test('um trecho ruim não apaga nem segura o resto da faixa', async () => {
  const ds = new DiskStreamer({ concurrency: 1 });
  const p = porta();
  const ruim = 65536;
  const h = ds.start(p, leitor((s, c) => (s === ruim ? Promise.reject(new Error('setor ruim')) : trecho(s, c))), { from: 0, priority: PRIORITY_ON_AIR });
  await h.done;
  assert.equal(h.failed, true);
  const fim = Math.max(...p.msgs.filter((m) => m.type === 'append').map((m) => m.offset));
  assert.ok(fim > ruim, 'o que vem depois do trecho ruim chegou');
  // o reparo completa só o que falta, sem zerar o reprodutor
  const p2 = porta();
  const h2 = ds.start(p2, leitor(trecho), { from: 0, priority: PRIORITY_ON_AIR, have: h.delivered() });
  await h2.done;
  assert.equal(h2.failed, false);
  assert.ok(!p2.msgs.some((m) => m.type === 'stream'), 'não apaga o que já tinha');
  assert.deepEqual(p2.msgs.map((m) => m.offset), [ruim]);
  assert.deepEqual(h2.delivered(), [[0, SR * 4]]);
});

test('disco parado um instante, com várias leituras da mesma faixa, não derruba a faixa', async () => {
  const volta = Date.now() + 60;
  const ds = new DiskStreamer({ concurrency: 6, readTimeoutMs: 40 });
  const h = ds.start(porta(), leitor(async (s, c) => { const ms = volta - Date.now(); if (ms > 0) await new Promise((r) => setTimeout(r, ms)); return trecho(s, c); }), { from: 0, priority: PRIORITY_ON_AIR });
  await h.done;
  assert.equal(h.failed, false);
});

test('o motor não guarda nem reaproveita reprodutor que ficou sem áudio', () => {
  const src = readFileSync(new URL('../src/lib/audioEngine.ts', import.meta.url), 'utf8');
  const parte = (nome, tam = 1600) => { const i = src.indexOf(nome); assert.ok(i > 0, nome); return src.slice(i, i + tam); };
  assert.match(parte('private hasDeadNode('), /failedFeeds\.has/);
  assert.match(parte('private retainForReuse('), /failedFeeds\.has\(x\.node\)\)\) return false/);
  assert.match(parte('private feedDisk('), /handle\.failed\) this\.handleFailedFeed\(node, reader, handle\.delivered\(\)\)/);
  const falha = parte('private handleFailedFeed(');
  assert.match(falha, /invalidatePrepared\(songId\)/);
  assert.match(falha, /repairFeed\(clipId\)/);
});
