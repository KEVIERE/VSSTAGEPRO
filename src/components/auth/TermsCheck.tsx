// Aviso dos Termos de Uso e da Política de Privacidade embaixo do botão do Google, em "Entrar"
// e em "Criar conta": continuar é aceitar (a versão aceita fica gravada no cadastro por e-mail).
import { legalHref } from '@/lib/legal';

export function TermsNotice() {
  const link = 'underline underline-offset-2 hover:text-logic-text';
  return (
    <p className="text-[0.72rem] leading-snug text-logic-text-muted text-center">
      Ao continuar, você aceita os{' '}
      <a href={legalHref('termos')} target="_blank" rel="noopener noreferrer" className={link}>Termos de Uso</a>
      {' '}e a{' '}
      <a href={legalHref('privacidade')} target="_blank" rel="noopener noreferrer" className={link}>Política de Privacidade</a>.
    </p>
  );
}
