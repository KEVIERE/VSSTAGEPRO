// Cópias prontas para tocar, guardadas no disco do app: começo de cada faixa, começo já
// ajustado em BPM/tom, a faixa inteira ajustada e, para arquivos que não abrem direto, o áudio inteiro já convertido.
const DIR_NAME = 'instant-start-v2';
const OLD_DIRS = ['instant-start-v1'];
const MAGIC = 0x56534831;
const HEADER_INTS = 6;
const SEEN_KEY = 'vs-ready-seen-v2';
// O que nenhum projeto aberto usa há esse tempo sai do disco; o resto fica, de todos os projetos.
const MAX_UNUSED_MS = 45 * 24 * 60 * 60 * 1000;
const MAX_QUOTA_SHARE = 0.7;

export interface ReadyEntry {
  sampleRate: number;
  channels: Int16Array[];
  fullFrames: number;
  validFrames: number;
}

let dirPromise: Promise<FileSystemDirectoryHandle | null> | null = null;
const known = new Set<string>();
const usedThisSession = new Set<string>();
// Quantas vezes cada cópia foi gravada ou apagada nesta sessão: quem guarda um leitor aberto
// (diskSource) compara este número para saber que o arquivo mudou e que precisa abrir de novo.
const generations = new Map<string, number>();

function changed(name: string) {
  generations.set(name, (generations.get(name) ?? 0) + 1);
}

function forget(name: string) {
  known.delete(name);
  changed(name);
}

/** Muda toda vez que a cópia `name` é gravada ou apagada nesta sessão. */
export function entryGeneration(name: string): number {
  return generations.get(name) ?? 0;
}

export function markUsed(name: string) {
  usedThisSession.add(name);
}

export function readyDir(): Promise<FileSystemDirectoryHandle | null> {
  if (!dirPromise) {
    dirPromise = (async () => {
      try {
        const root = await navigator.storage.getDirectory();
        for (const old of OLD_DIRS) await root.removeEntry(old, { recursive: true }).catch(() => { /* já não existe */ });
        return await root.getDirectoryHandle(DIR_NAME, { create: true });
      } catch {
        return null;
      }
    })();
  }
  return dirPromise;
}

export function hash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ c, 2246822519);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

// Áudio que o Controle de volume com limitador gravou (uma versão do original) tem o mesmo tamanho
// do original quando os dois são WAV de 24 bits, e um pedaço do pacote não tem data: sem marca, a
// versão e o original dividiriam as cópias prontas. A marca entra na identidade só de quem tem
// marca (o resto continua com as cópias de sempre). Quem não marcou a Blob (um pedaço religado
// depois de salvar) é achado pelo resolvedor, que olha o clipe.
const sourceTags = new WeakMap<Blob, string>();
let tagResolver: ((songId: string, clipId: string, source: Blob) => string | null) | null = null;

/** Marca a Blob de uma versão (a chave dela entra na identidade das cópias prontas). */
export function tagSource(source: Blob, tag: string): void {
  sourceTags.set(source, tag);
}

/** Resolvedor da marca para Blobs sem marca (o Controle de volume olha a versão do clipe). */
export function setSourceTagResolver(fn: ((songId: string, clipId: string, source: Blob) => string | null) | null): void {
  tagResolver = fn;
}

export function sourceIdentity(songId: string, clipId: string, source: Blob): string {
  const modified = source instanceof File ? source.lastModified : 0;
  const base = `${songId}|${clipId}|${source.size}|${modified}`;
  const tag = sourceTags.get(source) ?? tagResolver?.(songId, clipId, source) ?? null;
  return tag ? `${base}|cv:${tag}` : base;
}

export function fullCopyName(songId: string, clipId: string, source: Blob, sampleRate: number): string {
  return `f_${hash(`${sourceIdentity(songId, clipId, source)}|${sampleRate}`)}`;
}

/**
 * Marca do áudio ajustado no nome do arquivo guardado. Com o BPM original e o tom alterado a faixa
 * passou a sair na grade: o que foi guardado antes dessa correção deixa de valer. O resto continua.
 */
export function renderVersion(tempo: number, pitch: number): string {
  return Math.abs(tempo - 1) < 1e-4 && Math.abs(pitch - 1) >= 1e-3 ? '|grade2' : '';
}

/** Faixa inteira já ajustada em BPM/tom: feita uma vez e reaproveitada nas próximas aberturas. */
export function renderedName(songId: string, clipId: string, source: Blob, sampleRate: number, frames: number, tempo: number, pitch: number): string {
  return `r_${hash(`${sourceIdentity(songId, clipId, source)}|${sampleRate}|${frames}|${tempo.toFixed(6)}|${pitch.toFixed(6)}${renderVersion(tempo, pitch)}`)}`;
}

export async function entryExists(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  if (known.has(name)) return true;
  try {
    await dir.getFileHandle(name);
    known.add(name);
    return true;
  } catch {
    return false;
  }
}

