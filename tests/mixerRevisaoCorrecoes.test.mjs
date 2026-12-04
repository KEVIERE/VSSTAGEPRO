// Mixer, correções da revisão: o clique que sobra de arrastar o pan ou o fader não mexe na
// seleção do mixer; a lista de saída (no portal) não troca a seleção; os atalhos de faixa e o
// Editar > Controle de volume seguem o último clique (timeline ou mixer); a saída no Master ou
// Desligado tira o MASTER por canal; o plano B do Master não cai no fone de um músico; o LUFS do
// Master calado fica em silêncio; a pílula de saída da Oficina volta a ter a cor do canal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import vm from 'node:vm';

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

const { useStore, trackCommandTarget, partializeHistory } = await import(SRC + 'store.ts');
const { manifestJson } = await import(SRC + 'lib/projectSaver.ts');
const { TIMECODE_TRACK_ID, NO_OUTPUT } = await import(SRC + 'lib/timecode.ts');
const { trackAlsoMaster } = await import(SRC + 'lib/routeDisplay.ts');
const { isDragClick, swallowDragClick } = await import(SRC + 'lib/dragClick.ts');

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const st = () => useStore.getState();
const history = () => useStore.temporal.getState();
const tr = (id) => st().tracks.find((t) => t.id === id);
const ORDER = ['track-guia', 'track-click', 'track-maestro', 'track-bateria', 'track-contrabaixo', 'track-percussoes'];

function fresh() {
  st().newProject();
  st().setOutputChannelCount(16);
  history().clear();
}

// ------------------------------------------------------------------ clique que sobra do arrasto

test('arrasto: o click que sobra no mesmo ponto vale uma vez só e logo depois de soltar', () => {
  swallowDragClick({ clientX: 120, clientY: 300 }, 1000);
  assert.equal(isDragClick({ clientX: 200, clientY: 300 }, 1001), false, 'clique em outro ponto conta normal');
  assert.equal(isDragClick({ clientX: 120, clientY: 300 }, 1002), true, 'o que sobrou do arrasto');
  assert.equal(isDragClick({ clientX: 120, clientY: 300 }, 1003), false, 'uma vez só');
  // mais tarde, no mesmo ponto: clique novo
  swallowDragClick({ clientX: 50, clientY: 60 }, 2000);
  assert.equal(isDragClick({ clientX: 50, clientY: 60 }, 2600), false, 'passou o tempo do click do soltar');
  assert.equal(isDragClick({ clientX: 50, clientY: 60 }, 2601), false);
  // meio pixel de diferença (tela Retina) ainda é o mesmo ponto
  swallowDragClick({ clientX: 10.5, clientY: 20 }, 3000);
  assert.equal(isDragClick({ clientX: 11, clientY: 20 }, 3010), true);
  // sem arrasto: nada é ignorado
  assert.equal(isDragClick({ clientX: 0, clientY: 0 }, 4000), false);
});

test('arrasto: pan e fader avisam ao soltar; o clique no canal e no fundo do mixer confere', () => {
  const mixer = read('../src/components/MixerPanel.tsx');
  const pan = mixer.slice(mixer.indexOf('function panKnobProps'), mixer.indexOf('/** Estúdio: os nomes das linhas'));
  assert.match(pan, /if \(ev\.clientX !== startX\) moved = true;/);
  assert.match(pan, /if \(moved && ev\) swallowDragClick\(ev\);/, 'pan: soltou depois de mexer');
  assert.match(pan, /window\.addEventListener\('mouseup', onUp\);/, 'o mouseup leva o ponto em que soltou');
  const fader = mixer.slice(mixer.indexOf('export function Fader('), mixer.indexOf('const db = volumeToDb(value);'));
  assert.match(fader, /if \(dy\) moved = true;/);
  assert.match(fader, /if \(moved\) swallowDragClick\(ev\);/, 'fader: mesmo cuidado');
  // canal: o click que sobrou não troca a seleção
  const pick = mixer.slice(mixer.indexOf('const onPick = (e: React.MouseEvent) => {'));
  assert.match(pick, /^[^}]*if \(isDragClick\(e\)\) return;\s*pickMixerChannel\(/);
  // fundo: o click que caiu no canal vizinho não apaga a seleção (antes de limpar)
  const bed = mixer.slice(mixer.indexOf('const onBedClick = '));
  assert.match(bed, /if \(isDragClick\(e\)\) return;[\s\S]{0,200}clearMixerSelection\(\);/);
});

