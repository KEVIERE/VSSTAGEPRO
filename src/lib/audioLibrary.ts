import { decodeBlob, deviceSampleRate } from '@/lib/audioDecoder';
import { fullCopyName, openEntryRange, readEntry, readyDir, writeEntry } from '@/lib/readyStore';
import { readWav, wavConvertsRate } from '@/lib/wavReader';
import { useStore } from '@/store';

// Guarda só a referência ao arquivo de cada clipe (leve, fica no disco) e
// decodifica o áudio apenas das músicas em uso; o resto é liberado da memória.
// O áudio aberto fica em 16 bits (metade do espaço do formato nativo do navegador).

export interface ClipAudio {
  channels: Int16Array[];
  sampleRate: number;
  length: number;
}

export type LoadFailure = 'missing' | 'format' | 'memory';

interface ClipEntry {
  songId: string;
  source: Blob | null;
  buffer: ClipAudio | null;
  failure: LoadFailure | null;
  /** Quando o áudio entrou sem o clipe estar na timeline ainda (null depois que ele aparece lá). */
  pendingSince: number | null;
}

export function toClipAudio(buffer: AudioBuffer): ClipAudio {
  const channels: Int16Array[] = [];
  for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) channels.push(floatToChannel(buffer.getChannelData(c)));
  return { channels, sampleRate: buffer.sampleRate, length: buffer.length };
}

export function floatToChannel(src: Float32Array): Int16Array {
  const out = new Int16Array(src.length);
  convertRange(src, out, 0, src.length);
  return out;
}

function convertRange(src: Float32Array, out: Int16Array, from: number, to: number) {
  for (let i = from; i < to; i++) {
    const v = src[i];
    out[i] = v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32767);
  }
}

const CONVERT_SLICE = 1 << 18;

/** Igual a toClipAudio, mas em fatias: a tela e o som não engasgam com faixas longas. */
export async function toClipAudioAsync(buffer: AudioBuffer): Promise<ClipAudio> {
  const channels: Int16Array[] = [];
  for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) {
    const src = buffer.getChannelData(c);
    const out = new Int16Array(src.length);
    for (let i = 0; i < src.length; i += CONVERT_SLICE) {
      convertRange(src, out, i, Math.min(src.length, i + CONVERT_SLICE));
      await new Promise((r) => setTimeout(r, 0));
    }
    channels.push(out);
  }
  return { channels, sampleRate: buffer.sampleRate, length: buffer.length };
}

export function channelToFloat(src: Int16Array): Float32Array {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i] / 32767;
  return out;
}

/** Cria uma cópia temporária no formato nativo, para exportar ou medir o BPM. */
export function clipAudioToBuffer(audio: ClipAudio): AudioBuffer {
  const buffer = new AudioBuffer({ length: audio.length, numberOfChannels: audio.channels.length, sampleRate: audio.sampleRate });
  audio.channels.forEach((ch, c) => buffer.copyToChannel(channelToFloat(ch), c));
  return buffer;
}

const TO_FLOAT_SLICE = 1 << 16;

/**
 * Igual a clipAudioToBuffer (mesma conta, mesmo resultado), mas em pedaços e direto no buffer,
 * sem a cópia do meio. `step` cede a vez à tela e lança AbortError quando é para parar (ver
 * workSlicer.ts). Na exportação e nas análises de fundo, converter um clipe inteiro de uma vez
 * segurava a tela de 0,1 a 1,7 s. Sem import do workSlicer: este arquivo é testado no node.
 */
export async function clipAudioToBufferSliced(audio: ClipAudio, step: () => Promise<void>): Promise<AudioBuffer> {
  const buffer = new AudioBuffer({ length: audio.length, numberOfChannels: audio.channels.length, sampleRate: audio.sampleRate });
  for (let c = 0; c < audio.channels.length; c++) {
    const src = audio.channels[c];
    const dst = buffer.getChannelData(c);
    const n = Math.min(src.length, dst.length);
    for (let a = 0; a < n; a += TO_FLOAT_SLICE) {
      const b = Math.min(n, a + TO_FLOAT_SLICE);
      for (let i = a; i < b; i++) dst[i] = src[i] / 32767;
      await step();
    }
  }
  return buffer;
}

const entries = new Map<string, ClipEntry>();
const songLoads = new Map<string, Promise<void>>();
const loading = new Set<string>();
let retained = new Set<string>();
const lastUsed = new Map<string, number>();

