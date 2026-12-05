/*
 * SoundTouch JS v0.3.0 audio processing library
 * Copyright (c) Olli Parviainen
 * Copyright (c) Ryan Berdeen
 * Copyright (c) Jakub Fiala
 * Copyright (c) Steve 'Cutter' Blades
 *
 * This library is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 2.1 of the License, or (at your option) any later version.
 *
 * This library is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public
 * License along with this library; if not, write to the Free Software
 * Foundation, Inc., 59 Temple Place, Suite 330, Boston, MA  02111-1307  USA
 */

class FifoSampleBuffer {
  constructor() {
    this._vector = new Float32Array();
    this._position = 0;
    this._frameCount = 0;
    this._v64 = null;
    this._v64src = null;
  }
  get vector() {
    return this._vector;
  }
  get position() {
    return this._position;
  }
  get startIndex() {
    return this._position * 2;
  }
  get frameCount() {
    return this._frameCount;
  }
  get endIndex() {
    return (this._position + this._frameCount) * 2;
  }
  // VS Stage: sem zerar o vetor. Nada lê fora de [position, position + frameCount) (a busca fina
  // não usa ponto antes do começo da fila, seekBestOverlapPositionStereoQuick), então a saída é a
  // mesma, bit a bit. A voz reaproveitada limpa o SoundTouch a cada busca, e as três filas dela já
  // cresceram (de 120 a 265 KB com o passo antecipado): zerar tudo custava de 1 a 5 ms por busca
  // com 87 pistas, na thread de áudio, antes de a busca soar.
  clear() {
    this._position = 0;
    this._frameCount = 0;
  }
  put(numFrames) {
    this._frameCount += numFrames;
  }
  // VS Stage: as cópias abaixo são laços simples em vez de set(subarray(...)). Cada subarray cria
  // um objeto novo, e isto roda várias vezes por sequência do WSOLA em cada pista, na thread de
  // áudio. Os valores copiados são os mesmos (float32 para float32, sem conta nenhuma).
  putSamples(samples, position, numFrames = 0) {
    position = position || 0;
    const sourceOffset = position * 2;
    if (!(numFrames >= 0)) {
      numFrames = (samples.length - sourceOffset) / 2;
    }
    const numSamples = numFrames * 2;
    this.ensureCapacity(numFrames + this._frameCount);
    const dest = this._vector;
    const destOffset = (this._position + this._frameCount) * 2;
    for (let i = 0; i < numSamples; i++) dest[destOffset + i] = samples[sourceOffset + i];
    this._frameCount += numFrames;
  }
  // VS Stage: vista de 64 bits do vetor, um quadro estéreo (os dois float32 juntos) por elemento,
  // para copiar quadros inteiros de uma fila para outra com metade das voltas e sem converter cada
  // amostra (os bits vão como estão). Refeita só quando o vetor muda (quando a fila cresce).
  frames64() {
    const v = this._vector;
    if (this._v64src !== v) {
      this._v64 = new Float64Array(v.buffer, v.byteOffset, v.length >> 1);
      this._v64src = v;
    }
    return this._v64;
  }
  putBuffer(buffer, position, numFrames = 0) {
    position = position || 0;
    if (!(numFrames >= 0)) {
      numFrames = buffer.frameCount - position;
    }
    // VS Stage: de uma fila para outra (o trecho da janela que o WSOLA passa direto para a saída,
    // ~2.800 quadros por sequência), quadro a quadro pela vista de 64 bits
    if (buffer instanceof FifoSampleBuffer && numFrames === (numFrames | 0) && (buffer._vector.byteOffset & 7) === 0 && (this._vector.byteOffset & 7) === 0) {
      this.ensureCapacity(numFrames + this._frameCount);
      const src = buffer.frames64();
      const dst = this.frames64();
      const s = buffer._position + position;
      const d = this._position + this._frameCount;
      for (let i = 0; i < numFrames; i++) dst[d + i] = src[s + i];
      this._frameCount += numFrames;
      return;
    }
    this.putSamples(buffer.vector, buffer.position + position, numFrames);
  }
  receive(numFrames) {
    if (!(numFrames >= 0) || numFrames > this._frameCount) {
      numFrames = this.frameCount;
    }
    this._frameCount -= numFrames;
    this._position += numFrames;
  }
  receiveSamples(output, numFrames = 0) {
    const numSamples = numFrames * 2;
    const src = this._vector;
    const sourceOffset = this._position * 2;
    for (let i = 0; i < numSamples; i++) output[i] = src[sourceOffset + i];
    this.receive(numFrames);
  }
  extract(output, position = 0, numFrames = 0) {
    const src = this._vector;
    const sourceOffset = (this._position + position) * 2;
    const numSamples = numFrames * 2;
    for (let i = 0; i < numSamples; i++) output[i] = src[sourceOffset + i];
  }
  ensureCapacity(numFrames = 0) {
    // VS Stage: Math.ceil em vez de parseInt (que vira texto a cada chamada na thread de áudio).
    const minLength = Math.ceil(numFrames * 2);
    if (this._vector.length < minLength) {
      const newVector = new Float32Array(minLength);
      newVector.set(this._vector.subarray(this.startIndex, this.endIndex));
      this._vector = newVector;
      this._position = 0;
    } else if (this._position * 2 + minLength > this._vector.length) {
      // VS Stage: só volta o conteúdo para o começo quando falta espaço no fim. Antes isto
      // movia a fila inteira a cada escrita (no preparo em segundo plano, com 22050 quadros de
      // histórico, eram 176 KB por pedaço). O tamanho da fila cresce nas mesmas horas de antes, e
      // nada lê antes do começo dela (seekBestOverlapPositionStereoQuick), então a saída é a mesma.
      this.rewind();
    }
  }
  ensureAdditionalCapacity(numFrames = 0) {
    this.ensureCapacity(this._frameCount + numFrames);
  }
  rewind() {
    if (this._position > 0) {
      this._vector.copyWithin(0, this._position * 2, (this._position + this._frameCount) * 2);
      this._position = 0;
    }
  }
}

