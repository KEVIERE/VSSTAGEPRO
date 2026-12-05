// Fontes que leem o áudio de um clipe direto do disco, em trechos, na taxa da saída:
//  - cópia pronta já convertida guardada pelo app (MP3/M4A e outros formatos compactados
//    ganham essa cópia uma vez, em segundo plano);
//  - o próprio WAV, em qualquer taxa (convertida trecho a trecho, com o mesmo filtro).
// Os cortes do clipe (início/fim) são aplicados igual a getClipPlayAudio.
import { deviceSampleRate } from '@/lib/audioDecoder';
import { clipPlayLength, getClipSource } from '@/lib/audioLibrary';
import type { RangeReader, SharedTarget } from '@/lib/audioStreamer';
import { entryGeneration, fullCopyName, openEntryRange, readyDir } from '@/lib/readyStore';
import { readRangeInto, readRangeShared, readRawRange, readWavRange, wavLayoutAtRate, workersRead } from '@/lib/wavReader';
import type { AudioClip } from '@/types';

interface BaseReader {
  sampleRate: number;
  channelCount: number;
  frames: number;
  read: (s: number, n: number) => Promise<Int16Array[]>;
  /** Escreve [s, s + n) direto no bloco compartilhado, num worker (ver RangeReader.readInto). */
  readInto?: (s: number, n: number, into: SharedTarget) => Promise<number | null>;
  /** [s, s + n) num bloco compartilhado novo, criado num worker (ver RangeReader.readShared). */
  readShared?: (s: number, n: number) => Promise<Int16Array[] | null>;
}

// Leitor do arquivo inteiro (sem os cortes) já aberto, por arquivo de origem e nome da cópia pronta
// (o nome já leva a música, o clipe, o tamanho do arquivo e a taxa da saída). Abrir de novo a mesma
// faixa (preparo da próxima, Play, click, corte) deixa de consultar o disco. Vale enquanto a cópia
// pronta não for gravada nem apagada (entryGeneration) e enquanto a leitura não falhar. Os cortes
// do clipe são aplicados a cada abertura, então mudar o corte nunca usa um trecho velho.
// WeakMap pelo arquivo: quando a biblioteca solta a fonte, o leitor guardado sai junto.
const openBases = new WeakMap<Blob, Map<string, { generation: number; base: BaseReader }>>();

function cachedBase(source: Blob, name: string): BaseReader | null {
  const hit = openBases.get(source)?.get(name);
  if (!hit) return null;
  if (hit.generation === entryGeneration(name)) return hit.base;
  openBases.get(source)?.delete(name);
  return null;
}

function rememberBase(source: Blob, name: string, generation: number, base: BaseReader): BaseReader {
  let byName = openBases.get(source);
  if (!byName) openBases.set(source, (byName = new Map()));
  const entry: { generation: number; base: BaseReader } = { generation, base };
  // leitura que falha (cópia trocada por fora, disco fora) tira o leitor da memória: a próxima
  // abertura consulta o disco de novo, como antes
  const forget = (err: unknown) => {
    if (openBases.get(source)?.get(name) === entry) openBases.get(source)?.delete(name);
    throw err;
  };
  entry.base = {
    ...base,
    read: (s, n) => base.read(s, n).catch(forget),
    ...(base.readInto ? { readInto: (s: number, n: number, into: SharedTarget) => base.readInto!(s, n, into).catch(forget) } : {}),
  };
  byName.set(name, entry);
  return entry.base;
}

// Cópia pronta que não respondeu: por enquanto a faixa é lida do arquivo original, se ele abrir em
// trechos. Se a resposta chegar depois (disco lento, não travado), a cópia volta a valer.
const stuckCopies = new Set<string>();
const COPY_READ_TIMEOUT_MS = 4000;

