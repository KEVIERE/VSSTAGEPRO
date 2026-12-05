// Cliente dos leitores de WAV em segundo plano.
import type { ClipAudio } from '@/lib/audioLibrary';

export interface WavRead extends ClipAudio {
  totalFrames: number;
}

type Reply = { id: number; ok: boolean; failed?: boolean; sampleRate?: number; sourceRate?: number; totalFrames?: number; channels?: Int16Array[]; channelCount?: number; peaks?: Uint8Array; frames?: number };

/** Cópia pronta do programa (readyStore): byte do quadro 0 de cada canal e quadros por canal. */
export interface RawLayout {
  offsets: number[];
  frames: number;
}

/**
 * Canais do bloco compartilhado do reprodutor (right null no mono) e o quadro onde o trecho entra;
 * com `ready`, o worker marca os pedaços que cobriu inteiros (ver SharedTarget em audioStreamer).
 */
export interface ShareTarget {
  left: Int16Array;
  right: Int16Array | null;
  at: number;
  ready?: Int32Array;
  slotShift?: number;
  total?: number;
  /** Chamado uma vez quando o worker não pode mais escrever por este pedido (fica na tela). */
  settled?: () => void;
}

/** Pedido além do básico: cópia pronta, escrita direta no bloco ou resultado em memória compartilhada. */
interface AskExtra {
  raw?: RawLayout;
  into?: ShareTarget;
  shared?: boolean;
}

// Memória compartilhada com os workers de leitura: some (null) se o navegador recusar mandar um
// SharedArrayBuffer para eles; aí a leitura volta a entregar o trecho para a tela copiar.
let sharedToWorkers: boolean | null = null;

const POOL_SIZE = Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
const IDLE_TERMINATE_MS = 30_000;
/** Menos que a espera do leitor antecipado (audioStreamer): a nova tentativa já vai para outro worker. */
const RANGE_TIMEOUT_MS = 6000;

let workers: Worker[] = [];
// Leituras de trechos da música no ar têm workers só delas: nunca esperam atrás de um arquivo
// inteiro sendo aberto (preparo em segundo plano, importação).
const rangeWorkers: Worker[] = [];

/**
 * Quantos workers de trecho: 2 até 6 núcleos lógicos (igual a antes), 4 com 8 ou mais. Sobram
 * sempre 4 núcleos para a tela, o som e o resto do sistema. Só a conversão (CPU) se divide entre
 * eles: a leitura do disco já vai em paralelo dentro de cada worker.
 */
export function rangePoolSize(cores: number | undefined): number {
  const n = Number.isFinite(cores) && (cores as number) > 0 ? Math.floor(cores as number) : 2;
  return Math.min(4, Math.max(2, n - 4));
}

// Resumo detalhado da onda (finePeaks): worker próprio, para não esperar na fila das leituras da tela
let peaksWorker: Worker | null = null;
let rangeTurn = 0;
let turn = 0;
let nextId = 0;
let idleTimer: number | null = null;
const pending = new Map<number, { resolve: (r: Reply) => void; worker: Worker }>();
const probes = new WeakMap<Blob, Map<number, Promise<Reply>>>();
// Pedidos sem resposta em cada worker de trecho (para mandar o próximo ao mais livre)
const rangeLoad = new Map<Worker, number>();
// Hora da última resposta de cada worker (um que respondeu há pouco não está travado)
const lastReply = new WeakMap<Worker, number>();
// Chave estável de cada arquivo: o worker guarda o cabeçalho por ela (o Blob chega copiado)
const blobKeys = new WeakMap<Blob, string>();
let nextBlobKey = 0;

function keyOf(blob: Blob): string {
  let k = blobKeys.get(blob);
  if (!k) blobKeys.set(blob, (k = `b${++nextBlobKey}`));
  return k;
}

