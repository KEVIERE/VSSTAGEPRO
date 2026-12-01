// Modo Avançado da separação: muitos instrumentos, cada um na sua faixa, sem derrubar o modo Padrão.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ler = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const model = require('../desktop/advancedModel.js');
const manifest = require('../desktop/advanced-model.json');
const py = ler('desktop/stemAdvanced.py');
const extras = [...py.slice(py.indexOf('EXTRAS = ['), py.indexOf(']\nBASE')).matchAll(/\("([a-z]+)", "([a-z_-]+)"\)/g)].map((m) => [m[1], m[2]]);

test('cada instrumento do motor tem faixa no programa e peça no pacote', () => {
  assert.ok(extras.length >= 16);
  const ts = ler('src/lib/stemSeparator.ts');
  const ids = [...ts.slice(ts.indexOf('ADVANCED_STEMS'), ts.indexOf('ADVANCED_MAX_SEC')).matchAll(/id: '([a-z]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...ids].sort(), [...extras.map((e) => e[0]), 'publico'].sort());
  const files = manifest.files.map((f) => f.name);
  for (const head of ['corpo', 'publico', 'vocal', 'drums', 'bass', ...extras.map((e) => e[1])]) assert.ok(files.includes(`${head}.pt`), head);
  const store = ler('src/store.ts');
  for (const m of ts.slice(ts.indexOf('ADVANCED_STEMS'), ts.indexOf('ADVANCED_MAX_SEC')).matchAll(/parent: '([a-z-]+)'/g)) assert.ok(store.includes(`id: '${m[1]}'`), m[1]);
});

test('a trava de duração é a mesma nos dois lados', () => {
  assert.match(py, /MAX_SEC = 15 \* 60/);
  assert.match(ler('src/lib/stemSeparator.ts'), /ADVANCED_MAX_SEC = 15 \* 60/);
});

test('os arquivos vão no instalador, e o motor fora do asar', () => {
  const pkg = JSON.parse(ler('desktop/package.json'));
  for (const f of ['stemAdvanced.py', 'roformer.py', 'crowdNet.py', 'roformerMlx.py']) {
    assert.ok(pkg.build.files.includes(f));
    assert.ok(pkg.build.asarUnpack.includes(f));
  }
  assert.ok(pkg.build.files.includes('advanced-model.json'));
});

const pyAvailable = spawnSync('python3', ['--version']).status === 0;
test('entra só o instrumento que a música tem, e o mesmo som não entra duas vezes', { skip: !pyAvailable }, () => {
  const code = `
import sys, json
sys.path.insert(0, sys.argv[1])
from stemAdvanced import keep_present
m = 0.1
print(json.dumps(keep_present(m, {
  "violao": (0.03, 0.05, {"orgao": 0.1, "sanfona": 0.1}),
  "sanfona": (0.02, 0.04, {"orgao": 0.8, "violao": 0.1}),
  "orgao": (0.01, 0.02, {"sanfona": 0.8, "violao": 0.1}),
  "harpa": (0.0005, 0.001, {}),
  "sax": (0.002, 0.02, {}),
})))`;
  const r = spawnSync('python3', ['-c', code, new URL('../desktop', import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), ['violao', 'sanfona', 'sax']); // órgão era a sanfona ouvida de novo; harpa não existe; sax é só um solo
});

const peca = (txt) => ({ name: `${txt}.pt`, size: Buffer.byteLength(txt), sha256: crypto.createHash('sha256').update(txt).digest('hex') });
const pasta = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vs-avancado-'));
const baixa = (conteudo) => async (url, file) => { const p = `${file}.part`; fs.writeFileSync(p, conteudo(path.basename(url))); return p; };

test('baixa, confere e só então vale', async () => {
  const dir = pasta(), m = { baseUrl: 'https://x', files: [peca('corpo'), peca('voz')] };
  assert.equal(model.isReady(m, dir), false);
  let fim = null;
  await model._run((a, b) => { fim = [a, b]; }, undefined, { manifest: m, dir, fetchFile: baixa((n) => n.replace('.pt', '')), retryMs: 0 });
  assert.equal(model.isReady(m, dir), true);
  assert.deepEqual(fim, [8, 8]);
});

test('peça trocada no caminho é recusada', async () => {
  const dir = pasta(), m = { baseUrl: 'https://x', files: [peca('corpo')] };
  await assert.rejects(model._run(null, undefined, { manifest: m, dir, fetchFile: baixa(() => 'trocz'), retryMs: 0 }), /diferente/);
  assert.equal(model.isReady(m, dir), false);
});

test('cancelar no download não tenta de novo', async () => {
  const dir = pasta(), c = new AbortController(), m = { baseUrl: 'https://x', files: [peca('corpo')] };
  let n = 0;
  await assert.rejects(model._run(null, c.signal, { manifest: m, dir, retryMs: 0, fetchFile: async () => { n++; c.abort(); throw new Error('parou'); } }));
  assert.equal(n, 1);
});

test('falhar no Avançado deixa as faixas do Padrão e avisa', () => {
  assert.match(py, /VS_AVANCADO_FALHOU/);
  assert.ok(py.indexOf('swap_folder(ready, stems_dir)') > py.indexOf('write("other", rest)'), 'só troca depois de tudo pronto');
  assert.match(ler('src/lib/stemSeparator.ts'), /o VS foi criado no modo Padrão, porque/);
  assert.match(ler('desktop/stemSeparatorLocal.js'), /modelDownload\?\.abort\(\)/);
});

test('o motor da Apple vem no instalador do Apple Silicon e, sem ele, a separação segue pelo torch', () => {
  const sh = ler('desktop/scripts/prepareAiEngine.sh');
  assert.match(sh, /MLX_VERSION="0\.32\.4"/);
  assert.match(sh, /if \[ "\$ARCH" = "arm64" \]; then\n {2}echo "3a\./);
  assert.match(sh, /--platform macosx_14_0_arm64/);
  assert.match(py, /seguindo pelo torch/);
  assert.match(py, /platform\.machine\(\) != "arm64"/);
  // o mesmo piso de silêncio nos dois motores
  assert.match(py, /SILENT = 1e-5/);
  assert.match(ler('desktop/roformerMlx.py'), /FLOOR = 1e-5/);
});

const mlx = [process.env.VS_MLX_PYTHON, '/opt/homebrew/bin/python3.15'].find((p) => p && spawnSync(p, ['-c', 'import mlx.core']).status === 0);
test('o motor da Apple desfaz o espectro sem mexer no som, e lê os pesos do torch', { skip: !mlx }, () => {
  const r = spawnSync(mlx, ['-B', '-c', `
import sys; sys.path.insert(0, sys.argv[1])
import mlx.core as mx, roformerMlx as R
m = R.Model.__new__(R.Model); import math
m.win = 0.5 - 0.5 * mx.cos(2 * math.pi * mx.arange(R.N_FFT) / R.N_FFT)
x = mx.random.normal((2, 441000)); y = m.wave(m.spec(x), 441000)
print(y.shape[1], float(mx.abs(x - y).max()) < 1e-4, m.spec(x).shape)
`, new URL('../desktop', import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^441000 True \(2, 862, 1025\)/);
});

const torchPy = [process.env.VS_TEST_PYTHON, 'python3'].find((p) => p && spawnSync(p, ['-c', 'import torch']).status === 0);
test('a emenda dos pedaços devolve o áudio inteiro, com silêncio no meio e qualquer duração', { skip: !torchPy }, () => {
  const r = spawnSync(torchPy, ['-B', '-c', `
import sys, os, tempfile; sys.path.insert(0, sys.argv[1])
import torch, stemAdvanced as A
for secs in (3, 9, 17.3, 41):
    n = int(secs * A.SR); x = torch.randn(2, n); pad = A.CHUNK - A.STEP
    wave = torch.nn.functional.pad(x[None], (pad, pad), mode="reflect")[0]
    starts = [i for i in range(0, wave.shape[1], A.STEP) if i < pad + n]
    d = tempfile.mkdtemp(); j = A.Joiner(os.path.join(d, "a.f32"), starts, n); s = A.Joiner(os.path.join(d, "b.f32"), starts, n)
    for k, i in enumerate(starts):
        p = wave[:, i:i + A.CHUNK]; j.add(k, torch.nn.functional.pad(p, (0, A.CHUNK - p.shape[1]))); s.add(k, None)
    print(secs, j.read().shape == x.shape, float((j.read() - x).abs().max()) < 1e-4, float(s.read().abs().max()))
`, new URL('../desktop', import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split('\n').filter((l) => / True True 0\.0$/.test(l)).length, 4, r.stdout);
});

test('Playback: só voz e o resto, o mesmo motor em todas as versões, e a soma é a música', () => {
  const run = ler('desktop/stemRunner.py');
  assert.match(run, /"--two-stems", "vocals"/);
  assert.match(run, /x\[:, :n\] -= voice\[:, :n\]/);
  const js = ler('desktop/stemSeparatorLocal.js');
  assert.match(js, /playback \? \['--playback'\] : \[\]/);
  assert.match(js, /file\(playback \? 'other' : 'drums'\)/);
  assert.match(ler('desktop/main.js'), /\['avancado', 'vozes', 'playback'\]\.includes\(opts\.quality\)/);
  const ts = ler('src/lib/stemSeparator.ts');
  assert.match(ts, /childName: playback \? 'Playback' : 'Outros Instrumentos'/);
  assert.match(ts, /if \(!playback\) stemConfigs\.push\(/);
  assert.match(ler('src/components/AiStemSeparatorDialog.tsx'), /\['playback', 'Playback'/);
});
