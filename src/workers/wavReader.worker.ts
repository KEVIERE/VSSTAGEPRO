// Lê WAV direto do arquivo, fora da tela e do som: sem a conversão lenta do navegador.
// Se a taxa do arquivo for outra, converte aqui mesmo. A conversão de cada amostra só depende
// do arquivo, então ler só o começo dá exatamente o começo da leitura inteira.

// key: identidade estável do arquivo na tela (o mesmo Blob dá sempre a mesma chave). O Blob chega
// copiado em cada mensagem, então só a chave diz que é o mesmo arquivo de antes.
type Req = {
  id: number; blob: Blob; targetRate: number; maxFrames: number; probeOnly: boolean; startFrame?: number; peaksPer?: number; key?: string;
  /**
   * Cópia pronta do programa (readyStore): sem cabeçalho WAV, cada canal em Int16 da máquina, um
   * depois do outro. offsets: byte do quadro 0 de cada canal; frames: quadros de cada canal.
   */
  raw?: { offsets: number[]; frames: number };
  /**
   * Escreve o trecho direto no bloco compartilhado do reprodutor; a resposta só diz quantos quadros.
   * Com `ready`, marca também os pedaços (2^slotShift quadros) que o trecho cobriu inteiros.
   */
  into?: { left: Int16Array; right: Int16Array | null; at: number; ready?: Int32Array; slotShift?: number; total?: number };
  /** O trecho inteiro num bloco compartilhado criado aqui (a tela não aloca nem copia nada). */
  shared?: boolean;
};

type Res =
  | { id: number; ok: true; sampleRate: number; sourceRate: number; totalFrames: number; channels: Int16Array[]; channelCount?: number; peaks?: Uint8Array; frames?: number }
  | { id: number; ok: false; /** a leitura deu erro (não é que o arquivo seja de outro formato) */ failed?: true };

/** Pedaço lido de cada vez quando o trecho pedido é grande (leitura inteira em memória compartilhada). */
const SHARED_PIECE_FRAMES = 1 << 20;

/**
 * Copia os canais lidos para o bloco compartilhado a partir de `into.at` (no máximo até o total).
 * A última escrita é atômica: a tela lê o mesmo ponto com Atomics.load antes de marcar o pedaço
 * como pronto, e assim tudo o que foi escrito aqui fica visível para o reprodutor. Os pedaços que
 * o trecho cobriu inteiros são marcados aqui mesmo (Atomics.store depois dos dados), sem esperar a
 * tela; as pontas que dependem de outro trecho ficam para a tela (markWritten).
 */
function writeInto(into: NonNullable<Req['into']>, channels: Int16Array[]): number {
  const src = channels[0];
  if (!src) return 0;
  const at = Math.max(0, into.at | 0);
  const limit = Math.min(into.left.length, typeof into.total === 'number' ? into.total : into.left.length);
  const n = Math.max(0, Math.min(src.length, limit - at));
  if (n <= 0) return 0;
  into.left.set(n === src.length ? src : src.subarray(0, n), at);
  if (into.right && into.right !== into.left) {
    const r = channels[1] ?? src;
    into.right.set(n === r.length ? r : r.subarray(0, n), at);
    Atomics.store(into.right, at, into.right[at]);
  }
  Atomics.store(into.left, at, into.left[at]);
  if (into.ready && typeof into.slotShift === 'number' && typeof into.total === 'number') markSlots(into.ready, into.slotShift, into.total, at, at + n);
  return n;
}

/**
 * Marca (1) os pedaços inteiramente dentro de [s, e). O último pedaço do clipe é menor que os
 * outros: conta como inteiro quando o trecho vai até o fim do clipe. Nunca marca a posição final
 * (clipe completo): essa é da tela, que sabe o que já chegou por outros trechos.
 */
