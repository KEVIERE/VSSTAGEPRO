// "Separar stems" no clique direito de um áudio da timeline.
//
// - Áudio de bateria: vira Bumbo, Caixa, Pratos, Tons e Sala, cada peça na sua faixa da pasta
//   Bateria. A Sala são as peças numa sala de gravação simulada (drumRoom.ts).
// - Qualquer outro áudio: o Demucs separa voz, baixo, bateria, guitarra, piano e outros; só entram
//   as partes que têm som de verdade, cada uma na pasta certa (a guitarra vai para Violões ou
//   Guitarras conforme o que a IA de instrumentos ouvir).
// - O clipe original fica no lugar, mudo, para nada se perder.
//
// "Separar vozes", nos áudios da Guia: a primeira voz fica na Guia 1 e a segunda na Guia 2 (a Guia vira
// pasta); coro, se tiver, vai para Backing Vocal. A soma das partes é o original, que sai (Cmd+Z volta).
//
// Roda só no app do Mac (IA local); nada passa pelo servidor.
import { audioEngine } from '@/lib/audioEngine';
import { clipAudioToBuffer, clipPlayLength, forgetClipAudio, getClipAudio, getClipSource, openClipAudio, putClipAudio, registerClipSource, toClipAudioAsync } from '@/lib/audioLibrary';
import { mixIntoRuler } from '@/lib/barPhase';
import { isTimecodeTrackId } from '@/lib/timecode';
import { decodeBlob, deviceSampleRate, generateMarkers } from '@/lib/audioDecoder';
// Nesta tela o nome curto é a versão em pedaços, que cede a vez à tela entre eles: os mesmos bytes
// da versão de uma vez só (wavEncoder.ts), sem segurar a timeline no WAV de uma música inteira.
import { encodeWavPcm24Async as encodeWavPcm24 } from '@/lib/wavEncoder';
import { cancelStemSeparation, classifyStem, isStemFilesReply, readStemFiles, stemFilesSupported, trackForStem } from '@/lib/stemSeparator';
import { guideTrackIds } from '@/lib/bounceEngine';
import { fitPeak } from '@/lib/stemLevel';
import { rms, simulateDrumRoom } from '@/lib/drumRoom';
import { useStore } from '@/store';
import type { AudioClip } from '@/types';

export type StemSplitProgress = { percent: number; message: string };

/** Separação local disponível (só no app do Mac). */
export function canSplitClipStems(): boolean {
  return typeof window !== 'undefined' && !!window.vsDesktop?.separateStemsLocal;
}

/** O clipe está numa faixa de bateria? (pasta Bateria ou faixa com "bateria"/"drum" no nome) */
export function isDrumClip(clip: AudioClip): boolean {
  const tracks = useStore.getState().tracks;
  const track = tracks.find((t) => t.id === clip.trackId);
  if (!track) return false;
  if (track.id === 'track-bateria' || track.parentId === 'track-bateria') return true;
  return /bateria|drum/i.test(track.name);
}

/** Áudio da Guia em que dá para pedir Separar vozes. */
export function isGuideClip(clip: AudioClip): boolean {
  return guideTrackIds(useStore.getState().tracks).has(clip.trackId);
}

let running = false;
let cancelled = false;
export function isSplittingStems(): boolean { return running; }
export function cancelClipStemSplit(): void {
  cancelled = true;
  void cancelStemSeparation();
}

const CANCELLED = 'stem_split_cancelled';

export async function clipInput(clip: AudioClip): Promise<AudioBuffer> {
  const source = getClipSource(clip.id);
  if (source) return decodeBlob(source);
  const raw = getClipAudio(clip.id);
  if (raw) return clipAudioToBuffer(raw);
  throw new Error('o áudio deste clipe não foi encontrado');
}

/** Os modelos de IA pedem 44,1 kHz estéreo. */
async function toStereo44k(input: AudioBuffer): Promise<AudioBuffer> {
  if (input.sampleRate === 44100 && input.numberOfChannels === 2) return input;
  const length = Math.max(1, Math.ceil(input.duration * 44100));
  const ctx = new OfflineAudioContext(2, length, 44100);
  const src = ctx.createBufferSource();
  src.buffer = input;
  src.connect(ctx.destination);
  src.start();
  return ctx.startRendering();
}

