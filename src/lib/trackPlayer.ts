// Reprodutor único por faixa ('track-player'), ligado no motor só com a chave vs_track_player.
//
// Em vez de um AudioWorkletNode por clipe, cada faixa folha tem um nó só, e cada clipe vira uma
// pista (lane) dentro dele. Para o motor continuar igual, cada clipe ganha uma ClipHandle que
// imita a parte do AudioWorkletNode que o motor usa:
// - port.postMessage / port.onmessage: a mensagem sai com {lane, gen} e a resposta da pista volta
//   só para a ClipHandle dela (aviso de pista solta ou de geração velha é descartado);
// - connect / disconnect: o portão de estacionamento (parkNode/unparkNode) só marca o estado,
//   porque o nó da faixa já não roda pista parada. disconnect() sem destino solta a pista;
// - onprocessorerror: um 'laneError' da pista tem o mesmo tratamento de um clip-player que caiu.
//   A pista que quebra na thread de áudio primeiro passa para a reserva (clipPlayerProcessor.js,
//   FAILOVER_FADE_FRAMES): ela segue no mesmo ponto, no mesmo bloco, e o aviso 'laneFailover' chega
//   à ClipHandle como qualquer outra mensagem (o motor só registra). O laneError fica para a pista
//   em que a reserva não resolveu.
// O ganho do clipe (clipGain) vira um GainShim: as chamadas de AudioParam do motor (fades,
// rampas, o fade de 12 ms do Stop) vão para a pista na mensagem 'env', na mesma ordem.
//
// Uma porta virtual por ClipHandle, estável: o bloco de memória compartilhada (sharedClipStore,
// guardado por porta) funciona igual ao do clip-player.
import { GainShim, type ParamEvent } from './gainShim.ts';
import { releaseSharedStore } from './sharedClipStore.ts';

export const TRACK_PLAYER_LS = 'vs_track_player';

/**
 * Reprodutor por faixa desligado até o programa abrir de novo: um nó 'track-player' caiu com erro
 * interno (processorerror). As próximas músicas tocam pelo clip-player, como antes do motor novo.
 */
let trackPlayerOffReason: string | null = null;
let onTrackPlayerOff: ((reason: string) => void) | null = null;

/** Quem avisa o dono quando o reprodutor por faixa se desliga sozinho (o motor registra). */
export function setTrackPlayerOffHandler(fn: ((reason: string) => void) | null) {
  onTrackPlayerOff = fn;
}

/** Desliga o reprodutor por faixa nesta abertura do programa (a música no ar termina como está). */
export function turnOffTrackPlayer(reason: string) {
  if (trackPlayerOffReason) return;
  trackPlayerOffReason = reason;
  try { onTrackPlayerOff?.(reason); } catch { /* o aviso não pode impedir o resto */ }
}

/**
 * Reprodutor por faixa (motor novo): ligado por padrão em todas as versões desde 04/12/2026.
 * '0' na chave desliga (suporte); um nó que caiu desliga até reabrir o programa.
 */
export function readTrackPlayerKey(): boolean {
  if (trackPlayerOffReason) return false;
  try {
    return globalThis.localStorage?.getItem(TRACK_PLAYER_LS) !== '0';
  } catch {
    return true;
  }
}

/**
 * Teto (bytes) das vozes guardadas nas pistas paradas, por thread de áudio (parkedSpareCap em
 * clipPlayerProcessor.js), pela memória da máquina: 16 MB até 4 GB, 32 MB até 8 GB e 64 MB acima.
 * Sem a medida, conta como 8 GB.
 */
export function parkedSpareBytesFor(totalMemory: number | undefined): number {
  const gb = typeof totalMemory === 'number' && totalMemory > 0 ? totalMemory / 1024 ** 3 : 8;
  const mb = gb <= 4.5 ? 16 : gb <= 8.5 ? 32 : 64;
  return mb * 1024 * 1024;
}

function machineMemory(): number | undefined {
  try {
    return (globalThis as { vsDesktop?: { totalMemory?: number } }).vsDesktop?.totalMemory;
  } catch {
    return undefined;
  }
}

