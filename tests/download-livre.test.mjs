// Download sem cadastro: a pessoa baixa direto e cria a conta quando abre o programa.
// O teste de 48 horas começa na primeira abertura; o site manda um "Lead" ao clicar em baixar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('a página de download não pede login', () => {
  const page = src('src/components/MacDownloadPage.tsx');
  assert.doesNotMatch(page, /DownloadAccess/);
  assert.doesNotMatch(page, /onSignOut|session\.user/);
  assert.match(page, /Não precisa de cadastro para baixar/);
});

test('clicar em baixar manda o Lead do Pixel', () => {
  assert.match(src('src/components/MacDownloadPage.tsx'), /metaDownload\(build\.arch\)/);
  assert.match(src('src/lib/metaPixel.ts'), /track\('Lead'/);
});

test('a Área do Assinante e o Stage Download continuam pedindo conta', () => {
  assert.match(src('src/components/SubscriberArea.tsx'), /<DownloadAccess/);
  assert.match(src('src/components/StageDownloadPage.tsx'), /<DownloadAccess/);
});

test('primeira abertura do programa já mostra "Criar conta"', () => {
  const da = src('src/components/DirectorAccess.tsx');
  assert.match(da, /useState<'signin' \| 'signup' \| 'forgot'>\(\(\) => \(hadAccountHere\(\) \? 'signin' : 'signup'\)\)/);
  assert.match(da, /localStorage\.setItem\(HAD_ACCOUNT_LS, '1'\)/);
});
