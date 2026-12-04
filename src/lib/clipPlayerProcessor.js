// Processor do AudioWorklet que toca cada clipe. Roda na thread de áudio: este arquivo é
// juntado ao SoundTouch num script clássico (sem imports) por clipPlayerWorklet.ts e também
// é carregado direto pelos testes (tests/clipPlayer.test.mjs).
//
// O áudio de um clipe chega aos poucos: o tamanho total (total) é conhecido desde o início e
// os trechos já recebidos ficam em ranges. Um trecho que ainda não chegou toca como silêncio
// SEM parar o relógio da faixa — a faixa nunca atrasa em relação às outras e o fim de um
// trecho parcial nunca é confundido com o fim do clipe ("ended" só sai no fim de verdade).

// O áudio chega em 16 bits (inteiros) para ocupar metade da memória. Pelo tamanho do elemento,
// não por instanceof: o pedaço pode vir de outro contexto (testes) e continua valendo.
function sampleScale(arr) {
  return arr && arr.BYTES_PER_ELEMENT === 2 ? 1 / 32767 : 1;
}

const TAIL_PAD = 16384 * 2;
// No BPM original (só tom alterado) a faixa precisa cair junto da bateria. O SoundTouch adianta o
// áudio (primeira sobreposição guardada + passo dentro da janela): a voz ao vivo lê do original esse
// tanto antes, em amostras do original. Com o BPM alterado, a leitura fica como sempre foi.
function liveLeadFrames(sr, tempo, pitch) {
  if (Math.abs(tempo - 1) >= 1e-4) return 0;
  const stretch = tempo / pitch;
  const ms = (12 + 35 * (1 - stretch)) * (pitch < 1 ? pitch : 1);
  return Math.max(0, Math.round((ms * sr) / 1000));
}
// Com o BPM alterado, a voz ao vivo também lê antes do ponto: o SoundTouch adianta a saída e o click
// remontado está na grade. É a conta nominal (em amostras do original); quando o áudio preparado chega,
// vale o adiantamento medido em cada faixa (leadFrames).
function tempoLeadFrames(sr, tempo, pitch) {
  if (Math.abs(tempo - 1) < 1e-4) return 0;
  const stretch = tempo / pitch;
  const ms = (12 + 35 * (1 - stretch)) * (pitch < 1 ? pitch : 1);
  return Math.round((ms * sr) / 1000);
}
// Fade-out da posição antiga numa busca com a música tocando (~5 ms a 48 kHz).
const SEEK_FADE_OUT_FRAMES = 256;
// Atraso de largada que vale descontar: abaixo disso é arredondamento do relógio (meio bloco).
const LATE_TOLERANCE_S = 0.0015;
const LATE_REPORT_S = 0.01;
// Largada armada (reprodutor por faixa): pista cujo clipe só entra a mais disto do ponto de Play
// arma sem esperar o áudio (o leitor antecipado traz o trecho dela bem antes da hora).
const ARM_FAR_S = 2;
// Largada armada cuja hora já passou (ou está a menos de um bloco) quando a thread de áudio vê a
// ordem: a thread de áudio parou e voltou correndo. Em vez de pular o áudio que ela perdeu, a
// largada inteira passa para agora + esta folga, todas as pistas juntas, e o motor acerta o relógio.
const LAUNCH_RESCUE_S = 0.02;
const LAUNCH_MIN_AHEAD_S = 0.003;
// Largada decidida aqui (relógio de 48 bytes, trackPlayer.ts): quando todas as pistas esperadas
// confirmaram o áudio da largada (ou o prazo venceu), o primeiro nó que roda marca a hora no começo
// do bloco que fica LAUNCH_AHEAD_QUANTA blocos à frente. Todos os nós veem a decisão antes dessa
// hora, então nenhuma pista pula áudio na largada e a tela não precisa esperar confirmação nenhuma.
const LAUNCH_AHEAD_QUANTA = 2;

/** Hora real de uma largada pedida para `at`, vista agora (`now`) pela thread de áudio. */
function resolveLaunchAt(at, now) {
  return at - now < LAUNCH_MIN_AHEAD_S ? now + LAUNCH_RESCUE_S : at;
}

// ---------- pré-aquecimento do SoundTouch dividido entre os blocos ----------
//
// Cada voz com SoundTouch precisa de alguns blocos de trabalho (até 512 quadros por bloco) antes de
// soar. Numa troca de música, 80 pistas faziam isso no MESMO bloco: a thread de áudio parava
// ~100 ms (o som travava e depois "acelerava e voltava"). Todos os reprodutores rodam na mesma
// thread e enxergam esta conta: por bloco, só PUMP_BUDGET vozes que ainda não precisam soar
// pré-aquecem. Voz que entra em menos de PUMP_URGENT_S sempre pré-aquece.
const PUMP_BUDGET = 3;
const PUMP_URGENT_S = 0.1;
let pumpQuantum = -1;
let pumpLeft = 0;
function takePump() {
  const q = typeof currentFrame === 'number' ? currentFrame : currentTime;
  if (q !== pumpQuantum) { pumpQuantum = q; pumpLeft = PUMP_BUDGET; }
  if (pumpLeft <= 0) return false;
  pumpLeft--;
  return true;
}

// ---------- dados do clipe (compartilhados por todas as vozes do reprodutor) ----------
//
// O áudio fica numa tabela de pedaços de tamanho fixo (por canal, um Int16Array por índice de
// pedaço; vazio = ainda não chegou). Nada do tamanho da música inteira é criado: cada pedaço
// nasce só quando o áudio dele chega, e um trecho que cobre o pedaço inteiro é guardado como
// está (sem cópia). Mesmo valor de SLOT_FRAMES em audioStreamer.ts (o envio já sai alinhado).
const SLOT_SHIFT = 14;
const SLOT_FRAMES = 1 << SLOT_SHIFT;
const SLOT_MASK = SLOT_FRAMES - 1;

function slotCount(total) {
  return total > 0 ? ((total + SLOT_MASK) >> SLOT_SHIFT) : 0;
}

// Tabela vazia para `total` quadros (só os ponteiros, um por pedaço).
function emptySlots(total) {
  const n = slotCount(total);
  const a = new Array(n);
  for (let i = 0; i < n; i++) a[i] = null;
  return a;
}

// Áudio contínuo (opções do reprodutor, 'extend', 'rendered') visto como tabela de pedaços:
// cada pedaço é um subarray do mesmo bloco, sem copiar nada.
function sliceSlots(arr, total) {
  const n = Math.max(slotCount(total), slotCount(arr.length));
  const a = new Array(n);
  for (let c = 0; c < n; c++) {
    const s = c << SLOT_SHIFT;
    if (s >= arr.length) { a[c] = null; continue; }
    const e = Math.min(arr.length, s + SLOT_FRAMES);
    a[c] = s === 0 && e === arr.length ? arr : arr.subarray(s, e);
  }
  return a;
}

function makeData(left, right, total, ranges) {
  const l = left || null;
  const t = Math.max(0, typeof total === 'number' ? total | 0 : (l ? l.length : 0));
  const mono = !l || !right || right === l;
  const slotsL = l ? sliceSlots(l, t) : emptySlots(t);
  return {
    left: slotsL,
    right: mono ? slotsL : sliceSlots(right, t),
    // memória compartilhada (sharedClipStore.ts): o bloco inteiro, lido direto (sem tabela)
    flatL: null,
    flatR: null,
    mono,
    scale: l ? sampleScale(l) : 1 / 32767,
    slotFrames: SLOT_FRAMES,
    total: t,
    // trechos recebidos, ordenados e sem sobreposição: [[início, fim), ...]
    ranges: ranges || (l && l.length > 0 ? [[0, Math.min(l.length, t)]] : []),
  };
}

// Pedaço c pronto para receber cópia de len quadros (criado na hora, ou aumentado se o que havia
// era o fim curto de um áudio contínuo).
function ownSlot(slots, c, len) {
  const cur = slots[c];
  if (cur && cur.length >= len) return cur;
  const fresh = new Int16Array(len);
  if (cur) fresh.set(cur.length > len ? cur.subarray(0, len) : cur);
  slots[c] = fresh;
  return fresh;
}

// [s, e) já está inteiro nos trechos recebidos.
function hasRange(data, s, e) {
  if (data.ready) {
    for (let c = s >> SLOT_SHIFT; c <= (e - 1) >> SLOT_SHIFT; c++) if (Atomics.load(data.ready, c) !== 1) return false;
    return e > s;
  }
  const rs = data.ranges;
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (s < r[0]) return false;
    if (s < r[1]) return e <= r[1];
  }
  return false;
}

// Guarda um trecho recebido [offset, offset + n) na tabela. O pedaço coberto inteiro fica com a
// referência do trecho (subarray, sem cópia); só a ponta que cobre parte de um pedaço é copiada,
// para um pedaço criado agora. Roda ao receber a mensagem, nunca no bloco de som.
function putPiece(data, offset, left, right) {
  // bloco compartilhado: quem escreve é a tela, direto nele (trecho por mensagem não se mistura)
  if (!left || data.flatL) return false;
  const total = data.total;
  const s0 = Math.max(0, offset | 0);
  const end = Math.min(total, (offset | 0) + left.length);
  if (end <= s0) return false;
  const r = right || left;
  const base = offset | 0;
  if (data.ranges.length === 0) data.scale = sampleScale(left);
  let p = s0;
  while (p < end) {
    const c = p >> SLOT_SHIFT;
    const cs = c << SLOT_SHIFT;
    const ce = Math.min(total, cs + SLOT_FRAMES);
    const stop = Math.min(end, ce);
    const a = p - base;
    const b = stop - base;
    if (p === cs && stop === ce) {
      data.left[c] = a === 0 && b === left.length ? left : left.subarray(a, b);
      if (!data.mono) data.right[c] = a === 0 && b === r.length ? r : r.subarray(a, b);
    } else if (!(data.left[c] && hasRange(data, p, stop))) {
      // ponta: copia para dentro do pedaço (o que já tinha chegado nele continua lá)
      ownSlot(data.left, c, ce - cs).set(left.subarray(a, b), p - cs);
      if (!data.mono) ownSlot(data.right, c, ce - cs).set(r.subarray(a, b), p - cs);
    }
    p = stop;
  }
  addRange(data, s0, end);
  return true;
}

