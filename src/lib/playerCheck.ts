// Conferência dos reprodutores durante o Play. Visto num Mac Intel depois de criar um VS no Avançado: o relógio do
// som anda e o cursor também, mas nenhum reprodutor de faixa entrega som e os medidores ficam parados, sem aviso de
// disco. Só reabrir o programa resolvia. A cada rodada o motor pergunta a cada reprodutor se está vivo e quanto som
// saiu dele, e quantas vezes o som o executou. Só vale rodada com o relógio do som andando: relógio parado é
// com o vigia do relógio (audioClockWatch.ts), que reinicia o serviço de som.

export interface CheckRound {
  /** Reprodutores perguntados e os que responderam. */
  asked: number;
  answered: number;
  /** Quantos dos que responderam foram executados pelo som no período (0: estão fora do caminho até a placa). */
  running: number;
  /** Maior pico que os reprodutores disseram ter entregue no período. */
  playersPeak: number;
  /** Dos que responderam, quantos deviam estar soando agora (já começaram e não acabaram). */
  sounding?: number;
  /** O silêncio tem motivo na mesa: fader do master no zero, solo, faixas ou clipes mudos. */
  silenceExplained: boolean;
}

// Só o que não deixa dúvida religa o motor. Comparar com o medidor do master daria falso alarme: faixa com saída
// própria não passa pelo master, e o medidor lê só um pedaço curto de cada vez.
export type CheckVerdict = 'ok' | 'players-dead' | 'players-stalled' | 'quiet';

/** Rodadas seguidas com o mesmo defeito antes de agir (uma rodada a cada 2 s). */
export const BAD_ROUNDS = 2;
/** Nenhum reprodutor respondeu: religar corta o som, então só depois de ~8 s seguidos (Mac Intel atrasa o pong). */
export const DEAD_ROUNDS = 4;
/** Rodadas de silêncio total, sem explicação, antes de mandar o diagnóstico. */
// 30 s: trecho em silêncio de propósito (intro, pausa) costuma ser mais curto
export const QUIET_ROUNDS = 15;

export class PlayerCheck {
  private dead = 0;
  private stalled = 0;
  private quiet = 0;

  reset(): void { this.dead = 0; this.stalled = 0; this.quiet = 0; }

  /** O que fazer depois de uma rodada. 'quiet' só avisa; os outros pedem religar o motor. */
  judge(r: CheckRound): CheckVerdict {
    if (r.asked === 0) { this.reset(); return 'ok'; }
    this.dead = r.answered === 0 ? this.dead + 1 : 0;
    // respondem, mas o som não os executa: nada deles chega à placa
    this.stalled = r.answered > 0 && r.running === 0 ? this.stalled + 1 : 0;
    this.quiet = r.answered > 0 && r.running > 0 && (r.sounding ?? r.answered) > 0 && r.playersPeak === 0 && !r.silenceExplained ? this.quiet + 1 : 0;
    if (this.dead >= DEAD_ROUNDS) { this.reset(); return 'players-dead'; }
    if (this.stalled >= BAD_ROUNDS) { this.reset(); return 'players-stalled'; }
    if (this.quiet === QUIET_ROUNDS) return 'quiet';
    return 'ok';
  }
}
