// Testes da linha do tempo de AudioParam fora do navegador (src/lib/paramTimeline.js): cada
// chamada contra o valor calculado à mão pela especificação do Web Audio, e a sequência que o
// scheduleClipFade da engine faz num clipe com fade in, fade out e curva de 16 passos.
// O arquivo é script clássico (vai concatenado no AudioWorklet): carregamos num contexto
// isolado, como o clipPlayer.test.mjs faz com o processor. Rodar com: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/lib/paramTimeline.js', import.meta.url), 'utf8');

function loadTimeline() {
  const sandbox = { Math, Number, Array, TypeError, RangeError, Float32Array };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox.ParamTimeline;
}

const ParamTimeline = loadTimeline();
const EPS = 1e-6;

function near(got, want, msg) {
  assert.ok(Math.abs(got - want) < EPS, `${msg ?? ''} esperado ${want}, veio ${got}`);
}

test('arquivo é script clássico: sem import nem export', () => {
  assert.doesNotMatch(source, /^\s*(import|export)\b/m);
  assert.equal(typeof ParamTimeline, 'function');
});

test('sem eventos: valor padrão', () => {
  const p = new ParamTimeline(0.7);
  near(p.valueAt(0), 0.7);
  near(p.valueAt(123), 0.7);
  assert.equal(new ParamTimeline().defaultValue, 1);
});

test('setValueAtTime: degrau no instante, empate fica com o último chamado', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0.5, 2);
  near(p.valueAt(1.999), 1);
  near(p.valueAt(2), 0.5);
  near(p.valueAt(10), 0.5);
  p.setValueAtTime(0.25, 2);
  near(p.valueAt(2), 0.25, 'mesmo tempo: entra depois do que já estava');
  p.setValueAtTime(0.9, 1);
  near(p.valueAt(1.5), 0.9, 'fora de ordem: a lista fica ordenada');
  assert.deepEqual(Array.from(p.events, (e) => e.time), [1, 2, 2]);
});

test('setValueAtTime e rampa: começa no evento anterior e para no fim', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0.2, 1);
  p.linearRampToValueAtTime(1, 3);
  near(p.valueAt(0.5), 1, 'antes do primeiro evento');
  near(p.valueAt(1), 0.2);
  near(p.valueAt(1.5), 0.2 + 0.8 * 0.25);
  near(p.valueAt(2), 0.6);
  near(p.valueAt(2.9), 0.2 + 0.8 * 0.95);
  near(p.valueAt(3), 1);
  near(p.valueAt(8), 1, 'depois do último evento fica parado');
  // rampa depois de rampa parte do fim da anterior
  p.linearRampToValueAtTime(0, 5);
  near(p.valueAt(4), 0.5);
  // degrau no mesmo instante do fim da rampa vence (entra depois)
  p.setValueAtTime(0.3, 5);
  near(p.valueAt(5), 0.3);
  near(p.valueAt(4.5), 0.25);
});

test('rampa como primeiro evento: parte do valor atual na hora da chamada', () => {
  const p = new ParamTimeline(0.8);
  p.linearRampToValueAtTime(0, 3, 1);
  near(p.valueAt(0.5), 0.8);
  near(p.valueAt(1), 0.8);
  near(p.valueAt(2), 0.4);
  near(p.valueAt(3), 0);
});

test('tempos do passado vão para "agora"; tempo negativo e valor inválido dão erro', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0.5, 1, 4);
  assert.equal(p.events[0].time, 4);
  p.linearRampToValueAtTime(0, 2, 4);
  assert.equal(p.events[1].time, 4);
  assert.throws(() => p.setValueAtTime(1, -1), RangeError);
  assert.throws(() => p.linearRampToValueAtTime(1, -0.1), RangeError);
  assert.throws(() => p.setValueAtTime(NaN, 1), TypeError);
  assert.throws(() => p.setValueAtTime(1, Infinity), TypeError);
  assert.throws(() => p.cancelScheduledValues(-1), RangeError);
  assert.equal(p.size, 2, 'erro não mexe na lista');
});