function markSlots(ready: Int32Array, shift: number, total: number, s: number, e: number) {
  const size = 1 << shift;
  const slots = Math.ceil(total / size);
  const first = Math.ceil(s / size);
  for (let c = first; c < slots && c < ready.length - 1; c++) {
    const cs = c * size;
    const ce = Math.min(total, cs + size);
    if (ce > e) break;
    Atomics.store(ready, c, 1);
  }
}

/** Trecho [from, from + count) de uma cópia pronta: um pedaço do arquivo por canal (até 2 canais). */
async function rawChannels(blob: Blob, raw: NonNullable<Req['raw']>, from: number, count: number): Promise<Int16Array[]> {
  return Promise.all(raw.offsets.slice(0, 2).map(async (o) => {
    if (count <= 0) return new Int16Array(0);
    return new Int16Array(await blob.slice(o + from * 2, o + (from + count) * 2).arrayBuffer());
  }));
}

/** Bloco compartilhado do tamanho pedido (pelo menos 1 quadro: SharedArrayBuffer vazio não serve). */
function sharedI16(frames: number): Int16Array {
  return new Int16Array(new SharedArrayBuffer(Math.max(1, frames) * 2), 0, Math.max(0, frames));
}

/**
 * Lê [from, from + count) em pedaços e devolve os canais em blocos compartilhados criados aqui. A
 * alocação e a primeira escrita de cada página ficam neste worker: na tela, os blocos do click de
 * uma música de 4 min levavam ~100 ms parados só para nascer (perfil de 15 trocas, 04/12).
 */
async function readWholeShared(count: number, channelsOut: number, piece: (from: number, n: number) => Promise<Int16Array[]>, from: number): Promise<Int16Array[] | null> {
  const out = Array.from({ length: channelsOut }, () => sharedI16(count));
  for (let at = 0; at < count; at += SHARED_PIECE_FRAMES) {
    const n = Math.min(SHARED_PIECE_FRAMES, count - at);
    const got = await piece(from + at, n);
    if (!got[0] || got[0].length < n) return null;
    out.forEach((ch, c) => ch.set(got[c] ?? got[0], at));
  }
  return out;
}

interface WavInfo {
  rate: number;
  channels: number;
  bits: number;
  float: boolean;
  dataStart: number;
  frames: number;
}

const tag = (v: DataView, o: number) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));

async function parseHeader(blob: Blob): Promise<WavInfo | null> {
  const probe = new DataView(await blob.slice(0, 1 << 16).arrayBuffer());
  if (probe.byteLength < 44 || tag(probe, 0) !== 'RIFF' || tag(probe, 8) !== 'WAVE') return null;
  let o = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number; blockAlign: number } | null = null;
  while (o + 8 <= probe.byteLength) {
    const id = tag(probe, o);
    const size = probe.getUint32(o + 4, true);
    if (id === 'fmt ') {
      if (o + 24 > probe.byteLength) return null;
      let format = probe.getUint16(o + 8, true);
      if (format === 0xfffe && o + 34 <= probe.byteLength) format = probe.getUint16(o + 32, true);
      fmt = {
        format,
        channels: probe.getUint16(o + 10, true),
        rate: probe.getUint32(o + 12, true),
        blockAlign: probe.getUint16(o + 20, true),
        bits: probe.getUint16(o + 22, true),
      };
    } else if (id === 'data') {
      if (!fmt) return null;
      const float = fmt.format === 3;
      if (fmt.format !== 1 && !float) return null;
      if (float ? fmt.bits !== 32 && fmt.bits !== 64 : ![8, 16, 24, 32].includes(fmt.bits)) return null;
      if (!fmt.channels || fmt.blockAlign !== fmt.channels * (fmt.bits / 8)) return null;
      const dataStart = o + 8;
      const available = blob.size - dataStart;
      const dataSize = !size || size > available ? available : size;
      return { rate: fmt.rate, channels: fmt.channels, bits: fmt.bits, float, dataStart, frames: Math.floor(dataSize / fmt.blockAlign) };
    }
    o += 8 + size + (size & 1);
  }
  return null;
}

