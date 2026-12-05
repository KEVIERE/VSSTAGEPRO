import { encodeWavInt16 } from '@/lib/wavEncoder';
import { ensureSongLoaded, getClipAudio, getClipSource, registerClipSource } from '@/lib/audioLibrary';
import type { ClipAudio } from '@/lib/audioLibrary';
import type { AudioClip, ProjectState, Track } from '@/types';
import { projectPlaylist, syncedShows } from '@/lib/shows';
import { withoutLoops } from '@/lib/regions';
import { keptAssetIndex, packageTrailer, readPackageTail, TRAILER_SIZE, VSC_MAGIC, writePackageTail, type KeptAsset, type PackageAsset, type PackageTail } from '@/lib/vssPackage';
import { desktopFile, desktopFilePath, desktopProjects, locateDesktopPath, sameFileVersion } from '@/lib/desktopProjectFiles';
import { extraManifestFields, projectExtras, type ProjectExtraAsset } from '@/lib/projectHooks';
import { isBlobUrl } from '@/lib/clipBlobUrls';
import { adoptSourceIds, cacheableSource, knownSourceId, pruneTrackLevels } from '@/lib/trackLevelCache';

type ProgressFn = (msg: string) => void;

function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('Operação cancelada', 'AbortError');
}


export type SavedManifest = {
  version: number;
  projectName: string;
  /** Placa de som desejada: ao abrir, o programa volta para ela e reaplica o roteamento abaixo. */
  audioInterface?: string;
  tracks: Track[];
  clips: AudioClip[];
  songs: ProjectState['songs'];
  blocks: ProjectState['blocks'];
  playlist: ProjectState['playlist'];
  playlistOrder: string[];
  shows?: ProjectState['shows'];
  activeShowId?: string | null;
  timelineOrder: string[];
  mixerVisible: boolean;
  playlistVisible: boolean;
  playlistMaximized: boolean;
  timelineVisible: boolean;
  mixerHeight: number;
  zoomH: number;
  zoomV: number;
  lrMasterActive: boolean;
  masterAntiClip?: boolean;
  masterOutputChannel?: number;
  masterOutputStereo?: boolean;
  masterOutputOff?: boolean;
  levelMatch?: boolean;
  /** Alvo em LUFS do "volume igual" escolhido pelo usuário. */
  levelMatchDb?: number;
  levelMatchLufs?: number;
  /** LR mágico ligado e os pans de antes dele (para o botão poder voltar depois de reabrir). */
  magicRoutingActive?: boolean;
  prevOutputChannels?: Record<string, number> | null;
  songLoudness?: Record<string, import('@/types').SongLoudness>;
  /**
   * Controle de volume: medidas (unidade por música) e último alvo. Só vão quando existem. A medida
   * de cada arquivo inteiro fica neste computador (trackLevelFileCache), fora do projeto.
   */
  trackLoudness?: ProjectState['trackLoudness'];
  trackLevelTargets?: ProjectState['trackLevelTargets'];
  /** Medida do original das músicas com limitador (o "antes"). */
  trackLevelOriginals?: ProjectState['trackLevelOriginals'];
  songKeys?: Record<string, { key: string; sig: string }>;
  dawMode?: boolean;
  lyricMaps?: ProjectState['lyricMaps'];
  lyricStyle?: ProjectState['lyricStyle'];
  musicianBook?: ProjectState['musicianBook'];
  /** Multigrupos criados pela pessoa neste projeto (nome, cor, palavras). As faixas mães e as de dentro vão em `tracks`. */
  userGroups?: ProjectState['userGroups'];
  /** Pads do Modo Show (os sons vão como áudios do pacote, "pad:N"). */
  samplePads?: import('@/lib/samplePads').SavedPads;
  /** Índice dos áudios no .vss; `sid` (opcional) é a identidade do conteúdo gravado byte a byte. */
  assets?: PackageAsset[];
};

export type SaveTarget =
  | { kind: 'package'; handle: FileSystemFileHandle }
  | { kind: 'folder'; dir: FileSystemDirectoryHandle; name: string }
  /** App do Mac: .vss pelo caminho no disco (salvar só a letra troca só o fim do arquivo). */
  | { kind: 'path'; path: string; name: string };

export interface LoadedProject {
  manifest: SavedManifest;
  sources: Map<string, Blob>;
  target?: SaveTarget;
}

// .vss (antigo .vsc): [magic][áudios...][manifest][f64 manifestOffset][u32 manifestLen][magic]
// (detalhes em vssPackage.ts). Áudio 100% de estúdio original sem nenhuma perda de qualidade.
const VSS_EXT = '.vss';
const VSC_EXT = '.vsc';

// Cada áudio aberto de um .vss é um pedaço do próprio arquivo. Guardar de onde veio cada pedaço
// permite salvar de novo trocando só o fim do arquivo quando nenhum áudio mudou.
const packageSlices = new WeakMap<Blob, { file: File; begin: number; size: number }>();

// O que foi gravado por último, para o ⌘S sem mudança nenhuma não gravar nada. `version` diz qual
// arquivo e em que estado ele ficou (se mudar no disco, grava de novo); `index`, o índice dos
// áudios que foi no texto (veja sameAsSaved).
let lastSaved: { version: string; json: string; index?: PackageAsset[] } | null = null;

/**
 * O ⌘S sem mudança ("Nada mudou"): o mesmo arquivo, no mesmo estado, e o mesmo texto do último
 * salvar. A identidade de um áudio (`sid`) lida depois do último salvar (a janela do Controle de
 * volume confere os arquivos) não conta como mudança: ela é opcional e vai junto no próximo salvar
 * de verdade. Só nesse caso o texto é montado de novo, com o índice de antes, para comparar.
 */
function sameAsSaved(version: string, json: string, index: ReadonlyArray<PackageAsset>, rebuild: (index: PackageAsset[]) => string): boolean {
  const saved = lastSaved;
  if (!saved || saved.version !== version) return false;
  if (saved.json === json) return true;
  const was = saved.index;
  if (!was || was.length !== index.length) return false;
  let newSid = false;
  for (let i = 0; i < index.length; i++) {
    const a = index[i];
    const b = was[i];
    if (a.clipId !== b.clipId || a.path !== b.path || a.offset !== b.offset || a.size !== b.size) return false;
    if (a.sid === b.sid) continue;
    // identidade trocada ou sumida não é só leitura nova: grava
    if (b.sid !== undefined) return false;
    newSid = true;
  }
  return newSid && rebuild(was) === saved.json;
}

function sanitize(name: string): string {
  return (name || '').replace(/[/\\:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim() || 'Sem Nome';
}

// Salvar de novo sem ter mudado o áudio não deve recodificar o WAV outra vez: o clipe que não
// mudou usa o mesmo blob já codificado da vez anterior. A chave inclui a referência do buffer em
// memória (troca sozinha se o áudio for substituído), então um áudio diferente nunca reaproveita
// o blob de outro. Fraca de propósito: quando a biblioteca solta o áudio, a cópia sai junto. Antes
// cada clipe salvo ficava com áudio e WAV presos na memória até fechar o programa.
const wavEncodeCache = new WeakMap<ClipAudio, Blob>();

function encodeWavCached(audio: ClipAudio): Blob {
  const cached = wavEncodeCache.get(audio);
  if (cached) return cached;
  const blob = new Blob([encodeWavInt16(audio)], { type: 'audio/wav' });
  wavEncodeCache.set(audio, blob);
  return blob;
}

// Picos da onda (servem só para desenhar) com 4 casas no arquivo. Antes iam com a precisão
// inteira: uns 19 caracteres por número e até 24.000 números por faixa, e num show grande o
// projeto passava de 100 MB de texto, montado na tela a cada ⌘S. Com 4 casas cada número tem no
// máximo 6 caracteres e o desenho fica igual (o que vira zero já não aparecia na tela).
const PEAK_SCALE = 10_000;
const compactPeakArrays = new WeakSet<number[]>();
const compactedPeaks = new WeakMap<number[], number[]>();

const compactPeak = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * PEAK_SCALE) / PEAK_SCALE : 0);

/** Os picos com 4 casas. O que já está assim volta o mesmo (sem cópia); o resto é feito uma vez só. */
export function compactPeaks(peaks: number[]): number[] {
  if (!Array.isArray(peaks) || peaks.length === 0 || compactPeakArrays.has(peaks)) return peaks;
  const done = compactedPeaks.get(peaks);
  if (done) return done;
  let i = 0;
  while (i < peaks.length && peaks[i] === compactPeak(peaks[i])) i++;
  if (i === peaks.length) {
    compactPeakArrays.add(peaks);
    return peaks;
  }
  const out = peaks.slice(0, i);
  for (; i < peaks.length; i++) out.push(compactPeak(peaks[i]));
  compactPeakArrays.add(out);
  compactedPeaks.set(peaks, out);
  return out;
}