/**
 * Depois de cada largada, o pool pede a cada nó uma voz guardada para as pistas que soam com
 * SoundTouch ('spares', clipPlayerProcessor.js fillSpares): a primeira busca, salto de loop ou troca de
 * BPM com a música tocando reaproveita a voz em vez de criar um SoundTouch por pista no mesmo lote.
 * Duas rodadas (ms depois da largada): a primeira com as pistas já soando, a segunda para as que
 * entraram depois ou não couberam na vez da thread. Um nó por vez, SPARE_STEP_MS entre eles (~2
 * blocos): a criação fica repartida, fora do clique.
 */
export const SPARE_ROUNDS_MS = [250, 1250];
export const SPARE_STEP_MS = 6;

function unrefTimer(t: ReturnType<typeof setTimeout>) {
  (t as unknown as { unref?: () => void }).unref?.();
}

/** Mensagem que chega do nó (ou da pista). */
type NodeEvent = { data: Record<string, unknown> | null | undefined };

/** O pedaço do AudioWorkletNode 'track-player' que este arquivo usa. */
export interface TrackNodeLike {
  port: {
    postMessage(message: unknown, transfer?: Transferable[]): void;
    onmessage: ((ev: NodeEvent) => void) | null;
  };
  onprocessorerror: ((ev: Event) => void) | null;
}

/** Porta da pista: igual à do nó para quem escreve, com o número da pista posto aqui. */
export interface ClipPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: { data: Record<string, unknown> }) => void) | null;
}

/** Ganho do clipe com o connect/disconnect que o motor chama num GainNode (sem efeito no som). */
export class ClipGainShim extends GainShim {
  connect<T>(dest: T): T {
    return dest;
  }

  disconnect(): void {
    /* o som da pista já sai pelo nó da faixa */
  }
}

/** Pan do clipe na faixa filha: o pan é o da faixa inteira; connect/disconnect não mexem no circuito. */
export class ClipPanShim {
  readonly pan: AudioParam;

  constructor(pan: AudioParam) {
    this.pan = pan;
  }

  connect<T>(dest: T): T {
    return dest;
  }

  disconnect(): void {
    /* o pan é da faixa; solto pela faixa, não pelo clipe */
  }
}

/** Um clipe dentro do nó da faixa, com a cara de um AudioWorkletNode para o motor. */
export class ClipHandle {
  readonly lane: number;
  readonly gen: number;
  readonly port: ClipPort;
  /** O motor escreve aqui (listen); chamado quando a pista cai, como no clip-player. */
  onprocessorerror: ((ev: Event) => void) | null = null;
  /** Ligado ao ganho do clipe (o portão só marca; a pista parada já não roda). */
  connected = false;
  /** Pista solta ('stop', 'drop', disconnect() ou erro): mensagens novas não saem mais. */
  dead = false;
  private readonly owner: TrackPlayer;
  private readonly onFail: ((h: ClipHandle) => void) | null;
  private env: ParamEvent[] = [];
  private envQueued = false;
  /** Largada em cujo relógio provisório o envelope da fila foi marcado (0: relógio real). */
  private envArm = 0;

  constructor(owner: TrackPlayer, lane: number, gen: number, onFail: ((h: ClipHandle) => void) | null) {
    this.owner = owner;
    this.lane = lane;
    this.gen = gen;
    this.onFail = onFail;
    const self = this;
    this.port = {
      onmessage: null,
      postMessage(message: unknown, transfer?: Transferable[]) {
        self.post(message, transfer);
      },
    };
  }

  /** Ganho do clipe: cada chamada de AudioParam vira um evento 'env' desta pista. */
  makeGain(clock: () => number, defaultValue = 1): ClipGainShim {
    return new ClipGainShim(clock, (ev) => this.pushEnv(ev), defaultValue);
  }

  connect<T>(dest: T): T {
    this.connected = true;
    return dest;
  }

