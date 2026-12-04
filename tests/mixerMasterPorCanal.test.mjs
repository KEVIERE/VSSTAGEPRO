// MASTER por canal: a chave MASTER no roteamento de cada canal com saída própria. Ligada, o canal
// sai na saída dele e também no Master; desligada (ou ausente, como nos projetos antigos), só na
// saída dele. Aqui: a regra da rota, o motor ligando os nós num AudioContext simulado, o store de
// verdade (seleção do mixer, Desfazer, salvar e abrir) e a chave na tela.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import {
  ALSO_MASTER_SUFFIX, interfaceMissing, isDirectRoute, resolveMasterOutput, resolveRoute, routeAlsoMaster, routeBase,
} from '../src/lib/outputRoute.ts';
import { trackAlsoMaster } from '../src/lib/routeDisplay.ts';
import { directOutFaderGain } from '../src/lib/faderScale.ts';
import { isFixedLevelTrack } from '../src/lib/levelTarget.ts';
import { isTimecodeTrackId, masterSilenced, NO_OUTPUT, TIMECODE_TRACK_ID } from '../src/lib/timecode.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const engineSrc = read('../src/lib/audioEngine.ts');

// ------------------------------------------------------------------ regra da rota

const base = { out: 5, off: false, stereo: false, timecode: false, magic: false, outputCount: 16, interfaceMissing: false };

test('rota: com o MASTER ligado a chave ganha "+m"; sem ele, igual a antes', () => {
  assert.equal(ALSO_MASTER_SUFFIX, '+m');
  assert.deepEqual(resolveRoute(base), { physical: 5, key: 'out-5' }, 'campo ausente: igual aos projetos de hoje');
  assert.deepEqual(resolveRoute({ ...base, alsoMaster: false }), { physical: 5, key: 'out-5' });
  assert.deepEqual(resolveRoute({ ...base, alsoMaster: true }), { physical: 5, key: 'out-5+m' });
  assert.deepEqual(resolveRoute({ ...base, out: 3, stereo: true, alsoMaster: true }), { physical: 3, key: 'pair-3+m' });
  assert.equal(routeAlsoMaster('out-5+m'), true);
  assert.equal(routeAlsoMaster('pair-3+m'), true);
  for (const k of ['out-5', 'pair-3', 'master', 'none', undefined, null, '']) assert.equal(routeAlsoMaster(k), false, String(k));
});

test('rota: LR mágico, placa fora do ar ou saída que a placa não tem já vão ao Master (não duplica)', () => {
  const on = { ...base, alsoMaster: true };
  assert.deepEqual(resolveRoute({ ...on, magic: true }), { physical: 0, key: 'master' });
  assert.deepEqual(resolveRoute({ ...on, interfaceMissing: true }), { physical: 0, key: 'master' });
  assert.deepEqual(resolveRoute({ ...on, out: 17 }), { physical: 0, key: 'master' }, 'a placa não tem a 17');
  assert.deepEqual(resolveRoute({ ...on, out: 0 }), { physical: 0, key: 'master' }, 'já no Master');
  assert.deepEqual(resolveRoute({ ...on, out: NO_OUTPUT, off: true }), { physical: 0, key: 'none' }, 'desligado não toca');
  // o timecode nunca vai ao Master, nem com o campo vindo de um arquivo mexido à mão
  assert.deepEqual(resolveRoute({ ...on, timecode: true }), { physical: 5, key: 'out-5' });
  // os medidores mantêm o prefixo out- da saída mono (o nível do canal é a soma que sai nela)
  assert.ok(resolveRoute(on).key.startsWith('out-'));
});

test('rota: a ligação física sem o "+m" (só o MASTER mudou não refaz a ligação)', () => {
  assert.equal(routeBase('out-5+m'), 'out-5');
  assert.equal(routeBase('pair-3+m'), 'pair-3');
  for (const k of ['out-5', 'pair-3', 'master', 'none']) assert.equal(routeBase(k), k);
  assert.equal(isDirectRoute('out-5'), true);
  assert.equal(isDirectRoute('pair-3+m'), true);
  for (const k of ['master', 'none', '', null, undefined]) assert.equal(isDirectRoute(k), false, String(k));
});

// ------------------------------------------------------------------ motor num AudioContext simulado

