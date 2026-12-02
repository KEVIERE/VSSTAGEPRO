// Velocidade deste computador na separação: mede uma vez (speedTest.py), guarda e responde na hora depois.
// Nunca mede com uma separação rodando ou a música tocando, e sai da frente se uma separação começa.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stems = require('./stemSeparatorLocal');
const advancedModel = require('./advancedModel');

const VERSION = 1;
// soma dos limites dos dois testes de placa (aiDevice.py) com folga para a medição
const LIMIT_MS = 10 * 60_000;

function cacheFile() {
  try {
    const { app } = require('electron');
    if (app?.getPath) return path.join(app.getPath('userData'), 'ia-velocidade.json');
  } catch { /* fora do Electron */ }
  return path.join(os.homedir(), '.vs-ia-velocidade.json');
}

/** Nome do computador para a tela: processador, núcleos e memória. */
function computer() {
  const cpus = os.cpus() || [];
  const cpu = (cpus[0]?.model || 'processador').replace(/\((R|TM)\)/gi, '').replace(/\s+(CPU|Processor)\b/gi, '').replace(/\s*@.*$/, '').replace(/\s+/g, ' ').trim();
  return { cpu, threads: cpus.length, ramGb: Math.round(os.totalmem() / 2 ** 30) };
}

function key() {
  const c = computer();
  // com o modelo do Avançado baixado a medida do chip M é a de verdade: mede de novo
  return [VERSION, c.cpu, c.threads, c.ramGb, os.release(), advancedModel.isReady() ? 'modelo' : ''].join('|');
}

function cached() {
  try {
    const saved = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    return saved.key === key() ? saved.speed : null;
  } catch { return null; }
}

/** Lê a linha do speedTest.py; null se não veio ou veio sem sentido. */
function parse(text) {
  const m = /VS_VELOCIDADE (\{.*\})/.exec(text);
  if (!m) return null;
  try {
    const s = JSON.parse(m[1]);
    return s.demucs > 0 && s.advanced > 0 ? s : null;
  } catch { return null; }
}

let running = null;
let proc = null;

/** Para a medição (vai começar uma separação, ou o programa vai fechar). */
function stop() {
  if (proc) stems._killTree(proc);
}

async function measure() {
  const runner = await stems._findDemucsRunner();
  const script = path.join(__dirname, 'speedTest.py').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  if (!runner || runner.type !== 'python' || !fs.existsSync(script)) return null;
  const args = [script];
  if (advancedModel.isReady()) args.push('-m', advancedModel.homeDir());
  return new Promise((resolve) => {
    let text = '';
    proc = spawn(runner.path, args, {
      // grupo próprio: parar leva junto os testes que ele abriu
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...(stems.AI_DEVICE_STATE ? { VS_AI_DEVICE_STATE: stems.AI_DEVICE_STATE } : {}), ...(runner.torchHome ? { TORCH_HOME: runner.torchHome } : {}) },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* segue na normal */ }
    const timer = setTimeout(stop, LIMIT_MS);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => { text += d; });
    const done = () => { clearTimeout(timer); proc = null; resolve(parse(text)); };
    proc.on('error', done);
    proc.on('close', done);
  });
}

/** A velocidade guardada, ou mede agora. null: não deu (a tela fica sem a estimativa). */
async function speed(canMeasure) {
  const have = cached();
  if (have) return { ...have, computer: computer() };
  if (!canMeasure()) return { computer: computer() };
  if (!running) {
    running = measure().then((s) => {
      // medida provisória (placa do Mac Intel ainda sem teste): vale agora, mas mede de novo depois da primeira separação
      if (s && !s.provisional) { try { fs.writeFileSync(cacheFile(), JSON.stringify({ key: key(), speed: s })); } catch { /* mede de novo na próxima */ } }
      return s;
    }).finally(() => { running = null; });
  }
  const s = await running;
  return { ...(s || {}), computer: computer() };
}

module.exports = { speed, stop, computer, _parse: parse };