/**
 * Converte um buffer para a taxa de saída do dispositivo.
 *
 * O worklet de reprodução lê UMA amostra do áudio por frame de saída, sem reamostrar: um buffer
 * a 44,1 kHz dentro de um contexto de 48 kHz toca 8,8% mais rápido (4.875 ms de deriva por
 * minuto). Era esse o "peças vs música": as peças separadas nasciam a 44,1 kHz pelo modelo e
 * eram guardadas com `putClipAudio`, que — ao contrário de `openClipAudio`/`readWav` — não
 * converte para a taxa do dispositivo.
 */
export async function toDeviceRate(input: AudioBuffer): Promise<AudioBuffer> {
  const rate = deviceSampleRate();
  if (input.sampleRate === rate) return input;
  const length = Math.max(1, Math.round(input.duration * rate));
  const ctx = new OfflineAudioContext(2, length, rate);
  const src = ctx.createBufferSource();
  src.buffer = input;
  src.connect(ctx.destination);
  src.start();
  return ctx.startRendering();
}

type Part = { stem: string; parent: string; child: string; buffer: AudioBuffer };

async function decodeWav(raw: ArrayBuffer | null | undefined): Promise<AudioBuffer | null> {
  if (!raw) return null;
  try { return await decodeBlob(new Blob([raw], { type: 'audio/wav' })); } catch { return null; }
}

async function drumParts(input: AudioBuffer, onProgress: (p: StemSplitProgress) => void): Promise<Part[]> {
  const bridge = window.vsDesktop?.separateDrumPieces;
  if (!bridge) throw new Error('a separação da bateria não está disponível neste Mac');
  const status = await window.vsDesktop?.drumPiecesStatus?.().catch(() => null);
  if (status && !status.ready) {
    throw new Error(status.state === 'downloading'
      ? `o modelo da bateria ainda está sendo baixado (${Math.round(status.progress)}%). Tente de novo em alguns minutos`
      : 'o modelo da bateria ainda não foi baixado. Conecte o Mac à internet e tente de novo');
  }
  // A ordem importa: é a ordem que o script grava os WAVs, e cada peça vai para a sua faixa.
  // A IA da bateria não informa o andamento: o painel fica parado aqui até ela terminar, o que
  // leva alguns minutos (mais num medley longo). Sem dizer isso, parecia travado.
  const minutes = Math.max(1, Math.round(input.duration / 60));
  onProgress({ percent: 20, message: `Separando a bateria em bumbo, caixa, pratos e tons. Pode levar alguns minutos (áudio de ${minutes} min)...` });
  const drums = await toStereo44k(input);
  const drumsWav = await encodeWavPcm24(drums);
  // cancelou enquanto o WAV era montado: nem começa a IA
  if (cancelled) throw new Error(CANCELLED);
  const result = await bridge(drumsWav);
  if (cancelled) throw new Error(CANCELLED);
  const ids = [['bumbo', 'Bumbo'], ['caixa', 'Caixa'], ['pratos', 'Pratos'], ['tons', 'Tons']] as const;
  const decoded = await Promise.all(ids.map(([id]) => decodeWav(result[id])));
  const parts: Part[] = [];
  decoded.forEach((buffer, i) => { if (buffer) parts.push({ stem: ids[i][0], parent: 'track-bateria', child: ids[i][1], buffer }); });
  if (!parts.length) throw new Error(result.why ? `a IA não separou a bateria (${result.why})` : 'a IA não separou a bateria');
  const room = await simulateDrumRoom(Object.fromEntries(parts.map((p) => [p.stem, p.buffer])), drums).catch(() => null);
  if (cancelled) throw new Error(CANCELLED);
  if (room) parts.push({ stem: 'sala', parent: 'track-bateria', child: 'Sala', buffer: room });
  return parts;
}