/** Método da classe pelo nome (do nome até a chave que fecha no recuo da classe). */
function method(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `achei ${signature.trim()}`);
  const end = src.indexOf('\n  }\n', start);
  assert.ok(end > start, `fim de ${signature.trim()}`);
  return src.slice(start, end + 4);
}

/** Todo disconnect que o motor faz (com a música tocando, cada um é um corte no som). */
let disconnects = [];

class FakeNode {
  constructor(kind) { this.kind = kind; this.edges = []; }
  connect(dest, output = 0, input = 0) {
    // como no Web Audio: ligar o mesmo par de novo não faz nada
    if (!this.edges.some((e) => e.dest === dest && e.output === output && e.input === input)) this.edges.push({ dest, output, input });
    return dest;
  }
  disconnect(dest) {
    disconnects.push(this.kind);
    if (dest === undefined) { this.edges = []; return; }
    const left = this.edges.filter((e) => e.dest !== dest);
    if (left.length === this.edges.length) throw new Error('InvalidAccessError: não estava ligado');
    this.edges = left;
  }
}
/** AudioParam que guarda cada mudança: 'set' (degrau na hora), 'ramp' (rampa) e 'value' (direto). */
class FakeParam {
  constructor(v) { this.v = v; this.events = []; }
  get value() { return this.v; }
  set value(v) { this.v = v; this.events.push({ type: 'value', value: v }); }
  cancelScheduledValues() {}
  setValueAtTime(v) { this.events.push({ type: 'set', from: this.v, value: v }); this.v = v; }
  linearRampToValueAtTime(v, at) { this.events.push({ type: 'ramp', from: this.v, value: v, time: Math.round((at - FAKE_NOW) * 1000) / 1000 }); this.v = v; }
}
class FakeGain extends FakeNode {
  constructor(kind = 'gain') { super(kind); this.gain = new FakeParam(1); }
}
const FAKE_NOW = 10;

let storeState = null;
const MASTER_POWER_RAMP = Number(engineSrc.match(/export const MASTER_POWER_RAMP = ([\d.]+);/)[1]);
const sandbox = {
  Math,
  useStore: { getState: () => storeState },
  isTimecodeTrackId, NO_OUTPUT, resolveRoute, interfaceMissing, trackAlsoMaster, routeAlsoMaster, routeBase, isDirectRoute,
  directOutFaderGain, isFixedLevelTrack, masterSilenced, resolveMasterOutput, MASTER_POWER_RAMP,
  MAGIC_SUM_GAIN: Number(engineSrc.match(/export const MAGIC_SUM_GAIN = ([\d.]+);/)[1]),
};
vm.createContext(sandbox);
const methods = [
  '  private routeChannel(', '  private setMasterSend(', '  private setParamFrom(', '  private channelLevel(',
  '  private directOutLevel(', '  private updateChannelLevel(', '  private routeMaster(', '  private masterTarget(',
  '  getMasterLoudness(',
].map((sig) => method(engineSrc, sig)).join('\n');
vm.runInContext(stripTypeScriptTypes(`class Engine {\n${methods}\n}\nthis.Engine = Engine;`), sandbox);

/** rampParam do motor: rampa a partir do valor de agora (aqui guardada no parâmetro falso). */
function fakeRamp(param, target, time = 0.012) {
  param.events.push({ type: 'ramp', from: param.v, value: target, time });
  param.v = target;
}

function track(id, outputChannel, extra = {}) {
  return { id, parentId: null, outputChannel, ...extra };
}

function state(tracks, extra = {}) {
  return {
    tracks, magicRoutingActive: false, audioInterface: 'Placa', audioInterfaceConnected: true,
    masterOutputOff: false, masterVolume: 0.8, ...extra,
  };
}

/** Motor com um canal só, já roteado. */
function engineWith(st, id = 'track-bateria') {
  storeState = st;
  const e = new sandbox.Engine();
  Object.assign(e, {
    ctx: { currentTime: FAKE_NOW, createGain: () => new FakeGain('gain'), createChannelSplitter: () => new FakeNode('splitter') },
    masterGain: new FakeGain('master'),
    outputMerger: new FakeNode('merger'),
    outputCount: 16,
    routedTo: new Map(),
    channels: new Map(),
    levelTargets: new WeakMap(),
    directTargets: new WeakMap(),
    songLevel: 1,
    timecodeHitsMaster: () => false,
    rampParam: fakeRamp,
  });
  const ch = { analyser: new FakeNode('analyser'), meterSplit: new FakeNode('meterSplit'), level: new FakeGain('level') };
  e.channels.set(id, ch);
  e.routeChannel(id);
  name(ch);
  return { e, ch, id };
}

