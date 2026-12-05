// Troca de música no reprodutor por faixa (chave vs_track_player): as partes sem dependência do
// motor, para os testes rodarem direto no Node (tests/trocaMusica.test.mjs).
//
// 1. Largada armada: cada pista avisa 'armed' quando o áudio do ponto de largada já está nela. A
//    hora da largada só é marcada depois que todas confirmam (waitArmed), e vale para todas ao mesmo
//    tempo. Pista que não ficou pronta até o teto entra depois, alinhada, sem segurar as outras.
// 2. Pistas persistentes: a pista guardada de uma música só é derrubada se o que ela toca mudou
//    (áudio, corte do início, duração ou faixa). Volume, fades, BPM e tom não pedem pista nova.

/** Teto da espera pelas pistas na largada: passou disso, as prontas largam e a atrasada entra depois. */
export const LAUNCH_CAP_MS = 1500;
/** Conferência depois da largada: pista que devia estar tocando e não andou recebe uma busca nova. */
export const STARTED_CHECK_MS = 2000;

/** Espera todas as confirmações, com teto. late: índices que não confirmaram (ou que falharam). */
export async function waitArmed(
  waits: ReadonlyArray<Promise<unknown>>,
  capMs = LAUNCH_CAP_MS,
  abort?: () => boolean,
  tickMs = 25,
): Promise<{ late: number[]; aborted: boolean; waitedMs: number }> {
  const t0 = now();
  const done = new Array<boolean>(waits.length).fill(false);
  let left = waits.length;
  let wake: (() => void) | null = null;
  waits.forEach((w, i) => {
    w.then(() => {
      if (done[i]) return;
      done[i] = true;
      left--;
      if (left === 0 && wake) wake();
    }, () => { /* falhou: conta como não confirmada */ });
  });
  const until = t0 + Math.max(0, capMs);
  let aborted = false;
  while (left > 0) {
    if (abort?.()) { aborted = true; break; }
    const rest = until - now();
    if (rest <= 0) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { wake = null; resolve(); }, Math.min(tickMs, rest));
      wake = () => { clearTimeout(timer); wake = null; resolve(); };
    });
  }
  // as confirmações que já chegaram rodam antes de fechar a conta
  await Promise.resolve();
  const late: number[] = [];
  for (let i = 0; i < done.length; i++) if (!done[i]) late.push(i);
  return { late, aborted, waitedMs: now() - t0 };
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** O que a pista toca: se algo disto mudou, a pista não serve mais. */
export interface LaneSnapshot {
  audio: unknown;
  trimStart: number;
  duration: number;
  trackId: string;
}

/** A pista feita com `before` toca o mesmo que um clipe hoje em `now`? */
export function sameLane(before: LaneSnapshot | null | undefined, now: LaneSnapshot | null | undefined): boolean {
  if (!before || !now) return false;
  return before.audio === now.audio
    && before.trackId === now.trackId
    && Math.abs(before.trimStart - now.trimStart) < 1e-6
    && Math.abs(before.duration - now.duration) < 1e-6;
}

/**
 * Separa as pistas de um preparo em reaproveitáveis e derrubadas. Fica só a pista cujo clipe ainda
 * existe com o mesmo áudio, corte, duração e faixa, e que não quebrou (broken).
 */
export function splitReusable<P extends { clipId: string }>(
  pending: ReadonlyArray<P>,
  before: ReadonlyMap<string, LaneSnapshot>,
  current: ReadonlyMap<string, LaneSnapshot>,
  broken: (p: P) => boolean = () => false,
): { keep: P[]; drop: P[] } {
  const keep: P[] = [];
  const drop: P[] = [];
  const seen = new Set<string>();
  for (const p of pending) {
    // duas pistas do mesmo clipe: só a primeira serve
    if (!seen.has(p.clipId) && !broken(p) && sameLane(before.get(p.clipId), current.get(p.clipId))) {
      keep.push(p);
      seen.add(p.clipId);
    } else drop.push(p);
  }
  return { keep, drop };
}

/** Atraso (s) da entrada de um clipe depois da hora da largada (0: entra já). */
export function armDelayFor(clipStartTime: number, startOffset: number, alpha: number): number {
  return Math.max(0, clipStartTime - startOffset) * alpha;
}

/**
 * Busca com a música tocando: a largada espera só as pistas que soam no ponto novo, ou que entram
 * em até este tanto (s) depois dele (essas não teriam tempo de receber o áudio sozinhas).
 */
export const SEEK_HOLD_AHEAD_S = 0.1;

