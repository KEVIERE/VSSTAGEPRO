const { app, BrowserWindow, ipcMain, protocol, net, shell, session, Menu, dialog, powerSaveBlocker } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { resolveStatic } = require('./staticFiles');
const { LocalServer } = require('./localServer');
const { networkCheck, defaultGateway } = require('./networkCheck');
const exportFiles = require('./exportFiles');
const projectFiles = require('./projectFiles');
const selfUpdate = require('./selfUpdate');
const { initAntiTamper, getHardwareIdAsync } = require('./antiTamper');
const licenseCache = require('./licenseCache');
const { deviceInfo } = require('./deviceInfo');
const { GoogleAuthFlow } = require('./googleAuth');
const { createLyricsWavFiles } = require('./lyricsWavFiles');

// Módulos de IA, voz e letra: carregam na primeira vez que a tela pede, não antes da abertura
// aparecer (antes eram lidos e compilados todos antes da splash). Cada um recebe a preparação
// dele (ouvinte de progresso, música tocando) uma vez só, na primeira carga.
const STEMS = './stemSeparatorLocal';
const DRUMS = './drumPieces';
const VOICE = './maestroVoice';
const CLONE = './maestroClone';
const QWEN = './maestroQwen';
const DOWNLOAD = './maestroVoiceDownload';
const PACKS = './maestroPacks';
const LYRICS = './lyricsReader';
const STRUCTURE = './structureReader';
// a tela avisa quando a música toca; quem carregar depois já nasce sabendo
let showPlaying = false;
const lazyPrepared = new Set();
function lazyModule(request, prepare) {
  return () => {
    const mod = require(request);
    if (!lazyPrepared.has(request)) {
      lazyPrepared.add(request);
      prepare?.(mod);
    }
    return mod;
  };
}
/** O módulo, se ele já foi carregado (por aqui ou por outro módulo). Nunca carrega. */
function ifLoaded(request) {
  const cached = require.cache[require.resolve(request)];
  return cached && cached.loaded ? cached.exports : null;
}
const voiceDownload = lazyModule(DOWNLOAD, (m) => { if (showPlaying) m.setPaused(true); });
const qwen = lazyModule(QWEN, (m) => {
  // o maestroQwen abre o download da voz junto: ele também precisa saber da música tocando
  voiceDownload();
  m.setCountPackListener((p) => {
    if (win && !win.isDestroyed()) win.webContents.send('maestroCountPack:progress', { voice: p.voice, state: p.state, done: p.done, total: p.total });
  });
  if (showPlaying) m.setPlaying(true);
});
const maestroVoiceModule = lazyModule(VOICE);
// o maestroVoice abre o maestroQwen: este passa antes pela preparação dele
const voice = () => { qwen(); return maestroVoiceModule(); };
const clone = lazyModule(CLONE);
const packs = lazyModule(PACKS, (m) => {
  m.setProgressListener((p) => {
    if (win && !win.isDestroyed()) win.webContents.send('maestroPack:progress', p);
  });
  if (showPlaying) m.setPaused(true);
});
const lyricsReader = lazyModule(LYRICS, (m) => { if (showPlaying) m.setPlaying(true); });
const structureReader = lazyModule(STRUCTURE);
const stems = lazyModule(STEMS);
const advancedModel = lazyModule('./advancedModel');
const problemLog = require('./problemLog');
const SPEED = './aiSpeed';
const aiSpeed = lazyModule(SPEED);
const drums = lazyModule(DRUMS);

/** Número da placa pronto antes de abrir a conferência guardada (a chave dela sai dele). */
function hardwareIdReady() {
  return Promise.race([
    getHardwareIdAsync().catch(() => null),
    new Promise((resolve) => { setTimeout(resolve, 2500).unref?.(); }),
  ]);
}

const SCHEME = 'vsstage';
// mesmo nome no preload.js
const TOTAL_MEMORY_ARG = '--vs-total-memory=';
const hasSingleInstance = app.requestSingleInstanceLock();
const webRoot = app.isPackaged ? path.join(process.resourcesPath, 'web') : path.join(__dirname, '..', 'dist');

// Memória compartilhada (SharedArrayBuffer) entre a tela e a thread de áudio: o áudio das faixas
// chega aos reprodutores sem fila de mensagens (ver src/lib/sharedClipStore.ts). Precisa vir antes
// do app ficar pronto.
app.commandLine?.appendSwitch('enable-features', 'SharedArrayBuffer');

// Origem fixa para o app guardar preferências e sessão entre aberturas.
protocol.registerSchemesAsPrivileged([
  // codeCache guarda o código já compilado pelo V8 dos arquivos servidos por este esquema: nas
  // aberturas seguintes o programa não compila o JS inteiro de novo.
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
]);

let win = null;
let server = null;
let splash = null;

// Projeto aberto no Finder (duplo clique no .vss): fica guardado até a janela escutar o canal.
const PROJECT_EXT = /\.(vss|vsc)$/i;
let pendingProjectPath = null;
let webReady = false;
let lastQueuedPath = null;
let queueCheckTimer = null;
// Projetos que a tela pode ler pelo protocolo (o caminho vem da janela, não da página).
const openedProjects = new Set();
// Menu principal desabilitado durante a troca de projeto.
let menuLocked = false;
let menuTemplate = null;

function lockMenu() {
  if (menuLocked) return;
  menuLocked = true;
  Menu.setApplicationMenu(null);
}

function unlockMenu() {
  if (!menuLocked) return;
  menuLocked = false;
  if (menuTemplate && win && !win.isDestroyed()) Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate));
}

/** A tela anotou a troca e já escuta de novo "project:open-file" (vem depois do project:taken). */
ipcMain.on('project:listenerReady', (event) => {
  if (!fromDirector(event)) return;
  if (queueCheckTimer) { clearTimeout(queueCheckTimer); queueCheckTimer = null; }
  deliverPendingProject();
});

// A tela respondeu (abriu, cancelou ou falhou): o menu volta e o mesmo arquivo pode ser pedido de novo.
ipcMain.on('project:taken', (event) => {
  if (!fromDirector(event)) return;
  if (queueCheckTimer) { clearTimeout(queueCheckTimer); queueCheckTimer = null; }
  pendingProjectPath = null;
  lastQueuedPath = null;
  unlockMenu();
});

// Projeto com alteração não salva: a tela avisa, e fechar a janela ou sair do app pergunta antes.
let projectUnsaved = false;
let projectLabel = '';
let closeConfirmed = false;
let closeAsking = false;