/** Dá nome aos nós que o motor cria no canal (o ctx falso devolve todos como 'gain'). */
function name(ch) {
  if (ch.directOut) ch.directOut.kind = 'directOut';
  if (ch.masterSend) ch.masterSend.kind = 'masterSend';
  return ch;
}

/** Para onde o nó manda: "tipo" ou "tipo:saída>entrada" quando a ligação escolhe o canal. */
const outs = (node) => node.edges.map(({ dest, output, input }) => (output || input ? `${dest.kind}:${output}>${input}` : dest.kind)).sort();

/** Zera o que foi registrado, para olhar só o que a próxima mudança faz. */
function mark(...params) {
  disconnects = [];
  for (const p of params) if (p) p.events = [];
}

test('motor: MASTER ligado na saída mono 5 manda o canal ao Master e à saída 5', () => {
  const { e, ch, id } = engineWith(state([track('track-bateria', 5, { alsoMaster: true })]));
  assert.equal(e.routedTo.get(id), 'out-5+m');
  assert.deepEqual(outs(ch.analyser), ['directOut', 'masterSend', 'meterSplit'], 'o envio ao Master sai do analisador, antes do directOut');
  assert.deepEqual(outs(ch.masterSend), ['master']);
  assert.equal(ch.masterSend.gain.value, 1);
  assert.deepEqual(outs(ch.directOut), ['merger:0>4'], 'saída 5 (L e R somados)');
  assert.equal(ch.directOut.gain.value, 1, 'Master ligado: o geral não entra');
});

test('motor: MASTER ligado no par 3/4 manda L e R ao par e o canal ao Master', () => {
  const { e, ch, id } = engineWith(state([track('track-bateria', 3, { outputStereo: true, alsoMaster: true })]));
  assert.equal(e.routedTo.get(id), 'pair-3+m');
  assert.deepEqual(outs(ch.analyser), ['directOut', 'masterSend', 'meterSplit']);
  assert.deepEqual(outs(ch.masterSend), ['master']);
  assert.deepEqual(outs(ch.directOut), ['splitter']);
  assert.deepEqual(outs(ch.splitter), ['merger:0>2', 'merger:1>3']);
});

test('motor: ligar e desligar o MASTER tocando só mexe no envio, em rampa, sem refazer a ligação', () => {
  const { e, ch, id } = engineWith(state([track('track-bateria', 5, { alsoMaster: true })]));
  const send = ch.masterSend;
  mark(send.gain, ch.directOut.gain, ch.level.gain);
  storeState = state([track('track-bateria', 5, { alsoMaster: false })]);
  e.routeChannel(id);
  assert.equal(e.routedTo.get(id), 'out-5');
  assert.deepEqual(disconnects, [], 'nenhum corte: a saída própria não fica um instante sem som');
  assert.deepEqual(outs(ch.analyser), ['directOut', 'masterSend', 'meterSplit'], 'a ligação fica');
  assert.deepEqual(outs(ch.directOut), ['merger:0>4']);
  assert.deepEqual(send.gain.events, [{ type: 'ramp', from: 1, value: 0, time: 0.03 }], 'o canal sai do Master em rampa (sem estalo)');
  assert.deepEqual(ch.directOut.gain.events, [], 'a saída própria não muda');
  assert.deepEqual(ch.level.gain.events, [], 'o nível do canal não muda');
  // e liga de novo: o mesmo envio sobe
  mark(send.gain);
  storeState = state([track('track-bateria', 5, { alsoMaster: true })]);
  e.routeChannel(id);
  assert.equal(e.routedTo.get(id), 'out-5+m');
  assert.equal(ch.masterSend, send, 'o mesmo nó');
  assert.deepEqual(disconnects, []);
  assert.deepEqual(send.gain.events, [{ type: 'ramp', from: 0, value: 1, time: 0.03 }]);
});

