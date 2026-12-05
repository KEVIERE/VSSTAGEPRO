#!/usr/bin/env node
'use strict';
// Confere o ícone do VS Stage dentro do que o CI montou, antes de publicar. Falha (sai com 1)
// se o programa saiu com o ícone do Electron, sem ícone ou com um ícone velho.
//
//   node checkAppIcon.cjs mac    "<VS Stage.app>" <build/icon.icns>   app do Mac (Apple Silicon, Intel, Catalina)
//   node checkAppIcon.cjs volume "<ponto de montagem do .dmg>" <build/icon.icns>
//   node checkAppIcon.cjs win    "<VS Stage.exe>" <build/icon.ico>     programa do Windows
//   node checkAppIcon.cjs setup  "<VS-Stage-Setup.exe>" <build/icon.ico> instalador do Windows
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ICNS_ORDER, parseIcns, parseIco, exeIcons } = require('./appIconFormats.cjs');

class IconError extends Error {}
const fail = (msg) => { throw new IconError(msg); };

function readPlist(file) {
  let text = fs.readFileSync(file);
  if (text.subarray(0, 6).toString('ascii') === 'bplist') {
    text = execFileSync('plutil', ['-convert', 'xml1', '-o', '-', file]);
  }
  return text.toString('utf8');
}

function plistString(xml, key) {
  const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(xml);
  return m ? m[1] : null;
}

function checkIcnsFile(file, expected, what) {
  if (!fs.existsSync(file)) fail(`${what}: falta ${path.basename(file)}`);
  const data = fs.readFileSync(file);
  let entries;
  try { entries = parseIcns(data); } catch (e) { fail(`${what}: ${path.basename(file)} não é um ICNS válido (${e.message})`); }
  const types = new Set(entries.map((e) => e.type));
  const missing = ICNS_ORDER.filter((t) => !types.has(t));
  if (missing.length) fail(`${what}: o ícone não tem os tamanhos ${missing.join(', ')}`);
  if (!data.equals(expected)) fail(`${what}: o ícone dentro do app não é o build/icon.icns (ícone do Electron ou velho)`);
}

function checkMac(appPath, expected) {
  const contents = path.join(appPath, 'Contents');
  const xml = readPlist(path.join(contents, 'Info.plist'));
  const iconFile = plistString(xml, 'CFBundleIconFile');
  if (!iconFile) fail('Mac: o Info.plist não diz qual é o ícone (CFBundleIconFile)');
  // O Mac usa o catálogo (Assets.car) no lugar do .icns quando existe CFBundleIconName: se o
  // Electron passar a trazer um, o ícone dele ganharia do nosso.
  const iconName = plistString(xml, 'CFBundleIconName');
  if (iconName && fs.existsSync(path.join(contents, 'Resources', 'Assets.car'))) {
    fail(`Mac: o Info.plist aponta o catálogo Assets.car (CFBundleIconName = ${iconName}), que ganha do icon.icns`);
  }
  const name = iconFile.endsWith('.icns') ? iconFile : `${iconFile}.icns`;
  checkIcnsFile(path.join(contents, 'Resources', name), expected, 'Mac');
  return `Mac ok: CFBundleIconFile = ${iconFile}, ${name} igual ao build/icon.icns (16 a 1024 px)`;
}

function checkVolume(mount, expected) {
  checkIcnsFile(path.join(mount, '.VolumeIcon.icns'), expected, 'Instalador .dmg');
  return 'Instalador .dmg ok: o volume leva o ícone do VS Stage';
}

function icoTable(expected) {
  let images;
  try { images = parseIco(expected); } catch (e) { fail(`o ícone de referência não é um ICO (${e.message})`); }
  if (!images.some((im) => im.width === 256)) fail('o icon.ico não tem a imagem de 256 px');
  return images;
}

function checkWin(exe, expected) {
  const images = icoTable(expected);
  const { groups, icons } = exeIcons(fs.readFileSync(exe));
  if (!groups.length) fail('Windows: o programa não tem ícone nenhum');
  // O primeiro grupo é o que o Explorer, o atalho, o Iniciar e a barra de tarefas mostram.
  const main = groups[0];
  const sizes = (list) => list.map((e) => e.width).sort((a, b) => a - b).join(',');
  if (sizes(main.entries) !== sizes(images)) {
    fail(`Windows: o ícone do programa tem os tamanhos ${sizes(main.entries)}, o icon.ico tem ${sizes(images)} (ícone do Electron?)`);
  }
  for (const entry of main.entries) {
    const want = images.find((im) => im.width === entry.width && im.height === entry.height);
    const got = icons.get(entry.iconId);
    if (!got || !want || !got.equals(want.data)) fail(`Windows: a imagem de ${entry.width} px do programa não é a do icon.ico`);
  }
  return `Windows ok: o programa leva o icon.ico inteiro (${sizes(images)} px)`;
}

function checkSetup(exe, expected) {
  const images = icoTable(expected);
  const { groups, icons } = exeIcons(fs.readFileSync(exe));
  const ours = [...icons.values()].filter((data) => images.some((im) => im.data.equals(data)));
  if (!groups.length || !ours.length) fail('Windows: o instalador saiu sem o ícone do VS Stage');
  return `Instalador do Windows ok: ${ours.length} imagem(ns) do icon.ico no ícone do instalador`;
}

function main(argv) {
  const [mode, target, ref] = argv;
  const checks = { mac: checkMac, volume: checkVolume, win: checkWin, setup: checkSetup };
  if (!checks[mode] || !target || !ref) {
    console.error('uso: checkAppIcon.cjs mac|volume|win|setup <app, volume ou .exe> <ícone de referência>');
    return 2;
  }
  try {
    console.log(checks[mode](target, fs.readFileSync(ref)));
    return 0;
  } catch (e) {
    const msg = e instanceof IconError ? e.message : `não deu para conferir o ícone (${e.message})`;
    // o instalador do Windows só avisa (o CI segue): ver o passo de teste do Windows
    console.log(`${mode === 'setup' ? '::warning::' : '::error::'}${msg}`);
    return 1;
  }
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { main, checkMac, checkVolume, checkWin, checkSetup };
