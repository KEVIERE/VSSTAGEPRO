// Ícone do programa igual em todas as versões: Mac Apple Silicon, Intel, Catalina e Windows.
// Os ícones saem de desktop/build/icon.png (npm --prefix desktop run app-icon) e o CI confere o
// ícone dentro de cada instalador antes de publicar (desktop/scripts/checkAppIcon.cjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const desk = (p) => path.join(root, 'desktop', p);
const fmt = require('../desktop/scripts/appIconFormats.cjs');
const check = require('../desktop/scripts/checkAppIcon.cjs');
const { applyAppIcon, refreshInstalledIcon, ownBundlePath, APP_ID, LSREGISTER, ICON_MARK } = require('../desktop/appIcon.js');
const pkg = JSON.parse(fs.readFileSync(desk('package.json'), 'utf8'));

const iconPng = fs.readFileSync(desk('build/icon.png'));
const icns = fs.readFileSync(desk('build/icon.icns'));
const ico = fs.readFileSync(desk('build/icon.ico'));

test('icon.icns tem os 10 tamanhos da Apple, inclusive 16 e 32 de tela comum', () => {
  const entries = fmt.parseIcns(icns);
  assert.deepEqual(entries.map((e) => e.type), fmt.ICNS_ORDER);
  for (const { type, data } of entries) {
    const size = fmt.pngSize(data);
    assert.ok(size, `${type} em PNG`);
    assert.equal(size.width, fmt.ICNS_TYPES[type], `${type} com ${fmt.ICNS_TYPES[type]} px`);
    assert.equal(size.height, fmt.ICNS_TYPES[type]);
  }
  assert.ok(entries.find((e) => e.type === 'ic10').data.equals(iconPng), 'o 1024 é o próprio build/icon.png: rode npm --prefix desktop run app-icon se o ícone mudar');
});

test('icon.ico do Windows: 16 a 256 px, até 128 em BMP e o 256 em PNG', () => {
  const images = fmt.parseIco(ico);
  assert.deepEqual(images.map((im) => im.width), fmt.ICO_SIZES);
  for (const im of images) {
    assert.equal(im.width, im.height);
    assert.equal(im.bpp, 32);
    if (im.width < 256) {
      assert.equal(im.png, false, `${im.width} px em BMP`);
      assert.equal(im.data.readUInt32LE(0), 40);
      assert.equal(im.data.readInt32LE(4), im.width);
      assert.equal(im.data.readInt32LE(8), im.width * 2, 'altura dobrada (cor + máscara)');
      assert.equal(im.data.length, 40 + im.width * im.width * 4 + Math.ceil(im.width / 32) * 4 * im.width);
    } else {
      assert.equal(im.png, true);
      assert.deepEqual(fmt.pngSize(im.data), { width: 256, height: 256 });
    }
  }
  const proj = fmt.parseIco(fs.readFileSync(desk('build/project-file.ico')));
  assert.deepEqual(proj.map((im) => im.width), fmt.ICO_SIZES, 'arquivo de projeto .vss/.vsc no Windows');
});

test('icon.ico e icon.icns saem do build/icon.png atual (não ficaram velhos)', () => {
  const src = fmt.decodePng(iconPng);
  const small = fmt.resize(src, 32);
  const bmp = fmt.parseIco(ico).find((im) => im.width === 32).data;
  const want = fmt.bmpIconImage(small);
  assert.ok(bmp.equals(want), 'ICO de 32 px igual ao build/icon.png reduzido: rode npm --prefix desktop run app-icon');
  const icp5 = fmt.decodePng(fmt.parseIcns(icns).find((e) => e.type === 'icp5').data);
  assert.ok(icp5.rgba.equals(small.rgba), 'ICNS de 32 px igual ao build/icon.png reduzido');
});

test('PNG: o que a gente grava a gente lê igual', () => {
  const img = { width: 3, height: 2, rgba: Buffer.from([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]) };
  const back = fmt.decodePng(fmt.encodePng(img));
  assert.equal(back.width, 3);
  assert.equal(back.height, 2);
  assert.ok(back.rgba.equals(img.rgba));
});

