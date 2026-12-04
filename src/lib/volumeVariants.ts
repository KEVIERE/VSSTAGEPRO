// Controle de volume com limitador: as versões do áudio, fora do estado principal.
// - Registro: os originais (pela identidade do conteúdo), as versões (pela chave da marca do
//   clipe) e as envoltórias de redução (pela chave). A versão é o original × as envoltórias.
// - Vigia: quando a marca de um clipe muda (aplicar, Desfazer, Refazer, voltar ao original), a
//   fonte do clipe passa a ser a versão da marca, ou o original quando a marca sai. O ganho muda
//   junto no store; o áudio troca aqui, só com o que o motor já oferece (a fonte do clipe e
//   invalidatePrepared). Com a música no ar, a troca espera a música parar.
// - Guarda do Desfazer: com a música tocando, o passo que trocaria o áudio dela não roda (o ganho
//   voltaria sem o áudio limitado, e o pico passaria de -1 dBTP).
// - Arquivo do projeto: os originais e as envoltórias vão junto (projectHooks); a versão vai como o
//   áudio do clipe (WAV de 24 bits). Ao reabrir, cada parte volta para o registro.
// - Medidas: quando o Desfazer volta o áudio, a medida que valia para ele volta junto (sem medir
//   de novo).
// - Arquivos da sessão: as versões ficam no disco do app (OPFS), numa pasta por sessão; projeto
//   novo ou aberto solta a pasta, e as pastas esquecidas há mais de 24 h saem ao abrir o programa.
import { useStore } from '@/store';
import { audioEngine } from '@/lib/audioEngine';
import { deviceSampleRate } from '@/lib/audioDecoder';
import { dropClipBuffer, getClipSource, onAudioLibraryCleared, registerClipSource } from '@/lib/audioLibrary';
import { registerProjectExtras, type ProjectExtraAsset } from '@/lib/projectHooks';
import { setSourceTagResolver, tagSource } from '@/lib/readyStore';
import { identifySource, knownSourceId, songJob } from '@/lib/trackLevelCache';
import { unitContext } from '@/lib/trackLevelCore';
import { decodeEnvelope, unitInputLine, type Envelope } from '@/lib/volumeLimiterCore';
import { limitHash } from '@/lib/volumeLimitMarks';
import type { AudioClip, TrackLevelEntry } from '@/types';

// ---------------------------------------------------------------- registro

interface OriginalRec {
  blob: Blob;
  /** Nome do arquivo (para o caminho no projeto e a extensão). */
  name: string;
}

interface EnvelopeRec {
  blob: Blob;
  env: Envelope | null;
  loading: Promise<Envelope | null> | null;
}

const originals = new Map<string, OriginalRec>();
const originalBlobs = new WeakSet<Blob>();
const versions = new Map<string, { blob: Blob; peaks: number[] | null }>();
const envelopes = new Map<string, EnvelopeRec>();

/** Guarda o arquivo original de um clipe limitado (pela identidade do conteúdo). */
export function registerOriginal(orig: string, blob: Blob, name: string): void {
  originals.set(orig, { blob, name: name || originals.get(orig)?.name || 'original.wav' });
  originalBlobs.add(blob);
}

export function originalBlob(orig: string): Blob | null {
  return originals.get(orig)?.blob ?? null;
}

/** Guarda uma versão (o original × as envoltórias da chave). A chave entra na identidade das cópias prontas. */
export function registerVersion(key: string, blob: Blob, peaks: number[] | null): void {
  tagSource(blob, key);
  versions.set(key, { blob, peaks: peaks ?? versions.get(key)?.peaks ?? null });
}

export function versionOf(key: string): { blob: Blob; peaks: number[] | null } | null {
  return versions.get(key) ?? null;
}

/** Versões gravadas na memória (sem o disco do app). */
const memoryBlobs = new WeakSet<Blob>();

/** A versão ficou na memória (conta no limite de memória das versões). */
export function markMemoryVersion(blob: Blob): void {
  memoryBlobs.add(blob);
}

