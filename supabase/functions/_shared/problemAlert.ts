// Texto do aviso no Telegram para um problema no programa de um cliente (função app-error). Sem dependências:
// testado no npm test (tests/registroProblemas.test.mjs).

export const PROBLEM_LABELS: Record<string, string> = {
  separacao: "Criar VS com IA falhou",
  separacao_avancado: "Avançado voltou ao Padrão",
  som_travado: "O som travou (relógio parado) e voltou sozinho",
  som_mudo: "Tocou sem som",
  play_lento: "Play demorou para sair som",
  engasgo: "Som engasgou tocando",
  disco_atrasado: "Faixas esperando o disco (mudas no meio da música)",
  aviso_tocando: "Aviso na tela durante a música",
  reprodutor_caiu: "Reprodutor de faixa caiu",
  volume_sem_efeito: "Mexeu no volume e o som não mudou",
  erro_saida_som: "A saída de som deu erro",
  erro_tela: "Erro na tela do programa",
  queda_processo: "Parte do programa caiu",
  fechou_sozinho: "O programa fechou sozinho (ou foi forçado a fechar)",
  erro_principal: "Erro no processo principal do programa",
};

interface Machine { platform?: string; arch?: string; os?: string; appVersion?: string; cpu?: string; ramGb?: number }

export function problemText(p: { kind: string; message: string; detail: Record<string, unknown>; email: string | null; at: Date }): string {
  const m = (p.detail.machine ?? {}) as Machine;
  const system = m.platform === "darwin" ? "Mac" : m.platform === "win32" ? "Windows" : (m.platform ?? "");
  const pc = [system && `${system}${m.arch ? ` ${m.arch}` : ""}`, m.cpu, m.ramGb ? `${m.ramGb} GB` : "", m.os].filter(Boolean).join(", ");
  const when = p.at.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  const lines = [
    `PROBLEMA NO PROGRAMA: ${PROBLEM_LABELS[p.kind] ?? p.kind}`,
    `Usuário: ${p.email ?? "sem e-mail"}`,
    `O que aconteceu: ${p.message}`,
    pc ? `Computador: ${pc}` : "",
    m.appVersion ? `Versão: ${m.appVersion}` : "",
    `Quando: ${when}`,
    "Detalhes na aba Erros do programa do painel.",
  ];
  return lines.filter(Boolean).join("\n").slice(0, 3900);
}