ipcMain.on('project:unsaved', (event, state) => {
  if (!fromDirector(event)) return;
  projectUnsaved = Boolean(state && state.unsaved);
  projectLabel = state && typeof state.name === 'string' ? state.name.slice(0, 120) : '';
  // bolinha no botão vermelho de fechar, como nos apps do Mac
  if (process.platform === 'darwin' && win && !win.isDestroyed()) win.setDocumentEdited(projectUnsaved);
});

function needsSaveQuestion() {
  return projectUnsaved && !closeConfirmed && win && !win.isDestroyed();
}

// "Salvar": a tela salva (ou abre "Salvar Projeto..." se o projeto nunca foi salvo) e responde se deu certo.
function saveFromWindow() {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) { resolve(false); return; }
    const wc = win.webContents;
    const done = (ok) => {
      ipcMain.removeListener('project:savedBeforeClose', onSaved);
      wc.removeListener('render-process-gone', onGone);
      resolve(ok);
    };
    const onSaved = (event, ok) => { if (event.sender === wc) done(Boolean(ok)); };
    const onGone = () => done(false);
    ipcMain.on('project:savedBeforeClose', onSaved);
    wc.on('render-process-gone', onGone);
    wc.send('project:saveBeforeClose');
  });
}

// "Salvar" de um músico pela rede local: a tela grava o projeto e responde como ficou
// ('saved', 'later', 'no_file' ou 'error'). Cada pedido tem número próprio: vários músicos
// podem apertar ao mesmo tempo.
let projectSaveSeq = 0;
const PROJECT_SAVE_TIMEOUT_MS = 120_000;
function askProjectSave() {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) { resolve('error'); return; }
    const wc = win.webContents;
    const id = ++projectSaveSeq;
    let timer = null;
    const done = (status) => {
      clearTimeout(timer);
      ipcMain.removeListener('local:projectSaved', onSaved);
      wc.removeListener('render-process-gone', onGone);
      resolve(typeof status === 'string' ? status : 'error');
    };
    const onSaved = (event, replyId, status) => { if (event.sender === wc && replyId === id) done(status); };
    const onGone = () => done('error');
    timer = setTimeout(() => done('error'), PROJECT_SAVE_TIMEOUT_MS);
    ipcMain.on('local:projectSaved', onSaved);
    wc.on('render-process-gone', onGone);
    wc.send('local:saveProject', id);
  });
}

async function askBeforeClosing(quit) {
  if (closeAsking || !win || win.isDestroyed()) return;
  closeAsking = true;
  try {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Salvar', 'Não salvar', 'Cancelar'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      message: projectLabel ? `Salvar as alterações do projeto "${projectLabel}"?` : 'Salvar as alterações do projeto?',
      detail: 'Se não salvar, o que você mudou desde o último salvamento será perdido.',
    });
    if (response === 2) return;
    if (response === 0 && !(await saveFromWindow())) return;
    closeConfirmed = true;
  } finally {
    closeAsking = false;
  }
  if (quit) app.quit();
  else if (win && !win.isDestroyed()) win.close();
}

// Projetos grandes (passam de 2 GiB) não podem ir pelo IPC: manda só o caminho e a tela lê pelo
// protocolo vsstage://project, que entrega o arquivo em pedaços para os áudios.
function sendProjectToWindow(filePath) {
  if (!win || win.isDestroyed()) return false;
  try {
    // macOS manda às vezes /private/var/... e às vezes /var/...: guarda o caminho real.
    const resolved = (() => { try { return fs.realpathSync(filePath); } catch { return path.resolve(filePath); } })();
    openedProjects.add(resolved);
    win.webContents.send('project:open-file', { name: path.basename(resolved), path: resolved });
    return true;
  } catch (err) {
    dialog.showErrorBox('Não foi possível abrir o projeto', err.message || String(err));
    return false;
  }
}

/**
 * Entrega o projeto guardado: na abertura, espera a splash sair para não avisar por cima do menu
 * principal; com o app aberto, a própria tela mostra o aviso "abrir mesmo assim?".
 */
function deliverPendingProject(force) {
  if (!pendingProjectPath || !webReady || !win || win.isDestroyed()) return;
  if (splash && !force) return;
  const filePath = pendingProjectPath;
  pendingProjectPath = null;
  if (!sendProjectToWindow(filePath)) {
    lastQueuedPath = null;
    unlockMenu();
  }
}

// "Arquivo --pasta/file.vss": no Mac o Finder costuma passar o caminho antes do segundo "--".
function takeProjectArg(argv) {
  const hit = (argv || []).find((a) => typeof a === 'string' && PROJECT_EXT.test(a) && fs.existsSync(a));
  return hit ? path.resolve(hit) : null;
}

function queueProjectPath(filePath) {
  if (!filePath) return;
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible() && !splash) {
      if (!mainShownOnce) { mainShownOnce = true; win.maximize(); }
      win.show();
    }
    win.focus();
  }
  // Pedir e já abrir o mesmo arquivo (menu "Abrir com" + aviso de instância): abre uma vez só.
  if (lastQueuedPath === filePath && (webReady || pendingProjectPath)) return;
  lastQueuedPath = filePath;
  pendingProjectPath = filePath;
  if (!webReady) return;
  lockMenu();
  if (queueCheckTimer) clearTimeout(queueCheckTimer);
  // Rede de segurança: tela que não responde não deixa o menu travado.
  queueCheckTimer = setTimeout(() => {
    queueCheckTimer = null;
    pendingProjectPath = null;
    lastQueuedPath = null;
    unlockMenu();
  }, 8000);
  deliverPendingProject();
}

// A abertura (splash.html) canta a contagem 1-2-3-4, uma batida por etapa, e a última ("Pronto")
// cai em 1460 ms. Esperar além disso deixa a tela parada à toa: o app já estava pronto.
// 1550 ms deixa a contagem terminar e sai logo em seguida.
const SPLASH_MIN_MS = 1550;
const SPLASH_EXIT_MS = 380;
const SPLASH_MAX_MS = 15000;