class AbstractFifoSamplePipe {
  constructor(createBuffers) {
    if (createBuffers) {
      this._inputBuffer = new FifoSampleBuffer();
      this._outputBuffer = new FifoSampleBuffer();
    } else {
      this._inputBuffer = this._outputBuffer = null;
    }
  }
  get inputBuffer() {
    return this._inputBuffer;
  }
  set inputBuffer(inputBuffer) {
    this._inputBuffer = inputBuffer;
  }
  get outputBuffer() {
    return this._outputBuffer;
  }
  set outputBuffer(outputBuffer) {
    this._outputBuffer = outputBuffer;
  }
  clear() {
    this._inputBuffer.clear();
    this._outputBuffer.clear();
  }
}

class RateTransposer extends AbstractFifoSamplePipe {
  constructor(createBuffers) {
    super(createBuffers);
    this.reset();
    this._rate = 1;
  }
  set rate(rate) {
    this._rate = rate;
  }
  reset() {
    this.slopeCount = 0;
    this.prevSampleL = 0;
    this.prevSampleR = 0;
  }
  clear() {
    super.clear();
    this.reset();
  }
  clone() {
    const result = new RateTransposer();
    result.rate = this._rate;
    return result;
  }
  process() {
    const numFrames = this._inputBuffer.frameCount;
    this._outputBuffer.ensureAdditionalCapacity(numFrames / this._rate + 1);
    const numFramesOutput = this.transpose(numFrames);
    this._inputBuffer.receive();
    this._outputBuffer.put(numFramesOutput);
  }
  // VS Stage: as mesmas contas, na mesma ordem, com a fração e os vetores em variáveis locais (antes
  // cada amostra lia e gravava this.slopeCount e passava pelos getters das filas).
  transpose(numFrames = 0) {
    if (numFrames === 0) {
      return 0;
    }
    const inBuf = this._inputBuffer;
    const outBuf = this._outputBuffer;
    const src = inBuf._vector;
    const srcOffset = inBuf._position * 2;
    const dest = outBuf._vector;
    const destOffset = (outBuf._position + outBuf._frameCount) * 2;
    const rate = this._rate;
    const prevL = this.prevSampleL;
    const prevR = this.prevSampleR;
    let slope = this.slopeCount;
    let used = 0;
    let w = destOffset;
    while (slope < 1.0) {
      dest[w] = (1.0 - slope) * prevL + slope * src[srcOffset];
      dest[w + 1] = (1.0 - slope) * prevR + slope * src[srcOffset + 1];
      w += 2;
      slope += rate;
    }
    slope -= 1.0;
    if (numFrames !== 1) {
      const lastUsed = numFrames - 1;
      out: while (true) {
        while (slope > 1.0) {
          slope -= 1.0;
          used = used + 1;
          if (used >= lastUsed) {
            break out;
          }
        }
        const srcIndex = srcOffset + 2 * used;
        dest[w] = (1.0 - slope) * src[srcIndex] + slope * src[srcIndex + 2];
        dest[w + 1] = (1.0 - slope) * src[srcIndex + 1] + slope * src[srcIndex + 3];
        w += 2;
        slope += rate;
      }
    }
    this.slopeCount = slope;
    this.prevSampleL = src[srcOffset + 2 * numFrames - 2];
    this.prevSampleR = src[srcOffset + 2 * numFrames - 1];
    return (w - destOffset) >> 1;
  }
}

