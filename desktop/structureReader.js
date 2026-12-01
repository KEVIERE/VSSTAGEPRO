// Leitor de estrutura (regiões automáticas): a IA All-In-One ouve a música no próprio computador e
// diz onde cada parte começa e que tipo de parte é. Roda no Python do motor de IA embutido no
// instalador (structureReader.py), sem internet e sem custo; os pesos (11 MB) vão no instalador.
// Uma análise por vez; o play cancela, para o show nunca disputar o processador com a IA.
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MANIFEST = require('./structure-model.json');
/** Separar a voz leva uns 2 min num M2 para 3,5 min de música; num Intel antigo, bem mais. */
const TIMEOUT_MS = 30 * 60_000;
const IS_WIN = process.platform === 'win32';
/** Onde o aiDevice.py guarda se a placa de vídeo serve (o mesmo arquivo da separação). */
const AI_DEVICE_STATE = path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Application Support/VS Stage' : '.vsstage', 'ia-dispositivo.json');

const STEM_NAMES = ['bass', 'drums', 'other', 'vocals'];
let child = null;
let canceled = false;
/** Cancelou antes de o leitor abrir: a análise que está se preparando nem começa. */
let preparing = 0;
let current = null;
let supportedCache = null;

/** O motor de IA embutido: o Python e a pasta dos pesos. Em desenvolvimento, VS_STRUCTURE_PYTHON. */
function engine() {
  if (process.env.VS_STRUCTURE_PYTHON) {
    return { python: process.env.VS_STRUCTURE_PYTHON, weights: process.env.VS_STRUCTURE_WEIGHTS || '', torchHome: process.env.TORCH_HOME || '' };
  }
  const roots = [
    process.resourcesPath ? path.join(process.resourcesPath, 'ai-engine') : null,
    path.join(__dirname, 'ai-engine'),
  ].filter(Boolean);
  for (const root of roots) {
    const python = IS_WIN ? path.join(root, 'python', 'python.exe') : path.join(root, 'python', 'bin', 'python3');
    if (fs.existsSync(python)) return { python, weights: path.join(root, MANIFEST.folder), torchHome: path.join(root, 'torch-cache') };
  }
  return null;
}

function script() {
  // dentro do app.asar o Python não abre o arquivo: ele vai desempacotado (asarUnpack)
  return path.join(__dirname, 'structureReader.py').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

function weightsReady(dir) {
  return !!dir && MANIFEST.files.every((f) => {
    try { return fs.statSync(path.join(dir, f.path)).size === f.size; } catch { return false; }
  });
}

/** Ambiente mínimo do Python: no Windows ele precisa do SYSTEMROOT e do PATH do sistema. */
function pythonEnv(eng) {
  const base = IS_WIN ? { ...process.env } : { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.homedir(), TMPDIR: os.tmpdir() };
  return { ...base, TORCH_HOME: eng.torchHome, HF_HUB_OFFLINE: '1', VS_AI_DEVICE_STATE: AI_DEVICE_STATE };
}

/** Este computador tem o motor com o leitor de estrutura? Instaladores antigos não têm. */
function supported() {
  if (supportedCache) return supportedCache;
  const eng = engine();
  if (!eng || !fs.existsSync(script()) || !weightsReady(eng.weights)) {
    console.log('[estrutura] sem motor de IA, sem o script ou sem os pesos neste programa');
    return (supportedCache = Promise.resolve(false));
  }
  supportedCache = new Promise((resolve) => {
    const check = 'import importlib.util as u, sys\nsys.exit(0 if all(u.find_spec(m) for m in ("allin1_infer", "madmom_infer", "omegaconf", "scipy", "demucs")) else 1)';
    const p = spawn(eng.python, ['-I', '-c', check], { stdio: 'ignore', env: pythonEnv(eng) });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* já saiu */ } }, 60_000);
    p.on('error', () => { clearTimeout(timer); resolve(false); });
    p.on('close', (code) => {
      clearTimeout(timer);
      console.log(`[estrutura] ${code === 0 ? 'pronto' : 'motor sem o leitor de estrutura'} (${eng.python})`);
      resolve(code === 0);
    });
  });
  return supportedCache;
}

