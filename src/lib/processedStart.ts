// Começos já processados (BPM ou tom mudado) das músicas do setlist, na memória: o equivalente do
// startCache para o áudio que passa pelo SoundTouch. Feitos em segundo plano num worker
// (stretchHead.ts), um clipe por vez, e guardados em memória compartilhada: na largada a pista
// recebe o começo do ponto dela já processado e o estado do SoundTouch, toca sem pré-aquecer e segue
// ao vivo sem salto (clipPlayerProcessor.js, Voice.attachHead e restoreHead).
//
// Teto pela memória da máquina, com a mesma prioridade do startCache (a selecionada, a próxima,
// depois a ordem do setlist): música de prioridade igual ou maior nunca sai por causa de uma menos
// importante, e a que começa a sair sai inteira. A chave leva o clipe, o arquivo, a taxa, o corte,
// o ponto, o BPM, o tom e o tamanho do clipe: mudou qualquer um, o começo guardado não é usado.
import { shareStretchHead, stretchHeadBuffers, stretchHeadBytes, type HeadInput, type StretchHead } from './stretchHead.ts';

/** Prioridade de cada música (menor é mais importante); a mesma do startCache (rankByOrder). */
export type HeadRank = (songId: string) => number;

interface Entry {
  head: StretchHead;
  bytes: number;
  songId: string;
  /** BPM, tom e ponto de entrada da música quando o começo foi feito: mudou, os dela saem. */
  variant: string;
}

const entries = new Map<string, Entry>();
let totalBytes = 0;
let budgetBytes = 0;
let seconds = 0.25;
let epoch = 0;

/**
 * Quanto guardar: segundos de saída pronta por clipe e teto em bytes. O começo só precisa cobrir a
 * largada (a voz segue ao vivo do estado guardado, sem precisar de tempo para trocar): 0,25 s tira o
 * SoundTouch do instante mais pesado da troca. Cada clipe ocupa cerca de 200 KB (96 KB de saída em
 * 32 bits mais o estado), uns 17 MB numa música de 87 faixas. 8 GB de RAM ou menos: 64 MB; até
 * 16 GB: 128 MB; 16 GB ou mais: 0,5 s e 256 MB. Sem saber a RAM: o mesmo de 8 GB.
 */
export function processedStartPlan(totalMemory: number | undefined): { seconds: number; bytes: number } {
  const gb = Number(totalMemory) / 1024 ** 3;
  if (!Number.isFinite(gb) || gb <= 8.5) return { seconds: 0.25, bytes: 64 * 1024 * 1024 };
  if (gb >= 15.5) return { seconds: 0.5, bytes: 256 * 1024 * 1024 };
  return { seconds: 0.25, bytes: 128 * 1024 * 1024 };
}

/** Teto e segundos por clipe. bytes 0: solta tudo e não guarda mais nada. */
export function configureProcessedStart(plan: { seconds: number; bytes: number }) {
  seconds = Math.min(2, Math.max(0.05, plan.seconds));
  budgetBytes = Math.max(0, plan.bytes);
  trim(null);
}

export function processedStartSeconds(): number {
  return seconds;
}

/** Chave do começo processado: a do startCache (clipe, arquivo, taxa, corte, ponto) mais o resto. */
export function processedKey(startKey: string, tempo: number, pitch: number, process: boolean, total: number): string {
  return `${startKey}|${tempo}|${pitch}|${process ? 1 : 0}|${total | 0}`;
}

function drop(key: string, e: Entry) {
  if (entries.get(key) !== e) return;
  entries.delete(key);
  totalBytes -= e.bytes;
  epoch++;
}

/** O começo guardado (e passa a ser o mais recente da fila). Só a largada usa. */
export function getProcessedStart(key: string): StretchHead | null {
  const e = entries.get(key);
  if (!e) return null;
  entries.delete(key);
  entries.set(key, e);
  return e.head;
}

/** Já guardado? Sem mexer na fila (a conferência do setlist inteiro não reordena nada). */
export function hasProcessedStart(key: string): boolean {
  return entries.has(key);
}

/** Sobe quando algum começo sai: quem guardava "música completa" confere de novo. */
export function processedStartEpoch(): number {
  return epoch;
}

