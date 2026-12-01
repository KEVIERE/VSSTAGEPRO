// Entrega o áudio de cada clipe ao reprodutor (AudioWorklet) aos poucos, sem cópias grandes
// na thread principal e sem esperar o arquivo inteiro: primeiro o trecho em volta do ponto de
// largada, depois o resto. A música no ar tem prioridade sobre a próxima, e dentro da mesma
// prioridade as faixas avançam juntas (nenhuma fica para trás enquanto outra termina).
// Sem dependências do navegador além de postMessage: os testes rodam direto no Node.

export interface StreamPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

export interface StreamAudio {
  channels: Int16Array[];
  length: number;
}

export const PRIORITY_ON_AIR = 0;
export const PRIORITY_SELECTED = 1;
export const PRIORITY_NEXT = 2;

/** Tamanho de cada trecho enviado: pequeno o bastante para não pesar na thread de áudio. */
export const CHUNK_FRAMES = 1 << 16;
/**
 * Tamanho do pedaço da tabela do reprodutor (igual a SLOT_FRAMES em clipPlayerProcessor.js).
 * Todo envio sai alinhado a esta grade: o reprodutor guarda o trecho recebido sem copiar e nada
 * do tamanho da música inteira é criado, nem aqui nem lá.
 */
export const SLOT_FRAMES = 1 << 14;
/** Quanto é copiado de uma vez antes de devolver a vez para a tela e o som (por fatia de trabalho). */
const SLICE_BYTES = 8 * 1024 * 1024;
/**
 * Música fora do ar (próxima/selecionada): cada 'append' leva no máximo isto (~0,34 s a 48 kHz).
 * A cópia de cada mensagem é feita dentro da thread de áudio; pedaços menores, um por vez, não
 * tomam o tempo de um bloco de som da música no ar.
 */
export const LOW_PIECE_FRAMES = SLOT_FRAMES;
/**
 * Trecho em volta do ponto de largada que vai junto com os blocos, antes de qualquer espera
 * (~5,5 s a 48 kHz). Com 2,7 s, um tranco da tela logo depois do play/busca deixava a faixa sem
 * dado. A cópia inicial na tela é só a janela (~1 MB por faixa estéreo), nunca a música inteira.
 */
export const WINDOW_FRAMES = 1 << 18;
const BACK_MARGIN_FRAMES = 1 << 15;

interface Job {
  port: StreamPort;
  audio: StreamAudio;
  priority: number;
  /** Trechos ainda por enviar, na ordem de envio. */
  queue: Array<[number, number]>;
  done: boolean;
  resolve: () => void;
  promise: Promise<void>;
}

export interface StreamHandle {
  /** Resolve quando todo o áudio foi entregue (ou o envio foi cancelado). */
  readonly done: Promise<void>;
  readonly finished: boolean;
  cancel(): void;
  /** Passa a enviar primeiro a partir deste ponto e com esta prioridade. */
  focus(frame: number, priority?: number): void;
}

/**
 * Trechos [início, fim) ainda faltando, começando em `from` e depois voltando ao começo.
 * Com `grid` > 1, os cortes caem na grade de pedaços do reprodutor: o ponto de partida desce até
 * o começo do pedaço dele e uma ponta torta (vinda de um trecho já presente) sai sozinha até a
 * próxima linha da grade, para os trechos seguintes chegarem alinhados (guardados sem cópia).
 */
export function planChunks(total: number, have: Array<[number, number]>, from: number, chunk = CHUNK_FRAMES, grid = 1): Array<[number, number]> {
  const missing: Array<[number, number]> = [];
  let cursor = 0;
  const sorted = [...have].sort((a, b) => a[0] - b[0]);
  for (const [s, e] of sorted) {
    if (s > cursor) missing.push([cursor, Math.min(s, total)]);
    cursor = Math.max(cursor, e);
  }
  if (cursor < total) missing.push([cursor, total]);
  const g = Math.max(1, grid | 0);
  const raw = Math.max(0, Math.min(total, from | 0));
  const start = g > 1 ? raw - (raw % g) : raw;
  const ahead: Array<[number, number]> = [];
  const behind: Array<[number, number]> = [];
  for (const [s, e] of missing) {
    if (e <= start) behind.push([s, e]);
    else if (s >= start) ahead.push([s, e]);
    else { behind.push([s, start]); ahead.push([start, e]); }
  }
  const out: Array<[number, number]> = [];
  for (const [s, e] of [...ahead, ...behind]) {
    let a = s;
    if (g > 1 && a % g !== 0) {
      const edge = Math.min(e, a - (a % g) + g);
      out.push([a, edge]);
      a = edge;
    }
    for (; a < e; a += chunk) out.push([a, Math.min(e, a + chunk)]);
  }
  return out;
}

