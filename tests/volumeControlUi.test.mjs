// Janela do Controle de volume (src/components/VolumeControlDialog.tsx), lida do código: título
// com o nome da trilha, tecla âmbar que nunca diz IGUALAR, teclado (Esc fecha, Desfazer passa),
// bloqueios, alvo vazio, cores das skins, entradas pelo menu e pelo botão direito, e a janela
// abrindo na trilha clicada (uma filha abre nela, no modo "só esta", com a pasta na lista).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { collectFolderIds, folderOf } from '../src/lib/trackLevelCore.ts';
import { routableTrackIds } from '../src/lib/userGroups.ts';
import { isTimecodeTrackId } from '../src/lib/timecode.ts';
import {
  NOTHING_TO_RESTORE_LINE, applyBlock, levelMatchOffBlock, lockReason, restoreBlock,
} from '../src/lib/volumeControlGates.ts';
import {
  APPLYING_LINE, CHOOSE_TARGET_LINE, FORCE_KEY, LEVEL_MATCH_STOP_LINE, LOCKED_LINE, STOP_TO_APPLY_LINE, UNFORCE_KEY,
  alreadyLine, missingLine, trackNoun,
} from '../src/lib/trackLevelText.ts';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const src = read('src/components/VolumeControlDialog.tsx');

function extractFunction(code, name) {
  const start = code.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `achei ${name}`);
  const end = code.indexOf('\n}\n', start);
  return code.slice(start, end + 2);
}

function load(names, extra = {}) {
  const sandbox = { Math, Map, Set, ...extra };
  vm.createContext(sandbox);
  const code = names.map((n) => stripTypeScriptTypes(extractFunction(src, n))).join('\n');
  vm.runInContext(`${code}\n${names.map((n) => `this.${n} = ${n};`).join('\n')}`, sandbox);
  return sandbox;
}

const ui = load(['isTextField', 'firstUnit', 'unitOptions'], { folderOf, collectFolderIds, routableTrackIds, isTimecodeTrackId });

const T = (id, name, extra = {}) => ({ id, name, volume: 0.8, pan: 0, mute: false, solo: false, parentId: null, children: [], ...extra });
const tracks = [
  T('track-timecode', 'TIMECODE (LTC)'),
  T('track-guia', 'Guia'),
  T('track-click', 'Click'),
  T('track-violoes', 'Violões', { children: ['violao-1', 'violao-2'] }),
  T('violao-1', 'Violão 1', { parentId: 'track-violoes' }),
  T('violao-2', 'Violão 2', { parentId: 'track-violoes' }),
  T('track-sanfonas', 'Sanfonas'),
];
const clips = [
  { id: 'c1', trackId: 'violao-1', songId: 's1' },
  { id: 'c2', trackId: 'track-click', songId: 's1' },
  { id: 'c3', trackId: 'track-timecode', songId: 's1' },
];

test('abre na trilha clicada: filha abre nela ("só esta"); sem trilha, a pasta da selecionada ou a primeira com áudio; nunca o timecode', () => {
  assert.equal(ui.firstUnit(tracks, clips, 'violao-2', null), 'violao-2', 'filha abre direto nela, não na pasta');
  assert.equal(ui.firstUnit(tracks, clips, 'violao-1', 'track-click'), 'violao-1', 'a clicada vale mais que a selecionada');
  assert.equal(ui.firstUnit(tracks, clips, 'track-violoes', null), 'track-violoes', 'a pasta clicada abre na pasta');
  assert.equal(ui.firstUnit(tracks, clips, 'track-sanfonas', null), 'track-sanfonas');
  assert.equal(ui.firstUnit(tracks, clips, undefined, 'violao-1'), 'track-violoes', 'menu: pasta da trilha selecionada');
  assert.equal(ui.firstUnit(tracks, clips, 'track-timecode', 'track-timecode'), 'track-click', 'timecode não: a primeira com áudio');
  assert.equal(ui.firstUnit(tracks, clips, null, null), 'track-click', 'a primeira com áudio na ordem da tela');
  assert.equal(ui.firstUnit(tracks, [], null, null), 'track-guia', 'sem áudio nenhum: a primeira trilha');
});