function scheduleIdle() {
  if (idleTimer !== null) window.clearTimeout(idleTimer);
  idleTimer = null;
  if (pending.size > 0) return;
  idleTimer = window.setTimeout(() => {
    idleTimer = null;
    if (pending.size > 0) return;
    // os de trechos ficam: religar um worker no Play de uma música atrasaria a largada
    workers.forEach((w) => w.terminate());
    workers = [];
  }, IDLE_TERMINATE_MS);
}

function makeWorker(): Worker {
  const w = new Worker(new URL('@/workers/wavReader.worker.ts', import.meta.url), { type: 'module' });
  w.onmessage = (ev: MessageEvent<Reply>) => {
    lastReply.set(w, performance.now());
    const p = pending.get(ev.data.id);
    if (!p) return;
    pending.delete(ev.data.id);
    settled(w);
    p.resolve(ev.data);
    scheduleIdle();
  };
  w.onerror = () => retire(w);
  w.onmessageerror = () => retire(w);
  return w;
}

/**
 * Worker que deu erro ou parou de responder sai de uso e dá lugar a outro. Antes ele ficava na
 * lista: as leituras seguintes iam para ele e nunca voltavam, e o projeto inteiro tocava mudo até
 * fechar o programa.
 */
function retire(w: Worker) {
  try { w.terminate(); } catch { /* já parou */ }
  const r = rangeWorkers.indexOf(w);
  if (r >= 0) {
    rangeLoad.delete(w);
    // quem nunca respondeu pode nem conseguir abrir: o próximo pedido cria outro, sem repetir sem fim
    if (lastReply.has(w)) {
      const fresh = makeWorker();
      rangeWorkers[r] = fresh;
      rangeLoad.set(fresh, 0);
    } else rangeWorkers.splice(r, 1);
  }
  workers = workers.filter((x) => x !== w);
  if (peaksWorker === w) peaksWorker = null;
  for (const [id, p] of pending) {
    if (p.worker !== w) continue;
    pending.delete(id);
    p.resolve({ id, ok: false, failed: true });
  }
  scheduleIdle();
}

function settled(w: Worker) {
  const n = rangeLoad.get(w);
  if (n !== undefined) rangeLoad.set(w, Math.max(0, n - 1));
}

// O próximo trecho vai para o worker de trecho com menos pedidos esperando (empate: o próximo da
// vez). Assim cada faixa tem o seu trecho convertido logo, sem ficar atrás de outra num worker
// cheio enquanto outro está livre.
function rangeWorker(): Worker {
  const size = rangePoolSize(navigator.hardwareConcurrency);
  while (rangeWorkers.length < size) {
    const w = makeWorker();
    rangeWorkers.push(w);
    rangeLoad.set(w, 0);
  }
  const n = rangeWorkers.length;
  const startAt = rangeTurn++ % n;
  let best = rangeWorkers[startAt];
  for (let i = 1; i < n; i++) {
    const w = rangeWorkers[(startAt + i) % n];
    if ((rangeLoad.get(w) ?? 0) < (rangeLoad.get(best) ?? 0)) best = w;
  }
  rangeLoad.set(best, (rangeLoad.get(best) ?? 0) + 1);
  return best;
}

function ensureWorkers() {
  if (workers.length > 0) return;
  for (let i = 0; i < POOL_SIZE; i++) workers.push(makeWorker());
}

