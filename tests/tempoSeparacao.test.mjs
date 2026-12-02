// Tempo estimado da criação do VS, de acordo com o computador.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { computerLabel, estimateSeconds, nextHistory, slowAdvice, timeLabel } from '../src/lib/separationTime.ts';

const require = createRequire(import.meta.url);
const ler = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const m2 = { device: 'mps', demucs: 0.135, advanced: 0.3, mlx: true, load: 1, computer: { cpu: 'Apple M2', threads: 8, ramGb: 8 } };
const i5 = { device: 'cpu', demucs: 1.6, advanced: 8, load: 4, computer: { cpu: 'Intel Core i5-8250U', threads: 8, ramGb: 8 } };

test('cada computador tem o seu tempo, e os modos ficam em ordem', () => {
  for (const s of [m2, i5]) {
    const [a, b, c] = ['playback', 'padrao', 'avancado'].map((q) => estimateSeconds(q, 240, s));
    assert.ok(a <= b && b < c, `${a} ${b} ${c}`);
  }
  assert.ok(estimateSeconds('avancado', 240, m2) < 6 * 60);
  assert.ok(estimateSeconds('avancado', 240, i5) > 30 * 60);
  assert.equal(slowAdvice('avancado', estimateSeconds('avancado', 240, m2)), null);
  assert.match(slowAdvice('avancado', estimateSeconds('avancado', 240, i5)), /Padrão e o Playback/);
});

test('sem medida não inventa tempo', () => {
  assert.equal(estimateSeconds('padrao', 240, null), null);
  assert.equal(estimateSeconds('avancado', 240, { demucs: 1 }), null);
  assert.equal(estimateSeconds('padrao', 0, m2), null);
});

test('o tempo real do computador vale mais que a estimativa, e se ajusta', () => {
  const h = nextHistory({}, 'padrao', 15 + 480, 240);
  assert.equal(h.padrao, 2);
  assert.equal(estimateSeconds('padrao', 120, i5, h), 15 + 240);
  assert.equal(nextHistory(h, 'padrao', 15 + 240, 240).padrao, 1.5);
  assert.deepEqual(nextHistory(h, 'padrao', 60, 10), h, 'trecho curto não ensina');
});

test('o texto do tempo é arredondado sem prometer minuto exato', () => {
  assert.equal(timeLabel(30), 'menos de 1 min');
  assert.equal(timeLabel(250), 'cerca de 4 min');
  assert.equal(timeLabel(26 * 60), 'cerca de 25 min');
  assert.equal(timeLabel(70 * 60), 'cerca de 1 h 10 min');
  assert.equal(computerLabel(i5), 'Intel Core i5-8250U, 8 GB, só o processador');
});

test('a medição só lê a linha certa, e sai da frente da separação', () => {
  const speed = require('../desktop/aiSpeed.js');
  assert.equal(speed._parse('lixo'), null);
  assert.equal(speed._parse('VS_VELOCIDADE {"demucs":0,"advanced":1}'), null);
  assert.equal(speed._parse('aviso\nVS_VELOCIDADE {"device":"cpu","demucs":0.5,"advanced":2.4}\n').advanced, 2.4);
  assert.match(ler('desktop/main.js'), /if \(!HEAVY\.has\(name\)\) return fn\(\.\.\.args\);[\s\S]{0,160}ifLoaded\(SPEED\)\?\.stop\(\)/);
  assert.match(ler('desktop/main.js'), /heavyJobs === 0 && !showPlaying/);
  const pkg = JSON.parse(ler('desktop/package.json'));
  assert.ok(pkg.build.files.includes('speedTest.py') && pkg.build.asarUnpack.includes('speedTest.py'));
});

test('o Avançado tem teste próprio da placa em Mac Intel, e o Público ouve antes só os trechos suspeitos', () => {
  const dev = ler('desktop/aiDevice.py');
  assert.match(dev, /def pick_advanced/);
  assert.match(dev, /_begin_test\(key, known\)/);
  const adv = ler('desktop/stemAdvanced.py');
  assert.match(adv, /where = aiDevice\.pick_advanced\(\)/);
  assert.match(adv, /crowd_windows\(rest, size\)/);
});

test('som travado: o relógio parado com música pedida reinicia o serviço de som, sem repetir em seguida', async () => {
  const { AudioClockWatch, FROZEN_TICKS, REPAIR_GAP_MS } = await import('../src/lib/audioClockWatch.ts');
  const w = new AudioClockWatch();
  let now = 0;
  const t = (wanted, clock) => w.tick(wanted, clock, (now += 500));
  for (let i = 0; i < 40; i++) assert.equal(t(true, i), false, 'andando');
  for (let i = 0; i < 40; i++) assert.equal(t(false, 40), false, 'parado de propósito');
  const hits = [];
  for (let i = 0; i < 60; i++) if (t(true, 40)) hits.push(now);
  assert.ok(hits.length >= 2 && hits[1] - hits[0] >= REPAIR_GAP_MS);
  assert.ok(FROZEN_TICKS * 500 >= 3000);
  assert.match(ler('src/lib/audioEngine.ts'), /await this\.wake\(ctx\)/);
  assert.match(ler('desktop/main.js'), /handle\('restartAudioService'/);
});

test('cancelar sai à força se o motor não sair por bem, e nunca deixa a janela presa', () => {
  assert.match(ler('desktop/stemSeparatorLocal.js'), /send\('SIGKILL'\)/);
  assert.match(ler('src/components/AiStemSeparatorDialog.tsx'), /decodeFile\(file\);\s*if \(cancelRef\.current\) throw/);
});
