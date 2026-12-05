// Começo já processado (BPM ou tom mudado), feito em segundo plano: o mesmo que a voz ao vivo do
// reprodutor (Voice em clipPlayerProcessor.js) tocaria a partir de um ponto, calculado antes, mais
// o estado do SoundTouch no fim desse trecho. Na largada a pista toca o trecho pronto sem rodar o
// SoundTouch (confirma na hora, sem pré-aquecer) e, no fim dele, o SoundTouch dela recebe esse
// estado e segue ao vivo: a saída continua a mesma do processamento sem corte, quadro a quadro,
// sem salto de fase nem de tempo (nada de cruzamento entre duas leituras diferentes).
//
// O SoundTouch é o mesmo arquivo do reprodutor (soundtouch.vendor.js) com os mesmos parâmetros, e a
// saída dele não depende do tamanho dos pedaços pedidos (conferido em tests/comeco-processado):
// o trecho pronto é igual ao que a voz ao vivo tiraria, e o estado guardado serve a ela.
// Contas puras: rodam no worker de processamento (timeStretch.worker.ts) e nos testes.
import { SoundTouch, SimpleFilter } from './soundtouch.vendor.js';

/** Silêncio extra no fim do clipe, igual ao TAIL_PAD do processador. */
const TAIL_PAD = 16384 * 2;
/** Mesma escala do processador (sampleScale): 16 bits viram -1..1 pela mesma conta. */
const INT16_SCALE = 1 / 32767;
/** Pedido por vez ao SoundTouch (a saída é a mesma com qualquer tamanho). */
const EXTRACT_FRAMES = 4096;

/**
 * Quanto a voz ao vivo lê antes do ponto (amostras do original), a mesma conta de Voice.leadFrames
 * (liveLeadFrames + tempoLeadFrames no processador). O processador confere: começo feito com outra
 * conta não é usado (a pista toca ao vivo, como antes).
 */
export function voiceLeadFrames(sr: number, tempo: number, pitch: number): number {
  const stretch = tempo / pitch;
  const ms = (12 + 35 * (1 - stretch)) * (pitch < 1 ? pitch : 1);
  if (Math.abs(tempo - 1) >= 1e-4) return Math.round((ms * sr) / 1000);
  return Math.max(0, Math.round((ms * sr) / 1000));
}

/**
 * Quadros do original a ler, a partir de `from` (o ponto menos o adiantamento), para fazer `frames`
 * quadros de saída: o que o andamento consome mais a janela que o SoundTouch lê à frente, com folga.
 */
export function headInputSpan(sr: number, frames: number, tempo: number): number {
  return Math.ceil(frames * Math.max(tempo, 0.25)) + Math.ceil(sr * 0.25) + 16384;
}

/** Estado do SoundTouch e da leitura no fim do trecho pronto (a voz recebe isto e segue ao vivo). */
export interface HeadState {
  /** RateTransposer. */
  slope: number;
  prevL: number;
  prevR: number;
  /** Stretch (WSOLA): a sobreposição guardada e a fração do passo. */
  mid: Float32Array;
  midEmpty: boolean;
  skip: number;
  /** Filas do SoundTouch (entrada, meio e saída), intercaladas, só o que está nelas. */
  fin: Float32Array;
  fmid: Float32Array;
  fout: Float32Array;
  /** Tamanho (quadros) de cada fila quando o estado foi tirado: a voz reserva o mesmo. */
  capIn: number;
  capMid: number;
  capOut: number;
  /** Próximo quadro do original que o filtro lê, e onde foi a última leitura. */
  srcPos: number;
  srcAt: number;
}

export interface StretchHead {
  /** Ponto da voz (amostras do original, como o offsetSamples da busca). */
  offset: number;
  /** Onde o SoundTouch começa a ler: offset menos o adiantamento (voiceLeadFrames). */
  from: number;
  /** Quadros de saída prontos. */
  frames: number;
  tempo: number;
  pitch: number;
  sr: number;
  /** Quadros do clipe (o fim dele muda o que o SoundTouch lê). */
  total: number;
  /** Saída pronta, em 32 bits: igual à da voz ao vivo, sem arredondar nem cortar pico. */
  left: Float32Array;
  right: Float32Array;
  state: HeadState;
}

export interface HeadInput {
  /** Áudio do original (16 bits) a partir do quadro `start`. Mono: right igual a left. */
  left: Int16Array;
  right: Int16Array;
  start: number;
  total: number;
  sr: number;
  tempo: number;
  pitch: number;
  offset: number;
  frames: number;
}

interface Fifo {
  vector: Float32Array;
  startIndex: number;
  frameCount: number;
}

/** O que o snapshot lê por dentro do SoundTouch (o .d.ts do vendor só descreve a parte pública). */
interface Inside {
  transposer: { slopeCount: number; prevSampleL: number; prevSampleR: number };
  stretch: { midBuffer: Float32Array | null; midBufferEmpty: boolean; skipFract: number; overlapLength: number };
  _inputBuffer: Fifo;
  _intermediateBuffer: Fifo;
  _outputBuffer: Fifo;
}

interface FilterInside {
  historyBufferSize: number;
  sourcePosition: number;
  _sourcePosition: number;
}

function fifoCopy(b: Fifo): Float32Array {
  const s = b.startIndex;
  return b.vector.slice(s, s + b.frameCount * 2);
}

/**
 * Faz o começo processado de um clipe a partir de `offset`, do jeito que a voz ao vivo faria (mesmo
 * SoundTouch, mesmos parâmetros, mesma leitura antes do ponto). null: o trecho dado não cobre o que
 * o SoundTouch precisou ler (quem chama lê mais e tenta de novo, ou deixa a pista ao vivo).
 */