test('motor: primeira vez que o MASTER liga, o envio nasce calado e sobe em rampa', () => {
  const { e, ch, id } = engineWith(state([track('track-bateria', 5)]));
  assert.equal(ch.masterSend, undefined);
  disconnects = [];
  storeState = state([track('track-bateria', 5, { alsoMaster: true })]);
  e.routeChannel(id);
  name(ch);
  assert.deepEqual(disconnects, [], 'sem corte na saída própria');
  assert.deepEqual(outs(ch.analyser), ['directOut', 'masterSend', 'meterSplit']);
  assert.deepEqual(outs(ch.masterSend), ['master']);
  assert.deepEqual(ch.masterSend.gain.events, [{ type: 'value', value: 0 }, { type: 'ramp', from: 0, value: 1, time: 0.03 }]);
});

test('motor: Master desligado com o fader dele embaixo, ligar e desligar o MASTER não estoura a saída própria', () => {
  // Antes o geral trocava de lugar (nível do canal <-> ramo da saída própria) numa rampa depois
  // da religação: desligar o MASTER com o fader do Master em 0 dava um estouro em volume cheio no fone.
  for (const masterVolume of [0, 0.08, 0.4]) {
    const c = directOutFaderGain(true, masterVolume);
    const { e, ch, id } = engineWith(state([track('track-bateria', 5, { alsoMaster: true })], { masterOutputOff: true, masterVolume }));
    assert.equal(ch.directOut.gain.value, c);
    assert.equal(ch.level.gain.value, 1);
    for (const alsoMaster of [false, true, false]) {
      mark(ch.directOut.gain, ch.level.gain);
      storeState = state([track('track-bateria', 5, { alsoMaster })], { masterOutputOff: true, masterVolume });
      e.routeChannel(id);
      assert.deepEqual(ch.directOut.gain.events, [], `fader do Master em ${masterVolume}: a saída própria fica em ${c}`);
      assert.deepEqual(ch.level.gain.events, [], 'o nível do canal não salta');
      assert.deepEqual(disconnects, []);
    }
  }
});

test('motor: canal que sai do Master para a saída própria entra já no geral certo, sem degrau', () => {
  // Master desligado com o fader em 0,4 (geral 0,5): o ramo novo nunca passa por 1
  const { e, ch, id } = engineWith(state([track('track-bateria', 0)], { masterOutputOff: true, masterVolume: 0.4 }));
  assert.equal(e.routedTo.get(id), 'master');
  storeState = state([track('track-bateria', 5)], { masterOutputOff: true, masterVolume: 0.4 });
  e.routeChannel(id);
  name(ch);
  assert.equal(e.routedTo.get(id), 'out-5');
  assert.deepEqual(ch.directOut.gain.events.filter((ev) => ev.type !== 'value'), [{ type: 'set', from: 1, value: 0.5 }], 'na hora, antes de ligar');
  assert.ok(ch.directOut.gain.events.every((ev) => ev.type !== 'ramp'), 'sem rampa vinda de 1');
  assert.equal(ch.level.gain.value, 1, 'o nível do canal não depende da rota');
  // o que ia ao Master sai em rampa pelo envio (sem cortar o Master de uma vez)
  assert.deepEqual(outs(ch.masterSend), ['master']);
  assert.deepEqual(ch.masterSend.gain.events.at(-1), { type: 'ramp', from: 1, value: 0, time: 0.03 });
});

test('motor: sem o campo (projeto antigo) o canal sai na saída dele pelo ramo do geral, sem envio ao Master', () => {
  const { e, ch, id } = engineWith(state([track('track-bateria', 5)]));
  assert.equal(e.routedTo.get(id), 'out-5');
  assert.deepEqual(outs(ch.analyser), ['directOut', 'meterSplit']);
  assert.deepEqual(outs(ch.directOut), ['merger:0>4']);
  assert.equal(ch.masterSend, undefined, 'sem nó a mais para o Master');
  const pair = engineWith(state([track('track-bateria', 3, { outputStereo: true })]));
  assert.deepEqual(outs(pair.ch.analyser), ['directOut', 'meterSplit']);
  assert.deepEqual(outs(pair.ch.directOut), ['splitter']);
  assert.equal(pair.ch.masterSend, undefined);
});