  /** A pista é deste nó? (pista guardada só volta ao circuito se o nó da faixa ainda é o mesmo) */
  ownedBy(player: TrackPlayer): boolean {
    return this.owner === player && !this.dead && !player.dead;
  }

  /** Sem destino: solta a pista (o clip-player desligado de tudo nunca mais soava). Com destino: estaciona. */
  disconnect(dest?: unknown): void {
    if (dest !== undefined) {
      this.connected = false;
      return;
    }
    this.connected = false;
    if (this.dead) return;
    this.post({ type: 'drop' });
  }

  private pushEnv(ev: ParamEvent) {
    if (this.dead) return;
    // uma mensagem leva eventos de um relógio só: mudou a largada da marcação, sai o que já estava
    const arm = this.owner.envArm;
    if (this.env.length > 0 && arm !== this.envArm) this.flushEnv();
    this.envArm = arm;
    this.env.push(ev);
    if (this.envQueued) return;
    this.envQueued = true;
    // as chamadas de um fade inteiro vão juntas numa mensagem só
    queueMicrotask(() => this.flushEnv());
  }

  /**
   * Manda o envelope que está na fila (antes de qualquer outra mensagem, para manter a ordem).
   * Marcado no relógio provisório de uma largada decidida no áudio, ele leva `arm`: a pista o
   * aplica na hora real da largada, deslocado (clipPlayerProcessor.js, settleEnv).
   */
  flushEnv() {
    this.envQueued = false;
    if (this.env.length === 0 || this.dead) {
      this.env.length = 0;
      return;
    }
    const events = this.env;
    this.env = [];
    this.owner.send(this.envArm
      ? { type: 'env', lane: this.lane, gen: this.gen, events, arm: this.envArm }
      : { type: 'env', lane: this.lane, gen: this.gen, events });
  }

  private post(message: unknown, transfer?: Transferable[]) {
    if (this.dead) return;
    const m = (message && typeof message === 'object' ? message : {}) as Record<string, unknown>;
    if (m.type === 'ping') {
      this.flushEnv();
      this.owner.ping(this, m.round);
      return;
    }
    this.flushEnv();
    // cópia rasa: o objeto de quem chamou não muda, e os blocos de áudio não são copiados
    this.owner.send({ ...m, lane: this.lane, gen: this.gen }, transfer);
    if (m.type === 'stop' || m.type === 'drop') this.release();
  }

  /** Resposta da pista (já conferidas pista e geração). */
  deliver(data: Record<string, unknown>) {
    if (this.dead) return;
    const fn = this.port.onmessage;
    if (fn) fn({ data });
  }

  /** A pista caiu (laneError ou o nó inteiro): mesmo tratamento do clip-player que parou com erro. */
  fail(message: string) {
    if (this.dead) return;
    this.release();
    const ev = makeErrorEvent(message);
    try { this.onprocessorerror?.(ev); } catch { /* o aviso não pode impedir o resto */ }
    try { this.onFail?.(this); } catch { /* idem */ }
  }

  private release() {
    if (this.dead) return;
    this.dead = true;
    this.env.length = 0;
    this.owner.forget(this);
    // o bloco de áudio da pista volta para os guardados (reaproveitado por outra pista)
    releaseSharedStore(this.port);
  }

  /** O nó da faixa foi desligado de propósito: a pista sai calada, sem aviso de erro nem recriação. */
  detach() {
    this.dead = true;
    this.env.length = 0;
    releaseSharedStore(this.port);
  }
}

function makeErrorEvent(message: string): Event {
  const E = (globalThis as { ErrorEvent?: typeof ErrorEvent }).ErrorEvent;
  if (typeof E === 'function') {
    try { return new E('processorerror', { message }); } catch { /* cai no objeto simples */ }
  }
  return { type: 'processorerror', message } as unknown as Event;
}

