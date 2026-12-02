// Problemas que só o processo principal vê (o programa fechou sem ser pelo Sair, uma parte dele caiu, erro não
// tratado aqui). Ficam num arquivo até a tela abrir com a conta conectada e mandar ao painel (app-error).
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX = 40;
let dir = null;
let state = {};

const file = (name) => path.join(dir, name);
function readJson(name, fallback) {
  try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { return fallback; }
}
function writeJson(name, value) {
  try { fs.writeFileSync(file(name), JSON.stringify(value)); } catch { /* sem disco: perde o registro */ }
}

/** Guarda um problema para a tela mandar. */
function record(kind, message, detail = {}) {
  if (!dir) return;
  const list = readJson('problemas-pendentes.json', []);
  list.push({ kind, message: String(message).slice(0, 2000), detail: { ...detail, quando: new Date().toISOString() } });
  writeJson('problemas-pendentes.json', list.slice(-MAX));
}

/**
 * Ao abrir: se a marca da sessão anterior ficou (não saiu pelo Sair), o programa fechou sozinho, travou ou foi
 * forçado a fechar. Registra com o que ele estava fazendo.
 */
function start(userData, version) {
  dir = userData;
  const before = readJson('sessao-aberta.json', null);
  // computador reiniciado depois do último sinal (desligou, acabou a bateria): não foi o programa
  const bootAt = Date.now() - os.uptime() * 1000;
  const lastSignal = Date.parse(before?.at ?? before?.startedAt ?? '') || 0;
  const updated = before && before.version && before.version !== version;
  if (before && before.startedAt && !updated && lastSignal > bootAt) {
    const doing = [before.creatingVs && 'criando um VS com IA', before.playing && 'tocando música'].filter(Boolean);
    record('fechou_sozinho', `O programa fechou sem ser pelo Sair${doing.length ? `, ${doing.join(' e ')}` : ''}.`, {
      abriuEm: before.startedAt, ultimoSinal: before.at ?? null, versaoAnterior: before.version ?? null,
      criandoVs: !!before.creatingVs, tocando: !!before.playing,
    });
  }
  state = { startedAt: new Date().toISOString(), version };
  writeJson('sessao-aberta.json', state);
}

/** O que o programa está fazendo agora (vai junto se ele fechar sozinho). */
function setState(patch) {
  if (!dir) return;
  state = { ...state, ...patch, at: new Date().toISOString() };
  writeJson('sessao-aberta.json', state);
}

/** Saída pelo Sair: apaga a marca. */
function cleanExit() {
  if (!dir) return;
  try { fs.rmSync(file('sessao-aberta.json'), { force: true }); } catch { /* fica: a próxima abertura avisa */ }
}

/** Os guardados (ficam no arquivo até a tela confirmar que mandou, com clearPending). */
function takePending() {
  if (!dir) return [];
  const list = readJson('problemas-pendentes.json', []);
  return Array.isArray(list) ? list : [];
}

/** A tela mandou os `count` primeiros: saem do arquivo (os que chegaram depois ficam). */
function clearPending(count) {
  if (!dir) return;
  const list = readJson('problemas-pendentes.json', []);
  const rest = Array.isArray(list) ? list.slice(Math.max(0, count | 0)) : [];
  if (rest.length) writeJson('problemas-pendentes.json', rest);
  else { try { fs.rmSync(file('problemas-pendentes.json'), { force: true }); } catch { /* manda de novo */ } }
}

module.exports = { start, record, setState, cleanExit, takePending, clearPending };