// Cabeçalho já lido, por arquivo: cada trecho da música no ar deixa de reler 64 KB do disco e de
// refazer a leitura dos blocos do WAV. Um Blob nunca muda, então o cabeçalho de uma chave vale
// para sempre; o limite só segura a memória do worker numa sessão longa.
const HEADER_CACHE_MAX = 256;
const headers = new Map<string, Promise<WavInfo | null>>();

function headerFor(blob: Blob, key: string | undefined): Promise<WavInfo | null> {
  // sem chave (ou com outro tamanho de arquivo): lê de novo, como antes
  const k = key ? `${key}|${blob.size}` : '';
  if (!k) return parseHeader(blob);
  const hit = headers.get(k);
  if (hit) return hit;
  const p = parseHeader(blob);
  headers.set(k, p);
  if (headers.size > HEADER_CACHE_MAX) headers.delete(headers.keys().next().value as string);
  // falha não fica guardada: a próxima mensagem tenta ler de novo
  p.then((info) => { if (!info && headers.get(k) === p) headers.delete(k); }, () => { if (headers.get(k) === p) headers.delete(k); });
  return p;
}

// Mesma conta de encodeFineChunk (src/lib/waveColumns.ts), repetida aqui: o worker fica sem
// importações para também rodar nos testes do node (tests/onda-resumo-detalhado.test.mjs confere).
function encodeFineChunk(channels: Int16Array[], firstFrame: number, framesPer: number, out: Uint8Array): void {
  const chs = channels.slice(0, 2);
  if (chs.length === 0) return;
  const len = Math.min(...chs.map((c) => c.length));
  const firstBin = Math.floor(firstFrame / framesPer);
  for (let i = 0; i * framesPer < len; i++) {
    const bin = firstBin + i;
    if (bin >= out.length) break;
    const a = i * framesPer;
    const b = Math.min(len, a + framesPer);
    let m = 0;
    for (const ch of chs) {
      for (let s = a; s < b; s++) {
        const v = ch[s] < 0 ? -ch[s] : ch[s];
        if (v > m) m = v;
      }
    }
    out[bin] = Math.min(255, Math.round(Math.sqrt(Math.min(1, m / 32768)) * 255));
  }
}

function clamp16(v: number): number {
  const s = Math.round(v * 32767);
  return s > 32767 ? 32767 : s < -32768 ? -32768 : s;
}

// Mesmo resultado do caminho antigo (áudio do navegador convertido para 16 bits).
function convert(bytes: ArrayBuffer, info: WavInfo, frames: number): Int16Array[] {
  const view = new DataView(bytes);
  const outCount = Math.min(2, info.channels);
  const out = Array.from({ length: outCount }, () => new Int16Array(frames));
  const step = info.bits / 8;
  const block = step * info.channels;
  for (let c = 0; c < outCount; c++) {
    const dst = out[c];
    let p = c * step;
    if (info.float && info.bits === 32) {
      for (let i = 0; i < frames; i++, p += block) dst[i] = clamp16(view.getFloat32(p, true));
    } else if (info.float) {
      for (let i = 0; i < frames; i++, p += block) dst[i] = clamp16(view.getFloat64(p, true));
    } else if (info.bits === 16) {
      for (let i = 0; i < frames; i++, p += block) dst[i] = view.getInt16(p, true);
    } else if (info.bits === 24) {
      for (let i = 0; i < frames; i++, p += block) {
        const v = (view.getUint8(p) | (view.getUint8(p + 1) << 8) | (view.getInt8(p + 2) << 16)) / 8388608;
        dst[i] = clamp16(v);
      }
    } else if (info.bits === 32) {
      for (let i = 0; i < frames; i++, p += block) dst[i] = clamp16(view.getInt32(p, true) / 2147483648);
    } else {
      for (let i = 0; i < frames; i++, p += block) dst[i] = clamp16((view.getUint8(p) - 128) / 128);
    }
  }
  return out;
}

