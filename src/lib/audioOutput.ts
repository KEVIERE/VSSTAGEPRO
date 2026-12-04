// Mantém a placa de som escolhida em uso: ela é guardada no projeto e neste computador, e
// volta a ser a saída sozinha ao abrir o programa, ao abrir um projeto e ao ser reconectada.
// Sem isso o roteamento salvo (canais nas saídas 3, 4, 5...) caía no Master sem aviso.
//
// Regra do show:
// - placa salva no projeto conectada → volta para ela e o roteamento salvo vale de novo;
// - placa desconectada → tudo volta para o LR (saídas 1-2) e a tela mostra "Saída padrão";
// - placa conectada de novo → volta sozinha para ela com o roteamento salvo.
import { useStore } from '@/store';
import { audioEngine } from '@/lib/audioEngine';
import { engineLatencyHint } from '@/lib/engineLatency';

const LS_KEY = 'vs_audio_interface';
// Saída preferida deste computador (marcada com a estrela na janela Dispositivo de Áudio).
// Vale acima da placa salva no projeto: ligou a preferida, o som vai para ela na hora, até tocando.
const PREF_KEY = 'vs_audio_preferred';
export const PREFERRED_EVENT = 'vs-preferred-output';
let applied: string | null = null;
let busy = false;
// Pedido que chegou enquanto outro estava em andamento: roda de novo no fim (placa religada não se perde).
let again: 'inicio' | 'projeto' | 'conexao' | null = null;
// Placa que estava fora do ar: só ela interessa quando voltar a aparecer.
let missing: string | null = null;
// Placa escolhida à mão no "Usar" (vale acima da preferida enquanto as duas estão ligadas).
let manualPick: string | null = null;
let preferredWasGone = false;

export function rememberAudioInterface(label: string) {
  try { localStorage.setItem(LS_KEY, label); } catch { /* sem armazenamento: vale só o projeto */ }
  missing = null;
}

/** Nome da saída preferida deste computador, ou null. */
export function preferredAudioInterface(): string | null {
  try { return localStorage.getItem(PREF_KEY); } catch { return null; }
}

/** Marca (ou desmarca, com null) a saída preferida e já aplica: se ela estiver ligada, o som vai para ela. */
export function setPreferredAudioInterface(label: string | null) {
  try {
    if (label) localStorage.setItem(PREF_KEY, label);
    else localStorage.removeItem(PREF_KEY);
  } catch { /* sem armazenamento: vale até fechar */ }
  window.dispatchEvent(new CustomEvent(PREFERRED_EVENT));
  applied = null;
  manualPick = null;
  void syncOutputs('conexao');
}

/** Nome da placa que o projeto (ou este computador) quer usar. */
export function wantedAudioInterface(): string | null {
  const fromProject = useStore.getState().audioInterface;
  if (fromProject && fromProject !== 'default') return fromProject;
  try { return localStorage.getItem(LS_KEY); } catch { return null; }
}

function wanted(): string | null {
  return wantedAudioInterface();
}

function findDevice(devices: MediaDeviceInfo[], name: string | null): MediaDeviceInfo | undefined {
  if (!name || name === 'default') return undefined;
  return devices.find((d) => d.label === name) ?? devices.find((d) => d.deviceId === name);
}

// Tira da tela o aviso de placa desconectada quando ela (ou a preferida) volta.
function clearDisconnectWarning() {
  const msg = useStore.getState().playbackError;
  if (msg && /^A (placa|saída preferida)/.test(msg)) useStore.getState().setPlaybackError(null);
}

// Placa externa de verdade (interface de áudio, mesa digital): tem mais de 2 saídas e não é a
// saída do próprio Mac. É ela que deve entrar sozinha quando o programa abre.
function isExternalInterface(dev: MediaDeviceInfo): boolean {
  if (dev.deviceId === 'default' || dev.deviceId === 'communications') return false;
  if (/^(Default|Comunicações|Communications)\b/i.test(dev.label || '')) return false;
  return true;
}