function ask(blob: Blob, targetRate: number, maxFrames: number, probeOnly: boolean, startFrame?: number, background = false, peaksPer?: number, extra?: AskExtra): Promise<Reply> {
  if (idleTimer !== null) { window.clearTimeout(idleTimer); idleTimer = null; }
  let worker: Worker;
  // trecho para desenhar (background) não ocupa os workers da música no ar
  if (peaksPer) worker = peaksWorker ??= makeWorker();
  else if (typeof startFrame === 'number' && !background) worker = rangeWorker();
  else {
    ensureWorkers();
    worker = workers[turn++ % workers.length];
  }
  const id = ++nextId;
  return new Promise((resolve) => {
    pending.set(id, { resolve, worker });
    // trecho da música: pedaço pequeno, que só demora tanto assim se o worker travou
    if (rangeLoad.has(worker)) {
      const asked = performance.now();
      const check = () => {
        if (!pending.has(id) || !rangeLoad.has(worker)) return;
        // respondeu outro pedido há pouco: está vivo, só com fila (Mac lento com a IA rodando)
        const quiet = performance.now() - Math.max(asked, lastReply.get(worker) ?? 0);
        if (quiet >= RANGE_TIMEOUT_MS) retire(worker);
        else setTimeout(check, RANGE_TIMEOUT_MS - quiet);
      };
      setTimeout(check, RANGE_TIMEOUT_MS);
    }
    try {
      worker.postMessage({ id, blob, targetRate, maxFrames, probeOnly, startFrame, peaksPer, key: keyOf(blob), ...extra });
    } catch (err) {
      // bloco compartilhado que o navegador não deixa passar para o worker: este caminho sai de uso
      pending.delete(id);
      settled(worker);
      if (extra?.into || extra?.shared) sharedToWorkers = false;
      else console.warn('[wavReader] pedido não enviado ao worker', err);
      resolve({ id, ok: false, failed: true });
    }
  });
}

/** Os workers de leitura podem escrever na memória compartilhada (e existem, fora dos testes). */
export function workersWriteShared(): boolean {
  if (sharedToWorkers === null) sharedToWorkers = typeof Worker !== 'undefined' && typeof SharedArrayBuffer !== 'undefined';
  return sharedToWorkers;
}

/** Existem workers de leitura (no Node dos testes, não). */
export function workersRead(): boolean {
  return typeof Worker !== 'undefined';
}

/**
 * Trecho de uma cópia pronta lido no worker de trechos: a fatia do arquivo (um pedido síncrono ao
 * navegador por canal) e o bloco temporário ficam fora da tela. null: falhou.
 */
export async function readRawRange(blob: Blob, raw: RawLayout, targetRate: number, startFrame: number, frames: number): Promise<Int16Array[] | null> {
  // nada pedido: nada lido (o worker nem é chamado)
  if (!(frames > 0)) return raw.offsets.slice(0, 2).map(() => new Int16Array(0));
  const r = await ask(blob, targetRate, frames, false, startFrame, false, undefined, { raw });
  return r.ok && r.channels?.length ? r.channels : null;
}

/**
 * Trecho escrito pelo worker direto no bloco compartilhado do reprodutor. Devolve os quadros
 * escritos; null: este caminho não serve agora (quem chamou lê pelo caminho normal).
 * `into.settled` é chamado quando o pedido ao worker termina de verdade (resposta, worker encerrado
 * ou pedido que nem saiu), mesmo que quem chamou já tenha desistido de esperar.
 */
export async function readRangeInto(blob: Blob, targetRate: number, startFrame: number, frames: number, into: ShareTarget, raw?: RawLayout): Promise<number | null> {
  // função não vai em mensagem (DataCloneError): o aviso fica aqui
  const { settled, ...target } = into;
  try {
    if (!workersWriteShared()) return null;
    if (!(frames > 0)) return 0;
    // a promessa do ask só resolve quando o pedido sai da lista: o worker respondeu (já escreveu),
    // foi encerrado (retire) ou a mensagem nem foi mandada
    const r = await ask(blob, targetRate, frames, false, startFrame, false, undefined, { raw, into: target });
    if (r.ok && typeof r.frames === 'number') return r.frames;
    if (!r.failed || !workersWriteShared()) return null;
    throw new Error('leitura do trecho falhou');
  } finally {
    settled?.();
  }
}

/**
 * O trecho inteiro em blocos compartilhados criados e preenchidos num worker geral (não ocupa os de
 * trecho da música no ar). null: não deu por este caminho.
 */