export function renderStretchHead(input: HeadInput): StretchHead | null {
  const { left, right, start, total, sr, tempo, pitch, offset, frames } = input;
  if (!(frames > 0) || !(sr > 0) || offset < 0 || offset >= total) return null;
  const from = offset - voiceLeadFrames(sr, tempo, pitch);
  const len = Math.min(left.length, right.length);
  let missing = false;
  // a mesma leitura do ClipArraySource do processador: antes do clipe e depois do fim, silêncio
  // (também escreve a partir do quadro `at`, direto na fila de entrada do SoundTouch, como a voz)
  const source = {
    position: 0,
    writesAtOffset: true,
    extract(target: Float32Array, numFrames: number, position: number, at = 0): number {
      this.position = position;
      const available = Math.min(numFrames, Math.max(0, total + TAIL_PAD - position));
      let w = (at > 0 ? at : 0) * 2;
      for (let i = 0; i < available; i++, w += 2) {
        const p = position + i;
        if (p < 0 || p >= total) { target[w] = 0; target[w + 1] = 0; continue; }
        const j = p - start;
        if (j < 0 || j >= len) { missing = true; target[w] = 0; target[w + 1] = 0; continue; }
        target[w] = left[j] * INT16_SCALE;
        target[w + 1] = right[j] * INT16_SCALE;
      }
      return available;
    },
  };
  // mesma montagem da voz (Voice.buildFilter)
  const engine = new SoundTouch(sr);
  engine.stretch.setParameters(sr, 82, 28, 12);
  const filter = new SimpleFilter(source, engine);
  const fi = filter as unknown as FilterInside;
  fi.historyBufferSize = 0;
  engine.tempo = tempo;
  engine.pitch = pitch;
  source.position = from;
  fi.sourcePosition = from;

  const outL = new Float32Array(frames);
  const outR = new Float32Array(frames);
  const buf = new Float32Array(EXTRACT_FRAMES * 2);
  let done = 0;
  while (done < frames) {
    const want = Math.min(EXTRACT_FRAMES, frames - done);
    const got = filter.extract(buf, want);
    for (let i = 0; i < got; i++) {
      outL[done + i] = buf[i * 2];
      outR[done + i] = buf[i * 2 + 1];
    }
    done += got;
    // fim da fonte antes do trecho inteiro: a pista fica ao vivo (o fim do clipe é com ela)
    if (got < want || missing) return null;
  }
  const inside = engine as unknown as Inside;
  const st = inside.stretch;
  const tr = inside.transposer;
  const state: HeadState = {
    slope: tr.slopeCount,
    prevL: tr.prevSampleL,
    prevR: tr.prevSampleR,
    mid: st.midBuffer ? st.midBuffer.slice() : new Float32Array(0),
    midEmpty: !!st.midBufferEmpty,
    skip: st.skipFract,
    fin: fifoCopy(inside._inputBuffer),
    fmid: fifoCopy(inside._intermediateBuffer),
    fout: fifoCopy(inside._outputBuffer),
    capIn: inside._inputBuffer.vector.length >> 1,
    capMid: inside._intermediateBuffer.vector.length >> 1,
    capOut: inside._outputBuffer.vector.length >> 1,
    srcPos: fi._sourcePosition,
    srcAt: source.position,
  };
  // mono: as duas saídas são iguais (mesma entrada nos dois lados); guarda uma só
  let mono = left === right;
  if (mono) for (let i = 0; i < frames; i++) if (outL[i] !== outR[i]) { mono = false; break; }
  return { offset, from, frames, tempo, pitch, sr, total, left: outL, right: mono ? outL : outR, state };
}

/** Bytes que o começo ocupa (para o teto da memória). */
export function stretchHeadBytes(h: StretchHead): number {
  const s = h.state;
  return h.left.byteLength + (h.right === h.left ? 0 : h.right.byteLength)
    + s.mid.byteLength + s.fin.byteLength + s.fmid.byteLength + s.fout.byteLength;
}

/** Os blocos do começo (o worker devolve transferindo, sem cópia). */
export function stretchHeadBuffers(h: StretchHead): ArrayBuffer[] {
  const s = h.state;
  const arrays = [h.left, h.right, s.mid, s.fin, s.fmid, s.fout];
  const out: ArrayBuffer[] = [];
  for (const a of arrays) {
    const b = a.buffer;
    if (b instanceof ArrayBuffer && !out.includes(b)) out.push(b);
  }
  return out;
}

/**
 * O mesmo começo num bloco de memória compartilhada só (o reprodutor lê sem cópia nenhuma; ele
 * nunca escreve ali, então o mesmo começo serve a todas as largadas). Sem SharedArrayBuffer volta
 * como está.
 */
export function shareStretchHead(h: StretchHead): StretchHead {
  if (typeof SharedArrayBuffer === 'undefined') return h;
  const s = h.state;
  const parts = [h.left, h.right === h.left ? null : h.right, s.mid, s.fin, s.fmid, s.fout];
  let floats = 0;
  for (const p of parts) if (p) floats += p.length;
  const sab = new SharedArrayBuffer(Math.max(4, floats * 4));
  let at = 0;
  const put = (a: Float32Array): Float32Array => {
    const v = new Float32Array(sab, at * 4, a.length);
    v.set(a);
    at += a.length;
    return v;
  };
  const left = put(h.left);
  const right = h.right === h.left ? left : put(h.right);
  return {
    ...h,
    left,
    right,
    state: { ...s, mid: put(s.mid), fin: put(s.fin), fmid: put(s.fmid), fout: put(s.fout) },
  };
}
