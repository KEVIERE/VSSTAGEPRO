import { create } from 'zustand';
import { groupVolumes, linkedTrackIds, linkedVolumes, nextTrackSelection, type SelectionScope, type TrackPickMode } from '@/lib/trackSelection';
import { NEUTRAL_TRACK_COLOR } from '@/lib/trackColors';
import { temporal } from 'zundo';
import { withPanelScope } from '@/lib/panelScope';
import { keepsPersonRoute } from '@/lib/routeReview';
import { computeNextSongId } from '@/lib/playFlow';
import type {
  ProjectState, Track, AudioClip, Song, Block, PlaylistEntry,
  PlayFlow, RoutingTarget, ImportProgress, ExportConfig, SongRegion, MedleyPart, FadeCurve, SongTempoSegment,
  MaestroNarration, MusicianAccount, MusicianBook, UserGroup, UserGroupId,
  TrackLevelEntry, TrackLevelTarget,
} from '@/types';
import { projectExtras } from '@/lib/projectHooks';
import { clearAudioLibrary, clipPlayLength, getClipAudio, getClipPlayAudio, getClipSource, openClipAudio, putClipAudio, registerClipSource } from '@/lib/audioLibrary';
import { dbToGain, gainToDb, truePeak } from '@/lib/loudness';
import { clampLufs, TARGET_DB_DEFAULT, TARGET_LUFS_DEFAULT } from '@/lib/songLevel';
import { normalizeLyricStyle, normalizePages } from '@/lib/prompterTypes';
import { convertLegacyMarkers, minRegionLength, neighbourBounds, RESIZE_MIN_LENGTH, sortedRegions, withoutLoops } from '@/lib/regions';
import type { RegionLayout } from '@/lib/regions';
import type { SaveTarget } from '@/lib/projectSaver';
import { keepSegmentPhase, mergeSameLineSegments, moveTempoChange, openLastSegment, tempoChangeIndex, type SnapStep } from '@/lib/grid';
import { shiftSong } from '@/lib/clickEdit';
import { MAESTRO_IA_TRACK_ID, pruneNarrationLinks, sortedNarrations } from '@/lib/narrations';
import { FIXED_ROUTABLE_TRACKS, isUserGroupId, makeUserGroupTrack, newUserGroupId, normalizeUserGroups, normalizeWords, routableTrackIds, setActiveUserGroups, withTopOrder } from '@/lib/userGroups';
import { routeByName as routeByNameWith, routeByFixedName } from '@/lib/nameRouter';
import { applyVolumeFactors, applyVolumeTargetChanges, clearVolumeUnitsInClips, patchClip, withManualGain, type VolumeTargetChange } from '@/lib/volumeMatch';

export interface InstantPrep {
  done: number;
  total: number;
  name?: string;
  ready?: boolean;
  failed?: number;
}
import { entriesForSongs, newShowId, normalizeShows, removeSongFromShows, switchShow, syncedShows } from '@/lib/shows';
import { applyHeaders, autoBlockName, blockHeaders, orderBlocks, resolveBlocks } from '@/lib/blocks';
import { customTrackIds, duplicateTrackName, instrumentTrackIn, mergeCustomChildren, newTrackPlace, uniqueTrackName, canDeleteTrack } from '@/lib/customTracks';
import { reorderChildren } from '@/lib/trackOrder';
import { DEFAULT_MASTER_OUTPUT, interfaceMissing, masterReservedOutputs, normalizeMasterOutput } from '@/lib/outputRoute';
import { trackAlsoMaster } from '@/lib/routeDisplay';
import { isPairStart, isTimecodeTrackId, masterHitsTimecode, masterOutputOptions, makeTimecodeTrack, NO_OUTPUT, TIMECODE_TRACK_ID, trackOutputs, usedOutputs, withTimecodeFirst } from '@/lib/timecode';

function migrateSongRegions(song: Song): Song {
  if (song.regions) return song.markers ? { ...song, markers: undefined } : song;
  return { ...song, regions: convertLegacyMarkers(song.markers ?? [], song.duration, song.bpm), markers: undefined };
}

export type ClipFadePatch = { fadeIn?: number; fadeOut?: number; fadeCurveIn?: FadeCurve; fadeCurveOut?: FadeCurve };

/** O clipe com o fade pedido (um clipe ou vários de uma vez passam pela mesma conta). */
function withClipFade(c: AudioClip, patch: ClipFadePatch): AudioClip {
  const next = { ...c };
  if (patch.fadeIn !== undefined) next.fadeIn = Math.max(0, patch.fadeIn);
  if (patch.fadeOut !== undefined) next.fadeOut = Math.max(0, patch.fadeOut);
  if (patch.fadeCurveIn !== undefined) next.fadeCurveIn = patch.fadeCurveIn;
  if (patch.fadeCurveOut !== undefined) next.fadeCurveOut = patch.fadeCurveOut;
  return next;
}

/** Ganho do clipe dentro do limite (0 a 4x, +12 dB). */
function clipGainIn(gain: number): number {
  return Math.max(0, Math.min(4, gain));
}