test('escrever em value é setValueAtTime(valor, agora), mesmo com eventos agendados', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0, 0);
  p.linearRampToValueAtTime(1, 10);
  p.setValue(0.3, 4);
  // o degrau entra em 4 e a rampa até 10 passa a partir de (4; 0,3): antes dele vale o evento
  // anterior da lista, o degrau em 0 (a rampa não começa mais em 0)
  near(p.valueAt(3), 0, 'antes do degrau segura o evento anterior');
  near(p.valueAt(4), 0.3);
  near(p.valueAt(7), 0.3 + 0.7 * 0.5);
});

test('cancelScheduledValues: tira tempo >= t; rampa cortada volta ao evento anterior', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0, 1);
  p.linearRampToValueAtTime(1, 3);
  p.setValueAtTime(0.5, 4);
  p.cancelScheduledValues(4);
  assert.equal(p.size, 2);
  near(p.valueAt(5), 1);
  // cancelar no meio da rampa apaga a rampa inteira: o valor volta ao do degrau (o salto da especificação)
  p.cancelScheduledValues(2);
  assert.equal(p.size, 1);
  near(p.valueAt(2), 0);
  near(p.valueAt(2.5), 0);
  // apagar tudo: fica o valor de antes dos eventos
  p.cancelScheduledValues(0);
  assert.equal(p.size, 0);
  near(p.valueAt(2), 1);
  // tempo exatamente igual ao do evento também sai
  p.setValueAtTime(0.4, 6);
  p.cancelScheduledValues(6);
  assert.equal(p.size, 0);
});

test('cancelAndHoldAtTime no meio da rampa: rampa termina ali, no valor que teria', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0.2, 1);
  p.linearRampToValueAtTime(1, 5);
  p.setValueAtTime(0.1, 6);
  p.cancelAndHoldAtTime(2);
  const held = 0.2 + 0.8 * 0.25;
  assert.equal(p.size, 2);
  assert.deepEqual({ type: p.events[1].type, time: p.events[1].time }, { type: 'ramp', time: 2 });
  near(p.events[1].value, held);
  near(p.valueAt(1.5), 0.2 + 0.8 * 0.125, 'antes do corte a rampa é a mesma');
  near(p.valueAt(2), held);
  near(p.valueAt(4), held, 'segura o valor');
  near(p.valueAt(7), held, 'o degrau depois do corte saiu');
  // rampa nova parte do valor segurado
  p.linearRampToValueAtTime(0, 4);
  near(p.valueAt(3), held / 2);
});

test('cancelAndHoldAtTime fora de rampa: segura o valor e mantém evento no instante exato', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0.5, 1);
  p.setValueAtTime(0.7, 2);
  p.setValueAtTime(0.9, 3);
  p.cancelAndHoldAtTime(2);
  assert.equal(p.size, 2, 'o evento em 2 fica, o de 3 sai');
  near(p.valueAt(5), 0.7);
  // depois do fim da rampa nada muda
  const q = new ParamTimeline(1);
  q.setValueAtTime(0, 0);
  q.linearRampToValueAtTime(1, 1);
  q.cancelAndHoldAtTime(3);
  assert.equal(q.size, 2);
  near(q.valueAt(0.5), 0.5);
  near(q.valueAt(4), 1);
  // sem eventos não faz nada
  const r = new ParamTimeline(0.3);
  r.cancelAndHoldAtTime(1);
  near(r.valueAt(2), 0.3);
});

