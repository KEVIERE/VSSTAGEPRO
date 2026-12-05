// Memória compartilhada entre a tela e o reprodutor de cada clipe (como o Reaper faz): a tela
// escreve o áudio direto num bloco que o reprodutor lê, sem mensagem nenhuma. Antes cada trecho ia
// por postMessage; com 40 a 100 faixas, a fila de mensagens da thread de áudio entupia (no Mac
// Intel a conferência ficava 30 s sem resposta e as faixas tocavam mudas esperando dado).
//
// Layout: left/right são Int16Array do tamanho do clipe sobre SharedArrayBuffer (mono: o mesmo
// array). ready tem um Int32 por pedaço de SLOT_FRAMES quadros: 1 quando o pedaço inteiro já está
// escrito. A última posição de ready vira 1 quando o clipe inteiro chegou.

/** Igual a SLOT_FRAMES em clipPlayerProcessor.js e audioStreamer.ts. */
export const SLOT_SHIFT = 14;
const SLOT_FRAMES = 1 << SLOT_SHIFT;

export interface SharedPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

let enabled = false;

/** Liga o envio por memória compartilhada (o motor chama ao iniciar, se o navegador permitir). */
export function setSharedTransport(on: boolean): boolean {
  enabled = on && sharedSupported();
  return enabled;
}

export function sharedTransportOn(): boolean {
  return enabled;
}

export function sharedSupported(): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && typeof Atomics !== 'undefined';
}

// ---------- blocos reaproveitados ----------
//
// Cada bloco solto só voltava ao sistema quando a coleta de lixo rodasse nas DUAS threads, e a
// thread de áudio quase não cria lixo: numa sequência de trocas o programa chegou a pedir 40 GB e
// a criação de blocos falhou ("Array buffer allocation failed"), com faixas mudas. Como a memória
// de áudio fixa dos programas de gravação, o bloco da pista que saiu de uso fica guardado aqui e
// serve à próxima pista de tamanho parecido. Antes de voltar a uso ele passa QUARENTENA_MS parado:
// a thread de áudio pode ainda estar terminando o fade da pista que o usava.
// 300 ms: a pista que largou o bloco já recebeu o 'stop'/'drop' (o fade de saída é de 12 ms) bem
// antes disso. Com 3 s, numa sequência de trocas rápidas (o dono troca a cada 80 a 400 ms) nenhum
// bloco voltava a tempo e cada troca pedia blocos novos: 36 GB em 60 trocas.
const QUARENTENA_MS = 300;
/** Teto do que fica guardado sem uso; acima disso o mais antigo é solto (ver setReuseCap). */
let GUARDADO_MAX_BYTES = 768 * 1024 * 1024;

/**
 * Teto dos blocos guardados conforme a RAM: uma troca de música com 80 faixas solta cerca de 600 MB
 * de blocos, que a próxima reaproveita. Com 16 GB ou mais cabem 2 GB guardados; com 8 GB, 768 MB.
 */
export function setReuseCap(totalMemory: number | undefined) {
  const gb = Number(totalMemory) / 1024 ** 3;
  GUARDADO_MAX_BYTES = (Number.isFinite(gb) && gb >= 15.5 ? 2048 : 768) * 1024 * 1024;
}
/** Bloco guardado serve a um pedido de até 1/FOLGA_REUSO menor (sobra no fim, sem uso). */
const FOLGA_REUSO = 1.5;

interface Guardado { buf: SharedArrayBuffer; livreEm: number }
const guardados: Guardado[] = [];
let guardadosBytes = 0;

function agoraMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** Tamanho com degraus de 1/8 da potência de 2: tamanhos parecidos caem no mesmo degrau. */
function degrau(bytes: number): number {
  const b = Math.max(64, Math.ceil(bytes));
  const p = 2 ** Math.floor(Math.log2(b));
  const passo = Math.max(64, p / 8);
  return Math.ceil(b / passo) * passo;
}

/** Bloco de pelo menos `bytes`: um guardado que sirva ou um novo. null: a memória acabou. */
function tomarBloco(bytes: number): SharedArrayBuffer | null {
  const agora = agoraMs();
  let melhor = -1;
  for (let i = 0; i < guardados.length; i++) {
    const g = guardados[i];
    const len = g.buf.byteLength;
    if (g.livreEm > agora || len < bytes || len > bytes * FOLGA_REUSO + 65536) continue;
    if (melhor < 0 || len < guardados[melhor].buf.byteLength) melhor = i;
  }
  if (melhor >= 0) {
    const g = guardados[melhor];
    guardados.splice(melhor, 1);
    guardadosBytes -= g.buf.byteLength;
    return g.buf;
  }
  try {
    return new SharedArrayBuffer(degrau(bytes));
  } catch {
    // Memória no limite: solta os guardados que não servem e tenta uma vez mais
    guardados.length = 0;
    guardadosBytes = 0;
    try { return new SharedArrayBuffer(degrau(bytes)); } catch { return null; }
  }
}