/** Sem placa salva (ou com a salva desconectada): põe a interface externa conectada como saída. */
async function adoptConnectedInterface(): Promise<string | null> {
  const devices = await audioEngine.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
  const external = devices.filter((d) => isExternalInterface(d) && d.label);
  if (external.length === 0) return null;
  // Grupos do mesmo dispositivo podem expor vários endpoints. Escolhe o que tem mais canais.
  const counts = await Promise.all(external.map(async (dev) => {
    try {
      // só conta os canais, mas pode nascer com música tocando (placa reconectada): bloco do motor
      const ctx = new AudioContext({ latencyHint: engineLatencyHint() });
      const sinkable = ctx as unknown as { setSinkId?: (id: string) => Promise<void> };
      if (!sinkable.setSinkId) { await ctx.close(); return 2; }
      await sinkable.setSinkId(dev.deviceId);
      const count = ctx.destination.maxChannelCount || 2;
      await ctx.close();
      return count;
    } catch { return 2; }
  }));
  const dev = external[counts.indexOf(Math.max(...counts))];
  await audioEngine.setOutputDevice(dev.deviceId);
  applied = dev.deviceId;
  missing = null;
  useStore.getState().setAudioInterface(dev.label || dev.deviceId);
  rememberAudioInterface(dev.label || dev.deviceId);
  await audioEngine.refreshOutputs();
  return dev.label || dev.deviceId;
}

/** Devolve a saída do programa para o LR (saídas 1-2 da placa padrão) sem perder o roteamento salvo. */
async function fallBackToLR(name: string, reason: 'inicio' | 'projeto' | 'conexao') {
  applied = null;
  missing = name;
  // Mantém o nome desejado no projeto para ele voltar quando a placa reaparecer;
  // apenas marca que, neste instante, o áudio está no LR padrão.
  useStore.getState().setAudioInterfaceConnected(false);
  try {
    await audioEngine.setOutputDevice('default');
    await audioEngine.refreshOutputs();
  } catch (err) {
    console.warn('[audioOutput] não consegui voltar para a saída padrão', err);
  }
  if (reason !== 'inicio') {
    useStore.getState().setPlaybackError(name === preferredAudioInterface()
      ? `A saída preferida "${name}" foi desligada. O som passou para o computador e volta sozinho para ela assim que for ligada de novo.`
      : `A placa de som "${name}" não está conectada. O som está saindo pelo LR (saídas 1-2) até ela voltar; aí o roteamento salvo entra sozinho.`);
  }
}

/** Procura a placa pelo nome (ou id) e a coloca como saída; avisa se ela não estiver conectada. */
export async function restoreAudioInterface(reason: 'inicio' | 'projeto' | 'conexao'): Promise<void> {
  if (busy) { again = reason; return; }
  busy = true;
  try {
    await restoreOnce(reason);
  } finally {
    busy = false;
  }
  if (again) {
    const next = again;
    again = null;
    await restoreAudioInterface(next);
  }
}

async function restoreOnce(reason: 'inicio' | 'projeto' | 'conexao'): Promise<void> {
  // A preferida, quando ligada, vale acima da placa do projeto.
  const preferred = preferredAudioInterface();
  if (preferred) {
    const devices = await audioEngine.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
    const dev = findDevice(devices, preferred);
    // Escolheu outra placa à mão com a preferida ligada: respeita a escolha até a preferida ser religada.
    if (dev && preferredWasGone) { manualPick = null; preferredWasGone = false; }
    if (!dev) preferredWasGone = true;
    const manualStays = !!dev && !!manualPick && manualPick !== dev.deviceId && devices.some((d) => d.deviceId === manualPick);
    if (dev && !manualStays) {
      missing = null;
      useStore.getState().setAudioInterfaceConnected(true);
      clearDisconnectWarning();
      if (applied === dev.deviceId) return;
      await audioEngine.setOutputDevice(dev.deviceId);
      applied = dev.deviceId;
      if (useStore.getState().audioInterface !== (dev.label || dev.deviceId)) useStore.getState().setAudioInterface(dev.label || dev.deviceId);
      await audioEngine.refreshOutputs();
      return;
    }
    // Preferida desligada: segue a regra de sempre (placa do projeto, outra interface ou o computador).
    // A preferida estava em uso: o som vai para o computador com aviso, e volta quando ela for ligada.
    if (applied && !devices.some((d) => d.deviceId === applied)) applied = null;
    if (!dev && !applied && useStore.getState().audioInterface === preferred) {
      if (missing !== preferred) await fallBackToLR(preferred, reason);
      return;
    }
  }
  const name = wanted();
  try {
    // Nenhuma placa salva: a interface externa que estiver conectada vira a saída padrão.
    if (!name || name === 'default') {
      if (!applied) await adoptConnectedInterface();
      return;
    }
    const devices = await audioEngine.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
    const dev = devices.find((d) => d.label === name) ?? devices.find((d) => d.deviceId === name);
    if (!dev) {
      // Placa salva desconectada: a interface externa que estiver ligada assume; sem nenhuma, LR.
      // Guarda o nome salvo no computador para voltar a ela quando ela reaparecer.
      const adopted = await adoptConnectedInterface();
      if (adopted) {
        try { localStorage.setItem(LS_KEY, name); } catch { /* só nesta sessão */ }
        return;
      }
      if (missing !== name) await fallBackToLR(name, reason);
      return;
    }
    missing = null;
    clearDisconnectWarning();
    if (applied === dev.deviceId) {
      useStore.getState().setAudioInterfaceConnected(true);
      return;
    }
    await audioEngine.setOutputDevice(dev.deviceId);
    applied = dev.deviceId;
    useStore.getState().setAudioInterfaceConnected(true);
    if (useStore.getState().audioInterface !== name) useStore.getState().setAudioInterface(name);
    // A placa voltou: relê as saídas dela e reaplica o roteamento salvo nas faixas.
    await audioEngine.refreshOutputs();
  } catch (err) {
    console.warn('[audioOutput] não consegui voltar para a placa escolhida', err);
  }
}