test('ler value depois de cancelar no mesmo instante devolve o valor de antes ([[current value]])', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0, 0, 0);
  p.linearRampToValueAtTime(1, 2, 0);
  near(p.getValue(1), 0.5);
  p.cancelScheduledValues(1, 1);
  near(p.valueAt(1), 0, 'a linha do tempo já pulou de volta');
  near(p.getValue(1), 0.5, 'a leitura de value ainda é a do bloco');
  p.setValueAtTime(p.getValue(1), 1, 1);
  near(p.valueAt(1.5), 0.5);
  p.setValue(0.2, 1);
  near(p.getValue(1), 0.2, 'escrever em value muda a leitura na hora');
  near(p.getValue(1.5), 0.2);
});

test('rampa interrompida e retomada: segura e desliza de novo, sem salto', () => {
  // o que o stopAll e o rampParam fazem: cancelar em t, marcar o valor lido em t, rampa de 12 ms
  const p = new ParamTimeline(1);
  p.setValueAtTime(1, 0);
  p.linearRampToValueAtTime(0, 2);
  const now = 0.5;
  p.cancelAndHoldAtTime(now);
  const v = p.valueAt(now);
  near(v, 0.75);
  p.cancelScheduledValues(now);
  p.setValueAtTime(v, now);
  p.linearRampToValueAtTime(0, now + 0.012);
  near(p.valueAt(now), 0.75);
  near(p.valueAt(now + 0.006), 0.375);
  near(p.valueAt(now + 0.012), 0);
  near(p.valueAt(1), 0);
});

test('fill escreve o valor de cada amostra igual a valueAt, sem alocar', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0, 0.001);
  p.linearRampToValueAtTime(1, 0.002);
  p.setValueAtTime(0.5, 0.0025);
  p.linearRampToValueAtTime(0, 0.004);
  const SR = 48000;
  const out = new Float32Array(128);
  for (const start of [0, 0.0005, 0.002, 0.003, 0.01]) {
    const ret = p.fill(out, start, 128, SR);
    assert.equal(ret, out);
    for (let i = 0; i < 128; i++) near(out[i], Math.fround(p.valueAt(start + i / SR)), `start ${start} i ${i}`);
  }
  // frames menor que o bloco: só escreve o pedido
  out.fill(-1);
  p.fill(out, 0, 10, SR);
  assert.equal(out[10], -1);
  // vazio: valor parado
  const q = new ParamTimeline(0.25);
  q.fill(out, 0, 128, SR);
  near(out[127], 0.25);
});

test('prune: descarta o passado e os valores dali para frente não mudam', () => {
  const p = new ParamTimeline(1);
  p.setValueAtTime(0, 0);
  for (let i = 1; i <= 50; i++) p.linearRampToValueAtTime(i % 2, i * 0.1);
  p.setValueAtTime(0.3, 6);
  const probes = [2.05, 2.5, 3.33, 4.99, 5.5, 6, 7];
  const before = probes.map((t) => p.valueAt(t));
  p.prune(2.05);
  // 50 rampas + 2 degraus; ficam a âncora (rampa em 2,0), as 30 rampas de 2,1 a 5,0 e o degrau em 6
  assert.equal(p.size, 32);
  probes.forEach((t, i) => near(p.valueAt(t), before[i], `t ${t}`));
  // cancelar tudo depois do prune volta ao valor de antes da âncora
  p.prune(100);
  assert.equal(p.size, 1);
  near(p.valueAt(200), 0.3);
});