export function buildManifestBase(state: ProjectState): SavedManifest {
  return manifestFrom(state, state.clips.map((c) => (Array.isArray(c.waveformPeaks) ? { ...c, waveformPeaks: compactPeaks(c.waveformPeaks) } : { ...c })));
}

// Os campos do manifest na ordem de sempre; `clips` entra pronto (a ordem das chaves decide o texto).
function manifestFrom(state: ProjectState, clips: AudioClip[]): SavedManifest {
  return {
    version: 3,
    projectName: state.projectName,
    tracks: state.tracks,
    clips,
    songs: state.songs.map(withoutLoops),
    blocks: state.blocks,
    playlist: projectPlaylist(state),
    playlistOrder: projectPlaylist(state).map((p) => p.songId),
    shows: syncedShows(state),
    activeShowId: state.activeShowId,
    timelineOrder: state.timelineOrder,
    mixerVisible: state.mixerVisible,
    playlistVisible: state.playlistVisible,
    playlistMaximized: state.playlistMaximized,
    timelineVisible: state.timelineVisible,
    mixerHeight: state.mixerHeight,
    zoomH: state.zoomH,
    zoomV: state.zoomV,
    lrMasterActive: state.lrMasterActive,
    masterAntiClip: state.masterAntiClip ?? false,
    masterOutputChannel: state.masterOutputChannel,
    masterOutputStereo: state.masterOutputStereo,
    masterOutputOff: state.masterOutputOff ?? false,
    levelMatch: state.levelMatch ?? false,
    levelMatchDb: state.levelMatchDb,
    levelMatchLufs: state.levelMatchLufs,
    magicRoutingActive: (state as ProjectState & { magicRoutingActive?: boolean }).magicRoutingActive ?? false,
    prevOutputChannels: (state as ProjectState & { prevOutputChannels?: Record<string, number> | null }).prevOutputChannels ?? null,
    songLoudness: state.songLoudness ?? {},
    songKeys: state.songKeys ?? {},
    dawMode: state.dawMode,
    audioInterface: state.audioInterface,
    lyricMaps: state.lyricMaps,
    lyricStyle: state.lyricStyle ?? null,
    musicianBook: state.musicianBook ?? null,
    // projeto sem multigrupo sai igual ao de antes, byte a byte
    ...(state.userGroups && state.userGroups.length ? { userGroups: state.userGroups } : {}),
    // Controle de volume (medidas e último alvo), só de trilhas e músicas que existem e só quando
    // há alguma coisa: projeto que nunca usou sai igual ao de antes
    ...pruneTrackLevels(state),
    // pads do Modo Show e outras partes que vivem fora do estado principal
    ...extraManifestFields(),
  };
}

// Texto do manifest montado por partes. Antes cada ⌘S transformava em texto todos os picos da onda
// de novo (num show grande, uns 20 MB de números, de 190 a 280 ms com a tela parada), mesmo sem
// nenhum clipe mexido. Agora o texto dos picos de cada clipe é feito uma vez e guardado junto do
// próprio array de picos (que nunca é mexido depois de pronto, como já supõe `compactPeaks`): o
// resto do clipe e do manifest, que é pequeno, continua saindo do JSON.stringify de sempre, com uma
// marca no lugar dos picos e dos clipes. O resultado é o mesmo texto, byte a byte, de antes, e a
// comparação "nada mudou" (`lastSaved.json === json`) continua valendo. Guardado pelo array de
// picos, e não pelo clipe, o texto não se repete a cada versão do clipe no Desfazer.
const MARK = `@@vs-manifesto-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}@@`;
const MARK_JSON = JSON.stringify(MARK);
const peaksJson = new WeakMap<number[], string>();

/** Troca o valor-marca da chave `key` (a primeira que aparece) pelo texto `value`; null se não achar. */
function spliceMark(json: string, key: string, value: string): string | null {
  const needle = `"${key}":${MARK_JSON}`;
  const at = json.indexOf(needle);
  if (at < 0) return null;
  return json.slice(0, at + key.length + 3) + value + json.slice(at + needle.length);
}

function peaksText(peaks: number[]): string {
  let text = peaksJson.get(peaks);
  if (text === undefined) {
    text = JSON.stringify(peaks);
    peaksJson.set(peaks, text);
  }
  return text;
}

/** O texto de um clipe no manifest: o mesmo de `{ ...c, waveformPeaks: compactPeaks(...), filePath }`. */
function clipJson(clip: AudioClip, filePath: string | undefined): string {
  // os picos do original guardados na marca do limitador vão compactados como os da onda
  const lim = clip.volumeLimit;
  const c = lim && Array.isArray(lim.origPeaks) ? { ...clip, volumeLimit: { ...lim, origPeaks: compactPeaks(lim.origPeaks) } } : clip;
  const peaks = Array.isArray(c.waveformPeaks) ? compactPeaks(c.waveformPeaks) : null;
  const base = peaks ? { ...c, waveformPeaks: MARK as unknown as number[] } : { ...c };
  const text = JSON.stringify(filePath ? { ...base, filePath } : base);
  if (!peaks) return text;
  const withPeaks = spliceMark(text, 'waveformPeaks', peaksText(peaks));
  if (withPeaks !== null) return withPeaks;
  const full = { ...c, waveformPeaks: peaks };
  return JSON.stringify(filePath ? { ...full, filePath } : full);
}

/**
 * O texto do manifest que vai para o arquivo: igual a montar `buildManifestBase`, trocar o nome,
 * pôr o caminho de cada áudio (`withAssetPaths`), o índice (`assets`) e fazer o JSON.stringify.
 */
export function manifestJson(
  state: ProjectState,
  projectName: string,
  assets: ReadonlyArray<{ clip: { id: string }; relPath: string }>,
  index?: PackageAsset[],
): string {
  const manifest = manifestFrom(state, MARK as unknown as AudioClip[]);
  manifest.projectName = projectName;
  if (index) manifest.assets = index;
  const pathById = new Map(assets.map((a) => [a.clip.id, a.relPath]));
  const clips = `[${state.clips.map((c) => clipJson(c, pathById.get(c.id))).join(',')}]`;
  const json = spliceMark(JSON.stringify(manifest), 'clips', clips);
  if (json !== null) return json;
  // não acontece (a marca é única): do jeito de antes
  const legacy = buildManifestBase(state);
  legacy.projectName = projectName;
  withAssetPaths(legacy, assets as AssetPlan[]);
  if (index) legacy.assets = index;
  return JSON.stringify(legacy);
}

// O arquivo original vai como foi importado (um MP3 continua MP3); só o áudio sem arquivo vira WAV.
function assetExtension(clip: AudioClip): string {
  if (!getClipSource(clip.id)) return 'wav';
  // com o limitador do Controle de volume o clipe toca uma versão em WAV de 24 bits
  if (clip.volumeLimit) return 'wav';
  const ext = clip.fileName.match(/\.([a-z0-9]{2,5})$/i)?.[1];
  return ext ? ext.toLowerCase() : 'wav';
}

interface AssetPlan {
  clip: AudioClip;
  relPath: string;
}

function planAssets(state: ProjectState): Array<{ songId: string; assets: AssetPlan[] }> {
  const trackName = new Map<string, string>();
  state.tracks.forEach((t) => trackName.set(t.id, t.name));
  return state.songs.map((song) => {
    const songClips = state.clips
      .filter((c) => c.songId === song.id)
      .sort((a, b) => a.startTime - b.startTime);
    const assets = songClips.map((clip, idx) => {
      const tName = sanitize(trackName.get(clip.trackId) ?? 'Faixa');
      const order = String(idx + 1).padStart(2, '0');
      // a versão do limitador tem nome próprio: numa pasta de projeto, gravar por cima do arquivo
      // original (que o Controle de volume ainda lê para voltar ao original) apagaria o original
      const limited = clip.volumeLimit ? ' (limitado)' : '';
      return { clip, relPath: `Músicas/${sanitize(song.name)}/${order} - ${tName}${limited}.${assetExtension(clip)}` };
    });
    return { songId: song.id, assets };
  });
}