/** Um nó 'track-player' e as pistas dele. */
export class TrackPlayer {
  readonly node: TrackNodeLike;
  private handles = new Map<number, ClipHandle>();
  // rodada do ping -> pistas que perguntaram (um ping só por rodada para o nó inteiro)
  private asked = new Map<unknown, Set<ClipHandle>>();
  private nextLane = 1;
  private nextGen = 1;
  /** O nó inteiro caiu: as pistas já receberam o erro e ele não recebe pista nova. */
  dead = false;
  /** O processador confirmou o relógio compartilhado ('clockOk'). Sem isso a largada vai por mensagem. */
  clockOk = false;
  /** Hora real de uma largada armada, como a thread de áudio decidiu (TrackPlayerPool repassa ao motor). */
  onLaunched: ((arm: number, at: number, asked: number, info?: LaunchInfo) => void) | null = null;
  /** Largada em cujo relógio provisório o motor marca envelopes agora (o pool diz; 0: relógio real). */
  envTag: () => number = () => 0;
  /**
   * Erro do nó fora das pistas ('nodeFault'): o nó segurou o erro e seguiu tocando (só um erro que se
   * repete vários blocos seguidos o derruba, e aí vem o processorerror). O pool repassa ao motor.
   */
  onFault: ((message: string) => void) | null = null;
  private readonly onNodeDead: ((p: TrackPlayer) => void) | null;

  constructor(node: TrackNodeLike, onNodeDead?: (p: TrackPlayer) => void) {
    this.node = node;
    this.onNodeDead = onNodeDead ?? null;
    node.port.onmessage = (ev) => this.receive(ev?.data);
    node.onprocessorerror = () => this.failAll('processorerror');
  }

  get size(): number {
    return this.handles.size;
  }

  get envArm(): number {
    return this.envTag();
  }

  // Lote aberto: as mensagens ficam juntas e saem numa só ('batch') no endBatch. Na troca de
  // música cada nó recebe uma mensagem por faixa, e não uma por clipe.
  // seen: o mesmo buffer só entra uma vez na lista (Set: com centenas de pedaços por troca, o
  // includes na lista virava conta quadrática dentro do clique)
  private batch: { items: Record<string, unknown>[]; transfer: Transferable[]; seen: Set<Transferable> } | null = null;
  private batchDepth = 0;

  beginBatch() {
    this.batchDepth++;
    if (!this.batch) this.batch = { items: [], transfer: [], seen: new Set() };
  }

  /** Fecha o lote: os envelopes ainda na fila entram nele, e tudo sai numa mensagem só. */
  endBatch() {
    if (this.batchDepth > 0) this.batchDepth--;
    if (this.batchDepth > 0 || !this.batch) return;
    for (const h of Array.from(this.handles.values())) h.flushEnv();
    const b = this.batch;
    this.batch = null;
    if (b.items.length === 0) return;
    if (b.items.length === 1) this.send(b.items[0], b.transfer);
    else this.send({ type: 'batch', items: b.items }, b.transfer);
  }

  /** Liga o relógio de largada compartilhado (TrackPlayerPool) a este nó. */
  attachClock(buffer: SharedArrayBuffer) {
    this.send({ type: 'clock', buffer });
  }

  /** Largada por mensagem (sem memória compartilhada): as pistas armadas com `arm` largam em `at`. */
  launch(arm: number, at: number) {
    this.send({ type: 'launch', arm, at });
  }

  /** Cria a pista do clipe ('add' com as opções que o clip-player recebia em processorOptions). */
  addClip(options: Record<string, unknown>, onFail?: (h: ClipHandle) => void): ClipHandle {
    const h = new ClipHandle(this, this.nextLane++, this.nextGen++, onFail ?? null);
    this.handles.set(h.lane, h);
    this.send({ type: 'add', lane: h.lane, gen: h.gen, options });
    return h;
  }

  send(message: Record<string, unknown>, transfer?: Transferable[]) {
    if (this.dead) return;
    if (this.batch) {
      this.batch.items.push(message);
      const b = this.batch;
      if (transfer) for (const t of transfer) if (!b.seen.has(t)) { b.seen.add(t); b.transfer.push(t); }
      return;
    }
    try {
      if (transfer && transfer.length) this.node.port.postMessage(message, transfer);
      else this.node.port.postMessage(message);
    } catch { /* nó já fechado */ }
  }

