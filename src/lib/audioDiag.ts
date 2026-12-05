// Diário do motor de áudio para quando o som engasgar no show: guarda os últimos eventos
// (faixa sem dado no reprodutor, faixa que voltou, travadas longas da tela) só na memória.
// Nada aparece na tela; o dono copia o texto pelo console (window.__vsAudioDiag.copiar()) e
// cola no chat. Sem dependências: os testes rodam direto no Node.

// 'largada': quanto o Play esperou pelo trecho extra (duracaoMs; 0 = pulou) e quanto levou a
// primeira leitura (leituraMs); faixa = quantas faixas o extra cobriu ("3/8").
// 'largada-atrasada': a ordem de largada chegou depois da hora (duracaoMs = atraso); o reprodutor
// entrou adiantado por esse tanto, no tempo das outras faixas.
// 'som-travado': o relógio do som parou com a música tocando e o serviço de som foi reiniciado.
// 'pong-atrasado': os reprodutores responderam ao vigia fora do prazo; a rodada não foi julgada (sem religar).
// 'largada-armada': quanto a troca esperou todas as pistas confirmarem (duracaoMs) e quantas
// confirmaram (faixa = "85/87"), no reprodutor por faixa.
// 'pista-sem-largada': pista que não ficou pronta até o teto; as outras largaram e ela entra alinhada.
// 'pista-parada': pista que devia estar tocando 2 s depois da largada e não andou; recebeu busca nova.
// 'largada-vazia': o Play não achou nenhuma faixa com áudio (faixa = "0/N"); a música não vai ao ar muda.
// 'som': do clique/tecla do dono até o som sair na caixa (duracaoMs), contando a saída da placa;
// faixa = "troca" (Play/troca de música) ou "busca" (cursor no meio da música).
// 'largada-lenta': a largada decidida na thread de áudio bateu no prazo (LAUNCH_CAP_MS) sem todas as
// pistas confirmarem; faixa = "confirmadas/esperadas". As que faltaram entram alinhadas depois.
// 'reserva': uma pista quebrou na thread de áudio e a reserva assumiu no mesmo ponto, no mesmo bloco.
export type AudioDiagTipo = 'underrun' | 'recovered' | 'longtask' | 'largada' | 'largada-atrasada' | 'som-travado' | 'som-mudo' | 'pong-atrasado'
  | 'largada-armada' | 'pista-sem-largada' | 'pista-parada' | 'largada-adiada' | 'busca-armada' | 'largada-vazia' | 'som'
  | 'largada-lenta' | 'reserva';

export interface AudioDiagEvento {
  /** performance.now() do momento do evento. */
  t: number;
  tipo: AudioDiagTipo;
  faixa?: string;
  folgaQuadros?: number;
  duracaoMs?: number;
  leituraMs?: number;
}

export const AUDIO_DIAG_MAX = 200;

