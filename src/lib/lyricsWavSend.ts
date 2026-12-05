// O WAV da faixa Guia vai ao leitor de letra (processo principal) em partes. Numa mensagem só, os
// 46 MB de uma música de 4 min seguravam a tela de 176 a 195 ms (a cópia da mensagem acontece na
// thread da tela; medido no Electron 33 num i9). Em partes, cada mensagem segura a tela poucos ms
// e a tela ganha a vez entre uma e outra. Programa antigo, sem as funções de partes: mensagem
// única, como antes.
// Só importa o yieldToUi: pode ser usado por arquivos testados direto no node.
import { yieldToUi } from './yieldToUi.ts';

/**
 * Bytes por parte: 1 MB (a última pode ser menor). Cada mensagem segura a tela de 6 a 14 ms no i9
 * (com 1,5 MB, de 8 a 14 ms), e o envio inteiro de 46 MB leva meio segundo, com a tela livre.
 */
export const LYRICS_WAV_PART_BYTES = 1024 * 1024;

export type LyricsReply = { segments: unknown[]; seconds: number | null } | { why: string };
type Opts = { separate?: boolean };

/** O que a tela usa do programa (window.vsDesktop). */
export interface LyricsWavDesk {
  lyricsTranscribe?: (wav: ArrayBuffer, opts?: Opts) => Promise<LyricsReply>;
  lyricsWavBegin?: () => Promise<string>;
  lyricsWavPart?: (id: string, part: ArrayBuffer) => Promise<number>;
  lyricsTranscribeFile?: (id: string, opts?: Opts) => Promise<LyricsReply>;
}

export interface LyricsWavSendOptions {
  /** Devolve a vez à tela entre as partes (padrão: yieldToUi). */
  step?: () => Promise<void>;
  /** Play ou envio parado: para entre as partes; a leitura fica para depois (não é falha). */
  stop?: () => boolean;
  partBytes?: number;
}

/**
 * Manda o WAV e espera a letra. Cada parte é um ArrayBuffer só dela (slice): uma vista sobre o
 * buffer inteiro levaria o buffer inteiro na mensagem. Parou no meio: `{ why: 'canceled' }` (o
 * principal apaga o arquivo pela metade no próximo envio ou quando ele fica esquecido).
 */
export async function transcribeLyricsWav(desk: LyricsWavDesk, wav: ArrayBuffer, opts: Opts, o: LyricsWavSendOptions = {}): Promise<LyricsReply> {
  const { step = yieldToUi, stop = () => false, partBytes = LYRICS_WAV_PART_BYTES } = o;
  if (!desk.lyricsWavBegin || !desk.lyricsWavPart || !desk.lyricsTranscribeFile) {
    if (!desk.lyricsTranscribe) return { why: 'unsupported' };
    return desk.lyricsTranscribe(wav, opts);
  }
  const size = Math.max(1, Math.floor(partBytes));
  const id = await desk.lyricsWavBegin();
  for (let a = 0; a < wav.byteLength; a += size) {
    if (stop()) return { why: 'canceled' };
    await desk.lyricsWavPart(id, wav.slice(a, Math.min(wav.byteLength, a + size)));
    await step();
  }
  if (stop()) return { why: 'canceled' };
  return desk.lyricsTranscribeFile(id, opts);
}
