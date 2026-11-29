// Termos de Uso e Política de Privacidade: aviso curto ("Ao continuar, você aceita...") ao
// entrar e ao criar conta, no programa, no download e na assinatura; a versão fica gravada na conta.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const SCREENS = ['src/components/DirectorAccess.tsx', 'src/components/DownloadAccess.tsx', 'src/components/sales/PricingPage.tsx'];

test('toda tela de entrar e criar conta mostra o aviso dos termos, sem caixinha', () => {
  for (const f of SCREENS) {
    const s = src(f);
    assert.match(s, /\n\s+<TermsNotice \/>/, f);
    assert.doesNotMatch(s, /<TermsCheck|acceptTerms|terms_required/, f);
    assert.match(s, /\.\.\.termsAcceptance\(\)/, f);
  }
  assert.match(src('src/components/auth/TermsCheck.tsx'), /Ao continuar, você aceita os/);
});

test('páginas de Termos e Privacidade existem no site', () => {
  const app = src('src/App.tsx');
  assert.match(app, /seg === 'termos'/);
  assert.match(app, /seg === 'privacidade'/);
  const legal = src('src/lib/legal.ts');
  assert.match(legal, /https:\/\/vsstagepro\.com\.br/);
  assert.doesNotMatch(src('src/components/legal/LegalPage.tsx'), /—/);
});