function toFloat(bytes: ArrayBuffer, info: WavInfo, frames: number, c: number): Float32Array {
  const view = new DataView(bytes);
  const dst = new Float32Array(frames);
  const step = info.bits / 8;
  const block = step * info.channels;
  let p = c * step;
  if (info.float && info.bits === 32) {
    for (let i = 0; i < frames; i++, p += block) dst[i] = view.getFloat32(p, true);
  } else if (info.float) {
    for (let i = 0; i < frames; i++, p += block) dst[i] = view.getFloat64(p, true);
  } else if (info.bits === 16) {
    for (let i = 0; i < frames; i++, p += block) dst[i] = view.getInt16(p, true) / 32768;
  } else if (info.bits === 24) {
    for (let i = 0; i < frames; i++, p += block) dst[i] = (view.getUint8(p) | (view.getUint8(p + 1) << 8) | (view.getInt8(p + 2) << 16)) / 8388608;
  } else if (info.bits === 32) {
    for (let i = 0; i < frames; i++, p += block) dst[i] = view.getInt32(p, true) / 2147483648;
  } else {
    for (let i = 0; i < frames; i++, p += block) dst[i] = (view.getUint8(p) - 128) / 128;
  }
  return dst;
}

// Conversão de taxa por sinc com janela de Blackman, em tabela de fases.
const HALF_TAPS = 12;
const TAPS = HALF_TAPS * 2;
const PHASES = 512;
const kernels = new Map<string, Float32Array>();

function kernelFor(srcRate: number, dstRate: number): Float32Array {
  const key = `${srcRate}>${dstRate}`;
  let table = kernels.get(key);
  if (table) return table;
  const cutoff = Math.min(1, dstRate / srcRate) * 0.97;
  table = new Float32Array((PHASES + 1) * TAPS);
  for (let ph = 0; ph <= PHASES; ph++) {
    const frac = ph / PHASES;
    let sum = 0;
    for (let k = 0; k < TAPS; k++) {
      const x = k - HALF_TAPS + 1 - frac;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
      const n = (x + HALF_TAPS) / TAPS;
      const win = n <= 0 || n >= 1 ? 0 : 0.42 - 0.5 * Math.cos(2 * Math.PI * n) + 0.08 * Math.cos(4 * Math.PI * n);
      const v = sinc * win;
      table[ph * TAPS + k] = v;
      sum += v;
    }
    if (sum !== 0) for (let k = 0; k < TAPS; k++) table[ph * TAPS + k] /= sum;
  }
  kernels.set(key, table);
  return table;
}

function resample(src: Float32Array, srcTotal: number, srcRate: number, dstRate: number, outFrames: number): Int16Array {
  const table = kernelFor(srcRate, dstRate);
  const out = new Int16Array(outFrames);
  const ratio = srcRate / dstRate;
  const have = src.length;
  for (let i = 0; i < outFrames; i++) {
    const t = i * ratio;
    const base = Math.floor(t);
    const ph = Math.round((t - base) * PHASES);
    const row = ph * TAPS;
    const first = base - HALF_TAPS + 1;
    let acc = 0;
    if (first >= 0 && first + TAPS <= have) {
      for (let k = 0; k < TAPS; k++) acc += src[first + k] * table[row + k];
    } else {
      for (let k = 0; k < TAPS; k++) {
        const j = first + k;
        if (j >= 0 && j < have && j < srcTotal) acc += src[j] * table[row + k];
      }
    }
    out[i] = clamp16(acc);
  }
  return out;
}