// ---------- quem desenha o áudio aberto ----------
const bufferListeners = new Set<() => void>();
let bufferNotice = false;

/**
 * Avisa quem desenha a onda (ClipWaveform) que o áudio aberto de algum clipe entrou ou saiu da
 * memória. Um aviso só por microtask: soltar uma música inteira (dezenas de clipes) avisa uma vez.
 * Sem o aviso, a timeline escondida pelo Modo Show (que não redesenha) segurava o áudio das
 * músicas que já tinham sido soltas, e a memória não voltava.
 */
function buffersChanged() {
  if (bufferNotice || bufferListeners.size === 0) return;
  bufferNotice = true;
  queueMicrotask(() => {
    bufferNotice = false;
    for (const fn of [...bufferListeners]) {
      try { fn(); } catch (err) { console.warn('[audioLibrary] aviso do áudio aberto', err); }
    }
  });
}

/** Avisa quando o áudio aberto de algum clipe muda (abriu, foi solto ou esquecido). Devolve a função que desliga. */
export function subscribeClipBuffers(fn: () => void): () => void {
  bufferListeners.add(fn);
  return () => { bufferListeners.delete(fn); };
}

const DECODE_CONCURRENCY = 3;

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
/** Tetos de hoje dos sons dos pads e do estoque de click remontado (continuam valendo sem a RAM). */
const PADS_MAX_BYTES = 200 * MIB;
const CLICK_MAX_BYTES = 320 * MIB;
/** De 16 GB para cima: 3 GB de músicas mais os tetos dos pads e do click (as partes cheias). */
const TOP_TOTAL_BYTES = 3 * GIB + PADS_MAX_BYTES + CLICK_MAX_BYTES;

export interface AudioMemoryBudget {
  /** Tudo o que o programa guarda de áudio aberto (músicas, pads e click), em bytes. */
  total: number;
  /** Músicas já abertas fora da protegida (no ar, selecionada, próxima e abrindo). */
  songs: number;
  /** Sons decodificados dos pads fora do banco aberto e dos que estão tocando. */
  pads: number;
  /** Estoque do click remontado (para o motor usar; hoje ele ainda tem o teto fixo dele). */
  click: number;
  /** true quando a conta saiu da RAM real do computador. */
  fromRam: boolean;
}

/**
 * Orçamento do áudio aberto. Com a RAM real do computador (`vsDesktop.totalMemory`, em bytes):
 * até 8 GB, 15% da RAM (no mínimo 0,6 GB); de 16 GB para cima, 3 GB só para as músicas, mais os
 * 200 MB dos pads e os 320 MB do click (nunca menos que os 2,8 GB de músicas de hoje); entre os
 * dois, na proporção. Músicas, pads e click dividem essa conta. Sem a RAM (programa antigo ou navegador) fica a conta
 * de antes: `deviceMemory` (o Chromium para em 8) e os tetos fixos dos pads e do click.
 * Valores de partida, a calibrar com a medição.
 */
export function memoryBudgetFor(env: { totalMemory?: number; deviceMemory?: number; desktop: boolean }): AudioMemoryBudget {
  const ram = Number(env.totalMemory);
  if (!Number.isFinite(ram) || ram <= 0) {
    const gb = env.deviceMemory ?? 8;
    const songs = Math.max(0.6, Math.min(3, gb * (env.desktop ? 0.35 : 0.2))) * GIB;
    return { total: songs + PADS_MAX_BYTES + CLICK_MAX_BYTES, songs, pads: PADS_MAX_BYTES, click: CLICK_MAX_BYTES, fromRam: false };
  }
  const low = 8 * GIB;
  const high = 16 * GIB;
  let total: number;
  if (ram <= low) total = Math.max(0.6 * GIB, ram * 0.15);
  else if (ram >= high) total = TOP_TOTAL_BYTES;
  else total = 0.15 * low + ((ram - low) / (high - low)) * (TOP_TOTAL_BYTES - 0.15 * low);
  const pads = Math.min(PADS_MAX_BYTES, total / 8);
  const click = Math.min(CLICK_MAX_BYTES, total / 6);
  return { total, songs: total - pads - click, pads, click, fromRam: true };
}

let budgetMemo: AudioMemoryBudget | null = null;

