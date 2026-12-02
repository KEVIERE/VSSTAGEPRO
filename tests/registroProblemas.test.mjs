// Todo problema do programa de um cliente vai ao painel do dono e ao Telegram dele.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PROBLEM_LABELS, problemText } from '../supabase/functions/_shared/problemAlert.ts';

const require = createRequire(import.meta.url);
const ler = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('o aviso no Telegram diz o problema, o usuário, o computador e a versão, sem emoji', () => {
  const t = problemText({
    kind: 'engasgo', message: 'O som engasgou 3 vezes em "Teste".', email: 'cliente@exemplo.com', at: new Date('2026-12-02T15:00:00Z'),
    detail: { machine: { platform: 'darwin', arch: 'x64', cpu: 'Intel Core i9-9880H', ramGb: 16, os: 'macOS 14.6', appVersion: '1.2.58' } },
  });
  assert.match(t, /Som engasgou tocando/);
  assert.match(t, /cliente@exemplo\.com/);
  assert.match(t, /Mac x64, Intel Core i9-9880H, 16 GB/);
  assert.match(t, /Versão: 1\.2\.58/);
  assert.doesNotMatch(t, /\p{Extended_Pictographic}/u);
  for (const k of ['fechou_sozinho', 'queda_processo', 'som_mudo', 'volume_sem_efeito', 'separacao', 'disco_atrasado', 'erro_tela']) assert.ok(PROBLEM_LABELS[k], k);
});

test('programa que fechou sem ser pelo Sair é registrado na próxima abertura, com o que estava fazendo', () => {
  const log = require('../desktop/problemLog.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'vs-problemas-'));
  log.start(dir, '1.2.58');
  log.setState({ playing: true });
  // sem cleanExit: caiu
  log.start(dir, '1.2.58');
  const got = log.takePending();
  assert.equal(got.length, 1);
  assert.equal(got[0].kind, 'fechou_sozinho');
  assert.match(got[0].message, /tocando música/);
  assert.equal(log.takePending().length, 1, 'fica até a tela confirmar que mandou');
  log.clearPending(1);
  assert.deepEqual(log.takePending(), [], 'confirmado: sai do arquivo');
  log.cleanExit();
  assert.equal(existsSync(path.join(dir, 'sessao-aberta.json')), false);
  log.start(dir, '1.2.58');
  assert.deepEqual(log.takePending(), [], 'saiu pelo Sair: nada a avisar');
});

test('cada tipo de problema está ligado onde acontece', () => {
  const eng = ler('src/lib/audioEngine.ts');
  for (const k of ['engasgo', 'disco_atrasado', 'reprodutor_caiu', 'volume_sem_efeito', 'erro_saida_som', 'aviso_tocando', 'som_mudo', 'som_travado', 'play_lento']) {
    assert.match(eng, new RegExp(`reportAppError\\('${k}'`), k);
  }
  const main = ler('desktop/main.js');
  assert.match(main, /app\.on\('child-process-gone'/);
  assert.match(main, /app\.on\('render-process-gone'/);
  assert.match(main, /app\.on\('will-quit', \(\) => problemLog\.cleanExit\(\)\)/);
  assert.match(ler('src/App.tsx'), /watchAppProblems\(\)/);
  assert.match(ler('src/components/AiStemSeparatorDialog.tsx'), /reportAppError\('separacao', msg/);
  const rep = ler('src/lib/appErrorReport.ts');
  assert.match(rep, /functions\.invoke\('app-error'/);
  assert.match(rep, /report_app_error/, 'servidor antigo: grava direto');
  assert.match(ler('supabase/config.toml'), /\[functions\.app-error\]\nverify_jwt = true/);
});

test('sem aviso falso: atualização, PC desligado, avisos de uso e faixas que só entram depois', async () => {
  const log = require('../desktop/problemLog.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'vs-problemas-'));
  log.start(dir, '1.2.58');
  log.start(dir, '1.2.59');
  assert.deepEqual(log.takePending(), [], 'versão nova aberta: foi a atualização');
  const { playbackProblem } = await import('../src/lib/audioEngine.ts').catch(() => ({ playbackProblem: null }));
  if (playbackProblem) {
    assert.equal(playbackProblem('Importação ignorada: X já existe no repertório.'), false);
    assert.equal(playbackProblem('A música está tocando; só não entrou a faixa: Baixo.'), true);
  }
  const { PlayerCheck, QUIET_ROUNDS } = await import('../src/lib/playerCheck.ts');
  const c = new PlayerCheck();
  let v = 'ok';
  for (let i = 0; i < QUIET_ROUNDS + 2; i++) v = c.judge({ asked: 3, answered: 3, running: 3, sounding: 0, playersPeak: 0, silenceExplained: false });
  assert.equal(v, 'ok', 'faixas que ainda não começaram não são silêncio');
  const fn = ler('supabase/functions/app-error/index.ts');
  assert.match(fn, /kind in PROBLEM_LABELS/);
  assert.match(fn, /< 6;/);
  assert.match(ler('desktop/main.js'), /problemLog\.cleanExit\(\);\n\s*selfUpdate\.relaunchFromPath/);
});