// Copia [p, p + n) (já recebido) para outL/outR a partir de `at`, pedaço a pedaço, sem criar nada.
// Pedaço ausente ou curto demais vira silêncio (nunca NaN na saída).
function copyPlanar(d, p, n, outL, outR, at) {
  const k = d.scale;
  const fL = d.flatL;
  if (fL) {
    // bloco compartilhado inteiro: quem chama só pede trecho já marcado como escrito (spanAt)
    const fR = d.flatR || fL;
    for (let j = 0; j < n; j++) {
      outL[at + j] = fL[p + j] * k;
      outR[at + j] = fR[p + j] * k;
    }
    return;
  }
  const Ls = d.left;
  const Rs = d.right;
  let i = 0;
  while (i < n) {
    const q = p + i;
    const c = q >> SLOT_SHIFT;
    const o = q & SLOT_MASK;
    let run = SLOT_FRAMES - o;
    if (run > n - i) run = n - i;
    const L = Ls[c];
    const R = Rs[c] || L;
    let ok = 0;
    if (L && R) {
      ok = Math.min(run, L.length - o, R.length - o);
      if (ok < 0) ok = 0;
      const base = at + i;
      for (let j = 0; j < ok; j++) {
        outL[base + j] = L[o + j] * k;
        outR[base + j] = R[o + j] * k;
      }
    }
    for (let j = ok; j < run; j++) { outL[at + i + j] = 0; outR[at + i + j] = 0; }
    i += run;
  }
}

// O mesmo, intercalado (esquerdo, direito, ...) como o SoundTouch lê.
function copyInterleaved(d, p, n, target, at) {
  const k = d.scale;
  const fL = d.flatL;
  if (fL) {
    const fR = d.flatR || fL;
    let w = at * 2;
    for (let j = 0; j < n; j++) {
      target[w++] = fL[p + j] * k;
      target[w++] = fR[p + j] * k;
    }
    return;
  }
  const Ls = d.left;
  const Rs = d.right;
  let i = 0;
  while (i < n) {
    const q = p + i;
    const c = q >> SLOT_SHIFT;
    const o = q & SLOT_MASK;
    let run = SLOT_FRAMES - o;
    if (run > n - i) run = n - i;
    const L = Ls[c];
    const R = Rs[c] || L;
    let ok = 0;
    if (L && R) {
      ok = Math.min(run, L.length - o, R.length - o);
      if (ok < 0) ok = 0;
      let w = (at + i) * 2;
      for (let j = 0; j < ok; j++) {
        target[w++] = L[o + j] * k;
        target[w++] = R[o + j] * k;
      }
    }
    for (let j = ok; j < run; j++) { target[(at + i + j) * 2] = 0; target[(at + i + j) * 2 + 1] = 0; }
    i += run;
  }
}

// Uma amostra (para testes e diagnóstico): canal 0 esquerdo, 1 direito.
function sampleAt(data, i, channel) {
  if (data.flatL) {
    const f = channel ? (data.flatR || data.flatL) : data.flatL;
    return i >= 0 && i < f.length ? f[i] : 0;
  }
  const slots = channel ? data.right : data.left;
  const s = slots[i >> SLOT_SHIFT];
  return s ? s[i & SLOT_MASK] : 0;
}

// Junta o trecho na lista no lugar (sem montar lista nova): roda na thread de áudio a cada
// 'append', e lixo criado ali vira coleta de memória no meio do som.
function addRange(data, start, end) {

  if (end <= start) return;
  const rs = data.ranges;
  let i = 0;
  while (i < rs.length && rs[i][1] < start) i++;
  if (i === rs.length || rs[i][0] > end) {
    // não encosta em nenhum: abre espaço e insere
    for (let k = rs.length; k > i; k--) rs[k] = rs[k - 1];
    rs[i] = [start, end];
    return;
  }
  const r = rs[i];
  if (start < r[0]) r[0] = start;
  if (end > r[1]) r[1] = end;
  let j = i + 1;
  while (j < rs.length && rs[j][0] <= r[1]) {
    if (rs[j][1] > r[1]) r[1] = rs[j][1];
    j++;
  }
  const cut = j - i - 1;
  if (cut > 0) {
    for (let k = i + 1; k + cut < rs.length; k++) rs[k] = rs[k + cut];
    rs.length -= cut;
  }
}

// Resposta de spanAt reaproveitada: é chamada a cada bloco de 128 amostras de cada faixa, e um
// objeto novo por chamada enchia a memória da thread de áudio (a coleta dava engasgo). Quem chama
// lê os campos na hora, antes de chamar de novo.
const SPAN = { filled: false, until: 0 };

// Até onde a posição p continua do mesmo jeito: com dados (filled) ou sem dados ainda.
// Memória compartilhada (sharedClipStore.ts): um aviso por pedaço, escrito pela tela. A resposta
// vai até onde os pedaços seguintes continuam iguais (no máximo SHARED_SPAN_SLOTS à frente).
const SHARED_SPAN_SLOTS = 32;
function spanAt(data, p) {
  const rd = data.ready;
  if (rd) {
    const c = p >> SLOT_SHIFT;
    const filled = Atomics.load(rd, c) === 1;
    const last = Math.min(rd.length - 1, c + SHARED_SPAN_SLOTS);
    let e = c + 1;
    while (e < last && (Atomics.load(rd, e) === 1) === filled) e++;
    SPAN.filled = filled;
    SPAN.until = Math.min(data.total, e << SLOT_SHIFT);
    return SPAN;
  }
  const rs = data.ranges;
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (p < r[0]) { SPAN.filled = false; SPAN.until = r[0]; return SPAN; }
    if (p < r[1]) { SPAN.filled = true; SPAN.until = r[1]; return SPAN; }
  }
  SPAN.filled = false;
  SPAN.until = data.total;
  return SPAN;
}

// Áudio já processado em segundo plano (contínuo, transferido): a tabela de pedaços é montada uma
// vez aqui, e cada voz nova só aponta para ela.
function makeRendered(left, right, tempo, pitch, partial, validFrames, leadFrames) {
  const r = right || left;
  const slotsL = sliceSlots(left, left.length);
  return {
    slotsL,
    slotsR: r === left ? slotsL : sliceSlots(r, left.length),
    scale: sampleScale(left),
    length: left.length,
    tempo, pitch, partial, validFrames,
    // quanto este áudio sai adiantado (quadros dele): a voz lê esse tanto antes para o som cair na grade
    leadFrames: leadFrames | 0,
  };
}

function isComplete(data) {
  if (data.ready) return Atomics.load(data.ready, data.ready.length - 1) === 1;
  return data.ranges.length === 1 && data.ranges[0][0] === 0 && data.ranges[0][1] >= data.total;
}

class ClipArraySource {
  constructor(data) {
    this.data = data;
    this.position = 0;
    this.starved = false;
  }
  // Silêncio extra no fim: o SoundTouch só processa blocos cheios e cortava o final da música.
  extract(target, numFrames, position) {
    this.position = position;
    this.starved = false;
    const d = this.data;
    const n = d.total;
    const available = Math.min(numFrames, Math.max(0, n + TAIL_PAD - position));
    let i = 0;
    // antes do começo do clipe (a voz lê um pouco antes para compensar o SoundTouch): silêncio
    for (; i < available && position + i < 0; i++) { target[i * 2] = 0; target[i * 2 + 1] = 0; }
    while (i < available) {
      const p = position + i;
      if (p >= n) {
        for (; i < available; i++) { target[i * 2] = 0; target[i * 2 + 1] = 0; }
        break;
      }
      const span = spanAt(d, p);
      const stop = Math.min(available, span.until - position);
      if (span.filled) {
        copyInterleaved(d, p, stop - i, target, i);
        i = stop;
      } else {
        this.starved = true;
        for (; i < stop; i++) { target[i * 2] = 0; target[i * 2 + 1] = 0; }
      }
    }
    return available;
  }
}