test('toJSON / fromEvents / apply reconstroem a mesma linha do tempo', () => {
  const p = new ParamTimeline(0.9);
  p.setValueAtTime(0.1, 1);
  p.linearRampToValueAtTime(0.8, 2);
  p.setValueAtTime(0.4, 3);
  const json = JSON.parse(JSON.stringify(p));
  const q = ParamTimeline.fromEvents(json);
  const r = ParamTimeline.fromEvents(json.events, 0.9);
  for (const t of [0, 1, 1.25, 1.9, 2, 2.5, 3, 9]) {
    near(q.valueAt(t), p.valueAt(t), `fromEvents(json) t ${t}`);
    near(r.valueAt(t), p.valueAt(t), `fromEvents(lista) t ${t}`);
  }
  // a mesma sequência em forma de mensagens (o que o ParamShim manda ao worklet)
  const s = new ParamTimeline(1);
  const msgs = [
    { op: 'ramp', value: 0, time: 2, now: 1 },
    { op: 'set', value: 0.5, time: 3 },
    { op: 'ramp', value: 1, time: 4, now: 1 },
    { op: 'hold', time: 3.5 },
    { op: 'cancel', time: 10 },
  ];
  const t2 = new ParamTimeline(1);
  t2.linearRampToValueAtTime(0, 2, 1);
  t2.setValueAtTime(0.5, 3);
  t2.linearRampToValueAtTime(1, 4, 1);
  t2.cancelAndHoldAtTime(3.5);
  t2.cancelScheduledValues(10);
  for (const m of JSON.parse(JSON.stringify(msgs))) s.apply(m);
  for (const t of [0, 1, 1.5, 2, 3, 3.25, 3.5, 5]) near(s.valueAt(t), t2.valueAt(t), `apply t ${t}`);
  near(s.valueAt(1.5), 0.5);
  // rampa de (3; 0,5) a (4; 1) cortada em 3,5 no valor 0,75: em 3,25 está no meio, 0,625
  near(s.valueAt(3.25), 0.625);
  near(s.valueAt(3.5), 0.75);
  near(s.valueAt(5), 0.75);
});

// ---- Réplica do scheduleClipFade (src/lib/audioEngine.ts) e do evaluateFadeCurve (src/types.ts) ----

function evaluateFadeCurve(curve = 'linear', fraction, isFadeIn) {
  const x = Math.max(0, Math.min(1, fraction));
  let val = x;
  if (curve === 'exponential') val = isFadeIn ? Math.pow(x, 2) : 1 - Math.pow(1 - x, 2);
  else if (curve === 'logarithmic') val = isFadeIn ? Math.sqrt(x) : 1 - Math.sqrt(1 - x);
  else if (curve === 's-curve') val = 0.5 * (1 - Math.cos(Math.PI * x));
  return isFadeIn ? val : 1 - val;
}

/** AudioParam de teste por cima da linha do tempo, com relógio. */
function fakeParam(clock, def = 1) {
  const tl = new ParamTimeline(def);
  const calls = [];
  const param = {
    tl, calls,
    get value() { return tl.getValue(clock.t); },
    set value(v) { calls.push(['value', v]); tl.setValue(v, clock.t); },
    setValueAtTime(v, t) { calls.push(['set', v, t]); tl.setValueAtTime(v, t, clock.t); return param; },
    linearRampToValueAtTime(v, t) { calls.push(['ramp', v, t]); tl.linearRampToValueAtTime(v, t, clock.t); return param; },
    cancelScheduledValues(t) { calls.push(['cancel', t]); tl.cancelScheduledValues(t, clock.t); return param; },
    cancelAndHoldAtTime(t) { calls.push(['hold', t]); tl.cancelAndHoldAtTime(t, clock.t); return param; },
  };
  return param;
}

