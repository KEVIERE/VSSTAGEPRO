// Entrar e criar conta: o mesmo botão do Google e os mesmos campos com rótulo no programa, no site
// e na assinatura; o painel ao lado some no celular.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
const SCREENS = ['components/DirectorAccess.tsx', 'components/DownloadAccess.tsx', 'components/sales/PricingPage.tsx'];

test('botão do Google tem um texto só nas três telas', () => {
  assert.match(src('components/auth/GoogleButton.tsx'), /label = 'Continuar com o Google'/);
  for (const f of SCREENS) {
    assert.match(src(f), /<GoogleButton/, f);
    assert.doesNotMatch(src(f), /Criar conta com o Google/, f);
  }
});

test('campos de e-mail e senha têm rótulo visível', () => {
  for (const f of SCREENS) {
    assert.match(src(f), /label="Senha"|'Nova senha' : 'Senha'/, f);
    assert.match(src(f), /icon=\{Mail\} label=/, f);
  }
  assert.match(src('components/auth/Field.tsx'), /<span className="access-label">\{label\}<\/span>/);
});

test('painel ao lado só em tela larga', () => {
  const css = src('index.css');
  assert.match(css, /\.access-aside \{ display: none; \}/);
  assert.match(css, /@media \(min-width: 900px\) \{\s*\.access-card\.has-aside/);
  const aside = src('components/auth/AccountAside.tsx');
  assert.doesNotMatch(aside, /playback|—/i);
});