export async function writeEntry(dir: FileSystemDirectoryHandle, name: string, sampleRate: number, channels: Int16Array[], fullFrames: number, validFrames: number) {
  const frames = channels[0].length;
  const header = new Int32Array([MAGIC, sampleRate, channels.length, frames, fullFrames, validFrames]);
  // O metadado era da cópia que vai ser trocada: sai antes (grave o novo depois desta gravação)
  await dir.removeEntry(metaName(name)).catch(() => { /* não havia */ });
  // O navegador só grava o arquivo de verdade no close(): uma gravação interrompida não deixa arquivo pela metade.
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(header);
    for (const ch of channels) await writable.write(ch);
    await writable.close();
    known.add(name);
    changed(name);
  } catch (err) {
    await writable.abort().catch(() => { /* ignore */ });
    await dir.removeEntry(name).catch(() => { /* ignore */ });
    forget(name);
    throw err;
  }
}

// ---------- metadado ao lado de uma cópia (ex.: o adiantamento medido de uma faixa ajustada r_) ----------

const META_SUFFIX = '.meta';
const META_MAX_KEYS = 64;
const META_MAX_BYTES = 16 * 1024;

/** Nome do arquivo de metadado de uma cópia. Ele segue a cópia: sai junto quando ela sai. */
export function metaName(name: string): string {
  return `${name}${META_SUFFIX}`;
}

function isMetaName(name: string): boolean {
  return name.endsWith(META_SUFFIX);
}

function cleanMeta(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let n = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (++n > META_MAX_KEYS) break;
    out[k] = v;
  }
  return out;
}

/** Valores guardados ao lado da cópia `name`, ou null se não há (ou se o arquivo não vale). */
export async function readEntryMeta(dir: FileSystemDirectoryHandle, name: string): Promise<Record<string, number> | null> {
  try {
    const file = await (await dir.getFileHandle(metaName(name))).getFile();
    if (file.size <= 0 || file.size > META_MAX_BYTES) return null;
    return cleanMeta(JSON.parse(await file.text()));
  } catch {
    return null;
  }
}

/**
 * Junta `values` (só números) ao metadado da cópia `name` e grava. Grave depois de writeEntry da
 * mesma cópia terminar: regravar a cópia apaga o metadado dela. Devolve false se não gravou.
 */
export async function writeEntryMeta(dir: FileSystemDirectoryHandle, name: string, values: Record<string, number>): Promise<boolean> {
  const old = (await readEntryMeta(dir, name)) ?? {};
  const add = cleanMeta(values);
  for (const k of Object.keys(add)) delete old[k];
  const next = { ...old, ...add };
  const keys = Object.keys(next);
  // passou do limite: ficam os mais novos (os de `values` entram por último)
  for (const k of keys.slice(0, Math.max(0, keys.length - META_MAX_KEYS))) delete next[k];
  const text = JSON.stringify(next);
  if (text.length > META_MAX_BYTES) return false;
  let writable: FileSystemWritableFileStream | null = null;
  try {
    writable = await (await dir.getFileHandle(metaName(name), { create: true })).createWritable();
    await writable.write(text);
    await writable.close();
    return true;
  } catch {
    await writable?.abort().catch(() => { /* ignore */ });
    return false;
  }
}

async function removeWithMeta(dir: FileSystemDirectoryHandle, name: string, metas: Set<string> | null): Promise<void> {
  await dir.removeEntry(name);
  forget(name);
  const meta = metaName(name);
  if (!metas || metas.has(meta)) {
    metas?.delete(meta);
    await dir.removeEntry(meta).catch(() => { /* não havia */ });
  }
}

export async function readEntry(dir: FileSystemDirectoryHandle, name: string): Promise<ReadyEntry | null> {
  try {
    const file = await (await dir.getFileHandle(name)).getFile();
    const buf = await file.arrayBuffer();
    if (buf.byteLength < HEADER_INTS * 4) return null;
    const [magic, sampleRate, count, frames, fullFrames, validFrames] = new Int32Array(buf, 0, HEADER_INTS);
    if (magic !== MAGIC || count < 1 || count > 2 || buf.byteLength !== HEADER_INTS * 4 + count * frames * 2) return null;
    const channels: Int16Array[] = [];
    for (let c = 0; c < count; c++) channels.push(new Int16Array(buf, HEADER_INTS * 4 + c * frames * 2, frames));
    known.add(name);
    return { sampleRate, channels, fullFrames, validFrames };
  } catch {
    return null;
  }
}

export interface ReadyRangeFile {
  sampleRate: number;
  channelCount: number;
  frames: number;
  fullFrames: number;
  read(start: number, count: number): Promise<Int16Array[]>;
  /** O arquivo aberto e o byte do quadro 0 de cada canal: um worker lê os trechos fora da tela. */
  file: Blob;
  offsets: number[];
}

