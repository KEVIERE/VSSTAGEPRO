// Projeto .RPP (Reaper) saiu da janela Exportar áudio e foi para a janela Salvar Projeto, logo
// abaixo dos formatos do VS Stage (pedido do dono, 05/12). Mesmo funcionamento: o mesmo runExport
// do projeto inteiro, o mesmo andamento (progresso, disco cheio, cancelar, pronto, erro).
// 1. Exportar áudio: nenhum formato .RPP em nenhuma escolha; um aviso diz onde ele foi parar;
// 2. Salvar Projeto: Formatos do VS Stage (pasta, .vss) e, abaixo, Para abrir no Reaper (.RPP);
//    Abrir Projeto continua com o Abrir projeto .RPP, sem o de salvar;
// 3. o que o botão exporta: projeto inteiro, modo projeto-rpp, com o nome digitado na janela;
// 4. o andamento de verdade (createExportRun com um runExport de mentira);
// 5. as telas do andamento com os textos do .RPP.
// Correções da revisão:
// 6. o .RPP continua saindo só com as músicas marcadas (Show inteiro / Músicas marcadas);
// 7. pronto do .RPP: "Voltar aos formatos" (aceso quando o show tem alteração sem salvar), para o
//    "Salvar alterações?" de fechar ou trocar de projeto não terminar numa janela fechada sem salvar;
// 8. "Finder" no Mac, "Explorador de Arquivos" no Windows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { planExport } from '../src/lib/exportPlan.ts';

const srcUrl = (p) => new URL(`../src/${p}`, import.meta.url);
const read = (p) => readFileSync(srcUrl(p), 'utf8');

// ------------------------------------------------------------------ módulos para o node
// As janelas (TSX pelo esbuild do projeto), o ExportRun e o exportRun.ts rodam de verdade.
// Store, salvar/abrir do VS Stage, importação e o motor da exportação viram de mentira.
globalThis.__sr = {
  state: {
    projectName: 'Show de Domingo',
    exportProgress: null,
    songs: [{ id: 'b', name: 'Bondade' }, { id: 'a', name: 'Aleluia' }, { id: 'c', name: 'Cordeiro' }],
    playlistOrder: ['a', 'b', 'c'],
  },
  unsaved: false,
  exportCalls: [],
};
const stubs = {
  '@/store': `
    const api = { getState: () => globalThis.__sr.state, setState: () => {}, subscribe: () => () => {} };
    export const useStore = Object.assign((sel) => sel(api.getState()), api);
    export const hasUnsavedChanges = () => globalThis.__sr.unsaved;
  `,
  '@/lib/projectQuickSave': 'export const loadOpenedProject = () => "";',
  '@/lib/recentProjects': 'export const rememberProject = async () => {};',
  '@/lib/projectBackups': 'export const saveProjectBackup = async () => {};',
  '@/lib/projectSaver': `
    export const canChooseSaveLocation = () => true;
    export const isFolderSaveSupported = () => true;
    export const openProjectFile = async () => null;
    export const openProjectFolder = async () => null;
    export const saveProjectAsFolder = async () => null;
    export const saveProjectAsPackage = async () => ({ target: null, missingCount: 0 });
    export const vssFileName = (n) => n + '.vss';
  `,
  '@/lib/importManager': `
    export const groupReaperProject = async () => null;
    export const importSongGroups = async () => {};
    export const isImportRunning = () => false;
    export const pickedPaths = () => [];
  `,
  '@/components/SongGroupsConfirm': 'export default function SongGroupsConfirm() { return null; }',
  '@/lib/bounceEngine': 'export const runExport = async (...a) => { globalThis.__sr.exportCalls.push(a); return null; };',
  '@/lib/exportTarget': 'export const exportOpensFinder = () => true; export const formatBytes = (n) => n + " B";',
};
const esbuildUrl = pathToFileURL(createRequire(import.meta.url).resolve('esbuild')).href;
register('data:text/javascript,' + encodeURIComponent(`
import { existsSync, readFileSync } from 'node:fs';
import esbuild from ${JSON.stringify(esbuildUrl)};
const SRC = ${JSON.stringify(srcUrl('').href)};
const stubs = ${JSON.stringify(stubs)};
export async function resolve(spec, ctx, next) {
  if (stubs[spec] !== undefined) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  const base = spec.startsWith('@/') ? SRC + spec.slice(2) : null;
  if (base) {
    for (const ext of ['.ts', '.tsx']) {
      if (existsSync(new URL(base + ext))) return { shortCircuit: true, url: base + ext };
    }
  }
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (!url.endsWith('.tsx')) return next(url, ctx);
  const out = esbuild.transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'esm', sourcefile: url });
  return { shortCircuit: true, format: 'module', source: out.code };
}
`));