/** Ordena e junta trechos que se tocam ou se sobrepõem. */
function mergeRanges(list: Array<[number, number]>): Array<[number, number]> {
  const sorted = list.filter((r) => r[1] > r[0]).sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** Trecho que vai junto na mensagem 'stream' (o reprodutor guarda cada pedaço sem copiar). */
interface StreamPiece {
  offset: number;
  left: Int16Array;
  right: Int16Array;
}

function alignDown(v: number): number {
  return v - (v % SLOT_FRAMES);
}

function alignUp(v: number): number {
  const r = v % SLOT_FRAMES;
  return r === 0 ? v : v + SLOT_FRAMES - r;
}

/** Buffers para transferir, sem repetir (mono manda o mesmo bloco nos dois lados). */
function transferList(pieces: StreamPiece[]): ArrayBuffer[] {
  const set = new Set<ArrayBuffer>();
  for (const p of pieces) {
    set.add(p.left.buffer as ArrayBuffer);
    set.add(p.right.buffer as ArrayBuffer);
  }
  return Array.from(set);
}

function remainingRanges(queue: Array<[number, number]>): Array<[number, number]> {
  return [...queue].sort((a, b) => a[0] - b[0]);
}

const defaultYield = () => new Promise<void>((resolve) => {
  // MessageChannel não sofre o atraso mínimo de 4 ms dos timers aninhados.
  if (typeof MessageChannel !== 'undefined') {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
    ch.port2.postMessage(null);
  } else {
    setTimeout(resolve, 0);
  }
});

export class AudioStreamer {
  private jobs = new Set<Job>();
  private running = false;
  private rr = 0;
  private yieldToMain: () => Promise<void>;
  private sliceBytes: number;
  // ritmo da música fora do ar, igual ao DiskStreamer (sem teto por padrão na classe: o
  // `audioStreamer` do programa liga o teto abaixo)
  private lowBytesPerSec: number;
  private lowReadyAt = 0;
  private paceWhen: () => boolean = () => true;
  /** Acorda a espera do teto quando chega trabalho novo (ex.: a música no ar). */
  private wake: (() => void) | null = null;

  constructor(yieldToMain: () => Promise<void> = defaultYield, sliceBytes = SLICE_BYTES, options?: { lowBytesPerSec?: number }) {
    this.yieldToMain = yieldToMain;
    this.sliceBytes = sliceBytes;
    this.lowBytesPerSec = options?.lowBytesPerSec ?? Number.POSITIVE_INFINITY;
  }

  /** Quando o ritmo vale (o motor passa "tem música tocando"); parado, a próxima vai em trechos grandes. */
  setPacing(when: () => boolean) {
    this.paceWhen = when;
  }

  private paced(job: Job): boolean {
    return job.priority > PRIORITY_ON_AIR && this.paceWhen();
  }

  private rateCapped(): boolean {
    return this.lowBytesPerSec > 0 && Number.isFinite(this.lowBytesPerSec);
  }

  /** Espera com setTimeout (não gira a thread da tela); kick() interrompe. */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, Math.max(1, Math.ceil(ms)));
      this.wake = done;
    });
  }

  /**
   * Começa a entregar `audio` ao reprodutor: manda na hora só o total e o trecho
   * [from - pouco, from + WINDOW] (e o começo, se `headFrames` > 0), alinhados à grade de pedaços,
   * e o resto em segundo plano. Nada do tamanho da música é criado.
   */
  start(port: StreamPort, audio: StreamAudio, options: { from: number; priority: number; headFrames?: number; window?: number; availableFrames?: number }): StreamHandle {
    const total = audio.length;
    // Só o começo está aberto (ex.: começo pronto lido do disco): manda o que existe e não
    // agenda o resto — quem chamou recomeça a entrega quando o áudio inteiro abrir.
    const available = Math.max(0, Math.min(total, options.availableFrames ?? total, audio.channels[0].length));
    const window = options.window ?? WINDOW_FRAMES;
    const from = Math.max(0, Math.min(total, options.from | 0));
    const wanted: Array<[number, number]> = [];
    const head = Math.min(available, alignUp(Math.max(0, options.headFrames ?? 0)));
    if (head > 0) wanted.push([0, head]);
    // um pouco antes do ponto pedido: até a mensagem chegar, a música já andou alguns milissegundos
    // e o SoundTouch lê à frente. As pontas caem na grade de pedaços do reprodutor.
    const wStart = alignDown(Math.max(0, from - BACK_MARGIN_FRAMES));
    const wEnd = Math.min(available, alignUp(from + window));
    if (wEnd > wStart) wanted.push([wStart, wEnd]);
    const have = mergeRanges(wanted);

    const src = audio.channels;
    const pieces: StreamPiece[] = [];
    for (const [s, e] of have) {
      const left = src[0].slice(s, e);
      pieces.push({ offset: s, left, right: src[1] ? src[1].slice(s, e) : left });
    }
    port.postMessage({ type: 'stream', total, stereo: !!src[1], pieces }, transferList(pieces));
    const queue = available < total ? [] : planChunks(total, have, from, CHUNK_FRAMES, SLOT_FRAMES);
    return this.enqueue(port, audio, queue, options.priority);
  }

  /** O reprodutor já tem os blocos (ex.: começo pronto do disco); só envia o que falta. */
  resume(port: StreamPort, audio: StreamAudio, have: Array<[number, number]>, options: { from: number; priority: number }): StreamHandle {
    return this.enqueue(port, audio, planChunks(audio.length, have, options.from, CHUNK_FRAMES, SLOT_FRAMES), options.priority);
  }

  private enqueue(port: StreamPort, audio: StreamAudio, queue: Array<[number, number]>, priority: number): StreamHandle {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    const job: Job = { port, audio, priority, queue, done: false, resolve, promise };
    if (queue.length === 0) this.finish(job);
    else {
      this.jobs.add(job);
      this.kick();
    }
    const finish = (j: Job) => this.finish(j);
    const kick = () => this.kick();
    return {
      done: promise,
      get finished() { return job.done; },
      cancel() { finish(job); },
      focus(frame: number, prio?: number) {
        if (job.done) return;
        if (typeof prio === 'number') job.priority = prio;
        job.queue = planChunks(audio.length, invert(audio.length, remainingRanges(job.queue)), frame, CHUNK_FRAMES, SLOT_FRAMES);
        kick();
      },
    };
  }

  private finish(job: Job) {
    if (job.done) return;
    job.done = true;
    job.queue = [];
    this.jobs.delete(job);
    job.resolve();
  }

  /** Quantos envios ainda estão em andamento (para diagnóstico e testes). */
  pending(): number {
    return this.jobs.size;
  }

  private kick() {
    if (this.running) {
      // a música no ar (ou um focus) não espera o fim da pausa do teto da próxima
      this.wake?.();
      return;
    }
    this.running = true;
    void this.loop();
  }

  private next(): Job | null {
    let best = Number.POSITIVE_INFINITY;
    for (const j of this.jobs) best = Math.min(best, j.priority);
    const same = Array.from(this.jobs).filter((j) => j.priority === best);
    if (same.length === 0) return null;
    this.rr = (this.rr + 1) % same.length;
    return same[this.rr];
  }

  private async loop() {
    try {
      while (this.jobs.size > 0) {
        let budget = this.sliceBytes;
        let waitMs = 0;
        while (budget > 0 && this.jobs.size > 0) {
          const job = this.next();
          if (!job) break;
          // fora do ar com música tocando: pedaços pequenos e teto de bytes por segundo. Parado,
          // nada a proteger: trechos grandes no orçamento da fatia, como a do ar.
          const low = this.paced(job);
          if (low && this.rateCapped()) {
            const wait = this.lowReadyAt - nowMs();
            if (wait > 0) { waitMs = wait; break; }
          }
          const range = job.queue.shift();
          if (!range) { this.finish(job); continue; }
          const s = range[0];
          let e = range[1];
          // o resto do trecho volta para a frente da fila (a ordem não muda e focus/cancel
          // continuam valendo para ele)
          if (low && e - s > LOW_PIECE_FRAMES) {
            job.queue.unshift([s + LOW_PIECE_FRAMES, e]);
            e = s + LOW_PIECE_FRAMES;
          }
          const ch = job.audio.channels;
          const left = ch[0].slice(s, e);
          const right = ch[1] ? ch[1].slice(s, e) : left;
          try {
            job.port.postMessage({ type: 'append', offset: s, left, right }, right === left ? [left.buffer] : [left.buffer, right.buffer]);
          } catch {
            // reprodutor já descartado
            this.finish(job);
            continue;
          }
          const bytes = left.byteLength + (right === left ? 0 : right.byteLength);
          budget -= bytes;
          if (low && this.rateCapped()) {
            this.lowReadyAt = Math.max(nowMs(), this.lowReadyAt) + (bytes / this.lowBytesPerSec) * 1000;
          }
          if (job.queue.length === 0) this.finish(job);
          // devolve a vez depois de cada pedaço fora do ar: as mensagens chegam espaçadas na thread
          // de áudio em vez de em rajada. next() só escolhe fora do ar quando a do ar não tem fila.
          if (low) break;
        }
        if (this.jobs.size > 0) {
          if (waitMs > 0) await this.sleep(waitMs);
          else await this.yieldToMain();
        }
      }
    } finally {
      this.running = false;
    }
  }
}

