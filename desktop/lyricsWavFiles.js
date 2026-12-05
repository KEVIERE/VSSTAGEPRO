// Áudio do leitor de letra chegando em partes. O WAV da faixa Guia tem dezenas de MB (46 MB numa
// música de 4 min) e ia ao principal numa mensagem só: copiar a mensagem segurava a tela de 159 a
// 188 ms por música (medido no Electron 33). Agora a tela manda partes de 1 a 2 MB, cedendo a vez
// entre elas; o principal junta as partes num arquivo temporário e o leitor de letra lê dele.
//
// - lyricsWavBegin: cria o arquivo vazio e devolve o código dele (o caminho nunca vai à tela);
// - lyricsWavPart: acrescenta uma parte, na ordem em que chegou;
// - lyricsTranscribeFile: o leitor lê o arquivo, que sai no fim (também em erro).
// Uma leitura por vez: um envio que ficou pela metade (Play no meio, tela recarregada) sai no
// próximo começo, depois de IDLE_MS sem parte nova ou quando o programa fecha.
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

/** Sem parte nova por este tempo: o envio foi abandonado e o arquivo sai. */
const IDLE_MS = 2 * 60_000;
/** O cabeçalho do WAV é de 32 bits; 2 GB já são mais de 3 h de estéreo a 48 kHz. */
const MAX_BYTES = 2 * 1024 ** 3;

/** Bytes de uma parte vinda pelo IPC (ArrayBuffer, Buffer ou Uint8Array), sem copiar. */
function partBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  throw new Error('lyrics_wav_bad_part');
}

function createLyricsWavFiles({ dir = os.tmpdir(), idleMs = IDLE_MS, maxBytes = MAX_BYTES } = {}) {
  /** código → { file, bytes, chain (gravações na ordem), timer } */
  const files = new Map();

  function forget(id) {
    const entry = files.get(id);
    if (!entry) return null;
    files.delete(id);
    clearTimeout(entry.timer);
    return entry;
  }

  async function remove(entry) {
    await entry.chain.catch(() => {});
    await fsp.rm(entry.file, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }

  function touch(id, entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { void drop(id); }, idleMs);
    entry.timer.unref?.();
  }

  /** Tira o envio e apaga o arquivo. false: o código não existia. */
  async function drop(id) {
    const entry = forget(id);
    if (!entry) return false;
    await remove(entry);
    return true;
  }

  /** Começa um envio: arquivo vazio, só do usuário. Envio anterior pela metade sai antes. */
  async function begin() {
    await Promise.all([...files.keys()].map((id) => drop(id)));
    const id = crypto.randomBytes(16).toString('hex');
    const file = path.join(dir, `vs-letra-${id}.wav`);
    await fsp.writeFile(file, Buffer.alloc(0), { flag: 'wx', mode: 0o600 });
    const entry = { file, bytes: 0, chain: Promise.resolve(), timer: null };
    files.set(id, entry);
    touch(id, entry);
    return id;
  }

  /** Acrescenta uma parte. Devolve quantos bytes o arquivo já tem. */
  async function part(id, data) {
    const entry = files.get(id);
    if (!entry) throw new Error('lyrics_wav_unknown');
    const buf = partBuffer(data);
    if (entry.bytes + buf.length > maxBytes) {
      await drop(id);
      throw new Error('lyrics_wav_too_big');
    }
    entry.bytes += buf.length;
    touch(id, entry);
    // as partes entram na ordem em que chegaram, mesmo se a tela não esperar a anterior
    entry.chain = entry.chain.then(() => fsp.appendFile(entry.file, buf));
    try {
      await entry.chain;
    } catch (err) {
      await drop(id);
      throw err;
    }
    return entry.bytes;
  }

  /**
   * Entrega o arquivo completo a `fn` (caminho) e apaga no fim, também em erro. Código que não
   * existe (envio abandonado e já limpo): `{ why: 'lyrics_wav_unknown' }`, sem chamar `fn`.
   */
  async function withFile(id, fn) {
    const entry = forget(id);
    if (!entry) return { why: 'lyrics_wav_unknown' };
    try {
      await entry.chain;
      return await fn(entry.file);
    } finally {
      await remove(entry);
    }
  }

  /** O programa vai fechar: tudo sai de uma vez. */
  function dropAllSync() {
    for (const id of [...files.keys()]) {
      const entry = forget(id);
      try { fs.rmSync(entry.file, { force: true }); } catch { /* fica no temporário do sistema */ }
    }
  }

  return { begin, part, withFile, drop, dropAllSync, pending: () => files.size };
}

module.exports = { createLyricsWavFiles, IDLE_MS, MAX_BYTES };
