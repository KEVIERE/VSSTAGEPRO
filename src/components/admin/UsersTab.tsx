import { useEffect, useState } from 'react';
import { AlertTriangle, BadgeCheck, Ban, CheckCircle2, ChevronLeft, ChevronRight, Clock, Copy, CreditCard, ExternalLink, Gift, KeyRound, Mail, MessageCircle, RefreshCw, Search, ShieldCheck, Trash2, Unlock, X } from 'lucide-react';
import { friendlyError } from '@/lib/friendlyError';
import { personWhatsAppUrl } from '@/lib/support';
import { adminApi, dateTime, money, num, paymentMethodLabel, relative, STATE_CLS, STATE_LABEL } from '@/components/admin/adminApi';
import type { AdminUser, OutreachPerson, UserPayment, UserState } from '@/components/admin/adminApi';
import { btnDanger, btnGhost, btnPrimary, Empty, ErrorBox, input, Loading, Panel } from '@/components/admin/ui';

function EmailBadge({ confirmedAt }: { confirmedAt: string | null | undefined }) {
  if (confirmedAt) {
    return (
      <span
        title={`E-mail confirmado em ${dateTime(confirmedAt)}`}
        className="inline-flex items-center gap-0.5 text-[10px] font-bold text-logic-lcd-green mt-0.5"
      >
        <CheckCircle2 size={10} className="shrink-0" />
        <span>Confirmado: {dateTime(confirmedAt)}</span>
      </span>
    );
  }
  return (
    <span
      title="Aguardando confirmação do link enviado por e-mail"
      className="inline-flex items-center gap-0.5 text-[10px] font-bold text-logic-lcd-amber mt-0.5"
    >
      <AlertTriangle size={10} className="shrink-0" />
      <span>Não confirmado</span>
    </span>
  );
}

const PAGE = 50;
// 'partner' e 'online' não são estados de licença: são filtros à parte que o banco entende.
const FILTERS: Array<{ id: '' | UserState | 'partner' | 'online'; label: string }> = [
  { id: '', label: 'Todos' },
  { id: 'active', label: 'Assinantes' },
  { id: 'trial', label: 'Em teste' },
  { id: 'pending', label: 'Não abriu o programa' },
  { id: 'expired', label: 'Teste encerrado' },
  { id: 'promo', label: 'Bônus' },
  { id: 'partner', label: 'Parceiros' },
  { id: 'online', label: 'Em uso agora' },
  { id: 'blocked', label: 'Suspensos' },
];

function StateBadge({ state }: { state: UserState }) {
  return <span className={`px-1.5 h-5 rounded text-2xs font-bold inline-flex items-center whitespace-nowrap ${STATE_CLS[state]}`}>{STATE_LABEL[state]}</span>;
}

// A função do Parceiro ainda não existe no banco: a atualização do servidor não foi aplicada.
function partnerError(message: string): string {
  return /admin_set_partner|admin_partners|could not find the function|does not exist/i.test(message)
    ? 'A opção Parceiro ainda não está ativa no servidor: falta aplicar a atualização do banco (migração "director_partner_endorse").'
    : friendlyError(message);
}

function PartnerBadge() {
  return (
    <span title="Parceiro / Endorse: acesso completo sem cobrança" className="inline-flex items-center gap-0.5 px-1.5 h-4 rounded bg-logic-lcd-amber/15 text-logic-lcd-amber text-[10px] font-bold">
      <BadgeCheck size={10} /> Parceiro
    </span>
  );
}

const isFuture = (iso: string | null | undefined) => !!iso && new Date(iso).getTime() > Date.now();

/** Conta com subscription='active' (assinatura antiga no cartão ou ativação manual antiga). */
const hasOldSubscription = (u: AdminUser) => u.subscription === 'active';

function accessUntil(u: AdminUser, partner = false) {
  if (partner && !u.blocked_reason && u.state !== 'blocked') return 'parceiro, sem prazo';
  if (u.state === 'active') {
    if (isFuture(u.pix_paid_until)) return `pago até ${dateTime(u.pix_paid_until)}`;
    if (hasOldSubscription(u) && u.current_period_end) return `assinatura antiga, período até ${dateTime(u.current_period_end)}`;
    return 'assinatura manual';
  }
  if (u.state === 'promo') return `bônus até ${dateTime(u.comp_until)}`;
  if (u.state === 'pending') return 'cadastrou, ainda não abriu o programa (o teste começa na 1ª abertura)';
  if (u.state === 'trial') return `teste até ${dateTime(u.trial_ends_at)}`;
  if (u.state === 'expired') return `acabou ${relative(u.trial_ends_at)}`;
  return u.blocked_reason ? `motivo: ${u.blocked_reason}` : 'suspensa';
}