/** Complemento de `missing` em [0, total): o que o reprodutor já tem. */
function invert(total: number, missing: Array<[number, number]>): Array<[number, number]> {
  const have: Array<[number, number]> = [];
  let cursor = 0;
  for (const [s, e] of missing) {
    if (s > cursor) have.push([cursor, s]);
    cursor = Math.max(cursor, e);
  }
  if (cursor < total) have.push([cursor, total]);
  return have;
}

// ---------- leitura antecipada direto do disco ----------

/** Fonte que lê trechos do arquivo na taxa da saída, sem abrir o arquivo inteiro. */
export interface RangeReader {
  sampleRate: number;
  /** Quadros tocáveis do clipe (já com os cortes de início/fim aplicados). */
  length: number;
  channelCount: number;
  read(start: number, frames: number): Promise<Int16Array[]>;
}

export interface DiskHandle extends StreamHandle {
  /** true quando o trecho do ponto de largada já chegou ao reprodutor; false se cancelou ou falhou. */
  readonly first: Promise<boolean>;
  readonly failed: boolean;
  /** Trechos que já chegaram ao reprodutor. */
  delivered(): Array<[number, number]>;
}

interface DiskJob {
  port: StreamPort;
  reader: RangeReader;
  priority: number;
  queue: Array<[number, number]>;
  inFlight: number;
  done: boolean;
  failed: boolean;
  firstPending: boolean;
  firstResolve: (ok: boolean) => void;
  resolve: () => void;
  /** Tentativas gastas por trecho (chave: o começo dele). */
  retries: Map<number, number>;
  have: Array<[number, number]>;
  /** Trechos que não abriram: ficam para o fim, para não segurar o resto da faixa. */
  bad: number;
  badInRow: number;
}

