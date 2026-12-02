// Antes de criar o VS com IA: disco sem espaço barra, pouca memória avisa, e o erro vai para o painel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ler = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const { check, machine } = require('../desktop/separationCheck.js');

test('dados do computador saem completos', () => {
  const m = machine('9.9.9');
  assert.equal(m.appVersion, '9.9.9');
  assert.equal(m.platform, process.platform);
  assert.ok(m.ramGb > 0 && m.threads > 0);
  assert.ok(m.freeDiskGb === null || m.freeDiskGb >= 0);
});

test('Avançado pede bem mais disco que o Padrão, e o modelo a baixar entra na conta', () => {
  const padrao = check('padrao', 240);
  const avancado = check('avancado', 240);
  const comModelo = check('avancado', 240, { modelBytes: 2 ** 30 });
  assert.ok(avancado.needDiskGb > padrao.needDiskGb * 3);
  assert.ok(Math.abs(comModelo.needDiskGb - avancado.needDiskGb - 1) < 0.15);
});

test('disco cheio barra com o motivo em português', () => {
  const statfs = fs.statfsSync;
  fs.statfsSync = () => ({ bavail: 100, bsize: 4096 });
  try {
    const r = check('padrao', 240);
    assert.equal(r.ok, false);
    assert.match(r.block, /Falta espaço/);
  } finally { fs.statfsSync = statfs; }
});

test('erro da separação vai para o painel, cancelamento não', () => {
  const s = ler('src/lib/stemSeparator.ts');
  const i = s.indexOf("reportAppError('separacao'");
  assert.ok(i > 0);
  assert.ok(s.lastIndexOf('SEPARATION_CANCELLED', i) > s.lastIndexOf('.catch((err)', i));
  assert.match(s, /reportAppError\('separacao_avancado'/);
  assert.match(ler('supabase/migrations/20261202120000_erros_do_programa.sql'), /GRANT EXECUTE ON FUNCTION report_app_error\(text, text, jsonb\) TO authenticated/);
});

test('no Windows o motor de IA usa o PyTorch com vetorização', () => {
  assert.match(ler('desktop/scripts/prepareAiEngine.sh'), /win-x64[\s\S]*TORCH_VERSION="2\.4\.1"/);
});

test('recomenda o modo que cabe no computador e avisa quando a escolha pesa', async () => {
  const { recommendMode, heavyWarning } = await import('../src/lib/separationTime.ts');
  const tempos = (p, pa, a) => (m) => ({ playback: p, padrao: pa, avancado: a })[m];
  const fraco = { device: 'cpu', computer: { cpu: 'i5', threads: 8, ramGb: 8 } };
  const m2 = { device: 'mps', computer: { cpu: 'M2', threads: 8, ramGb: 8 } };
  // i5 de 8 GB: Avançado leva 1 h e a memória não dá
  assert.equal(recommendMode(tempos(120, 240, 4200), fraco, true), 'padrao');
  assert.match(heavyWarning('avancado', 'padrao', tempos(120, 240, 4200), fraco), /cerca de 1 h 10 min e, com 8 GB de memória, pode parar no meio\. O Padrão fica pronto em cerca de 4 min/);
  assert.equal(heavyWarning('padrao', 'padrao', tempos(120, 240, 4200), fraco), null);
  // chip M de 8 GB: o Avançado cabe
  assert.equal(recommendMode(tempos(60, 60, 200), m2, true), 'avancado');
  // muito lento até no Padrão: Playback
  assert.equal(recommendMode(tempos(500, 1200, 5000), fraco, true), 'playback');
  // sem medida, sem recomendação
  assert.equal(recommendMode(() => null, null, true), null);
});
