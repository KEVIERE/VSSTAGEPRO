// Velocidade e volume da criação do VS por IA: placa de vídeo quando o computador tem, sem separar a
// música duas vezes, e cada faixa no volume que tem na música.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const ler = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const { fitPeak } = await import('../src/lib/stemLevel.ts');
const buf = (chs) => ({ numberOfChannels: chs.length, length: chs[0].length, getChannelData: (c) => chs[c] });

test('faixa que passa do pico desce para caber e o ganho devolve o volume', () => {
  const b = buf([Float32Array.of(0.2, -1.4, 0.5), Float32Array.of(0.1, 0.7, 0)]);
  const g = fitPeak(b);
  assert.ok(Math.abs(b.getChannelData(0)[1]) <= 0.9901);
  assert.ok(Math.abs(b.getChannelData(0)[1] * g + 1.4) < 1e-5);
  assert.ok(Math.abs(b.getChannelData(1)[1] * g - 0.7) < 1e-5);
});

test('faixa que já cabe não muda', () => {
  const b = buf([Float32Array.of(0.2, -0.9)]);
  assert.equal(fitPeak(b), 1);
  assert.ok(Math.abs(b.getChannelData(0)[1] + 0.9) < 1e-6);
});

test('peças da bateria entram no volume da bateria, sem atenuar', () => {
  const s = ler('src/lib/stemSeparator.ts');
  assert.match(s, /const aux = drumsGain;/);
  assert.doesNotMatch(s, /1 \/ Math\.sqrt/);
});

test('os scripts da IA vão desempacotados no instalador', () => {
  const pkg = JSON.parse(ler('desktop/package.json'));
  for (const f of ['stemRunner.py', 'aiDevice.py', 'drumPieceSeparator.py', 'structureReader.py']) {
    assert.ok(pkg.build.files.includes(f), `files: ${f}`);
    assert.ok(pkg.build.asarUnpack.includes(f), `asarUnpack: ${f}`);
    assert.ok(fs.existsSync(new URL(`../desktop/${f}`, import.meta.url)));
  }
});

test('a placa de vídeo que falha volta para o processador, e Mac Intel testa antes', () => {
  const dev = ler('desktop/aiDevice.py');
  assert.match(dev, /platform\.machine\(\) == "arm64"/);
  assert.match(dev, /_write_state\(key, f"testando\{tries \+ 1\}"\)/, 'marca antes do teste, com limite de tentativas');
  assert.match(ler('desktop/stemRunner.py'), /seguindo no processador/);
  assert.match(ler('desktop/stemSeparatorLocal.js'), /attempt\(\{ VS_AI_DEVICE: 'cpu' \}\)/);
});

test('regiões de VS criado pela IA usam as faixas já separadas', () => {
  assert.match(ler('src/lib/importManager.ts'), /songId\.startsWith\('song-ai-'\)/);
  assert.match(ler('desktop/structureReader.js'), /'--stems', workDir/);
});
