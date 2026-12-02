// Quanto a criação do VS com IA vai levar neste computador, em cada modo. Parte da medida do computador
// (speedTest.py) e, depois que a pessoa cria um VS, do tempo real que levou aqui.

export type SeparationMode = 'playback' | 'padrao' | 'avancado';

export interface ComputerSpeed {
  device?: 'cpu' | 'mps' | 'cuda';
  /** Segundos de conta por segundo de música: separação base e instrumentos do Avançado. */
  demucs?: number;
  advanced?: number;
  mlx?: boolean;
  /** Segundos para abrir o modelo. */
  load?: number;
  computer?: { cpu: string; threads: number; ramGb: number };
}

/** Segundos reais por segundo de música em cada modo, do que já foi criado neste computador. */
export type SeparationHistory = Partial<Record<SeparationMode, number>>;

const HISTORY_KEY = 'vs-separacao-tempos';
/** Parte fixa: abrir o motor, ler a música e montar o VS. */
const FIXED_SEC = 15;

/** Segundos estimados; null sem a medida do computador nem histórico. */
export function estimateSeconds(mode: SeparationMode, durationSec: number, speed: ComputerSpeed | null, history: SeparationHistory = {}): number | null {
  if (!(durationSec > 0)) return null;
  const real = history[mode];
  if (real && real > 0) return FIXED_SEC + real * durationSec;
  const base = speed?.demucs;
  if (!base) return null;
  // montar as faixas (abrir, analisar e gravar) acompanha a força do processador
  const build = mode === 'playback' ? 0.04 : mode === 'padrao' ? 0.1 : 0.5;
  const slow = speed.device === 'cpu' ? Math.max(1, base / 0.5) : 1;
  let perSec = base + build * slow;
  if (mode === 'avancado') {
    if (!speed.advanced) return null;
    // mais a bateria em peças, que custa perto de uma separação base
    perSec += speed.advanced + base;
  }
  return FIXED_SEC + (speed.load ?? 0) + perSec * durationSec;
}

/** "menos de 1 min", "cerca de 4 min", "cerca de 1 h 10 min". */
export function timeLabel(seconds: number): string {
  if (seconds < 50) return 'menos de 1 min';
  const min = Math.max(1, Math.round(seconds / 60));
  const shown = min > 20 ? Math.round(min / 5) * 5 : min;
  if (shown < 60) return `cerca de ${shown} min`;
  const h = Math.floor(shown / 60), m = shown % 60;
  return `cerca de ${h} h${m ? ` ${m} min` : ''}`;
}

/** "1:05" */
function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

/** Linha da criação em andamento: o tempo estimado, o que passou e quanto falta. */
export function runningTimeLine(estimate: number | null, elapsed: number): string {
  const passed = `Passaram ${clock(elapsed)}`;
  if (estimate === null) return `${passed}.`;
  const head = `Tempo estimado: ${timeLabel(estimate)}. ${passed}`;
  const left = estimate - elapsed;
  if (left >= 50) return `${head}, faltam ${timeLabel(left)}.`;
  if (elapsed < estimate * 0.7) return `${head}, falta menos de 1 min.`;
  if (elapsed <= estimate * 1.15) return `${head}. Está quase no fim.`;
  return `${head}. Está levando mais que o previsto neste computador.`;
}

/** Conselho quando o modo escolhido é pesado para este computador; null quando está bom. */
export function slowAdvice(mode: SeparationMode, seconds: number | null): string | null {
  if (seconds === null || seconds < 10 * 60) return null;
  return mode === 'avancado'
    ? 'É pesado para este computador. O Padrão e o Playback ficam prontos bem antes.'
    : mode === 'padrao' ? 'É demorado neste computador. O Playback monta menos faixas e fica pronto um pouco antes.' : null;
}

/** "Intel Core i5-8250U, 8 GB, sem placa de vídeo que ajude". */
export function computerLabel(speed: ComputerSpeed | null): string | null {
  const c = speed?.computer;
  if (!c) return null;
  const card = !speed.device ? '' : speed.device === 'cpu' ? ', só o processador' : speed.mlx ? ', motor da Apple' : ', com placa de vídeo';
  return `${c.cpu}, ${c.ramGb} GB${card}`;
}

export function readHistory(): SeparationHistory {
  try {
    const h = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '{}') as SeparationHistory;
    return Object.fromEntries(Object.entries(h).filter(([, v]) => typeof v === 'number' && v > 0)) as SeparationHistory;
  } catch { return {}; }
}

/** O tempo real de um VS criado aqui: entra em média com o que já se sabia. */
export function nextHistory(old: SeparationHistory, mode: SeparationMode, tookSec: number, durationSec: number): SeparationHistory {
  if (!(durationSec >= 30) || !(tookSec > FIXED_SEC)) return old;
  const rate = (tookSec - FIXED_SEC) / durationSec;
  return { ...old, [mode]: old[mode] ? old[mode]! * 0.5 + rate * 0.5 : rate };
}

export function rememberSeparation(mode: SeparationMode, tookSec: number, durationSec: number): void {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(nextHistory(readHistory(), mode, tookSec, durationSec))); } catch { /* sem armazenamento: fica a medida */ }
}

/** Até quanto tempo um modo ainda vale a pena neste computador. */
const WORTH_SEC = 15 * 60;

/**
 * O melhor modo para este computador: o Avançado quando sai em até 15 min e há memória para ele (8 GB nos chips
 * M e com placa de vídeo, que rodam em 16 bits; 12 GB no processador, em 32 bits), senão o Padrão, e o Playback
 * só quando até o Padrão passa de 15 min. null sem estimativa.
 */
export function recommendMode(secondsFor: (m: SeparationMode) => number | null, speed: ComputerSpeed | null, advancedAvailable: boolean): SeparationMode | null {
  const padrao = secondsFor('padrao');
  if (padrao === null) return null;
  const avancado = secondsFor('avancado');
  const ram = speed?.computer?.ramGb ?? 0;
  if (advancedAvailable && avancado !== null && avancado <= WORTH_SEC && ram >= advancedRamGb(speed)) return 'avancado';
  if (padrao <= WORTH_SEC || secondsFor('playback') === null) return 'padrao';
  return 'playback';
}

/** Memória que o Avançado pede neste computador. */
export function advancedRamGb(speed: ComputerSpeed | null): number {
  return speed?.device === 'mps' || speed?.device === 'cuda' ? 8 : 12;
}

const MODE_LABELS: Record<SeparationMode, string> = { playback: 'Playback', padrao: 'Padrão', avancado: 'Avançado' };
export const modeLabel = (m: SeparationMode) => MODE_LABELS[m];

/** Aviso quando a pessoa escolhe um modo pesado demais para este computador; null quando está bom. */
export function heavyWarning(mode: SeparationMode, recommended: SeparationMode | null, secondsFor: (m: SeparationMode) => number | null, speed: ComputerSpeed | null): string | null {
  const order: SeparationMode[] = ['playback', 'padrao', 'avancado'];
  if (!recommended || order.indexOf(mode) <= order.indexOf(recommended)) return null;
  const mine = secondsFor(mode), theirs = secondsFor(recommended);
  if (mine === null || theirs === null) return null;
  const ram = speed?.computer?.ramGb ?? 0;
  const memory = mode === 'avancado' && ram > 0 && ram < advancedRamGb(speed) ? ` e, com ${ram} GB de memória, pode parar no meio` : '';
  return `O ${MODE_LABELS[mode]} é pesado para este computador: deve levar ${timeLabel(mine)}${memory}. O ${MODE_LABELS[recommended]} fica pronto em ${timeLabel(theirs)}.`;
}