test('electron-builder: Mac, instalador .dmg e Windows apontam os ícones gerados', () => {
  const b = pkg.build;
  assert.equal(b.mac.icon, 'build/icon.icns', 'Apple Silicon, Intel e Catalina usam o mesmo ICNS completo');
  assert.equal(b.dmg.icon, 'build/icon.icns', 'o volume do .dmg precisa de ICNS (com PNG o .VolumeIcon.icns saía PNG)');
  assert.equal(b.win.icon, 'build/icon.ico');
  // Instalador do Windows: sem installerIcon o electron-builder já usa o win.icon (NsisTarget.js,
  // MUI_ICON). uninstallerIcon trocaria o DisplayIcon de "Aplicativos instalados" e
  // installerHeaderIcon mudaria a janela do instalador, sem nenhum dos dois mudar o ícone do
  // programa e sem um instalador NSIS montado para provar: ficam de fora.
  for (const key of ['installerIcon', 'uninstallerIcon', 'installerHeaderIcon']) {
    assert.equal(b.nsis[key], undefined, `nsis.${key} fica no padrão (o win.icon)`);
  }
  for (const f of [b.mac.icon, b.win.icon]) assert.ok(fs.existsSync(desk(f)), `${f} existe`);
  assert.equal(pkg.scripts['app-icon'], 'node scripts/makeAppIcon.mjs');
});