/**
 * A pista segura a largada da busca? Só a que toca no ponto novo (o ponto cai dentro do clipe) ou
 * entra em até SEEK_HOLD_AHEAD_S. As outras armam no mesmo lote, sem segurar: a que entra depois
 * recebe a hora na mesma largada e tem até a entrada dela para o áudio chegar (pré-aquece depois da
 * largada); a que já acabou nem pré-aquece. Antes a busca esperava todas as pistas da música, e com
 * BPM ou tom mudado ficava muda até a última (inclusive as que nem soavam ali) pré-aquecer.
 * offsetSamples/bufferLength: ponto da pista no áudio do clipe e o tamanho dele (quadros).
 */
export function holdsSeekLaunch(offsetSamples: number, bufferLength: number, armDelay: number): boolean {
  return offsetSamples < bufferLength && armDelay <= SEEK_HOLD_AHEAD_S;
}

/**
 * Busca com a música tocando: pista que entra até este tanto (s) depois do ponto novo segura a
 * largada só até o áudio da entrada dela estar na pista (o mesmo ARM_FAR_S do processador).
 */
export const SEEK_HOLD_ENTRY_S = 2;

/**
 * A pista entra logo depois do ponto novo (mais que SEEK_HOLD_AHEAD_S, até SEEK_HOLD_ENTRY_S)? Ela
 * vai com hold e prime: false: confirma assim que o áudio de onde ela começa a ler estiver nela, sem
 * pré-aquecer antes da largada (clipPlayerProcessor.js, entryDataOk). Com o áudio já na memória (o
 * caso comum tocando) confirma na chegada da ordem e não atrasa nada. Antes ela armava sem segurar:
 * se o disco ainda não tinha trazido o começo dela (busca logo depois do Play, disco lento ou USB,
 * rajada de cliques), a voz tocava zeros andando e o começo da entrada saía cortado.
 */
export function holdsSeekEntry(offsetSamples: number, bufferLength: number, armDelay: number): boolean {
  return offsetSamples < bufferLength && armDelay > SEEK_HOLD_AHEAD_S && armDelay <= SEEK_HOLD_ENTRY_S;
}

/**
 * Apaga `key` do mapa só se o valor guardado ainda é `value` (o desta largada). Um Play novo da
 * mesma música (Stop e Play seguidos, sem esperar a largada anterior) já pôs os nós dele nos mesmos
 * clipes: apagar pela chave deixava o fader, o mudo, o solo e o pan sem efeito na música no ar.
 */
export function dropIfOwned<K, V>(map: Map<K, V>, key: K, value: V | null | undefined): void {
  if (value != null && map.get(key) === value) map.delete(key);
}

/**
 * Hora (no relógio de performance.now) em que a amostra marcada para `ctxTime` no relógio do
 * contexto chega à caixa. Conta pelo relógio do contexto (`now` e `ctxNow` lidos juntos) mais a
 * latência informada pela placa (`latencyS`, baseLatency + outputLatency). O relógio da placa
 * (`stamp`, getOutputTimestamp) só substitui a conta quando concorda com ela em `toleranceMs`: na
 * Scarlett 18i20 ele marcava a saída ~1,5 s depois, com a latência informada em 67 ms.
 */
export function outputTimeOf(
  ctxTime: number,
  now: number,
  ctxNow: number,
  latencyS: number,
  stamp: { contextTime?: number; performanceTime?: number } | null | undefined,
  toleranceMs: number,
): number {
  const byContext = now + (ctxTime - ctxNow + Math.max(0, latencyS || 0)) * 1000;
  const c = stamp?.contextTime;
  const p = stamp?.performanceTime;
  if (typeof c === 'number' && typeof p === 'number' && Number.isFinite(c) && Number.isFinite(p) && p > 0) {
    const byDevice = p + (ctxTime - c) * 1000;
    if (Math.abs(byDevice - byContext) <= toleranceMs) return byDevice;
  }
  return byContext;
}

/** Relargadas da música muda (0 pistas no ar) aceitas por janela de tempo, antes de desistir. */
export const EMPTY_RELAUNCH_MAX = 2;
export const EMPTY_RELAUNCH_WINDOW_MS = 30_000;

/**
 * Rede da largada vazia: tocando com nenhuma pista no ar, a música larga de novo do ponto atual,
 * no máximo `max` vezes em `windowMs`. Passou disso (as pistas caem sempre: memória cheia, arquivo
 * quebrado), desiste: relargar a cada segundo só piorava a falta de memória e ocupava a tela o show
 * inteiro. `history`: horas das relargadas anteriores desta música (a lista devolvida substitui).
 */
export function emptyRelaunch(
  history: ReadonlyArray<number>,
  now: number,
  max = EMPTY_RELAUNCH_MAX,
  windowMs = EMPTY_RELAUNCH_WINDOW_MS,
): { relaunch: boolean; history: number[] } {
  const recent = history.filter((t) => now - t < windowMs);
  if (recent.length >= max) return { relaunch: false, history: recent };
  recent.push(now);
  return { relaunch: true, history: recent };
}