/** Entrega o arquivo de cada clipe direto do disco, um por vez, sem abrir o áudio na memória. */
async function forEachAsset(
  state: ProjectState,
  onProgress: ProgressFn,
  write: (asset: AssetPlan, data: Blob | null, extra?: ProjectExtraAsset) => Promise<void>,
  signal?: AbortSignal,
  extrasFirst = false,
): Promise<AssetPlan[]> {
  const plan = planAssets(state);
  const extras = extraAssets();
  const extraById = new Map(extras.map((x) => [x.plan.clip.id, x.extra]));
  const all = [...plan.flatMap((p) => p.assets), ...extras.map((x) => x.plan)];
  // na pasta de projeto os de fora vão primeiro: os originais do Controle de volume são copiados
  // antes de qualquer áudio das músicas ser regravado (a ordenação mantém a ordem de cada grupo)
  if (extrasFirst) all.sort((a, b) => Number(!extraById.has(a.clip.id)) - Number(!extraById.has(b.clip.id)));
  const total = Math.max(1, all.length);
  // Conta arquivos (cada faixa de cada música), não músicas: antes a tela dizia "1 de 225" com
  // 14 músicas no projeto, e parecia que o programa via músicas que não existem.
  const songNames = new Map(state.songs.map((sg) => [sg.id, sg.name]));
  const trackNames = new Map(state.tracks.map((t) => [t.id, t.name]));
  const songOrder = new Map(plan.filter((p) => p.assets.length > 0).map((p, i) => [p.songId, i + 1]));
  const songsWithAudio = plan.filter((p) => p.assets.length > 0).length;
  let done = 0;
  const progress = throttledProgress(onProgress);

  try {
    for (const a of all) {
      checkCancelled(signal);
      done++;
      const extra = extraById.get(a.clip.id);
      if (extra) {
        progress.report(extra.id.startsWith('cv')
          ? `Salvando os originais do Controle de volume: ${done} de ${total} arquivos`
          : `Salvando os sons dos pads: ${done} de ${total} arquivos`);
      } else {
        const song = songNames.get(a.clip.songId) ?? 'Música';
        const track = trackNames.get(a.clip.trackId) ?? 'Faixa';
        progress.report(`Salvando os áudios: ${done} de ${total} arquivos · música ${songOrder.get(a.clip.songId) ?? 1} de ${Math.max(1, songsWithAudio)} · ${song}, ${track}`);
      }
      const data = await assetData(a, extra);
      checkCancelled(signal);
      await write(a, data, extra);
    }
    progress.flush();
  } finally {
    progress.cancel();
  }
  return all;
}

const PROGRESS_MS = 100;
const clockNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * Mensagens de progresso do salvar, no máximo uma a cada 100 ms. Cada mensagem redesenha a barra
 * de baixo (e, com ela, parte da tela): com 225 áudios que já estão no disco, eram centenas de
 * redesenhos em poucos segundos. A que fica guardada sai quando dá o tempo (um áudio demorado
 * mostra o nome certo) ou no fim do laço (`flush`); `cancel` descarta (erro ou cancelado).
 */
export function throttledProgress(onProgress: ProgressFn, ms = PROGRESS_MS, now: () => number = clockNow) {
  let last = -Infinity;
  let pending: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const send = (msg: string) => {
    last = now();
    pending = null;
    onProgress(msg);
  };
  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    report(msg: string) {
      const wait = last + ms - now();
      if (wait <= 0 && timer === null) {
        send(msg);
        return;
      }
      pending = msg;
      if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          if (pending !== null) send(pending);
        }, Math.max(0, wait));
      }
    },
    flush() {
      stop();
      if (pending !== null) send(pending);
    },
    cancel() {
      stop();
      pending = null;
    },
  };
}

/**
 * O arquivo de um áudio para gravar. Testa se o original ainda abre; se o arquivo foi movido ou o
 * descritor expirou, refaz a partir do áudio em memória.
 */
async function assetData(a: AssetPlan, extra?: ProjectExtraAsset): Promise<Blob | null> {
  if (extra) return extra.blob().catch(() => null);
  let data: Blob | null = getClipSource(a.clip.id);
  if (data) {
    try {
      await data.slice(0, 16).arrayBuffer();
    } catch {
      data = null;
    }
  }
  if (!data) {
    let audio = getClipAudio(a.clip.id);
    if (!audio) {
      await ensureSongLoaded(a.clip.songId).catch(() => {});
      audio = getClipAudio(a.clip.id);
    }
    if (audio) {
      try {
        data = encodeWavCached(audio);
      } catch { /* ignore: salva sem este áudio e avisa no resumo */ }
    }
  }
  return data;
}

/**
 * A identidade do conteúdo para o índice do .vss (`sid`): só quando o que vai para o arquivo é o
 * próprio arquivo do clipe, byte a byte, e a identidade dele já foi lida. Áudio refeito a partir
 * da memória (assetData) é outro arquivo e não leva. Ao abrir ou depois de salvar, o pedaço novo
 * herda a identidade e a medida do Controle de volume continua valendo sem conferir de novo.
 */
function verbatimSid(clipId: string, data: Blob | null | undefined): { sid?: string } {
  if (!data || data.size === 0 || data !== getClipSource(clipId)) return {};
  const id = knownSourceId(data);
  return cacheableSource(id) ? { sid: id } : {};
}

/** Os pedaços recém-lidos de um .vss herdam a identidade que o índice traz (só a que confere). */
function adoptIndexIds(index: ReadonlyArray<PackageAsset>, sources: ReadonlyMap<string, Blob>): void {
  adoptSourceIds(index.map((a) => [sources.get(a.clipId), a.sid] as const));
}

/** Áudios de fora das músicas (os sons dos pads), no formato dos áudios das faixas. */
function extraAssets(): Array<{ plan: AssetPlan; extra: ProjectExtraAsset }> {
  return projectExtras().flatMap((x) => x.assets()).map((extra) => ({
    plan: { clip: { id: extra.id, songId: '', trackId: '' } as AudioClip, relPath: extra.relPath },
    extra,
  }));
}

function withAssetPaths(manifest: SavedManifest, assets: AssetPlan[]) {
  const pathById = new Map(assets.map((a) => [a.clip.id, a.relPath]));
  manifest.clips = manifest.clips.map((c) => {
    const relPath = pathById.get(c.id);
    return relPath ? { ...c, filePath: relPath } : c;
  });
}

type DirHandle = FileSystemDirectoryHandle & {
  values: () => AsyncIterable<FileSystemHandle>;
};

type FsPickerWindow = Window & {
  showDirectoryPicker?: (opts?: { mode?: 'read' | 'readwrite'; id?: string }) => Promise<DirHandle>;
  showSaveFilePicker?: (opts?: {
    suggestedName?: string;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<FileSystemFileHandle>;
  showOpenFilePicker?: (opts?: {
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
    multiple?: boolean;
  }) => Promise<FileSystemFileHandle[]>;
};

function fsWin(): FsPickerWindow {
  return window as unknown as FsPickerWindow;
}

// Dentro de uma moldura (ex.: a prévia), o navegador bloqueia as janelas de escolher local.
function inSubFrame(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function isSecurityError(err: unknown): boolean {
  return (err as DOMException)?.name === 'SecurityError';
}

const FOLDER_SAVE_UNAVAILABLE =
  'Salvar em pasta precisa do VS Stage aberto em uma janela própria do Chrome, Edge, Arc ou Brave. Enquanto isso, use "Arquivo único .vss".';
const PICKER_BLOCKED = 'O navegador bloqueou a janela de escolha. Abra o VS Stage em uma janela própria e tente de novo.';

export function isFolderSaveSupported(): boolean {
  return typeof fsWin().showDirectoryPicker === 'function' && !inSubFrame();
}

export function canChooseSaveLocation(): boolean {
  return typeof fsWin().showSaveFilePicker === 'function' && !inSubFrame();
}

function stripProjectExt(name: string): string {
  return name.replace(/\.(vss|vsc)$/i, '');
}

export function vssFileName(name: string): string {
  return `${sanitize(stripProjectExt(name))}${VSS_EXT}`;
}
export const vscFileName = vssFileName; // compatibilidade com código existente

// `compact`: projeto que vai abrir na tela. Os picos já entram com 4 casas (projeto salvo por uma
// versão antiga): o salvar não precisa fazer uma cópia deles depois.
function parseManifest(text: string, compact = true): SavedManifest {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('O arquivo do projeto está corrompido ou não é um projeto do VS Stage.');
  }
  const m = data as Partial<SavedManifest> | null;
  if (!m || typeof m !== 'object' || !Array.isArray(m.tracks) || !Array.isArray(m.clips) || !Array.isArray(m.songs)) {
    throw new Error('O arquivo escolhido não é um projeto válido do VS Stage.');
  }
  if (compact) {
    for (const c of m.clips) {
      if (c && Array.isArray(c.waveformPeaks)) c.waveformPeaks = compactPeaks(c.waveformPeaks);
    }
  }
  return m as SavedManifest;
}

function pickWithInput(configure: (input: HTMLInputElement) => void): Promise<File[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    configure(input);
    document.body.appendChild(input);
    let settled = false;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      if (files.length) resolve(files);
      else reject(new DOMException('Cancelado', 'AbortError'));
    };
    input.addEventListener('change', () => finish(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => finish([]));
    input.click();
  });
}