// Mesma conta de resample(), para as saídas [from, from + count) a partir de um pedaço da
// origem que começa na amostra s0.
function resampleRange(src: Float32Array, s0: number, srcTotal: number, srcRate: number, dstRate: number, from: number, count: number): Int16Array {
  const table = kernelFor(srcRate, dstRate);
  const out = new Int16Array(count);
  const ratio = srcRate / dstRate;
  const have = src.length;
  for (let o = 0; o < count; o++) {
    const t = (from + o) * ratio;
    const base = Math.floor(t);
    const ph = Math.round((t - base) * PHASES);
    const row = ph * TAPS;
    const first = base - HALF_TAPS + 1;
    const l0 = first - s0;
    let acc = 0;
    // Miolo (quase todas as saídas): os TAPS coeficientes caem dentro do arquivo e do pedaço lido.
    // Soma os mesmos termos na mesma ordem do laço com conferência, então o resultado é idêntico.
    if (first >= 0 && first + TAPS <= srcTotal && l0 >= 0 && l0 + TAPS <= have) {
      for (let k = 0; k < TAPS; k++) acc += src[l0 + k] * table[row + k];
    } else {
      for (let k = 0; k < TAPS; k++) {
        const j = first + k;
        const l = j - s0;
        if (j >= 0 && j < srcTotal && l >= 0 && l < have) acc += src[l] * table[row + k];
      }
    }
    out[o] = clamp16(acc);
  }
  return out;
}

function outFramesOf(info: WavInfo, targetRate: number): number {
  return info.rate === targetRate ? info.frames : Math.floor((info.frames * targetRate) / info.rate);
}

/**
 * Trecho do meio do arquivo (leitura antecipada do disco), na taxa da saída. Na mesma taxa, cada
 * amostra lida é exatamente a da leitura inteira; em outra, lê só as amostras de origem que o filtro
 * precisa para este trecho, e o resultado é idêntico ao do arquivo convertido inteiro.
 */
async function wavRange(blob: Blob, info: WavInfo, targetRate: number, from: number, count: number): Promise<Int16Array[]> {
  const blockBytes = (info.bits / 8) * info.channels;
  if (info.rate === targetRate) {
    const bytes = await blob.slice(info.dataStart + from * blockBytes, info.dataStart + (from + count) * blockBytes).arrayBuffer();
    return convert(bytes, info, Math.floor(bytes.byteLength / blockBytes));
  }
  const ratio = info.rate / targetRate;
  const s0 = Math.max(0, Math.floor(from * ratio) - HALF_TAPS + 1);
  const s1 = Math.min(info.frames, Math.floor((from + count) * ratio) + HALF_TAPS + 2);
  const bytes = await blob.slice(info.dataStart + s0 * blockBytes, info.dataStart + s1 * blockBytes).arrayBuffer();
  const got = Math.floor(bytes.byteLength / blockBytes);
  const channels: Int16Array[] = [];
  for (let c = 0; c < Math.min(2, info.channels); c++) {
    channels.push(resampleRange(toFloat(bytes, info, got, c), s0, info.frames, info.rate, targetRate, from, count));
  }
  return channels;
}