class FilterSupport {
  constructor(pipe) {
    this._pipe = pipe;
  }
  get pipe() {
    return this._pipe;
  }
  get inputBuffer() {
    return this._pipe.inputBuffer;
  }
  get outputBuffer() {
    return this._pipe.outputBuffer;
  }
  fillInputBuffer(
  ) {
    throw new Error('fillInputBuffer() not overridden');
  }
  // VS Stage: enche a entrada só com o que uma sequência do WSOLA precisa. Antes eram 16384
  // quadros de uma vez, o que juntava 4 a 5 sequências num único bloco de 128 amostras da
  // thread de áudio (e todas as faixas no mesmo bloco). A saída é a mesma: cada sequência lê
  // os mesmos quadros, só o trabalho fica repartido em pedaços menores.
  inputTarget() {
    const pipe = this._pipe;
    const stretch = pipe && (pipe.stretch || pipe);
    const req = stretch && stretch.sampleReq > 0 ? stretch.sampleReq : 8192;
    // sempre acima do que o stretch pede, senão ele nunca processaria
    return Math.max(4096, Math.ceil(req) + 256);
  }
  fillOutputBuffer(numFrames = 0) {
    while (this.outputBuffer.frameCount < numFrames) {
      const target = this.inputTarget();
      // nunca negativo: o andamento pode mudar com sobra maior que o novo alvo na entrada
      const numInputFrames = Math.max(0, target - this.inputBuffer.frameCount);
      const got = this.fillInputBuffer(numInputFrames);
      if (this.inputBuffer.frameCount < target) {
        // fim da fonte: processa o último pedaço, para o final da música nunca ficar preso
        // na entrada (com o pedaço menor, a sobra do fim poderia ser maior que o silêncio extra)
        if (got > 0) this._pipe.process();
        break;
      }
      this._pipe.process();
    }
  }
  clear() {
    this._pipe.clear();
  }
}

const noop = function () {
  return;
};

class SimpleFilter extends FilterSupport {
  constructor(sourceSound, pipe, callback = noop) {
    super(pipe);
    this.callback = callback;
    this.sourceSound = sourceSound;
    this.historyBufferSize = 22050;
    this._sourcePosition = 0;
    this.outputBufferPosition = 0;
    this._position = 0;
  }
  get position() {
    return this._position;
  }
  set position(position) {
    if (position > this._position) {
      throw new RangeError('New position may not be greater than current position');
    }
    const newOutputBufferPosition = this.outputBufferPosition - (this._position - position);
    if (newOutputBufferPosition < 0) {
      throw new RangeError('New position falls outside of history buffer');
    }
    this.outputBufferPosition = newOutputBufferPosition;
    this._position = position;
  }
  get sourcePosition() {
    return this._sourcePosition;
  }
  set sourcePosition(sourcePosition) {
    this.clear();
    this._sourcePosition = sourcePosition;
  }
  onEnd() {
    this.callback();
  }
  fillInputBuffer(numFrames = 0) {
    const source = this.sourceSound;
    if (source.writesAtOffset) {
      // VS Stage: fonte que aceita o ponto de escrita (4º argumento, em quadros) escreve direto no
      // fim da fila de entrada, sem o bloco do meio e sem a cópia dele para a fila (uma sequência
      // inteira de entrada a menos para copiar). Os quadros que entram na fila são os mesmos.
      const inBuf = this.inputBuffer;
      inBuf.ensureCapacity(inBuf._frameCount + numFrames);
      const numFramesExtracted = source.extract(inBuf._vector, numFrames, this._sourcePosition, inBuf._position + inBuf._frameCount);
      this._sourcePosition += numFramesExtracted;
      const got = Math.max(0, Math.min(numFrames, numFramesExtracted));
      inBuf._frameCount += got;
      return got;
    }
    // VS Stage: reaproveita o mesmo bloco (só cresce) em vez de criar um novo a cada leitura,
    // para não alimentar o coletor de lixo na thread de áudio. Só os quadros lidos são copiados.
    const need = numFrames * 2;
    if (!this._fillBuffer || this._fillBuffer.length < need) this._fillBuffer = new Float32Array(need);
    const samples = this._fillBuffer;
    const numFramesExtracted = this.sourceSound.extract(samples, numFrames, this._sourcePosition);
    this._sourcePosition += numFramesExtracted;
    const got = Math.max(0, Math.min(numFrames, numFramesExtracted));
    this.inputBuffer.putSamples(samples, 0, got);
    return got;
  }
  extract(target, numFrames = 0) {
    this.fillOutputBuffer(this.outputBufferPosition + numFrames);
    const numFramesExtracted = Math.min(numFrames, this.outputBuffer.frameCount - this.outputBufferPosition);
    this.outputBuffer.extract(target, this.outputBufferPosition, numFramesExtracted);
    const currentFrames = this.outputBufferPosition + numFramesExtracted;
    this.outputBufferPosition = Math.min(this.historyBufferSize, currentFrames);
    this.outputBuffer.receive(Math.max(currentFrames - this.historyBufferSize, 0));
    this._position += numFramesExtracted;
    return numFramesExtracted;
  }
  // VS Stage: o mesmo que extract, mas já separado em esquerdo e direito (a partir de `at`), lido
  // direto da fila de saída. Antes a voz copiava para um bloco intercalado e depois separava: uma
  // cópia a mais por bloco de 128 quadros em cada pista. Devolve os quadros escritos.
  extractPlanar(left, right, at, numFrames) {
    this.fillOutputBuffer(this.outputBufferPosition + numFrames);
    const ob = this.outputBuffer;
    const numFramesExtracted = Math.min(numFrames, ob._frameCount - this.outputBufferPosition);
    const v = ob._vector;
    let r = (ob._position + this.outputBufferPosition) * 2;
    for (let i = 0; i < numFramesExtracted; i++) {
      left[at + i] = v[r];
      right[at + i] = v[r + 1];
      r += 2;
    }
    const currentFrames = this.outputBufferPosition + numFramesExtracted;
    this.outputBufferPosition = Math.min(this.historyBufferSize, currentFrames);
    ob.receive(Math.max(currentFrames - this.historyBufferSize, 0));
    this._position += numFramesExtracted;
    return numFramesExtracted;
  }
  handleSampleData(event) {
    this.extract(event.data, 4096);
  }
  clear() {
    super.clear();
    this.outputBufferPosition = 0;
  }
}

