import { useStore } from '@/store';
import { bpmAdjustToAlpha, stretchClipAudio, tempoFromBpm } from '@/lib/timeStretch';
import { waveformPeaks } from '@/lib/waveformPeaks';
import { computeNextSongId } from '@/lib/playFlow';
import { getClipPlayerWorkletUrl } from '@/lib/clipPlayerWorklet';
import { clipPlayLength, ensureSongLoaded, getClipAudio, onAudioLibraryCleared, getClipPlayAudio, getClipSource, isSongLoaded, loadFailure, missingClipIds, openClipAudio, putClipAudio, retainSongs } from '@/lib/audioLibrary';
import { deviceSampleRate } from '@/lib/audioDecoder';
import { loadHeads, loadStretchedHeads, wantsStretchedHead } from '@/lib/instantStart';
import { releaseSharedStore, setReuseCap, setSharedTransport, sharedTransportOn } from '@/lib/sharedClipStore';
import { clearStartCache, configureStartCache, getStart, hasStart, putStart, rankByOrder, startCacheEpoch, startCachePlan, startCacheSeconds, startCacheStats, startKey, startSlice, type StartRank } from '@/lib/startCache';
import { clearProcessedStart, configureProcessedStart, getProcessedStart, hasProcessedStart, processedKey, processedStartEpoch, processedStartPlan, processedStartSeconds, processedStartStats, putProcessedStart, renderProcessedStart } from '@/lib/processedStart';
import { headInputSpan, voiceLeadFrames, type StretchHead } from '@/lib/stretchHead';
import { ClipHandle, ClipGainShim, ClipPanShim, readTrackPlayerKey, setTrackPlayerOffHandler, TrackPlayerPool, type LaunchInfo } from '@/lib/trackPlayer';
import { armDelayFor, dropIfOwned, emptyRelaunch, holdsSeekEntry, holdsSeekLaunch, LAUNCH_CAP_MS, outputTimeOf, sameLane, splitReusable, STARTED_CHECK_MS, waitArmed, type LaneSnapshot } from '@/lib/songSwitch';
import { audioStreamer, diskStreamer, DISK_CHUNK_FRAMES, PRIORITY_NEXT, PRIORITY_ON_AIR } from '@/lib/audioStreamer';
import type { DiskHandle, InitialWindow, RangeReader, StreamHandle } from '@/lib/audioStreamer';
import { cachedRangeReader, cachedRangeReaders, openRangeReader, openRangeReaders } from '@/lib/diskSource';
import type { HeadAudio, StretchedHead } from '@/lib/instantStart';
import { entryExists, markUsed, readEntry, readyDir, renderedName, writeEntry } from '@/lib/readyStore';
import { sortedRegions } from '@/lib/regions';
import { isFixedLevelTrack, songLevelGain } from '@/lib/songLevel';
import { entryPoint, hasSliceParams, medleySlices, paramsAt, playableEnd, skipJumpAt, sliceParams } from '@/lib/medley';
import { publishMeters, resetMeters } from '@/lib/meterBus';
import { isTimecodeTrackId, masterSilenced, NO_OUTPUT, TIMECODE_TRACK_ID } from '@/lib/timecode';
import { interfaceMissing, isDirectRoute, resolveMasterOutput, resolveRoute, routeAlsoMaster, routeBase, type MasterOutput } from '@/lib/outputRoute';
import { trackAlsoMaster } from '@/lib/routeDisplay';
import { TimecodePlayer } from '@/lib/timecodePlayer';
import { LoudnessWindow, kWeightingNodes } from '@/lib/loudnessMeter';
import { AntiClipInsert, antiClipActive, loadPeakLimiter } from '@/lib/antiClip';
import { isUserInteracting } from '@/lib/interactionTracker';
import { iniciarAudioDiag, registrarDiag, tomarToque } from '@/lib/audioDiag';
import { AudioClockWatch, WATCH_MS } from '@/lib/audioClockWatch';
import { PlayerCheck, type CheckVerdict } from '@/lib/playerCheck';
import { reportAppError, secondsSinceAiJob } from '@/lib/appErrorReport';
import { MAESTRO_IA_TRACK_ID } from '@/lib/narrations';
import { canRestampSignature, clipsToAttachLive } from '@/lib/liveAttach';
import { placeRemountOnGrid, quietSwapFrame } from '@/lib/clickRemount';
import { remountClickAudio, type ClickRemount } from '@/lib/clickRemountClient';
import { measureStep, nominalStretchLeadMs, reduceForMeasure } from '@/lib/stretchLatency';
import { evaluateFadeCurve } from '@/types';
import type { AudioClip, Song, SongRegion, Track } from '@/types';
import type { ClipAudio } from '@/lib/audioLibrary';

const RETIME_LEAD = 0.06;
/** Salto de loop mais perto que isto de uma troca de BPM/tom acontece primeiro, e a troca vem logo depois. */
const RETIME_JUMP_GAP = 0.005;
// Medidas guardadas do adiantamento do SoundTouch (uma por faixa e andamento).
const STRETCH_LEADS_MAX = 512;
// Pedaço da cópia reduzida feito de uma vez na thread da tela: 5 s de áudio, cerca de 1 ms de trabalho.
const REDUCE_PIECE_FRAMES = 30000;
const LEAD_WORKER_IDLE_MS = 30_000;
const METER_FFT = 2048;
export const MAGIC_SUM_GAIN = 0.5;
/**
 * Rampa da tecla liga/desliga do Master (segundos). A porta do Master para a placa e o geral dos
 * canais com saída própria andam juntos, no mesmo tempo: sem estalo no PA e sem um lado chegar antes.
 */
export const MASTER_POWER_RAMP = 0.05;
// Trecho lido do disco antes de largar. Os primeiros ~0,7 s seguram o Play (como antes); mais um
// pedaço (DISK_CHUNK_FRAMES, ~1,4 s) é lido logo em seguida e entra junto se chegar dentro de
// START_EXTRA_WAIT_MS. Só quando a primeira leitura voltou rápido (START_FAST_FIRST_MS).
// Com só 0,7 s no reprodutor, uma trava da tela logo depois do Play (menu, Modo show) deixava a
// faixa sem dado antes de o leitor antecipado entregar o próximo trecho: o som engasgava.
const START_FIRST_SECONDS = 0.7;
const START_WINDOW_SECONDS = 4;
// Espera máxima pelo resto da janela: além disso o Play sairia perceptivelmente mais lento, e o
// leitor antecipado (prioridade da música no ar) busca o que faltar logo depois.
const START_EXTRA_WAIT_MS = 50;
/** Leitura do trecho da largada sem resposta: a música larga assim mesmo e a faixa entra quando o áudio chegar. */
const START_READ_TIMEOUT_MS = 2500;
/** Com nenhuma faixa lida ainda, quanto mais esperar (cobre a troca de cópia e de worker travados). */
const START_EMPTY_WAIT_MS = 10_000;
const START_TOGETHER_MS = 400;
// Primeira leitura (todas as faixas) mais lenta que isso: o leitor é lento (conversão de taxa) e o
// extra não chegaria a tempo; só atrasaria o leitor antecipado.
const START_FAST_FIRST_MS = 80;
// Clipes que começam mais que isso depois do ponto de Play ficam fora da leitura da largada.
const START_SKIP_AHEAD_S = 8;
// Quanto o Play espera um preparo da mesma música que já está em andamento.
const PLAY_WAITS_PREPARE_MS = 500;
// Quanto o Play espera o começo da música preparada pelo disco chegar (a faixa que passar disso entra quando chegar).
const BUNDLE_START_WAIT_MS = 1200;

/**
 * Trechos da largada de cada faixa, na ordem: o primeiro e, logo depois dele, o extra que chegou
 * a tempo (cada um do jeito que veio do leitor, sem juntar num bloco novo).
 */
function windowsOf(first: Map<string, InitialWindow>, extra: Map<string, Int16Array[]>): Map<string, InitialWindow[]> {
  const out = new Map<string, InitialWindow[]>();
  for (const [id, w] of first) {
    const list: InitialWindow[] = [w];
    const more = extra.get(id);
    if (more?.[0]?.length) list.push({ start: w.start + (w.channels[0]?.length ?? 0), channels: more });
    out.set(id, list);
  }
  return out;
}

// Margem da troca do começo ajustado (BPM/tom) para o áudio inteiro: o timer roda na tela, e com
// 1,5 s uma trava maior que isso deixava todas as faixas mudas no fim do trecho ajustado.
const HANDOFF_MARGIN_SECONDS = 4;
// Folga do horário da troca: o aviso vai a todas as faixas antes de o horário chegar.
const HANDOFF_LEAD = 0.2;
// Depois de um Play, por quanto tempo as análises de fundo esperam (ver isSettling).
const SETTLE_MS = 5000;
// Começos prontos do setlist (startCache): uma música a cada WARM_TICK_MS com a tela livre; a que não
// abriu tenta de novo depois de WARM_RETRY_MS.
const WARM_TICK_MS = 1500;
const WARM_RETRY_MS = 60_000;
// Diário 'som': a hora de saída pelo relógio da placa (getOutputTimestamp) só vale quando concorda
// com a do relógio do contexto mais a latência informada. Na Scarlett 18i20 (04/12) ele marcava
// a saída ~1,5 s depois, com a latência informada em 67 ms: todo 'som' vinha 1,5 s maior.
const SOUND_TS_TOLERANCE_MS = 80;
// Começos guardados depois de uma largada a frio: quanto copiar por volta da tela, antes de dar a vez.
const KEEP_SLICE_MS = 4;
// Começos já processados (BPM ou tom mudado) tocando: um clipe por vez e, depois de cada um, uma
// pausa do mesmo tamanho (no máximo metade de um núcleo para o worker), nunca menos que isto.
const HEAD_PAUSE_MIN_MS = 20;
// Depois da troca cruzada do LR mágico (rampa de 15 ms), quando a entrada do caminho fechado sai.
const PATH_PARK_MS = 50;

/** Dois caminhos montados [normal, separado]; só o ativo fica com a entrada ligada. */
interface PathSwitch {
  gates: [GainNode, GainNode];
  /** Ligação de entrada de cada caminho: [origem, destino]. */
  links: [[AudioNode, AudioNode], [AudioNode, AudioNode]];
  linked: [boolean, boolean];
  timer: ReturnType<typeof setTimeout> | null;
}

import { directOutFaderGain, faderToGain } from '@/lib/faderScale';
import { lateClipIds, setDiskLag } from '@/lib/diskLag';
export { faderToGain };

export function volumeToDb(volume: number): number {
  if (volume <= 0.0001) return -Infinity;
  return 20 * Math.log10(faderToGain(volume));
}

// Limiter de segurança de masterização (brickwall transparente, estilo broadcast/live-sound):
// protege o master de qualquer estouro/distorção sem "maximizar" ou alterar o volume percebido.
// Ratio 20:1 é o máximo da Web Audio API — na prática funciona como um limiter, não um compressor normal.
export function createSafetyLimiter(ctx: BaseAudioContext): DynamicsCompressorNode {
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -1;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.15;
  return limiter;
}

// Trilhas não-melódicas: apenas bateria, percussões, click e maestro não sofrem transposição de tom (tuner).
// A faixa "Guia" (voz guia) É melódica e deve transpor junto com a música quando o tuner for alterado.
const NON_MELODIC_ROOTS = new Set(['track-bateria', 'track-percussoes', 'track-click', 'track-maestro']);

/**
 * Fala do Maestro (a voz do maestro por IA e a régua das falas): entram quase sem rampa, para a
 * primeira sílaba cair exatamente na linha da grade, junto com o click.
 */
export function isSpeechTrack(track: Track): boolean {
  return track.id === MAESTRO_IA_TRACK_ID || track.parentId === 'track-maestro';
}

/**
 * Faixas que entram quase secas no Play (0,2 ms): fala do Maestro e Click. Com a rampa normal
 * (10 a 20 ms) o primeiro click saía abafado, porque o som dele chega no pico em ~7 ms.
 */
export function entersDry(track: Track): boolean {
  // a faixa Maestro de cima também é fala (gravada ou o Maestro IA consolidado)
  return isSpeechTrack(track) || track.id === 'track-maestro' || track.id === 'track-click' || track.parentId === 'track-click';
}

/**
 * Rampa de entrada (em amostras) de uma faixa que começa a tocar. O click sempre entra seco: o som
 * dele chega ao pico em ~7 ms, e uma rampa maior abafa e atrasa a batida em que a pessoa entrou.
 * Fala entra seca no Play e com 5 ms num pulo (cair no meio de uma sílaba não pode estalar).
 */
export function entryFadeFrames(track: Track | undefined, normal: number, fast: boolean): number {
  if (track && (track.id === 'track-click' || track.parentId === 'track-click')) return 10;
  if (track && entersDry(track)) return fast ? 256 : 10;
  return normal;
}

export function isMelodicTrack(track: Track, all: Track[]): boolean {
  let t: Track | undefined = track;
  while (t) {
    if (NON_MELODIC_ROOTS.has(t.id)) return false;
    t = t.parentId ? all.find((x) => x.id === t!.parentId) : undefined;
  }
  return true;
}

function chainHas(track: Track, allTracks: Track[], pred: (t: Track) => boolean): boolean {
  let t: Track | undefined = track;
  while (t) {
    if (pred(t)) return true;
    t = t.parentId ? allTracks.find((x) => x.id === t!.parentId) : undefined;
  }
  return false;
}

function treeHasSolo(track: Track, allTracks: Track[]): boolean {
  if (track.solo) return true;
  const fromChildren = track.children.some((id) => {
    const c = allTracks.find((x) => x.id === id);
    return c ? treeHasSolo(c, allTracks) : false;
  });
  if (fromChildren) return true;
  return allTracks.some((c) => c.parentId === track.id && treeHasSolo(c, allTracks));
}

const isStemClip = (c: AudioClip) => !isTimecodeTrackId(c.trackId);
const isClickTrack = (track: Track | undefined) => !!track && (track.id === 'track-click' || track.parentId === 'track-click');
/** Andamentos remontados do click que cada música pede (música atual e fatias do medley). */
const CLICK_TEMPOS_MAX = 4;
/** Memória máxima do estoque de click remontado. Item da música no ar ou em preparo nunca sai. */
const CLICK_STOCK_BYTES = 320 * 1024 * 1024;
/** O salto do loop tem de estar pelo menos isto depois da troca do click; senão a troca espera ele passar. */
const CLICK_SWAP_GUARD = 0.03;
/** Play com BPM/tom alterados espera até isto pelo click remontado, para a primeira batida não passar pelo SoundTouch. */
const CLICK_STOCK_WAIT_MS = 450;
/** Leitura do click inteiro no worker que passa disto (disco parado) volta para a leitura em trechos. */
const CLICK_SHARED_READ_MS = 20_000;
/** Com a música já aberta na memória, a leitura pelo worker espera menos: o áudio aberto serve na hora. */
const CLICK_OPEN_SHARED_READ_MS = 3000;

/**
 * Click remontado guardado em memória compartilhada (quando o programa usa: sharedTransportOn),
 * copiado uma vez quando fica pronto. Antes cada Play com BPM/tom mudados copiava o click da
 * música inteira (24 MB por canal numa música de 4,5 min) na thread da tela, dentro do clique:
 * cerca de 130 ms por troca (perfil de 04/12). Sem memória compartilhada fica como veio.
 */
export function shareClickRemount(r: ClickRemount): ClickRemount {
  if (!sharedTransportOn() || typeof SharedArrayBuffer === 'undefined' || isSharedClick(r)) return r;
  const copy = (a: Int16Array) => {
    const s = new Int16Array(new SharedArrayBuffer(a.byteLength));
    s.set(a);
    return s;
  };
  const left = copy(r.left);
  return { ...r, left, right: r.right === r.left ? left : copy(r.right) };
}

export function isSharedClick(r: ClickRemount): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && r.left.buffer instanceof SharedArrayBuffer;
}

export function channelGainFor(track: Track, allTracks: Track[], volume: number): number {
  // o timecode só obedece ao próprio mudo: solo e mudo das outras faixas não o calam
  if (isTimecodeTrackId(track.id)) return track.mute ? 0 : faderToGain(volume);
  const anySolo = allTracks.some((t) => t.solo && !isTimecodeTrackId(t.id));
  const inSoloChain = chainHas(track, allTracks, (t) => t.solo) || treeHasSolo(track, allTracks);
  // Padrão de estúdio (Logic Pro / Pro Tools): Solo SEMPRE vence Mudo na própria faixa/grupo —
  // soar uma faixa que ficou muda antes (ex.: trilha de ambiência mutada por padrão pela IA)
  // precisa tocar imediatamente, sem precisar desligar o mudo manualmente primeiro.
  if (inSoloChain) return faderToGain(volume);
  const audible = !anySolo && !chainHas(track, allTracks, (t) => t.mute);
  return audible ? faderToGain(volume) : 0;
}

// Ganho do modo DAW por clipe (gain/mute/solo): sempre vale na reprodução e na
// exportação, independente do DAW estar ligado para edição — ligar/desligar o DAW só
// mostra ou esconde os controles. Solo de clipe é restrito à própria música (como o
// solo de faixa é restrito à mixagem inteira), senão um solo isolado silenciaria shows
// com várias músicas abertas ao mesmo tempo.
// Padrão de estúdio: Solo sempre vence Mudo no próprio clipe (mesma regra de channelGainFor).
export function clipGainFor(clip: AudioClip, songClips: AudioClip[]): number {
  if (clip.solo) return clip.gain ?? 1;
  if (clip.mute) return 0;
  const anySolo = songClips.some((c) => c.solo);
  if (anySolo && !clip.solo) return 0;
  return clip.gain ?? 1;
}

/** "Contexto" parado em `t` para o scheduleClipFade (ele só lê currentTime): marcação no relógio provisório. */
function clockAt(t: number): BaseAudioContext {
  return { currentTime: t } as unknown as BaseAudioContext;
}

// Agenda a rampa de fade in/out do clipe no próprio clipGain, por cima do ganho base
// (faixa × clipe). Entra em vigor a partir de "agora" (currentTime), cobrindo tanto o
// início normal do clipe quanto pular/retroceder para dentro do meio de um fade — nesse
// caso calcula quanto da rampa já passou e agenda só o resto, sem salto de volume.
// "local"/playDuration/localOffset ficam em segundos de música (mesma unidade de
// clip.fadeIn/fadeOut/duration); whenWall é o relógio real do contexto. alpha converte
// delta de música em delta de relógio (wall = música × alpha), igual ao resto da engine.
// glide > 0 (fader, mudo ou solo mexidos com o clipe tocando): em vez de pular para o valor novo,
// desliza do volume atual até ele nesse tempo e segue o fade a partir dali, sem estalo.
// from: reagenda só a partir desse instante (salto de loop ou troca de BPM já marcados). O que
// está agendado antes dele continua valendo: até ali a música segue no relógio antigo.
function scheduleClipFade(
  clipGain: GainNode,
  ctx: BaseAudioContext,
  baseGain: number,
  clip: AudioClip,
  playDuration: number,
  playbackStartTime: number,
  alpha: number,
  glide = 0,
  from?: number,
) {
  const fadeIn = Math.max(0, clip.fadeIn ?? 0);
  const fadeOut = Math.max(0, clip.fadeOut ?? 0);
  const now = from === undefined ? ctx.currentTime : Math.max(from, ctx.currentTime);
  try {
    // rampa em andamento que atravessa o instante fica cortada nele, no valor que ela teria ali
    if (from !== undefined && clipGain.gain.cancelAndHoldAtTime) clipGain.gain.cancelAndHoldAtTime(now);
    else clipGain.gain.cancelScheduledValues(now);
  } catch { /* ignore */ }

  const clipWallStart = playbackStartTime + clip.startTime * alpha;
  const clipWallEnd = clipWallStart + playDuration * alpha;

  if (fadeIn <= 0 && fadeOut <= 0) {
    if (now < clipWallStart) {
      try {
        clipGain.gain.setValueAtTime(0, now);
        clipGain.gain.setValueAtTime(baseGain, clipWallStart);
        clipGain.gain.setValueAtTime(0, clipWallEnd);
      } catch {
        clipGain.gain.value = baseGain;
      }
    } else if (now < clipWallEnd) {
      try {
        clipGain.gain.setValueAtTime(baseGain, now);
        clipGain.gain.setValueAtTime(0, clipWallEnd);
      } catch {
        clipGain.gain.value = baseGain;
      }
    } else {
      try { clipGain.gain.setValueAtTime(0, now); } catch { clipGain.gain.value = 0; }
    }
    return;
  }

  const fadeOutStartOffset = Math.max(fadeIn, playDuration - fadeOut);
  const wallFadeInEnd = clipWallStart + fadeIn * alpha;
  const wallFadeOutStart = clipWallStart + fadeOutStartOffset * alpha;

  const curveIn = clip.fadeCurveIn ?? 'linear';
  const curveOut = clip.fadeCurveOut ?? 'linear';

  // Se o ponto de reprodução ainda não alcançou o início do clipe:
  if (now + glide < clipWallStart) {
    try {
      // 1. Silêncio antes do clipe começar (NUNCA vaza áudio antes do início do clipe!)
      clipGain.gain.setValueAtTime(0, now);
      // 2. No exato instante em que o clipe começa, crava em 0
      clipGain.gain.setValueAtTime(0, clipWallStart);

      // 3. Rampa exata do Fade In: inicia no início do clipe e dura o tamanho do fade
      if (fadeIn > 0) {
        const STEPS = curveIn === 'linear' ? 1 : 16;
        for (let i = 1; i <= STEPS; i++) {
          const frac = i / STEPS;
          const t = clipWallStart + frac * fadeIn * alpha;
          const g = evaluateFadeCurve(curveIn, frac, true) * baseGain;
          clipGain.gain.linearRampToValueAtTime(g, t);
        }
      } else {
        clipGain.gain.setValueAtTime(baseGain, clipWallStart);
      }

      // 4. Platô: mantém baseGain do fim do Fade In até o início do Fade Out
      if (fadeOut > 0 && wallFadeOutStart > wallFadeInEnd) {
        clipGain.gain.setValueAtTime(baseGain, wallFadeOutStart);
      }

      // 5. Rampa exata do Fade Out
      if (fadeOut > 0) {
        const STEPS = curveOut === 'linear' ? 1 : 16;
        for (let i = 1; i <= STEPS; i++) {
          const frac = i / STEPS;
          const t = wallFadeOutStart + frac * fadeOut * alpha;
          const g = evaluateFadeCurve(curveOut, frac, false) * baseGain;
          clipGain.gain.linearRampToValueAtTime(g, t);
        }
      } else {
        clipGain.gain.setValueAtTime(0, clipWallEnd);
      }
    } catch {
      clipGain.gain.value = baseGain;
    }
    return;
  }

  // Se já estamos dentro da reprodução do clipe (com glide, o ponto de referência é o fim do deslize):
  const ref = now + Math.max(0, glide);
  const currentOffset = (ref - clipWallStart) / alpha;
  let currentG = baseGain;
  if (currentOffset < fadeIn && fadeIn > 0) {
    currentG = evaluateFadeCurve(curveIn, currentOffset / fadeIn, true) * baseGain;
  } else if (currentOffset >= fadeOutStartOffset && fadeOut > 0) {
    const frac = Math.min(1, (currentOffset - fadeOutStartOffset) / fadeOut);
    currentG = evaluateFadeCurve(curveOut, frac, false) * baseGain;
  } else if (currentOffset >= playDuration) {
    currentG = 0;
  }

  try {
    if (ref > now) {
      clipGain.gain.setValueAtTime(clipGain.gain.value, now);
      clipGain.gain.linearRampToValueAtTime(currentG, ref);
    } else {
      clipGain.gain.setValueAtTime(currentG, now);
    }

    // Continua o Fade In restante se estivermos no meio dele
    if (ref < wallFadeInEnd && fadeIn > 0) {
      const STEPS = curveIn === 'linear' ? 1 : 16;
      for (let i = 1; i <= STEPS; i++) {
        const frac = i / STEPS;
        const t = clipWallStart + frac * fadeIn * alpha;
        if (t > ref) {
          const g = evaluateFadeCurve(curveIn, frac, true) * baseGain;
          clipGain.gain.linearRampToValueAtTime(g, t);
        }
      }
    }

    // Platô até o Fade Out
    if (fadeOut > 0 && wallFadeOutStart > ref) {
      clipGain.gain.setValueAtTime(baseGain, wallFadeOutStart);
    }

    // Fade Out
    if (fadeOut > 0 && ref < clipWallEnd) {
      const STEPS = curveOut === 'linear' ? 1 : 16;
      for (let i = 1; i <= STEPS; i++) {
        const frac = i / STEPS;
        const t = wallFadeOutStart + frac * fadeOut * alpha;
        if (t > ref) {
          const g = evaluateFadeCurve(curveOut, frac, false) * baseGain;
          clipGain.gain.linearRampToValueAtTime(g, t);
        }
      }
    } else if (ref < clipWallEnd) {
      clipGain.gain.setValueAtTime(0, clipWallEnd);
    }
  } catch {
    clipGain.gain.value = baseGain;
  }
}

interface ChannelNode {
  gain: GainNode;
  panner: StereoPannerNode;
  /** Volume igual entre os VS: ganho da música no ar, depois do fader e antes do medidor. */
  level: GainNode;
  /** Anti-clip: limitador de pico (-0,1 dBFS) entre o nível e o medidor, liga e desliga por canal. */
  antiClip: AntiClipInsert;
  analyser: AnalyserNode;
  source: AudioBufferSourceNode | null;
  /** Separa L/R do canal quando ele sai num par estéreo da interface */
  splitter?: ChannelSplitterNode;
  /**
   * Ramo da saída própria: toda rota direta passa por ele, e ele leva o geral do Master desligado
   * (o fader do Master vira o volume dos canais com saída própria). O geral fica sempre aqui, nunca
   * no nível do canal: ligar o MASTER do canal não troca o geral de lugar e o som não salta.
   */
  directOut?: GainNode;
  /**
   * Envio ao Master do MASTER por canal (do analisador ao masterGain, fora do geral). Ligado o
   * tempo todo na rota direta; a chave MASTER só sobe ou desce o ganho dele em rampa.
   */
  masterSend?: GainNode;
  /** Medidor estéreo: o sinal do canal separado em L e R, cada lado com o seu analisador */
  meterSplit: ChannelSplitterNode;
  meterL: AnalyserNode;
  meterR: AnalyserNode;
}

/** Quanto antes do começo do clipe o reprodutor volta ao circuito (o SoundTouch precisa pré-aquecer). */
const GATE_AHEAD_S = 4;
/** Depois do fim do clipe (cauda, fade) ainda ligado. */
const GATE_TAIL_S = 1.5;
const GATE_TICK_MS = 150;
/** Depois de uma largada, quanto a preparação da próxima música espera (ver prepareSong). */
const PREPARE_AFTER_START_MS = 3000;

interface ActiveClip {
  node: AudioWorkletNode;
  clipStartTime: number;
  scheduledStartWall: number;
  durationSeconds: number;
  sampleRate: number;
  bufferLength: number;
  clipGain: GainNode;
  clipPanner: StereoPannerNode | null;
  trackId: string;
}

/** Pista armada numa largada: quem a thread de áudio espera confirmar. */
interface ArmedLane {
  clipId: string;
  node: AudioWorkletNode;
}

interface PreparedPending {
  clipId: string;
  node: AudioWorkletNode;
  clipStartTime: number;
  clipDuration: number;
  ready: Promise<void>;
  sampleRate: number;
  bufferLength: number;
  clipGain: GainNode;
  clipPanner: StereoPannerNode | null;
  trackId: string;
}

interface PreparedBundle {
  songId: string;
  signature: string;
  /** Reprodutores alimentados direto do disco (a música não precisa estar aberta na memória). */
  disk?: boolean;
  pending: PreparedPending[];
  /** Estado e identidade da fonte na criação do reprodutor. */
  snapshots: Map<string, { audio: ReturnType<typeof getClipAudio>; trimStart: number; duration: number; trackId: string }>;
  /**
   * Largada (arm) que está armando estas pistas (reprodutor por faixa); 0 ou ausente: nenhuma. O
   * silêncio atrasado do Stop não mexe nelas, e só o dono desiste (um Play mais velho não solta o
   * preparo que um mais novo pegou).
   */
  claimed?: number;
}

/** Como makeClipPlayer monta o reprodutor de um clipe (ver lá). */
interface ClipPlayerSetup {
  /** Entrega o áudio ao reprodutor (e o que precisa chegar a ele antes do áudio). */
  feed: (node: AudioWorkletNode) => void;
  /** Volume inicial do ganho do clipe; sem ele o ganho fica como nasceu (a rampa cuida). */
  gain?: number;
  /** Desligado do circuito (parkNode) em vez de ligado ao ganho do clipe já. */
  park?: boolean;
  /** Abre o canal antes do pan do clipe; sem isso, só na hora de ligar a ele. */
  channelFirst?: boolean;
  /** Acerta fader e pan do canal: só quando ele acabou de nascer, ou sempre. */
  channelLevels?: 'fresh' | 'always';
  /** Música do clipe: escolhe entre clip-player e reprodutor por faixa (chave vs_track_player). */
  songId: string;
}

function effectivePan(trackId: string, trackPan: number, lrActive: boolean): number {
  if (isTimecodeTrackId(trackId)) return 0;
  if (!lrActive) return trackPan;
  if (trackId === 'track-guia' || trackId === 'track-click' || trackId === 'track-maestro') return -1;
  return 1;
}

// Com BPM ou tom fora do original, todas as faixas passam pelo mesmo processamento (mesmo atraso).
function songNeedsProcessing(song: Song | undefined): boolean {
  if (!song) return false;
  if ((song.bpmAdjust ?? 0) !== 0 || song.tuner !== 0) return true;
  return !!song.medley?.some((p) => (p.bpmAdjust ?? 0) !== 0 || (p.tuner ?? 0) !== 0);
}

/**
 * SoundTouch nas pistas a partir de um ponto: só onde o trecho tem BPM ou tom fora do original.
 * Todas as faixas seguem juntas (mesmo atraso) e a troca de trecho (retimeLive) liga ou desliga
 * todas no mesmo instante, com cruzamento. Antes a música inteira processava se UM trecho do
 * medley mudava o tom: 80 pistas pré-aquecendo SoundTouch no mesmo bloco paravam a thread de áudio.
 */
function processFor(params: { bpmAdjust: number; tuner: number }): boolean {
  return params.bpmAdjust !== 0 || params.tuner !== 0;
}

/** O que muda o som de uma música ao vivo: BPM e tom dela e de cada fatia do medley. */
function playbackKey(song: Song): string {
  return `${song.bpmAdjust ?? 0}|${song.tuner}|${(song.medley ?? []).map((p) => `${p.id}:${p.bpmAdjust ?? ''}:${p.tuner ?? ''}`).join(',')}`;
}

function pitchFromCents(cents: number): number {
  return Math.pow(2, cents / 1200);
}

/** Tom aplicado a uma faixa: bateria, percussão, click e guia nunca mudam de tom. */
export function headPitchFor(clip: AudioClip): number {
  const { songs, tracks } = useStore.getState();
  const track = tracks.find((t) => t.id === clip.trackId);
  if (track && !isMelodicTrack(track, tracks)) return 1;
  return pitchFromCents((songs.find((s) => s.id === clip.songId)?.tuner ?? 0) * 100);
}

const STABLE_MODE_LS = 'vs_stable_audio';
const RENDER_CONCURRENCY = Math.min(8, Math.max(2, (navigator.hardwareConcurrency || 4) - 1));
const RENDER_DELAY_MS = 350;
const RENDER_TIMEOUT_MS = 60_000;
interface SongNode {
  clipId: string;
  node: AudioWorkletNode;
  trackId: string;
}

/**
 * Aviso da tela que é problema do som tocando (vai ao painel do dono), e não informação de uso (importação, grade,
 * arrastar, escolha de música, lembretes, IA).
 */
export function playbackProblem(message: string): boolean {
  if (/^(Lembrete|Importação|Já existe|Grade|Arrastar|Escolha|Modo Avançado|O Avançado|A IA)/i.test(message)) return false;
  return /tocando|tocar|não entr|faixa|áudio|placa|saída|disco|som/i.test(message);
}

class AudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private masterLimiter: DynamicsCompressorNode | null = null;
  private masterAnalyser: AnalyserNode | null = null;
  private meterSmoothed = new Map<string, number>();
  // Medidores leem 2048 amostras (~43 ms) a cada ~33 ms: nenhuma amostra fica sem ser vista.
  // Com 256 eles enxergavam só ~16% do sinal, perdiam picos e o anti-clip baixava de menos.
  private meterScratch = new Float32Array(METER_FFT);
  // Pico do master ANTES do limiter de segurança: é ele que diz se o master está estourando
  // (depois do limiter o sinal nunca passa do teto, e o clip nunca aparecia).
  private masterPreAnalyser: AnalyserNode | null = null;
  private meterLastUpdate = new Map<string, number>();
  private channels: Map<string, ChannelNode> = new Map();
  private meterInterval: number | null = null;
  private clipGains = new Map<string, GainNode>();
  private clipPanners = new Map<string, StereoPannerNode>();
  private activeClips = new Map<string, ActiveClip>();
  private playbackStartTime = 0;
  private playbackOffset = 0;
  private isPlaying = false;
  private currentSongId: string | null = null;
  private songEndTimeout: number | null = null;
  private playbackAlpha = 1;
  private playbackCents = 0;
  private playGeneration = 0;
  private workletReady: Promise<void> | null = null;
  /** O módulo do worklet já carregou neste contexto: a largada não precisa ceder a vez para ele. */
  private workletLoaded = false;
  private seekLock: { active: boolean; targetTime: number } = { active: false, targetTime: 0 };
  private seekRequest = 0;
  private prepared: Map<string, PreparedBundle> = new Map();
  private preparing: Map<string, Promise<void>> = new Map();
  private stableMode = localStorage.getItem(STABLE_MODE_LS) !== '0';
  // placa escolhida pelo usuário; null = segue a saída padrão do Mac
  private sinkId: string | null = null;
  // placa padrão do Mac em que o áudio foi fixado enquanto não há placa escolhida
  private defaultSinkId: string | null = null;
  private nodeRenderKey = new WeakMap<AudioWorkletNode, string>();
  private renderTimers = new Map<string, number>();
  private renderRuns = new Map<string, number>();
  private renderingSongs = new Map<string, { done: number; total: number }>();
  // Evita repetir o mesmo aviso de áudio ausente a cada nova tentativa da mesma música no ar.
  private warnedSongs = new Map<string, number>();
  // A música no ar ainda toca só pelo começo pronto (o áudio inteiro está abrindo).
  private headOnly = false;
  // Clipes que já terminaram de tocar nesta passada (drained no worklet)
  private endedClips = new Set<string>();
  // As faixas no ar ainda leem o começo já ajustado.
  private partialActive = false;
  private partialTimer: number | null = null;
  private outputMerger: ChannelMergerNode | null = null;
  private masterSplitter: ChannelSplitterNode | null = null;
  /** 'off' com o Master calado de verdade, senão 'canal|estéreo' (os medidores leem daqui). */
  private masterRouteKey: string | null = null;
  /**
   * Porta do Master para a placa: calar e religar o Master é uma rampa nela, sem cortar a ligação
   * (sem estalo no PA). Nova a cada troca de placa, junto com o outputMerger.
   */
  private masterOutGate: GainNode | null = null;
  /** Divide a porta em L e R quando o Master sai num par estéreo. */
  private masterOutSplit: ChannelSplitterNode | null = null;
  /** Saída em que a porta está ligada ('canal|estéreo'), mesmo com o Master calado. */
  private masterWired: string | null = null;
  private masterMeterL: AnalyserNode | null = null;
  private masterMeterR: AnalyserNode | null = null;
  private outputCount = 2;
  private routedTo = new Map<string, string>();
  private timecode: TimecodePlayer | null = null;
  private timecodeClipId: string | null = null;
  // Entrega em andamento do áudio de cada reprodutor (ver audioStreamer).
  private feeds = new Map<AudioWorkletNode, StreamHandle>();
  // Reprodutores que largaram pelo começo pronto e já receberam o áudio inteiro.
  private headFed = new WeakMap<AudioWorkletNode, ClipAudio>();
  // Faixas no ar que ficaram sem dado a tempo (o áudio chegou atrasado do disco) e desde quando.
  private starvedSince = new Map<string, number>();
  private starvedTimer: ReturnType<typeof setTimeout> | null = null;

  private createPlayer(ctx: AudioContext, totalFrames: number, options: Record<string, unknown>): AudioWorkletNode {
    const node = new AudioWorkletNode(ctx, 'clip-player', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: { totalFrames, ...options },
    });
    node.onprocessorerror = () => this.handleDeadPlayer(node);
    return node;
  }

  /**
   * Cria o reprodutor de um clipe e a corrente dele até o canal: reprodutor, ganho do clipe e,
   * na faixa dentro de pasta, o pan dela, ligados ao canal da pasta (ou da própria faixa).
   * Cada caminho (preparo da memória, preparo do disco, largada e entrada no ar) mantém a ordem
   * e os ajustes que já tinha: as opções só escolhem entre eles. O registro nos mapas, a escuta
   * do reprodutor e a largada ficam com quem chama.
   */
  private makeClipPlayer(
    ctx: AudioContext,
    track: Track,
    target: Track,
    tracks: Track[],
    lr: boolean,
    totalFrames: number,
    options: Record<string, unknown>,
    o: ClipPlayerSetup,
  ): { node: AudioWorkletNode; clipGain: GainNode; clipPan: StereoPannerNode | null } {
    if (this.trackModeFor(o.songId)) return this.makeTrackClip(ctx, track, target, tracks, lr, totalFrames, options, o);
    const node = this.createPlayer(ctx, totalFrames, options);
    o.feed(node);
    const clipGain = ctx.createGain();
    if (o.gain !== undefined) clipGain.gain.value = o.gain;
    if (o.park) this.parkNode(node, clipGain);
    else node.connect(clipGain);
    const openChannel = (): ChannelNode => {
      const freshChannel = !this.channels.has(target.id);
      const channel = this.ensureChannel(target.id);
      if (o.channelLevels === 'always' || (o.channelLevels === 'fresh' && freshChannel)) {
        channel.gain.gain.value = channelGainFor(target, tracks, target.volume);
        channel.panner.pan.value = effectivePan(target.id, target.pan, lr);
      }
      return channel;
    };
    const early = o.channelFirst ? openChannel() : null;
    let clipPan: StereoPannerNode | null = null;
    if (track.parentId) {
      clipPan = ctx.createStereoPanner();
      clipPan.pan.value = effectivePan(track.id, track.pan, lr);
      clipGain.connect(clipPan);
      clipPan.connect((early ?? openChannel()).gain);
    } else {
      clipGain.connect((early ?? openChannel()).gain);
    }
    return { node, clipGain, clipPan };
  }

  // ---------- Reprodutor por faixa (chave vs_track_player, teste interno) ----------
  //
  // Com a chave ligada, o clipe vira uma pista no nó 'track-player' da faixa (trackPlayer.ts). A
  // ClipHandle tem a cara de um AudioWorkletNode e o ganho do clipe é um GainShim: o resto do
  // motor (feeds, listen, gate, conferência, fades, Stop) segue o mesmo nos dois caminhos.
  private trackPool: TrackPlayerPool | null = null;
  /** Caminho escolhido por música: lido uma vez por música tocada, nunca no meio dela. */
  private trackMode = new Map<string, boolean>();

  private trackModeFor(songId: string): boolean {
    let on = this.trackMode.get(songId);
    if (on === undefined) {
      on = readTrackPlayerKey();
      this.trackMode.set(songId, on);
    }
    return on;
  }

  /** Solta os nós 'track-player' sem pista das faixas que não existem mais no projeto. */
  private releaseIdleTrackNodes() {
    if (!this.trackPool) return;
    const keep = new Set(useStore.getState().tracks.map((t) => t.id));
    this.trackPool.releaseIdle(keep, 30);
  }

  /** Lê a chave de novo para a música que vai largar (não no meio dela); preparo do outro caminho cai. */
  private refreshTrackMode(songId: string) {
    if (this.isPlaying && this.currentSongId === songId) return;
    const was = this.trackMode.get(songId);
    const on = readTrackPlayerKey();
    this.trackMode.set(songId, on);
    if (was !== undefined && was !== on) this.invalidatePrepared(songId, true);
  }

  /** Preparo feito pelo outro caminho (a chave mudou entre o preparo e o Play): não é usado. */
  private bundleOtherMode(songId: string, bundle: PreparedBundle): boolean {
    const on = this.trackModeFor(songId);
    return bundle.pending.some((p) => (p.node instanceof ClipHandle) !== on);
  }

  private makeTrackClip(
    ctx: AudioContext,
    track: Track,
    target: Track,
    tracks: Track[],
    lr: boolean,
    totalFrames: number,
    options: Record<string, unknown>,
    o: ClipPlayerSetup,
  ): { node: AudioWorkletNode; clipGain: GainNode; clipPan: StereoPannerNode | null } {
    const pool = this.ensureTrackPool(ctx);
    const freshChannel = !this.channels.has(target.id);
    const channel = this.ensureChannel(target.id);
    if (o.channelLevels === 'always' || (o.channelLevels === 'fresh' && freshChannel)) {
      channel.gain.gain.value = channelGainFor(target, tracks, target.volume);
      channel.panner.pan.value = effectivePan(target.id, target.pan, lr);
    }
    const { player, panner } = pool.ensure(track.id, channel.gain, !!track.parentId);
    // laneError (ou o nó da faixa caiu): o mesmo tratamento do clip-player que parou com erro
    const handle = player.addClip({ totalFrames, ...options }, (h) => this.handleDeadPlayer(h as unknown as AudioWorkletNode));
    const node = handle as unknown as AudioWorkletNode;
    o.feed(node);
    // envClock: "agora" da marcação no relógio provisório de uma largada (provisionalEnv)
    const shim = handle.makeGain(() => this.envClock ?? ctx.currentTime);
    const clipGain = shim as unknown as GainNode;
    if (o.gain !== undefined) shim.gain.value = o.gain;
    if (o.park) this.parkNode(node, clipGain);
    else node.connect(clipGain);
    let clipPan: StereoPannerNode | null = null;
    if (panner) {
      panner.pan.value = effectivePan(track.id, track.pan, lr);
      clipPan = new ClipPanShim(panner.pan) as unknown as StereoPannerNode;
    }
    return { node, clipGain, clipPan };
  }

  private ensureTrackPool(ctx: AudioContext): TrackPlayerPool {
    if (!this.trackPool || this.trackPool.ctx !== ctx) {
      setTrackPlayerOffHandler((reason) => reportAppError('reprodutor_caiu', 'O motor novo (reprodutor por faixa) caiu com erro interno. As próximas músicas tocam no motor anterior até o programa abrir de novo.', { reason }, 'track-player-off'));
      this.trackPool = new TrackPlayerPool(ctx);
      this.trackPool.onLaunched = (arm, at, _asked, info) => this.noteLaunched(arm, at, info);
      this.trackPool.onNodeFault = (trackId, message) => this.noteNodeFault(trackId, message);
    }
    return this.trackPool;
  }

  /** "Agora" dos envelopes marcados no relógio provisório de uma largada (null: o do contexto). */
  private envClock: number | null = null;

  /**
   * Envelopes marcados em `fn` no relógio provisório da largada `arm`, decidida na thread de áudio
   * (a hora real ainda não voltou): saem com a largada e o "agora" deles é `at`, a hora pedida. A
   * pista guarda e aplica na hora real, deslocados pela diferença (clipPlayerProcessor.js,
   * settleEnv). Antes eles valiam na hora em que chegavam, e o ponto novo tocava com o envelope do
   * ponto antigo até a tela tratar o 'launched'. arm 0: relógio real, como sempre.
   */
  private provisionalEnv<T>(arm: number, at: number | null, fn: () => T): T {
    const pool = this.trackPool;
    if (!pool || !arm) return fn();
    const prevClock = this.envClock;
    if (at !== null) this.envClock = at;
    try {
      return pool.withEnvArm(arm, fn);
    } finally {
      this.envClock = prevClock;
    }
  }

  /**
   * Largada decidida no áudio desta música (ou de qualquer uma, sem songId) ainda sem a hora real
   * ('launched'): o relógio da música é provisório. A hora real sempre volta em até LAUNCH_CAP_MS
   * (prazo da thread de áudio); passado bem disso, não segura mais nada.
   */
  private clockProvisional(songId?: string | null): boolean {
    const p = this.launchPending;
    if (!p || !p.asap || p.gen !== this.playGeneration) return false;
    if (songId && p.songId !== songId) return false;
    return performance.now() - p.sentAt < LAUNCH_CAP_MS + 1000;
  }

  /** Largada pendente em cujo relógio provisório os envelopes de agora são marcados (0: nenhuma). */
  private pendingEnvArm(): number {
    return this.clockProvisional() ? this.launchPending!.arm : 0;
  }

  // ---------- Troca de música armada (reprodutor por faixa, songSwitch.ts) ----------
  //
  // A hora da largada só é marcada depois que todas as pistas da música confirmam ('armed') que o
  // áudio do ponto de largada já está nelas. A ordem vai a todos os nós no mesmo bloco (relógio
  // compartilhado, ou uma mensagem por nó sem ele), e nenhuma pista pula áudio para alcançar as
  // outras: o catchUpLateStart fica só para a busca e como rede de segurança.

  /** Geração de cada largada armada (única no motor; o processador compara com a da pista). */
  private launchGen = 0;
  /** Cada playSong conta um: arma em andamento de um Play anterior desiste. */
  private startRequest = 0;
  private armWaiters = new WeakMap<AudioWorkletNode, { arm: number; resolve: () => void }>();
  /** Pistas que já soaram depois de uma largada armada (aviso 'started'). */
  private startedLanes = new WeakSet<AudioWorkletNode>();
  private startedTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Pistas de preparos derrubados (edição, preparo incompleto) que ainda tocam o mesmo áudio: por
   * música e clipe, com o que tocavam. O próximo preparo ou Play usa estas em vez de criar outra.
   */
  private spareLanes = new Map<string, Map<string, { p: PreparedPending; snap: LaneSnapshot }>>();

  /**
   * Largada armada nesta música? Com a chave ligada, sempre: também na busca rápida (cursor na
   * régua que precisa remontar os reprodutores), que antes marcava a hora sem esperar as pistas e
   * pulava o áudio de quem recebia a ordem tarde.
   */
  private armsLaunch(songId: string, _fastSeek: boolean): boolean {
    return this.trackModeFor(songId);
  }

  /** Espera o 'armed' desta pista para a largada `arm`. */
  private armLane(node: AudioWorkletNode, arm: number): Promise<void> {
    return new Promise<void>((resolve) => this.armWaiters.set(node, { arm, resolve }));
  }

  private noteArmed(node: AudioWorkletNode, arm: unknown) {
    const w = this.armWaiters.get(node);
    if (!w || w.arm !== arm) return;
    this.armWaiters.delete(node);
    w.resolve();
  }

  /** Para o diário e o painel do dono: quanto a troca esperou e quem não ficou pronto a tempo. */
  private noteArmWait(songId: string, clipIds: string[], late: number[], waitedMs: number) {
    registrarDiag({ tipo: 'largada-armada', duracaoMs: waitedMs, faixa: `${clipIds.length - late.length}/${clipIds.length}` });
    if (late.length === 0) return;
    const store = useStore.getState();
    const names: string[] = [];
    for (const i of late) {
      registrarDiag({ tipo: 'pista-sem-largada', faixa: clipIds[i] });
      const clip = store.clips.find((c) => c.id === clipIds[i]);
      if (clip) names.push(clip.name);
    }
    const song = store.songs.find((s) => s.id === songId);
    console.warn('[audioEngine] faixas sem o começo pronto na largada; entram alinhadas quando o áudio chegar', names);
    reportAppError('largada_pista_atrasada', `Na troca para "${song?.name ?? 'música'}", ${late.length === 1 ? '1 faixa não ficou pronta' : `${late.length} faixas não ficaram prontas`} em ${LAUNCH_CAP_MS / 1000} s e ${late.length === 1 ? 'entrou' : 'entraram'} depois, no tempo certo: ${names.slice(0, 6).join(', ')}.`, {
      faixas: late.length, total: clipIds.length, esperaMs: Math.round(waitedMs),
    }, songId);
  }

  /** Largada armada que chegou atrasada a uma pista: só acontece se a thread de áudio parou. */
  private noteLateLaunch(songId: string, clipId: string, ms: unknown) {
    const song = useStore.getState().songs.find((s) => s.id === songId);
    reportAppError('largada_atrasada', `A largada de "${song?.name ?? 'música'}" chegou ${typeof ms === 'number' ? ms : '?'} ms atrasada a uma faixa (o som do computador parou nesse instante).`, {
      ms, tocando: this.isPlaying,
    }, `${songId}|${clipId}`);
  }

  /** A preparada desta música vale para o Play agora (mesma conta do startSong). */
  private bundleUsable(songId: string, bundle: PreparedBundle): boolean {
    const expectedSig = this.bundleSignature(songId, bundle);
    return !!(expectedSig && bundle.signature === expectedSig && !this.hasDeadNode(bundle)
      && this.coversAllClips(songId, bundle.pending.map((p) => p.clipId)) && !this.bundleOtherMode(songId, bundle));
  }

  /**
   * Arma as pistas de uma música preparada no ponto de largada (cada nó recebe uma mensagem só) e
   * espera todas confirmarem, com teto. A música no ar segue tocando enquanto isso. null: outro
   * Play ou um Stop chegou no meio. 'stale': o preparo saiu de uso na espera (edição, pista com
   * erro); quem chamou segue pelo caminho frio na hora, sem esperar o teto.
   */
  /**
   * armBundle sem nenhum await (contexto andando, worklet carregado e a thread de áudio decide a
   * largada): manda a armação e volta na hora.
   */
  private armBundleNow(songId: string, bundle: PreparedBundle, startOffset: number): { arm: number; lanes: ArmedLane[] } {
    return this.armBundleSend(songId, bundle, startOffset, this.getContext()).got;
  }

  private async armBundle(songId: string, bundle: PreparedBundle, startOffset: number): Promise<{ arm: number; lanes: ArmedLane[] } | 'stale' | null> {
    const gen = this.playGeneration;
    const req = this.startRequest;
    const ctx = this.getContext();
    await this.wake(ctx);
    await this.ensureWorklet();
    if (gen !== this.playGeneration || req !== this.startRequest) return null;
    const { got, waits, ids, decided } = this.armBundleSend(songId, bundle, startOffset, ctx);
    // A thread de áudio decide a largada (relógio de 48 bytes): a tela não espera as pistas. A
    // música no ar sai e a nova entra quando todas confirmarem, sem ida e volta pela tela.
    if (decided) return got;
    const { arm, lanes } = got;
    const stale = () => this.prepared.get(songId) !== bundle;
    const { late, aborted, waitedMs } = await waitArmed(waits, LAUNCH_CAP_MS, () => gen !== this.playGeneration || req !== this.startRequest || stale());
    if (aborted) {
      // preparo derrubado na espera: o shelveLanes/dispose já calou as pistas
      if (stale() && gen === this.playGeneration && req === this.startRequest) {
        if (bundle.claimed === arm) bundle.claimed = 0;
        return 'stale';
      }
      this.releaseArm(songId, bundle, arm);
      return null;
    }
    this.noteArmWait(songId, ids, late, waitedMs);
    return { arm, lanes };
  }

  /** Parte síncrona do armBundle: ganhos, escuta e a busca armada de cada pista, num lote por nó. */
  private armBundleSend(songId: string, bundle: PreparedBundle, startOffset: number, ctx: AudioContext): {
    got: { arm: number; lanes: ArmedLane[] }; waits: Promise<void>[]; ids: string[]; decided: boolean;
  } {
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    const clipsNow = store.clips.filter((c) => c.songId === songId && isStemClip(c));
    const params = song ? paramsAt(song, startOffset) : { bpmAdjust: 0, tuner: 0 };
    const alpha = bpmAdjustToAlpha(params.bpmAdjust);
    const cents = params.tuner * 100;
    const tracks = store.tracks;
    const arm = ++this.launchGen;
    bundle.claimed = arm;
    const waits: Promise<void>[] = [];
    const ids: string[] = [];
    const lanes: ArmedLane[] = [];
    const send = () => {
      for (const p of bundle.pending) {
        const track = tracks.find((t) => t.id === p.trackId);
        if (!track) continue;
        const clip = clipsNow.find((c) => c.id === p.clipId);
        const local = startOffset - p.clipStartTime;
        const offsetSamples = local > 0 ? Math.min(p.bufferLength, Math.floor(local * p.sampleRate)) : 0;
        // ganho certo já, com a pista calada e sem hora: o fade do Stop tinha deixado em 0. O fade
        // do clipe é marcado de novo na largada.
        const gTarget = (track.parentId ? channelGainFor(track, tracks, track.volume) : 1) * (clip ? clipGainFor(clip, clipsNow) : 1);
        try {
          p.clipGain.gain.cancelScheduledValues(ctx.currentTime);
          p.clipGain.gain.setValueAtTime(gTarget, ctx.currentTime);
        } catch { p.clipGain.gain.value = gTarget; }
        this.listen(p.node, songId, p.clipId);
        waits.push(this.armLane(p.node, arm));
        ids.push(p.clipId);
        lanes.push({ clipId: p.clipId, node: p.node });
        const tempo = tempoFromBpm(params.bpmAdjust);
        const pitch = isMelodicTrack(track, tracks) ? pitchFromCents(cents) : 1;
        const process = processFor(params);
        try {
          p.node.port.postMessage({
            type: 'seek', offsetSamples, fadeInFrames: entryFadeFrames(track, offsetSamples > 0 ? 512 : 1, offsetSamples > 0),
            tempo, pitch, process, dropPartial: true, arm, armDelay: armDelayFor(p.clipStartTime, startOffset, alpha),
            // começo já processado deste ponto (BPM ou tom mudado): a pista confirma sem pré-aquecer
            head: this.processedHeadFor(clip, p.sampleRate, p.bufferLength, offsetSamples, tempo, pitch, process),
          });
        } catch { /* ignore */ }
        this.focusFeed(p.node, offsetSamples, PRIORITY_ON_AIR, armDelayFor(p.clipStartTime, startOffset, alpha));
      }
    };
    const pool = this.ensureTrackPool(ctx);
    // a conta das confirmadas passa a ser desta largada antes de qualquer pista receber a ordem
    pool.openLaunch(arm);
    pool.batch(send);
    return { got: { arm, lanes }, waits, ids, decided: pool.decidesLaunch };
  }

  /**
   * Largada armada que não vai acontecer (outro Play, Stop): as pistas desarmam, caladas, e a
   * leitura delas sai da frente da música no ar. Só mexe se esta largada ainda é a dona do preparo.
   */
  private releaseArm(songId: string, bundle: PreparedBundle, arm: number) {
    if (bundle.claimed !== arm) return;
    bundle.claimed = 0;
    if (this.prepared.get(songId) !== bundle) return;
    for (const p of bundle.pending) {
      this.hushLane(p.node);
      this.focusFeed(p.node, 0, PRIORITY_NEXT);
      const w = this.armWaiters.get(p.node);
      if (w && w.arm === arm) this.armWaiters.delete(p.node);
    }
  }

  /**
   * Larga as pistas armadas com `arm` em `at`, todas juntas, e marca a conferência de 2 s. Com
   * `lanes` e o relógio de 48 bytes, a largada sai na thread de áudio assim que todas confirmarem
   * (nunca antes de `at`); o timecode entra na hora real ('launched').
   */
  private launchArmed(songId: string, arm: number, at: number, gen: number, kind: 'troca' | 'busca' = 'troca', lanes?: ArmedLane[], timecode?: { remind: boolean }) {
    const pool = this.trackPool;
    const asap = !!(lanes && pool?.decidesLaunch);
    this.launchPending = { arm, at, gen, songId, epoch: this.transportEpoch, songPos: this.playbackOffset, kind, asap, lanes: lanes ?? null, timecode: timecode ?? null, sentAt: performance.now() };
    if (asap && lanes && pool) pool.launchWhenArmed(arm, lanes.length, at, at + LAUNCH_CAP_MS / 1000);
    else pool?.launch(arm, at);
    this.scheduleStartedCheck(songId, gen);
  }

  /** A thread de áudio decide a largada desta música (sem a tela esperar as pistas)? */
  private launchDecided(songId: string, fastSeek: boolean): boolean {
    return this.armsLaunch(songId, fastSeek) && this.ensureTrackPool(this.getContext()).decidesLaunch;
  }

  /** Última largada armada enviada: a thread de áudio diz a hora real dela ('launched'). */
  private launchPending: {
    arm: number; at: number; gen: number; songId: string; epoch: number; songPos: number; kind: 'troca' | 'busca';
    /** decidida na thread de áudio: a hora real quase sempre é outra (não é atraso) */
    asap: boolean;
    lanes: ArmedLane[] | null;
    /** timecode que entra na hora real */
    timecode: { remind: boolean } | null;
    sentAt: number;
  } | null = null;

  /**
   * Diário 'som': do clique/tecla do dono até a largada sair na caixa. Conta pelo relógio do
   * contexto (a largada em `ctxTime` sai da thread de áudio em ctxTime - currentTime) mais a
   * latência que a placa informa (baseLatency + outputLatency). O relógio da placa
   * (getOutputTimestamp) só substitui essa conta quando concorda com ela: na Scarlett 18i20 ele
   * marcava a saída ~1,5 s depois (latência informada de 67 ms), e todo 'som' vinha 1,5 s maior.
   */
  private noteSound(kind: 'troca' | 'busca', ctxTime: number) {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = performance.now();
    const toque = tomarToque(now);
    if (toque === null) return;
    const saida = outputTimeOf(ctxTime, now, ctx.currentTime, (ctx.baseLatency || 0) + (ctx.outputLatency || 0), (() => {
      try { return ctx.getOutputTimestamp(); } catch { return null; }
    })(), SOUND_TS_TOLERANCE_MS);
    registrarDiag({ tipo: 'som', faixa: kind, duracaoMs: Math.round(saida - toque) });
  }

  /**
   * A thread de áudio adiou a largada (ela parou e, quando viu a ordem, a hora já tinha passado).
   * As pistas entraram juntas na hora nova, sem pular áudio: o relógio da música, os fades, o
   * timecode, o loop e o fim da música passam para a mesma hora.
   */
  private noteLaunched(arm: number, at: number, info?: LaunchInfo) {
    const p = this.launchPending;
    if (!p || p.arm !== arm) return;
    this.launchPending = null;
    // click remontado que ficou pronto com o relógio ainda provisório: troca depois do acerto
    const clickLater = this.clickAfterLaunch.delete(p.songId);
    if (p.gen === this.playGeneration) this.noteSound(p.kind, at);
    const ctx = this.ctx;
    // outro Play, Stop ou busca já remarcou o relógio
    const current = !!ctx && p.gen === this.playGeneration && p.epoch === this.transportEpoch && this.isPlayingSong(p.songId);
    if (p.asap && p.lanes) {
      // quanto a largada esperou as pistas (da ordem à decisão) e quem não confirmou até o prazo
      const late: number[] = [];
      p.lanes.forEach((l, i) => {
        const w = this.armWaiters.get(l.node);
        if (w && w.arm === arm) { late.push(i); this.armWaiters.delete(l.node); }
      });
      if (info?.deadline) registrarDiag({ tipo: 'largada-lenta', faixa: `${info.armed}/${info.expected}` });
      // espera medida no relógio do áudio: da ordem (p.at, "agora" na tela) até a hora decidida
      if (current) this.noteArmWait(p.songId, p.lanes.map((l) => l.clipId), info?.deadline ? late : [], Math.max(0, (at - p.at) * 1000));
    }
    const d = at - p.at;
    if (current && p.timecode) this.startTimecode(p.songId, p.songPos, at, p.timecode.remind);
    // decidida no áudio: o acerto vale sempre (a busca deixou fades, loop e fim para esta hora)
    if (!(d > 0.002) && !p.asap) return;
    if (!p.asap) registrarDiag({ tipo: 'largada-adiada', duracaoMs: Math.round(d * 1000) });
    if (!current || !ctx) return;
    this.playbackStartTime += d;
    for (const a of this.activeClips.values()) a.scheduledStartWall += d;
    if (this.armedLoop) this.disarmLoop(true);
    // As pistas já aplicaram na hora real o envelope marcado no relógio provisório (settleEnv no
    // processador). Este acerto, a partir da largada (nunca antes: o fade-out da voz trocada ainda
    // pode estar soando), alinha a cópia do envelope do lado da tela e quem não é pista.
    this.refreshClipFades(Math.max(ctx.currentTime, at), this.playbackStartTime, this.playbackAlpha || 1);
    if (!p.timecode) this.startTimecode(p.songId, p.songPos, at, false);
    this.rearmLoop();
    if (!this.armedLoop) {
      const song = useStore.getState().songs.find((s) => s.id === p.songId);
      if (song) this.scheduleSongEnd(song.duration);
    }
    // faixa que ficou de fora (pista que caiu, clipe novo) entra agora, no relógio certo: com o
    // relógio provisório ela entrava adiantada pela diferença até a música acabar
    if (p.asap) this.scheduleLiveAttach();
    if (clickLater) void this.ensureClickRemounts(p.songId);
  }

  /**
   * Músicas cujo click remontado ficou pronto entre a ordem de largada e o 'launched' (relógio da
   * música ainda provisório): a troca para o remontado espera o acerto do relógio (noteLaunched).
   */
  private clickAfterLaunch = new Set<string>();

  /**
   * Em até 2 s depois da largada: a pista que já devia estar tocando e não andou (o aviso 'started'
   * não veio) recebe uma busca nova no ponto de agora. Não para a música.
   */
  private scheduleStartedCheck(songId: string, gen: number) {
    if (this.startedTimer) clearTimeout(this.startedTimer);
    const epoch = this.transportEpoch;
    const watch = new Map<string, AudioWorkletNode>();
    for (const [clipId, a] of this.activeClips) {
      if (!(a.node instanceof ClipHandle)) continue;
      watch.set(clipId, a.node);
      // pista reaproveitada: o 'started' da largada anterior não vale para esta (o desta chega depois)
      this.startedLanes.delete(a.node);
    }
    this.startedTimer = setTimeout(() => {
      this.startedTimer = null;
      const ctx = this.ctx;
      // outro Play, Stop ou busca no meio: as pistas já receberam outra ordem
      if (!ctx || gen !== this.playGeneration || epoch !== this.transportEpoch || !this.isPlayingSong(songId)) return;
      const store = useStore.getState();
      const song = store.songs.find((s) => s.id === songId);
      const tracks = store.tracks;
      const stuck: string[] = [];
      for (const [clipId, node] of watch) {
        const a = this.activeClips.get(clipId);
        if (!a || a.node !== node || this.startedLanes.has(node) || this.endedClips.has(clipId)) continue;
        // ainda não era a hora dela
        if (a.scheduledStartWall > ctx.currentTime - 0.25) continue;
        const clip = store.clips.find((c) => c.id === clipId);
        if (!clip) continue;
        const at = ctx.currentTime + this.startLead(0.05);
        const time = (at - this.playbackStartTime) / (this.playbackAlpha || 1);
        const local = time - clip.startTime;
        if (local < 0) continue;
        const offsetSamples = Math.floor(local * a.sampleRate);
        if (offsetSamples >= a.bufferLength) continue;
        const params = song ? paramsAt(song, time) : { bpmAdjust: 0, tuner: 0 };
        const track = tracks.find((t) => t.id === clip.trackId);
        try {
          node.port.postMessage({
            type: 'seek', offsetSamples, startTime: at, fadeInFrames: entryFadeFrames(track, 1024, true), dropPartial: true,
            tempo: tempoFromBpm(params.bpmAdjust), pitch: track && isMelodicTrack(track, tracks) ? pitchFromCents(params.tuner * 100) : 1,
            process: processFor(params),
          });
        } catch { /* ignore */ }
        a.scheduledStartWall = at;
        this.focusFeed(node, offsetSamples, PRIORITY_ON_AIR, 0);
        registrarDiag({ tipo: 'pista-parada', faixa: clipId });
        stuck.push(clip.name);
      }
      if (stuck.length > 0) {
        console.warn('[audioEngine] faixas que não andaram depois da largada; recebem busca nova', stuck);
        reportAppError('pista_parada', `Em "${song?.name ?? 'música'}", ${stuck.length === 1 ? '1 faixa não andou' : `${stuck.length} faixas não andaram`} depois da largada e ${stuck.length === 1 ? 'foi religada' : 'foram religadas'}: ${stuck.slice(0, 6).join(', ')}.`, { faixas: stuck.length }, songId);
      }
    }, STARTED_CHECK_MS);
  }

  private laneBroken(node: AudioWorkletNode): boolean {
    return this.deadNodes.has(node) || this.failedFeeds.has(node) || (node instanceof ClipHandle && node.dead);
  }

  /**
   * Pistas de um preparo que saiu de uso: com a chave ligada, as que ainda tocam o mesmo áudio
   * (songSwitch.splitReusable) ficam guardadas, caladas, para o próximo preparo ou Play; o resto é
   * solto. Sem a chave (clip-player) tudo é solto, como antes.
   */
  private shelveLanes(songId: string, pending: PreparedPending[], before: PreparedBundle['snapshots']) {
    const handles = pending.filter((p) => p.node instanceof ClipHandle);
    const out: PreparedPending[] = pending.filter((p) => !(p.node instanceof ClipHandle));
    const usable = this.trackMode.get(songId) === true && this.isWanted(songId);
    const { keep, drop } = usable
      ? splitReusable(handles, before, this.preparedSnapshots(songId), (p) => this.laneBroken(p.node))
      : { keep: [] as PreparedPending[], drop: handles };
    out.push(...drop);
    let shelf = this.spareLanes.get(songId);
    for (const p of keep) {
      if (!shelf) {
        shelf = new Map();
        this.spareLanes.set(songId, shelf);
      }
      const old = shelf.get(p.clipId);
      if (old && old.p.node !== p.node) out.push(old.p);
      shelf.set(p.clipId, { p, snap: before.get(p.clipId)! });
      // calada, sem hora, e fora da frente da fila de leitura
      this.hushLane(p.node);
      this.focusFeed(p.node, 0, PRIORITY_NEXT);
    }
    if (out.length > 0) this.disposePreparedBundle({ songId, signature: '', pending: out, snapshots: new Map() });
  }

  /** Pista guardada deste clipe, se ainda toca o mesmo áudio (senão ela é solta aqui). */
  private takeSpare(songId: string, clipId: string, now: LaneSnapshot | undefined): PreparedPending | null {
    const shelf = this.spareLanes.get(songId);
    const s = shelf?.get(clipId);
    if (!shelf || !s) return null;
    shelf.delete(clipId);
    if (shelf.size === 0) this.spareLanes.delete(songId);
    if (!this.trackModeFor(songId) || this.laneBroken(s.p.node) || !sameLane(s.snap, now)) {
      this.disposePreparedBundle({ songId, signature: '', pending: [s.p], snapshots: new Map() });
      return null;
    }
    return s.p;
  }

  /**
   * Põe a pista guardada de volta no circuito da faixa (canal, pan da filha, ganho do clipe).
   * null: o nó da faixa mudou (a pista ficou num nó que saiu de uso); ela é solta.
   */
  private reviveLane(ctx: AudioContext, p: PreparedPending, track: Track, target: Track, tracks: Track[], lr: boolean, gain: number, channelLevels: 'fresh' | 'always'): PreparedPending | null {
    const handle = p.node as unknown as ClipHandle;
    const freshChannel = !this.channels.has(target.id);
    const channel = this.ensureChannel(target.id);
    if (channelLevels === 'always' || freshChannel) {
      channel.gain.gain.value = channelGainFor(target, tracks, target.volume);
      channel.panner.pan.value = effectivePan(target.id, target.pan, lr);
    }
    const { player, panner } = this.ensureTrackPool(ctx).ensure(track.id, channel.gain, !!track.parentId);
    if (!handle.ownedBy(player)) {
      this.disposePreparedBundle({ songId: '', signature: '', pending: [p], snapshots: new Map() });
      return null;
    }
    try {
      p.clipGain.gain.cancelScheduledValues(ctx.currentTime);
      p.clipGain.gain.setValueAtTime(gain, ctx.currentTime);
    } catch { p.clipGain.gain.value = gain; }
    let clipPanner: StereoPannerNode | null = null;
    if (panner) {
      panner.pan.value = effectivePan(track.id, track.pan, lr);
      clipPanner = new ClipPanShim(panner.pan) as unknown as StereoPannerNode;
    }
    return { ...p, clipPanner, trackId: track.id };
  }

  /** Solta as pistas guardadas de uma música (ou de todas). */
  private dropSpares(songId?: string) {
    const ids = songId ? [songId] : Array.from(this.spareLanes.keys());
    for (const id of ids) {
      const shelf = this.spareLanes.get(id);
      if (!shelf) continue;
      this.spareLanes.delete(id);
      this.disposePreparedBundle({ songId: id, signature: '', pending: Array.from(shelf.values()).map((s) => s.p), snapshots: new Map() });
    }
  }

  /** Passa a entregar o áudio ao reprodutor em trechos, começando por `fromFrame`. */
  private feed(node: AudioWorkletNode, audio: ClipAudio, fromFrame: number, priority: number, options?: { totalFrames?: number; availableFrames?: number }): StreamHandle {
    this.feeds.get(node)?.cancel();
    const target = options?.totalFrames !== undefined ? { channels: audio.channels, length: options.totalFrames } : audio;
    const handle = audioStreamer.start(node.port, target, { from: fromFrame, priority, availableFrames: options?.availableFrames });
    this.feeds.set(node, handle);
    void handle.done.then(() => { if (this.feeds.get(node) === handle) this.feeds.delete(node); });
    return handle;
  }

  // Músicas cujos reprodutores leem direto do disco, e quando a do ar terminou de chegar.
  private diskSongs = new Set<string>();
  private onAirDiskDone: { songId: string; done: Promise<void> } | null = null;

  private feedDisk(node: AudioWorkletNode, reader: RangeReader, fromFrame: number, priority: number, initial?: InitialWindow[], have?: Array<[number, number]>, leadS?: number): DiskHandle {
    this.feeds.get(node)?.cancel();
    const handle = diskStreamer.start(node.port, reader, { from: fromFrame, priority, initial, have, leadS });
    this.feeds.set(node, handle);
    this.failedFeeds.delete(node);
    void handle.done.then(() => {
      if (this.feeds.get(node) !== handle) return;
      this.feeds.delete(node);
      if (handle.failed) this.handleFailedFeed(node, reader, handle.delivered());
    });
    return handle;
  }

  // Reprodutores cujo áudio parou de chegar do disco no meio. Nunca são guardados nem reaproveitados:
  // um preparo com eles tocava mudo em todo Play, com a barra andando e os medidores parados.
  private failedFeeds = new WeakSet<AudioWorkletNode>();
  // O que cada um já tinha recebido: o reparo completa o que falta sem apagar o que está soando.
  private feedHave = new WeakMap<AudioWorkletNode, { length: number; stereo: boolean; ranges: Array<[number, number]> }>();
  private feedRepairs = new Map<string, number>();
  private feedRepairsGen = -1;
  private prepareRetries = new Map<string, number>();

  private handleFailedFeed(node: AudioWorkletNode, reader: RangeReader, ranges: Array<[number, number]>) {
    this.failedFeeds.add(node);
    this.feedHave.set(node, { length: reader.length, stereo: reader.channelCount > 1, ranges });
    console.warn('[audioEngine] o áudio de um reprodutor parou de chegar do disco');
    for (const [songId, b] of Array.from(this.prepared.entries())) {
      if (!b.pending.some((p) => p.node === node)) continue;
      this.invalidatePrepared(songId);
      this.retryPrepare(songId);
    }
    for (const [clipId, a] of this.activeClips) if (a.node === node) this.repairFeed(clipId);
  }

  /** Prepara de novo, com espera crescente, a música cujo preparo perdeu o áudio. */
  private retryPrepare(songId: string) {
    const n = (this.prepareRetries.get(songId) ?? 0) + 1;
    if (n > 3) return;
    this.prepareRetries.set(songId, n);
    window.setTimeout(() => {
      if (!this.isWanted(songId) || this.prepared.has(songId) || this.isPlayingSong(songId)) return;
      this.prepareSong(songId).catch(() => { /* o Play abre por conta própria */ });
    }, n * n * 1000);
  }

  /** Volta a entregar o áudio de uma faixa no ar: reabre a leitura e, se falhar de novo, abre a faixa inteira. */
  private repairFeed(clipId: string) {
    if (this.feedRepairsGen !== this.playGeneration) {
      this.feedRepairsGen = this.playGeneration;
      this.feedRepairs.clear();
    }
    const gen = this.playGeneration;
    const songId = this.currentSongId;
    const node = this.activeClips.get(clipId)?.node;
    if (!songId || !node) return;
    const n = (this.feedRepairs.get(clipId) ?? 0) + 1;
    if (n > 4) {
      const clip = useStore.getState().clips.find((c) => c.id === clipId);
      console.warn('[audioEngine] a faixa não voltou', clip?.name);
      useStore.getState().setPlaybackError(`Não consegui ler o áudio de "${clip?.name ?? 'uma faixa'}". Confira se o arquivo do projeto continua no lugar.`);
      return;
    }
    this.feedRepairs.set(clipId, n);
    const still = () => gen === this.playGeneration && this.activeClips.get(clipId)?.node === node;
    window.setTimeout(async () => {
      const clip = useStore.getState().clips.find((c) => c.id === clipId);
      if (!still() || !clip) return;
      const at = (rate: number) => Math.max(0, Math.floor((this.getCurrentTime() - clip.startTime) * rate));
      try {
        const reader = n === 1 ? await openRangeReader(clip) : null;
        if (!still()) return;
        const have = this.feedHave.get(node);
        const same = (length: number, stereo: boolean) => !!have && have.length === length && have.stereo === stereo;
        if (reader) {
          if (same(reader.length, reader.channelCount > 1)) {
            this.feedDisk(node, reader, at(reader.sampleRate), PRIORITY_ON_AIR, undefined, have!.ranges);
            return;
          }
          // outro tamanho de áudio: a troca só acontece com o trecho de agora já na mão
          const from = at(reader.sampleRate);
          const channels = await reader.read(from, Math.min(DISK_CHUNK_FRAMES, Math.max(0, reader.length - from)));
          if (!still()) return;
          this.feedDisk(node, reader, from, PRIORITY_ON_AIR, [{ start: from, channels }]);
          return;
        }
        const source = getClipSource(clipId);
        if (!getClipAudio(clipId) && source) {
          const audio = await openClipAudio(songId, clipId, source);
          if (!still()) return;
          putClipAudio(clipId, songId, audio);
        }
        const audio = getClipPlayAudio(clip);
        if (!audio) throw new Error('sem áudio');
        this.failedFeeds.delete(node);
        if (same(audio.length, audio.channels.length > 1)) {
          this.feeds.get(node)?.cancel();
          const handle = audioStreamer.resume(node.port, audio, have!.ranges, { from: at(audio.sampleRate), priority: PRIORITY_ON_AIR });
          this.feeds.set(node, handle);
          void handle.done.then(() => { if (this.feeds.get(node) === handle) this.feeds.delete(node); });
        } else this.feed(node, audio, at(audio.sampleRate), PRIORITY_ON_AIR);
      } catch {
        if (still()) this.repairFeed(clipId);
      }
    }, [0, 400, 1500, 4000][n - 1]);
  }

  /** Assinatura de um preparo lido do disco: só o que está na timeline, sem precisar do áudio aberto. */
  private diskSignature(songId: string): string | null {
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    if (!song) return null;
    const clips = store.clips.filter((c) => c.songId === songId && isStemClip(c)).sort((a, b) => a.id.localeCompare(b.id));
    if (clips.length === 0) return null;
    return `disk|${song.bpmAdjust}|${song.tuner}|` + clips.map((c) => `${c.id}|${c.trackId}|${c.startTime.toFixed(4)}|${c.duration.toFixed(4)}|${(c.trimStart ?? 0).toFixed(4)}|${(c.trimEnd ?? 0).toFixed(4)}|${c.gain ?? 1}|${c.mute ? 1 : 0}|${c.solo ? 1 : 0}|${(c.fadeIn ?? 0).toFixed(3)}|${(c.fadeOut ?? 0).toFixed(3)}|${c.fadeCurveIn ?? 'linear'}|${c.fadeCurveOut ?? 'linear'}|${getClipSource(c.id)?.size ?? 0}`).join('~');
  }

  private bundleSignature(songId: string, bundle: PreparedBundle | null | undefined): string | null {
    return bundle?.disk ? this.diskSignature(songId) : this.computePrepareSignature(songId);
  }

  /** Faixas do preparo pelo disco que ainda não receberam o trecho da largada. */
  private bundleStartMissing(bundle: PreparedBundle, startOffset: number): PreparedPending[] {
    return bundle.pending.filter((p) => {
      if (p.clipStartTime - startOffset > START_SKIP_AHEAD_S) return false;
      const from = Math.floor(Math.max(0, startOffset - p.clipStartTime) * p.sampleRate);
      if (from >= p.bufferLength) return false;
      const handle = this.feeds.get(p.node) as DiskHandle | StreamHandle | undefined;
      // sem leitura em andamento: o áudio inteiro já chegou
      if (!handle || !('delivered' in handle)) return false;
      const to = Math.min(p.bufferLength, from + Math.round(START_FIRST_SECONDS * p.sampleRate));
      return !handle.delivered().some(([a, b]) => a <= from && b >= to);
    });
  }

  /** Sobe a leitura do ponto de largada para a frente da fila e espera ela chegar. false: não chegou a tempo. */
  private async waitBundleStart(bundle: PreparedBundle, startOffset: number): Promise<{ ok: boolean; promoted: AudioWorkletNode[] }> {
    let missing = this.bundleStartMissing(bundle, startOffset);
    if (missing.length === 0) return { ok: true, promoted: [] };
    const promoted = missing.map((p) => p.node);
    for (const p of missing) this.focusFeed(p.node, Math.floor(Math.max(0, startOffset - p.clipStartTime) * p.sampleRate), PRIORITY_ON_AIR, Math.max(0, p.clipStartTime - startOffset));
    const until = performance.now() + BUNDLE_START_WAIT_MS;
    while (performance.now() < until) {
      await new Promise((r) => setTimeout(r, 20));
      missing = this.bundleStartMissing(bundle, startOffset);
      if (missing.length === 0) return { ok: true, promoted };
    }
    return { ok: false, promoted };
  }

  /** Lê já o trecho da largada de cada faixa (a música anterior segue tocando enquanto isso). */
  private async readStartWindows(clips: AudioClip[], readers: Map<string, RangeReader>, startOffset: number) {
    const out = new Map<string, InitialWindow>();
    const firstLen = new Map<string, number>();
    const t0 = performance.now();
    let windowClosed = false;
    const reads = clips.map(async (clip) => {
      const r = readers.get(clip.id);
      if (!r) return;
      // clipe que só entra bem depois do ponto de Play (falas do Maestro lá na frente): o leitor
      // antecipado busca na hora dele. Ler agora só disputava o disco com as faixas da largada.
      if (clip.startTime - startOffset > START_SKIP_AHEAD_S) return;
      const from = Math.min(r.length, Math.floor(Math.max(0, startOffset - clip.startTime) * r.sampleRate));
      if (from >= r.length) return;
      const want = Math.max(1, Math.round(START_FIRST_SECONDS * r.sampleRate));
      try {
        const channels = await r.read(from, want);
        if (windowClosed) return;
        out.set(clip.id, { start: from, channels });
        firstLen.set(clip.id, want);
      } catch { /* o leitor antecipado tenta de novo */ }
    });
    // Uma faixa presa não segura a largada das outras. Com o disco inteiro parado (HD externo
    // acordando), largar seria começar mudo: espera o primeiro áudio chegar, com a música anterior
    // ainda tocando, e dá um instante para as outras faixas entrarem juntas.
    const all = Promise.all(reads).then(() => true);
    const after = (ms: number) => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms));
    if (!(await Promise.race([all, after(START_READ_TIMEOUT_MS)])) && out.size === 0) {
      const until = performance.now() + START_EMPTY_WAIT_MS;
      while (out.size === 0 && performance.now() < until && !(await Promise.race([all, after(100)]))) { /* espera */ }
      if (out.size > 0) await Promise.race([all, after(START_TOGETHER_MS)]);
    }
    windowClosed = true;
    const firstMs = performance.now() - t0;
    const extra = new Map<string, Int16Array[]>();
    // Leitura lenta (WAV em outra taxa, convertido nos 2 workers do wavReader, ou disco ocupado):
    // pular o extra. Ele chegaria tarde, seria descartado e ainda ocuparia os workers na frente
    // dos primeiros trechos que o leitor antecipado pede logo depois do Play.
    if (firstMs >= START_FAST_FIRST_MS) {
      registrarDiag({ tipo: 'largada', duracaoMs: 0, leituraMs: firstMs });
      return windowsOf(out, extra);
    }
    // Resto da janela: um pedaço do leitor antecipado por faixa, todas juntas, com espera curta.
    // O que chegar a tempo entra no trecho da largada; o resto o leitor antecipado busca em seguida.
    let closed = false;
    const rest = Array.from(out.entries()).map(async ([id, w]) => {
      const r = readers.get(id);
      const got = w.channels[0]?.length ?? 0;
      if (!r || got < (firstLen.get(id) ?? Infinity)) return; // já chegou no fim do clipe
      const at = w.start + got;
      const n = Math.min(r.length - at, Math.round(START_WINDOW_SECONDS * r.sampleRate) - got, DISK_CHUNK_FRAMES);
      if (n <= 0) return;
      try {
        const chans = await r.read(at, n);
        if (!closed && chans[0]?.length) extra.set(id, chans);
      } catch { /* o leitor antecipado tenta de novo */ }
    });
    if (rest.length > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const w0 = performance.now();
      await Promise.race([
        Promise.all(rest),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, START_EXTRA_WAIT_MS); }),
      ]);
      if (timer) clearTimeout(timer);
      closed = true;
      // para medir no show: quanto a largada esperou pelo extra e quantas faixas ele cobriu
      registrarDiag({ tipo: 'largada', duracaoMs: performance.now() - w0, leituraMs: firstMs, faixa: `${extra.size}/${rest.length}` });
    }
    // O extra vai como um segundo trecho, logo depois do primeiro: sem juntar os dois num bloco
    // novo (o reprodutor guarda cada um como chegou).
    return windowsOf(out, extra);
  }

  private unfeed(node: AudioWorkletNode) {
    this.feeds.get(node)?.cancel();
    this.feeds.delete(node);
  }

  private focusFeed(node: AudioWorkletNode, fromFrame: number, priority?: number, leadS?: number) {
    this.feeds.get(node)?.focus(fromFrame, priority, leadS);
  }

  private listen(node: AudioWorkletNode, songId: string, clipId: string, onReady?: () => void) {
    node.port.onmessage = (ev) => {
      const type = ev.data?.type;
      if (type === 'pong') this.notePong(ev.data);
      else if (type === 'ready') onReady?.();
      else if (type === 'armed') this.noteArmed(node, ev.data.arm);
      else if (type === 'started') this.startedLanes.add(node);
      else if (type === 'ended') this.handleClipEnded(songId, clipId);
      else if (type === 'underrun') {
        // vai para o diário (window.__vsAudioDiag) antes do aviso da tela, que filtra atraso curto
        registrarDiag({ tipo: 'underrun', faixa: clipId, ...(typeof ev.data.ahead === 'number' ? { folgaQuadros: ev.data.ahead } : {}) });
        this.noteStarved(songId, clipId, true);
        if (this.isPlayingSong(songId)) this.gapSince.set(clipId, performance.now());
      } else if (type === 'recovered') {
        registrarDiag({ tipo: 'recovered', faixa: clipId });
        this.noteStarved(songId, clipId, false);
        this.noteGlitch(songId, clipId);
      } else if (type === 'late') {
        // ordem de largada chegou atrasada; o reprodutor já entrou adiantado pelo atraso
        registrarDiag({ tipo: 'largada-atrasada', faixa: clipId, duracaoMs: ev.data.ms });
        // largada armada que mesmo assim chegou atrasada: só se a thread de áudio parou (é erro)
        if (ev.data.launch === true) this.noteLateLaunch(songId, clipId, ev.data.ms);
      } else if (type === 'laneFailover') this.noteLaneFailover(songId, clipId, ev.data);
    };
  }

  /**
   * A pista quebrou na thread de áudio e a reserva assumiu no mesmo bloco, no mesmo ponto
   * (clipPlayerProcessor.js, recoverLane): o som não parou e nada precisa ser recriado. Fica no
   * diário e vai ao painel do dono, para o defeito não passar calado.
   */
  private noteLaneFailover(songId: string, clipId: string, d: Record<string, unknown>) {
    registrarDiag({ tipo: 'reserva', faixa: clipId });
    const st = useStore.getState();
    const clip = st.clips.find((c) => c.id === clipId);
    const song = st.songs.find((s) => s.id === songId);
    console.warn('[audioEngine] uma pista quebrou na thread de áudio e a reserva assumiu no mesmo ponto', clip?.name ?? clipId, d.message);
    reportAppError('reprodutor_caiu', `O reprodutor da faixa ${clip ? `"${clip.name}"` : 'de uma faixa'} deu erro em "${song?.name ?? 'música'}" e a reserva assumiu no mesmo ponto, sem parar o som.`, {
      reserva: true, erro: typeof d.message === 'string' ? d.message.slice(0, 300) : null, vez: d.count ?? null, tocando: this.isPlayingSong(songId),
    }, `reserva|${songId}|${clipId}`);
  }

  /** O nó de uma faixa teve erro fora das pistas, segurou e seguiu tocando ('nodeFault'). */
  private noteNodeFault(trackId: string, message: string) {
    const track = useStore.getState().tracks.find((t) => t.id === trackId);
    console.warn('[audioEngine] o reprodutor de uma faixa teve erro fora das pistas e seguiu tocando', track?.name ?? trackId, message);
    reportAppError('reprodutor_caiu', `O reprodutor da faixa ${track ? `"${track.name}"` : 'de uma faixa'} teve um erro e seguiu tocando.`, {
      reserva: true, no: true, erro: message.slice(0, 300), tocando: this.isPlaying,
    }, `no|${trackId}`);
  }

  // Nada fica mudo sem aviso: se o áudio de uma faixa chega atrasado, a faixa segue no tempo
  // certo em silêncio. Se o atraso passar do tempo de espera, uma etiqueta no canto diz qual faixa
  // está esperando o disco (atraso curto, enquanto a música carrega, passa sem aviso).
  private noteStarved(songId: string, clipId: string, starved: boolean) {
    if (!this.isPlaying || this.currentSongId !== songId || !this.activeClips.has(clipId)) return;
    if (!starved) this.starvedSince.delete(clipId);
    else if (!this.starvedSince.has(clipId)) this.starvedSince.set(clipId, performance.now());
    this.refreshStarved();
  }

  // ---------- Registro de problemas ao vivo (painel do dono e Telegram, appErrorReport.ts) ----------
  /** Faixa sem dado desde quando (falta que deu para ouvir vira engasgo). */
  private gapSince = new Map<string, number>();
  private glitches: { songId: string; gen: number; count: number; longestMs: number; tracks: Set<string>; timer: number | null } | null = null;

  /** Faixa voltou a ter dado: falta audível (mais de 40 ms), fora do começo da música, é um engasgo. */
  private noteGlitch(songId: string, clipId: string) {
    const since = this.gapSince.get(clipId);
    this.gapSince.delete(clipId);
    if (since === undefined || !this.isPlayingSong(songId)) return;
    const ms = performance.now() - since;
    if (ms < 40 || performance.now() - this.lastStartAt < 2000) return;
    const clip = useStore.getState().clips.find((c) => c.id === clipId);
    if (!this.glitches || this.glitches.songId !== songId || this.glitches.gen !== this.playGeneration) {
      this.glitches = { songId, gen: this.playGeneration, count: 0, longestMs: 0, tracks: new Set(), timer: null };
    }
    const g = this.glitches;
    g.count++;
    g.longestMs = Math.max(g.longestMs, ms);
    if (clip) g.tracks.add(clip.name);
    // junta os engasgos dos próximos 15 s num aviso só
    if (g.timer === null) {
      g.timer = window.setTimeout(() => {
        const song = useStore.getState().songs.find((s) => s.id === g.songId);
        reportAppError('engasgo', `O som engasgou ${g.count === 1 ? '1 vez' : `${g.count} vezes`} em "${song?.name ?? 'música'}" (a maior falha teve ${Math.round(g.longestMs)} ms).`, {
          vezes: g.count, maiorMs: Math.round(g.longestMs), faixas: [...g.tracks].slice(0, 12), musica: song?.name ?? null,
          faixasTocando: this.activeClips.size, stable: this.stableMode, base: this.ctx?.baseLatency ?? null,
        }, `${g.songId}|${g.gen}`);
      }, 15_000);
    }
  }

  private refreshStarved() {
    if (this.starvedTimer) { clearTimeout(this.starvedTimer); this.starvedTimer = null; }
    for (const id of this.starvedSince.keys()) if (!this.isPlaying || !this.activeClips.has(id)) this.starvedSince.delete(id);
    const { late, nextCheckIn } = lateClipIds(this.starvedSince, performance.now());
    const lateSet = new Set(late);
    const lateNames = useStore.getState().clips.filter((c) => lateSet.has(c.id)).map((c) => c.name);
    setDiskLag(lateNames);
    if (lateNames.length && this.currentSongId) {
      const song = useStore.getState().songs.find((s) => s.id === this.currentSongId);
      reportAppError('disco_atrasado', `Faixas mudas esperando o disco em "${song?.name ?? 'música'}": ${lateNames.slice(0, 6).join(', ')}.`, {
        faixas: lateNames.slice(0, 12), musica: song?.name ?? null, faixasTocando: this.activeClips.size,
      }, this.currentSongId);
    }
    if (nextCheckIn !== null) this.starvedTimer = setTimeout(() => { this.starvedTimer = null; this.refreshStarved(); }, nextCheckIn);
  }

  private clearStarved() {
    if (this.starvedTimer) { clearTimeout(this.starvedTimer); this.starvedTimer = null; }
    this.starvedSince.clear();
    setDiskLag([]);
  }

  /** Taxa de amostragem do motor, se ele já estiver aberto (o tocador lê o áudio nesta taxa, sem converter). */
  currentSampleRate(): number | null {
    return this.ctx && this.ctx.state !== 'closed' ? this.ctx.sampleRate : null;
  }

  getContext(): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      // Modo Show: blocos de áudio maiores, alguns milissegundos a mais de atraso e muito mais folga contra estalos.
      // A taxa fica presa à do áudio aberto: o tocador lê amostra por amostra, sem converter. Se a
      // saída padrão do Mac mudou de taxa depois (placa ligada com o programa aberto), o show
      // tocaria fora de velocidade e de tom; assim o navegador converte só na saída.
      const rate = deviceSampleRate();
      this.ctx = new AudioContext({ latencyHint: this.stableMode ? 'playback' : 'interactive', sampleRate: rate });
      if (this.ctx.sampleRate !== rate) console.warn('[audioEngine] taxa do motor diferente da do áudio aberto', this.ctx.sampleRate, rate);
      // O sistema suspendeu o áudio com a música tocando (placa trocada, Mac sem memória): volta
      // sozinho. Antes tudo ficava mudo até um Play novo ou trocar de música.
      const born = this.ctx;
      born.addEventListener('error', () => {
        reportAppError('erro_saida_som', 'A saída de som do programa deu erro (placa desligada ou o sistema derrubou o som).', { tocando: this.isPlaying, placa: this.sinkId ? 'placa escolhida' : 'padrão do sistema' });
      });
      born.onstatechange = () => {
        if (born === this.ctx && born.state === 'suspended' && this.isPlaying) void born.resume().catch(() => { /* tenta no próximo Play */ });
      };
      this.watchClock();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = faderToGain(useStore.getState().masterVolume);
      // Limiter de segurança no bus master: protege o show de estourar/distorcer, sem alterar o volume percebido.
      this.masterLimiter = createSafetyLimiter(this.ctx);
      this.masterAnalyser = this.ctx.createAnalyser();
      this.masterAnalyser.fftSize = METER_FFT;
      this.masterPreAnalyser = this.ctx.createAnalyser();
      this.masterPreAnalyser.fftSize = METER_FFT;
      this.masterGain.connect(this.masterPreAnalyser);
      this.limiterSplit = false;
      this.masterLimitOut = this.ctx.createGain();
      // masterGain -> limiter -> masterLimitOut é montado em applyLimiterMode (os dois caminhos)
      this.limiterGates = null;
      // contexto novo começa em 0 s: o relógio da última leitura volta junto, senão o LUFS fica parado
      this.loudness.clear();
      this.loudLastAt = -Infinity;
      this.loudL = null;
      this.loudR = null;
      this.applyLimiterMode();
      this.masterAntiClipSplit = null;
      this.masterAntiClipGates = null;
      this.applyMasterAntiClip();
      this.configureOutputs();
      // o limitador do anti-clip já fica carregado: ligar o botão age na hora
      loadPeakLimiter(this.ctx).catch((err) => console.warn('[anti-clip] limitador indisponível', err));
      if (this.sinkId) {
        this.applySink(this.ctx, this.sinkId)
          .then(() => this.configureOutputs())
          .catch(() => { /* placa indisponível: fica na saída padrão */ });
      }
    }
    return this.ctx;
  }

  private clockWatch = new AudioClockWatch();
  private clockReported = false;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  /** Largadas esperando o contexto acordar (com o serviço travado essa espera não termina sozinha). */
  private waking = 0;

  private async wake(ctx: AudioContext): Promise<void> {
    if (ctx.state !== 'suspended') return;
    this.waking++;
    try {
      // o pedido se perde se o serviço cair no meio: repete até o contexto andar
      for (let i = 0; i < 60 && ctx === this.ctx && ctx.state === 'suspended'; i++) {
        await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, WATCH_MS))]);
      }
    } finally { this.waking--; }
  }

  private watchClock() {
    const restart = window.vsDesktop?.restartAudioService;
    if (this.clockTimer || !restart) return;
    this.clockTimer = setInterval(() => {
      const ctx = this.ctx;
      if (!ctx || ctx.state === 'closed') return;
      // O motor nunca pausa o contexto de propósito: ligado ("running"), o relógio anda mesmo sem tocar. Conferir
      // também parado conserta o serviço travado pela criação do VS com IA (Mac Intel no limite) antes do Play,
      // em vez de o primeiro Play sair mudo.
      this.checkPlayers();
      const wanted = this.isPlaying || this.waking > 0 || ctx.state === 'running';
      if (!this.clockWatch.tick(wanted, ctx.currentTime, performance.now())) return;
      console.warn('[audioEngine] relógio do som parado: reiniciando o serviço de som');
      registrarDiag({ tipo: 'som-travado' });
      // uma vez por abertura do programa: o admin vê em quais computadores o som trava
      if (!this.clockReported) {
        this.clockReported = true;
        reportAppError('som_travado', 'O relógio do som parou e o serviço de som foi reiniciado.', { playing: this.isPlaying, secondsSinceAi: secondsSinceAiJob() });
      }
      void restart().catch(() => { /* tenta de novo na próxima verificação */ });
    }, WATCH_MS);
  }

  // ---------- Conferência dos reprodutores durante o Play (playerCheck.ts) ----------
  private playerCheck = new PlayerCheck();
  private checkTicks = 0;
  private checkRound = 0;
  private checkAsked = 0;
  private checkPongs: Array<Record<string, unknown> & { peak: number }> = [];
  private checkClock = 0;
  /** Sobe a cada Stop, Play ou busca da pessoa: o religar desiste se ela mexeu no transporte enquanto ele acontecia. */
  private transportEpoch = 0;
  private quietStop = false;
  private checkSong: string | null = null;
  private recoveries: number[] = [];
  private checkReported = new Set<string>();

  private lastPongAt = 0;

  private notePong(d: Record<string, unknown>) {
    this.lastPongAt = performance.now();
    if (d.round !== this.checkRound) return;
    this.checkPongs.push({ ...d, peak: typeof d.peak === 'number' ? d.peak : 0 });
  }

  /** O silêncio no master tem motivo na mesa (fader do master, solo, faixa ou clipe mudo)? */
  private silenceExplained(): boolean {
    const st = useStore.getState();
    if (!(st.masterVolume > 0)) return true;
    const songClips = st.clips.filter((c) => c.songId === this.currentSongId);
    for (const [clipId, a] of this.activeClips) {
      const track = st.tracks.find((t) => t.id === a.trackId);
      const clip = songClips.find((c) => c.id === clipId);
      if (!track || !clip) continue;
      const target = track.parentId ? st.tracks.find((t) => t.id === track.parentId) ?? track : track;
      const own = track.parentId ? channelGainFor(track, st.tracks, track.volume) : 1;
      if (own * clipGainFor(clip, songClips) * channelGainFor(target, st.tracks, target.volume) > 0) return false;
    }
    return true;
  }

  // ---------- Reprodutores fora do circuito quando longe de tocar ----------
  //
  // Cada reprodutor ligado custa tempo da thread de áudio a cada bloco, mesmo calado. Com 85 faixas no
  // ar e 133 das próximas músicas já preparadas, o Mac Intel não dava conta: o relógio do som andava
  // 0,7 s por segundo (estalos, "acelera e volta", mudo). Como no Reaper, só fica ligado o que está
  // tocando ou vai tocar em breve; as próximas músicas ficam prontas, mas desligadas até o Play.
  private parked = new WeakMap<AudioWorkletNode, AudioNode>();
  private gateTimer: number | null = null;

  /**
   * Pista guardada fica calada, sem hora. No reprodutor por faixa ela solta as vozes ('park') e
   * não roda até a próxima busca; o clip-player (nó próprio, roda sempre) recebe a busca silenciosa.
   */
  private hushLane(node: AudioWorkletNode) {
    const msg = node instanceof ClipHandle
      ? { type: 'park', dropPartial: true }
      : { type: 'seek', offsetSamples: 0, silent: true, dropPartial: true };
    try { node.port.postMessage(msg); } catch { /* ignore */ }
  }

  private parkNode(node: AudioWorkletNode, to: AudioNode) {
    if (this.parked.has(node)) return;
    try { node.disconnect(to); } catch { /* ainda não ligado: só marca */ }
    this.parked.set(node, to);
  }

  private unparkNode(node: AudioWorkletNode) {
    const to = this.parked.get(node);
    if (!to) return;
    this.parked.delete(node);
    try { node.connect(to); } catch { /* nó já solto */ }
  }

  /** Liga quem toca agora ou nos próximos segundos (e o destino de um loop armado); desliga o resto. */
  // force: chamado no fim da largada, quando o relógio da música nova já vale (startsInFlight ainda > 0).
  // Antes, durante toda a largada, todos os reprodutores eram religados de uma vez e o relógio do som
  // caía para 0,7x nos primeiros segundos de cada música.
  private gateClips(force = false) {
    const ctx = this.ctx;
    if (!ctx || !this.isPlaying) {
      for (const a of this.activeClips.values()) this.unparkNode(a.node);
      return;
    }
    if (this.startsInFlight > 0 && !force) return;
    const alpha = this.playbackAlpha || 1;
    const pos = (ctx.currentTime - this.playbackStartTime) / alpha;
    const loopTo = this.armedLoop ? this.armedLoop.start : null;
    const near = (start: number, len: number, at: number) => at >= start - GATE_AHEAD_S && at <= start + len + GATE_TAIL_S;
    for (const a of this.activeClips.values()) {
      const on = near(a.clipStartTime, a.durationSeconds, pos) || (loopTo !== null && near(a.clipStartTime, a.durationSeconds, loopTo));
      if (on) this.unparkNode(a.node);
      else this.parkNode(a.node, a.clipGain);
    }
  }

  private startGate() {
    if (this.gateTimer !== null) return;
    this.gateTimer = window.setInterval(() => this.gateClips(), GATE_TICK_MS);
  }

  // Rede da largada vazia (P1): tocando, sem largada em andamento, nenhuma pista no ar e a música
  // tem faixas tocáveis. A conferência abaixo não olha esse caso (ela pergunta às pistas, e não há
  // nenhuma): a música seguia muda até o fim. Em duas voltas seguidas do vigia (1 s), registra
  // 'som-mudo' e larga de novo do ponto atual (o playSong refaz as pistas; o motor de som fica).
  // No máximo EMPTY_RELAUNCH_MAX vezes em 30 s por música (emptyRelaunch): se as pistas caem sempre
  // (memória cheia, arquivo quebrado), relargar a cada segundo só piorava a memória e ocupava a
  // tela o show inteiro. Aí para, avisa na tela e registra uma vez.
  private emptyTicks = 0;
  private emptyReported = new Set<string>();
  private emptyRelaunches = new Map<string, number[]>();
  private checkEmptyLaunch() {
    const songId = this.currentSongId;
    if (!this.ctx || !this.isPlaying || !songId || this.startsInFlight > 0 || this.activeClips.size > 0 || this.launchPending) {
      this.emptyTicks = 0;
      return;
    }
    if (++this.emptyTicks < 2) return;
    this.emptyTicks = 0;
    if (this.playableClipIds(songId).length === 0) return;
    const pos = this.getCurrentTime();
    const song = useStore.getState().songs.find((s) => s.id === songId);
    const verdict = emptyRelaunch(this.emptyRelaunches.get(songId) ?? [], performance.now());
    this.emptyRelaunches.set(songId, verdict.history);
    if (!verdict.relaunch) {
      registrarDiag({ tipo: 'som-mudo', faixa: 'desistiu' });
      reportAppError('som_mudo_desistiu', `Tocando "${song?.name ?? 'música'}" com nenhuma faixa no ar, mesmo depois de largar de novo: a música foi parada.`, { pos: Math.round(pos * 10) / 10 }, songId);
      const st = useStore.getState();
      this.stopAll();
      st.stop(pos);
      st.setPlaybackError(`"${song?.name ?? 'A música'}" ficou sem nenhuma faixa tocando, mesmo depois de tentar de novo. Confira se os arquivos dela continuam na pasta do projeto e dê Play de novo.`);
      return;
    }
    registrarDiag({ tipo: 'som-mudo', faixa: '0 pistas' });
    if (!this.emptyReported.has(songId)) {
      this.emptyReported.add(songId);
      reportAppError('som_mudo', `Tocando "${song?.name ?? 'música'}" com nenhuma faixa no ar: a música foi largada de novo do ponto atual.`, { pos: Math.round(pos * 10) / 10 });
    }
    void this.playSong(songId, pos).catch(() => { /* a próxima volta do vigia tenta de novo */ });
  }

  private checkPlayers() {
    this.checkEmptyLaunch();
    const ctx = this.ctx;
    if (!ctx || !this.isPlaying || this.startsInFlight > 0 || this.activeClips.size === 0 || this.currentSongId !== this.checkSong) {
      this.checkSong = this.isPlaying ? this.currentSongId : null;
      this.checkTicks = 0;
      this.checkAsked = 0;
      this.checkPongs = [];
      this.playerCheck.reset();
      return;
    }
    if (++this.checkTicks % 4 !== 0) return;
    // relógio parado: é o caso do vigia do relógio (reinicia o serviço de som), não desta conferência
    const clockMoved = ctx.currentTime > this.checkClock + 1;
    this.checkClock = ctx.currentTime;
    // Resposta atrasada (de outra rodada) ainda prova que os reprodutores vivem. No Mac Intel, ao trocar de
    // música, o 'pong' chegava depois do prazo, contava como morto e o motor era religado: a música ficava muda.
    // Rodada assim não é julgada (nem como morta, nem como parada).
    const latePongOnly = this.checkPongs.length === 0 && performance.now() - this.lastPongAt < 4000;
    if (this.checkAsked > 0 && clockMoved && latePongOnly) {
      registrarDiag({ tipo: 'pong-atrasado' });
    } else if (this.checkAsked > 0 && clockMoved) {
      const pongs = this.checkPongs;
      const verdict = this.playerCheck.judge({
        asked: this.checkAsked,
        answered: pongs.length,
        running: pongs.filter((p) => typeof p.runs === 'number' && p.runs > 0).length,
        playersPeak: pongs.reduce((m, p) => Math.max(m, p.peak), 0),
        // faixa que ainda não começou (entra mais adiante) ou já acabou não conta para o silêncio
        sounding: pongs.filter((p) => !(typeof p.startIn === 'number' && p.startIn > 0) && !p.drained).length,
        silenceExplained: this.silenceExplained(),
      });
      if (verdict !== 'ok') this.onPlayersVerdict(verdict, pongs);
    } else if (!clockMoved) this.playerCheck.reset();
    // nova rodada: cada reprodutor diz se está vivo, se rodou e quanto som entregou
    this.checkRound++;
    this.checkPongs = [];
    this.checkAsked = 0;
    for (const a of this.activeClips.values()) {
      // fora do circuito (longe de tocar) não roda: não entra na conferência
      if (this.parked.has(a.node)) continue;
      try { a.node.port.postMessage({ type: 'ping', round: this.checkRound }); this.checkAsked++; } catch { /* nó já solto */ }
    }
  }

  private onPlayersVerdict(verdict: Exclude<CheckVerdict, 'ok'>, pongs: Array<Record<string, unknown>>) {
    const ctx = this.ctx;
    // Som saindo no master (acima de -60 dB) prova que os reprodutores tocam: a falta de resposta é atraso da
    // fila, não motor morto. Religar aqui deixava a música muda (Mac Intel, troca de música e cursor).
    if (verdict !== 'quiet' && this.getMasterPrePeak() > 0.001) {
      console.warn('[audioEngine] vigia: sem resposta dos reprodutores, mas o master tem som; não religou');
      registrarDiag({ tipo: 'pong-atrasado' });
      return;
    }
    const messages: Record<typeof verdict, string> = {
      'players-dead': 'Os reprodutores das faixas não responderam à conferência (motor não religado).',
      'players-stalled': 'Tocando sem som: os reprodutores respondem, mas o som não os executa. O motor de som foi religado.',
      quiet: 'Tocando sem som: os reprodutores respondem, mas nenhum entrega som.',
    };
    console.warn('[audioEngine]', messages[verdict]);
    registrarDiag({ tipo: 'som-mudo' });
    const now = performance.now();
    this.recoveries = this.recoveries.filter((t) => now - t < 10 * 60_000);
    // Só religa quando os reprodutores responderam e disseram que o som não os executa ('players-stalled').
    // Falta de resposta ('players-dead') não prova silêncio: com 85 a 108 clipes no Mac Intel a música tocava
    // e o ping ficava sem resposta; religar ali é que deixava a música muda por vários segundos.
    const recover = verdict === 'players-stalled' && this.recoveries.length < 3;
    if (!this.checkReported.has(verdict)) {
      this.checkReported.add(verdict);
      const mem = (performance as unknown as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
      reportAppError('som_mudo', messages[verdict], {
        verdict, recovered: recover, secondsSinceAi: secondsSinceAiJob(),
        players: this.activeClips.size, answered: pongs.length, sample: pongs.slice(0, 6),
        ctx: ctx ? { state: ctx.state, rate: ctx.sampleRate, base: ctx.baseLatency, out: (ctx as AudioContext & { outputLatency?: number }).outputLatency, time: ctx.currentTime } : null,
        sink: this.getOutputSinkId() ? 'placa escolhida' : 'padrão do Mac', stable: this.stableMode,
        heapMb: mem ? Math.round(mem.usedJSHeapSize / 1e6) : null, heapLimitMb: mem ? Math.round(mem.jsHeapSizeLimit / 1e6) : null,
      });
    }
    if (!recover) return;
    this.recoveries.push(now);
    void this.restartPlayback();
  }

  /** Religa o motor de som (o que reabrir o programa fazia) e volta a tocar do mesmo ponto. */
  private async restartPlayback() {
    const songId = this.currentSongId;
    const pos = this.getCurrentTime();
    if (!songId || this.startsInFlight > 0) return;
    const epoch = this.transportEpoch;
    await this.rebuildContext();
    // placa e saídas no lugar antes de voltar a tocar (senão sai uns instantes pela saída padrão do Mac)
    const outputs = this.sinkId
      ? this.queueSink(async () => { await this.applySink(this.getContext(), this.sinkId!).catch(() => {}); this.configureOutputs(); })
      : this.refreshOutputs();
    await Promise.race([outputs.catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
    // a pessoa deu Stop, Play noutra música ou buscou enquanto religava: vale o que ela fez
    if (epoch !== this.transportEpoch || this.isPlaying || this.startsInFlight > 0) return;
    await this.playSong(songId, pos).catch((err) => console.warn('[audioEngine] não voltou a tocar depois de religar', err));
  }

  isStableMode(): boolean {
    return this.stableMode;
  }

  /**
   * Placa de saída em uso ('' = a padrão do sistema). Os pads do Modo Show tocam na mesma placa,
   * com um contexto de áudio próprio de atraso mínimo.
   */
  getOutputSinkId(): string {
    return this.sinkId ?? this.defaultSinkId ?? '';
  }

  // Trocar o tamanho do bloco exige recriar o motor de áudio; só é feito com o play parado.
  async setStableMode(on: boolean): Promise<boolean> {
    if (on === this.stableMode) return true;
    if (this.isPlaying || this.startsInFlight > 0) return false;
    this.stableMode = on;
    localStorage.setItem(STABLE_MODE_LS, on ? '1' : '0');
    await this.rebuildContext();
    return true;
  }

  /** Fecha o motor de som e abre outro limpo: canais, reprodutores, limitadores e preparos nascem de novo. */
  private async rebuildContext(): Promise<void> {
    const old = this.ctx;
    if (!old) return;
    this.quietStop = true;
    try { this.stopAll(); } finally { this.quietStop = false; }
    this.invalidatePrepared();
    this.renderTimers.forEach((t) => window.clearTimeout(t));
    this.renderTimers.clear();
    this.renderRuns.clear();
    this.renderingSongs.clear();
    useStore.getState().setPreparingParams(null);
    this.channels.clear();
    this.routedTo.clear();
    this.timecode?.dispose();
    this.timecode = null;
    this.outputMerger = null;
    this.masterSplitter = null;
    this.masterRouteKey = null;
    this.masterOutGate = null;
    this.masterOutSplit = null;
    this.masterWired = null;
    this.workletReady = null;
    this.workletLoaded = false;
    // nós por faixa morrem com o contexto antigo; o novo cria os dele sob demanda
    this.trackPool = null;
    this.ctx = null;
    this.defaultSinkId = null;
    this.masterGain = null;
    this.masterLimiter = null;
    this.masterAnalyser = null;
    this.masterPreAnalyser = null;
    this.masterLimiterR = null;
    this.masterLimiterL1 = null;
    this.limiterNodes = [];
    // troca de caminho pendente mexeria em nós do contexto antigo depois de fechado
    if (this.limiterGates?.timer) clearTimeout(this.limiterGates.timer);
    this.limiterGates = null;
    this.limiterSplit = false;
    this.masterLimitOut = null;
    this.loudL = null;
    this.loudR = null;
    this.masterAntiClip = [];
    this.masterAntiClipNodes = [];
    if (this.masterAntiClipGates?.timer) clearTimeout(this.masterAntiClipGates.timer);
    this.masterAntiClipGates = null;
    this.masterAntiClipSplit = null;
    // com o serviço de som ruim o fechamento pode não responder: o contexto novo não espera por ele
    await Promise.race([old.close().catch(() => { /* já fechado */ }), new Promise((r) => setTimeout(r, 2000))]);
    await this.prewarm().catch(() => { /* reabre no próximo play */ });
  }

  async prewarm(): Promise<void> {
    const ctx = this.getContext();
    await this.wake(ctx);
    await this.ensureWorklet();
  }

  private computePrepareSignature(songId: string): string | null {
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    if (!song || !isSongLoaded(songId)) return null;
    const clips = store.clips
      .filter((c) => c.songId === songId && isStemClip(c) && getClipAudio(c.id))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (clips.length === 0) return null;
    const clipSig = clips.map((c) => {
      const b = getClipPlayAudio(c)!;
      return `${c.id}|${c.trackId}|${c.startTime.toFixed(4)}|${c.duration.toFixed(4)}|${b.length}|${b.sampleRate}|${b.channels.length}|${c.gain ?? 1}|${c.mute ? 1 : 0}|${c.solo ? 1 : 0}|${(c.fadeIn ?? 0).toFixed(3)}|${(c.fadeOut ?? 0).toFixed(3)}|${c.fadeCurveIn ?? 'linear'}|${c.fadeCurveOut ?? 'linear'}`;
    }).join('~');
    return `${song.bpmAdjust}|${song.tuner}|${clipSig}`;
  }

  // Faixas da música que têm destino no mixer: todas precisam estar no reprodutor.
  private playableClipIds(songId: string): string[] {
    const store = useStore.getState();
    return store.clips
      .filter((c) => c.songId === songId && isStemClip(c) && store.tracks.some((t) => t.id === c.trackId))
      .map((c) => c.id);
  }

  private coversAllClips(songId: string, clipIds: Iterable<string>): boolean {
    const have = new Set(clipIds);
    return this.playableClipIds(songId).every((id) => have.has(id));
  }

  // Uma faixa que falhou NUNCA para a música: toca tudo que carregou e só avisa (sem bloquear)
  // quais áudios específicos ficaram de fora. Parar a reprodução é só o usuário, no Stop.
  private warnIncompleteSong(songId: string) {
    const store = useStore.getState();
    const missing = store.clips.filter((c) => missingClipIds(songId).includes(c.id));
    if (missing.length === 0) return;
    const song = store.songs.find((s) => s.id === songId);
    const songName = song?.name ?? 'a música';
    const listOf = (clips: typeof missing) => clips.slice(0, 5).map((c) => c.name).join(', ')
      + (clips.length > 5 ? ` e mais ${clips.length - 5}` : '');
    const gone = missing.filter((c) => loadFailure(c.id) === 'missing');
    const broken = missing.filter((c) => loadFailure(c.id) === 'format');
    const lowMem = missing.filter((c) => !gone.includes(c) && !broken.includes(c));
    const parts: string[] = [];
    if (gone.length) parts.push(`não encontrei no computador: ${listOf(gone)}`);
    if (broken.length) parts.push(`arquivo danificado ou num formato que não consigo ler: ${listOf(broken)}`);
    if (lowMem.length) parts.push(`ainda carregando (toca assim que abrir): ${listOf(lowMem)}`);
    store.setPlaybackError(`"${songName}" está tocando normalmente; só ${parts.join('; ')}.`);
  }

  private reportMissing(songId: string, startedIds: Iterable<string>) {
    const started = new Set(startedIds);
    const store = useStore.getState();
    const missing = store.clips.filter((c) => c.songId === songId && isStemClip(c) && !started.has(c.id) && store.tracks.some((t) => t.id === c.trackId));
    if (missing.length === 0) return;
    console.warn('[audioEngine] faixas sem áudio', missing.map((c) => c.name));
    const names = missing.slice(0, 4).map((c) => c.name).join(', ');
    // A música continua tocando normalmente com as outras faixas; isto é só um aviso informativo.
    store.setPlaybackError(`A música está tocando; só não entrou ${missing.length === 1 ? 'a faixa' : 'as faixas'}: ${names}${missing.length > 4 ? '…' : ''}.`);
    // Nenhuma faixa fica muda pelo resto da música: continua tentando entrar sozinha assim que o áudio abrir.
    this.lateAttachMissingClips(songId, this.playGeneration, 0);
  }

  // Entra ao vivo com uma faixa que não conseguiu começar junto com o resto (memória ocupada,
  // decodificação ainda em andamento): quando o áudio dela abrir, ela se junta no ponto exato
  // da música sem interromper nada que já está tocando. Tenta de novo sozinha até conseguir.
  private lateAttachMissingClips(songId: string, gen: number, attempt: number) {
    const LATE_ATTACH_MAX_ATTEMPTS = 20;
    window.setTimeout(() => {
      // no ar, mesmo sem nenhuma faixa ainda (isPlayingSong pede ao menos uma, e era justo a música
      // inteira faltando que ficava sem tentar de novo)
      if (gen !== this.playGeneration || !(this.isPlaying && this.currentSongId === songId) || !this.ctx) return;
      const { attachedAny, stillLeft } = this.attachLiveAndRearm(songId);
      if (stillLeft && attempt < LATE_ATTACH_MAX_ATTEMPTS) {
        this.lateAttachMissingClips(songId, gen, attempt + 1);
      } else if (!attachedAny && stillLeft) {
        // esgotou as tentativas automáticas: deixa de insistir, mas nunca para a música
        console.warn('[audioEngine] algumas faixas não entraram após várias tentativas', songId);
      }
    }, Math.min(5000, 600 + attempt * 500));
  }

  private liveAttachTimer: number | null = null;

  /**
   * Clipe que entrou na música com ela no ar (fala do Maestro IA gerada ou gerada de novo durante
   * o Play, áudio consolidado, gravação, colagem) ganha reprodutor na hora, no ponto certo. Antes
   * ele só tocava depois de um novo Play: a fala nova ficava muda e parecia que era preciso ir
   * para outra música e voltar.
   */
  private scheduleLiveAttach() {
    if (this.liveAttachTimer !== null) return;
    // junta as mudanças do mesmo instante (a contagem inteira chega fala por fala)
    this.liveAttachTimer = window.setTimeout(() => {
      this.liveAttachTimer = null;
      const songId = this.currentSongId;
      // largada em andamento: os reprodutores dela ainda nem estão em activeClips. Largada decidida
      // no áudio sem a hora real ainda: o noteLaunched chama de novo, com o relógio certo.
      if (!songId || !this.isPlayingSong(songId) || this.startsInFlight > 0 || !this.ctx || this.clockProvisional(songId)) return;
      this.attachLiveAndRearm(songId);
    }, 0);
  }

  /** Liga os clipes que faltam e entrega a eles o salto de loop já armado, para não saírem do tempo. */
  private attachLiveAndRearm(songId: string): { attachedAny: boolean; stillLeft: boolean } {
    const result = this.attachClipsNow(songId);
    if (result.attachedAny) {
      if (this.armedLoop) this.disarmLoop(true);
      this.rearmLoop();
    }
    return result;
  }

  /**
   * Cria agora o reprodutor de cada clipe da música no ar que tem áudio aberto e ainda não toca:
   * da memória ou, com a música lida do disco, pelo leitor já aberto (o mesmo da largada). Antes só
   * da memória, e a faixa que faltava numa música lida do disco nunca entrava (P1). Clipe sem
   * leitor aberto ainda: o leitor abre agora e a próxima tentativa (lateAttach) já o encontra.
   */
  private attachClipsNow(songId: string): { attachedAny: boolean; stillLeft: boolean } {
    const ctx = this.ctx;
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    if (!ctx || !song) return { attachedAny: false, stillLeft: false };
    const tracks = store.tracks;
    const lr = store.lrMasterActive;
    const clips = store.clips.filter((c) => c.songId === songId && isStemClip(c) && store.tracks.some((t) => t.id === c.trackId));
    if (clips.every((c) => this.activeClips.has(c.id))) return { attachedAny: false, stillLeft: false };
    // Largada decidida no áudio ainda sem a hora real: com o relógio provisório a faixa entrava
    // adiantada pela diferença (até o prazo de 1,5 s) e o noteLaunched não a reposiciona. Fica para
    // depois do 'launched' (ele chama scheduleLiveAttach) ou para a próxima tentativa.
    if (this.clockProvisional(songId)) return { attachedAny: false, stillLeft: true };

    // Entra um pouco à frente, com o ponto calculado para esse instante: largando "agora", a
    // ordem chegava depois do horário e a faixa ficava atrasada em relação às outras.
    this.settleArmed();
    const at = ctx.currentTime + RETIME_LEAD;
    const nowPos = (at - this.playbackStartTime) / (this.playbackAlpha || 1);
    // BPM e tom em vigor neste ponto (num medley cada parte tem os seus), como no Play e no salto
    const params = paramsAt(song, nowPos);
    const alpha = this.playbackAlpha || bpmAdjustToAlpha(params.bpmAdjust);
    const tempo = tempoFromBpm(params.bpmAdjust);
    const cents = this.playbackCents;

    const toAttach = clipsToAttachLive(
      clips.map((c) => ({ id: c.id, songId: c.songId, trackId: c.trackId, startTime: c.startTime, playLength: clipPlayLength(c) })),
      songId,
      new Set([...this.activeClips.keys(), ...this.exhaustedClips()]),
      new Set(tracks.map((t) => t.id)),
      (id) => { const c = clips.find((x) => x.id === id); return !!c && (getClipPlayAudio(c) !== null || cachedRangeReader(c) !== null); },
      nowPos,
    );
    let attachedAny = false;
    for (const info of toAttach) {
      const clip = clips.find((c) => c.id === info.id)!;
      const buffer = getClipPlayAudio(clip);
      const reader = buffer ? null : cachedRangeReader(clip);
      const track = tracks.find((t) => t.id === clip.trackId);
      if ((!buffer && !reader) || !track) continue;
      attachedAny = true;
      const frames = buffer ? buffer.length : reader!.length;

      const target = track.parentId ? tracks.find((t) => t.id === track.parentId) ?? track : track;
      const melodic = isMelodicTrack(track, tracks);
      const sampleRate = buffer ? buffer.sampleRate : reader!.sampleRate;
      const pitch = melodic ? pitchFromCents(cents) : 1;
      const local = Math.max(0, nowPos - clip.startTime);
      const offsetSamples = Math.floor(local * sampleRate);
      const whenWall = at + Math.max(0, clip.startTime - nowPos) * alpha;

      const gTarget = (track.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, clips);
      const { node, clipGain, clipPan } = this.makeClipPlayer(ctx, track, target, tracks, lr, frames, {
        sampleRate,
        offsetSamples,
        tempo, pitch,
        process: processFor(params),
        primeTargetFrames: 1024,
        fadeInFrames: entryFadeFrames(track, 512, offsetSamples > 0),
      }, {
        feed: (n) => {
          if (buffer) this.feed(n, buffer, offsetSamples, PRIORITY_ON_AIR);
          else this.feedDisk(n, reader!, offsetSamples, PRIORITY_ON_AIR);
        },
        // canal que ainda não existia (primeira fala na faixa Maestro): nasce com o fader e o pan dele
        channelFirst: true,
        channelLevels: 'fresh',
        songId,
      });
      scheduleClipFade(clipGain, ctx, gTarget, clip, clipPlayLength(clip), this.playbackStartTime, alpha);
      try { node.port.postMessage({ startTime: whenWall }); } catch { /* ignore */ }
      this.clipGains.set(clip.id, clipGain);
      if (clipPan) this.clipPanners.set(clip.id, clipPan);
      this.listen(node, songId, clip.id);
      this.endedClips.delete(clip.id);
      this.activeClips.set(clip.id, {
        node,
        clipStartTime: clip.startTime,
        scheduledStartWall: whenWall,
        durationSeconds: clipPlayLength(clip),
        sampleRate,
        bufferLength: frames,
        clipGain,
        clipPanner: clipPan,
        trackId: clip.trackId,
      });
    }

    if (attachedAny) void this.ensureClickRemounts(songId);
    const left = clips.filter((c) => !this.activeClips.has(c.id) && getClipPlayAudio(c) === null && cachedRangeReader(c) === null);
    // sem leitor aberto ainda: abre agora, para a próxima tentativa
    for (const c of left) void openRangeReader(c).catch(() => null);
    return { attachedAny, stillLeft: left.length > 0 };
  }

  // Reprodutores cujo processador parou com erro na thread de áudio (memória cheia, por exemplo):
  // ficam mudos para sempre. Nunca são guardados nem reaproveitados no próximo Play.
  private deadNodes = new WeakSet<AudioWorkletNode>();
  /** Recriações de cada clipe no Play atual: o erro se repetindo, para de recriar (não disputa CPU com a música). */
  private deadRetries = new Map<string, number>();
  private deadRetriesGen = -1;

  private handleDeadPlayer(node: AudioWorkletNode) {
    if (this.deadNodes.has(node)) return;
    this.deadNodes.add(node);
    // largada armada esperando por ele: não segura as outras pistas até o teto
    this.noteArmed(node, this.armWaiters.get(node)?.arm);
    console.warn('[audioEngine] um reprodutor parou com erro; ele é recriado');
    {
      const clipId = [...this.activeClips.entries()].find(([, a]) => a.node === node)?.[0];
      const clip = clipId ? useStore.getState().clips.find((c) => c.id === clipId) : null;
      reportAppError('reprodutor_caiu', `O reprodutor da faixa ${clip ? `"${clip.name}"` : 'de uma faixa'} parou com erro e foi recriado.`, { tocando: this.isPlaying }, clipId ?? undefined);
    }
    this.unfeed(node);
    // preparo guardado com ele: descartado (o próximo Play cria tudo de novo)
    for (const [songId, b] of Array.from(this.prepared.entries())) {
      if (b.pending.some((p) => p.node === node)) this.invalidatePrepared(songId);
    }
    for (const [clipId, a] of Array.from(this.activeClips.entries())) {
      if (a.node !== node) continue;
      try { a.node.disconnect(); } catch { /* ignore */ }
      try { a.clipGain.disconnect(); } catch { /* ignore */ }
      if (a.clipPanner) { try { a.clipPanner.disconnect(); } catch { /* ignore */ } }
      this.activeClips.delete(clipId);
      this.clipGains.delete(clipId);
      this.clipPanners.delete(clipId);
      if (this.deadRetriesGen !== this.playGeneration) {
        this.deadRetriesGen = this.playGeneration;
        this.deadRetries.clear();
      }
      const tries = (this.deadRetries.get(clipId) ?? 0) + 1;
      this.deadRetries.set(clipId, tries);
      if (tries > 3) {
        // sem recriar mais neste Play (attachClipsNow pula o clipe); volta no próximo Play
        console.warn('[audioEngine] o reprodutor do clipe falhou de novo; ele volta no próximo Play', clipId);
        continue;
      }
      // a faixa volta sozinha, no ponto certo, com um reprodutor novo
      this.scheduleLiveAttach();
    }
  }

  /** Clipes que já falharam demais neste Play e não são recriados até o próximo. */
  private exhaustedClips(): string[] {
    if (this.deadRetriesGen !== this.playGeneration) return [];
    return Array.from(this.deadRetries.entries()).filter(([, n]) => n > 3).map(([id]) => id);
  }

  private hasDeadNode(bundle: PreparedBundle | null | undefined): boolean {
    return !!bundle && bundle.pending.some((p) => this.deadNodes.has(p.node) || this.failedFeeds.has(p.node));
  }

  private preparedSnapshots(songId: string) {
    const snapshots = new Map<string, { audio: ReturnType<typeof getClipAudio>; trimStart: number; duration: number; trackId: string }>();
    for (const clip of useStore.getState().clips) {
      if (clip.songId === songId && isStemClip(clip)) {
        snapshots.set(clip.id, { audio: getClipAudio(clip.id), trimStart: clip.trimStart ?? 0, duration: clipPlayLength(clip), trackId: clip.trackId });
      }
    }
    return snapshots;
  }

  /** Reaproveita o Worklet somente quando o áudio e início continuam idênticos e o fim foi encurtado. */
  refreshPreparedAfterEndCut(songId: string): boolean {
    const bundle = this.prepared.get(songId);
    const st = useStore.getState();
    const song = st.songs.find((item) => item.id === songId);
    if (!bundle || !song || songNeedsProcessing(song)) return false;
    const clips = st.clips.filter((clip) => clip.songId === songId && isStemClip(clip));
    if (clips.length !== bundle.pending.length) return false;
    for (const clip of clips) {
      const before = bundle.snapshots.get(clip.id);
      if (!before || before.audio !== getClipAudio(clip.id) || before.trimStart !== (clip.trimStart ?? 0)
        || before.trackId !== clip.trackId || clipPlayLength(clip) > before.duration + 1e-6) return false;
    }
    const signature = this.computePrepareSignature(songId);
    if (!signature) return false;
    for (const item of bundle.pending) {
      const clip = clips.find((c) => c.id === item.clipId)!;
      item.clipStartTime = clip.startTime;
      item.clipDuration = clipPlayLength(clip);
    }
    bundle.signature = signature;
    return true;
  }

  private disposePreparedBundle(bundle: PreparedBundle) {
    for (const p of bundle.pending) {
      this.unfeed(p.node);
      try { p.node.port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
      releaseSharedStore(p.node.port);
      try { p.node.disconnect(); } catch { /* ignore */ }
      try { p.clipGain.disconnect(); } catch { /* ignore */ }
      if (p.clipPanner) { try { p.clipPanner.disconnect(); } catch { /* ignore */ } }
    }
  }

  /**
   * O preparo da música deixa de valer. Com a chave do reprodutor por faixa, só cai a pista cujo
   * áudio, corte, duração ou faixa mudou; as outras ficam guardadas (shelveLanes) para o próximo
   * preparo ou Play. full: solta tudo, inclusive as guardadas (música fora de uso, troca de chave).
   */
  invalidatePrepared(songId?: string, full = false) {
    if (songId) {
      const b = this.prepared.get(songId);
      if (b) {
        this.prepared.delete(songId);
        if (full) this.disposePreparedBundle(b);
        else this.shelveLanes(songId, b.pending, b.snapshots);
      }
      if (full) this.dropSpares(songId);
      if (!this.isPlayingSong(songId)) this.diskSongs.delete(songId);
      return;
    }
    this.prepared.forEach((b) => this.disposePreparedBundle(b));
    this.prepared.clear();
    this.dropSpares();
    this.clickStock.clear();
  }

  // Músicas que ainda valem a pena preparar (no ar, selecionada e próxima). null: ninguém disse ainda.
  private wanted: Set<string> | null = null;

  private isWanted(songId: string): boolean {
    return !this.wanted || this.wanted.has(songId);
  }

  /** Libera os pré-carregamentos das músicas que não estão mais em uso. */
  releaseUnretained(keepSongIds: Array<string | null | undefined>) {
    // a música largando ou no ar nunca sai, mesmo fora da lista de quem chamou (ver heldSongIds)
    const keep = new Set([...keepSongIds, ...this.heldSongIds()].filter((id): id is string => !!id));
    // pistas guardadas (reprodutor por faixa) das músicas que saíram de uso
    for (const songId of Array.from(this.spareLanes.keys())) {
      if (!keep.has(songId)) this.dropSpares(songId);
    }
    // Um preparo que ainda estava esperando (música no ar chegando do disco) não fica na memória
    // de uma música que o operador só clicou de passagem.
    this.wanted = keep;
    for (const songId of Array.from(this.prepared.keys())) {
      if (!keep.has(songId)) this.invalidatePrepared(songId, true);
    }
    this.retainTimecodes();
  }

  // O LTC montado da selecionada e o da próxima não se expulsam do cache um ao outro.
  private retainTimecodes() {
    const wanted = this.wanted;
    if (!this.timecode || !wanted) return;
    this.timecode.retain(useStore.getState().clips.filter((c) => wanted.has(c.songId) && isTimecodeTrackId(c.trackId)).map((c) => c.id));
  }

  private isPlayingSong(songId: string): boolean {
    return this.isPlaying && this.currentSongId === songId && this.activeClips.size > 0;
  }

  /** A que entra quando a do ar acabar (mesma regra do fim de música, em handleSongEnd). */
  private upcomingSongId(): string | null {
    if (!this.currentSongId) return null;
    const store = useStore.getState();
    const { transport } = store;
    const armed = transport.nextSongId && transport.nextSongId !== this.currentSongId && store.playlistOrder.includes(transport.nextSongId)
      ? transport.nextSongId : null;
    return armed ?? computeNextSongId(this.currentSongId, store.playlist, store.playlistOrder, transport.playFlow);
  }

  // Música escolhida pelo operador com o show tocando: só é preparada depois de ficar
  // selecionada por um tempo. Clique de passagem e rolagem não preparam nada; a escolha de
  // verdade (no "uma por vez" a próxima é sempre a selecionada) fica pronta antes do fim.
  private static readonly SELECTION_SETTLE_MS = 1500;
  private selectedSince: { id: string; at: number } | null = null;
  private selectionRetry: number | null = null;

  private skipWhilePlaying(songId: string): boolean {
    if (!this.isPlaying || !this.currentSongId || songId === this.currentSongId) return false;
    if (songId === this.upcomingSongId()) return false;
    if (songId !== useStore.getState().selectedSongId) return true;
    const now = performance.now();
    if (this.selectedSince?.id !== songId) this.selectedSince = { id: songId, at: now };
    const waited = now - this.selectedSince.at;
    if (waited >= AudioEngine.SELECTION_SETTLE_MS) return false;
    if (this.selectionRetry !== null) window.clearTimeout(this.selectionRetry);
    this.selectionRetry = window.setTimeout(() => {
      this.selectionRetry = null;
      if (useStore.getState().selectedSongId === songId) void this.prepareSong(songId).catch(() => { /* silencioso */ });
    }, AudioEngine.SELECTION_SETTLE_MS - waited + 20);
    return true;
  }

  /**
   * A música larga na hora pelo começo guardado (ou já aberta na memória), sem preparo: preparar
   * criava todas as pistas dela (com o bloco de áudio de cada uma) bem no clique que a seleciona,
   * disputando a tela com o Play. Com a largada decidida no áudio, preparar não adianta mais nada.
   */
  private startsReady(songId: string): boolean {
    if (!this.trackPool?.decidesLaunch || !this.armsLaunch(songId, false)) return false;
    const song = useStore.getState().songs.find((x) => x.id === songId);
    if (!song) return false;
    const path = this.startSteps.path;
    const ok = this.coldSourcesNow(songId, entryPoint(song)) !== null;
    this.startSteps.path = path;
    return ok;
  }

  /** Espera do prepareSideAudio por música (uma por vez). */
  private sideTimers = new Map<string, number>();

  /**
   * O que o Play ainda pede além das faixas, numa música que larga pelo começo guardado (sem
   * preparo): o LTC aberto e montado e, com BPM ou tom mudado, o click remontado. Antes o
   * startsReady saía antes dos dois: o timecode entrava centenas de ms atrasado (abria e convertia
   * o arquivo na largada, com a tela travando) e o click largava pelo SoundTouch ao vivo. Com uma
   * largada assentando, espera (não disputa a tela e o disco com a música que está entrando).
   */
  private prepareSideAudio(songId: string) {
    if (this.sideTimers.has(songId) || !this.isWanted(songId)) return;
    if (this.isSettling(PREPARE_AFTER_START_MS)) {
      const wait = this.startsInFlight > 0 ? 250 : Math.max(50, PREPARE_AFTER_START_MS - (performance.now() - this.lastStartAt) + 20);
      this.sideTimers.set(songId, window.setTimeout(() => {
        this.sideTimers.delete(songId);
        this.prepareSideAudio(songId);
      }, wait));
      return;
    }
    void this.preloadTimecode(songId);
    const song = useStore.getState().songs.find((s) => s.id === songId);
    if (song && songNeedsProcessing(song)) void this.ensureClickRemounts(songId);
  }

  async prepareSong(songId: string): Promise<void> {
    if (this.startsReady(songId)) {
      this.prepareSideAudio(songId);
      return;
    }
    // A música no ar já tem os reprodutores dela; ao parar eles são guardados para o próximo Play.
    if (this.isPlayingSong(songId)) return;
    // Já preparada e sem mudança (ou preparando): não espera nada nem prepara de novo.
    const ready = this.prepared.get(songId);
    // (a guardada no Stop pelo reprodutor por faixa pode não cobrir todos os clipes: completa aqui)
    if (ready && !this.hasDeadNode(ready) && ready.signature === this.bundleSignature(songId, ready)
      && this.coversAllClips(songId, ready.pending.map((p) => p.clipId))) {
      void this.preloadTimecode(songId);
      return;
    }
    const preparing = this.preparing.get(songId);
    if (preparing) return preparing;
    // Com o show tocando, só a próxima é preparada. Clicar/selecionar outra música criava todos os
    // reprodutores dela e lia a música inteira do disco no meio do show (engasgo no som no ar), e
    // ela nem pode ir ao ar sem parar antes. Ao parar, o App prepara a selecionada de novo.
    if (this.skipWhilePlaying(songId)) return;
    // A música no ar termina de abrir primeiro: as duas disputando o disco e o processador era
    // o que fazia a faixa no ar ficar sem dado a tempo.
    const onAir = this.isPlaying ? this.currentSongId : null;
    if (onAir && onAir !== songId) {
      const air = this.onAirDiskDone;
      if (air && air.songId === onAir) await air.done;
      // lida do disco: ela já está inteira no reprodutor, basta o resto chegar (abrir de novo na
      // memória era ler e converter a música no ar inteira, no começo dela)
      else if (this.diskSongs.has(onAir) && !this.headOnly) await this.onAirFeedsDone();
      else if (!isSongLoaded(onAir)) await ensureSongLoaded(onAir).catch(() => { /* avisado pela música no ar */ });
      // Montar a próxima logo depois do Play (um reprodutor por clipe, cada um nasce na thread de
      // áudio) segurava o som no instante da largada: as faixas entravam até 0,5 s atrasadas e a
      // contagem do Maestro começava no "três". A próxima espera a música no ar assentar.
      while (this.isSettling(PREPARE_AFTER_START_MS)) await new Promise((r) => setTimeout(r, 250));
    }
    if (this.isPlayingSong(songId) || !this.isWanted(songId)) return;
    // a próxima pode ter mudado durante a espera
    if (this.skipWhilePlaying(songId)) return;
    // o timecode (um arquivo só) abre junto, para o LTC largar com os stems
    void this.preloadTimecode(songId);
    if (!isSongLoaded(songId)) {
      // Igual à música no ar: a próxima lê do disco em trechos, sem abrir e converter tudo antes.
      const readers = await openRangeReaders(this.clipsWithSource(songId));
      if (readers) return this.prepareFromDisk(songId, readers);
      await ensureSongLoaded(songId);
    }
    const sig = this.computePrepareSignature(songId);
    if (!sig) return;
    const existing = this.prepared.get(songId);
    if (existing && existing.signature === sig && this.coversAllClips(songId, existing.pending.map((p) => p.clipId))) return;
    const inflight = this.preparing.get(songId);
    if (inflight) return inflight;

    const snapshots = this.preparedSnapshots(songId);
    const task = (async () => {
      if (existing) {
        // com a chave do reprodutor por faixa, as pistas que não mudaram ficam guardadas e voltam abaixo
        if (this.prepared.get(songId) === existing) this.prepared.delete(songId);
        this.shelveLanes(songId, existing.pending, existing.snapshots);
      }
      const ctx = this.getContext();
      if (ctx.state === 'suspended') return;
      try {
        await this.ensureWorklet();
      } catch {
        return;
      }

      const store = useStore.getState();
      const song = store.songs.find((s) => s.id === songId);
      if (!song) return;
      const clips = store.clips.filter((c) => c.songId === songId && isStemClip(c) && getClipAudio(c.id));
      if (clips.length === 0) return;

      const bpmAdjust = song.bpmAdjust ?? 0;
      const tempo = tempoFromBpm(bpmAdjust);
      const cents = song.tuner * 100;
      const tracks = store.tracks;
      const lr = store.lrMasterActive;

      const pending: PreparedPending[] = [];

      for (const clip of clips) {
        const buffer = getClipPlayAudio(clip);
        if (!buffer) continue;
        const track = tracks.find((t) => t.id === clip.trackId);
        if (!track) continue;
        const target = track.parentId ? tracks.find((t) => t.id === track.parentId) ?? track : track;
        const melodic = isMelodicTrack(track, tracks);
        const sampleRate = buffer.sampleRate;
        if (this.isPlayingSong(songId) || this.computePrepareSignature(songId) !== sig) {
          if (this.isPlayingSong(songId)) this.disposePreparedBundle({ songId, signature: sig, pending, snapshots });
          else this.shelveLanes(songId, pending, snapshots);
          return;
        }

        // pista guardada deste clipe (reprodutor por faixa): volta sem criar outra nem ler o áudio de novo
        const gain = (track.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, clips);
        const spare = this.takeSpare(songId, clip.id, snapshots.get(clip.id));
        const revived = spare ? this.reviveLane(ctx, spare, track, target, tracks, lr, gain, 'fresh') : null;
        if (revived) {
          try {
            this.hushLane(revived.node);
          } catch { /* ignore */ }
          this.parkNode(revived.node, revived.clipGain);
          this.listen(revived.node, songId, clip.id);
          pending.push({ ...revived, clipStartTime: clip.startTime, clipDuration: clipPlayLength(clip), ready: Promise.resolve() });
          continue;
        }

        const pitch = melodic ? pitchFromCents(cents) : 1;
        const process = processFor({ bpmAdjust: song.bpmAdjust ?? 0, tuner: song.tuner });
        // começo já processado do ponto 0: a pista preparada não pré-aquece o SoundTouch enquanto a
        // música no ar toca (o Play manda a busca dele, com o começo do ponto de largada)
        const head = this.trackModeFor(songId) ? this.processedHeadFor(clip, sampleRate, buffer.length, 0, tempo, pitch, process) : null;
        const { node, clipGain, clipPan: clipPanner } = this.makeClipPlayer(ctx, track, target, tracks, lr, buffer.length, {
          sampleRate,
          offsetSamples: 0,
          tempo,
          pitch,
          process,
          primeTargetFrames: 2048,
          fadeInFrames: 0,
          ...(head ? { head } : {}),
        }, {
          // O áudio vai em trechos, atrás da música no ar, sem cópia grande na thread principal.
          feed: (n) => { this.feed(n, buffer, 0, PRIORITY_NEXT); },
          gain: (track.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, clips),
          // fora do circuito até a música entrar no ar (ver gateClips)
          park: true,
          songId,
        });

        const ready = new Promise<void>((resolve) => this.listen(node, songId, clip.id, resolve));

        pending.push({
          clipId: clip.id,
          node,
          clipStartTime: clip.startTime,
          clipDuration: clipPlayLength(clip),
          ready,
          sampleRate,
          bufferLength: buffer.length,
          clipGain,
          clipPanner,
          trackId: clip.trackId,
        });
        await new Promise((r) => setTimeout(r, 0));
      }

      const bundle: PreparedBundle = { songId, signature: sig, pending, snapshots };

      await Promise.race([
        Promise.all(pending.map((p) => p.ready)),
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]);

      const currentSig = this.computePrepareSignature(songId);
      // Se a música começou a tocar com outros reprodutores, este preparo seria uma cópia a mais na memória.
      if (currentSig !== sig || this.isPlayingSong(songId) || !this.isWanted(songId) || !this.coversAllClips(songId, pending.map((p) => p.clipId))) {
        if (this.isPlayingSong(songId)) this.disposePreparedBundle(bundle);
        else this.shelveLanes(songId, pending, snapshots);
        return;
      }
      this.prepared.set(songId, bundle);
      this.scheduleRender(songId, 0);
    })().finally(() => {
      this.preparing.delete(songId);
    });

    this.preparing.set(songId, task);
    return task;
  }

  private prepareFromDisk(songId: string, readers: Map<string, RangeReader>): Promise<void> {
    const sig = this.diskSignature(songId);
    if (!sig) return Promise.resolve();
    const existing = this.prepared.get(songId);
    if (existing && existing.disk && existing.signature === sig && this.coversAllClips(songId, existing.pending.map((p) => p.clipId))) return Promise.resolve();
    const inflight = this.preparing.get(songId);
    if (inflight) return inflight;
    const task = (async () => {
      if (existing) {
        // com a chave do reprodutor por faixa, as pistas que não mudaram ficam guardadas e voltam abaixo
        if (this.prepared.get(songId) === existing) this.prepared.delete(songId);
        this.shelveLanes(songId, existing.pending, existing.snapshots);
      }
      const ctx = this.getContext();
      if (ctx.state === 'suspended') return;
      try { await this.ensureWorklet(); } catch { return; }
      const store = useStore.getState();
      const song = store.songs.find((s) => s.id === songId);
      if (!song) return;
      const tracks = store.tracks;
      const lr = store.lrMasterActive;
      const clips = store.clips.filter((c) => c.songId === songId && isStemClip(c) && (readers.has(c.id) || getClipPlayAudio(c)));
      const tempo = tempoFromBpm(song.bpmAdjust ?? 0);
      const cents = song.tuner * 100;
      const pending: PreparedPending[] = [];
      const snapshots = this.preparedSnapshots(songId);
      for (const clip of clips) {
        const track = tracks.find((t) => t.id === clip.trackId);
        if (!track) continue;
        const reader = readers.get(clip.id) ?? null;
        const buffer = reader ? null : getClipPlayAudio(clip);
        if (!reader && !buffer) continue;
        const sampleRate = reader ? reader.sampleRate : buffer!.sampleRate;
        const length = reader ? reader.length : buffer!.length;
        const target = track.parentId ? tracks.find((t) => t.id === track.parentId) ?? track : track;
        // pista guardada deste clipe (reprodutor por faixa): volta sem criar outra nem ler o disco de novo
        const spare = this.takeSpare(songId, clip.id, snapshots.get(clip.id));
        const revived = spare
          ? this.reviveLane(ctx, spare, track, target, tracks, lr, (track.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, clips), 'fresh')
          : null;
        if (revived) {
          try {
            this.hushLane(revived.node);
          } catch { /* ignore */ }
          this.parkNode(revived.node, revived.clipGain);
          this.listen(revived.node, songId, clip.id);
          pending.push({ ...revived, clipStartTime: clip.startTime, clipDuration: clipPlayLength(clip), ready: Promise.resolve() });
          continue;
        }
        const pitch = isMelodicTrack(track, tracks) ? pitchFromCents(cents) : 1;
        const process = processFor({ bpmAdjust: song.bpmAdjust ?? 0, tuner: song.tuner });
        // começo já processado do ponto 0: sem pré-aquecer o SoundTouch atrás da música no ar
        const head = this.trackModeFor(songId) ? this.processedHeadFor(clip, sampleRate, length, 0, tempo, pitch, process) : null;
        const { node, clipGain, clipPan: clipPanner } = this.makeClipPlayer(ctx, track, target, tracks, lr, length, {
          sampleRate,
          offsetSamples: 0,
          tempo,
          pitch,
          process,
          primeTargetFrames: 2048,
          fadeInFrames: 0,
          ...(head ? { head } : {}),
        }, {
          feed: (n) => {
            if (reader) this.feedDisk(n, reader, 0, PRIORITY_NEXT);
            else this.feed(n, buffer!, 0, PRIORITY_NEXT);
          },
          gain: (track.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, clips),
          // fora do circuito até a música entrar no ar (ver gateClips)
          park: true,
          channelFirst: true,
          songId,
        });
        const ready = new Promise<void>((resolve) => this.listen(node, songId, clip.id, resolve));
        pending.push({ clipId: clip.id, node, clipStartTime: clip.startTime, clipDuration: clipPlayLength(clip), ready, sampleRate, bufferLength: length, clipGain, clipPanner, trackId: clip.trackId });
        // Um reprodutor por vez (cada construtor roda na thread de áudio), como no caminho da
        // memória; e se a música deixou de interessar no meio, para logo em vez de criar o resto.
        await new Promise((r) => setTimeout(r, 0));
        if (this.isPlayingSong(songId) || !this.isWanted(songId) || this.skipWhilePlaying(songId)) {
          if (this.isPlayingSong(songId)) this.disposePreparedBundle({ songId, signature: sig, pending, snapshots, disk: true });
          else this.shelveLanes(songId, pending, snapshots);
          return;
        }
      }
      const bundle: PreparedBundle = { songId, signature: sig, pending, snapshots, disk: true };
      if (this.diskSignature(songId) !== sig || this.isPlayingSong(songId) || !this.isWanted(songId) || !this.coversAllClips(songId, pending.map((p) => p.clipId))) {
        if (this.isPlayingSong(songId)) this.disposePreparedBundle(bundle);
        else this.shelveLanes(songId, pending, snapshots);
        return;
      }
      if (this.hasDeadNode(bundle)) {
        this.disposePreparedBundle(bundle);
        this.retryPrepare(songId);
        return;
      }
      this.prepared.set(songId, bundle);
      this.diskSongs.add(songId);
      void this.ensureClickRemounts(songId);
    })().finally(() => {
      this.preparing.delete(songId);
    });
    this.preparing.set(songId, task);
    return task;
  }

  private ensureWorklet(): Promise<void> {
    if (this.workletReady) return this.workletReady;
    const ctx = this.getContext();
    this.workletReady = ctx.audioWorklet.addModule(getClipPlayerWorkletUrl()).then(() => { this.workletLoaded = true; }, (err) => {
      this.workletReady = null;
      throw err;
    });
    return this.workletReady;
  }

  private ensureChannel(trackId: string): ChannelNode {
    if (this.channels.has(trackId)) return this.channels.get(trackId)!;
    const ctx = this.getContext();
    const gain = ctx.createGain();
    const panner = ctx.createStereoPanner();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = METER_FFT;
    analyser.smoothingTimeConstant = 0.8;
    const level = ctx.createGain();
    // o timecode nunca muda de volume
    level.gain.value = this.channelLevel(trackId);
    gain.connect(panner);
    panner.connect(level);
    const antiClip = new AntiClipInsert(ctx, level, analyser);
    antiClip.set(antiClipActive(useStore.getState().tracks.find((t) => t.id === trackId)), true);
    // medidor estéreo: um galho do sinal (depois do anti-clip) separado em L e R
    const meterSplit = ctx.createChannelSplitter(2);
    const meterL = ctx.createAnalyser();
    const meterR = ctx.createAnalyser();
    meterL.fftSize = METER_FFT;
    meterR.fftSize = METER_FFT;
    meterSplit.connect(meterL, 0);
    meterSplit.connect(meterR, 1);
    const node: ChannelNode = { gain, panner, level, antiClip, analyser, source: null, meterSplit, meterL, meterR };
    this.levelTargets.set(node, level.gain.value);
    this.channels.set(trackId, node);
    this.routeChannel(trackId);
    return node;
  }

  // Saídas físicas: o Master ocupa as saídas 1 e 2; cada canal pode ir direto para outra saída
  // da interface, em mono (N) ou num par estéreo (N/N+1).
  private configureOutputs() {
    const ctx = this.ctx;
    if (!ctx || !this.masterAnalyser) return;
    const dest = ctx.destination;
    const count = Math.max(2, dest.maxChannelCount || 2);
    try {
      dest.channelCount = count;
      dest.channelCountMode = 'explicit';
      dest.channelInterpretation = 'discrete';
    } catch { /* a saída não aceita mais canais: fica no estéreo */ }
    const actual = Math.max(2, dest.channelCount);
    // a tela sempre mostra as saídas da placa em uso (abrir um projeto não pode voltar para 2)
    useStore.getState().setOutputChannelCount(actual);
    if (this.outputMerger && this.outputCount === actual) return;
    try { this.masterAnalyser.disconnect(); } catch { /* ignore */ }
    if (this.outputMerger) { try { this.outputMerger.disconnect(); } catch { /* ignore */ } }
    this.outputCount = actual;
    this.outputMerger = ctx.createChannelMerger(actual);
    this.masterSplitter = ctx.createChannelSplitter(2);
    this.masterAnalyser.connect(this.masterSplitter);
    // medidor estéreo do master: L e R da saída 1-2
    // medidores do master: recria se forem de outro contexto (ligar o "Áudio estável" troca o
    // contexto; ligar um nó de outro contexto dava erro aqui e o programa ficava mudo)
    if (!this.masterMeterL || this.masterMeterL.context !== ctx) this.masterMeterL = ctx.createAnalyser();
    if (!this.masterMeterR || this.masterMeterR.context !== ctx) this.masterMeterR = ctx.createAnalyser();
    this.masterMeterL.fftSize = METER_FFT;
    this.masterMeterR.fftSize = METER_FFT;
    this.masterSplitter.connect(this.masterMeterL, 0);
    this.masterSplitter.connect(this.masterMeterR, 1);
    // porta do Master para a placa (a de antes ia para o merger antigo)
    if (this.masterOutGate) { try { this.masterOutGate.disconnect(); } catch { /* ignore */ } }
    if (this.masterOutSplit) { try { this.masterOutSplit.disconnect(); } catch { /* ignore */ } }
    this.masterOutGate = ctx.createGain();
    this.masterOutSplit = ctx.createChannelSplitter(2);
    this.masterAnalyser.connect(this.masterOutGate);
    this.masterOutGate.connect(this.masterOutSplit);
    this.masterWired = null;
    this.masterRouteKey = null;
    this.routeMaster();
    this.connectLoudness(ctx);
    this.outputMerger.connect(dest);
    this.routedTo.clear();
    this.channels.forEach((_, id) => this.routeChannel(id));
  }

  /** Saída em que o Master está agora (escolhida, ou 1/2 se a placa não puder). */
  private masterTarget(): MasterOutput {
    const st = useStore.getState();
    return resolveMasterOutput({
      channel: st.masterOutputChannel, stereo: st.masterOutputStereo, magic: st.magicRoutingActive,
      outputCount: this.outputCount, interfaceMissing: interfaceMissing(st.audioInterface, st.audioInterfaceConnected),
    });
  }

  // Liga o Master na saída escolhida, pela porta (masterOutGate). Medidores e loudness continuam no
  // divisor: não mudam. Calar e religar (a tecla liga/desliga, que o dono usa no show) só descem e
  // sobem a porta em rampa, junto com o geral dos canais com saída própria: sem estalo no PA.
  private routeMaster() {
    if (!this.masterOutGate || !this.masterOutSplit || !this.outputMerger) return;
    const target = this.masterTarget();
    const st = useStore.getState();
    const silenced = masterSilenced({
      off: !!st.masterOutputOff, magic: st.magicRoutingActive, outputCount: this.outputCount,
      interfaceMissing: interfaceMissing(st.audioInterface, st.audioInterfaceConnected),
    }, st.tracks);
    const key = silenced ? 'off' : `${target.channel}|${target.stereo}`;
    const before = this.masterRouteKey;
    if (before === key) return;
    this.masterRouteKey = key;
    const gate = this.masterOutGate.gain;
    if (silenced) {
      // Desligado: a porta fecha e a ligação fica (religar na mesma saída é só abrir de novo);
      // os canais com saída própria seguem direto
      if (before === null) this.setParamFrom(gate, 0, 0, 0);
      else this.rampParam(gate, 0, MASTER_POWER_RAMP);
      return;
    }
    const wire = `${target.channel}|${target.stereo}`;
    if (this.masterWired !== wire) {
      try { this.masterOutSplit.disconnect(); } catch { /* ainda não estava ligado */ }
      try { this.masterOutGate.disconnect(this.outputMerger); } catch { /* só ligado no modo mono */ }
      if (target.stereo) {
        this.masterOutSplit.connect(this.outputMerger, 0, target.channel - 1);
        this.masterOutSplit.connect(this.outputMerger, 1, target.channel);
      } else {
        // mono: L e R somados na saída escolhida, igual aos canais
        this.masterOutGate.connect(this.outputMerger, 0, target.channel - 1);
      }
      this.masterWired = wire;
    }
    // Primeira ligação: aberta na hora. Voltando de desligado: abre em rampa. Trocar de saída com
    // ele tocando continua como antes (a porta já está aberta).
    if (before === null) this.setParamFrom(gate, 1, 1, 0);
    else if (before === 'off') this.rampParam(gate, 1, MASTER_POWER_RAMP);
  }

  private routeChannel(trackId: string) {
    const ch = this.channels.get(trackId);
    if (!ch || !this.ctx || !this.masterGain || !this.outputMerger) return;
    const state = useStore.getState();
    const track = state.tracks.find((t) => t.id === trackId);
    const isTc = isTimecodeTrackId(trackId);
    const chosen = track?.outputChannel ?? 0;
    // o Master pode ter caído na saída do timecode (placa menor): o LTC cala, nunca mistura com a música
    const out = isTc && this.timecodeHitsMaster(chosen) ? NO_OUTPUT : chosen;
    // o timecode (LTC) é sempre mono
    const stereo = !isTc && !!track?.outputStereo;
    // Par ou saída que a interface atual não tem, LR mágico ligado, ou placa do projeto
    // desconectada: volta para o Master (o timecode fica mudo). "Desligado": lugar nenhum.
    // MASTER por canal: a chave ganha "+m" (out-5+m, pair-3+m) e muda quando ele liga ou desliga.
    const { physical, key } = resolveRoute({
      out, off: out === NO_OUTPUT, stereo, timecode: isTc, magic: state.magicRoutingActive,
      outputCount: this.outputCount, interfaceMissing: interfaceMissing(state.audioInterface, state.audioInterfaceConnected),
      alsoMaster: !!track && trackAlsoMaster(track),
    });
    const direct = physical ? key : null;
    const wired = this.routedTo.get(trackId);
    if (wired === key) return;
    const send = direct && routeAlsoMaster(key) ? 1 : 0;
    // Só a chave MASTER do canal mudou: a ligação fica como está e só o envio ao Master sobe ou
    // desce em rampa. Ligar ou desligar o MASTER com a música tocando não dá estalo, não deixa a
    // saída própria um instante sem som e não mexe no geral dela (o fone do músico não salta).
    if (direct && wired !== undefined && routeBase(wired) === routeBase(key)) {
      this.routedTo.set(trackId, key);
      this.setMasterSend(ch, send, 0.03);
      return;
    }
    // quanto do canal ia ao Master antes: o envio parte daí, sem degrau no Master
    const sentBefore = wired === undefined ? send : wired === 'master' || routeAlsoMaster(wired) ? 1 : 0;
    try { ch.analyser.disconnect(); } catch { /* ignore */ }
    if (ch.splitter) { try { ch.splitter.disconnect(); } catch { /* ignore */ } }
    if (ch.directOut) { try { ch.directOut.disconnect(); } catch { /* ignore */ } }
    // o galho do medidor estéreo continua ligado em qualquer saída
    ch.analyser.connect(ch.meterSplit);
    this.routedTo.set(trackId, key);
    if (key === 'master') {
      ch.analyser.connect(this.masterGain);
    } else if (direct) {
      // Toda saída própria passa pelo directOut, que leva o geral do Master desligado; o nível do
      // canal (e o envio ao Master) fica fora dele. Ramo novo: o geral entra já no valor certo,
      // sem rampa vinda de 1 (com o fader do Master embaixo, o fone não estoura na troca).
      const directOut = ch.directOut ?? (ch.directOut = this.ctx.createGain());
      const general = this.directOutLevel(trackId);
      this.directTargets.set(directOut, general);
      this.setParamFrom(directOut.gain, general, general, 0);
      ch.analyser.connect(directOut);
      if (stereo) {
        const splitter = ch.splitter ?? (ch.splitter = this.ctx.createChannelSplitter(2));
        directOut.connect(splitter);
        splitter.connect(this.outputMerger, 0, physical - 1);
        splitter.connect(this.outputMerger, 1, physical);
      } else {
        // mono: L e R somados na saída escolhida
        directOut.connect(this.outputMerger, 0, physical - 1);
      }
      // MASTER por canal: o envio ao Master sai do analisador, antes do geral da saída própria
      this.setMasterSend(ch, send, 0.03, sentBefore);
    }
    this.updateChannelLevel(trackId, ch, 0.03);
  }

  /**
   * Envio do canal ao Master (MASTER por canal): do analisador ao masterGain, fora do geral da
   * saída própria. Liga e desliga só em rampa, com a ligação fixa. Nasce na primeira vez que o
   * MASTER liga: os projetos de hoje não ganham nó a mais. `from`: de onde a rampa parte (troca de
   * rota); sem ele, do valor de agora.
   */
  private setMasterSend(ch: ChannelNode, target: number, time: number, from?: number) {
    if (!this.ctx || !this.masterGain) return;
    if (!ch.masterSend) {
      if (target === 0 && !from) return;
      ch.masterSend = this.ctx.createGain();
      ch.masterSend.gain.value = 0;
      ch.masterSend.connect(this.masterGain);
    }
    // ligar o mesmo par de novo não faz nada no Web Audio
    ch.analyser.connect(ch.masterSend);
    if (from === undefined) this.rampParam(ch.masterSend.gain, target, time);
    else this.setParamFrom(ch.masterSend.gain, from, target, time);
  }

  /** Parâmetro em `from` agora e em rampa até `target` (sem rampa quando são iguais). */
  private setParamFrom(param: AudioParam, from: number, target: number, time: number) {
    const ctx = this.ctx;
    if (!ctx) { param.value = target; return; }
    const now = ctx.currentTime;
    try {
      param.cancelScheduledValues(now);
      param.setValueAtTime(from, now);
      if (target !== from) param.linearRampToValueAtTime(target, now + time);
    } catch {
      param.value = target;
    }
  }

  private timecodeHitsMaster(channel: number): boolean {
    if (channel <= 0) return false;
    const m = this.masterTarget();
    return channel === m.channel || (m.stereo && channel === m.channel + 1);
  }

  getOutputCount(): number {
    return this.outputCount;
  }

  // Botão ANTI-CLIP do mixer (e desfazer/refazer): liga ou desliga o limitador de cada canal.
  private syncAntiClip(tracks: Track[]) {
    this.channels.forEach((ch, id) => ch.antiClip.set(antiClipActive(tracks.find((t) => t.id === id))));
  }

  /** O timecode desta música só sai se tiver uma saída física escolhida que a interface oferece. */
  timecodeOutputReady(): boolean {
    const state = useStore.getState();
    const tc = state.tracks.find((t) => t.id === TIMECODE_TRACK_ID);
    if (interfaceMissing(state.audioInterface, state.audioInterfaceConnected)) return false;
    return !!tc && tc.outputChannel !== NO_OUTPUT && tc.outputChannel > 0 && tc.outputChannel <= this.outputCount
      && !this.timecodeHitsMaster(tc.outputChannel);
  }

  private timecodeClip(songId: string): AudioClip | undefined {
    return useStore.getState().clips.find((c) => c.songId === songId && isTimecodeTrackId(c.trackId));
  }

  private ensureTimecode(): TimecodePlayer {
    if (this.timecode) return this.timecode;
    const ctx = this.getContext();
    const channel = this.ensureChannel(TIMECODE_TRACK_ID);
    const tc = useStore.getState().tracks.find((t) => t.id === TIMECODE_TRACK_ID);
    if (tc) channel.gain.gain.value = channelGainFor(tc, [tc], tc.volume);
    channel.panner.pan.value = 0;
    this.timecode = new TimecodePlayer(ctx, channel.gain);
    this.retainTimecodes();
    return this.timecode;
  }

  /** Quando o resto do áudio das faixas no ar terminou de chegar ao reprodutor. */
  private onAirFeedsDone(): Promise<void> {
    const handles = Array.from(this.activeClips.values()).map((a) => this.feeds.get(a.node)).filter((h): h is StreamHandle => !!h);
    return Promise.all(handles.map((h) => h.done)).then(() => undefined);
  }

  private timecodeLoads = new Map<string, Promise<ClipAudio | null>>();

  // Abre na memória só o arquivo do timecode da música (normalmente mono), sem abrir os stems:
  // lendo do disco, o LTC esperava a música inteira abrir e entrava segundos depois da largada.
  private loadTimecodeAudio(songId: string): Promise<ClipAudio | null> {
    const clip = this.timecodeClip(songId);
    if (!clip) return Promise.resolve(null);
    const have = getClipAudio(clip.id);
    if (have) return Promise.resolve(have);
    const src = getClipSource(clip.id);
    if (!src) return Promise.resolve(null);
    const inflight = this.timecodeLoads.get(clip.id);
    if (inflight) return inflight;
    const task = openClipAudio(songId, clip.id, src)
      .then((audio) => {
        // o timecode pode ter sido trocado ou apagado enquanto abria
        if (getClipSource(clip.id) !== src) return null;
        if (!getClipAudio(clip.id)) putClipAudio(clip.id, songId, audio);
        return getClipAudio(clip.id);
      })
      .catch((err) => {
        console.warn('[timecode] não consegui abrir o LTC', err);
        return null;
      })
      .finally(() => { if (this.timecodeLoads.get(clip.id) === task) this.timecodeLoads.delete(clip.id); });
    this.timecodeLoads.set(clip.id, task);
    return task;
  }

  /** Deixa o LTC da música aberto e já montado antes do Play. */
  private async preloadTimecode(songId: string): Promise<void> {
    const clip = this.timecodeClip(songId);
    if (!clip || !this.isWanted(songId)) return;
    const audio = await this.loadTimecodeAudio(songId);
    // o operador pode ter só passado pela música enquanto o arquivo abria: aí não monta nada
    if (!audio || !this.isWanted(songId) || this.timecodeClip(songId)?.id !== clip.id || !this.ctx || this.ctx.state === 'closed') return;
    const player = this.ensureTimecode();
    // um LTC que entrou depois da última lista (importado agora) também fica retido
    this.retainTimecodes();
    await player.preload(clip.id, audio);
  }

  // Coloca o timecode da música no mesmo ponto dos stems; se o áudio ainda está abrindo, entra assim que abrir.
  private startTimecode(songId: string, songPos: number, when: number, remind: boolean) {
    const clip = this.timecodeClip(songId);
    if (!clip) { this.timecode?.stop(); this.timecodeClipId = null; return; }
    const tcOut = useStore.getState().tracks.find((t) => t.id === TIMECODE_TRACK_ID)?.outputChannel ?? NO_OUTPUT;
    if (remind && this.timecodeHitsMaster(tcOut)) {
      useStore.getState().setPlaybackError(`O TIMECODE (LTC) está mudo: o Master está saindo na Saída ${tcOut}. Escolha no mixer outra saída para o timecode.`);
    } else if (remind && !this.timecodeOutputReady()) {
      useStore.getState().setPlaybackError('Lembrete: o TIMECODE (LTC) está "Sem Saída". Escolha no mixer a saída física da interface que vai para o telão ou a mesa de luz (ex.: Saída 5).');
    }
    const player = this.ensureTimecode();
    // o timecode anda no andamento das faixas (BPM ajustado), nunca no tom (tuner)
    player.setRate(1 / (this.playbackAlpha || 1));
    const audio = getClipAudio(clip.id);
    this.timecodeClipId = clip.id;
    if (audio) {
      player.start(clip.id, audio, songPos - clip.startTime, when);
      return;
    }
    player.stop();
    const gen = this.playGeneration;
    void this.loadTimecodeAudio(songId).then((late) => {
      if (!late || gen !== this.playGeneration || !this.isPlaying || this.currentSongId !== songId || !this.ctx || this.timecodeClipId !== clip.id) return;
      // um salto de loop que já passou entra na conta antes de calcular o ponto do LTC
      this.settleArmed();
      const at = this.ctx.currentTime + 0.05;
      const pos = (at - this.playbackStartTime) / (this.playbackAlpha || 1);
      player.setRate(1 / (this.playbackAlpha || 1));
      player.start(clip.id, late, pos - clip.startTime, at);
      // o salto já armado foi para os stems sem o LTC (o áudio dele ainda não tinha aberto)
      const armed = this.armedLoop;
      if (armed) this.jumpTimecode(songId, armed.start, armed.at);
    });
  }

  private jumpTimecode(songId: string, destPos: number, at: number) {
    const clip = this.timecodeClip(songId);
    const audio = clip ? getClipAudio(clip.id) : null;
    if (!clip || !audio || !this.timecode || this.timecodeClipId !== clip.id) return;
    this.timecode.scheduleJump(clip.id, audio, destPos - clip.startTime, at);
  }

  private startsInFlight = 0;
  /** Onde o último Play gastou o tempo (para o aviso de Play lento no painel). */
  private startSteps: { prepareWaitMs: number; startReadMs: number; path: string } = { prepareWaitMs: 0, startReadMs: 0, path: '' };
  private slowStartReported = false;

  /** Play que levou mais de 0,7 s até o som: manda ao painel, uma vez por abertura, em que etapa o tempo foi. */
  private noteSlowStart(songId: string, ms: number, fastSeek: boolean) {
    if (fastSeek || this.slowStartReported || !this.isPlayingSong(songId) || ms < 700) return;
    this.slowStartReported = true;
    const st = useStore.getState();
    const clips = st.clips.filter((c) => c.songId === songId && isStemClip(c));
    reportAppError('play_lento', `O Play levou ${(ms / 1000).toFixed(1)} s até o som sair.`, {
      ms: Math.round(ms), ...this.startSteps, faixas: clips.length,
      musica: st.playlist.findIndex((e) => e.songId === songId) + 1, musicas: st.songs.length,
      taxas: [...new Set(clips.map((c) => getClipPlayAudio(c)?.sampleRate ?? null).filter(Boolean))],
      motor: this.ctx?.sampleRate ?? null, stable: this.stableMode,
    });
  }
  /** Pulo pedido enquanto a largada ainda se prepara (só o último vale). */
  private pendingSeek: number | null = null;
  /** startRequest do Play em que o pulo pendente foi pedido (o stopAll da própria troca não o apaga). */
  private pendingSeekRequest = -1;
  /** Música preparada armando antes do stopAll (a anterior ainda no ar): quantas e de qual Play. */
  private switchArming = 0;
  private armingRequest = -1;

  isStarting(): boolean {
    return this.startsInFlight > 0;
  }

  /** Música que o Play mais recente está largando (null: nenhuma largada em andamento). */
  private startingSongId: string | null = null;

  /**
   * Músicas que o motor segura enquanto estão em uso: a que está largando e a que está no ar. O
   * App soma estas à lista do que fica na memória, e releaseUnretained nunca as solta. Sem isso,
   * no fim de uma música com a playlist contínua a próxima saía da lista no meio da largada: o
   * preparo dela era desmontado e ela tocava sem nenhuma faixa (03:16, "DAMA DE VERMELHO").
   */
  heldSongIds(): string[] {
    const out: string[] = [];
    if (this.startingSongId) out.push(this.startingSongId);
    if (this.isPlaying && this.currentSongId && this.currentSongId !== this.startingSongId) out.push(this.currentSongId);
    return out;
  }

  // Quando o último Play terminou de largar. Nos segundos seguintes o disco ainda está entregando
  // o começo de cada faixa, e essa entrega depende da thread da tela.
  private lastStartAt = 0;

  /**
   * Largando, ou logo depois de largar: as análises de fundo (volume igual, IA de tom) esperam.
   * Antes elas só esperavam o Play e podiam rodar no começo de uma música no meio do show.
   */
  isSettling(ms = SETTLE_MS): boolean {
    return this.startsInFlight > 0 || performance.now() - this.lastStartAt < ms;
  }

  // Folga entre marcar o horário da largada e o áudio chegar nele. No Modo Show o som é calculado
  // em blocos maiores: com folga curta, a ordem de algumas faixas chegava depois do horário e
  // elas largavam atrasadas em relação às outras pelo resto da música.
  private startLead(min: number): number {
    const block = this.ctx?.baseLatency || 0;
    return Math.max(min, Math.min(0.2, 2 * block));
  }

  /**
   * Contexto andando e worklet carregado: a largada segue sem nenhum await. Cada await no caminho
   * do Play deixava o React redesenhar a tela inteira no meio da largada (o st.play() e o stopAll
   * mudam o store), e o clique esperava esse redesenho para soar.
   */
  private engineHot(ctx: AudioContext): boolean {
    return ctx.state === 'running' && this.workletLoaded && ctx === this.ctx;
  }

  private startKeyOf(clip: AudioClip, reader: RangeReader, from: number): string {
    return startKey(clip.id, getClipSource(clip.id), reader.sampleRate, clip.trimStart ?? 0, from);
  }

  /**
   * Fontes da largada sem esperar nada: música aberta na memória, ou leitores já abertos e o
   * começo de cada faixa já guardado (startCache). null: falta algo, vai pelo openColdSources.
   */
  private coldSourcesNow(songId: string, startOffset: number): { disk: Map<string, RangeReader> | null; initial: Map<string, InitialWindow[]> | null; heads: null } | null {
    if (isSongLoaded(songId)) return { disk: null, initial: null, heads: null };
    if (!sharedTransportOn()) return null;
    const withSource = this.clipsWithSource(songId);
    const disk = cachedRangeReaders(withSource);
    if (!disk) return null;
    const initial = new Map<string, InitialWindow[]>();
    for (const clip of withSource) {
      const r = disk.get(clip.id)!;
      if (clip.startTime - startOffset > START_SKIP_AHEAD_S) continue;
      const from = Math.min(r.length, Math.floor(Math.max(0, startOffset - clip.startTime) * r.sampleRate));
      if (from >= r.length) continue;
      const w = getStart(this.startKeyOf(clip, r, from));
      // trecho transferido (caminho sem memória compartilhada) fica vazio: não serve
      if (!w || !w.every((x) => x.channels.length > 0 && x.channels.every((c) => c.length > 0))) return null;
      initial.set(clip.id, w);
    }
    this.startSteps.path = 'disco, começo pronto';
    return { disk, initial, heads: null };
  }

  /** Cópias de começos lidos a frio, esperando a ordem de largada sair (flushKeeps). */
  private keepQueue: Array<() => void> = [];

  /**
   * Guarda os começos lidos por uma largada a frio (a próxima vez dessa música larga na hora). Só
   * com o reprodutor por faixa (o único caminho que lê o guardado) e só startCacheSeconds() por
   * clipe. A cópia sai depois da ordem de largada (flushKeeps, no fim do playSong), em fatias:
   * antes ela copiava até 4 s de cada clipe (~67 MB numa música de 87 clipes) entre o clique e o som.
   * Começo que não é o da entrada da música (busca, Play do meio) entra só no espaço livre: com a
   * prioridade da selecionada, uma sequência de buscas tirava a próxima música do guardado.
   */
  private keepStarts(songId: string, disk: Map<string, RangeReader>, initial: Map<string, InitialWindow[]> | null) {
    if (!initial || initial.size === 0 || !this.startCacheOn || !this.trackModeFor(songId)) return;
    const items = Array.from(initial.entries());
    let next = 0;
    const run = () => {
      const t0 = performance.now();
      const store = useStore.getState();
      const rank = rankByOrder(this.warmOrder());
      const song = store.songs.find((s) => s.id === songId);
      const entry = song ? entryPoint(song) : null;
      while (next < items.length) {
        const [clipId, windows] = items[next++];
        const clip = store.clips.find((c) => c.id === clipId);
        const r = disk.get(clipId);
        if (!clip || !r || windows.length === 0) continue;
        const key = this.startKeyOf(clip, r, windows[0].start);
        if (hasStart(key)) continue;
        // trecho já transferido para a pista (envio sem memória compartilhada) volta vazio: não entra
        const copy = startSlice(windows, Math.max(1, Math.round(startCacheSeconds() * r.sampleRate)));
        if (!copy) continue;
        // mesmo quadro que o aquecimento guarda para a entrada da música (warmStep)
        const entryFrom = entry === null ? -1 : Math.min(r.length, Math.floor(Math.max(0, entry - clip.startTime) * r.sampleRate));
        // teto cheio de músicas mais importantes: o resto desta também não cabe
        if (!putStart(key, songId, copy, rank, windows[0].start !== entryFrom)) return;
        if (performance.now() - t0 > KEEP_SLICE_MS) {
          window.setTimeout(run, 0);
          return;
        }
      }
    };
    this.keepQueue.push(run);
  }

  /** Começos da largada a frio: copiados depois da ordem de largada (o caminho do clique fica livre). */
  private flushKeeps() {
    if (this.keepQueue.length === 0) return;
    const jobs = this.keepQueue.splice(0);
    window.setTimeout(() => { for (const job of jobs) job(); }, 0);
  }

  // Começos prontos do setlist (passo 9): com a tela livre, uma música por vez, a selecionada e a
  // próxima primeiro. Para enquanto uma largada assenta (o disco é das faixas no ar). Só com a
  // chave do reprodutor por faixa: é o único caminho que lê o guardado (coldSourcesNow), e sem ela
  // eram leituras de disco e até 768 MB de memória presos sem uso.
  private warmTimer: number | null = null;
  private warming = false;
  /** Música cujo começo não abriu: tenta de novo só depois de um tempo. */
  private warmFailedAt = new Map<string, number>();
  /** Teto e segundos por clipe desta máquina (pela memória); vale só com a chave ligada. */
  private startPlan = startCachePlan(undefined);
  private startCacheOn = false;
  /**
   * Músicas com o começo de todas as faixas já guardado: o tick não confere de novo (antes ele
   * varria o setlist inteiro a cada 1,5 s, com um leitor e uma chave por clipe). Vale enquanto nada
   * saiu do guardado (startCacheEpoch) e os clipes não mudaram.
   */
  private warmDone = new Set<string>();
  private warmDoneClips: unknown = null;
  private warmDoneEpoch = -1;
  /** Teto cheio: músicas de prioridade igual ou menor que esta não tentam até algo sair do guardado. */
  private warmFull: { epoch: number; rank: number } | null = null;
  /** Teto e segundos por clipe dos começos já processados (BPM ou tom mudado), pela memória. */
  private headPlan = processedStartPlan(undefined);
  /** Músicas (com o BPM, tom e entrada de agora) com o começo processado de todas as faixas feito. */
  private headsDone = new Set<string>();
  private headsDoneClips: unknown = null;
  private headsDoneEpoch = -1;
  /** Teto dos processados cheio: as de prioridade igual ou menor esperam algo sair. */
  private headsFull: { epoch: number; rank: number } | null = null;
  private gateModule: Promise<typeof import('@/lib/backgroundGate')> | null = null;

  /**
   * Portão do trabalho de fundo livre agora (música parada, pessoa sem mexer, nada abrindo). Import
   * sob demanda: o portão importa este arquivo.
   */
  private async gateFree(): Promise<boolean> {
    try {
      this.gateModule ??= import('@/lib/backgroundGate');
      return (await this.gateModule).backgroundGate.isFree();
    } catch {
      return false;
    }
  }

  /** Começo já processado guardado deste clipe, deste ponto e destes BPM e tom (null: larga ao vivo). */
  private processedHeadFor(clip: AudioClip | undefined, sampleRate: number, total: number, offsetSamples: number, tempo: number, pitch: number, process: boolean): StretchHead | null {
    if (!clip || !process || !this.startCacheOn || offsetSamples >= total) return null;
    return getProcessedStart(processedKey(startKey(clip.id, getClipSource(clip.id), sampleRate, clip.trimStart ?? 0, offsetSamples), tempo, pitch, process, total));
  }

  /**
   * Começo já processado (passo E5) das faixas de uma música com BPM ou tom mudado, na entrada dela:
   * o que a voz ao vivo tocaria nos primeiros processedStartSeconds(), feito no worker, mais o estado
   * do SoundTouch no fim. Na largada a pista toca o pronto sem pré-aquecer e segue ao vivo sem salto
   * (clipPlayerProcessor.js, attachHead). Parada: só com o portão do fundo livre. Tocando: só a
   * selecionada e a próxima, depois de a música no ar receber todo o áudio, um clipe por vez e com
   * pausa do tamanho do trabalho (o worker nunca passa de metade de um núcleo), e só quando a
   * máquina tem folga (headsWhilePlaying). true: trabalhou (uma música por volta do aquecimento).
   */
  private async warmHeads(songId: string, pos: number, rank: StartRank, playing: boolean): Promise<boolean> {
    if (playing && !this.headsWhilePlaying(songId)) return false;
    const st = useStore.getState();
    const song = st.songs.find((x) => x.id === songId);
    if (!song) return false;
    const offset = entryPoint(song);
    const params = paramsAt(song, offset);
    if (!processFor(params)) return false;
    const epoch = processedStartEpoch();
    if (st.clips !== this.headsDoneClips || epoch !== this.headsDoneEpoch) {
      this.headsDone.clear();
      this.headsDoneClips = st.clips;
      this.headsDoneEpoch = epoch;
    }
    if (this.headsFull && this.headsFull.epoch !== epoch) this.headsFull = null;
    if (this.headsFull && pos >= this.headsFull.rank) return false;
    const variant = `${playbackKey(song)}|${offset}`;
    const doneKey = `${songId}|${variant}`;
    if (this.headsDone.has(doneKey)) return false;
    const failed = this.warmFailedAt.get(songId);
    if (failed !== undefined && performance.now() - failed < WARM_RETRY_MS) return false;
    if (playing ? songId !== st.selectedSongId && songId !== st.transport.nextSongId : !(await this.gateFree())) return false;
    const tempo = tempoFromBpm(params.bpmAdjust);
    const cents = params.tuner * 100;
    const all = this.clipsWithSource(songId);
    const clips = all.filter((c) => c.startTime - offset <= START_SKIP_AHEAD_S);
    if (clips.length === 0) return false;
    const tracks = st.tracks;
    this.warming = true;
    let worked = false;
    try {
      const readers = cachedRangeReaders(all) ?? await openRangeReaders(all);
      if (!readers) { this.warmFailedAt.set(songId, performance.now()); return false; }
      for (const c of clips) {
        if (this.isSettling() || !this.startCacheOn || this.waking > 0) return worked;
        if (this.isPlaying !== playing || (playing && !this.onAirFeedsIdle())) return worked;
        if (playing && !this.headsWhilePlaying(songId)) return worked;
        // parada: a pessoa voltou a mexer ou algo abriu, o resto espera a próxima volta
        if (!playing && worked && !(await this.gateFree())) return worked;
        const r = readers.get(c.id);
        const track = tracks.find((t) => t.id === c.trackId);
        if (!r || !track) continue;
        const from = Math.min(r.length, Math.floor(Math.max(0, offset - c.startTime) * r.sampleRate));
        if (from >= r.length) continue;
        const pitch = isMelodicTrack(track, tracks) ? pitchFromCents(cents) : 1;
        const key = processedKey(this.startKeyOf(c, r, from), tempo, pitch, true, r.length);
        if (hasProcessedStart(key)) continue;
        const frames = Math.max(1, Math.round(processedStartSeconds() * r.sampleRate));
        // o SoundTouch começa a ler antes do ponto (o adiantamento da voz); antes do clipe é silêncio
        const start = Math.max(0, from - voiceLeadFrames(r.sampleRate, tempo, pitch));
        const span = Math.min(r.length - start, headInputSpan(r.sampleRate, frames, tempo));
        if (span <= 0) continue;
        worked = true;
        let head: StretchHead | null = null;
        const t0 = performance.now();
        try {
          const channels = await r.read(start, span);
          const left = channels[0];
          if (!left?.length) continue;
          head = await renderProcessedStart({ left, right: channels[1] ?? left, start, total: r.length, sr: r.sampleRate, tempo, pitch, offset: from, frames });
        } catch {
          this.warmFailedAt.set(songId, performance.now());
          return worked;
        }
        const spent = performance.now() - t0;
        if (!head) continue;
        // teto cheio de músicas tão ou mais importantes: para, sem soltar a selecionada nem a próxima
        if (!putProcessedStart(key, songId, variant, head, rank)) {
          this.headsFull = { epoch: processedStartEpoch(), rank: pos };
          return worked;
        }
        // tocando: o worker descansa o mesmo tempo que trabalhou
        if (playing) await new Promise((res) => setTimeout(res, Math.max(HEAD_PAUSE_MIN_MS, spent)));
      }
      this.headsDone.add(doneKey);
      return worked;
    } finally {
      this.warming = false;
    }
  }

  /**
   * Começo processado de `songId` com a música tocando? Não para a música no ar (o começo dela só
   * serviria se ela fosse recomeçada). Nem enquanto o áudio ajustado dela é aberto e processado
   * (ensureSongLoaded e o render, que já ocupam um worker por núcleo menos um): no i3 ficavam juntos
   * o SoundTouch ao vivo em todas as pistas, os workers do render, o deste começo e a tela abrindo a
   * música inteira. Com até 4 threads (i3 de 2 núcleos), só com a música parada.
   */
  private headsWhilePlaying(songId: string): boolean {
    const threads = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    if (threads <= 4) return false;
    if (songId === this.currentSongId) return false;
    if (this.renderingSongs.size > 0 || this.renderTimers.size > 0) return false;
    // a música no ar ainda vai abrir e processar o áudio ajustado dela (afterDiskStart)
    return !(this.currentSongId && this.needsRender(this.currentSongId));
  }

  private startWarm() {
    if (this.warmTimer !== null || typeof window === 'undefined') return;
    const desktop = (window as unknown as { vsDesktop?: { totalMemory?: number } }).vsDesktop;
    this.startPlan = startCachePlan(desktop?.totalMemory);
    this.headPlan = processedStartPlan(desktop?.totalMemory);
    // o reaproveitamento dos blocos compartilhados vale para os dois caminhos (com e sem a chave)
    setReuseCap(desktop?.totalMemory);
    this.syncStartCache();
    this.warmTimer = window.setInterval(() => { void this.warmStep(); }, WARM_TICK_MS);
  }

  /** Liga ou desliga o guardado pela chave (relida a cada tick): desligada, solta tudo. */
  private syncStartCache(): boolean {
    const on = readTrackPlayerKey() && sharedTransportOn();
    if (on !== this.startCacheOn) {
      this.startCacheOn = on;
      configureStartCache(on ? this.startPlan : { seconds: this.startPlan.seconds, bytes: 0 });
      // os começos já processados seguem a mesma chave (só o reprodutor por faixa os usa)
      configureProcessedStart(on ? this.headPlan : { seconds: this.headPlan.seconds, bytes: 0 });
      this.resetWarm();
    }
    return on;
  }

  private resetWarm() {
    this.warmDone.clear();
    this.warmDoneClips = null;
    this.warmFull = null;
    this.warmFailedAt.clear();
    this.headsDone.clear();
    this.headsDoneClips = null;
    this.headsFull = null;
  }

  /** A música no ar já recebeu todo o áudio dela (o disco está livre para o aquecimento). */
  private onAirFeedsIdle(): boolean {
    for (const a of this.activeClips.values()) {
      const h = this.feeds.get(a.node);
      if (h && !h.finished) return false;
    }
    return true;
  }

  private warmOrder(): string[] {
    const st = useStore.getState();
    const ids: string[] = [];
    const add = (id: string | null | undefined) => { if (id && !ids.includes(id)) ids.push(id); };
    add(st.selectedSongId);
    add(st.transport.nextSongId);
    for (const pid of st.playlistOrder) add(st.playlist.find((p) => p.id === pid)?.songId ?? null);
    for (const p of st.playlist) add(p.songId);
    return ids;
  }

  private async warmStep() {
    if (!this.syncStartCache()) return;
    if (this.warming || this.isSettling() || this.waking > 0) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    // Tocando: só depois de a música no ar ter recebido todo o áudio dela, e uma leitura por vez
    // (as leituras daqui não passam pelo ritmo contido do diskStreamer).
    const playing = this.isPlaying;
    if (playing && !this.onAirFeedsIdle()) return;
    const st = useStore.getState();
    const epoch = startCacheEpoch();
    if (st.clips !== this.warmDoneClips || epoch !== this.warmDoneEpoch) {
      this.warmDone.clear();
      this.warmDoneClips = st.clips;
      this.warmDoneEpoch = epoch;
    }
    if (this.warmFull && this.warmFull.epoch !== epoch) this.warmFull = null;
    const order = this.warmOrder();
    const rank = rankByOrder(order);
    for (let pos = 0; pos < order.length; pos++) {
      const songId = order[pos];
      if (this.warmDone.has(songId)) {
        // começo cru guardado: falta o já processado (BPM ou tom mudado)? uma música por volta
        if (await this.warmHeads(songId, pos, rank, playing)) return;
        continue;
      }
      // teto cheio de músicas mais importantes: esta e as de baixo esperam algo sair do guardado
      if (this.warmFull && pos >= this.warmFull.rank) break;
      const failed = this.warmFailedAt.get(songId);
      if (failed !== undefined && performance.now() - failed < WARM_RETRY_MS) continue;
      const song = st.songs.find((x) => x.id === songId);
      if (!song) continue;
      const offset = entryPoint(song);
      // leitores de TODOS os clipes (a largada monta uma pista por clipe); começo só dos que entram logo
      const all = this.clipsWithSource(songId);
      const clips = all.filter((c) => c.startTime - offset <= START_SKIP_AHEAD_S);
      if (all.length === 0) continue;
      const known = cachedRangeReaders(all);
      // conferência sem mexer na fila do guardado (hasStart): com getStart a selecionada e a
      // próxima viravam as mais antigas da volta e eram as primeiras a sair pelo teto
      if (known && clips.every((c) => {
        const r = known.get(c.id)!;
        const from = Math.min(r.length, Math.floor(Math.max(0, offset - c.startTime) * r.sampleRate));
        return from >= r.length || hasStart(this.startKeyOf(c, r, from));
      })) {
        this.warmDone.add(songId);
        if (await this.warmHeads(songId, pos, rank, playing)) return;
        continue;
      }
      this.warming = true;
      try {
        const readers = known ?? await openRangeReaders(all);
        if (!readers) { this.warmFailedAt.set(songId, performance.now()); return; }
        const todo = clips.slice();
        let full = false;
        const worker = async () => {
          for (let c = todo.shift(); c; c = todo.shift()) {
            if (this.isSettling() || !this.startCacheOn) return;
            const r = readers.get(c.id);
            if (!r) continue;
            const from = Math.min(r.length, Math.floor(Math.max(0, offset - c.startTime) * r.sampleRate));
            if (from >= r.length) continue;
            const key = this.startKeyOf(c, r, from);
            if (hasStart(key)) continue;
            const want = Math.min(r.length - from, Math.max(1, Math.round(startCacheSeconds() * r.sampleRate)));
            try {
              const channels = await r.read(from, want);
              if (!channels[0]?.length) continue;
              // Teto cheio de músicas tão ou mais importantes: para (o resto do setlist larga pelo
              // disco, como antes), sem soltar a selecionada nem a próxima para caber esta.
              if (!putStart(key, songId, [{ start: from, channels }], rank)) {
                todo.length = 0;
                full = true;
                return;
              }
            } catch { this.warmFailedAt.set(songId, performance.now()); }
          }
        };
        await Promise.all(playing ? [worker()] : [worker(), worker(), worker()]);
        if (full) this.warmFull = { epoch: startCacheEpoch(), rank: pos };
      } finally {
        this.warming = false;
      }
      // uma música por vez
      return;
    }
  }

  /** Para o diagnóstico: quanto do setlist já larga sem o disco. */
  startCacheInfo() {
    return startCacheStats();
  }

  /** Para o diagnóstico: começos já processados (BPM ou tom mudado) guardados. */
  processedStartInfo() {
    return processedStartStats();
  }

  async playSong(songId: string, startOffset = 0, options?: { fastSeek?: boolean }) {
    // chave do reprodutor por faixa: lida aqui, uma vez por música (a busca no meio dela não relê)
    if (!options?.fastSeek) this.refreshTrackMode(songId);
    this.transportEpoch++;
    const myRequest = ++this.startRequest;
    // a música que está entrando fica presa ao motor até largar (releaseUnretained não a solta)
    this.startingSongId = songId;
    this.startsInFlight++;
    const t0 = performance.now();
    this.startSteps = { prepareWaitMs: 0, startReadMs: 0, path: 'memória' };
    this.startRestarts = 0;
    try {
      await this.startSong(songId, startOffset, options);
      this.noteSlowStart(songId, performance.now() - t0, !!options?.fastSeek);
    } finally {
      if (this.startRequest === myRequest) this.startingSongId = null;
      this.startsInFlight--;
      this.lastStartAt = performance.now();
      // faixa cujo áudio falhou entre a criação do reprodutor e a largada
      for (const [clipId, a] of this.activeClips) if (this.failedFeeds.has(a.node)) this.repairFeed(clipId);
      if (this.isPlaying) this.prepareRetries.delete(songId);
      // clipe que entrou na música enquanto ela largava (a largada leu a lista antes dele)
      if (this.startsInFlight === 0 && this.isPlaying) this.scheduleLiveAttach();
      // pistas guardadas que a largada não usou: a música no ar já tem as dela
      if (this.isPlayingSong(songId)) this.dropSpares(songId);
      // começos lidos a frio: guardados agora, com a ordem de largada já dada
      this.flushKeeps();
    }
  }

  // Largadas recomeçadas no Play atual porque o preparo caiu no meio. Depois da segunda, o preparo
  // é deixado de lado e a música larga a frio: nunca fica girando sem tocar.
  private startRestarts = 0;

  private restartStart(songId: string, startOffset: number, options?: { fastSeek?: boolean }): Promise<void> {
    if (++this.startRestarts > 2) this.invalidatePrepared(songId);
    return this.startSong(songId, startOffset, options);
  }

  /**
   * Fontes da largada sem preparo que sirva: leitor do disco a partir do ponto de largada com o
   * trecho do começo já lido, ou as cabeças prontas, ou a música aberta inteira. A música no ar
   * segue tocando enquanto isso. null: outro Play ou um Stop chegou no meio.
   */
  private async openColdSources(songId: string, startOffset: number): Promise<{
    disk: Map<string, RangeReader> | null;
    initial: Map<string, InitialWindow[]> | null;
    heads: Map<string, HeadAudio> | null;
  } | null> {
    const out: {
      disk: Map<string, RangeReader> | null;
      initial: Map<string, InitialWindow[]> | null;
      heads: Map<string, HeadAudio> | null;
    } = { disk: null, initial: null, heads: null };
    if (isSongLoaded(songId)) return out;
    const loadGen = this.playGeneration;
    const req = this.startRequest;
    const gone = () => loadGen !== this.playGeneration || req !== this.startRequest;
    // Como nos programas de gravação: cada faixa lê do disco a partir do ponto de largada,
    // sem abrir nem converter o arquivo inteiro. A música anterior segue até o trecho chegar.
    const withSource = this.clipsWithSource(songId);
    const r0 = performance.now();
    out.disk = await openRangeReaders(withSource);
    if (gone()) return null;
    this.startSteps.path = out.disk ? 'disco, a frio' : 'memória, a frio';
    if (out.disk) {
      out.initial = await this.readStartWindows(withSource, out.disk, startOffset);
      this.startSteps.startReadMs += Math.round(performance.now() - r0);
      if (gone()) return null;
      this.keepStarts(songId, out.disk, out.initial);
      return out;
    }
    // Começo pronto no disco: a música larga na hora e o resto abre enquanto ela toca.
    out.heads = await loadHeads(withSource, startOffset);
    if (gone()) return null;
    if (out.heads) {
      ensureSongLoaded(songId).catch(() => { /* avisado ao terminar */ });
      return out;
    }
    await ensureSongLoaded(songId);
    if (gone()) return null;
    if (!isSongLoaded(songId)) {
      // libera tudo que não é esta música e tenta mais uma vez antes de desistir
      this.releaseUnretained([songId]);
      retainSongs([songId], { strict: true });
      await ensureSongLoaded(songId);
      if (gone()) return null;
    }
    // Mesmo que alguma faixa não tenha aberto, a música sempre vai ao ar com o que
    // já carregou: nenhuma falha de carregamento impede o Play. Só avisa, sem travar.
    if (!isSongLoaded(songId)) this.warnIncompleteSong(songId);
    return out;
  }

  private async startSong(songId: string, startOffset = 0, options?: { fastSeek?: boolean }): Promise<void> {
    // A thread de áudio decide a largada (reprodutor por faixa com relógio de 48 bytes): nenhuma
    // espera da tela no caminho do clique. As pistas armam quando o áudio delas chega e a música
    // larga quando todas confirmarem, sem pular o começo (teto LAUNCH_CAP_MS).
    const decides = this.launchDecided(songId, options?.fastSeek === true);
    // Preparo desta música ainda em andamento (depois de editar): espera um pouco por ele. Largar
    // a frio junto criava dois conjuntos de reprodutores ao mesmo tempo bem no Play. Com a largada
    // decidida no áudio não espera: o preparo que terminar com a música no ar se desfaz sozinho.
    const inflight = decides ? undefined : this.preparing.get(songId);
    if (inflight) {
      const gen = this.playGeneration;
      const w0 = performance.now();
      await Promise.race([inflight.catch(() => {}), new Promise((r) => setTimeout(r, PLAY_WAITS_PREPARE_MS))]);
      this.startSteps.prepareWaitMs = Math.round(performance.now() - w0);
      if (gen !== this.playGeneration) return;
    }
    const req = this.startRequest;
    let heads: Map<string, HeadAudio> | null = null;
    let disk: Map<string, RangeReader> | null = null;
    let initial: Map<string, InitialWindow[]> | null = null;
    const ready0 = this.prepared.get(songId);
    // Preparo pelo disco que serve para este Play (mesma conta do bundleUsable: assinatura, nó
    // morto, todos os clipes, mesmo caminho). Antes só a assinatura era conferida: um preparo que
    // não cobria todos os clipes pulava a abertura das fontes, e a largada saía sem faixa nenhuma.
    let diskBundleReady = !!(ready0?.disk && this.bundleUsable(songId, ready0));
    // Preparo pelo disco recém-feito (música do meio escolhida logo depois de abrir o projeto): os reprodutores
    // existem, mas o começo de cada faixa pode não ter chegado. Largar assim tocava mudo até o áudio chegar e a
    // música entrava já no meio. Espera o trecho da largada, com a música anterior ainda tocando; sem ele a tempo,
    // vai pelo caminho que lê o começo antes de largar.
    if (diskBundleReady && ready0 && decides) this.startSteps.path = 'preparada do disco';
    if (diskBundleReady && ready0 && !decides) {
      const gen = this.playGeneration;
      const r0 = performance.now();
      const { ok, promoted } = await this.waitBundleStart(ready0, startOffset);
      this.startSteps.path = ok ? 'preparada do disco' : 'preparada do disco, sem o começo a tempo';
      this.startSteps.startReadMs = Math.round(performance.now() - r0);
      if (gen !== this.playGeneration || req !== this.startRequest) {
        // não largou (Stop ou outra música): a leitura dela volta para a fila de preparo
        for (const node of promoted) this.focusFeed(node, 0, PRIORITY_NEXT);
        return;
      }
      // sem o começo a tempo, larga assim mesmo: a faixa atrasada entra quando o áudio chegar (já na frente da fila)
      if (this.prepared.get(songId) !== ready0 || !this.bundleUsable(songId, ready0)) diskBundleReady = false;
    }
    // fontes já abertas neste Play (música incompleta volta sem leitor nem cabeças: não reabre)
    let sourcesOpened = false;
    if (!diskBundleReady) {
      // começo já na memória: nenhuma espera; senão lê do disco com a música anterior tocando
      const src = (decides ? this.coldSourcesNow(songId, startOffset) : null) ?? await this.openColdSources(songId, startOffset);
      if (!src || req !== this.startRequest) return;
      ({ disk, initial, heads } = src);
      sourcesOpened = true;
    }
    const fastSeek = options?.fastSeek === true;
    // Reprodutor por faixa: a música preparada arma ANTES de parar a do ar. A do ar segue tocando
    // enquanto as pistas confirmam o áudio da largada; a troca só acontece com todas prontas.
    let armed: { arm: number; bundle: PreparedBundle; lanes: ArmedLane[] } | null = null;
    if (this.armsLaunch(songId, fastSeek)) {
      const b = this.prepared.get(songId);
      if (b && this.bundleUsable(songId, b)) {
        const gen = this.playGeneration;
        // a música no ar pode acabar nesta espera: o fim dela não para nem avança a playlist (onSongEnd)
        this.switchArming++;
        this.armingRequest = req;
        let got: { arm: number; lanes: ArmedLane[] } | 'stale' | null = null;
        try {
          got = decides && this.engineHot(this.getContext()) ? this.armBundleNow(songId, b, startOffset) : await this.armBundle(songId, b, startOffset);
        } finally {
          this.switchArming--;
        }
        if (!got) return;
        if (got === 'stale') {
          // Preparo derrubado na espera (edição, pista com erro): a largada recomeça do topo, que
          // abre as fontes certas. Seguir daqui largava sem fonte nenhuma (0 faixas, música muda).
          // A música no ar continua tocando enquanto isso.
          if (gen !== this.playGeneration || req !== this.startRequest) return;
          return this.restartStart(songId, startOffset, options);
        }
        if (gen !== this.playGeneration || req !== this.startRequest) {
          this.releaseArm(songId, b, got.arm);
          return;
        }
        if (this.prepared.get(songId) === b) armed = { arm: got.arm, bundle: b, lanes: got.lanes };
        else {
          if (b.claimed === got.arm) b.claimed = 0;
          return this.restartStart(songId, startOffset, options);
        }
      }
    }
    // Fonte garantida antes de parar a do ar: sem preparo que sirva, a largada precisa de leitor do
    // disco, das cabeças prontas ou da música aberta. Nenhuma música entra no ar sem fonte. Só
    // quando as fontes não foram abertas acima (o preparo do disco deixou de servir no caminho):
    // abertas e sem nada, a música está incompleta, e abrir de novo repetia leitura e aviso.
    if (!armed && !sourcesOpened && !disk && !heads && !isSongLoaded(songId)) {
      const b = this.prepared.get(songId);
      if (!(b && this.bundleUsable(songId, b))) {
        const src = (decides ? this.coldSourcesNow(songId, startOffset) : null) ?? await this.openColdSources(songId, startOffset);
        if (!src || req !== this.startRequest) return;
        ({ disk, initial, heads } = src);
      }
    }
    // pulo pedido na música nova enquanto ela armava (seekTo): o stopAll não apaga
    const keepSeek = this.pendingSeekRequest === req ? this.pendingSeek : null;
    this.stopAll();
    if (keepSeek !== null) {
      this.pendingSeek = keepSeek;
      this.pendingSeekRequest = req;
    }
    // O pulo do cursor continua valendo durante a troca dos reprodutores.
    if (fastSeek) this.seekLock = { active: true, targetTime: startOffset };
    this.loopPasses.clear();
    const bundle = this.prepared.get(songId) ?? null;
    const useBundle = !!(bundle && this.bundleUsable(songId, bundle));
    // preparo velho (a música foi editada): não fica ocupando memória ao lado dos novos reprodutores
    if (bundle && !useBundle) this.invalidatePrepared(songId);
    // Sem preparo que sirva e sem fonte aberta (o preparo armado caiu no stopAll): recomeça, e o
    // recomeço abre as fontes. Seguir daqui largava o caminho frio sem leitor: 0 faixas (P1).
    if (!useBundle && !sourcesOpened && !disk && !heads && !isSongLoaded(songId)) return this.restartStart(songId, startOffset, options);
    if (useBundle && bundle?.disk) this.diskSongs.add(songId);
    const myGen = ++this.playGeneration;
    const ctx = this.getContext();
    // contexto andando e worklet carregado: sem await (o redesenho da tela não entra no meio)
    if (!this.engineHot(ctx)) {
      await this.wake(ctx);
      await this.ensureWorklet();
    }
    if (myGen !== this.playGeneration) return;
    // O preparo foi descartado nessa espera (reprodutor com erro, edição): os nós dele já pararam.
    // Recomeça a largada, que abre o áudio pelo caminho certo em vez de tocar com nós mudos.
    if (useBundle && this.prepared.get(songId) !== bundle) return this.restartStart(songId, startOffset, options);
    // Reprodutor por faixa sem armar antes (a própria música no ar, guardada agora pelo stopAll):
    // arma aqui. Nenhuma pista recebe hora sem ter confirmado o áudio da largada.
    let arm = useBundle && armed && armed.bundle === bundle ? armed.arm : 0;
    let armLanes: ArmedLane[] | undefined = useBundle && armed && armed.bundle === bundle ? armed.lanes : undefined;
    if (useBundle && bundle && !arm && this.armsLaunch(songId, fastSeek)) {
      const got = decides && this.engineHot(ctx) ? this.armBundleNow(songId, bundle, startOffset) : await this.armBundle(songId, bundle, startOffset);
      if (!got) return;
      if (got === 'stale') return myGen === this.playGeneration ? this.restartStart(songId, startOffset, options) : undefined;
      if (myGen !== this.playGeneration) {
        this.releaseArm(songId, bundle, got.arm);
        return;
      }
      if (this.prepared.get(songId) !== bundle) return this.restartStart(songId, startOffset, options);
      arm = got.arm;
      armLanes = got.lanes;
    }

    const store = useStore.getState();

    if (useBundle && bundle) {
      this.prepared.delete(songId);
      const clipsNow = store.clips.filter((c) => c.songId === songId && isStemClip(c));
      if (clipsNow.length === 0) {
        this.disposePreparedBundle(bundle);
        return;
      }

      const song = store.songs.find((s) => s.id === songId);
      const songDuration = song?.duration ?? Math.max(...clipsNow.map((c) => c.duration));
      const params = song ? paramsAt(song, startOffset) : { bpmAdjust: 0, tuner: 0 };
      const bpmAdjust = params.bpmAdjust;
      const alpha = bpmAdjustToAlpha(bpmAdjust);
      const cents = params.tuner * 100;
      const tracks = store.tracks;
      const lr = store.lrMasterActive;

      this.isPlaying = true;
      this.currentSongId = songId;
      this.endedClips.clear();
      // o "no ar" da tela (store) vai depois da ordem de largada, logo abaixo: cada setState roda
      // os seletores de toda a tela (uns 9 ms por troca, medido em 04/12) e atrasava o som
      this.applySongLevel(songId);
      this.playbackOffset = startOffset;
      this.playbackAlpha = alpha;
      this.playbackCents = cents;

      // largada decidida no áudio: pede "agora"; a hora real (o mais cedo possível com todas as
      // pistas prontas) volta em 'launched' e acerta relógio, fades, timecode e fim da música
      const asapBundle = !!(arm && decides && armLanes);
      const scheduledStart = asapBundle ? ctx.currentTime : ctx.currentTime + this.startLead(0.05);
      this.playbackStartTime = scheduledStart - startOffset * alpha;
      // decidida no áudio: os fades são marcados no relógio provisório (hora pedida) e cada pista
      // os aplica na hora real da largada (provisionalEnv)
      const fadeCtx: BaseAudioContext = asapBundle ? clockAt(scheduledStart) : ctx;

      // armada: fades e ganhos de cada faixa saem numa mensagem por nó, e depois a largada
      const launchLoop = () => { for (const p of bundle.pending) {
        const track = tracks.find((t) => t.id === p.trackId);
        if (!track) {
          // a leitura do disco aberta no preparo para também: sem isso o worker continuava
          // escrevendo a faixa apagada no bloco, que volta aos guardados e serve a outra pista
          this.unfeed(p.node);
          try { p.node.port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
          releaseSharedStore(p.node.port);
          try { p.node.disconnect(); } catch { /* ignore */ }
          try { p.clipGain.disconnect(); } catch { /* ignore */ }
          if (p.clipPanner) { try { p.clipPanner.disconnect(); } catch { /* ignore */ } }
          continue;
        }
        const target = track.parentId ? tracks.find((t) => t.id === track.parentId) ?? track : track;
        const clip = clipsNow.find((c) => c.id === p.clipId);

        const gTarget = (track.parentId ? channelGainFor(track, tracks, track.volume) : 1) * (clip ? clipGainFor(clip, clipsNow) : 1);
        if (p.clipPanner) p.clipPanner.pan.value = effectivePan(track.id, track.pan, lr);
        const channel = this.ensureChannel(target.id);
        const chTarget = channelGainFor(target, tracks, target.volume);
        try { channel.gain.gain.cancelScheduledValues(ctx.currentTime); } catch { /* ignore */ }
        try { channel.gain.gain.setValueAtTime(chTarget, ctx.currentTime); } catch { channel.gain.gain.value = chTarget; }
        channel.panner.pan.value = effectivePan(target.id, target.pan, lr);

        this.clipGains.set(p.clipId, p.clipGain);
        if (p.clipPanner) this.clipPanners.set(p.clipId, p.clipPanner);

        const local = startOffset - p.clipStartTime;
        const whenWall = scheduledStart + Math.max(0, -local) * alpha;
        if (clip) scheduleClipFade(p.clipGain, fadeCtx, gTarget, clip, p.clipDuration, this.playbackStartTime, alpha);
        else { try { p.clipGain.gain.cancelScheduledValues(fadeCtx.currentTime); } catch { /* ignore */ } try { p.clipGain.gain.setValueAtTime(gTarget, fadeCtx.currentTime); } catch { p.clipGain.gain.value = gTarget; } }
        const offsetSamples = local > 0 ? Math.min(p.bufferLength, Math.floor(local * p.sampleRate)) : 0;
        // armada: a pista já está no ponto certo e recebe a hora na largada (launchArmed, abaixo)
        if (!arm) {
          try {
            p.node.port.postMessage({ type: 'seek', offsetSamples, startTime: whenWall, fadeInFrames: entryFadeFrames(track, offsetSamples > 0 ? 512 : 1, offsetSamples > 0),
              tempo: tempoFromBpm(bpmAdjust), pitch: isMelodicTrack(track, tracks) ? pitchFromCents(cents) : 1,
              process: processFor(params), dropPartial: true });
          } catch { /* ignore */ }
        }

        // o que ainda falta chegar deste reprodutor passa na frente, a partir do ponto de largada
        this.focusFeed(p.node, offsetSamples, PRIORITY_ON_AIR, Math.max(0, -local) * alpha);
        this.listen(p.node, songId, p.clipId);
        // só entra no circuito o que toca logo; o resto o vigia liga na hora (gateClips)
        if (startOffset >= p.clipStartTime - GATE_AHEAD_S && startOffset <= p.clipStartTime + p.clipDuration + GATE_TAIL_S) this.unparkNode(p.node);

        this.activeClips.set(p.clipId, {
          node: p.node,
          clipStartTime: p.clipStartTime,
          scheduledStartWall: whenWall,
          durationSeconds: p.clipDuration,
          sampleRate: p.sampleRate,
          bufferLength: p.bufferLength,
          clipGain: p.clipGain,
          clipPanner: p.clipPanner,
          trackId: p.trackId,
        });
      } };
      if (arm) {
        const pool = this.ensureTrackPool(ctx);
        pool.batch(() => this.provisionalEnv(asapBundle ? arm : 0, scheduledStart, launchLoop));
        this.launchArmed(songId, arm, scheduledStart, myGen, fastSeek ? 'busca' : 'troca', asapBundle ? armLanes : undefined, asapBundle ? { remind: true } : undefined);
      } else {
        launchLoop();
        this.noteSound(fastSeek ? 'busca' : 'troca', scheduledStart);
      }
      this.markOnAir(songId);
      // O timecode entra depois que todas as faixas já receberam o horário da largada: montar o
      // LTC aqui no meio podia passar da folga e fazer as faixas largarem atrasadas. Com a largada
      // decidida no áudio ele entra na hora real ('launched').
      if (!asapBundle) this.startTimecode(songId, startOffset, scheduledStart, true);
      this.gateClips(true);

      this.startMetering();
      this.scheduleSongEnd(songDuration);
      useStore.getState().setCurrentTime(startOffset);
      store.selectSong(songId);
      this.reportMissing(songId, this.activeClips.keys());
      this.rearmLoop();
      const st = useStore.getState();
      st.setNextSong(computeNextSongId(songId, st.playlist, st.playlistOrder, st.transport.playFlow));
      // Preparada do disco: igual à largada sem preparo, avisa quando o resto chegou (a próxima
      // espera por isso em vez de abrir a música no ar inteira na memória) e só abre a música se
      // uma faixa falhou no disco ou se o BPM/tom pede o áudio ajustado em segundo plano.
      void this.ensureClickRemounts(songId);
      if (bundle.disk) void this.afterDiskStart(songId, myGen);
      else this.scheduleRender(songId, 0);
      this.applyPendingSeek();
      return;
    }

    const clips = store.clips.filter((c) => c.songId === songId && isStemClip(c));
    if (clips.length === 0) return;

    const song = store.songs.find((s) => s.id === songId);
    // Click remontado ainda não pronto: com a largada decidida no áudio não espera (o click entra
    // com o processamento ao vivo e passa para o remontado quando ele chegar).
    if (!fastSeek && !decides && song && songNeedsProcessing(song)) {
      await Promise.race([this.ensureClickRemounts(songId), new Promise((r) => setTimeout(r, CLICK_STOCK_WAIT_MS))]);
      if (myGen !== this.playGeneration) return;
    }
    const audioFor = (clip: typeof clips[number]) => heads ? heads.get(clip.id) ?? null : getClipPlayAudio(clip);
    const playClips = clips.filter((c) => store.tracks.some((t) => t.id === c.trackId) && (disk?.has(c.id) || audioFor(c)));
    // Com BPM/tom alterados, o começo já ajustado evita ligar o processamento ao vivo de todas as faixas na largada.
    // Esse começo é o do arquivo: com algum clipe cortado no início (split), todas processam ao vivo juntas.
    // No reprodutor por faixa não: a leitura dele (segundos de cada faixa, do disco) ficava entre o
    // clique e o som, e a troca para o ao vivo era um cruzamento entre duas leituras. Lá a pista
    // recebe o começo já processado da memória (processedStart) e segue ao vivo sem salto.
    const stretched = !this.trackModeFor(songId) && wantsStretchedHead(song) && !playClips.some((c) => (c.trimStart ?? 0) > 0)
      ? await loadStretchedHeads(song, playClips, headPitchFor, 0)
      : null;
    if (myGen !== this.playGeneration) return;

    // O motor só conta como tocando na hora da largada: até lá o relógio ainda é o da música
    // anterior, e o cursor fica no ponto pedido (playbackOffset).
    // Largada decidida no áudio (sem espera daqui até a ordem): o "no ar" da tela vai depois da
    // ordem de largada, como no caminho do preparo; aqui só o ganho da música.
    if (decides) this.applySongLevel(songId);
    else this.markOnAir(songId);
    this.playbackOffset = startOffset;
    this.headOnly = !!heads;

    const songDuration = song?.duration ?? Math.max(...clips.map((c) => c.duration));
    const params = song ? paramsAt(song, startOffset) : { bpmAdjust: 0, tuner: 0 };
    const bpmAdjust = params.bpmAdjust;
    const alpha = bpmAdjustToAlpha(bpmAdjust);
    const tempo = tempoFromBpm(bpmAdjust);
    const cents = params.tuner * 100;
    const tracks = store.tracks;
    const lr = store.lrMasterActive;
    this.playbackAlpha = alpha;
    this.playbackCents = cents;

    // Fase 1: cria todos os clipes em modo idle (silêncio) e os deixa
    // pré-aquecer o motor em segundo plano. Nenhum sabe ainda quando começa.
    type Pending = {
      clipId: string;
      node: AudioWorkletNode;
      clip: typeof clips[number];
      ready: Promise<void>;
      sampleRate: number;
      bufferLength: number;
      clipGain: GainNode;
      clipPan: StereoPannerNode | null;
      /** Click já remontado: a largada troca a voz inicial pela que lê o áudio remontado. */
      remounted: { offsetSamples: number; fadeInFrames: number } | null;
      /** Largada armada (reprodutor por faixa): confirmação de que o áudio da largada está na pista. */
      armWait: Promise<void> | null;
    };
    const pending: Pending[] = [];
    // Reprodutor por faixa: a pista nasce armada (calada, sem hora) e a largada só sai com todas
    // confirmadas. Sem a chave, ou na busca rápida, fica como sempre foi.
    const armCold = this.armsLaunch(songId, fastSeek) ? ++this.launchGen : 0;
    const snapNow = armCold ? this.preparedSnapshots(songId) : null;
    const remountParams = params.bpmAdjust !== 0 || params.tuner !== 0;
    const purgePending = () => {
      for (const p of pending) {
        this.unfeed(p.node);
        try { p.node.port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
        releaseSharedStore(p.node.port);
        try { p.node.disconnect(); } catch { /* ignore */ }
        try { p.clipGain.disconnect(); } catch { /* ignore */ }
        if (p.clipPan) { try { p.clipPan.disconnect(); } catch { /* ignore */ } }
        // Só a entrada desta largada: um Play novo da mesma música (Stop e Play seguidos, sem
        // esperar esta) já pôs os nós dele nos mesmos clipes, e apagá-los deixava o fader, o mudo,
        // o solo e o pan sem efeito na música que ficou tocando.
        dropIfOwned(this.clipGains, p.clipId, p.clipGain);
        dropIfOwned(this.clipPanners, p.clipId, p.clipPan);
      }
      pending.length = 0;
    };

    if (disk) this.diskSongs.add(songId);
    const readyFor = (nodeRef: AudioWorkletNode, clipId: string) => new Promise<void>((resolve) => this.listen(nodeRef, songId, clipId, resolve));
    const build = () => { for (const clip of clips) {
      const track = tracks.find((t) => t.id === clip.trackId);
      if (!track) continue;
      const target = track.parentId ? tracks.find((t) => t.id === track.parentId) ?? track : track;
      const melodic = isMelodicTrack(track, tracks);
      const offsetSeconds = Math.max(0, startOffset - clip.startTime);
      const pitch = melodic ? pitchFromCents(cents) : 1;
      // O começo pronto do click passou pelo SoundTouch: o click usa o áudio remontado.
      const isClick = isClickTrack(track);
      const ready = isClick ? undefined : stretched?.get(clip.id);

      // A rampa de entrada (10 ms a 48 kHz) suaviza o começo de música, mas numa fala do Maestro ela
      // abafa a primeira sílaba: a contagem ("Um!") entrava depois da linha da grade e mais fraca.
      // Fala e click entram quase secos (0,2 ms para não estalar).
      const entryFade = entryFadeFrames(track, fastSeek ? 1024 : 512, fastSeek);
      const clipGainValue = (track.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, clips);
      const armDelay = armDelayFor(clip.startTime, startOffset, alpha);

      // Pista guardada deste clipe (reprodutor por faixa): volta armada no ponto de largada, sem
      // criar outra nem ler o áudio de novo. Não vale para o começo pronto (cabeças, começo já
      // ajustado) nem para o click remontado, que precisam do áudio desta largada. Vem antes da
      // fonte: a pista guardada já tem o áudio, e largar sem ela por falta de leitor deixava a
      // faixa fora da música.
      const spare = armCold && !heads && !ready && !(isClick && remountParams) ? this.takeSpare(songId, clip.id, snapNow?.get(clip.id)) : null;
      const revived = spare ? this.reviveLane(ctx, spare, track, target, tracks, lr, clipGainValue, 'always') : null;
      if (revived) {
        const off = Math.min(revived.bufferLength, Math.floor(offsetSeconds * revived.sampleRate));
        this.unparkNode(revived.node);
        const armWait = this.armLane(revived.node, armCold);
        const readyP = readyFor(revived.node, clip.id);
        try {
          revived.node.port.postMessage({
            type: 'seek', offsetSamples: off, fadeInFrames: entryFade, tempo, pitch, process: processFor(params),
            dropPartial: true, arm: armCold, armDelay,
            head: this.processedHeadFor(clip, revived.sampleRate, revived.bufferLength, off, tempo, pitch, processFor(params)),
          });
        } catch { /* ignore */ }
        this.focusFeed(revived.node, off, PRIORITY_ON_AIR, armDelay);
        if (revived.clipPanner) this.clipPanners.set(clip.id, revived.clipPanner);
        pending.push({ clipId: clip.id, node: revived.node, clip, ready: readyP, sampleRate: revived.sampleRate, bufferLength: revived.bufferLength, clipGain: revived.clipGain, clipPan: revived.clipPanner, remounted: null, armWait });
        this.clipGains.set(clip.id, revived.clipGain);
        continue;
      }

      const reader = disk?.get(clip.id) ?? null;
      const buffer = reader ? null : audioFor(clip);
      if (!reader && !buffer) continue;
      const sampleRate = reader ? reader.sampleRate : buffer!.sampleRate;
      const offsetSamples = Math.floor(offsetSeconds * sampleRate);
      const bufferLength = reader ? reader.length : heads ? heads.get(clip.id)!.fullFrames : buffer!.length;

      let remounted: Pending['remounted'] = null;
      // começo já processado (BPM ou tom mudado), só no reprodutor por faixa e sem o começo do disco
      const head = ready || !this.trackModeFor(songId) ? null : this.processedHeadFor(clip, sampleRate, bufferLength, offsetSamples, tempo, pitch, processFor(params));
      const { node, clipGain, clipPan } = this.makeClipPlayer(ctx, track, target, tracks, lr, bufferLength, {
        sampleRate,
        offsetSamples,
        tempo,
        pitch,
        process: processFor(params),
        primeTargetFrames: fastSeek ? 1024 : 2048,
        fadeInFrames: entryFade,
        ...(ready ? { renderedLeft: ready.left, renderedRight: ready.right, renderedTempo: tempo, renderedPitch: pitch, renderedValidFrames: ready.validFrames, renderedLeadFrames: this.headLeadFrames(clip, tempo, pitch, sampleRate) } : {}),
        ...(head ? { head } : {}),
        ...(armCold ? { arm: armCold, armDelay } : {}),
      }, {
        feed: (n) => {
          remounted = isClick && (params.bpmAdjust !== 0 || params.tuner !== 0) && this.handClickRemount(n, clip, tempo)
            ? { offsetSamples, fadeInFrames: entryFade }
            : null;
          // Nenhuma cópia do áudio inteiro no Play: vai junto só o trecho da largada, o resto em
          // trechos logo em seguida. Com o começo pronto do disco, só ele por enquanto.
          if (reader) this.feedDisk(n, reader, offsetSamples, PRIORITY_ON_AIR, initial?.get(clip.id), undefined, armDelay);
          else this.feed(n, buffer!, offsetSamples, PRIORITY_ON_AIR, heads ? { totalFrames: bufferLength, availableFrames: buffer!.length } : undefined);
        },
        gain: clipGainValue,
        channelLevels: 'always',
        songId,
      });

      const readyP = readyFor(node, clip.id);
      let armWait: Promise<void> | null = null;
      if (armCold) {
        armWait = this.armLane(node, armCold);
        // click remontado: a voz que lê o áudio remontado nasce já armada (antes era trocada na largada)
        if (remounted) {
          const r: { offsetSamples: number; fadeInFrames: number } = remounted;
          try { node.port.postMessage({ type: 'seek', offsetSamples: r.offsetSamples, fadeInFrames: r.fadeInFrames, arm: armCold, armDelay }); } catch { /* ignore */ }
          remounted = null;
        }
      }
      if (clipPan) this.clipPanners.set(clip.id, clipPan);
      pending.push({ clipId: clip.id, node, clip, ready: readyP, sampleRate, bufferLength, clipGain, clipPan, remounted, armWait });
      this.clipGains.set(clip.id, clipGain);
    } };
    // armada: cada nó recebe uma mensagem só com as pistas, o áudio e a armação da faixa dele
    if (armCold) {
      const pool = this.ensureTrackPool(ctx);
      // a conta das confirmadas passa a ser desta largada antes de qualquer pista nascer
      pool.openLaunch(armCold);
      pool.batch(build);
    } else build();
    if (pending.length === 0) {
      // Nenhuma faixa com áudio para largar: não finge que está tocando (cursor andando e som mudo).
      registrarDiag({ tipo: 'largada-vazia', faixa: `0/${clips.length}` });
      console.warn('[audioEngine] largada sem nenhuma faixa com áudio', songId);
      store.setPlaybackError('A música não abriu: nenhuma faixa respondeu. Confira se os arquivos dela continuam na pasta do projeto e dê Play de novo.');
      return;
    }

    // Fase 2: espera todos confirmarem o pré-aquecimento. Em pulo rápido
    // (seek durante play), encurtamos drasticamente a janela para o cursor
    // reagir quase imediatamente.
    // largada decidida no áudio: nada a esperar aqui (a thread de áudio espera as pistas)
    const asapCold = !!(armCold && decides);
    if (armCold && !asapCold) {
      // Armada: a hora só é marcada com todas as pistas confirmando o áudio da largada (teto de
      // 1,5 s; quem não confirmou entra depois, alinhada, sem segurar as outras).
      const req = this.startRequest;
      const { late, aborted, waitedMs } = await waitArmed(pending.map((p) => p.armWait ?? Promise.resolve()), LAUNCH_CAP_MS,
        () => myGen !== this.playGeneration || req !== this.startRequest);
      if (aborted || myGen !== this.playGeneration) {
        purgePending();
        return;
      }
      this.noteArmWait(songId, pending.map((p) => p.clipId), late, waitedMs);
    } else if (!armCold) {
      const primeTimeout = fastSeek ? 120 : 180;
      await Promise.race([
        Promise.all(pending.map((p) => p.ready)),
        new Promise<void>((resolve) => setTimeout(resolve, primeTimeout)),
      ]);
    }
    if (myGen !== this.playGeneration) {
      purgePending();
      return;
    }

    const scheduledStart = asapCold ? ctx.currentTime : ctx.currentTime + this.startLead(fastSeek ? 0.03 : 0.05);
    // decidida no áudio: fades no relógio provisório, aplicados por cada pista na hora real
    const fadeCtx: BaseAudioContext = asapCold ? clockAt(scheduledStart) : ctx;
    // o relógio novo e o "tocando" juntos: o cursor nunca lê o relógio da música anterior
    this.playbackStartTime = scheduledStart - startOffset * alpha;
    this.isPlaying = true;
    this.currentSongId = songId;
    this.endedClips.clear();

    const launchLoop = () => { for (const p of pending) {
      // Falhou durante o pré-aquecimento: fica fora de activeClips para a faixa ser recriada no
      // ponto certo pelo scheduleLiveAttach do fim da largada.
      if (this.deadNodes.has(p.node)) {
        try { p.node.disconnect(); } catch { /* ignore */ }
        try { p.clipGain.disconnect(); } catch { /* ignore */ }
        if (p.clipPan) { try { p.clipPan.disconnect(); } catch { /* ignore */ } }
        dropIfOwned(this.clipGains, p.clipId, p.clipGain);
        dropIfOwned(this.clipPanners, p.clipId, p.clipPan);
        continue;
      }
      const whenWall = scheduledStart + Math.max(0, (p.clip.startTime - startOffset)) * alpha;
      const track = tracks.find((t) => t.id === p.clip.trackId);
      const target = track?.parentId ? tracks.find((t) => t.id === track.parentId) ?? track : track;
      const baseGain = (target && track?.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(p.clip, clips);
      scheduleClipFade(p.clipGain, fadeCtx, baseGain, p.clip, clipPlayLength(p.clip), this.playbackStartTime, alpha);
      // armada: a hora vai a todas juntas logo abaixo (launchArmed)
      if (!armCold) {
        try {
          if (p.remounted) p.node.port.postMessage({ type: 'seek', offsetSamples: p.remounted.offsetSamples, startTime: whenWall, fadeInFrames: p.remounted.fadeInFrames });
          else p.node.port.postMessage({ startTime: whenWall });
        } catch { /* ignore */ }
      }
      this.activeClips.set(p.clipId, {
        node: p.node,
        clipStartTime: p.clip.startTime,
        scheduledStartWall: whenWall,
        durationSeconds: clipPlayLength(p.clip),
        sampleRate: p.sampleRate,
        bufferLength: p.bufferLength,
        clipGain: p.clipGain,
        clipPanner: p.clipPan,
        trackId: p.clip.trackId,
      });
    } };
    if (armCold) {
      const pool = this.ensureTrackPool(ctx);
      pool.batch(() => this.provisionalEnv(asapCold ? armCold : 0, scheduledStart, launchLoop));
      const lanes = asapCold ? pending.filter((p) => !this.deadNodes.has(p.node)).map((p) => ({ clipId: p.clipId, node: p.node })) : undefined;
      this.launchArmed(songId, armCold, scheduledStart, myGen, fastSeek ? 'busca' : 'troca', lanes, asapCold ? { remind: !fastSeek } : undefined);
    } else {
      launchLoop();
      this.noteSound(fastSeek ? 'busca' : 'troca', scheduledStart);
    }
    if (decides) this.markOnAir(songId);
    // depois das faixas, pelo mesmo motivo da largada pelo preparo (decidida no áudio: na hora real)
    if (!asapCold) this.startTimecode(songId, startOffset, scheduledStart, !fastSeek);
    this.gateClips(true);

    this.startMetering();
    this.scheduleSongEnd(songDuration);

    useStore.getState().setCurrentTime(startOffset);
    store.selectSong(songId);
    if (!fastSeek) this.reportMissing(songId, this.activeClips.keys());
    this.rearmLoop();
    if (!fastSeek) {
      const st = useStore.getState();
      st.setNextSong(computeNextSongId(songId, st.playlist, st.playlistOrder, st.transport.playFlow));
    }
    void this.ensureClickRemounts(songId);
    if (stretched) this.schedulePartialHandoff(songId, myGen, pending, stretched, startOffset, tempo);
    if (heads) void this.finishHeadStart(songId, myGen);
    else if (disk) void this.afterDiskStart(songId, myGen);
    else this.scheduleRender(songId, 0);
    this.applyPendingSeek();
  }

  private applyPendingSeek() {
    const time = this.pendingSeek;
    this.pendingSeek = null;
    if (time !== null) this.seekTo(time);
  }

  // A música no ar lê do disco: espera todas as faixas chegarem inteiras. Só abre a música na
  // memória se precisar — faixa cujo disco falhou ou BPM/tom com áudio ajustado em segundo plano.
  private async afterDiskStart(songId: string, gen: number) {
    const handles = Array.from(this.activeClips.values()).map((a) => this.feeds.get(a.node)).filter((h): h is StreamHandle => !!h);
    const done = Promise.all(handles.map((h) => h.done)).then(() => undefined);
    this.onAirDiskDone = { songId, done };
    await done;
    if (gen !== this.playGeneration || !this.isPlayingSong(songId)) return;
    // leitura que falhou é refeita na hora, faixa por faixa (handleFailedFeed)
    // reprodutores guardados de um Play anterior já podem estar com o áudio ajustado
    const wantsRender = this.needsRender(songId);
    if (!wantsRender) return;
    await ensureSongLoaded(songId).catch(() => { /* avisado pelo carregamento */ });
    if (gen !== this.playGeneration || !this.isPlayingSong(songId)) return;
    this.scheduleRender(songId, 0);
  }

  /** BPM/tom alterados e algum reprodutor ainda sem o áudio ajustado em segundo plano. */
  private needsRender(songId: string): boolean {
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    if (!song || !songNeedsProcessing(song) || hasSliceParams(song)) return false;
    const tempo = tempoFromBpm(song.bpmAdjust ?? 0);
    const cents = song.tuner * 100;
    const tracks = store.tracks;
    return this.songNodes(songId).some((n) => {
      const track = tracks.find((t) => t.id === n.trackId);
      if (!track) return false;
      const pitch = isMelodicTrack(track, tracks) ? pitchFromCents(cents) : 1;
      return this.nodeRenderKey.get(n.node) !== `${tempo}|${pitch}`;
    });
  }

  private clipsWithSource(songId: string) {
    const store = useStore.getState();
    return store.clips.filter((c) => c.songId === songId && isStemClip(c) && getClipSource(c.id) && store.tracks.some((t) => t.id === c.trackId));
  }

  // A música largou pelo começo pronto: quando o áudio inteiro abre, cada faixa continua nele sem corte.
  // A música NUNCA para por causa disso — ela segue tocando pelo começo pronto, e cada faixa é
  // estendida assim que o resto dela abrir. Faixas que demoram mais ganham novas tentativas em
  // segundo plano sem que o usuário precise fazer Stop/Play.
  private async finishHeadStart(songId: string, gen: number, attempt = 0) {
    await ensureSongLoaded(songId).catch(() => { /* tratado abaixo */ });
    if (gen !== this.playGeneration || !this.isPlayingSong(songId)) return;
    const store = useStore.getState();

    // O áudio inteiro abriu: cada faixa recebe o resto em trechos a partir de onde a música
    // está agora (o que já tocou vem por último), sem parar nem copiar tudo de uma vez.
    const stillMissing: string[] = [];
    const ctx = this.ctx;
    for (const [clipId, active] of Array.from(this.activeClips.entries())) {
      if (gen !== this.playGeneration || this.activeClips.get(clipId) !== active) return;
      const clip = store.clips.find((c) => c.id === clipId);
      const audio = clip ? getClipPlayAudio(clip) : null;
      if (!audio) {
        if (clip) stillMissing.push(clipId);
        continue;
      }
      if (this.headFed.get(active.node) === audio) continue;
      const pos = ctx ? (ctx.currentTime - this.playbackStartTime) / (this.playbackAlpha || 1) : this.playbackOffset;
      const fromFrame = Math.max(0, Math.floor((pos - active.clipStartTime) * audio.sampleRate));
      try {
        this.feed(active.node, audio, fromFrame, PRIORITY_ON_AIR);
        this.headFed.set(active.node, audio);
        active.bufferLength = audio.length;
      } catch {
        stillMissing.push(clipId);
      }
    }
    if (gen !== this.playGeneration) return;

    const HEAD_START_MAX_ATTEMPTS = 20; // ~1 minuto de novas tentativas antes de parar de insistir sozinho
    if (stillMissing.length > 0) {
      const permanentlyGone = stillMissing.filter((id) => {
        const f = loadFailure(id);
        return f === 'missing' || f === 'format';
      });
      const stillLoading = stillMissing.filter((id) => !permanentlyGone.includes(id));
      // Arquivo realmente ausente/corrompido: avisa uma vez por música no ar, sem bloquear o resto dela.
      if (permanentlyGone.length > 0 && this.warnedSongs.get(songId) !== gen) {
        this.warnedSongs.set(songId, gen);
        this.warnIncompleteSong(songId);
      }
      // Só falta de memória/tempo de decodificação: tenta de novo em segundo plano — a faixa
      // entra assim que abrir, sem que o usuário precise fazer nada. A música nunca para para esperar.
      if (stillLoading.length > 0 && attempt < HEAD_START_MAX_ATTEMPTS) {
        const delay = Math.min(4000, 500 + attempt * 400);
        window.setTimeout(() => {
          if (gen === this.playGeneration && this.isPlayingSong(songId)) {
            this.finishHeadStart(songId, gen, attempt + 1);
          }
        }, delay);
        return;
      }
    }

    // Não declare o reprodutor completo se ainda houver faixa sem dados.
    this.headOnly = stillMissing.length > 0;
    if (!this.headOnly) this.scheduleRender(songId, 0);
  }

  // O começo ajustado cobre só os primeiros segundos: antes dele acabar, todas as faixas passam juntas para o áudio inteiro.
  private schedulePartialHandoff(
    songId: string,
    gen: number,
    started: Array<{ clipId: string; clip: { startTime: number }; sampleRate: number }>,
    stretched: Map<string, StretchedHead>,
    startOffset: number,
    tempo: number,
  ) {
    let endWall = Number.POSITIVE_INFINITY;
    for (const p of started) {
      const head = stretched.get(p.clipId);
      if (!head) continue;
      const local = startOffset - p.clip.startTime;
      const fromFrame = local > 0 ? (local * p.sampleRate) / tempo : 0;
      const whenWall = this.playbackStartTime + p.clip.startTime * this.playbackAlpha;
      endWall = Math.min(endWall, Math.max(this.ctx!.currentTime, whenWall) + (head.validFrames - fromFrame) / p.sampleRate);
    }
    if (!Number.isFinite(endWall)) return;
    this.partialActive = true;
    if (this.partialTimer) window.clearTimeout(this.partialTimer);
    const fire = () => {
      this.partialTimer = null;
      if (gen !== this.playGeneration || !this.isPlayingSong(songId) || !this.partialActive) return;
      if (this.headOnly) {
        this.partialTimer = window.setTimeout(fire, 150);
        return;
      }
      // a troca não pode cair em cima do salto do loop: espera ele passar
      const current = useStore.getState().songs.find((s) => s.id === songId);
      const next = current && this.ctx ? this.upcomingJump(current, this.getCurrentTime()) : null;
      if (next && this.ctx && next.at <= this.ctx.currentTime + HANDOFF_LEAD + RETIME_JUMP_GAP) {
        this.partialTimer = window.setTimeout(fire, Math.max(5, (next.at - this.ctx.currentTime) * 1000 + 15));
        return;
      }
      this.handoffFromPartial(songId);
    };
    // Margem proporcional: com o trecho ajustado curto, 4 s fixos trocariam já na largada (o áudio
    // inteiro ainda nem chegou); metade do que resta, no mínimo 1,5 s, no máximo 4 s.
    const left = endWall - this.ctx!.currentTime;
    const margin = Math.min(HANDOFF_MARGIN_SECONDS, Math.max(1.5, left / 2));
    const delay = Math.max(0, (left - margin) * 1000);
    this.partialTimer = window.setTimeout(fire, delay);
  }

  private handoffFromPartial(songId: string) {
    const ctx = this.ctx;
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    this.partialActive = false;
    if (!ctx || !song) return;
    this.settleArmed();
    this.disarmLoop(false);
    // folga maior que a das trocas do operador: a margem de 4 s permite, e o trecho ajustado
    // ainda cobre esse tempo
    const at = ctx.currentTime + HANDOFF_LEAD;
    const alpha = this.playbackAlpha || 1;
    const posAt = (at - this.playbackStartTime) / alpha;
    const tempo = tempoFromBpm(song.bpmAdjust ?? 0);
    const tracks = store.tracks;
    const process = songNeedsProcessing(song);
    this.activeClips.forEach((active) => {
      const track = tracks.find((t) => t.id === active.trackId);
      const pitch = track && !isMelodicTrack(track, tracks) ? 1 : pitchFromCents(song.tuner * 100);
      const local = posAt - active.clipStartTime;
      try {
        if (local >= 0) {
          const offsetSamples = Math.min(active.bufferLength, Math.floor(local * active.sampleRate));
          active.node.port.postMessage({ type: 'retime', tempo, pitch, process, offsetSamples, at, crossfadeFrames: 512, dropPartial: true });
        } else {
          const startTime = this.playbackStartTime + active.clipStartTime * alpha;
          active.node.port.postMessage({ type: 'seek', offsetSamples: 0, startTime, fadeInFrames: 1, dropPartial: true });
          active.scheduledStartWall = startTime;
        }
      } catch { /* ignore */ }
    });
    this.retimeAt = at;
    if (this.retimeTimer) window.clearTimeout(this.retimeTimer);
    this.retimeTimer = window.setTimeout(() => {
      this.retimeTimer = null;
      this.retimeAt = null;
      if (this.isPlaying && this.currentSongId === songId) this.rearmLoop();
    }, HANDOFF_LEAD * 1000 + 30);
    this.armJumpBehindRetime(song, at);
  }

  private armedLoop: { regionId: string; destId: string; start: number; at: number } | null = null;
  private sliceTimer: number | null = null;
  private settledDestId: string | null = null;
  private loopPasses = new Map<string, number>();
  private loopTimer: number | null = null;

  constructor() {
    // Com música tocando, a leitura da próxima vai em ritmo contido para não sufocar a thread de
    // áudio; parado, nada a proteger e ela lê na velocidade do disco.
    diskStreamer.setPacing(() => this.isPlaying);
    // mesma regra para a música em memória: sem isto ela carregaria em ritmo contido mesmo parada
    audioStreamer.setPacing(() => this.isPlaying);
    // Áudio das faixas por memória compartilhada (sharedClipStore.ts), sem fila de mensagens na
    // thread de áudio. Sem SharedArrayBuffer (navegador), segue o envio por mensagem.
    setSharedTransport(true);
    if (typeof window !== 'undefined') this.startGate();
    // diário de engasgos (só memória, nada na tela): window.__vsAudioDiag.copiar()
    iniciarAudioDiag();
    // começos prontos do setlist: guardados com a tela livre, para o Play largar sem esperar o disco
    this.startWarm();
    // Outro projeto (ou o mesmo reaberto, com os mesmos IDs): nenhum reprodutor guardado do
    // anterior pode ser reaproveitado com áudio, tom ou BPM antigos, nem continuar soando.
    onAudioLibraryCleared(() => {
      this.stopAll();
      this.invalidatePrepared();
      this.cancelAllRenders();
      // nós 'track-player' do projeto anterior saem da thread de áudio (parados, ainda rodavam
      // a cada bloco); espera o fade de 12 ms do stopAll antes de desligar
      this.trackPool?.clear(30);
      this.diskSongs.clear();
      this.onAirDiskDone = null;
      // o LTC montado do projeto anterior sai da memória e não é reaproveitado por um clipe de
      // mesmo id (o mesmo projeto aberto de novo)
      this.timecode?.dispose();
      this.timecode = null;
      this.timecodeLoads.clear();
      // começos guardados do projeto anterior: as chaves dele não servem mais (arquivos novos) e
      // só ocupavam o teto até sair pela fila
      clearStartCache();
      clearProcessedStart();
      this.keepQueue.length = 0;
      this.resetWarm();
    });
    useStore.subscribe((s, prev) => {
      // Desfazer/Refazer (e qualquer outra mudança no estado) chega ao som: fader master e
      // BPM/tom de cada música — antes só os botões aplicavam, e o Ctrl+Z mudava só a tela.
      if (s.masterVolume !== prev.masterVolume) this.setMasterVolume(s.masterVolume);
      // aviso que apareceu na tela com música tocando (faixa que não entrou, áudio que não abriu...)
      if (this.isPlaying && s.playbackError && s.playbackError !== prev.playbackError && playbackProblem(s.playbackError)) {
        reportAppError('aviso_tocando', s.playbackError, { tocando: this.isPlaying }, s.playbackError);
      }
      if (s.songs !== prev.songs) {
        const before = new Map(prev.songs.map((sg) => [sg.id, sg]));
        for (const sg of s.songs) {
          const old = before.get(sg.id);
          if (old && old !== sg && playbackKey(old) !== playbackKey(sg)) this.applySongPlaybackParams(sg.id);
        }
      }
      if (s.levelMatch !== prev.levelMatch || s.levelMatchLufs !== prev.levelMatchLufs || s.songLoudness !== prev.songLoudness || s.playlist !== prev.playlist || s.magicRoutingActive !== prev.magicRoutingActive) this.applySongLevel();
      // placa desconectada ou de volta: as saídas diretas voltam para o LR ou para a placa
      if (s.audioInterfaceConnected !== prev.audioInterfaceConnected || s.audioInterface !== prev.audioInterface) {
        this.routeMaster();
        this.routedTo.delete(TIMECODE_TRACK_ID);
        this.channels.forEach((_, id) => this.routeChannel(id));
      }
      if (s.magicRoutingActive !== prev.magicRoutingActive) {
        this.routeMaster();
        this.routedTo.delete(TIMECODE_TRACK_ID);
        this.channels.forEach((_, id) => this.routeChannel(id));
        this.applyLimiterMode();
      }
      // canal mudou de saída: o Master desligado pode precisar voltar (saída que a placa não tem)
      if (s.masterOutputOff !== prev.masterOutputOff || s.tracks !== prev.tracks) this.routeMaster();
      // tecla liga/desliga: o geral das saídas próprias anda junto com a porta do Master (mesma rampa)
      if (s.masterOutputOff !== prev.masterOutputOff) this.channels.forEach((ch, id) => this.updateChannelLevel(id, ch, MASTER_POWER_RAMP));
      if (s.masterOutputChannel !== prev.masterOutputChannel || s.masterOutputStereo !== prev.masterOutputStereo) {
        this.routeMaster();
        this.routedTo.delete(TIMECODE_TRACK_ID);
        this.routeChannel(TIMECODE_TRACK_ID);
      }
      if (s.magicRoutingActive !== prev.magicRoutingActive || s.masterAntiClip !== prev.masterAntiClip) this.applyMasterAntiClip();
      if ((s.songs !== prev.songs || s.queuedRegion !== prev.queuedRegion) && this.isPlaying) this.rearmLoop();
      if (s.clips !== prev.clips || s.tracks !== prev.tracks) this.rerouteMovedClips();
      if (s.tracks !== prev.tracks) this.channels.forEach((_, id) => this.routeChannel(id));
      if (s.tracks !== prev.tracks) this.syncAntiClip(s.tracks);
      // faixa apagada: o nó 'track-player' dela sai, se já não tem pista (a que toca sai no Stop)
      if (s.tracks !== prev.tracks) this.releaseIdleTrackNodes();
      // Se clipes foram apagados, divididos ou cortados enquanto toca, recalcula o fim da música
      if (s.clips !== prev.clips && this.isPlaying && this.currentSongId) {
        this.scheduleSongEnd();
        // clipe novo na música no ar (fala do Maestro IA que chegou com o Play rodando) entra já
        this.scheduleLiveAttach();
      }
    });
  }

  // Clipe movido para outra faixa (tocando ou já preparado) passa a sair pela faixa nova na hora.
  private rerouteMovedClips() {
    const ctx = this.ctx;
    if (!ctx) return;
    const { clips, tracks, lrMasterActive } = useStore.getState();
    const items: [string, { trackId: string; clipGain: GainNode; clipPanner: StereoPannerNode | null }][] = [];
    this.activeClips.forEach((a, id) => items.push([id, a]));
    this.prepared.forEach((b) => b.pending.forEach((p) => items.push([p.clipId, p])));
    // Reprodutor por faixa: a pista mora no nó da faixa antiga e não muda de nó. A tocando sai e
    // volta pela faixa nova no ponto certo (scheduleLiveAttach); o preparo é refeito.
    let reattach = false;
    const stalePrepared = new Set<string>();
    for (const [clipId, item] of items) {
      const clip = clips.find((c) => c.id === clipId);
      if (!clip || clip.trackId === item.trackId) continue;
      const track = tracks.find((t) => t.id === clip.trackId);
      if (!track) continue;
      if (item.clipGain instanceof ClipGainShim) {
        const active = this.activeClips.get(clipId);
        if (active && active.clipGain === item.clipGain) {
          // Só religa pelo nó novo quem tem o áudio em memória (attachClipsNow não recria clipe
          // lido do disco). Sem ele, a pista segue no nó da faixa antiga até o próximo Play, com o
          // ganho e o pan dela: melhor que a faixa muda no meio do show.
          if (getClipPlayAudio(clip) === null || this.diskSongs.has(clip.songId)) continue;
          // fade de 12 ms antes do 'stop', como no stopAll: o corte seco estala
          const g = item.clipGain.gain;
          const now = ctx.currentTime;
          const fade = 0.012;
          try {
            g.cancelScheduledValues(now);
            g.setValueAtTime(g.value, now);
            g.linearRampToValueAtTime(0, now + fade);
          } catch { /* ignore */ }
          this.unfeed(active.node);
          setTimeout(() => {
            try { active.node.port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
            releaseSharedStore(active.node.port);
          }, Math.ceil(fade * 1000) + 5);
          this.activeClips.delete(clipId);
          this.clipGains.delete(clipId);
          this.clipPanners.delete(clipId);
          reattach = true;
        } else stalePrepared.add(clip.songId);
        continue;
      }
      const target = track.parentId ? tracks.find((t) => t.id === track.parentId) ?? track : track;
      const songClips = clips.filter((c) => c.songId === clip.songId);
      try { item.clipGain.disconnect(); } catch { /* ignore */ }
      if (item.clipPanner) { try { item.clipPanner.disconnect(); } catch { /* ignore */ } }
      const channel = this.ensureChannel(target.id);
      if (track.parentId) {
        const panner = item.clipPanner ?? ctx.createStereoPanner();
        // rampa curta: o pan pulando de valor no meio da música estala
        this.rampParam(panner.pan, effectivePan(track.id, track.pan, lrMasterActive));
        item.clipGain.connect(panner);
        panner.connect(channel.gain);
        item.clipPanner = panner;
        this.clipPanners.set(clipId, panner);
        // rampa: o clipe pode estar tocando, e o ganho em salto estala
        this.rampParam(item.clipGain.gain, channelGainFor(track, tracks, track.volume) * clipGainFor(clip, songClips));
      } else {
        item.clipPanner = null;
        this.clipPanners.delete(clipId);
        item.clipGain.connect(channel.gain);
        this.rampParam(item.clipGain.gain, clipGainFor(clip, songClips));
      }
      // o canal de destino pode estar soando outras faixas: rampa em vez de salto
      this.rampParam(channel.gain.gain, channelGainFor(target, tracks, target.volume));
      item.trackId = clip.trackId;
    }
    stalePrepared.forEach((songId) => this.invalidatePrepared(songId));
    if (reattach) this.scheduleLiveAttach();
  }

  private disarmLoop(notifyNodes: boolean) {
    if (this.loopTimer) { clearTimeout(this.loopTimer); this.loopTimer = null; }
    this.timecode?.cancelJump();
    if (this.armedLoop && notifyNodes) {
      this.activeClips.forEach((a) => {
        try { a.node.port.postMessage({ type: 'cancelJump' }); } catch { /* ignore */ }
      });
    }
    const wasArmed = !!this.armedLoop;
    this.armedLoop = null;
    // o salto não vai mais acontecer: o corte de cada clipe volta para o relógio de agora
    if (wasArmed && this.isPlaying && this.ctx) this.refreshClipFades(this.ctx.currentTime, this.playbackStartTime, this.playbackAlpha || 1);
  }

  /**
   * O ganho de cada clipe tem o fim dele marcado no relógio do áudio. Quando esse relógio muda de
   * posição (salto de loop, BPM trocado com a música tocando), a marca antiga cortaria o som na hora
   * errada. Reagenda tudo a partir de `from` com o relógio que vale daquele instante em diante.
   */
  private refreshClipFades(from: number, playbackStart: number, alpha: number) {
    const ctx = this.ctx;
    if (!ctx || this.activeClips.size === 0) return;
    const { clips, tracks } = useStore.getState();
    const songClips = clips.filter((c) => c.songId === this.currentSongId);
    const run = () => this.activeClips.forEach((active, clipId) => {
      const clip = songClips.find((c) => c.id === clipId);
      if (!clip) return;
      const track = tracks.find((t) => t.id === clip.trackId);
      const base = (track?.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, songClips);
      scheduleClipFade(active.clipGain, ctx, base, { ...clip, startTime: active.clipStartTime }, active.durationSeconds, playbackStart, alpha, 0, from);
    });
    const pool = this.trackPool;
    // Reprodutor por faixa: uma mensagem por nó (antes era uma por clipe, logo depois de cada
    // largada, justo quando as pistas pré-aquecem). Com a largada decidida no áudio ainda sem a
    // hora real, os envelopes saem no relógio provisório dela (a pista desloca na hora real).
    if (pool) pool.batch(() => this.provisionalEnv(this.pendingEnvArm(), null, run));
    else run();
  }

  /** Mexeu no ganho de um clipe com um salto marcado: o trecho depois do salto volta a valer. */
  private reapplyArmedFades() {
    const armed = this.armedLoop;
    if (!armed) return;
    const alpha = this.playbackAlpha || 1;
    this.refreshClipFades(armed.at, armed.at - armed.start * alpha, alpha);
  }

  // Decide o próximo salto: com uma região marcada como "Próximo", pula para ela ao fim da
  // região atual; senão repete a próxima região com loop. O salto acontece dentro do
  // reprodutor de áudio, no tempo exato, com crossfade de ~5ms.
  private findJump(song: Song, regions: SongRegion[], pos: number, queuedId: string | null): { sourceId: string; boundary: number; dest: { id: string; start: number } } | null {
    const region = this.findRegionJump(regions, pos, queuedId);
    // Fatias desmarcadas do medley são puladas pelo mesmo salto exato das regiões.
    const skip = skipJumpAt(song, pos);
    if (skip && (!region || skip.boundary < region.boundary - 1e-6)) {
      return { sourceId: `skip-${skip.destId}`, boundary: skip.boundary, dest: { id: skip.destId, start: skip.destStart } };
    }
    return region;
  }

  private findRegionJump(regions: SongRegion[], pos: number, queuedId: string | null): { sourceId: string; boundary: number; dest: SongRegion } | null {
    const queued = queuedId ? regions.find((r) => r.id === queuedId) : undefined;
    for (const r of regions) {
      if (r.end <= pos + 0.005 || r.end - r.start <= 0.05) continue;
      // Chegando na região marcada pelo caminho normal: um "salto" para o mesmo ponto apenas confirma a chegada.
      if (queued && r.id === queued.id) return { sourceId: `arrive-${r.id}`, boundary: r.start, dest: r };
      if (queued) return { sourceId: r.id, boundary: r.end, dest: queued };
      if (r.loop && (!r.repeat || (this.loopPasses.get(r.id) ?? 0) < r.repeat - 1)) return { sourceId: r.id, boundary: r.end, dest: r };
    }
    return null;
  }

  // Cada fatia do medley pode ter BPM/tom próprios: troca no instante exato da divisa.
  private syncSliceParams(song: Song, pos: number, jumpAt: number): boolean {
    if (!hasSliceParams(song)) return false;
    const alpha = this.playbackAlpha || 1;
    const ahead = pos + RETIME_LEAD / alpha;
    const differs = (p: { bpmAdjust: number; tuner: number }) => bpmAdjustToAlpha(p.bpmAdjust) !== this.playbackAlpha || p.tuner * 100 !== this.playbackCents;
    if (jumpAt > ahead && differs(paramsAt(song, ahead))) {
      this.retimeLive(song);
      return true;
    }
    const next = medleySlices(song).find((s) => s.start > ahead && s.start < jumpAt && differs(sliceParams(song, s)));
    if (next) {
      const delay = Math.max(0, ((next.start - pos) * alpha - RETIME_LEAD) * 1000 + 5);
      this.sliceTimer = window.setTimeout(() => {
        this.sliceTimer = null;
        if (this.isPlaying) this.rearmLoop();
      }, delay);
    }
    return false;
  }

  private rearmLoop() {
    this.settleArmed();
    if (this.sliceTimer) { clearTimeout(this.sliceTimer); this.sliceTimer = null; }
    const ctx = this.ctx;
    const store = useStore.getState();
    const song = this.currentSongId ? store.songs.find((s) => s.id === this.currentSongId) : undefined;
    if (!this.isPlaying || !ctx || !song) {
      this.disarmLoop(true);
      return;
    }
    // uma troca de BPM/tom já está a caminho; ela mesma rearma ao terminar
    if (this.retimeTimer) return;
    const alpha = this.playbackAlpha || 1;
    const pos = this.getCurrentTime();
    const queued = store.queuedRegion?.songId === song.id ? store.queuedRegion.regionId : null;
    const regions = sortedRegions(song.regions);
    for (const id of [...this.loopPasses.keys()]) {
      const r = regions.find((x) => x.id === id);
      if (!r || pos < r.start - 0.005 || pos >= r.end) this.loopPasses.delete(id);
    }
    const inQueued = queued ? regions.find((r) => r.id === queued && pos >= r.start - 0.005 && pos < r.end) : undefined;
    if (inQueued) {
      store.setQueuedRegion(null);
      return;
    }
    const jump = this.findJump(song, regions, pos, queued);
    if (this.syncSliceParams(song, pos, jump?.boundary ?? Number.POSITIVE_INFINITY)) return;
    if (!jump) {
      const had = !!this.armedLoop;
      this.disarmLoop(true);
      if (had) this.scheduleSongEnd(song.duration);
      this.flushDeferredRetime();
      return;
    }
    const target = jump.dest;
    const at = this.playbackStartTime + jump.boundary * alpha;
    const armed = this.armedLoop;
    if (armed && armed.regionId === jump.sourceId && armed.destId === target.id && Math.abs(armed.start - target.start) < 1e-6 && Math.abs(armed.at - at) < 0.0005) return;
    this.sendJump(song, jump, at, false);
  }

  /** Marca o salto em todos os clipes. `afterRetime`: ele vai para a fila, atrás da troca de BPM/tom já marcada. */
  private sendJump(song: Song, jump: { sourceId: string; dest: { id: string; start: number } }, at: number, afterRetime: boolean) {
    const ctx = this.ctx;
    if (!ctx) return;
    const alpha = this.playbackAlpha || 1;
    const target = jump.dest;
    this.disarmLoop(false);
    for (const clip of useStore.getState().clips) {
      if (clip.songId !== song.id) continue;
      const active = this.activeClips.get(clip.id);
      if (!active) continue;
      const local = target.start - clip.startTime;
      const offsetSamples = local > 0 ? Math.min(active.bufferLength, Math.floor(local * active.sampleRate)) : 0;
      const resumeAt = at + Math.max(0, -local) * alpha;
      try {
        active.node.port.postMessage({ type: 'jump', at, resumeAt, offsetSamples, crossfadeFrames: 256, dropPartial: true, ...(afterRetime ? { afterRetime: true } : {}) });
      } catch { /* ignore */ }
    }
    this.jumpTimecode(song.id, target.start, at);
    this.armedLoop = { regionId: jump.sourceId, destId: target.id, start: target.start, at };
    // depois do salto vale o relógio novo: o fim de cada clipe é remarcado a partir dele
    this.reapplyArmedFades();
    this.gateClips();
    if (this.songEndTimeout) { clearTimeout(this.songEndTimeout); this.songEndTimeout = null; }
    const delay = Math.max(0, (at - ctx.currentTime) * 1000);
    this.loopTimer = window.setTimeout(() => this.commitLoop(), delay);
  }

  /** Próximo salto da música a partir de `pos`, com a hora dele no relógio de agora. */
  private upcomingJump(song: Song, pos: number): { jump: { sourceId: string; boundary: number; dest: { id: string; start: number } }; at: number } | null {
    const store = useStore.getState();
    const queued = store.queuedRegion?.songId === song.id ? store.queuedRegion.regionId : null;
    const jump = this.findJump(song, sortedRegions(song.regions), pos, queued);
    return jump ? { jump, at: this.playbackStartTime + jump.boundary * (this.playbackAlpha || 1) } : null;
  }

  /**
   * Cada reprodutor tem uma vaga de troca marcada, e a troca de BPM/tom ocupa essa vaga. Se o fim do loop
   * cai antes dela, o salto fica onde está e a troca é refeita logo depois dele; a música nunca passa
   * do fim do loop por causa de um ajuste de BPM.
   */
  private jumpComesFirst(song: Song, retimeAt: number): boolean {
    const next = this.upcomingJump(song, this.getCurrentTime());
    if (!next || next.at > retimeAt + RETIME_JUMP_GAP) return false;
    // uma troca já marcada ocupa a vaga e o salto antes dela não teria onde entrar
    const inFlight = this.retimeAt !== null && this.ctx !== null && this.retimeAt > this.ctx.currentTime;
    if (!this.armedLoop && !inFlight) this.sendJump(song, next.jump, next.at, false);
    return !!this.armedLoop;
  }

  /** Troca de BPM/tom que esperou o salto do loop: entra agora, se ainda houver o que trocar. */
  private flushDeferredRetime() {
    const id = this.retimeAfterJump;
    this.retimeAfterJump = null;
    if (!id || id !== this.currentSongId || !this.isPlaying) return;
    const song = useStore.getState().songs.find((s) => s.id === id);
    if (!song) return;
    const p = paramsAt(song, this.getCurrentTime());
    if (bpmAdjustToAlpha(p.bpmAdjust) === this.playbackAlpha && p.tuner * 100 === this.playbackCents) return;
    this.retimeLive(song);
  }

  /** Depois de uma troca de BPM/tom, o salto seguinte já fica marcado, na fila atrás dela. */
  private armJumpBehindRetime(song: Song, retimeAt: number) {
    const alpha = this.playbackAlpha || 1;
    const next = this.upcomingJump(song, (retimeAt - this.playbackStartTime) / alpha);
    if (next && next.at > retimeAt + RETIME_JUMP_GAP) this.sendJump(song, next.jump, next.at, true);
  }

  // Aplica o salto quando o relógio de áudio já passou dele, mesmo que o timer da tela atrase.
  private settleArmed() {
    const armed = this.armedLoop;
    if (!armed || !this.ctx || this.ctx.currentTime < armed.at) return;
    const alpha = this.playbackAlpha || 1;
    this.playbackStartTime = armed.at - armed.start * alpha;
    this.playbackOffset = armed.start;
    this.armedLoop = null;
    this.settledDestId = armed.destId;
    if (armed.regionId === armed.destId) this.loopPasses.set(armed.destId, (this.loopPasses.get(armed.destId) ?? 0) + 1);
  }

  private commitLoop() {
    this.loopTimer = null;
    if (!this.isPlaying || !this.ctx) return;
    const armed = this.armedLoop;
    if (armed && this.ctx.currentTime < armed.at) {
      this.loopTimer = window.setTimeout(() => this.commitLoop(), Math.max(5, (armed.at - this.ctx.currentTime) * 1000 + 5));
      return;
    }
    this.settleArmed();
    const st = useStore.getState();
    st.setCurrentTime(this.getCurrentTime());
    const dest = this.settledDestId;
    this.settledDestId = null;
    if (dest && st.queuedRegion?.regionId === dest) st.setQueuedRegion(null);
    this.flushDeferredRetime();
    this.rearmLoop();
    if (!this.armedLoop) {
      const song = useStore.getState().songs.find((s) => s.id === this.currentSongId);
      if (song) this.scheduleSongEnd(song.duration);
    }
    // Fala adicionada atrás do cursor dentro do loop: depois do salto ela está à frente e entra.
    this.scheduleLiveAttach();
  }

  // A tela precisa saber qual música está no ar também quando o programa passa sozinho para a próxima.
  private songLevel = 1;
  /** Último ganho pedido a cada canal (o valor do parâmetro muda durante a rampa). */
  private levelTargets = new WeakMap<ChannelNode, number>();

  // No LR mágico cada canal estéreo vai todo para um lado: o pan soma L+R (+6 dB num sinal igual
  // nos dois lados). A soma entra a -6 dB, então a faixa sai no mesmo volume, sem estourar o L.
  // O "volume igual" vale só para a banda: click, guia e Maestro ficam fixos; o timecode nunca muda.
  private channelLevel(trackId: string): number {
    if (isTimecodeTrackId(trackId)) return 1;
    const st = useStore.getState();
    const magic = st.magicRoutingActive ? MAGIC_SUM_GAIN : 1;
    // O geral do Master desligado não entra aqui: fica no ramo da saída própria (directOutLevel).
    // Assim o nível do canal não depende da rota, e ligar o MASTER do canal não troca o geral de
    // lugar no meio da música.
    return isFixedLevelTrack(trackId, st.tracks) ? magic : this.songLevel * magic;
  }

  /**
   * Ganho do ramo da saída própria (directOut). Master desligado: o fader dele é o geral do
   * multipista, e só entra nos canais com saída própria (quem vai ao Master já passa por esse
   * fader). Fica fora do envio ao Master do MASTER por canal. O timecode nunca muda de volume.
   */
  private directOutLevel(trackId: string): number {
    if (isTimecodeTrackId(trackId) || !isDirectRoute(this.routedTo.get(trackId))) return 1;
    const st = useStore.getState();
    return directOutFaderGain(!!st.masterOutputOff, st.masterVolume);
  }

  /** Último ganho pedido ao ramo da saída própria de cada canal. */
  private directTargets = new WeakMap<GainNode, number>();

  private updateChannelLevel(trackId: string, ch: ChannelNode, time: number) {
    if (ch.directOut) {
      const d = this.directOutLevel(trackId);
      if (Math.abs((this.directTargets.get(ch.directOut) ?? ch.directOut.gain.value) - d) >= 1e-6) {
        this.directTargets.set(ch.directOut, d);
        this.rampParam(ch.directOut.gain, d, time);
      }
    }
    const g = this.channelLevel(trackId);
    if (Math.abs((this.levelTargets.get(ch) ?? ch.level.gain.value) - g) < 1e-6) return;
    this.levelTargets.set(ch, g);
    this.rampParam(ch.level.gain, g, time);
  }

  /** Ganho do "volume igual" para a música no ar, em todas as saídas da banda. */
  applySongLevel(songId: string | null = this.currentSongId) {
    this.songLevel = songId ? songLevelGain(useStore.getState(), songId) : 1;
    this.channels.forEach((ch, id) => this.updateChannelLevel(id, ch, 0.08));
  }

  private markOnAir(songId: string) {
    this.applySongLevel(songId);
    useStore.setState((s) => {
      const t = s.transport;
      if (t.currentSongId === songId && t.isPlaying) return s;
      return {
        transport: {
          ...t,
          currentSongId: songId,
          isPlaying: true,
          isPaused: false,
          isStopped: false,
          songProgress: t.currentSongId === songId ? t.songProgress : 0,
          nextSongCountdown: t.currentSongId === songId ? t.nextSongCountdown : 0,
        },
      };
    });
  }

  private handleClipEnded(songId: string, clipId: string) {
    if (!this.isPlaying || this.currentSongId !== songId || this.armedLoop) return;
    this.endedClips.add(clipId);
    if (this.activeClips.size > 0 && Array.from(this.activeClips.keys()).every((id) => this.endedClips.has(id))) {
      // Ao terminar o áudio mais longo do VS, já parte imediatamente para a próxima música sem engasgo
      this.onSongEnd();
    }
  }

  private scheduleSongEnd(songDuration?: number) {
    if (this.songEndTimeout) { clearTimeout(this.songEndTimeout); this.songEndTimeout = null; }
    // com um loop armado, o fim da música só é agendado quando o loop for desligado
    if (this.armedLoop) return;
    const pos = this.getCurrentTime();
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === this.currentSongId);
    if (!song) return;

    // Se o usuário splitou o VS e apagou a parte da direita, ou arrastou a aresta (trim),
    // o novo final é exatamente o ponto onde o áudio mais longo termina.
    const activeClipsList = store.clips.filter((c) => c.songId === song.id && isStemClip(c) && store.tracks.some((t) => t.id === c.trackId));
    const maxClipEnd = activeClipsList.length > 0
      ? Math.max(...activeClipsList.map((c) => c.startTime + clipPlayLength(c)))
      : song.duration;
    const baseDuration = Math.min(songDuration ?? song.duration, maxClipEnd);
    const end = pos < playableEnd(song) - 0.01 ? Math.min(baseDuration, playableEnd(song)) : baseDuration;
    const remaining = Math.max(0, (end - pos) * this.playbackAlpha * 1000);
    this.songEndTimeout = window.setTimeout(() => this.songEndDue(end, pos), remaining);
  }

  // O timer anda no relógio do sistema e a música no do áudio: com a thread de áudio atrasada, ele
  // chegava antes e cortava o final. Só encerra quando o áudio chegou lá. Relógio parado (placa
  // perdida) não segura a passagem para a próxima música.
  private songEndDue(end: number, lastPos: number) {
    this.songEndTimeout = null;
    if (!this.isPlaying) return;
    const pos = this.getCurrentTime();
    const left = (end - pos) * (this.playbackAlpha || 1);
    if (left > 0.02 && pos > lastPos + 1e-3) {
      this.songEndTimeout = window.setTimeout(() => this.songEndDue(end, pos), left * 1000);
      return;
    }
    this.onSongEnd();
  }

  // Passada da música (playGeneration) cujo fim já foi tratado.
  private songEndGen = -1;

  private onSongEnd() {
    // Troca em andamento (a música pedida arma com a anterior ainda no ar): o fim da anterior não
    // para o palco nem chama a próxima da playlist. Ela só cala; o Play pedido larga em seguida.
    if (this.switchArming > 0) return;
    // Dois avisos de fim (o último reprodutor esgotou e o timer do fim) chegam quase juntos. Se a
    // próxima ainda está abrindo do disco, a música que acabou continua "no ar" e o segundo aviso
    // mandava tocar a seguinte da próxima: a próxima era pulada no palco.
    if (this.songEndGen === this.playGeneration) return;
    this.songEndGen = this.playGeneration;
    if (this.songEndTimeout) { clearTimeout(this.songEndTimeout); this.songEndTimeout = null; }
    const store = useStore.getState();
    const { transport } = store;

    if (transport.playFlow === 'uma-uma') {
      store.stop();
      this.stopAll();
      return;
    }

    const armed = transport.nextSongId && transport.nextSongId !== this.currentSongId && store.playlistOrder.includes(transport.nextSongId)
      ? transport.nextSongId : null;
    const nextSongId = armed ?? computeNextSongId(this.currentSongId, store.playlist, store.playlistOrder, transport.playFlow);
    if (nextSongId) {
      const endedId = this.currentSongId;
      const endedGen = this.playGeneration;
      this.playSong(nextSongId, entryPoint(store.songs.find((s) => s.id === nextSongId)))
        .catch((err) => console.error('[auto] falha ao tocar a próxima', err))
        .finally(() => {
          // A próxima não largou (sem faixas, erro ao abrir): a tela não fica em TOCANDO sem som.
          if (this.startsInFlight > 0) return;
          const s = useStore.getState();
          if (!s.transport.isPlaying) return;
          const stuck = this.isPlaying && this.currentSongId === endedId && this.playGeneration === endedGen;
          if (this.isPlaying && !stuck) return;
          if (stuck) this.stopAll();
          s.stop(s.transport.currentTime);
          s.setPlaybackError('Não foi possível tocar a próxima música. Selecione a música e dê Play.');
        });
      // A próxima da próxima é marcada pela própria largada (startSong), depois de a música
      // entrar no ar. Marcar aqui, antes, tirava a música que estava entrando da lista do que
      // fica na memória (App): o preparo dela era desmontado no meio da largada e ela tocava muda.
      return;
    }

    const endedId = this.currentSongId;
    store.stop();
    this.stopAll();
    // Fim do bloco: a primeira música do bloco seguinte fica armada (selecionada, marcada como
    // próxima e com o áudio já preparado), esperando só o Play.
    if (transport.playFlow === 'bloco' && endedId) {
      const st = useStore.getState();
      const following = st.playlistOrder[st.playlistOrder.indexOf(endedId) + 1];
      if (following) {
        st.selectSong(following);
        st.setNextSong(following);
      }
    }
  }

  stopAll() {
    if (!this.quietStop) this.transportEpoch++;
    this.disarmLoop(false);
    if (this.sliceTimer) { clearTimeout(this.sliceTimer); this.sliceTimer = null; }
    if (this.retimeTimer) { clearTimeout(this.retimeTimer); this.retimeTimer = null; }
    this.retimeAt = null;
    this.retimeAfterJump = null;
    const stoppedSongId = this.currentSongId;
    this.isPlaying = false;
    this.pendingSeek = null;
    this.currentSongId = null;
    this.playGeneration++;
    this.clearStarved();
    this.seekRequest++;
    // Pulo pendente morre junto: senão o próximo Play deixava o cursor parado até alcançar o ponto antigo.
    this.seekLock.active = false;
    this.timecode?.stop();
    this.timecodeClipId = null;
    if (this.songEndTimeout) { clearTimeout(this.songEndTimeout); this.songEndTimeout = null; }
    const ctx = this.ctx;
    const now = ctx?.currentTime ?? 0;
    const fade = 0.012;
    this.clipGains.forEach((g) => {
      try {
        if (ctx) {
          g.gain.cancelScheduledValues(now);
          g.gain.setValueAtTime(g.gain.value, now);
          g.gain.linearRampToValueAtTime(0, now + fade);
        }
      } catch { /* ignore */ }
    });
    const retained = stoppedSongId && !this.headOnly ? this.retainForReuse(stoppedSongId) : false;
    this.headOnly = false;
    this.partialActive = false;
    if (this.partialTimer) { window.clearTimeout(this.partialTimer); this.partialTimer = null; }
    if (stoppedSongId && !retained) {
      this.cancelRender(stoppedSongId);
      this.diskSongs.delete(stoppedSongId);
    }
    if (this.onAirDiskDone?.songId === stoppedSongId) this.onAirDiskDone = null;
    const toDisconnect = retained ? [] : Array.from(this.activeClips.entries());
    const gainsSnapshot = retained ? new Map<string, GainNode>() : new Map(this.clipGains);
    const pannersSnapshot = retained ? new Map<string, StereoPannerNode>() : new Map(this.clipPanners);
    this.activeClips.clear();
    this.clipGains.clear();
    this.clipPanners.clear();
    const disconnect = () => {
      toDisconnect.forEach(([, active]) => {
        this.unfeed(active.node);
        try { active.node.port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
        releaseSharedStore(active.node.port);
        try { active.node.disconnect(); } catch { /* ignore */ }
      });
      gainsSnapshot.forEach((g) => { try { g.disconnect(); } catch { /* ignore */ } });
      pannersSnapshot.forEach((p) => { try { p.disconnect(); } catch { /* ignore */ } });
      // nó de faixa apagada que ainda tocava quando ela saiu: agora, sem pista, também sai
      this.releaseIdleTrackNodes();
    };
    if (ctx) setTimeout(disconnect, Math.ceil(fade * 1000) + 5);
    else disconnect();
    this.stopMetering();

    resetMeters();
  }

  // Guarda os reprodutores parados (em silêncio) para o próximo Play não precisar recarregar o áudio.
  private retainForReuse(songId: string): boolean {
    const memorySig = this.computePrepareSignature(songId);
    const fromDisk = !memorySig && this.diskSongs.has(songId);
    const sig = memorySig ?? (fromDisk ? this.diskSignature(songId) : null);
    // Reprodutor por faixa: as pistas ficam mesmo sem cobrir todos os clipes, e a que perdeu o áudio
    // do disco sai sozinha; o preparo completa o que falta (e uma edição só derruba a pista mudada).
    const lanes = this.trackMode.get(songId) === true;
    if (!sig || this.activeClips.size === 0 || (!lanes && !this.coversAllClips(songId, this.activeClips.keys()))) return false;
    if (!lanes && Array.from(this.activeClips.values()).some((x) => this.failedFeeds.has(x.node))) return false;
    const failed = lanes ? Array.from(this.activeClips.entries()).filter(([, x]) => this.failedFeeds.has(x.node) || this.deadNodes.has(x.node)) : [];
    const old = this.prepared.get(songId);
    if (old) this.disposePreparedBundle(old);
    const fadeEnd = (this.ctx?.currentTime ?? 0) + 0.015;
    const pending: PreparedPending[] = [];
    const dropped: PreparedPending[] = [];
    this.activeClips.forEach((a, clipId) => {
      if (failed.some(([id]) => id === clipId)) {
        dropped.push({ clipId, node: a.node, clipStartTime: a.clipStartTime, clipDuration: a.durationSeconds, ready: Promise.resolve(), sampleRate: a.sampleRate, bufferLength: a.bufferLength, clipGain: a.clipGain, clipPanner: a.clipPanner, trackId: a.trackId });
        return;
      }
      // o que ainda faltava chegar deste reprodutor sai da frente da próxima música no ar
      this.focusFeed(a.node, 0, PRIORITY_NEXT);
      pending.push({
        clipId,
        node: a.node,
        clipStartTime: a.clipStartTime,
        clipDuration: a.durationSeconds,
        ready: Promise.resolve(),
        sampleRate: a.sampleRate,
        bufferLength: a.bufferLength,
        clipGain: a.clipGain,
        clipPanner: a.clipPanner,
        trackId: a.trackId,
      });
    });
    const bundle: PreparedBundle = { songId, signature: sig, pending, snapshots: this.preparedSnapshots(songId), disk: fromDisk };
    this.prepared.set(songId, bundle);
    // Silencia só depois do fade-out; se um Play já reaproveitou os reprodutores, não mexe.
    window.setTimeout(() => {
      if (dropped.length > 0) this.disposePreparedBundle({ songId, signature: '', pending: dropped, snapshots: new Map() });
      // um Play já armou estas pistas (bundle.claimed): o silêncio aqui desarmaria
      if (this.prepared.get(songId) !== bundle || bundle.claimed) return;
      for (const p of pending) {
        this.hushLane(p.node);
        this.parkNode(p.node, p.clipGain);
      }
    }, Math.max(20, ((fadeEnd - (this.ctx?.currentTime ?? 0)) * 1000) + 10));
    return true;
  }

  seekTo(time: number) {
    this.transportEpoch++;
    // largada em preparo: o motor ainda não toca, e o pulo vale assim que ela terminar. Também na
    // troca armada, com a anterior ainda no ar: o pulo é da música que está entrando.
    if (this.startsInFlight > 0 && (!this.isPlaying || (this.switchArming > 0 && this.armingRequest === this.startRequest))) {
      this.pendingSeek = time;
      this.pendingSeekRequest = this.startRequest;
      return;
    }
    if (!this.currentSongId) return;
    if (!this.isPlaying) {
      useStore.getState().setCurrentTime(time);
      return;
    }
    const ctx = this.ctx;
    const store = useStore.getState();
    const songId = this.currentSongId;
    const clips = store.clips.filter((c) => c.songId === songId && isStemClip(c) && store.tracks.some((t) => t.id === c.trackId));
    // Só impede o pulo no lugar quem TEM áudio aberto e ainda não está tocando (ex.: clipe colado agora).
    // Faixa sem áudio (arquivo ausente ou ainda abrindo) não pode forçar a reconstrução de todos os
    // reprodutores a cada clique no cursor — era isso que deixava o cursor lento e travando; essas
    // faixas entram sozinhas assim que o áudio abrir (lateAttach).
    const blocking = clips.filter((c) => !this.activeClips.has(c.id) && time < c.startTime + clipPlayLength(c) && !!getClipPlayAudio(c));
    const canSeekInPlace = ctx !== null && !this.headOnly && this.activeClips.size > 0 && blocking.length === 0;

    if (!canSeekInPlace) {
      this.seekLock = { active: true, targetTime: time };
      const request = ++this.seekRequest;
      const generation = this.playGeneration;
      // Não derruba a música enquanto a faixa inteira ainda abre. Apenas o último clique vale.
      void ensureSongLoaded(songId).catch((err) => console.warn('[seekTo] falha ao carregar', err)).then(() => {
        if (request !== this.seekRequest || generation !== this.playGeneration || !this.isPlayingSong(songId)) return;
        if (!isSongLoaded(songId)) {
          this.seekLock.active = false;
          this.warnIncompleteSong(songId);
          return;
        }
        this.playSong(songId, time, { fastSeek: true }).catch((err) => {
          console.error('[seekTo] falha', err);
          this.seekLock.active = false;
        });
      });
      return;
    }

    // Reprodutor por faixa: a busca também é uma largada armada. As pistas vão ao ponto novo
    // caladas, confirmam o áudio dele e só então recebem a hora, todas juntas: nenhuma pula áudio.
    if (this.trackModeFor(songId) && Array.from(this.activeClips.values()).every((a) => a.node instanceof ClipHandle)) {
      void this.seekArmed(songId, time, clips);
      return;
    }

    this.seekRequest++;
    this.endedClips.clear();
    this.seekLock = { active: true, targetTime: time };
    const tracks = store.tracks;
    const song = store.songs.find((s) => s.id === songId);
    const params = song ? paramsAt(song, time) : { bpmAdjust: 0, tuner: 0 };
    const alpha = bpmAdjustToAlpha(params.bpmAdjust);
    const cents = params.tuner * 100;
    const scheduledStart = ctx!.currentTime + this.startLead(0.05);
    this.playbackAlpha = alpha;
    this.playbackCents = cents;
    this.playbackStartTime = scheduledStart - time * alpha;
    this.playbackOffset = time;

    for (const clip of clips) {
      const active = this.activeClips.get(clip.id);
      if (!active) continue;
      const localOffset = time - clip.startTime;

      let offsetSamples = 0;
      let whenWall = scheduledStart;
      if (localOffset <= 0) {
        offsetSamples = 0;
        whenWall = scheduledStart + Math.max(0, (clip.startTime - time)) * alpha;
      } else {
        offsetSamples = Math.min(active.bufferLength, Math.floor(localOffset * active.sampleRate));
      }

      const track = tracks.find((t) => t.id === clip.trackId);
      const melodic = track ? isMelodicTrack(track, tracks) : true;
      try {
        active.node.port.postMessage({
          type: 'seek',
          offsetSamples,
          startTime: whenWall,
          fadeInFrames: entryFadeFrames(track, 1024, true),
          dropPartial: true,
          tempo: tempoFromBpm(params.bpmAdjust),
          pitch: melodic ? pitchFromCents(cents) : 1,
          process: processFor(params),
        });
      } catch { /* ignore */ }
      active.scheduledStartWall = whenWall;
      this.focusFeed(active.node, offsetSamples, undefined, Math.max(0, whenWall - ctx!.currentTime));

      // Reagenda automação do fade para a nova posição do cursor em tempo real
      const target = track?.parentId ? tracks.find((tr) => tr.id === track.parentId) ?? track : track;
      const baseGain = (target && track?.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, clips);
      scheduleClipFade(active.clipGain, ctx!, baseGain, clip, active.durationSeconds, this.playbackStartTime, alpha);
    }
    this.startTimecode(songId, time, scheduledStart, false);
    this.noteSound('busca', scheduledStart);

    this.disarmLoop(false);
    if (song) {
      this.scheduleSongEnd(song.duration);
    }
    useStore.getState().setCurrentTime(time);
    this.rearmLoop();
    // o ponto novo entra no circuito já, não no próximo giro do vigia
    this.gateClips();
  }

  /**
   * Busca com a música tocando no reprodutor por faixa (cursor na régua, região, medley, controle
   * remoto). Cada pista vai calada ao ponto novo (a voz que soava sai num fade de 256 quadros) e a
   * hora sai para todas juntas pelo relógio compartilhado, assim que as pistas que SOAM no ponto
   * novo confirmarem o áudio dele (holdsSeekLaunch). As que entram até 2 s depois seguram só até o
   * áudio da entrada estar nelas, sem pré-aquecer (holdsSeekEntry: com ele na memória, confirmam na
   * chegada da ordem); as que entram mais adiante armam junto, sem segurar. Todas recebem a hora na
   * mesma largada. Antes a hora era marcada já e a pista que recebia a ordem
   * tarde (thread de áudio ocupada) pulava áudio para alcançar; depois a busca passou a esperar
   * todas as pistas da música, e com BPM ou tom mudado ficava muda 82 blocos (219 ms).
   */
  private async seekArmed(songId: string, time: number, clips: AudioClip[]) {
    const ctx = this.ctx;
    if (!ctx) return;
    const epoch = this.transportEpoch;
    const gen = this.playGeneration;
    this.seekRequest++;
    this.endedClips.clear();
    this.seekLock = { active: true, targetTime: time };
    this.launchPending = null;
    const pool = this.ensureTrackPool(ctx);
    // o salto de loop desarmado (cancelJump e o envelope do relógio de agora) vai numa mensagem por
    // nó, não numa por pista; sem loop armado não há o que mandar
    if (this.armedLoop) pool.batch(() => this.disarmLoop(true));
    else this.disarmLoop(false);
    if (this.songEndTimeout) { clearTimeout(this.songEndTimeout); this.songEndTimeout = null; }
    const store = useStore.getState();
    const tracks = store.tracks;
    const song = store.songs.find((s) => s.id === songId);
    const params = song ? paramsAt(song, time) : { bpmAdjust: 0, tuner: 0 };
    const alpha = bpmAdjustToAlpha(params.bpmAdjust);
    const cents = params.tuner * 100;
    const tempo = tempoFromBpm(params.bpmAdjust);
    const process = processFor(params);
    this.playbackAlpha = alpha;
    this.playbackCents = cents;
    this.playbackOffset = time;
    // A thread de áudio decide a hora (relógio de 48 bytes): a busca soa assim que as pistas
    // confirmarem o áudio do ponto novo, sem a tela esperar. Pede "agora" (asked); o relógio da
    // música, o timecode e o fim da música são acertados na hora real ('launched').
    const decided = pool.decidesLaunch;
    const asked = ctx.currentTime;
    // relógio provisório enquanto as pistas armam (a hora certa sai na largada, abaixo)
    this.playbackStartTime = (decided ? asked : asked + this.startLead(0.03)) - time * alpha;
    const songClips = store.clips.filter((c) => c.songId === songId);
    const arm = ++this.launchGen;
    // só as pistas que seguram a largada (soam no ponto novo): a espera, a conta e o diário são delas
    const waits: Promise<void>[] = [];
    const ids: string[] = [];
    const targets: Array<{ clip: AudioClip; active: ActiveClip }> = [];
    const lanes: ArmedLane[] = [];
    // a conta das confirmadas passa a ser desta busca antes de qualquer pista receber a ordem
    pool.openLaunch(arm);
    pool.batch(() => {
      for (const clip of clips) {
        const active = this.activeClips.get(clip.id);
        if (!active) continue;
        const local = time - clip.startTime;
        const offsetSamples = local > 0 ? Math.min(active.bufferLength, Math.floor(local * active.sampleRate)) : 0;
        const track = tracks.find((t) => t.id === clip.trackId);
        const melodic = track ? isMelodicTrack(track, tracks) : true;
        const armDelay = armDelayFor(clip.startTime, time, alpha);
        const hold = holdsSeekLaunch(offsetSamples, active.bufferLength, armDelay);
        // entra logo depois do ponto novo: segura só até o áudio da entrada estar na pista (prime: false)
        const entry = holdsSeekEntry(offsetSamples, active.bufferLength, armDelay);
        targets.push({ clip, active });
        if (hold || entry) {
          waits.push(this.armLane(active.node, arm));
          ids.push(clip.id);
          lanes.push({ clipId: clip.id, node: active.node });
        }
        const pitch = melodic ? pitchFromCents(cents) : 1;
        try {
          active.node.port.postMessage({
            type: 'seek', offsetSamples, fadeInFrames: entryFadeFrames(track, 1024, true), dropPartial: true,
            tempo, pitch, process, arm, armDelay, hold: hold || entry, prime: !entry,
            // volta à entrada da música (BPM ou tom mudado): o começo já processado dela
            head: this.processedHeadFor(clip, active.sampleRate, active.bufferLength, offsetSamples, tempo, pitch, process),
          });
        } catch { /* ignore */ }
        this.focusFeed(active.node, offsetSamples, PRIORITY_ON_AIR, armDelay);
        if (decided) {
          // Envelope do ponto novo já com a ordem, no relógio provisório (a partir da hora
          // pedida). A pista guarda e aplica na hora real da largada, deslocado: até lá vale o
          // envelope do ponto antigo, que é o do fade-out da voz trocada. Antes ele só vinha no
          // 'launched', e o clipe que no ponto antigo estava em ganho 0 (ainda não tinha começado,
          // já tinha acabado) entrava mudo no ponto novo e depois com degrau, sem rampa.
          const baseGain = (track?.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, songClips);
          this.provisionalEnv(arm, asked, () => scheduleClipFade(active.clipGain, clockAt(asked), baseGain, clip, active.durationSeconds, this.playbackStartTime, alpha, 0, asked));
        }
      }
    });
    if (!decided) {
      const { late, aborted, waitedMs } = await waitArmed(waits, LAUNCH_CAP_MS,
        () => epoch !== this.transportEpoch || gen !== this.playGeneration || !this.isPlayingSong(songId));
      // outra busca, Stop ou Play no meio: quem veio depois já deu outra ordem às pistas
      if (aborted || epoch !== this.transportEpoch || gen !== this.playGeneration || !this.isPlayingSong(songId)) return;
      if (late.length > 0) this.noteArmWait(songId, ids, late, waitedMs);
      else registrarDiag({ tipo: 'busca-armada', duracaoMs: waitedMs, faixa: `${ids.length}` });
    }
    // decidida no áudio: a hora pedida é a mesma do envelope já marcado com a ordem (acima)
    const at = decided ? asked : ctx.currentTime + this.startLead(0.03);
    this.playbackStartTime = at - time * alpha;
    this.playbackOffset = time;
    const schedule = () => {
      for (const { clip, active } of targets) {
        active.scheduledStartWall = at + Math.max(0, clip.startTime - time) * alpha;
        // decidida no áudio: o envelope foi junto com a ordem; o loop e o fim da música são
        // marcados na hora real ('launched')
        if (decided) continue;
        const track = tracks.find((t) => t.id === clip.trackId);
        const baseGain = (track?.parentId ? channelGainFor(track, tracks, track.volume) : 1) * clipGainFor(clip, songClips);
        scheduleClipFade(active.clipGain, ctx, baseGain, clip, active.durationSeconds, this.playbackStartTime, alpha);
      }
    };
    // uma mensagem por nó com os envelopes de todas as pistas dele
    if (decided) schedule();
    else pool.batch(schedule);
    this.launchArmed(songId, arm, at, gen, 'busca', decided ? lanes : undefined, decided ? { remind: false } : undefined);
    if (!decided) {
      this.startTimecode(songId, time, at, false);
      if (song) this.scheduleSongEnd(song.duration);
    }
    useStore.getState().setCurrentTime(time);
    if (!decided) this.rearmLoop();
    this.gateClips();
  }

  beginUserSeek(time: number) {
    this.seekLock = { active: true, targetTime: time };
  }

  endUserSeek() {
    this.seekLock.active = false;
  }

  isUserSeeking(): boolean {
    return this.seekLock.active;
  }

  isRunning(): boolean {
    return this.isPlaying;
  }

  // Tarefas pesadas e adi\u00e1veis esperam o play parar para n\u00e3o disputar o processador com o som.
  async waitUntilIdle(): Promise<void> {
    while (this.isPlaying || this.startsInFlight > 0) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  getCurrentTime(): number {
    if (!this.isPlaying || !this.ctx) return this.playbackOffset;
    this.settleArmed();
    const alpha = this.playbackAlpha || 1;
    return (this.ctx.currentTime - this.playbackStartTime) / alpha;
  }

  /**
   * Posição do som que está saindo da placa agora, para a linha do cursor. getCurrentTime é o relógio
   * de render, que anda à frente do que se ouve pela latência de saída. Só para mostrar: quem agenda
   * áudio continua usando getCurrentTime.
   */
  getHeardTime(): number {
    const t = this.getCurrentTime();
    if (!this.isPlaying || !this.ctx) return t;
    const latency = (this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0);
    return Math.max(0, t - latency / (this.playbackAlpha || 1));
  }

  private rampParam(param: AudioParam, target: number, time = 0.012) {
    const ctx = this.ctx;
    if (!ctx) { param.value = target; return; }
    const now = ctx.currentTime;
    try {
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
      param.linearRampToValueAtTime(target, now + time);
    } catch {
      param.value = target;
    }
    this.verifyGain(param, target, time);
  }

  /** O volume pedido chegou ao som? Com música tocando, confere depois da rampa; se não chegou, vai ao painel. */
  private gainChecks = new WeakMap<AudioParam, number>();
  private verifyGain(param: AudioParam, target: number, time: number) {
    if (!this.isPlaying) return;
    const ctx = this.ctx;
    const seq = (this.gainChecks.get(param) ?? 0) + 1;
    this.gainChecks.set(param, seq);
    window.setTimeout(() => {
      // mudou de novo, parou ou o relógio está parado (esse caso é do vigia do relógio)
      if (this.gainChecks.get(param) !== seq || !this.isPlaying || ctx !== this.ctx || ctx?.state !== 'running') return;
      const got = param.value;
      if (Math.abs(got - target) <= Math.max(0.01, Math.abs(target) * 0.02)) return;
      reportAppError('volume_sem_efeito', `Um volume foi mudado para ${target.toFixed(3)} e o som ficou em ${got.toFixed(3)}.`, { pedido: target, ficou: got, rampaS: time }, `${target.toFixed(2)}`);
    }, Math.round(time * 1000) + 600);
  }

  updateTrackParams(trackId: string, track: Track, allTracks?: Track[]) {
    const all = allTracks ?? [track];
    const lrActive = useStore.getState().lrMasterActive;
    if (track.parentId) {
      const store = useStore.getState();
      const trackGain = channelGainFor(track, all, track.volume);
      const targetPan = effectivePan(track.id, track.pan, lrActive);
      let settled = false;
      store.clips.forEach((c) => {
        if (c.trackId === trackId) {
          const g = this.clipGains.get(c.id);
          if (g) {
            const songClips = store.clips.filter((sc) => sc.songId === c.songId);
            const base = trackGain * clipGainFor(c, songClips);
            const active = this.activeClips.get(c.id);
            // O fader da faixa filha mora no mesmo ganho em que o fade do clipe está agendado:
            // a rampa simples apagava o fade (mexer em qualquer mudo/solo cortava o fade-out seco).
            if (active && this.ctx && ((c.fadeIn ?? 0) > 0 || (c.fadeOut ?? 0) > 0)) {
              if (!settled) { this.settleArmed(); settled = true; }
              scheduleClipFade(g, this.ctx, base, { ...c, startTime: active.clipStartTime }, active.durationSeconds, this.playbackStartTime, this.playbackAlpha || 1, 0.012);
            } else {
              this.rampParam(g.gain, base);
            }
          }
          const p = this.clipPanners.get(c.id);
          if (p) this.rampParam(p.pan, targetPan);
        }
      });
      this.reapplyArmedFades();
      return;
    }
    const channel = this.channels.get(trackId);
    if (!channel) return;
    const chGain = channelGainFor(track, all, track.volume);
    this.rampParam(channel.gain.gain, chGain);
    this.rampParam(channel.panner.pan, effectivePan(track.id, track.pan, lrActive));
    // Os clipes de uma faixa raiz (Guia, Click, Maestro) passam pelo ganho do canal acima, que já
    // aplica o fader e o mudo. Antes o fader também ia para o ganho de cada clipe: mexido durante
    // a música, o volume valia duas vezes (o fader em -6 dB soava -12 dB até a próxima música) e
    // o fade do clipe era cortado. Ao tocar, o clipe nasce só com o próprio ganho (clipGainFor).
  }

  // Ganho/mute/solo de UM clipe mudou (modo DAW): reaplica só o clipGain dele, sem
  // refazer o fade (o fade só é agendado ao iniciar a reprodução do clipe).
  updateClipParams(clipId: string) {
    const store = useStore.getState();
    const clip = store.clips.find((c) => c.id === clipId);
    if (!clip) return;
    this.invalidatePrepared(clip.songId);
    const g = this.clipGains.get(clipId);
    if (!g) return;
    const track = store.tracks.find((t) => t.id === clip.trackId);
    const trackGain = track?.parentId ? channelGainFor(track, store.tracks, track.volume) : 1;
    const songClips = store.clips.filter((c) => c.songId === clip.songId);
    const baseGain = trackGain * clipGainFor(clip, songClips);

    // Reagenda automação do fade em tempo real caso a reprodução esteja ativa
    if (this.ctx) {
      const active = this.activeClips.get(clipId);
      if (active) {
        const at = this.ctx.currentTime;
        const alpha = this.playbackAlpha || 1;
        const posAt = (at - this.playbackStartTime) / alpha;
        const localOffset = Math.max(0, posAt - active.clipStartTime);
        const whenWall = active.scheduledStartWall || (at - localOffset * alpha);
        scheduleClipFade(g, this.ctx, baseGain, clip, clipPlayLength(clip), this.playbackStartTime, alpha);
        this.reapplyArmedFades();
        return;
      }
    }
    this.rampParam(g.gain, baseGain);
  }

  setMasterVolume(volume: number) {
    if (this.masterGain) this.rampParam(this.masterGain.gain, faderToGain(volume));
    if (useStore.getState().masterOutputOff) this.channels.forEach((ch, id) => this.updateChannelLevel(id, ch, 0.012));
  }

  getMasterMeterLevel(): number {
    if (!this.masterAnalyser) return 0;
    const data = this.meterScratch;
    this.masterAnalyser.getFloatTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const abs = Math.abs(data[i]);
      if (abs > peak) peak = abs;
    }
    const now = performance.now();
    const prev = this.meterSmoothed.get('master') ?? 0;
    const elapsed = Math.min(100, now - (this.meterLastUpdate.get('master') ?? now)) / 1000;
    this.meterLastUpdate.set('master', now);
    const released = prev * Math.pow(10, (-24 * elapsed) / 20);
    const smoothed = Math.max(peak, released);
    this.meterSmoothed.set('master', smoothed);
    return smoothed;
  }

  // LR mágico: L (guia/click/maestro) e R (banda) são sinais independentes. Um limiter ligado nos
  // dois lados baixaria a guia quando a banda pesa: aí cada lado ganha o seu limiter.
  private limiterSplit = false;
  private masterLimiterR: DynamicsCompressorNode | null = null;
  // lado L do caminho separado (o masterLimiter fica sempre estéreo, no caminho normal)
  private masterLimiterL1: DynamicsCompressorNode | null = null;
  private limiterNodes: AudioNode[] = [];
  // Portas de ganho dos dois caminhos [normal, separado]: os dois ficam montados e trocar o LR
  // mágico só cruza os ganhos. Desligar e religar o limiter com a música tocando cortava o master
  // por um instante (estalo) e mexia no grafo de áudio na hora do show.
  private limiterGates: PathSwitch | null = null;

  // Religa a entrada do caminho que vai abrir, cruza os ganhos e, depois da rampa, desliga a
  // entrada do que fechou: montado mas sem entrada, ele não processa zeros na thread de áudio.
  private switchPath(sw: PathSwitch, split: boolean) {
    const active = split ? 1 : 0;
    if (sw.timer) { clearTimeout(sw.timer); sw.timer = null; }
    this.linkPath(sw, active, true);
    this.rampParam(sw.gates[0].gain, split ? 0 : 1, 0.015);
    this.rampParam(sw.gates[1].gain, split ? 1 : 0, 0.015);
    // rampa de 15 ms: 50 ms dá folga para o relógio da tela atrasar sem cortar a rampa no meio
    sw.timer = setTimeout(() => { sw.timer = null; this.linkPath(sw, 1 - active, false); }, PATH_PARK_MS);
  }

  private linkPath(sw: PathSwitch, i: number, on: boolean) {
    if (sw.linked[i] === on) return;
    const [src, dst] = sw.links[i];
    try {
      if (on) src.connect(dst);
      else src.disconnect(dst);
      sw.linked[i] = on;
    } catch { /* contexto já fechado */ }
  }

  // Medidor de loudness do master
  private loudL: AnalyserNode | null = null;
  private loudR: AnalyserNode | null = null;
  private loudness = new LoudnessWindow();
  private loudScratch: Float32Array<ArrayBuffer> | null = null;
  private loudLastAt = -Infinity;

  // Filtro K na saída do master (o que vai para as saídas 1-2), um medidor por lado
  private connectLoudness(ctx: AudioContext) {
    if (!this.masterSplitter) return;
    const fftSize = 4096;
    const make = (ch: number) => {
      const [first, last] = kWeightingNodes(ctx);
      const an = ctx.createAnalyser();
      an.fftSize = fftSize;
      this.masterSplitter!.connect(first, ch);
      last.connect(an);
      return an;
    };
    this.loudL = make(0);
    this.loudR = make(1);
    this.loudScratch = new Float32Array(fftSize);
    this.loudness.clear();
    this.loudLastAt = -Infinity;
  }

  /**
   * Loudness do master em LUFS: momentâneo (400 ms) e curto (3 s). Quem mostra chama de tempos
   * em tempos (a cada ~50 ms); parado e em silêncio dá -Infinity.
   */
  getMasterLoudness(): { momentary: number; shortTerm: number } {
    const now = this.ctx?.currentTime ?? 0;
    if (!this.loudL || !this.loudR || !this.loudScratch) return { momentary: -Infinity, shortTerm: -Infinity };
    // Master calado de verdade: o divisor ainda recebe os canais que vão para ele, mas nada sai na
    // placa. O M e o S ficam em silêncio como os medidores, e ao religar a conta começa do zero.
    if (this.masterRouteKey === 'off') {
      this.loudness.clear();
      this.loudLastAt = -Infinity;
      return { momentary: -Infinity, shortTerm: -Infinity };
    }
    // relógio de um contexto anterior (mais adiantado): mede já, sem esperar o novo alcançar
    if (now < this.loudLastAt) this.loudLastAt = -Infinity;
    if (now - this.loudLastAt >= 0.04) {
      this.loudLastAt = now;
      let sum = 0;
      for (const an of [this.loudL, this.loudR]) {
        an.getFloatTimeDomainData(this.loudScratch);
        let ms = 0;
        const d = this.loudScratch;
        for (let i = 0; i < d.length; i++) ms += d[i] * d[i];
        sum += ms / d.length;
      }
      this.loudness.push(now, sum);
    }
    return this.loudness.read(now);
  }

  private applyLimiterMode() {
    const ctx = this.ctx;
    if (!ctx || !this.masterGain || !this.masterLimiter || !this.masterLimitOut) return;
    const split = !!useStore.getState().magicRoutingActive;
    if (!this.limiterGates) {
      // monta uma vez por contexto: normal (um limiter estéreo) e separado (um por lado)
      const L = this.masterLimiter;
      const normal = ctx.createGain();
      const separate = ctx.createGain();
      normal.gain.value = split ? 0 : 1;
      separate.gain.value = split ? 1 : 0;
      L.channelCount = 2;
      L.channelCountMode = 'clamped-max';
      this.masterGain.connect(normal);
      normal.connect(L);
      L.connect(this.masterLimitOut);
      const splitter = ctx.createChannelSplitter(2);
      const merger = ctx.createChannelMerger(2);
      const L1 = createSafetyLimiter(ctx);
      const R = createSafetyLimiter(ctx);
      for (const lim of [L1, R]) { lim.channelCount = 1; lim.channelCountMode = 'explicit'; }
      this.masterGain.connect(separate);
      separate.connect(splitter);
      splitter.connect(L1, 0);
      splitter.connect(R, 1);
      L1.connect(merger, 0, 0);
      R.connect(merger, 0, 1);
      merger.connect(this.masterLimitOut);
      this.masterLimiterL1 = L1;
      this.masterLimiterR = R;
      this.limiterNodes = [splitter, merger];
      // entrada de cada caminho: porta -> limiter estéreo / porta -> divisor dos lados
      const sw: PathSwitch = { gates: [normal, separate], links: [[normal, L], [separate, splitter]], linked: [true, true], timer: null };
      this.linkPath(sw, split ? 0 : 1, false); // o inativo já começa sem entrada (ganho 0)
      this.limiterGates = sw;
      this.limiterSplit = split;
      return;
    }
    if (split === this.limiterSplit) return;
    // Sem pico os dois caminhos dão o mesmo sinal: a troca cruzada em 15 ms não se ouve.
    this.switchPath(this.limiterGates, split);
    this.limiterSplit = split;
  }

  // Anti-clip do master: o mesmo limitador de pico dos canais (-0,1 dBFS), depois do limiter de
  // segurança e antes do medidor e das saídas. No LR mágico cada lado tem o seu, como o limiter
  // de segurança: um pico da banda não abaixa a guia/click.
  private masterLimitOut: GainNode | null = null;
  private masterAntiClip: AntiClipInsert[] = [];
  private masterAntiClipNodes: AudioNode[] = [];
  private masterAntiClipSplit: boolean | null = null;
  // portas [normal, separado] do anti-clip do master (ver applyMasterAntiClip)
  private masterAntiClipGates: PathSwitch | null = null;

  private applyMasterAntiClip() {
    const ctx = this.ctx;
    const from = this.masterLimitOut;
    const to = this.masterAnalyser;
    if (!ctx || !from || !to) return;
    const st = useStore.getState();
    const on = !!st.masterAntiClip;
    const split = !!st.magicRoutingActive;
    if (this.masterAntiClipGates) {
      this.masterAntiClip.forEach((a) => a.set(on));
      if (split === this.masterAntiClipSplit) return;
      // Os dois caminhos já estão montados (e com o limitador ligado, se o anti-clip estiver):
      // trocar o LR mágico só cruza os ganhos. Antes cada troca desmontava o anti-clip e criava
      // reprodutores novos na thread de áudio, com o master cortado no meio: engasgo e estalo.
      this.switchPath(this.masterAntiClipGates, split);
      this.masterAntiClipSplit = split;
      return;
    }
    // monta uma vez por contexto: normal (estéreo) e separado (um limitador por lado)
    const normal = ctx.createGain();
    const separate = ctx.createGain();
    normal.gain.value = split ? 0 : 1;
    separate.gain.value = split ? 1 : 0;
    from.connect(normal);
    from.connect(separate);
    this.masterAntiClip = [new AntiClipInsert(ctx, normal, to)];
    this.masterAntiClipNodes = [normal, separate];
    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);
    separate.connect(splitter);
    for (let c = 0; c < 2; c++) {
      const side = ctx.createGain();
      const out = ctx.createGain();
      for (const n of [side, out]) { n.channelCount = 1; n.channelCountMode = 'explicit'; }
      splitter.connect(side, c);
      out.connect(merger, 0, c);
      this.masterAntiClip.push(new AntiClipInsert(ctx, side, out));
      this.masterAntiClipNodes.push(side, out);
    }
    merger.connect(to);
    this.masterAntiClipNodes.push(splitter, merger);
    // entrada de cada caminho: saída do limiter -> porta (a porta é a entrada do anti-clip)
    const sw: PathSwitch = { gates: [normal, separate], links: [[from, normal], [from, separate]], linked: [true, true], timer: null };
    this.linkPath(sw, split ? 0 : 1, false);
    this.masterAntiClipGates = sw;
    this.masterAntiClipSplit = split;
    this.masterAntiClip.forEach((a) => a.set(on, true));
  }

  /** Pico do master antes do limiter (linear), nos últimos ~43 ms. */
  getMasterPrePeak(): number {
    if (!this.masterPreAnalyser) return 0;
    const data = this.meterScratch;
    this.masterPreAnalyser.getFloatTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const abs = Math.abs(data[i]);
      if (abs > peak) peak = abs;
    }
    return peak;
  }

  // Quanto o limiter de segurança do master está segurando agora, em dB (0 = sem atuação, negativo = reduzindo).
  getMasterLimiterReduction(): number {
    if (this.limiterSplit && this.masterLimiterL1 && this.masterLimiterR) return Math.min(this.masterLimiterL1.reduction, this.masterLimiterR.reduction);
    return this.masterLimiter?.reduction ?? 0;
  }

  applyLRMaster(active: boolean) {
    const store = useStore.getState();
    store.tracks.forEach((t) => {
      if (t.parentId) return;
      const ch = this.channels.get(t.id);
      if (ch) this.rampParam(ch.panner.pan, effectivePan(t.id, t.pan, active));
    });
    store.clips.forEach((c) => {
      const p = this.clipPanners.get(c.id);
      if (!p) return;
      const track = store.tracks.find((t) => t.id === c.trackId);
      if (!track) return;
      this.rampParam(p.pan, effectivePan(track.id, track.pan, active));
    });
  }

  getMeterLevel(trackId: string): number {
    const channel = this.channels.get(trackId);
    if (!channel) return 0;
    return this.smoothMeter(trackId, this.peakOf(channel.analyser));
  }

  /** Pico agora (linear) de um analisador. */
  private peakOf(analyser: AnalyserNode): number {
    const data = this.meterScratch;
    analyser.getFloatTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const abs = Math.abs(data[i]);
      if (abs > peak) peak = abs;
    }
    return peak;
  }

  /** Pico e média (RMS) de um analisador numa leitura só. */
  private peakAndRms(analyser: AnalyserNode): [number, number] {
    const data = this.meterScratch;
    analyser.getFloatTimeDomainData(data);
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      const abs = v < 0 ? -v : v;
      if (abs > peak) peak = abs;
      sum += v * v;
    }
    return [peak, Math.sqrt(sum / data.length)];
  }

  /** Média do sinal agora (RMS, linear) de um analisador: o que um VU de verdade mede. */
  private rmsOf(analyser: AnalyserNode): number {
    const data = this.meterScratch;
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    return Math.sqrt(sum / data.length);
  }

  /** Queda de 24 dB/s, como os medidores de mesa: sobe na hora, desce devagar. */
  private smoothMeter(key: string, peak: number): number {
    const now = performance.now();
    const prev = this.meterSmoothed.get(key) ?? 0;
    const elapsed = Math.min(100, now - (this.meterLastUpdate.get(key) ?? now)) / 1000;
    this.meterLastUpdate.set(key, now);
    const released = prev * Math.pow(10, (-24 * elapsed) / 20);
    const smoothed = Math.max(peak, released);
    this.meterSmoothed.set(key, smoothed);
    return smoothed;
  }

  /** Medidor estéreo do canal: níveis do lado esquerdo e do direito. */
  getMeterLevelsLR(trackId: string): [number, number] | null {
    const channel = this.channels.get(trackId);
    if (!channel) return null;
    return [this.smoothMeter(`${trackId}:L`, this.peakOf(channel.meterL)), this.smoothMeter(`${trackId}:R`, this.peakOf(channel.meterR))];
  }

  /** Medidor estéreo do master (saída 1-2). */
  getMasterMeterLevelsLR(): [number, number] | null {
    if (!this.masterMeterL || !this.masterMeterR) return null;
    return [this.smoothMeter('master:L', this.peakOf(this.masterMeterL)), this.smoothMeter('master:R', this.peakOf(this.masterMeterR))];
  }

  /** Média (RMS) do master, L e R, para os VUs de ponteiro (a balística fica no VU). */
  getMasterRmsLR(): [number, number] | null {
    if (!this.masterMeterL || !this.masterMeterR) return null;
    return [this.rmsOf(this.masterMeterL), this.rmsOf(this.masterMeterR)];
  }

  private startMetering() {
    this.stopMetering();
    const METER_INTERVAL_MS = 33; // ~30 fps para medidores VU
    const STORE_INTERVAL_MS = 100; // 10 Hz para estado textual e teleprompter sem sobrecarregar a CPU
    let lastMeterTick = 0;
    let lastStoreTick = 0;
    const levels = new Map<string, number>();
    const update = (now: number) => {
      if (!this.isPlaying) return;
      if (now - lastMeterTick >= METER_INTERVAL_MS) {
        lastMeterTick = now;
        const store = useStore.getState();
        for (const t of store.tracks) {
          // medidor estéreo: cada lado separado (ID:L e ID:R)
          const lr = this.getMeterLevelsLR(t.id);
          if (lr) { levels.set(`${t.id}:L`, lr[0]); levels.set(`${t.id}:R`, lr[1]); }
          // O nível do canal é o do lado mais alto. O analisador do canal soma L e R pela metade:
          // com pan total (LR mágico, LR master) ele mostrava 6 dB a menos e o LED de clip só
          // acendia em +6 dBFS. Só na saída mono direta a soma é o que sai de verdade.
          const level = lr && !isTimecodeTrackId(t.id) && !this.routedTo.get(t.id)?.startsWith('out-')
            ? Math.max(lr[0], lr[1])
            : this.getMeterLevel(t.id);
          levels.set(t.id, level);
          if (level >= 1 && !t.clipIndicator) store.updateMeter(t.id, level);
        }
        // Master desligado (calado de verdade): nada sai dele, então os medidores, os VUs e o
        // mostrador ficam apagados. O barramento ainda recebe os canais que vão para o Master, mas
        // esse som não vai para a placa, e mostrar o nível enganava quem olha o mixer.
        const masterDark = this.masterRouteKey === 'off';
        // Master: cada lado lido uma vez só, pico e média juntos (antes cada um era lido duas vezes
        // e mais uma pela soma L+R, que também mostrava menos com o LR mágico).
        const pkL = this.masterMeterL ? this.peakAndRms(this.masterMeterL) : null;
        const pkR = this.masterMeterR ? this.peakAndRms(this.masterMeterR) : null;
        if (masterDark) {
          for (const k of ['master', 'master:L', 'master:R', 'master-rms:L', 'master-rms:R']) levels.set(k, 0);
          this.meterSmoothed.set('master', 0);
          this.meterSmoothed.set('master:L', 0);
          this.meterSmoothed.set('master:R', 0);
        } else if (pkL && pkR) {
          levels.set('master', this.smoothMeter('master', Math.max(pkL[0], pkR[0])));
          levels.set('master:L', this.smoothMeter('master:L', pkL[0]));
          levels.set('master:R', this.smoothMeter('master:R', pkR[0]));
          // VUs de ponteiro: a média do sinal, não o pico
          const masterRms = [pkL[1], pkR[1]];
          levels.set('master-rms:L', masterRms[0]); levels.set('master-rms:R', masterRms[1]);
        } else {
          levels.set('master', this.getMasterMeterLevel());
        }
        // com o anti-clip do master ligado a saída não passa do teto: o indicador de clip fica apagado
        const masterPre = store.masterAntiClip || masterDark ? 0 : this.getMasterPrePeak();
        if (masterPre >= 1 && store.masterClipPeak < masterPre) store.updateMasterMeter(masterPre);
        // Redução do limiter de segurança (dB, 0 ou negativo) — mesmo canal do meterBus, lido como valor cru (não é amplitude linear).
        levels.set('master-gr', masterDark ? 0 : this.getMasterLimiterReduction());
        publishMeters(levels);
      }

      if (now - lastStoreTick >= STORE_INTERVAL_MS) {
        const currentTime = this.getCurrentTime();
        if (this.seekLock.active && Math.abs(currentTime - this.seekLock.targetTime) < 0.15) this.seekLock.active = false;
        if (!this.seekLock.active) {
          lastStoreTick = now;
          const store = useStore.getState();
          const song = store.songs.find((s) => s.id === this.currentSongId);
          const progress = song ? Math.min(1, currentTime / song.duration) : 0;
          const countdown = song && store.transport.nextSongId ? Math.max(0, song.duration - currentTime) : store.transport.nextSongCountdown;
          store.setPlaybackTick(currentTime, progress, countdown);
        }
      }

      this.meterInterval = requestAnimationFrame(update);
    };
    this.meterInterval = requestAnimationFrame(update);
  }

  private stopMetering() {
    if (this.meterInterval) {
      cancelAnimationFrame(this.meterInterval);
      this.meterInterval = null;
    }
  }

  async enumerateDevices(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audiooutput');
  }

  private appliedParams = new Map<string, string>();

  // Aplicação ao vivo: muda BPM/afinador sem reiniciar nem engasgar o áudio.
  applySongPlaybackParams(songId: string) {
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    if (!song) return;
    // o botão e o estado podem pedir a mesma troca: só uma vai para o áudio
    const key = playbackKey(song);
    if (this.appliedParams.get(songId) === key) return;
    this.appliedParams.set(songId, key);
    for (const n of this.songNodes(songId)) this.nodeRenderKey.delete(n.node);
    if (this.currentSongId === songId) this.partialActive = false;
    this.scheduleRender(songId);

    const base = sliceParams(song, null);
    const baseTempo = tempoFromBpm(base.bpmAdjust);
    const baseCents = base.tuner * 100;

    // Atualiza o preparo em cache em vez de invalidá-lo, para que
    // Stop → Play imediato continue com os valores novos sem recriar nada.
    let prep = this.prepared.get(songId);
    // Só renova a assinatura de um preparo com os mesmos clipes: renovar sempre fazia um preparo
    // de clipes velhos (fala trocada, clipe movido) valer de novo no próximo Play.
    const restamped = prep ? this.bundleSignature(songId, prep) : null;
    if (prep && !canRestampSignature(prep.signature, restamped)) {
      this.invalidatePrepared(songId);
      prep = undefined;
    }
    if (prep) {
      const tracks = store.tracks;
      prep.signature = restamped ?? prep.signature;
      for (const p of prep.pending) {
        const t = tracks.find((tr) => tr.id === p.trackId);
        const melodic = t ? isMelodicTrack(t, tracks) : true;
        try { p.node.port.postMessage({ tempo: baseTempo, pitch: melodic ? pitchFromCents(baseCents) : 1, process: processFor(base) }); } catch { /* ignore */ }
      }
    }

    if (!this.isPlaying || this.currentSongId !== songId || !this.ctx) return;
    this.retimeLive(song);
  }

  // Todas as faixas trocam juntas num instante exato, a partir da mesma posição da música.
  private retimeLive(song: Song) {
    if (!this.ctx) return;
    const store = useStore.getState();
    const songId = song.id;
    this.settleArmed();
    const at = this.ctx.currentTime + RETIME_LEAD;
    if (this.jumpComesFirst(song, at)) {
      this.retimeAfterJump = songId;
      return;
    }
    this.disarmLoop(false);
    const posAt = (at - this.playbackStartTime) / (this.playbackAlpha || 1);
    const params = paramsAt(song, posAt);
    const newAlpha = bpmAdjustToAlpha(params.bpmAdjust);
    const newTempo = tempoFromBpm(params.bpmAdjust);
    const newCents = params.tuner * 100;
    this.playbackAlpha = newAlpha;
    this.playbackCents = newCents;
    this.playbackOffset = posAt;
    this.playbackStartTime = at - posAt * newAlpha;
    this.timecode?.retime(1 / newAlpha, at);
    this.refreshClipFades(at, this.playbackStartTime, newAlpha);

    const tracks = store.tracks;
    const process = params.bpmAdjust !== 0 || params.tuner !== 0;

    // O click vai por último: copiar o áudio remontado dele não pode atrasar a ordem das outras faixas.
    const clickLast = (trackId: string) => Number(isClickTrack(tracks.find((t) => t.id === trackId)));
    const inOrder = Array.from(this.activeClips.entries()).sort((x, y) => clickLast(x[1].trackId) - clickLast(y[1].trackId));
    inOrder.forEach(([clipId, active]) => {
      const clip = store.clips.find((c) => c.id === clipId);
      const track = clip ? tracks.find((t) => t.id === clip.trackId) : undefined;
      const melodic = track ? isMelodicTrack(track, tracks) : true;
      const pitch = melodic ? pitchFromCents(newCents) : 1;
      const local = posAt - active.clipStartTime;
      try {
        // click: o áudio remontado deste andamento vai antes da troca, e a voz nova já nasce nele
        if (process && clip && isClickTrack(track)) this.handClickRemount(active.node, clip, newTempo);
        if (local >= 0) {
          const offsetSamples = Math.min(active.bufferLength, Math.floor(local * active.sampleRate));
          active.node.port.postMessage({ type: 'retime', tempo: newTempo, pitch, process, offsetSamples, at, crossfadeFrames: 384 });
        } else {
          active.node.port.postMessage({ tempo: newTempo, pitch, process });
          const newStart = at + -local * newAlpha;
          active.node.port.postMessage({ type: 'seek', offsetSamples: 0, startTime: newStart, fadeInFrames: 1 });
          active.scheduledStartWall = newStart;
        }
      } catch { /* ignore */ }
    });

    this.retimeAt = at;
    if (this.retimeTimer) window.clearTimeout(this.retimeTimer);
    this.retimeTimer = window.setTimeout(() => {
      this.retimeTimer = null;
      this.retimeAt = null;
      if (!this.isPlaying || this.currentSongId !== songId) return;
      this.rearmLoop();
    }, RETIME_LEAD * 1000 + 30);
    this.scheduleSongEnd(song.duration);
    // o salto já sai marcado aqui: esperar o timer deixava o fim do loop passar sem salto nenhum
    this.armJumpBehindRetime(song, at);
  }

  private retimeTimer: number | null = null;
  /** Hora da troca de BPM/tom que já está marcada nos reprodutores. */
  private retimeAt: number | null = null;
  /** Música cuja troca de BPM/tom espera o salto do loop que está para acontecer. */
  private retimeAfterJump: string | null = null;

  private songNodes(songId: string): SongNode[] {
    if (this.isPlaying && this.currentSongId === songId) {
      return Array.from(this.activeClips.entries()).map(([clipId, a]) => ({ clipId, node: a.node, trackId: a.trackId }));
    }
    return this.prepared.get(songId)?.pending.map((p) => ({ clipId: p.clipId, node: p.node, trackId: p.trackId })) ?? [];
  }

  private setRendering(songId: string, on: boolean, progress = { done: 0, total: 0 }) {
    if (on) this.renderingSongs.set(songId, progress);
    else this.renderingSongs.delete(songId);
    const watchdog = this.renderWatchdogs.get(songId);
    if (watchdog) { window.clearTimeout(watchdog); this.renderWatchdogs.delete(songId); }
    if (on) {
      // Se uma faixa travar, a música segue com o processamento ao vivo e o aviso some; o que já ficou pronto continua guardado.
      this.renderWatchdogs.set(songId, window.setTimeout(() => this.cancelRender(songId), RENDER_TIMEOUT_MS));
    }
    let done = 0;
    let total = 0;
    this.renderingSongs.forEach((p) => { done += p.done; total += p.total; });
    const store = useStore.getState();
    const prev = store.preparingParams;
    const next = this.renderingSongs.size > 0 ? { done, total } : null;
    if (prev?.done !== next?.done || prev?.total !== next?.total || !prev !== !next) store.setPreparingParams(next);
  }

  private cancelRender(songId: string) {
    const timer = this.renderTimers.get(songId);
    if (timer) { window.clearTimeout(timer); this.renderTimers.delete(songId); }
    this.renderRuns.set(songId, (this.renderRuns.get(songId) ?? 0) + 1);
    this.setRendering(songId, false);
  }

  cancelAllRenders() {
    new Set([...this.renderingSongs.keys(), ...this.renderTimers.keys()]).forEach((id) => this.cancelRender(id));
  }

  private renderWatchdogs = new Map<string, number>();

  // Prepara em segundo plano o áudio com BPM/tom alterados; enquanto isso a música toca com o processamento ao vivo.
  private scheduleRender(songId: string, delay = RENDER_DELAY_MS) {
    const prev = this.renderTimers.get(songId);
    if (prev) window.clearTimeout(prev);
    this.renderRuns.set(songId, (this.renderRuns.get(songId) ?? 0) + 1);
    this.renderTimers.set(songId, window.setTimeout(() => {
      this.renderTimers.delete(songId);
      this.renderSong(songId).catch(() => this.setRendering(songId, false));
    }, delay));
  }

  private async renderSong(songId: string) {
    const token = this.renderRuns.get(songId) ?? 0;
    // O click vai primeiro e por conta própria: o andamento dele não depende do resto das faixas.
    await this.ensureClickRemounts(songId);
    if (this.renderRuns.get(songId) !== token) return;
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    // com BPM/tom diferentes por fatia, o áudio é processado ao vivo
    if (!song || !songNeedsProcessing(song) || hasSliceParams(song) || !this.ctx) {
      this.setRendering(songId, false);
      return;
    }
    // Música tocando direto do disco não tem o áudio aberto na memória, e o ajuste precisa dele:
    // abre aqui, depois que a leitura das faixas no ar terminou, para não disputar o disco com elas.
    const closed = this.songNodes(songId).some((n) => { const c = store.clips.find((x) => x.id === n.clipId); return !!c && !getClipPlayAudio(c); });
    if (closed) {
      const onAir = this.onAirDiskDone;
      if (onAir?.songId === songId) await onAir.done;
      if (this.renderRuns.get(songId) !== token) return;
      await ensureSongLoaded(songId).catch(() => { /* avisado pelo carregamento */ });
      if (this.renderRuns.get(songId) !== token || !this.ctx) return;
    }
    const tempo = tempoFromBpm(song.bpmAdjust ?? 0);
    const cents = song.tuner * 100;
    const tracks = store.tracks;

    const rate = this.ctx.sampleRate;
    const targets = this.songNodes(songId).flatMap((n) => {
      const track = tracks.find((t) => t.id === n.trackId);
      const clip = store.clips.find((c) => c.id === n.clipId);
      const buffer = clip ? getClipPlayAudio(clip) : null;
      const source = clip ? getClipSource(clip.id) : null;
      if (!clip || !track || !buffer) return [];
      const pitch = isMelodicTrack(track, tracks) ? pitchFromCents(cents) : 1;
      const key = `${tempo}|${pitch}`;
      const diskName = source && buffer.sampleRate === rate ? renderedName(clip.songId, clip.id, source, rate, buffer.length, tempo, pitch) : null;
      return this.nodeRenderKey.get(n.node) === key ? [] : [{ ...n, clip, buffer, pitch, key, diskName }];
    });
    if (targets.length === 0) {
      this.setRendering(songId, false);
      return;
    }

    const dir = await readyDir();
    if (this.renderRuns.get(songId) !== token) return;
    targets.forEach((t) => { if (t.diskName) markUsed(t.diskName); });
    const saved = await Promise.all(targets.map((t) => (dir && t.diskName ? entryExists(dir, t.diskName) : false)));
    if (this.renderRuns.get(songId) !== token) return;
    const toMake = saved.filter((s) => !s).length;
    // O aviso só aparece quando há faixa para ajustar de verdade; ler o que já está guardado leva segundos.
    let made = 0;
    if (toMake > 0) this.setRendering(songId, true, { done: 0, total: toMake });

    // Poucas faixas por vez e resultado guardado em 16 bits: processar todas juntas estourava a memória.
    const results: Array<{ left: Int16Array; right: Int16Array } | null> = new Array(targets.length).fill(null);
    let cursor = 0;
    const runNext = async (): Promise<void> => {
      while (cursor < targets.length) {
        if (this.renderRuns.get(songId) !== token) return;
        // Enquanto o usuário está arrastando, rolando ou dando zoom, este trabalho cede a vez
        // em vez de competir pela thread principal e travar a interação.
        while (isUserInteracting()) {
          if (this.renderRuns.get(songId) !== token) return;
          await new Promise((r) => setTimeout(r, 30));
        }
        const i = cursor++;
        const t = targets[i];
        if (dir && t.diskName && saved[i]) {
          const entry = await readEntry(dir, t.diskName);
          if (entry && entry.sampleRate === rate) {
            results[i] = { left: entry.channels[0], right: entry.channels[1] ?? entry.channels[0] };
            continue;
          }
        }
        const r = await stretchClipAudio(t.buffer, tempo, t.pitch).catch(() => null);
        if (!r) continue;
        results[i] = r;
        if (dir && t.diskName) {
          await writeEntry(dir, t.diskName, rate, r.left === r.right ? [r.left] : [r.left, r.right], r.left.length, r.left.length)
            .catch((err) => console.warn('[audioEngine] não consegui guardar a faixa ajustada', err));
        }
        if (this.renderRuns.get(songId) !== token) return;
        made++;
        if (toMake > 0) this.setRendering(songId, true, { done: Math.min(made, toMake), total: toMake });
      }
    };
    const liveConcurrency = this.isPlaying ? 1 : Math.min(RENDER_CONCURRENCY, targets.length);
    await Promise.all(Array.from({ length: Math.max(1, liveConcurrency) }, runNext));
    if (this.renderRuns.get(songId) !== token) return;

    // Só entrega se todas as faixas ficaram prontas: misturar faixas processadas e ao vivo desalinha os instrumentos.
    const alive = new Set(this.songNodes(songId).map((n) => n.node));
    if (results.some((r) => !r) || targets.some((t) => !alive.has(t.node))) {
      this.setRendering(songId, false);
      return;
    }
    // Quanto cada faixa saiu adiantada: medido nela mesma, depois de pronta ou lida do disco.
    const leads: number[] = [];
    for (let i = 0; i < targets.length; i++) {
      while (isUserInteracting()) {
        if (this.renderRuns.get(songId) !== token) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      leads.push(await this.stretchLeadFrames(targets[i].clip, targets[i].buffer, results[i]!, tempo, targets[i].pitch));
      if (this.renderRuns.get(songId) !== token) return;
    }

    targets.forEach((t, i) => {
      const r = results[i]!;
      try {
        // Canais lidos do disco dividem o mesmo bloco de memória: ele só pode ser transferido uma vez.
        const transfer = r.left.buffer === r.right.buffer ? [r.left.buffer] : [r.left.buffer, r.right.buffer];
        t.node.port.postMessage({ type: 'rendered', left: r.left, right: r.right, tempo, pitch: t.pitch, leadFrames: leads[i] }, transfer);
        this.nodeRenderKey.set(t.node, t.key);
      } catch { /* nó já descartado */ }
    });
    this.setRendering(songId, false);
    if (this.isPlaying && this.currentSongId === songId) this.swapToRendered(songId);
  }

  // ---------- Banda na grade com o BPM alterado ----------
  // O SoundTouch entrega a faixa adiantada, e quanto depende do material. O arquivo guardado continua
  // como saiu do processador; o adiantamento é medido em cada faixa e o reprodutor desconta na leitura.
  private stretchLeads = new Map<string, number>();
  private leadWorker: Worker | null = null;
  private leadJobs = new Map<string, (ms: number | null) => void>();
  private leadJobId = 0;
  private leadIdleTimer: number | null = null;

  private stretchLeadKey(clip: AudioClip, tempo: number, pitch: number): string {
    return `${clip.id}|${clip.trimStart ?? 0}|${clip.trimEnd ?? 0}|${tempo.toFixed(6)}|${pitch.toFixed(6)}`;
  }

  /** Começo já processado: vale a medida da faixa inteira, se existir; senão a conta nominal. */
  private headLeadFrames(clip: AudioClip, tempo: number, pitch: number, rate: number): number {
    if (Math.abs(tempo - 1) < 1e-4) return 0;
    return this.stretchLeads.get(this.stretchLeadKey(clip, tempo, pitch)) ?? Math.round((nominalStretchLeadMs(tempo, pitch) * rate) / 1000);
  }

  private async stretchLeadFrames(
    clip: AudioClip, source: { channels: Int16Array[]; sampleRate: number }, out: { left: Int16Array; right: Int16Array }, tempo: number, pitch: number,
  ): Promise<number> {
    // no BPM original o próprio processamento já devolve a faixa para a grade
    if (Math.abs(tempo - 1) < 1e-4) return 0;
    const key = this.stretchLeadKey(clip, tempo, pitch);
    const known = this.stretchLeads.get(key);
    if (known !== undefined) return known;
    const rate = source.sampleRate;
    const step = measureStep(rate);
    const input = await this.reduceInSteps(source.channels[0], source.channels[1] ?? source.channels[0], step);
    const output = await this.reduceInSteps(out.left, out.right, step);
    const ms = await this.askStretchLead(input, output, rate / step, tempo, pitch);
    const frames = Math.round(((ms ?? nominalStretchLeadMs(tempo, pitch)) * rate) / 1000);
    if (this.stretchLeads.size >= STRETCH_LEADS_MAX) this.stretchLeads.delete(this.stretchLeads.keys().next().value as string);
    this.stretchLeads.set(key, frames);
    return frames;
  }

  /** Cópia reduzida do áudio, em pedaços: a tela não para enquanto ela é feita. */
  private async reduceInSteps(left: Int16Array, right: Int16Array, step: number): Promise<Int16Array> {
    const out = new Int16Array(Math.floor(left.length / step));
    const piece = step * REDUCE_PIECE_FRAMES;
    for (let at = 0; at < out.length;) {
      at += reduceForMeasure(left, right, step, out, at, piece);
      if (at < out.length) await new Promise((r) => setTimeout(r, 0));
    }
    return out;
  }

  private askStretchLead(input: Int16Array, output: Int16Array, rate: number, tempo: number, pitch: number): Promise<number | null> {
    if (this.leadIdleTimer !== null) { window.clearTimeout(this.leadIdleTimer); this.leadIdleTimer = null; }
    if (!this.leadWorker) {
      const w = new Worker(new URL('@/workers/timeStretch.worker.ts', import.meta.url), { type: 'module' });
      const finish = (id: string, ms: number | null) => {
        this.leadJobs.get(id)?.(ms);
        this.leadJobs.delete(id);
        if (this.leadJobs.size > 0 || this.leadWorker !== w) return;
        this.leadIdleTimer = window.setTimeout(() => {
          this.leadIdleTimer = null;
          if (this.leadJobs.size > 0 || this.leadWorker !== w) return;
          w.terminate();
          this.leadWorker = null;
        }, LEAD_WORKER_IDLE_MS);
      };
      w.onmessage = (ev: MessageEvent<{ id: string; ok: boolean; leadMs?: number }>) => {
        finish(ev.data.id, ev.data.ok && typeof ev.data.leadMs === 'number' ? ev.data.leadMs : null);
      };
      w.onerror = () => {
        // sem a medida vale a conta nominal; o worker quebrado não fica guardado
        if (this.leadWorker === w) this.leadWorker = null;
        w.terminate();
        const open = Array.from(this.leadJobs.keys());
        open.forEach((id) => { this.leadJobs.get(id)?.(null); this.leadJobs.delete(id); });
      };
      this.leadWorker = w;
    }
    const worker = this.leadWorker;
    const id = `lead_${++this.leadJobId}`;
    return new Promise((resolve) => {
      this.leadJobs.set(id, resolve);
      worker.postMessage({ id, kind: 'lead', input, output, rate, tempo, pitch }, [input.buffer, output.buffer]);
    });
  }

  // Troca todas as faixas para o áudio já preparado no mesmo instante, com crossfade, sem mudar a posição.
  private swapToRendered(songId: string) {
    this.partialActive = false;
    const ctx = this.ctx;
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    if (!ctx || !song) return;
    this.settleArmed();
    this.disarmLoop(false);
    const SWAP_LEAD = 0.06;
    const at = ctx.currentTime + SWAP_LEAD;
    const alpha = this.playbackAlpha || 1;
    const posAt = (at - this.playbackStartTime) / alpha;
    const tempo = tempoFromBpm(song.bpmAdjust ?? 0);
    const tracks = store.tracks;
    this.activeClips.forEach((active) => {
      const local = posAt - active.clipStartTime;
      if (local < 0) return;
      const track = tracks.find((t) => t.id === active.trackId);
      const pitch = track && !isMelodicTrack(track, tracks) ? 1 : pitchFromCents(song.tuner * 100);
      const offsetSamples = Math.min(active.bufferLength, Math.floor(local * active.sampleRate));
      try {
        active.node.port.postMessage({ type: 'retime', tempo, pitch, process: true, offsetSamples, at, crossfadeFrames: 512 });
      } catch { /* ignore */ }
    });
    window.setTimeout(() => {
      if (this.isPlaying && this.currentSongId === songId) this.rearmLoop();
    }, SWAP_LEAD * 1000 + 30);
  }

  // ---------- Click sem SoundTouch ----------
  // Com BPM ou tom alterados, o click não passa pelo processador: o som de cada batida é copiado
  // inteiro para o lugar dela no andamento novo (clickRemount, num worker) e o reprodutor lê esse
  // áudio como já processado. Faixa que não é só click (voz gravada junto) segue o caminho normal.
  private clickStock = new Map<string, ClickRemount>();
  private clickJobs = new Map<string, Promise<void>>();

  private clickStockKey(clip: AudioClip, tempo: number): string {
    return `${clip.id}|${clip.trimStart ?? 0}|${clip.trimEnd ?? 0}|${tempo.toFixed(6)}`;
  }

  /** Andamentos em que o click desta música precisa estar pronto (um por fatia com BPM/tom). */
  private clickTempos(song: Song): number[] {
    const out = new Set<number>();
    const add = (p: { bpmAdjust: number; tuner: number }) => {
      if (p.bpmAdjust !== 0 || p.tuner !== 0) out.add(tempoFromBpm(p.bpmAdjust));
    };
    add(sliceParams(song, null));
    if (hasSliceParams(song)) medleySlices(song).forEach((slice) => add(sliceParams(song, slice)));
    return Array.from(out).slice(0, CLICK_TEMPOS_MAX);
  }

  /** Um pedido por música de cada vez; cada um olha o estado atual e pula o que já está pronto. */
  private ensureClickRemounts(songId: string): Promise<void> {
    const prev = this.clickJobs.get(songId) ?? Promise.resolve();
    const job: Promise<void> = prev
      .then(() => this.runClickRemounts(songId))
      .catch((err) => console.warn('[audioEngine] click segue pelo caminho normal', err))
      .finally(() => { if (this.clickJobs.get(songId) === job) this.clickJobs.delete(songId); });
    this.clickJobs.set(songId, job);
    return job;
  }

  private async runClickRemounts(songId: string): Promise<void> {
    const store = useStore.getState();
    const song = store.songs.find((s) => s.id === songId);
    if (!song || !songNeedsProcessing(song)) return;
    const tempos = this.clickTempos(song);
    // por clipe, não por reprodutor: o click fica pronto antes de existir reprodutor (BPM mudado parado)
    const clickClips = store.clips.filter((c) => c.songId === songId && isClickTrack(store.tracks.find((t) => t.id === c.trackId)));
    for (const clip of clickClips) {
      // lido uma vez só, mesmo com vários andamentos
      let source: { channels: Int16Array[]; sampleRate: number } | null = null;
      for (const tempo of tempos) {
        const key = this.clickStockKey(clip, tempo);
        if (this.clickStock.has(key)) continue;
        source = source ?? await this.clickSamples(clip);
        if (!source) break;
        const audioKey = `${clip.id}|${clip.trimStart ?? 0}|${clip.trimEnd ?? 0}`;
        const made = await remountClickAudio(audioKey, source.channels, source.sampleRate, tempo).catch(() => null);
        if (!made) break;
        // grid: o worker já pôs cada batida na grade, em memória compartilhada (nada a refazer aqui)
        if (!made.grid) placeRemountOnGrid(source.channels[0], source.channels[1] ?? source.channels[0], made, source.sampleRate, tempo);
        this.clickStock.delete(key);
        this.clickStock.set(key, shareClickRemount(made));
        this.trimClickStock(songId);
      }
      this.deliverClickRemount(songId, clip);
    }
  }

  /** Limite por memória: sai o mais antigo que não seja da música no ar nem da que está sendo preparada. */
  private trimClickStock(preparing: string) {
    const bytes = (r: ClickRemount) => r.left.byteLength + (r.right === r.left ? 0 : r.right.byteLength);
    let total = 0;
    this.clickStock.forEach((r) => { total += bytes(r); });
    if (total <= CLICK_STOCK_BYTES) return;
    const store = useStore.getState();
    const keepSongs = new Set([preparing, this.currentSongId, store.transport.currentSongId, store.transport.nextSongId]);
    const keepClips = new Set(store.clips.filter((c) => keepSongs.has(c.songId)).map((c) => c.id));
    for (const [key, r] of this.clickStock) {
      if (total <= CLICK_STOCK_BYTES) break;
      if (keepClips.has(key.slice(0, key.indexOf('|')))) continue;
      this.clickStock.delete(key);
      total -= bytes(r);
    }
  }

  /** O áudio tocável do clipe: da memória ou, com a música lida do disco, em blocos. */
  private async clickSamples(clip: AudioClip): Promise<{ channels: Int16Array[]; sampleRate: number } | null> {
    const open = getClipPlayAudio(clip);
    const shared = sharedTransportOn();
    // Com memória compartilhada, o click vem do disco pelo worker mesmo quando a música já está
    // aberta na memória: o áudio aberto não é compartilhado, e com ele a tela copiava os dois
    // canais para mandar ao worker, punha as batidas na grade e copiava de novo para um bloco
    // compartilhado (3 tarefas longas na troca, ~180 ms a frio no i9). Pelo worker, nada disso.
    const reader = open && !shared ? null : await openRangeReader(clip).catch(() => null);
    // O click inteiro lido, alocado e preenchido num worker, em memória compartilhada: na tela, só
    // nascer os dois blocos do tamanho da música levava ~100 ms parados, e a leitura em trechos mais
    // a cópia outros ~450 ms (perfil de 15 trocas, 04/12). Sem esse caminho, segue como antes.
    if (reader?.readShared && shared) {
      const whole = await Promise.race([
        reader.readShared(0, reader.length).catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), open ? CLICK_OPEN_SHARED_READ_MS : CLICK_SHARED_READ_MS)),
      ]);
      if (whole?.[0] && whole[0].length === reader.length) return { channels: whole, sampleRate: reader.sampleRate };
    }
    // sem leitor em trechos (ou o worker não deu): o áudio aberto, como antes
    if (open) return { channels: open.channels, sampleRate: open.sampleRate };
    if (!reader) return null;
    const channels = Array.from({ length: Math.min(2, reader.channelCount) }, () => new Int16Array(reader.length));
    let chunk = 0;
    for (let at = 0; at < reader.length; at += DISK_CHUNK_FRAMES) {
      const piece = await reader.read(at, Math.min(DISK_CHUNK_FRAMES, reader.length - at)).catch(() => null);
      if (!piece?.[0]) return null;
      channels.forEach((ch, c) => ch.set(piece[c] ?? piece[0], at));
      // uma folga a cada ~11 s de áudio: não disputa o disco com as faixas no ar e não atrasa o click
      if (++chunk % 8 === 0) await new Promise((r) => setTimeout(r, 4));
    }
    return { channels, sampleRate: reader.sampleRate };
  }

  /**
   * Manda ao reprodutor o click remontado deste andamento. Em memória compartilhada vai o próprio
   * guardado (o reprodutor só lê): nenhuma cópia no Play. Sem ela, uma cópia transferida (a
   * guardada serve no próximo Play).
   */
  private handClickRemount(node: AudioWorkletNode, clip: AudioClip, tempo: number): boolean {
    const stock = this.clickStock.get(this.clickStockKey(clip, tempo));
    if (!stock) return false;
    if (isSharedClick(stock)) {
      try {
        node.port.postMessage({ type: 'rendered', left: stock.left, right: stock.right, tempo, pitch: 1 });
      } catch {
        return false;
      }
      this.nodeRenderKey.set(node, `${tempo}|1`);
      return true;
    }
    const left = stock.left.slice();
    const right = stock.right === stock.left ? left : stock.right.slice();
    try {
      const transfer = left === right ? [left.buffer] : [left.buffer, right.buffer];
      node.port.postMessage({ type: 'rendered', left, right, tempo, pitch: 1 }, transfer);
    } catch {
      return false;
    }
    this.nodeRenderKey.set(node, `${tempo}|1`);
    return true;
  }

  private deliverClickRemount(songId: string, clip: AudioClip) {
    const song = useStore.getState().songs.find((s) => s.id === songId);
    const node = this.songNodes(songId).find((n) => n.clipId === clip.id)?.node;
    const ctx = this.ctx;
    if (!song || !node || !ctx) return;
    const onAir = this.isPlaying && this.currentSongId === songId;
    // Largada decidida no áudio ainda sem a hora real: a posição e a hora da troca sairiam do
    // relógio provisório (o click ficava fora do tempo da banda a música inteira, e o 'seek' sem
    // armar desarmava a pista, que esperava o prazo de 1,5 s). Fica para depois do 'launched'.
    if (onAir && this.clockProvisional(songId)) {
      this.clickAfterLaunch.add(songId);
      return;
    }
    const params = onAir
      ? paramsAt(song, (ctx.currentTime - this.playbackStartTime) / (this.playbackAlpha || 1))
      : sliceParams(song, null);
    if (params.bpmAdjust === 0 && params.tuner === 0) return;
    const tempo = tempoFromBpm(params.bpmAdjust);
    if (this.nodeRenderKey.get(node) === `${tempo}|1`) return;
    if (!this.handClickRemount(node, clip, tempo)) return;
    const hits = this.clickStock.get(this.clickStockKey(clip, tempo))?.hits;
    if (onAir && hits) this.swapClickQuietly(songId, clip.id, node, tempo, hits);
  }

  // Com a música tocando, o click passa para o áudio remontado no meio de duas batidas.
  private swapClickQuietly(songId: string, clipId: string, node: AudioWorkletNode, tempo: number, hits: number[]) {
    const ctx = this.ctx;
    const active = this.activeClips.get(clipId);
    if (!ctx || !active || active.node !== node) return;
    const gen = this.playGeneration;
    const margin = RETIME_LEAD + 0.02;
    const alpha = this.playbackAlpha || 1;
    const local = (ctx.currentTime + margin - this.playbackStartTime) / alpha - active.clipStartTime;
    if (local < 0) {
      // ainda não entrou: a voz nova nasce antes de soar
      try { node.port.postMessage({ type: 'seek', offsetSamples: 0, startTime: active.scheduledStartWall, fadeInFrames: 10 }); } catch { /* ignore */ }
      return;
    }
    const frame = quietSwapFrame(hits, Math.floor(local * active.sampleRate));
    const wantAt = this.playbackStartTime + (active.clipStartTime + frame / active.sampleRate) * alpha;
    window.setTimeout(() => {
      const now = this.activeClips.get(clipId);
      const a = this.playbackAlpha || 1;
      if (gen !== this.playGeneration || !this.isPlayingSong(songId) || now?.node !== node) return;
      // o andamento mudou enquanto esperava: a troca nova cuida disso
      if (this.nodeRenderKey.get(node) !== `${tempo}|1` || Math.abs(1 / a - tempo) > 1e-6) return;
      this.settleArmed();
      const at = Math.max(wantAt, ctx.currentTime + RETIME_LEAD);
      // o reprodutor guarda um salto por vez: com o loop quase virando, a troca espera ele passar
      const armed = this.armedLoop;
      if (armed && armed.at < at + CLICK_SWAP_GUARD) {
        window.setTimeout(() => this.swapClickQuietly(songId, clipId, node, tempo, hits), Math.max(0, (armed.at - ctx.currentTime) * 1000) + 40);
        return;
      }
      const offsetSamples = Math.min(now.bufferLength, Math.floor(((at - this.playbackStartTime) / a - now.clipStartTime) * now.sampleRate));
      try {
        node.port.postMessage({ type: 'retime', tempo, pitch: 1, process: true, offsetSamples, at, crossfadeFrames: 128 });
      } catch { /* ignore */ }
      if (armed) this.resendLoopJump(songId, clipId, now, armed, at, gen);
    }, Math.max(0, (wantAt - ctx.currentTime - margin) * 1000));
  }

  // A troca do click ocupou o lugar do salto do loop no reprodutor dele. Só o click recebe o mesmo
  // salto de novo, logo depois da troca; as outras faixas continuam com o salto que já têm.
  private resendLoopJump(songId: string, clipId: string, active: ActiveClip, armed: NonNullable<AudioEngine['armedLoop']>, swapAt: number, gen: number) {
    const send = () => {
      const ctx = this.ctx;
      if (!ctx || gen !== this.playGeneration || !this.isPlayingSong(songId) || this.armedLoop !== armed) return;
      if (this.activeClips.get(clipId)?.node !== active.node) return;
      if (ctx.currentTime < swapAt + 0.004) {
        window.setTimeout(send, 4);
        return;
      }
      const alpha = this.playbackAlpha || 1;
      const local = armed.start - active.clipStartTime;
      const offsetSamples = local > 0 ? Math.min(active.bufferLength, Math.floor(local * active.sampleRate)) : 0;
      const resumeAt = armed.at + Math.max(0, -local) * alpha;
      try {
        active.node.port.postMessage({ type: 'jump', at: armed.at, resumeAt, offsetSamples, crossfadeFrames: 256, dropPartial: true });
      } catch { /* ignore */ }
    };
    const ctx = this.ctx;
    window.setTimeout(send, ctx ? Math.max(0, (swapAt - ctx.currentTime) * 1000 + 8) : 8);
  }

  private sinkQueue: Promise<unknown> = Promise.resolve();

  // Trocas de placa uma de cada vez, na ordem pedida (a última sempre vale).
  private queueSink<T>(job: () => Promise<T>): Promise<T> {
    const run = this.sinkQueue.then(job, job);
    this.sinkQueue = run.catch(() => undefined);
    return run;
  }

  setOutputDevice(deviceId: string): Promise<void> {
    return this.queueSink(async () => {
      const id = await this.resolveSinkId(deviceId);
      await this.applySink(this.getContext(), id);
      this.sinkId = id;
      // cada interface tem um número diferente de saídas físicas
      this.configureOutputs();
    });
  }

  /**
   * Relê quantas saídas a placa atual tem (ao abrir o programa e ao conectar/desconectar placas).
   * Sem placa escolhida, acompanha a placa padrão do Mac: conectar uma interface nova já libera as saídas dela.
   */
  refreshOutputs(): Promise<void> {
    return this.queueSink(async () => {
      const ctx = this.getContext();
      if (!this.sinkId) {
        const id = await this.resolveSinkId('default');
        if (id !== this.defaultSinkId) {
          try {
            await this.applySink(ctx, id);
            this.defaultSinkId = id;
          } catch { /* fica na saída atual */ }
        }
      }
      this.configureOutputs();
    });
  }

  // O item "Default - ..." da lista não é aceito como saída no app do Mac: usa a placa real por trás dele.
  private async resolveSinkId(deviceId: string): Promise<string> {
    if (deviceId !== 'default') return deviceId;
    const devices = await this.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
    const def = devices.find((d) => d.deviceId === 'default');
    const real = def && devices.find((d) => d.deviceId !== 'default' && d.deviceId !== 'communications' && d.groupId === def.groupId);
    // '' = saída padrão do sistema
    return real?.deviceId ?? '';
  }

  private async applySink(ctx: AudioContext, deviceId: string) {
    if ('setSinkId' in ctx) {
      await (ctx as unknown as { setSinkId: (id: string) => Promise<void> }).setSinkId(deviceId);
    }
  }

  generateWaveformPeaks(buffer: AudioBuffer, numPeaks = 4000): number[] {
    return waveformPeaks(buffer, numPeaks);
  }

  /**
   * Reposiciona clipes em tempo real durante a reprodução (comportamento de DAW profissional).
   * Conforme o clipe é arrastado para a esquerda ou direita, o áudio é resincronizado instantaneamente.
   */
  /** Para e desconecta imediatamente clipes removidos (ex.: tecla Delete) enquanto a música toca. */
  stopClipsLive(clipIds: string[]) {
    if (!this.isPlaying) return;
    for (const clipId of clipIds) {
      const active = this.activeClips.get(clipId);
      if (!active) continue;
      this.unfeed(active.node);
      try { active.node.port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
      releaseSharedStore(active.node.port);
      try { active.node.disconnect(); } catch { /* ignore */ }
      try { active.clipGain.disconnect(); } catch { /* ignore */ }
      if (active.clipPanner) { try { active.clipPanner.disconnect(); } catch { /* ignore */ } }
      this.activeClips.delete(clipId);
    }
    if (clipIds.some((id) => this.starvedSince.has(id))) this.refreshStarved();
  }

  updateLiveClipPosition(clipId: string, newStartTime: number, endCutOnly = false) {
    if (!this.isPlaying || !this.ctx) return;
    const active = this.activeClips.get(clipId);
    if (!active) return;

    active.clipStartTime = newStartTime;
    const nowTime = this.getCurrentTime();
    const alpha = this.playbackAlpha || 1;
    const local = nowTime - newStartTime;

    const store = useStore.getState();
    const clip = store.clips.find((c) => c.id === clipId);
    if (clip) {
      active.durationSeconds = clipPlayLength(clip);
      const audio = getClipPlayAudio(clip);
      if (audio && !endCutOnly) {
        // Áudio do clipe mudou (corte no início, colagem): troca em trechos a partir do cursor.
        active.bufferLength = audio.length;
        const fromFrame = Math.max(0, Math.floor(local * audio.sampleRate));
        try { this.feed(active.node, audio, fromFrame, PRIORITY_ON_AIR); } catch { /* ignore */ }
      } else if (!audio && !endCutOnly && this.diskSongs.has(clip.songId)) {
        // Música lida do disco: reabre o trecho do clipe com o corte novo.
        const node = active.node;
        void openRangeReader(clip).then((reader) => {
          if (!reader || this.activeClips.get(clipId) !== active) return;
          active.bufferLength = reader.length;
          const nowLocal = this.getCurrentTime() - active.clipStartTime;
          this.feedDisk(node, reader, Math.max(0, Math.floor(nowLocal * reader.sampleRate)), PRIORITY_ON_AIR);
        });
      }
      const track = store.tracks.find((t) => t.id === clip.trackId);
      const target = track?.parentId ? store.tracks.find((t) => t.id === track.parentId) ?? track : track;
      const baseGain = (target && track?.parentId ? channelGainFor(track, store.tracks, track.volume) : 1) * clipGainFor(clip, store.clips);
      scheduleClipFade(active.clipGain, this.ctx, baseGain, { ...clip, startTime: newStartTime }, active.durationSeconds, this.playbackStartTime, alpha);
      this.reapplyArmedFades();
    }

    try {
      if (local >= 0 && local < active.durationSeconds) {
        // Playhead está dentro do clipe na nova posição: toca imediatamente no tempo correto
        const offsetSamples = Math.min(Math.max(0, active.bufferLength - 1), Math.max(0, Math.floor(local * active.sampleRate)));
        active.scheduledStartWall = this.ctx.currentTime;
        active.node.port.postMessage({
          type: 'seek',
          offsetSamples,
          startTime: this.ctx.currentTime,
          fadeInFrames: 64,
        });
      } else if (local < 0) {
        // Clipe jogado para a frente do cursor atual: agenda para iniciar quando o cursor chegar
        const scheduledStart = this.playbackStartTime + newStartTime * alpha;
        active.scheduledStartWall = scheduledStart;
        active.node.port.postMessage({
          type: 'seek',
          offsetSamples: 0,
          startTime: scheduledStart,
          fadeInFrames: 1,
        });
      } else {
        // Clipe jogado para trás do cursor (já passou): silencia
        active.node.port.postMessage({
          type: 'seek',
          offsetSamples: active.bufferLength,
          startTime: Number.POSITIVE_INFINITY,
          silent: true,
        });
      }
    } catch { /* ignore */ }
  }
}

export const audioEngine = new AudioEngine();

