// Ganho de clipe sem GainNode: imita o pedaço do AudioParam que a engine usa no clipGain.gain
// (scheduleClipFade, refreshClipFades, reapplyArmedFades, updateClipParams, rampParam e o fade
// de 12 ms do stopAll) e manda cada chamada, na mesma ordem, para quem vai tocar o som (o
// reprodutor da faixa no AudioWorklet). Um espelho (ParamTimeline) guarda a mesma linha do
// tempo do lado do app, para a leitura de `value` responder como o AudioParam responderia.
// Usado pelo reprodutor único por faixa (trackPlayer.ts), só com a chave vs_track_player ligada.
import './paramTimeline.js';

/** O pedaço do AudioParam que a engine usa no ganho do clipe. AudioParam já cumpre isto. */
export interface ParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): ParamLike;
  linearRampToValueAtTime(value: number, endTime: number): ParamLike;
  cancelScheduledValues(cancelTime: number): ParamLike;
  /** Opcional como no código da engine, que confere se existe antes de chamar. */
  cancelAndHoldAtTime?(cancelTime: number): ParamLike;
}

/** Uma chamada registrada, já com o tempo puxado para "agora" quando vinha do passado. Serializável. */
export type ParamEvent =
  | { op: 'set'; value: number; time: number }
  | { op: 'ramp'; value: number; time: number; now: number }
  | { op: 'cancel'; time: number }
  | { op: 'hold'; time: number };

export interface ParamTimelineEvent {
  type: 'set' | 'ramp';
  time: number;
  value: number;
}

export interface ParamTimelineJSON {
  defaultValue: number;
  held: number;
  events: ParamTimelineEvent[];
}

/** Tipos de src/lib/paramTimeline.js (script clássico, sem export: a classe fica em globalThis). */
export interface ParamTimelineLike {
  readonly defaultValue: number;
  held: number;
  readonly events: ParamTimelineEvent[];
  readonly size: number;
  valueAt(t: number): number;
  getValue(now: number): number;
  setValueAtTime(value: number, startTime: number, now?: number): ParamTimelineLike;
  linearRampToValueAtTime(value: number, endTime: number, now?: number): ParamTimelineLike;
  cancelScheduledValues(cancelTime: number, now?: number): ParamTimelineLike;
  cancelAndHoldAtTime(cancelTime: number, now?: number): ParamTimelineLike;
  setValue(value: number, now: number): ParamTimelineLike;
  fill(out: Float32Array, startTime: number, frames: number, sampleRate: number): Float32Array;
  prune(t: number): ParamTimelineLike;
  apply(e: ParamEvent): ParamTimelineLike;
  toJSON(): ParamTimelineJSON;
}

export interface ParamTimelineCtor {
  new (defaultValue?: number): ParamTimelineLike;
  fromEvents(data: ParamTimelineJSON | ParamTimelineEvent[], defaultValue?: number): ParamTimelineLike;
}

export const ParamTimeline: ParamTimelineCtor = (globalThis as unknown as { ParamTimeline: ParamTimelineCtor }).ParamTimeline;

/**
 * AudioParam de mentira: cada chamada vai para o espelho e, se o espelho aceitou (erro de tempo
 * negativo ou valor inválido sai como no AudioParam, antes de avisar), para o sink.
 * clock devolve o currentTime do AudioContext, usado para puxar tempos do passado para "agora".
 */
export class ParamShim implements ParamLike {
  readonly mirror: ParamTimelineLike;
  // campos declarados à parte (sem "private readonly" no construtor): os testes rodam este
  // arquivo no node só tirando os tipos, e propriedade de parâmetro não é só tipo
  private readonly clock: () => number;
  private readonly sink: (ev: ParamEvent) => void;

  constructor(clock: () => number, sink: (ev: ParamEvent) => void, defaultValue = 1) {
    this.clock = clock;
    this.sink = sink;
    this.mirror = new ParamTimeline(defaultValue);
  }

  private now(): number {
    const t = this.clock();
    return Number.isFinite(t) && t > 0 ? t : 0;
  }

  get defaultValue(): number {
    return this.mirror.defaultValue;
  }

  /**
   * Leitura: como o [[current value]] do AudioParam, que só muda no próximo bloco de áudio. Mexer na
   * automação no mesmo instante não muda a leitura (cancelar e ler devolve o valor de antes).
   */
  get value(): number {
    return this.mirror.getValue(this.now());
  }

  /** Escrita: igual a setValueAtTime(valor, currentTime), como manda a especificação, e a leitura já vê o valor novo. */
  set value(v: number) {
    const now = this.now();
    this.mirror.setValue(v, now);
    this.mirror.prune(now);
    this.sink({ op: 'set', value: v, time: now });
  }

  setValueAtTime(value: number, startTime: number): this {
    const now = this.now();
    this.mirror.setValueAtTime(value, startTime, now);
    this.mirror.prune(now);
    this.sink({ op: 'set', value, time: Math.max(startTime, now) });
    return this;
  }

  linearRampToValueAtTime(value: number, endTime: number): this {
    const now = this.now();
    this.mirror.linearRampToValueAtTime(value, endTime, now);
    this.mirror.prune(now);
    this.sink({ op: 'ramp', value, time: Math.max(endTime, now), now });
    return this;
  }

  cancelScheduledValues(cancelTime: number): this {
    const now = this.now();
    this.mirror.cancelScheduledValues(cancelTime, now);
    this.mirror.prune(now);
    this.sink({ op: 'cancel', time: Math.max(cancelTime, now) });
    return this;
  }

  cancelAndHoldAtTime(cancelTime: number): this {
    const now = this.now();
    this.mirror.cancelAndHoldAtTime(cancelTime, now);
    this.mirror.prune(now);
    this.sink({ op: 'hold', time: Math.max(cancelTime, now) });
    return this;
  }
}

/** GainNode de mentira: só o ganho, que é o que a engine mexe no clipGain. */
export class GainShim {
  readonly gain: ParamShim;

  constructor(clock: () => number, sink: (ev: ParamEvent) => void, defaultValue = 1) {
    this.gain = new ParamShim(clock, sink, defaultValue);
  }
}
