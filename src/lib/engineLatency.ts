/**
 * Tamanho de bloco que o motor das músicas pede à placa (ver audioEngine.getContext).
 * No Mac, o Chromium usa na placa o MENOR bloco pedido entre todas as saídas abertas: um
 * AudioContext extra (pads, prévia do click, teste de saída, medidor do Maestro) com bloco menor
 * que o do motor encurta a folga das músicas e vira estalo em qualquer pico de CPU. Toda saída
 * extra pede este mesmo valor, nunca menos.
 * Lê a mesma chave que o motor (vs_stable_audio, ligado por padrão); o motor só troca o modo
 * com o play parado e grava a chave junto.
 */
export function engineLatencyHint(): AudioContextLatencyCategory {
  try {
    return localStorage.getItem('vs_stable_audio') !== '0' ? 'playback' : 'interactive';
  } catch {
    // sem localStorage: o motor também cai no modo estável (padrão)
    return 'playback';
  }
}

/**
 * Bloco dos pads: o menor que a placa dá, porque pad é tocado na hora e atraso se sente.
 * Medido no Mac (Electron do app, 48 kHz): o bloco do motor no modo estável ('playback') dava
 * uns 55 a 70 ms entre o toque e o som; 'interactive' dá uns 21 ms. É a única saída extra com
 * bloco menor que o do motor. Ela só abre com o painel ou o Modo Show, e o bloco curto nunca
 * começa a rodar com música tocando (ver padHintNow).
 */
export function padLatencyHint(): AudioContextLatencyCategory {
  return 'interactive';
}

const HINT_ORDER: Record<string, number> = { interactive: 0, balanced: 1, playback: 2 };

/**
 * Rodar uma saída com este bloco encurta o bloco da placa? No Mac vale o menor bloco pedido entre
 * as saídas que rodam: só um bloco menor que o do motor muda a placa (e engasga a música).
 */
export function shortensCard(hint: AudioContextLatencyCategory, engine: AudioContextLatencyCategory = engineLatencyHint()): boolean {
  return (HINT_ORDER[hint] ?? 0) < (HINT_ORDER[engine] ?? 0);
}

/**
 * Bloco da saída dos pads ao abrir agora. Parado, o curto. Com música tocando, o do motor: a placa
 * não muda, então a saída pode abrir e rodar já, antes do primeiro toque. Antes ela esperava a
 * música parar, e o primeiro toque com música tocando pagava a abertura da saída (uns 175 ms). Na
 * primeira parada da música, a saída troca para o bloco curto (retireStaleOutput em padPlayer.ts).
 */
export function padHintNow(playing: boolean, engine: AudioContextLatencyCategory = engineLatencyHint()): AudioContextLatencyCategory {
  return playing ? engine : padLatencyHint();
}