/** Como a conta paga, para a linha "Como paga" do detalhe. */
function howPays(u: AdminUser, partner: boolean): string {
  switch (u.payment_source) {
    case 'infinitepay': {
      const m = u.last_payment_method === 'pix' ? 'PIX' : u.last_payment_method === 'credit_card' ? 'cartão' : null;
      return m ? `InfinitePay (${m})` : 'InfinitePay';
    }
    case 'manual': return 'Manual (pelo admin)';
    case 'promo': return 'Bônus do admin';
    case 'partner': return 'Parceiro';
    case 'legacy': return 'Assinatura antiga no cartão';
    default: break;
  }
  // Servidor ainda sem payment_source: deduz pelo que a conta tem.
  if (partner || u.partner) return 'Parceiro';
  if (u.pix_paid_until) return 'InfinitePay';
  if (hasOldSubscription(u)) return u.current_period_end ? 'Assinatura antiga no cartão' : 'Manual (pelo admin)';
  if (isFuture(u.comp_until)) return 'Bônus do admin';
  return 'Nunca pagou';
}

/** "Pago até": o período pago novo, ou o da assinatura antiga. */
function paidUntil(u: AdminUser): string | null {
  if (u.pix_paid_until) return u.pix_paid_until;
  return hasOldSubscription(u) ? u.current_period_end : null;
}

const PAYMENT_STATUS: Record<string, { label: string; cls: string }> = {
  paid: { label: 'Pago', cls: 'bg-logic-lcd-green/15 text-logic-lcd-green' },
  pending: { label: 'Aguardando', cls: 'bg-logic-lcd-amber/15 text-logic-lcd-amber' },
  expired: { label: 'Link vencido', cls: 'bg-logic-bg-elevated text-logic-text-muted' },
  canceled: { label: 'Link trocado', cls: 'bg-logic-bg-elevated text-logic-text-muted' },
  amount_mismatch: { label: 'Valor diferente', cls: 'bg-logic-lcd-red/15 text-logic-lcd-red' },
  refunded: { label: 'Estornado', cls: 'bg-logic-lcd-red/15 text-logic-lcd-red' },
};

/** Quanto tempo falta (ou já passou) até uma data, em dias+horas — o dado que o admin
 * precisa pra decidir, na hora, se estende o teste e quanto, sem fazer conta de cabeça. */
function timeLeftParts(iso: string | null | undefined): { expired: boolean; days: number; hours: number } | null {
  if (!iso) return null;
  const diff = new Date(iso).getTime() - Date.now();
  const abs = Math.abs(diff);
  const days = Math.floor(abs / 86400e3);
  const hours = Math.floor((abs % 86400e3) / 3600e3);
  return { expired: diff < 0, days, hours };
}

function timeLeftText(iso: string | null | undefined): string {
  const t = timeLeftParts(iso);
  if (!t) return '—';
  const span = t.days > 0 ? `${t.days} ${t.days === 1 ? 'dia' : 'dias'}${t.hours > 0 ? ` e ${t.hours}h` : ''}` : `${t.hours}h`;
  return t.expired ? `encerrado há ${span}` : `faltam ${span}`;
}

/** Barra de 0 a 100% do prazo de teste já consumido, pra ver de cara quanto já passou. */
function trialPercentUsed(u: AdminUser): number | null {
  if (!u.trial_started_at || !u.trial_hours) return null;
  const startedAt = new Date(u.trial_started_at).getTime();
  const totalMs = u.trial_hours * 3600e3;
  if (totalMs <= 0) return null;
  const elapsed = Date.now() - startedAt;
  return Math.min(100, Math.max(0, (elapsed / totalMs) * 100));
}

/** Trial grátis em teste: mostra o prazo que importa pro admin decidir dar mais ou tirar,
 * com uma barra de 0 a 100% do tempo de teste já consumido. */
function TrialCountdown({ user }: { user: AdminUser }) {
  if (user.state !== 'trial' && user.state !== 'expired') return null;
  const t = timeLeftParts(user.trial_ends_at);
  if (!t) return null;
  const pct = trialPercentUsed(user);
  const cls = t.expired ? 'bg-logic-lcd-red/15 text-logic-lcd-red border-logic-lcd-red/30' : 'bg-logic-lcd-green/15 text-logic-lcd-green border-logic-lcd-green/30';
  const barCls = t.expired ? 'bg-logic-lcd-red' : pct !== null && pct > 80 ? 'bg-logic-lcd-amber' : 'bg-logic-lcd-green';
  return (
    <div className={`mt-3 px-3 py-2 rounded-lg border text-xs font-semibold ${cls}`}>
      <div className="flex items-center gap-2">
        <Clock size={13} />
        Teste grátis: {timeLeftText(user.trial_ends_at)}
      </div>
      {pct !== null && (
        <>
          <div className="mt-2 h-1.5 rounded-full bg-black/20 overflow-hidden">
            <div className={`h-full rounded-full transition-all ${barCls}`} style={{ width: `${pct}%` }} />
          </div>
          <div className="mt-1 text-2xs font-normal opacity-80">{Math.round(pct)}% do prazo já consumido</div>
        </>
      )}
    </div>
  );
}