function guardarBloco(buf: SharedArrayBuffer) {
  if (buf.byteLength < 65536) return;
  guardados.push({ buf, livreEm: agoraMs() + QUARENTENA_MS });
  guardadosBytes += buf.byteLength;
  while (guardadosBytes > GUARDADO_MAX_BYTES && guardados.length > 0) {
    const velho = guardados.shift()!;
    guardadosBytes -= velho.buf.byteLength;
  }
}

/** Para os testes e o diagnóstico: quanto está guardado sem uso. */
export function blocosGuardados(): { quantos: number; bytes: number } {
  return { quantos: guardados.length, bytes: guardadosBytes };
}

export class SharedClipStore {
  readonly total: number;
  readonly stereo: boolean;
  readonly left: Int16Array;
  readonly right: Int16Array;
  readonly ready: Int32Array;
  private slots: number;
  /** Trechos já escritos, ordenados e sem sobreposição. */
  private have: Array<[number, number]> = [];
  private complete = false;
  /** O bloco voltou para os guardados: escrita atrasada (leitura do disco em voo) é ignorada. */
  private released = false;
  /**
   * Escritas feitas fora da tela (worker de leitura do disco) ainda em andamento. Enquanto houver
   * alguma, o bloco solto não volta para os guardados: senão a escrita atrasada cairia no áudio
   * da pista que pegou o bloco em seguida.
   */
  private holds = 0;
  private giveBackLater = false;

  constructor(total: number, stereo: boolean, blocks?: { left: SharedArrayBuffer; right: SharedArrayBuffer | null }) {
    this.total = Math.max(0, total | 0);
    this.stereo = stereo;
    this.slots = this.total > 0 ? Math.ceil(this.total / SLOT_FRAMES) : 0;
    const len = Math.max(1, this.total);
    this.left = new Int16Array(blocks?.left ?? new SharedArrayBuffer(len * 2), 0, len);
    this.right = stereo ? new Int16Array(blocks?.right ?? new SharedArrayBuffer(len * 2), 0, len) : this.left;
    this.ready = new Int32Array(new SharedArrayBuffer((this.slots + 1) * 4));
    if (this.total === 0) this.markComplete();
  }

  /** Devolve os blocos de áudio para os guardados (a pista saiu de uso). */
  release() {
    if (this.released) return;
    this.released = true;
    // escrita de fora em andamento: o bloco volta quando ela terminar (unhold)
    if (this.holds > 0) {
      this.giveBackLater = true;
      return;
    }
    this.giveBack();
  }

  private giveBack() {
    guardarBloco(this.left.buffer as SharedArrayBuffer);
    if (this.stereo && this.right !== this.left) guardarBloco(this.right.buffer as SharedArrayBuffer);
  }

  /**
   * Uma escrita de fora da tela vai começar (o worker escreve direto em left/right). false: o bloco
   * já foi solto (pode até já servir a outra pista); quem chamou não manda nada ao worker.
   */
  hold(): boolean {
    if (this.released) return false;
    this.holds++;
    return true;
  }

  /** A pista saiu de uso: o bloco não recebe mais nada (pode já ser de outra pista). */
  isReleased(): boolean {
    return this.released;
  }

  /** A escrita de fora terminou (ou falhou): o bloco solto no meio dela volta agora. */
  unhold() {
    if (this.holds > 0) this.holds--;
    if (this.holds === 0 && this.giveBackLater) {
      this.giveBackLater = false;
      this.giveBack();
    }
  }

  /** Escritas de fora ainda em andamento (para os testes e o diagnóstico). */
  pendingWrites(): number {
    return this.holds;
  }

  /**
   * O trecho [s, e) já foi escrito por fora (worker): só marca, sem copiar nada na tela. Os pedaços
   * que ficaram inteiros viram 1 para o reprodutor, como em write().
   */
  markWritten(s: number, e: number) {
    if (this.released) return;
    const a = Math.max(0, s | 0);
    const b = Math.min(this.total, e | 0);
    if (b <= a) return;
    // par da escrita atômica que o worker faz no fim: o que ele escreveu fica visível antes dos 1
    Atomics.load(this.left, a);
    if (this.stereo && this.right !== this.left) Atomics.load(this.right, a);
    this.addRange(a, b);
    this.markReady(a, b);
  }

