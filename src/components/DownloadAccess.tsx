import { useEffect, useState } from 'react';
import { authRedirect } from '@/lib/authRedirect';
import { ChevronLeft, Eye, EyeOff, KeyRound, Loader2, Lock, Mail, Phone, User } from 'lucide-react';
import { maskPhone, normalizePhone, signInWithGoogle } from '@/lib/authFlow';

const SAVED_EMAIL_LS = 'vs-download-login-email';

function savedLogin(): { email: string; remember: boolean } {
  try {
    const email = localStorage.getItem(SAVED_EMAIL_LS) ?? '';
    return { email, remember: Boolean(email) };
  } catch {
    return { email: '', remember: false };
  }
}
import type { Session } from '@supabase/supabase-js';
import { clearLocalSession, emailLinkType, supabase } from '@/lib/supabaseClient';
import { friendlyError } from '@/lib/friendlyError';
import { metaCompleteRegistration } from '@/lib/metaPixel';
import VsLogo from '@/components/VsLogo';
import Field from '@/components/auth/Field';
import GoogleButton, { OrDivider } from '@/components/auth/GoogleButton';
import { TermsNotice } from '@/components/auth/TermsCheck';
import { termsAcceptance } from '@/lib/legal';
import { AccessCard, AccessNotice, AccessStage, AccessStatus, AccessTitle } from '@/components/access/AccessChrome';

type View = 'signin' | 'signup' | 'forgot' | 'recovery';

const TITLES: Record<View, string> = {
  signin: 'ENTRAR',
  signup: 'CRIAR CONTA',
  forgot: 'RECUPERAR SENHA',
  recovery: 'NOVA SENHA',
};

// Gate da página de downloads: só libera os botões de baixar depois de
// entrar ou criar conta — a mesma conta usada para abrir o VS Stage.
type GateText = { heading: string; signin: string; signup: string; button: string };

const DOWNLOAD_TEXT: GateText = {
  heading: 'Acessar Downloads',
  // o teste de 48 horas começa na primeira abertura do programa, não no cadastro
  signin: 'Entre com seu e-mail para liberar o download. Seu teste grátis de 48 horas começa quando você abrir o programa no computador.',
  signup: 'Cadastre-se para baixar o instalador oficial. Seu teste grátis de 48 horas só começa quando você abrir o programa no computador.',
  button: 'Entrar e Acessar Downloads',
};