  ping(h: ClipHandle, round: unknown) {
    const set = this.asked.get(round);
    if (set) {
      set.add(h);
      return;
    }
    // quem perguntou entra antes do envio: a resposta pode voltar antes de postMessage retornar
    this.asked.set(round, new Set([h]));
    this.send({ type: 'ping', round });
  }

  forget(h: ClipHandle) {
    if (this.handles.get(h.lane) === h) this.handles.delete(h.lane);
    for (const s of this.asked.values()) s.delete(h);
  }

  private receive(d: Record<string, unknown> | null | undefined) {
    if (!d) return;
    const type = d.type;
    if (type === 'pong' && Array.isArray(d.lanes)) {
      this.pong(d);
      return;
    }
    if (type === 'clockOk') {
      this.clockOk = true;
      return;
    }
    if (type === 'nodeFault') {
      try { this.onFault?.(typeof d.message === 'string' ? d.message : 'nodeFault'); } catch { /* o aviso não pode impedir o resto */ }
      return;
    }
    // avisos de várias pistas do mesmo bloco de som, numa mensagem só
    if (type === 'many' && Array.isArray(d.items)) {
      for (const item of d.items as Array<Record<string, unknown>>) this.receive(item);
      return;
    }
    // hora real de uma largada armada (a thread de áudio pode ter adiado, ver resolveLaunch)
    if (type === 'launched') {
      if (typeof d.arm === 'number' && typeof d.at === 'number') {
        const info = typeof d.expected === 'number'
          ? { armed: typeof d.armed === 'number' ? d.armed : 0, expected: d.expected, deadline: d.deadline === true }
          : undefined;
        this.onLaunched?.(d.arm, d.at, typeof d.asked === 'number' ? d.asked : d.at, info);
      }
      return;
    }
    const h = this.handleOf(d);
    if (!h) return;
    if (type === 'laneError') {
      h.fail(typeof d.message === 'string' ? d.message : 'laneError');
      return;
    }
    h.deliver(d);
  }

  /** Pista e geração conferem com uma ClipHandle viva? Senão é aviso atrasado: descartado. */
  private handleOf(d: Record<string, unknown>): ClipHandle | null {
    if (typeof d.lane !== 'number') return null;
    const h = this.handles.get(d.lane);
    if (!h || h.dead || h.gen !== ((d.gen as number) | 0)) return null;
    return h;
  }

  /** Um pong do nó vira um pong por pista, igual ao do clip-player, só para quem perguntou. */
  private pong(d: Record<string, unknown>) {
    const round = d.round;
    const set = this.asked.get(round);
    // rodadas anteriores sem resposta: a resposta não vem mais (o clip-player também não respondia)
    for (const k of Array.from(this.asked.keys())) {
      this.asked.delete(k);
      if (k === round) break;
    }
    if (!set || set.size === 0) return;
    const lanes = d.lanes as Array<Record<string, unknown>>;
    for (const e of lanes) {
      const h = this.handleOf(e);
      if (!h || !set.has(h)) continue;
      h.deliver({
        type: 'pong', round, peak: e.peak, runs: e.runs, now: d.now,
        startIn: e.startIn, primed: e.primed, drained: e.drained, underrun: e.underrun,
        total: e.total, filled: e.filled, lane: e.lane, gen: e.gen,
      });
    }
  }

  /**
   * Desliga o nó de propósito (faixa apagada, projeto trocado): manda 'shutdown' e solta as
   * pistas sem aviso de erro, para o motor não recriar nada. Ele não recebe pista nova.
   */
  shutdown() {
    if (this.dead) return;
    this.send({ type: 'shutdown' });
    this.dead = true;
    const hs = Array.from(this.handles.values());
    this.handles.clear();
    this.asked.clear();
    for (const h of hs) h.detach();
    this.node.port.onmessage = null;
    this.node.onprocessorerror = null;
  }

