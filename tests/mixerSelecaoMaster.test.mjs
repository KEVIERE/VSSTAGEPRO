// Mixer: seleção de canais própria (separada da timeline) com as ações valendo para todos os
// marcados, fader em grupo que mantém a diferença entre os canais, e a tecla liga/desliga do
// Master nos 4 visuais. Aqui roda o store de verdade no node (os '@/...' viram caminhos de src/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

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
const { groupVolumes } = await import(SRC + 'lib/trackSelection.ts');
const { manifestJson } = await import(SRC + 'lib/projectSaver.ts');
const { TIMECODE_TRACK_ID } = await import(SRC + 'lib/timecode.ts');

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const st = () => useStore.getState();
const history = () => useStore.temporal.getState();
const track = (id) => st().tracks.find((t) => t.id === id);
// ordem dos canais na tela (a mesma que o mixer lê pelo data-mixer-track)
const ORDER = ['track-guia', 'track-click', 'track-maestro', 'track-bateria', 'track-contrabaixo', 'track-percussoes'];

function fresh() {
  st().newProject();
  st().setOutputChannelCount(16);
  history().clear();
}

test('fader em grupo do mixer: anda junto, mantém a diferença e para no topo e no fundo', () => {
  const tracks = [
    { id: 'a', volume: 1.0 },
    { id: 'b', volume: 1.4 },
    { id: 'c', volume: 0.5 },
    { id: 'tc', volume: 0.4, faderLocked: true },
  ];
  const ids = ['a', 'b', 'c', 'tc'];
  const up = groupVolumes(tracks, ids, 'a', 1.3);
  assert.equal(up.get('a'), 1.1, 'o grupo só sobe até o b encostar no topo');
  assert.equal(up.get('b'), 1.5);
  assert.equal(up.get('c'), 0.6, 'a diferença entre eles fica');
  assert.equal(up.has('tc'), false, 'fader travado fica');
  const down = groupVolumes(tracks, ids, 'a', 0);
  assert.equal(down.get('c'), 0, 'o c encosta no fundo');
  assert.equal(down.get('a'), 0.5);
  assert.equal(down.get('b'), 0.9);
  // sozinho: vai até onde o fader pediu, dentro de 0 a 1,5
  assert.equal(groupVolumes(tracks, ['a'], 'a', 2).get('a'), 1.5);
  assert.equal(groupVolumes(tracks, ['a'], 'a', 0.7).get('a'), 0.7);
});

test('seleção do mixer: clique simples, ⌘, Shift pela ordem dos canais e clique no fundo', () => {
  fresh();
  st().pickMixerChannel('track-click', 'single', ORDER);
  assert.deepEqual(st().mixerSelectedIds, ['track-click']);
  st().pickMixerChannel('track-bateria', 'toggle', ORDER);
  assert.deepEqual(st().mixerSelectedIds, ['track-click', 'track-bateria'], '⌘ soma');
  st().pickMixerChannel('track-click', 'toggle', ORDER);
  assert.deepEqual(st().mixerSelectedIds, ['track-bateria'], '⌘ de novo tira');
  st().pickMixerChannel('track-guia', 'range', ORDER);
  assert.deepEqual(st().mixerSelectedIds, ['track-guia', 'track-click', 'track-maestro', 'track-bateria'], 'Shift: da âncora até o clicado');
  st().pickMixerChannel('track-maestro', 'single', ORDER);
  assert.deepEqual(st().mixerSelectedIds, ['track-maestro'], 'clique simples: fica só ele');
  st().clearMixerSelection();
  assert.deepEqual(st().mixerSelectedIds, []);
  assert.equal(st().mixerSelectAnchor, null);
});