// Uma "voz" é uma leitura independente do clipe a partir de uma posição.
// Ter duas permite pré-aquecer o início do loop enquanto o fim ainda toca.
// Com BPM e afinação no original, a voz lê o áudio direto (sem SoundTouch).
class Voice {
  constructor(data, sr, tempo, pitch, offset, primeTarget, forceProcess) {
    this.forceProcess = !!forceProcess;
    this.data = data;
    this.sr = sr;
    this.tempo = tempo || 1;
    this.pitch = pitch || 1;
    this.pos = Math.min(data.total, Math.max(0, offset | 0));
    this.filter = null;
    this.engine = null;
    this.source = null;
    this.primeTarget = primeTarget;
    this.primeL = new Float32Array(primeTarget);
    this.primeR = new Float32Array(primeTarget);
    this.primeFill = 0;
    this.primeReadPos = 0;
    this.primed = true;
    this.drained = false;
    this.starved = false;
    // já saiu som desta voz (só então ela precisa de fade-out ao ser trocada)
    this.heard = false;
    // silêncio antes do primeiro quadro (áudio preparado entrando na grade logo no começo do clipe)
    this.hold = 0;
    this.scratch = new Float32Array(1024);
    if (!this.isBypass()) this.buildFilter();
  }
  get length() {
    return this.data.total;
  }
  isBypass() {
    return !this.forceProcess && Math.abs(this.tempo - 1) < 1e-6 && Math.abs(this.pitch - 1) < 1e-6;
  }
  buildFilter() {
    this.engine = new SoundTouch(this.sr);
    // mesmas janelas do preparo em segundo plano: menos som metálico em música
    this.engine.stretch.setParameters(this.sr, 82, 28, 12);
    this.engine.tempo = this.tempo;
    this.engine.pitch = this.pitch;
    this.source = new ClipArraySource(this.data);
    const from = this.pos - this.leadFrames();
    this.source.position = from;
    this.filter = new SimpleFilter(this.source, this.engine);
    // A posição do filtro nunca volta (busca e salto criam outra voz): sem histórico guardado,
    // a fila de saída fica pequena e cada cópia interna do SoundTouch move menos dados.
    this.filter.historyBufferSize = 0;
    this.filter.sourcePosition = from;
    this.primeFill = 0;
    this.primeReadPos = 0;
    this.primed = false;
  }
  leadFrames() {
    return liveLeadFrames(this.sr, this.tempo, this.pitch) + tempoLeadFrames(this.sr, this.tempo, this.pitch);
  }
  setParams(tempo, pitch, process) {
    const leadBefore = this.leadFrames();
    if (typeof process === 'boolean') this.forceProcess = process;
    if (typeof tempo === 'number') this.tempo = tempo;
    if (typeof pitch === 'number') this.pitch = pitch;
    if (this.isBypass()) {
      if (this.filter) {
        this.pos = Math.max(0, Math.min(this.length, this.source.position));
        this.filter = null;
        this.engine = null;
        this.source = null;
        this.primeFill = 0;
        this.primeReadPos = 0;
        this.primed = true;
      }
      return;
    }
    if (!this.filter) {
      this.buildFilter();
      return;
    }
    // ainda sem soar: a leitura recomeça no ponto certo para o andamento novo
    if (!this.heard && this.leadFrames() !== leadBefore) {
      this.buildFilter();
      return;
    }
    this.engine.tempo = this.tempo;
    this.engine.pitch = this.pitch;
  }
  // Leitura direta: a posição sempre anda junto com o relógio, tenha ou não chegado o dado.
  readDirect(outL, outR, start, count) {
    if (this.hold > 0) {
      const h = Math.min(this.hold, count);
      for (let i = 0; i < h; i++) { outL[start + i] = 0; outR[start + i] = 0; }
      this.hold -= h;
      start += h;
      count -= h;
      if (count <= 0) return;
    }
    const d = this.data;
    const avail = Math.max(0, Math.min(count, d.total - this.pos));
    let i = 0;
    while (i < avail) {
      const p = this.pos + i;
      const span = spanAt(d, p);
      const stop = Math.min(avail, span.until - this.pos);
      if (span.filled) {
        copyPlanar(d, p, stop - i, outL, outR, start + i);
        i = stop;
      } else {
        this.starved = true;
        for (; i < stop; i++) { outL[start + i] = 0; outR[start + i] = 0; }
      }
    }
    for (let j = avail; j < count; j++) {
      outL[start + j] = 0;
      outR[start + j] = 0;
    }
    this.pos += avail;
    if (this.pos >= d.total) this.drained = true;
  }
  // O SoundTouch lê à frente: só pré-aquece quando o trecho da largada já chegou, senão o
  // silêncio de "ainda não chegou" ficaria guardado no começo da faixa.
  // O pump faria algum trabalho agora (há SoundTouch e o áudio da posição dele já chegou)?
  canPump() {
    if (this.primed || !this.filter) return false;
    const at = Math.max(0, this.source.position);
    return at >= this.length || spanAt(this.data, at).filled;
  }
  pump() {
    if (this.primed || !this.filter) return;
    const at = Math.max(0, this.source.position);
    if (at < this.length && !spanAt(this.data, at).filled) return;
    const chunk = Math.min(this.primeTarget - this.primeFill, 512);
    if (chunk > 0) {
      const got = this.filter.extract(this.scratch, chunk);
      for (let i = 0; i < got; i++) {
        this.primeL[this.primeFill + i] = this.scratch[i * 2];
        this.primeR[this.primeFill + i] = this.scratch[i * 2 + 1];
      }
      this.primeFill += got;
      if (got === 0 && this.source.position >= this.length) this.primed = true;
    }
    if (this.primeFill >= this.primeTarget) this.primed = true;
  }
  read(outL, outR, start, count) {
    if (!this.filter) {
      this.readDirect(outL, outR, start, count);
      return;
    }
    let pos = start;
    const end = start + count;
    const avail = this.primeFill - this.primeReadPos;
    if (avail > 0) {
      const take = Math.min(avail, count);
      for (let i = 0; i < take; i++) {
        outL[pos + i] = this.primeL[this.primeReadPos + i];
        outR[pos + i] = this.primeR[this.primeReadPos + i];
      }
      this.primeReadPos += take;
      pos += take;
    }
    if (pos < end) {
      const needed = end - pos;
      if (this.scratch.length < needed * 2) this.scratch = new Float32Array(needed * 2);
      const got = this.filter.extract(this.scratch, needed);
      for (let i = 0; i < needed; i++) {
        outL[pos + i] = i < got ? this.scratch[i * 2] : 0;
        outR[pos + i] = i < got ? this.scratch[i * 2 + 1] : 0;
      }
      if (got === 0 && this.source.position >= this.length) this.drained = true;
    }
    // o SoundTouch busca o áudio em blocos à frente: vale o que faltou na última busca
    if (this.source.starved) this.starved = true;
  }
}

// Tudo o que é de um clipe (dados, vozes, saltos, fades e avisos), sem depender do nó do
// AudioWorklet: o reprodutor abaixo é só a casca que liga isto à porta e ao bloco de som.
// options é o mesmo processorOptions; post(msg) manda a mensagem pela porta.
class ClipLane {
  constructor(options, post) {
    const o = options || {};
    this.post = post;
    this.data = makeData(o.left, o.right || o.left, typeof o.totalFrames === 'number' ? o.totalFrames : undefined);
    this.sr = o.sampleRate;
    this.tempo = o.tempo || 1;
    this.pitch = o.pitch || 1;
    this.processAll = !!o.process;
    this.primeTarget = (o.primeTargetFrames | 0) || 2048;
    // Nasce em modo idle: só silêncio até receber ordem de largada.
    this.startTime = Number.POSITIVE_INFINITY;
    this.stopped = false;
    this.endedPosted = false;
    this.readyPosted = false;
    this.loadedPosted = isComplete(this.data);
    this.underrun = false;
    // Começo já processado (só os primeiros segundos): vale até validFrames; depois o motor troca para o áudio inteiro.
    this.rendered = o.renderedLeft ? makeRendered(o.renderedLeft, o.renderedRight, o.renderedTempo, o.renderedPitch, true, o.renderedValidFrames | 0, o.renderedLeadFrames) : null;
    // ponto (no áudio original) de onde a voz principal começa: base para descontar largada atrasada
    this.voiceOffset = o.offsetSamples | 0;
    this.voice = this.makeVoice(this.voiceOffset);
    this.fadeInTotal = (o.fadeInFrames | 0) || 0;
    this.fadeInDone = 0;
    this.jump = null;
    // salto de loop que espera uma troca de BPM/tom já marcada: entra na vaga quando ela acontecer
    this.nextJump = null;
    this.fadeOutVoice = null;
    this.fadeOutTotal = 0;
    this.fadeOutDone = 0;
    this.fadeOutGain = 1;
    this.tmpL = new Float32Array(128);
    this.tmpR = new Float32Array(128);
    // lado direito descartável quando a saída é mono: criado uma vez, não a cada bloco
    this.monoR = new Float32Array(128);
    // voz e posição no começo do bloco: dizem a folga que havia quando faltou dado
    this.quantumVoice = null;
    this.quantumPos = 0;

    // maior pico entregue desde a última pergunta do motor (conferência do Play, playerCheck.ts)
    this.peakOut = 0;
    this.runs = 0;

    // Largada armada (só o reprodutor por faixa usa): a pista espera em silêncio, avisa 'armed'
    // quando o áudio do ponto de largada já está nela, e só recebe a hora depois que todas as
    // pistas da música confirmaram (launchAt). armDelay: quanto depois da hora da música ela entra.
    this.armGen = typeof o.arm === 'number' ? o.arm | 0 : 0;
    this.armDelay = typeof o.armDelay === 'number' && o.armDelay > 0 ? o.armDelay : 0;
    // avisa 'started' quando soar pela primeira vez depois da largada (conferência do motor)
    this.reportStart = false;
    this.lateLaunch = false;
  }

  // Pronta para largar: a voz pré-aqueceu e o áudio do ponto de largada já chegou. Clipe que entra
  // bem depois do ponto de Play (ou já acabou) não precisa esperar o áudio.
  armedNow() {
    const v = this.voice;
    if (!v) return false;
    // entra bem depois da largada: pré-aquece mais perto da hora dela, sem segurar as outras
    if (this.armDelay > ARM_FAR_S) return true;
    if (!v.primed) return false;
    if (v.rendered) return true;
    const d = this.data;
    if (!d || this.voiceOffset >= d.total) return true;
    if (v.filter) return true;
    return hasRange(d, this.voiceOffset, Math.min(d.total, this.voiceOffset + this.primeTarget));
  }

  // Armada (ou já largada) para entrar bem depois da largada e ainda a mais de ARM_FAR_S da hora
  // dela, com o 'armed' já dado: só espera, como a pista parada. Com SoundTouch ela confirma sem
  // pré-aquecer (o pré-aquecimento só começa ARM_FAR_S antes da hora, farPump), e sem esta conta
  // ficava rodando o caminho inteiro a cada bloco até lá: numa música com 64 falas do Maestro e
  // BPM ou tom mudado, dezenas de pistas caladas trabalhando a música inteira.
  farIdle(now) {
    return this.readyPosted && this.armDelay > ARM_FAR_S && this.startTime - now > ARM_FAR_S;
  }

  // Hora da largada (a mesma para todas as pistas da música). A ordem nunca chega atrasada a uma
  // pista armada: a hora só é marcada depois de todas confirmarem. Se chegar (a própria thread de
  // áudio parou), a pista entra adiantada como rede de segurança e o aviso sai como 'launch'.
  // fallback: pista que não ficou pronta a tempo e entra agora, alinhada às outras.
  launchAt(t, fallback) {
    this.armGen = 0;
    this.startTime = t + this.armDelay;
    this.reportStart = true;
    if (!this.voice || this.voice.heard || this.lateBy(this.startTime) <= 0) return;
    this.lateLaunch = !fallback;
    this.catchUpLateStart();
    this.lateLaunch = false;
  }