// Mesma sequência de chamadas da engine (linha por linha do scheduleClipFade).
function scheduleClipFade(clipGain, ctx, baseGain, clip, playDuration, playbackStartTime, alpha, glide = 0, from) {
  const fadeIn = Math.max(0, clip.fadeIn ?? 0);
  const fadeOut = Math.max(0, clip.fadeOut ?? 0);
  const now = from === undefined ? ctx.currentTime : Math.max(from, ctx.currentTime);
  try {
    if (from !== undefined && clipGain.gain.cancelAndHoldAtTime) clipGain.gain.cancelAndHoldAtTime(now);
    else clipGain.gain.cancelScheduledValues(now);
  } catch { /* ignore */ }
  const clipWallStart = playbackStartTime + clip.startTime * alpha;
  const clipWallEnd = clipWallStart + playDuration * alpha;
  if (fadeIn <= 0 && fadeOut <= 0) {
    if (now < clipWallStart) {
      clipGain.gain.setValueAtTime(0, now);
      clipGain.gain.setValueAtTime(baseGain, clipWallStart);
      clipGain.gain.setValueAtTime(0, clipWallEnd);
    } else if (now < clipWallEnd) {
      clipGain.gain.setValueAtTime(baseGain, now);
      clipGain.gain.setValueAtTime(0, clipWallEnd);
    } else {
      clipGain.gain.setValueAtTime(0, now);
    }
    return;
  }
  const fadeOutStartOffset = Math.max(fadeIn, playDuration - fadeOut);
  const wallFadeInEnd = clipWallStart + fadeIn * alpha;
  const wallFadeOutStart = clipWallStart + fadeOutStartOffset * alpha;
  const curveIn = clip.fadeCurveIn ?? 'linear';
  const curveOut = clip.fadeCurveOut ?? 'linear';
  if (now + glide < clipWallStart) {
    clipGain.gain.setValueAtTime(0, now);
    clipGain.gain.setValueAtTime(0, clipWallStart);
    if (fadeIn > 0) {
      const STEPS = curveIn === 'linear' ? 1 : 16;
      for (let i = 1; i <= STEPS; i++) {
        const frac = i / STEPS;
        clipGain.gain.linearRampToValueAtTime(evaluateFadeCurve(curveIn, frac, true) * baseGain, clipWallStart + frac * fadeIn * alpha);
      }
    } else {
      clipGain.gain.setValueAtTime(baseGain, clipWallStart);
    }
    if (fadeOut > 0 && wallFadeOutStart > wallFadeInEnd) clipGain.gain.setValueAtTime(baseGain, wallFadeOutStart);
    if (fadeOut > 0) {
      const STEPS = curveOut === 'linear' ? 1 : 16;
      for (let i = 1; i <= STEPS; i++) {
        const frac = i / STEPS;
        clipGain.gain.linearRampToValueAtTime(evaluateFadeCurve(curveOut, frac, false) * baseGain, wallFadeOutStart + frac * fadeOut * alpha);
      }
    } else {
      clipGain.gain.setValueAtTime(0, clipWallEnd);
    }
    return;
  }
  const ref = now + Math.max(0, glide);
  const currentOffset = (ref - clipWallStart) / alpha;
  let currentG = baseGain;
  if (currentOffset < fadeIn && fadeIn > 0) currentG = evaluateFadeCurve(curveIn, currentOffset / fadeIn, true) * baseGain;
  else if (currentOffset >= fadeOutStartOffset && fadeOut > 0) {
    const frac = Math.min(1, (currentOffset - fadeOutStartOffset) / fadeOut);
    currentG = evaluateFadeCurve(curveOut, frac, false) * baseGain;
  } else if (currentOffset >= playDuration) currentG = 0;
  if (ref > now) {
    clipGain.gain.setValueAtTime(clipGain.gain.value, now);
    clipGain.gain.linearRampToValueAtTime(currentG, ref);
  } else {
    clipGain.gain.setValueAtTime(currentG, now);
  }
  if (ref < wallFadeInEnd && fadeIn > 0) {
    const STEPS = curveIn === 'linear' ? 1 : 16;
    for (let i = 1; i <= STEPS; i++) {
      const frac = i / STEPS;
      const t = clipWallStart + frac * fadeIn * alpha;
      if (t > ref) clipGain.gain.linearRampToValueAtTime(evaluateFadeCurve(curveIn, frac, true) * baseGain, t);
    }
  }
  if (fadeOut > 0 && wallFadeOutStart > ref) clipGain.gain.setValueAtTime(baseGain, wallFadeOutStart);
  if (fadeOut > 0 && ref < clipWallEnd) {
    const STEPS = curveOut === 'linear' ? 1 : 16;
    for (let i = 1; i <= STEPS; i++) {
      const frac = i / STEPS;
      const t = wallFadeOutStart + frac * fadeOut * alpha;
      if (t > ref) clipGain.gain.linearRampToValueAtTime(evaluateFadeCurve(curveOut, frac, false) * baseGain, t);
    }
  } else if (ref < clipWallEnd) {
    clipGain.gain.setValueAtTime(0, clipWallEnd);
  }
}

