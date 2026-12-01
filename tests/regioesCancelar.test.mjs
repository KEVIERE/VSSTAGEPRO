// Cancelar as regiões automáticas: para na hora, em qualquer etapa, e dá para começar outra em seguida.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('o leitor de estrutura para no Cancelar, abrindo ou rodando, e aceita outra análise logo depois', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-cancela-'));
  const manifest = require('../desktop/structure-model.json');
  for (const f of manifest.files) { fs.mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true }); fs.writeFileSync(path.join(dir, f.path), ''); fs.truncateSync(path.join(dir, f.path), f.size); }
  // Python de mentira: a conferência dos pacotes passa, a análise fica rodando
  const py = path.join(dir, 'python');
  fs.writeFileSync(py, '#!/bin/sh\ncase "$2" in -c) exit 0;; esac\nexec sleep 30\n', { mode: 0o755 });
  process.env.VS_STRUCTURE_PYTHON = py;
  process.env.VS_STRUCTURE_WEIGHTS = dir;
  const reader = require('../desktop/structureReader.js');
  const wav = new ArrayBuffer(64);
  // abrindo
  let a = reader.analyze(wav);
  reader.cancel();
  assert.deepEqual(await a, { why: 'canceled' });
  // rodando
  a = reader.analyze(wav);
  const t0 = Date.now();
  while (!(await reader.status()).busy && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await reader.status()).busy, true);
  const t = Date.now();
  assert.equal(reader.cancel(), true);
  const b = reader.analyze(wav);
  assert.notEqual((await a).why, undefined);
  assert.ok(Date.now() - t < 3000, 'parou na hora');
  const t1 = Date.now();
  while (!(await reader.status()).busy && Date.now() - t1 < 5000) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await reader.status()).busy, true, 'a seguinte começou');
  reader.cancel();
  assert.deepEqual(await b, { why: 'canceled' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a tela usa a mesma parada em todas as etapas', () => {
  const s = fs.readFileSync(new URL('../src/lib/autoRegions.ts', import.meta.url), 'utf8');
  assert.match(s, /structureAudio\(songId, song\.duration, stop, withModel, stemsAllowed\)/);
  assert.equal(s.match(/if \(stop\(\)\) return CANCELED;/g).length, 5);
});