test('o CI confere o ícone de todas as versões antes de publicar', () => {
  const wf = fs.readFileSync(path.join(root, '.github/workflows/mac-installer.yml'), 'utf8');
  const count = (re) => (wf.match(re) || []).length;
  assert.equal(count(/checkAppIcon\.cjs mac "\$MNT\/VS Stage\.app" \.\.\/build\/icon\.icns \|\| \{ hdiutil detach/g), 1, 'Apple Silicon e Intel');
  assert.equal(count(/checkAppIcon\.cjs mac "\$APP" \.\.\/build\/icon\.icns \|\| \{ hdiutil detach/g), 1, 'Catalina');
  assert.equal(count(/checkAppIcon\.cjs volume "\$MNT" \.\.\/build\/icon\.icns \|\| \{ hdiutil detach/g), 2, 'volume dos .dmg');
  assert.match(wf, /\n\s+node \.\.\/scripts\/checkAppIcon\.cjs win "win-unpacked\/VS Stage\.exe" \.\.\/build\/icon\.ico\n/, 'Windows falha sem o ícone');
  assert.match(wf, /checkAppIcon\.cjs setup "\$EXE" \.\.\/build\/icon\.ico \|\| true/);
});

// ---------- conferência (checkAppIcon.cjs) ----------

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vs-icone-'));
}

function fakeApp(iconBytes, extraPlist = '') {
  const app = path.join(tmpDir(), 'VS Stage.app');
  fs.mkdirSync(path.join(app, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>${extraPlist}
</dict></plist>`);
  if (iconBytes) fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'icon.icns'), iconBytes);
  return app;
}

test('Mac: aceita o icon.icns certo e recusa ícone velho, faltando ou catálogo do Electron', () => {
  assert.match(check.checkMac(fakeApp(icns), icns), /Mac ok/);
  assert.throws(() => check.checkMac(fakeApp(null), icns), /falta icon\.icns/);
  // ICNS como o conversor do electron-builder gravava (sem 16 e 32 de tela comum)
  const old = fmt.buildIcns(fmt.parseIcns(icns).filter((e) => e.type !== 'icp4' && e.type !== 'icp5'));
  assert.throws(() => check.checkMac(fakeApp(old), icns), /não tem os tamanhos icp4, icp5/);
  const app = fakeApp(icns, '\n  <key>CFBundleIconName</key>\n  <string>electron</string>');
  fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'Assets.car'), 'x');
  assert.throws(() => check.checkMac(app, icns), /Assets\.car/);
});

test('instalador .dmg: o volume precisa de ICNS de verdade (PNG renomeado não serve)', () => {
  const vol = tmpDir();
  fs.writeFileSync(path.join(vol, '.VolumeIcon.icns'), iconPng);
  assert.throws(() => check.checkVolume(vol, icns), /não é um ICNS válido/);
  fs.writeFileSync(path.join(vol, '.VolumeIcon.icns'), icns);
  assert.match(check.checkVolume(vol, icns), /ok/);
});

/** .exe mínimo (PE32+) com um grupo de ícones nos recursos, como o rcedit grava. */
function fakeExe(images) {
  const VA = 0x1000;
  const RAW = 0x200;
  const n = images.length;
  // árvore: raiz -> tipo -> nome -> idioma -> dado
  const dir = (count) => 16 + count * 8;
  let off = 0;
  const root = off; off += dir(2);
  const typeIcon = off; off += dir(n);
  const typeGroup = off; off += dir(1);
  const langIcon = []; for (let i = 0; i < n; i++) { langIcon.push(off); off += dir(1); }
  const langGroup = off; off += dir(1);
  const dataIcon = []; for (let i = 0; i < n; i++) { dataIcon.push(off); off += 16; }
  const dataGroup = off; off += 16;
  const group = Buffer.alloc(6 + 14 * n);
  group.writeUInt16LE(1, 2);
  group.writeUInt16LE(n, 4);
  images.forEach((im, i) => {
    const o = 6 + i * 14;
    group[o] = im.width >= 256 ? 0 : im.width;
    group[o + 1] = im.height >= 256 ? 0 : im.height;
    group.writeUInt16LE(1, o + 4);
    group.writeUInt16LE(32, o + 6);
    group.writeUInt32LE(im.data.length, o + 8);
    group.writeUInt16LE(i + 1, o + 12);
  });
  const blobs = [];
  const blobAt = (buf) => { const at = off; blobs.push([at, buf]); off += buf.length + ((8 - (buf.length % 8)) % 8); return at; };
  const iconAt = images.map((im) => blobAt(im.data));
  const groupAt = blobAt(group);
  const rsrc = Buffer.alloc(off);
  const writeDir = (at, entries) => {
    rsrc.writeUInt16LE(entries.length, at + 14);
    entries.forEach(([id, target, isDir], i) => {
      rsrc.writeUInt32LE(id, at + 16 + i * 8);
      rsrc.writeUInt32LE(((isDir ? 0x80000000 : 0) | target) >>> 0, at + 16 + i * 8 + 4);
    });
  };
  writeDir(root, [[3, typeIcon, true], [14, typeGroup, true]]);
  writeDir(typeIcon, images.map((_, i) => [i + 1, langIcon[i], true]));
  writeDir(typeGroup, [[1, langGroup, true]]);
  images.forEach((_, i) => writeDir(langIcon[i], [[1033, dataIcon[i], false]]));
  writeDir(langGroup, [[1033, dataGroup, false]]);
  const writeData = (at, blob, size) => { rsrc.writeUInt32LE(VA + blob, at); rsrc.writeUInt32LE(size, at + 4); };
  images.forEach((im, i) => writeData(dataIcon[i], iconAt[i], im.data.length));
  writeData(dataGroup, groupAt, group.length);
  for (const [at, buf] of blobs) buf.copy(rsrc, at);

  const head = Buffer.alloc(RAW);
  head.write('MZ', 0, 'ascii');
  head.writeUInt32LE(0x40, 0x3c);
  head.write('PE\0\0', 0x40, 'binary');
  head.writeUInt16LE(0x8664, 0x44);
  head.writeUInt16LE(1, 0x46); // uma seção
  head.writeUInt16LE(240, 0x54); // cabeçalho opcional do PE32+
  const opt = 0x58;
  head.writeUInt16LE(0x20b, opt);
  head.writeUInt32LE(16, opt + 108);
  head.writeUInt32LE(VA, opt + 112 + 16); // diretório de recursos
  head.writeUInt32LE(rsrc.length, opt + 112 + 20);
  const sec = opt + 240;
  head.write('.rsrc', sec, 'ascii');
  head.writeUInt32LE(rsrc.length, sec + 8);
  head.writeUInt32LE(VA, sec + 12);
  head.writeUInt32LE(rsrc.length, sec + 16);
  head.writeUInt32LE(RAW, sec + 20);
  return Buffer.concat([head, rsrc]);
}

test('Windows: lê o ícone de dentro do .exe e recusa o do Electron', () => {
  const ours = fmt.parseIco(ico);
  const dirTmp = tmpDir();
  const good = path.join(dirTmp, 'VS Stage.exe');
  fs.writeFileSync(good, fakeExe(ours));
  const { groups, icons } = fmt.exeIcons(fs.readFileSync(good));
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].entries.map((e) => e.width), fmt.ICO_SIZES);
  assert.equal(icons.size, ours.length);
  assert.match(check.checkWin(good, ico), /Windows ok/);
  assert.match(check.checkSetup(good, ico), /ok/);

  // o Electron vem com 16, 32, 48 e 256 próprios
  const electron = path.join(dirTmp, 'electron.exe');
  const other = (w) => ({ width: w, height: w, data: Buffer.alloc(64 + w, 7) });
  fs.writeFileSync(electron, fakeExe([other(16), other(32), other(48), other(256)]));
  assert.throws(() => check.checkWin(electron, ico), /16,32,48,256/);
  assert.throws(() => check.checkSetup(electron, ico), /sem o ícone/);

  // mesmos tamanhos, imagem diferente (ícone velho)
  const stale = path.join(dirTmp, 'velho.exe');
  fs.writeFileSync(stale, fakeExe(ours.map((im) => (im.width === 48 ? { ...im, data: Buffer.alloc(im.data.length, 1) } : im))));
  assert.throws(() => check.checkWin(stale, ico), /48 px/);
});

test('conferência pela linha de comando: sai com 1 e anota o erro para o GitHub', () => {
  const log = [];
  const orig = console.log;
  console.log = (m) => log.push(m);
  try {
    assert.equal(check.main(['mac', fakeApp(null), desk('build/icon.icns')]), 1);
    assert.equal(check.main(['mac', fakeApp(icns), desk('build/icon.icns')]), 0);
    assert.equal(check.main(['nada']), 2);
  } finally {
    console.log = orig;
  }
  assert.match(log[0], /^::error::Mac: falta icon\.icns/);
});

// ---------- programa aberto ----------

test('Windows: a barra de tarefas usa o mesmo id do atalho do instalador', () => {
  assert.equal(APP_ID, pkg.build.appId);
  const calls = [];
  const app = { isPackaged: true, setAppUserModelId: (id) => calls.push(id) };
  assert.equal(applyAppIcon(app, null, 'win32'), 'win-id');
  assert.deepEqual(calls, ['com.vsstage.app']);
});

test('programa de teste no Mac: o Dock mostra o ícone do VS Stage, não o do Electron', () => {
  const set = [];
  const img = { isEmpty: () => false };
  const nativeImage = { createFromPath: (p) => { set.push(p); return img; } };
  const dev = { isPackaged: false, dock: { setIcon: (i) => set.push(i) } };
  assert.equal(applyAppIcon(dev, nativeImage, 'darwin'), 'dock');
  assert.equal(set[0], desk('build/icon.png'));
  assert.equal(set[1], img);
  // instalado: o Dock já usa o icon.icns do .app
  const installed = { isPackaged: true, dock: { setIcon: () => assert.fail('não mexe no instalado') } };
  assert.equal(applyAppIcon(installed, nativeImage, 'darwin'), null);
});

test('abertura: uma falha do ícone nunca impede a janela de abrir (todas as versões)', () => {
  const main = fs.readFileSync(desk('main.js'), 'utf8');
  // antes da primeira janela, dentro de try: sem o appIcon.js (ou com erro nele) a janela abre e
  // o problema vai para o registro
  assert.match(main, /try \{\n\s+require\('\.\/appIcon'\)\.applyAppIcon\(app, require\('electron'\)\.nativeImage\);\n\s+\} catch \(e\) \{\n\s+problemLog\.record\('erro_principal', `O ícone do programa não carregou: \$\{e\?\.message \|\| e\}`, \{ onde: 'icone' \}\);\n\s+\}\n\s+createSplash\(\);/);
  // registro do .app instalado: depois das janelas, em segundo plano e também dentro de try
  const at = main.indexOf("require('./appIcon').refreshInstalledIcon(app)");
  assert.ok(at > main.indexOf('createWindow();\n'), 'depois das janelas');
  assert.match(main, /setTimeout\(\(\) => \{\n\s+try \{ require\('\.\/appIcon'\)\.refreshInstalledIcon\(app\)\.catch\(\(\) => \{\}\); \} catch \{ \/\* só visual \*\/ \}\n\s+\}, 10_000\)\.unref\?\.\(\);/);
  // nenhuma outra chamada ao appIcon fora de try
  const calls = main.match(/require\('\.\/appIcon'\)/g) || [];
  assert.equal(calls.length, 2);
});

test('atualização no Mac: o ícone do app novo é registrado na hora', () => {
  const su = fs.readFileSync(desk('selfUpdate.js'), 'utf8');
  assert.match(su, /await execFileAsync\('mv', \[stagedApp, currentAppPath\]\);[\s\S]*?await refreshAppIcon\(currentAppPath\);\n\s+onProgress\(1\);/);
  assert.match(su, /execFileAsync\('touch', \[appPath\]\)\.catch/);
  assert.match(su, /LaunchServices\.framework\/Support\/lsregister/);
});

/** App empacotado de mentira, com o build-info.json do CI. */
function packagedApp({ appPath = '/Applications/VS Stage.app/Contents/Resources/app.asar', version = '1.2.60', build = 412 } = {}) {
  const res = tmpDir();
  if (build != null) fs.writeFileSync(path.join(res, 'build-info.json'), JSON.stringify({ build }));
  const userData = tmpDir();
  return { app: { isPackaged: true, getAppPath: () => appPath, getVersion: () => version }, res, userData };
}

test('Mac instalado: o programa novo registra o próprio .app na primeira abertura de cada versão', async () => {
  const runs = [];
  const run = async (cmd, args) => { runs.push([cmd, ...args]); return { stdout: '' }; };
  const { app, res, userData } = packagedApp();
  const opts = { platform: 'darwin', resourcesPath: res, userData, run };
  assert.equal(await refreshInstalledIcon(app, opts), 'registered');
  assert.deepEqual(runs, [
    ['touch', '/Applications/VS Stage.app'],
    [LSREGISTER, '-f', '/Applications/VS Stage.app'],
  ]);
  const mark = JSON.parse(fs.readFileSync(path.join(userData, ICON_MARK), 'utf8'));
  assert.equal(mark.build, '1.2.60+412');
  // segunda abertura da mesma versão: nada a fazer
  assert.equal(await refreshInstalledIcon(app, opts), 'same');
  assert.equal(runs.length, 2);
  // atualizou (outro build da mesma versão também conta): registra de novo
  fs.writeFileSync(path.join(res, 'build-info.json'), JSON.stringify({ build: 413 }));
  assert.equal(await refreshInstalledIcon(app, opts), 'registered');
  assert.equal(runs.length, 4);
});

test('Mac instalado: falha do touch ou do lsregister não derruba nada e não trava a próxima vez', async () => {
  const { app, res, userData } = packagedApp({ build: null });
  const run = async () => { throw new Error('Operation not permitted'); };
  assert.equal(await refreshInstalledIcon(app, { platform: 'darwin', resourcesPath: res, userData, run }), 'registered');
  assert.equal(JSON.parse(fs.readFileSync(path.join(userData, ICON_MARK), 'utf8')).build, '1.2.60+0');
  // sem pasta de dados gravável: segue sem marca e tenta de novo na próxima abertura
  const gone = path.join(tmpDir(), 'nao-existe');
  assert.equal(await refreshInstalledIcon(app, { platform: 'darwin', resourcesPath: res, userData: gone, run }), 'registered');
});

test('registro do ícone: não roda no teste, no Windows, de dentro do .dmg nem em cópia isolada', async () => {
  const run = () => assert.fail('não registra');
  const base = packagedApp();
  const opts = { platform: 'darwin', resourcesPath: base.res, userData: base.userData, run };
  assert.equal(await refreshInstalledIcon({ ...base.app, isPackaged: false }, opts), null);
  assert.equal(await refreshInstalledIcon(base.app, { ...opts, platform: 'win32' }), null);
  for (const appPath of [
    '/Volumes/VS Stage 1.2.60 arm64/VS Stage.app/Contents/Resources/app.asar',
    '/private/var/folders/x/T/AppTranslocation/ABC/d/VS Stage.app/Contents/Resources/app.asar',
    '/Users/jc/projeto/desktop',
  ]) {
    assert.equal(await refreshInstalledIcon(packagedApp({ appPath }).app, opts), null, appPath);
  }
  assert.equal(ownBundlePath('/Applications/VS Stage.app/Contents/Resources/app.asar'), '/Applications/VS Stage.app');
  assert.equal(fs.existsSync(path.join(base.userData, ICON_MARK)), false);
});