/** Valor esperado, à mão: interpolação linear entre os pontos (tempo, ganho) da curva em 16 passos. */
function knotsValue(knots, t) {
  if (t <= knots[0][0]) return knots[0][1];
  for (let i = 1; i < knots.length; i++) {
    const [t0, v0] = knots[i - 1];
    const [t1, v1] = knots[i];
    if (t < t1) return t1 > t0 ? v0 + (v1 - v0) * (t - t0) / (t1 - t0) : v1;
  }
  return knots[knots.length - 1][1];
}

function fadeKnots({ start, fadeIn, fadeOut, dur, alpha, base, curveIn, curveOut }) {
  const wallStart = start;
  const outStart = wallStart + Math.max(fadeIn, dur - fadeOut) * alpha;
  const knots = [[wallStart, 0]];
  for (let i = 1; i <= 16; i++) knots.push([wallStart + (i / 16) * fadeIn * alpha, evaluateFadeCurve(curveIn, i / 16, true) * base]);
  knots.push([outStart, base]);
  for (let i = 1; i <= 16; i++) knots.push([outStart + (i / 16) * fadeOut * alpha, evaluateFadeCurve(curveOut, i / 16, false) * base]);
  return knots;
}

const CLIP = { startTime: 2, fadeIn: 1, fadeOut: 1.5, fadeCurveIn: 's-curve', fadeCurveOut: 'exponential' };
const DUR = 6;
const BASE = 0.8;

test('scheduleClipFade antes do clipe: fade in s-curve e fade out exponencial em 16 passos', () => {
  const clock = { t: 0.5 };
  const g = { gain: fakeParam(clock) };
  const ctx = { get currentTime() { return clock.t; } };
  const playStart = 1; // clipe começa em 1 + 2 = 3 s de relógio
  scheduleClipFade(g, ctx, BASE, CLIP, DUR, playStart, 1);
  // 1 cancel + 2 degraus + 16 rampas + platô + 16 rampas
  assert.equal(g.gain.calls.length, 1 + 2 + 16 + 1 + 16);
  const knots = fadeKnots({ start: 3, fadeIn: 1, fadeOut: 1.5, dur: DUR, alpha: 1, base: BASE, curveIn: 's-curve', curveOut: 'exponential' });
  near(g.gain.tl.valueAt(0.5), 0, 'silêncio antes do clipe');
  near(g.gain.tl.valueAt(2.999), 0);
  for (let t = 3; t <= 9.5; t += 0.01) near(g.gain.tl.valueAt(t), knotsValue(knots, t), `t ${t.toFixed(2)}`);
  // pontos à mão: meio do fade in (s-curve 0,5 = 0,5), platô, meio do fade out (exponencial: 1 - 0,75 = 0,25)
  near(g.gain.tl.valueAt(3.5), 0.5 * BASE);
  near(g.gain.tl.valueAt(5), BASE);
  near(g.gain.tl.valueAt(7.5 + 0.75), 0.25 * BASE);
  near(g.gain.tl.valueAt(9), 0);
  near(g.gain.tl.valueAt(20), 0);
  // fill de um bloco no meio do fade in bate com valueAt
  const out = new Float32Array(128);
  g.gain.tl.fill(out, 3.2, 128, 48000);
  for (let i = 0; i < 128; i++) near(out[i], Math.fround(g.gain.tl.valueAt(3.2 + i / 48000)));
});