  /** O nó caiu: cada pista recebe o erro (o motor recria cada clipe) e o nó sai de uso. */
  failAll(message: string) {
    if (this.dead) return;
    this.dead = true;
    const hs = Array.from(this.handles.values());
    this.handles.clear();
    this.asked.clear();
    try { this.onNodeDead?.(this); } catch { /* ignore */ }
    for (const h of hs) h.fail(message);
  }
}

/** Liga o nó a um destino: ganho do canal, com o pan da faixa no meio quando ela é filha. */
interface PoolEntry {
  player: TrackPlayer;
  node: TrackNodeLike & { connect(dest: AudioNode): AudioNode; disconnect(): void };
  dest: AudioNode | null;
  panner: StereoPannerNode | null;
}

/** Largada decidida na thread de áudio: quantas pistas confirmaram e se foi o prazo que venceu. */
export interface LaunchInfo {
  armed: number;
  expected: number;
  deadline: boolean;
}

/**
 * Os nós 'track-player' de um AudioContext, um por faixa folha, criados sob demanda. Se o
 * destino da faixa mudou (canal recriado, faixa entrou ou saiu de pasta), o nó é religado.
 */
export class TrackPlayerPool {
  readonly ctx: AudioContext;
  private entries = new Map<string, PoolEntry>();
  /**
   * Relógio de largada compartilhado com todos os nós (Int32 [0] = geração, Float64 no byte 8 =
   * hora pedida; Int32 [1] = geração já decidida, Float64 no byte 16 = hora real dela; Int32 [6] =
   * pistas esperadas, Int32 [7] = pistas que confirmaram, com a geração nos 16 bits de cima,
   * Float64 no byte 32 = prazo). null sem SharedArrayBuffer (Catalina, navegador): a largada vai
   * por mensagem.
   */
  readonly clock: SharedArrayBuffer | null;
  private batching = 0;
  /** Hora real de cada largada (o primeiro nó que a decidiu avisa; repetidas são ignoradas). */
  onLaunched: ((arm: number, at: number, asked: number, info?: LaunchInfo) => void) | null = null;
  /** Erro no nó de uma faixa fora das pistas, que o nó segurou e seguiu ('nodeFault'). */
  onNodeFault: ((trackId: string, message: string) => void) | null = null;
  private lastLaunched = 0;
  /**
   * Largada em cujo relógio provisório o motor está marcando envelopes (withEnvArm). Os eventos
   * saem com ela e a pista os aplica na hora real da largada, deslocados.
   */
  private envArmNow = 0;

  get envArm(): number {
    return this.envArmNow;
  }

  /**
   * Roda `fn` com os envelopes marcados no relógio provisório da largada `arm` (decidida na thread
   * de áudio: a hora real ainda não voltou). 0: relógio real.
   */
  withEnvArm<T>(arm: number, fn: () => T): T {
    const prev = this.envArmNow;
    this.envArmNow = arm > 0 ? arm : 0;
    try {
      return fn();
    } finally {
      this.envArmNow = prev;
    }
  }

  constructor(ctx: AudioContext, useClock = typeof SharedArrayBuffer !== 'undefined' && typeof Atomics !== 'undefined') {
    this.ctx = ctx;
    let clock: SharedArrayBuffer | null = null;
    if (useClock) {
      try { clock = new SharedArrayBuffer(48); } catch { clock = null; }
    }
    this.clock = clock;
  }

  private noteLaunched(arm: number, at: number, asked: number, info?: LaunchInfo) {
    if (arm === this.lastLaunched) return;
    this.lastLaunched = arm;
    this.onLaunched?.(arm, at, asked, info);
    this.scheduleSpares();
  }

  private spareTimers: Array<ReturnType<typeof setTimeout>> = [];

  /** As rodadas de 'spares' desta largada (SPARE_ROUNDS_MS); as de uma largada anterior saem. */
  private scheduleSpares() {
    for (const t of this.spareTimers) clearTimeout(t);
    this.spareTimers = [];
    for (const delay of SPARE_ROUNDS_MS) {
      const t = setTimeout(() => this.spareRound(), delay);
      unrefTimer(t);
      this.spareTimers.push(t);
    }
  }