/** Trecho já lido do disco, a partir de `start` (quadros já com os cortes aplicados). */
export interface InitialWindow {
  start: number;
  channels: Int16Array[];
}

/**
 * Os n primeiros quadros de `arr` num bloco que pode ser transferido: o próprio array quando ele
 * é o bloco inteiro (o caso normal, vindo do leitor), senão uma cópia só desse trecho.
 * `same`/`sameOut`: o canal direito que é o mesmo array do esquerdo reaproveita a mesma saída.
 */
function ownedView(arr: Int16Array, n: number, same?: Int16Array, sameOut?: Int16Array): Int16Array {
  if (same && arr === same && sameOut) return sameOut;
  const whole = arr.byteOffset === 0 && arr.length === n && arr.byteLength === arr.buffer.byteLength && arr.buffer instanceof ArrayBuffer;
  return whole ? arr : arr.slice(0, n);
}

/** Quantas leituras do disco ao mesmo tempo (para todas as faixas juntas). */
const DISK_CONCURRENCY = 6;
export const DISK_CHUNK_FRAMES = 1 << 16;
const DISK_RETRIES = 2;
/** Espera antes de cada nova tentativa: uma falha passageira do disco não gasta todas de uma vez. */
const DISK_RETRY_WAIT_MS = [120, 400];
/**
 * Leitura sem resposta: conta como falha. Uma leitura presa segurava a vaga para sempre, e com as
 * vagas todas presas nenhuma música do projeto recebia áudio até fechar o programa.
 */