// Também protege a Área do Assinante: muda só o endereço de volta (hash) e os textos.
export default function DownloadAccess({ children, hash = 'baixar', text = DOWNLOAD_TEXT }: {
  children: (session: Session, signOut: () => void) => React.ReactNode;
  hash?: string;
  text?: GateText;
}) {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<View>('signin');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState(() => savedLogin().email);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(() => savedLogin().remember);
  const [busy, setBusy] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorIsAlreadyRegistered, setErrorIsAlreadyRegistered] = useState(false);
  const [errorHasNoAccount, setErrorHasNoAccount] = useState(false);
  const [info, setInfo] = useState<string | null>(null);
  // "Confirmado" é mostrado quando a pessoa volta pelo link de confirmação do e-mail
  // e ainda não passou pela tela de entrada nesta aba.
  const [justConfirmed, setJustConfirmed] = useState(false);

  useEffect(() => {
    let alive = true;
    supabase.auth.getSession().then(({ data }) => {
      if (!alive) return;
      setSession(data.session);
      setReady(true);
      if (emailLinkType === 'signup') {
        if (data.session) setJustConfirmed(true);
        // o acesso que veio no link já foi lido: o endereço fica só o da página de downloads
        window.history.replaceState(null, '', `${window.location.pathname}#${hash}`);
      }
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s);
      if (event === 'PASSWORD_RECOVERY') setView('recovery');
    });
    return () => { alive = false; sub.subscription.unsubscribe(); };
  }, [hash]);

  // quem volta do Google pelo botão Voltar do navegador encontra a página guardada: libera o botão
  useEffect(() => {
    const reset = () => setGoogleBusy(false);
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);

  const go = (v: View) => { setError(null); setErrorIsAlreadyRegistered(false); setErrorHasNoAccount(false); setInfo(null); setView(v); };

  // supabase.auth.signOut() só atualiza a tela quando o servidor responde ao pedido
  // de invalidar a sessão — se a rede falhar ou demorar, quem clica em "Sair" fica
  // parado na mesma tela sem nenhum aviso. Aqui a saída é sempre instantânea: o
  // estado é zerado na hora do clique, sem esperar nenhuma resposta de rede.
  const doSignOut = () => {
    clearLocalSession();
    setSession(null);
    setView('signin');
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setErrorIsAlreadyRegistered(false);
    setErrorHasNoAccount(false);
    setInfo(null);
    try {
      if (view === 'signup') {
        if (!name.trim()) throw new Error('name_required');
        const normalizedPhone = normalizePhone(phone);
        if (!normalizedPhone) throw new Error('phone_invalid');
        const { data: signUpData, error: err } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: {
          data: { name: name.trim(), phone: normalizedPhone, ...termsAcceptance() },
          emailRedirectTo: authRedirect(`/#${hash}`),
        },
        });
        if (err) throw err;
        // Por segurança, o Supabase não avisa quando o e-mail já existe: devolve um
        // usuário sem nenhuma "identity" em vez de erro. É assim que detectamos.
        if (signUpData.user && signUpData.user.identities?.length === 0) {
          throw new Error('already_registered');
        }
        // Conta nova: começa o teste de 48 horas (Pixel da Meta; só no site).
        metaCompleteRegistration(signUpData.user?.id);
        if (!signUpData.session) {
          setInfo('Enviamos um e-mail de confirmação. Clique no link para ativar sua conta.');
          setBusy(false);
          return;
        }
      } else if (view === 'forgot') {
        const redirectTo = authRedirect('/recuperar');
        const { error: err } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo });
        if (err) throw err;
        setInfo('Enviamos um e-mail com o link para criar uma nova senha.');
      } else if (view === 'recovery') {
        if (password.length < 6) throw new Error('password should be at least 6');
        const { error: err } = await supabase.auth.updateUser({ password });
        if (err) throw err;
        window.history.replaceState(null, '', `${window.location.pathname}#${hash}`);
        setView('signin');
      } else {
        const { error: err } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (err) {
          // "E-mail ou senha incorretos" é ambíguo de propósito, mas se o e-mail nem
          // tem conta, é melhor apontar direto para "Criar conta" em vez de confundir.
          if (/invalid login credentials/i.test(err.message)) {
            const { data: exists } = await supabase.rpc('email_exists', { p_email: email.trim() });
            if (!exists) throw new Error('no_account_with_email');
          }
          throw err;
        }
        try {
          if (remember) localStorage.setItem(SAVED_EMAIL_LS, email.trim());
          else localStorage.removeItem(SAVED_EMAIL_LS);
        } catch { /* sem storage */ }
      }
    } catch (err) {
      const message = (err as Error).message;
      if (message === 'already_registered') setErrorIsAlreadyRegistered(true);
      if (message === 'no_account_with_email') setErrorHasNoAccount(true);
      setError(friendlyError(message));
    } finally {
      setBusy(false);
    }
  };

  if (!ready) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-black">
        <Loader2 className="animate-spin text-logic-text-muted" />
      </div>
    );
  }

  if (session) return <>{children(session, doSignOut)}</>;

  const signup = view === 'signup';
  const withGoogle = view === 'signin' || signup;
  const startGoogle = () => {
    setError(null);
    setGoogleBusy(true);
    // o navegador sai da página para o Google; se falhar antes, o botão volta
    void signInWithGoogle().catch((err) => { setGoogleBusy(false); setError(friendlyError(err.message)); });
  };

  return (
    <AccessStage>
      <AccessCard
        label={<><VsLogo size={14} /> {TITLES[view]}</>}
        status={signup ? <AccessStatus tone="green">48 h grátis</AccessStatus> : undefined}
        width={440}
        className="apple-fade-in"
      >
        <form onSubmit={submit} className="px-6 sm:px-8 pt-7 pb-7 space-y-3.5">
          {justConfirmed && <AccessNotice tone="green"><p>Conta criada e ativada com sucesso.</p></AccessNotice>}
          <AccessTitle
            title={
              view === 'signin' ? text.heading
                : signup ? 'Crie sua conta'
                : view === 'forgot' ? 'Recuperar senha'
                : 'Nova senha'
            }
            subtitle={
              view === 'signin' ? text.signin
                : signup ? text.signup
                : view === 'forgot' ? 'Digite seu e-mail para receber o link de nova senha.'
                : 'Escolha uma nova senha para sua conta.'
            }
          />

          {withGoogle && (
            <div className="console-well grid grid-cols-2 gap-1 p-1 rounded-md" role="tablist" aria-label="Entrar ou criar conta">
              {(['signin', 'signup'] as const).map((v) => (
                <button
                  key={v} type="button" role="tab" aria-selected={view === v}
                  onClick={() => go(v)}
                  className={`console-key h-9 text-[0.98rem] ${view === v ? 'is-lit-amber' : ''}`}
                >
                  {v === 'signin' ? 'Entrar' : 'Criar conta'}
                </button>
              ))}
            </div>
          )}

          {error && (
            <AccessNotice tone="red">
              <p>{error}</p>
              {errorIsAlreadyRegistered && (
                <button type="button" onClick={() => go('signin')} className="font-semibold text-logic-lcd-amber hover:underline">
                  Ir para "Entrar"
                </button>
              )}
              {errorHasNoAccount && (
                <button type="button" onClick={() => go('signup')} className="font-semibold text-logic-lcd-amber hover:underline">
                  Ir para "Criar conta"
                </button>
              )}
            </AccessNotice>
          )}
          {info && <AccessNotice tone="green"><p>{info}</p></AccessNotice>}

          {withGoogle && (
            <>
              <GoogleButton
                label={signup ? 'Criar conta com o Google' : 'Continuar com o Google'}
                loading={googleBusy}
                disabled={busy || googleBusy}
                onClick={startGoogle}
              />
              <TermsNotice />
              <OrDivider />
            </>
          )}

          {signup && (
            <>
              <Field icon={User} value={name} onChange={(e) => setName(e.target.value)} placeholder="Seu nome" autoComplete="name" maxLength={60} />
              <Field icon={Phone} type="tel" value={phone} onChange={(e) => setPhone(maskPhone(e.target.value))} placeholder="Seu telefone (WhatsApp)" autoComplete="tel" maxLength={20} required />
            </>
          )}
          {(withGoogle || view === 'forgot') && (
            <Field
              icon={Mail} type="email" value={email} onChange={(e) => setEmail(e.target.value)}
              placeholder={view === 'forgot' ? 'E-mail cadastrado' : 'E-mail'} autoComplete="email" required autoFocus={view === 'forgot'}
            />
          )}
          {(withGoogle || view === 'recovery') && (
            <div className="relative">
              <Field
                icon={Lock} type={showPassword ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)}
                placeholder={view === 'signin' ? 'Senha' : 'Senha (mínimo 6 caracteres)'}
                autoComplete={view === 'signin' ? 'current-password' : 'new-password'} required minLength={6}
                autoFocus={view === 'recovery'}
                className="pr-10"
              />
              <button
                type="button" onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded text-logic-text-muted hover:text-logic-text transition"
              >
                {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          )}

          {view === 'signin' && (
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <button
                type="button" onClick={() => setRemember((v) => !v)} aria-pressed={remember}
                className="console-key h-7 px-2.5 text-[0.85rem] inline-flex items-center gap-2"
              >
                <span className={`console-led ${remember ? 'is-on-green' : ''}`} />
                Salvar e-mail
              </button>
              <button type="button" onClick={() => go('forgot')} className="access-link inline-flex items-center gap-1.5">
                <KeyRound size={12} /> Esqueci minha senha
              </button>
            </div>
          )}

          <div className="pt-1">
            <button type="submit" disabled={busy || googleBusy} className="access-key">
              {busy && <Loader2 size={16} className="animate-spin" />}
              {view === 'signin' && text.button}
              {signup && 'Criar conta com e-mail'}
              {view === 'forgot' && 'Enviar link de recuperação'}
              {view === 'recovery' && 'Salvar nova senha'}
            </button>
          </div>

          {signup && (
            <ul className="grid grid-cols-3 gap-2 pt-2" aria-label="O que vem com a conta">
              {['48 h grátis', 'Mac e Windows', 'Mesma conta do programa'].map((t) => (
                <li key={t} className="console-legend text-[0.68rem] uppercase tracking-[0.08em] flex items-start gap-1.5 leading-tight">
                  <span className="console-led is-on-green mt-[3px] shrink-0" /> {t}
                </li>
              ))}
            </ul>
          )}

          {(view === 'forgot' || view === 'recovery') && (
            <div className="text-center pt-1">
              <button type="button" onClick={() => go('signin')} className="access-link inline-flex items-center gap-1.5">
                <ChevronLeft size={12} /> Voltar para entrar
              </button>
            </div>
          )}
        </form>
      </AccessCard>
    </AccessStage>
  );
}