test('a seleção do mixer não mexe na da timeline, não entra no Desfazer nem no arquivo', () => {
  fresh();
  st().pickTrack('track-guia', 'single', ORDER);
  const before = history().pastStates.length;
  st().pickMixerChannel('track-click', 'single', ORDER);
  st().pickMixerChannel('track-bateria', 'toggle', ORDER);
  assert.deepEqual(st().selectedTrackIds, ['track-guia'], 'a timeline continua com a dela');
  assert.equal(history().pastStates.length, before, 'marcar canais não vira passo do Desfazer');
  const json = manifestJson(st(), 'Teste', []);
  assert.doesNotMatch(json, /mixerSelect/, 'não vai para o arquivo');
  // projeto novo ou aberto começa sem canal marcado
  st().newProject();
  assert.deepEqual(st().mixerSelectedIds, []);
});

test('mudo, solo e anti-clip valem para todos os marcados no mixer, num passo só do Desfazer', () => {
  fresh();
  for (const id of ['track-click', 'track-bateria', 'track-contrabaixo']) st().pickMixerChannel(id, 'toggle', ORDER);
  st().toggleMuteLinked('track-bateria', 'mixer');
  for (const id of ['track-click', 'track-bateria', 'track-contrabaixo']) assert.equal(track(id).mute, true, id);
  assert.equal(track('track-guia').mute, false, 'fora da seleção não muda');
  history().undo();
  for (const id of ['track-click', 'track-bateria', 'track-contrabaixo']) assert.equal(track(id).mute, false, `desfaz ${id}`);
  st().toggleSoloLinked('track-click', 'mixer');
  assert.equal(track('track-contrabaixo').solo, true);
  st().toggleAntiClipLinked('track-click', 'mixer');
  assert.equal(track('track-bateria').antiClip, true);
  // canal fora da seleção: só ele
  st().toggleMuteLinked('track-guia', 'mixer');
  assert.equal(track('track-guia').mute, true);
  assert.equal(track('track-click').mute, false);
});

test('a timeline continua com a seleção dela: o mixer marcado não entra', () => {
  fresh();
  st().pickMixerChannel('track-click', 'single', ORDER);
  st().pickMixerChannel('track-bateria', 'toggle', ORDER);
  st().toggleMuteLinked('track-click');
  assert.equal(track('track-click').mute, true);
  assert.equal(track('track-bateria').mute, false, 'mudo pela timeline não usa a seleção do mixer');
  st().pickTrack('track-guia', 'single', ORDER);
  st().pickTrack('track-maestro', 'toggle', ORDER);
  st().toggleSoloLinked('track-guia', 'mixer');
  assert.equal(track('track-maestro').solo, false, 'solo pelo mixer não usa a seleção da timeline');
});

test('fader e pan do mixer andam juntos; arrasto é um passo; duplo clique leva só o clicado a 0 dB', () => {
  fresh();
  st().setVolume('track-click', 1.0);
  st().setVolume('track-bateria', 1.4);
  st().setVolume('track-contrabaixo', 0.5);
  for (const id of ['track-click', 'track-bateria', 'track-contrabaixo']) st().pickMixerChannel(id, 'toggle', ORDER);
  history().clear();
  st().setVolumeLinked('track-click', 1.3, false, 'mixer');
  assert.equal(track('track-click').volume, 1.1);
  assert.equal(track('track-bateria').volume, 1.5);
  assert.equal(track('track-contrabaixo').volume, 0.6);
  assert.equal(history().pastStates.length, 1, 'um passo só');
  history().undo();
  assert.equal(track('track-bateria').volume, 1.4);
  // duplo clique: só o canal clicado (o mixer chama setVolume, sem grupo)
  st().setVolume('track-click', 0.8);
  assert.equal(track('track-click').volume, 0.8);
  assert.equal(track('track-bateria').volume, 1.4);
  // pan: todos andam o mesmo tanto
  st().setPan('track-bateria', 0.2);
  st().setPanLinked('track-click', 0.5, false, 'mixer');
  assert.equal(track('track-click').pan, 0.5);
  assert.equal(track('track-bateria').pan, 0.7);
  assert.equal(track('track-contrabaixo').pan, 0.5);
});