function agora(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** Buffer circular: o mais antigo sai quando passa do limite (memória fixa no show inteiro). */
export class AudioDiagLog {
  private itens: AudioDiagEvento[] = [];
  private inicio = 0;
  private readonly max: number;

  constructor(max = AUDIO_DIAG_MAX) {
    this.max = Math.max(1, max | 0);
  }

  registrar(ev: Omit<AudioDiagEvento, 't'> & { t?: number }): void {
    const item: AudioDiagEvento = { t: ev.t ?? agora(), tipo: ev.tipo };
    if (ev.faixa !== undefined) item.faixa = ev.faixa;
    if (typeof ev.folgaQuadros === 'number') item.folgaQuadros = ev.folgaQuadros;
    if (typeof ev.duracaoMs === 'number') item.duracaoMs = ev.duracaoMs;
    if (typeof ev.leituraMs === 'number') item.leituraMs = ev.leituraMs;
    if (this.itens.length < this.max) {
      this.itens.push(item);
    } else {
      this.itens[this.inicio] = item;
      this.inicio = (this.inicio + 1) % this.max;
    }
  }

  /** Do mais antigo para o mais novo (cópia: quem lê não mexe no diário). */
  ler(): AudioDiagEvento[] {
    return [...this.itens.slice(this.inicio), ...this.itens.slice(0, this.inicio)].map((e) => ({ ...e }));
  }

  limpar(): void {
    this.itens = [];
    this.inicio = 0;
  }

  /** Uma linha por evento, tempo relativo ao primeiro, para colar no chat. */
  comoTexto(): string {
    const evs = this.ler();
    if (evs.length === 0) return 'diag audio: nenhum evento';
    const t0 = evs[0].t;
    const linhas = evs.map((e) => {
      const partes = [`+${((e.t - t0) / 1000).toFixed(3)}s`, e.tipo];
      if (e.faixa !== undefined) partes.push(`faixa=${e.faixa}`);
      if (e.folgaQuadros !== undefined) partes.push(`folga=${e.folgaQuadros}`);
      if (e.duracaoMs !== undefined) partes.push(`dur=${Math.round(e.duracaoMs)}ms`);
      if (e.leituraMs !== undefined) partes.push(`leitura=${Math.round(e.leituraMs)}ms`);
      return partes.join(' ');
    });
    return [`diag audio: ${evs.length} eventos`, ...linhas].join('\n');
  }
}

export const audioDiag = new AudioDiagLog();

export function registrarDiag(ev: Omit<AudioDiagEvento, 't'> & { t?: number }): void {
  audioDiag.registrar(ev);
}

export function lerDiag(): AudioDiagEvento[] {
  return audioDiag.ler();
}

export function limparDiag(): void {
  audioDiag.limpar();
}

export function diagComoTexto(): string {
  return audioDiag.comoTexto();
}

/** Copia o texto para a área de transferência (quando dá) e devolve o mesmo texto. */
export function copiarDiag(): string {
  const texto = diagComoTexto();
  try {
    const nav = (globalThis as { navigator?: { clipboard?: { writeText?: (s: string) => Promise<void> } } }).navigator;
    void nav?.clipboard?.writeText?.(texto)?.catch(() => { /* sem foco/permissão: o texto volta no console */ });
  } catch { /* sem área de transferência */ }
  return texto;
}

// Último clique ou tecla do dono (performance.now() do evento; -1: nenhum ainda). O motor mede
// daqui até o som sair na caixa ('som').
let ultimoToqueMs = -1;
let toqueMedido = -1;

export function marcarToque(t: number): void {
  ultimoToqueMs = t;
}

/**
 * Clique/tecla que ainda não teve o som medido e foi há menos de `janelaMs` (null: nenhum).
 * Devolve uma vez por toque: a mesma troca recomeçada não conta duas vezes.
 */
export function tomarToque(agoraMs: number, janelaMs = 3000): number | null {
  if (ultimoToqueMs < 0 || ultimoToqueMs === toqueMedido || agoraMs - ultimoToqueMs > janelaMs) return null;
  toqueMedido = ultimoToqueMs;
  return ultimoToqueMs;
}

let iniciado = false;

/**
 * Liga uma vez: observador de travadas longas da tela (> 50 ms, onde o Chromium avisa) e o
 * acesso pelo console. Fora do navegador (testes) não faz nada.
 */
export function iniciarAudioDiag(): void {
  if (iniciado) return;
  iniciado = true;
  const g = globalThis as { PerformanceObserver?: typeof PerformanceObserver; window?: unknown };
  try {
    if (g.PerformanceObserver) {
      const obs = new g.PerformanceObserver((lista) => {
        for (const e of lista.getEntries()) registrarDiag({ t: e.startTime, tipo: 'longtask', duracaoMs: e.duration });
      });
      obs.observe({ type: 'longtask', buffered: false });
    }
  } catch { /* tipo não suportado: segue sem as travadas da tela */ }
  try {
    const w = g.window as { addEventListener?: (tipo: string, fn: (e: { timeStamp: number }) => void, op: unknown) => void } | undefined;
    // na captura, antes de qualquer tela tratar o evento: a hora é a do toque, não a do fim do tratamento
    const marca = (e: { timeStamp: number }) => marcarToque(e.timeStamp);
    w?.addEventListener?.('pointerdown', marca, { capture: true, passive: true });
    w?.addEventListener?.('keydown', marca, { capture: true, passive: true });
  } catch { /* ignore */ }
  try {
    if (g.window) {
      (g.window as Record<string, unknown>).__vsAudioDiag = {
        ler: lerDiag,
        limpar: limparDiag,
        texto: diagComoTexto,
        copiar: copiarDiag,
      };
    }
  } catch { /* ignore */ }
}