/** Mesma seleção, na mesma ordem: a ação devolve o estado como está e ninguém é avisado. */
function sameSelection(a: string[], b: string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const DEFAULT_TRACKS: Track[] = [
  makeTimecodeTrack(),
  { id: 'track-guia', name: 'Guia', type: 'audio', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: false, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-click', name: 'Click', type: 'audio', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: false, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-maestro', name: 'Maestro', type: 'audio', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: false, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-bateria', name: 'Bateria', type: 'subgroup', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: true, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-contrabaixo', name: 'Contrabaixo', type: 'subgroup', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: true, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-percussoes', name: 'Percussões', type: 'subgroup', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: true, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-guitarras', name: 'Guitarras', type: 'subgroup', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: true, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-violoes', name: 'Violões', type: 'subgroup', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: true, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-sanfonas', name: 'Sanfonas', type: 'subgroup', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: true, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-teclados', name: 'Teclados', type: 'subgroup', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: true, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-solos', name: 'Solos', type: 'subgroup', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: true, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
  { id: 'track-outros', name: 'Outros', type: 'subgroup', color: NEUTRAL_TRACK_COLOR, volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false, isSubgroup: true, parentId: null, children: [], height: 40, visible: true, outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0 },
];

/** As pastas de fábrica. Com os multigrupos da pessoa, a ordem da tela vem de `routableTrackIds`. */
export const ROUTABLE_TRACKS: RoutingTarget[] = FIXED_ROUTABLE_TRACKS;
export { routableTrackIds };

export const BLOCK_COLORS = [
  '#ffffff', '#ff453a', '#ff9f0a', '#ffd60a', '#30d158',
  '#64d2ff', '#0a84ff', '#bf5af2', '#ff375f', '#8e8e93',
  '#b3261e', '#e8590c', '#a3e635', '#15803d', '#0f766e',
  '#1e3a8a', '#ec4899', '#8b5a2b', '#3a3a3c', '#000000',
];

interface ProjectStateExt {
  magicRoutingActive: boolean;
  prevOutputChannels: Record<string, number> | null;
  saveDialogOpen: boolean;
  openDialogOpen: boolean;
  audioDeviceDialogOpen: boolean;
  bounceDialogOpen: boolean;
  missingAudioProject: import('@/lib/projectSaver').LoadedProject | null;
  loadingSongIds: string[];
  incompleteSongIds: string[];
  instantPrep: InstantPrep | null;
  /** Quantas saídas físicas a interface de áudio escolhida oferece */
  outputChannelCount: number;
  queuedRegion: { songId: string; regionId: string } | null;
  sectionKeys: boolean;
  saveTarget: SaveTarget | null;
  audioInterfaceConnected: boolean;
  saveStatus: { kind: 'saving' | 'saved' | 'error'; message: string } | null;
  /** Como o projeto estava no último salvamento ou abertura (null: projeto novo, nunca salvo). */
  savedSnapshot: ProjectSnapshot | null;
  snapStep: SnapStep;
  /** Trava da timeline (cadeado): impede mover ou cortar clipes acidentalmente */
  timelineLocked: boolean;
  /** Gravação ativa na faixa Maestro */
  recordingMaestro: { isRecording: boolean; songId: string; startTime: number; inputDeviceId?: string } | null;
  /**
   * Canais marcados no mixer (⌘ soma ou tira, Shift marca um trecho). Separada da seleção da
   * timeline, e só da tela: não entra no Desfazer nem no arquivo do projeto.
   */
  mixerSelectedIds: string[];
  /** Canal de onde o Shift + clique do mixer conta (o último clicado sem Shift). */
  mixerSelectAnchor: string | null;
  /**
   * Onde foi o último clique numa faixa: na timeline ou num canal do mixer. Os atalhos de faixa
   * (mudo, solo, duplicar) e o Editar > Controle de volume valem para a seleção dali
   * (trackCommandTarget). Só da tela: fora do Desfazer e do arquivo.
   */
  lastPickScope: SelectionScope;
}

function normalizeLyricMaps(raw: unknown): ProjectState['lyricMaps'] {
  if (!raw || typeof raw !== 'object') return {};
  const out: ProjectState['lyricMaps'] = {};
  for (const [songId, pages] of Object.entries(raw as Record<string, unknown>)) {
    const list = normalizePages(pages);
    if (list.length > 0) out[songId] = list;
  }
  return out;
}

export const DEFAULT_PROJECT_NAME = 'Novo Projeto';

const INITIAL_STATE: ProjectState & ProjectStateExt = {
  projectName: DEFAULT_PROJECT_NAME,
  tracks: DEFAULT_TRACKS.map((t) => ({ ...t })),
  userGroups: [],
  magicRoutingActive: false,
  prevOutputChannels: null,
  saveDialogOpen: false,
  openDialogOpen: false,
  audioDeviceDialogOpen: false,
  bounceDialogOpen: false,
  missingAudioProject: null,
  loadingSongIds: [],
  incompleteSongIds: [],
  instantPrep: null,
  outputChannelCount: 2,
  queuedRegion: null,
  sectionKeys: localStorage.getItem('sectionKeys') === '1',
  saveTarget: null,
  saveStatus: null,
  savedSnapshot: null,
  snapStep: 'beat',
  timelineLocked: false,
  recordingMaestro: null,
  mixerSelectedIds: [],
  mixerSelectAnchor: null,
  lastPickScope: 'timeline',
  clips: [],
  songs: [],
  blocks: [],
  playlist: [],
  playlistOrder: [],
  shows: [],
  activeShowId: null,
  defaultPlaylist: null,
  timelineOrder: [],
  transport: {
    isPlaying: false,
    isPaused: false,
    isStopped: true,
    currentTime: 0,
    bpm: 120,
    playFlow: 'continuo',
    currentSongId: null,
    nextSongId: null,
    songProgress: 0,
    nextSongCountdown: 0,
  },
  selectedTrackId: null,
  selectedTrackIds: [],
  selectedSongId: null,
  selectedClipIds: [],
  selectedBlockId: null,
  mixerVisible: true,
  playlistVisible: true,
  playlistMaximized: false,
  timelineVisible: true,
  mixerHeight: 220,
  zoomH: 20,
  zoomV: 1,
  trackHeaderWidth: 220,
  importProgress: null,
  lrMasterActive: false,
  levelMatch: false,
  levelMatchDb: TARGET_DB_DEFAULT,
  levelMatchLufs: TARGET_LUFS_DEFAULT,
  songLoudness: {},
  trackLoudness: {},
  trackLevelTargets: {},
  trackLevelOriginals: {},
  songKeys: {},
  dawMode: true,
  audioInterface: 'default',
  audioInterfaceConnected: false,
  showBpmTower: false,
  showTunerTower: false,
  exportProgress: null,
  masterVolume: 0.8,
  masterAntiClip: false,
  masterOutputChannel: DEFAULT_MASTER_OUTPUT.channel,
  masterOutputStereo: DEFAULT_MASTER_OUTPUT.stereo,
  masterOutputOff: false,
  masterMeterLevel: 0,
  masterClipPeak: 0,
  playbackError: null,
  preparingParams: null,
  lyricMaps: {},
  lyricStyle: null,
  musicianBook: null,
};

/** Livro de contas dos músicos lido do projeto: só o que tem formato de conta. */
function normalizeMusicianBook(raw: unknown): MusicianBook | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Partial<MusicianBook>;
  if (typeof b.id !== 'string' || !Array.isArray(b.accounts)) return null;
  const accounts = b.accounts.filter((a): a is MusicianAccount =>
    !!a && typeof a === 'object' && typeof a.id === 'string' && typeof a.username === 'string');
  return {
    id: b.id,
    accounts: accounts.map((a) => ({
      ...a,
      status: a.status === 'approved' || a.status === 'blocked' ? a.status : 'pending',
      remember: Array.isArray(a.remember) ? a.remember : [],
      sheets: a.sheets && typeof a.sheets === 'object' ? a.sheets : {},
    })),
    removed: Array.isArray(b.removed) ? b.removed.filter((x): x is string => typeof x === 'string') : [],
  };
}

interface StoreActions {
  setProjectName: (name: string) => void;
  setLyricMaps: (maps: ProjectState['lyricMaps']) => void;
  setLyricStyle: (style: ProjectState['lyricStyle']) => void;
  /** Mudança que veio da rede local (conta nova, caderno salvo, senha trocada). */
  applyMusicianChange: (change: { book?: { id: string }; account?: MusicianAccount }) => void;
  /** Diretor: aprovar, bloquear ou voltar a liberar um músico. */
  setMusicianStatus: (accountId: string, status: MusicianAccount['status']) => void;
  /** Diretor: zera a senha (o músico cria outra no próximo acesso, com o PIN) e esquece os aparelhos. */
  resetMusicianPassword: (accountId: string) => void;
  /** Diretor: apaga a conta e os cadernos dela. */
  removeMusicianAccount: (accountId: string) => void;
  /** Derruba o músico agora (ele continua na lista e entra de novo com usuário e senha). */
  disconnectMusician: (accountId: string) => void;
  selectTrack: (id: string | null) => void;
  /** Clique numa faixa com ⌘ (soma ou tira) ou Shift (trecho até ela), na ordem da tela. */
  pickTrack: (id: string, mode: TrackPickMode, order: string[]) => void;
  /** Clique num canal do mixer: só ele, ⌘ soma ou tira, Shift marca da âncora até ele (ordem dos canais na tela). */
  pickMixerChannel: (id: string, mode: TrackPickMode, order: string[]) => void;
  /** Clique na área vazia do mixer: nenhum canal marcado. */
  clearMixerSelection: () => void;
  selectSong: (id: string | null) => void;
  selectClip: (id: string | null, additive?: boolean) => void;
  selectClips: (ids: string[]) => void;
  groupClips: (clipIds: string[]) => void;
  ungroupClips: (clipIds: string[]) => void;
  updateClips: (updates: { id: string; patch: Partial<AudioClip> }[]) => void;
  trimClips: (trims: { id: string; trimEnd: number }[]) => void;
  selectBlock: (id: string | null) => void;
  toggleMute: (trackId: string) => void;
  toggleSolo: (trackId: string) => void;
  /** Clique no aviso SOLO ATIVO: tira o solo de todas as faixas e clipes de uma vez. */
  clearAllSolos: () => void;
  toggleAntiClip: (trackId: string) => void;
  setVolume: (trackId: string, volume: number) => void;
  setPan: (trackId: string, pan: number) => void;
  setTrackColor: (trackId: string, color: string) => void;
  /**
   * Volume pelo fader ou knob da tela: com várias faixas selecionadas, todas andam juntas (cada uma
   * do seu ponto). `absolute` (duplo clique): todas vão para o mesmo valor.
   * `scope`: de qual seleção (timeline ou mixer). No mixer o grupo mantém a diferença entre os
   * canais e para inteiro quando um encosta no topo ou no fundo.
   */
  setVolumeLinked: (trackId: string, volume: number, absolute?: boolean, scope?: SelectionScope) => void;
  /** Balanço pelo knob da tela, com as selecionadas andando juntas; `absolute` põe todas no valor. */
  setPanLinked: (trackId: string, pan: number, absolute?: boolean, scope?: SelectionScope) => void;
  /** Mudo, solo e anti-clip pela tela: as selecionadas ficam todas como a clicada ficou. */
  toggleMuteLinked: (trackId: string, scope?: SelectionScope) => void;
  toggleSoloLinked: (trackId: string, scope?: SelectionScope) => void;
  toggleAntiClipLinked: (trackId: string, scope?: SelectionScope) => void;
  /** Saída pela tela: as selecionadas vão todas para a mesma saída (cada uma dentro das regras). Um passo só no Desfazer. */
  setOutputChannelLinked: (trackId: string, channel: number, stereo?: boolean, scope?: SelectionScope) => void;
  /**
   * Chave MASTER do roteamento: o canal com saída própria sai nela e também no Master (`on`), ou só
   * nela. Vale para os marcados (`scope`) que têm saída própria; o timecode nunca. Um passo só no Desfazer.
   */
  setAlsoMasterLinked: (trackId: string, on: boolean, scope?: SelectionScope) => void;
  /** Cor pelo menu da faixa: com várias faixas selecionadas, todas mudam juntas. */
  setTrackColorLinked: (trackId: string, color: string, scope?: SelectionScope) => void;
  renameTrack: (trackId: string, name: string) => void;
  moveTrackToFolder: (trackId: string, targetFolderId: string | null) => void;
  /** stereo = usa o par N/N+1 da interface em vez da saída mono N */
  setOutputChannel: (trackId: string, channel: number, stereo?: boolean) => void;
  toggleFaderLock: (trackId: string) => void;
  setTrackHeight: (trackId: string, height: number) => void;
  setOutputChannelCount: (count: number) => void;
  addChildTrack: (parentId: string, name: string, childId?: string) => void;
  /** Trilha nova vazia na pasta de `anchorTrackId`, logo depois dela. Devolve o id ou null. */
  createTrack: (anchorTrackId: string, name: string) => string | null;
  /** Tira a trilha de dentro da pasta e os clipes dela, em todas as músicas (Desfazer volta). */
  deleteTrack: (trackId: string) => void;
  /** Cópia da trilha logo abaixo dela (mesmos ajustes e clipes, próximo número da sequência). */
  duplicateTrack: (trackId: string) => string | null;
  /** Muda a trilha de lugar dentro da pasta dela (arrastar na coluna dos nomes). `slot` conta na ordem atual. */
  reorderChildTrack: (trackId: string, slot: number) => void;
  /** Arrastar uma faixa de topo (pasta ou canal) para a posição `slot` da lista da timeline. */
  reorderTopTrack: (trackId: string, slot: number) => void;
  setPlayFlow: (flow: PlayFlow) => void;
  cyclePlayFlow: () => void;
  play: () => void;
  pause: (time: number) => void;
  stop: (returnTo?: number) => void;
  setBpm: (bpm: number) => void;
  setCurrentTime: (time: number) => void;
  setSongProgress: (progress: number) => void;
  setNextSongCountdown: (seconds: number) => void;
  setPlaybackTick: (time: number, progress: number, countdown: number) => void;
  setNextSong: (songId: string | null) => void;
  toggleMixer: () => void;
  togglePlaylist: () => void;
  toggleTimeline: () => void;
  toggleTimelineLocked: () => void;
  setRecordingMaestro: (rec: { isRecording: boolean; songId: string; startTime: number; inputDeviceId?: string } | null) => void;
  togglePlaylistMaximized: () => void;
  setMixerHeight: (height: number) => void;
  setZoomH: (zoom: number) => void;
  setZoomV: (zoom: number) => void;
  setTrackHeaderWidth: (width: number) => void;
  newProject: () => void;
  loadProject: (data: Partial<ProjectState>) => void;
  addToPlaylist: (songId: string, name: string, duration: number, bpm?: number) => void;
  removeFromPlaylist: (songId: string) => void;
  duplicatePlaylistEntry: (songId: string) => void;
  reorderPlaylist: (fromIndex: number, toIndex: number) => void;
  createShow: (name: string, songIds: string[]) => string;
  updateShow: (id: string, patch: { name?: string; songIds?: string[] }) => void;
  duplicateShow: (id: string) => void;
  deleteShow: (id: string) => void;
  activateShow: (id: string | null) => void;
  addClip: (clip: AudioClip) => void;
  addClips: (clips: AudioClip[]) => void;
  updateClip: (clipId: string, updates: Partial<AudioClip>) => void;
  splitClipAt: (clipId: string, atSeconds: number) => boolean;
  splitClipsAt: (clipIds: string[], atSeconds: number) => boolean;
  removeClip: (clipId: string) => void;
  removeClips: (clipIds: string[]) => void;
  /**
   * Comandos do click (compasso antes do início, recriar metrônomo) num passo só de desfazer:
   * empurra a música `shift` segundos, tira `removeClipIds`, põe `addClips` e aplica `songPatch`.
   */
  /** Ajustar fim: aplica os cortes do final de várias músicas num passo só de desfazer. */
  applySongEnds: (edits: { songId: string; trims: { id: string; trimEnd: number }[]; removeIds: string[] }[]) => void;
  applyClickEdit: (edit: { songId: string; shift?: number; removeClipIds: string[]; addClips: AudioClip[]; songPatch?: Partial<Song> }) => void;
  /** Manda o clipe para a faixa. Pasta: vai para a trilha do instrumento dentro dela (`instrument` = o que a IA ouviu). */
  routeClip: (clipId: string, targetTrackId: string, instrument?: string | null) => void;
  /** Áudios arrastados para outras trilhas na timeline: um passo só no desfazer. */
  moveClipsToTracks: (moves: { clipId: string; trackId: string }[]) => void;
  resetClipRouting: (clipId: string) => void;
  setClipMarkers: (clipId: string, markers: AudioClip['markers']) => void;
  setImportProgress: (progress: ImportProgress | null) => void;
  setClipBpm: (clipId: string, bpm: number) => void;
  setClipGain: (clipId: string, gain: number) => void;
  /** O mesmo ganho em vários clipes numa ação só (arraste do botão com vários selecionados). */
  setClipsGain: (clipIds: string[], gain: number) => void;
  toggleClipMute: (clipId: string) => void;
  toggleClipSolo: (clipId: string) => void;
  setClipFade: (clipId: string, patch: ClipFadePatch) => void;
  /** O mesmo fade em vários clipes numa ação só (arraste da alça com vários selecionados). */
  setClipsFade: (clipIds: string[], patch: ClipFadePatch) => void;
  normalizeClip: (clipId: string, targetDb: number) => void;
  /** Normaliza a faixa inteira: todos os clipes dela, em todas as músicas. */
  normalizeTrack: (trackId: string, targetDb: number) => void;
  /**
   * Controle de volume: multiplica o fator da unidade em cada clipe (relativo ao som de agora; o
   * original e o fator de cada unidade ficam em volumeBase e volumeUnits) e lembra o alvo da
   * unidade, numa mudança só (um passo no Desfazer).
   */
  applyVolumeMatch: (unitId: string, entries: Array<{ clipId: string; factor: number }>, memo?: { target: TrackLevelTarget }) => void;
  /**
   * Controle de volume: tira o ajuste destas unidades dos clipes (null: de todas, e o clipe volta
   * exatamente ao ganho original).
   */
  clearVolumeMatch: (clipIds: string[], unitIds: string[] | null) => void;
  /** Medida de uma unidade numa música (null apaga). Não entra no Desfazer; conta no "não salvo". */
  setTrackLoudness: (unitId: string, songId: string, entry: TrackLevelEntry | null) => void;
  /**
   * Controle de volume com limitador: o fator absoluto da unidade, a versão do áudio (volumeLimit) e
   * a onda de cada clipe, mais o alvo lembrado, numa mudança só (um passo no Desfazer).
   */
  commitVolumeTarget: (unitId: string, changes: VolumeTargetChange[], memo?: { target: TrackLevelTarget }) => void;
  /** Medida do original (antes do limitador) de uma unidade numa música (null apaga). Fora do Desfazer. */
  setTrackLevelOriginal: (unitId: string, songId: string, entry: TrackLevelEntry | null) => void;
  addSong: (song: Song) => void;
  updateSong: (songId: string, updates: Partial<Song>) => void;
  removeSong: (songId: string) => void;
  renameSong: (songId: string, name: string) => void;
  setSongBpmAdjust: (songId: string, adjust: number) => void;
  setSongTuner: (songId: string, tuner: number) => void;
  /** Crava manualmente o andamento a partir de um ponto da régua (último recurso para medleys/trocas de BPM que a detecção automática não pegou). */
  setTempoAt: (songId: string, atTime: number, bpm: number) => void;
  /** Remove a mudança de andamento manual mais próxima deste ponto, voltando o trecho ao segmento anterior. */
  removeTempoAt: (songId: string, atTime: number) => void;
  /** Botão direito na placa: tira todas as mudanças de andamento; fica o andamento do começo, no mesmo lugar. */
  removeAllTempoChanges: (songId: string) => void;
  /** Leva a mudança de andamento mais perto de `fromTime` para `toTime` (arrastar a plaquinha amarela). */
  /** Move a troca mantendo as batidas do trecho. `exact`: o trecho recomeça no ponto (Alt e "Ajustar"). */
  moveTempoAt: (songId: string, fromTime: number, toTime: number, exact?: boolean) => void;
  addSongRegion: (songId: string, region: SongRegion) => boolean;
  updateSongRegion: (songId: string, regionId: string, updates: Partial<Omit<SongRegion, 'id'>>) => void;
  removeSongRegion: (songId: string, regionId: string) => void;
  /** Marcação de fala do Maestro por IA (texto, voz, intervalo na música). */
  addNarration: (songId: string, narration: MaestroNarration) => void;
  updateNarration: (songId: string, narrationId: string, patch: Partial<MaestroNarration>) => void;
  removeNarration: (songId: string, narrationId: string) => void;
  /** Coloca o áudio gerado da fala na faixa (tira o antigo) e atualiza a marcação, num passo só. */
  setNarrationAudio: (songId: string, narrationId: string, clip: AudioClip, patch: Partial<MaestroNarration>) => void;
  /**
   * Depois de uma mudança feita fora da store (ex.: Emendar): a fala cujo áudio sumiu ou saiu da
   * faixa Maestro IA desde `prevClips` deixa de existir, e o áudio que sobrou vira um clipe comum.
   */
  syncNarrationLinks: (prevClips: AudioClip[]) => void;
  /**
   * Subfaixa "Maestro IA" dentro do Maestro, onde ficam os áudios das falas geradas.
   * Cria na primeira vez e devolve o id.
   */
  ensureMaestroIaTrack: () => string;
  placeSongRegions: (songId: string, layout: RegionLayout) => void;
  setSongLoading: (songId: string, loading: boolean) => void;
  setSongIncomplete: (songId: string, incomplete: boolean) => void;
  setInstantPrep: (prep: InstantPrep | null) => void;
  setQueuedRegion: (queued: { songId: string; regionId: string } | null) => void;
  updateMedleyPart: (songId: string, partId: string, patch: Partial<Omit<MedleyPart, 'id'>>) => void;
  toggleSectionKeys: () => void;
  createBlock: (afterSongId?: string) => void;
  renameBlock: (blockId: string, name: string) => void;
  setBlockColor: (blockId: string, color: string) => void;
  deleteBlock: (blockId: string) => void;
  moveBlock: (blockId: string, toIndex: number) => void;
  moveBlockTo: (blockId: string, beforeSongId: string | null) => void;
  moveSongTo: (songId: string, beforeSongId: string | null, blockId: string | null) => void;
  assignSongToBlock: (songId: string, blockId: string | null) => void;
  toggleBpmTower: () => void;
  toggleTunerTower: () => void;
  toggleLrMaster: () => void;
  toggleMagicRouting: () => void;
  toggleDawMode: () => void;
  setAudioInterface: (iface: string) => void;
  /** A placa desejada está plugada agora? (só estado da tela, não vai para o .vss) */
  setAudioInterfaceConnected: (connected: boolean) => void;
  updateMeter: (trackId: string, level: number) => void;
  updateMasterMeter: (level: number) => void;
  clearMasterClipIndicator: () => void;
  setPlaybackError: (message: string | null) => void;
  toggleMasterAntiClip: () => void;
  /** Saída do Master na interface: mono N ou par N/N+1 (nunca a saída do timecode). */
  setMasterOutput: (channel: number, stereo: boolean) => void;
  /** Desliga o Master: só os canais com saída própria continuam tocando. */
  setMasterOutputOff: () => void;
  /**
   * Tecla liga/desliga do Master. Desligar guarda a saída escolhida; religar volta para ela (ou para
   * a primeira saída livre, se a de antes ficou impossível), para o Master nunca ficar sem voltar.
   */
  toggleMasterPower: () => void;
  setMasterVolume: (volume: number) => void;
  clearClipIndicator: (trackId: string) => void;
  setLevelMatch: (on: boolean) => void;
  /** Alvo do "volume igual" em LUFS, escolhido pelo usuário. */
  setLevelMatchLufs: (lufs: number) => void;
  setSongLoudness: (songId: string, value: import('@/types').SongLoudness) => void;
  setSongDetectedKey: (songId: string, value: { key: string; sig: string }) => void;
  setPreparingParams: (v: { done: number; total: number } | null) => void;

  setVolumeDb: (trackId: string, dbChange: number) => void;
  exportProject: (config: ExportConfig) => void;
  setExportProgress: (progress: { active: boolean; message: string } | null) => void;
  recalcTimeline: () => void;
  reconcileTracks: () => void;
  /** Multigrupo novo da pessoa (fica só neste projeto). Já reorganiza o que é dele. Devolve o id. */
  createUserGroup: (input: { name: string; color: string; words: string[] }) => UserGroupId | null;
  /** Nome, cor e palavras do multigrupo; reorganiza com as palavras novas (um passo de Desfazer). */
  updateUserGroup: (id: UserGroupId, patch: { name?: string; color?: string; words?: string[] }) => void;
  /** Apaga o multigrupo: as trilhas de dentro voltam para onde o roteamento normal mandaria. */
  deleteUserGroup: (id: UserGroupId) => void;
  reconcileTracksAnnounced: () => void;
  setSaveDialogOpen: (v: boolean) => void;
  setOpenDialogOpen: (v: boolean) => void;
  setAudioDeviceDialogOpen: (v: boolean) => void;
  setBounceDialogOpen: (v: boolean) => void;
  setMissingAudioProject: (project: import('@/lib/projectSaver').LoadedProject | null) => void;
  applyLoadedProject: (manifest: Partial<ProjectState>, sources: Map<string, Blob>, target?: SaveTarget) => void;
  setSaveTarget: (target: SaveTarget | null) => void;
  setSaveStatus: (status: ProjectStateExt['saveStatus']) => void;
  /** Marca o projeto como salvo, do jeito que estava em `from` (o estado que foi gravado no arquivo). */
  markProjectSaved: (from?: Store) => void;
  setSnapStep: (step: SnapStep) => void;
}

export type Store = ProjectState & ProjectStateExt & StoreActions;

/** Faixas marcadas na seleção pedida: a da timeline ou a do mixer (são separadas). */
function selectionOf(s: Pick<Store, 'selectedTrackIds' | 'mixerSelectedIds'>, scope: SelectionScope): string[] {
  return scope === 'mixer' ? s.mixerSelectedIds : s.selectedTrackIds;
}

/**
 * Faixa dos atalhos de faixa (mudo, solo, duplicar) e do Editar > Controle de volume: a do último
 * clique, com a seleção de onde ele foi. Clicou no mixer: o canal clicado e os marcados no mixer
 * (não a faixa marcada na timeline, que pode ser outra, como a Guia ou o Click no meio do show).
 * Nada marcado ali: null, e o atalho não faz nada.
 */
export function trackCommandTarget(
  s: Pick<Store, 'lastPickScope' | 'selectedTrackId' | 'mixerSelectAnchor'>,
): { id: string; scope: SelectionScope } | null {
  if (s.lastPickScope === 'mixer') return s.mixerSelectAnchor ? { id: s.mixerSelectAnchor, scope: 'mixer' } : null;
  return s.selectedTrackId ? { id: s.selectedTrackId, scope: 'timeline' } : null;
}

type OutputRules = Pick<Store, 'tracks' | 'masterOutputChannel' | 'masterOutputStereo' | 'magicRoutingActive' | 'outputChannelCount' | 'audioInterface' | 'audioInterfaceConnected'>;

/**
 * Faixas com a saída nova de `trackId`, ou null quando a regra não deixa (par que não começa em
 * ímpar, saída do timecode, timecode no Master ou numa saída já usada). Sem tela, para o grupo
 * aplicar a mesma regra a cada canal num passo só.
 */
function tracksWithOutput(s: OutputRules, trackId: string, channel: number, stereo: boolean): Track[] | null {
  const tc = s.tracks.find((t) => t.id === TIMECODE_TRACK_ID);
  // Master e "Sem Saída" não têm par estéreo
  const pair = stereo && channel > 0;
  if (isTimecodeTrackId(trackId)) {
    // o sinal de timecode é mono, nunca vai para o Master nem divide saída com a música
    if (pair) return null;
    const masterOuts = masterReservedOutputs({
      channel: s.masterOutputChannel, stereo: s.masterOutputStereo, magic: s.magicRoutingActive, outputCount: s.outputChannelCount,
      interfaceMissing: interfaceMissing(s.audioInterface, s.audioInterfaceConnected),
    });
    if (channel !== NO_OUTPUT && (channel <= 0 || usedOutputs(s.tracks, trackId, masterOuts).has(channel))) return null;
  } else if (pair && !isPairStart(channel)) {
    // pares estéreo só 1/2, 3/4, 5/6… (NO_OUTPUT = faixa desligada, não sai em lugar nenhum)
    return null;
  } else if (tc && tc.outputChannel > 0 && trackOutputs({ outputChannel: channel, outputStereo: pair }).includes(tc.outputChannel)) {
    return null;
  }
  return s.tracks.map((t) => {
    if (t.id !== trackId) return t;
    if (channel > 0) return { ...t, outputChannel: channel, outputStereo: pair };
    // Master ou Desligado: o MASTER por canal não diz nada e a tecla some. Ele sai daqui, senão
    // ficava escondido e voltava sozinho na próxima saída própria (a Guia ia ao PA sem ninguém
    // ligar o MASTER de novo). O LR mágico e a placa fora do ar não passam por aqui: guardam.
    const { alsoMaster: _gone, ...rest } = t;
    return { ...rest, outputChannel: channel, outputStereo: pair };
  });
}

/**
 * Quantas ações o Desfazer guarda.
 *
 * Antes era infinito e cada ação guarda uma cópia do projeto inteiro (faixas, clipes,
 * músicas, blocos). Medido num show de 40 músicas com 600 clipes: 83 KB por ação. Depois de
 * uma tarde editando, passava de 200 MB só de histórico, e o programa ia ficando lento até
 * travar. 300 ações cobrem um show inteiro com folga (o LyricsEditor usa 200 para as letras).
 */
export const HISTORY_LIMIT = 300;

let entrySeq = 0;
function newEntryId(): string {
  entrySeq += 1;
  return `pl-${Date.now().toString(36)}-${entrySeq}-${Math.random().toString(36).slice(2, 7)}`;
}

// Projetos antigos podiam ter músicas com a mesma identificação (importadas no mesmo instante),
// o que fazia a lista ser desenhada fora de ordem. A ordem salva é preservada.
function normalizePlaylist(playlist: PlaylistEntry[], order: string[]): { playlist: PlaylistEntry[]; playlistOrder: string[] } {
  const rank = new Map(order.map((id, i) => [id, i]));
  const sorted = [...playlist].sort((a, b) =>
    (rank.get(a.songId) ?? a.order ?? 0) - (rank.get(b.songId) ?? b.order ?? 0));
  const seenIds = new Set<string>();
  const seenSongs = new Set<string>();
  const fixed: PlaylistEntry[] = [];
  for (const p of sorted) {
    if (seenSongs.has(p.songId)) continue;
    seenSongs.add(p.songId);
    const id = p.id && !seenIds.has(p.id) ? p.id : newEntryId();
    seenIds.add(id);
    fixed.push({ ...p, id, order: fixed.length });
  }
  return { playlist: fixed, playlistOrder: fixed.map((p) => p.songId) };
}

// A playlist na ordem em que aparece na tela.
function orderedPlaylist(s: Pick<ProjectState, 'playlist' | 'playlistOrder'>): PlaylistEntry[] {
  const rank = new Map(s.playlistOrder.map((id, i) => [id, i]));
  return [...s.playlist].sort((a, b) => (rank.get(a.songId) ?? a.order) - (rank.get(b.songId) ?? b.order));
}

// Cada música guarda também o bloco a que pertence (usado pela área do músico).
function songsWithBlocks(songs: Song[], playlist: PlaylistEntry[]): Song[] {
  const blockOf = new Map(playlist.map((p) => [p.songId, p.blockId]));
  const differs = (sg: Song) => blockOf.has(sg.id) && (sg.blockId ?? null) !== (blockOf.get(sg.id) ?? null);
  return songs.some(differs) ? songs.map((sg) => (differs(sg) ? { ...sg, blockId: blockOf.get(sg.id) ?? null } : sg)) : songs;
}

// Depois de mexer na playlist ou nos blocos: cada música fica no bloco do cabeçalho logo acima,
// e os blocos ficam na ordem da lista, renumerados ("Bloco 01", "Bloco 02"...) pela posição.
function withBlocks(
  s: Pick<ProjectState, 'songs' | 'blocks'>,
  playlist: PlaylistEntry[],
  headers?: Map<string, string>,
): Pick<ProjectState, 'playlist' | 'playlistOrder' | 'songs' | 'blocks'> {
  const resolved = headers ? applyHeaders(playlist, headers) : resolveBlocks(playlist);
  return {
    playlist: resolved,
    playlistOrder: resolved.map((p) => p.songId),
    songs: songsWithBlocks(s.songs, resolved),
    blocks: orderBlocks(s.blocks, resolved),
  };
}

// Pasta nunca recebe áudio: devolve a trilha do instrumento dentro dela (criando a próxima da
// sequência, "Violão 3", quando as que existem já têm áudio nesta música).
function intoFolder(tracks: Track[], clips: AudioClip[], folderId: string, clip: AudioClip, instrument?: string | null) {
  const plan = instrumentTrackIn(tracks, clips, folderId, clip, instrument);
  if (!plan) return { tracks, trackId: folderId };
  if ('trackId' in plan) return { tracks, trackId: plan.trackId };
  const folder = tracks.find((t) => t.id === folderId);
  const id = `${folderId}-child-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const child: Track = {
    id, name: plan.create.name, type: 'audio', color: folder?.color ?? NEUTRAL_TRACK_COLOR,
    volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false,
    isSubgroup: false, parentId: folderId, children: [], height: 40, visible: true,
    outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0,
  };
  return {
    tracks: [...tracks.map((t) => (t.id === folderId ? { ...t, children: [...t.children, id] } : t)), child],
    trackId: id,
  };
}

// Clipes chegando de uma vez (colar, duplicar, click recriado, projeto antigo aberto): nenhum
// fica numa pasta. Cada um vai para a trilha do instrumento dentro dela, sem ficar por cima.
function placeOffFolders(tracks: Track[], existing: AudioClip[], incoming: AudioClip[]) {
  const folders = new Set(tracks.filter((t) => t.isSubgroup).map((t) => t.id));
  if (!incoming.some((c) => folders.has(c.trackId))) return { tracks, clips: incoming };
  let nextTracks = tracks;
  const placed: AudioClip[] = [];
  for (const c of incoming) {
    if (!folders.has(c.trackId)) { placed.push(c); continue; }
    const r = intoFolder(nextTracks, [...existing, ...placed, ...incoming], c.trackId, c);
    nextTracks = r.tracks;
    placed.push({ ...c, trackId: r.trackId });
  }
  return { tracks: nextTracks, clips: placed };
}

// Música com duas ou mais guias: a Guia vira pasta ("Guia 1", "Guia 2"...) na hora, sem esperar a
// próxima importação (abrir projeto, separar com IA, Enviar Para). Uma vez pasta, continua pasta.
function groupGuides(tracks: Track[], clips: AudioClip[]) {
  const guia = tracks.find((t) => t.id === 'track-guia');
  if (!guia) return { tracks, clips };
  const onGuia = clips.filter((c) => c.trackId === 'track-guia');
  if (onGuia.length === 0) return { tracks, clips };
  if (!guia.isSubgroup) {
    // duas guias são dois áudios ao mesmo tempo; um depois do outro (colado em sequência, cortado) é uma só
    const perSong = new Map<string, AudioClip[]>();
    for (const c of onGuia) perSong.set(c.songId, [...(perSong.get(c.songId) ?? []), c]);
    const together = (list: AudioClip[]) => {
      let end = -Infinity;
      for (const c of [...list].sort((x, y) => x.startTime - y.startTime)) {
        if (c.startTime < end - 0.05) return true;
        end = Math.max(end, c.startTime + clipPlayLength(c));
      }
      return false;
    };
    if (![...perSong.values()].some(together)) return { tracks, clips };
  }
  const asFolder = tracks.map((t) => (t.id === 'track-guia' && !t.isSubgroup
    ? { ...t, isSubgroup: true, type: 'subgroup' as const, children: t.children.filter((id) => tracks.some((x) => x.id === id && x.parentId === 'track-guia')) }
    : t));
  const others = clips.filter((c) => c.trackId !== 'track-guia');
  const fixed = placeOffFolders(asFolder, others, onGuia);
  const moved = new Map(fixed.clips.map((c) => [c.id, c]));
  return { tracks: fixed.tracks, clips: clips.map((c) => moved.get(c.id) ?? c) };
}

// Tira clipes e recalcula a duração das músicas que perderam algum.
function withoutClips(s: Store, toRemove: Set<string>) {
  const nextClips = s.clips.filter((c) => !toRemove.has(c.id));
  const touchedSongs = new Set(s.clips.filter((c) => toRemove.has(c.id)).map((c) => c.songId));
  const newDurations = new Map<string, number>();
  for (const songId of touchedSongs) {
    const songRemaining = nextClips.filter((c) => c.songId === songId);
    newDurations.set(
      songId,
      songRemaining.length > 0
        ? Math.max(0.1, ...songRemaining.map((c) => c.startTime + clipPlayLength(c)))
        : 0
    );
  }
  // fala do Maestro IA cujo áudio foi apagado sai junto (marcação e voz), no mesmo passo do desfazer
  const songs = s.songs.map((sg) => (newDurations.has(sg.id) ? { ...sg, duration: newDurations.get(sg.id)! } : sg));
  return {
    clips: nextClips,
    selectedClipIds: s.selectedClipIds.filter((id) => !toRemove.has(id)),
    songs: pruneNarrationLinks(songs, s.clips, nextClips),
    playlist: s.playlist.map((p) => (newDurations.has(p.songId) ? { ...p, duration: newDurations.get(p.songId)! } : p)),
  };
}

// Só o que o usuário edita entra no Desfazer; cursor, medidores e preferências de tela ficam de fora.
export function partializeHistory(state: Store) {
  return {
    projectName: state.projectName,
    tracks: state.tracks,
    userGroups: state.userGroups,
    clips: state.clips,
    songs: state.songs,
    blocks: state.blocks,
    playlist: state.playlist,
    playlistOrder: state.playlistOrder,
    shows: state.shows,
    activeShowId: state.activeShowId,
    defaultPlaylist: state.defaultPlaylist,
    timelineOrder: state.timelineOrder,
    lrMasterActive: state.lrMasterActive,
    // também desfazem: fader master, anti-clip do master, LR mágico (com os pans de antes dele) e volume igual
    masterVolume: state.masterVolume,
    masterAntiClip: state.masterAntiClip,
    masterOutputChannel: state.masterOutputChannel,
    masterOutputStereo: state.masterOutputStereo,
    masterOutputOff: state.masterOutputOff,
    magicRoutingActive: state.magicRoutingActive,
    prevOutputChannels: state.prevOutputChannels,
    levelMatch: state.levelMatch,
    levelMatchDb: state.levelMatchDb,
    levelMatchLufs: state.levelMatchLufs,
  };
}

export type HistoryState = ReturnType<typeof partializeHistory>;

const TRANSIENT_TRACK_KEYS = new Set<keyof Track>(['meterLevel', 'clipIndicator', 'clipPeak']);

function tracksEqual(a: Track[], b: Track[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    const keys = Object.keys(x) as Array<keyof Track>;
    if (keys.length !== Object.keys(y).length) return false;
    for (const k of keys) {
      if (!TRANSIENT_TRACK_KEYS.has(k) && x[k] !== y[k]) return false;
    }
  }
  return true;
}

export function historyEqual(a: HistoryState, b: HistoryState): boolean {
  for (const key of Object.keys(a) as Array<keyof HistoryState>) {
    if (key === 'tracks') {
      if (!tracksEqual(a.tracks, b.tracks)) return false;
    } else if (a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

// Aviso de "alteração não salva": compara o projeto com o do último salvamento. Vale o que entra
// no Desfazer, mais os mapas de letra (o produtor pode mandá-los pela rede) e as medidas do
// Controle de volume (a pessoa abriu a janela e esperou medir: sair sem salvar perde esse tempo).
export type ProjectSnapshot = {
  history: HistoryState;
  lyricMaps: ProjectState['lyricMaps'];
  lyricStyle?: ProjectState['lyricStyle'];
  musicianBook: ProjectState['musicianBook'];
  trackLoudness?: ProjectState['trackLoudness'] | null;
  trackLevelTargets?: ProjectState['trackLevelTargets'] | null;
  trackLevelOriginals?: ProjectState['trackLevelOriginals'] | null;
};

export function projectSnapshot(state: Store): ProjectSnapshot {
  return {
    history: partializeHistory(state), lyricMaps: state.lyricMaps, lyricStyle: state.lyricStyle ?? null, musicianBook: state.musicianBook,
    trackLoudness: state.trackLoudness ?? null, trackLevelTargets: state.trackLevelTargets ?? null,
    trackLevelOriginals: state.trackLevelOriginals ?? null,
  };
}

// Medidor e pico de clip mudam sozinhos tocando; uma faixa de projeto antigo pode nem ter esses campos.
function sameSavedTracks(a: Track[], b: Track[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    if (x === y) return true;
    for (const k of Object.keys(x) as Array<keyof Track>) {
      if (!TRANSIENT_TRACK_KEYS.has(k) && x[k] !== y[k]) return false;
    }
    for (const k of Object.keys(y) as Array<keyof Track>) {
      if (!(k in x) && !TRANSIENT_TRACK_KEYS.has(k) && y[k] !== undefined) return false;
    }
    return true;
  });
}

export function hasUnsavedChanges(state: Store): boolean {
  const saved = state.savedSnapshot;
  // projeto novo, nunca salvo: só tem o que perder depois de entrar alguma música
  if (!saved) return state.songs.length > 0 || state.clips.length > 0;
  if (state.lyricMaps !== saved.lyricMaps) return true;
  if ((state.lyricStyle ?? null) !== (saved.lyricStyle ?? null)) return true;
  if (state.musicianBook !== saved.musicianBook) return true;
  // snapshot antigo (sem as medidas): não acusa nada até o próximo salvamento
  if ('trackLoudness' in saved && (state.trackLoudness ?? null) !== (saved.trackLoudness ?? null)) return true;
  if ('trackLevelTargets' in saved && (state.trackLevelTargets ?? null) !== (saved.trackLevelTargets ?? null)) return true;
  if ('trackLevelOriginals' in saved && (state.trackLevelOriginals ?? null) !== (saved.trackLevelOriginals ?? null)) return true;
  const now = partializeHistory(state);
  for (const key of Object.keys(now) as Array<keyof HistoryState>) {
    if (key === 'tracks' ? !sameSavedTracks(now.tracks, saved.history.tracks) : now[key] !== saved.history[key]) return true;
  }
  return false;
}

/**
 * Reorganiza as faixas pelo nome dos arquivos (a cada importação e ao mexer num multigrupo).
 * Os multigrupos da pessoa entram no roteamento por palavra, acima das pastas de fábrica.
 */
function reconcileState(s: { tracks: Track[]; clips: AudioClip[]; userGroups?: UserGroup[] }): { tracks: Track[]; clips: AudioClip[] } {
        const groups = (s.userGroups ?? []).filter((g) => s.tracks.some((t) => t.id === g.id && t.isSubgroup));
        const routeByName = (name: string) => routeByNameWith(name, groups);

        const protectedIds = new Set(['track-guia', 'track-click', 'track-maestro']);
        const parents = s.tracks.filter((t) => t.isSubgroup);
        const normalize = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

        // a faixa Maestro IA (falas geradas) fica como está, com os áudios dela
        const fixedTracks = s.tracks.filter((t) => !t.parentId || t.isSubgroup || t.id === MAESTRO_IA_TRACK_ID);
        // as criadas pela pessoa também ficam, com os clipes que ela pôs nelas
        const customIds = customTrackIds(s.tracks);
        const customTracks = s.tracks.filter((t) => customIds.has(t.id));
        const prevChildByFullName = new Map<string, Track>();
        for (const t of s.tracks) {
          if (t.parentId && !t.isSubgroup && !customIds.has(t.id)) {
            prevChildByFullName.set(`${t.parentId}|${normalize(t.name)}`, t);
          }
        }

        // decide o destino final (subgrupo + nome de instrumento) de cada clipe
        // reclassifica tudo pelo nome do arquivo — ignora marca "manual" para desfazer bagunças antigas
        type Dest = { target: RoutingTarget; display: string } | 'guia' | 'click' | 'maestro';
        const destByClip = new Map<string, Dest>();
        for (const clip of s.clips) {
          if (isTimecodeTrackId(clip.trackId) || clip.trackId === MAESTRO_IA_TRACK_ID || customIds.has(clip.trackId)) continue;
          // mandado à mão para Guia, Click ou Maestro (ou para uma "Guia N" do grupo de Guias) fica lá
          const onTrack = s.tracks.find((t) => t.id === clip.trackId);
          const fixedRoot = protectedIds.has(clip.trackId) ? clip.trackId : onTrack?.parentId && protectedIds.has(onTrack.parentId) ? onTrack.parentId : null;
          if (clip.routingMethod === 'manual' && fixedRoot) {
            destByClip.set(clip.id, fixedRoot === 'track-guia' ? 'guia' : fixedRoot === 'track-click' ? 'click' : 'maestro');
            continue;
          }
          // faixa decidida pela pessoa (Confirmar da conferência ou nome aprendido): fica onde está
          if (keepsPersonRoute(clip) && onTrack) {
            if (fixedRoot) {
              destByClip.set(clip.id, fixedRoot === 'track-guia' ? 'guia' : fixedRoot === 'track-click' ? 'click' : 'maestro');
              continue;
            }
            if (onTrack.parentId && !onTrack.isSubgroup && !protectedIds.has(onTrack.id)) {
              destByClip.set(clip.id, { target: onTrack.parentId as RoutingTarget, display: onTrack.name.replace(/\s+\d+$/, '').trim() || 'Extra' });
              continue;
            }
          }
          const route = routeByName(clip.fileName) ?? routeByName(clip.name);
          if (route) {
            if (route.target === 'track-guia') { destByClip.set(clip.id, 'guia'); continue; }
            if (route.target === 'track-click') { destByClip.set(clip.id, 'click'); continue; }
            if (route.target === 'track-maestro') { destByClip.set(clip.id, 'maestro'); continue; }
            destByClip.set(clip.id, { target: route.target, display: route.instrumentName });
            continue;
          }
          // fallback: se o clipe já estava numa faixa filha válida (não é subgrupo nem fixa), preserva o nome
          const cur = s.tracks.find((t) => t.id === clip.trackId);
          if (cur && cur.parentId && !cur.isSubgroup && !protectedIds.has(cur.id)) {
            const prettyBase = cur.name.replace(/\s+\d+$/, '').trim() || 'Extra';
            destByClip.set(clip.id, { target: cur.parentId as RoutingTarget, display: prettyBase });
            continue;
          }
          destByClip.set(clip.id, { target: 'track-outros', display: 'Extra' });
        }

        // Música com mais de uma guia: a Guia vira pasta ("Guia 1", "Guia 2"...), no mesmo padrão
        // das outras. Uma vez pasta, continua pasta. A saída e o LR mágico seguem os da Guia.
        const guia = s.tracks.find((t) => t.id === 'track-guia');
        const guiasPorMusica = new Map<string, number>();
        for (const c of s.clips) {
          if (destByClip.get(c.id) === 'guia') guiasPorMusica.set(c.songId, (guiasPorMusica.get(c.songId) ?? 0) + 1);
        }
        const guiaPasta = !!guia && (guia.isSubgroup || [...guiasPorMusica.values()].some((n) => n > 1));
        if (guiaPasta) {
          for (const [clipId, dest] of destByClip) {
            if (dest === 'guia') destByClip.set(clipId, { target: 'track-guia', display: 'Guia' });
          }
        }

        // numera por música: na mesma música, 1º violão vira "Violão 1", 2º "Violão 2" etc
        const clipsBySong = new Map<string, AudioClip[]>();
        for (const c of s.clips) {
          const arr = clipsBySong.get(c.songId) ?? [];
          arr.push(c); clipsBySong.set(c.songId, arr);
        }
        // Trilha criada pela pessoa com nome da sequência ("Violão 2") faz parte dela: recebe o 2º
        // violão da música quando está livre nela, e a numeração segue em "Violão 3", "Violão 4"...
        // Ocupada nessa música (a pessoa pôs um áudio nela), o número é pulado.
        const customBySlot = new Map<string, Track>();
        for (const t of customTracks) customBySlot.set(`${t.parentId}|${normalize(t.name)}`, t);
        const busyCustom = new Set(s.clips.filter((c) => customIds.has(c.trackId)).map((c) => `${c.songId}|${c.trackId}`));
        const maxNByKey = new Map<string, number>();
        const displayByKey = new Map<string, string>();
        const assignmentByClip = new Map<string, { key: string; n: number }>();
        for (const [, songClips] of clipsBySong) {
          const counts = new Map<string, number>();
          for (const c of songClips) {
            const dest = destByClip.get(c.id);
            if (!dest || dest === 'guia' || dest === 'click' || dest === 'maestro') continue;
            const base = normalize(dest.display);
            const key = `${dest.target}|${base}`;
            if (!displayByKey.has(key)) displayByKey.set(key, dest.display);
            const display = displayByKey.get(key)!;
            let n = counts.get(key) ?? 0;
            let slot: Track | undefined;
            do {
              n++;
              slot = customBySlot.get(`${dest.target}|${normalize(`${display} ${n}`)}`);
            } while (slot && busyCustom.has(`${c.songId}|${slot.id}`));
            if (slot) busyCustom.add(`${c.songId}|${slot.id}`);
            counts.set(key, n);
            if (n > (maxNByKey.get(key) ?? 0)) maxNByKey.set(key, n);
            assignmentByClip.set(c.id, { key, n });
          }
        }

        // cria as faixas filhas: uma por (grupo, instrumento, número)
        const newChildTracks: Track[] = [];
        const trackIdByKeyN = new Map<string, string>();
        let seq = 0;
        const now = Date.now();
        for (const [key, max] of maxNByKey) {
          const target = key.split('|')[0];
          const parent = s.tracks.find((p) => p.id === target);
          const display = displayByKey.get(key) ?? 'Extra';
          for (let n = 1; n <= max; n++) {
            seq++;
            const fullName = `${display} ${n}`;
            const normName = normalize(fullName);
            const slot = customBySlot.get(`${target}|${normName}`);
            if (slot) {
              trackIdByKeyN.set(`${key}|${n}`, slot.id);
              continue;
            }
            const prev = prevChildByFullName.get(`${target}|${normName}`);
            const id = prev?.id ?? `${target}-child-${now}-${seq}`;
            newChildTracks.push({
              id,
              name: fullName,
              type: 'audio',
              color: prev?.color ?? parent?.color ?? NEUTRAL_TRACK_COLOR,
              volume: prev?.volume ?? 0.8,
              pan: prev?.pan ?? 0,
              mute: prev?.mute ?? false,
              solo: prev?.solo ?? false,
              antiClip: prev?.antiClip ?? false,
              isSubgroup: false,
              parentId: target,
              children: [],
              height: prev?.height ?? 40,
              visible: true,
              outputChannel: prev?.outputChannel ?? 0,
              outputStereo: prev?.outputStereo,
              alsoMaster: prev?.alsoMaster,
              meterLevel: 0,
              clipIndicator: false,
              clipPeak: 0,
            });
            trackIdByKeyN.set(`${key}|${n}`, id);
          }
        }

        // reaponta cada clipe para a nova faixa
        const newClips = s.clips.map((c) => {
          const dest = destByClip.get(c.id);
          let newId = c.trackId;
          if (dest === 'guia') newId = 'track-guia';
          else if (dest === 'click') newId = 'track-click';
          else if (dest === 'maestro') newId = 'track-maestro';
          else {
            const a = assignmentByClip.get(c.id);
            if (a) newId = trackIdByKeyN.get(`${a.key}|${a.n}`) ?? c.trackId;
          }
          if (newId === c.trackId) return c;
          return {
            ...c,
            trackId: newId,
            ...(c.routingMethod !== 'manual' ? { routingMethod: 'name' as const, routingConfidence: 1 } : {}),
          };
        });

        // monta os subgrupos com os filhos novos
        const childrenByParent = new Map<string, string[]>();
        for (const ch of newChildTracks) {
          if (!ch.parentId) continue;
          const arr = childrenByParent.get(ch.parentId) ?? [];
          arr.push(ch.id);
          childrenByParent.set(ch.parentId, arr);
        }
        const finalFixed = fixedTracks.map((t) => {
          if (t.id === 'track-guia' && guiaPasta) {
            return { ...t, isSubgroup: true, type: 'subgroup' as const, children: mergeCustomChildren(t.children, childrenByParent.get(t.id) ?? [], customIds) };
          }
          // faixa que não é pasta só guarda subfaixa que ainda existe (ex.: o Maestro IA)
          if (!t.isSubgroup) {
            if (t.children.length === 0) return t;
            const kept = t.children.filter((id) => id === MAESTRO_IA_TRACK_ID || customIds.has(id));
            return kept.length === t.children.length ? t : { ...t, children: kept };
          }
          return { ...t, children: mergeCustomChildren(t.children, childrenByParent.get(t.id) ?? [], customIds) };
        });

        // última linha de defesa: nenhum clipe pode terminar apontando para um subgrupo (pasta)
        // (vai para a trilha do instrumento dentro dela, na sequência, sem ficar por cima de outro)
        const subgroupIds = new Set(parents.map((p) => p.id));
        if (guiaPasta) subgroupIds.add('track-guia');
        let allTracks = [...finalFixed, ...newChildTracks, ...customTracks];
        const guardedClips = [...newClips];
        for (let i = 0; i < guardedClips.length; i++) {
          const c = guardedClips[i];
          if (!subgroupIds.has(c.trackId)) continue;
          const placed = intoFolder(allTracks, guardedClips, c.trackId, c);
          allTracks = placed.tracks;
          guardedClips[i] = { ...c, trackId: placed.trackId };
        }

        return { tracks: withTimecodeFirst(allTracks), clips: guardedClips };
}

// withPanelScope: dentro de uma parte da tela escondida (Modo Show), os seletores devolvem o
// último valor e não redesenham nada (src/lib/panelScope.ts). Fora dela, é o hook de sempre.
export const useStore = withPanelScope(create<Store>()(
  temporal(
    (set, get) => ({
      ...INITIAL_STATE,

      setProjectName: (name) => set({ projectName: name }),
      setLyricMaps: (maps) => set({ lyricMaps: maps }),
      setLyricStyle: (style) => set({ lyricStyle: style ?? null }),

      applyMusicianChange: (change) => set((s) => {
        let book = s.musicianBook;
        if (change.book && !book) book = { id: change.book.id, accounts: [], removed: [] };
        const acc = change.account;
        if (!acc) return book === s.musicianBook ? s : { musicianBook: book };
        if (!book) book = { id: crypto.randomUUID(), accounts: [], removed: [] };
        if (book.removed.includes(acc.id)) return s;
        const exists = book.accounts.some((a) => a.id === acc.id);
        return {
          musicianBook: {
            ...book,
            accounts: exists ? book.accounts.map((a) => (a.id === acc.id ? acc : a)) : [...book.accounts, acc],
          },
        };
      }),
      setMusicianStatus: (accountId, status) => set((s) => {
        const book = s.musicianBook;
        if (!book) return s;
        const at = new Date().toISOString();
        return { musicianBook: { ...book, accounts: book.accounts.map((a) => (a.id === accountId ? { ...a, status, updatedAt: at } : a)) } };
      }),
      resetMusicianPassword: (accountId) => set((s) => {
        const book = s.musicianBook;
        if (!book) return s;
        const at = new Date().toISOString();
        return {
          musicianBook: {
            ...book,
            accounts: book.accounts.map((a) => (a.id === accountId ? { ...a, passwordHash: null, remember: [], updatedAt: at } : a)),
          },
        };
      }),
      removeMusicianAccount: (accountId) => set((s) => {
        const book = s.musicianBook;
        if (!book) return s;
        return { musicianBook: { ...book, accounts: book.accounts.filter((a) => a.id !== accountId), removed: [...book.removed, accountId] } };
      }),
      disconnectMusician: (accountId) => set((s) => {
        const book = s.musicianBook;
        if (!book) return s;
        const at = new Date().toISOString();
        return {
          musicianBook: {
            ...book,
            accounts: book.accounts.map((a) => (a.id === accountId
              ? { ...a, remember: [], dropped: [...new Set([...(a.dropped ?? []), ...a.remember])].slice(-20), disconnectedAt: at, updatedAt: at }
              : a)),
          },
        };
      }),
      // escolher uma faixa na timeline faz os atalhos de faixa valerem para a seleção dela
      selectTrack: (id) => set(id
        ? { selectedTrackId: id, selectedTrackIds: [id], lastPickScope: 'timeline' }
        : { selectedTrackId: null, selectedTrackIds: [] }),
      pickTrack: (id, mode, order) => set((s) => {
        const next = nextTrackSelection(s.selectedTrackIds, s.selectedTrackId, id, mode, order);
        return { selectedTrackIds: next.ids, selectedTrackId: next.anchor, lastPickScope: 'timeline' };
      }),
      pickMixerChannel: (id, mode, order) => set((s) => {
        const next = nextTrackSelection(s.mixerSelectedIds, s.mixerSelectAnchor, id, mode, order);
        // a mesma seleção de agora: nada muda e o mixer não redesenha
        if (next.anchor === s.mixerSelectAnchor && sameSelection(next.ids, s.mixerSelectedIds)) {
          return s.lastPickScope === 'mixer' ? s : { lastPickScope: 'mixer' };
        }
        return { mixerSelectedIds: next.ids, mixerSelectAnchor: next.anchor, lastPickScope: 'mixer' };
      }),
      clearMixerSelection: () => set((s) => (s.mixerSelectedIds.length === 0 && !s.mixerSelectAnchor
        ? s
        : { mixerSelectedIds: [], mixerSelectAnchor: null })),
      selectSong: (id) => set((s) => {
        if (id === s.selectedSongId || s.transport.isPlaying) return { selectedSongId: id };
        // trocar de música parada/pausada leva o cursor para o início da nova música
        return {
          selectedSongId: id,
          transport: { ...s.transport, isPaused: false, currentTime: 0, songProgress: 0, cursorSongId: id },
        };
      }),
      selectClip: (id, additive) => set((s) => {
        // sem seleção, não troca a referência: evita redesenhar a timeline no clique na grade vazia
        if (!id) return s.selectedClipIds.length === 0 ? {} : { selectedClipIds: [] };
        const clip = s.clips.find((c) => c.id === id);
        const groupMembers = clip?.groupId
          ? s.clips.filter((c) => c.songId === clip.songId && c.groupId === clip.groupId).map((c) => c.id)
          : [id];
        const isSelected = additive && groupMembers.some((m) => s.selectedClipIds.includes(m));
        const next = !additive
          ? groupMembers
          : isSelected
            ? s.selectedClipIds.filter((c) => !groupMembers.includes(c))
            : [...new Set([...s.selectedClipIds, ...groupMembers])];
        // a mesma seleção de agora (clique de novo no clipe já selecionado): nada muda e a timeline
        // não redesenha
        return sameSelection(next, s.selectedClipIds) ? s : { selectedClipIds: next };
      }),
      selectClips: (ids) => set((s) => {
        // Expande seleção para todos os membros de grupos aos quais os clipes pertençam
        let next = ids;
        if (ids.length > 0) {
          const targetClips = s.clips.filter((c) => ids.includes(c.id));
          const groupIds = new Set(targetClips.map((c) => c.groupId).filter(Boolean));
          if (groupIds.size > 0) {
            const allIds = new Set(ids);
            for (const c of s.clips) {
              if (c.groupId && groupIds.has(c.groupId)) allIds.add(c.id);
            }
            next = Array.from(allIds);
          }
        }
        // O retângulo de seleção chama a cada movimento do mouse: com a mesma seleção de agora,
        // devolve o estado como está (ninguém é avisado, nada redesenha, nada entra no Desfazer).
        return sameSelection(next, s.selectedClipIds) ? s : { selectedClipIds: next };
      }),
      groupClips: (clipIds) => set((s) => {
        if (clipIds.length < 2) return s;
        const newGroupId = 'grp-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6);
        const targetSet = new Set(clipIds);
        return {
          clips: s.clips.map((c) => targetSet.has(c.id) ? { ...c, groupId: newGroupId } : c),
          selectedClipIds: Array.from(targetSet),
        };
      }),
      ungroupClips: (clipIds) => set((s) => {
        if (clipIds.length === 0) return s;
        const targetSet = new Set(clipIds);
        const affectedGroups = new Set(
          s.clips.filter((c) => targetSet.has(c.id) && c.groupId).map((c) => c.groupId!)
        );
        if (affectedGroups.size === 0) return s;
        return {
          clips: s.clips.map((c) => (c.groupId && affectedGroups.has(c.groupId)) ? { ...c, groupId: undefined } : c),
        };
      }),
      updateClips: (updates) => set((s) => {
        if (updates.length === 0) return s;
        const map = new Map(updates.map((u) => [u.id, u.patch]));
        const clips = s.clips.map((c) => {
          const patch = map.get(c.id);
          if (!patch) return c;
          return patchClip(c, patch);
        });
        const touched = new Set(clips.filter((c) => map.has(c.id)).map((c) => c.songId));
        const ends = new Map<string, number>();
        for (const c of clips) {
          if (!touched.has(c.songId)) continue;
          ends.set(c.songId, Math.max(ends.get(c.songId) ?? 0, c.startTime + clipPlayLength(c)));
        }
        // Áudio de uma fala do Maestro IA arrastado junto com a seleção (Cmd+A e arrastar): a
        // marcação da fala anda o mesmo tanto, senão o áudio e a marcação se separavam.
        // Só quando é mudança de lugar (corte do começo também mexe no trimStart: esse não leva).
        const moved = new Map<string, number>();
        for (const c of s.clips) {
          const patch = map.get(c.id);
          if (patch?.startTime !== undefined && patch.trimStart === undefined && Math.abs(patch.startTime - c.startTime) > 1e-6) {
            moved.set(c.id, patch.startTime - c.startTime);
          }
        }
        const shiftNarrations = (sg: Song): Song => {
          if (!moved.size || !sg.narrations?.some((n) => n.clipId && moved.has(n.clipId))) return sg;
          return {
            ...sg,
            narrations: sortedNarrations(sg.narrations.map((n) => {
              const d = n.clipId ? moved.get(n.clipId) : undefined;
              return d === undefined ? n : { ...n, start: Math.max(0, n.start + d), end: Math.max(0, n.end + d) };
            })),
          };
        };
        return {
          clips,
          songs: s.songs.map((sg) => shiftNarrations(ends.has(sg.id) ? { ...sg, duration: ends.get(sg.id)! } : sg)),
          playlist: s.playlist.map((p) => ends.has(p.songId) ? { ...p, duration: ends.get(p.songId)! } : p),
        };
      }),
      trimClips: (trims) => set((s) => {
        const byId = new Map(trims.map((t) => [t.id, t.trimEnd]));
        const clips = s.clips.map((c) => {
          const t = byId.get(c.id);
          if (t === undefined) return c;
          return { ...c, trimEnd: Math.max(0, Math.min(c.duration - 0.05, t)) };
        });
        const touched = new Set(clips.filter((c) => byId.has(c.id)).map((c) => c.songId));
        const ends = new Map<string, number>();
        for (const c of clips) {
          if (!touched.has(c.songId)) continue;
          ends.set(c.songId, Math.max(ends.get(c.songId) ?? 0, c.startTime + clipPlayLength(c)));
        }
        return {
          clips,
          songs: s.songs.map((sg) => ends.has(sg.id) ? { ...sg, duration: ends.get(sg.id)! } : sg),
          playlist: s.playlist.map((p) => ends.has(p.songId) ? { ...p, duration: ends.get(p.songId)! } : p),
        };
      }),
      selectBlock: (id) => set({ selectedBlockId: id }),

      toggleMute: (trackId) => set((s) => ({ tracks: s.tracks.map((t) => t.id === trackId ? { ...t, mute: !t.mute } : t) })),
      toggleSolo: (trackId) => set((s) => isTimecodeTrackId(trackId) ? s : ({ tracks: s.tracks.map((t) => t.id === trackId ? { ...t, solo: !t.solo } : t) })),
      clearAllSolos: () => set((s) => {
        if (!s.tracks.some((t) => t.solo) && !s.clips.some((c) => c.solo)) return s;
        return {
          tracks: s.tracks.map((t) => (t.solo ? { ...t, solo: false } : t)),
          clips: s.clips.map((c) => (c.solo ? { ...c, solo: false } : c)),
        };
      }),
      // Anti-clip do canal: liga/desliga o limitador de pico em -0,1 dBFS (audioEngine). Ao ligar,
      // apaga o indicador de clip: dali em diante o canal não passa do teto.
      toggleAntiClip: (trackId) => set((s) => isTimecodeTrackId(trackId) ? s : ({
        tracks: s.tracks.map((t) => {
          if (t.id !== trackId) return t;
          return t.antiClip ? { ...t, antiClip: false } : { ...t, antiClip: true, clipIndicator: false, clipPeak: 0 };
        }),
      })),

      setVolume: (trackId, volume) => set((s) => ({ tracks: s.tracks.map((t) => t.id === trackId && !t.faderLocked ? { ...t, volume: Math.max(0, Math.min(1.5, volume)) } : t) })),
      setPan: (trackId, pan) => set((s) => ({ tracks: s.tracks.map((t) => t.id === trackId ? { ...t, pan: Math.max(-1, Math.min(1, pan)) } : t) })),
      setTrackColor: (trackId, color) => set((s) => ({ tracks: s.tracks.map((t) => t.id === trackId ? { ...t, color } : t) })),
      setVolumeLinked: (trackId, volume, absolute = false, scope = 'timeline') => set((s) => {
        const ids = linkedTrackIds(selectionOf(s, scope), trackId);
        // no mixer o grupo mantém a diferença entre os canais (para inteiro no topo ou no fundo)
        const next = absolute
          ? new Map(s.tracks.filter((t) => ids.includes(t.id) && !t.faderLocked).map((t) => [t.id, Math.max(0, Math.min(1.5, volume))]))
          : scope === 'mixer' ? groupVolumes(s.tracks, ids, trackId, volume) : linkedVolumes(s.tracks, ids, trackId, volume);
        if (next.size === 0) return {};
        return { tracks: s.tracks.map((t) => next.has(t.id) && next.get(t.id) !== t.volume ? { ...t, volume: next.get(t.id)! } : t) };
      }),
      setPanLinked: (trackId, pan, absolute = false, scope = 'timeline') => set((s) => {
        const ids = linkedTrackIds(selectionOf(s, scope), trackId);
        const clicked = s.tracks.find((t) => t.id === trackId);
        if (!clicked) return {};
        const clamp = (v: number) => Math.max(-1, Math.min(1, Math.round(v * 1000) / 1000));
        const delta = clamp(pan) - clicked.pan;
        return {
          tracks: s.tracks.map((t) => ids.includes(t.id) && !isTimecodeTrackId(t.id)
            ? { ...t, pan: t.id === trackId || absolute ? clamp(pan) : clamp(t.pan + delta) }
            : t),
        };
      }),
      toggleMuteLinked: (trackId, scope = 'timeline') => set((s) => {
        const ids = linkedTrackIds(selectionOf(s, scope), trackId);
        const clicked = s.tracks.find((t) => t.id === trackId);
        if (!clicked) return {};
        const mute = !clicked.mute;
        return { tracks: s.tracks.map((t) => ids.includes(t.id) ? { ...t, mute } : t) };
      }),
      toggleSoloLinked: (trackId, scope = 'timeline') => set((s) => {
        if (isTimecodeTrackId(trackId)) return s;
        const ids = linkedTrackIds(selectionOf(s, scope), trackId);
        const clicked = s.tracks.find((t) => t.id === trackId);
        if (!clicked) return {};
        const solo = !clicked.solo;
        return { tracks: s.tracks.map((t) => ids.includes(t.id) && !isTimecodeTrackId(t.id) ? { ...t, solo } : t) };
      }),
      toggleAntiClipLinked: (trackId, scope = 'timeline') => set((s) => {
        if (isTimecodeTrackId(trackId)) return s;
        const ids = linkedTrackIds(selectionOf(s, scope), trackId);
        const clicked = s.tracks.find((t) => t.id === trackId);
        if (!clicked) return {};
        const on = !clicked.antiClip;
        return {
          tracks: s.tracks.map((t) => {
            if (!ids.includes(t.id) || isTimecodeTrackId(t.id)) return t;
            return on ? { ...t, antiClip: true, clipIndicator: false, clipPeak: 0 } : { ...t, antiClip: false };
          }),
        };
      }),
      setOutputChannelLinked: (trackId, channel, stereo = false, scope = 'timeline') => set((s) => {
        // a clicada primeiro; as outras seguem com as mesmas regras de cada uma (o timecode não
        // entra num grupo de música). Tudo numa mudança só: um passo no Desfazer, mesmo quando a
        // clicada já estava nessa saída e só as outras mudam.
        const ids = isTimecodeTrackId(trackId)
          ? [trackId]
          : [trackId, ...linkedTrackIds(selectionOf(s, scope), trackId).filter((id) => id !== trackId && !isTimecodeTrackId(id))];
        let tracks = s.tracks;
        for (const id of ids) tracks = tracksWithOutput({ ...s, tracks }, id, channel, stereo) ?? tracks;
        return tracks === s.tracks ? s : { tracks };
      }),
      setAlsoMasterLinked: (trackId, on, scope = 'timeline') => set((s) => {
        if (isTimecodeTrackId(trackId)) return s;
        // a clicada e as marcadas que têm saída própria; o timecode, as trilhas de dentro (tocam pela
        // pasta) e os canais no Master ou desligados ficam como estão
        const ids = linkedTrackIds(selectionOf(s, scope), trackId);
        let changed = false;
        const tracks = s.tracks.map((t) => {
          if (!ids.includes(t.id) || isTimecodeTrackId(t.id) || t.parentId || t.outputChannel <= 0 || trackAlsoMaster(t) === on) return t;
          changed = true;
          return { ...t, alsoMaster: on };
        });
        return changed ? { tracks } : s;
      }),
      setTrackColorLinked: (trackId, color, scope = 'timeline') => set((s) => {
        const ids = linkedTrackIds(selectionOf(s, scope), trackId);
        return { tracks: s.tracks.map((t) => ids.includes(t.id) ? { ...t, color } : t) };
      }),
      renameTrack: (trackId, name) => set((s) => ({
        tracks: s.tracks.map((t) => t.id === trackId ? { ...t, name: name.trim() || t.name } : t),
      })),
      moveTrackToFolder: (trackId, targetFolderId) => set((s) => {
        const track = s.tracks.find((t) => t.id === trackId);
        if (!track || track.isSubgroup) return s;
        const oldParentId = track.parentId;
        if (oldParentId === targetFolderId) return s;

        return {
          tracks: s.tracks.map((t) => {
            if (t.id === trackId) {
              return { ...t, parentId: targetFolderId };
            }
            if (oldParentId && t.id === oldParentId) {
              return { ...t, children: t.children.filter((cid) => cid !== trackId) };
            }
            if (targetFolderId && t.id === targetFolderId) {
              return { ...t, children: t.children.includes(trackId) ? t.children : [...t.children, trackId] };
            }
            return t;
          }),
        };
      }),
      setOutputChannel: (trackId, channel, stereo = false) => set((s) => {
        const tracks = tracksWithOutput(s, trackId, channel, stereo);
        return tracks ? { tracks } : s;
      }),
      toggleFaderLock: (trackId) => set((s) => ({ tracks: s.tracks.map((t) => t.id === trackId ? { ...t, faderLocked: !t.faderLocked } : t) })),
      // Altura individual da faixa (base 40px, antes do zoom vertical global ser aplicado).
      setTrackHeight: (trackId, height) => set((s) => ({
        tracks: s.tracks.map((t) => t.id === trackId ? { ...t, height: Math.max(24, Math.min(160, Math.round(height))) } : t),
      })),
      setOutputChannelCount: (count) => set((s) => (s.outputChannelCount === count ? s : { outputChannelCount: count })),

      addChildTrack: (parentId, name, childId) => {
        const id = childId || `track-${Date.now()}`;
        const parent = get().tracks.find((t) => t.id === parentId);
        set((s) => ({
          tracks: [
            ...s.tracks.map((t) => t.id === parentId ? { ...t, children: [...t.children, id] } : t),
            {
              id, name, type: 'audio' as const, color: parent?.color ?? NEUTRAL_TRACK_COLOR,
              volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false,
              isSubgroup: false, parentId, children: [], height: 40, visible: true,
              outputChannel: 0, meterLevel: 0, clipIndicator: false, clipPeak: 0,
            },
          ],
        }));
      },

      createTrack: (anchorTrackId, name) => {
        const s = get();
        const place = newTrackPlace(s.tracks, anchorTrackId);
        if (!place) return null;
        const parent = s.tracks.find((t) => t.id === place.parentId);
        const id = `${place.parentId}-nova-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        const track: Track = {
          id, name: uniqueTrackName(s.tracks, place.parentId, name), type: 'audio', color: parent?.color ?? NEUTRAL_TRACK_COLOR,
          volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false,
          isSubgroup: false, parentId: place.parentId, children: [], height: 40, visible: true,
          outputChannel: 0, custom: true, meterLevel: 0, clipIndicator: false, clipPeak: 0,
        };
        set((st) => ({
          tracks: [
            ...st.tracks.map((t) => {
              if (t.id !== place.parentId) return t;
              const children = [...t.children];
              children.splice(Math.min(place.index, children.length), 0, id);
              return { ...t, children };
            }),
            track,
          ],
          selectedTrackId: id,
          selectedTrackIds: [id],
          lastPickScope: 'timeline',
        }));
        return id;
      },
      duplicateTrack: (trackId) => {
        const s = get();
        const track = s.tracks.find((t) => t.id === trackId);
        const parent = track?.parentId ? s.tracks.find((t) => t.id === track.parentId) : undefined;
        if (!track || !canDeleteTrack(track) || !parent?.isSubgroup) return null;
        const id = `${parent.id}-copia-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        // Duplicar copia só a trilha (nome na sequência, cor, volume, pan e saída): ela nasce
        // vazia. Os áudios ficam só na original.
        const copy: Track = {
          ...track, id, name: duplicateTrackName(s.tracks, parent.id, track.name), children: [],
          custom: true, meterLevel: 0, clipIndicator: false, clipPeak: 0,
        };
        set((st) => ({
          tracks: [
            ...st.tracks.map((t) => {
              if (t.id !== parent.id) return t;
              const at = t.children.indexOf(trackId);
              const children = [...t.children];
              children.splice(at < 0 ? children.length : at + 1, 0, id);
              return { ...t, children };
            }),
            copy,
          ],
          selectedTrackId: id,
          selectedTrackIds: [id],
          lastPickScope: 'timeline',
        }));
        return id;
      },
      reorderChildTrack: (trackId, slot) => set((s) => {
        const track = s.tracks.find((t) => t.id === trackId);
        const parent = track?.parentId ? s.tracks.find((t) => t.id === track.parentId) : undefined;
        if (!track || !parent?.isSubgroup) return s;
        const children = reorderChildren(parent.children, trackId, slot);
        if (children === parent.children) return s;
        return { tracks: s.tracks.map((t) => (t.id === parent.id ? { ...t, children } : t)) };
      }),
      reorderTopTrack: (trackId, slot) => set((s) => {
        // a lista como está na tela: só as faixas de topo que existem
        const shown = routableTrackIds(s.tracks).filter((id) => s.tracks.some((t) => t.id === id && !t.parentId));
        const next = reorderChildren(shown, trackId, slot);
        if (next === shown) return s;
        const tracks = withTopOrder(s.tracks, shown, next);
        return tracks === s.tracks ? s : { tracks };
      }),
      deleteTrack: (trackId) => set((s) => {
        const track = s.tracks.find((t) => t.id === trackId);
        if (!canDeleteTrack(track)) return s;
        const gone = new Set(s.clips.filter((c) => c.trackId === trackId).map((c) => c.id));
        return {
          ...withoutClips(s, gone),
          tracks: s.tracks
            .filter((t) => t.id !== trackId)
            .map((t) => (t.children.includes(trackId) ? { ...t, children: t.children.filter((id) => id !== trackId) } : t)),
          selectedTrackId: s.selectedTrackId === trackId ? null : s.selectedTrackId,
          selectedTrackIds: s.selectedTrackIds.filter((x) => x !== trackId),
        };
      }),

      setPlayFlow: (flow) => set((s) => {
        if (flow === 'uma-uma') {
          return { transport: { ...s.transport, playFlow: flow, nextSongId: null, nextSongCountdown: 0 } };
        }
        const curId = s.transport.currentSongId ?? s.selectedSongId ?? s.playlist[0]?.songId ?? null;
        const nextId = computeNextSongId(curId, s.playlist, s.playlistOrder, flow);
        return { transport: { ...s.transport, playFlow: flow, nextSongId: nextId } };
      }),
      cyclePlayFlow: () => set((s) => {
        const flows: PlayFlow[] = ['continuo', 'bloco', 'uma-uma'];
        const idx = flows.indexOf(s.transport.playFlow);
        const nextFlow = flows[(idx + 1) % 3];
        if (nextFlow === 'uma-uma') {
          return { transport: { ...s.transport, playFlow: nextFlow, nextSongId: null, nextSongCountdown: 0 } };
        }
        const curId = s.transport.currentSongId ?? s.selectedSongId ?? s.playlist[0]?.songId ?? null;
        const nextId = computeNextSongId(curId, s.playlist, s.playlistOrder, nextFlow);
        return { transport: { ...s.transport, playFlow: nextFlow, nextSongId: nextId } };
      }),

      play: () => set((s) => {
        if (s.transport.isPlaying) return s;
        const songId = s.selectedSongId ?? s.playlist[0]?.songId ?? null;
        return { transport: { ...s.transport, isPlaying: true, isPaused: false, isStopped: false, currentSongId: songId } };
      }),
      pause: (time) => set((s) => ({
        transport: { ...s.transport, isPlaying: false, isPaused: true, isStopped: false, currentTime: time, cursorSongId: s.transport.currentSongId },
      })),
      stop: (returnTo = 0) => set((s) => ({
        transport: {
          ...s.transport, isPlaying: false, isPaused: false, isStopped: true,
          currentTime: returnTo, songProgress: 0, nextSongCountdown: 0, cursorSongId: s.transport.currentSongId,
        },
      })),
      setBpm: (bpm) => set((s) => ({ transport: { ...s.transport, bpm } })),
      // parado, o cursor é sempre o da música selecionada; tocando, o motor é quem manda nele
      // parado, o cursor é da música que a timeline mostra: a selecionada, senão a primeira da lista
      setCurrentTime: (time) => set((s) => ({ transport: { ...s.transport, currentTime: time, ...(s.transport.isPlaying ? {} : { cursorSongId: s.selectedSongId ?? s.playlist[0]?.songId ?? null }) } })),
      setSongProgress: (progress) => set((s) => ({ transport: { ...s.transport, songProgress: progress } })),
      setNextSongCountdown: (seconds) => set((s) => ({ transport: { ...s.transport, nextSongCountdown: seconds } })),
      setPlaybackTick: (time, progress, countdown) => set((s) => ({
        transport: { ...s.transport, currentTime: time, songProgress: progress, nextSongCountdown: countdown },
      })),
      setNextSong: (songId) => set((s) => ({ transport: { ...s.transport, nextSongId: songId } })),

      toggleMixer: () => set((s) => ({ mixerVisible: !s.mixerVisible })),
      togglePlaylist: () => set((s) => ({ playlistVisible: !s.playlistVisible })),
      toggleTimeline: () => set((s) => ({ timelineVisible: !s.timelineVisible })),
      toggleTimelineLocked: () => set((s) => ({ timelineLocked: !s.timelineLocked })),
      setRecordingMaestro: (rec) => set({ recordingMaestro: rec }),
      togglePlaylistMaximized: () => set((s) => ({ playlistMaximized: !s.playlistMaximized })),
      setMixerHeight: (height) => set({ mixerHeight: height }),
      setZoomH: (zoom) => set({ zoomH: Math.max(1, Math.min(500, zoom)) }),
      setZoomV: (zoom) => set({ zoomV: Math.max(0.3, Math.min(4, zoom)) }),
      setTrackHeaderWidth: (width) => set({ trackHeaderWidth: Math.max(120, Math.min(400, Math.round(width))) }),


      setSaveDialogOpen: (v) => set({ saveDialogOpen: v }),
      setOpenDialogOpen: (v) => set({ openDialogOpen: v }),
      setAudioDeviceDialogOpen: (v) => set({ audioDeviceDialogOpen: v }),
      setBounceDialogOpen: (v) => set({ bounceDialogOpen: v }),
      setMissingAudioProject: (project) => set({ missingAudioProject: project }),

      setSaveTarget: (target) => set({ saveTarget: target }),
      setSaveStatus: (status) => set({ saveStatus: status }),
      markProjectSaved: (from) => set({ savedSnapshot: projectSnapshot(from ?? get()) }),
      setSnapStep: (step) => set({ snapStep: step }),

      applyLoadedProject: (manifest, sources, target) => {
        get().loadProject(manifest);
        // recém-aberto: igual ao arquivo, nada a salvar
        set({ saveTarget: target ?? null, savedSnapshot: projectSnapshot(get()) });
        for (const c of get().clips) {
          const src = sources.get(c.id);
          if (src) registerClipSource(c.id, c.songId, src);
        }
        // pads do Modo Show e outras partes de fora do estado principal
        projectExtras().forEach((x) => x.loaded(manifest as unknown as Record<string, unknown>, sources));
      },

      newProject: () => {
        clearAudioLibrary();
        // as saídas são da placa conectada, não do projeto
        set({ ...INITIAL_STATE, tracks: DEFAULT_TRACKS.map((t) => ({ ...t, children: [] })), userGroups: [], outputChannelCount: get().outputChannelCount });
        // projeto novo ou aberto: o Desfazer recomeça (⌘Z não pode voltar ao projeto anterior no meio do show)
        useStore.temporal.getState().clear();
      },

      loadProject: (data) => {
        clearAudioLibrary();
        // projeto antigo com áudio direto numa pasta: vai para a trilha do instrumento dentro dela
        const placedOpen = placeOffFolders(data.tracks ?? DEFAULT_TRACKS.map((t) => ({ ...t })), [], data.clips ?? []);
        const opened = groupGuides(placedOpen.tracks, placedOpen.clips);
        // multigrupos da pessoa salvos no projeto (projeto antigo não tem: só os de fábrica)
        const mine = normalizeUserGroups(data.userGroups, opened.tracks);
        const tracks = mine.tracks;
        const loadedSongs = (data.songs ?? []).map((sg) => withoutLoops(migrateSongRegions(sg)));
        // projeto antigo não tem a saída do Master: continua na 1/2
        const loadedMaster = normalizeMasterOutput(data.masterOutputChannel, data.masterOutputStereo);
        // projetos antigos podiam ter uma música no meio de um bloco apontando para o bloco de cima
        const { playlist: loadedPlaylist, playlistOrder: loadedOrder, songs, blocks } = withBlocks(
          { songs: loadedSongs, blocks: data.blocks ?? [] },
          normalizePlaylist(data.playlist ?? [], data.playlistOrder ?? []).playlist,
        );
        set({
          ...INITIAL_STATE,
          ...data,
          playlist: loadedPlaylist,
          playlistOrder: loadedOrder,
          blocks,
          songs,
          tracks,
          userGroups: mine.groups,
          clips: opened.clips,
          lyricMaps: normalizeLyricMaps(data.lyricMaps),
          lyricStyle: normalizeLyricStyle(data.lyricStyle),
          musicianBook: normalizeMusicianBook(data.musicianBook),
          masterOutputChannel: loadedMaster.channel,
          masterOutputStereo: loadedMaster.stereo,
          masterOutputOff: data.masterOutputOff === true,
          shows: normalizeShows(data.shows),
          activeShowId: null,
          defaultPlaylist: null,
          queuedRegion: null,
          transport: { ...INITIAL_STATE.transport },
          // as saídas são da placa conectada, não do projeto
          outputChannelCount: get().outputChannelCount,
        });
        if (data.activeShowId) {
          const patch = switchShow(get(), data.activeShowId);
          if (patch?.playlist) set({ ...patch, ...withBlocks(get(), patch.playlist) });
          else if (patch) set(patch);
        }
        // Não reconcilia ao abrir: a reconciliação reconstrói as faixas filhas e recria as saídas
        // (outputChannel) a partir do padrão, apagando o roteamento salvo do projeto.
        // Abrir um projeto com roteamento salvo também sai do "LR mágico", que manda tudo para o Master.
        if (get().magicRoutingActive) {
          const prevPans = get().prevOutputChannels;
          set({
            magicRoutingActive: false,
            prevOutputChannels: null,
            tracks: get().tracks.map((t) => {
              const prevPan = prevPans?.[t.id];
              return prevPan === undefined ? t : { ...t, pan: prevPan };
            }),
          });
        }
        // projeto novo ou aberto: o Desfazer recomeça (⌘Z não pode voltar ao projeto anterior no meio do show)
        useStore.temporal.getState().clear();
      },

      addToPlaylist: (songId, name, duration, bpm) => set((s) => ({
        playlist: [...s.playlist, { id: newEntryId(), songId, name, order: s.playlist.length, bpm, blockId: null, duration }],
        playlistOrder: [...s.playlistOrder, songId],
        ...(s.activeShowId && s.defaultPlaylist ? {
          defaultPlaylist: [...s.defaultPlaylist, { id: newEntryId(), songId, name, order: s.defaultPlaylist.length, bpm, blockId: null, duration }],
        } : {}),
      })),

      // se a música removida era a primeira do bloco, a de baixo vira o cabeçalho
      removeFromPlaylist: (songId) => set((s) => {
        const { playlist, playlistOrder, blocks } = withBlocks(s, resolveBlocks(orderedPlaylist(s)).filter((p) => p.songId !== songId));
        return { playlist, playlistOrder, blocks };
      }),

      duplicatePlaylistEntry: (songId) => {
        const state = get();
        const entry = state.playlist.find((p) => p.songId === songId);
        if (!entry) return;
        const newSongId = `song-dup-${newEntryId()}`;
        const song = state.songs.find((sg) => sg.id === songId);
        if (!song) return;
        // Duplica os clipes e registra as fontes de áudio; sem isso o motor não encontra
        // o arquivo e a música duplicada falha ao tocar com erro de saída de áudio.
        const originalClips = state.clips.filter((c) => c.songId === songId);
        const clipIdMap = new Map<string, string>();
        for (const c of originalClips) clipIdMap.set(c.id, `clip-dup-${newEntryId()}`);
        const duplicatedClips = originalClips.map((c) => ({ ...c, id: clipIdMap.get(c.id)!, songId: newSongId }));
        for (const orig of originalClips) {
          const src = getClipSource(orig.id);
          const newId = clipIdMap.get(orig.id);
          if (src && newId) registerClipSource(newId, newSongId, src);
        }
        // as falas do Maestro por IA da cópia apontam para os áudios copiados, não para os da original
        const narrations = song.narrations?.map((n) => ({
          ...n,
          id: `${n.id}-dup-${newEntryId()}`,
          clipId: n.clipId ? clipIdMap.get(n.clipId) : undefined,
        }));
        set((s) => {
          // nome "(cópia)" também serve para o projeto salvo não misturar as pastas das duas músicas
          const copySong: Song = { ...song, id: newSongId, name: `${song.name} (cópia)`, clips: duplicatedClips.map((c) => c.id), narrations };
          const copyEntry: PlaylistEntry = { ...entry, id: newEntryId(), songId: newSongId, name: `${entry.name} (cópia)` };
          // a cópia entra logo abaixo da original (no mesmo bloco), não no fim da playlist
          const ordered = resolveBlocks(orderedPlaylist(s));
          const at = ordered.findIndex((p) => p.songId === songId);
          const next = at < 0 ? [...ordered, copyEntry] : [...ordered.slice(0, at + 1), copyEntry, ...ordered.slice(at + 1)];
          const copyOf = <T,>(map: Record<string, T> | undefined) => (map?.[songId] !== undefined ? { ...map, [newSongId]: map[songId] } : map);
          return {
            ...withBlocks({ songs: [...s.songs, copySong], blocks: s.blocks }, next),
            clips: [...s.clips, ...duplicatedClips],
            // mesma medida de volume, tom e letra: a cópia não precisa ser analisada de novo
            songLoudness: copyOf(s.songLoudness),
            songKeys: copyOf(s.songKeys),
            lyricMaps: copyOf(s.lyricMaps) ?? s.lyricMaps,
            selectedSongId: newSongId,
          };
        });
      },

      reorderPlaylist: (fromIndex, toIndex) => set((s) => {
        const arr = resolveBlocks(orderedPlaylist(s));
        const [moved] = arr.splice(fromIndex, 1);
        if (!moved) return s;
        arr.splice(toIndex, 0, moved);
        return withBlocks(s, arr);
      }),

      createShow: (name, songIds) => {
        const id = newShowId();
        set((s) => ({ shows: [...s.shows, { id, name: name.trim() || 'Novo Show', playlist: entriesForSongs(songIds, s) }] }));
        return id;
      },

      updateShow: (id, patch) => set((s) => {
        const show = s.shows.find((sh) => sh.id === id);
        if (!show) return s;
        const prev = s.activeShowId === id ? s.playlist : show.playlist;
        const playlist = patch.songIds ? entriesForSongs(patch.songIds, s, prev) : prev;
        const name = patch.name !== undefined ? (patch.name.trim() || show.name) : show.name;
        const shows = s.shows.map((sh) => sh.id === id ? { ...sh, name, playlist } : sh);
        if (s.activeShowId !== id) return { shows };
        return { shows, playlist, playlistOrder: playlist.map((p) => p.songId) };
      }),

      duplicateShow: (id) => set((s) => {
        const show = syncedShows(s).find((sh) => sh.id === id);
        if (!show) return s;
        const copy = { id: newShowId(), name: `${show.name} (cópia)`, playlist: show.playlist.map((p) => ({ ...p, id: newEntryId() })) };
        const at = s.shows.findIndex((sh) => sh.id === id) + 1;
        return { shows: [...s.shows.slice(0, at), copy, ...s.shows.slice(at)] };
      }),

      deleteShow: (id) => set((s) => {
        const patch = s.activeShowId === id ? switchShow(s, null) : null;
        return { ...patch, shows: (patch?.shows ?? s.shows).filter((sh) => sh.id !== id) };
      }),

      activateShow: (id) => set((s) => {
        const patch = switchShow(s, id);
        if (!patch?.playlist) return s;
        return { ...patch, ...withBlocks({ songs: s.songs, blocks: s.blocks }, patch.playlist) };
      }),

      addClip: (clip) => set((s) => {
        const target = s.tracks.find((t) => t.id === clip.trackId);
        const placed = target?.isSubgroup ? intoFolder(s.tracks, s.clips, target.id, clip) : { tracks: s.tracks, trackId: clip.trackId };
        const grouped = groupGuides(placed.tracks, [...s.clips, { ...clip, trackId: placed.trackId }]);
        return { ...(grouped.tracks !== s.tracks ? { tracks: grouped.tracks } : {}), clips: grouped.clips };
      }),
      addClips: (newClips) => set((s) => {
        if (newClips.length === 0) return s;
        const placedNew = placeOffFolders(s.tracks, s.clips, newClips);
        const fixed = groupGuides(placedNew.tracks, [...s.clips, ...placedNew.clips]);
        const allClips = fixed.clips;
        newClips = allClips.slice(s.clips.length);
        const touchedSongs = new Set(newClips.map((c) => c.songId));
        const newDurations = new Map<string, number>();
        for (const songId of touchedSongs) {
          const songRemaining = allClips.filter((c) => c.songId === songId);
          newDurations.set(
            songId,
            songRemaining.length > 0
              ? Math.max(0.1, ...songRemaining.map((c) => c.startTime + clipPlayLength(c)))
              : 0
          );
        }
        return {
          ...(fixed.tracks !== s.tracks ? { tracks: fixed.tracks } : {}),
          clips: allClips,
          selectedClipIds: newClips.map((c) => c.id),
          songs: s.songs.map((sg) => (newDurations.has(sg.id) ? { ...sg, duration: newDurations.get(sg.id)! } : sg)),
          playlist: s.playlist.map((p) => (newDurations.has(p.songId) ? { ...p, duration: newDurations.get(p.songId)! } : p)),
        };
      }),
      updateClip: (clipId, updates) => set((s) => {
        // nunca deixa um clipe apontar diretamente para um subgrupo (pasta)
        let safe = updates;
        let tracks = s.tracks;
        const current = s.clips.find((c) => c.id === clipId);
        // o timecode não troca de faixa com os stems, em nenhum sentido
        if (updates.trackId && current && updates.trackId !== current.trackId
          && (isTimecodeTrackId(updates.trackId) || isTimecodeTrackId(current.trackId))) {
          safe = { ...updates };
          delete safe.trackId;
        } else if (updates.trackId) {
          const target = s.tracks.find((t) => t.id === updates.trackId);
          if (target?.isSubgroup && current) {
            const placed = intoFolder(s.tracks, s.clips, target.id, { ...current, ...updates });
            tracks = placed.tracks;
            safe = { ...updates, trackId: placed.trackId };
          }
        }
        // ganho novo sem as marcas do Controle de volume (o Masterizar com IA volta o ganho a 1):
        // ajuste manual, as marcas saem e o ganho novo passa a ser o original
        const grouped = safe.trackId === 'track-guia'
          ? groupGuides(tracks, s.clips.map((c) => c.id === clipId ? patchClip(c, safe) : c))
          : { tracks, clips: s.clips.map((c) => c.id === clipId ? patchClip(c, safe) : c) };
        const songs = safe.trackId ? pruneNarrationLinks(s.songs, s.clips, grouped.clips) : s.songs;
        return {
          ...(grouped.tracks !== s.tracks ? { tracks: grouped.tracks } : {}),
          clips: grouped.clips,
          ...(songs !== s.songs ? { songs } : {}),
        };
      }),
      splitClipAt: (clipId, atSeconds) => {
        return get().splitClipsAt([clipId], atSeconds);
      },
      splitClipsAt: (clipIds, atSeconds) => {
        const s = get();
        const targetClips = s.clips.filter((c) => clipIds.includes(c.id));
        if (targetClips.length === 0) return false;

        const validSplits: { origId: string; part1TrimEnd: number; part2: AudioClip }[] = [];
        const now = Date.now();

        for (let idx = 0; idx < targetClips.length; idx++) {
          const clip = targetClips[idx];
          const playLen = clipPlayLength(clip);
          const rel = atSeconds - clip.startTime;
          // Só divide se o corte estiver com pelo menos 50ms de margem de cada lado
          if (rel <= 0.05 || rel >= playLen - 0.05) continue;

          const part1TrimEnd = (clip.trimEnd ?? 0) + (playLen - rel);
          const part2StartTime = atSeconds;
          const part2TrimStart = (clip.trimStart ?? 0) + rel;
          const part2Id = `${clip.id}-split-${now}-${idx}`;

          // Reutiliza a fonte de áudio registrada para o segundo clipe
          const source = getClipSource(clip.id);
          if (source) registerClipSource(part2Id, clip.songId, source);
          const buffer = getClipAudio(clip.id);
          if (buffer) putClipAudio(part2Id, clip.songId, buffer);

          const part2Clip: AudioClip = {
            ...clip,
            id: part2Id,
            name: `${clip.name} (Pt 2)`,
            startTime: part2StartTime,
            trimStart: part2TrimStart,
            trimEnd: clip.trimEnd ?? 0,
            fadeIn: 0,
          };

          validSplits.push({ origId: clip.id, part1TrimEnd, part2: part2Clip });
        }

        if (validSplits.length === 0) return false;

        const splitOrigMap = new Map(validSplits.map((v) => [v.origId, v.part1TrimEnd]));
        const newPart2Clips = validSplits.map((v) => v.part2);
        const newSelectedIds = newPart2Clips.map((c) => c.id);

        set((state) => {
          const clips = state.clips
            .map((c) => (splitOrigMap.has(c.id) ? { ...c, trimEnd: splitOrigMap.get(c.id)!, fadeOut: 0 } : c))
            .concat(newPart2Clips);
          // Fala do Maestro IA dividida: os dois pedaços viram clipes comuns da faixa Maestro IA
          // (gerar a voz de novo trocaria só um deles e o outro ficaria tocando por cima).
          const songs = pruneNarrationLinks(state.songs, state.clips, clips, splitOrigMap.keys());
          return { clips, selectedClipIds: newSelectedIds, ...(songs !== state.songs ? { songs } : {}) };
        });

        return true;
      },
      applySongEnds: (edits) => set((s) => {
        if (!edits.length) return s;
        const trimById = new Map<string, number>();
        const gone = new Set<string>();
        for (const e of edits) {
          e.trims.forEach((t) => trimById.set(t.id, t.trimEnd));
          e.removeIds.forEach((id) => gone.add(id));
        }
        const clips = s.clips
          .filter((c) => !gone.has(c.id))
          .map((c) => (trimById.has(c.id) ? { ...c, trimEnd: trimById.get(c.id)! } : c));
        const durations = new Map<string, number>();
        for (const { songId } of edits) {
          const own = clips.filter((c) => c.songId === songId);
          durations.set(songId, own.length ? Math.max(0.1, ...own.map((c) => c.startTime + clipPlayLength(c))) : 0);
        }
        return {
          clips,
          selectedClipIds: s.selectedClipIds.filter((id) => !gone.has(id)),
          songs: pruneNarrationLinks(s.songs.map((sg) => (durations.has(sg.id) ? { ...sg, duration: durations.get(sg.id)! } : sg)), s.clips, clips),
          playlist: s.playlist.map((p) => (durations.has(p.songId) ? { ...p, duration: durations.get(p.songId)! } : p)),
        };
      }),
      applyClickEdit: ({ songId, shift = 0, removeClipIds, addClips, songPatch }) => set((s) => {
        const song = s.songs.find((sg) => sg.id === songId);
        if (!song) return s;
        const moved = shiftSong(song, s.clips, shift);
        const gone = new Set(removeClipIds);
        const kept = moved.clips.filter((c) => !gone.has(c.id));
        const placed = placeOffFolders(s.tracks, kept, addClips);
        // só quem põe voz na Guia (Separar vozes) pode fazer ela virar pasta; o click não mexe nela
        const all = [...kept, ...placed.clips];
        const fixed = placed.clips.some((c) => c.trackId === 'track-guia') ? groupGuides(placed.tracks, all) : { tracks: placed.tracks, clips: all };
        const clips = fixed.clips;
        const songClips = clips.filter((c) => c.songId === songId);
        const duration = songClips.length > 0 ? Math.max(0.1, ...songClips.map((c) => c.startTime + clipPlayLength(c))) : 0;
        const nextSong: Song = { ...moved.song, ...songPatch, duration };
        return {
          ...(fixed.tracks !== s.tracks ? { tracks: fixed.tracks } : {}),
          clips,
          selectedClipIds: s.selectedClipIds.filter((id) => !gone.has(id)),
          songs: s.songs.map((sg) => (sg.id === songId ? nextSong : sg)),
          playlist: s.playlist.map((p) => (p.songId === songId ? { ...p, duration } : p)),
        };
      }),
      removeClip: (clipId) => set((s) => {
        const target = s.clips.find((c) => c.id === clipId);
        const nextClips = s.clips.filter((c) => c.id !== clipId);
        const songId = target?.songId;
        if (!songId) {
          return {
            clips: nextClips,
            selectedClipIds: s.selectedClipIds.filter((id) => id !== clipId),
          };
        }
        const songRemaining = nextClips.filter((c) => c.songId === songId);
        const newDuration = songRemaining.length > 0
          ? Math.max(0.1, ...songRemaining.map((c) => c.startTime + clipPlayLength(c)))
          : 0;
        return {
          clips: nextClips,
          selectedClipIds: s.selectedClipIds.filter((id) => id !== clipId),
          // o áudio de uma fala do Maestro IA apagado leva a fala junto
          songs: pruneNarrationLinks(s.songs.map((sg) => (sg.id === songId ? { ...sg, duration: newDuration } : sg)), s.clips, nextClips),
          playlist: s.playlist.map((p) => (p.songId === songId ? { ...p, duration: newDuration } : p)),
        };
      }),
      removeClips: (clipIds) => set((s) => withoutClips(s, new Set(clipIds))),
      routeClip: (clipId, targetTrackId, instrument) => set((s) => {
        const target = s.tracks.find((t) => t.id === targetTrackId);
        if (!target) return s;
        const moving = s.clips.find((c) => c.id === clipId);
        if (isTimecodeTrackId(targetTrackId) || isTimecodeTrackId(moving?.trackId)) return s;

        let actualTrackId = targetTrackId;
        let tracks = s.tracks;
        if (target.isSubgroup && moving) {
          const placed = intoFolder(s.tracks, s.clips, target.id, moving, instrument);
          tracks = placed.tracks;
          actualTrackId = placed.trackId;
        }

        const grouped = groupGuides(tracks, s.clips.map((c) => c.id === clipId
          ? { ...c, trackId: actualTrackId, routingMethod: 'manual' as const, routingConfidence: 1 }
          : c));
        // a voz de uma fala mandada para outra faixa vira um áudio comum de lá
        const songs = pruneNarrationLinks(s.songs, s.clips, grouped.clips);
        return { tracks: grouped.tracks, clips: grouped.clips, ...(songs !== s.songs ? { songs } : {}) };
      }),
      moveClipsToTracks: (moves) => set((s) => {
        // Só trilha de áudio de verdade recebe: nunca pasta, nem o timecode.
        const ok = moves.filter((m) => {
          const target = s.tracks.find((t) => t.id === m.trackId);
          const clip = s.clips.find((c) => c.id === m.clipId);
          return !!target && !!clip && !target.isSubgroup && clip.trackId !== m.trackId
            && !isTimecodeTrackId(m.trackId) && !isTimecodeTrackId(clip.trackId);
        });
        if (ok.length === 0) return s;
        const to = new Map(ok.map((m) => [m.clipId, m.trackId]));
        // A trilha de dentro de pasta que recebe o áudio passa a ser "da pessoa": a reorganização
        // automática (a cada VS importado) não tira o áudio de lá nem apaga a trilha.
        const receiving = new Set(ok.map((m) => m.trackId));
        const tracks = s.tracks.map((t) => (receiving.has(t.id) && t.parentId && !t.custom ? { ...t, custom: true } : t));
        const clips = s.clips.map((c) => {
          const trackId = to.get(c.id);
          return trackId ? { ...c, trackId, routingMethod: 'manual' as const, routingConfidence: 1 } : c;
        });
        const grouped = groupGuides(tracks, clips);
        const songs = pruneNarrationLinks(s.songs, s.clips, grouped.clips);
        return { tracks: grouped.tracks, clips: grouped.clips, ...(songs !== s.songs ? { songs } : {}) };
      }),
      setClipMarkers: (clipId, markers) => set((s) => ({ clips: s.clips.map((c) => c.id === clipId ? { ...c, markers } : c) })),
      resetClipRouting: (clipId) => {
        set((s) => ({
          clips: s.clips.map((c) => c.id === clipId
            ? { ...c, routingMethod: 'name' as const, routingConfidence: 1, routingLocked: false }
            : c),
        }));
        get().reconcileTracks();
      },
      setImportProgress: (progress) => set({ importProgress: progress }),
      setClipBpm: (clipId, bpm) => set((s) => ({ clips: s.clips.map((c) => c.id === clipId ? { ...c, bpm } : c) })),

      // Ajustes do modo DAW: sempre valem na reprodução e na exportação, independente
      // do DAW estar ligado — ele só decide se os controles aparecem na tela.
      // Ganho manual: o valor novo passa a ser o original e o Controle de volume deixa de valer no
      // clipe (withManualGain apaga volumeBase e volumeUnits).
      setClipGain: (clipId, gain) => set((s) => ({
        clips: s.clips.map((c) => c.id === clipId ? withManualGain(c, clipGainIn(gain)) : c),
      })),
      // Vários clipes de uma vez: o mesmo estado final de um setClipGain por clipe, numa mudança só
      // (o som, o Desfazer e quem assina os clipes veem uma mudança por movimento, não uma por clipe).
      setClipsGain: (clipIds, gain) => set((s) => {
        const ids = new Set(clipIds);
        return { clips: s.clips.map((c) => ids.has(c.id) ? withManualGain(c, clipGainIn(gain)) : c) };
      }),
      toggleClipMute: (clipId) => set((s) => ({
        clips: s.clips.map((c) => c.id === clipId ? { ...c, mute: !c.mute } : c),
      })),
      toggleClipSolo: (clipId) => set((s) => ({
        clips: s.clips.map((c) => c.id === clipId ? { ...c, solo: !c.solo } : c),
      })),
      setClipFade: (clipId, patch) => set((s) => ({
        clips: s.clips.map((c) => (c.id === clipId ? withClipFade(c, patch) : c)),
      })),
      setClipsFade: (clipIds, patch) => set((s) => {
        const ids = new Set(clipIds);
        return { clips: s.clips.map((c) => (ids.has(c.id) ? withClipFade(c, patch) : c)) };
      }),
      // Mede o pico real do áudio já decodificado (sem redecodificar) e ajusta o ganho
      // do clipe para esse pico bater exatamente no dB pedido — igual ao Anti-Clip das
      // faixas, mas por clipe: nunca reescreve o áudio, só o multiplicador.
      // Normaliza pelo pico real (entre amostras) do trecho que toca — com os cortes do clipe —
      // e abre o áudio do disco se ele não estiver na memória (antes não fazia nada nesse caso).
      normalizeClip: (clipId, targetDb) => {
        const clip = get().clips.find((c) => c.id === clipId);
        if (!clip) return;
        const notice = (status: 'working' | 'done' | 'error', message: string) => {
          get().setImportProgress({ clipId: 'normalize', status, message } as ImportProgress);
          if (status !== 'working') setTimeout(() => { if (get().importProgress?.clipId === 'normalize') get().setImportProgress(null); }, 3500);
        };
        notice('working', `Normalizando "${clip.name}"...`);
        void (async () => {
          try {
            let audio = getClipPlayAudio(clip);
            if (!audio) {
              const src = getClipSource(clip.id);
              if (!src) throw new Error('o arquivo deste clipe não foi encontrado');
              const full = await openClipAudio(clip.songId, clip.id, src);
              putClipAudio(clip.id, clip.songId, full);
              audio = getClipPlayAudio(clip);
            }
            if (!audio) throw new Error('o áudio não pôde ser lido');
            const peak = truePeak(audio.channels);
            if (peak <= 0) { notice('error', `"${clip.name}" está em silêncio: não há o que normalizar.`); return; }
            const wanted = dbToGain(targetDb) / peak;
            const MAX_GAIN = dbToGain(24);
            const gain = Math.min(MAX_GAIN, wanted);
            set((s) => ({ clips: s.clips.map((c) => c.id === clipId ? withManualGain(c, gain) : c) }));
            const db = gainToDb(gain);
            notice('done', wanted > MAX_GAIN
              ? `"${clip.name}": ganho de +24 dB (máximo); o pico ficou em ${gainToDb(peak * gain).toFixed(1)} dBTP.`
              : `"${clip.name}" normalizado: pico em ${targetDb.toFixed(1)} dBTP (${db >= 0 ? '+' : ''}${db.toFixed(1)} dB).`);
          } catch (err) {
            notice('error', `Não consegui normalizar "${clip.name}": ${err instanceof Error ? err.message : String(err)}.`);
          }
        })();
      },

      // Normaliza a faixa inteira: todos os clipes dela, em todas as músicas do projeto.
      // No VS as faixas de instrumento são pastas: os clipes ficam nas subfaixas de dentro,
      // então a pasta inclui os clipes das filhas.
      // Cada clipe recebe o próprio ganho para o pico bater no dB pedido (mesma conta do
      // normalizeClip); clipes em silêncio e arquivos que não abrem são só contados.
      normalizeTrack: (trackId, targetDb) => {
        const allTracks = get().tracks;
        const track = allTracks.find((t) => t.id === trackId);
        if (!track) return;
        const ids = new Set<string>([trackId]);
        const collect = (id: string) => {
          const t = allTracks.find((x) => x.id === id);
          for (const childId of t?.children ?? []) {
            if (ids.has(childId)) continue;
            ids.add(childId);
            collect(childId);
          }
        };
        collect(trackId);
        const clipIds = get().clips.filter((c) => ids.has(c.trackId)).map((c) => c.id);
        if (clipIds.length === 0) {
          get().setImportProgress({ clipId: 'normalize', status: 'error', message: `A faixa "${track.name}" não tem clipes para normalizar.` } as ImportProgress);
          setTimeout(() => { if (get().importProgress?.clipId === 'normalize') get().setImportProgress(null); }, 3500);
          return;
        }
        const notice = (status: 'working' | 'done' | 'error', message: string) => {
          get().setImportProgress({ clipId: 'normalize', status, message } as ImportProgress);
          if (status !== 'working') setTimeout(() => { if (get().importProgress?.clipId === 'normalize') get().setImportProgress(null); }, 3500);
        };
        notice('working', `Normalizando a faixa "${track.name}" (${clipIds.length} clipe${clipIds.length === 1 ? '' : 's'})...`);
        void (async () => {
          const MAX_GAIN = dbToGain(24);
          let done = 0;
          let silent = 0;
          const failed: string[] = [];
          for (const clipId of clipIds) {
            // busca o clipe a cada volta: a faixa pode ter mudado enquanto normalizava
            const clip = get().clips.find((c) => c.id === clipId);
            if (!clip) continue;
            try {
              let audio = getClipPlayAudio(clip);
              if (!audio) {
                const src = getClipSource(clip.id);
                if (!src) throw new Error('arquivo não encontrado');
                const full = await openClipAudio(clip.songId, clip.id, src);
                putClipAudio(clip.id, clip.songId, full);
                audio = getClipPlayAudio(clip);
              }
              if (!audio) throw new Error('áudio não pôde ser lido');
              const peak = truePeak(audio.channels);
              if (peak <= 0) { silent++; continue; }
              const gain = Math.min(MAX_GAIN, dbToGain(targetDb) / peak);
              set((s) => ({ clips: s.clips.map((c) => c.id === clipId ? withManualGain(c, gain) : c) }));
              done++;
            } catch {
              failed.push(clip.name);
            }
          }
          const parts = [`${done} de ${clipIds.length} clipe${clipIds.length === 1 ? '' : 's'} normalizado${done === 1 ? '' : 's'} com pico em ${targetDb.toFixed(1)} dB na faixa "${track.name}"`];
          if (silent > 0) parts.push(`${silent} em silêncio`);
          if (failed.length > 0) parts.push(`${failed.length} sem áudio (${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '...' : ''})`);
          notice(done > 0 ? 'done' : 'error', `${parts.join('; ')}.`);
        })();
      },

      // Controle de volume da trilha: o mesmo fator em todos os clipes da unidade em cada música,
      // guardado dentro do ganho do clipe (volumeBase e volumeUnits dizem o original e quanto veio
      // de cada unidade; o motor e a exportação só leem `gain`, antes da rota para a saída). Os
      // clipes e o alvo lembrado mudam num `set` só: um passo no Desfazer (o alvo lembrado não entra
      // no Desfazer).
      applyVolumeMatch: (unitId, entries, memo) => set((s) => {
        const clips = applyVolumeFactors(s.clips, unitId, entries);
        const targets = memo ? { ...(s.trackLevelTargets ?? {}), [unitId]: memo.target } : null;
        if (clips === s.clips && !targets) return s;
        return { ...(clips !== s.clips ? { clips } : {}), ...(targets ? { trackLevelTargets: targets } : {}) };
      }),
      clearVolumeMatch: (clipIds, unitIds) => set((s) => {
        const clips = clearVolumeUnitsInClips(s.clips, clipIds, unitIds);
        return clips === s.clips ? s : { clips };
      }),
      setTrackLoudness: (unitId, songId, entry) => set((s) => {
        const all = s.trackLoudness ?? {};
        const bySong = { ...(all[unitId] ?? {}) };
        if (entry) bySong[songId] = entry;
        else if (songId in bySong) delete bySong[songId];
        else return s;
        return { trackLoudness: { ...all, [unitId]: bySong } };
      }),
      commitVolumeTarget: (unitId, changes, memo) => set((s) => {
        const clips = applyVolumeTargetChanges(s.clips, unitId, changes);
        const targets = memo ? { ...(s.trackLevelTargets ?? {}), [unitId]: memo.target } : null;
        if (clips === s.clips && !targets) return s;
        return { ...(clips !== s.clips ? { clips } : {}), ...(targets ? { trackLevelTargets: targets } : {}) };
      }),
      setTrackLevelOriginal: (unitId, songId, entry) => set((s) => {
        const all = s.trackLevelOriginals ?? {};
        const bySong = { ...(all[unitId] ?? {}) };
        if (entry) bySong[songId] = entry;
        else if (songId in bySong) delete bySong[songId];
        else return s;
        return { trackLevelOriginals: { ...all, [unitId]: bySong } };
      }),

      addSong: (song) => set((s) => ({ songs: [...s.songs, song] })),
      updateSong: (songId, updates) => set((s) => ({ songs: s.songs.map((sg) => sg.id === songId ? { ...sg, ...updates } : sg) })),
      removeSong: (songId) => {
        const state = get();
        set({
          ...removeSongFromShows(state, songId),
          songs: state.songs.filter((s) => s.id !== songId),
          clips: state.clips.filter((c) => c.songId !== songId),
          playlist: state.playlist.filter((p) => p.songId !== songId).map((p, i) => ({ ...p, order: i })),
          playlistOrder: state.playlistOrder.filter((id) => id !== songId),
          selectedSongId: state.selectedSongId === songId ? null : state.selectedSongId,
        });
      },
      renameSong: (songId, name) => set((s) => ({
        songs: s.songs.map((sg) => sg.id === songId ? { ...sg, name } : sg),
        playlist: s.playlist.map((p) => p.songId === songId ? { ...p, name } : p),
        shows: s.shows.map((sh) => ({ ...sh, playlist: sh.playlist.map((p) => p.songId === songId ? { ...p, name } : p) })),
        defaultPlaylist: s.defaultPlaylist?.map((p) => p.songId === songId ? { ...p, name } : p) ?? null,
      })),
      setSongBpmAdjust: (songId, adjust) => set((s) => ({ songs: s.songs.map((sg) => sg.id === songId ? { ...sg, bpmAdjust: adjust } : sg) })),
      setSongTuner: (songId, tuner) => set((s) => ({ songs: s.songs.map((sg) => sg.id === songId ? { ...sg, tuner } : sg) })),

      // Último recurso manual: a pessoa clica num ponto da régua (ex.: onde um medley muda de música)
      // e define o BPM dali para frente. Divide/substitui os segmentos existentes mantendo o resto da grade intacto.
      setTempoAt: (songId, atTime, bpm) => set((s) => {
        const song = s.songs.find((sg) => sg.id === songId);
        if (!song) return s;
        const safeBpm = Math.max(30, Math.min(320, bpm));
        // corte interno (mesmo BPM e mesma fase, sem placa) não é troca: o BPM novo vale até o fim da sequência
        const base: SongTempoSegment[] = song.tempoSegments && song.tempoSegments.length > 0
          ? openLastSegment(mergeSameLineSegments(song.tempoSegments, song.beatsPerBar ?? 4), song.duration)
          : [{ startTime: 0, endTime: song.duration, bpm: song.bpm }];

        const next: SongTempoSegment[] = [];
        for (const seg of base) {
          if (atTime <= seg.startTime + 1e-6 || atTime >= seg.endTime - 1e-6) {
            next.push(seg);
            continue;
          }
          // o ponto cai dentro deste segmento: corta em dois, o novo BPM vale do ponto até o fim
          next.push({ ...seg, endTime: atTime });
          next.push({ startTime: atTime, endTime: seg.endTime, bpm: safeBpm, downbeat: atTime });
        }
        // Se o ponto caiu exatamente numa borda, ainda garante que o segmento certo carregue o BPM novo
        const merged = next.map((seg) => (Math.abs(seg.startTime - atTime) < 1e-6 ? { ...seg, bpm: safeBpm, downbeat: atTime } : seg))
          .sort((a, b) => a.startTime - b.startTime);

        return {
          songs: s.songs.map((sg) => sg.id === songId
            ? { ...sg, tempoSegments: merged, bpm: merged[0]?.bpm ?? sg.bpm, bpmDetected: true, bpmMissing: false, bpmSource: 'manual' as const, tempoMapSource: 'manual' as const }
            : sg),
        };
      }),

      removeTempoAt: (songId, atTime) => set((s) => {
        const song = s.songs.find((sg) => sg.id === songId);
        if (!song?.tempoSegments || song.tempoSegments.length <= 1) return s;
        const sorted = [...song.tempoSegments].sort((a, b) => a.startTime - b.startTime);
        // encontra o segmento cujo início é o mais próximo do ponto clicado (ignora o primeiro, que não tem borda anterior)
        let closestIdx = -1;
        let closestDist = Infinity;
        for (let i = 1; i < sorted.length; i++) {
          const d = Math.abs(sorted[i].startTime - atTime);
          if (d < closestDist) { closestDist = d; closestIdx = i; }
        }
        if (closestIdx < 1) return s;
        // funde o segmento removido com o anterior (o anterior passa a cobrir até o fim do removido)
        const merged = [...sorted];
        merged[closestIdx - 1] = { ...merged[closestIdx - 1], endTime: merged[closestIdx].endTime };
        merged.splice(closestIdx, 1);
        // sobrou um trecho só: a fase dele continua valendo (a grade simples recomeçaria no 0:00)
        const finalSegments = merged.length > 1 ? merged : keepSegmentPhase(merged[0], song.beatsPerBar ?? 4, song.duration);
        return {
          songs: s.songs.map((sg) => sg.id === songId
            ? { ...sg, tempoSegments: finalSegments, bpm: finalSegments?.[0]?.bpm ?? merged[0]?.bpm ?? sg.bpm, tempoMapSource: 'manual' as const }
            : sg),
        };
      }),

      removeAllTempoChanges: (songId) => set((s) => {
        const song = s.songs.find((sg) => sg.id === songId);
        if (!song?.tempoSegments || song.tempoSegments.length <= 1) return s;
        const first = [...song.tempoSegments].sort((a, b) => a.startTime - b.startTime)[0];
        // o primeiro trecho passa a valer até o fim, com a mesma fase (as batidas do começo não saem do lugar)
        const finalSegments = keepSegmentPhase({ ...first, endTime: Math.max(first.endTime, song.duration) }, song.beatsPerBar ?? 4, song.duration);
        return {
          songs: s.songs.map((sg) => sg.id === songId
            ? { ...sg, tempoSegments: finalSegments, bpm: first.bpm, tempoMapSource: 'manual' as const }
            : sg),
        };
      }),

      moveTempoAt: (songId, fromTime, toTime, exact = false) => set((s) => {
        const song = s.songs.find((sg) => sg.id === songId);
        const open = song?.tempoSegments ? openLastSegment(song.tempoSegments, song.duration) : undefined;
        const index = tempoChangeIndex(open, fromTime);
        if (!song || !open || index < 1) return s;
        const tempoSegments = moveTempoChange(open, index, toTime, { keepPhase: !exact, beatsPerBar: song.beatsPerBar ?? 4 });
        return { songs: s.songs.map((sg) => (sg.id === songId ? { ...sg, tempoSegments, tempoMapSource: 'manual' as const } : sg)) };
      }),

      addSongRegion: (songId, region) => {
        const song = get().songs.find((sg) => sg.id === songId);
        if (!song) return false;
        const start = Math.max(0, region.start);
        const end = Math.min(song.duration, region.end);
        if (end - start < minRegionLength(song.bpm) - 1e-6) return false;
        const overlaps = (song.regions ?? []).some((r) => start < r.end - 1e-6 && end > r.start + 1e-6);
        if (overlaps) return false;
        set((s) => ({
          songs: s.songs.map((sg) => sg.id === songId
            ? { ...sg, regions: sortedRegions([...(sg.regions ?? []), { ...region, start, end }]) }
            : sg),
        }));
        return true;
      },
      updateSongRegion: (songId, regionId, updates) => set((s) => ({
        songs: s.songs.map((sg) => {
          if (sg.id !== songId) return sg;
          const current = (sg.regions ?? []).find((r) => r.id === regionId);
          if (!current) return sg;
          const next = { ...current, ...updates };
          if (updates.start !== undefined || updates.end !== undefined) {
            const { min, max } = neighbourBounds(sg, regionId);
            const minLen = Math.min(RESIZE_MIN_LENGTH, max - min);
            next.start = Math.min(Math.max(min, next.start), max - minLen);
            next.end = Math.max(Math.min(max, next.end), next.start + minLen);
          }
          return { ...sg, regions: sortedRegions((sg.regions ?? []).map((r) => r.id === regionId ? next : r)) };
        }),
      })),
      placeSongRegions: (songId, layout) => set((s) => ({
        songs: s.songs.map((sg) => sg.id === songId
          ? { ...sg, regions: sortedRegions((sg.regions ?? []).map((r) => (layout[r.id] ? { ...r, ...layout[r.id] } : r))) }
          : sg),
      })),
      removeSongRegion: (songId, regionId) => set((s) => ({
        songs: s.songs.map((sg) => sg.id === songId
          ? { ...sg, regions: (sg.regions ?? []).filter((r) => r.id !== regionId) }
          : sg),
        queuedRegion: s.queuedRegion?.regionId === regionId ? null : s.queuedRegion,
      })),
      setQueuedRegion: (queued) => set({ queuedRegion: queued }),

      // Marcações de fala do Maestro por IA: ficam na música, em ordem de início.
      addNarration: (songId, narration) => set((s) => ({
        songs: s.songs.map((sg) => sg.id === songId
          ? { ...sg, narrations: sortedNarrations([...(sg.narrations ?? []), narration]) }
          : sg),
      })),
      updateNarration: (songId, narrationId, patch) => set((s) => {
        // Mudou de lugar na música? O áudio gerado vai junto (marcação arrastada = fala
        // arrastada), no mesmo passo do desfazer.
        const before = s.songs.find((sg) => sg.id === songId)?.narrations?.find((n) => n.id === narrationId);
        if (!before) return s;
        const moveClip = patch.start !== undefined && before.clipId && Math.abs(patch.start - before.start) > 1e-4
          ? { id: before.clipId, startTime: Math.max(0, patch.start) }
          : null;
        return {
          songs: s.songs.map((sg) => sg.id === songId
            ? { ...sg, narrations: sortedNarrations((sg.narrations ?? []).map((n) => (n.id === narrationId ? { ...n, ...patch } : n))) }
            : sg),
          ...(moveClip ? { clips: s.clips.map((c) => (c.id === moveClip.id ? { ...c, startTime: moveClip.startTime } : c)) } : {}),
        };
      }),
      removeNarration: (songId, narrationId) => set((s) => {
        const n = s.songs.find((sg) => sg.id === songId)?.narrations?.find((x) => x.id === narrationId);
        if (!n) return s;
        // o clipe gerado sai junto: o áudio da fala não pode ficar tocando na faixa Maestro
        return {
          clips: n.clipId ? s.clips.filter((c) => c.id !== n.clipId) : s.clips,
          selectedClipIds: n.clipId ? s.selectedClipIds.filter((id) => id !== n.clipId) : s.selectedClipIds,
          songs: s.songs.map((sg) => sg.id === songId
            ? { ...sg, narrations: (sg.narrations ?? []).filter((x) => x.id !== narrationId) }
            : sg),
        };
      }),
      setNarrationAudio: (songId, narrationId, clip, patch) => set((s) => {
        const n = s.songs.find((sg) => sg.id === songId)?.narrations?.find((x) => x.id === narrationId);
        if (!n) return s;
        // troca o áudio antigo pelo novo e marca a fala como pronta, num passo só do desfazer.
        // Volume, mudo e fades que a pessoa ajustou no áudio antigo passam para o novo (o ganho do
        // Controle de volume também, com as marcas do original e de cada unidade).
        const old = n.clipId ? s.clips.find((c) => c.id === n.clipId) : undefined;
        const kept = old
          ? {
            gain: old.gain, mute: old.mute, fadeIn: old.fadeIn, fadeOut: old.fadeOut, fadeCurveIn: old.fadeCurveIn, fadeCurveOut: old.fadeCurveOut,
            volumeBase: old.volumeBase, volumeUnits: old.volumeUnits,
          }
          : {};
        return {
          clips: [...s.clips.filter((c) => c.id !== n.clipId), { ...clip, ...Object.fromEntries(Object.entries(kept).filter(([, v]) => v !== undefined)) }],
          selectedClipIds: n.clipId ? s.selectedClipIds.filter((id) => id !== n.clipId) : s.selectedClipIds,
          songs: s.songs.map((sg) => sg.id === songId
            ? { ...sg, narrations: (sg.narrations ?? []).map((x) => (x.id === narrationId ? { ...x, ...patch, clipId: clip.id } : x)) }
            : sg),
        };
      }),

      syncNarrationLinks: (prevClips) => set((s) => {
        const songs = pruneNarrationLinks(s.songs, prevClips, s.clips);
        return songs === s.songs ? s : { songs };
      }),

      ensureMaestroIaTrack: () => {
        const existing = get().tracks.find((t) => t.id === MAESTRO_IA_TRACK_ID);
        if (existing) return existing.id;
        const maestro = get().tracks.find((t) => t.id === 'track-maestro');
        // projeto sem a faixa Maestro (muito antigo): a fala vai direto na faixa de mesmo id
        if (!maestro) return 'track-maestro';
        // Subfaixa do Maestro: toca pelo canal dele (mesma saída e fader), não muda de tom com a
        // música e vai para o lado L no LR mágico. Uma só para todas as falas e músicas.
        const lane: Track = {
          id: MAESTRO_IA_TRACK_ID, name: 'Maestro IA', type: 'audio', color: '#38bdf8',
          volume: 0.8, pan: 0, mute: false, solo: false, antiClip: false,
          isSubgroup: false, parentId: maestro.id, children: [], height: 40,
          visible: true, outputChannel: maestro.outputChannel, meterLevel: 0, clipIndicator: false, clipPeak: 0,
        };
        set((s) => ({
          tracks: [
            ...s.tracks.map((t) => (t.id === maestro.id && !t.children.includes(MAESTRO_IA_TRACK_ID)
              ? { ...t, children: [...t.children, MAESTRO_IA_TRACK_ID] }
              : t)),
            lane,
          ],
        }));
        return MAESTRO_IA_TRACK_ID;
      },
      updateMedleyPart: (songId, partId, patch) => set((s) => ({
        songs: s.songs.map((sg) => sg.id !== songId || !sg.medley ? sg : {
          ...sg,
          medley: sg.medley.map((p) => (p.id === partId ? { ...p, ...patch } : p)),
        }),
      })),
      toggleSectionKeys: () => set((s) => {
        localStorage.setItem('sectionKeys', s.sectionKeys ? '0' : '1');
        return { sectionKeys: !s.sectionKeys };
      }),
      setSongLoading: (songId, loading) => set((s) => {
        const has = s.loadingSongIds.includes(songId);
        if (loading === has) return {};
        return { loadingSongIds: loading ? [...s.loadingSongIds, songId] : s.loadingSongIds.filter((id) => id !== songId) };
      }),
      setInstantPrep: (prep) => set((s) => (
        prep?.done === s.instantPrep?.done && prep?.total === s.instantPrep?.total && prep?.name === s.instantPrep?.name
          && prep?.ready === s.instantPrep?.ready && prep?.failed === s.instantPrep?.failed ? {} : { instantPrep: prep }
      )),
      setSongIncomplete: (songId, incomplete) => set((s) => {
        const has = s.incompleteSongIds.includes(songId);
        if (incomplete === has) return {};
        return { incompleteSongIds: incomplete ? [...s.incompleteSongIds, songId] : s.incompleteSongIds.filter((id) => id !== songId) };
      }),

      // O bloco novo começa na música escolhida e vale para as de baixo até o próximo bloco.
      createBlock: (afterSongId) => set((s) => {
        if (!afterSongId) return s;
        const playlist = resolveBlocks(orderedPlaylist(s));
        if (!playlist.some((p) => p.songId === afterSongId)) return s;
        const headers = blockHeaders(playlist);
        // um clique repetido (comum em Mac mais lento) não cria um segundo bloco na mesma música
        for (const songId of headers.values()) if (songId === afterSongId) return s;
        const id = `block-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        headers.set(id, afterSongId);
        const blocks = [...s.blocks, { id, name: autoBlockName(s.blocks.length + 1), color: '#ffffff', order: s.blocks.length }];
        return withBlocks({ songs: s.songs, blocks }, playlist, headers);
      }),

      renameBlock: (blockId, name) => set((s) => ({ blocks: s.blocks.map((b) => b.id === blockId ? { ...b, name } : b) })),
      setBlockColor: (blockId, color) => set((s) => ({ blocks: s.blocks.map((b) => b.id === blockId ? { ...b, color } : b) })),
      // Sem o cabeçalho, as músicas dele passam a fazer parte do bloco de cima.
      deleteBlock: (blockId) => set((s) => {
        const playlist = resolveBlocks(orderedPlaylist(s));
        const headers = blockHeaders(playlist);
        headers.delete(blockId);
        const out = withBlocks({ songs: s.songs, blocks: s.blocks.filter((b) => b.id !== blockId) }, playlist, headers);
        return { ...out, songs: out.songs.map((sg) => (sg.blockId === blockId ? { ...sg, blockId: null } : sg)) };
      }),
      moveBlock: (blockId, toIndex) => set((s) => {
        const arr = [...s.blocks];
        const idx = arr.findIndex((b) => b.id === blockId);
        if (idx === -1) return s;
        const [moved] = arr.splice(idx, 1);
        arr.splice(toIndex, 0, moved);
        return { blocks: arr.map((b, i) => ({ ...b, order: i })) };
      }),
      // Move o cabeçalho de um bloco para antes de uma música qualquer (modelo divisória):
      // o bloco passa a valer dali para baixo e os tempos e números dos blocos se ajustam.
      moveBlockTo: (blockId, beforeSongId) => set((s) => {
        const playlist = resolveBlocks(orderedPlaylist(s));
        // soltar depois da última música deixaria o bloco vazio: não muda nada
        if (!beforeSongId || !playlist.some((p) => p.songId === beforeSongId)) return s;
        const headers = blockHeaders(playlist);
        const from = headers.get(blockId);
        if (from === beforeSongId) return s;
        // outro bloco já começa nessa música: os dois trocam de lugar
        for (const [otherId, songId] of headers) {
          if (otherId === blockId || songId !== beforeSongId) continue;
          if (!from) return s;
          headers.set(otherId, from);
        }
        headers.set(blockId, beforeSongId);
        return withBlocks(s, playlist, headers);
      }),

      // insere uma música em qualquer posição da playlist, atribuindo (ou removendo) o bloco
      moveSongTo: (songId, beforeSongId, blockId) => set((s) => {
        const current = resolveBlocks(orderedPlaylist(s));
        const moving = current.find((p) => p.songId === songId);
        if (!moving) return s;
        // se a música que saiu era a primeira do bloco, a de baixo vira o cabeçalho
        const rest = current.filter((p) => p.songId !== songId);
        let idx = beforeSongId ? rest.findIndex((p) => p.songId === beforeSongId) : rest.length;
        if (idx === -1) idx = rest.length;
        rest.splice(idx, 0, { ...moving, blockId });
        return withBlocks(s, rest);
      }),

      assignSongToBlock: (songId, blockId) => set((s) => ({
        songs: s.songs.map((sg) => sg.id === songId ? { ...sg, blockId } : sg),
        playlist: s.playlist.map((p) => p.songId === songId ? { ...p, blockId } : p),
      })),

      toggleBpmTower: () => set((s) => ({ showBpmTower: !s.showBpmTower })),
      toggleTunerTower: () => set((s) => ({ showTunerTower: !s.showTunerTower })),
      toggleLrMaster: () => set((s) => ({ lrMasterActive: !s.lrMasterActive })),
      toggleDawMode: () => set((s) => ({ dawMode: !s.dawMode })),

      // roteamento mágico: Click/Maestro → pan L e todo o resto ("Banda") → pan R
      toggleMagicRouting: () => set((s) => {
        if (s.magicRoutingActive) {
          const prev = s.prevOutputChannels;
          return {
            magicRoutingActive: false,
            prevOutputChannels: null,
            tracks: s.tracks.map((t) => (prev && t.id in prev ? { ...t, pan: prev[t.id] } : t)),
          };
        }
        const prev: Record<string, number> = {};
        s.tracks.forEach((t) => { prev[t.id] = t.pan; });
        const MAGIC_L = new Set(['track-guia', 'track-click', 'track-maestro']);
        return {
          magicRoutingActive: true,
          prevOutputChannels: prev,
          tracks: s.tracks.map((t) => (isTimecodeTrackId(t.id) ? t : {
            ...t,
            pan: MAGIC_L.has(t.id) ? -1 : 1,
          })),
        };
      }),
      setAudioInterface: (iface) => set({ audioInterface: iface, audioInterfaceConnected: iface !== 'default' }),
      setAudioInterfaceConnected: (connected) => set((s) => (s.audioInterfaceConnected === connected ? s : { audioInterfaceConnected: connected })),

      updateMeter: (trackId, level) => set((s) => ({
        tracks: s.tracks.map((t) => {
          if (t.id === trackId) {
            return {
              ...t,
              meterLevel: level,
              clipIndicator: level >= 1 || t.clipIndicator,
              clipPeak: level >= 1 ? Math.max(level, t.clipPeak) : t.clipPeak,
            };
          }
          return t;
        }),
      })),

      clearClipIndicator: (trackId) => set((s) => ({
        tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, clipIndicator: false, clipPeak: 0 } : t)),
      })),

      updateMasterMeter: (level) => set((s) => ({
        masterMeterLevel: level,
        masterClipPeak: level >= 1 ? Math.max(level, s.masterClipPeak) : s.masterClipPeak,
      })),

      clearMasterClipIndicator: () => set({ masterClipPeak: 0 }),
      setPlaybackError: (message) => set({ playbackError: message }),

      setMasterVolume: (volume) => set({ masterVolume: Math.max(0, Math.min(1.5, volume)) }),
      setLevelMatch: (on) => set({ levelMatch: on }),
      setLevelMatchLufs: (lufs) => {
        if (!Number.isFinite(lufs)) return;
        set({ levelMatchLufs: clampLufs(lufs) });
      },
      setSongLoudness: (songId, value) => set((s) => ({ songLoudness: { ...(s.songLoudness ?? {}), [songId]: value } })),
      setSongDetectedKey: (songId, value) => set((s) => ({ songKeys: { ...(s.songKeys ?? {}), [songId]: value } })),
      setPreparingParams: (v) => set({ preparingParams: v }),

      // Anti-clip do master: o mesmo dos canais (limitador de pico em -0,1 dBFS, no audioEngine e
      // na exportação). Ao ligar, apaga o indicador de clip: dali em diante o master não passa do teto.
      setMasterOutput: (channel, stereo) => set((s) => {
        if (!Number.isInteger(channel) || channel < 1 || (stereo && !isPairStart(channel))) return s;
        if (channel === s.masterOutputChannel && stereo === s.masterOutputStereo && !s.masterOutputOff) return s;
        const tcOut = s.tracks.find((t) => t.id === TIMECODE_TRACK_ID)?.outputChannel ?? NO_OUTPUT;
        if (masterHitsTimecode(channel, tcOut)) return s;
        // escolher uma saída religa o Master
        return { masterOutputChannel: channel, masterOutputStereo: stereo, masterOutputOff: false };
      }),
      setMasterOutputOff: () => set((s) => (s.masterOutputOff ? s : { masterOutputOff: true })),
      toggleMasterPower: () => {
        const s = get();
        // desligar não apaga a saída escolhida (masterOutputChannel e masterOutputStereo ficam)
        if (!s.masterOutputOff) { s.setMasterOutputOff(); return; }
        s.setMasterOutput(s.masterOutputChannel, s.masterOutputStereo);
        if (!get().masterOutputOff) return;
        // a saída de antes ficou impossível (o timecode foi para ela, ou veio estranha do arquivo):
        // religa na primeira saída livre, no mesmo modo e depois no outro. Livre de verdade: sem o
        // timecode e sem canal com saída própria nela (o "em uso"), senão a mixagem inteira caía
        // no fone de um músico. Só sem nenhuma assim, a primeira que o timecode deixa.
        const st = get();
        const options = [st.masterOutputStereo, !st.masterOutputStereo]
          .flatMap((stereo) => masterOutputOptions(st.tracks, st.outputChannelCount, stereo));
        const free = options.find((o) => !o.disabled && !o.hint) ?? options.find((o) => !o.disabled);
        if (free) st.setMasterOutput(free.value, free.stereo);
      },
      toggleMasterAntiClip: () => set((s) => s.masterAntiClip
        ? { masterAntiClip: false }
        : { masterAntiClip: true, masterClipPeak: 0 }),

      setVolumeDb: (trackId, dbChange) => set((s) => ({
        tracks: s.tracks.map((t) => t.id === trackId && !t.faderLocked
          ? { ...t, volume: Math.max(0, Math.min(1.5, t.volume * Math.pow(10, dbChange / 20))) }
          : t),
      })),

      exportProject: (config) => {
        set({ exportProgress: { active: true, message: 'Iniciando exportação...' } });
        const state = get();
        const songsToExport = config.scope === 'musica' && config.songId
          ? [state.songs.find((sg) => sg.id === config.songId)].filter(Boolean)
          : state.songs;
        const total = songsToExport.length;
        let done = 0;
        const interval = setInterval(() => {
          done++;
          if (done >= total) {
            clearInterval(interval);
            set({ exportProgress: { active: false, message: 'Exportação concluída!' } });
            setTimeout(() => set({ exportProgress: null }), 3000);
          } else {
            set({ exportProgress: { active: true, message: `Exportando ${done}/${total}...` } });
          }
        }, 500);
      },
      setExportProgress: (progress) => set({ exportProgress: progress }),

      recalcTimeline: () => set((s) => {
        let pos = 0;
        const songs = s.songs.map((sg) => {
          const updated = { ...sg, timelineStart: pos };
          pos += sg.duration + 2;
          return updated;
        });
        return { songs };
      }),

      reconcileTracks: () => set((s) => reconcileState(s)),

      createUserGroup: ({ name, color, words }) => {
        const clean = name.trim();
        if (!clean) return null;
        const s = get();
        const id = newUserGroupId(clean, s.tracks.map((t) => t.id));
        const group: UserGroup = { id, name: clean, color: color || NEUTRAL_TRACK_COLOR, words: normalizeWords(words) };
        set((st) => {
          const mid = { tracks: withTimecodeFirst([...st.tracks, makeUserGroupTrack(group)]), clips: st.clips, userGroups: [...(st.userGroups ?? []), group] };
          return { ...mid, ...reconcileState(mid) };
        });
        return id;
      },

      updateUserGroup: (id, patch) => set((s) => {
        const groups = s.userGroups ?? [];
        const old = groups.find((g) => g.id === id);
        if (!old) return s;
        const next: UserGroup = {
          ...old,
          ...(patch.name !== undefined && patch.name.trim() ? { name: patch.name.trim() } : {}),
          ...(patch.color ? { color: patch.color } : {}),
          ...(patch.words ? { words: normalizeWords(patch.words) } : {}),
        };
        const tracks = s.tracks.map((t) => {
          if (t.id === id) return { ...t, name: next.name, color: next.color };
          // trilhas de dentro que estavam na cor do grupo acompanham a cor nova
          if (t.parentId === id && t.color === old.color) return { ...t, color: next.color };
          return t;
        });
        const mid = { tracks, clips: s.clips, userGroups: groups.map((g) => (g.id === id ? next : g)) };
        return { ...mid, ...reconcileState(mid) };
      }),

      deleteUserGroup: (id) => set((s) => {
        const groups = s.userGroups ?? [];
        if (!groups.some((g) => g.id === id) && !s.tracks.some((t) => t.id === id)) return s;
        // As trilhas de dentro voltam para a pasta de fábrica que o nome delas diz ("Trompete" vai
        // para Outros, "Strings" para Teclados), com os áudios. A reorganização depois decide pelo
        // nome do arquivo, como se o grupo nunca tivesse existido; áudio que a IA mandou continua
        // na trilha dele. Tudo num passo só do Desfazer.
        const fixedFor = (name: string): RoutingTarget => {
          const r = routeByFixedName(name);
          return r && !['track-guia', 'track-click', 'track-maestro'].includes(r.target) ? r.target : 'track-outros';
        };
        const newParent = new Map<string, RoutingTarget>();
        for (const t of s.tracks) if (t.parentId === id) newParent.set(t.id, fixedFor(t.name.replace(/\s+\d+$/, '')));
        const tracks = s.tracks
          .filter((t) => t.id !== id)
          .map((t) => {
            const to = newParent.get(t.id);
            return to ? { ...t, parentId: to, color: s.tracks.find((p) => p.id === to)?.color ?? t.color } : t;
          })
          .map((t) => {
            // a lista de filhas de cada pasta acompanha a troca
            if (!t.isSubgroup) return t;
            const moved = [...newParent].filter(([, to]) => to === t.id).map(([child]) => child);
            return moved.length ? { ...t, children: [...t.children, ...moved.filter((c) => !t.children.includes(c))] } : t;
          });
        const clips = s.clips.map((c) => (c.trackId === id
          ? { ...c, trackId: 'track-outros', routingLocked: false }
          : c));
        const mid = { tracks, clips, userGroups: groups.filter((g) => g.id !== id) };
        const gone = new Set<string>([id]);
        return {
          ...mid,
          ...reconcileState(mid),
          selectedTrackIds: s.selectedTrackIds.filter((x) => !gone.has(x)),
          selectedTrackId: s.selectedTrackId && gone.has(s.selectedTrackId) ? null : s.selectedTrackId,
          // o canal do multigrupo apagado sai também da seleção do mixer
          mixerSelectedIds: s.mixerSelectedIds.filter((x) => !gone.has(x)),
          mixerSelectAnchor: s.mixerSelectAnchor && gone.has(s.mixerSelectAnchor) ? null : s.mixerSelectAnchor,
        };
      }),

      reconcileTracksAnnounced: () => {
        const before = get().clips.map((c) => c.trackId);
        get().reconcileTracks();
        const after = get().clips;
        const moved = after.filter((c, i) => c.trackId !== before[i]).length;
        set({ importProgress: {
          clipId: 'done',
          status: 'done',
          message: `Reorganização concluída: ${moved} ${moved === 1 ? 'clipe movido' : 'clipes movidos'}`,
          current: moved,
          total: after.length,
        } });
        setTimeout(() => set({ importProgress: null }), 4000);
      },
    }),
    {
      partialize: partializeHistory,
      equality: historyEqual,
      limit: HISTORY_LIMIT,
    }
  )
));

// O roteamento por nome e a IA (nameRouter, aiRouter, conferência) leem os multigrupos do projeto
// aberto por aqui. Só memória: abrir, criar, editar, apagar e Desfazer mudam a lista.
setActiveUserGroups(useStore.getState().userGroups);
useStore.subscribe((s, prev) => {
  if (s.userGroups !== prev.userGroups) setActiveUserGroups(s.userGroups);
});