test('filha de multigrupo (Percussão: pandeirola, zabumba, bongô, congas): abre na zabumba e a lista ainda oferece a pasta', () => {
  const perc = [
    T('track-timecode', 'TIMECODE (LTC)'),
    T('track-click', 'Click'),
    T('track-perc', 'Percussão', { children: ['pandeirola', 'zabumba', 'bongo', 'congas'] }),
    T('pandeirola', 'Pandeirola', { parentId: 'track-perc' }),
    T('zabumba', 'Zabumba', { parentId: 'track-perc' }),
    T('bongo', 'Bongô', { parentId: 'track-perc' }),
    T('congas', 'Congas', { parentId: 'track-perc', children: ['conga-alta'] }),
    T('conga-alta', 'Conga alta', { parentId: 'congas' }),
  ];
  const pclips = [
    { id: 'p1', trackId: 'zabumba', songId: 's1' },
    { id: 'p2', trackId: 'conga-alta', songId: 's1' },
    { id: 'p3', trackId: 'track-click', songId: 's1' },
  ];
  // botão direito na Zabumba: a janela abre nela, não na Percussão
  const unit = ui.firstUnit(perc, pclips, 'zabumba', null);
  assert.equal(unit, 'zabumba');
  // a lista sai da pasta da trilha aberta: a Percussão inteira continua na lista, logo acima da Zabumba
  const ids = Array.from(ui.unitOptions(perc, pclips, folderOf(perc, unit)), (o) => o.id);
  const at = ids.indexOf('track-perc');
  assert.ok(at >= 0, 'a pasta continua na lista');
  assert.deepEqual(ids.slice(at, at + 6), ['track-perc', 'pandeirola', 'zabumba', 'bongo', 'congas', 'conga-alta']);
  const zab = ui.unitOptions(perc, pclips, 'track-perc').find((o) => o.id === 'zabumba');
  assert.equal(zab.label, 'Percussão: só Zabumba', 'a opção da filha diz "só"');
  // neta (Conga alta, dentro de Congas): abre nela e aparece na lista da Percussão
  assert.equal(ui.firstUnit(perc, pclips, 'conga-alta', null), 'conga-alta');
  assert.ok(ids.includes('conga-alta'));
  // pelo menu Editar (sem trilha clicada), a selecionada ainda abre na pasta dela
  assert.equal(ui.firstUnit(perc, pclips, undefined, 'zabumba'), 'track-perc');
});