const DISK_READ_TIMEOUT_MS = 8000;

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DOMException('leitura sem resposta', 'TimeoutError')), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}
/**
 * Próxima/selecionada com uma música no ar: uma leitura por vez e no máximo ~12 MB/s. Sem teto,
 * 6 leituras rápidas despejavam dezenas de 'append' no mesmo instante na thread de áudio (cada um
 * copia 64k quadros lá dentro) e o som no ar engasgava. 12 MB/s ainda lê uma música de 16 faixas
 * estéreo de 5 min em ~75 s, bem antes de ela entrar.
 */
const LOW_CONCURRENCY = 1;
const LOW_BYTES_PER_SEC = 12 * 1024 * 1024;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

// Declarado aqui, depois do teto: a música em memória fora do ar copia para a mesma thread de
// áudio que a lida do disco, então usa o mesmo teto com música tocando.
export const audioStreamer = new AudioStreamer(defaultYield, SLICE_BYTES, { lowBytesPerSec: LOW_BYTES_PER_SEC });

/**
 * Como os programas de gravação fazem: cada faixa lê do disco os próximos trechos a partir do
 * ponto que está tocando, poucas leituras por vez, a música no ar na frente. Nada é convertido
 * ou aberto inteiro antes do Play.
 */
export class DiskStreamer {
  private jobs = new Set<DiskJob>();
  private active = 0;
  private rr = 0;
  private concurrency: number;
  private chunk: number;
  // ritmo das leituras de baixa prioridade (próxima/selecionada)
  private lowConcurrency: number;
  private lowBytesPerSec: number;
  private lowActive = 0;
  private lowReadyAt = 0;
  private lowTimer: ReturnType<typeof setTimeout> | null = null;
  private paceWhen: () => boolean = () => true;
  private lowPiece: number;
  private yieldBetween: () => Promise<void>;
  private readTimeoutMs: number;

  constructor(options?: { readTimeoutMs?: number; concurrency?: number; chunkFrames?: number; lowConcurrency?: number; lowBytesPerSec?: number; lowPieceFrames?: number; yieldBetween?: () => Promise<void> }) {
    this.concurrency = options?.concurrency ?? DISK_CONCURRENCY;
    this.chunk = options?.chunkFrames ?? DISK_CHUNK_FRAMES;
    this.lowPiece = Math.max(1, options?.lowPieceFrames ?? LOW_PIECE_FRAMES);
    this.yieldBetween = options?.yieldBetween ?? defaultYield;
    this.readTimeoutMs = options?.readTimeoutMs ?? DISK_READ_TIMEOUT_MS;
    this.lowConcurrency = Math.max(1, options?.lowConcurrency ?? LOW_CONCURRENCY);
    this.lowBytesPerSec = options?.lowBytesPerSec ?? LOW_BYTES_PER_SEC;
  }

  /** Quando o ritmo vale (o motor passa "tem música tocando"); parado, a próxima lê na velocidade do disco. */
  setPacing(when: () => boolean) {
    this.paceWhen = when;
  }

  private paced(job: DiskJob): boolean {
    return job.priority > PRIORITY_ON_AIR && this.lowBytesPerSec > 0 && Number.isFinite(this.lowBytesPerSec) && this.paceWhen();
  }