export function markAudioInterfaceApplied(deviceId: string) {
  applied = deviceId;
  missing = null;
  manualPick = deviceId;
  preferredWasGone = false;
}

// Depois de voltar para a placa escolhida, relê quantas saídas a placa em uso tem.
// Sem placa escolhida, segue a padrão do Mac (ex.: uma interface que acabou de ser conectada).
async function syncOutputs(reason: 'inicio' | 'conexao') {
  await restoreAudioInterface(reason);
  try {
    await audioEngine.refreshOutputs();
  } catch (err) {
    console.warn('[audioOutput] não consegui ler as saídas da placa', err);
  }
}

// Assinatura das saídas atuais (ids e nomes). Igual à última vista = nada mudou, não mexe no áudio.
let lastOutputsSig: string | null = null;

async function outputsSignature(): Promise<string> {
  const devices = await audioEngine.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
  return devices.map((d) => `${d.deviceId}|${d.label}`).sort().join('\n');
}

async function syncOutputsIfChanged() {
  const sig = await outputsSignature();
  if (sig === lastOutputsSig) return;
  lastOutputsSig = sig;
  applied = null;
  await syncOutputs('conexao');
}

export function startAudioOutputWatcher(): () => void {
  void outputsSignature().then((sig) => { lastOutputsSig = sig; });
  void syncOutputs('inicio');
  // A placa já plugada nem sempre aparece na primeira leitura (o macOS atualiza a lista um instante
  // depois da janela abrir): confere de novo ao voltar o foco e alguns segundos após o início.
  // Só refaz a saída se a lista de placas mudou de verdade. Trocar a saída de um contexto que está
  // tocando (setSinkId) corta o áudio; foco da janela e cliques não podem fazer isso sozinhos.
  const retry = () => { void syncOutputsIfChanged(); };
  window.addEventListener('focus', retry);
  const retryTimers = [1500, 4000].map((ms) => window.setTimeout(retry, ms));
  // Conectou/desconectou placa: refaz a saída e o roteamento salvo.
  // O macOS avisa a placa religada um instante antes de ela aceitar som (às vezes ainda sem nome):
  // confere de novo logo depois, para a troca para a preferida não se perder.
  const lateTimers: number[] = [];
  const onChange = () => {
    void syncOutputsIfChanged();
    lateTimers.splice(0).forEach((id) => window.clearTimeout(id));
    lateTimers.push(...[600, 2000].map((ms) => window.setTimeout(retry, ms)));
  };
  navigator.mediaDevices?.addEventListener?.('devicechange', onChange);
  const unsub = useStore.subscribe((s, prev) => {
    // Projeto aberto: reaplica a placa dele mesmo que o nome seja o mesmo de antes.
    if (s.saveTarget !== prev.saveTarget || s.projectName !== prev.projectName) {
      applied = null;
      void syncOutputs('conexao');
      return;
    }
    // Escolheu outra placa na janela de áudio (ou voltou para "Saída padrão").
    if (s.audioInterface !== prev.audioInterface) {
      if (s.audioInterface === 'default') { applied = null; void syncOutputs('conexao'); return; }
      applied = null;
      void restoreAudioInterface('projeto');
    }
  });
  return () => {
    window.removeEventListener('focus', retry);
    retryTimers.forEach((id) => window.clearTimeout(id));
    lateTimers.forEach((id) => window.clearTimeout(id));
    navigator.mediaDevices?.removeEventListener?.('devicechange', onChange);
    unsub();
  };
}