async function mixParts(clip: AudioClip, input: AudioBuffer, onProgress: (p: StemSplitProgress) => void): Promise<Part[]> {
  const bridge = window.vsDesktop?.separateStemsLocal;
  if (!bridge) throw new Error('a separação por IA é só do app do Mac');
  onProgress({ percent: 10, message: 'Separando os instrumentos com a IA...' });
  const unbind = window.vsDesktop?.onSeparationProgress?.((d) => {
    onProgress({ percent: Math.min(90, Math.max(10, d.percent || 0)), message: d.message || 'Separando os instrumentos com a IA...' });
  });
  let raw;
  try {
    const wav = await encodeWavPcm24(await toStereo44k(input));
    // Cancelou enquanto o WAV era montado: nem começa a IA. O pedido de cancelar já chegou ao
    // principal antes da separação, e a separação nova zera esse pedido ao começar.
    if (cancelled) throw new Error(CANCELLED);
    raw = await bridge(`${clip.name || 'audio'}.wav`, wav).catch((err) => {
      if (cancelled || /separation_cancelled/.test(String((err as Error)?.message ?? err))) throw new Error(CANCELLED);
      throw err;
    });
  } finally {
    unbind?.();
  }
  if (cancelled) throw new Error(CANCELLED);
  onProgress({ percent: 92, message: 'Conferindo o que cada parte tem...' });
  const [vocals, bass, drums, other, guitar, piano] = await Promise.all([
    decodeWav(raw.vocals), decodeWav(raw.bass), decodeWav(raw.drums), decodeWav(raw.other), decodeWav(raw.guitar), decodeWav(raw.piano),
  ]);
  const found: Array<{ stem: string; buffer: AudioBuffer | null }> = [
    { stem: 'vocals', buffer: vocals }, { stem: 'bass', buffer: bass }, { stem: 'drums', buffer: drums },
    { stem: 'guitar', buffer: guitar }, { stem: 'piano', buffer: piano }, { stem: 'other', buffer: other },
  ];
  // Só entram as partes com som de verdade: acima de -26 dB do áudio original. O resto é só
  // vazamento da IA (ex.: "voz" quase muda num áudio de guitarra).
  const floor = rms(input) * 0.05;
  const loud = found.filter((f): f is { stem: string; buffer: AudioBuffer } => !!f.buffer && rms(f.buffer) > floor);
  if (!loud.length) {
    const best = found.filter((f) => f.buffer).sort((a, b) => rms(b.buffer!) - rms(a.buffer!))[0];
    if (best?.buffer) loud.push({ stem: best.stem, buffer: best.buffer });
  }
  const parts: Part[] = [];
  for (const f of loud) {
    if (f.stem === 'vocals') parts.push({ ...f, parent: 'track-guia', child: 'Guia' });
    else if (f.stem === 'bass') parts.push({ ...f, parent: 'track-contrabaixo', child: 'Baixo' });
    else if (f.stem === 'drums') parts.push({ ...f, parent: 'track-bateria', child: 'Bateria' });
    else if (f.stem === 'piano') parts.push({ ...f, parent: 'track-teclados', child: 'Teclados' });
    else if (f.stem === 'other') parts.push({ ...f, parent: 'track-outros', child: 'Outros Instrumentos' });
    else if (f.stem === 'guitar') {
      if (cancelled) throw new Error(CANCELLED);
      onProgress({ percent: 95, message: 'Ouvindo se é guitarra ou violão...' });
      const heard = await classifyStem(f.buffer, `${clip.id}-split-guitar`);
      const acoustic = heard?.target === 'track-violoes';
      parts.push({ ...f, parent: acoustic ? 'track-violoes' : 'track-guitarras', child: acoustic ? 'Violões' : 'Guitarras' });
    }
  }
  return parts;
}

/** Voz que não está na Guia (Backing Vocal, Coro...): não entra na banda do Separar vozes. */
export function isOtherVoice(clip: Pick<AudioClip, 'name' | 'routingMethod'>, trackName: string): boolean {
  return /\b(voz|vozes|vocal|vocais|back|backs|backing|bv|coro|coral|choir)\b/i.test(trackName)
    || (clip.routingMethod === 'ai' && / - (Backing Vocal|Primeira Voz|Segunda Voz|Guia \(Voz\))$/.test(clip.name));
}

/** Volume em que a banda vai no arquivo (cabe sem cortar); o stemAdvanced.py devolve. */
const BAND_SCALE = 0.25;

/**
 * Arquivo do Separar vozes: canais 1 e 2 a voz, 3 e 4 o resto da música no mesmo tempo e volume relativo.
 * Com a música em volta o modelo acha bem mais da segunda voz do que ouvindo a voz sozinha (medido: até 7 dB).
 */
