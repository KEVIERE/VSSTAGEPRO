// Botão "Gerar regiões automaticamente": abre o áudio da música, pede à IA de estrutura (no próprio
// computador, desktop/structureReader.py) onde cada parte começa e que parte é, junta com a grade,
// a voz e o grupo Solos (src/lib/songStructure.ts) e troca as regiões de uma vez só (um Desfazer
// volta as de antes). Sem a IA (navegador ou instalador antigo), as contas daqui fazem sozinhas.
// Nada sai do computador.
import { useStore } from '@/store';
import { STRUCTURE_MODEL_RATE, structureAudio } from '@/lib/importManager';
import { analyzeSongStructure } from '@/lib/audioAnalysis';
import { sectionsToRegions, songBarEdges, type StructureModel } from '@/lib/songStructure';

export type AutoRegionsResult =
  | { ok: true; count: number; usedModel: boolean }
  | { ok: false; reason: 'no-song' | 'no-bpm' | 'no-audio' | 'missing-audio' | 'too-short' | 'changed' | 'canceled' | 'failed' };

/** Andamento para a tela: etapa e fração (0 a 1). */
export interface AutoRegionsProgress { stage: 'audio' | 'model' | 'regions'; pct: number }

interface StructureDesk {
  structureReaderStatus?: () => Promise<{ supported: boolean; busy: boolean; progress: { stage: string; pct: number } | null }>;
  structureAnalyze?: (wav: ArrayBuffer) => Promise<{ model: StructureModel; seconds: number | null } | { why: string }>;
  structureAnalyzeCancel?: () => Promise<boolean>;
}

function desk(): StructureDesk | null {
  return (window as unknown as { vsDesktop?: StructureDesk }).vsDesktop ?? null;
}

let running = false;

export function autoRegionsRunning(): boolean {
  return running;
}