function createSplash() {
  splash = new BrowserWindow({
    width: 476,
    height: 323,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: true,
    roundedCorners: true,
    backgroundColor: '#00000000',
    center: true,
    show: false,
    // a animação roda mesmo antes da janela ganhar foco (a abertura aparece sem roubar o foco)
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  splash.webContents.on('will-navigate', (e) => { e.preventDefault(); finishSplash(true); });
  splash.once('ready-to-show', () => {
    if (!splash || splash.isDestroyed()) return;
    splash.showInactive();
    // A animação começa só agora, com a janela na tela, e o tempo mínimo conta a partir daqui:
    // antes ela já tinha tocado escondida e a abertura aparecia parada no último quadro.
    splashShownAt = Date.now();
    splash.webContents.executeJavaScript("window.postMessage('vs:go', '*')").catch(() => {});
  });
  splash.on('closed', () => { splash = null; });
  splash.loadFile(path.join(__dirname, 'splash.html'), { query: { v: app.getVersion() } });
}

let splashShownAt = 0;
let appReady = false;
let splashLeaving = false;

// A janela principal abre grande (maximizada, ocupando a tela toda), em Mac e Windows. Só na
// primeira vez: se a pessoa diminuir depois, o programa não fica forçando de volta.
let mainShownOnce = false;

function showMain() {
  if (win && !win.isDestroyed() && !win.isVisible()) {
    if (!mainShownOnce) { mainShownOnce = true; win.maximize(); }
    win.show();
    win.focus();
  }
  deliverPendingProject();
}

// A janela principal só aparece pronta; a abertura sai em fade por cima dela.
function finishSplash(force) {
  if (splashLeaving) return;
  if (!force && !appReady) return;
  const shownFor = splashShownAt ? Date.now() - splashShownAt : 0;
  const wait = force ? 0 : Math.max(0, SPLASH_MIN_MS - shownFor);
  splashLeaving = true;
  setTimeout(() => {
    if (!splash || splash.isDestroyed()) { showMain(); return; }
    splash.webContents.executeJavaScript("window.postMessage('vs:leave', '*')").catch(() => {});
    setTimeout(showMain, 120);
    setTimeout(() => { if (splash && !splash.isDestroyed()) splash.close(); }, SPLASH_EXIT_MS + 120);
  }, wait);
}

const SETTINGS_URL = {
  firewall: 'x-apple.systempreferences:com.apple.settings.Security.extension?Firewall',
  network: 'x-apple.systempreferences:com.apple.Network-Settings.extension',
  sharing: 'x-apple.systempreferences:com.apple.Sharing-Settings.extension',
};

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#0a0b0d',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // RAM total do computador, para a tela medir quanto áudio guarda na memória (o
      // navigator.deviceMemory para em 8 GB). O preload lê daqui, sem ida e volta pelo IPC.
      additionalArguments: [`${TOTAL_MEMORY_ARG}${os.totalmem()}`],
      // num show a janela pode ficar atrás de outra (telão, letra): os relógios de passagem de
      // música e de loop não podem ser freados pelo modo de economia de janela em segundo plano
      backgroundThrottling: false,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${SCHEME}://`)) { e.preventDefault(); if (/^https?:\/\//.test(url)) shell.openExternal(url); }
  });
  projectUnsaved = false;
  closeConfirmed = false;
  // tela recarregada ou travada: o que ela avisou antes não vale mais
  win.webContents.on('did-navigate', () => { projectUnsaved = false; });
  win.webContents.on('render-process-gone', () => { projectUnsaved = false; });
  win.on('session-end', () => problemLog.cleanExit());
  win.on('close', (event) => {
    if (!needsSaveQuestion()) return;
    event.preventDefault();
    void askBeforeClosing(false);
  });
  win.loadURL(`${SCHEME}://app/`);
  win.on('closed', () => { win = null; });
  if (splashLeaving) win.once('ready-to-show', showMain);
}

function fromDirector(event) {
  return win && event.sender === win.webContents;
}

/** Pedidos que ocupam o computador com IA. */
const HEAVY = new Set(['separateStemsLocal', 'separateDrumPieces', 'structureAnalyze', 'lyricsTranscribe', 'lyricsTranscribeFile', 'maestroClonePrepare', 'maestroSpeak', 'maestroCountPackEnsure', 'maestroPinPhrase']);
let heavyJobs = 0;
function handle(name, fn) {
  ipcMain.handle(`local:${name}`, async (event, ...args) => {
    if (!fromDirector(event)) throw new Error('not_allowed');
    if (!HEAVY.has(name)) return fn(...args);
    // a medição do computador não roda junto com outra IA: sairia lenta e ficaria guardada
    ifLoaded(SPEED)?.stop();
    heavyJobs++;
    try { return await fn(...args); } finally { heavyJobs--; }
  });
}

ipcMain.on('app:ready', (event) => {
  if (!fromDirector(event)) return;
  appReady = true;
  webReady = true;
  finishSplash(false);
  deliverPendingProject();
});
// A medida do computador para o tempo de cada modo do Criar VS com IA: feita uma vez, em segundo plano, pouco depois
// de abrir, para a janela já mostrar o tempo na hora. Não mede com música tocando nem com outra IA rodando.
let speedWarmTimer = null;
ipcMain.on('app:ready', (event) => {
  if (!fromDirector(event) || speedWarmTimer) return;
  speedWarmTimer = setTimeout(() => {
    if (heavyJobs === 0 && !showPlaying) aiSpeed().speed(() => heavyJobs === 0 && !showPlaying).catch(() => {});
  }, 90_000);
  speedWarmTimer.unref?.();
});


handle('getInfo', () => server.info());
handle('start', async () => { await server.start(); return server.info(); });
handle('stop', () => server.stop());
handle('publish', (payload) => server.publish(payload));
handle('regeneratePin', (role) => { server.regeneratePin(role); return server.info(); });
handle('kick', (id) => server.kick(String(id)));
handle('ackLyricsSave', () => server.ackLyricsSave());
handle('applyLyricStyle', (style) => server.applyLyricStyle(style));
// Repertório do produtor na rede local (ver localRepertoire.js)
handle('refStatus', () => server.repertoire.status());
handle('refStart', () => { server.repertoire.start(); return server.repertoire.status(); });
handle('refPut', (songId, kind, data) => { server.repertoire.put(String(songId), String(kind), typeof data === 'string' ? data : Buffer.from(data)); });
handle('refTakeRequest', () => server.repertoire.takeRequest());
handle('setMusicianBook', (book) => server.setMusicianBook(book));
// medidores dos faders para o VS Stage Remote: muitas vezes por segundo, sem resposta
ipcMain.on('local:meters', (event, meters) => {
  if (fromDirector(event)) server.publishMeters(meters);
});
handle('networkCheck', async () => (await networkCheck(server, { appPath: process.execPath })).checks);
// Última conferência da conta, para abrir sem internet (ver licenseCache.js).
// A chave do arquivo sai do número da placa: ele é lido antes em segundo plano (hardwareIdReady),
// e a conferência não roda o ioreg/reg query travando o principal.
handle('licenseCacheLoad', async () => { await hardwareIdReady(); return licenseCache.load(); });
handle('licenseCacheSave', async (userId, license) => { await hardwareIdReady(); return licenseCache.save(userId, license); });
handle('licenseCacheClear', () => licenseCache.clear());
// Quem é este Mac, para a regra de um Mac por vez em cada conta (ver deviceInfo.js).
handle('deviceInfo', () => deviceInfo());
// Entrar com o Google: abre no navegador padrão e volta por 127.0.0.1 (ver googleAuth.js).
const googleAuth = new GoogleAuthFlow({
  openExternal: (url) => shell.openExternal(url),
  focusWindow: () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    if (process.platform === 'darwin') app.focus({ steal: true });
    win.focus();
  },
});
handle('googleAuthPrepare', () => googleAuth.prepare());
handle('googleAuthWait', (url) => googleAuth.wait(url));
handle('googleAuthCancel', () => googleAuth.cancel());
handle('openAction', async (action) => {
  if (action === 'router') {
    const gw = await defaultGateway();
    if (gw) await shell.openExternal(`http://${gw}`);
    return;
  }
  if (SETTINGS_URL[action]) await shell.openExternal(SETTINGS_URL[action]);
});