test('motor: LR mágico, placa fora do ar ou saída que a placa não tem: só o Master, uma vez', () => {
  const on = [track('track-bateria', 5, { alsoMaster: true })];
  for (const [name, st] of [
    ['LR mágico', state(on, { magicRoutingActive: true })],
    ['placa fora do ar', state(on, { audioInterfaceConnected: false })],
    ['saída 17 numa placa de 16', state([track('track-bateria', 17, { alsoMaster: true })])],
  ]) {
    const { e, ch, id } = engineWith(st);
    assert.equal(e.routedTo.get(id), 'master', name);
    assert.deepEqual(outs(ch.analyser), ['master', 'meterSplit'], `${name}: não duplica no Master`);
    assert.equal(ch.masterSend, undefined, name);
  }
});

test('motor: timecode e canal desligado nunca vão ao Master pelo MASTER por canal', () => {
  const tc = engineWith(state([track(TIMECODE_TRACK_ID, 9, { alsoMaster: true })], { masterOutputOff: true, masterVolume: 0.4 }), TIMECODE_TRACK_ID);
  assert.equal(tc.e.routedTo.get(TIMECODE_TRACK_ID), 'out-9');
  assert.deepEqual(outs(tc.ch.analyser), ['directOut', 'meterSplit']);
  assert.deepEqual(outs(tc.ch.directOut), ['merger:0>8']);
  assert.equal(tc.ch.directOut.gain.value, 1, 'o timecode nunca muda de volume, nem com o geral');
  assert.equal(tc.ch.masterSend, undefined);
  const off = engineWith(state([track('track-bateria', NO_OUTPUT, { alsoMaster: true })]));
  assert.equal(off.e.routedTo.get('track-bateria'), 'none');
  assert.deepEqual(outs(off.ch.analyser), ['meterSplit']);
});

test('motor: Master desligado, o geral (fader do Master) fica sempre no ramo da saída própria', () => {
  // fader do Master em 0,4 = metade do ganho
  const general = directOutFaderGain(true, 0.4);
  assert.equal(general, 0.5);
  const { e, ch, id } = engineWith(state([track('track-bateria', 5, { alsoMaster: true })], { masterOutputOff: true, masterVolume: 0.4 }));
  e.updateChannelLevel(id, ch, 0.012);
  assert.equal(ch.directOut.gain.value, general, 'a saída 5 abaixa com o geral');
  assert.equal(ch.level.gain.value, 1, 'o nível do canal (e o envio ao Master) fica fora do geral');
  // sem o MASTER: o geral continua no ramo da saída própria (não troca de lugar)
  storeState = state([track('track-bateria', 5, { alsoMaster: false })], { masterOutputOff: true, masterVolume: 0.4 });
  e.routeChannel(id);
  assert.equal(ch.level.gain.value, 1);
  assert.equal(ch.directOut.gain.value, general);
  // Master religado: o geral volta para 1 em rampa
  mark(ch.directOut.gain, ch.level.gain);
  storeState = state([track('track-bateria', 5, { alsoMaster: false })], { masterOutputOff: false, masterVolume: 0.4 });
  e.updateChannelLevel(id, ch, MASTER_POWER_RAMP);
  assert.deepEqual(ch.directOut.gain.events, [{ type: 'ramp', from: general, value: 1, time: MASTER_POWER_RAMP }]);
  assert.deepEqual(ch.level.gain.events, []);
  // o nível do canal não olha a rota
  assert.doesNotMatch(method(engineSrc, '  private channelLevel('), /routedTo|directOutFaderGain/);
});

// ------------------------------------------------------------------ porta do Master (tecla liga/desliga)

/** Motor com o Master ligado na saída do estado, como depois do configureOutputs. */
function masterEngine(st) {
  storeState = st;
  const e = new sandbox.Engine();
  Object.assign(e, {
    ctx: { currentTime: FAKE_NOW },
    outputMerger: new FakeNode('merger'),
    masterOutGate: new FakeGain('gate'),
    masterOutSplit: new FakeNode('outSplit'),
    masterRouteKey: null,
    masterWired: null,
    outputCount: 16,
    rampParam: fakeRamp,
  });
  e.masterOutGate.connect(e.masterOutSplit);
  e.routeMaster();
  return e;
}

const music = [track('track-bateria', 5), track('track-guia', 0)];