  handleMessage(d) {
    if (this.stopped) return;
    if (d.type === 'ping') {
      const v = this.voice;
      try {
        this.post({
          type: 'pong', round: d.round, peak: this.peakOut, runs: this.runs, now: currentTime,
          startIn: Number.isFinite(this.startTime) ? this.startTime - currentTime : null,
          primed: !!(v && v.primed), drained: !!(v && v.drained), underrun: this.underrun,
          total: this.data ? this.data.total : 0, filled: v ? this.filledFrom(v, this.readPos(v)) : 0,
        });
      } catch (e) {}
      this.peakOut = 0;
      this.runs = 0;
      return;
    }
    if (d.dropPartial && this.rendered && this.rendered.partial) this.rendered = null;
    // O áudio inteiro chegou de uma vez: o começo carregado antes é o início dele, então a leitura segue sem corte.
    // Vira a tabela de pedaços por subarray, sem copiar.
    if (d.type === 'extend') {
      const left = d.left;
      this.replaceData(left, d.right || left, typeof d.total === 'number' ? d.total : left.length, [[0, left.length]]);
      return;
    }
    // Áudio novo deste reprodutor: só o total, se é estéreo e os trechos que já vêm junto
    // (o da largada). A tabela nasce vazia; nada do tamanho da música é criado.
    // Formato antigo (left/right do tamanho total + ranges) continua aceito.
    if (d.type === 'stream') {
      if (d.left) {
        this.replaceData(d.left, d.right || d.left, d.total, (d.ranges || []).map((r) => [r[0], r[1]]));
        return;
      }
      if (d.shared) {
        const t = Math.max(0, d.total | 0);
        const mono = d.shared.right === d.shared.left;
        // Lido direto do bloco compartilhado: antes uma tabela com uma vista por pedaço (1.300
        // vistas numa faixa de 4 min) nascia aqui, na thread de áudio, para cada pista da troca;
        // com 85 pistas a thread de áudio parava ~100 ms e a largada atrasava junto.
        const tL = Math.min(t, d.shared.left.length);
        const tR = mono ? tL : Math.min(t, d.shared.right.length);
        this.adoptData({ left: null, right: null, flatL: d.shared.left, flatR: mono ? null : d.shared.right, mono, scale: 1 / 32767, slotFrames: SLOT_FRAMES, total: Math.min(t, tL, tR), ranges: [], ready: d.shared.ready });
        this.afterDataChange();
        return;
      }
      this.resetData(d.total, d.stereo === false);
      const ps = d.pieces;
      if (ps) for (let i = 0; i < ps.length; i++) putPiece(this.data, ps[i].offset, ps[i].left, ps[i].right);
      this.afterDataChange();
      return;
    }
    // Mais um trecho do áudio chegou: a referência fica guardada (o trecho veio transferido).
    if (d.type === 'append') {
      const data = this.data;
      if (!putPiece(data, d.offset, d.left, d.right)) return;
      if (!this.loadedPosted && isComplete(data)) {
        this.loadedPosted = true;
        try { this.post({ type: 'loaded' }); } catch (e) {}
      }
      return;
    }
    // Pista guardada depois do Stop (só no reprodutor por faixa, onde pista sem voz não roda): solta
    // as vozes e fica calada, sem hora, com o áudio guardado. Antes ia uma busca silenciosa, que
    // criava e pré-aquecia uma voz nova (SoundTouch) em todas as pistas no mesmo bloco, à toa: o
    // próximo Play já manda a busca dele.
    if (d.type === 'park') {
      this.voice = null;
      this.jump = null;
      this.nextJump = null;
      this.fadeOutVoice = null;
      this.armGen = 0;
      this.armDelay = 0;
      this.startTime = Number.POSITIVE_INFINITY;
      this.readyPosted = false;
      this.endedPosted = false;
      this.underrun = false;
      this.reportStart = false;
      return;
    }
    if (d.type === 'seek') {
      // A busca deve aplicar o andamento e tom do ponto de destino antes de criar a voz.
      if (typeof d.tempo === 'number') this.tempo = d.tempo;
      if (typeof d.pitch === 'number') this.pitch = d.pitch;
      if (typeof d.process === 'boolean') this.processAll = d.process;
      this.dropStaleRendered();
      // Música tocando: a voz que soava sai num fade curto em vez de ser cortada seca (o corte
      // de uma amostra para a outra dava estalo no PA em todas as faixas ao mesmo tempo).
      const prev = this.voice;
      const prevAudible = !!prev && prev.heard && !prev.drained && this.startTime <= currentTime;
      // Ganho em que a voz trocada estava soando: se ela ainda entrava em fade-in (busca logo
      // depois de outra busca, ou no meio de um cruzamento), o fade-out parte desse ganho, não de 1.
      let prevGain = this.fadeInDone < this.fadeInTotal ? this.fadeInDone / this.fadeInTotal : 1;
      // Um fade-out ainda em andamento (cruzamento de loop, de BPM/tom ou de outra busca) é
      // trocado por este: o ganho que faltava dele entra na conta, para o nível somado seguir
      // de onde estava, sem subir e sem cair de uma amostra para a outra.
      const fo = this.fadeOutVoice;
      if (prevAudible && fo && !fo.drained && this.fadeOutDone < this.fadeOutTotal) {
        prevGain += this.fadeOutGain * (1 - this.fadeOutDone / this.fadeOutTotal);
      }
      this.voiceOffset = d.offsetSamples | 0;
      this.voice = this.makeVoice(this.voiceOffset);
      this.jump = null;
      this.nextJump = null;
      this.readyPosted = false;
      this.endedPosted = false;
      this.underrun = false;
      this.fadeInTotal = (d.fadeInFrames | 0) || this.fadeInTotal || 1024;
      this.fadeInDone = 0;
      // Busca armada (troca de música no reprodutor por faixa): fica em silêncio, sem hora, até
      // a largada (launchAt). Busca comum desarma.
      this.armGen = typeof d.arm === 'number' ? d.arm | 0 : 0;
      this.armDelay = this.armGen && typeof d.armDelay === 'number' && d.armDelay > 0 ? d.armDelay : 0;
      this.reportStart = false;
      if (typeof d.startTime === 'number') this.startTime = d.startTime;
      if (d.silent === true || this.armGen) this.startTime = Number.POSITIVE_INFINITY;
      else this.catchUpLateStart();
      // Se a voz trocada nem chegou a soar (duas buscas seguidas), o fade-out em andamento continua.
      if (prevAudible) this.startSeekFadeOut(prev, prevGain);
      return;
    }
    if (d.type === 'jump') {
      let resumeAt = typeof d.resumeAt === 'number' ? d.resumeAt : d.at;
      let offset = d.offsetSamples | 0;
      // ordem que chegou depois da hora: a voz nova entra já adiantada pelo atraso
      const late = this.lateBy(resumeAt);
      const resumeOriginal = resumeAt;
      if (late > 0) { offset += this.lateFrames(late); resumeAt = currentTime; this.noteLate(late); }
      const entry = {
        at: d.at,
        resumeAt,
        crossfade: Math.max(1, d.crossfadeFrames | 0),
        // entrando atrasada no meio do som, a voz nova também precisa de rampa (senão estala)
        fadeIn: offset > 0 && (late > 0 || resumeOriginal <= d.at),
        voice: this.makeVoice(offset),
      };
      // uma troca de BPM/tom já marcada não pode ser apagada: o salto fica na fila, logo atrás dela
      if (d.afterRetime && this.jump && this.jump.at <= d.at) this.nextJump = entry;
      else { this.jump = entry; this.nextJump = null; }
      return;
    }
    // Áudio já processado em segundo plano: as próximas vozes só leem, sem SoundTouch ao vivo.
    if (d.type === 'rendered') {
      this.rendered = makeRendered(d.left, d.right, d.tempo, d.pitch, false, d.left.length, d.leadFrames);
      return;
    }
    // Troca BPM/tom de todas as faixas no mesmo instante, a partir da mesma posição.
    if (d.type === 'retime') {
      if (typeof d.tempo === 'number') this.tempo = d.tempo;
      if (typeof d.pitch === 'number') this.pitch = d.pitch;
      if (typeof d.process === 'boolean') this.processAll = d.process;
      this.dropStaleRendered();
      let at = d.at;
      let offset = d.offsetSamples | 0;
      const late = this.lateBy(at);
      if (late > 0) { offset += this.lateFrames(late); at = currentTime; this.noteLate(late); }
      this.jump = {
        at,
        resumeAt: at,
        crossfade: Math.max(1, d.crossfadeFrames | 0),
        fadeIn: true,
        voice: this.makeVoice(offset),
      };
      this.nextJump = null;
      return;
    }
    if (d.type === 'cancelJump') {
      this.jump = null;
      this.nextJump = null;
      return;
    }
    if (typeof d.tempo === 'number') this.tempo = d.tempo;
    if (typeof d.pitch === 'number') this.pitch = d.pitch;
    if (typeof d.process === 'boolean') this.processAll = d.process;
    if (typeof d.tempo === 'number' || typeof d.pitch === 'number' || typeof d.process === 'boolean') {
      this.dropStaleRendered();
      if (this.voice) this.voice = this.retuneVoice(this.voice, d);
      if (this.jump) this.jump.voice = this.retuneVoice(this.jump.voice, d);
      if (this.nextJump) this.nextJump.voice = this.retuneVoice(this.nextJump.voice, d);
      if (this.fadeOutVoice) {
        if (this.fadeOutVoice.rendered) this.fadeOutVoice = null;
        else this.fadeOutVoice.setParams(d.tempo, d.pitch, d.process);
      }
    }
    if (typeof d.startTime === 'number') {
      this.startTime = d.startTime;
      this.catchUpLateStart();
    }
    if (d.type === 'stop') this.release();
  }

  // Quanto (s) a hora marcada já passou quando a ordem chegou aqui.
  lateBy(t) {
    if (typeof t !== 'number' || !Number.isFinite(t)) return 0;
    const late = currentTime - t;
    return late > LATE_TOLERANCE_S ? late : 0;
  }

  // Segundos de atraso em amostras do áudio original (com BPM alterado, o original anda tempo vezes).
  lateFrames(late) {
    return Math.round(late * this.sr * (this.tempo || 1));
  }

  // A ordem de largada chegou depois da hora marcada (Play com muitos reprodutores sendo criados
  // de uma vez, a tela ocupada): antes a faixa começava do ponto pedido AGORA e ficava atrasada em
  // relação às outras até o próximo Play. Agora ela entra adiantada pelo atraso, no tempo certo.
  catchUpLateStart() {
    if (!this.voice || this.voice.heard) return;
    const late = this.lateBy(this.startTime);
    if (late <= 0) return;
    this.voice = this.makeVoice(this.voiceOffset + this.lateFrames(late));
    this.startTime = currentTime;
    // entra no meio do som: um fade curto evita o estalo
    if (!this.fadeInTotal || this.fadeInTotal < 256) { this.fadeInTotal = 256; this.fadeInDone = 0; }
    this.noteLate(late);
  }

  // Para o diário: só atraso que dá para ouvir (arraste de clipe tocando sempre chega um pouco atrasado).
  noteLate(late) {
    if (late < LATE_REPORT_S) return;
    // launch: a hora de uma largada armada chegou atrasada (só se a thread de áudio parou)
    try { this.post(this.lateLaunch ? { type: 'late', ms: Math.round(late * 1000), launch: true } : { type: 'late', ms: Math.round(late * 1000) }); } catch (e) {}
  }

  // Troca o áudio de todas as vozes ao mesmo tempo: elas leem o mesmo objeto de dados.
  replaceData(left, right, total, ranges) {
    const t = Math.max(0, total | 0);
    const fresh = makeData(left, right || left, t, []);
    this.adoptData(fresh);
    for (const r of ranges) addRange(this.data, Math.max(0, r[0]), Math.min(t, r[1]));
    this.afterDataChange();
  }