/** WAV mono de 16 bits, para o leitor de estrutura. */
export function encodeMonoWav16(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const out = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(out);
  const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVE');
  text(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  text(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
  return out;
}

/** A IA de estrutura deste computador, se houver. Falha nela nunca impede as regiões: só fica sem ela. */
async function askModel(mix: Float32Array, onProgress: (p: AutoRegionsProgress) => void): Promise<StructureModel | 'canceled' | null> {
  const d = desk();
  if (!d?.structureAnalyze || !d.structureReaderStatus) return null;
  try {
    if (!(await d.structureReaderStatus()).supported) return null;
    const timer = window.setInterval(() => {
      void d.structureReaderStatus?.().then((s) => { if (s.progress) onProgress({ stage: 'model', pct: s.progress.pct }); }).catch(() => {});
    }, 1000);
    try {
      const res = await d.structureAnalyze(encodeMonoWav16(mix, STRUCTURE_MODEL_RATE));
      if ('why' in res) {
        if (res.why === 'canceled') return 'canceled';
        console.warn('[regiões automáticas] IA de estrutura não respondeu:', res.why);
        return null;
      }
      return res.model;
    } finally {
      window.clearInterval(timer);
    }
  } catch (err) {
    console.warn('[regiões automáticas] IA de estrutura falhou', err);
    return null;
  }
}

export async function generateAutoRegions(songId: string, onProgress: (p: AutoRegionsProgress) => void = () => {}): Promise<AutoRegionsResult> {
  if (running) return { ok: false, reason: 'failed' };
  running = true;
  try {
    const song = useStore.getState().songs.find((s) => s.id === songId);
    if (!song) return { ok: false, reason: 'no-song' };
    if (!song.bpm || song.bpm <= 0) return { ok: false, reason: 'no-bpm' };
    const tempo = { bpm: song.bpm, beatsPerBar: song.beatsPerBar, tempoSegments: song.tempoSegments };
    const edges = songBarEdges(tempo, song.duration);
    if (edges.length < 5) return { ok: false, reason: 'too-short' };

    onProgress({ stage: 'audio', pct: 0 });
    const withModel = !!desk()?.structureAnalyze;
    const audio = await structureAudio(songId, song.duration, () => false, withModel);
    if (audio === null) return { ok: false, reason: 'no-audio' };
    if (audio === 'no-audio') return { ok: false, reason: 'missing-audio' };
    if (audio === 'interrupted') return { ok: false, reason: 'failed' };

    onProgress({ stage: 'model', pct: 0 });
    const model = audio.modelMix ? await askModel(audio.modelMix, onProgress) : null;
    if (model === 'canceled') return { ok: false, reason: 'canceled' };

    onProgress({ stage: 'regions', pct: 1 });
    const sections = await analyzeSongStructure(audio, edges, model);
    const regions = sectionsToRegions(sections, edges);
    if (!regions.length) return { ok: false, reason: 'too-short' };

    // a grade ou a música mudou enquanto a conta rodava: as bordas não valem mais
    const latest = useStore.getState().songs.find((s) => s.id === songId);
    if (!latest || latest.bpm !== song.bpm || latest.beatsPerBar !== song.beatsPerBar
      || latest.tempoSegments !== song.tempoSegments || latest.duration !== song.duration) {
      return { ok: false, reason: 'changed' };
    }
    const stamp = Date.now();
    const placed = regions.map((r, i) => ({ id: `region-auto-${stamp}-${i}`, ...r }));
    // uma mudança só no histórico: o Desfazer volta as regiões de antes
    useStore.setState((s) => ({
      songs: s.songs.map((sg) => (sg.id === songId ? { ...sg, regions: placed } : sg)),
      queuedRegion: s.queuedRegion?.songId === songId ? null : s.queuedRegion,
    }));
    return { ok: true, count: placed.length, usedModel: !!model };
  } catch (err) {
    console.warn('[regiões automáticas] falhou', err);
    return { ok: false, reason: 'failed' };
  } finally {
    running = false;
  }
}

/** Para a análise em curso (o play começou). */
export function cancelAutoRegions(): void {
  void desk()?.structureAnalyzeCancel?.().catch(() => {});
}

export function autoRegionsMessage(songName: string, result: AutoRegionsResult): string {
  if (result.ok) {
    const how = result.usedModel ? 'pela IA de estrutura, com a voz e o grupo Solos' : 'pela repetição das partes';
    return `${result.count} regiões marcadas em "${songName}" (${how}), cada uma em compassos inteiros. Confira as bordas no zoom. Para voltar, use Desfazer.`;
  }
  switch (result.reason) {
    case 'no-bpm': return `"${songName}" está sem andamento. Marque o BPM antes de gerar as regiões.`;
    case 'no-audio': return `"${songName}" não tem áudio da banda para analisar.`;
    case 'missing-audio': return `Falta arquivo de áudio em "${songName}". Reabra os arquivos e tente de novo.`;
    case 'too-short': return `Não achei partes em "${songName}": a música é curta demais ou está em silêncio.`;
    case 'changed': return `A grade de "${songName}" mudou durante a análise. Tente de novo.`;
    case 'canceled': return `A análise de "${songName}" parou porque a música começou a tocar. Gere de novo com ela parada.`;
    default: return `Não consegui gerar as regiões de "${songName}". Tente de novo.`;
  }
}

// ---------- Painel do canto: andamento e resultado, sem prender a janela de regiões ----------

export interface AutoRegionsStatus {
  state: 'idle' | 'working' | 'done' | 'error';
  songName: string;
  message: string;
  percent: number;
}

let status: AutoRegionsStatus = { state: 'idle', songName: '', message: '', percent: 0 };
const listeners = new Set<() => void>();
function setStatus(next: AutoRegionsStatus) {
  status = next;
  for (const l of listeners) l();
}
export function subscribeAutoRegions(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
export function getAutoRegionsStatus(): AutoRegionsStatus {
  return status;
}
export function dismissAutoRegions(): void {
  if (status.state !== 'working') setStatus({ state: 'idle', songName: '', message: '', percent: 0 });
}

/** Porcentagem da barra: abrir o áudio até 10%, a IA de 10% a 95%, marcar as regiões no fim. */
export function autoRegionsPercent(p: AutoRegionsProgress): number {
  const pct = Math.max(0, Math.min(1, p.pct));
  if (p.stage === 'audio') return 2 + 8 * pct;
  if (p.stage === 'model') return 10 + 85 * pct;
  return 97;
}

/** Começa a gerar as regiões e mostra o andamento no painel do canto. */
export async function startAutoRegions(songId: string, songName: string): Promise<AutoRegionsResult | null> {
  if (running) return null;
  let percent = 2;
  setStatus({ state: 'working', songName, message: autoRegionsProgressLabel(null), percent });
  const result = await generateAutoRegions(songId, (p) => {
    // a barra nunca volta
    percent = Math.max(percent, autoRegionsPercent(p));
    setStatus({ state: 'working', songName, message: autoRegionsProgressLabel(p), percent });
  });
  setStatus({ state: result.ok ? 'done' : 'error', songName, message: autoRegionsMessage(songName, result), percent: 100 });
  return result;
}

/** Texto da tecla enquanto analisa. */
export function autoRegionsProgressLabel(p: AutoRegionsProgress | null): string {
  if (!p || p.stage === 'audio') return 'Abrindo o áudio da música...';
  if (p.stage === 'regions') return 'Marcando as regiões...';
  return 'A IA está ouvindo a música, neste computador...';
}