function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 120_000);
}

async function writeFile(dir: FileSystemDirectoryHandle, name: string, data: Blob, signal?: AbortSignal) {
  const fh = await dir.getFileHandle(name, { create: true });
  const ws = await fh.createWritable();
  try {
    checkCancelled(signal);
    await ws.write(data);
    checkCancelled(signal);
    await ws.close();
  } catch (err) {
    await ws.abort().catch(() => undefined);
    throw err;
  }
}

async function isSameFile(dir: FileSystemDirectoryHandle, name: string, src: Blob | null): Promise<boolean> {
  if (!(src instanceof File)) return false;
  try {
    const existing = await (await dir.getFileHandle(name)).getFile();
    return existing.size === src.size && existing.lastModified === src.lastModified;
  } catch {
    return false;
  }
}

async function writeProjectFolder(projDir: FileSystemDirectoryHandle, projName: string, state: ProjectState, onProgress: ProgressFn, signal?: AbortSignal) {
  // os áudios de fora das músicas (os originais do Controle de volume) vão primeiro e, depois de
  // salvar, passam a ser lidos dos arquivos da pasta: o arquivo antigo pode ter sido regravado
  const extraFiles = new Map<string, { dir: FileSystemDirectoryHandle; fileName: string }>();
  const assets = await forEachAsset(state, onProgress, async (a, data, extra) => {
    if (!data) return;
    const parts = a.relPath.split('/');
    let dir: FileSystemDirectoryHandle = projDir;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i], { create: true });
    }
    const fileName = parts[parts.length - 1];
    if (extra) extraFiles.set(extra.id, { dir, fileName });
    // o áudio que já está nessa pasta não é regravado: mais rápido e não invalida o arquivo em uso
    if (await isSameFile(dir, fileName, extra ? extra.current() : getClipSource(a.clip.id))) return;
    await writeFile(dir, fileName, data, signal);
  }, signal, true);
  if (extraFiles.size > 0) {
    const sources = new Map<string, Blob>();
    for (const [id, f] of extraFiles) {
      try {
        sources.set(id, await (await f.dir.getFileHandle(f.fileName)).getFile());
      } catch { /* fica o de antes */ }
    }
    if (sources.size > 0) for (const x of projectExtras()) x.rebind(sources);
  }

  checkCancelled(signal);
  onProgress('Gravando arquivo do projeto...');
  // sem recuo: com os picos da onda um por linha, o recuo deixava o arquivo com quase o dobro
  await writeFile(projDir, `${projName}.vsproj`, new Blob([manifestJson(state, projName, assets)], { type: 'application/json' }), signal);
}

export async function saveProjectAsFolder(state: ProjectState, projectName: string, onProgress: ProgressFn, signal?: AbortSignal, requireNew = false): Promise<SaveTarget> {
  const picker = fsWin().showDirectoryPicker;
  if (!picker || inSubFrame()) throw new Error(FOLDER_SAVE_UNAVAILABLE);
  let parentDir: DirHandle;
  try {
    parentDir = await picker({ mode: 'readwrite', id: 'vs-save' });
  } catch (err) {
    if (isSecurityError(err)) throw new Error(FOLDER_SAVE_UNAVAILABLE);
    throw err;
  }
  checkCancelled(signal);
  const projName = sanitize(projectName);
  if (requireNew) {
    try {
      await parentDir.getDirectoryHandle(projName);
      throw new Error(`Já existe uma pasta chamada "${projName}". Escolha outro local para não sobrescrever arquivos.`);
    } catch (err) {
      if ((err as DOMException)?.name !== 'NotFoundError') throw err;
    }
  }
  const projDir = await parentDir.getDirectoryHandle(projName, { create: true });
  await writeProjectFolder(projDir, projName, state, onProgress, signal);
  return { kind: 'folder', dir: projDir, name: projName };
}

type Chunk = Blob | ArrayBuffer;

/** O que acabou de ser gravado no .vss: tamanho final, onde ficou o manifest e o índice dos áudios. */
interface WrittenIndex {
  size: number;
  manifestStart: number;
  index: PackageAsset[];
}

async function writePackage(
  state: ProjectState,
  projectName: string,
  onProgress: ProgressFn,
  write: (chunk: Chunk) => Promise<void>,
  signal?: AbortSignal,
): Promise<{ missingCount: number; json: string; written: WrittenIndex }> {
  checkCancelled(signal);
  const enc = new TextEncoder();
  const magic = enc.encode(VSC_MAGIC);
  await write(magic.buffer as ArrayBuffer);

  const index: NonNullable<SavedManifest['assets']> = [];
  let offset = 0;
  let missingCount = 0;
  const assets = await forEachAsset(state, onProgress, async (a, data) => {
    const size = data?.size ?? 0;
    if (!data || size === 0) {
      missingCount++;
    }
    index.push({ clipId: a.clip.id, path: a.relPath, offset, size, ...verbatimSid(a.clip.id, data) });
    if (data) await write(data);
    offset += size;
  }, signal);

  checkCancelled(signal);
  onProgress('Gravando pacote...');
  const json = manifestJson(state, projectName, assets, index);
  const manifestBytes = enc.encode(json);
  await write(manifestBytes.buffer as ArrayBuffer);

  await write(packageTrailer(magic.byteLength + offset, manifestBytes.byteLength));

  const manifestStart = magic.byteLength + offset;
  return { missingCount, json, written: { size: manifestStart + manifestBytes.byteLength + TRAILER_SIZE, manifestStart, index } };
}

async function writePackageToHandle(state: ProjectState, handle: FileSystemFileHandle, onProgress: ProgressFn, signal?: AbortSignal): Promise<{ missingCount: number; json: string; written: WrittenIndex }> {
  const ws = await handle.createWritable();
  try {
    const res = await writePackage(state, stripProjectExt(handle.name), onProgress, (chunk) => ws.write(chunk), signal);
    checkCancelled(signal);
    await ws.close();
    return res;
  } catch (err) {
    await ws.abort().catch(() => undefined);
    throw err;
  }
}

/**
 * Os pedaços de cada áudio no arquivo que acabou de ser gravado, pelo índice que foi nele. Antes o
 * programa lia e analisava de novo o projeto inteiro só para achar essas posições (num show grande,
 * a tela parava a cada salvar). null quando o arquivo não está como foi gravado: aí lê do arquivo.
 */
async function slicesFromIndex(file: File, written: WrittenIndex): Promise<Map<string, Blob> | null> {
  if (file.size !== written.size) return null;
  const tail = await readPackageTail(file);
  if (!tail || tail.manifestStart !== written.manifestStart) return null;
  const dataStart = VSC_MAGIC.length;
  const sources = new Map<string, Blob>();
  for (const a of written.index) {
    if (!a.size) continue;
    const begin = dataStart + a.offset;
    if (begin + a.size > tail.manifestStart) continue;
    const slice = file.slice(begin, begin + a.size);
    packageSlices.set(slice, { file, begin, size: a.size });
    sources.set(a.clipId, slice);
  }
  // os mesmos bytes que acabaram de ser gravados: a identidade já lida passa para o pedaço novo
  adoptIndexIds(written.index, sources);
  return sources;
}

// Os áudios abertos de um .vsc apontam para o arquivo antigo; depois de regravá-lo, passam a apontar para o novo.
async function rebindPackageSources(state: ProjectState, handle: FileSystemFileHandle, written?: WrittenIndex) {
  try {
    const file = await handle.getFile();
    const sources = (written && await slicesFromIndex(file, written)) ?? (await readPackage(file, () => undefined, false)).sources;
    for (const c of state.clips) {
      const src = sources.get(c.id);
      if (src) registerClipSource(c.id, c.songId, src);
    }
    projectExtras().forEach((x) => x.rebind(sources));
    releaseSavedBlobUrls(state, sources);
  } catch (err) {
    // Não-crítico: se o handle ainda estiver temporariamente bloqueado pelo OS após o close(),
    // o arquivo já foi gravado no disco com sucesso absoluto.
    console.warn('[projectSaver] rebind pós-salvamento ignorado:', err);
  }
}

