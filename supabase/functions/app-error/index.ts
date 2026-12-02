// Problema no programa de um cliente (som mudo, engasgo, Play lento, queda, erro na criação do VS...): grava em
// app_errors e avisa o dono no Telegram, com o e-mail da conta e o computador. O mesmo tipo da mesma conta avisa
// uma vez a cada 30 min (o resto fica só no painel, aba "Erros do programa").
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { PROBLEM_LABELS, problemText } from "../_shared/problemAlert.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

async function sendTelegram(text: string) {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
  const chatId = Deno.env.get("TELEGRAM_CHAT_ID");
  if (!token || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    });
  } catch (e) {
    console.error("Telegram:", e);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: who } = await admin.auth.getUser(jwt);
  const user = who?.user;
  if (!user) return json({ error: "not_logged" }, 401);

  let body: { kind?: unknown; message?: unknown; detail?: unknown };
  try { body = await req.json(); } catch { return json({ error: "body" }, 400); }
  const kind = typeof body.kind === "string" ? body.kind : "";
  const message = typeof body.message === "string" ? body.message.slice(0, 4000) : "";
  // só os tipos que o programa conhece (o Telegram do dono não aceita texto de qualquer tipo)
  if (!(kind in PROBLEM_LABELS) || !message) return json({ error: "invalid" }, 400);
  let detail = body.detail && typeof body.detail === "object" && !Array.isArray(body.detail) ? body.detail as Record<string, unknown> : {};
  const raw = (detail.machine ?? {}) as Record<string, unknown>;
  const machine: Record<string, unknown> = {};
  for (const k of ["platform", "arch", "os", "appVersion", "cpu", "threads", "ramGb", "freeRamGb", "freeDiskGb"]) {
    const v = raw[k];
    if (typeof v === "number" || (typeof v === "string" && v.length <= 120)) machine[k] = v;
  }
  detail = { ...detail, machine };
  if (JSON.stringify(detail).length > 8000) detail = { cortado: true, machine };

  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const { count } = await admin.from("app_errors").select("id", { count: "exact", head: true })
    .eq("user_id", user.id).gte("created_at", hourAgo);
  if ((count ?? 0) >= 60) return json({ ok: true, limited: true });

  const halfHourAgo = new Date(Date.now() - 1800_000).toISOString();
  const { count: recent } = await admin.from("app_errors").select("id", { count: "exact", head: true })
    .eq("user_id", user.id).eq("kind", kind).gte("created_at", halfHourAgo);

  // no máximo 6 avisos no Telegram por conta por hora, somando todos os tipos (o resto fica no painel)
  const { count: alerted } = await admin.from("app_errors").select("id", { count: "exact", head: true })
    .eq("user_id", user.id).eq("detail->>telegram", "sim").gte("created_at", hourAgo);
  const alert = !recent && (alerted ?? 0) < 6;
  const { error } = await admin.from("app_errors").insert({ user_id: user.id, kind, message, detail: alert ? { ...detail, telegram: "sim" } : detail });
  if (error) return json({ error: "insert" }, 500);
  if (alert) await sendTelegram(problemText({ kind, message, detail, email: user.email ?? null, at: new Date() }));
  return json({ ok: true });
});
