/**
 * Saída da pré-escuta (falas do Maestro) sem estalo: o ganho desce em rampa curta e a fonte para
 * no fim dela. Puro, testado no node com nós de mentira.
 */

/** Rampa normal ao parar a fala (■, outra fala, fechar a janela). */
export const PREVIEW_FADE_S = 0.015;
/**
 * Rampa mínima quando o show entra no ar: a fala zera antes do primeiro som do show (que pode
 * largar no mesmo instante) e nunca toca por cima dele. 3 ms ainda tira o estalo do corte seco.
 */
export const PREVIEW_FADE_ON_AIR_S = 0.003;
/** Folga depois da rampa antes de fechar o contexto (o último bloco ainda está saindo na placa). */
export const PREVIEW_CLOSE_MARGIN_MS = 40;
/** Teto da latência da placa somada à espera: um valor estranho não segura a saída aberta. */
export const PREVIEW_CLOSE_MAX_TAIL_MS = 1000;

/**
 * Quanto esperar para fechar um contexto da prévia que ainda roda: o resto da rampa (no relógio),
 * mais o que já saiu do contexto e ainda está a caminho da caixa (baseLatency + outputLatency do
 * próprio contexto, em segundos), mais a folga. Sem isso o close() chegava com a caixa ainda
 * tocando a prévia em volume cheio, antes da rampa (55 a 70 ms de saída no modo do show), e o
 * estalo voltava. Latência não informada (navegador antigo) conta zero. Ninguém espera este
 * fechamento: esperar mais não atrasa nada.
 */
export function previewCloseDelayMs(fadeLeftMs: number, baseLatencyS?: number, outputLatencyS?: number): number {
  const s = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const tail = Math.min(PREVIEW_CLOSE_MAX_TAIL_MS, (s(baseLatencyS) + s(outputLatencyS)) * 1000);
  const left = Number.isFinite(fadeLeftMs) && fadeLeftMs > 0 ? fadeLeftMs : 0;
  return left + tail + PREVIEW_CLOSE_MARGIN_MS;
}

export interface GainParamLike {
  value: number;
  cancelScheduledValues(t: number): unknown;
  setValueAtTime(v: number, t: number): unknown;
  linearRampToValueAtTime(v: number, t: number): unknown;
}

export interface StoppableSource {
  stop(when?: number): void;
}

/** Tempo da rampa: mínima com o show no ar, normal no resto. */
export function previewFadeSeconds(onAir: boolean): number {
  return onAir ? PREVIEW_FADE_ON_AIR_S : PREVIEW_FADE_S;
}

/**
 * Desce o ganho até zero em `seconds` a partir de `now` (relógio do contexto) e marca a parada da
 * fonte no fim da rampa. Sem ganho, para na hora (como antes). Devolve a hora do fim da rampa.
 * Fonte que ainda não começou (contexto voltando) não aceita stop: fica como estava, sem erro.
 */
export function fadeOutAndStop(now: number, gain: GainParamLike | null, src: StoppableSource, seconds: number): number {
  const end = now + Math.max(0, seconds);
  if (gain) {
    try {
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(0, end);
    } catch { /* contexto fechado: a parada abaixo resolve */ }
  }
  try { src.stop(gain ? end : undefined); } catch { /* não começou ou já parou */ }
  return end;
}