export async function readRangeShared(blob: Blob, targetRate: number, startFrame: number, frames: number, raw?: RawLayout): Promise<Int16Array[] | null> {
  if (!workersWriteShared() || !(frames > 0)) return null;
  const r = await ask(blob, targetRate, frames, false, startFrame, true, undefined, { raw, shared: true });
  return r.ok && r.channels?.length ? r.channels : null;
}

function probe(blob: Blob, targetRate: number): Promise<Reply> {
  let byRate = probes.get(blob);
  if (!byRate) probes.set(blob, (byRate = new Map()));
  let p = byRate.get(targetRate);
  if (!p) {
    p = ask(blob, targetRate, 0, true);
    byRate.set(targetRate, p);
    // erro de leitura não fica guardado: a próxima consulta tenta de novo
    const asked = p;
    void asked.then((r) => { if (r.failed && byRate.get(targetRate) === asked) byRate.delete(targetRate); });
  }
  return p;
}

/** Diz se o arquivo é um WAV que abre direto (convertendo a taxa, se precisar) para a saída de áudio. */
export function canReadWavDirect(blob: Blob, targetRate: number): Promise<boolean> {
  return probe(blob, targetRate).then((r) => r.ok);
}

/** WAV que abre direto, mas com taxa diferente da saída: vale guardar a versão convertida inteira. */
export function wavConvertsRate(blob: Blob, targetRate: number): Promise<boolean> {
  return probe(blob, targetRate).then((r) => r.ok && r.sourceRate !== targetRate);
}

/** Abre o WAV (inteiro ou só os primeiros quadros). Devolve null se ele não abre direto. */
export async function readWav(blob: Blob, targetRate: number, maxFrames = 0): Promise<WavRead | null> {
  if (!(await canReadWavDirect(blob, targetRate))) return null;
  const r = await ask(blob, targetRate, maxFrames, false);
  if (!r.ok || !r.channels?.length || !r.sampleRate) return null;
  return { channels: r.channels, sampleRate: r.sampleRate, length: r.channels[0].length, totalFrames: r.totalFrames ?? r.channels[0].length };
}

/** Quadros na taxa da saída e canais (até 2) do WAV, se ele abre direto (senão null). */
export async function wavLayoutAtRate(blob: Blob, targetRate: number): Promise<{ frames: number; channels: number } | null> {
  const r = await probe(blob, targetRate);
  return r.ok && r.totalFrames ? { frames: r.totalFrames, channels: r.channelCount ?? 2 } : null;
}

/** Lê só um trecho do WAV na taxa da saída (convertendo, se preciso), sem abrir o arquivo inteiro. */
export async function readWavRange(blob: Blob, targetRate: number, startFrame: number, frames: number): Promise<Int16Array[] | null> {
  const r = await ask(blob, targetRate, frames, false, startFrame);
  return r.ok && r.channels?.length ? r.channels : null;
}

/**
 * Resumo detalhado da onda de um WAV inteiro (um byte por `peaksPer` quadros, na taxa do arquivo),
 * montado no worker geral: a tela só recebe os bytes prontos.
 */
export async function readWavPeaks(blob: Blob, peaksPer: number, startFrame = 0, frames = 0): Promise<{ sampleRate: number; frames: number; data: Uint8Array } | null> {
  // a taxa pedida não importa aqui (o resumo sai na taxa do arquivo), só precisa ser válida
  const r = await ask(blob, 48000, frames, false, startFrame, true, peaksPer);
  return r.ok && r.peaks && r.sampleRate && r.totalFrames ? { sampleRate: r.sampleRate, frames: r.totalFrames, data: r.peaks } : null;
}

/**
 * Igual a readWavRange, mas nos workers gerais: para o que não é a música no ar (desenhar a onda).
 * As leituras de trecho da reprodução nunca esperam atrás destas.
 */
export async function readWavRangeBackground(blob: Blob, targetRate: number, startFrame: number, frames: number): Promise<Int16Array[] | null> {
  const r = await ask(blob, targetRate, frames, false, startFrame, true);
  return r.ok && r.channels?.length ? r.channels : null;
}