async function voiceWithBand(clip: AudioClip, voice: AudioBuffer, onProgress: (p: StemSplitProgress) => void): Promise<AudioBuffer> {
  const { clips, tracks } = useStore.getState();
  const rootOf = (c: AudioClip) => tracks.find((t) => t.id === c.trackId)?.parentId ?? c.trackId;
  const band = clips.filter((c) => c.songId === clip.songId && c.id !== clip.id && !c.mute
    && !['track-guia', 'track-click', 'track-maestro'].includes(rootOf(c)) && !isTimecodeTrackId(c.trackId) && !isOtherVoice(c, tracks.find((t) => t.id === c.trackId)?.name ?? '') && !/\bclick\b|metr[oô]nomo/i.test(c.name));
  if (!band.length) return voice;
  const rate = voice.sampleRate;
  const out = [new Float32Array(voice.length), new Float32Array(voice.length)];
  // onde a amostra 0 da voz cai na régua, e a banda no volume relativo a ela
  const zero = clip.startTime - (clip.trimStart ?? 0);
  const level = BAND_SCALE / Math.max(1e-3, clip.gain ?? 1);
  for (let n = 0; n < band.length; n++) {
    const c = band[n];
    onProgress({ percent: 3 + Math.round((4 * n) / band.length), message: 'Juntando a música para ouvir as vozes...' });
    let audio = getClipAudio(c.id);
    if (!audio) {
      const source = getClipSource(c.id);
      if (!source) continue;
      audio = await openClipAudio(clip.songId, c.id, source).catch(() => null);
      if (!audio) continue;
    }
    if (cancelled) throw new Error(CANCELLED);
    const placed = { startTime: c.startTime - zero, trimStart: c.trimStart, playLength: clipPlayLength(c), gain: (c.gain ?? 1) * level };
    for (let ch = 0; ch < 2; ch++) {
      const one = { channels: [audio.channels[Math.min(ch, audio.channels.length - 1)]], sampleRate: audio.sampleRate, length: audio.length };
      for (let at = 0; at < voice.length; at += 1 << 17) {
        mixIntoRuler(out[ch], rate, placed, one, at, Math.min(voice.length, at + (1 << 17)));
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  }
  const four = new AudioBuffer({ numberOfChannels: 4, length: voice.length, sampleRate: rate });
  for (let ch = 0; ch < 2; ch++) {
    four.getChannelData(ch).set(voice.getChannelData(ch));
    four.getChannelData(2 + ch).set(out[ch]);
  }
  return four;
}

/** Primeira voz, segunda voz e coro de um áudio de voz. Vazio: há uma voz só. */
async function voiceParts(clip: AudioClip, input: AudioBuffer, onProgress: (p: StemSplitProgress) => void): Promise<Part[]> {
  const bridge = window.vsDesktop?.separateStemsLocal;
  if (!bridge || !stemFilesSupported()) throw new Error('esta versão do programa ainda não separa vozes');
  onProgress({ percent: 8, message: 'Ouvindo as vozes com a IA. Pode levar alguns minutos...' });
  const unbind = window.vsDesktop?.onSeparationProgress?.((d) => {
    onProgress({ percent: Math.min(94, Math.max(8, d.percent || 0)), message: d.message || 'Ouvindo as vozes...' });
  });
  try {
    const wav = await encodeWavPcm24(await voiceWithBand(clip, await toStereo44k(input), onProgress));
    if (cancelled) throw new Error(CANCELLED);
    const reply = await bridge('voz.wav', wav, { files: true, quality: 'vozes' }).catch((err) => {
      if (cancelled || /separation_cancelled/.test(String((err as Error)?.message ?? err))) throw new Error(CANCELLED);
      throw new Error(String((err as Error)?.message ?? err).replace(/^.*?Error: /, ''));
    });
    if (!isStemFilesReply(reply)) throw new Error('esta versão do programa ainda não separa vozes');
    const raw = await readStemFiles(reply);
    if (cancelled) throw new Error(CANCELLED);
    const parts: Part[] = [];
    const add = async (file: string, stem: string, parent: string, child: string) => {
      if (raw[file]) parts.push({ stem, parent, child, buffer: await decodeBlob(raw[file]) });
    };
    await add('vocals', 'primeira', 'track-guia', 'Primeira Voz');
    await add('x_segunda', 'segunda', 'track-guia', 'Segunda Voz');
    await add('x_backing', 'backing', 'track-outros', 'Backing Vocal');
    return parts;
  } finally {
    unbind?.();
  }
}

/** O que é da parte separada (áudio e nome); o resto vem do clipe de origem. */
function pickOwn(c: AudioClip): Pick<AudioClip, 'id' | 'name' | 'fileName' | 'filePath' | 'sampleRate' | 'channels' | 'routingMethod' | 'routingConfidence' | 'waveformPeaks' | 'groupId'> {
  return {
    id: c.id, name: c.name, fileName: c.fileName, filePath: c.filePath, sampleRate: c.sampleRate, channels: c.channels,
    routingMethod: c.routingMethod, routingConfidence: c.routingConfidence, waveformPeaks: c.waveformPeaks, groupId: undefined,
  };
}

/** Nome base do clipe, sem o "- Bateria", "- Guitarras"... do fim. */
function baseName(name: string): string {
  return name.replace(/\s*\((original|Masterizado)[^)]*\)\s*$/i, '')
    .replace(/\s+-\s+(Bateria|Guitarras?|Violões|Viol[aã]o|Baixo|Teclados|Outros Instrumentos|Guia(?: \(Voz\))?|(?:Primeira|Segunda) Voz)$/i, '')
    .trim() || 'Áudio';
}

/**
 * Separa o clipe em stems e põe cada um na faixa certa. Devolve os nomes das faixas que
 * receberam uma parte. Lança Error com mensagem em português; cancelado devolve [].
 */
export async function splitClipStems(clipId: string, onProgress: (p: StemSplitProgress) => void, voices = false): Promise<string[]> {
  if (running) throw new Error('já há uma separação em andamento');
  const clip = useStore.getState().clips.find((c) => c.id === clipId);
  if (!clip) throw new Error('o clipe não foi encontrado');
  running = true;
  cancelled = false;
  try {
    onProgress({ percent: 3, message: `Preparando "${clip.name}"...` });
    const sourceAtStart = getClipSource(clipId);
    const input = await clipInput(clip);
    const parts = voices ? await voiceParts(clip, input, onProgress)
      : isDrumClip(clip) ? await drumParts(input, onProgress) : await mixParts(clip, input, onProgress);
    if (voices && !parts.length) throw new Error('só há uma voz neste áudio');
    if (cancelled) throw new Error(CANCELLED);

    onProgress({ percent: 97, message: 'Colocando cada parte na sua faixa...' });
    const name = baseName(clip.name);
    const store = useStore.getState();
    let created = 0;
    const names: string[] = [];
    const guideParts: AudioClip[] = [];
    const ownGain: number[] = [];
    for (const part of parts) {
      const trackId = voices ? part.parent : trackForStem(part.parent, part.child);
      const id = `clip-${clip.songId}-split-${Date.now()}-${created}`;
      // Tudo — WAV, picos, áudio guardado e o campo do clipe — sai na taxa do dispositivo.
      // Antes o WAV e o áudio ficavam a 44,1 kHz enquanto o clipe dizia 48 kHz, e o worklet
      // tocava 8,8% rápido (deriva de 4.875 ms por minuto).
      const peca = await toDeviceRate(part.buffer);
      const back = fitPeak(peca);
      const wavBlob = new Blob([await encodeWavPcm24(peca)], { type: 'audio/wav' });
      const peaks = audioEngine.generateWaveformPeaks(peca, Math.min(24000, Math.max(8000, Math.round(peca.duration * 100))));
      const newClip: AudioClip = {
        // mesma posição, cortes, fades e volume do original: a soma das partes toca igual a ele
        ...clip,
        id,
        trackId,
        name: `${name} - ${part.child}`,
        fileName: `${name} - ${part.child}.wav`,
        filePath: URL.createObjectURL(wavBlob),
        sampleRate: peca.sampleRate,
        channels: peca.numberOfChannels,
        markers: clip.markers?.length ? clip.markers : generateMarkers(clip.duration),
        routingMethod: 'ai',
        routingConfidence: 1,
        waveformPeaks: peaks,
        gain: (clip.gain ?? 1) * back,
        mute: voices ? clip.mute : false,
        solo: voices ? clip.solo : false,
        groupId: undefined,
      };
      registerClipSource(id, clip.songId, wavBlob);
      putClipAudio(id, clip.songId, await toClipAudioAsync(peca));
      ownGain.push(back);
      if (voices) guideParts.push(newClip);
      else store.addClip(newClip);
      names.push(part.child);
      created++;
    }
    if (voices) {
      // sem trocar a voz com a música tocando
      const onAir = () => { const s = useStore.getState(); return s.transport.isPlaying && s.transport.currentSongId === clip.songId; };
      while (onAir()) {
        onProgress({ percent: 98, message: 'Vozes prontas. Elas entram assim que a música parar.' });
        await new Promise((r) => setTimeout(r, 500));
        if (cancelled) throw new Error(CANCELLED);
      }
      // a IA leva minutos: vale a posição, os cortes e o volume que o áudio tem agora
      const now = useStore.getState().clips.find((c) => c.id === clipId && c.songId === clip.songId);
      if (!now || getClipSource(clipId) !== sourceAtStart) {
        guideParts.forEach((c) => forgetClipAudio(c.id));
        throw new Error('o áudio foi apagado ou trocado durante a separação');
      }
      const addClips = guideParts.map((c, i) => ({
        ...now, ...pickOwn(c), trackId: c.trackId === 'track-guia' ? 'track-guia' : trackForStem(parts[i].parent, parts[i].child),
        gain: (now.gain ?? 1) * ownGain[i], markers: now.markers?.length ? now.markers : c.markers,
      }));
      // um passo só no Desfazer: sai o original, entram as vozes
      store.applyClickEdit({ songId: clip.songId, removeClipIds: [clip.id], addClips });
      audioEngine.invalidatePrepared(clip.songId);
      const after = useStore.getState();
      return addClips.map((c, i) => {
        const at = after.clips.find((x) => x.id === c.id);
        return `${names[i]} (${after.tracks.find((t) => t.id === at?.trackId)?.name ?? ''})`;
      });
    }
    // O original fica mudo (dá para apagar depois ou desligar o mudo para comparar). Se uma parte
    // caiu na mesma faixa dele (ex.: guitarra separada de um áudio de Guitarras), o original vai
    // para uma faixa "(original)" ao lado, na mesma pasta, para não ficar um clipe sobre o outro.
    const tracks = useStore.getState().tracks;
    const own = tracks.find((t) => t.id === clip.trackId);
    const sharesTrack = useStore.getState().clips.some((c) => c.id !== clip.id && c.trackId === clip.trackId
      && c.songId === clip.songId && c.id.includes('-split-') && c.startTime < clip.startTime + clip.duration && clip.startTime < c.startTime + c.duration);
    let originalTrack = clip.trackId;
    if (sharesTrack && own?.parentId) originalTrack = trackForStem(own.parentId, `${own.name} (original)`);
    store.updateClip(clip.id, { mute: true, trackId: originalTrack, name: `${baseName(clip.name)} (original)` });
    audioEngine.invalidatePrepared(clip.songId);
    return names;
  } catch (err) {
    if ((err as Error)?.message === CANCELLED || cancelled) return [];
    throw err;
  } finally {
    running = false;
  }
}

// ---------- Situação para a tela (painel de progresso) ----------

export type StemSplitStatus = {
  state: 'idle' | 'working' | 'done' | 'error';
  clipName: string;
  percent: number;
  message: string;
};

let status: StemSplitStatus = { state: 'idle', clipName: '', percent: 0, message: '' };
const listeners = new Set<() => void>();
function setStatus(next: StemSplitStatus) {
  status = next;
  listeners.forEach((l) => l());
}
export function subscribeStemSplit(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function getStemSplitStatus(): StemSplitStatus { return status; }
export function dismissStemSplit(): void { setStatus({ ...status, state: 'idle' }); }

function listNames(names: string[]): string {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}`;
}

/** Botões "Separar stems" e "Separar vozes" do clique direito: roda a separação e mostra o andamento no painel. */
export async function startClipStemSplit(clipId: string, voices = false): Promise<void> {
  const clip = useStore.getState().clips.find((c) => c.id === clipId);
  if (!clip || running) return;
  setStatus({ state: 'working', clipName: clip.name, percent: 0, message: 'Preparando o áudio...' });
  try {
    const names = await splitClipStems(clipId, (p) => setStatus({ ...status, percent: p.percent, message: p.message }), voices);
    if (!names.length) { setStatus({ ...status, state: 'idle' }); return; }
    setStatus({
      state: 'done', clipName: clip.name, percent: 100,
      message: `Separado em ${names.length} ${names.length === 1 ? 'parte' : 'partes'}: ${listNames(names)}. ${voices ? 'Para voltar ao áudio de antes, use Desfazer.' : 'O áudio original continua no projeto, mudo.'}`,
    });
  } catch (err) {
    setStatus({ state: 'error', clipName: clip.name, percent: 0, message: `Não deu para separar: ${(err as Error)?.message ?? String(err)}.` });
  }
}
