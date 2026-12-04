// Linha do tempo de um AudioParam, fora do Web Audio: guarda os eventos de automação e calcula
// o valor em qualquer instante seguindo a especificação do Web Audio (seção "AudioParam",
// lista de eventos de automação e cálculo do valor). Serve para o ganho de cada clipe morar
// dentro do reprodutor da faixa (AudioWorklet) em vez de num GainNode por clipe.
//
// Script clássico, sem import nem export: entra no AudioWorklet concatenado com o processor
// (como o soundtouch) e, do lado do app, é carregado por import de efeito colateral. A classe
// fica em globalThis.ParamTimeline.
//
// Só as chamadas que a engine usa no clipGain.gain (scheduleClipFade, refreshClipFades,
// reapplyArmedFades, updateClipParams, rampParam e o fade de 12 ms do stopAll):
//   - value (ler e escrever)
//   - setValueAtTime
//   - linearRampToValueAtTime
//   - cancelScheduledValues
//   - cancelAndHoldAtTime
// Nada de setTargetAtTime, exponentialRampToValueAtTime nem setValueCurveAtTime: a engine não
// usa no ganho do clipe (as curvas de fade viram 16 rampas lineares).
//
// Regras da especificação seguidas aqui:
//   - Os eventos ficam em ordem de tempo. Evento novo num tempo que já tem eventos entra
//     depois deles e antes dos que vêm depois.
//   - O tempo de uma rampa é o tempo em que ela TERMINA. Ela começa no evento anterior da lista
//     (tempo e valor dele). Sem evento anterior, vale como se setValueAtTime(valor atual,
//     currentTime) tivesse sido chamado na hora da rampa: é o que fazemos, com o `now` recebido.
//   - Depois do último evento o valor fica parado no valor dele (fim da rampa ou valor marcado).
//   - Tempo menor que currentTime é puxado para currentTime (quando o `now` é informado).
//     Tempo negativo dá RangeError; tempo ou valor que não é número finito dá TypeError.
//   - Escrever em value: a especificação manda guardar o valor e chamar
//     setValueAtTime(valor, currentTime), SEMPRE, haja ou não eventos agendados. É o que
//     setValue(valor, now) faz. (O Chrome antigo ignorava a escrita com automação agendada; a
//     especificação atual não, e a engine só escreve em value no catch, como último recurso.)
//   - Ler value: a especificação devolve [[current value]], o valor calculado no começo do
//     último bloco de áudio; mexer na automação não muda essa leitura até o próximo bloco
//     (cancelScheduledValues seguido de `param.value` lê o valor de ANTES do cancelamento).
//     Fora da thread de áudio não há bloco: getValue(now) devolve o valor que a linha do tempo
//     tinha em `now` antes da primeira mudança feita nesse mesmo `now` (a foto é tirada por
//     touch(now) no começo de cada chamada que recebe `now`), ou o valor escrito em value.
//     Com `now` novo, é valueAt(now) (diferença de no máximo um bloco, 128 amostras).
//   - cancelScheduledValues(t): tira todos os eventos com tempo >= t. Rampa em andamento que
//     termina depois de t some inteira, e o valor volta ao do evento anterior (o salto que a
//     especificação avisa). Sem nenhum evento antes, o valor fica no que era antes deles.
//   - cancelAndHoldAtTime(t): E2 é o primeiro evento com tempo > t. Se E2 for rampa, vira uma
//     rampa do mesmo tipo terminando em t, com o valor que a rampa original teria em t. Depois
//     tira todos os eventos com tempo > t (os que estão exatamente em t ficam).
(function () {
  function checkTime(t, name) {
    if (typeof t !== 'number' || !Number.isFinite(t)) throw new TypeError(name + ' precisa ser um número finito');
    if (t < 0) throw new RangeError(name + ' não pode ser negativo');
  }
  function checkValue(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError('value precisa ser um número finito');
  }
  function clampTime(t, now) {
    return typeof now === 'number' && Number.isFinite(now) && t < now ? now : t;
  }

  class ParamTimeline {
    /** @param {number} [defaultValue] valor padrão do parâmetro (ganho: 1) */
    constructor(defaultValue) {
      this.defaultValue = typeof defaultValue === 'number' && Number.isFinite(defaultValue) ? defaultValue : 1;
      /** Valor quando nenhum evento já passou (antes do primeiro ou depois de cancelar tudo). */
      this.held = this.defaultValue;
      /** Eventos em ordem de tempo: { type: 'set' | 'ramp', time, value }. */
      this.events = [];
      /** [[current value]]: foto do valor em curTime (ver getValue). */
      this.curTime = -1;
      this.curValue = this.defaultValue;
    }

    /** Tira a foto de [[current value]] em `now`, uma vez por instante, antes de mexer na lista. */
    touch(now) {
      if (typeof now === 'number' && Number.isFinite(now) && now !== this.curTime) {
        this.curValue = this.valueAt(now);
        this.curTime = now;
      }
    }

    /** Leitura de value em `now`, como o AudioParam responde (ver o cabeçalho). */
    getValue(now) {
      return now === this.curTime ? this.curValue : this.valueAt(now);
    }

    get size() { return this.events.length; }

    /** Primeiro índice com tempo > t (busca binária). Empates ficam antes dele. */
    upperBound(t) {
      const ev = this.events;
      let lo = 0;
      let hi = ev.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ev[mid].time <= t) lo = mid + 1; else hi = mid;
      }
      return lo;
    }

    /** Primeiro índice com tempo >= t. */
    lowerBound(t) {
      const ev = this.events;
      let lo = 0;
      let hi = ev.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ev[mid].time < t) lo = mid + 1; else hi = mid;
      }
      return lo;
    }

    insert(type, time, value) {
      const ev = this.events;
      const at = this.upperBound(time);
      ev.push(null);
      for (let i = ev.length - 1; i > at; i--) ev[i] = ev[i - 1];
      ev[at] = { type, time, value };
      return at;
    }

    /** Valor em idx, sabendo que idx é o primeiro evento com tempo > t. */
    valueWith(idx, t) {
      const ev = this.events;
      const prev = idx > 0 ? ev[idx - 1].value : this.held;
      if (idx > 0 && idx < ev.length) {
        const next = ev[idx];
        if (next.type === 'ramp') {
          const t0 = ev[idx - 1].time;
          const t1 = next.time;
          // t0 <= t < t1, então t1 > t0: sem divisão por zero
          return prev + (next.value - prev) * ((t - t0) / (t1 - t0));
        }
      }
      return prev;
    }

    valueAt(t) {
      return this.valueWith(this.upperBound(t), t);
    }

    setValueAtTime(value, startTime, now) {
      checkValue(value);
      checkTime(startTime, 'startTime');
      this.touch(now);
      this.insert('set', clampTime(startTime, now), value);
      return this;
    }

    linearRampToValueAtTime(value, endTime, now) {
      checkValue(value);
      checkTime(endTime, 'endTime');
      this.touch(now);
      const t1 = clampTime(endTime, now);
      // sem evento antes da rampa: começa no valor atual, na hora da chamada (especificação)
      if (this.upperBound(t1) === 0) {
        const t0 = typeof now === 'number' && Number.isFinite(now) ? Math.min(now, t1) : t1;
        this.insert('set', t0, this.held);
      }
      this.insert('ramp', t1, value);
      return this;
    }

    cancelScheduledValues(cancelTime, now) {
      checkTime(cancelTime, 'cancelTime');
      this.touch(now);
      this.events.length = this.lowerBound(clampTime(cancelTime, now));
      return this;
    }

    cancelAndHoldAtTime(cancelTime, now) {
      checkTime(cancelTime, 'cancelTime');
      this.touch(now);
      const tc = clampTime(cancelTime, now);
      const ev = this.events;
      const k = this.upperBound(tc);
      if (k < ev.length && ev[k].type === 'ramp') {
        // rampa cortada em tc, no valor que ela teria ali
        const v = this.valueWith(k, tc);
        ev[k] = { type: 'ramp', time: tc, value: v };
        ev.length = k + 1;
      } else {
        ev.length = k;
      }
      return this;
    }

    /** Escrever em value: igual a setValueAtTime(value, currentTime), como manda a especificação. */
    setValue(value, now) {
      checkValue(value);
      const t = typeof now === 'number' && Number.isFinite(now) ? Math.max(0, now) : 0;
      this.setValueAtTime(value, t, t);
      // a escrita muda [[current value]] na hora
      this.curTime = t;
      this.curValue = value;
      return this;
    }

    /**
     * Valor amostra a amostra de um bloco: out[i] = valueAt(startTime + i / sampleRate).
     * Não aloca nada: anda pela lista uma vez só.
     */
    fill(out, startTime, frames, sampleRate) {
      const ev = this.events;
      const n = ev.length;
      const count = frames < out.length ? frames : out.length;
      if (n === 0) {
        const v = this.held;
        for (let i = 0; i < count; i++) out[i] = v;
        return out;
      }
      const dt = 1 / sampleRate;
      let idx = this.upperBound(startTime);
      for (let i = 0; i < count; i++) {
        const t = startTime + i * dt;
        while (idx < n && ev[idx].time <= t) idx++;
        out[i] = this.valueWith(idx, t);
      }
      return out;
    }

    /**
     * Joga fora os eventos que não mudam mais nada a partir de t: fica o último evento com
     * tempo <= t (âncora: valor atual e começo da próxima rampa) e os seguintes. O valor de
     * antes da âncora vira `held`, para um cancelamento que apague tudo voltar a ele.
     */
    prune(t) {
      const ev = this.events;
      const anchor = this.upperBound(t) - 1;
      if (anchor <= 0) return this;
      this.held = ev[anchor - 1].value;
      const n = ev.length;
      for (let i = anchor; i < n; i++) ev[i - anchor] = ev[i];
      ev.length = n - anchor;
      return this;
    }

    /** Repete no espelho (no worklet) uma chamada registrada pelo ParamShim. */
    apply(e) {
      switch (e.op) {
        case 'set': return this.setValueAtTime(e.value, e.time);
        case 'ramp': return this.linearRampToValueAtTime(e.value, e.time, e.now);
        case 'cancel': return this.cancelScheduledValues(e.time);
        case 'hold': return this.cancelAndHoldAtTime(e.time);
        default: return this;
      }
    }

    /** Forma serializável, para mandar ao worklet numa mensagem 'env'. */
    toJSON() {
      const ev = this.events;
      const out = new Array(ev.length);
      for (let i = 0; i < ev.length; i++) out[i] = { type: ev[i].type, time: ev[i].time, value: ev[i].value };
      return { defaultValue: this.defaultValue, held: this.held, events: out };
    }

    /** Reconstrói a partir de toJSON() ou de uma lista de eventos { type, time, value }. */
    static fromEvents(data, defaultValue) {
      const isList = Array.isArray(data);
      const list = isList ? data : (data && Array.isArray(data.events) ? data.events : []);
      const def = !isList && data && typeof data.defaultValue === 'number' ? data.defaultValue : defaultValue;
      const tl = new ParamTimeline(def);
      if (!isList && data && typeof data.held === 'number' && Number.isFinite(data.held)) tl.held = data.held;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (!e || (e.type !== 'set' && e.type !== 'ramp')) continue;
        checkValue(e.value);
        checkTime(e.time, 'time');
        // entra direto, sem a partida implícita da rampa: a lista já veio completa
        tl.insert(e.type, e.time, e.value);
      }
      return tl;
    }
  }

  globalThis.ParamTimeline = ParamTimeline;
})();
