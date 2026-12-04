// Soma da trilha por música no Controle de volume (src/lib/trackLevelCore.ts): o plano segue o
// motor (ganho atual do clipe, fader e mudo da filha, pan da filha e da pasta, corte, início e
// fades) e a soma por janelas aplica tudo isso. As cópias de effectivePan e clipGainFor são
// conferidas contra as funções do motor e da exportação, lidas do código.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import {
  IDENTITY_PAN, INT16_SCALE, audibleClipGain, buildPlan, childGain, collectFolderIds, composePan,
  effectivePan, fadeGainAt, folderOf, mixInto, panMatrix, unitContext, windowRequests, windowSpan,
} from '../src/lib/trackLevelCore.ts';
import { faderToGain } from '../src/lib/faderScale.ts';
import { isTimecodeTrackId } from '../src/lib/timecode.ts';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `achei ${name}`);
  const end = src.indexOf('\n}\n', start);
  return src.slice(start, end + 2);
}

function load(file, names, extra = {}) {
  const src = read(file);
  const sandbox = { Math, ...extra };
  vm.createContext(sandbox);
  const code = names.map((n) => stripTypeScriptTypes(extractFunction(src, n))).join('\n');
  vm.runInContext(`${code}\n${names.map((n) => `this.${n} = ${n};`).join('\n')}`, sandbox);
  return sandbox;
}