/** Orçamento do áudio aberto desta máquina (calculado uma vez). */
export function audioMemoryBudget(): AudioMemoryBudget {
  if (!budgetMemo) {
    const desktop = typeof window !== 'undefined'
      ? (window as unknown as { vsDesktop?: { totalMemory?: number } }).vsDesktop
      : undefined;
    budgetMemo = memoryBudgetFor({
      totalMemory: desktop?.totalMemory,
      deviceMemory: typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined,
      desktop: !!desktop,
    });
  }
  return budgetMemo;
}

function isProtected(songId: string) {
  return retained.has(songId) || loading.has(songId);
}

function freeUnprotected() {
  let freed = false;
  for (const e of entries.values()) {
    if (e.buffer && !isProtected(e.songId)) {
      e.buffer = null;
      freed = true;
    }
  }
  if (freed) buffersChanged();
}

function audioBytes(a: ClipAudio): number {
  return a.channels.reduce((n, ch) => n + ch.byteLength, 0);
}

// Solta primeiro as músicas usadas há mais tempo, só quando passa do limite.
function trimToBudget() {
  const bySong = new Map<string, number>();
  let total = 0;
  for (const e of entries.values()) {
    if (!e.buffer) continue;
    const b = audioBytes(e.buffer);
    total += b;
    bySong.set(e.songId, (bySong.get(e.songId) ?? 0) + b);
  }
  const budget = audioMemoryBudget().songs;
  if (total <= budget) return;
  const victims = Array.from(bySong.keys())
    .filter((id) => !isProtected(id))
    .sort((a, b) => (lastUsed.get(a) ?? 0) - (lastUsed.get(b) ?? 0));
  let freed = false;
  for (const id of victims) {
    if (total <= budget) break;
    for (const e of entries.values()) {
      if (e.songId === id && e.buffer) {
        e.buffer = null;
        freed = true;
      }
    }
    total -= bySong.get(id) ?? 0;
  }
  if (freed) buffersChanged();
}

function entryFor(clipId: string, songId: string): ClipEntry {
  let e = entries.get(clipId);
  if (!e) {
    e = { songId, source: null, buffer: null, failure: null, pendingSince: Date.now() };
    entries.set(clipId, e);
  }
  e.songId = songId;
  return e;
}

export function registerClipSource(clipId: string, songId: string, source: Blob) {
  const e = entryFor(clipId, songId);
  e.source = source;
  e.failure = null;
}

export function putClipAudio(clipId: string, songId: string, audio: ClipAudio) {
  const e = entryFor(clipId, songId);
  if (e.buffer === audio) return;
  e.buffer = audio;
  buffersChanged();
}

/** Solta do RAM só o buffer decodificado; mantém a referência ao arquivo para reabrir depois. */
export function releaseClipAudio(clipId: string) {
  const entry = entries.get(clipId);
  if (entry?.source && entry.buffer && !retained.has(entry.songId) && !loading.has(entry.songId)) {
    entry.buffer = null;
    buffersChanged();
  }
}

/** Solta a cópia decodificada mesmo com a música aberta: o clipe saiu de uso e o arquivo continua. */
export function dropClipBuffer(clipId: string) {
  const entry = entries.get(clipId);
  if (entry?.source && entry.buffer) {
    entry.buffer = null;
    buffersChanged();
  }
}

/** Esquece o áudio de um clipe (memória e arquivo). Só para áudio que o programa sabe montar de novo. */
export function forgetClipAudio(clipId: string) {
  const had = !!entries.get(clipId)?.buffer;
  entries.delete(clipId);
  if (had) buffersChanged();
}

export function getClipSource(clipId: string): Blob | null {
  return entries.get(clipId)?.source ?? null;
}

export function getClipAudio(clipId: string): ClipAudio | null {
  return entries.get(clipId)?.buffer ?? null;
}

export function clipPlayLength(clip: { duration: number; trimStart?: number; trimEnd?: number }): number {
  return Math.max(0.05, clip.duration - (clip.trimStart ?? 0) - (clip.trimEnd ?? 0));
}