/** Solta até caber, como o startCache (trim): só música menos importante que `keep`. */
function trim(keep: string | null, rank?: HeadRank) {
  if (totalBytes <= budgetBytes) return;
  if (keep === null || !rank) {
    for (const [k, e] of entries) {
      if (totalBytes <= budgetBytes) break;
      if (keep !== null && e.songId === keep) continue;
      drop(k, e);
    }
    return;
  }
  const mine = rank(keep);
  const out: Array<{ k: string; e: Entry; r: number; i: number }> = [];
  let i = 0;
  for (const [k, e] of entries) {
    const r = e.songId === keep ? mine : rank(e.songId);
    if (r > mine) out.push({ k, e, r, i });
    i++;
  }
  out.sort((a, b) => b.r - a.r || a.i - b.i);
  // a música que começou a sair sai inteira: começo pela metade não larga mais rápido
  let leaving: string | null = null;
  for (const x of out) {
    if (totalBytes <= budgetBytes && x.e.songId !== leaving) continue;
    leaving = x.e.songId;
    drop(x.k, x.e);
  }
}

/** Solta os começos de uma música (BPM e tom de volta ao original, música fora do projeto). */
export function dropProcessedSong(songId: string, keepVariant?: string) {
  for (const [k, e] of entries) if (e.songId === songId && e.variant !== keepVariant) drop(k, e);
}

/**
 * Guarda o começo de um clipe. Os da mesma música feitos com outro BPM, tom ou entrada saem antes
 * (não servem mais e ocupavam o teto com a prioridade dela). false: não coube (teto cheio de
 * músicas de prioridade igual ou maior).
 */
export function putProcessedStart(key: string, songId: string, variant: string, head: StretchHead, rank?: HeadRank): boolean {
  if (budgetBytes <= 0) return false;
  dropProcessedSong(songId, variant);
  const old = entries.get(key);
  if (old) drop(key, old);
  const e: Entry = { head, bytes: stretchHeadBytes(head), songId, variant };
  entries.set(key, e);
  totalBytes += e.bytes;
  trim(songId, rank);
  if (totalBytes > budgetBytes) {
    drop(key, e);
    return false;
  }
  return true;
}

export function processedStartStats(): { clips: number; bytes: number; budget: number; seconds: number } {
  return { clips: entries.size, bytes: totalBytes, budget: budgetBytes, seconds };
}

/** Solta tudo (projeto trocado; e para os testes). */
export function clearProcessedStart() {
  if (entries.size > 0) epoch++;
  entries.clear();
  totalBytes = 0;
}

// ---------- o worker que faz os começos ----------

type Renderer = (input: HeadInput) => Promise<StretchHead | null>;
let injected: Renderer | null = null;
let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
const jobs = new Map<string, (head: StretchHead | null) => void>();
let jobId = 0;
const WORKER_IDLE_MS = 30_000;

/** Para os testes: faz o começo sem worker (null volta ao worker). */
export function setProcessedStartRenderer(fn: Renderer | null) {
  injected = fn;
}

function finish(id: string, head: StretchHead | null) {
  jobs.get(id)?.(head);
  jobs.delete(id);
  if (jobs.size > 0 || !worker) return;
  const w = worker;
  if (idleTimer !== null) clearTimeout(idleTimer);
  // parado: o worker sai da memória
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (jobs.size > 0 || worker !== w) return;
    w.terminate();
    worker = null;
  }, WORKER_IDLE_MS);
}

function ensureWorker(): Worker {
  if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
  if (worker) return worker;
  const w = new Worker(new URL('@/workers/timeStretch.worker.ts', import.meta.url), { type: 'module' });
  w.onmessage = (ev: MessageEvent<{ id: string; ok: boolean; head?: StretchHead }>) => {
    finish(ev.data.id, ev.data.ok && ev.data.head ? ev.data.head : null);
  };
  w.onerror = () => {
    // worker quebrado: os pedidos abertos voltam sem começo (a pista larga ao vivo, como antes)
    if (worker === w) worker = null;
    w.terminate();
    for (const id of Array.from(jobs.keys())) finish(id, null);
  };
  worker = w;
  return w;
}

/**
 * Faz o começo processado de um clipe fora da tela e devolve em memória compartilhada. null: não
 * deu (trecho curto, worker com erro); a pista larga ao vivo.
 */
export async function renderProcessedStart(input: HeadInput): Promise<StretchHead | null> {
  let head: StretchHead | null;
  if (injected) head = await injected(input);
  else {
    const w = ensureWorker();
    const id = `head_${++jobId}`;
    head = await new Promise<StretchHead | null>((resolve) => {
      jobs.set(id, resolve);
      try {
        // o trecho lido vai copiado: o leitor pode guardar o dele
        w.postMessage({ id, kind: 'head', input });
      } catch {
        finish(id, null);
      }
    });
  }
  return head ? shareStretchHead(head) : null;
}

/** Os blocos de um começo (o worker transfere, sem cópia). */
export { stretchHeadBuffers };
