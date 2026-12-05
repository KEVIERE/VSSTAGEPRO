// Trabalho pesado na thread da tela, em pedaços curtos. Cada pedaço confere se deve parar (Play,
// música abrindo, exportação cancelada) e, passado o orçamento de tempo, devolve a vez à tela
// (yieldToUi). As contas são as mesmas e na mesma ordem: o resultado sai igual, só dividido no
// tempo. Antes, converter um clipe ou somar a música inteira segurava a tela de 0,1 a 1,7 s.
// Só importa o yieldToUi: pode ser usado por arquivos testados direto no node.
import { yieldToUi } from '@/lib/yieldToUi';

/**
 * Quadros por pedaço nas contas (soma: uns 0,4 ms num i9 para 65.536 quadros). A conversão de
 * 16 bits fica em clipAudioToBufferSliced (audioLibrary), com o mesmo tamanho.
 */
export const SLICE_FRAMES = 1 << 16;
/**
 * Quadros por pedaço nas cópias simples. A cópia é rápida, mas cai em memória nova (falta de
 * página): com 1 << 18 um pedaço chegava a uns 8 ms num i9.
 */
export const COPY_FRAMES = 1 << 16;
/** Tempo máximo seguido na tela antes de ceder a vez (num i3 o pedaço fica abaixo de uns 8 ms). */
export const SLICE_BUDGET_MS = 4;

/** Ponto de parada: lança AbortError se for para parar; cede a vez quando o orçamento acabou. */
export type WorkStep = () => Promise<void>;

export function abortError(): DOMException {
  return new DOMException('Exportação cancelada', 'AbortError');
}

// Última vez que algum trabalho em pedaços devolveu a vez. É uma só para todos: dois trabalhos
// seguidos na mesma tarefa não ganham dois orçamentos.
let lastYieldAt = Number.NEGATIVE_INFINITY;

export function createSlicer(cancelled: () => boolean = () => false, budgetMs = SLICE_BUDGET_MS): WorkStep {
  return async () => {
    if (cancelled()) throw abortError();
    if (performance.now() - lastYieldAt < budgetMs) return;
    await yieldToUi();
    lastYieldAt = performance.now();
    // o Play pode ter chegado durante a espera
    if (cancelled()) throw abortError();
  };
}

/** dst.set(src, offset) em pedaços, só até onde cabe (como o copyToChannel). */
export async function setSliced(dst: Float32Array | Int16Array, src: Float32Array | Int16Array, offset: number, step: WorkStep): Promise<void> {
  const n = Math.max(0, Math.min(src.length, dst.length - offset));
  for (let a = 0; a < n; a += COPY_FRAMES) {
    const b = Math.min(n, a + COPY_FRAMES);
    dst.set(src.subarray(a, b), offset + a);
    await step();
  }
}

/** Cópia nova de um canal de 16 bits (o que vai transferido para o worker). */
export async function copyInt16(src: Int16Array, step: WorkStep): Promise<Int16Array> {
  const out = new Int16Array(src.length);
  await setSliced(out, src, 0, step);
  return out;
}

/** Cópia nova de um canal (o AudioBuffer continua dono do dele). */
export async function copyFloat32(src: Float32Array, step: WorkStep): Promise<Float32Array> {
  const out = new Float32Array(src.length);
  await setSliced(out, src, 0, step);
  return out;
}

/** dstL[i] += l[i] e dstR[i] += r[i] para i em [from, to), em pedaços (mesma ordem de soma). */
export async function addStereo(
  dstL: Float32Array, dstR: Float32Array, l: Float32Array, r: Float32Array, from: number, to: number, step: WorkStep,
): Promise<void> {
  for (let a = Math.max(0, from); a < to; a += SLICE_FRAMES) {
    const b = Math.min(to, a + SLICE_FRAMES);
    for (let i = a; i < b; i++) {
      dstL[i] += l[i];
      dstR[i] += r[i];
    }
    await step();
  }
}

/** Zera os canais em pedaços. */
export async function zeroSliced(channels: Float32Array[], step: WorkStep): Promise<void> {
  for (const ch of channels) {
    for (let a = 0; a < ch.length; a += COPY_FRAMES) {
      ch.fill(0, a, Math.min(ch.length, a + COPY_FRAMES));
      await step();
    }
  }
}
