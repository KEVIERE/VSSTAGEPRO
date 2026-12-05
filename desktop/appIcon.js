// Ícone do VS Stage no Dock e na barra de tarefas, igual em todas as versões.
//
// - Mac instalado (Apple Silicon, Intel e Catalina): o Dock usa o icon.icns de dentro do .app,
//   que o CI confere antes de publicar (scripts/checkAppIcon.cjs). Na primeira abertura de cada
//   versão, o próprio programa registra o .app de novo no Mac (refreshInstalledIcon).
// - Programa de teste (npm start, sem instalador): roda dentro do Electron.app de
//   desenvolvimento e o Dock mostrava o átomo do Electron no lugar do ícone do VS Stage.
// - Windows: a barra de tarefas junta a janela com o atalho pelo AppUserModelID. O atalho que o
//   instalador cria usa o appId (com.vsstage.app); sem o mesmo id, a janela aberta ficava num
//   botão separado do atalho fixado.
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');

const APP_ID = 'com.vsstage.app';
const DEV_ICON = path.join(__dirname, 'build', 'icon.png');
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
// em userData: a versão e o build que já registraram o ícone neste Mac
const ICON_MARK = 'icone-registrado.json';

function applyAppIcon(app, nativeImage, platform = process.platform) {
  if (platform === 'win32') {
    app.setAppUserModelId(APP_ID);
    return 'win-id';
  }
  if (platform === 'darwin' && !app.isPackaged && app.dock && fs.existsSync(DEV_ICON)) {
    const img = nativeImage.createFromPath(DEV_ICON);
    if (!img.isEmpty()) {
      app.dock.setIcon(img);
      return 'dock';
    }
  }
  return null;
}

/** Caminho do VS Stage.app em que o programa está rodando, ou null fora de um pacote .app. */
function ownBundlePath(appPath) {
  const bundle = String(appPath || '').replace(/\/Contents\/Resources\/app\.asar$/, '');
  return bundle.endsWith('.app') ? bundle : null;
}

/** Número do build gravado pelo CI dentro do app (0 se não houver). */
function packagedBuild(resourcesPath) {
  try {
    return Number(JSON.parse(fs.readFileSync(path.join(resourcesPath, 'build-info.json'), 'utf8')).build) || 0;
  } catch {
    return 0;
  }
}

/**
 * Mac instalado: o Finder e o Dock guardam o ícone do app pelo caminho dele. Quando a
 * atualização troca o .app no mesmo lugar, podem seguir mostrando o ícone guardado (velho ou em
 * branco). A atualização já registra o app novo (refreshAppIcon em selfUpdate.js), mas quem roda
 * essa parte é o programa antigo: quem atualiza a partir de uma versão sem esse registro só teria
 * o ícone registrado na atualização seguinte. Por isso o próprio programa novo se registra uma
 * vez por versão e build: muda a data do pacote e roda o lsregister -f no próprio .app.
 *
 * Não roda no programa de teste, no Windows, aberto de dentro do .dmg (/Volumes) nem quando o Mac
 * abriu o app numa cópia isolada (AppTranslocation). Falha aqui nunca derruba nada: é só visual.
 */
async function refreshInstalledIcon(app, opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin' || !app.isPackaged) return null;
  const bundle = ownBundlePath(app.getAppPath());
  if (!bundle || bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) return null;
  const userData = opts.userData ?? app.getPath('userData');
  const key = `${app.getVersion()}+${packagedBuild(opts.resourcesPath ?? process.resourcesPath)}`;
  const mark = path.join(userData, ICON_MARK);
  let before = null;
  try { before = JSON.parse(fs.readFileSync(mark, 'utf8')).build; } catch { /* primeira vez */ }
  if (before === key) return 'same';
  const run = opts.run ?? promisify(execFile);
  await run('touch', [bundle]).catch(() => {});
  await run(LSREGISTER, ['-f', bundle]).catch(() => {});
  try { fs.writeFileSync(mark, JSON.stringify({ build: key, at: new Date().toISOString() })); } catch { /* tenta na próxima abertura */ }
  return 'registered';
}

module.exports = { applyAppIcon, refreshInstalledIcon, ownBundlePath, APP_ID, DEV_ICON, LSREGISTER, ICON_MARK };