test('modo "só esta": sugestão, análise, Aplicar com o limitador e Voltar ao original usam a trilha aberta', () => {
  // a janela nasce na clicada (pelo menu Editar, na do último clique, timeline ou mixer) e a lista vem da pasta dela
  assert.match(src, /return firstUnit\(st\.tracks, st\.clips, request\.trackId, trackCommandTarget\(st\)\?\.id \?\? null\);/);
  assert.match(src, /const folderId = unitTrack \? folderOf\(tracks, unitTrack\.id\) : null;/);
  assert.match(src, /unitOptions\(tracks, clips, folderId\)/);
  // a rota e o pan são da pasta; a medida, a sugestão, a análise e o limitador, da filha
  assert.match(src, /routeFormat\(\{ tracks, magicRoutingActive, masterOutputChannel, masterOutputStereo \}, folderId, unitId\)/);
  assert.match(src, /unitContext\(tracks, unitId, lrMasterActive\)/);
  assert.match(src, /unitReference\(tracks, unitId, /);
  assert.match(src, /void analyzeUnit\(unitId\)/);
  assert.match(src, /applyVolumeTarget\(\{\s*unitId,/);
  assert.match(src, /const isFolder = unitId === folder\.id;/);
  assert.match(src, /clearVolumeMatch\(ids, isFolder \? null : \[unitId\]\)/, 'Voltar ao original tira só o da filha');
  assert.match(src, /const child = isFolder \? null : \{ name: unitName, folder: folder\.name \};/, 'a coluna Pico diz que é a saída da pasta');
  assert.match(src, /<UnitBody\s+key=\{unitId\}/, 'trocar entre filha e pasta refaz a janela');
  // o botão direito conta as músicas da trilha clicada (a que a janela abre), não as da pasta
  const ctxMenu = read('src/components/TrackContextMenu.tsx');
  assert.match(ctxMenu, /const levelSongCount = useStore\(\(s\) => \{[\s\S]{0,120}const ids = collectFolderIds\(s\.tracks, track\.id\);/);
  assert.ok(!/folderOf\(s\.tracks, track\.id\)/.test(ctxMenu), 'nada sobe para a pasta no botão direito');
});

test('lista de trilhas: ordem da tela, sem o timecode, "(sem áudio)" e as filhas logo abaixo da pasta escolhida', () => {
  // Array.from: a lista nasce no vm; os itens viram arrays deste contexto para o deepEqual
  const opts = Array.from(ui.unitOptions(tracks, clips, 'track-violoes'), (o) => [o.id, o.label]);
  const ids = opts.map(([id]) => id);
  assert.ok(!ids.includes('track-timecode'));
  const at = ids.indexOf('track-violoes');
  assert.deepEqual(opts.slice(at, at + 3), [
    ['track-violoes', 'Violões'],
    ['violao-1', 'Violões: só Violão 1'],
    ['violao-2', 'Violões: só Violão 2 (sem áudio)'],
  ]);
  assert.ok(opts.some(([id, label]) => id === 'track-sanfonas' && label === 'Sanfonas (sem áudio)'));
  const other = ui.unitOptions(tracks, clips, 'track-click').map((o) => o.id);
  assert.ok(!other.includes('violao-1'), 'filhas só da pasta escolhida');
});

test('teclado: ouvinte de captura; Esc fecha; Desfazer e Refazer passam fora de campo de texto; Enter no alvo só confirma', () => {
  assert.match(src, /window\.addEventListener\('keydown', onKey, true\)/);
  assert.match(src, /window\.removeEventListener\('keydown', onKey, true\)/);
  assert.match(src, /e\.key === 'Escape'[\s\S]{0,120}closeVolumeControl\(\)/);
  assert.match(src, /matchCommands\(e, getBindings\(\), platform\)/);
  assert.match(src, /ids\.includes\('edit\.undo'\) \|\| ids\.includes\('edit\.redo'\)\) return;/);
  assert.match(src, /e\.key === 'Enter' && e\.target === targetInputRef\.current[\s\S]{0,80}confirmTargetRef\.current\?\.\(\)/);
  assert.match(src, /e\.stopPropagation\(\);\n    \};/, 'o resto não chega aos atalhos do programa');
  assert.match(src, /tabIndex=\{-1\}/, 'foco inicial na caixa');
  const el = (tagName, extra = {}) => ({ tagName, isContentEditable: false, ...extra });
  assert.equal(ui.isTextField(el('INPUT', { type: 'text' })), true);
  assert.equal(ui.isTextField(el('TEXTAREA')), true);
  assert.equal(ui.isTextField(el('DIV', { isContentEditable: true })), true);
  assert.equal(ui.isTextField(el('INPUT', { type: 'checkbox' })), false, 'caixa de marcar não é campo de texto');
  assert.equal(ui.isTextField(el('SELECT')), false);
  assert.equal(ui.isTextField(el('BUTTON')), false);
  assert.equal(ui.isTextField(null), false);
});

test('textos com o nome da trilha; a tecla âmbar aplica e nunca diz IGUALAR', () => {
  assert.match(src, /\{titleText\(noun\)\}/, 'título "Controle de volume · Violões"');
  assert.match(src, /rowLabel\(noun, v\.song\.name\)/, 'linhas "Violões da música X"');
  // SUGESTÃO: a maioria, a mix da música, a referência do instrumento; embaixo, o antes e depois
  assert.match(src, /majorityLine\(noun,/);
  assert.match(src, /mixLine\(noun,/);
  assert.match(src, /referenceLine\(noun,/);
  assert.match(src, /spreadSummaryLine\(\s*noun,/);
  assert.ok(!/loudestLine|quietestLine|middleLine/.test(src), 'a sugestão antiga (mais alta, mais baixa, meio) saiu');
  assert.match(src, /\{targetLegend\(noun\)\}/, 'rodapé "ALVO DOS VIOLÕES"');
  const applyButton = src.match(/onClick=\{apply\}\s*>\s*\{([^}]+)\}/);
  assert.ok(applyButton, 'tecla Aplicar');
  assert.equal(applyButton[1].trim(), 'applyKey(noun)');
  assert.match(src, /is-lit-amber/, 'tecla âmbar acesa');
  // nenhuma tecla da janela diz IGUALAR por escrito: o aviso do conselheiro tem a dele (DESLIGAR O
  // IGUALAR) e a linha da música mostra IGUALAR MESMO ASSIM pela constante, nunca o Aplicar
  const labels = [...src.matchAll(/>\s*([^<>{}\n]*IGUALAR[^<>{}\n]*)\s*</g)].map((m) => m[1]);
  assert.deepEqual(labels, []);
  assert.equal(src.match(/\{forced \? UNFORCE_KEY : FORCE_KEY\}/g)?.length, 1, 'a tecla da linha, uma vez');
  assert.deepEqual([FORCE_KEY, UNFORCE_KEY], ['IGUALAR MESMO ASSIM', 'VOLTAR AO TETO']);
  assert.ok(!/todas as trilhas'|igualar todas/i.test(src.replace(/^\s*\/\/.*$/gm, '')), 'nenhuma tecla de igualar todas as trilhas');
});

test('travas: Aplicar, Voltar ao original e DESLIGAR O IGUALAR esperam a música parar; medir de novo não trava o Voltar', () => {
  const noun = trackNoun('track-violoes', 'Violões');
  const ok = { lock: null, pending: 0, parsed: { value: -18 }, moving: 3, noun, mode: 'lufs' };
  assert.equal(applyBlock(ok), null);
  const playing = lockReason({ timelineLocked: false, isPlaying: true });
  const locked = lockReason({ timelineLocked: true, isPlaying: true });
  assert.equal(playing, STOP_TO_APPLY_LINE);
  assert.equal(locked, LOCKED_LINE, 'timeline travada vem primeiro');
  assert.equal(applyBlock({ ...ok, lock: playing }), STOP_TO_APPLY_LINE);
  assert.equal(applyBlock({ ...ok, pending: 2 }), missingLine(2), 'música por medir');
  assert.equal(applyBlock({ ...ok, parsed: null }), CHOOSE_TARGET_LINE, 'alvo vazio');
  assert.equal(applyBlock({ ...ok, parsed: { error: 'empty', min: -70, max: -6 } }), CHOOSE_TARGET_LINE);
  assert.equal(applyBlock({ ...ok, parsed: { error: 'range', min: -70, max: -6 } }), 'O alvo vai de -70,0 a -6,0 LUFS.', 'fora da faixa diz a faixa');
  assert.equal(applyBlock({ ...ok, moving: 0 }), alreadyLine(noun));
  // Voltar ao original: só a trava e ter o que tirar (medida chegando não importa)
  assert.equal(restoreBlock({ lock: null, count: 2 }), null);
  assert.equal(restoreBlock({ lock: playing, count: 2 }), STOP_TO_APPLY_LINE);
  assert.equal(restoreBlock({ lock: null, count: 0 }), NOTHING_TO_RESTORE_LINE);
  // DESLIGAR O IGUALAR muda o nível das músicas na hora
  assert.equal(levelMatchOffBlock({ timelineLocked: false, isPlaying: true }), LEVEL_MATCH_STOP_LINE);
  assert.equal(levelMatchOffBlock({ timelineLocked: true, isPlaying: false }), LOCKED_LINE);
  assert.equal(levelMatchOffBlock({ timelineLocked: false, isPlaying: false }), null);
  // com o Aplicar rodando, tudo espera ele terminar (ou o Cancelar)
  assert.equal(lockReason({ timelineLocked: false, isPlaying: false, applying: true }), APPLYING_LINE);
  assert.equal(lockReason({ timelineLocked: true, isPlaying: true, applying: true }), APPLYING_LINE, 'o Aplicar vem primeiro');
  assert.equal(lockReason({ timelineLocked: false, isPlaying: false, applying: false }), null);
  assert.equal(levelMatchOffBlock({ timelineLocked: false, isPlaying: false, applying: true }), APPLYING_LINE);
  assert.equal(applyBlock({ ...ok, lock: lockReason({ timelineLocked: false, isPlaying: false, applying: true }) }), APPLYING_LINE);
});

test('a janela usa as travas e as ações certas: a sugestão só preenche o alvo; Analisar de novo não apaga medida', () => {
  assert.match(src, /mode: 'lufs' as LevelMode, text: ''/, 'alvo começa vazio (ou com o último aplicado)');
  assert.match(src, /onClick=\{\(\) => takeTarget\(sugTarget\)\}/);
  assert.match(src, /const takeTarget = \(v: number\) => \{\n    setTargetText\(fmt1\(v\)\);/, 'usar só preenche o campo');
  assert.ok(!/takeTarget[^\n]*apply\(\)/.test(src), 'usar nunca aplica');
  assert.match(src, /useStore\(\(s\) => s\.transport\.isPlaying\)/, 'assinatura estreita no Play');
  assert.match(src, /const lock = lockReason\(\{ timelineLocked, isPlaying, applying: busy \}\);/);
  // o Aplicar só espera música marcada sem nenhuma medida guardada; sem marcada, diz para marcar
  assert.match(src, /applyBlock\(\{\s*lock, checked: checkable\.length > 0 \? checkedCount : undefined, pending: rc\.blocking, parsed, moving: moving\.length, noun, mode,\s*\}\)/);
  assert.match(src, /restoreBlock\(\{ lock, count: restoreViews\.length \}\)/);
  assert.match(src, /canUndoHere\(\{ lock, mark: undoMark, pastTop, clips \}\)/);
  assert.match(src, /levelMatchOffBlock\(\{ timelineLocked, isPlaying, applying: busy \}\)/);
  assert.match(src, /disabled=\{blocked !== null\}/, 'a tecla DESLIGAR O IGUALAR apaga com a música tocando');
  assert.match(src, /a\.kind === 'level-match-off' && levelOffBlock === null/, 'e não age mesmo se clicada');
  // o Aplicar passa pelo núcleo do limitador: as músicas que mudam, cada uma com a sua escolha do teto
  assert.match(src, /applyVolumeTarget\(\{\s*unitId,\s*target: \{ value, mode, format: route\.format, at: Date\.now\(\), forced: \[\.\.\.forcedNow\] \},\s*songs: list,\s*capDb: LIMIT_CAP_DB,\s*signal: ctrl\.signal,/);
  // só a tecla âmbar fecha a janela quando dá certo (o IGUALAR MESMO ASSIM da linha deixa aberta)
  assert.match(src, /runApply\(moving\.map\(\(songId\) => \(\{ songId, force: forced\.has\(songId\) \}\)\), target, forced, true\)/);
  assert.ok(!/applyVolumeMatch\(/.test(src), 'a janela não grava o ganho por fora do núcleo');
  assert.match(src, /onClick=\{\(\) => abortRef\.current\?\.abort\(\)\}/, 'Cancelar para o Aplicar');
  assert.match(src, /abortRef\.current\?\.abort\(\); onBusy\(false\);/, 'fechar a janela no meio para o Aplicar');
  assert.match(src, /if \(!busyRef\.current\) closeVolumeControl\(\);/, 'Esc não fecha no meio do Aplicar');
  assert.match(src, /clearVolumeMatch\(ids, isFolder \? null : \[unitId\]\)/, 'pasta: tudo; filha: só o dela');
  assert.match(src, /void analyzeUnit\(unitId, \{ force: true \}\)/);
  assert.ok(!/setTrackLoudness|forgetTrackLevels/.test(src), 'a janela nunca apaga medida');
  assert.match(src, /shortcutLabel\('edit\.undo'\)/, 'o atalho de Desfazer na linha de aviso');
});

test('visual de mesa: moldura, cores das skins, sem hex, sem travessão', () => {
  assert.match(src, /fixed inset-0 z-\[250\] flex items-center justify-center bg-black\/60 animate-\[fadeIn_150ms_ease-out\]/);
  assert.match(src, /console-face w-\[64rem\] max-w-\[calc\(100vw-2rem\)\] h-\[38rem\] max-h-\[calc\(100vh-2rem\)\] flex flex-col rounded-lg border border-black shadow-2xl font-stage text-white/);
  // marca, música, original, agora ou vai ficar, pico, limitador, ganho e a tecla da linha
  assert.match(src, /grid-cols-\[1\.25rem_minmax\(0,1fr\)_6rem_4\.25rem_4\.5rem_4rem_4\.25rem_4rem\]/);
  assert.match(src, /className="bg-neutral-900 text-white"/, 'opções legíveis no Windows');
  assert.match(src, /console-meter-segments is-horizontal/);
  assert.match(src, /led-bar/);
  assert.match(src, /border-logic-lcd-red/);
  assert.match(src, /border-logic-lcd-amber/);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src), 'nenhuma cor fixa em hex');
  assert.ok(!src.includes('—'), 'sem travessão');
  assert.ok(!/text-(green|emerald|lime)-/.test(src), 'verde só da skin (status)');
});

test('entradas: botão direito na trilha, menu Editar e a janela montada no App', () => {
  const menu = read('src/components/MenuBar.tsx');
  assert.match(menu, /label: 'Controle de volume das trilhas\.\.\.'/);
  assert.match(menu, /openVolumeControl\(\{\}\)/);
  const ctxMenu = read('src/components/TrackContextMenu.tsx');
  assert.match(ctxMenu, /<span>Controle de volume\.\.\.<\/span>/);
  assert.match(ctxMenu, /openVolumeControl\(\{ trackId: id \}\)/);
  assert.match(ctxMenu, /\{!isTc && \(\s*<button[\s\S]{0,200}openVolumeControl/, 'escondido só no timecode');
  const app = read('src/App.tsx');
  assert.match(app, /import VolumeControlDialog from '@\/components\/VolumeControlDialog'/);
  assert.match(app, /<VolumeControlDialog \/>/);
  // a análise só roda com a janela aberta e para ao fechar
  assert.match(src, /useEffect\(\(\) => \(\) => cancelTrackAnalysis\(\), \[\]\)/);
  assert.match(src, /void analyzeUnit\(unitId\)/);
});