  // Tabela vazia para `total` quadros; os trechos chegam depois (putPiece).
  resetData(total, mono) {
    const t = Math.max(0, total | 0);
    const slotsL = emptySlots(t);
    this.adoptData({ left: slotsL, right: mono ? slotsL : emptySlots(t), mono: !!mono, scale: 1 / 32767, slotFrames: SLOT_FRAMES, total: t, ranges: [] });
  }

  // Copia os campos para o objeto que as vozes já leem (não troca o objeto).
  adoptData(fresh) {
    const data = this.data;
    data.left = fresh.left;
    data.right = fresh.right;
    data.flatL = fresh.flatL || null;
    data.flatR = fresh.flatR || null;
    data.mono = fresh.mono;
    data.scale = fresh.scale;
    data.slotFrames = fresh.slotFrames;
    data.total = fresh.total;
    data.ranges = fresh.ranges;
    // só o 'stream' por memória compartilhada traz ready; os outros caminhos voltam às listas
    data.ready = fresh.ready || null;
  }

  afterDataChange() {
    const data = this.data;
    this.loadedPosted = isComplete(data);
    for (const v of [this.voice, this.jump && this.jump.voice, this.nextJump && this.nextJump.voice, this.fadeOutVoice]) {
      if (v && !v.rendered && !v.filter && v.drained && v.pos < v.length) v.drained = false;
    }
  }

  // Solta o áudio na hora: o navegador pode demorar para descartar um reprodutor parado.
  release() {
    this.stopped = true;
    this.data = null;
    this.rendered = null;
    this.voice = null;
    this.jump = null;
    this.nextJump = null;
    this.fadeOutVoice = null;
  }

  renderedMatches() {
    const r = this.rendered;
    if (!r) return false;
    const wantsBypass = !this.processAll && Math.abs(this.tempo - 1) < 1e-6 && Math.abs(this.pitch - 1) < 1e-6;
    return !wantsBypass && Math.abs(r.tempo - this.tempo) < 1e-6 && Math.abs(r.pitch - this.pitch) < 1e-6;
  }

  dropStaleRendered() {
    if (this.rendered && !this.renderedMatches()) this.rendered = null;
  }

  // offset sempre em amostras do áudio original; no processado ele é dividido pelo tempo.
  makeVoice(offset) {
    const r0 = this.rendered;
    const inRange = !r0 || !r0.partial || offset / this.tempo < r0.validFrames - this.sr * 0.5;
    if (inRange && this.renderedMatches()) {
      const r = this.rendered;
      // O começo ajustado cobre só parte do clipe: depois dele vem silêncio sem fim falso,
      // até o motor trocar para o áudio inteiro.
      const total = r.partial ? Math.max(r.validFrames, Math.ceil(this.data.total / this.tempo)) : r.length;
      // a tabela de pedaços do processado já foi montada ao receber; aqui só o objeto da voz
      const data = { left: r.slotsL, right: r.slotsR, mono: r.slotsL === r.slotsR, scale: r.scale, slotFrames: SLOT_FRAMES, total, ranges: [[0, Math.min(r.validFrames, r.length)]] };
      const at = Math.floor(offset / this.tempo) - r.leadFrames;
      const v = new Voice(data, this.sr, 1, 1, Math.max(0, at), this.primeTarget, false);
      v.rendered = true;
      v.tempoScale = this.tempo;
      v.renderedLead = r.leadFrames;
      v.hold = Math.max(0, -at);
      return v;
    }
    return new Voice(this.data, this.sr, this.tempo, this.pitch, offset, this.primeTarget, this.processAll);
  }

  retuneVoice(v, d) {
    if (v.rendered) return this.makeVoice(Math.floor((v.pos + v.renderedLead - v.hold) * v.tempoScale));
    v.setParams(d.tempo, d.pitch, d.process);
    return v;
  }

  ensureTmp(n) {
    if (this.tmpL.length < n) {
      this.tmpL = new Float32Array(n);
      this.tmpR = new Float32Array(n);
    }
  }

  indexOf(time, frames) {
    if (time <= currentTime) return 0;
    const i = Math.round((time - currentTime) * sampleRate);
    return i >= frames ? frames : i;
  }

  // Fade-out curto da voz trocada numa busca. Se a voz nova entra antes de ele acabar, o
  // fade-out não passa do fade-in dela: somadas, as duas nunca ficam acima do pico de cada uma.
  // gain é o ganho em que a voz trocada estava; o fade-out desce dele até zero.
  startSeekFadeOut(prev, gain = 1) {
    let n = SEEK_FADE_OUT_FRAMES;
    const startsIn = (this.startTime - currentTime) * sampleRate;
    if (startsIn < n) n = Math.max(1, Math.min(n, this.fadeInTotal | 0));
    this.fadeOutVoice = prev;
    this.fadeOutTotal = n;
    this.fadeOutDone = 0;
    this.fadeOutGain = Number.isFinite(gain) ? Math.min(1, Math.max(0, gain)) : 1;
  }

  // Ponto que a voz está lendo nos dados dela (o SoundTouch lê à frente do que já soou).
  readPos(v) {
    return v.filter ? Math.max(0, v.source.position) : v.pos;
  }

  // Quadros já recebidos em sequência a partir de p (a folga até faltar dado).
  filledFrom(v, p) {
    if (p >= v.data.total) return 0;
    const sp = spanAt(v.data, p);
    return sp.filled ? sp.until - p : 0;
  }

  // Quadros que ainda faltam a partir de p até o próximo trecho recebido.
  missingFrom(v, p) {
    if (p >= v.data.total) return 0;
    const sp = spanAt(v.data, p);
    return sp.filled ? 0 : sp.until - p;
  }

  renderMain(outL, outR, from, to, frames) {
    const s = Math.max(from, this.indexOf(this.startTime, frames));
    if (s >= to) return;
    const n = to - s;
    this.ensureTmp(n);
    this.voice.read(this.tmpL, this.tmpR, 0, n);
    this.voice.heard = true;
    for (let i = 0; i < n; i++) {
      let g = 1;
      if (this.fadeInDone < this.fadeInTotal) {
        g = this.fadeInDone / this.fadeInTotal;
        this.fadeInDone++;
      }
      outL[s + i] += this.tmpL[i] * g;
      outR[s + i] += this.tmpR[i] * g;
    }
  }

  renderFadeOut(outL, outR, from, to) {
    const v = this.fadeOutVoice;
    if (!v || from >= to) return;
    const n = Math.min(to - from, this.fadeOutTotal - this.fadeOutDone);
    this.ensureTmp(n);
    v.read(this.tmpL, this.tmpR, 0, n);
    for (let i = 0; i < n; i++) {
      const g = this.fadeOutGain * (1 - (this.fadeOutDone + i) / this.fadeOutTotal);
      outL[from + i] += this.tmpL[i] * g;
      outR[from + i] += this.tmpR[i] * g;
    }
    this.fadeOutDone += n;
    if (this.fadeOutDone >= this.fadeOutTotal) this.fadeOutVoice = null;
  }