/** Devolve onde o projeto ficou salvo, ou null quando o navegador só permitiu baixar o arquivo. */
export async function saveProjectAsPackage(state: ProjectState, fileName: string, onProgress: ProgressFn, signal?: AbortSignal, rebind = true): Promise<{ target: SaveTarget | null; missingCount: number }> {
  const name = vssFileName(fileName);
  const desktop = desktopProjects();
  if (desktop) {
    const picked = await desktop.projectPickSave(name);
    if (!picked) throw new DOMException('Cancelado', 'AbortError');
    checkCancelled(signal);
    const currentTarget = (state as ProjectState & { saveTarget?: SaveTarget | null }).saveTarget;
    if (!rebind && currentTarget?.kind === 'path' && currentTarget.path === picked.path) {
      throw new Error('Escolha outro arquivo para preservar o projeto original.');
    }
    const { missingCount, written } = await writePackageToPath(state, picked.path, stripProjectExt(picked.name), onProgress, signal);
    if (rebind) await rebindDesktopSources(state, picked.path, written);
    return { target: { kind: 'path', path: picked.path, name: picked.name }, missingCount };
  }
  const picker = fsWin().showSaveFilePicker;
  if (picker && !inSubFrame()) {
    let handle: FileSystemFileHandle | null = null;
    try {
      handle = await picker({
        suggestedName: name,
        types: [{ description: 'Projeto VS Stage (.vss)', accept: { 'application/octet-stream': [VSS_EXT, VSC_EXT] } }],
      });
    } catch (err) {
      if (!isSecurityError(err)) throw err;
    }
    if (handle) {
      checkCancelled(signal);
      const currentTarget = (state as ProjectState & { saveTarget?: SaveTarget | null }).saveTarget;
      if (!rebind && currentTarget?.kind === 'package' && await handle.isSameEntry(currentTarget.handle)) {
        throw new Error('Escolha outro arquivo para preservar o projeto original.');
      }
      const { missingCount, written } = await writePackageToHandle(state, handle, onProgress, signal);
      if (rebind) await rebindPackageSources(state, handle, written);
      return { target: { kind: 'package', handle }, missingCount };
    }
  }

  const parts: Chunk[] = [];
  const { missingCount } = await writePackage(state, stripProjectExt(name), onProgress, async (chunk) => { parts.push(chunk); }, signal);
  checkCancelled(signal);
  downloadBlob(new Blob(parts, { type: 'application/octet-stream' }), name);
  return { target: null, missingCount };
}