  private wakeLowLater(ms: number) {
    if (this.lowTimer !== null) return;
    this.lowTimer = setTimeout(() => {
      this.lowTimer = null;
      this.pump();
    }, Math.max(1, Math.ceil(ms)));
  }

  /**
   * `initial`: trecho(s) já lido(s) (ex.: o da largada, lido antes de parar a música anterior).
   * Vão junto na mensagem 'stream' do jeito que chegaram do leitor (transferidos, sem cópia);
   * o reprodutor monta a tabela de pedaços. Nada do tamanho da música é criado.
   */
  start(port: StreamPort, reader: RangeReader, options: { from: number; priority: number; initial?: InitialWindow | InitialWindow[]; have?: Array<[number, number]> }): DiskHandle {
    const total = reader.length;
    const stereo = reader.channelCount > 1;
    const wanted: Array<[number, number]> = [];
    const pieces: StreamPiece[] = [];
    const inits = options.initial ? (Array.isArray(options.initial) ? options.initial : [options.initial]) : [];
    for (const init of inits) {
      const c0 = init?.channels[0];
      if (!c0?.length) continue;
      const s = Math.max(0, Math.min(total, init.start | 0));
      const n = Math.min(c0.length, total - s);
      if (n <= 0) continue;
      const left = ownedView(c0, n);
      const right = stereo ? ownedView(init.channels[1] ?? c0, n, c0, left) : left;
      pieces.push({ offset: s, left, right });
      wanted.push([s, s + n]);
    }
    // Continuação (`have`): o reprodutor já tem estes trechos. Sem 'stream', que apagaria tudo.
    const have = mergeRanges(options.have ? [...options.have] : wanted);
    if (!options.have) port.postMessage({ type: 'stream', total, stereo, pieces }, transferList(pieces));
    const from = Math.max(0, Math.min(total, options.from | 0));
    let resolve!: () => void;
    const done = new Promise<void>((r) => { resolve = r; });
    let firstResolve!: (ok: boolean) => void;
    const first = new Promise<boolean>((r) => { firstResolve = r; });
    const job: DiskJob = {
      port, reader, priority: options.priority,
      queue: planChunks(total, have, from, this.chunk, SLOT_FRAMES),
      inFlight: 0, done: false, failed: false, firstPending: have.length === 0, firstResolve, resolve, retries: new Map(),
      have, bad: 0, badInRow: 0,
    };
    if (!job.firstPending) firstResolve(true);
    if (job.queue.length === 0) {
      this.finish(job, true);
    } else {
      this.jobs.add(job);
      this.pump();
    }
    const finish = (ok: boolean) => this.finish(job, ok);
    const pump = () => this.pump();
    return {
      done,
      first,
      get finished() { return job.done; },
      get failed() { return job.failed; },
      delivered: () => mergeRanges(job.have),
      cancel() { finish(false); },
      focus(frame: number, prio?: number) {
        if (job.done) return;
        if (typeof prio === 'number') job.priority = prio;
        // reordena o que falta a partir do novo ponto
        const missing = [...job.queue].sort((a, b) => a[0] - b[0]);
        job.queue = [];
        const start = Math.max(0, Math.min(total, frame | 0));
        const ahead = missing.filter((r) => r[1] > start);
        const behind = missing.filter((r) => r[1] <= start);
        job.queue = [...ahead, ...behind];
        pump();
      },
    };
  }

  pending(): number {
    return this.jobs.size;
  }

  private finish(job: DiskJob, ok: boolean) {
    if (job.done) return;
    job.done = true;
    job.queue = [];
    this.jobs.delete(job);
    if (job.firstPending) { job.firstPending = false; job.firstResolve(ok && !job.failed); }
    job.resolve();
  }

  private pick(): DiskJob | null {
    let best = Number.POSITIVE_INFINITY;
    for (const j of this.jobs) if (j.queue.length > 0) best = Math.min(best, j.priority);
    const same = Array.from(this.jobs).filter((j) => j.priority === best && j.queue.length > 0);
    if (same.length === 0) return null;
    this.rr = (this.rr + 1) % same.length;
    return same[this.rr];
  }