  process(outputs) {
    if (this.stopped) return false;
    // Reprodutor parado (a faixa só entra daqui a mais de 1 s, ou já acabou): só silêncio, sem SoundTouch,
    // render nem medição. A saída já vem zerada a cada bloco. Com 85 clipes numa música, todos fazendo o
    // trabalho inteiro 375 vezes por segundo lotavam a thread de áudio do Mac Intel: engasgo, "acelera e
    // volta", mensagens (dados e ping) sem vez e por fim a música muda.
    const v0 = this.voice;
    if (v0 && this.readyPosted && !this.jump && !this.nextJump && !this.fadeOutVoice
      && ((v0.primed && ((this.startTime - currentTime > 1) || (v0.drained && this.endedPosted))) || this.farIdle(currentTime))) {
      const o = outputs[0];
      for (let c = 0; c < o.length; c++) o[c].fill(0);
      this.runs++;
      return true;
    }
    // Reprodutor religado ao circuito depois da hora marcada (o motor desliga quem está longe de
    // tocar, ver gateClips em audioEngine.ts): entra adiantado pelo atraso, no tempo das outras faixas.
    if (v0 && !v0.heard && Number.isFinite(this.startTime) && this.startTime < currentTime) this.catchUpLateStart();
    const out = outputs[0];
    const outL = out[0];
    const outR = out[1] || out[0];
    const frames = outL.length;
    for (let i = 0; i < frames; i++) { outL[i] = 0; if (outR !== outL) outR[i] = 0; }
    let R = outR;
    if (outR === outL) {
      if (this.monoR.length < frames) this.monoR = new Float32Array(frames);
      R = this.monoR;
      for (let i = 0; i < frames; i++) R[i] = 0;
    }
    this.quantumVoice = this.voice;
    this.quantumPos = this.readPos(this.voice);

    // voz que ainda não precisa soar pré-aquece na vez dela (takePump); a que entra já, sempre
    // a vez de pré-aquecer só é gasta por voz que tem o áudio para isso (senão o pump volta sem
    // fazer nada e a vez de outra pista da largada se perdia no bloco)
    // pista que entra bem depois da largada (armDelay > ARM_FAR_S) só pré-aquece perto da hora
    // dela: antes, com o áudio dela já chegado, gastava a vez (PUMP_BUDGET por bloco) das pistas
    // que seguram a largada, e a música com 64 falas do Maestro largava 320 ms depois (04/12)
    const farPump = this.armDelay > ARM_FAR_S && !(this.startTime - currentTime < ARM_FAR_S);
    if (!this.voice.primed && !farPump && this.voice.canPump() && (this.startTime - currentTime < PUMP_URGENT_S || takePump())) this.voice.pump();
    if (this.jump && !this.jump.voice.primed) this.jump.voice.pump();
    if (this.nextJump && !this.nextJump.voice.primed) this.nextJump.voice.pump();
    if (!this.readyPosted) {
      if (this.armGen) {
        // armada: só confirma com o áudio da largada já na pista. A que entra bem depois da
        // largada (armDelay > ARM_FAR_S) confirma sem pré-aquecer: com SoundTouch, o pré-aquecimento
        // precisa do áudio do começo dela, que o disco só traz perto da hora. Antes ela esperava
        // pré-aquecer para confirmar, e a música com falas do Maestro espalhadas (64 clipes curtos
        // depois dos 18 s) só largava no prazo de 1,5 s, sem som até lá (04/12). Ela pré-aquece
        // depois, quando o áudio chegar (pump acima, urgente nos últimos 100 ms).
        if ((this.voice.primed || this.armDelay > ARM_FAR_S) && this.armedNow()) {
          this.readyPosted = true;
          try { this.post({ type: 'armed', arm: this.armGen }); } catch (e) {}
        }
      } else if (this.voice.primed) {
        this.readyPosted = true;
        try { this.post({ type: 'ready' }); } catch (e) {}
      }
    }

    this.voice.starved = false;
    const swapAt = this.jump ? this.indexOf(this.jump.at, frames) : frames;
    this.renderFadeOut(outL, R, 0, swapAt);
    this.renderMain(outL, R, 0, swapAt, frames);
    if (this.reportStart && this.voice.heard) {
      this.reportStart = false;
      try { this.post({ type: 'started' }); } catch (e) {}
    }

    if (swapAt < frames) {
      const j = this.jump;
      this.jump = this.nextJump;
      this.nextJump = null;
      const wasPlaying = this.startTime <= j.at && !this.voice.drained;
      this.fadeOutVoice = wasPlaying ? this.voice : null;
      this.fadeOutTotal = j.crossfade;
      this.fadeOutDone = 0;
      // Loop e troca de BPM/tom continuam com o cruzamento de sempre, a partir do ganho cheio.
      this.fadeOutGain = 1;
      this.voice = j.voice;
      this.voice.starved = false;
      this.startTime = j.resumeAt;
      this.fadeInTotal = j.fadeIn ? j.crossfade : 0;
      this.fadeInDone = 0;
      this.endedPosted = false;
      this.renderFadeOut(outL, R, swapAt, frames);
      this.renderMain(outL, R, swapAt, frames, frames);
    }

    this.runs++;
    for (let i = 0; i < frames; i++) {
      const a = outL[i] < 0 ? -outL[i] : outL[i];
      const b = R[i] < 0 ? -R[i] : R[i];
      if (a > this.peakOut) this.peakOut = a;
      if (b > this.peakOut) this.peakOut = b;
    }

    // Faltou dado no ar: avisa uma vez (a faixa segue no tempo certo, em silêncio, até o dado chegar).
    const starved = this.voice.starved;
    if (starved && !this.underrun) {
      this.underrun = true;
      // Para o diagnóstico: posição (no áudio original), folga que havia à frente no começo do
      // bloco e tamanho do buraco. 'frame' fica como antes para quem já lê esse campo.
      const v = this.voice;
      const at = this.readPos(v);
      const ahead = v === this.quantumVoice ? this.filledFrom(v, this.quantumPos) : 0;
      const gap = this.missingFrom(v, at);
      const k = v.rendered ? v.tempoScale : 1;
      try {
        this.post({
          type: 'underrun', frame: v.pos,
          position: Math.floor(at * k), ahead: Math.floor(ahead * k), gap: Math.floor(gap * k), time: currentTime,
        });
      } catch (e) {}
    } else if (!starved && this.underrun && this.startTime <= currentTime) {
      this.underrun = false;
      try { this.post({ type: 'recovered', frame: this.voice.pos }); } catch (e) {}
    }

    // Esgotado: fica em silêncio (não encerra) para poder voltar num loop.
    if (this.voice.drained && !this.fadeOutVoice && !this.jump && !this.endedPosted) {
      this.endedPosted = true;
      try { this.post({ type: 'ended' }); } catch (e) {}
    }
    return true;
  }
}

// O nó do AudioWorklet de um clipe: só liga o ClipLane à porta e ao bloco de som.
class ClipPlayerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.lane = new ClipLane(options.processorOptions || {}, (m) => this.port.postMessage(m));
    this.port.onmessage = (ev) => this.handleMessage(ev.data || {});
  }

  // Leitura para testes e diagnóstico (o estado mora no ClipLane).
  get data() {
    return this.lane.data;
  }

  get voice() {
    return this.lane.voice;
  }

  handleMessage(d) {
    this.lane.handleMessage(d);
    // 'stop' solta o áudio no ClipLane; a porta é do nó
    if (this.lane.stopped) this.port.onmessage = null;
  }

  release() {
    this.lane.release();
    this.port.onmessage = null;
  }

  process(_inputs, outputs) {
    return this.lane.process(outputs);
  }
}

// ---------- reprodutor da faixa: um nó por faixa, um ClipLane por clipe ----------
//
// Em vez de um AudioWorkletNode por clipe, a faixa inteira mora num nó só. Cada clipe é uma
// "pista" (lane) com o mesmo ClipLane de sempre (vozes, saltos de loop, fades de busca, largada
// atrasada, memória compartilhada) e um envelope de ganho (ParamTimeline, de paramTimeline.js)
// no lugar do GainNode do clipe. Toda mensagem leva o número da pista em `lane`.
//
// Só as pistas "vivas" fazem trabalho no bloco de som: a lista é refeita quando chega mensagem
// ou quando uma pista muda de estado, nunca varrendo todas a cada bloco. Uma pista parada (entra
// daqui a mais de 1 s, ou já acabou) não custa nada; o nó acorda sozinho na hora de ela entrar.

// Uma pista com o envelope de ganho e a geração (o motor descarta aviso de geração velha).
// inLive/idleMark/idleRuns: blocos em que a pista ficou fora da lista viva. O clip-player conta
// runs também no atalho parado; aqui a pista parada não roda, então o pong soma esses blocos
// para uma pista sã e parada continuar respondendo runs > 0, como antes.
function makeTrackLane(id, gen, lane, env, idleMark) {
  // countedArm: última largada em que esta pista já entrou na conta das confirmadas (uma vez só)
  // envHold: envelope marcado pelo motor no relógio provisório de uma largada que ainda não saiu
  // ({ arm, events }); entra na largada, deslocado pela diferença entre a hora pedida e a real.
  // launchArm/launchShift: a última largada desta pista e esse deslocamento (envelope dela que
  // chegar depois entra com o mesmo deslocamento).
  return { id, gen, lane, env, dead: false, inLive: false, idleMark, idleRuns: 0, countedArm: 0, envHold: null, launchArm: 0, launchShift: 0 };
}

// Evento de envelope (ParamEvent do gainShim.ts) deslocado de `d` segundos.
function shiftEnvEvent(ev, d) {
  if (!ev || d === 0) return ev;
  const out = { op: ev.op, value: ev.value, time: ev.time + d };
  if (typeof ev.now === 'number') out.now = ev.now + d;
  return out;
}

class TrackPlayerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    // pista -> { id, gen, lane: ClipLane, env: ParamTimeline }
    this.lanes = new Map();
    // as mesmas pistas numa lista (andar pelo Map cria iterador; aqui não cria nada)
    this.laneList = [];
    // pistas que precisam tocar neste bloco
    this.live = [];
    // lista viva desatualizada: refeita no começo do próximo bloco
    this.dirty = true;
    // hora (s) em que alguma pista parada precisa voltar a ser olhada
    this.wakeAt = Number.POSITIVE_INFINITY;
    this.runs = 0;
    // blocos desde a criação do nó (não zera no pong): base da conta de blocos parados das pistas
    this.quanta = 0;
    this.shut = false;
    // rascunho comum a todas as pistas: criado uma vez, só cresce se o bloco for maior
    this.bufL = new Float32Array(128);
    this.bufR = new Float32Array(128);
    this.bufG = new Float32Array(128);
    this.viewFrames = 0;
    this.sL = null;
    this.sR = null;
    this.gain = null;
    // saída que o ClipLane enxerga ([[esquerdo, direito]]), montada só quando o tamanho do bloco muda
    this.laneOut = [[null, null]];
    this.useFrames(128);
    // Relógio de largada compartilhado (memória compartilhada, um por AudioContext): Int32 [0] com
    // a geração da largada e Float64 no byte 8 com a hora. Lido uma vez por bloco, sem fila de
    // mensagens. Sem ele, a largada chega por mensagem ('launch').
    this.clockGen = null;
    this.clockAt = null;
    // relógio de 48 bytes (largada decidida aqui): Int32 [6] esperadas, [7] confirmadas com a
    // geração nos 16 bits de cima, [10] cortes; Float64 [1] hora pedida, [2] hora real, [4] prazo
    this.clockI32 = null;
    this.clockF64 = null;
    this.seenGen = 0;
    // última largada aplicada: pista armada com ela que chegar depois entra já alinhada
    this.launchedGen = 0;
    this.launchedAt = 0;
    // hora real menos a pedida dessa largada (desloca o envelope marcado no relógio provisório)
    this.launchedShift = 0;
    // avisos das pistas durante o bloco de som (saem juntos no fim dele)
    this.inProcess = false;
    this.outbox = [];
    this.port.onmessage = (ev) => this.handleMessage(ev.data || {});
  }

  flushOutbox() {
    const box = this.outbox;
    if (box.length === 0) return;
    try {
      if (box.length === 1) this.port.postMessage(box[0]);
      else this.port.postMessage({ type: 'many', items: box });
    } catch (err) {}
    // lista nova só em bloco que teve aviso (raro): a enviada não é mexida depois
    this.outbox = [];
  }

  attachClock(buffer) {
    try {
      this.clockGen = new Int32Array(buffer, 0, 2);
      this.clockAt = new Float64Array(buffer, 8, 1);
      // hora real da largada (byte 16), gravada pelo primeiro nó que a viu: Int32 [1] diz de qual
      // geração ela é. Relógio antigo de 16 bytes: cada nó resolve sozinho.
      this.clockReal = buffer.byteLength >= 24 ? new Float64Array(buffer, 16, 1) : null;
      if (buffer.byteLength >= 48) {
        this.clockI32 = new Int32Array(buffer, 0, 12);
        this.clockF64 = new Float64Array(buffer, 0, 6);
      }
      const g = Atomics.load(this.clockGen, 0);
      this.seenGen = g;
      // nó que nasceu depois de uma largada já gravada no relógio (thread de áudio lotada): a pista
      // armada com ela que chegar agora ('add'/'seek') entra alinhada pelo lateJoin. No relógio de
      // 48 bytes a largada só vale depois de decidida (Int32 [1]); antes disso este nó entra na
      // decisão como os outros (pollLaunch).
      const decided = this.clockReal && Atomics.load(this.clockGen, 1) === g;
      if (g !== 0 && g !== this.launchedGen && (decided || !this.clockI32)) {
        this.launchedGen = g;
        this.launchedAt = decided ? this.clockReal[0] : this.clockAt[0];
        // relógio de 48 bytes: hora pedida em Float64 [1]; no antigo, a pedida é a própria hora
        this.launchedShift = decided && this.clockF64 ? this.launchedAt - this.clockF64[1] : 0;
      }
    } catch (err) {
      this.clockGen = null;
      this.clockAt = null;
      this.clockReal = null;
      this.clockI32 = null;
      this.clockF64 = null;
      return;
    }
    // o motor só confia no relógio deste nó depois desta confirmação (sem ela, larga por mensagem)
    try { this.port.postMessage({ type: 'clockOk' }); } catch (err) {}
  }

  // Hora real da largada `gen` pedida para `at`. Pelo relógio compartilhado, o primeiro nó que vê a
  // ordem decide e grava; os outros (no mesmo bloco ou depois) usam a mesma hora. Quem decide avisa
  // o motor ('launched'), que acerta o relógio da música se a hora mudou.
  resolveLaunch(gen, at) {
    const real = this.clockReal;
    if (real && Atomics.load(this.clockGen, 1) === gen) return real[0];
    const t = resolveLaunchAt(at, currentTime);
    if (real) {
      real[0] = t;
      Atomics.store(this.clockGen, 1, gen);
    }
    try { this.port.postMessage({ type: 'launched', arm: gen, at: t, asked: at }); } catch (err) {}
    return t;
  }

  // Uma pista confirmou o áudio da largada `arm`: soma 1 nas confirmadas do relógio, uma vez por
  // pista e por largada. A conta guarda a geração nos 16 bits de cima: confirmação de uma largada
  // anterior (pista que armou tarde) não conta para a nova.
  countArmed(e, arm) {
    const i32 = this.clockI32;
    if (!i32 || !arm || e.countedArm === arm) return;
    e.countedArm = arm;
    const tag = (arm & 0xffff) << 16;
    for (let k = 0; k < 8; k++) {
      const v = Atomics.load(i32, 7);
      if ((v & 0xffff0000) !== tag) return;
      if (Atomics.compareExchange(i32, 7, v, v + 1) === v) return;
    }
  }

  // Relógio de 48 bytes: largada `g` publicada e ainda não aplicada neste nó. Se outro nó já
  // decidiu, aplica a mesma hora. Senão decide quando todas as esperadas confirmaram ou o prazo
  // venceu: a hora é a pedida, ou o começo do bloco LAUNCH_AHEAD_QUANTA à frente se a pedida já
  // está perto demais. Nunca no passado: catchUpLateStart não dispara na largada.
  pollLaunch(g, now, frames) {
    const i32 = this.clockI32;
    const f64 = this.clockF64;
    if (Atomics.load(i32, 1) === g) { this.launch(g, f64[2], f64[1]); return; }
    const expected = Atomics.load(i32, 6);
    const v = Atomics.load(i32, 7);
    const armed = (v & 0xffff0000) === ((g & 0xffff) << 16) ? (v & 0xffff) : 0;
    const late = now >= f64[4];
    if (armed < expected && !late) return;
    const asked = f64[1];
    const soonest = now + (LAUNCH_AHEAD_QUANTA * frames) / sampleRate;
    const t = asked > soonest ? asked : soonest;
    f64[2] = t;
    // a hora já está escrita quando a geração decidida muda
    Atomics.store(i32, 1, g);
    try { this.port.postMessage({ type: 'launched', arm: g, at: t, asked, armed, expected, deadline: late && armed < expected }); } catch (err) {}
    this.launch(g, t, asked);
  }

  // Largada `gen` na hora `at`: todas as pistas armadas com ela recebem a hora no mesmo bloco.
  // A hora nunca fica no passado: nenhuma pista pula áudio para alcançar uma hora que já passou.
  // asked: a hora que o motor pediu (o relógio provisório dele); o envelope que ele marcou nesse
  // relógio entra deslocado pela diferença, na mesma hora das pistas.
  launch(gen, at, asked) {
    if (!gen || !(typeof at === 'number' && Number.isFinite(at))) return;
    if (gen === this.launchedGen) return;
    const want = typeof asked === 'number' && Number.isFinite(asked) ? asked : at;
    at = this.resolveLaunch(gen, at);
    this.launchedGen = gen;
    this.launchedAt = at;
    this.launchedShift = at - want;
    const list = this.laneList;
    for (let i = 0; i < list.length; i++) {
      const l = list[i].lane;
      if (!list[i].dead && l.armGen === gen) {
        try { l.launchAt(at, false); } catch (err) { this.failLane(list[i], err); continue; }
        this.settleEnv(list[i], gen, this.launchedShift);
      }
    }
    this.dirty = true;
  }

  // Pista armada com uma largada que já aconteceu (a ordem dela chegou depois): entra agora, alinhada.
  lateJoin(e) {
    const l = e.lane;
    if (e.dead || !l.armGen || l.armGen !== this.launchedGen) return;
    const gen = l.armGen;
    l.launchAt(this.launchedAt, true);
    this.settleEnv(e, gen, this.launchedShift);
  }

  // A pista largou com `arm`: o envelope que o motor marcou no relógio provisório dessa largada
  // entra agora, deslocado para a hora real. Até aqui valia o envelope de antes (o fade-out da
  // voz trocada sai com o ganho do ponto antigo), e o novo começa junto com a pista: antes ele
  // só vinha quando a tela tratava o 'launched', dezenas de ms depois, e a pista tocava o ponto
  // novo com o ganho do ponto velho (clipe que entrava mudo e depois com degrau).
  settleEnv(e, arm, shift) {
    e.launchArm = arm;
    e.launchShift = shift;
    const h = e.envHold;
    if (!h) return;
    e.envHold = null;
    if (h.arm === arm) this.applyEnv(e, h.events, shift);
  }

  applyEnv(e, evs, shift) {
    const env = e.env;
    if (!env || !evs) return;
    for (let i = 0; i < evs.length; i++) {
      // evento inválido (tempo negativo, valor não finito) fica de fora, o resto vale
      try { env.apply(shift ? shiftEnvEvent(evs[i], shift) : evs[i]); } catch (err) {}
    }
    // o que já passou não muda mais nada: a lista fica curta para o bloco de som
    env.prune(currentTime);
  }

  // Vistas do tamanho exato do bloco (o ClipLane mede o bloco pelo tamanho da saída).
  useFrames(frames) {
    if (this.viewFrames === frames) return;
    if (this.bufL.length < frames) {
      this.bufL = new Float32Array(frames);
      this.bufR = new Float32Array(frames);
      this.bufG = new Float32Array(frames);
    }
    this.sL = frames === this.bufL.length ? this.bufL : this.bufL.subarray(0, frames);
    this.sR = frames === this.bufR.length ? this.bufR : this.bufR.subarray(0, frames);
    this.gain = frames === this.bufG.length ? this.bufG : this.bufG.subarray(0, frames);
    this.laneOut[0][0] = this.sL;
    this.laneOut[0][1] = this.sR;
    this.viewFrames = frames;
  }

  handleMessage(d) {
    if (this.shut || !d) return;
    const type = d.type;
    if (type === 'batch') {
      // tudo no mesmo bloco, na ordem em que veio
      const items = d.items;
      // um item com erro não pode levar junto os seguintes (de outras pistas, inclusive): o erro de
      // pista já vira laneError lá dentro; qualquer outro fica só naquele item
      if (items) {
        for (let i = 0; i < items.length; i++) {
          try { this.handleMessage(items[i] || {}); } catch (err) {}
        }
      }
      return;
    }
    if (type === 'ping') { this.pong(d.round); return; }
    if (type === 'shutdown') { this.shutdown(); return; }
    if (type === 'clock') { this.attachClock(d.buffer); return; }
    if (type === 'launch') {
      // relógio de 48 bytes com esta largada publicada: quem decide a hora é o relógio (pollLaunch);
      // a mensagem de reserva (nó que a tela ainda não viu confirmar o relógio) não adianta a largada
      if (this.clockI32 && Atomics.load(this.clockI32, 0) === (d.arm | 0)) return;
      this.launch(d.arm | 0, d.at, d.at);
      return;
    }
    const id = d.lane;
    if (typeof id !== 'number') return;
    this.dirty = true;
    if (type === 'add') {
      this.addLane(id, d.gen, d.options || {});
      const added = this.lanes.get(id);
      if (added) this.lateJoin(added);
      return;
    }
    const e = this.lanes.get(id);
    // pista desconhecida (já solta, ou aviso atrasado): ignora
    if (!e) return;
    if (type === 'drop' || type === 'stop') { this.dropLane(e); return; }
    if (type === 'env') {
      const evs = d.events;
      if (!e.env || !evs) return;
      // marcado no relógio provisório da largada `arm` (a hora real só a thread de áudio sabe):
      // espera a largada desta pista, ou entra já deslocado se ela já largou com essa largada
      const arm = d.arm | 0;
      if (arm && e.lane.armGen === arm) {
        const h = e.envHold && e.envHold.arm === arm ? e.envHold : (e.envHold = { arm, events: [] });
        for (let i = 0; i < evs.length; i++) h.events.push(evs[i]);
        return;
      }
      this.applyEnv(e, evs, arm && e.launchArm === arm ? e.launchShift : 0);
      return;
    }
    try {
      e.lane.handleMessage(d);
    } catch (err) {
      // mensagem que quebra a pista: avisa uma vez e solta só ela
      this.failLane(e, err);
      return;
    }
    if (e.lane.stopped) { this.dropLane(e); return; }
    // armada de novo (outra largada), guardada ou desarmada: o envelope que esperava não vale mais
    if (e.envHold && e.envHold.arm !== e.lane.armGen) e.envHold = null;
    if (e.lane.armGen) this.lateJoin(e);
  }

  addLane(id, gen, options) {
    const old = this.lanes.get(id);
    if (old) this.dropLane(old);
    try {
      this.createLane(id, gen, options);
    } catch (err) {
      // opções que o ClipLane não aceita: a pista nem nasce, o motor fica sabendo
      try {
        this.port.postMessage({ type: 'laneError', lane: id, gen: gen | 0, message: String(err && err.message ? err.message : err) });
      } catch (x) {}
      // nasceria armada: entra na conta das confirmadas, senão a largada esperava o prazo por ela
      if (typeof options.arm === 'number' && options.arm > 0) this.countArmed({ countedArm: 0 }, options.arm | 0);
    }
  }

  createLane(id, gen, options) {
    if (typeof options.sampleRate !== 'number') options.sampleRate = sampleRate;
    const port = this.port;
    const g = gen | 0;
    // o aviso da pista sai com a pista e a geração dela
    // dentro do bloco de som os avisos juntam numa mensagem só por nó (flushOutbox): 80 'armed'
    // ou 'started' separados custavam ~1 ms cada na thread de áudio, todos no mesmo bloco
    let entry = null;
    const post = (m) => {
      m.lane = id; m.gen = g;
      // pista pronta para a largada: entra na conta do relógio na hora, sem esperar a tela
      if (m.type === 'armed' && entry) this.countArmed(entry, m.arm);
      if (this.inProcess) this.outbox.push(m);
      else port.postMessage(m);
    };
    const env = typeof ParamTimeline === 'function' ? new ParamTimeline(1) : null;
    // nasce fora da lista viva a partir do próximo bloco (this.quanta + 1)
    const e = makeTrackLane(id, g, new ClipLane(options, post), env, this.quanta + 1);
    entry = e;
    this.lanes.set(id, e);
    this.laneList.push(e);
  }

  // Solta a pista na hora (áudio e vozes) e tira das listas sem criar lista nova.
  dropLane(e) {
    if (e.dead) return;
    // armada que sai antes de confirmar (erro, 'stop', 'drop'): conta como confirmada. Senão as
    // confirmadas nunca chegavam às esperadas e a música só largava no prazo (1,5 s de silêncio).
    // A etiqueta do relógio já é a da largada desde o openLaunch: vale antes da hora publicada.
    const arm = e.lane && e.lane.armGen;
    if (arm) this.countArmed(e, arm);
    e.dead = true;
    try { e.lane.release(); } catch (err) {}
    if (this.lanes.get(e.id) === e) this.lanes.delete(e.id);
    const list = this.laneList;
    let w = 0;
    for (let i = 0; i < list.length; i++) if (list[i] !== e) list[w++] = list[i];
    list.length = w;
    this.dirty = true;
  }

  shutdown() {
    const list = this.laneList;
    for (let i = 0; i < list.length; i++) {
      list[i].dead = true;
      try { list[i].lane.release(); } catch (err) {}
    }
    list.length = 0;
    this.lanes.clear();
    this.live.length = 0;
    this.shut = true;
    this.port.onmessage = null;
  }

  // Envelope no meio de uma rampa em `now` (o próximo evento é rampa e o anterior já passou).
  envRamping(env, now) {
    if (!env) return false;
    const ev = env.events;
    if (ev.length === 0) return false;
    const k = env.upperBound(now);
    return k > 0 && k < ev.length && ev[k].type === 'ramp';
  }

  // Mesma conta do atalho de silêncio do ClipLane.process, ao contrário: a pista toca se a
  // largada está a 1 s ou menos, se soa (ouvida e sem ter acabado), se tem salto, troca ou
  // fade-out pendente, se ainda pré-aquece, ou se o envelope dela está numa rampa.
  laneIsLive(e, now) {
    const l = e.lane;
    if (e.dead || l.stopped) return false;
    const v = l.voice;
    if (!v) return false;
    if (l.jump || l.nextJump || l.fadeOutVoice) return true;
    // armada longe da hora dela, já confirmada: parada até ARM_FAR_S antes de entrar (laneWake),
    // quando volta para pré-aquecer. Sem som até lá, o envelope não importa.
    if (l.farIdle(now)) return false;
    if (!v.primed || !l.readyPosted) return true;
    if (!((l.startTime - now > 1) || (v.drained && l.endedPosted))) return true;
    return this.envRamping(e.env, now);
  }

  // Quando uma pista parada precisa ser olhada de novo: 1 s antes da largada (ARM_FAR_S, se ela
  // ainda vai pré-aquecer), ou no próximo evento do envelope.
  laneWake(e, now) {
    const l = e.lane;
    let t = Number.POSITIVE_INFINITY;
    if (e.dead || l.stopped || !l.voice) return t;
    if (Number.isFinite(l.startTime) && !(l.voice.drained && l.endedPosted)) t = l.startTime - (l.farIdle(now) ? ARM_FAR_S : 1);
    const env = e.env;
    if (env && env.events.length > 0) {
      const k = env.upperBound(now);
      if (k < env.events.length && env.events[k].time < t) t = env.events[k].time;
    }
    return t;
  }

  refreshLive(now) {
    const list = this.laneList;
    const live = this.live;
    live.length = 0;
    let wake = Number.POSITIVE_INFINITY;
    const q = this.quanta;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (this.laneIsLive(e, now)) {
        live.push(e);
        // volta a tocar neste bloco: os blocos parados desde idleMark entram na conta
        if (!e.inLive) { e.idleRuns += q - e.idleMark; e.inLive = true; }
      } else {
        // sai da lista viva: este bloco já é o primeiro parado
        if (e.inLive) { e.idleMark = q; e.inLive = false; }
        const w = this.laneWake(e, now);
        if (w < wake) wake = w;
      }
    }
    this.wakeAt = wake;
    this.dirty = false;
  }

  // Resposta por nó, com o estado de cada pista; os contadores recomeçam.
  pong(round) {
    const list = this.laneList;
    const now = currentTime;
    const lanes = new Array(list.length);
    // último bloco que já rodou; o próximo é q + 1
    const q = this.quanta;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const l = e.lane;
      const v = l.voice;
      // blocos parados (fora da lista viva) contam como rodados, igual ao atalho do clip-player
      let idle = e.idleRuns;
      if (!e.inLive && q + 1 > e.idleMark) idle += q + 1 - e.idleMark;
      e.idleRuns = 0;
      if (!e.inLive) e.idleMark = q + 1;
      lanes[i] = {
        lane: e.id, gen: e.gen, peak: l.peakOut, runs: l.runs + idle,
        startIn: Number.isFinite(l.startTime) ? l.startTime - now : null,
        primed: !!(v && v.primed), drained: !!(v && v.drained), underrun: l.underrun,
        total: l.data ? l.data.total : 0, filled: v ? l.filledFrom(v, l.readPos(v)) : 0,
      };
      l.peakOut = 0;
      l.runs = 0;
    }
    try { this.port.postMessage({ type: 'pong', round, runs: this.runs, now, lanes }); } catch (err) {}
    this.runs = 0;
  }

  // Erro numa pista: avisa uma vez, solta só ela; o nó e as outras pistas seguem tocando.
  failLane(e, err) {
    // já solta: o aviso saiu antes
    if (e.dead) return;
    try {
      this.port.postMessage({ type: 'laneError', lane: e.id, gen: e.gen, message: String(err && err.message ? err.message : err) });
    } catch (x) {}
    this.dropLane(e);
  }

  process(_inputs, outputs) {
    if (this.shut) return false;
    this.inProcess = true;
    try {
      return this.render(outputs);
    } finally {
      this.inProcess = false;
      this.flushOutbox();
    }
  }

  render(outputs) {
    const out = outputs[0];
    const outL = out[0];
    const outR = out[1] || out[0];
    const frames = outL.length;
    for (let i = 0; i < frames; i++) { outL[i] = 0; if (outR !== outL) outR[i] = 0; }
    this.runs++;
    this.quanta++;
    const now = currentTime;
    // largada pelo relógio compartilhado: uma leitura por bloco
    if (this.clockGen) {
      const g = Atomics.load(this.clockGen, 0);
      if (this.clockI32) {
        // relógio de 48 bytes: a largada sai quando todas as pistas confirmaram (ou no prazo)
        if (g !== 0 && g !== this.launchedGen) this.pollLaunch(g, now, frames);
      } else if (g !== this.seenGen) {
        this.seenGen = g;
        this.launch(g, this.clockAt[0], this.clockAt[0]);
      }
    }
    if (this.dirty || now >= this.wakeAt) this.refreshLive(now);
    const live = this.live;
    // nenhuma pista viva: só silêncio, sem mais nada
    if (live.length === 0) return true;
    this.useFrames(frames);
    const sL = this.sL;
    const sR = this.sR;
    const gain = this.gain;
    const next = now + frames / sampleRate;
    let changed = false;
    for (let n = 0; n < live.length; n++) {
      const e = live[n];
      if (e.dead) { changed = true; continue; }
      let alive = true;
      try {
        alive = e.lane.process(this.laneOut);
      } catch (err) {
        this.failLane(e, err);
        changed = true;
        continue;
      }
      if (!alive) { this.dropLane(e); changed = true; continue; }
      const env = e.env;
      // ganho constante no bloco? (depois de um 'set' sempre sobra um evento-âncora, então
      // events.length quase nunca é 0: a conta é pelo bloco). Constante quando nenhum evento cai
      // dentro do bloco e não há rampa em curso; daí g é um número só.
      let g = 1;
      let constant = true;
      if (env) {
        const ev = env.events;
        const n = ev.length;
        if (n === 0) g = env.held;
        else {
          const k0 = env.upperBound(now);
          // mesma conta de hora da última amostra que env.fill usa
          const k1 = env.upperBound(now + (frames - 1) * (1 / sampleRate));
          if (k0 === k1 && (k0 === 0 || k0 >= n || ev[k0].type !== 'ramp')) g = env.valueWith(k0, now);
          else constant = false;
        }
      }
      if (constant) {
        if (g === 1) {
          // ganho cheio e parado: soma direto
          for (let i = 0; i < frames; i++) outL[i] += sL[i];
          if (outR !== outL) for (let i = 0; i < frames; i++) outR[i] += sR[i];
        } else if (g !== 0) {
          for (let i = 0; i < frames; i++) outL[i] += sL[i] * g;
          if (outR !== outL) for (let i = 0; i < frames; i++) outR[i] += sR[i] * g;
        }
        // g === 0: pista muda neste bloco, nada a somar (ela rodou para seguir no tempo)
      } else {
        env.fill(gain, now, frames, sampleRate);
        for (let i = 0; i < frames; i++) outL[i] += sL[i] * gain[i];
        if (outR !== outL) for (let i = 0; i < frames; i++) outR[i] += sR[i] * gain[i];
      }
      if (!changed && !this.laneIsLive(e, next)) changed = true;
    }
    // alguma pista parou, acabou ou saiu: a lista é refeita no próximo bloco
    if (changed) this.dirty = true;
    return true;
  }
}

// 'clip-player' por último: os testes guardam a última classe registrada (ver tests/clipPlayer.test.mjs).
registerProcessor('track-player', TrackPlayerProcessor);
registerProcessor('clip-player', ClipPlayerProcessor);