type PermissionHandle = FileSystemHandle & {
  queryPermission?: (d: { mode: 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (d: { mode: 'readwrite' }) => Promise<PermissionState>;
};

async function ensureWritable(handle: FileSystemHandle) {
  const h = handle as PermissionHandle;
  if (!h.queryPermission || !h.requestPermission) return;
  if (await h.queryPermission({ mode: 'readwrite' }) === 'granted') return;
  if (await h.requestPermission({ mode: 'readwrite' }) !== 'granted') {
    throw new Error('Sem permissão para gravar no arquivo do projeto. Use "Salvar Projeto..." para escolher outro local.');
  }
}

export function saveTargetLabel(target: SaveTarget): string {
  return target.kind === 'package' ? target.handle.name : target.name;
}

/** Os áudios do projeto, cada um já dentro do arquivo; null se algum é novo ou veio de outro lugar. */
function keptAssets(state: ProjectState, fromThisFile: (file: File) => boolean): { assets: AssetPlan[]; kept: KeptAsset[] } | null {
  const assets = planAssets(state).flatMap((p) => p.assets);
  const kept: KeptAsset[] = [];
  for (const a of assets) {
    const src = getClipSource(a.clip.id);
    const from = src ? packageSlices.get(src) : undefined;
    // o pedaço precisa ser deste mesmo arquivo, do jeito que ele está no disco agora
    if (!from || !fromThisFile(from.file)) return null;
    kept.push({ clipId: a.clip.id, path: a.relPath, begin: from.begin, size: from.size, ...verbatimSid(a.clip.id, src) });
  }
  for (const { plan, extra } of extraAssets()) {
    const src = extra.current();
    const from = src ? packageSlices.get(src) : undefined;
    if (!from || !fromThisFile(from.file)) return null;
    kept.push({ clipId: extra.id, path: plan.relPath, begin: from.begin, size: from.size });
    assets.push(plan);
  }
  return { assets, kept };
}

/**
 * Para salvar só o que mudou: os áudios que já estão neste arquivo (ficam no lugar) e os novos
 * (vão para o fim). `plans` é a lista inteira, na ordem de sempre.
 */
function splitAssets(state: ProjectState, fromThisFile: (file: File) => boolean): {
  plans: AssetPlan[]; kept: KeptAsset[]; fresh: Array<{ plan: AssetPlan; extra?: ProjectExtraAsset }>;
} {
  const plans: AssetPlan[] = [];
  const kept: KeptAsset[] = [];
  const fresh: Array<{ plan: AssetPlan; extra?: ProjectExtraAsset }> = [];
  const place = (plan: AssetPlan, src: Blob | null | undefined, extra?: ProjectExtraAsset) => {
    plans.push(plan);
    const from = src ? packageSlices.get(src) : undefined;
    if (from && fromThisFile(from.file)) {
      kept.push({ clipId: plan.clip.id, path: plan.relPath, begin: from.begin, size: from.size, ...(extra ? {} : verbatimSid(plan.clip.id, src)) });
    } else fresh.push({ plan, extra });
  };
  for (const a of planAssets(state).flatMap((p) => p.assets)) place(a, getClipSource(a.clip.id));
  for (const { plan, extra } of extraAssets()) place(plan, extra.current(), extra);
  return { plans, kept, fresh };
}

function tailManifestJson(state: ProjectState, projectName: string, assets: AssetPlan[], index: PackageAsset[]): string {
  return manifestJson(state, projectName, assets, index);
}

type TailResult = WrittenIndex | 'unchanged' | false;
const TAIL_PROGRESS = 'Gravando o projeto (os áudios já estão no arquivo)...';

// O manifest vai para o app como ArrayBuffer: sem copiar de novo quando ele já é o buffer inteiro.
function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer as ArrayBuffer;
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Salvar de novo sem ter mudado nenhum áudio (só letras, mixagem, ordem): troca só o fim do .vss.
 * Devolve false quando algum áudio é novo ou veio de outro arquivo; aí o .vss é regravado inteiro.
 * No navegador, a API de arquivos ainda copia o arquivo inteiro por baixo; no app do Mac, não.
 */
async function writeTailToHandle(state: ProjectState, handle: FileSystemFileHandle, onProgress: ProgressFn, signal?: AbortSignal): Promise<TailResult> {
  const file = await handle.getFile();
  const tail = await readPackageTail(file);
  if (!tail) return false;
  const plan = keptAssets(state, (f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified);
  const index = plan && keptAssetIndex(plan.kept, tail);
  if (!plan || !index) return false;
  const json = tailManifestJson(state, stripProjectExt(handle.name), plan.assets, index);
  if (sameAsSaved(handleVersion(file), json, index, (was) => tailManifestJson(state, stripProjectExt(handle.name), plan.assets, was))) return 'unchanged';

  checkCancelled(signal);
  onProgress(TAIL_PROGRESS);
  const ws = await handle.createWritable({ keepExistingData: true });
  let size: number;
  try {
    size = await writePackageTail({
      write: (params) => ws.write(params),
      truncate: (n) => ws.truncate(n),
    }, tail.manifestStart, json);
    checkCancelled(signal);
    await ws.close();
  } catch (err) {
    await ws.abort().catch(() => undefined);
    throw err;
  }
  lastSaved = { version: handleVersion(await handle.getFile()), json, index };
  return { size, manifestStart: tail.manifestStart, index };
}

function handleVersion(file: File): string {
  return `arquivo|${file.name}|${file.size}|${file.lastModified}`;
}

function pathVersion(filePath: string, info: { size: number; mtimeMs: number }): string {
  return `caminho|${filePath}|${info.size}|${info.mtimeMs}`;
}

/** App do Mac: troca o fim do .vss no próprio arquivo, sem copiar nada. */
async function writeTailToPath(state: ProjectState, target: { path: string; name: string }, onProgress: ProgressFn, signal?: AbortSignal): Promise<TailResult> {
  const api = desktopProjects();
  if (!api) return false;
  const info = await api.projectInfo(target.path);
  if (info.manifestStart == null || info.manifestLen == null) return false;
  const tail: PackageTail = { manifestStart: info.manifestStart, manifestLen: info.manifestLen };
  const plan = keptAssets(state, (f) => desktopFilePath(f) === target.path && sameFileVersion(f, info));
  const index = plan && keptAssetIndex(plan.kept, tail);
  if (!plan || !index) return false;
  const json = tailManifestJson(state, stripProjectExt(target.name), plan.assets, index);
  if (sameAsSaved(pathVersion(target.path, info), json, index, (was) => tailManifestJson(state, stripProjectExt(target.name), plan.assets, was))) return 'unchanged';

  checkCancelled(signal);
  onProgress(TAIL_PROGRESS);
  const bytes = new TextEncoder().encode(json);
  const res = await api.projectWriteTail(target.path, {
    expectedSize: info.size,
    expectedManifestStart: tail.manifestStart,
    manifest: exactBuffer(bytes),
  });
  if (!res.ok) return false;
  lastSaved = { version: pathVersion(target.path, res), json, index };
  return { size: res.size, manifestStart: res.manifestStart, index };
}

const IPC_PIECE = 8 * 1024 * 1024;

/**
 * App do Mac: salvar só o que mudou. Os áudios que já estão no .vss ficam no lugar; os novos
 * (música importada, voz gravada, som de pad...) entram no fim do arquivo, seguidos do manifest.
 * Devolve false quando não há áudio novo (o salvar só do fim cuida), quando o app é antigo, quando
 * o arquivo mudou no disco ou quando sobra muito áudio apagado (aí regrava inteiro e enxuga).
 */
async function writeAppendToPath(
  state: ProjectState, target: { path: string; name: string }, onProgress: ProgressFn, signal?: AbortSignal,
): Promise<{ missingCount: number; written: WrittenIndex } | false> {
  const api = desktopProjects();
  if (!api?.projectAppendOpen || !api.projectAppendData || !api.projectAppendClose || !api.projectAppendAbort) return false;
  const info = await api.projectInfo(target.path);
  if (info.manifestStart == null || info.manifestLen == null) return false;
  const tail: PackageTail = { manifestStart: info.manifestStart, manifestLen: info.manifestLen };
  const split = splitAssets(state, (f) => desktopFilePath(f) === target.path && sameFileVersion(f, info));
  if (split.fresh.length === 0) return false;
  // áudio deste mesmo arquivo, mas de quando ele era outro no disco: não é áudio novo (anexar
  // copiaria o projeto inteiro de novo no fim); regrava inteiro
  const staleOwn = split.fresh.some(({ plan, extra }) => {
    const src = extra ? extra.current() : getClipSource(plan.clip.id);
    const from = src ? packageSlices.get(src) : undefined;
    return !!from && desktopFilePath(from.file) === target.path;
  });
  if (staleOwn) return false;
  const keptIndex = keptAssetIndex(split.kept, tail);
  if (!keptIndex) return false;

  checkCancelled(signal);
  const open = await api.projectAppendOpen(target.path, { expectedSize: info.size, expectedManifestStart: info.manifestStart });
  if (!open.ok) return false;
  const index: PackageAsset[] = [...keptIndex];
  let pos = open.start;
  let missingCount = 0;
  const written = new Map<Blob, { offset: number; size: number }>();
  const sameVersion = new Map<string, boolean>();
  const progress = throttledProgress(onProgress);
  try {
    let done = 0;
    for (const { plan, extra } of split.fresh) {
      checkCancelled(signal);
      done++;
      progress.report(`Salvando só o que mudou: ${done} de ${split.fresh.length} ${split.fresh.length === 1 ? 'áudio novo' : 'áudios novos'}`);
      const data = await assetData(plan, extra);
      checkCancelled(signal);
      if (!data || data.size === 0) {
        missingCount++;
        index.push({ clipId: plan.clip.id, path: plan.relPath, offset: pos - VSC_MAGIC.length, size: 0 });
        continue;
      }
      // clipe copiado de um áudio novo: grava o áudio uma vez só
      const again = written.get(data);
      if (again) {
        index.push({ clipId: plan.clip.id, path: plan.relPath, ...again, ...(extra ? {} : verbatimSid(plan.clip.id, data)) });
        continue;
      }
      // áudio que está em outro .vss do disco: o app copia de lá direto
      const from = packageSlices.get(data);
      const src = from ? desktopFilePath(from.file) : null;
      let copied = false;
      if (from && src && src !== target.path && api.projectAppendCopy) {
        const key = `${src}|${from.file.size}|${from.file.lastModified}`;
        let ok = sameVersion.get(key);
        if (ok === undefined) {
          const srcInfo = await api.projectInfo(src).catch(() => null);
          ok = !!srcInfo && sameFileVersion(from.file, srcInfo);
          sameVersion.set(key, ok);
        }
        if (ok) {
          await api.projectAppendCopy(open.id, src, from.begin, from.size);
          copied = true;
        }
      }
      if (!copied) {
        for (let at = 0; at < data.size; at += IPC_PIECE) {
          checkCancelled(signal);
          await api.projectAppendData(open.id, await data.slice(at, at + IPC_PIECE).arrayBuffer());
        }
      }
      const entry = { offset: pos - VSC_MAGIC.length, size: data.size };
      written.set(data, entry);
      index.push({ clipId: plan.clip.id, path: plan.relPath, ...entry, ...(extra ? {} : verbatimSid(plan.clip.id, data)) });
      pos += data.size;
    }
    progress.flush();
    checkCancelled(signal);
    onProgress('Gravando o projeto...');
    const json = tailManifestJson(state, stripProjectExt(target.name), split.plans, index);
    const bytes = new TextEncoder().encode(json);
    const res = await api.projectAppendClose(open.id, exactBuffer(bytes));
    lastSaved = { version: pathVersion(target.path, res), json, index };
    return { missingCount, written: { size: res.size, manifestStart: res.manifestStart, index } };
  } catch (err) {
    progress.cancel();
    await api.projectAppendAbort(open.id).catch(() => undefined);
    throw err;
  }
}

/**
 * Projeto aberto pela janela do navegador no app do Mac, já achado no disco: os áudios passam a
 * ser lidos do arquivo pelo caminho (mesmo lugar no arquivo, só a origem muda). Daí em diante o
 * ⌘S grava só o que mudou. Só troca os que vieram deste arquivo (mesmo nome, tamanho e data);
 * áudio novo ou trocado depois de abrir continua como está.
 */
async function moveSourcesToPath(state: ProjectState, opened: File, filePath: string): Promise<boolean> {
  const disk = await desktopFile(filePath);
  if (disk.size !== opened.size) return false;
  const same = (f: File) => f === opened
    || (f.name === opened.name && f.size === opened.size && Math.abs(f.lastModified - opened.lastModified) < 1000);
  const moved = new Map<Blob, Blob>();
  const move = (src: Blob | null): Blob | null => {
    const from = src ? packageSlices.get(src) : undefined;
    if (!src || !from || from.file === disk || !same(from.file)) return null;
    let slice = moved.get(src);
    if (!slice) {
      slice = disk.slice(from.begin, from.begin + from.size);
      packageSlices.set(slice, { file: disk, begin: from.begin, size: from.size });
      moved.set(src, slice);
    }
    return slice;
  };
  // mesmo arquivo, mesmo começo e tamanho: a identidade já lida vai junto (antes de trocar a fonte)
  const sameBytes: Array<readonly [Blob, string | null]> = [];
  for (const c of state.clips) {
    const src = getClipSource(c.id) ?? null;
    const slice = move(src);
    if (slice && src) sameBytes.push([slice, knownSourceId(src)]);
  }
  adoptSourceIds(sameBytes);
  for (const c of state.clips) {
    const slice = move(getClipSource(c.id));
    if (slice) registerClipSource(c.id, c.songId, slice);
  }
  for (const x of projectExtras()) {
    const map = new Map<string, Blob>();
    for (const a of x.assets()) {
      const slice = move(a.current());
      if (slice) map.set(a.id, slice);
    }
    if (map.size > 0) x.rebind(map);
  }
  return true;
}

/** App do Mac: grava o .vss inteiro num arquivo escondido ao lado e troca no fim. */
async function writePackageToPath(state: ProjectState, filePath: string, projectName: string, onProgress: ProgressFn, signal?: AbortSignal): Promise<{ missingCount: number; written: WrittenIndex }> {
  const api = desktopProjects();
  if (!api) throw new Error('Salve o projeto pelo app do VS Stage para Mac.');
  const id = await api.projectWriteOpen(filePath);
  const sameVersion = new Map<string, boolean>();
  try {
    const res = await writePackage(state, projectName, onProgress, async (chunk) => {
      if (chunk instanceof Blob) {
        // áudio que já está num .vss do disco: o app copia de lá direto, sem passar pela tela
        const from = packageSlices.get(chunk);
        const src = from ? desktopFilePath(from.file) : null;
        if (from && src) {
          const key = `${src}|${from.file.size}|${from.file.lastModified}`;
          let ok = sameVersion.get(key);
          if (ok === undefined) {
            const info = await api.projectInfo(src).catch(() => null);
            ok = !!info && sameFileVersion(from.file, info);
            sameVersion.set(key, ok);
          }
          if (ok) {
            await api.projectWriteCopy(id, src, from.begin, from.size);
            return;
          }
        }
        for (let at = 0; at < chunk.size; at += IPC_PIECE) {
          checkCancelled(signal);
          await api.projectWriteData(id, await chunk.slice(at, at + IPC_PIECE).arrayBuffer());
        }
        return;
      }
      await api.projectWriteData(id, chunk);
    }, signal);
    checkCancelled(signal);
    const closed = await api.projectWriteClose(id);
    lastSaved = { version: pathVersion(filePath, closed), json: res.json, index: res.written.index };
    return { missingCount: res.missingCount, written: res.written };
  } catch (err) {
    await api.projectWriteAbort(id).catch(() => undefined);
    throw err;
  }
}

async function readDesktopPackage(filePath: string, onProgress: ProgressFn, compact = true): Promise<LoadedProject> {
  let file: File;
  try {
    file = await desktopFile(filePath);
  } catch {
    throw new Error('Este projeto foi movido, renomeado ou apagado. Use "Abrir Projeto..." para localizá-lo.');
  }
  return readPackage(file, onProgress, compact);
}

// Depois de gravar, os pedaços antigos do arquivo não leem mais: passam a apontar para o arquivo novo.
// `written`: o índice que acabou de ser gravado (os pedaços saem dele, sem reler o projeto).
async function rebindDesktopSources(state: ProjectState, filePath: string, written?: WrittenIndex) {
  try {
    const file = written ? await desktopFile(filePath) : null;
    const sources = (file && written && await slicesFromIndex(file, written))
      ?? (await readDesktopPackage(filePath, () => undefined, false)).sources;
    for (const c of state.clips) {
      const src = sources.get(c.id);
      if (src) registerClipSource(c.id, c.songId, src);
    }
    projectExtras().forEach((x) => x.rebind(sources));
    releaseSavedBlobUrls(state, sources);
  } catch (err) {
    console.warn('[projectSaver] rebind pós-salvamento ignorado:', err);
  }
}

/**
 * Áudio gerado pelo programa (separação, gravação, colagem, click, Maestro) entra no clipe com um
 * endereço blob: no `filePath`, e o endereço prende o áudio inteiro na memória até o clipe sair do
 * projeto e do Desfazer. Depois de salvo, o clipe passa a ser lido do pedaço do arquivo (a
 * biblioteca lê pela fonte registrada, nunca pelo endereço), então o endereço pode sair já. Só os
 * clipes que acabaram de receber o pedaço; a store não muda (nada entra no Desfazer e o projeto
 * não fica marcado como alterado). Liberar de novo depois (App.tsx) não faz nada.
 */
function releaseSavedBlobUrls(state: ProjectState, sources: Map<string, Blob>) {
  for (const c of state.clips) {
    if (!sources.has(c.id) || !isBlobUrl(c.filePath)) continue;
    try { URL.revokeObjectURL(c.filePath); } catch { /* já liberado */ }
  }
}

/**
 * Salva por cima do projeto. `target` na resposta: o projeto passou a ser salvo por outro caminho
 * (aberto pela janela do navegador no app do Mac → caminho do disco); quem chamou guarda o novo.
 */
export async function quickSave(state: ProjectState, target: SaveTarget, onProgress: ProgressFn, signal?: AbortSignal): Promise<{ missingCount: number; unchanged?: boolean; target?: SaveTarget; slowHint?: boolean }> {
  if (target.kind === 'path') {
    const tail = await writeTailToPath(state, target, onProgress, signal);
    if (tail === 'unchanged') return { missingCount: 0, unchanged: true };
    if (tail) {
      await rebindDesktopSources(state, target.path, tail);
      return { missingCount: 0 };
    }
    // entrou áudio novo: grava só ele no fim do arquivo, sem copiar o resto
    const appended = await writeAppendToPath(state, target, onProgress, signal);
    if (appended) {
      await rebindDesktopSources(state, target.path, appended.written);
      return { missingCount: appended.missingCount };
    }
    const { missingCount, written } = await writePackageToPath(state, target.path, stripProjectExt(target.name), onProgress, signal);
    await rebindDesktopSources(state, target.path, written);
    return { missingCount };
  }
  if (target.kind === 'package') {
    // App do Mac com o projeto aberto pela janela do navegador: o navegador copia o arquivo
    // inteiro a cada gravação (o .crswap de 20 GB). Achando o arquivo no disco, os áudios passam a
    // ser lidos de lá e o salvar grava só o que mudou (e as próximas aberturas já vão pelo caminho).
    if (desktopProjects()) {
      const opened = await target.handle.getFile();
      const asPath = await locateDesktopPath(opened);
      if (asPath && await moveSourcesToPath(state, opened, asPath).catch(() => false)) {
        const pathTarget = { kind: 'path' as const, path: asPath, name: target.handle.name };
        return { ...(await quickSave(state, pathTarget, onProgress, signal)), target: pathTarget };
      }
    }
    // no app do Mac sem achar o caminho: avisa como deixar os próximos salvamentos rápidos
    const slowHint = !!desktopProjects();
    await ensureWritable(target.handle);
    const tail = await writeTailToHandle(state, target.handle, onProgress, signal);
    if (tail === 'unchanged') return { missingCount: 0, unchanged: true };
    if (tail) {
      await rebindPackageSources(state, target.handle, tail);
      return { missingCount: 0, slowHint };
    }
    const { missingCount, json, written } = await writePackageToHandle(state, target.handle, onProgress, signal);
    lastSaved = { version: handleVersion(await target.handle.getFile()), json, index: written.index };
    await rebindPackageSources(state, target.handle, written);
    return { missingCount, slowHint };
  }
  await ensureWritable(target.dir);
  await writeProjectFolder(target.dir, target.name, state, onProgress, signal);
  return { missingCount: 0 };
}

async function pickProjectFile(): Promise<{ file: File; handle?: FileSystemFileHandle }> {
  const picker = fsWin().showOpenFilePicker;
  if (picker && !inSubFrame()) {
    try {
      const [handle] = await picker({
        types: [{ description: 'Projeto VS Stage (.vss / .vsc)', accept: { 'application/octet-stream': [VSS_EXT, VSC_EXT] } }],
      });
      return { file: await handle.getFile(), handle };
    } catch (err) {
      if (isSecurityError(err)) throw new Error(PICKER_BLOCKED);
      throw err;
    }
  }
  const [file] = await pickWithInput((input) => { input.accept = `${VSS_EXT},${VSC_EXT}`; });
  return { file };
}

export async function openProjectFile(onProgress: ProgressFn): Promise<LoadedProject> {
  const desktop = desktopProjects();
  if (desktop) {
    const picked = await desktop.projectPickOpen();
    if (!picked) throw new DOMException('Cancelado', 'AbortError');
    if (!/\.(vss|vsc)$/i.test(picked.name)) throw new Error('Escolha um arquivo de projeto .vss ou .vsc.');
    const loaded = await readDesktopPackage(picked.path, onProgress);
    return { ...loaded, target: { kind: 'path', path: picked.path, name: picked.name } };
  }
  const { file, handle } = await pickProjectFile();
  const nameLower = file.name.toLowerCase();
  if (!nameLower.endsWith(VSS_EXT) && !nameLower.endsWith(VSC_EXT)) {
    throw new Error('Escolha um arquivo de projeto .vss ou .vsc.');
  }
  const loaded = await readPackage(file, onProgress);
  return handle ? { ...loaded, target: { kind: 'package', handle } } : loaded;
}
/** Projeto aberto pelo Finder (duplo clique no arquivo): lê do disco pelo app, sem carregar o arquivo todo. */
export async function openProjectFromPath(name: string, filePath: string, onProgress: ProgressFn): Promise<LoadedProject> {
  if (!/\.(vss|vsc)$/i.test(name)) throw new Error('Escolha um arquivo de projeto .vss ou .vsc.');
  if (desktopProjects()) {
    // lê os áudios em pedaços direto do disco e o ⌘S já grava neste mesmo arquivo
    const loaded = await readDesktopPackage(filePath, onProgress);
    return { ...loaded, target: { kind: 'path', path: filePath, name } };
  }
  const url = window.vsDesktop?.projectFileUrl?.(filePath);
  if (!url) throw new Error('Abra o projeto pelo app do VS Stage para Mac.');
  const res = await fetch(url);
  if (!res.ok) throw new Error('Não foi possível ler o arquivo do projeto.');
  // O protocolo do app entrega os pedaços (Range) direto do disco: projetos acima de 2 GiB abrem igual.
  const blob = await res.blob();
  return readPackage(new File([blob], name), onProgress);
}

type ReadPermissionHandle = FileSystemHandle & {
  queryPermission?: (d: { mode: 'read' }) => Promise<PermissionState>;
  requestPermission?: (d: { mode: 'read' }) => Promise<PermissionState>;
};

export async function reopenProject(target: SaveTarget, onProgress: ProgressFn): Promise<LoadedProject> {
  if (target.kind === 'path') {
    if (!desktopProjects()) throw new Error('Este projeto só abre pelo app do VS Stage para Mac.');
    return { ...(await readDesktopPackage(target.path, onProgress)), target };
  }
  const h = (target.kind === 'package' ? target.handle : target.dir) as ReadPermissionHandle;
  if (h.queryPermission && h.requestPermission && await h.queryPermission({ mode: 'read' }) !== 'granted'
    && await h.requestPermission({ mode: 'read' }) !== 'granted') {
    throw new Error('Sem permissão para abrir este projeto. Use "Abrir Projeto..." para escolher o arquivo.');
  }
  try {
    if (target.kind === 'package') {
      const file = await target.handle.getFile();
      // no app do Mac, o projeto passa a ser salvo pelo caminho do disco (rápido, só o que mudou)
      const asPath = desktopProjects() ? await locateDesktopPath(file) : null;
      if (asPath) return { ...(await readDesktopPackage(asPath, onProgress)), target: { kind: 'path', path: asPath, name: target.handle.name } };
      const loaded = await readPackage(file, onProgress);
      return { ...loaded, target };
    }
    return await readProjectDir(target.dir as DirHandle, onProgress);
  } catch (err) {
    if ((err as DOMException)?.name === 'NotFoundError') {
      throw new Error('Este projeto foi movido, renomeado ou apagado. Use "Abrir Projeto..." para localizá-lo.');
    }
    throw err;
  }
}

export async function readPackage(file: File, onProgress: ProgressFn, compact = true): Promise<LoadedProject> {
  const dataStart = VSC_MAGIC.length;
  const tail = await readPackageTail(file);
  if (!tail) throw new Error('Este arquivo de projeto (.vss) está incompleto ou corrompido.');
  const { manifestStart, manifestLen } = tail;

  onProgress('Lendo projeto...');
  const manifest = parseManifest(await file.slice(manifestStart, manifestStart + manifestLen).text(), compact);
  const sources = new Map<string, Blob>();
  for (const a of manifest.assets ?? []) {
    if (!a.size) continue;
    const begin = dataStart + a.offset;
    if (begin + a.size > manifestStart) continue;
    const slice = file.slice(begin, begin + a.size);
    packageSlices.set(slice, { file, begin, size: a.size });
    sources.set(a.clipId, slice);
  }
  // projeto salvo com a identidade de cada áudio: o Controle de volume não confere os arquivos de novo
  if (manifest.assets) adoptIndexIds(manifest.assets, sources);
  onProgress(`Projeto aberto (${sources.size} áudios).`);
  return { manifest, sources };
}

const nfc = (s: string) => s.normalize('NFC');

async function findProjectDir(dir: DirHandle): Promise<{ dir: DirHandle; file: File } | null> {
  const subdirs: DirHandle[] = [];
  for await (const entry of dir.values()) {
    if (entry.kind === 'file' && entry.name.toLowerCase().endsWith('.vsproj')) {
      return { dir, file: await (entry as FileSystemFileHandle).getFile() };
    }
    if (entry.kind === 'directory') subdirs.push(entry as DirHandle);
  }
  for (const sub of subdirs) {
    for await (const entry of sub.values()) {
      if (entry.kind === 'file' && entry.name.toLowerCase().endsWith('.vsproj')) {
        return { dir: sub, file: await (entry as FileSystemFileHandle).getFile() };
      }
    }
  }
  return null;
}

const NO_VSPROJ = 'Não encontrei o arquivo do projeto (.vsproj) dentro da pasta escolhida.';

async function readProjectDir(root: DirHandle, onProgress: ProgressFn): Promise<LoadedProject> {
  const found = await findProjectDir(root);
  if (!found) throw new Error(NO_VSPROJ);
  const manifest = parseManifest(await found.file.text());
  const sources = new Map<string, Blob>();
  const clips = manifest.clips;
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    onProgress(`Localizando ${i + 1} de ${clips.length}`);
    if (!c.filePath) continue;
    const parts = String(c.filePath).split('/');
    try {
      let d: FileSystemDirectoryHandle = found.dir;
      for (let j = 0; j < parts.length - 1; j++) d = await d.getDirectoryHandle(parts[j]);
      const fh = await d.getFileHandle(parts[parts.length - 1]);
      sources.set(c.id, await fh.getFile());
    } catch (err) {
      console.warn('[projectSaver] falha ao localizar', c.filePath, err);
    }
  }
  for (const x of projectExtras().flatMap((e) => e.folderAssets(manifest as unknown as Record<string, unknown>))) {
    try {
      const parts = x.path.split('/');
      let d: FileSystemDirectoryHandle = found.dir;
      for (let j = 0; j < parts.length - 1; j++) d = await d.getDirectoryHandle(parts[j]);
      sources.set(x.id, await (await d.getFileHandle(parts[parts.length - 1])).getFile());
    } catch { /* som do pad que não está na pasta: o pad fica vazio */ }
  }
  onProgress(`Projeto carregado (${sources.size}/${clips.length} áudios).`);
  return { manifest, sources, target: { kind: 'folder', dir: found.dir, name: found.file.name.replace(/\.vsproj$/i, '') } };
}

async function readProjectFileList(files: File[], onProgress: ProgressFn): Promise<LoadedProject> {
  const relOf = (f: File) => nfc(f.webkitRelativePath || f.name);
  const projFile = files
    .filter((f) => f.name.toLowerCase().endsWith('.vsproj'))
    .sort((a, b) => relOf(a).split('/').length - relOf(b).split('/').length)[0];
  if (!projFile) throw new Error(NO_VSPROJ);
  const rel = relOf(projFile);
  const base = rel.slice(0, rel.lastIndexOf('/') + 1);
  const byPath = new Map(files.map((f) => [relOf(f), f]));

  const manifest = parseManifest(await projFile.text());
  const sources = new Map<string, Blob>();
  for (const c of manifest.clips) {
    if (!c.filePath) continue;
    const f = byPath.get(base + nfc(String(c.filePath)));
    if (f) sources.set(c.id, f);
  }
  for (const x of projectExtras().flatMap((e) => e.folderAssets(manifest as unknown as Record<string, unknown>))) {
    const f = byPath.get(base + nfc(x.path));
    if (f) sources.set(x.id, f);
  }
  onProgress(`Projeto carregado (${sources.size}/${manifest.clips.length} áudios).`);
  return { manifest, sources };
}

export async function openProjectFolder(onProgress: ProgressFn): Promise<LoadedProject> {
  const picker = fsWin().showDirectoryPicker;
  if (picker && !inSubFrame()) {
    let dir: DirHandle;
    try {
      dir = await picker({ mode: 'read', id: 'vs-open' });
    } catch (err) {
      if (isSecurityError(err)) throw new Error(PICKER_BLOCKED);
      throw err;
    }
    return readProjectDir(dir, onProgress);
  }
  const files = await pickWithInput((input) => { input.webkitdirectory = true; });
  return readProjectFileList(files, onProgress);
}
