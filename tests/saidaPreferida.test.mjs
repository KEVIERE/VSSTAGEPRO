// Saída preferida: desligou, o som vai para o computador; ligou de novo, volta sozinho para ela,
// até com música tocando. Roda o audioOutput.ts de verdade com placa, motor e store falsos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SRC = new URL('../src/lib/audioOutput.ts', import.meta.url);

async function montar() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saida-pref-'));
  fs.writeFileSync(path.join(dir, 'store.mjs'), `
    let st = { audioInterface: null, audioInterfaceConnected: true, playbackError: null, saveTarget: null, projectName: 'P' };
    const subs = [];
    const api = {
      setAudioInterface: (v) => set({ audioInterface: v }),
      setAudioInterfaceConnected: (v) => set({ audioInterfaceConnected: v }),
      setPlaybackError: (v) => set({ playbackError: v }),
    };
    function set(p) { const prev = { ...st }; st = { ...st, ...p }; subs.forEach((f) => f({ ...st, ...api }, { ...prev, ...api })); }
    export const useStore = { getState: () => ({ ...st, ...api }), subscribe: (f) => { subs.push(f); return () => {}; } };
  `);
  fs.writeFileSync(path.join(dir, 'engine.mjs'), `
    export const placa = { lista: [], saida: null, trocas: [] };
    export const audioEngine = {
      enumerateDevices: async () => placa.lista.map((d) => ({ ...d, kind: 'audiooutput' })),
      setOutputDevice: async (id) => { placa.saida = id; placa.trocas.push(id); },
      refreshOutputs: async () => {},
    };
  `);
  fs.writeFileSync(path.join(dir, 'lat.mjs'), `export const engineLatencyHint = () => 'playback';`);
  const code = fs.readFileSync(SRC, 'utf8')
    .replace("'@/store'", JSON.stringify(pathToFileURL(path.join(dir, 'store.mjs')).href))
    .replace("'@/lib/audioEngine'", JSON.stringify(pathToFileURL(path.join(dir, 'engine.mjs')).href))
    .replace("'@/lib/engineLatency'", JSON.stringify(pathToFileURL(path.join(dir, 'lat.mjs')).href));
  const file = path.join(dir, 'audioOutput.ts');
  fs.writeFileSync(file, code);
  const ls = new Map();
  const listeners = new Map();
  globalThis.localStorage = { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k) };
  globalThis.window = {
    dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {},
    setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id),
  };
  globalThis.CustomEvent = class { constructor(t) { this.type = t; } };
  globalThis.AudioContext = class { constructor() { this.destination = { maxChannelCount: 2 }; } async setSinkId() {} async close() {} };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { addEventListener: (t, f) => listeners.set(t, f), removeEventListener: () => {} } },
  });
  const mod = await import(pathToFileURL(file).href);
  const eng = await import(pathToFileURL(path.join(dir, 'engine.mjs')).href);
  const store = await import(pathToFileURL(path.join(dir, 'store.mjs')).href);
  const esperar = () => new Promise((r) => setTimeout(r, 30));
  const mudouLista = async () => { listeners.get('devicechange')?.(); await esperar(); await esperar(); };
  return { mod, placa: eng.placa, store: store.useStore, esperar, mudouLista };
}

const MAC = { deviceId: 'mac', label: 'Alto-falantes do MacBook', groupId: 'g1' };
const SCARLETT = { deviceId: 'sc', label: 'Scarlett 18i20', groupId: 'g2' };
const OUTRA = { deviceId: 'mo', label: 'MOTU M4', groupId: 'g3' };

test('preferida: desligou vai para o computador com aviso; ligou volta sozinha para ela e o aviso some', async () => {
  const { mod, placa, store, esperar, mudouLista } = await montar();
  placa.lista = [MAC, SCARLETT];
  mod.startAudioOutputWatcher();
  await esperar();
  mod.setPreferredAudioInterface('Scarlett 18i20');
  await esperar();
  assert.equal(placa.saida, 'sc');
  assert.equal(store.getState().audioInterface, 'Scarlett 18i20');

  placa.lista = [MAC];
  await mudouLista();
  assert.equal(placa.saida, 'default', 'sem a preferida, o som vai para o computador');
  assert.match(store.getState().playbackError ?? '', /saída preferida "Scarlett 18i20" foi desligada/);

  placa.lista = [MAC, SCARLETT];
  await mudouLista();
  assert.equal(placa.saida, 'sc', 'religou: volta sozinha para a preferida');
  assert.equal(store.getState().playbackError, null);
  assert.equal(store.getState().audioInterfaceConnected, true);
});

test('preferida vale acima da placa salva no projeto quando está ligada', async () => {
  const { mod, placa, store, esperar } = await montar();
  placa.lista = [MAC, SCARLETT, OUTRA];
  store.getState().setAudioInterface('MOTU M4');
  localStorage.setItem('vs_audio_preferred', 'Scarlett 18i20');
  mod.startAudioOutputWatcher();
  await esperar(); await esperar();
  assert.equal(placa.saida, 'sc');
});

test('"Usar" em outra placa com a preferida ligada é respeitado até a preferida ser religada', async () => {
  const { mod, placa, store, esperar, mudouLista } = await montar();
  placa.lista = [MAC, SCARLETT, OUTRA];
  localStorage.setItem('vs_audio_preferred', 'Scarlett 18i20');
  mod.startAudioOutputWatcher();
  await esperar(); await esperar();
  assert.equal(placa.saida, 'sc');
  // o dono escolhe a MOTU à mão (o que a janela faz no botão Usar)
  placa.saida = 'mo';
  mod.markAudioInterfaceApplied('mo');
  mod.rememberAudioInterface('MOTU M4');
  store.getState().setAudioInterface('MOTU M4');
  await esperar(); await esperar();
  assert.equal(placa.saida, 'mo', 'não volta sozinho para a preferida logo depois do Usar');
  // a preferida é desligada e ligada de novo: aí ela reassume
  placa.lista = [MAC, OUTRA];
  await mudouLista();
  assert.equal(placa.saida, 'mo', 'sem a preferida, fica na escolhida à mão');
  placa.lista = [MAC, SCARLETT, OUTRA];
  await mudouLista();
  assert.equal(placa.saida, 'sc', 'preferida religada reassume');
});

test('desmarcar a preferida não tira a placa em uso', async () => {
  const { mod, placa, esperar } = await montar();
  placa.lista = [MAC, SCARLETT];
  mod.startAudioOutputWatcher();
  mod.setPreferredAudioInterface('Scarlett 18i20');
  await esperar(); await esperar();
  mod.setPreferredAudioInterface(null);
  await esperar(); await esperar();
  assert.equal(placa.saida, 'sc');
  assert.equal(localStorage.getItem('vs_audio_preferred'), null);
});