test('saída pelo mixer: todos os marcados vão juntos, num passo só, mesmo com o clicado já nela', () => {
  fresh();
  st().setOutputChannel('track-click', 5, true);
  for (const id of ['track-click', 'track-bateria', 'track-contrabaixo']) st().pickMixerChannel(id, 'toggle', ORDER);
  history().clear();
  st().setOutputChannelLinked('track-click', 5, true, 'mixer');
  for (const id of ['track-bateria', 'track-contrabaixo']) {
    assert.equal(track(id).outputChannel, 5, id);
    assert.equal(track(id).outputStereo, true, id);
  }
  assert.equal(history().pastStates.length, 1, 'um passo no Desfazer');
  history().undo();
  assert.equal(track('track-bateria').outputChannel, 0, 'o Desfazer volta os outros');
  assert.equal(track('track-click').outputChannel, 5);
  // a regra de cada um continua: par que não começa em ímpar não entra
  st().setOutputChannelLinked('track-click', 4, true, 'mixer');
  assert.equal(track('track-bateria').outputChannel, 0);
  // o timecode nunca vai junto com o grupo
  st().pickMixerChannel(TIMECODE_TRACK_ID, 'toggle', [TIMECODE_TRACK_ID, ...ORDER]);
  st().setOutputChannelLinked('track-click', 7, false, 'mixer');
  assert.notEqual(track(TIMECODE_TRACK_ID).outputChannel, 7);
});

test('tecla liga/desliga do Master: desliga guardando a saída e religa nela, com Desfazer', () => {
  fresh();
  st().setMasterOutput(3, true);
  history().clear();
  st().toggleMasterPower();
  assert.equal(st().masterOutputOff, true);
  assert.equal(st().masterOutputChannel, 3, 'a saída escolhida fica guardada');
  assert.equal(st().masterOutputStereo, true);
  st().toggleMasterPower();
  assert.equal(st().masterOutputOff, false, 'religa');
  assert.equal(st().masterOutputChannel, 3, 'na mesma saída de antes');
  history().undo();
  assert.equal(st().masterOutputOff, true, 'Desfazer volta para desligado');
  history().undo();
  assert.equal(st().masterOutputOff, false);
});

test('religar o Master nunca falha: se a saída de antes ficou com o timecode, vai para a primeira livre', () => {
  fresh();
  st().setMasterOutput(3, true);
  st().toggleMasterPower();
  // arquivo antigo ou mexido à mão: o timecode ficou na 3 com o Master desligado
  useStore.setState({ tracks: st().tracks.map((t) => (t.id === TIMECODE_TRACK_ID ? { ...t, outputChannel: 3 } : t)) });
  st().toggleMasterPower();
  assert.equal(st().masterOutputOff, false, 'o Master liga');
  assert.deepEqual([st().masterOutputChannel, st().masterOutputStereo], [1, true], 'no primeiro par livre');
});

test('motor: Master calado apaga os medidores e religar refaz a ligação (masterRouteKey)', () => {
  const engine = read('../src/lib/audioEngine.ts');
  assert.match(engine, /const key = silenced \? 'off' : `\$\{target\.channel\}\|\$\{target\.stereo\}`;/);
  assert.match(engine, /if \(s\.masterOutputOff !== prev\.masterOutputOff \|\| s\.tracks !== prev\.tracks\) this\.routeMaster\(\);/);
  assert.match(engine, /const masterDark = this\.masterRouteKey === 'off';/);
  assert.match(engine, /for \(const k of \['master', 'master:L', 'master:R', 'master-rms:L', 'master-rms:R'\]\) levels\.set\(k, 0\);/);
  assert.match(engine, /const masterPre = store\.masterAntiClip \|\| masterDark \? 0 : this\.getMasterPrePeak\(\);/, 'sem clip falso desligado');
});