  /** 'spares' a cada nó vivo, um por vez (SPARE_STEP_MS entre eles). */
  private spareRound() {
    const players = Array.from(this.entries.values(), (e) => e.player);
    let i = 0;
    const step = () => {
      while (i < players.length && players[i].dead) i++;
      if (i >= players.length) return;
      players[i++].send({ type: 'spares' });
      if (i < players.length) unrefTimer(setTimeout(step, SPARE_STEP_MS));
    };
    step();
  }

  /**
   * Tudo o que `fn` manda aos nós sai numa mensagem por nó (inclusive para nó criado no meio).
   * Usado na troca de música: as pistas de uma faixa nascem, recebem o áudio e armam juntas.
   */
  batch<T>(fn: () => T): T {
    // lote dentro de lote: o de fora já junta tudo
    if (this.batching > 0) return fn();
    this.batching = 1;
    const opened: TrackPlayer[] = [];
    for (const e of this.entries.values()) { e.player.beginBatch(); opened.push(e.player); }
    this.openedInBatch = opened;
    try {
      return fn();
    } finally {
      this.batching = 0;
      this.openedInBatch = null;
      for (const p of opened) p.endBatch();
    }
  }

  private openedInBatch: TrackPlayer[] | null = null;

  /**
   * Larga as pistas armadas com `arm` na hora `at` (hora do AudioContext). Pelo relógio
   * compartilhado todos os nós veem a ordem no mesmo bloco, sem passar pela fila de mensagens.
   */
  launch(arm: number, at: number) {
    if (this.clock) {
      if (this.decidesLaunch) {
        // relógio de 48 bytes: sem pistas a esperar, a thread de áudio larga na hora pedida (ou no
        // bloco 2 à frente, se ela já passou)
        Atomics.store(new Int32Array(this.clock, 0, 12), 6, 0);
        new Float64Array(this.clock, 0, 6)[4] = 0;
      }
      new Float64Array(this.clock, 8, 1)[0] = at;
      // a hora já está escrita quando a geração muda (Atomics ordena as duas escritas)
      Atomics.store(new Int32Array(this.clock, 0, 1), 0, arm);
    }
    // nó que não confirmou o relógio (envio falhou, ou ainda não montado na thread de áudio): recebe
    // a largada também por mensagem. O processador ignora a mesma geração repetida.
    for (const e of this.entries.values()) if (!this.clock || !e.player.clockOk) e.player.launch(arm, at);
  }

  /** Relógio em que a thread de áudio decide a largada (launchWhenArmed). */
  get decidesLaunch(): boolean {
    return !!this.clock && this.clock.byteLength >= 48;
  }

  /**
   * Antes do lote que arma as pistas da largada `arm`: a conta das confirmadas passa a ser dela
   * (zerada). Pista que confirmar no meio do lote já conta.
   */
  openLaunch(arm: number) {
    if (!this.decidesLaunch) return;
    Atomics.store(new Int32Array(this.clock!, 0, 12), 7, (arm & 0xffff) << 16);
  }

  /**
   * Larga `arm` assim que `expected` pistas confirmarem o áudio da largada, ou no prazo
   * (`deadline`, hora do AudioContext). Quem decide é a thread de áudio: a hora é `at` ou, se ela
   * já estiver perto demais, o começo do bloco dois blocos à frente do bloco em que a última
   * pista confirmou. A tela não espera nada. false: sem esse relógio (larga por launch()).
   */
  launchWhenArmed(arm: number, expected: number, at: number, deadline: number): boolean {
    if (!this.decidesLaunch) return false;
    const i32 = new Int32Array(this.clock!, 0, 12);
    const f64 = new Float64Array(this.clock!, 0, 6);
    f64[1] = at;
    f64[4] = deadline;
    Atomics.store(i32, 6, Math.max(0, expected | 0));
    // a geração por último: quando ela muda, hora, prazo e esperadas já estão escritos
    Atomics.store(i32, 0, arm);
    // nó que a tela ainda não viu confirmar o relógio: reserva por mensagem (o processador ignora
    // se o relógio dele já tem esta largada, e então quem decide é o relógio)
    for (const e of this.entries.values()) if (!e.player.clockOk) e.player.launch(arm, at);
    return true;
  }