test('motor: a tecla liga/desliga do Master desce e sobe a porta em rampa, sem cortar a ligação', () => {
  const e = masterEngine(state(music, { masterOutputChannel: 1, masterOutputStereo: true }));
  assert.equal(e.masterRouteKey, '1|true');
  assert.deepEqual(outs(e.masterOutSplit), ['merger', 'merger:1>1'], 'L na 1 (saída 0 > entrada 0) e R na 2');
  assert.equal(e.masterOutGate.gain.value, 1, 'aberta');
  // desliga
  mark(e.masterOutGate.gain);
  storeState = state(music, { masterOutputChannel: 1, masterOutputStereo: true, masterOutputOff: true });
  e.routeMaster();
  assert.equal(e.masterRouteKey, 'off', 'os medidores apagam');
  assert.deepEqual(disconnects, [], 'a ligação fica');
  assert.deepEqual(e.masterOutGate.gain.events, [{ type: 'ramp', from: 1, value: 0, time: MASTER_POWER_RAMP }], 'sem estalo no PA');
  // religa na mesma saída: só abre a porta
  mark(e.masterOutGate.gain);
  storeState = state(music, { masterOutputChannel: 1, masterOutputStereo: true });
  e.routeMaster();
  assert.equal(e.masterRouteKey, '1|true');
  assert.deepEqual(disconnects, []);
  assert.deepEqual(e.masterOutGate.gain.events, [{ type: 'ramp', from: 0, value: 1, time: MASTER_POWER_RAMP }]);
  // a mesma rampa do geral dos canais com saída própria (andam juntos)
  assert.match(engineSrc, /if \(s\.masterOutputOff !== prev\.masterOutputOff\) this\.channels\.forEach\(\(ch, id\) => this\.updateChannelLevel\(id, ch, MASTER_POWER_RAMP\)\);/);
});

test('motor: religar o Master em outra saída liga lá com a porta fechada e abre em rampa', () => {
  const e = masterEngine(state(music, { masterOutputChannel: 1, masterOutputStereo: true, masterOutputOff: true }));
  assert.equal(e.masterRouteKey, 'off');
  assert.equal(e.masterOutGate.gain.value, 0, 'calado desde o começo');
  mark(e.masterOutGate.gain);
  storeState = state(music, { masterOutputChannel: 3, masterOutputStereo: false });
  e.routeMaster();
  assert.equal(e.masterRouteKey, '3|false');
  assert.deepEqual(outs(e.masterOutGate), ['merger:0>2', 'outSplit'], 'mono: L e R somados na 3');
  assert.deepEqual(outs(e.masterOutSplit), [], 'o par de antes saiu');
  assert.deepEqual(e.masterOutGate.gain.events, [{ type: 'ramp', from: 0, value: 1, time: MASTER_POWER_RAMP }]);
});

test('motor: a porta fica entre o Master e a placa (medidores e loudness antes dela)', () => {
  const conf = method(engineSrc, '  private configureOutputs(');
  assert.match(conf, /this\.masterAnalyser\.connect\(this\.masterSplitter\);/, 'medidores e loudness no divisor de sempre');
  assert.match(conf, /this\.masterAnalyser\.connect\(this\.masterOutGate\);\s*this\.masterOutGate\.connect\(this\.masterOutSplit\);/);
  assert.match(conf, /this\.masterWired = null;\s*this\.masterRouteKey = null;\s*this\.routeMaster\(\);/);
  const route = method(engineSrc, '  private routeMaster(');
  assert.doesNotMatch(route, /masterSplitter|masterAnalyser/, 'o Master só chega à placa pela porta');
});

test('motor: Master calado, o LUFS do Master fica em silêncio e recomeça ao religar', () => {
  const e = new sandbox.Engine();
  let cleared = 0;
  Object.assign(e, {
    ctx: { currentTime: FAKE_NOW },
    loudL: { getFloatTimeDomainData() {} },
    loudR: { getFloatTimeDomainData() {} },
    loudScratch: new Float32Array(4),
    loudLastAt: FAKE_NOW,
    loudness: { clear() { cleared++; }, push() {}, read: () => ({ momentary: -14.2, shortTerm: -15 }) },
    masterRouteKey: '1|true',
  });
  assert.deepEqual(e.getMasterLoudness(), { momentary: -14.2, shortTerm: -15 });
  e.masterRouteKey = 'off';
  const dark = e.getMasterLoudness();
  assert.deepEqual([dark.momentary, dark.shortTerm], [-Infinity, -Infinity], 'M e S em "--"');
  assert.equal(cleared, 1, 'a conta recomeça do zero');
  assert.equal(e.loudLastAt, -Infinity);
});

