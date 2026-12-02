import { supabase } from '@/lib/supabaseClient';

// Erros do programa no painel de administração (aba "Erros do programa"): quando algo falha no computador de
// um cliente, a mensagem e os dados do computador chegam ao admin sem precisar pedir print.

export interface MachineInfo {
  platform: string;
  arch: string;
  os: string;
  appVersion: string;
  cpu: string;
  threads: number;
  ramGb: number;
  freeRamGb: number;
  freeDiskGb: number | null;
}

export interface SeparationCheck {
  ok: boolean;
  /** Motivo de não começar (falta disco). */
  block: string | null;
  warnings: string[];
  machine: MachineInfo;
  needDiskGb: number;
}

export type AppErrorKind =
  | 'separacao' | 'separacao_avancado' | 'som_travado' | 'som_mudo' | 'play_lento' | 'engasgo' | 'disco_atrasado'
  | 'aviso_tocando' | 'reprodutor_caiu' | 'volume_sem_efeito' | 'erro_saida_som' | 'erro_tela' | 'queda_processo'
  | 'fechou_sozinho' | 'erro_principal';

/** No máximo isto de cada tipo por abertura do programa (um defeito repetido não vira centenas de avisos). */
const PER_KIND = 8;
const sentPerKind = new Map<string, number>();
const sentKeys = new Set<string>();

let lastAiEnd = 0;
/** A criação do VS com IA terminou agora (deu certo ou não): o relatório do som travado diz quanto tempo depois foi. */
export function markAiJobEnd(): void { lastAiEnd = performance.now(); }
/** Segundos desde a última criação de VS com IA; null se não houve nenhuma desde que o programa abriu. */
export function secondsSinceAiJob(): number | null { return lastAiEnd ? Math.round((performance.now() - lastAiEnd) / 1000) : null; }

/**
 * Manda um problema ao painel do dono (aba "Erros do programa") e ao Telegram dele. Não espera e nunca falha: sem
 * internet ou sem conta, só não chega. `key`: o mesmo problema (mesma música, mesma mensagem) vai uma vez só.
 */
export function reportAppError(kind: AppErrorKind | string, message: string, detail: Record<string, unknown> = {}, key?: string): void {
  void sendProblem(kind, message, detail, key);
}

/** O mesmo que reportAppError, dizendo se chegou (false: não mandou, já tinha mandado ou passou da cota). */
async function sendProblem(kind: string, message: string, detail: Record<string, unknown>, key?: string): Promise<boolean> {
  if (key) {
    const k = `${kind}|${key}`;
    if (sentKeys.has(k)) return false;
    sentKeys.add(k);
  }
  const n = sentPerKind.get(kind) ?? 0;
  if (n >= PER_KIND) return false;
  sentPerKind.set(kind, n + 1);
  try {
    const machine = await window.vsDesktop?.machineInfo?.().catch(() => null);
    const body = { kind, message: String(message || 'sem mensagem').slice(0, 4000), detail: { ...(machine ? { machine } : {}), ...detail } };
    // a função grava e avisa no Telegram; sem ela (servidor antigo), grava direto
    const { error } = await supabase.functions.invoke('app-error', { body });
    if (!error) return true;
    const res = await supabase.rpc('report_app_error', { p_kind: body.kind, p_message: body.message, p_detail: body.detail });
    return !res.error;
  } catch {
    return false;
  }
}

/** Erros soltos da tela e os guardados pelo processo principal (queda, fechou sozinho): ligado uma vez ao abrir. */
let watching = false;
export function watchAppProblems(): void {
  if (watching || typeof window === 'undefined') return;
  watching = true;
  const ignore = /ResizeObserver loop|AbortError|The user aborted|cancel/i;
  const where = (e: { filename?: string; lineno?: number }) => (e.filename ? `${e.filename.split('/').pop()}:${e.lineno ?? 0}` : '');
  window.addEventListener('error', (e) => {
    const msg = String(e.message || e.error?.message || '');
    if (!msg || ignore.test(msg)) return;
    reportAppError('erro_tela', msg, { onde: where(e), pilha: String(e.error?.stack || '').slice(0, 1500) }, msg);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason as { message?: string; stack?: string } | string | undefined;
    const msg = String(typeof r === 'string' ? r : r?.message ?? '');
    if (!msg || ignore.test(msg) || msg === 'separation_cancelled') return;
    reportAppError('erro_tela', msg, { pilha: String(typeof r === 'object' ? r?.stack ?? '' : '').slice(0, 1500) }, msg);
  });
  // o principal guardou (o programa fechou sozinho, uma parte caiu): manda agora; espera a conta conectar
  window.setTimeout(() => {
    void (async () => {
      const list = (await window.vsDesktop?.pendingProblems?.()) ?? [];
      if (!list.length) return;
      // do mesmo tipo vai um só, com quantas vezes (a parte que caiu várias vezes no show não vira rajada)
      const byKind = new Map<string, typeof list>();
      for (const p of list) byKind.set(p.kind, [...(byKind.get(p.kind) ?? []), p]);
      let ok = true;
      for (const [kind, items] of byKind) {
        const last = items[items.length - 1];
        const message = items.length > 1 ? `${last.message} (${items.length} vezes desde a última abertura)` : last.message;
        ok = (await sendProblem(kind, message, { ...(last.detail ?? {}), vezes: items.length, todos: items.slice(-5).map((i) => i.message) })) && ok;
      }
      // só sai do arquivo o que chegou; sem internet ou sem conta, tenta na próxima abertura
      if (ok) await window.vsDesktop?.clearPendingProblems?.(list.length);
    })().catch(() => {});
  }, 15_000);
}