// O corte no início ou no fim nunca apaga o arquivo: delimita o trecho do áudio lido.
export function getClipPlayAudio(clip: { id: string; duration: number; trimStart?: number; trimEnd?: number }): ClipAudio | null {
  const audio = getClipAudio(clip.id);
  if (!audio || !audio.channels?.length || audio.length <= 0) return null;
  const startSec = Math.max(0, clip.trimStart ?? 0);
  const endSec = Math.max(0, clip.trimEnd ?? 0);
  if (startSec <= 0 && endSec <= 0) return audio;

  const startSample = Math.min(Math.max(0, audio.length - 1), Math.floor(startSec * audio.sampleRate));
  const maxAvailSec = Math.max(0.05, (audio.length / audio.sampleRate) - startSec - endSec);
  const playLength = Math.min(clipPlayLength(clip), maxAvailSec);
  const playSamples = Math.max(1, Math.min(audio.length - startSample, Math.round(playLength * audio.sampleRate)));
  const endSample = Math.min(audio.length, startSample + playSamples);
  if (startSample <= 0 && endSample >= audio.length) return audio;

  const finalLen = Math.max(1, endSample - startSample);
  return {
    sampleRate: audio.sampleRate,
    length: finalLen,
    channels: audio.channels.map((ch) => ch.subarray(startSample, startSample + finalLen)),
  };
}

export function isSongLoaded(songId: string): boolean {
  for (const e of entries.values()) {
    if (e.songId === songId && e.source && !e.buffer) return false;
  }
  return true;
}

export function missingClipIds(songId: string): string[] {
  const out: string[] = [];
  for (const [id, e] of entries) {
    if (e.songId === songId && e.source && !e.buffer) out.push(id);
  }
  return out;
}

export function loadFailure(clipId: string): LoadFailure | null {
  return entries.get(clipId)?.failure ?? null;
}

/** Só considera com problema se o arquivo realmente não existe no disco ou estiver corrompido.
 * Ter sido liberado temporariamente da memória RAM não é defeito — o arquivo abre sob demanda. */
export function hasPermanentFailure(songId: string): boolean {
  for (const e of entries.values()) {
    if (e.songId === songId && (e.failure === 'missing' || e.failure === 'format')) return true;
  }
  return false;
}

/**
 * Quanto tempo o áudio de um clipe que ainda está sendo montado (click gerado, stem, gravação) fica
 * guardado sem o clipe estar na timeline. Quem monta registra o áudio antes de pôr o clipe na
 * store, com esperas no meio (toClipAudioAsync, o click de cada parte do medley): a limpeza que
 * rodasse nesse meio apagava o áudio, e o clipe entrava na timeline sem som nenhum para sempre.
 */
export const PENDING_CLIP_GRACE_MS = 5 * 60_000;

/** Solta o áudio aberto de faixas removidas; esquece o arquivo só quando nem o Desfazer pode trazê-las de volta. */
export function pruneAudioLibrary(liveClipIds: Set<string>, historyClipIds: Set<string>, now = Date.now()) {
  let changed = false;
  for (const [id, e] of entries) {
    if (liveClipIds.has(id)) {
      e.pendingSince = null;
      continue;
    }
    if (loading.has(e.songId)) continue;
    // ainda sendo montado: o clipe vai entrar na timeline logo
    if (e.pendingSince !== null && now - e.pendingSince < PENDING_CLIP_GRACE_MS) continue;
    if (e.buffer) changed = true;
    if (historyClipIds.has(id)) e.buffer = null;
    else entries.delete(id);
  }
  if (changed) buffersChanged();
}

function classifyFailure(err: unknown): LoadFailure {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'NotAllowedError') return 'missing';
  if (name === 'EncodingError') return 'format';
  return 'memory';
}

const clearListeners = new Set<() => void>();

/** Avisado quando a biblioteca é esvaziada (projeto aberto ou novo): quem guarda áudio solta o seu. */
export function onAudioLibraryCleared(fn: () => void): () => void {
  clearListeners.add(fn);
  return () => clearListeners.delete(fn);
}

export function clearAudioLibrary() {
  clearListeners.forEach((fn) => { try { fn(); } catch (err) { console.warn('[audioLibrary] limpeza', err); } });
  let had = false;
  for (const e of entries.values()) if (e.buffer) had = true;
  entries.clear();
  songLoads.clear();
  loading.clear();
  lastUsed.clear();
  retained = new Set();
  if (had) buffersChanged();
}

const COPY_OPEN_TIMEOUT_MS = 15_000;

/** Cópias prontas sendo gravadas agora. */
const copyWrites = new Map<string, Promise<void>>();

/**
 * Abre o áudio inteiro de uma faixa pelo caminho mais rápido: WAV direto do arquivo, ou a
 * cópia pronta guardada no disco. Só na primeira vez um MP3/M4A (ou um WAV em outra taxa)
 * passa pela conversão completa.
 */