  private pump() {
    while (this.active < this.concurrency) {
      const job = this.pick();
      if (!job) return;
      // pick() só devolve baixa prioridade quando a música no ar não tem nada na fila
      const low = this.paced(job);
      if (low) {
        if (this.lowActive >= this.lowConcurrency) return;
        const wait = this.lowReadyAt - nowMs();
        if (wait > 0) { this.wakeLowLater(wait); return; }
      }
      const range = job.queue.shift()!;
      this.active++;
      job.inFlight++;
      if (low) {
        this.lowActive++;
        const bytes = (range[1] - range[0]) * Math.max(1, job.reader.channelCount) * 2;
        this.lowReadyAt = Math.max(nowMs(), this.lowReadyAt) + (bytes / this.lowBytesPerSec) * 1000;
      }
      void this.readOne(job, range).finally(() => {
        this.active--;
        if (low) this.lowActive--;
        job.inFlight--;
        if (!job.done && job.queue.length === 0 && job.inFlight === 0) {
          job.failed = job.bad > 0;
          this.finish(job, !job.failed);
        }
        this.pump();
      });
    }
  }

  private async readOne(job: DiskJob, [s, e]: [number, number]) {
    let channels: Int16Array[];
    try {
      channels = await withTimeout(job.reader.read(s, e - s), this.readTimeoutMs);
      // trecho do meio que volta vazio é arquivo cortado, não fim da faixa
      if (!channels[0]?.length && s < job.reader.length - SLOT_FRAMES) throw new Error('trecho vazio');
    } catch (err) {
      if (job.done) return;
      // sem resposta já gastou o tempo de espera: só mais uma tentativa
      const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
      const tries = job.retries.get(s) ?? 0;
      job.retries.set(s, tries + (timedOut ? 2 : 1));
      if (tries < DISK_RETRIES) {
        if (!timedOut) await wait(DISK_RETRY_WAIT_MS[tries] ?? 400);
        if (!job.done) job.queue.unshift([s, e]);
        return;
      }
      // um trecho ruim isolado não derruba a faixa: o resto chega antes, e só ele fica faltando
      job.bad++;
      if (++job.badInRow < 2 && job.have.length > 0) return;
      // o disco não respondeu: quem chamou cai para o áudio aberto na memória
      job.failed = true;
      this.finish(job, false);
      return;
    }
    if (job.done || !channels[0] || channels[0].length === 0) return;
    job.badInRow = 0;
    job.retries.delete(s);
    const left = channels[0];
    const right = channels[1] ?? left;
    const n = left.length;
    // Fora do ar com música tocando: a leitura vai em pedaços pequenos, um por vez, para a cópia
    // de cada 'append' na thread de áudio não tomar o tempo de um bloco da música no ar. Se ela
    // virar a música no ar no meio (focus), o resto sai de uma vez, como antes.
    let at = 0;
    while (at < n && this.paced(job)) {
      const end = Math.min(n, at + this.lowPiece);
      if (at === 0 && end === n) break; // cabe num pedaço só: manda inteiro abaixo
      const l = left.slice(at, end);
      const r = right === left ? l : right.slice(at, end);
      try {
        job.port.postMessage({ type: 'append', offset: s + at, left: l, right: r }, r === l ? [l.buffer] : [l.buffer, r.buffer]);
      } catch {
        this.finish(job, false);
        return;
      }
      job.have.push([s + at, s + end]);
      at = end;
      if (at < n) {
        await this.yieldBetween();
        if (job.done) return; // cancelado entre um pedaço e outro
      }
    }
    if (at < n) {
      const l = at === 0 ? left : left.slice(at);
      const r = right === left ? l : at === 0 ? right : right.slice(at);
      try {
        job.port.postMessage({ type: 'append', offset: s + at, left: l, right: r }, r === l ? [l.buffer] : [l.buffer, r.buffer]);
      } catch {
        this.finish(job, false);
        return;
      }
      job.have.push([s + at, s + n]);
    }
    if (job.firstPending) { job.firstPending = false; job.firstResolve(true); }
  }
}

export const diskStreamer = new DiskStreamer();
