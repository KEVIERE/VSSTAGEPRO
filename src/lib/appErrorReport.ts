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

export type AppErrorKind = 'separacao' | 'separacao_avancado' | 'som_travado';

let lastAiEnd = 0;
/** A criação do VS com IA terminou agora (deu certo ou não): o relatório do som travado diz quanto tempo depois foi. */
export function markAiJobEnd(): void { lastAiEnd = performance.now(); }
/** Segundos desde a última criação de VS com IA; null se não houve nenhuma desde que o programa abriu. */
export function secondsSinceAiJob(): number | null { return lastAiEnd ? Math.round((performance.now() - lastAiEnd) / 1000) : null; }

/** Não espera e nunca falha: sem internet ou sem conta, o erro só não chega. */
export function reportAppError(kind: AppErrorKind, message: string, detail: Record<string, unknown> = {}): void {
  const send = async () => {
    const machine = await window.vsDesktop?.machineInfo?.().catch(() => null);
    await supabase.rpc('report_app_error', {
      p_kind: kind,
      p_message: String(message || 'sem mensagem').slice(0, 4000),
      p_detail: { ...(machine ? { machine } : {}), ...detail },
    });
  };
  void send().catch(() => {});
}