export async function openClipAudio(songId: string, clipId: string, source: Blob, options?: { waitForCopy?: boolean }): Promise<ClipAudio> {
  const rate = deviceSampleRate();
  const converts = await wavConvertsRate(source, rate);
  const dir = await readyDir();
  const name = fullCopyName(songId, clipId, source, rate);
  const readCopy = async () => {
    if (!dir) return null;
    // cópia que não responde: abre pelo arquivo original em vez de esperar para sempre
    const copy = await Promise.race([
      readEntry(dir, name),
      new Promise<null>((r) => setTimeout(() => r(null), COPY_OPEN_TIMEOUT_MS)),
    ]);
    if (copy && copy.sampleRate === rate && copy.channels[0].length === copy.fullFrames) {
      return { channels: copy.channels, sampleRate: copy.sampleRate, length: copy.fullFrames };
    }
    return null;
  };
  const keep = (audio: ClipAudio) => {
    if (!dir || audio.sampleRate !== rate) return;
    // Regravar a cópia invalida quem já está lendo dela: uma gravação por vez, e só se ainda faltar.
    let saving = copyWrites.get(name);
    if (!saving) {
      saving = (async () => {
        const ready = await openEntryRange(dir, name);
        if (ready && ready.sampleRate === audio.sampleRate && ready.frames === ready.fullFrames && ready.frames === audio.length) return;
        await writeEntry(dir, name, audio.sampleRate, audio.channels, audio.length, audio.length);
      })().finally(() => copyWrites.delete(name));
      copyWrites.set(name, saving);
    }
    if (options?.waitForCopy) return saving;
    saving.catch(() => { /* fica para a próxima */ });
  };
  if (converts) {
    const copy = await readCopy();
    if (copy) return copy;
  }
  const wav = await readWav(source, rate);
  if (wav) {
    if (converts) await keep(wav);
    return wav;
  }
  const copy = await readCopy();
  if (copy) return copy;
  const audio = await toClipAudioAsync(await decodeBlob(source));
  await keep(audio);
  return audio;
}

export function ensureSongLoaded(songId: string): Promise<void> {
  if (isSongLoaded(songId)) return Promise.resolve();
  const inflight = songLoads.get(songId);
  if (inflight) return inflight;

  loading.add(songId);
  const task = (async () => {
    useStore.getState().setSongLoading(songId, true);
    try {
      await decodeMissing(songId, DECODE_CONCURRENCY);
      // falhas costumam ser falta de memória: libera o que não está em uso e tenta uma a uma
      for (let pass = 0; pass < 2 && !isSongLoaded(songId); pass++) {
        freeUnprotected();
        await decodeMissing(songId, 1);
      }
    } finally {
      loading.delete(songId);
      songLoads.delete(songId);
      useStore.getState().setSongLoading(songId, false);
      useStore.getState().setSongIncomplete(songId, hasPermanentFailure(songId));
      // Protege songId do trim imediato para não descartar os buffers que acabaram de abrir
      retained.add(songId);
      trimToBudget();
    }
  })();
  songLoads.set(songId, task);
  return task;
}

async function decodeMissing(songId: string, concurrency: number) {
  const todo = Array.from(entries.entries()).filter(([, e]) => e.songId === songId && e.source && !e.buffer);
  let cursor = 0;
  const worker = async () => {
    while (cursor < todo.length) {
      const [clipId, e] = todo[cursor++];
      try {
        const audio = await openClipAudio(e.songId, clipId, e.source!);
        // a música pode ter sido liberada enquanto decodificava
        if (entries.get(clipId) === e) {
          e.buffer = audio;
          e.failure = null;
          buffersChanged();
        }
      } catch (err) {
        e.failure = classifyFailure(err);
        console.warn('[audioLibrary] falha ao carregar áudio', clipId, err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
}

/** Protege o áudio das músicas indicadas; as outras já abertas ficam enquanto couberem na memória. */
export function retainSongs(songIds: Array<string | null | undefined>, options?: { strict?: boolean }) {
  retained = new Set(songIds.filter((id): id is string => !!id));
  const now = performance.now();
  retained.forEach((id) => lastUsed.set(id, now));
  if (options?.strict) freeUnprotected();
  else trimToBudget();
}

/** Protege a música durante a exportação; cada clipe abre sob demanda e é liberado após renderizar. */
export async function withSongAudio<T>(songId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    let freed = false;
    for (const e of entries.values()) {
      if (e.songId === songId && e.source && e.buffer && !isProtected(songId)) {
        e.buffer = null;
        freed = true;
      }
    }
    if (freed) buffersChanged();
  }
}
