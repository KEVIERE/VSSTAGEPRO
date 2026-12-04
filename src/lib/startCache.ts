// Começos prontos (passo 9 do plano da troca de música): o trecho de largada de cada clipe do
// setlist fica na memória, lido do disco com a tela livre. No Play, as pistas nascem já com o áudio
// do ponto de largada e confirmam em poucos milissegundos, sem esperar o disco no clique; o leitor
// antecipado continua dali. Como os programas de gravação que deixam o começo de cada take na RAM.
//
// A chave leva o clipe, a identidade do arquivo, a taxa da saída, o corte e o quadro de início:
// mudou qualquer um, o trecho guardado não serve mais e sai pelo mais antigo (LRU). Os trechos
// nunca são transferidos para a thread de áudio: com a memória compartilhada eles são copiados
// para o bloco da pista; sem ela vai uma cópia (fromStartCache, em audioStreamer.ts). Só o
// reprodutor por faixa (chave vs_track_player) lê o guardado: sem a chave o teto fica em zero.
import type { InitialWindow } from '@/lib/audioStreamer';

interface Entry {
  windows: InitialWindow[];
  bytes: number;
  songId: string;
  /**
   * Começo de um ponto que não é a entrada da música (busca, Play do meio): só serve se o Play
   * voltar ao mesmo quadro. Fica só no espaço livre e é o primeiro a sair pelo teto.
   */
  low: boolean;
}

// Map guarda a ordem de inserção: o primeiro é o mais antigo (cada uso reinsere no fim).
const entries = new Map<string, Entry>();
let totalBytes = 0;
let budgetBytes = 0;
let seconds = 1;
// Sobe sempre que uma entrada sai (teto, trecho estragado, limpeza): quem guarda "música completa"
// confere de novo.
let epoch = 0;
// Canais que moram aqui: o envio sem memória compartilhada transfere uma cópia deles, nunca o
// próprio guardado (transferido, ele ficaria vazio e ainda contando no teto).
const cachedArrays = new WeakSet<object>();

const sourceIds = new WeakMap<object, number>();
let nextSourceId = 1;

function sourceIdOf(source: unknown): number {
  if (!source || typeof source !== 'object') return 0;
  let id = sourceIds.get(source);
  if (!id) { id = nextSourceId++; sourceIds.set(source, id); }
  return id;
}

/**
 * Prioridade de cada música para o teto: menor é mais importante (a selecionada, a próxima, depois
 * a ordem do setlist). Música fora da lista: Infinity.
 */
export type StartRank = (songId: string) => number;

/** Prioridade pela posição numa lista (a do aquecimento): a primeira vale 0. */
export function rankByOrder(order: ReadonlyArray<string>): StartRank {
  const pos = new Map<string, number>();
  order.forEach((id, i) => { if (!pos.has(id)) pos.set(id, i); });
  return (songId) => pos.get(songId) ?? Number.POSITIVE_INFINITY;
}

/**
 * Quanto guardar: segundos por clipe e teto em bytes. 8 GB de RAM ou menos: 1 s e 256 MB; 16 GB
 * ou mais: 2 s e 768 MB (no setlist medido, cerca de 115 MB por segundo de janela). Sem saber a
 * RAM: o mesmo de 8 GB.
 */
export function startCachePlan(totalMemory: number | undefined): { seconds: number; bytes: number } {
  const gb = Number(totalMemory) / 1024 ** 3;
  if (!Number.isFinite(gb) || gb <= 8.5) return { seconds: 1, bytes: 256 * 1024 * 1024 };
  if (gb >= 15.5) return { seconds: 2, bytes: 768 * 1024 * 1024 };
  return { seconds: 1.5, bytes: 512 * 1024 * 1024 };
}

/** Teto e segundos por clipe. bytes 0: solta tudo o que está guardado e não guarda mais nada. */
export function configureStartCache(plan: { seconds: number; bytes: number }) {
  seconds = Math.max(0.25, plan.seconds);
  budgetBytes = Math.max(0, plan.bytes);
  trim(null);
}

/** Segundos de começo guardados por clipe. */
export function startCacheSeconds(): number {
  return seconds;
}

export function startKey(clipId: string, source: unknown, rate: number, trimStart: number, from: number): string {
  return `${clipId}|${sourceIdOf(source)}|${rate}|${Math.round((trimStart || 0) * 1e6)}|${from | 0}`;
}

/** Algum canal foi transferido (ficou vazio): a entrada não serve mais. */
function spoiled(e: Entry): boolean {
  for (const w of e.windows) for (const c of w.channels) if (c.length === 0) return true;
  return false;
}

function drop(key: string, e: Entry) {
  if (entries.get(key) !== e) return;
  entries.delete(key);
  totalBytes -= e.bytes;
  epoch++;
}

/** O começo guardado (e passa a ser o mais recente da fila). Só o Play usa: a conferência é hasStart. */
export function getStart(key: string): InitialWindow[] | null {
  const e = entries.get(key);
  if (!e) return null;
  if (spoiled(e)) { drop(key, e); return null; }
  // usado agora: vai para o fim da fila (o último a sair)
  entries.delete(key);
  entries.set(key, e);
  return e.windows;
}

/**
 * Já guardado? Sem mexer na fila: conferir o setlist inteiro com getStart punha a selecionada e a
 * próxima (as primeiras conferidas) no começo da fila, e eram elas as primeiras a sair pelo teto.
 */