test('tela: tecla liga/desliga âmbar, medidores e display apagados nos 4 visuais', () => {
  const mixer = read('../src/components/MixerPanel.tsx');
  assert.equal((mixer.match(/<MasterPowerKey className=/g) ?? []).length, 4, 'a tecla nos 4 visuais');
  assert.match(mixer, /className=\{`console-key vs-master-power [^`]*\$\{on \? 'is-lit-amber' : ''\}`\}/, 'acesa em âmbar ligada');
  assert.match(mixer, /onClick=\{\(e\) => \{ e\.stopPropagation\(\); togglePower\(\); \}\}/);
  assert.equal((mixer.match(/off=\{masterDark\}/g) ?? []).length, 4, 'medidor do master apagado nos 4 visuais');
  assert.equal((mixer.match(/\$\{masterDark \? 'vs-master-off' : ''\}/g) ?? []).length, 4, 'display apagado nos 4 visuais');
  assert.match(mixer, /<span>MASTER<\/span><span>DESLIGADO<\/span>/, 'Analógica');
  assert.match(mixer, /value=\{dark \? 'DESLIGADO' : faderDbText\(masterVolume\)\}/, 'Grafite');
  // Analógica: a célula SAÍDA do topo virou a lista de saída, igual aos canais
  assert.match(mixer, /<MasterOutputMenu \/>/);
  assert.doesNotMatch(mixer, />\s*SAÍDA\s*</);
  const menu = read('../src/components/OutputMenu.tsx');
  assert.match(menu, /export const MASTER_OFF_TEXT = 'MASTER DESLIGADO';/);
  assert.match(menu, /const route = silenced \? MASTER_OFF_TEXT :/, 'Oficina e Estúdio mostram MASTER DESLIGADO');
  assert.match(menu, /\{children\?\.\(route, silenced\)\}/);
  const css = read('../src/index.css');
  assert.match(css, /:root \.console-strip\.vs-master-off :is\(\.console-lcdname, \.of-name-text, \.es-name, \.gf-screen\)/);
  // na parte comum do arquivo (antes das skins), para valer nos 4 visuais
  assert.ok(css.indexOf('.console-strip.vs-master-off') < css.indexOf('/* ================= Skin Grafite'));
});

test('tela: canais do mixer marcáveis sem apagar a timeline; fundo vazio tira a seleção', () => {
  const mixer = read('../src/components/MixerPanel.tsx');
  assert.equal((mixer.match(/data-mixer-track=\{track\.id\}\s+data-selectable="mixer"/g) ?? []).length, 4, 'os 4 visuais');
  assert.match(mixer, /const isPicked = useStore\(\(s\) => s\.mixerSelectedIds\.includes\(trackId\)\);/);
  assert.match(mixer, /className="console-bed [^"]*" data-selectable="mixer" onClick=\{onBedClick\}/);
  assert.match(mixer, /if \(target\.closest\('\[data-mixer-track\], button, input, \[role="button"\]'\)\) return;\s*clearMixerSelection\(\);/);
  assert.match(mixer, /const setVolume = \(id: string, v: number\) => setVolumeLinked\(id, v, false, 'mixer'\);/);
  for (const a of ['setPanLinked(id, v, absolute, \'mixer\')', 'toggleMuteLinked(id, \'mixer\')', 'toggleSoloLinked(id, \'mixer\')', 'toggleAntiClipLinked(id, \'mixer\')']) {
    assert.ok(mixer.includes(a), a);
  }
  assert.match(mixer, /scope="mixer" \/>/, 'menu do botão direito com a seleção do mixer');
  assert.match(read('../src/components/OutputMenu.tsx'), /setOutputChannel\(track\.id, opt\.value, opt\.stereo, 'mixer'\)/);
  // o arrasto do fader segue o valor que ficou (o grupo pode parar antes)
  assert.match(mixer, /const got = applied\?\.\(\);\s*if \(got !== undefined && Math\.abs\(got - wanted\) > 0\.002\) acc = got;/);
  assert.equal((mixer.match(/applied=\{volumeNow\}/g) ?? []).length, 4);
  // o App só apaga a seleção da timeline fora de [data-selectable]
  assert.match(read('../src/App.tsx'), /el\.closest\('\[data-selectable\], button/);
});