test('scheduleClipFade no meio do fade in com glide de 12 ms (fader mexido tocando)', () => {
  const clock = { t: 0.5 };
  const g = { gain: fakeParam(clock) };
  const ctx = { get currentTime() { return clock.t; } };
  scheduleClipFade(g, ctx, BASE, CLIP, DUR, 1, 1);
  clock.t = 3.3; // 0,3 s dentro do fade in
  const before = g.gain.value;
  const newBase = 0.4;
  scheduleClipFade(g, ctx, newBase, CLIP, DUR, 1, 1, 0.012);
  const tl = g.gain.tl;
  const ref = 3.312;
  const gRef = evaluateFadeCurve('s-curve', 0.312, true) * newBase;
  near(tl.valueAt(3.3), before, 'parte do valor que estava tocando');
  near(tl.valueAt(3.306), before + (gRef - before) / 2, 'meio do deslize');
  near(tl.valueAt(ref), gRef);
  // depois do deslize segue os passos do fade in que ainda faltam: 5/16 (3,3125) e 6/16 (3,375)
  const k5 = evaluateFadeCurve('s-curve', 5 / 16, true) * newBase;
  const k6 = evaluateFadeCurve('s-curve', 6 / 16, true) * newBase;
  near(tl.valueAt(3.3122), gRef + (k5 - gRef) * (3.3122 - ref) / (3.3125 - ref));
  near(tl.valueAt(3.3125), k5);
  near(tl.valueAt(3.34), k5 + (k6 - k5) * (3.34 - 3.3125) / (3.375 - 3.3125));
  near(tl.valueAt(3.375), k6);
  near(tl.valueAt(5), newBase, 'platô no ganho novo');
  near(tl.valueAt(8.25), 0.25 * newBase);
  near(tl.valueAt(9), 0);
});

test('scheduleClipFade com from (salto marcado): segura o fade out no corte e reagenda com outro alpha', () => {
  const clock = { t: 0.5 };
  const g = { gain: fakeParam(clock) };
  const ctx = { get currentTime() { return clock.t; } };
  scheduleClipFade(g, ctx, BASE, CLIP, DUR, 1, 1);
  clock.t = 7.6;
  const from = 7.8; // dentro do fade out (começa em 7,5)
  const knots = fadeKnots({ start: 3, fadeIn: 1, fadeOut: 1.5, dur: DUR, alpha: 1, base: BASE, curveIn: 's-curve', curveOut: 'exponential' });
  const atFrom = knotsValue(knots, from);
  // relógio novo a partir de from: alpha 0,5, mesma posição de música (7,8 - 1 = 6,8 s => 2*... )
  const alpha = 0.5;
  const playStart = from - (from - 1) * alpha;
  scheduleClipFade(g, ctx, BASE, CLIP, DUR, playStart, alpha, 0, from);
  const tl = g.gain.tl;
  assert.deepEqual(g.gain.calls.find((c) => c[0] === 'hold'), ['hold', from]);
  // até o corte a rampa antiga vale igual
  near(tl.valueAt(7.6), knotsValue(knots, 7.6));
  near(tl.valueAt(7.7), knotsValue(knots, 7.7));
  near(tl.valueAt(from), evaluateFadeCurve('exponential', (6.8 - 6.5) / 1.5, false) * BASE);
  // o corte segura a rampa antiga no valor que ela tinha em from (interpolação entre os passos)
  const cut = tl.events.find((e) => e.type === 'ramp' && e.time === from);
  assert.ok(cut, 'rampa cortada em from');
  near(cut.value, atFrom);
  // depois: fade out no relógio novo (metade do tempo)
  const wallOutStart = playStart + 6.5 * alpha;
  const kNext = (i) => [wallOutStart + (i / 16) * 1.5 * alpha, evaluateFadeCurve('exponential', i / 16, false) * BASE];
  const [t4, v4] = kNext(4); // 4/16 = 0,25: primeiro passo depois de 0,2
  near(tl.valueAt(t4), v4);
  const [t16] = kNext(16);
  near(tl.valueAt(t16), 0);
  near(tl.valueAt(t16 + 1), 0);
});