test('motor (por nome): a rota leva o campo da trilha; medidor segue no prefixo out-', () => {
  const route = method(engineSrc, '  private routeChannel(');
  assert.match(route, /alsoMaster: !!track && trackAlsoMaster\(track\),/);
  assert.match(route, /if \(ch\.directOut\) \{ try \{ ch\.directOut\.disconnect\(\); \} catch/);
  assert.match(engineSrc, /!this\.routedTo\.get\(t\.id\)\?\.startsWith\('out-'\)/);
  // a exportação continua como hoje: o LR exportado soma todos os canais
  assert.doesNotMatch(read('../src/lib/bounceEngine.ts'), /alsoMaster/);
});

// ------------------------------------------------------------------ store de verdade

const SRC = new URL('../src/', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`
const SRC = ${JSON.stringify(SRC)};
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('@/')) {
    try { return await next(SRC + spec.slice(2) + '.ts', ctx); } catch { return next(SRC + spec.slice(2) + '.tsx', ctx); }
  }
  return next(spec, ctx);
}
`));
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window ??= globalThis;

const { useStore } = await import(SRC + 'store.ts');
const { manifestJson } = await import(SRC + 'lib/projectSaver.ts');

const st = () => useStore.getState();
const history = () => useStore.temporal.getState();
const tr = (id) => st().tracks.find((t) => t.id === id);
const ORDER = ['track-guia', 'track-click', 'track-maestro', 'track-bateria', 'track-contrabaixo', 'track-percussoes'];

function fresh() {
  st().newProject();
  st().setOutputChannelCount(16);
  st().setOutputChannel('track-bateria', 5, false);
  st().setOutputChannel('track-contrabaixo', 7, true);
  history().clear();
}

test('store: projeto novo começa com o MASTER por canal desligado em todos', () => {
  fresh();
  for (const t of st().tracks) assert.equal(trackAlsoMaster(t), false, t.id);
});

test('store: a chave vale para os canais marcados no mixer com saída própria, num passo só do Desfazer', () => {
  fresh();
  for (const id of ['track-bateria', 'track-contrabaixo', 'track-click']) st().pickMixerChannel(id, 'toggle', ORDER);
  history().clear();
  st().setAlsoMasterLinked('track-bateria', true, 'mixer');
  assert.equal(tr('track-bateria').alsoMaster, true);
  assert.equal(tr('track-contrabaixo').alsoMaster, true, 'o par 7/8 marcado vai junto');
  assert.equal(trackAlsoMaster(tr('track-click')), false, 'no Master: fica como está');
  assert.equal(history().pastStates.length, 1, 'um passo no Desfazer');
  history().undo();
  assert.equal(trackAlsoMaster(tr('track-bateria')), false);
  assert.equal(trackAlsoMaster(tr('track-contrabaixo')), false);
  history().redo();
  assert.equal(tr('track-contrabaixo').alsoMaster, true);
  // desligar também vai junto
  st().setAlsoMasterLinked('track-contrabaixo', false, 'mixer');
  assert.equal(trackAlsoMaster(tr('track-bateria')), false);
  assert.equal(trackAlsoMaster(tr('track-contrabaixo')), false);
});

test('store: canal fora da seleção muda só ele; a timeline não usa a seleção do mixer', () => {
  fresh();
  st().setOutputChannel('track-percussoes', 9, false);
  for (const id of ['track-bateria', 'track-contrabaixo']) st().pickMixerChannel(id, 'toggle', ORDER);
  st().setAlsoMasterLinked('track-percussoes', true, 'mixer');
  assert.equal(tr('track-percussoes').alsoMaster, true);
  assert.equal(trackAlsoMaster(tr('track-bateria')), false);
  st().setAlsoMasterLinked('track-bateria', true);
  assert.equal(tr('track-bateria').alsoMaster, true);
  assert.equal(trackAlsoMaster(tr('track-contrabaixo')), false, 'pela timeline: só a clicada');
});