  private createNode(): PoolEntry['node'] {
    return new AudioWorkletNode(this.ctx, 'track-player', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      // teto das vozes guardadas nas pistas paradas, pela memória da máquina
      processorOptions: { parkedSpareBytes: parkedSpareBytesFor(machineMemory()) },
    }) as unknown as PoolEntry['node'];
  }

  /** Nó da faixa ligado a `dest` (com pan da faixa se `withPan`), criado se ainda não existe. */
  ensure(trackId: string, dest: AudioNode, withPan: boolean): { player: TrackPlayer; panner: StereoPannerNode | null } {
    let e = this.entries.get(trackId);
    if (!e || e.player.dead) {
      const node = this.createNode();
      const player = new TrackPlayer(node, (p) => {
        // nó caiu com erro interno: as próximas músicas voltam ao clip-player
        turnOffTrackPlayer('processorerror');
        const cur = this.entries.get(trackId);
        if (cur && cur.player === p) {
          this.entries.delete(trackId);
          try { cur.node.disconnect(); } catch { /* ignore */ }
          if (cur.panner) { try { cur.panner.disconnect(); } catch { /* ignore */ } }
        }
      });
      e = { player, node, dest: null, panner: null };
      this.entries.set(trackId, e);
      player.onLaunched = (arm, at, asked, info) => this.noteLaunched(arm, at, asked, info);
      player.onFault = (message) => this.onNodeFault?.(trackId, message);
      player.envTag = () => this.envArmNow;
      if (this.clock) player.attachClock(this.clock);
      // nó criado dentro de um lote: entra no lote também
      if (this.batching > 0 && this.openedInBatch) {
        player.beginBatch();
        this.openedInBatch.push(player);
      }
    }
    if (e.dest !== dest || !!e.panner !== withPan) {
      try { e.node.disconnect(); } catch { /* ainda não ligado */ }
      if (e.panner) { try { e.panner.disconnect(); } catch { /* ignore */ } }
      if (withPan) {
        const panner = e.panner ?? this.ctx.createStereoPanner();
        e.node.connect(panner);
        panner.connect(dest);
        e.panner = panner;
      } else {
        e.panner = null;
        e.node.connect(dest);
      }
      e.dest = dest;
    }
    return { player: e.player, panner: e.panner };
  }

  /** Quantos nós estão ligados (para conferência e testes). */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Tira o nó da faixa do pool: 'shutdown' ao nó e desliga nó e pan. A entrada sai na hora (um
   * ensure() logo depois cria um nó novo); o desligamento espera `delayMs` para o fade de quem
   * ainda está parando (12 ms no stopAll) terminar sem estalo.
   */
  release(trackId: string, delayMs = 0) {
    const e = this.entries.get(trackId);
    if (!e) return;
    this.entries.delete(trackId);
    const off = () => {
      e.player.shutdown();
      try { e.node.disconnect(); } catch { /* ignore */ }
      if (e.panner) { try { e.panner.disconnect(); } catch { /* ignore */ } }
    };
    if (delayMs > 0) setTimeout(off, delayMs);
    else off();
  }

  /** Solta os nós sem pista das faixas que não estão em `keep` (faixa apagada, música parada). */
  releaseIdle(keep: ReadonlySet<string>, delayMs = 0) {
    for (const [trackId, e] of Array.from(this.entries.entries())) {
      if (!keep.has(trackId) && e.player.size === 0) this.release(trackId, delayMs);
    }
  }

  /** Solta todos os nós (troca de projeto). */
  clear(delayMs = 0) {
    for (const trackId of Array.from(this.entries.keys())) this.release(trackId, delayMs);
  }
}
