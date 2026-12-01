// Volume das faixas separadas. A IA devolve cada faixa no volume exato, em 32 bits com vírgula, e uma faixa
// sozinha pode passar do pico (a bateria de uma música alta chega a +3 dB; só a soma cabe). O clipe guarda
// 16 ou 24 bits, que cortariam o pico: o áudio desce para caber e o ganho do clipe devolve a diferença.
// Somadas, as faixas tocam no volume da música.

/** Desce o áudio (no lugar) para o pico caber e devolve o ganho que volta ao volume original. */
export function fitPeak(buffer: AudioBuffer, ceiling = 0.99): number {
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) { const v = Math.abs(d[i]); if (v > peak) peak = v; }
  }
  if (!(peak > ceiling)) return 1;
  const k = ceiling / peak;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) d[i] *= k;
  }
  return 1 / k;
}