test('store: o timecode nunca ganha o MASTER, nem marcado junto; sem mudança não vira passo', () => {
  fresh();
  st().setOutputChannel(TIMECODE_TRACK_ID, 11, false);
  assert.equal(tr(TIMECODE_TRACK_ID).outputChannel, 11);
  const order = [TIMECODE_TRACK_ID, ...ORDER];
  for (const id of [TIMECODE_TRACK_ID, 'track-bateria']) st().pickMixerChannel(id, 'toggle', order);
  history().clear();
  st().setAlsoMasterLinked(TIMECODE_TRACK_ID, true, 'mixer');
  assert.equal(trackAlsoMaster(tr(TIMECODE_TRACK_ID)), false);
  assert.equal(trackAlsoMaster(tr('track-bateria')), false, 'clicar no timecode não liga ninguém');
  assert.equal(history().pastStates.length, 0, 'nada mudou: nenhum passo no Desfazer');
  st().setAlsoMasterLinked('track-bateria', true, 'mixer');
  assert.equal(tr('track-bateria').alsoMaster, true);
  assert.equal(trackAlsoMaster(tr(TIMECODE_TRACK_ID)), false, 'o timecode marcado fica de fora');
  // canal no Master clicado: nada muda
  history().clear();
  st().setAlsoMasterLinked('track-click', true, 'mixer');
  assert.equal(trackAlsoMaster(tr('track-click')), false);
  assert.equal(history().pastStates.length, 0);
});

test('store: salvar e abrir leva o MASTER de cada canal; projeto antigo abre desligado', () => {
  fresh();
  st().setAlsoMasterLinked('track-bateria', true);
  const saved = JSON.parse(manifestJson(st(), 'Teste', []));
  assert.equal(saved.tracks.find((t) => t.id === 'track-bateria').alsoMaster, true, 'vai no arquivo com a trilha');
  st().newProject();
  assert.equal(trackAlsoMaster(tr('track-bateria')), false);
  st().loadProject(saved);
  assert.equal(tr('track-bateria').alsoMaster, true, 'volta ao abrir');
  assert.equal(tr('track-bateria').outputChannel, 5);
  assert.equal(trackAlsoMaster(tr('track-contrabaixo')), false);
  // projeto antigo: sem o campo, nada muda no som
  const old = JSON.parse(JSON.stringify(saved));
  for (const t of old.tracks) delete t.alsoMaster;
  st().loadProject(old);
  for (const t of st().tracks) assert.equal(trackAlsoMaster(t), false, t.id);
});

test('store (por nome): trilhas refeitas pela reorganização copiam o MASTER junto com a saída', () => {
  const store = read('../src/store.ts');
  assert.match(store, /outputStereo: prev\?\.outputStereo,\s*alsoMaster: prev\?\.alsoMaster,/);
  assert.match(read('../src/types.ts'), /alsoMaster\?: boolean;/);
});

// ------------------------------------------------------------------ tela

test('tela: chave MASTER na lista de saída, só com saída própria e fora do timecode', () => {
  const menu = read('../src/components/OutputMenu.tsx');
  assert.match(menu, /const alsoMaster = !isTc && track\.outputChannel > 0\s*\? \{ on: alsoMasterOn, onToggle: \(\) => setAlsoMaster\(track\.id, !alsoMasterOn, 'mixer'\) \}\s*: undefined;/);
  assert.match(menu, /alsoMaster=\{alsoMaster\}/);
  // tecla de mesa com LED, acesa em âmbar; não fecha a lista
  assert.match(menu, /className=\{`console-key vs-also-master [^`]*\$\{alsoMaster\.on \? 'is-lit-amber' : ''\}`\}/);
  assert.match(menu, /<span className=\{`console-led \$\{alsoMaster\.on \? 'is-on-amber' : ''\}`\} \/>\s*\+ MASTER/);
  assert.match(menu, /onClick=\{\(e\) => \{ e\.stopPropagation\(\); alsoMaster\.onToggle\(\); \}\}/);
  assert.match(menu, /aria-pressed=\{alsoMaster\.on\}/);
  // o Master não tem a chave
  const masterMenu = menu.slice(menu.indexOf('export function MasterOutputMenu'));
  assert.doesNotMatch(masterMenu, /alsoMaster=/);
  // o "+M" do display lê o mesmo campo
  assert.match(menu, /alsoMaster: trackAlsoMaster\(track\),/);
});