export function hasStart(key: string): boolean {
  const e = entries.get(key);
  if (!e) return false;
  if (spoiled(e)) { drop(key, e); return false; }
  return true;
}

/** O canal é de um começo guardado aqui (quem transfere para a thread de áudio manda uma cópia). */
export function fromStartCache(arr: object): boolean {
  return cachedArrays.has(arr);
}

/** Sobe quando alguma entrada sai: o que estava completo precisa ser conferido de novo. */
export function startCacheEpoch(): number {
  return epoch;
}

function bytesOf(windows: InitialWindow[]): number {
  let b = 0;
  for (const w of windows) for (const c of w.channels) b += c.byteLength;
  return b;
}

/**
 * Solta até caber. Sem prioridade: os mais antigos, menos os da música `keep` (a que está sendo
 * guardada). Com prioridade: só música menos importante que `keep`, a menos importante primeiro
 * (e, entre iguais, a mais antiga). Música de prioridade igual ou maior nunca sai por causa de
 * uma menos importante: com o teto cheio, quem fica sem guardar é a de baixo da lista. Começo de
 * busca (low) vale menos que qualquer música e, sendo guardado (`keepLow`), não solta nada.
 */
function trim(keep: string | null, rank?: StartRank, keepLow = false) {
  if (totalBytes <= budgetBytes) return;
  if (keep === null || !rank) {
    for (const [k, e] of entries) {
      if (totalBytes <= budgetBytes) break;
      if (keep !== null && e.songId === keep) continue;
      drop(k, e);
    }
    return;
  }
  const mine = keepLow ? Number.POSITIVE_INFINITY : rank(keep);
  const out: Array<{ k: string; e: Entry; r: number; i: number }> = [];
  let i = 0;
  for (const [k, e] of entries) {
    const r = e.low ? Number.POSITIVE_INFINITY : e.songId === keep ? mine : rank(e.songId);
    if (r > mine) out.push({ k, e, r, i });
    i++;
  }
  out.sort((a, b) => b.r - a.r || a.i - b.i);
  // a música que começou a sair sai inteira: começo pela metade não serve ao Play (coldSourcesNow
  // pede o de todas as faixas) e só ocupava o teto. Os começos de busca dela não puxam os da entrada.
  let leaving: Entry | null = null;
  for (const x of out) {
    const same = leaving !== null && x.e.songId === leaving.songId && x.e.low === leaving.low;
    if (totalBytes <= budgetBytes && !same) continue;
    leaving = x.e;
    drop(x.k, x.e);
  }
}

/**
 * Guarda o começo de um clipe. false: não coube (o teto já está cheio da própria música, ou de
 * músicas de prioridade igual ou maior quando `rank` é dado). `low`: começo de busca, só no
 * espaço livre (ver Entry.low).
 */
export function putStart(key: string, songId: string, windows: InitialWindow[], rank?: StartRank, low = false): boolean {
  if (budgetBytes <= 0 || windows.length === 0) return false;
  const bytes = bytesOf(windows);
  const old = entries.get(key);
  if (old) drop(key, old);
  const e: Entry = { windows, bytes, songId, low };
  entries.set(key, e);
  totalBytes += bytes;
  trim(songId, rank, low);
  if (totalBytes > budgetBytes) {
    drop(key, e);
    return false;
  }
  for (const w of windows) for (const c of w.channels) cachedArrays.add(c);
  return true;
}

/**
 * Os primeiros `frames` quadros dos trechos lidos a partir de windows[0].start, numa cópia só deles
 * (trechos encostados são emendados). null: nada para guardar (trecho vazio ou já transferido).
 */
export function startSlice(windows: ReadonlyArray<InitialWindow>, frames: number): InitialWindow[] | null {
  const first = windows[0];
  const c0 = first?.channels[0];
  if (!first || !c0 || c0.length === 0 || frames <= 0) return null;
  const nCh = first.channels.length;
  const parts: InitialWindow[] = [];
  let at = first.start;
  let got = 0;
  for (const w of [...windows].sort((a, b) => a.start - b.start)) {
    if (got >= frames) break;
    const len = w.channels[0]?.length ?? 0;
    if (w.channels.length !== nCh || len === 0 || w.channels.some((c) => c.length !== len)) break;
    if (w.start + len <= at) continue;
    if (w.start > at) break;
    const skip = at - w.start;
    const n = Math.min(len - skip, frames - got);
    if (n <= 0) break;
    parts.push({ start: at, channels: w.channels.map((c) => c.subarray(skip, skip + n)) });
    at += n;
    got += n;
  }
  if (got === 0) return null;
  const channels = Array.from({ length: nCh }, (_, c) => {
    const out = new Int16Array(got);
    let o = 0;
    for (const p of parts) { out.set(p.channels[c], o); o += p.channels[c].length; }
    return out;
  });
  return [{ start: first.start, channels }];
}

export function startCacheStats(): { clips: number; bytes: number; budget: number; seconds: number } {
  return { clips: entries.size, bytes: totalBytes, budget: budgetBytes, seconds };
}

/** Solta tudo (projeto trocado; e para os testes). */
export function clearStartCache() {
  if (entries.size > 0) epoch++;
  entries.clear();
  totalBytes = 0;
}