/** Bônus de acesso completo: mesma lógica, pra quem já recebeu dias de cortesia. */
function CompCountdown({ user, partner }: { user: AdminUser; partner: boolean }) {
  if (!user.comp_until || partner) return null;
  const t = timeLeftParts(user.comp_until);
  if (!t) return null;
  const cls = t.expired ? 'bg-logic-text-muted/15 text-logic-text-muted border-logic-border' : 'bg-logic-lcd-yellow/15 text-logic-lcd-yellow border-logic-lcd-yellow/30';
  return (
    <div className={`mt-2 px-3 py-2 rounded-lg border text-xs font-semibold flex items-center gap-2 ${cls}`}>
      <Gift size={13} />
      Bônus: {timeLeftText(user.comp_until)}
    </div>
  );
}

export default function UsersTab({ onCompose }: { onCompose?: (person: OutreachPerson) => void }) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [state, setState] = useState<'' | UserState | 'partner' | 'online'>('');
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState<AdminUser[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<AdminUser | null>(null);
  const [partners, setPartners] = useState<Set<string>>(new Set());

  // quem é Parceiro (endorse); sem a atualização do banco, a lista só fica vazia
  const loadPartners = async () => {
    try {
      const list = await adminApi.partners();
      setPartners(new Set(list.map((p) => p.user_id)));
    } catch { setPartners(new Set()); }
  };

  useEffect(() => {
    const t = window.setTimeout(() => { setQuery(search.trim()); setPage(0); }, 300);
    return () => window.clearTimeout(t);
  }, [search]);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adminApi.users(query, state, PAGE, page * PAGE);
      setRows(res.rows);
      setTotal(res.total);
      setSelected((s) => (s ? res.rows.find((r) => r.id === s.id) ?? s : s));
    } catch (e) {
      setError(friendlyError((e as Error).message));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [query, state, page]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { loadPartners(); }, []);

  const pages = Math.max(1, Math.ceil(total / PAGE));

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Usuários e assinaturas</h2>
        <p className="text-xs text-logic-text-dim">Aumente o prazo de teste, dê bônus, marque parceiros, ative assinaturas manuais ou derrube contas.</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-72 max-w-full">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-logic-text-muted pointer-events-none" />
          <input className={`${input} pl-9`} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar por nome ou e-mail" />
        </div>
        <div className="flex flex-wrap gap-1">
          {FILTERS.map((f) => (
            <button
              key={f.id} type="button" onClick={() => { setState(f.id); setPage(0); }}
              className={`px-2.5 h-8 rounded-md text-2xs font-semibold transition ${state === f.id ? 'bg-logic-bg-elevated text-logic-text' : 'text-logic-text-muted hover:text-logic-text'}`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <button type="button" className={`${btnGhost} ml-auto`} onClick={load} aria-label="Atualizar">
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {error && <ErrorBox text={error} />}

      <Panel>
        {loading && rows.length === 0 ? <Loading /> : rows.length === 0 ? <Empty text="Nenhuma conta encontrada." /> : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-2xs uppercase tracking-wider text-logic-text-muted border-b border-logic-border">
                  <th className="px-4 py-2.5 font-semibold">Conta</th>
                  <th className="px-3 py-2.5 font-semibold">Situação</th>
                  <th className="px-3 py-2.5 font-semibold">Plano</th>
                  <th className="px-3 py-2.5 font-semibold">Acesso</th>
                  <th className="px-3 py-2.5 font-semibold">Versão do app</th>
                  <th className="px-3 py-2.5 font-semibold">Último uso</th>
                  <th className="px-3 py-2.5 font-semibold text-right">Usos 30d</th>
                  <th className="px-4 py-2.5 font-semibold">Cadastro</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-logic-border/60">
                {rows.map((u) => (
                  <tr
                    key={u.id} onClick={() => setSelected(u)}
                    className={`cursor-pointer transition-colors hover:bg-logic-bg-elevated/50 ${selected?.id === u.id ? 'bg-logic-bg-elevated/60' : ''}`}
                  >
                    <td className="px-4 py-2.5">
                      <div className="font-medium flex items-center gap-1.5">
                        {u.name || <span className="text-logic-text-muted">Sem nome</span>}
                        {u.is_admin && <ShieldCheck size={12} className="text-logic-accent" aria-label="Administrador" />}
                        {partners.has(u.id) && <PartnerBadge />}
                      </div>
                      <div className="text-logic-text-dim">{u.email}</div>
                      <EmailBadge confirmedAt={u.email_confirmed_at} />
                    </td>
                    <td className="px-3 py-2.5"><StateBadge state={u.state} /></td>
                    <td className="px-3 py-2.5 text-logic-text-dim">{u.state === 'active' ? (u.plan === 'yearly' ? 'Anual' : u.plan === 'monthly' ? 'Mensal' : 'Manual') : '—'}</td>
                    <td className="px-3 py-2.5 text-logic-text-dim whitespace-nowrap">{accessUntil(u, partners.has(u.id))}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {u.app_version ? (
                        <span className="inline-flex items-center gap-1.5" title={u.app_version_at ? `Sinal recebido ${relative(u.app_version_at)}` : undefined}>
                          <span className="font-semibold text-logic-text">{u.app_version}</span>
                          {u.app_version_at && new Date(u.app_version_at).getTime() > Date.now() - 35 * 60e3 && (
                            <span className="w-1.5 h-1.5 rounded-full bg-logic-lcd-green animate-pulse" aria-label="aberto agora" />
                          )}
                        </span>
                      ) : <span className="text-logic-text-muted">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-logic-text-dim whitespace-nowrap">{relative(u.last_seen_at ?? u.last_sign_in_at)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{num(u.uses_30d)}</td>
                    <td className="px-4 py-2.5 text-logic-text-muted whitespace-nowrap">{dateTime(u.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <footer className="flex items-center justify-between px-4 h-10 border-t border-logic-border text-2xs text-logic-text-muted">
          <span>{num(total)} {total === 1 ? 'conta' : 'contas'}</span>
          <span className="flex items-center gap-2">
            <button type="button" className={btnGhost} disabled={page === 0} onClick={() => setPage((p) => p - 1)} aria-label="Página anterior"><ChevronLeft size={13} /></button>
            {page + 1} / {pages}
            <button type="button" className={btnGhost} disabled={page + 1 >= pages} onClick={() => setPage((p) => p + 1)} aria-label="Próxima página"><ChevronRight size={13} /></button>
          </span>
        </footer>
      </Panel>

      {selected && (
        <UserDrawer
          key={selected.id}
          user={selected} partner={partners.has(selected.id)} onClose={() => setSelected(null)}
          onChanged={async () => { await Promise.all([load(), loadPartners()]); }}
          onCompose={onCompose}
        />
      )}
    </div>
  );
}

// Senha provisória fácil de ditar: só minúsculas e algarismos, sem os que se confundem
// (l, o, i, 0, 1), em três blocos: "abcd-efgh-jkmn".
const PW_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
function newTempPassword(): string {
  const buf = new Uint32Array(12);
  crypto.getRandomValues(buf);
  const c = Array.from(buf, (n) => PW_CHARS[n % PW_CHARS.length]).join('');
  return `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}`;
}

function UserDrawer({ user, partner, onClose, onChanged, onCompose }: { user: AdminUser; partner: boolean; onClose: () => void; onChanged: () => Promise<void>; onCompose?: (person: OutreachPerson) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [hours, setHours] = useState('');
  const [days, setDays] = useState('');
  const [reason, setReason] = useState('');

  // Senha nova definida pelo admin (nunca dá para ver a senha atual)
  const [newPw, setNewPw] = useState('');
  const [pwSignOut, setPwSignOut] = useState(true);
  // senha que foi salva de fato (o botão de copiar usa esta, não o campo)
  const [savedPw, setSavedPw] = useState<string | null>(null);
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);

  useEffect(() => { setMsg(null); setReason(''); }, [user.id]);

  const setPassword = async () => {
    const pw = newPw.trim();
    if (pw !== newPw) setNewPw(pw);
    if (pw.length < 8) { setMsg({ ok: false, text: friendlyError('admin_password_invalid') }); return; }
    const ok = window.confirm(`Definir a senha nova para ${user.email}?${pwSignOut ? '\n\nA conta vai sair de todos os computadores e celulares em até 1 hora.' : ''}`);
    if (!ok) return;
    setBusy('pw');
    setMsg(null);
    setCopied(null);
    try {
      const r = await adminApi.setUserPassword(user.id, pw, pwSignOut);
      setSavedPw(pw);
      setMsg({
        ok: true,
        text: pwSignOut && !r.signedOut
          ? 'Senha trocada. Não deu para desconectar os aparelhos: quem já estava dentro continua até sair.'
          : `Senha trocada. Passe a senha nova para a pessoa e peça para ela trocar depois de entrar.${pwSignOut ? ' Os aparelhos que estavam dentro saem em até 1 hora.' : ''}`,
      });
    } catch (e) {
      setMsg({ ok: false, text: friendlyError((e as Error).message) });
    } finally {
      setBusy(null);
    }
  };

  const copySaved = async () => {
    if (!savedPw) return;
    try {
      await navigator.clipboard.writeText(savedPw);
      setCopied('ok');
    } catch {
      setCopied('fail');
    }
    window.setTimeout(() => setCopied(null), 2500);
  };

  const run = async (key: string, fn: () => Promise<void>, done: string) => {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
      await onChanged();
      setMsg({ ok: true, text: done });
    } catch (e) {
      setMsg({ ok: false, text: key.startsWith('p') ? partnerError((e as Error).message) : friendlyError((e as Error).message) });
    } finally {
      setBusy(null);
    }
  };

  const extend = (h: number) => run(`t${h}`, () => adminApi.extendTrial(user.id, h),
    h > 0 ? `Teste aumentado em ${h % 24 === 0 ? `${h / 24} dia(s)` : `${h}h`}.` : `Teste reduzido em ${-h}h.`);
  const comp = (d: number) => run(`c${d}`, () => adminApi.setComp(user.id, d), d > 0 ? `Bônus de ${d} dia(s) concedido.` : 'Bônus removido.');

  const blocked = user.state === 'blocked';

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={onClose}>
      <aside
        className="w-[420px] max-w-full h-full bg-logic-bg-panel border-l border-logic-border-light shadow-2xl overflow-y-auto"
        onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={`Conta ${user.email}`}
      >
        <header className="sticky top-0 z-10 flex items-center justify-between px-4 h-11 border-b border-logic-border bg-logic-bg-elevated">
          <span className="text-2xs font-semibold tracking-widest text-logic-text-muted">CONTA</span>
          <button className="p-1 rounded hover:bg-logic-bg-panel-light" onClick={onClose} aria-label="Fechar"><X size={15} /></button>
        </header>

        <div className="p-5 space-y-5">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-base font-semibold">{user.name || 'Sem nome'}</h3>
              <StateBadge state={user.state} />
              {partner && <PartnerBadge />}
            </div>
            <p className="text-xs text-logic-text-dim">{user.email}</p>
            <div className="mt-1">
              <EmailBadge confirmedAt={user.email_confirmed_at} />
            </div>
            <TrialCountdown user={user} />
            <CompCountdown user={user} partner={partner} />
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 mt-4 text-xs">
              <dt className="text-logic-text-muted">Cadastro</dt><dd>{dateTime(user.created_at)}</dd>
              <dt className="text-logic-text-muted">Confirmação de e-mail</dt><dd className={user.email_confirmed_at ? 'text-logic-lcd-green font-medium' : 'text-logic-lcd-amber font-medium'}>{user.email_confirmed_at ? dateTime(user.email_confirmed_at) : 'Não confirmado'}</dd>
              <dt className="text-logic-text-muted">Último login</dt><dd>{dateTime(user.last_sign_in_at)}</dd>
              <dt className="text-logic-text-muted">Último uso</dt><dd>{dateTime(user.last_seen_at)}</dd>
              <dt className="text-logic-text-muted">Versão do app</dt><dd className="font-medium">{user.app_version ?? '—'}{user.app_version_at ? <span className="text-logic-text-muted font-normal"> · {relative(user.app_version_at)}</span> : null}</dd>
              <dt className="text-logic-text-muted">Teste até</dt><dd>{dateTime(user.trial_ends_at)}</dd>
              <dt className="text-logic-text-muted">Bônus até</dt><dd>{dateTime(user.comp_until)}</dd>
              <dt className="text-logic-text-muted">Assinou em</dt><dd>{dateTime(user.subscribed_at)}</dd>
              <dt className="text-logic-text-muted">Como paga</dt><dd>{howPays(user, partner)}</dd>
              <dt className="text-logic-text-muted">Pago até</dt><dd>{dateTime(paidUntil(user))}</dd>
              <dt className="text-logic-text-muted">Usos (30 dias)</dt><dd className="tabular-nums">{num(user.uses_30d)}</dd>
            </dl>
            {user.last_receipt_url && (
              <a
                href={user.last_receipt_url} target="_blank" rel="noreferrer"
                className="mt-3 inline-flex items-center gap-1 text-xs text-logic-accent-hover hover:underline"
              >
                <ExternalLink size={12} /> Ver comprovante
              </a>
            )}
          </div>

          {msg && (
            <div className={`px-3 py-2 rounded-lg border text-xs ${msg.ok ? 'bg-logic-lcd-green/10 border-logic-lcd-green/40 text-logic-lcd-green' : 'bg-logic-lcd-red/15 border-logic-lcd-red/40 text-logic-lcd-red'}`}>
              {msg.text}
            </div>
          )}

          <Section icon={MessageCircle} title="Falar com esta pessoa"
            hint="Abre a aba de Comunicação com esta conta já escolhida. O envio individual fica no mesmo histórico dos envios em massa, e quem pediu para não receber não aparece aqui."
          >
            <div className="space-y-2">
              <div className="grid grid-cols-[4rem_1fr] gap-x-3 gap-y-1 text-xs">
                <span className="text-logic-text-muted">E-mail</span>
                <span className="truncate">{user.email}</span>
                <span className="text-logic-text-muted">Telefone</span>
                <span className={user.phone ? '' : 'text-logic-text-muted'}>
                  {user.phone ?? 'não cadastrado'}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  className={btnPrimary} disabled={!onCompose}
                  onClick={() => { onCompose?.({ user_id: user.id, address: user.email, name: user.name, state: user.state }); onClose(); }}
                >
                  <Mail size={13} /> Enviar e-mail
                </button>
                {user.phone && (
                  // Caminho sem custo: abre a conversa no WhatsApp com o texto pronto. Não
                  // depende de conta de API, de template aprovado nem de número liberado.
                  <a
                    className={btnGhost}
                    href={personWhatsAppUrl(user.phone, `Oi, ${user.name ?? ''}!`.replace('Oi, !', 'Oi!')) ?? '#'}
                    target="_blank" rel="noopener noreferrer"
                    title="Abrir a conversa no WhatsApp com uma saudação pronta, sem custo por mensagem"
                  >
                    <ExternalLink size={13} /> Abrir conversa
                  </a>
                )}
              </div>
            </div>
          </Section>

          <Section icon={KeyRound} title="Senha"
            hint="Ninguém consegue ver a senha atual: ela fica guardada embaralhada. Aqui você define uma senha nova, para quem esqueceu e não recebe o e-mail de recuperação, ou para conta invadida. A troca fica no histórico, sem a senha."
          >
            <div className="flex gap-1.5">
              <input
                className={`${input} font-mono`} type="text" value={newPw} autoComplete="off" spellCheck={false}
                disabled={busy === 'pw'}
                onChange={(e) => setNewPw(e.target.value)}
                placeholder="Senha nova (mínimo 8 caracteres)" aria-label="Senha nova"
              />
              <button type="button" className={btnGhost} disabled={!!busy} onClick={() => setNewPw(newTempPassword())} title="Gerar uma senha fácil de ditar">
                Gerar
              </button>
            </div>
            <label className="flex items-center gap-2 mt-2 text-xs text-logic-text-dim cursor-pointer select-none">
              <input type="checkbox" checked={pwSignOut} disabled={busy === 'pw'} onChange={(e) => setPwSignOut(e.target.checked)} />
              Desconectar de todos os computadores e celulares (em até 1 hora)
            </label>
            <div className="flex flex-wrap gap-1.5 mt-2">
              <button type="button" className={btnPrimary} disabled={!!busy || newPw.trim().length < 8 || newPw.trim() === savedPw} onClick={setPassword}>
                <KeyRound size={13} /> {busy === 'pw' ? 'Salvando…' : 'Definir nova senha'}
              </button>
              {savedPw && (
                <button type="button" className={btnGhost} onClick={copySaved} title="Copiar a senha que foi salva">
                  <Copy size={13} /> {copied === 'ok' ? 'Senha copiada' : copied === 'fail' ? 'Copie do campo' : 'Copiar senha salva'}
                </button>
              )}
            </div>
          </Section>

          <Section icon={Clock} title="Prazo do teste grátis" hint="Soma ou tira dias a partir do fim atual do teste (ou de agora, se já acabou).">
            <div className="flex flex-wrap gap-1.5">
              <button className={btnGhost} disabled={!!busy} onClick={() => extend(-24)}>−1 dia</button>
              <button className={btnGhost} disabled={!!busy} onClick={() => extend(24)}>+1 dia</button>
              <button className={btnGhost} disabled={!!busy} onClick={() => extend(24 * 3)}>+3 dias</button>
              <button className={btnGhost} disabled={!!busy} onClick={() => extend(24 * 30)}>+30 dias</button>
            </div>
            <form className="flex gap-1.5 mt-2" onSubmit={(e) => { e.preventDefault(); const h = parseInt(hours, 10); if (h) extend(h); setHours(''); }}>
              <input className={input} type="number" value={hours} onChange={(e) => setHours(e.target.value)} placeholder="Horas (use negativo para reduzir)" />
              <button className={btnPrimary} disabled={!!busy || !parseInt(hours, 10)}>Aplicar</button>
            </form>
          </Section>

          <Section icon={BadgeCheck} title="Parceiro / Endorse"
            hint="Acesso completo como um assinante, sem prazo e sem cobrança. Não entra na receita nem conta como assinatura. O usuário vê o selo Parceiro · Endorse; se estiver na tela de assinatura, é só clicar em Já assinei."
          >
            {partner ? (
              <button
                className={btnDanger} disabled={!!busy}
                onClick={() => {
                  if (!window.confirm(`Tirar ${user.email} dos parceiros? O acesso completo que veio da parceria acaba na hora.`)) return;
                  run('p0', () => adminApi.setPartner(user.id, false), 'Parceria removida.');
                }}
              >
                Remover parceiro
              </button>
            ) : (
              <button className={btnPrimary} disabled={!!busy || user.state === 'blocked'} onClick={() => run('p1', () => adminApi.setPartner(user.id, true), 'Marcado como Parceiro / Endorse.')}>
                <BadgeCheck size={13} /> Tornar parceiro
              </button>
            )}
          </Section>

          <Section icon={Gift} title="Bônus de acesso completo" hint="Libera o programa como se fosse assinante, sem cobrança.">
            <div className="flex flex-wrap gap-1.5">
              {[7, 30, 90, 365].map((d) => (
                <button key={d} className={btnGhost} disabled={!!busy} onClick={() => comp(d)}>+{d} dias</button>
              ))}
              {user.comp_until && <button className={btnDanger} disabled={!!busy} onClick={() => comp(0)}>Remover bônus</button>}
            </div>
            <form className="flex gap-1.5 mt-2" onSubmit={(e) => { e.preventDefault(); const d = parseInt(days, 10); if (d > 0) comp(d); setDays(''); }}>
              <input className={input} type="number" min={1} value={days} onChange={(e) => setDays(e.target.value)} placeholder="Dias" />
              <button className={btnPrimary} disabled={!!busy || !(parseInt(days, 10) > 0)}>Dar bônus</button>
            </form>
          </Section>

          <Section icon={CreditCard} title="Assinatura manual"
            hint="Para quem pagou por fora da InfinitePay (transferência, dinheiro). Soma 1 mês ou 1 ano ao período pago, igual a um pagamento: conta a partir de hoje ou do fim do período que ainda falta. Quem paga pela InfinitePay é liberado sozinho."
          >
            <div className="flex flex-wrap gap-1.5">
              <button className={btnGhost} disabled={!!busy} onClick={() => run('gm', () => adminApi.grantPlan(user.id, 'monthly'), '1 mês somado ao período pago.')}>+1 mês</button>
              <button className={btnGhost} disabled={!!busy} onClick={() => run('gy', () => adminApi.grantPlan(user.id, 'yearly'), '1 ano somado ao período pago.')}>+1 ano</button>
              {isFuture(user.pix_paid_until) && (
                <button
                  className={btnDanger} disabled={!!busy}
                  onClick={() => {
                    if (!window.confirm(`Cancelar a assinatura de ${user.email}? O programa para de liberar na hora. Não há cobrança automática a interromper: a InfinitePay só cobra quando a pessoa paga um link novo.`)) return;
                    run('gr', () => adminApi.revokePlan(user.id), 'Período pago encerrado.');
                  }}
                >
                  Cancelar assinatura
                </button>
              )}
            </div>
            {hasOldSubscription(user) && (
              <div className="mt-3 pt-3 border-t border-logic-border space-y-2">
                <p className="text-2xs text-logic-text-muted leading-snug">
                  <span className="font-semibold text-logic-lcd-amber">Assinatura antiga</span>
                  {user.current_period_end ? `, período até ${dateTime(user.current_period_end)}` : ', ativada à mão sem prazo'}.
                  Ela vem do sistema de cobrança anterior. Para passar a pessoa para a InfinitePay, cancele aqui e some o tempo que ela já pagou.
                </p>
                <button
                  className={btnDanger} disabled={!!busy}
                  onClick={() => {
                    if (!window.confirm(`Cancelar a assinatura antiga de ${user.email}? O programa para de liberar na hora (a não ser que ela tenha período pago pela InfinitePay). Se ainda houver cobrança no cartão pelo sistema antigo, cancele também lá.`)) return;
                    run('sc', () => adminApi.setSubscription(user.id, 'canceled'), 'Assinatura antiga cancelada.');
                  }}
                >
                  Cancelar assinatura antiga
                </button>
              </div>
            )}
          </Section>

          <PaymentsSection userId={user.id} busy={!!busy} onChanged={onChanged} />

          <Section icon={Ban} title={blocked ? 'Conta suspensa' : 'Derrubar usuário'} danger
            hint={blocked
              ? `Suspensa ${user.blocked_reason ? `— motivo: ${user.blocked_reason}` : ''}`
              : 'Tira a pessoa do programa na hora, encerra os logins abertos e impede de entrar de novo.'}
          >
            {blocked ? (
              <button className={btnPrimary} disabled={!!busy} onClick={() => run('ub', () => adminApi.block(user.id, false), 'Conta reativada.')}>
                <Unlock size={13} /> Reativar conta
              </button>
            ) : user.is_admin ? (
              <p className="text-xs text-logic-text-muted">Administradores não podem ser derrubados por aqui.</p>
            ) : (
              <form
                className="space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!window.confirm(`Derrubar ${user.email}? A pessoa perde o acesso imediatamente.`)) return;
                  run('b', () => adminApi.block(user.id, true, reason), 'Usuário derrubado.');
                }}
              >
                <input className={input} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Motivo (aparece para o usuário)" maxLength={200} />
                <button className={`${btnDanger} w-full`} disabled={!!busy}><Ban size={13} /> Derrubar usuário</button>
              </form>
            )}
          </Section>

          {!user.is_admin && (
            <Section icon={Trash2} title="Excluir conta" danger
              hint="Remove a conta por completo (login, licença, histórico). Ela some da lista e a pessoa pode se cadastrar de novo com o mesmo e-mail. Não dá pra desfazer."
            >
              <button
                className={`${btnDanger} w-full`} disabled={!!busy}
                onClick={() => {
                  if (window.prompt(`Pra confirmar, digite o e-mail da conta (${user.email}):`)?.trim().toLowerCase() !== user.email.toLowerCase()) return;
                  run('del', async () => { await adminApi.deleteUser(user.id); onClose(); }, 'Conta excluída.');
                }}
              >
                <Trash2 size={13} /> Excluir conta definitivamente
              </button>
            </Section>
          )}
        </div>
      </aside>
    </div>
  );
}

function Section({ icon: Icon, title, hint, danger, children }: {
  icon: typeof Clock; title: string; hint?: string; danger?: boolean; children: React.ReactNode;
}) {
  return (
    <section className={`rounded-lg border p-4 ${danger ? 'border-logic-lcd-red/30 bg-logic-lcd-red/5' : 'border-logic-border bg-logic-bg-deep/40'}`}>
      <h4 className={`text-xs font-semibold flex items-center gap-1.5 ${danger ? 'text-logic-lcd-red' : ''}`}><Icon size={13} /> {title}</h4>
      {hint && <p className="text-2xs text-logic-text-muted mt-1 mb-3 leading-snug">{hint}</p>}
      {children}
    </section>
  );
}

/** Pagamentos da conta pela InfinitePay, com o registro de estorno. */
function PaymentsSection({ userId, busy, onChanged }: { userId: string; busy: boolean; onChanged: () => Promise<void> }) {
  const [rows, setRows] = useState<UserPayment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    setError(null);
    try { setRows(await adminApi.userPayments(userId)); } catch (e) { setRows(null); setError(friendlyError((e as Error).message)); }
  };
  useEffect(() => { setRows(null); setMsg(null); load(); }, [userId]); // eslint-disable-line react-hooks/exhaustive-deps

  const refund = async (p: UserPayment) => {
    const reason = window.prompt(
      `Registrar o estorno de ${money(p.paid_amount_cents ?? p.amount_cents)}? Faça o estorno primeiro no app da InfinitePay: aqui só tira o período da conta e cancela a comissão de afiliado ainda não paga. Motivo:`,
    );
    if (reason === null) return;
    // Mesma regra do servidor (admin_pix_refund): o motivo precisa de pelo menos 3 letras.
    if (reason.trim().length < 3) {
      setMsg({ ok: false, text: friendlyError('reason_required') });
      return;
    }
    setWorking(p.id);
    setMsg(null);
    try {
      const res = await adminApi.refundPayment(p.id, reason.trim());
      await Promise.all([load(), onChanged()]);
      setMsg(res?.result === 'already_refunded'
        ? { ok: true, text: 'Esse pagamento já estava estornado.' }
        : { ok: true, text: 'Estorno registrado.' });
    } catch (e) {
      setMsg({ ok: false, text: friendlyError((e as Error).message) });
    } finally {
      setWorking(null);
    }
  };

  return (
    <Section icon={CreditCard} title="Pagamentos" hint="Pagamentos pela InfinitePay (PIX e cartão). O estorno é feito no app da InfinitePay; registre aqui para tirar o tempo da conta.">
      {msg && <p className={`text-2xs mb-2 ${msg.ok ? 'text-logic-lcd-green' : 'text-logic-lcd-red'}`}>{msg.text}</p>}
      {error ? (
        <p className="text-2xs text-logic-text-muted">{error}</p>
      ) : rows === null ? (
        <p className="text-2xs text-logic-text-muted">Carregando…</p>
      ) : rows.length === 0 ? (
        <p className="text-2xs text-logic-text-muted">Nenhum pagamento pela InfinitePay.</p>
      ) : (
        <ul className="rounded-md border border-logic-border divide-y divide-logic-border/60 text-2xs">
          {rows.map((p) => {
            const st = PAYMENT_STATUS[p.status] ?? { label: p.status, cls: 'bg-logic-bg-elevated text-logic-text-muted' };
            const method = paymentMethodLabel(p.capture_method, p.installments);
            return (
              <li key={p.id} className="px-3 py-2 space-y-1">
                <div className="flex items-center gap-2">
                  <span className={`px-1.5 h-4 rounded text-[10px] font-bold inline-flex items-center ${st.cls}`}>{st.label}</span>
                  <span className="font-semibold tabular-nums">{money(p.paid_amount_cents ?? p.amount_cents)}</span>
                  <span className="text-logic-text-dim">{p.plan === 'yearly' ? 'Anual' : 'Mensal'}{method ? ` · ${method}` : ''}</span>
                  <span className="ml-auto text-logic-text-muted">{dateTime(p.paid_at)}</span>
                </div>
                <div className="flex items-center gap-2 text-logic-text-muted">
                  {p.coupon_code && <span>cupom {p.coupon_code}</span>}
                  {p.access_until && <span>libera até {dateTime(p.access_until)}</span>}
                  {p.receipt_url && (
                    <a href={p.receipt_url} target="_blank" rel="noreferrer" className="text-logic-accent-hover hover:underline inline-flex items-center gap-0.5">
                      comprovante <ExternalLink size={9} />
                    </a>
                  )}
                  {p.status === 'paid' && (
                    <button type="button" className={`${btnDanger} ml-auto h-6 px-2`} disabled={busy || !!working} onClick={() => refund(p)}>
                      {working === p.id ? 'Registrando…' : 'Registrar estorno'}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