async function status() {
  return {
    stems: true,
    supported: await supported(),
    busy: !!child,
    progress: child && current ? { stage: current.stage, pct: current.pct, elapsed: Math.round((Date.now() - current.startedAt) / 1000) } : null,
  };
}

/**
 * Lê a estrutura de uma música.
 * @param {ArrayBuffer|Buffer|object} wav  a música inteira em WAV (a banda com a voz guia), ou as quatro
 *   faixas já separadas: { bass, drums, other, vocals }, cada uma em WAV
 * @returns {Promise<{model: object, seconds: number} | {why: string}>}
 */
async function analyze(wav) {
  canceled = false;
  preparing++;
  try {
    if (!(await supported())) return { why: 'unsupported' };
    // a anterior acabou de ser cancelada e ainda está fechando
    for (let i = 0; child && i < 30; i++) await new Promise((r) => setTimeout(r, 100));
    if (child) return { why: 'busy' };
    if (canceled) return { why: 'canceled' };
  } finally {
    preparing--;
  }
  const eng = engine();
  current = { stage: 'load', pct: 0, startedAt: Date.now() };
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-estrutura-'));
  const input = path.join(workDir, 'musica.wav');
  const output = path.join(workDir, 'estrutura.json');
  try {
    // as faixas já separadas (VS criado pela IA): pula a separação, que é quase todo o tempo
    const stems = wav && !ArrayBuffer.isView(wav) && !(wav instanceof ArrayBuffer) && wav.vocals ? wav : null;
    if (stems) for (const name of STEM_NAMES) await fsp.writeFile(path.join(workDir, `${name}.wav`), Buffer.from(stems[name]));
    else await fsp.writeFile(input, Buffer.from(wav));
    if (canceled) return { why: 'canceled' };
    const reply = await new Promise((resolve) => {
      let out = '';
      let pending = '';
      const p = spawn(eng.python, ['-I', script(), ...(stems ? ['--stems', workDir] : ['--in', input]), '--weights', eng.weights, '--out', output], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: pythonEnv(eng),
      });
      child = p;
      const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* já saiu */ } }, TIMEOUT_MS);
      p.stdout.on('data', (c) => {
        const text = c.toString();
        out = (out + text).slice(-20000);
        pending += text;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('{"progress"')) continue;
          try {
            const msg = JSON.parse(line);
            current = { ...current, stage: msg.progress, pct: typeof msg.pct === 'number' ? msg.pct : current.pct };
          } catch { /* linha quebrada */ }
        }
      });
      p.stderr.on('data', (c) => { out = (out + c.toString()).slice(-20000); });
      p.on('error', () => { clearTimeout(timer); resolve({ ok: false, error: 'Não foi possível abrir o leitor de estrutura.' }); });
      p.on('close', () => {
        clearTimeout(timer);
        const line = out.trim().split('\n').reverse().find((l) => l.trim().startsWith('{"ok"'));
        if (!line) { console.log('[estrutura] parou sem responder:', out.slice(-2000)); resolve({ ok: false, error: 'O leitor de estrutura parou sem responder.' }); return; }
        try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, error: 'O leitor de estrutura respondeu algo inesperado.' }); }
      });
    });
    if (canceled) return { why: 'canceled' };
    if (!reply.ok) { console.log('[estrutura] falhou:', reply.error); return { why: reply.error || 'failed' }; }
    const model = JSON.parse(await fsp.readFile(output, 'utf8'));
    console.log(`[estrutura] leu a música em ${reply.seconds ?? '?'} s`);
    return { model, seconds: reply.seconds ?? null };
  } catch (err) {
    return { why: canceled ? 'canceled' : err instanceof Error ? err.message : String(err) };
  } finally {
    child = null;
    current = null;
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function cancel() {
  if (!child) {
    // ainda abrindo (ou gravando o áudio): marca, e ela para antes de começar
    canceled = preparing > 0 || !!current;
    return canceled;
  }
  canceled = true;
  try { child.kill('SIGKILL'); } catch { /* já saiu */ }
  return true;
}

/** A música começou a tocar: a análise para (o show não disputa o processador). */
function setPlaying(playing) {
  if (playing) cancel();
}

module.exports = { status, analyze, cancel, setPlaying, MANIFEST, weightsReady };