const exportRun = await import('../src/lib/exportRun.ts');
const { default: ProjectDialogs } = await import('../src/components/ProjectDialogs.tsx');
const { ExportRunPanel } = await import('../src/components/ExportRun.tsx');
const {
  createExportRun, exportFormats, rppSaveJob, rppSaveText, songsInShowOrder, pickedInShowOrder, fileManagerName,
  RPP_SAVE_FAIL_MESSAGE, RPP_SAVE_OPTION, RPP_PICKS, RPP_BACK_LABEL, RPP_UNSAVED_NOTE, EXPORT_FAIL_MESSAGE, IDLE_RUN,
} = exportRun;
const { exportSongs } = await import('../src/lib/exportPlan.ts');

const text = (html) => html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '\n').replace(/&quot;/g, '"').replace(/&#x27;/g, "'");
const order = (html, parts) => {
  const t = text(html);
  const at = parts.map((p) => t.indexOf(p));
  at.forEach((i, k) => assert.ok(i >= 0, `aparece: ${parts[k]}`));
  for (let k = 1; k < at.length; k++) assert.ok(at[k] > at[k - 1], `${parts[k]} vem depois de ${parts[k - 1]}`);
};

// ------------------------------------------------------------------ 1. Exportar áudio

test('Exportar áudio: nenhum formato .RPP, em nenhuma escolha', () => {
  for (const scope of ['musica', 'projeto', null]) {
    for (const multi of [false, true]) {
      const list = exportFormats(scope, multi);
      const modes = list.map((f) => f.mode);
      assert.ok(!modes.includes('projeto-rpp'), `${scope}/${multi}: sem projeto-rpp`);
      assert.ok(!list.some((f) => /rpp|reaper/i.test(`${f.title} ${f.text}`)), `${scope}/${multi}: nenhum texto de .RPP`);
      assert.deepEqual(modes, multi ? ['lr', 'show-continuo', 'multipista'] : ['lr', 'multipista'], 'os outros formatos seguem, na mesma ordem');
    }
  }
  assert.equal(exportFormats('musica', false)[0].text, 'Um único WAV estéreo com o mix final.');
  assert.match(exportFormats('projeto', true)[1].text, /todas as músicas do show/);
  assert.match(exportFormats('musica', true)[1].text, /músicas marcadas/);
});

test('Exportar áudio: a janela usa a lista e avisa onde o .RPP foi parar', () => {
  const bounce = read('components/BounceDialog.tsx');
  assert.doesNotMatch(bounce, /projeto-rpp/);
  assert.doesNotMatch(bounce, /title="Projeto \.RPP"/);
  assert.match(bounce, /exportFormats\(scope, multiSongs\)\.map/);
  assert.match(bounce, /O projeto \.RPP \(Reaper\) fica em Arquivo, Salvar Projeto, abaixo dos formatos do VS Stage\./);
  // o andamento é o mesmo componente da Salvar Projeto
  assert.match(bounce, /<ExportRunPanel run=\{run\} onClose=\{handleClose\} onRetry=\{reset\} \/>/);
  // o motor ainda sabe fazer o .RPP (é ele que a Salvar Projeto chama)
  assert.match(read('lib/bounceEngine.ts'), /if \(req\.mode === 'projeto-rpp'\) return runRppExport\(/);
});

// ------------------------------------------------------------------ 2. Salvar Projeto

test('Salvar Projeto: Formatos do VS Stage e, logo abaixo, Para abrir no Reaper', () => {
  const html = renderToString(createElement(ProjectDialogs, { mode: 'save', onClose: () => {} }));
  order(html, ['Salvar Projeto', 'Nome do projeto', 'Formatos do VS Stage', 'Salvar em pasta', 'Arquivo único .vss',
    'Para abrir no Reaper', 'Show inteiro', 'Músicas marcadas', RPP_SAVE_OPTION.title, RPP_SAVE_OPTION.text, RPP_SAVE_OPTION.note, 'Cancelar']);
  // abre no show inteiro: tecla acesa, sem a lista de marcar
  assert.match(html, /role="radio" aria-checked="true" class="console-key[^"]*is-lit-amber"[^>]*>Show inteiro</);
  assert.match(html, /role="radio" aria-checked="false" class="console-key[^"]*"[^>]*>Músicas marcadas</);
  assert.doesNotMatch(html, /Músicas do projeto \.RPP|Marque ao menos uma música/);
  assert.equal(RPP_SAVE_OPTION.title, 'Projeto .RPP (Reaper)');
  assert.match(RPP_SAVE_OPTION.text, /3 segundos entre elas e uma região de início e fim/);
  assert.match(RPP_SAVE_OPTION.text, /O Maestro vai como faixa de áudio\./);
  // ocupa a linha toda, abaixo dos dois formatos (como o Abrir projeto .RPP da Abrir Projeto)
  const t = text(html);
  assert.equal(t.split(RPP_SAVE_OPTION.title).length - 1, 1, 'um botão só');
  assert.match(html, /col-span-2[^"]*"[^>]*>(?:(?!<button).)*Projeto \.RPP \(Reaper\)/s);
  assert.doesNotMatch(t, /Abrir projeto \.RPP/);
});

test('Abrir Projeto: continua com o Abrir projeto .RPP e sem o de salvar', () => {
  const html = renderToString(createElement(ProjectDialogs, { mode: 'open', onClose: () => {} }));
  const t = text(html);
  order(html, ['Abrir Projeto', 'Abrir pasta', 'Abrir arquivo .vss', 'Abrir projeto .RPP']);
  assert.doesNotMatch(t, /Para abrir no Reaper|Formatos do VS Stage|Projeto \.RPP \(Reaper\)/);
  assert.equal(renderToString(createElement(ProjectDialogs, { mode: null, onClose: () => {} })), '');
});

test('Salvar Projeto: o botão chama o mesmo andamento e respeita o salvar em andamento', () => {
  const src = read('components/ProjectDialogs.tsx');
  assert.match(src, /const job = rppSaveJob\(useStore\.getState\(\), projectName, rppPick === 'musica' \? rppPicked : undefined\);\s*void rppSave\.start\(job\.req, job\.state, RPP_SAVE_FAIL_MESSAGE\);/);
  // salvando no formato do VS Stage, o .RPP espera; nas marcadas, sem nenhuma marcada também
  assert.match(src, /disabled=\{busy \|\| rppNeedsSongs\}\s*onClick=\{saveRpp\}/);
  assert.match(src, /if \(rppNeedsSongs\) return;/);
  // salvando o .RPP: a janela mostra só o andamento e não fecha (X, Esc)
  assert.match(src, /\{rppActive \? \(\s*<div className="p-4">\s*<ExportRunPanel run=\{rppSave\} kind="rpp" onClose=\{closeDialog\} onRetry=\{resetRppSave\} back=\{rppBack\} \/>/);
  assert.match(src, /disabled=\{busy \|\| rppSaving\}/);
  assert.match(src, /if \(e\.key === 'Escape' && !busy && !rppSaving\) closeRef\.current\(\);/);
  assert.match(src, /\{!rppActive && \(\s*<div className="flex items-center justify-end/);
  // abrir de novo começa da escolha (e do show inteiro, sem marcadas)
  assert.match(src, /setRppReading\(false\);\s*resetRppSave\(\);\s*setRppPick\('projeto'\);\s*setRppSongIds\(\[\]\);/);
  // o menu Arquivo e o atalho abrem esta janela (a do VS Stage), e o host mostra 'save'
  assert.match(read('components/MenuBar.tsx'), /\{ label: 'Salvar Projeto\.\.\.', shortcut: sc\('file\.saveAs'\), action: openSave \}/);
  assert.match(read('lib/shortcuts/appCommands.ts'), /on\('file\.saveAs', \(\) => \{ st\(\)\.setSaveDialogOpen\(true\); \}\);/);
  assert.match(read('App.tsx'), /<ProjectDialogs mode=\{saveDialogOpen \? 'save' : openDialogOpen \? 'open' : null\} onClose=\{close\} \/>/);
});

test('menu do Mac: não lista Exportar nem .RPP (nada a mudar lá)', () => {
  const main = readFileSync(new URL('../desktop/main.js', import.meta.url), 'utf8');
  const menu = main.slice(main.indexOf("label: 'VS Stage Pro',"), main.indexOf("{ role: 'help'"));
  assert.ok(menu.length > 100);
  assert.doesNotMatch(menu, /RPP|Reaper|Exportar/i);
});

// ------------------------------------------------------------------ 3. o que o botão exporta

test('o .RPP da Salvar Projeto: projeto inteiro, com o nome digitado, sem mexer no projeto aberto', () => {
  const state = { projectName: 'Antigo', songs: [{ id: 'a', name: 'Um' }], playlist: [], playlistOrder: ['a'] };
  const job = rppSaveJob(state, 'Culto Domingo');
  assert.deepEqual(job.req, { scope: 'projeto', mode: 'projeto-rpp' });
  assert.equal(job.state.projectName, 'Culto Domingo');
  assert.equal(job.state.songs, state.songs, 'o resto do projeto é o mesmo');
  assert.equal(state.projectName, 'Antigo', 'o projeto aberto não muda');
  // a pasta que o motor cria (o mesmo plano de antes)
  const plan = planExport(job.req.scope, job.req.mode, ['Um', 'Dois'], job.state.projectName);
  assert.deepEqual(plan.destination, { kind: 'folder', title: 'Escolha onde salvar o projeto .RPP', zipName: 'Culto Domingo - PROJETO RPP.zip' });
  assert.equal(plan.baseRel, 'Culto Domingo - PROJETO RPP/');
});

// ------------------------------------------------------------------ 4. o andamento

const result = (over = {}) => ({ status: 'done', saved: 9, total: 9, songsSaved: 2, songsTotal: 2, incomplete: [], empty: [], location: 'Mesa', reveal: null, ...over });

test('andamento: progresso, disco cheio, continuar, pronto', async () => {
  const seen = [];
  let hooks;
  let finish;
  let args;
  const ctl = createExportRun((v) => seen.push(v), (req, state, h) => {
    args = [req, state];
    hooks = h;
    return new Promise((r) => { finish = r; });
  });
  assert.deepEqual(ctl.view, IDLE_RUN);
  const job = rppSaveJob({ projectName: 'X' }, 'Show');
  const running = ctl.start(job.req, job.state, RPP_SAVE_FAIL_MESSAGE);
  assert.equal(ctl.view.phase, 'working');
  assert.deepEqual(args, [job.req, job.state], 'o mesmo pedido chega ao motor');
  hooks.onProgress({ fraction: 0.5, label: 'Um', saved: 1, total: 2, location: 'Mesa' });
  assert.equal(ctl.view.progress.fraction, 0.5);
  // disco cheio: pausa até a pessoa responder
  const info = { saved: 1, total: 2, needed: 10, file: 'a.wav', checkFree: async () => 0 };
  const answer = hooks.onDiskFull(info);
  assert.equal(ctl.view.diskFull, info);
  ctl.answerDisk('continue');
  assert.equal(await answer, 'continue');
  assert.equal(ctl.view.diskFull, null);
  // começar de novo enquanto exporta: nada; limpar também não
  await ctl.start(job.req, job.state);
  ctl.reset();
  assert.equal(ctl.view.phase, 'working');
  finish(result());
  await running;
  assert.equal(ctl.view.phase, 'done');
  assert.equal(ctl.view.result.saved, 9);
  assert.ok(seen.length >= 5, 'a tela recebe cada passo');
  ctl.reset();
  assert.deepEqual(ctl.view, IDLE_RUN);
});

test('andamento: cancelar avisa o motor; Encerrar no disco cheio responde stop', async () => {
  let hooks;
  let finish;
  const ctl = createExportRun(() => {}, (_r, _s, h) => { hooks = h; return new Promise((r) => { finish = r; }); });
  const running = ctl.start({ scope: 'projeto', mode: 'projeto-rpp' }, {});
  assert.equal(hooks.cancelled(), false);
  const answer = hooks.onDiskFull({ saved: 0, total: 1, needed: 1, file: 'f', checkFree: async () => null });
  ctl.answerDisk('stop');
  assert.equal(await answer, 'stop');
  ctl.cancel();
  assert.equal(ctl.view.cancelling, true);
  assert.equal(hooks.cancelled(), true);
  finish(result({ status: 'cancelled', saved: 0 }));
  await running;
  assert.equal(ctl.view.result.status, 'cancelled');
  // a próxima começa sem o cancelar da anterior
  const again = ctl.start({ scope: 'projeto', mode: 'projeto-rpp' }, {});
  assert.equal(hooks.cancelled(), false);
  assert.equal(ctl.view.cancelling, false);
  finish(result());
  await again;
});

test('andamento: fechar a escolha da pasta volta para a escolha; erro mostra o motivo', async () => {
  const ctl = createExportRun(() => {}, async () => null);
  await ctl.start({ scope: 'projeto', mode: 'projeto-rpp' }, {});
  assert.deepEqual(ctl.view, IDLE_RUN);

  const origError = console.error;
  console.error = () => {};
  try {
    const bad = createExportRun(() => {}, async () => { throw new Error('O projeto não tem músicas para exportar.'); });
    await bad.start({ scope: 'projeto', mode: 'projeto-rpp' }, {}, RPP_SAVE_FAIL_MESSAGE);
    assert.equal(bad.view.phase, 'error');
    assert.equal(bad.view.error, 'O projeto não tem músicas para exportar.');
    const blank = createExportRun(() => {}, async () => { throw new Error(''); });
    await blank.start({ scope: 'projeto', mode: 'projeto-rpp' }, {}, RPP_SAVE_FAIL_MESSAGE);
    assert.equal(blank.view.error, RPP_SAVE_FAIL_MESSAGE);
    await blank.start({ scope: 'projeto', mode: 'lr' }, {});
    assert.equal(blank.view.error, EXPORT_FAIL_MESSAGE, 'na Exportar áudio, o texto de sempre');
    blank.reset();
    assert.equal(blank.view.phase, 'idle', 'Tentar de novo volta para a escolha');
  } finally {
    console.error = origError;
  }
});

// ------------------------------------------------------------------ 5. telas do andamento

const panel = (view, kind) => text(renderToString(createElement(ExportRunPanel, {
  run: { ...IDLE_RUN, ...view, start: async () => {}, cancel: () => {}, answerDisk: () => {}, reset: () => {} },
  kind, onClose: () => {}, onRetry: () => {},
})));

test('telas: textos do .RPP na Salvar Projeto e os de sempre na Exportar áudio', () => {
  // o nome do gerenciador de arquivos é o deste computador (Finder no Mac, Explorador no Windows)
  const fm = fileManagerName();
  assert.equal(panel({}, 'rpp').trim(), '', 'parado: nada');
  assert.ok(panel({ phase: 'working' }, 'rpp').includes(`Escolha no ${fm} onde salvar...`));
  const working = panel({ phase: 'working', progress: { fraction: 0.4, label: 'Um', saved: 2, total: 5, location: 'Mesa' } }, 'rpp');
  assert.match(working, /Salvando o projeto \.RPP\.\.\./);
  assert.match(working, /40%/);
  assert.match(working, /Cancelar/);
  const disk = panel({ phase: 'working', diskFull: { saved: 1, total: 3, needed: 5, file: 'b.wav', checkFree: async () => 0 } }, 'rpp');
  assert.match(disk, /O disco ficou sem espaço/);
  assert.match(disk, /O salvamento do \.RPP está pausado\./);
  assert.match(disk, /Encerrar[\s\S]*Continuar/);
  const done = panel({ phase: 'done', result: result({ reveal: async () => {} }) }, 'rpp');
  assert.match(done, /Projeto \.RPP salvo/);
  assert.match(done, /9 arquivos de 2 músicas salvos em Mesa\./);
  assert.match(done, new RegExp(`Mostrar no ${fm}[\\s\\S]*Fechar`));
  assert.match(panel({ phase: 'done', result: result({ status: 'stopped', saved: 3 }) }, 'rpp'), /Salvamento do \.RPP encerrado/);
  const err = panel({ phase: 'error', error: 'Sem espaço.' }, 'rpp');
  assert.match(err, /Sem espaço\.[\s\S]*Tentar de novo[\s\S]*Fechar/);
  // Exportar áudio: igual a antes
  assert.match(panel({ phase: 'done', result: result() }, 'export'), /Exportação concluída/);
  assert.match(panel({ phase: 'working', progress: { fraction: 0, label: 'x', saved: 0, total: 1, location: 'y' } }), /Exportando\.\.\./);
});

// ------------------------------------------------------------------ 6. só as músicas marcadas

test('.RPP das músicas marcadas: o mesmo pedido que a Exportar áudio mandava', () => {
  const state = {
    projectName: 'Antigo',
    songs: [{ id: 'a', name: 'Aleluia' }, { id: 'b', name: 'Bondade' }, { id: 'c', name: 'Cordeiro' }],
    playlist: [],
    playlistOrder: ['a', 'b', 'c'],
  };
  // uma música: pasta com o nome dela
  const one = rppSaveJob(state, 'Culto', ['b']);
  assert.deepEqual(one.req, { scope: 'musica', songIds: ['b'], mode: 'projeto-rpp' });
  assert.deepEqual(exportSongs(one.req, one.state).map((s) => s.name), ['Bondade']);
  assert.equal(planExport(one.req.scope, one.req.mode, ['Bondade'], one.state.projectName).baseRel, 'Bondade - PROJETO RPP/');
  // várias: pasta "<nome> - MÚSICAS SELECIONADAS", na ordem recebida
  const ids = ['c', 'a'];
  const many = rppSaveJob(state, 'Culto', ids);
  assert.deepEqual(many.req, { scope: 'musica', songIds: ['c', 'a'], mode: 'projeto-rpp' });
  assert.notEqual(many.req.songIds, ids, 'cópia: marcar outra depois não muda o pedido em andamento');
  assert.deepEqual(exportSongs(many.req, many.state).map((s) => s.name), ['Cordeiro', 'Aleluia']);
  assert.equal(planExport(many.req.scope, many.req.mode, ['Cordeiro', 'Aleluia'], 'Culto').baseRel, 'Culto - MÚSICAS SELECIONADAS - PROJETO RPP/');
  // sem marcadas (ou lista vazia): o show inteiro
  assert.deepEqual(rppSaveJob(state, 'Culto', []).req, { scope: 'projeto', mode: 'projeto-rpp' });
  assert.deepEqual(rppSaveJob(state, 'Culto').req, { scope: 'projeto', mode: 'projeto-rpp' });
});

test('.RPP das músicas marcadas: ordem do show, teclas e textos', () => {
  const songs = [{ id: 'b', name: 'B' }, { id: 'x', name: 'Fora da ordem' }, { id: 'a', name: 'A' }];
  const ordered = songsInShowOrder(songs, ['a', 'b']);
  assert.deepEqual(ordered.map((s) => s.id), ['a', 'b', 'x']);
  assert.deepEqual(songs.map((s) => s.id), ['b', 'x', 'a'], 'não mexe na lista do projeto');
  // marcadas fora de ordem saem na ordem do show; ids que saíram do projeto somem
  assert.deepEqual(pickedInShowOrder(ordered, ['x', 'sumiu', 'a']), ['a', 'x']);
  assert.deepEqual(RPP_PICKS.map((p) => [p.pick, p.label]), [['projeto', 'Show inteiro'], ['musica', 'Músicas marcadas']]);
  assert.equal(rppSaveText('projeto', 0), RPP_SAVE_OPTION.text);
  assert.match(rppSaveText('musica', 1), /música marcada[\s\S]*uma região de início e fim\. O Maestro vai como faixa de áudio\./);
  assert.match(rppSaveText('musica', 3), /as músicas marcadas uma atrás da outra, na ordem do show, com 3 segundos entre elas/);
  // a Exportar áudio usa os mesmos ajudantes (a mesma ordem nas duas janelas)
  const bounce = read('components/BounceDialog.tsx');
  assert.match(bounce, /songsInShowOrder\(songs, playlistOrder\)/);
  assert.match(bounce, /pickedInShowOrder\(orderedSongs, songIds\)/);
});

test('Salvar Projeto: a escolha do .RPP liga a lista de marcar e o pedido', () => {
  const src = read('components/ProjectDialogs.tsx');
  // as duas teclas (âmbar acesa na escolhida) vêm antes do botão
  assert.match(src, /RPP_PICKS\.map\(\(\{ pick, label \}\) => \(/);
  assert.match(src, /console-key h-7 px-3 text-\[11px\] disabled:opacity-50 \$\{rppPick === pick \? 'is-lit-amber' : ''\}/);
  assert.match(src, /onClick=\{\(\) => setRppPick\(pick\)\}/);
  // Músicas marcadas: a lista, o contador, Marcar todas e o aviso sem nenhuma marcada
  assert.match(src, /\{rppPick === 'musica' && \(\s*<RppSongPicker songs=\{orderedSongs\} picked=\{rppPicked\} disabled=\{busy\} onChange=\{setRppSongIds\} \/>/);
  assert.match(src, /const rppPicked = pickedInShowOrder\(orderedSongs, rppSongIds\);/);
  assert.match(src, /const rppNeedsSongs = rppPick === 'musica' && rppPicked\.length === 0;/);
  assert.match(src, /\{rppPicked\.length === orderedSongs\.length \? 'Desmarcar todas' : 'Marcar todas'\}/);
  assert.match(src, /Marque ao menos uma música acima\./);
  assert.match(src, /\{rppSaveText\(rppPick, rppPicked\.length\)\}/);
  // as músicas só são acompanhadas com a Salvar Projeto aberta
  assert.match(src, /useStore\(\(s\) => \(mode === 'save' \? s\.songs : NO_SONGS\)\)/);
  assert.match(src, /useStore\(\(s\) => \(mode === 'save' \? s\.playlistOrder : NO_ORDER\)\)/);
});

// ------------------------------------------------------------------ 7. pronto do .RPP

test('pronto do .RPP: Voltar aos formatos; aceso e com aviso quando o show tem alteração sem salvar', () => {
  const back = (over = {}) => ({ label: RPP_BACK_LABEL, onClick: () => {}, primary: false, ...over });
  const render = (b) => renderToString(createElement(ExportRunPanel, {
    run: { ...IDLE_RUN, phase: 'done', result: result(), start: async () => {}, cancel: () => {}, answerDisk: () => {}, reset: () => {} },
    kind: 'rpp', onClose: () => {}, onRetry: () => {}, back: b,
  }));
  // salvo no VS Stage: Fechar aceso, Voltar aos formatos apagado, sem aviso
  const calm = render(back());
  assert.match(calm, /class="logic-btn"[^>]*>Voltar aos formatos<\/button><button class="logic-btn-accent"[^>]*>Fechar</);
  assert.ok(!calm.includes(RPP_UNSAVED_NOTE));
  // alteração sem salvar: aviso âmbar e Voltar aos formatos aceso
  const warn = render(back({ primary: true, note: RPP_UNSAVED_NOTE }));
  assert.match(warn, /console-led is-on-amber/);
  assert.ok(text(warn).includes(RPP_UNSAVED_NOTE));
  assert.match(warn, /class="logic-btn-accent"[^>]*>Voltar aos formatos<\/button><button class="logic-btn"[^>]*>Fechar</);
  assert.match(RPP_UNSAVED_NOTE, /volte aos formatos e salve em pasta ou em arquivo \.vss/);
  // Exportar áudio: sem o botão
  assert.doesNotMatch(panel({ phase: 'done', result: result() }, 'export'), /Voltar aos formatos/);
  // a Salvar Projeto liga: Voltar = reset (os formatos voltam, com o nome e a escolha); aceso só com alteração pendente
  const src = read('components/ProjectDialogs.tsx');
  assert.match(src, /const vsUnsaved = rppSave\.phase === 'done' && hasUnsavedChanges\(useStore\.getState\(\)\);/);
  assert.match(src, /const rppBack = \{ label: RPP_BACK_LABEL, onClick: resetRppSave, primary: vsUnsaved, note: vsUnsaved \? RPP_UNSAVED_NOTE : undefined \};/);
  // o .RPP não marca o projeto como salvo (o saveAndWait só segue com o projeto do VS Stage salvo)
  assert.doesNotMatch(src.slice(src.indexOf('const saveRpp'), src.indexOf('const rppBack')), /markProjectSaved/);
});

// ------------------------------------------------------------------ 8. Finder ou Explorador

test('Finder no Mac (Apple Silicon, Intel, Catalina) e Explorador de Arquivos no Windows', () => {
  const mac = 'MacIntel Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Electron/33.2.0 Safari/537.36';
  const catalina = 'MacIntel Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Electron/32.1.0 Safari/537.36';
  const win = 'Win32 Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Electron/33.2.0 Safari/537.36';
  assert.equal(fileManagerName(mac), 'Finder');
  assert.equal(fileManagerName(catalina), 'Finder');
  assert.equal(fileManagerName(win), 'Explorador de Arquivos');
  assert.equal(fileManagerName('Win32 '), 'Explorador de Arquivos');
  assert.equal(fileManagerName('Darwin x86_64'), 'Finder', 'o "win" de Darwin não conta');
  assert.equal(fileManagerName(''), 'Finder');
  // nenhum "Finder" fixo nas telas da exportação nem na Exportar áudio
  for (const file of ['components/ExportRun.tsx', 'components/BounceDialog.tsx']) {
    const src = read(file).split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l)).join('\n');
    assert.doesNotMatch(src, /(?<!exportOpens)Finder/, `${file}: sem Finder fixo`);
  }
  assert.match(read('components/ExportRun.tsx'), /`Escolha no \$\{fileManagerName\(\)\} onde salvar\.\.\.`/);
  assert.match(read('components/ExportRun.tsx'), /Mostrar no \{fileManagerName\(\)\}/);
});