// ------------------------------------------------------------------ lista de saída no portal

test('lista de saída: clique em volta das teclas não chega ao canal (portal)', () => {
  const menu = read('../src/components/OutputMenu.tsx');
  const portal = menu.slice(menu.indexOf('{open && place && createPortal('));
  const root = portal.slice(0, portal.indexOf('>\n'));
  assert.match(root, /ref=\{listRef\}/);
  assert.match(root, /onClick=\{\(e\) => e\.stopPropagation\(\)\}/, 'a raiz da lista para o clique');
  // e o canal só aceita clique de dentro dele no DOM
  const mixer = read('../src/components/MixerPanel.tsx');
  assert.match(mixer, /const onPick = \(e: React\.MouseEvent\) => \{\s*\/\/[^\n]*\n\s*if \(!e\.currentTarget\.contains\(e\.target as Node\)\) return;/);
});

// ------------------------------------------------------------------ atalhos de faixa

/** Os comandos de faixa do appCommands.ts, rodando de verdade contra o store. */
function trackCommands() {
  const src = read('../src/lib/shortcuts/appCommands.ts');
  const lines = src.split('\n').filter((l) => /^\s*on\('track\./.test(l));
  assert.equal(lines.length, 3, 'mudo, solo e duplicar');
  const handlers = {};
  const sandbox = { on: (id, fn) => { handlers[id] = fn; }, st, trackCommandTarget };
  vm.createContext(sandbox);
  vm.runInContext(lines.join('\n'), sandbox);
  return handlers;
}

test('atalhos de faixa: depois de clicar no mixer, valem para os canais marcados lá', () => {
  fresh();
  const cmd = trackCommands();
  // a Guia marcada na timeline; Bateria, Baixo e Percussões marcados no mixer
  st().pickTrack('track-guia', 'single', ORDER);
  st().pickMixerChannel('track-bateria', 'single', ORDER);
  st().pickMixerChannel('track-contrabaixo', 'toggle', ORDER);
  st().pickMixerChannel('track-percussoes', 'toggle', ORDER);
  assert.equal(st().lastPickScope, 'mixer');
  assert.deepEqual(trackCommandTarget(st()), { id: 'track-percussoes', scope: 'mixer' });
  cmd['track.mute']();
  for (const id of ['track-bateria', 'track-contrabaixo', 'track-percussoes']) assert.equal(tr(id).mute, true, id);
  assert.equal(tr('track-guia').mute, false, 'a Guia marcada na timeline não cala no meio do show');
  cmd['track.solo']();
  for (const id of ['track-bateria', 'track-contrabaixo', 'track-percussoes']) assert.equal(tr(id).solo, true, id);
  assert.equal(tr('track-guia').solo, false);
  // a seleção da timeline continua a dela
  assert.deepEqual(st().selectedTrackIds, ['track-guia']);
});

test('atalhos de faixa: clicar na timeline volta para a seleção de lá', () => {
  fresh();
  const cmd = trackCommands();
  st().pickMixerChannel('track-bateria', 'single', ORDER);
  st().pickMixerChannel('track-contrabaixo', 'toggle', ORDER);
  st().pickTrack('track-click', 'single', ORDER);
  assert.equal(st().lastPickScope, 'timeline');
  cmd['track.mute']();
  assert.equal(tr('track-click').mute, true);
  assert.equal(tr('track-bateria').mute, false, 'os marcados no mixer ficam');
  assert.equal(tr('track-contrabaixo').mute, false);
  // clicar de novo no canal que já estava marcado sozinho no mixer (a seleção não muda) também
  // conta como clique no mixer
  st().pickMixerChannel('track-contrabaixo', 'single', ORDER);
  st().pickTrack('track-click', 'single', ORDER);
  assert.equal(st().lastPickScope, 'timeline');
  const before = st().mixerSelectedIds;
  st().pickMixerChannel('track-contrabaixo', 'single', ORDER);
  assert.equal(st().mixerSelectedIds, before, 'a mesma seleção (o mixer não redesenha)');
  assert.equal(st().lastPickScope, 'mixer');
  // escolher uma faixa pelo programa (nova trilha, duplicar) também é a timeline; tirar a seleção não muda nada
  st().selectTrack(null);
  assert.equal(st().lastPickScope, 'mixer');
  st().selectTrack('track-guia');
  assert.equal(st().lastPickScope, 'timeline');
});

test('atalhos de faixa: último clique no mixer sem nada marcado lá não faz nada', () => {
  fresh();
  const cmd = trackCommands();
  st().pickTrack('track-guia', 'single', ORDER);
  st().pickMixerChannel('track-bateria', 'single', ORDER);
  st().clearMixerSelection();
  assert.equal(trackCommandTarget(st()), null);
  assert.equal(cmd['track.mute'](), false, 'o atalho fica livre');
  assert.equal(cmd['track.duplicate'](), false);
  assert.equal(tr('track-guia').mute, false, 'nem a Guia marcada na timeline');
  assert.equal(tr('track-bateria').mute, false);
});

test('atalhos de faixa: o último clique é só da tela (fora do Desfazer e do arquivo)', () => {
  fresh();
  st().pickMixerChannel('track-bateria', 'single', ORDER);
  assert.equal(history().pastStates.length, 0, 'clicar não vira passo no Desfazer');
  assert.equal('lastPickScope' in partializeHistory(st()), false);
  assert.doesNotMatch(manifestJson(st(), 'Teste', []), /lastPickScope/);
  st().newProject();
  assert.equal(st().lastPickScope, 'timeline', 'projeto novo começa pela timeline');
});

test('Editar > Controle de volume abre no canal clicado no mixer, não na faixa da timeline', () => {
  const dlg = read('../src/components/VolumeControlDialog.tsx');
  assert.match(dlg, /return firstUnit\(st\.tracks, st\.clips, request\.trackId, trackCommandTarget\(st\)\?\.id \?\? null\);/);
  assert.doesNotMatch(dlg, /st\.selectedTrackId/);
  fresh();
  st().pickTrack('track-guia', 'single', ORDER);
  st().pickMixerChannel('track-contrabaixo', 'single', ORDER);
  assert.equal(trackCommandTarget(st()).id, 'track-contrabaixo');
});

// ------------------------------------------------------------------ MASTER por canal e saída

test('saída no Master ou Desligado tira o MASTER por canal; entre saídas próprias ele fica', () => {
  fresh();
  st().setOutputChannel('track-guia', 5, false);
  st().setAlsoMasterLinked('track-guia', true);
  st().setOutputChannel('track-guia', 7, false);
  assert.equal(tr('track-guia').alsoMaster, true, 'de uma saída própria para outra: fica');
  st().setOutputChannel('track-guia', 0, false);
  assert.equal('alsoMaster' in tr('track-guia'), false, 'no Master: sai');
  // o caso da revisão: depois do Master, a saída 7 só para o fone, sem ir ao PA
  st().setOutputChannel('track-guia', 7, false);
  assert.equal(trackAlsoMaster(tr('track-guia')), false, 'não volta sozinho');
  st().setAlsoMasterLinked('track-guia', true);
  st().setOutputChannel('track-guia', NO_OUTPUT, false);
  assert.equal('alsoMaster' in tr('track-guia'), false, 'Desligado: sai');
  st().setOutputChannel('track-guia', 9, true);
  assert.equal(trackAlsoMaster(tr('track-guia')), false);
  // Desfazer devolve como estava
  history().undo();
  history().undo();
  assert.equal(tr('track-guia').outputChannel, 7);
  assert.equal(tr('track-guia').alsoMaster, true);
});

test('saída em grupo pelo mixer: todos os marcados que vão ao Master perdem o MASTER', () => {
  fresh();
  st().setOutputChannel('track-bateria', 5, false);
  st().setOutputChannel('track-contrabaixo', 7, true);
  for (const id of ['track-bateria', 'track-contrabaixo']) st().pickMixerChannel(id, 'toggle', ORDER);
  st().setAlsoMasterLinked('track-bateria', true, 'mixer');
  assert.equal(tr('track-contrabaixo').alsoMaster, true);
  history().clear();
  st().setOutputChannelLinked('track-bateria', 0, false, 'mixer');
  for (const id of ['track-bateria', 'track-contrabaixo']) {
    assert.equal(tr(id).outputChannel, 0, id);
    assert.equal(trackAlsoMaster(tr(id)), false, id);
  }
  assert.equal(history().pastStates.length, 1, 'um passo só');
});

test('LR mágico guarda o MASTER por canal (não passa pela troca de saída)', () => {
  fresh();
  st().setOutputChannel('track-bateria', 5, false);
  st().setAlsoMasterLinked('track-bateria', true);
  st().toggleMagicRouting();
  assert.equal(tr('track-bateria').alsoMaster, true);
  st().toggleMagicRouting();
  assert.equal(tr('track-bateria').alsoMaster, true);
  assert.equal(tr('track-bateria').outputChannel, 5);
});

// ------------------------------------------------------------------ plano B do Master

/** Master desligado e a saída guardada tomada pelo timecode (arquivo velho ou mexido à mão). */
function masterStuckOn(tcOut) {
  st().toggleMasterPower();
  assert.equal(st().masterOutputOff, true);
  useStore.setState({ tracks: st().tracks.map((t) => (t.id === TIMECODE_TRACK_ID ? { ...t, outputChannel: tcOut } : t)) });
}

test('religar o Master: a primeira saída livre de verdade, nunca a do fone de um músico', () => {
  fresh();
  // o par 3/4 é o fone (canal estéreo nele); o timecode ficou na 1
  st().setOutputChannel('track-bateria', 3, true);
  masterStuckOn(1);
  st().toggleMasterPower();
  assert.equal(st().masterOutputOff, false, 'liga');
  assert.deepEqual([st().masterOutputChannel, st().masterOutputStereo], [5, true], 'pula o 3/4 "em uso"');
});

test('religar o Master: sem nenhuma livre de verdade, a primeira que o timecode deixa', () => {
  fresh();
  st().setOutputChannelCount(4);
  st().setOutputChannel('track-bateria', 3, true);
  masterStuckOn(1);
  st().toggleMasterPower();
  assert.equal(st().masterOutputOff, false, 'o Master nunca fica sem voltar');
  assert.deepEqual([st().masterOutputChannel, st().masterOutputStereo], [3, true]);
  const store = read('../src/store.ts');
  assert.match(store, /const free = options\.find\(\(o\) => !o\.disabled && !o\.hint\) \?\? options\.find\(\(o\) => !o\.disabled\);/);
});

// ------------------------------------------------------------------ LUFS e Oficina

test('LUFS do Master calado: "--" na hora no visor da Analógica', () => {
  const vu = read('../src/components/VuMeter.tsx');
  assert.match(vu, /import \{ useMasterSilenced \} from '@\/components\/OutputMenu';/);
  const readout = vu.slice(vu.indexOf('function LoudnessReadout'));
  assert.match(readout, /const dark = useMasterSilenced\(\);/);
  assert.match(readout, /const lu = dark \? LOUDNESS_SILENT : measured;/);
  assert.match(vu, /const LOUDNESS_SILENT = \{ momentary: -Infinity, shortTerm: -Infinity \};/);
  // o motor também para de medir (getMasterLoudness), no teste do motor
  assert.match(read('../src/lib/audioEngine.ts'), /if \(this\.masterRouteKey === 'off'\) \{\s*this\.loudness\.clear\(\);/);
});

test('Oficina: a pílula de saída volta a ter a cor do canal; só os estados trocam a cor', () => {
  const css = read('../src/index.css');
  const section = css.slice(css.indexOf('/* ================= Mixer: nome do canal em display âmbar'));
  const sel = ":root[data-skin='oficina'] .console-strip .of-top > button.vs-route";
  const rule = (suffix) => {
    const at = section.indexOf(`${sel}${suffix} {`);
    assert.ok(at > 0, `regra ${suffix || 'normal'}`);
    return section.slice(at, section.indexOf('}', at));
  };
  const base = rule('');
  assert.match(base, /--of-pill: color-mix\(in srgb, var\(--ch\) 70%, #3a3d40\);/, 'a mesma cor da pílula de antes');
  assert.match(base, /color: #f4f5f6;/);
  assert.match(base, /background-color: var\(--of-pill\);/);
  assert.match(base, /background-image: none;/, 'sem o reflexo do vidro escuro');
  assert.match(base, /text-shadow: none;/);
  // estados: a pílula escurece e o texto pega a cor do estado
  assert.match(rule(':is(.is-off, .is-bad, .is-pending, .is-tc)'), /--of-pill: color-mix\(in srgb, var\(--ch\) 30%, #1b1c1f\);/);
  assert.match(rule('.is-off'), /color: rgba\(244, 245, 246, 0\.45\);/);
  assert.match(rule('.is-bad'), /color: rgb\(var\(--lg-lcd-red\)\);/);
  assert.match(rule('.is-pending'), /color: rgb\(var\(--lg-lcd-amber\)\);/);
  assert.match(rule('.is-tc'), /color: rgb\(var\(--lg-lcd-green\)\);/);
  // passar o mouse escurece a partir da cor dela (antes clareava e tingia)
  assert.match(rule(':hover'), /background-color: color-mix\(in srgb, var\(--of-pill\) 72%, #000000\);/);
  // peso: a regra da pílula vence a do vidro escuro (mesmo fim de arquivo) e o hover antigo da Oficina
  const weight = (s) => {
    const ids = (s.match(/\[[^\]]+\]|\.[\w-]+|:(?!is\()[\w-]+/g) ?? []).length;
    const tags = (s.replace(/\[[^\]]+\]|\.[\w-]+|:[\w-]+(\([^)]*\))?/g, ' ').match(/\b[a-z]+\b/g) ?? []).length;
    return ids * 100 + tags;
  };
  assert.ok(weight(sel) > weight(':root .console-strip button.vs-route'), 'mais forte que o display dos outros visuais');
  assert.ok(weight(`${sel}:hover`) > weight(":root[data-skin='oficina'] .of-top > button:hover"), 'mais forte que o hover antigo');
  assert.ok(weight(`${sel}.is-bad`) > weight(':root .console-strip button.vs-route.is-bad'));
});

test('Analógica: IGUALAR ligado fica lado a lado na linha de 18 px, sem subir no ANTI-CLIP (dono, 04/12)', () => {
  const mixer = readFileSync(new URL('../src/components/MixerPanel.tsx', import.meta.url), 'utf8');
  assert.match(mixer, /<div className="flex gap-1 h-\[18px\] items-center justify-center">\s*<LevelMatchButton row \/>/);
  const row = mixer.slice(mixer.indexOf('if (on && row) {'), mixer.indexOf('// Ligado: "IGUALAR" vira o botão'));
  assert.match(row, /<div className="flex items-center justify-center gap-1">/, 'lado a lado');
  assert.match(row, /w-\[18px\] h-\[16px\]/, 'tecla do LED na altura das teclas');
  // o volume desejado fica sempre clicável, mesmo medindo (antes virava "0/28" e não dava para escolher)
  assert.match(row, /onClick=\{\(\) => \{ setDraft\(String\(target\)\); setEditing\(true\); \}\}/);
  assert.doesNotMatch(row, /progress \? \(\s*<span className="console-readout/, 'o andamento não toma o lugar do volume');
  assert.match(row, /vs-level-progress[\s\S]{0,200}progress\.done\) \/ Math\.max\(1, progress\.total\)/, 'andamento num fio no pé do mostrador');
  assert.doesNotMatch(row, /flex-col/, 'nada empilhado');
  assert.equal((mixer.match(/<LevelMatchButton row \/>/g) || []).length, 1, 'só no master da Analógica');
});

test('timeline: a coluna das faixas não fica presa rolada por código no modo de rolagem pelo CSS (dono, 04/12)', () => {
  const tl = readFileSync(new URL('../src/components/TimelinePanel.tsx', import.meta.url), 'utf8');
  assert.match(tl, /ref=\{trackHeadersRef\}[\s\S]{0,600}onScroll=\{FOLLOW_SCROLL_CSS \? \(e\) => \{ if \(e\.currentTarget\.scrollTop !== 0\) e\.currentTarget\.scrollTop = 0; \} : undefined\}/);
});

test('fadeIn não mexe no transform: a janela da contagem não abre fora do lugar e pula (dono, 04/12)', () => {
  const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
  const kf = css.slice(css.indexOf('@keyframes fadeIn {'), css.indexOf('}', css.indexOf('to {', css.indexOf('@keyframes fadeIn {'))) + 1);
  assert.doesNotMatch(kf, /transform/);
  assert.match(kf, /from \{ opacity: 0; translate: 0 -4px; \}/);
  const dlg = readFileSync(new URL('../src/components/CountInDialog.tsx', import.meta.url), 'utf8');
  assert.match(dlg, /animate-\[fadeIn_120ms_ease-out\]/);
  assert.match(dlg, /transform: `translateX\(-50%\) scale\(\$\{fit\.scale\}\)`/);
});

test('Maestro IA sem tecla M própria; só aparece se o projeto ficou com as falas mudas (dono, 04/12)', () => {
  const tl = readFileSync(new URL('../src/components/TimelinePanel.tsx', import.meta.url), 'utf8');
  assert.match(tl, /\{iaTrack\?\.mute && \(\s*<button/);
  assert.doesNotMatch(tl, /Deixar as falas do Maestro IA mudas/);
});