/** Abre uma cópia pronta só pelo cabeçalho; os trechos são lidos do disco quando pedidos. */
export async function openEntryRange(dir: FileSystemDirectoryHandle, name: string): Promise<ReadyRangeFile | null> {
  try {
    const file = await (await dir.getFileHandle(name)).getFile();
    if (file.size < HEADER_INTS * 4) return null;
    const [magic, sampleRate, count, frames, fullFrames] = new Int32Array(await file.slice(0, HEADER_INTS * 4).arrayBuffer());
    if (magic !== MAGIC || count < 1 || count > 2 || file.size !== HEADER_INTS * 4 + count * frames * 2) return null;
    known.add(name);
    return {
      sampleRate,
      channelCount: count,
      frames,
      fullFrames,
      file,
      offsets: Array.from({ length: count }, (_, c) => HEADER_INTS * 4 + c * frames * 2),
      read(start: number, n: number) {
        const from = Math.max(0, Math.min(frames, start));
        const to = Math.max(from, Math.min(frames, from + n));
        // os canais ficam um depois do outro no arquivo: as duas leituras vão juntas ao disco
        return Promise.all(Array.from({ length: count }, async (_, c) => {
          const base = HEADER_INTS * 4 + c * frames * 2;
          return new Int16Array(await file.slice(base + from * 2, base + to * 2).arrayBuffer());
        }));
      },
    };
  } catch {
    return null;
  }
}

function loadSeen(): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/** Marca o que o projeto aberto usa e apaga só o que ficou muito tempo sem uso por nenhum projeto. */
export async function purgeStale(dir: FileSystemDirectoryHandle, projectNames: Set<string>) {
  const inUse = new Set([...projectNames, ...usedThisSession]);
  const names: string[] = [];
  // metadados seguem a cópia dona: não entram na conta de uso nem no teto
  const metas = new Set<string>();
  try {
    for await (const name of (dir as unknown as { keys: () => AsyncIterable<string> }).keys()) {
      if (isMetaName(name)) metas.add(name);
      else names.push(name);
    }
  } catch {
    return;
  }
  const now = Date.now();
  const seen = loadSeen();
  const next: Record<string, number> = {};
  for (const name of names) {
    const last = inUse.has(name) ? now : seen[name] ?? now;
    if (now - last > MAX_UNUSED_MS) {
      await removeWithMeta(dir, name, metas).catch(() => { /* ignore */ });
      continue;
    }
    next[name] = last;
  }
  await trimRenderedForSpace(dir, inUse, next, metas);
  await trimToCap(dir, inUse, next, metas);
  // metadado sem a cópia dona (gravação dela interrompida, ou dona apagada antes): sai
  for (const meta of metas) {
    if (Object.prototype.hasOwnProperty.call(next, meta.slice(0, -META_SUFFIX.length))) continue;
    await dir.removeEntry(meta).catch(() => { /* ignore */ });
  }
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(next));
  } catch { /* sem espaço: só deixa de limpar */ }
}

/** Teto das cópias prontas no disco (todos os projetos juntos): o que passar sai, das mais antigas. */
const MAX_TOTAL_BYTES = 8 * 1024 ** 3;
const CAP_MIN_IDLE_MS = 3 * 24 * 60 * 60 * 1000;

// Teto fixo: sem ele a pasta passava de 13 GB num Mac de 228 GB. Sai primeiro o que nenhum projeto
// aberto usa, do uso mais antigo para o mais novo, de qualquer tipo (o que sai é refeito se precisar).
async function trimToCap(dir: FileSystemDirectoryHandle, inUse: Set<string>, seen: Record<string, number>, metas: Set<string> | null = null) {
  const sizes: Array<{ name: string; size: number }> = [];
  let total = 0;
  for (const name of Object.keys(seen)) {
    try {
      const size = (await (await dir.getFileHandle(name)).getFile()).size;
      sizes.push({ name, size });
      total += size;
    } catch { /* já saiu */ }
  }
  if (total <= MAX_TOTAL_BYTES) return;
  // só o que ninguém usa há alguns dias (o projeto aberto pode ainda não ter marcado os dele)
  const old = Date.now() - CAP_MIN_IDLE_MS;
  const candidates = sizes.filter((x) => !inUse.has(x.name) && seen[x.name] < old).sort((a, b) => seen[a.name] - seen[b.name]);
  for (const { name, size } of candidates) {
    if (total <= MAX_TOTAL_BYTES) break;
    try {
      await removeWithMeta(dir, name, metas);
      delete seen[name];
      total -= size;
    } catch { /* ignore */ }
  }
}

// Com o disco apertado, as músicas ajustadas que o projeto aberto não usa saem primeiro, das mais antigas.
async function trimRenderedForSpace(dir: FileSystemDirectoryHandle, inUse: Set<string>, seen: Record<string, number>, metas: Set<string> | null = null) {
  const estimate = await navigator.storage.estimate().catch(() => null);
  if (!estimate?.quota || estimate.usage === undefined) return;
  let excess = estimate.usage - estimate.quota * MAX_QUOTA_SHARE;
  if (excess <= 0) return;
  const candidates = Object.keys(seen).filter((n) => n.startsWith('r_') && !inUse.has(n)).sort((a, b) => seen[a] - seen[b]);
  for (const name of candidates) {
    if (excess <= 0) break;
    try {
      const size = (await (await dir.getFileHandle(name)).getFile()).size;
      await removeWithMeta(dir, name, metas);
      delete seen[name];
      excess -= size;
    } catch { /* ignore */ }
  }
}