  /** Mensagem 'stream' que entrega o bloco ao reprodutor (compartilhado, não copiado). */
  streamMessage() {
    return { type: 'stream', total: this.total, stereo: this.stereo, shared: { left: this.left, right: this.right, ready: this.ready } };
  }

  /** Escreve [offset, offset + n) e marca os pedaços que ficaram inteiros. */
  write(offset: number, l: Int16Array, r?: Int16Array) {
    if (this.released) return;
    const s = Math.max(0, offset | 0);
    const e = Math.min(this.total, (offset | 0) + l.length);
    if (e <= s) return;
    const a = s - (offset | 0);
    this.left.set(a === 0 && e - s === l.length ? l : l.subarray(a, a + e - s), s);
    if (this.stereo) {
      const rr = r ?? l;
      this.right.set(a === 0 && e - s === rr.length ? rr : rr.subarray(a, a + e - s), s);
    }
    this.addRange(s, e);
    this.markReady(s, e);
  }

  /** Marca os pedaços de [s, e) que ficaram inteiros (sempre depois dos dados escritos). */
  private markReady(s: number, e: number) {
    // só depois dos dados escritos: o reprodutor lê o pedaço quando vê o 1
    const c0 = s >> SLOT_SHIFT;
    const c1 = (e - 1) >> SLOT_SHIFT;
    for (let c = c0; c <= c1; c++) {
      if (Atomics.load(this.ready, c) === 1) continue;
      const cs = c << SLOT_SHIFT;
      const ce = Math.min(this.total, cs + SLOT_FRAMES);
      if (this.covers(cs, ce)) Atomics.store(this.ready, c, 1);
    }
    if (!this.complete && this.have.length === 1 && this.have[0][0] === 0 && this.have[0][1] >= this.total) this.markComplete();
  }

  isComplete(): boolean {
    return this.complete;
  }

  ranges(): Array<[number, number]> {
    return this.have.map((r) => [r[0], r[1]] as [number, number]);
  }

  private markComplete() {
    this.complete = true;
    Atomics.store(this.ready, this.slots, 1);
  }

  private covers(s: number, e: number): boolean {
    for (const r of this.have) {
      if (s < r[0]) return false;
      if (s < r[1]) return e <= r[1];
    }
    return false;
  }

  private addRange(s: number, e: number) {
    const out: Array<[number, number]> = [];
    let placed = false;
    for (const r of this.have) {
      if (r[1] < s) out.push(r);
      else if (r[0] > e) {
        if (!placed) { out.push([s, e]); placed = true; }
        out.push(r);
      } else {
        s = Math.min(s, r[0]);
        e = Math.max(e, r[1]);
      }
    }
    if (!placed) out.push([s, e]);
    out.sort((x, y) => x[0] - y[0]);
    this.have = out;
  }
}

// Um bloco por reprodutor: as duas entregas (memória e disco) escrevem no mesmo.
const stores = new WeakMap<object, SharedClipStore>();

/**
 * Cria o bloco do reprodutor e manda o 'stream' (apaga o que ele tinha antes). null: a memória
 * acabou; quem chamou manda o áudio por mensagem, como sem a memória compartilhada.
 */
export function openSharedStore(port: SharedPort, total: number, stereo: boolean): SharedClipStore | null {
  const len = Math.max(1, Math.max(0, total | 0));
  const left = tomarBloco(len * 2);
  const right = left && stereo ? tomarBloco(len * 2) : null;
  if (!left || (stereo && !right)) {
    if (left) guardarBloco(left);
    return null;
  }
  const store = new SharedClipStore(total, stereo, { left, right });
  // o bloco anterior deste reprodutor sai de uso quando o 'stream' novo chegar lá
  stores.get(port)?.release();
  stores.set(port, store);
  port.postMessage(store.streamMessage());
  return store;
}

/** Bloco já entregue a este reprodutor (continuação), ou null. */
export function sharedStoreOf(port: SharedPort): SharedClipStore | null {
  return stores.get(port) ?? null;
}

/** O reprodutor recebeu áudio por outro caminho (mensagem 'extend' etc.): o bloco deixa de valer. */
export function forgetSharedStore(port: SharedPort) {
  stores.get(port)?.release();
  stores.delete(port);
}

/** O reprodutor parou de vez ('stop', 'drop', erro): o bloco dele volta para os guardados. */
export function releaseSharedStore(port: SharedPort) {
  const s = stores.get(port);
  if (!s) return;
  stores.delete(port);
  s.release();
}