const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${got} (esperado ${want} ±${tol})`);

test('effectivePan e audibleClipGain são as mesmas contas do motor e da exportação', () => {
  const engine = load('src/lib/audioEngine.ts', ['effectivePan', 'clipGainFor'], { isTimecodeTrackId });
  const bounce = load('src/lib/bounceEngine.ts', ['effectivePan'], { isTimecodeTrackId });
  const ids = ['track-guia', 'track-click', 'track-maestro', 'track-violoes', 'violao-1', 'track-timecode', 'grupo-x'];
  for (const id of ids) {
    for (const pan of [-1, -0.4, 0, 0.3, 1]) {
      for (const lr of [false, true]) {
        assert.equal(effectivePan(id, pan, lr), engine.effectivePan(id, pan, lr), `${id} ${pan} ${lr}`);
        assert.equal(effectivePan(id, pan, lr), bounce.effectivePan(id, pan, lr), `exportação ${id} ${pan} ${lr}`);
      }
    }
  }
  const variants = [{}, { gain: 2 }, { mute: true }, { solo: true }, { solo: true, mute: true, gain: 0.5 }, { gain: 0 }];
  for (const others of [[], [{ solo: true }], [{ solo: false }]]) {
    for (const v of variants) {
      const c = { id: 'c', ...v };
      const song = [c, ...others];
      assert.equal(audibleClipGain(c, song), engine.clipGainFor(c, song), JSON.stringify({ v, others }));
    }
  }
});

test('panMatrix segue o StereoPannerNode com entrada estéreo', () => {
  assert.deepEqual(panMatrix(0), IDENTITY_PAN);
  // tudo à esquerda: L+R saem em L
  assert.deepEqual(panMatrix(-1), [1, 1, 0, 0]);
  // tudo à direita: L+R saem em R
  assert.deepEqual(panMatrix(1), [0, 0, 1, 1]);
  // fórmula da especificação do Web Audio
  for (const pan of [-0.75, -0.5, -0.1, 0.2, 0.5, 0.9]) {
    const [a, b, c, d] = panMatrix(pan);
    const x = pan <= 0 ? pan + 1 : pan;
    const gL = Math.cos((x * Math.PI) / 2);
    const gR = Math.sin((x * Math.PI) / 2);
    const L = 0.3, R = -0.7;
    const outL = pan <= 0 ? L + R * gL : L * gL;
    const outR = pan <= 0 ? R * gR : R + L * gR;
    near(a * L + b * R, outL, 1e-12, `L com pan ${pan}`);
    near(c * L + d * R, outR, 1e-12, `R com pan ${pan}`);
  }
  // pan inválido vira centro
  assert.deepEqual(panMatrix(Number.NaN), IDENTITY_PAN);
});

test('composePan: pan da filha e depois o da pasta', () => {
  const inner = panMatrix(-0.5);
  const outer = panMatrix(0.25);
  const m = composePan(outer, inner);
  const L = 0.4, R = 0.9;
  const iL = inner[0] * L + inner[1] * R;
  const iR = inner[2] * L + inner[3] * R;
  near(m[0] * L + m[1] * R, outer[0] * iL + outer[1] * iR, 1e-12, 'L');
  near(m[2] * L + m[3] * R, outer[2] * iL + outer[3] * iR, 1e-12, 'R');
});

const tracks = [
  { id: 'track-violoes', volume: 0.5, pan: 0.2, mute: true, children: ['violao-1', 'violao-2', 'violao-3'] },
  { id: 'violao-1', parentId: 'track-violoes', volume: 0.8, pan: -0.5 },
  { id: 'violao-2', parentId: 'track-violoes', volume: 0.4, pan: 0.5 },
  { id: 'violao-3', parentId: 'track-violoes', volume: 0.8, pan: 0, mute: true },
  { id: 'track-baixo', volume: 0.3, pan: 0 },
];

test('unidade: fader e mudo da filha contam; da pasta só o pan', () => {
  assert.deepEqual([...collectFolderIds(tracks, 'track-violoes')].sort(), ['track-violoes', 'violao-1', 'violao-2', 'violao-3']);
  assert.equal(folderOf(tracks, 'violao-2'), 'track-violoes');
  assert.equal(folderOf(tracks, 'track-baixo'), 'track-baixo');
  const ctx = unitContext(tracks, 'track-violoes', false);
  assert.equal(ctx.folderId, 'track-violoes');
  assert.equal(ctx.folderPan, 0.2);
  // a própria pasta conta 1 (o fader e o mudo dela ficam fora da medida)
  assert.equal(ctx.trackGain.get('track-violoes'), 1);
  assert.equal(ctx.trackGain.get('violao-1'), 1);
  near(ctx.trackGain.get('violao-2'), faderToGain(0.4), 1e-12, 'fader da filha');
  assert.equal(ctx.trackGain.get('violao-3'), 0);
  assert.equal(childGain({ volume: 0.4, mute: false }, false), 0.5);
  assert.equal(childGain({ volume: 0.4, mute: true }, true), 1);
  // pan da filha seguido do pan da pasta
  assert.deepEqual(ctx.trackMatrix.get('violao-1'), composePan(panMatrix(0.2), panMatrix(-0.5)));
  assert.deepEqual(ctx.trackMatrix.get('track-violoes'), panMatrix(0.2));
  // só uma filha: a rota e o pan continuam sendo os da pasta
  const one = unitContext(tracks, 'violao-2', false);
  assert.equal(one.folderId, 'track-violoes');
  assert.deepEqual([...one.trackIds], ['violao-2']);
  near(one.trackGain.get('violao-2'), faderToGain(0.4), 1e-12, 'fader da filha sozinha');
  // LR mágico ligado (lrMasterActive): a banda vai para a direita, a filha também
  const lr = unitContext(tracks, 'track-violoes', true);
  assert.equal(lr.folderPan, 1);
  assert.equal(lr.trackPan.get('violao-1'), 1);
  // trilha solta: ganho 1 (o fader dela fica fora)
  const loose = unitContext(tracks, 'track-baixo', false);
  assert.equal(loose.trackGain.get('track-baixo'), 1);
});

const clip = (over) => ({ id: 'c', trackId: 'violao-1', songId: 's1', startTime: 0, duration: 10, ...over });

test('plano: ganho atual do clipe, mudo, solo, corte, início e origem no primeiro clipe que soa', () => {
  const ctx = unitContext(tracks, 'track-violoes', false);
  const clips = [
    clip({ id: 'a', startTime: 12, duration: 20, trimStart: 2, trimEnd: 3, gain: 2 }),
    clip({ id: 'b', trackId: 'violao-2', startTime: 30, duration: 10 }),
    clip({ id: 'mudo', startTime: 5, mute: true }),
    clip({ id: 'filha-muda', trackId: 'violao-3', startTime: 1 }),
    clip({ id: 'outra', trackId: 'track-baixo', startTime: 0 }),
    clip({ id: 'outra-musica', songId: 's2', startTime: 0 }),
  ];
  const plan = buildPlan(ctx, 's1', clips, 100, 5);
  assert.deepEqual(plan.clips.map((c) => c.id), ['a', 'b']);
  assert.deepEqual([...plan.unitClipIds].sort(), ['a', 'b', 'filha-muda', 'mudo']);
  // o plano começa no primeiro clipe que soa (12 s) e vai até o fim do último (40 s)
  assert.equal(plan.originFrame, 1200);
  assert.equal(plan.totalFrames, 2800);
  assert.equal(plan.windowFrames, 500);
  assert.equal(plan.windows, 6);
  const [a, b] = plan.clips;
  assert.equal(a.at, 0);
  assert.equal(a.srcFrame, 200);
  assert.equal(a.frames, 1500);
  assert.equal(a.gain, 2);
  assert.equal(b.at, 1800);
  near(b.gain, faderToGain(0.4), 1e-12, 'fader da filha no ganho');
  // um clipe em solo na música cala os outros (como no motor)
  const solo = buildPlan(ctx, 's1', [...clips, clip({ id: 'solo', trackId: 'track-baixo', solo: true })], 100, 5);
  assert.equal(solo.clips.length, 0);
  assert.equal(solo.windows, 0);
  // nada soando: plano vazio, mas os clipes da unidade continuam listados
  const quiet = buildPlan(ctx, 's1', [clip({ id: 'm', mute: true })], 100, 5);
  assert.equal(quiet.windows, 0);
  assert.deepEqual(quiet.unitClipIds, ['m']);
});

// AudioParam de mentira: guarda os eventos e calcula o valor em qualquer instante (como no
// teste motor-audio-fixes).
function fakeParam(initial) {
  let events = [];
  return {
    value: initial,
    cancelScheduledValues(t) { events = events.filter((e) => e.time < t); },
    setValueAtTime(v, t) { events.push({ kind: 'set', v, time: t }); },
    linearRampToValueAtTime(v, t) { events.push({ kind: 'ramp', v, time: t }); },
    at(t) {
      const sorted = events.slice().sort((x, y) => x.time - y.time);
      let prev = null;
      for (const e of sorted) {
        if (e.time <= t) { prev = e; continue; }
        if (e.kind === 'ramp' && prev) return prev.v + (e.v - prev.v) * ((t - prev.time) / (e.time - prev.time));
        break;
      }
      return prev ? prev.v : initial;
    },
  };
}

test('fades: a mesma curva que o motor agenda (16 degraus nas curvas, exata na linear)', () => {
  const engine = read('src/lib/audioEngine.ts');
  const types = read('src/types.ts');
  const sandbox = { Math };
  vm.createContext(sandbox);
  vm.runInContext(`${stripTypeScriptTypes(extractFunction(types, 'evaluateFadeCurve'))}\n${stripTypeScriptTypes(extractFunction(engine, 'scheduleClipFade'))}\nthis.scheduleClipFade = scheduleClipFade;`, sandbox);
  const SR = 1000;
  const cases = [
    { fadeIn: 1.5, fadeOut: 2, fadeCurveIn: 'linear', fadeCurveOut: 'linear' },
    { fadeIn: 2, fadeOut: 3, fadeCurveIn: 'exponential', fadeCurveOut: 'logarithmic' },
    { fadeIn: 0.5, fadeOut: 1, fadeCurveIn: 's-curve', fadeCurveOut: 's-curve' },
    // fades que se cruzam: a saída começa no fim da entrada e não chega a zero
    { fadeIn: 6, fadeOut: 6, fadeCurveIn: 'linear', fadeCurveOut: 'exponential' },
  ];
  for (const f of cases) {
    const playDuration = 10;
    const gain = fakeParam(1);
    sandbox.scheduleClipFade({ gain }, { currentTime: 0 }, 1, { id: 'x', startTime: 1, duration: playDuration, ...f }, playDuration, 0, 1);
    const plan = {
      frames: playDuration * SR,
      fadeInFrames: f.fadeIn * SR,
      fadeOutFrames: f.fadeOut * SR,
      fadeCurveIn: f.fadeCurveIn,
      fadeCurveOut: f.fadeCurveOut,
    };
    for (let t = 0; t < plan.frames; t += 37) {
      near(fadeGainAt(plan, t), gain.at(1 + t / SR), 1e-9, `${JSON.stringify(f)} em ${t}`);
    }
  }
});

test('janelas: cada clipe entra com o trecho certo do arquivo', () => {
  const ctx = unitContext(tracks, 'track-violoes', false);
  const plan = buildPlan(ctx, 's1', [
    clip({ id: 'a', startTime: 0, duration: 7, trimStart: 1 }),
    clip({ id: 'b', trackId: 'violao-2', startTime: 4, duration: 4 }),
  ], 10, 5);
  assert.equal(plan.totalFrames, 80);
  assert.deepEqual(windowSpan(plan, 0), [0, 50]);
  assert.deepEqual(windowSpan(plan, 1), [50, 80]);
  assert.deepEqual(windowRequests(plan, 0), [
    { clip: 0, clipId: 'a', local: 0, offset: 0, frames: 50, srcFrame: 10 },
    { clip: 1, clipId: 'b', local: 0, offset: 40, frames: 10, srcFrame: 0 },
  ]);
  assert.deepEqual(windowRequests(plan, 1), [
    { clip: 0, clipId: 'a', local: 50, offset: 0, frames: 10, srcFrame: 60 },
    { clip: 1, clipId: 'b', local: 10, offset: 0, frames: 30, srcFrame: 10 },
  ]);
});

test('soma: ganho, pan, mono como L = R, 16 bits, fade e arquivo mais curto', () => {
  const plan = {
    songId: 's', sampleRate: 10, originFrame: 0, totalFrames: 10, windowFrames: 10, windows: 1, unitClipIds: [],
    clips: [
      { id: 'mono', trackId: 't', at: 0, srcFrame: 0, frames: 10, gain: 2, m: panMatrix(-1), fadeInFrames: 0, fadeOutFrames: 0, fadeCurveIn: 'linear', fadeCurveOut: 'linear' },
      { id: 'est', trackId: 't', at: 0, srcFrame: 0, frames: 10, gain: 1, m: IDENTITY_PAN, fadeInFrames: 4, fadeOutFrames: 0, fadeCurveIn: 'linear', fadeCurveOut: 'linear' },
      { id: 'int', trackId: 't', at: 0, srcFrame: 0, frames: 10, gain: 0.5, m: IDENTITY_PAN, fadeInFrames: 0, fadeOutFrames: 0, fadeCurveIn: 'linear', fadeCurveOut: 'linear' },
    ],
  };
  const L = new Float32Array(10);
  const R = new Float32Array(10);
  mixInto(plan, [
    // mono: um canal só, vai para os dois lados e o pan -1 põe L+R em L
    { clip: 0, local: 0, offset: 0, frames: 10, data: [new Float32Array(10).fill(0.1)] },
    // estéreo com fade de entrada de 4 quadros
    { clip: 1, local: 0, offset: 0, frames: 10, data: [new Float32Array(10).fill(0.2), new Float32Array(10).fill(-0.2)] },
    // 16 bits, arquivo acaba no quadro 6
    { clip: 2, local: 0, offset: 0, frames: 10, data: [new Int16Array(6).fill(32767), new Int16Array(6).fill(32767)] },
  ], L, R);
  for (let i = 0; i < 10; i++) {
    const fade = Math.min(1, i / 4);
    const int = i < 6 ? 0.5 * 32767 * INT16_SCALE : 0;
    near(L[i], 2 * (0.1 + 0.1) + 0.2 * fade + int, 1e-6, `L[${i}]`);
    near(R[i], -0.2 * fade + int, 1e-6, `R[${i}]`);
  }
});