handle('exportPickFolder', (title) => exportFiles.pickFolder(win, title));
handle('exportPickFile', (name, kind) => exportFiles.pickFile(win, name, kind));
handle('exportWrite', (id, rel, data) => exportFiles.writeFile(id, rel, data));
handle('exportFreeSpace', (id) => exportFiles.freeSpace(id));
handle('exportReveal', (id, rel) => exportFiles.reveal(id, rel));
handle('exportStreamOpen', (id, rel) => exportFiles.streamOpen(id, rel));
handle('exportStreamAppend', (streamId, chunk) => exportFiles.streamAppend(streamId, chunk));
handle('exportStreamClose', (streamId) => exportFiles.streamClose(streamId));
handle('exportStreamAbort', (streamId) => exportFiles.streamAbort(streamId));
// PDF do show: a tela manda o HTML pronto (src/lib/showPdf.ts) e recebe o PDF, as folhas do PDF
// de verdade e a distribuição que a prévia monta igual (ver showPdf.js); o arquivo é gravado pelo
// exportPickFile + exportWrite de sempre
handle('showPdfRender', async (html) => {
  const r = await require('./showPdf').renderShowPdf(html);
  return {
    data: r.data, pages: r.pages, sheets: r.sheets, scale: r.scale, cols: r.cols, head: r.head,
    plan: r.plan, splitBlocks: r.splitBlocks, overflow: r.overflow,
  };
});
// Projeto .vss pelo caminho do arquivo (salvar só a letra troca só o fim do arquivo)
handle('projectPickOpen', () => projectFiles.pickOpen(win));
handle('projectPickSave', (name) => projectFiles.pickSave(win, name));
handle('projectInfo', (filePath) => projectFiles.info(filePath));
handle('projectLocate', (name, size, lastModified) => projectFiles.locate(name, size, lastModified));
handle('projectWriteTail', (filePath, opts) => projectFiles.writeTail(filePath, opts));
handle('projectWriteOpen', (filePath) => projectFiles.writeOpen(filePath));
handle('projectWriteData', (id, data) => projectFiles.writeData(id, data));
handle('projectWriteCopy', (id, srcPath, begin, size) => projectFiles.writeCopy(id, srcPath, begin, size));
handle('projectWriteClose', (id) => projectFiles.writeClose(id));
handle('projectWriteAbort', (id) => projectFiles.writeAbort(id));
handle('projectAppendOpen', (filePath, opts) => projectFiles.appendOpen(filePath, opts));
handle('projectAppendData', (id, data) => projectFiles.appendData(id, data));
handle('projectAppendCopy', (id, srcPath, begin, size) => projectFiles.appendCopy(id, srcPath, begin, size));
handle('projectAppendClose', (id, manifest) => projectFiles.appendClose(id, manifest));
handle('projectAppendAbort', (id) => projectFiles.appendAbort(id));
handle('projectGiveFile', (filePath, selector) => projectFiles.giveFile(win.webContents, filePath, selector));
handle('hasLocalDemucs', () => stems().hasLocalDemucs());
handle('maestroVoices', () => voice().listVoices());
handle('maestroSpeak', (payload) => voice().renderNarration(payload));
handle('maestroVoiceStatus', () => voice().voiceStatus());
// a fala de IA ficou pronta? (no processador ela é gerada em segundo plano)
handle('maestroSpeechReady', (payload) => voice().speechReady(payload));
// situação da fala sem gerar nada, e desistir de esperar (a geração em andamento vai para o cache)
handle('maestroSpeechState', (payload) => voice().speechState(payload));
handle('maestroSpeakCancel', (requestId) => voice().cancelSpeak(requestId));
// Clonar voz do Maestro: o diretor grava a própria voz, em até 3 modos de fala (maestroClone.js)
handle('maestroCloneList', () => clone().list().map(clone().publicInfo));
// separações de música rodando: o motor de separação tem um cancelamento só para tudo, então a
// limpeza da tomada fica de fora enquanto uma música está sendo separada
let musicSeparations = 0;
handle('maestroClonePrepare', (payload) => clone().prepare({ ...payload, separationBusy: musicSeparations > 0 }, (percent, message) => {
  if (win && !win.isDestroyed()) win.webContents.send('maestroClone:progress', { percent, message });
}));
handle('maestroCloneSave', async (payload) => {
  const v = await clone().save(payload);
  // já prepara as contagens da voz nova, em segundo plano
  try { qwen().startCountPacks(v.id); } catch { /* a voz fica salva; a contagem começa ao abrir */ }
  return clone().publicInfo(v);
});
handle('maestroCloneRemove', async (id) => {
  await qwen().cancelCountPacks(id);
  return clone().remove(id);
});
// Pacote de contagem da voz clonada: números gravados um a um, prontos para entrar na hora
handle('maestroCountPackEnsure', (voiceId) => qwen().ensureCountPack(voiceId));
handle('maestroCountPackStatus', (voiceId) => qwen().countPackStatus(voiceId));
handle('maestroCountWord', (payload) => qwen().countWord(payload));
// aquece a voz de IA (abre o programa e prepara a referência) para a primeira fala sair rápida
handle('maestroWarm', (voiceId) => qwen().warm(voiceId).catch(() => false));
// Minhas frases: gravação permanente da frase numa voz (fora do limite do cache de falas)
handle('maestroPinPhrase', (payload) => qwen().pinPhrase(payload));
handle('maestroUnpinPhrase', (payload) => qwen().unpinPhrase(payload));
handle('maestroPinnedStates', (payload) => qwen().pinnedStates(payload));
// Pacotes de falas prontas (Maestro 2 e Maestro 3): baixados uma vez, lidos do disco só quando tocam
handle('maestroPackStatus', () => packs().status());
handle('maestroPackFile', (payload) => packs().file(payload));
// música tocando: o download da voz pausa (não disputa a rede e o disco durante o show)
// Com música tocando o Mac não dorme nem apaga a tela (no meio do show isso derrubava o som).
// Módulo ainda não carregado não tem nada rodando: ele recebe o estado quando carregar.
let showSleepBlock = null;
handle('maestroVoicePlaying', (playing) => {
  showPlaying = !!playing;
  problemLog.setState({ playing: showPlaying });
  if (playing) ifLoaded(SPEED)?.stop();
  ifLoaded(DOWNLOAD)?.setPaused(!!playing);
  ifLoaded(PACKS)?.setPaused(!!playing);
  const maestroQwen = ifLoaded(QWEN);
  if (maestroQwen) maestroQwen.setPlaying(!!playing); // gravação de frases salvas espera a música parar
  ifLoaded(LYRICS)?.setPlaying(!!playing);
  ifLoaded(STRUCTURE)?.setPlaying(!!playing);
  if (playing && showSleepBlock === null) showSleepBlock = powerSaveBlocker.start('prevent-display-sleep');
  else if (!playing && showSleepBlock !== null) { powerSaveBlocker.stop(showSleepBlock); showSleepBlock = null; }
});
// Leitor de letra (repertório do produtor): roda no Mac, sem internet e sem custo.
handle('lyricsReaderStatus', () => lyricsReader().status());
handle('lyricsReaderPrepare', () => lyricsReader().prepare());
// os bytes do WAV numa mensagem só (tela antiga); um caminho vindo da tela não é aceito aqui
handle('lyricsTranscribe', (wav, opts) => (typeof wav === 'string' ? { why: 'bad_input' } : lyricsReader().transcribe(wav, { separate: !!opts?.separate })));
// O WAV em partes de 1 a 2 MB (ver lyricsWavFiles.js): a mensagem única de dezenas de MB segurava
// a tela. O arquivo temporário fica aqui; a tela só conhece o código dele.
const lyricsWav = createLyricsWavFiles();
handle('lyricsWavBegin', () => lyricsWav.begin());
handle('lyricsWavPart', (id, data) => lyricsWav.part(String(id), data));
handle('lyricsTranscribeFile', (id, opts) => lyricsWav.withFile(String(id), (file) => lyricsReader().transcribe(file, { separate: !!opts?.separate })));
handle('lyricsTranscribeCancel', () => lyricsReader().cancel());
// Leitor de estrutura (regiões automáticas): a IA ouve a música no computador, sem internet e sem custo.
handle('structureReaderStatus', () => structureReader().status());
handle('structureAnalyze', (wav) => structureReader().analyze(wav));
handle('structureAnalyzeCancel', () => structureReader().cancel());

