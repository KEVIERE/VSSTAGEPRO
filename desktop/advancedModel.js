// Modelo do modo Avançado da separação (advanced-model.json trava tamanho e SHA-256 de cada peça).
//
// O corpo e cada instrumento são arquivos separados: baixam uma vez, um de cada vez, continuam de onde
// pararam e só valem depois de conferidos. Nada é baixado sem a pessoa escolher o modo Avançado ou o
// Separar vozes, que só usa duas peças (VOICE_FILES).
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const https = require('https');
const os = require('os');
const path = require('path');

function manifest() {
  try { return require('./advanced-model.json'); } catch { return null; }
}

function homeDir() {
  if (process.env.VS_ADVANCED_HOME) return process.env.VS_ADVANCED_HOME;
  try {
    const { app } = require('electron');
    if (app?.getPath) return path.join(app.getPath('userData'), 'separador-avancado');
  } catch { /* fora do Electron */ }
  return path.join(os.homedir(), '.vs-separador-avancado');
}

const sizeOf = (file) => { try { return fs.statSync(file).size; } catch { return -1; } };

/** Todas as peças no disco, com o tamanho certo (a conferência do SHA foi feita ao baixar). */
function isReady(m = manifest(), dir = homeDir()) {
  return !!m && m.files.length > 0 && m.files.every((f) => sizeOf(path.join(dir, f.name)) === f.size);
}

const VOICE_FILES = ['corpo.pt', 'back-vocal.pt'];
const picked = (m, only) => (only ? { ...m, files: m.files.filter((f) => only.includes(f.name)) } : m);
const weight = (m) => m.files.reduce((s, f) => s + f.size, 0);

function status() {
  const m = manifest();
  if (!m) return { available: false, ready: false, bytes: 0, voicesReady: false, voicesBytes: 0 };
  const v = picked(m, VOICE_FILES);
  return { available: true, ready: isReady(m), bytes: weight(m), voicesReady: isReady(v), voicesBytes: weight(v) };
}

/** Por que o download falhou, em português. */
function whyFailed(err) {
  const code = err && err.code, msg = String((err && err.message) || err);
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'faltou espaço no disco para baixar o modelo';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'sem permissão para gravar o modelo';
  if (/^http_|peça diferente/.test(msg)) return 'o servidor não entregou o modelo, tente mais tarde';
  return 'não deu para baixar o modelo, confira a internet';
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => hash.update(c)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

function get(url, from, signal, redirects = 0) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'VS-Stage', ...(from > 0 ? { Range: `bytes=${from}-` } : {}) };
    const req = https.get(url, { headers, signal }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
        res.resume();
        const next = new URL(res.headers.location, url);
        if (next.protocol !== 'https:') { reject(new Error('endereço inseguro')); return; }
        get(next.toString(), from, signal, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); reject(new Error(`http_${res.statusCode}`)); return; }
      resolve(res);
    });
    req.on('error', reject);
    req.setTimeout(60_000, () => req.destroy(new Error('sem resposta')));
  });
}

async function fetchFile(url, file, size, signal, onBytes) {
  const part = `${file}.part`;
  let have = Math.max(0, sizeOf(part));
  if (have > size) { await fsp.rm(part, { force: true }); have = 0; }
  if (have < size) {
    const res = await get(url, have, signal);
    if (res.statusCode === 200) have = 0; // servidor não continua: recomeça a peça
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(part, { flags: have > 0 ? 'a' : 'w' });
      let got = have;
      onBytes(got);
      res.on('data', (c) => {
        got += c.length;
        if (got > size) { res.destroy(new Error('peça maior que o esperado')); return; }
        onBytes(got);
      });
      res.on('error', (e) => { out.destroy(); reject(e); });
      out.on('error', (e) => { res.destroy(); reject(e); });
      out.on('finish', resolve);
      res.pipe(out);
    });
  }
  return part;
}

let busy = null;
let busyFor = '';
/** Baixa o que falta. `onProgress(recebido, total)`. Uma vez por vez; `signal` cancela. Devolve a pasta. */
function ensure(onProgress, signal, opts = {}) {
  const key = opts.only ? opts.only.join() : 'tudo';
  if (busy && busyFor === key) return busy;
  // pedido diferente do que está baixando: espera aquele terminar e confere o seu
  const before = busy ? busy.catch(() => {}) : Promise.resolve();
  const mine = before.then(() => run(onProgress, signal, opts)).finally(() => { if (busy === mine) busy = null; });
  busy = mine;
  busyFor = key;
  return mine;
}

async function run(onProgress, signal, opts) {
  const all = opts.manifest || manifest();
  if (!all) throw new Error('o modo Avançado não veio nesta instalação');
  const m = picked(all, opts.only);
  const dir = opts.dir || homeDir();
  await fsp.mkdir(dir, { recursive: true });
  const total = m.files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  for (const f of m.files) {
    const file = path.join(dir, f.name);
    if (sizeOf(file) !== f.size) {
      let part = null;
      for (let attempt = 0; !part; attempt++) {
        try {
          const p = await (opts.fetchFile || fetchFile)(`${m.baseUrl}/${f.name}`, file, f.size, signal, (n) => onProgress?.(done + n, total));
          if (await sha256File(p) !== f.sha256) { await fsp.rm(p, { force: true }); throw new Error('peça diferente da publicada'); }
          part = p;
        } catch (err) {
          if (signal?.aborted || attempt >= 2 || ['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS'].includes(err?.code)) throw err;
          await new Promise((r) => setTimeout(r, opts.retryMs ?? 2000));
        }
      }
      await fsp.rename(part, file);
      onProgress?.(done + f.size, total);
    }
    done += f.size;
  }
  return dir;
}

module.exports = { VOICE_FILES, whyFailed, status, ensure, isReady, homeDir, _run: run };