self.onmessage = async (ev: MessageEvent<Req>) => {
  const { id, blob, targetRate, maxFrames, probeOnly, startFrame, peaksPer, key, raw, into, shared } = ev.data;
  const reply = (res: Res, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(res, transfer);
  try {
    // Cópia pronta: sem cabeçalho para ler, já na taxa da saída.
    if (raw) {
      const total = Math.max(0, raw.frames | 0);
      const from = Math.max(0, Math.min(total, startFrame ?? 0));
      // trecho pedido (startFrame): maxFrames é o tamanho exato e 0 dá 0, como no WAV. Antes 0 lia
      // o resto do arquivo inteiro, até a parte cortada do fim do clipe. Sem startFrame, 0 é "tudo".
      const want = typeof startFrame === 'number' ? Math.max(0, maxFrames || 0) : maxFrames > 0 ? maxFrames : total;
      const count = Math.max(0, Math.min(want, total - from));
      const head = { id, ok: true as const, sampleRate: targetRate, sourceRate: targetRate, totalFrames: total };
      if (shared) {
        const channels = await readWholeShared(count, Math.min(2, raw.offsets.length), (f, n) => rawChannels(blob, raw, f, n), from);
        return channels ? reply({ ...head, channels }) : reply({ id, ok: false, failed: true });
      }
      const channels = await rawChannels(blob, raw, from, count);
      if (into) return reply({ ...head, channels: [], frames: writeInto(into, channels) });
      return reply({ ...head, channels }, channels.map((c) => c.buffer));
    }
    const info = await headerFor(blob, key);
    if (!info || info.frames <= 0 || info.rate < 8000 || info.rate > 384000) return reply({ id, ok: false });
    const total = outFramesOf(info, targetRate);
    if (total <= 0) return reply({ id, ok: false });
    if (probeOnly) return reply({ id, ok: true, sampleRate: targetRate, sourceRate: info.rate, totalFrames: total, channels: [], channelCount: Math.min(2, info.channels) });
    const blockBytes = (info.bits / 8) * info.channels;
    // Resumo detalhado da onda (finePeaks): o arquivo inteiro, na taxa dele, em pedaços grandes,
    // e só os bytes de pico voltam para a tela (uns 360 KB numa faixa de 8 minutos).
    // Pedido em fatias (startFrame múltiplo de peaksPer, maxFrames = tamanho da fatia): a tela pede uma
    // por vez e para entre elas quando dão Play ou quando uma música está abrindo.
    if (typeof peaksPer === 'number' && peaksPer > 0) {
      const from = Math.max(0, Math.min(info.frames, startFrame ?? 0));
      const count = maxFrames > 0 ? Math.min(maxFrames, info.frames - from) : info.frames - from;
      const peaks = new Uint8Array(Math.ceil(count / peaksPer));
      if (count > 0) {
        const bytes = await blob.slice(info.dataStart + from * blockBytes, info.dataStart + (from + count) * blockBytes).arrayBuffer();
        encodeFineChunk(convert(bytes, info, Math.floor(bytes.byteLength / blockBytes)), 0, peaksPer, peaks);
      }
      return reply({ id, ok: true, sampleRate: info.rate, sourceRate: info.rate, totalFrames: info.frames, channels: [], peaks }, [peaks.buffer]);
    }
    // Trecho do meio do arquivo (leitura antecipada do disco), na taxa da saída.
    if (typeof startFrame === 'number') {
      const from = Math.max(0, Math.min(total, startFrame));
      const count = Math.max(0, Math.min(maxFrames, total - from));
      const head = { id, ok: true as const, sampleRate: targetRate, sourceRate: info.rate, totalFrames: total };
      if (shared) {
        const channels = await readWholeShared(count, Math.min(2, info.channels), (f, n) => wavRange(blob, info, targetRate, f, n), from);
        return channels ? reply({ ...head, channels }) : reply({ id, ok: false, failed: true });
      }
      const channels = await wavRange(blob, info, targetRate, from, count);
      if (into) return reply({ ...head, channels: [], frames: writeInto(into, channels) });
      return reply({ ...head, channels }, channels.map((c) => c.buffer));
    }
    const frames = maxFrames > 0 ? Math.min(maxFrames, total) : total;
    let channels: Int16Array[];
    if (info.rate === targetRate) {
      const bytes = await blob.slice(info.dataStart, info.dataStart + frames * blockBytes).arrayBuffer();
      channels = convert(bytes, info, Math.floor(bytes.byteLength / blockBytes));
    } else {
      const srcFrames = Math.min(info.frames, Math.ceil((frames * info.rate) / targetRate) + HALF_TAPS + 1);
      const bytes = await blob.slice(info.dataStart, info.dataStart + srcFrames * blockBytes).arrayBuffer();
      const got = Math.floor(bytes.byteLength / blockBytes);
      channels = [];
      for (let c = 0; c < Math.min(2, info.channels); c++) {
        channels.push(resample(toFloat(bytes, info, got, c), info.frames, info.rate, targetRate, frames));
      }
    }
    reply({ id, ok: true, sampleRate: targetRate, sourceRate: info.rate, totalFrames: total, channels }, channels.map((c) => c.buffer));
  } catch {
    reply({ id, ok: false, failed: true });
  }
};