// ---------- Separação: entrada pelo caminho do arquivo e faixas prontas servidas do disco ----------

/**
 * Programa de voz de IA parado ocupa a memória que a separação vai usar (Mac de 8 GB): fecha antes
 * de começar. Só se o Maestro já foi carregado (não carrega só para isso) e se ele souber fazer
 * isso (`releaseIfIdle` do maestroQwen). A clonagem chama o separador direto e não passa por aqui.
 */
function freeVoiceForSeparation() {
  try { ifLoaded(QWEN)?.releaseIfIdle?.(); } catch { /* a separação segue com a voz aberta */ }
}

/** Bytes que chegam pelo IPC num Buffer, sem copiar (Buffer.from de um Uint8Array copiava). */
function asBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(data);
}

/** ArrayBuffer do Buffer lido, sem copiar quando o Buffer ocupa o ArrayBuffer inteiro. */
function exactArrayBuffer(buf) {
  return buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
    ? buf.buffer
    : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

/** `{ path }` vindo da tela: caminho absoluto de um arquivo que existe. */
async function inputPath(data) {
  const p = data && typeof data === 'object' && !ArrayBuffer.isView(data) && typeof data.path === 'string' ? data.path : null;
  if (!p) return null;
  if (!path.isAbsolute(p)) throw new Error('caminho do áudio inválido');
  const st = await fs.promises.stat(p).catch(() => null);
  if (!st || !st.isFile()) throw new Error('o arquivo de áudio não foi encontrado');
  return p;
}

/**
 * Entrada para quem separa. A tela pode mandar os bytes (como sempre) ou `{ path }` (sem ler a
 * música inteira na tela nem passar os bytes pelo IPC). Quem separa e sabe ler do disco
 * (`acceptsInputPath`) recebe o caminho; os outros recebem os bytes, lidos aqui sem travar.
 * `asBytes`: 'raw' entrega os bytes como chegaram (o separador de stems faz o Buffer.from dele,
 * que não copia um ArrayBuffer); 'buffer' entrega um Buffer (a bateria).
 */
async function separationInput(mod, data, asBytes) {
  const p = await inputPath(data);
  if (!p) return asBytes === 'buffer' ? asBuffer(data) : data;
  if (mod.acceptsInputPath === true) return { path: p };
  const buf = await fs.promises.readFile(p);
  return asBytes === 'buffer' ? buf : exactArrayBuffer(buf);
}

// Faixas prontas servidas por vsstage://stems/<código>/<nome>.wav. Quem separa pode deixar as
// faixas no disco (`{ files: { vocals: caminho, ... }, dir }`) em vez de mandar os bytes pelo IPC,
// que copia tudo e passa pela memória do principal. A tela lê cada faixa pelo esquema e avisa
// (stemFilesRelease) quando terminou: só então a pasta sai. Pasta esquecida sai sozinha.
const STEM_SHARE_TTL_MS = 30 * 60_000;
const STEM_URL_RE = /^\/([0-9a-f]{32})\/([A-Za-z0-9_-]{1,40})\.wav$/;
const stemShares = new Map(); // código → { files: Map<nome, caminho>, dir, timer }

function shareStemFiles(files, dir) {
  const token = crypto.randomBytes(16).toString('hex');
  const map = new Map();
  for (const [name, file] of Object.entries(files || {})) {
    if (typeof file === 'string' && path.isAbsolute(file) && /^[A-Za-z0-9_-]{1,40}$/.test(name)) map.set(name, file);
  }
  const timer = setTimeout(() => { void releaseStemShare(token); }, STEM_SHARE_TTL_MS);
  timer.unref?.();
  stemShares.set(token, { files: map, dir: typeof dir === 'string' && path.isAbsolute(dir) ? dir : null, timer });
  return { token, names: [...map.keys()] };
}

/** A tela terminou de ler: a pasta temporária sai (no Windows, tenta de novo se algo ainda estiver aberto). */
async function releaseStemShare(token) {
  const share = stemShares.get(token);
  if (!share) return false;
  stemShares.delete(token);
  clearTimeout(share.timer);
  if (share.dir) await fs.promises.rm(share.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  return true;
}

/** Arquivo de vsstage://stems/<código>/<nome>.wav, ou null. O caminho nunca vem da página. */
function stemFileFor(pathname) {
  const m = STEM_URL_RE.exec(pathname);
  if (!m) return null;
  return stemShares.get(m[1])?.files.get(m[2]) ?? null;
}

/**
 * Resposta da separação para a tela. Bytes (o de sempre) passam direto. Faixas no disco viram o
 * código do esquema se a tela pediu `files`; senão são lidas aqui (sem travar) e a pasta sai, e a
 * tela recebe os bytes como antes. `asArrayBuffer`: os stems vão como ArrayBuffer, as peças da
 * bateria como Buffer, igual a hoje.
 */
async function separationReply(result, wantFiles, asArrayBuffer) {
  if (!result || typeof result !== 'object' || !result.files || typeof result.files !== 'object') return result;
  const { files, dir, ...rest } = result;
  if (wantFiles) return { ...rest, stemFiles: shareStemFiles(files, dir) };
  const out = { ...rest };
  try {
    for (const [name, file] of Object.entries(files)) {
      if (typeof file !== 'string' || !file) { out[name] = null; continue; }
      const buf = await fs.promises.readFile(file);
      out[name] = asArrayBuffer ? exactArrayBuffer(buf) : buf;
    }
  } finally {
    if (typeof dir === 'string' && dir) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
  return out;
}

// Cancelar enquanto o principal ainda lê a música do disco (entrada pelo caminho): quem separa
// ainda não começou e o cancelamento dele se perderia.
let separationCancels = 0;
const cancelledError = () => new Error('separation_cancelled');

handle('separateStemsLocal', async (filename, audioData, opts) => {
  musicSeparations++;
  problemLog.setState({ creatingVs: true });
  try {
    const cancelsAtStart = separationCancels;
    freeVoiceForSeparation();
    const mod = stems();
    const wantFiles = !!opts?.files;
    const input = await separationInput(mod, audioData, 'raw');
    if (separationCancels !== cancelsAtStart) throw cancelledError();
    const result = wantFiles
      ? await mod.separateStemsLocal(win, filename, input, undefined, { files: true, ...(['avancado', 'vozes', 'playback'].includes(opts.quality) ? { quality: opts.quality } : {}) })
      : await mod.separateStemsLocal(win, filename, input);
    return await separationReply(result, wantFiles, true);
  } finally { musicSeparations--; problemLog.setState({ creatingVs: musicSeparations > 0 }); }
});
handle('cancelStemSeparation', () => {
  separationCancels++;
  // sem o separador carregado não há nada rodando
  const mod = ifLoaded(STEMS);
  return mod ? mod.cancelStemSeparation() : true;
});
// Separação da BATERIA em peças (bumbo, caixa, pratos, tons): roda depois do Demucs.
handle('separateDrumPieces', async (drumsWav, opts) => {
  freeVoiceForSeparation();
  const mod = drums();
  const wantFiles = !!opts?.files;
  const onProgress = (message) => { if (win && !win.isDestroyed()) win.webContents.send('separation:progress', { percent: 97, message }); };
  const input = await separationInput(mod, drumsWav, 'buffer');
  const result = wantFiles
    ? await mod.separateDrumPieces(input, onProgress, { files: true })
    : await mod.separateDrumPieces(input, onProgress);
  return separationReply(result, wantFiles, false);
});
// Serviço de som travado (o relógio do som parou): derruba o processo dele, o Electron abre outro na hora e os
// contextos de áudio da tela voltam sozinhos
handle('restartAudioService', () => {
  const service = app.getAppMetrics().find((m) => /^audio\.mojom/i.test(m.serviceName || ''));
  if (!service) return false;
  audioRestartAt = Date.now();
  try { process.kill(service.pid, 'SIGKILL'); return true; } catch { return false; }
});
// Modo Avançado da separação: se o modelo já está neste computador e quanto ele pesa
handle('advancedSeparationStatus', () => advancedModel().status());
// Velocidade deste computador na separação: mede uma vez, com tudo parado, e guarda
handle('separationSpeed', () => aiSpeed().speed(() => heavyJobs === 0 && !showPlaying));
// Antes de criar o VS: disco livre e memória para o modo escolhido (separationCheck.js)
handle('separationCheck', (mode, durationSec) => {
  const model = mode === 'avancado' ? advancedModel().status() : null;
  return require('./separationCheck').check(String(mode), Number(durationSec) || 0, {
    appVersion: app.getVersion(),
    modelBytes: model && !model.ready ? model.bytes : 0,
  });
});
// Dados do computador para o relatório de erro da separação
handle('pendingProblems', () => problemLog.takePending());
handle('clearPendingProblems', (count) => problemLog.clearPending(Number(count)));
handle('machineInfo', () => require('./separationCheck').machine(app.getVersion()));
handle('stemFilesRelease', (token) => releaseStemShare(String(token)));
handle('drumPiecesStatus', () => drums().status());
// abre o painel do macOS onde se baixam as vozes premium (Luciana Premium) — grátis e local
handle('openVoiceSettings', () => voice().openVoiceSettings().then(() => true).catch(() => false));

// Atualização silenciosa: confere, baixa, instala por cima do app atual e reabre —
// o cliente só vê uma barra de progresso dentro do próprio programa.
let updating = false;
handle('checkUpdate', (supabaseUrl) => selfUpdate.checkForUpdate(supabaseUrl));
handle('installUpdate', async (info) => {
  if (updating) throw new Error('update_in_progress');
  updating = true;
  try {
    const appPath = await selfUpdate.downloadAndInstall(info, (pct) => {
      if (win && !win.isDestroyed()) win.webContents.send('update:progress', pct);
    });
    // a atualização fecha com app.exit (sem will-quit): saída normal, não é fechamento inesperado
    problemLog.cleanExit();
    selfUpdate.relaunchFromPath(appPath);
  } finally {
    updating = false;
  }
});

// Atalhos que o usuário escolheu na janela "Atalhos de teclado" (id do comando → accelerator).
let menuShortcuts = {};
const ACCEL_RE = /^(?:(?:CmdOrCtrl|Ctrl|Alt|Shift)\+)*(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Esc|Return|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Plus|[=\-,./;'`\[\]\\*])$/;

/** Accelerator do item: o do usuário, ou o padrão. '' do usuário = item sem atalho. */
function menuAcc(id, fallback) {
  if (Object.prototype.hasOwnProperty.call(menuShortcuts, id)) return menuShortcuts[id] || undefined;
  return fallback;
}
/** Item do sistema (role): só troca o atalho quando o usuário deu um; senão fica o do sistema. */
function roleAcc(id) {
  const acc = menuShortcuts[id];
  return acc ? { accelerator: acc } : {};
}
function sendMenuCommand(id) {
  if (win && !win.isDestroyed()) win.webContents.send('menu:command', id);
}

ipcMain.on('menu:setShortcuts', (event, map) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
  const clean = {};
  if (map && typeof map === 'object') {
    for (const [id, acc] of Object.entries(map)) {
      if (typeof id !== 'string' || !/^[a-zA-Z.]{1,64}$/.test(id) || typeof acc !== 'string') continue;
      if (acc === '' || ACCEL_RE.test(acc)) clean[id] = acc;
    }
  }
  menuShortcuts = clean;
  try {
    buildMenu();
  } catch (err) {
    console.error('[menu] atalhos do usuário recusados', err);
    menuShortcuts = {};
    buildMenu();
  }
});

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    // No Windows o menu do programa fica igual ao do Mac (Sobre, Verificar Atualizações, Encerrar);
    // só saem os itens que não existem lá (Ocultar...).
    {
      label: 'VS Stage Pro',
      submenu: [
        { role: 'about', label: 'Sobre o VS Stage Pro' },
        {
          label: 'Verificar Atualizações...',
          accelerator: menuAcc('app.checkUpdates', undefined),
          // Verificação manual: pede pro renderer checar na hora (reaproveita o mesmo
          // fluxo da barra automática) e mostrar o resultado, mesmo quando já está atualizado.
          click: () => { if (win && !win.isDestroyed()) win.webContents.send('update:manualCheck'); },
        },
        { type: 'separator' },
        ...(isMac ? [
          { role: 'hide', label: 'Ocultar VS Stage Pro' },
          { role: 'hideOthers', label: 'Ocultar Outros' },
          { role: 'unhide', label: 'Mostrar Todos' },
          { type: 'separator' },
        ] : []),
        { role: 'quit', label: 'Encerrar VS Stage Pro' },
      ],
    },
    {
      label: 'Arquivo',
      submenu: [{ role: 'close', label: 'Fechar Janela' }],
    },
    {
      label: 'Editar',
      submenu: [
        { role: 'undo', label: 'Desfazer' },
        { role: 'redo', label: 'Refazer' },
        { type: 'separator' },
        { role: 'cut', label: 'Recortar' },
        { role: 'copy', label: 'Copiar' },
        { role: 'paste', label: 'Colar' },
        { role: 'selectAll', label: 'Selecionar Tudo' },
        { type: 'separator' },
        {
          // como os Key Commands do Logic: ⌥K no Mac, Alt+K no Windows
          label: 'Atalhos de Teclado...',
          accelerator: menuAcc('app.keyCommands', 'Alt+K'),
          click: () => sendMenuCommand('app.keyCommands'),
        },
      ],
    },
    {
      label: 'Visualizar',
      submenu: [
        {
          label: 'Modo Show',
          // ⌘M abre e fecha o Modo Show (Esc também fecha); Minimizar foi para ⌥⌘M
          accelerator: menuAcc('view.showMode', 'CmdOrCtrl+M'),
          click: () => { if (win && !win.isDestroyed()) win.webContents.send('menu:showMode'); },
        },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Tamanho Real', ...roleAcc('view.zoomReset') },
        { role: 'zoomIn', label: 'Ampliar', ...roleAcc('view.zoomIn') },
        { role: 'zoomOut', label: 'Reduzir', ...roleAcc('view.zoomOut') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Tela Cheia', ...roleAcc('view.fullscreen') },
      ],
    },
    {
      label: 'Janela',
      submenu: [
        { role: 'minimize', label: 'Minimizar', accelerator: menuShortcuts['window.minimize'] || 'Alt+CmdOrCtrl+M' },
        { role: 'zoom', label: 'Zoom' },
        ...(isMac ? [{ type: 'separator' }, { role: 'front', label: 'Trazer Todas para a Frente' }] : []),
      ],
    },
    { role: 'help', label: 'Ajuda', submenu: [{ label: 'Site do VS Stage Pro', click: () => shell.openExternal('https://vsstagepro.com.br') }] },
  ];
  const built = Menu.buildFromTemplate(template);
  menuTemplate = template;
  // durante a troca de projeto o menu fica desligado: volta com os atalhos novos no unlockMenu
  if (!menuLocked) Menu.setApplicationMenu(built);
}

if (hasSingleInstance) app.whenReady().then(() => {
  problemLog.start(app.getPath('userData'), app.getVersion());
  buildMenu();
  server = new LocalServer({
    webRoot,
    storePath: path.join(app.getPath('userData'), 'rede-local.json'),
    version: app.getVersion(),
    onTransportCommand: (cmd) => {
      if (win && !win.isDestroyed()) win.webContents.send('remote:transport', cmd);
    },
    // conta nova, caderno salvo ou senha trocada pela rede: vai para o projeto aberto
    onAccountsChange: (change) => {
      if (win && !win.isDestroyed()) win.webContents.send('local:accounts', change);
    },
    // botão "Salvar" da Área do Músico
    onProjectSave: askProjectSave,
  });

  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    if (url.hostname === 'project') {
      const asked = decodeURIComponent(url.pathname.slice(1));
      let filePath = null;
      try { filePath = fs.realpathSync(asked); } catch { /* sem acesso */ }
      if (!filePath || !openedProjects.has(filePath)) return new Response('not_found', { status: 404 });
      return net.fetch(pathToFileURL(filePath).toString(), { headers: request.headers });
    }
    if (url.hostname === 'stems') {
      // faixa separada pronta, pelo código que a separação devolveu (ver shareStemFiles)
      const file = stemFileFor(url.pathname);
      if (!file) return new Response('not_found', { status: 404 });
      return net.fetch(pathToFileURL(file).toString(), { headers: request.headers });
    }
    const { file } = resolveStatic(webRoot, url.pathname);
    return net.fetch(pathToFileURL(file).toString());
  });

  // Projetos que a pessoa já abriu reabrem sem perguntar de novo a cada início.
  const fromApp = (url) => typeof url === 'string' && url.startsWith(`${SCHEME}://app`);
  session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => permission !== 'fileSystem' || fromApp(origin));
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(permission !== 'fileSystem' || fromApp(wc.getURL())));

  // O antiTamper lê e calcula o hash do app.asar: fica fora do caminho da abertura, senão a
  // janela nasce com a tela presa (ver readIntegrityAsync em antiTamper.js).
  setImmediate(() => initAntiTamper());
  licenseCache.startClockWatch();

  // ícone do VS Stage no Dock do programa de teste e id da barra de tarefas do Windows (antes
  // da primeira janela; ver appIcon.js). Uma falha do ícone nunca impede a janela de abrir.
  try {
    require('./appIcon').applyAppIcon(app, require('electron').nativeImage);
  } catch (e) {
    problemLog.record('erro_principal', `O ícone do programa não carregou: ${e?.message || e}`, { onde: 'icone' });
  }
  createSplash();
  createWindow();
  setTimeout(() => finishSplash(true), SPLASH_MAX_MS);
  deliverPendingProject();
  app.on('activate', () => { if (!win) createWindow(); });

  // Depois das janelas, sem travar a abertura: o número da placa (para a conferência guardada e
  // o "um Mac por vez") sai em segundo plano, e os restos de atualizações que morreram no meio
  // (deixavam o .dmg de ≈400 MB em /tmp para sempre) são apagados sem segurar o principal.
  getHardwareIdAsync().catch(() => {});
  selfUpdate.cleanLeftovers().catch(() => {});
  // Mac instalado: na primeira abertura de cada versão o programa registra o próprio .app, para o
  // Dock e o Finder lerem o icon.icns novo logo depois da atualização (ver appIcon.js). Só visual.
  setTimeout(() => {
    try { require('./appIcon').refreshInstalledIcon(app).catch(() => {}); } catch { /* só visual */ }
  }, 10_000).unref?.();

  // Voz brasileira do Maestro IA: baixa o modelo uma vez, em silêncio, 1 min depois de abrir
  // (só em Mac com chip Apple; em Intel a fala usa a voz do Mac).
  setTimeout(() => { if (qwen().supported()) voiceDownload().start(); }, 60_000).unref?.();
  // Falas prontas: sem manifesto publicado em maestro-packs.json, nada acessa a rede.
  setTimeout(() => packs().start(), 90_000).unref?.();
});

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  queueProjectPath(path.resolve(filePath));
});

