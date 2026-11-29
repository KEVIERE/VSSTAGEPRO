// Termos de Uso e Política de Privacidade: versão em vigor e endereço das páginas.
// Quem cria conta aceita esta versão; ela fica gravada na conta (terms_version, terms_accepted_at).
// Mudou o texto de forma relevante? Troque a versão e a data em LegalPage.tsx.
export const TERMS_VERSION = '2026-11-29';

const SITE = 'https://vsstagepro.com.br';

/** No site o link é da própria página; no programa abre o site no navegador. */
export function legalHref(doc: 'termos' | 'privacidade'): string {
  const desktop = typeof window !== 'undefined' && !!(window as unknown as { vsDesktop?: unknown }).vsDesktop;
  return desktop ? `${SITE}/${doc}` : `/${doc}`;
}

/** Dados do aceite para gravar na conta junto com o cadastro. */
export function termsAcceptance(now = new Date()) {
  return { terms_version: TERMS_VERSION, terms_accepted_at: now.toISOString() };
}
