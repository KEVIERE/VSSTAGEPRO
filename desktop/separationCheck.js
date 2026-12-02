// Antes de criar o VS com IA: este computador aguenta o modo escolhido? Confere o disco livre na pasta de
// trabalho e a memória, e devolve os dados do computador que vão junto quando uma separação dá erro (painel
// de administração, aba "Erros do programa").
//
// Disco sem espaço barra na hora (a separação falharia no meio, depois de muitos minutos). Pouca memória só
// avisa: o Avançado num computador de 8 GB costuma ir, mas fica lento e pode cair.
const fs = require('fs');
const os = require('os');

const GB = 2 ** 30;
const MB = 2 ** 20;

// Rascunho no disco por segundo de música (pasta temporária): as faixas em WAV de 32 bits, a cópia da música
// e, no Avançado, o resultado do modelo de 53 instrumentos (stemAdvanced.py, DISK_PER_SEC).
const DISK_PER_SEC = { playback: 1.2 * MB, padrao: 4 * MB, avancado: 4 * MB + 13_000_000 };
const DISK_FIXED = 300 * MB;
// Memória total abaixo disto: o modo pesa para este computador. O Avançado nos chips M roda pelo motor da
// Apple em 16 bits e cabe em 8 GB; no Windows e no Mac Intel vai pelo processador em 32 bits e pede mais.
const RAM_MIN_GB = { playback: 4, padrao: 6, avancado: 12 };
const appleChip = () => process.platform === 'darwin' && require('./machineArch').machineArch() === 'arm64';

function freeDiskBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch { return null; }
}

function cpuName() {
  const cpus = os.cpus() || [];
  return (cpus[0]?.model || 'processador').replace(/\((R|TM)\)/gi, '').replace(/\s+(CPU|Processor)\b/gi, '').replace(/\s*@.*$/, '').replace(/\s+/g, ' ').trim();
}

/** Dados do computador para o relatório de erro e para a tela. */
function machine(appVersion) {
  const workDir = os.tmpdir();
  const free = freeDiskBytes(workDir);
  return {
    platform: process.platform,
    arch: process.arch,
    os: `${os.type()} ${os.release()}`,
    appVersion: appVersion || '',
    cpu: cpuName(),
    threads: (os.cpus() || []).length,
    ramGb: Math.round(os.totalmem() / GB),
    freeRamGb: Math.round((os.freemem() / GB) * 10) / 10,
    freeDiskGb: free === null ? null : Math.round((free / GB) * 10) / 10,
  };
}

const gb = (bytes) => (bytes / GB).toFixed(1).replace('.', ',');

/**
 * `mode`: 'playback' | 'padrao' | 'avancado'. `durationSec`: tamanho da música. `modelBytes`: o que falta baixar
 * do modelo do Avançado (0 quando já está no computador).
 * Resposta: { ok, block (motivo de não começar) | null, warnings: [], machine }.
 */
function check(mode, durationSec, { appVersion, modelBytes = 0 } = {}) {
  const m = machine(appVersion);
  const kind = DISK_PER_SEC[mode] ? mode : 'padrao';
  const seconds = durationSec > 0 ? durationSec : 300;
  const needDisk = DISK_FIXED + DISK_PER_SEC[kind] * seconds + (kind === 'avancado' ? modelBytes : 0);
  const warnings = [];
  let block = null;
  const free = m.freeDiskGb === null ? null : m.freeDiskGb * GB;
  if (free !== null && free < needDisk) {
    const where = process.platform === 'win32' ? 'no disco C:' : 'no disco do computador';
    block = `Falta espaço ${where}: precisa de ${gb(needDisk)} GB livres e tem ${gb(free)} GB. Libere espaço (Lixeira, Downloads) e tente de novo.`;
  }
  if (m.ramGb < (kind === 'avancado' && appleChip() ? 8 : RAM_MIN_GB[kind])) {
    warnings.push(kind === 'avancado'
      ? `Este computador tem ${m.ramGb} GB de memória: o Avançado pode demorar muito ou parar no meio. O Padrão é bem mais leve.`
      : `Este computador tem ${m.ramGb} GB de memória: feche os outros programas antes de começar.`);
  }
  return { ok: !block, block, warnings, machine: m, needDiskGb: Math.round((needDisk / GB) * 10) / 10 };
}

module.exports = { check, machine };