function copyRead<T>(name: string, reading: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stuckCopies.add(name);
      console.warn('[disco] a cópia pronta não respondeu; lendo do arquivo original', name);
      reject(new Error('cópia sem resposta'));
    }, COPY_READ_TIMEOUT_MS);
    reading.then((v) => { clearTimeout(timer); stuckCopies.delete(name); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

/** Mesmo trecho que getClipPlayAudio devolve para um arquivo de `fileFrames` quadros. */
export function playWindow(fileFrames: number, sampleRate: number, clip: { duration: number; trimStart?: number; trimEnd?: number }): { start: number; length: number } {
  const startSec = Math.max(0, clip.trimStart ?? 0);
  const endSec = Math.max(0, clip.trimEnd ?? 0);
  if (startSec <= 0 && endSec <= 0) return { start: 0, length: fileFrames };
  const startSample = Math.min(Math.max(0, fileFrames - 1), Math.floor(startSec * sampleRate));
  const maxAvailSec = Math.max(0.05, fileFrames / sampleRate - startSec - endSec);
  const playLength = Math.min(clipPlayLength(clip), maxAvailSec);
  const playSamples = Math.max(1, Math.min(fileFrames - startSample, Math.round(playLength * sampleRate)));
  const endSample = Math.min(fileFrames, startSample + playSamples);
  if (startSample <= 0 && endSample >= fileFrames) return { start: 0, length: fileFrames };
  return { start: startSample, length: Math.max(1, endSample - startSample) };
}

// Leitura que falha reabre o arquivo e tenta uma vez antes de desistir. O leitor aberto é um retrato
// do arquivo: se a cópia pronta é gravada de novo ou o projeto é salvo por cima, o retrato antigo
// para de ler para sempre, embora o áudio continue no disco.
function windowed(opened: BaseReader, clip: AudioClip): RangeReader {
  let base = opened;
  const win = playWindow(base.frames, base.sampleRate, clip);
  const span = (start: number, frames: number) => {
    const s = Math.max(0, Math.min(win.length, start));
    return { s, n: Math.max(0, Math.min(frames, win.length - s)) };
  };
  // Reabre o arquivo e troca o leitor desta faixa (só uma vez, mesmo com várias leituras falhando
  // juntas). Cópia pronta que não respondeu cai no WAV original, se ele abrir em trechos. Sem outro
  // leitor que sirva, devolve o erro de quem chamou.
  const reopen = async (used: BaseReader, err: unknown) => {
    if (base !== used) return;
    const again = await openBase(clip);
    if (!again || again === used || again.frames !== used.frames || again.sampleRate !== used.sampleRate
      || again.channelCount !== used.channelCount) throw err;
    if (base === used) base = again;
  };
  return {
    sampleRate: base.sampleRate,
    channelCount: base.channelCount,
    length: win.length,
    read: (start, frames) => {
      const { s, n } = span(start, frames);
      const used = base;
      return used.read(win.start + s, n).catch(async (err) => {
        await reopen(used, err);
        return base.read(win.start + s, n);
      });
    },
    // O bloco do reprodutor é o do clipe (cortes já aplicados): o trecho entra em `into.at`, que
    // quem chamou já passa no quadro do clipe. Falha aqui vira null e o mesmo trecho vai pelo read
    // acima. Antes de devolver, reabre como o read: a cópia que não respondeu em 4 s já fica
    // trocada pelo WAV, e o read não espera outros 4 s na mesma cópia (a faixa ficava ~8 s muda).
    readInto: (start, frames, into) => {
      const { s, n } = span(start, frames);
      const used = base;
      if (!used.readInto) {
        into.settled?.();
        return Promise.resolve(null);
      }
      return used.readInto(win.start + s, n, into).catch(async (err) => {
        await reopen(used, err).catch(() => undefined);
        return null;
      });
    },
    readShared: (start, frames) => {
      const { s, n } = span(start, frames);
      return base.readShared ? base.readShared(win.start + s, n) : Promise.resolve(null);
    },
  };
}

/** Leitor de trechos para o clipe, ou null se o arquivo só abre inteiro (sem cópia pronta ainda). */
export async function openRangeReader(clip: AudioClip): Promise<RangeReader | null> {
  const base = await openBase(clip);
  return base && windowed(base, clip);
}

async function openBase(clip: AudioClip): Promise<BaseReader | null> {
  const source = getClipSource(clip.id);
  if (!source) return null;
  const rate = deviceSampleRate();
  const name = fullCopyName(clip.songId, clip.id, source, rate);
  const hit = cachedBase(source, name);
  if (hit) return hit;
  // lido antes de abrir: se a cópia for gravada ou apagada no meio, o leitor guardado já nasce velho
  const generation = entryGeneration(name);
  const dir = await readyDir();
  // as duas consultas vão juntas: a cópia pronta (se houver) vence, senão o próprio WAV
  const stuck = stuckCopies.has(name);
  const [first, layoutProbe] = await Promise.all([
    dir && !stuck ? openEntryRange(dir, name) : Promise.resolve(null),
    wavLayoutAtRate(source, rate).catch(() => null),
  ]);
  // MP3/M4A só abre em trechos pela cópia: continua nela, com o arquivo aberto de novo
  const copy = first ?? (dir && stuck && !layoutProbe ? await openEntryRange(dir, name) : null);
  if (copy && copy.sampleRate === rate && copy.frames === copy.fullFrames) {
    // Trechos da cópia lidos num worker de trechos: a fatia do arquivo (pedido síncrono ao navegador,
    // ~0,3 ms cada no i9) e o bloco temporário saem da tela. Sem worker (testes), lê aqui como antes.
    const raw = { offsets: copy.offsets, frames: copy.frames };
    const viaWorker = workersRead();
    return rememberBase(source, name, generation, {
      sampleRate: rate, channelCount: copy.channelCount, frames: copy.frames,
      read: (s, n) => n <= 0
        ? Promise.resolve(Array.from({ length: copy.channelCount }, () => new Int16Array(0)))
        : copyRead(name, viaWorker
          ? readRawRange(copy.file, raw, rate, s, n).then((r) => r ?? copy.read(s, n))
          : copy.read(s, n)),
      // copyRead desiste aos 4 s (a faixa cai no WAV), mas o bloco segue preso até o worker acabar
      // de verdade: readRangeInto chama into.settled só nessa hora
      readInto: (s, n, into) => copyRead(name, readRangeInto(copy.file, rate, s, n, into, raw)),
      readShared: (s, n) => readRangeShared(copy.file, rate, s, n, raw),
    });
  }
  const layout = layoutProbe;
  if (!layout) return null;
  return rememberBase(source, name, generation, {
    sampleRate: rate,
    channelCount: layout.channels,
    frames: layout.frames,
    read: async (s, n) => {
      if (n <= 0) return [new Int16Array(0)];
      const r = await readWavRange(source, rate, s, n);
      if (!r) throw new Error('leitura do WAV falhou');
      return r;
    },
    readInto: (s, n, into) => readRangeInto(source, rate, s, n, into),
    readShared: (s, n) => readRangeShared(source, rate, s, n),
  });
}

/**
 * Leitor de um clipe já aberto antes (sem consultar o disco nem esperar nada), ou null. O Play usa
 * para largar no mesmo instante do clique quando o setlist já foi aberto (começos prontos).
 */
export function cachedRangeReader(clip: AudioClip): RangeReader | null {
  const source = getClipSource(clip.id);
  if (!source) return null;
  const base = cachedBase(source, fullCopyName(clip.songId, clip.id, source, deviceSampleRate()));
  return base && windowed(base, clip);
}

/** Leitores de todos os clipes, só se todos já estavam abertos (null se faltar algum). */
export function cachedRangeReaders(clips: AudioClip[]): Map<string, RangeReader> | null {
  if (clips.length === 0) return null;
  const out = new Map<string, RangeReader>();
  for (const c of clips) {
    const r = cachedRangeReader(c);
    if (!r) return null;
    out.set(c.id, r);
  }
  return out;
}

/** Leitores para todas as faixas, ou null se alguma ainda não puder ser lida em trechos. */
export async function openRangeReaders(clips: AudioClip[]): Promise<Map<string, RangeReader> | null> {
  if (clips.length === 0) return null;
  const readers = await Promise.all(clips.map((c) => openRangeReader(c).catch(() => null)));
  if (readers.some((r) => !r)) return null;
  return new Map(clips.map((c, i) => [c.id, readers[i]!]));
}
