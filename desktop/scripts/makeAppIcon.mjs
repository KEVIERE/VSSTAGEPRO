// Gera os ícones do programa a partir de build/icon.png (1024 px), iguais em todas as versões:
//
//   build/icon.icns        Mac Apple Silicon, Intel e Catalina (app, Dock, Finder e volume do .dmg)
//   build/icon.ico         Windows (programa, barra de tarefas, atalho e instalador)
//   build/project-file.ico Windows, arquivos de projeto .vss/.vsc (de project-file-transparent.png)
//
// O ICNS leva os 10 tamanhos da Apple (16 a 1024, com os de tela comum que o conversor do
// electron-builder não grava). O ICO leva 16 a 256: até 128 em BMP, que qualquer parte do
// Windows e o instalador NSIS leem; só o 256 em PNG.
//
// Uso: node scripts/makeAppIcon.mjs   (rode de novo sempre que o build/icon.png mudar)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  ICNS_TYPES, ICNS_ORDER, ICO_SIZES, decodePng, encodePng, resize, buildIcns, bmpIconImage, buildIco,
} = require('./appIconFormats.cjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.join(here, '..', 'build');

function loadSquare(file) {
  const png = fs.readFileSync(file);
  const img = decodePng(png);
  if (img.width !== img.height || img.width < 1024) {
    throw new Error(`${path.basename(file)} precisa ser quadrado e ter 1024 px (tem ${img.width}x${img.height})`);
  }
  return { png, img: img.width === 1024 ? img : resize(img, 1024) };
}

function pngAt(source, px) {
  // 1024: o próprio build/icon.png, byte a byte (o teste confere que o ICNS não ficou velho)
  if (px === 1024 && decodePng(source.png).width === 1024) return source.png;
  return encodePng(resize(source.img, px));
}

export function makeIcns(source) {
  const cache = new Map();
  const at = (px) => {
    if (!cache.has(px)) cache.set(px, pngAt(source, px));
    return cache.get(px);
  };
  return buildIcns(ICNS_ORDER.map((type) => ({ type, data: at(ICNS_TYPES[type]) })));
}

export function makeIco(source) {
  return buildIco(ICO_SIZES.map((px) => {
    const small = px === source.img.width ? source.img : resize(source.img, px);
    return { width: px, height: px, data: px >= 256 ? encodePng(small) : bmpIconImage(small) };
  }));
}

export function sourceFrom(file) {
  return loadSquare(file);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = loadSquare(path.join(buildDir, 'icon.png'));
  fs.writeFileSync(path.join(buildDir, 'icon.icns'), makeIcns(app));
  fs.writeFileSync(path.join(buildDir, 'icon.ico'), makeIco(app));
  const projectPng = path.join(buildDir, 'project-file-transparent.png');
  if (fs.existsSync(projectPng)) fs.writeFileSync(path.join(buildDir, 'project-file.ico'), makeIco(loadSquare(projectPng)));
  console.log('✓ icon.icns (16 a 1024 px), icon.ico e project-file.ico (16 a 256 px)');
}