/** Bytes das versões guardadas na memória. */
export function memoryVersionBytes(): number {
  let n = 0;
  for (const v of versions.values()) if (memoryBlobs.has(v.blob)) n += v.blob.size;
  return n;
}

/** Guarda uma envoltória de redução (os bytes vão no arquivo do projeto). */
export function registerEnvelope(key: string, env: Envelope, bytes: ArrayBuffer): void {
  envelopes.set(key, { blob: new Blob([bytes], { type: 'application/octet-stream' }), env, loading: null });
}

/** A envoltória pela chave (lida dos bytes na primeira vez); null quando não existe. */
export function envelopeByKey(key: string): Promise<Envelope | null> {
  const rec = envelopes.get(key);
  if (!rec) return Promise.resolve(null);
  if (rec.env) return Promise.resolve(rec.env);
  if (!rec.loading) {
    rec.loading = rec.blob.arrayBuffer()
      .then((b) => decodeEnvelope(b))
      .catch(() => null)
      .then((env) => {
        rec.env = env;
        rec.loading = null;
        return env;
      });
  }
  return rec.loading;
}

// ---------------------------------------------------------------- arquivos da sessão (OPFS)

const ROOT_DIR = 'controle-volume-v1';
const SESSION_MAX_AGE_MS = 24 * 3600_000;
const newSessionName = () => `s${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let sessionName = newSessionName();
let sessionDirPromise: Promise<FileSystemDirectoryHandle | null> | null = null;

async function rootDir(): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(ROOT_DIR, { create: true });
  } catch {
    return null;
  }
}

/** Pasta das versões desta sessão; null sem disco do app (as versões ficam na memória). */
export function versionDir(): Promise<FileSystemDirectoryHandle | null> {
  if (!sessionDirPromise) {
    const name = sessionName;
    sessionDirPromise = rootDir()
      .then((root) => (root ? root.getDirectoryHandle(name, { create: true }) : null))
      .catch(() => null);
  }
  return sessionDirPromise;
}

const sessionTime = (name: string) => {
  const m = /^s(\d+)-/.exec(name);
  return m ? Number(m[1]) : 0;
};

/** Apaga as pastas de sessão que `drop` mandar. */
async function sweepSessions(drop: (name: string) => boolean): Promise<void> {
  const root = await rootDir();
  if (!root) return;
  const names: string[] = [];
  try {
    for await (const name of (root as unknown as { keys: () => AsyncIterable<string> }).keys()) names.push(name);
  } catch {
    return;
  }
  for (const name of names) {
    if (drop(name)) await root.removeEntry(name, { recursive: true }).catch(() => { /* em uso ou já saiu */ });
  }
}

// ---------------------------------------------------------------- avisos

const NOTICE_ID = 'volume-limit';
const NOTICE_MS = 5000;

function notice(message: string): void {
  useStore.getState().setImportProgress({ clipId: NOTICE_ID, status: 'error', message });
  setTimeout(() => {
    if (useStore.getState().importProgress?.clipId === NOTICE_ID) useStore.getState().setImportProgress(null);
  }, NOTICE_MS);
}

// ---------------------------------------------------------------- vigia das marcas

/** Chave que a fonte de cada clipe representa agora (null: o arquivo sem limitador). */
const applied = new Map<string, string | null>();
/** Original de cada clipe que já teve limitador (para voltar a ele). */
const origOfClip = new Map<string, string>();
/** Músicas com troca esperando a música parar. */
const pendingSongs = new Set<string>();
let pendingTimer: ReturnType<typeof setInterval> | null = null;

type VersionBuilder = (clip: AudioClip) => Promise<void>;
let builder: VersionBuilder | null = null;
const building = new Set<string>();
const buildFailed = new Set<string>();

/** Quem refaz uma versão que falta (o volumeLimiterRun). */
export function setVersionBuilder(fn: VersionBuilder | null): void {
  builder = fn;
}

/** Música que está tocando (ou null). */
function songOnAir(): string | null {
  const t = useStore.getState().transport;
  return t.isPlaying || audioEngine.isRunning() ? t.currentSongId : null;
}

function swapTo(c: AudioClip, want: string | null): boolean {
  let blob: Blob | null;
  if (want === null) {
    const orig = origOfClip.get(c.id);
    const rel = releasedTo.get(c.id);
    // o Refazer de um Masterizar: o áudio sem limitador é o masterizado, não o original
    blob = rel && rel.peaks === c.waveformPeaks ? rel.blob : orig ? originalBlob(orig) : null;
    if (!blob) {
      // sem o original não há como voltar o áudio: fica a versão (os picos dela são mais baixos)
      notice(`Não achei o arquivo original de "${c.name}". O áudio continua com o limitador.`);
      applied.set(c.id, want);
      return false;
    }
  } else {
    blob = versions.get(want)?.blob ?? null;
    if (!blob) {
      requestBuild(c, want);
      return false;
    }
  }
  if (getClipSource(c.id) !== blob) {
    registerClipSource(c.id, c.songId, blob);
    dropClipBuffer(c.id);
  }
  applied.set(c.id, want);
  return true;
}

function requestBuild(c: AudioClip, key: string): void {
  if (building.has(key) || buildFailed.has(key)) return;
  building.add(key);
  const run = async () => {
    if (!builder) await import('@/lib/volumeLimiterRun');
    if (!builder) throw new Error('sem quem refaça a versão');
    await builder(c);
  };
  run()
    .then(() => {
      building.delete(key);
      if (!versions.has(key)) buildFailed.add(key);
      sync();
    })
    .catch((err) => {
      building.delete(key);
      if ((err as { name?: string } | null)?.name === 'AbortError') {
        // parou no meio (a música começou a tocar, o programa precisou da vez): não é falha, tenta
        // de novo daqui a pouco (a vez no portão espera a música parar)
        setTimeout(() => sync(), 1000);
        return;
      }
      buildFailed.add(key);
      console.warn('[controle de volume] não consegui refazer a versão', err);
      notice(`Não consegui refazer o áudio limitado de "${c.name}". Use Voltar ao original e aplique de novo.`);
    });
}

function sync(): void {
  const st = useStore.getState();
  const air = songOnAir();
  const live = new Set<string>();
  const touched = new Set<string>();
  for (const c of st.clips) {
    live.add(c.id);
    if (c.volumeLimit) origOfClip.set(c.id, c.volumeLimit.orig);
    const want = c.volumeLimit?.key ?? null;
    const prev = applied.get(c.id);
    // clipe novo (ou projeto aberto): a fonte que ele trouxe já é a da marca
    if (prev === undefined) { applied.set(c.id, want); continue; }
    if (prev === want) continue;
    if (air !== null && c.songId === air) { pendingSongs.add(c.songId); continue; }
    if (swapTo(c, want)) touched.add(c.songId);
  }
  for (const id of [...applied.keys()]) if (!live.has(id)) applied.delete(id);
  for (const songId of touched) audioEngine.invalidatePrepared(songId, true);
  if (touched.size) {
    // a medida que volta precisa da identidade dos arquivos que entraram (lida uma vez, 5 fatias)
    const blobs = st.clips.filter((c) => touched.has(c.songId)).map((c) => getClipSource(c.id)).filter((b): b is Blob => !!b && knownSourceId(b) === null);
    void Promise.all(blobs.map((b) => identifySource(b).catch(() => null))).then(() => restoreMeasures(touched));
  }
  watchPending();
}

/** Troca adiada: confere de tempos em tempos se a música parou (o motor não avisa no store). */
function watchPending(): void {
  if (pendingSongs.size === 0) {
    if (pendingTimer !== null) { clearInterval(pendingTimer); pendingTimer = null; }
    return;
  }
  if (pendingTimer !== null) return;
  pendingTimer = setInterval(flushPending, 500);
}

function flushPending(): void {
  if (pendingSongs.size === 0) { watchPending(); return; }
  const air = songOnAir();
  if ([...pendingSongs].every((id) => id === air)) return;
  pendingSongs.clear();
  sync();
}

/** Áudio que passou a valer sem o limitador (o Masterizar), pelos picos da onda que ele pôs no clipe. */
const releasedTo = new Map<string, { blob: Blob; peaks: number[] }>();

/**
 * A fonte de um clipe deixa de ser do limitador (o Masterizar com IA trocou o áudio): o vigia não
 * volta o original quando a marca sair. `now`: o áudio novo e os picos que ele põe no clipe; o
 * Desfazer volta a versão limitada, e o Refazer volta este áudio (não o original).
 */
export function releaseVolumeLimit(clipId: string, now?: { blob: Blob; peaks: number[] }): void {
  applied.set(clipId, null);
  if (now) releasedTo.set(clipId, now);
  else releasedTo.delete(clipId);
}

// ---------------------------------------------------------------- medidas que voltam

/** Medidas que já valeram, por unidade e música (as últimas). */
const known = new Map<string, TrackLevelEntry[]>();
const KNOWN_PER_SONG = 6;
const knownKey = (unitId: string, songId: string) => `${unitId}\u0000${songId}`;

/** Guarda uma medida para voltar quando o áudio dela voltar (Desfazer, Refazer). */
export function rememberMeasure(unitId: string, songId: string, entry: TrackLevelEntry | null | undefined): void {
  if (!entry) return;
  const k = knownKey(unitId, songId);
  const list = (known.get(k) ?? []).filter((e) => e.sig !== entry.sig);
  list.push(entry);
  known.set(k, list.slice(-KNOWN_PER_SONG));
}

/** Medidas do original que já valeram (trackLevelOriginals fica fora do Desfazer). */
const knownOrig = new Map<string, TrackLevelEntry[]>();

/** Guarda a medida do original de uma música para voltar com o Desfazer e o Refazer. */
export function rememberOriginal(unitId: string, songId: string, entry: TrackLevelEntry | null | undefined): void {
  if (!entry) return;
  const k = knownKey(unitId, songId);
  const list = (knownOrig.get(k) ?? []).filter((e) => e.sig !== entry.sig);
  list.push(entry);
  knownOrig.set(k, list.slice(-KNOWN_PER_SONG));
}

function restoreMeasures(songIds: ReadonlySet<string>): void {
  const st = useStore.getState();
  const rate = deviceSampleRate();
  const idOf = (clipId: string) => knownSourceId(getClipSource(clipId));
  const trackIds = new Set(st.tracks.map((t) => t.id));
  // a medida do original que vale para a marca que voltou (a prévia e o próximo alvo partem dela)
  for (const [k, list] of knownOrig) {
    const [unitId, songId] = k.split('\u0000');
    if (!songIds.has(songId) || !trackIds.has(unitId)) continue;
    const now = useStore.getState();
    const line = unitInputLine(now, unitContext(now.tracks, unitId, now.lrMasterActive), songId, rate, idOf);
    if (!line.limited || line.sig === null || line.level) continue;
    const hit = [...list].reverse().find((e) => e.sig === line.sig);
    if (hit) now.setTrackLevelOriginal(unitId, songId, hit);
  }
  for (const [k, list] of known) {
    const [unitId, songId] = k.split('\u0000');
    if (!songIds.has(songId) || !trackIds.has(unitId)) continue;
    const job = songJob(st, unitContext(st.tracks, unitId, st.lrMasterActive), songId, rate, idOf);
    if (job.sig === null || job.level) continue;
    const hit = [...list].reverse().find((e) => e.sig === job.sig);
    if (hit && hit !== job.entry) st.setTrackLoudness(unitId, songId, hit);
  }
}

// ---------------------------------------------------------------- guarda do Desfazer

type HistoryClips = { clips?: AudioClip[] } | undefined;

/** O passo trocaria o áudio de um clipe da música que está tocando? */
function touchesSongOnAir(next: HistoryClips): boolean {
  const air = songOnAir();
  if (air === null || !next?.clips) return false;
  const now = new Map(useStore.getState().clips.filter((c) => c.songId === air).map((c) => [c.id, c]));
  if (now.size === 0) return false;
  for (const c of next.clips) {
    const cur = now.get(c.id);
    if (cur && (cur.volumeLimit?.key ?? null) !== (c.volumeLimit?.key ?? null)) return true;
  }
  return false;
}

function guardHistory(): void {
  const t = useStore.temporal;
  const { undo, redo } = t.getState();
  const blocked = () => notice('Pare a música para desfazer: o Controle de volume desta música troca o áudio dela.');
  t.setState({
    undo: (steps = 1) => {
      const past = t.getState().pastStates;
      if (touchesSongOnAir(past[past.length - steps] as HistoryClips)) { blocked(); return; }
      undo(steps);
    },
    redo: (steps = 1) => {
      const future = t.getState().futureStates;
      if (touchesSongOnAir(future[future.length - steps] as HistoryClips)) { blocked(); return; }
      redo(steps);
    },
  });
}

// ---------------------------------------------------------------- arquivo do projeto

interface SavedLimitAudio {
  v: 1;
  originals: Array<{ id: string; orig: string; path: string; name: string }>;
  envelopes: Array<{ id: string; env: string; path: string }>;
  /**
   * O áudio que cada clipe levou no arquivo: a chave da versão, ou null para o original. Salvar com
   * a troca esperando a música parar grava o áudio de antes; ao abrir, o vigia termina a troca.
   * Arquivos antigos não têm: o áudio salvo é o da marca.
   */
  audio?: Record<string, string | null>;
  /** O original de cada clipe que ficou com a versão sem ter mais a marca (a troca não terminou). */
  clipOrig?: Record<string, string>;
}

/** O áudio que a fonte de cada clipe representa, para o arquivo (só os que têm ou tiveram limitador). */
function savedAudioKeys(): { audio: Record<string, string | null>; clipOrig: Record<string, string> } {
  const audio: Record<string, string | null> = {};
  const clipOrig: Record<string, string> = {};
  for (const c of useStore.getState().clips) {
    const key = applied.get(c.id);
    const want = c.volumeLimit?.key ?? null;
    if (want === null && !key) continue;
    audio[c.id] = key === undefined ? want : key;
    const orig = origOfClip.get(c.id);
    if (!c.volumeLimit && key && orig) clipOrig[c.id] = orig;
  }
  return { audio, clipOrig };
}

const EXTRA_DIR = 'Controle de volume';
const originalAssetId = (orig: string) => `cvo:${limitHash(orig)}`;
const envelopeAssetId = (env: string) => `cve:${env}`;

function safeName(name: string): string {
  const base = name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[/\\:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  return (base || 'original').slice(0, 80);
}

function extOf(name: string): string {
  return name.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() ?? 'wav';
}

const originalPath = (orig: string, rec: OriginalRec) => `${EXTRA_DIR}/Originais/${safeName(rec.name)}-${limitHash(orig).slice(0, 8)}.${extOf(rec.name)}`;
const envelopePath = (env: string) => `${EXTRA_DIR}/Reducoes/${env}.cve`;

/** Originais e envoltórias que os clipes de agora usam (e o original de quem ainda toca uma versão). */
function inUse(): { origs: string[]; envs: string[] } {
  const origs = new Set<string>();
  const envs = new Set<string>();
  for (const c of useStore.getState().clips) {
    const pending = applied.get(c.id) ? origOfClip.get(c.id) : undefined;
    if (pending) origs.add(pending);
    if (!c.volumeLimit) continue;
    origs.add(c.volumeLimit.orig);
    for (const m of Object.values(c.volumeLimit.units)) envs.add(m.env);
  }
  return { origs: [...origs].filter((o) => originals.has(o)), envs: [...envs].filter((e) => envelopes.has(e)) };
}

function parseSaved(v: unknown): SavedLimitAudio | null {
  const s = v as Partial<SavedLimitAudio> | null | undefined;
  if (!s || s.v !== 1 || !Array.isArray(s.originals) || !Array.isArray(s.envelopes)) return null;
  const isMap = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  return {
    v: 1,
    originals: s.originals.filter((o) => o && typeof o.id === 'string' && typeof o.orig === 'string' && typeof o.path === 'string'),
    envelopes: s.envelopes.filter((e) => e && typeof e.id === 'string' && typeof e.env === 'string' && typeof e.path === 'string'),
    ...(isMap(s.audio) ? { audio: s.audio } : {}),
    ...(isMap(s.clipOrig) ? { clipOrig: s.clipOrig } : {}),
  };
}

registerProjectExtras({
  manifest: () => {
    const { origs, envs } = inUse();
    const { audio, clipOrig } = savedAudioKeys();
    if (origs.length === 0 && envs.length === 0 && Object.keys(audio).length === 0) return {};
    const saved: SavedLimitAudio = {
      v: 1,
      originals: origs.map((o) => {
        const rec = originals.get(o) as OriginalRec;
        return { id: originalAssetId(o), orig: o, path: originalPath(o, rec), name: rec.name };
      }),
      envelopes: envs.map((e) => ({ id: envelopeAssetId(e), env: e, path: envelopePath(e) })),
      audio,
      ...(Object.keys(clipOrig).length ? { clipOrig } : {}),
    };
    return { volumeLimitAudio: saved };
  },
  assets: () => {
    const { origs, envs } = inUse();
    const out: ProjectExtraAsset[] = [];
    for (const o of origs) {
      const rec = originals.get(o) as OriginalRec;
      out.push({
        id: originalAssetId(o),
        relPath: originalPath(o, rec),
        blob: async () => originals.get(o)?.blob ?? null,
        current: () => originals.get(o)?.blob ?? null,
      });
    }
    for (const e of envs) {
      out.push({
        id: envelopeAssetId(e),
        relPath: envelopePath(e),
        blob: async () => envelopes.get(e)?.blob ?? null,
        current: () => envelopes.get(e)?.blob ?? null,
      });
    }
    return out;
  },
  folderAssets: (manifest) => {
    const saved = parseSaved(manifest.volumeLimitAudio);
    if (!saved) return [];
    return [...saved.originals.map((o) => ({ id: o.id, path: o.path })), ...saved.envelopes.map((e) => ({ id: e.id, path: e.path }))];
  },
  loaded: (manifest, sources) => {
    const saved = parseSaved(manifest.volumeLimitAudio);
    if (saved) {
      for (const o of saved.originals) {
        const blob = sources.get(o.id);
        if (blob) registerOriginal(o.orig, blob, o.name || o.path.split('/').pop() || '');
      }
      for (const e of saved.envelopes) {
        const blob = sources.get(e.id);
        if (blob) envelopes.set(e.env, { blob, env: null, loading: null });
      }
    }
    // o áudio de cada clipe limitado é a versão da marca dele (salvo no meio de uma troca: o de antes)
    let unfinished = false;
    for (const c of useStore.getState().clips) {
      const pendingOrig = saved?.clipOrig?.[c.id];
      if (c.volumeLimit) origOfClip.set(c.id, c.volumeLimit.orig);
      else if (typeof pendingOrig === 'string') origOfClip.set(c.id, pendingOrig);
      const want = c.volumeLimit?.key ?? null;
      const savedKey = saved?.audio && Object.prototype.hasOwnProperty.call(saved.audio, c.id) ? saved.audio[c.id] : undefined;
      const blob = sources.get(c.id);
      if (savedKey === undefined || savedKey === want) {
        if (want && blob) registerVersion(want, blob, c.waveformPeaks ?? null);
        continue;
      }
      if (blob) {
        if (savedKey) registerVersion(savedKey, blob, null);
        else if (c.volumeLimit && !originals.has(c.volumeLimit.orig)) registerOriginal(c.volumeLimit.orig, blob, c.fileName || c.name);
      }
      applied.set(c.id, savedKey);
      unfinished = true;
    }
    if (unfinished) sync();
  },
  rebind: (sources) => {
    for (const [orig, rec] of originals) {
      const blob = sources.get(originalAssetId(orig));
      if (blob) registerOriginal(orig, blob, rec.name);
    }
    for (const [env, rec] of envelopes) {
      const blob = sources.get(envelopeAssetId(env));
      if (blob) rec.blob = blob;
    }
    // o pedaço do arquivo salvo de cada clipe limitado é a versão que a fonte dele representava; o
    // do clipe que voltou ao original é o original (o Desfazer pode precisar dele de novo)
    for (const c of useStore.getState().clips) {
      const key = applied.get(c.id);
      const blob = sources.get(c.id);
      if (!blob) continue;
      if (key) { registerVersion(key, blob, null); continue; }
      const orig = origOfClip.get(c.id);
      const rec = orig ? originals.get(orig) : undefined;
      if (orig && rec && !releasedTo.has(c.id) && Number(orig.split(':')[0]) === blob.size) registerOriginal(orig, blob, rec.name);
    }
  },
  snapshot: () => {
    // restaurar um backup limpa a biblioteca de áudio (e este registro), mas devolve a cada clipe o
    // áudio que ele já tinha: o registro e a pasta da sessão voltam junto, senão o Voltar ao
    // original não acha o original e as versões em uso somem do disco do app
    const keep = {
      originals: new Map(originals), versions: new Map(versions), envelopes: new Map(envelopes),
      applied: new Map(applied), origOfClip: new Map(origOfClip), known: new Map(known),
      knownOrig: new Map(knownOrig), releasedTo: new Map(releasedTo), session: sessionName, dir: sessionDirPromise,
    };
    return () => {
      cancelSweep(keep.session);
      const back = <K, V>(from: Map<K, V>, to: Map<K, V>) => from.forEach((v, k) => { if (!to.has(k)) to.set(k, v); });
      back(keep.originals, originals);
      back(keep.versions, versions);
      back(keep.envelopes, envelopes);
      back(keep.origOfClip, origOfClip);
      back(keep.known, known);
      back(keep.knownOrig, knownOrig);
      back(keep.releasedTo, releasedTo);
      // o que a fonte restaurada de cada clipe representa; o vigia troca o que o backup pede diferente
      const live = new Set(useStore.getState().clips.map((c) => c.id));
      for (const [id, key] of keep.applied) if (live.has(id) && getClipSource(id)) applied.set(id, key);
      sessionName = keep.session;
      sessionDirPromise = keep.dir;
      sync();
    };
  },
});

// ---------------------------------------------------------------- ligação

function clearAll(): void {
  originals.clear();
  versions.clear();
  envelopes.clear();
  applied.clear();
  origOfClip.clear();
  pendingSongs.clear();
  known.clear();
  knownOrig.clear();
  releasedTo.clear();
  building.clear();
  buildFailed.clear();
  watchPending();
  // as versões da sessão eram do projeto que saiu: a pasta sai um pouco depois (algo ainda lendo)
  const old = sessionName;
  sessionName = newSessionName();
  sessionDirPromise = null;
  cancelSweep(old);
  const timer = setTimeout(() => {
    sweeps.delete(old);
    if (old !== sessionName) void sweepSessions((name) => name === old);
  }, 120_000);
  (timer as { unref?: () => void }).unref?.();
  sweeps.set(old, timer);
}

/** Pastas de sessão que vão sair (o backup restaurado pode pegar a dele de volta). */
const sweeps = new Map<string, ReturnType<typeof setTimeout>>();

function cancelSweep(name: string): void {
  const t = sweeps.get(name);
  if (t !== undefined) clearTimeout(t);
  sweeps.delete(name);
}

let wired = false;

function wire(): void {
  if (wired) return;
  wired = true;
  setSourceTagResolver((_songId, clipId, source) => (originalBlobs.has(source) ? null : applied.get(clipId) ?? null));
  onAudioLibraryCleared(clearAll);
  guardHistory();
  useStore.subscribe((s, prev) => {
    if (s.clips !== prev.clips) sync();
    else if (pendingSongs.size) flushPending();
  });
  sync();
  // pastas de sessões antigas (programa fechado sem salvar)
  const timer = setTimeout(() => {
    void sweepSessions((name) => name !== sessionName && Date.now() - sessionTime(name) > SESSION_MAX_AGE_MS);
  }, 30_000);
  (timer as { unref?: () => void }).unref?.();
}

wire();