const USE_AUTO_SEQUENCE_LEN = 0;
const DEFAULT_SEQUENCE_MS = USE_AUTO_SEQUENCE_LEN;
const USE_AUTO_SEEKWINDOW_LEN = 0;
const DEFAULT_SEEKWINDOW_MS = USE_AUTO_SEEKWINDOW_LEN;
const DEFAULT_OVERLAP_MS = 8;
const _SCAN_OFFSETS = [[124, 186, 248, 310, 372, 434, 496, 558, 620, 682, 744, 806, 868, 930, 992, 1054, 1116, 1178, 1240, 1302, 1364, 1426, 1488, 0], [-100, -75, -50, -25, 25, 50, 75, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [-20, -15, -10, -5, 5, 10, 15, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [-4, -3, -2, -1, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]];
const AUTOSEQ_TEMPO_LOW = 0.25;
const AUTOSEQ_TEMPO_TOP = 4.0;
const AUTOSEQ_AT_MIN = 125.0;
const AUTOSEQ_AT_MAX = 50.0;
const AUTOSEQ_K = (AUTOSEQ_AT_MAX - AUTOSEQ_AT_MIN) / (AUTOSEQ_TEMPO_TOP - AUTOSEQ_TEMPO_LOW);
const AUTOSEQ_C = AUTOSEQ_AT_MIN - AUTOSEQ_K * AUTOSEQ_TEMPO_LOW;
const AUTOSEEK_AT_MIN = 25.0;
const AUTOSEEK_AT_MAX = 15.0;
const AUTOSEEK_K = (AUTOSEEK_AT_MAX - AUTOSEEK_AT_MIN) / (AUTOSEQ_TEMPO_TOP - AUTOSEQ_TEMPO_LOW);
const AUTOSEEK_C = AUTOSEEK_AT_MIN - AUTOSEEK_K * AUTOSEQ_TEMPO_LOW;
// VS Stage: a correlação da busca, fora da classe e só com vetores e números (sempre os mesmos tipos,
// o JIT otimiza uma vez e não volta atrás). A conta e a ordem das somas são as de antes
// (calculateCrossCorrelationStereo), então o resultado é o mesmo, bit a bit. Antes ela lia a fila
// pela instância a cada chamada; com a instância mudando de forma entre as vozes, o código otimizado
// era descartado e o laço rodava sem otimizar, criando um número na memória a cada soma: no
// processador com 40 pistas eram ~11 mil coletas de memória por rodada e blocos de até 60 ms.
const crossCorrelationStereo = function (mixing, mixingPosition, compare, calcLength) {
  let correlation = 0;
  for (let i = 2; i < calcLength; i = i + 2) {
    const mixingOffset = i + mixingPosition;
    correlation += mixing[mixingOffset] * compare[i] + mixing[mixingOffset + 1] * compare[i + 1];
  }
  return correlation;
};
class Stretch extends AbstractFifoSamplePipe {
  constructor(createBuffers) {
    super(createBuffers);
    this._quickSeek = true;
    this.midBufferDirty = false;
    this.midBuffer = null;
    // VS Stage: "midBuffer vazio" era midBuffer === null. O bloco agora fica depois do clear (a voz
    // reaproveitada na busca limpa o SoundTouch a cada clique) e só esta marca diz que ele precisa
    // ser preenchido de novo com o começo da entrada: mesma saída, sem bloco novo por pista.
    this.midBufferEmpty = true;
    this.overlapLength = 0;
    this.autoSeqSetting = true;
    this.autoSeekSetting = true;
    this._tempo = 1;
    this.setParameters(44100, DEFAULT_SEQUENCE_MS, DEFAULT_SEEKWINDOW_MS, DEFAULT_OVERLAP_MS);
  }
  clear() {
    super.clear();
    this.clearMidBuffer();
  }
  clearMidBuffer() {
    this.midBufferDirty = false;
    this.midBufferEmpty = true;
    if (this.refMidBuffer) {
      this.refMidBuffer.fill(0);
    }
    this.skipFract = 0;
  }
  setParameters(sampleRate, sequenceMs, seekWindowMs, overlapMs) {
    if (sampleRate > 0) {
      this.sampleRate = sampleRate;
    }
    if (overlapMs > 0) {
      this.overlapMs = overlapMs;
    }
    if (sequenceMs > 0) {
      this.sequenceMs = sequenceMs;
      this.autoSeqSetting = false;
    } else {
      this.autoSeqSetting = true;
    }
    if (seekWindowMs > 0) {
      this.seekWindowMs = seekWindowMs;
      this.autoSeekSetting = false;
    } else {
      this.autoSeekSetting = true;
    }
    this.calculateSequenceParameters();
    this.calculateOverlapLength(this.overlapMs);
    this.tempo = this._tempo;
  }
  set tempo(newTempo) {
    let intskip;
    this._tempo = newTempo;
    this.calculateSequenceParameters();
    this.nominalSkip = this._tempo * (this.seekWindowLength - this.overlapLength);
    this.skipFract = 0;
    intskip = Math.floor(this.nominalSkip + 0.5);
    this.sampleReq = Math.max(intskip + this.overlapLength, this.seekWindowLength) + this.seekLength;
  }
  get tempo() {
    return this._tempo;
  }
  get inputChunkSize() {
    return this.sampleReq;
  }
  get outputChunkSize() {
    return this.overlapLength + Math.max(0, this.seekWindowLength - 2 * this.overlapLength);
  }
  calculateOverlapLength(overlapInMsec = 0) {
    let newOvl;
    newOvl = this.sampleRate * overlapInMsec / 1000;
    newOvl = newOvl < 16 ? 16 : newOvl;
    newOvl -= newOvl % 8;
    this.overlapLength = newOvl;
    this.refMidBuffer = new Float32Array(this.overlapLength * 2);
    this.midBuffer = new Float32Array(this.overlapLength * 2);
    this.midBufferEmpty = false;
  }
  checkLimits(x, mi, ma) {
    return x < mi ? mi : x > ma ? ma : x;
  }
  calculateSequenceParameters() {
    let seq;
    let seek;
    if (this.autoSeqSetting) {
      seq = AUTOSEQ_C + AUTOSEQ_K * this._tempo;
      seq = this.checkLimits(seq, AUTOSEQ_AT_MAX, AUTOSEQ_AT_MIN);
      this.sequenceMs = Math.floor(seq + 0.5);
    }
    if (this.autoSeekSetting) {
      seek = AUTOSEEK_C + AUTOSEEK_K * this._tempo;
      seek = this.checkLimits(seek, AUTOSEEK_AT_MAX, AUTOSEEK_AT_MIN);
      this.seekWindowMs = Math.floor(seek + 0.5);
    }
    this.seekWindowLength = Math.floor(this.sampleRate * this.sequenceMs / 1000);
    this.seekLength = Math.floor(this.sampleRate * this.seekWindowMs / 1000);
  }
  set quickSeek(enable) {
    this._quickSeek = enable;
  }
  clone() {
    const result = new Stretch();
    result.tempo = this._tempo;
    result.setParameters(this.sampleRate, this.sequenceMs, this.seekWindowMs, this.overlapMs);
    return result;
  }
  seekBestOverlapPosition() {
    return this._quickSeek ? this.seekBestOverlapPositionStereoQuick() : this.seekBestOverlapPositionStereo();
  }
  seekBestOverlapPositionStereo() {
    let bestOffset;
    let bestCorrelation;
    let correlation;
    let i = 0;
    this.preCalculateCorrelationReferenceStereo();
    bestOffset = 0;
    bestCorrelation = Number.MIN_VALUE;
    for (; i < this.seekLength; i = i + 1) {
      correlation = this.calculateCrossCorrelationStereo(2 * i, this.refMidBuffer);
      if (correlation > bestCorrelation) {
        bestCorrelation = correlation;
        bestOffset = i;
      }
    }
    return bestOffset;
  }
  // VS Stage: a busca rápida é onde o SoundTouch gasta mais (44 correlações de 576 quadros por
  // sequência). Os vetores e o começo da fila são lidos uma vez por sequência e a correlação é a
  // função crossCorrelationStereo (mesma conta, mesma ordem: o resultado é o mesmo, bit a bit).
  // Ponto negativo (a busca fina em volta do 0, quando nenhuma correlação grossa foi positiva) que
  // começaria antes da fila não entra: antes ele lia o que sobrava de outra leitura antes do começo
  // da fila (ou undefined, que dava NaN e podia levar NaN para a saída na sobreposição).
  seekBestOverlapPositionStereoQuick() {
    this.preCalculateCorrelationReferenceStereo();
    const mixing = this._inputBuffer._vector;
    const base = this._inputBuffer._position * 2;
    const ref = this.refMidBuffer;
    const calcLength = 2 * this.overlapLength;
    const seekLength = this.seekLength;
    let bestCorrelation = Number.MIN_VALUE;
    let bestOffset = 0;
    let correlationOffset = 0;
    for (let scanCount = 0; scanCount < 4; scanCount = scanCount + 1) {
      const row = _SCAN_OFFSETS[scanCount];
      for (let j = 0; row[j]; j = j + 1) {
        const tempOffset = correlationOffset + row[j];
        if (tempOffset >= seekLength) {
          break;
        }
        if (tempOffset < 0) {
          continue;
        }
        const correlation = crossCorrelationStereo(mixing, base + 2 * tempOffset, ref, calcLength);
        if (correlation > bestCorrelation) {
          bestCorrelation = correlation;
          bestOffset = tempOffset;
        }
      }
      correlationOffset = bestOffset;
    }
    return bestOffset;
  }
  preCalculateCorrelationReferenceStereo() {
    const n = this.overlapLength;
    const ref = this.refMidBuffer;
    const mid = this.midBuffer;
    for (let i = 0; i < n; i = i + 1) {
      const temp = i * (n - i);
      const context = i * 2;
      ref[context] = mid[context] * temp;
      ref[context + 1] = mid[context + 1] * temp;
    }
  }
  calculateCrossCorrelationStereo(mixingPosition, compare) {
    const mixing = this._inputBuffer.vector;
    mixingPosition += this._inputBuffer.startIndex;
    let correlation = 0;
    let i = 2;
    const calcLength = 2 * this.overlapLength;
    let mixingOffset;
    for (; i < calcLength; i = i + 2) {
      mixingOffset = i + mixingPosition;
      correlation += mixing[mixingOffset] * compare[i] + mixing[mixingOffset + 1] * compare[i + 1];
    }
    return correlation;
  }
  overlap(overlapPosition) {
    this.overlapStereo(2 * overlapPosition);
  }
  overlapStereo(inputPosition) {
    const inBuf = this._inputBuffer;
    const outBuf = this._outputBuffer;
    const input = inBuf._vector;
    inputPosition += inBuf._position * 2;
    const output = outBuf._vector;
    const outputPosition = (outBuf._position + outBuf._frameCount) * 2;
    const mid = this.midBuffer;
    const n = this.overlapLength;
    const frameScale = 1 / n;
    for (let i = 0; i < n; i = i + 1) {
      const tempFrame = (n - i) * frameScale;
      const fi = i * frameScale;
      const context = 2 * i;
      const inputOffset = context + inputPosition;
      const outputOffset = context + outputPosition;
      output[outputOffset] = input[inputOffset] * fi + mid[context] * tempFrame;
      output[outputOffset + 1] = input[inputOffset + 1] * fi + mid[context + 1] * tempFrame;
    }
  }
  process() {
    let offset;
    let temp;
    let overlapSkip;
    if (this.midBufferEmpty) {
      if (this._inputBuffer.frameCount < this.overlapLength) {
        return;
      }
      if (!this.midBuffer || this.midBuffer.length !== this.overlapLength * 2) this.midBuffer = new Float32Array(this.overlapLength * 2);
      this._inputBuffer.receiveSamples(this.midBuffer, this.overlapLength);
      this.midBufferEmpty = false;
    }
    while (this._inputBuffer.frameCount >= this.sampleReq) {
      offset = this.seekBestOverlapPosition();
      this._outputBuffer.ensureAdditionalCapacity(this.overlapLength);
      this.overlap(Math.floor(offset));
      this._outputBuffer.put(this.overlapLength);
      temp = this.seekWindowLength - 2 * this.overlapLength;
      if (temp > 0) {
        this._outputBuffer.putBuffer(this._inputBuffer, offset + this.overlapLength, temp);
      }
      const start = this._inputBuffer.startIndex + 2 * (offset + this.seekWindowLength - this.overlapLength);
      const src = this._inputBuffer._vector;
      const mid = this.midBuffer;
      const midLen = 2 * this.overlapLength;
      for (let k = 0; k < midLen; k++) mid[k] = src[start + k];
      this.skipFract += this.nominalSkip;
      overlapSkip = Math.floor(this.skipFract);
      this.skipFract -= overlapSkip;
      this._inputBuffer.receive(overlapSkip);
    }
  }
}

const testFloatEqual = function (a, b) {
  return (a > b ? a - b : b - a) > 1e-10;
};

class SoundTouch {
  constructor() {
    this.transposer = new RateTransposer(false);
    this.stretch = new Stretch(false);
    this._inputBuffer = new FifoSampleBuffer();
    this._intermediateBuffer = new FifoSampleBuffer();
    this._outputBuffer = new FifoSampleBuffer();
    this._rate = 0;
    this._tempo = 0;
    this.virtualPitch = 1.0;
    this.virtualRate = 1.0;
    this.virtualTempo = 1.0;
    this.calculateEffectiveRateAndTempo();
  }
  clear() {
    this.transposer.clear();
    this.stretch.clear();
  }
  clone() {
    const result = new SoundTouch();
    result.rate = this.rate;
    result.tempo = this.tempo;
    return result;
  }
  get rate() {
    return this._rate;
  }
  set rate(rate) {
    this.virtualRate = rate;
    this.calculateEffectiveRateAndTempo();
  }
  set rateChange(rateChange) {
    this._rate = 1.0 + 0.01 * rateChange;
  }
  get tempo() {
    return this._tempo;
  }
  set tempo(tempo) {
    this.virtualTempo = tempo;
    this.calculateEffectiveRateAndTempo();
  }
  set tempoChange(tempoChange) {
    this.tempo = 1.0 + 0.01 * tempoChange;
  }
  set pitch(pitch) {
    this.virtualPitch = pitch;
    this.calculateEffectiveRateAndTempo();
  }
  set pitchOctaves(pitchOctaves) {
    this.pitch = Math.exp(0.69314718056 * pitchOctaves);
    this.calculateEffectiveRateAndTempo();
  }
  set pitchSemitones(pitchSemitones) {
    this.pitchOctaves = pitchSemitones / 12.0;
  }
  get inputBuffer() {
    return this._inputBuffer;
  }
  get outputBuffer() {
    return this._outputBuffer;
  }
  calculateEffectiveRateAndTempo() {
    const previousTempo = this._tempo;
    const previousRate = this._rate;
    this._tempo = this.virtualTempo / this.virtualPitch;
    this._rate = this.virtualRate * this.virtualPitch;
    if (testFloatEqual(this._tempo, previousTempo)) {
      this.stretch.tempo = this._tempo;
    }
    if (testFloatEqual(this._rate, previousRate)) {
      this.transposer.rate = this._rate;
    }
    if (this._rate > 1.0) {
      if (this._outputBuffer != this.transposer.outputBuffer) {
        this.stretch.inputBuffer = this._inputBuffer;
        this.stretch.outputBuffer = this._intermediateBuffer;
        this.transposer.inputBuffer = this._intermediateBuffer;
        this.transposer.outputBuffer = this._outputBuffer;
      }
    } else {
      if (this._outputBuffer != this.stretch.outputBuffer) {
        this.transposer.inputBuffer = this._inputBuffer;
        this.transposer.outputBuffer = this._intermediateBuffer;
        this.stretch.inputBuffer = this._intermediateBuffer;
        this.stretch.outputBuffer = this._outputBuffer;
      }
    }
  }
  process() {
    if (this._rate > 1.0) {
      this.stretch.process();
      this.transposer.process();
    } else {
      this.transposer.process();
      this.stretch.process();
    }
  }
}

class WebAudioBufferSource {
  constructor(buffer) {
    this.buffer = buffer;
    this._position = 0;
  }
  get dualChannel() {
    return this.buffer.numberOfChannels > 1;
  }
  get position() {
    return this._position;
  }
  set position(value) {
    this._position = value;
  }
  extract(target, numFrames = 0, position = 0) {
    this.position = position;
    let left = this.buffer.getChannelData(0);
    let right = this.dualChannel ? this.buffer.getChannelData(1) : this.buffer.getChannelData(0);
    let i = 0;
    for (; i < numFrames; i++) {
      target[i * 2] = left[i + position];
      target[i * 2 + 1] = right[i + position];
    }
    return Math.min(numFrames, left.length - position);
  }
}

const getWebAudioNode = function (context, filter, sourcePositionCallback = noop, bufferSize = 4096) {
  const node = context.createScriptProcessor(bufferSize, 2, 2);
  const samples = new Float32Array(bufferSize * 2);
  node.onaudioprocess = event => {
    let left = event.outputBuffer.getChannelData(0);
    let right = event.outputBuffer.getChannelData(1);
    let framesExtracted = filter.extract(samples, bufferSize);
    sourcePositionCallback(filter.sourcePosition);
    if (framesExtracted === 0) {
      filter.onEnd();
    }
    let i = 0;
    for (; i < framesExtracted; i++) {
      left[i] = samples[i * 2];
      right[i] = samples[i * 2 + 1];
    }
  };
  return node;
};

const pad = function (n, width, z) {
  z = z || '0';
  n = n + '';
  return n.length >= width ? n : new Array(width - n.length + 1).join(z) + n;
};
const minsSecs = function (secs) {
  const mins = Math.floor(secs / 60);
  const seconds = secs - mins * 60;
  return `${mins}:${pad(parseInt(seconds), 2)}`;
};

const onUpdate = function (sourcePosition) {
  const currentTimePlayed = this.timePlayed;
  const sampleRate = this.sampleRate;
  this.sourcePosition = sourcePosition;
  this.timePlayed = sourcePosition / sampleRate;
  if (currentTimePlayed !== this.timePlayed) {
    const timePlayed = new CustomEvent('play', {
      detail: {
        timePlayed: this.timePlayed,
        formattedTimePlayed: this.formattedTimePlayed,
        percentagePlayed: this.percentagePlayed
      }
    });
    this._node.dispatchEvent(timePlayed);
  }
};
class PitchShifter {
  constructor(context, buffer, bufferSize, onEnd = noop) {
    this._soundtouch = new SoundTouch();
    const source = new WebAudioBufferSource(buffer);
    this.timePlayed = 0;
    this.sourcePosition = 0;
    this._filter = new SimpleFilter(source, this._soundtouch, onEnd);
    this._node = getWebAudioNode(context, this._filter, sourcePostion => onUpdate.call(this, sourcePostion), bufferSize);
    this.tempo = 1;
    this.rate = 1;
    this.duration = buffer.duration;
    this.sampleRate = context.sampleRate;
    this.listeners = [];
  }
  get formattedDuration() {
    return minsSecs(this.duration);
  }
  get formattedTimePlayed() {
    return minsSecs(this.timePlayed);
  }
  get percentagePlayed() {
    return 100 * this._filter.sourcePosition / (this.duration * this.sampleRate);
  }
  set percentagePlayed(perc) {
    this._filter.sourcePosition = parseInt(perc * this.duration * this.sampleRate);
    this.sourcePosition = this._filter.sourcePosition;
    this.timePlayed = this.sourcePosition / this.sampleRate;
  }
  get node() {
    return this._node;
  }
  set pitch(pitch) {
    this._soundtouch.pitch = pitch;
  }
  set pitchSemitones(semitone) {
    this._soundtouch.pitchSemitones = semitone;
  }
  set rate(rate) {
    this._soundtouch.rate = rate;
  }
  set tempo(tempo) {
    this._soundtouch.tempo = tempo;
  }
  connect(toNode) {
    this._node.connect(toNode);
  }
  disconnect() {
    this._node.disconnect();
  }
  on(eventName, cb) {
    this.listeners.push({
      name: eventName,
      cb: cb
    });
    this._node.addEventListener(eventName, event => cb(event.detail));
  }
  off(eventName = null) {
    let listeners = this.listeners;
    if (eventName) {
      listeners = listeners.filter(e => e.name === eventName);
    }
    listeners.forEach(e => {
      this._node.removeEventListener(e.name, event => e.cb(event.detail));
    });
  }
}

export { AbstractFifoSamplePipe, PitchShifter, RateTransposer, SimpleFilter, SoundTouch, Stretch, WebAudioBufferSource, getWebAudioNode };
//# sourceMappingURL=soundtouch.js.map
