// Vigia do relógio do som. O serviço de som do sistema pode travar (computador no limite por muito tempo, placa
// que parou de responder): o contexto segue "running", mas o relógio para. O Play fica mudo, com o cursor e os
// medidores parados, e nem um contexto novo resolve. Reiniciar o serviço resolve, e os contextos voltam sozinhos.

/** Verificações seguidas com o relógio parado até reiniciar o serviço. */
export const FROZEN_TICKS = 8;
export const WATCH_MS = 500;
/** Entre um reinício e outro (o serviço leva um instante para voltar). */
export const REPAIR_GAP_MS = 8_000;

export class AudioClockWatch {
  private last = -1;
  private frozen = 0;
  private repairedAt = -Infinity;

  /** `wanted`: era para ter som agora. true quando é hora de reiniciar o serviço de som. */
  tick(wanted: boolean, clock: number, now: number): boolean {
    if (!wanted || clock !== this.last) { this.last = clock; this.frozen = 0; return false; }
    this.frozen++;
    if (this.frozen < FROZEN_TICKS || now - this.repairedAt < REPAIR_GAP_MS) return false;
    this.frozen = 0;
    this.repairedAt = now;
    return true;
  }
}
