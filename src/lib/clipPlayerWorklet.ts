// Carrega o AudioWorklet que roda o SoundTouch em tempo real.
// Combinamos o código da biblioteca com o do processor num único script
// clássico (sem imports), gerando um blob URL que o AudioContext aceita.
import soundtouchSource from './soundtouch.vendor.js?raw';
import processorSource from './clipPlayerProcessor.js?raw';
// Linha do tempo do ganho de cada clipe (envelope das pistas do 'track-player'): script
// clássico, entra antes dos processors para a classe já existir em globalThis.ParamTimeline.
import paramTimelineSource from './paramTimeline.js?raw';

let cachedUrl: string | null = null;

export function getClipPlayerWorkletUrl(): string {
  if (cachedUrl) return cachedUrl;
  const stripped = soundtouchSource.replace(/export\s*\{[^}]*\}\s*;?/g, '');
  // um blob só registra os dois: 'clip-player' (um nó por clipe) e 'track-player' (um nó por faixa)
  const combined = stripped + '\n' + paramTimelineSource + '\n' + processorSource;
  const blob = new Blob([combined], { type: 'application/javascript' });
  cachedUrl = URL.createObjectURL(blob);
  return cachedUrl;
}
