import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { latestPaymentByUser, subscriberAccess, type InsightPayment } from "../_shared/subscriberInsight.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const DISPOSABLE_REGEX = /@(tempmail|10minutemail|guerrillamail|sharklasers|dispostable|mailinator|yopmail|throwaway|getairmail|fakeinbox|trashmail|mohmal|crazymailing|nada|inboxkitten|burnermail|fakemail|mytemp|temp-mail|generator\.email|emailondeck|dropmail)\./i;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

async function callerIsAdmin(req: Request): Promise<{ ok: boolean; userId: string | null }> {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return { ok: false, userId: null };

  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (serviceKey && token === serviceKey) {
    return { ok: true, userId: "service_role" };
  }

  const asUser = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data: userData } = await asUser.auth.getUser();
  const userId = userData?.user?.id ?? null;
  if (!userId) return { ok: false, userId: null };
  const { data: isAdminData, error: isAdminErr } = await asUser.rpc("is_admin");
  if (isAdminErr) return { ok: false, userId };
  return { ok: isAdminData === true, userId };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const action = String(body.action || "");

  // Ação de ping/presença: executada por qualquer usuário para registrar IP e versão
  if (action === "ping") {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ ok: true });

    const clientIp = req.headers.get("cf-connecting-ip") ??
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
      req.headers.get("x-real-ip");

    const asUser = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false },
    });
    const { data: userData } = await asUser.auth.getUser();
    if (userData?.user?.id && clientIp) {
      const version = String(body.version || "v1.1.18");
      await admin.auth.admin.updateUserById(userData.user.id, {
        user_metadata: {
          ...(userData.user.user_metadata || {}),
          last_ip: clientIp,
          app_version: version,
          last_seen_at: new Date().toISOString(),
        },
      }).catch(() => {});
    }
    return json({ ok: true, ip: clientIp });
  }

  // Todas as demais ações exigem privilégio de administrador
  const adminCheck = await callerIsAdmin(req);
  if (!adminCheck.ok) return json({ error: "not_allowed" }, 403);

  // Ação 1: Bloquear usuário
  if (action === "block") {
    const targetUserId = String(body.userId || "");
    const reason = String(body.reason || "Suspenso pelo painel de administração");
    if (!targetUserId) return json({ error: "missing_user" }, 400);

    const { error: blockErr } = await admin.from("director_licenses").update({
      blocked: true,
      blocked_reason: reason,
      blocked_at: new Date().toISOString(),
    }).eq("user_id", targetUserId);

    if (blockErr) return json({ error: blockErr.message }, 500);
    return json({ ok: true });
  }

  // Ação 2: Desbloquear usuário
  if (action === "unblock") {
    const targetUserId = String(body.userId || "");
    if (!targetUserId) return json({ error: "missing_user" }, 400);

    const { error: unblockErr } = await admin.from("director_licenses").update({
      blocked: false,
      blocked_reason: null,
      blocked_at: null,
    }).eq("user_id", targetUserId);

    if (unblockErr) return json({ error: unblockErr.message }, 500);
    return json({ ok: true });
  }

  // Ação 3: Estender teste (+24h ou +48h)
  if (action === "extend-trial") {
    const targetUserId = String(body.userId || "");
    const hours = Number(body.hours || 48);
    if (!targetUserId) return json({ error: "missing_user" }, 400);

    const { data: lic } = await admin.from("director_licenses").select("trial_hours").eq("user_id", targetUserId).maybeSingle();
    const currentHours = lic?.trial_hours || 48;
    const newHours = currentHours + hours;

    const { error: extErr } = await admin.from("director_licenses").update({
      trial_hours: newHours,
    }).eq("user_id", targetUserId);

    if (extErr) return json({ error: extErr.message }, 500);
    return json({ ok: true, newHours });
  }

  // Ação "set-password": o admin define uma senha nova para a conta de um cliente (cliente que
  // esqueceu a senha e não recebe o e-mail de recuperação, ou conta invadida).
  // - Ninguém vê a senha atual: ela é guardada embaralhada pelo serviço de login.
  // - Não troca a senha de outro administrador nem a própria (a própria se troca pela conta).
  // - A senha nova não fica gravada em lugar nenhum, nem no histórico do admin.
  // - Por padrão desconecta a conta de todos os computadores e celulares.
  if (action === "set-password") {
    const targetUserId = String(body.userId || "");
    const password = typeof body.password === "string" ? body.password : "";
    const signOut = body.signOut !== false;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetUserId)) {
      return json({ error: "missing_user" }, 400);
    }
    const bytes = new TextEncoder().encode(password).length;
    if (password !== password.trim() || password.length < 8 || bytes > 72) return json({ error: "admin_password_invalid" }, 400);
    if (adminCheck.userId === targetUserId) return json({ error: "admin_password_own" }, 400);

    // conta de administrador nunca tem a senha trocada por aqui (na dúvida, recusa)
    const { data: targetAdmin, error: adminErr } = await admin
      .from("app_admins").select("user_id").eq("user_id", targetUserId).maybeSingle();
    if (adminErr) return json({ error: "update_failed" }, 500);
    if (targetAdmin) return json({ error: "admin_password_target_admin" }, 403);

    const { error: pwErr } = await admin.auth.admin.updateUserById(targetUserId, { password });
    if (pwErr) {
      const m = String(pwErr.message || "");
      if (/not.?found/i.test(m)) return json({ error: "missing_user" }, 404);
      if (/password/i.test(m)) return json({ error: "admin_password_rejected" }, 400);
      return json({ error: "update_failed" }, 500);
    }

    let signedOut = false;
    if (signOut) {
      const { error: outErr } = await admin.rpc("admin_revoke_sessions", { p_user: targetUserId });
      signedOut = !outErr;
    }

    await admin.from("admin_audit").insert({
      admin_id: adminCheck.userId === "service_role" ? null : adminCheck.userId,
      action: "set_password",
      target_user: targetUserId,
      details: { signed_out: signedOut },
    });
    return json({ ok: true, signedOut });
  }

  // Ação "online": quem está com o programa aberto agora.
  // O programa manda um heartbeat a cada poucos minutos (desktop/antiTamper.js → app-heartbeat);
  // considera-se "aberto agora" quem mandou sinal nos últimos 15 minutos.
  if (action === "online") {
    const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data: beats, error: hbErr } = await admin
      .from("app_heartbeats")
      .select("hw_id, ip, app_version, has_session, tampered, created_at")
      .gte("created_at", since)
      .order("created_at", { ascending: false });
    if (hbErr) return json({ error: hbErr.message }, 500);

    // último sinal por dispositivo
    const byHw = new Map<string, Record<string, unknown>>();
    for (const b of beats || []) {
      const hw = String(b.hw_id);
      if (!byHw.has(hw)) byHw.set(hw, b as Record<string, unknown>);
    }

    // liga cada dispositivo a uma conta (o heartbeat não manda user_id; usamos o IP +
    // last_seen do usuário para sugerir a conta provável; sem conta, mostra o hw_id)
    const { data: usersRes } = await admin.auth.admin.listUsers({ perPage: 2000 });
    const users = usersRes?.users || [];
    const byIp = new Map<string, typeof users[number]>();
    for (const u of users) {
      const meta = (u.user_metadata as Record<string, unknown>) || {};
      if (meta.last_ip) byIp.set(String(meta.last_ip), u);
    }

    const online = [];
    for (const [hw, b] of byHw.entries()) {
      const u = byIp.get(String(b.ip));
      online.push({
        hwId: hw,
        email: (u?.email as string | undefined) ?? null,
        name: ((u?.user_metadata as Record<string, unknown>)?.name as string | undefined) ?? null,
        ip: b.ip,
        appVersion: b.app_version,
        hasSession: Boolean(b.has_session),
        tampered: Boolean(b.tampered),
        lastSeenAt: b.created_at,
      });
    }
    online.sort((a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime());
    return json({ online, onlineCount: online.length });
  }

  // Ação Principal: Overview detalhado com Assinantes, Testes e Antifraude
  try {
    const [usersRes, licRes, payRes] = await Promise.all([
      admin.auth.admin.listUsers({ perPage: 1000 }),
      admin.from("director_licenses").select("*"),
      // Último pagamento confirmado pela InfinitePay de cada conta (forma, parcelas, comprovante).
      admin.from("pix_payments")
        .select("user_id, plan, amount_cents, paid_amount_cents, capture_method, installments, receipt_url, paid_at")
        .eq("status", "paid")
        .order("paid_at", { ascending: false })
        .limit(5000),
    ]);

    const users = usersRes.data?.users || [];
    const licenses = (licRes.data as Array<Record<string, unknown>>) || [];
    if (payRes.error) console.error("admin-insights pix_payments:", payRes.error.message);
    const lastPay = latestPaymentByUser(((payRes.data ?? []) as Array<InsightPayment & { user_id: string }>));

    const licMap = new Map<string, Record<string, unknown>>();
    licenses.forEach((l) => licMap.set(String(l.user_id), l));

    const activeSubscribers = [];
    const activeTrials = [];
    // Cadastrou e ainda não abriu o programa: o teste de 48 h começa na primeira abertura.
    const pendingTrials = [];
    const suspicious = [];
    const ipGroups = new Map<string, string[]>();

    const now = new Date();

    for (const u of users) {
      const l = licMap.get(u.id);
      const meta = (u.user_metadata as Record<string, unknown>) || {};
      const ip = (meta.last_ip as string | undefined) ?? (l?.last_ip as string | undefined) ?? null;
      const appVersion = (meta.app_version as string | undefined) ?? (l?.last_app_version as string | undefined) ?? "v1.1.18";
      const name = (meta.name as string | undefined) ?? null;
      const phone = (meta.phone as string | undefined) ?? null;
      const email = u.email || "";
      const isBlocked = Boolean(l?.blocked);
      const emailConfirmedAt = (u.email_confirmed_at as string | undefined) ?? (u.confirmed_at as string | undefined) ?? null;

      if (ip && ip !== "127.0.0.1" && ip !== "::1") {
        const list = ipGroups.get(ip) || [];
        list.push(email);
        ipGroups.set(ip, list);
      }

      const sub = l?.subscription as string | undefined;
      const notStarted = !l?.trial_started_at;
      const trialStarted = l?.trial_started_at ? new Date(String(l.trial_started_at)) : new Date(u.created_at);
      const trialHours = Number(l?.trial_hours || 48);
      const trialEnds = new Date(trialStarted.getTime() + trialHours * 3600 * 1000);

      // 1. Assinantes: pagamento pela InfinitePay (PIX ou cartão) ainda valendo, tempo manual
      // do admin, parceiro, bônus ou a assinatura antiga com renovação automática.
      const access = subscriberAccess(
        l as Parameters<typeof subscriberAccess>[0],
        lastPay.get(u.id) ?? null,
        now,
      );
      if (access) {
        activeSubscribers.push({
          userId: u.id,
          email,
          name,
          phone,
          plan: access.plan,
          priceFormatted: access.priceFormatted,
          currentPeriodEnd: access.currentPeriodEnd,
          daysRemaining: access.daysRemaining,
          renewalText: access.renewalText,
          subscribedAt: (l?.subscribed_at as string | undefined) ?? u.created_at,
          emailConfirmedAt,
          lastIp: ip,
          lastAppVersion: appVersion,
          lastSeenAt: (l?.updated_at as string | undefined) ?? u.last_sign_in_at ?? null,
          paymentSource: access.paymentSource,
          paymentProvider: access.paymentProvider,
          paymentMethod: access.paymentMethod,
          installments: access.installments,
          receiptUrl: access.receiptUrl,
        });
      }

      // 2a. Cadastrou e não abriu o programa: fora da lista de teste (o relógio ainda não começou)
      if (!isBlocked && !access && notStarted) {
        pendingTrials.push({
          userId: u.id,
          email,
          name,
          phone,
          createdAt: u.created_at,
          emailConfirmedAt,
          lastSeenAt: u.last_sign_in_at ?? null,
          totalHours: trialHours,
        });
      }

      // 2. Em Teste Ativo (Trial): só quem já abriu o programa
      if (!isBlocked && !access && !notStarted && (sub === "trial" || !sub || sub === "canceled") && now < trialEnds) {
        const msLeft = trialEnds.getTime() - now.getTime();
        const hoursLeft = Math.max(0, Math.ceil(msLeft / (3600 * 1000)));
        const daysLeft = Math.floor(hoursLeft / 24);
        const remHours = hoursLeft % 24;
        const timeLeftText = daysLeft > 0 ? `Faltam ${daysLeft}d ${remHours}h` : `Faltam ${hoursLeft}h`;
        const elapsedMs = now.getTime() - trialStarted.getTime();
        const totalMs = trialHours * 3600 * 1000;
        const percentUsed = Math.min(100, Math.max(0, Math.round((elapsedMs / totalMs) * 100)));

        activeTrials.push({
          userId: u.id,
          email,
          name,
          phone,
          trialStartedAt: trialStarted.toISOString(),
          trialEndsAt: trialEnds.toISOString(),
          emailConfirmedAt,
          hoursRemaining: hoursLeft,
          timeLeftText,
          percentUsed,
          lastIp: ip,
          lastAppVersion: appVersion,
          lastSeenAt: (l?.updated_at as string | undefined) ?? u.last_sign_in_at ?? null,
          totalHours: trialHours,
        });
      }

      // 3. Contas Suspeitas
      if (isBlocked) {
        suspicious.push({
          userId: u.id,
          email,
          name,
          phone,
          reason: l?.blocked_reason ? `Conta suspensa: ${l.blocked_reason}` : "Conta suspensa pela administração",
          emailConfirmedAt,
          riskLevel: "alto",
          createdAt: u.created_at,
          lastIp: ip,
          blocked: true,
        });
      } else if (DISPOSABLE_REGEX.test(email)) {
        suspicious.push({
          userId: u.id,
          email,
          name,
          phone,
          reason: "E-mail temporário descartável detectado (tentativa de burlar teste)",
          emailConfirmedAt,
          riskLevel: "alto",
          createdAt: u.created_at,
          lastIp: ip,
          blocked: false,
        });
      }
    }

    // Alerta de múltiplos e-mails no mesmo IP
    for (const [ip, emails] of ipGroups.entries()) {
      if (emails.length > 1) {
        emails.forEach((e) => {
          const u = users.find((x) => x.email === e);
          if (u) {
            const alreadyIn = suspicious.find((s) => s.userId === u.id);
            if (alreadyIn) {
              alreadyIn.reason += ` • Mesmo IP detectado em ${emails.length} contas`;
            } else {
              suspicious.push({
                userId: u.id,
                email: e,
                name: (u.user_metadata?.name as string | undefined) ?? null,
                phone: (u.user_metadata?.phone as string | undefined) ?? null,
                reason: `Mesmo IP de computador compartilhado por ${emails.length} contas diferentes (${emails.filter((x) => x !== e).join(", ")})`,
                emailConfirmedAt: (u.email_confirmed_at as string | undefined) ?? (u.confirmed_at as string | undefined) ?? null,
                riskLevel: "alto",
                createdAt: u.created_at,
                lastIp: ip,
                blocked: Boolean(licMap.get(u.id)?.blocked),
              });
            }
          }
        });
      }
    }

    // Ordenação: assinantes que vencem mais cedo primeiro
    activeSubscribers.sort((a, b) => (a.daysRemaining ?? 999) - (b.daysRemaining ?? 999));
    // Testes que expiram mais cedo primeiro
    activeTrials.sort((a, b) => a.hoursRemaining - b.hoursRemaining);
    // Cadastros mais recentes primeiro
    pendingTrials.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

    return json({
      subscribers: activeSubscribers,
      trials: activeTrials,
      pending: pendingTrials,
      suspicious,
      stats: {
        totalUsers: users.length,
        subscribersCount: activeSubscribers.length,
        trialsCount: activeTrials.length,
        pendingCount: pendingTrials.length,
        suspiciousCount: suspicious.length,
      },
    });
  } catch (err) {
    console.error("admin-insights error:", err);
    return json({ error: (err as Error).message }, 500);
  }
});