app.on('second-instance', (_event, argv) => {
  const filePath = takeProjectArg(argv);
  if (filePath) queueProjectPath(filePath);
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

const initialProject = takeProjectArg(process.argv);
if (initialProject) pendingProjectPath = initialProject;

if (!hasSingleInstance) app.quit();

app.on('window-all-closed', () => { app.quit(); });
// Toda queda de uma parte do programa vai ao painel do dono. A do serviço de som derrubado de propósito (som
// travado, restartAudioService) não conta: aquela já tem aviso próprio.
let audioRestartAt = 0;
app.on('child-process-gone', (_event, d) => {
  if (d.reason === 'clean-exit') return;
  if (/audio/i.test(d.serviceName || d.name || '') && Date.now() - audioRestartAt < 5000) return;
  problemLog.record('queda_processo', `Caiu: ${d.name || d.type}${d.serviceName ? ` (${d.serviceName})` : ''}, motivo ${d.reason}.`, { tipo: d.type, motivo: d.reason, codigo: d.exitCode, servico: d.serviceName || null });
});
app.on('render-process-gone', (_event, wc, d) => {
  // a janela escondida do PDF do show é outra página: a queda dela não é a da tela do programa
  if (require('./showPdf').isShowPdfContents(wc)) {
    problemLog.record('queda_processo', `A página do PDF do show caiu, motivo ${d.reason}.`, { tipo: 'pdf_show', motivo: d.reason, codigo: d.exitCode });
    return;
  }
  problemLog.record('queda_processo', `A tela do programa caiu, motivo ${d.reason}.`, { tipo: 'tela', motivo: d.reason, codigo: d.exitCode });
});
process.on('uncaughtException', (err) => {
  problemLog.record('erro_principal', `Erro no processo principal: ${err?.message || err}`, { pilha: String(err?.stack || '').slice(0, 1500) });
  console.error(err);
});
process.on('unhandledRejection', (err) => {
  problemLog.record('erro_principal', `Erro no processo principal: ${err?.message || err}`, { pilha: String(err?.stack || '').slice(0, 1500) });
});
app.on('will-quit', () => problemLog.cleanExit());
// Windows desligando ou saindo da conta não manda will-quit: não é o programa que fechou sozinho
app.whenReady().then(() => {
  try { require('electron').powerMonitor.on('shutdown', () => problemLog.cleanExit()); } catch { /* sem o monitor */ }
});
app.on('before-quit', (event) => {
  // Cmd+Q com alteração não salva: pergunta antes; os serviços só param quando sair de verdade
  if (needsSaveQuestion()) {
    event.preventDefault();
    void askBeforeClosing(true);
    return;
  }
  server?.stop();
  googleAuth.stop();
  // Só o que foi carregado tem algo rodando: sair não carrega módulo nenhum.
  ifLoaded(DOWNLOAD)?.stop();
  ifLoaded(PACKS)?.stop();
  ifLoaded(LYRICS)?.stop();
  ifLoaded(QWEN)?.stopHelper();
  // A separação de faixas roda em processo próprio: sem isto seguia por minutos depois de fechar,
  // ocupando gigabytes de memória.
  ifLoaded(STEMS)?.cancelStemSeparation();
  ifLoaded(DRUMS)?.stop();
  ifLoaded(SPEED)?.stop();
  // faixas separadas que a tela não chegou a ler (aqui de uma vez: o programa vai fechar)
  for (const [token, share] of [...stemShares]) {
    stemShares.delete(token);
    clearTimeout(share.timer);
    if (share.dir) { try { fs.rmSync(share.dir, { recursive: true, force: true }); } catch { /* fica no /tmp */ } }
  }
  // WAV da letra que chegou pela metade (o programa fechou no meio do envio)
  lyricsWav.dropAllSync();
});
