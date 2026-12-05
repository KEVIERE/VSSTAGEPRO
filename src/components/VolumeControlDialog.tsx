// Janela do Controle de volume: a trilha (a pasta com as filhas, ou uma filha só) no mesmo volume
// em todas as músicas do projeto, para o técnico de PA ajustar o fader uma vez só.
// - Mede a trilha em cada música como ela sai da pasta (BS.1770 com portões e pico real), no
//   formato da saída escolhida (mono 0,5·(L+R) ou estéreo). Quem mede é o trackLevelAnalyzer, só
//   com a janela aberta, em segundo plano e com a música parada.
// - Cada música mostra o ORIGINAL (sem o Controle de volume desta trilha), o que toca AGORA (ou o
//   que VAI FICAR com o alvo digitado), o pico e o LIMITADOR. No topo, a diferença entre a música
//   mais alta e a mais baixa: antes, agora e depois.
// - SUGESTÃO: com 3 músicas ou mais, onde a maioria está (a janela de 3 dB com mais músicas); com
//   menos, pela mix da música (a trilha em relação ao total, com a música no nível de referência
//   do projeto); sem o total, a referência do instrumento. Clicar só põe o valor no alvo; quem
//   aplica é a tecla âmbar.
// - Aplicar (applyVolumeTarget, o núcleo do limitador) parte sempre do original: o ganho inteiro no
//   clipe e, só na música que passaria de -1 dBTP ao subir, o limitador de pico real nela. O teto
//   da redução (3 dB) deixa a música um pouco abaixo do alvo, com o aviso do trecho alto; na linha
//   dela, IGUALAR MESMO ASSIM leva só aquela música ao alvo. Tudo muda num passo só de Desfazer.
//   Música desmarcada fica de fora. Não há tecla de igualar todas as trilhas.
// - No modo "só esta" (uma filha), o teto de -1 dBTP vale para a saída da pasta: a filha somada
//   com as outras trilhas dela. A coluna Pico mostra essa saída.
// - As travas das teclas estão em volumeControlGates (funções puras, testadas).
// Os textos vêm de trackLevelText e sempre dizem qual trilha.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, RotateCcw, SlidersHorizontal, Undo2, X } from 'lucide-react';
import { trackCommandTarget, useStore } from '@/store';
import type { AudioClip, Song, Track } from '@/types';
import { closeVolumeControl, onVolumeControl, type VolumeControlRequest } from '@/lib/volumeControlDialog';
import {
  analysisProgress, analyzeUnit, cancelTrackAnalysis, failureFor, failuresRevision, onAnalysisProgress,
  onFailures, songsInOrder, sourceIdOf, type SongFailure,
} from '@/lib/trackLevelAnalyzer';
import { collectFolderIds, folderOf, unitContext } from '@/lib/trackLevelCore';
import { onSourceIds, routeFormat, songJob, sourceIdsRevision, type LevelNow, type SongJob, type UnitRoute } from '@/lib/trackLevelCache';
import {
  appliedCvDb, makeRow, parseTarget, PEAK_CEILING_DBTP, statRows, TARGET_RANGE, toDb, type LevelMode, type LevelRow,
} from '@/lib/trackLevel';
import { hasVolumeMarks, unitFactorOf } from '@/lib/volumeMatch';
import { AT_TARGET_DB, LIMIT_CAP_DB, LIMIT_HEAVY_DB, previewLimit, unitInputLine, type LimitPreview } from '@/lib/volumeLimiterCore';
import { applyVolumeTarget, STOPPED_CANCEL_LINE, type VolumeTargetProgress, type VolumeTargetReport, type VolumeTargetSong } from '@/lib/volumeLimiterRun';
import {
  appliedHere, LIMIT_SHOWN_DB, MIN_SONGS_FOR_MAJORITY, moveCounts, originalLevel, songMoves, spreadOf, suggestFor,
  suggestionTarget, unitLimitNow, type UnitLimitNow,
} from '@/lib/trackLevelSuggest';
import { showKindLabel, unitReference } from '@/lib/instrumentReference';
import { cancelSongTotals, onSongTotals, requestSongTotals, songTotal, songTotalsRevision } from '@/lib/songTotals';
import { advise, type AdvisorNote, type NoteAction, type NoteLevel } from '@/lib/trackLevelAdvisor';
import {
  appliesBlind, applyBlock, canUndoHere, closesAfterApply, levelMatchOffBlock, lockReason, PENDING, restoreBlock, rowCounts,
  type RowState, type UndoMark,
} from '@/lib/volumeControlGates';
import { dismissVolumeControlDoneFor, lastDoneMark, showVolumeControlDone } from '@/lib/volumeControlStatus';
import {
  absentLine, appliedLimitLine, APPLYING_LINE, applyingLine, applyKey, asTargetKey, BLIND_ROW_TAG, checkedCountTitle,
  CLEAR_ALL_KEY, CLEAR_ALL_TITLE, cvTag, failedCountLine, failureLine,
  fmt1, fmtSigned, fmtTime, FORCE_KEY, FORCE_TITLE, GAIN_TITLE, IDENTIFYING_ROW, inTrack, LIMIT_NOW_TITLE, majorityLine,
  MEASURING_ROW, mixLine, mixPendingLine, moveLine, mutedRowLine, NO_ORIGINAL_TITLE, noSongCountedLine, notAdjustedLine,
  nothingAppliedLine, NOW_TITLE, originalTitle, outPeakTitle, partialLine, PAUSED_LINE, peakFewLine,
  progressLine, referenceLine, referenceWhyLine, REMEASURING_TAG, restoreChildHint, restoredChildLine, restoredLine,
  restoreFolderHint, rowLabel, SELECT_ALL_KEY, SELECT_ALL_TITLE, silentRowLine, spreadSummaryLine, STALE_ROW, targetLegend,
  theTrack, titleText, trackNoun, UNDO_GONE_HINT, UNDO_HINT, undoneLine, UNFORCE_KEY, UNFORCE_TITLE, valueText,
  WAITING_ROW, WILL_LIMIT_TITLE, WILL_TITLE, willApplyLine, withWaitTag, type TrackNoun,
} from '@/lib/trackLevelText';
import { deviceSampleRate } from '@/lib/audioDecoder';
import { routableTrackIds } from '@/lib/userGroups';
import { isTimecodeTrackId } from '@/lib/timecode';
import { faderToGain } from '@/lib/faderScale';
import { clampLufs, isFixedLevelTrack, songLevelGain, TARGET_LUFS_DEFAULT } from '@/lib/songLevel';
import { levelProgress, onLevelProgress } from '@/lib/songLevelWatcher';
import { matchCommands } from '@/lib/shortcuts/registry';
import { getBindings, platform, shortcutLabel } from '@/lib/shortcuts/runtime';

/** Colunas: incluir · "Violões da música X" · Nível · Original · Agora (ou Vai ficar) · Pico · Limitador · Ganho. */
const GRID = 'grid grid-cols-[1.25rem_minmax(0,1fr)_6rem_4.25rem_4.5rem_4rem_4.25rem_4rem] gap-x-2 items-center';
/** Escala da barra de nível: LUFS de -40 a -6; PICO de -40 a 0 dBTP. */
const SCALE: Record<LevelMode, [number, number]> = { lufs: [-40, -6], peak: [-40, 0] };
const NOTE_COLOR: Record<NoteLevel, string> = {
  alert: 'text-logic-lcd-red',
  warn: 'text-logic-lcd-amber',
  info: 'text-white/60',
};

/** Uma música em que a trilha tem clipe. */
interface SongView {
  song: Song;
  state: RowState;
  job: SongJob;
  failure: SongFailure | null;
  /** Todos os clipes da trilha na música. */
  unitClips: AudioClip[];
  /** Os que soam (entram na medida). */
  sounding: AudioClip[];
  /** Etiqueta CV ao lado do nome (na pasta: tudo do Controle de volume). */
  cv: number | 'mixed' | null;
  /** O ganho desta unidade sobre o original (coluna Ganho). */
  unitCv: number | 'mixed' | null;
  /** "Analisar de novo": esta é a música sendo medida de novo agora. */
  remeasuring: boolean;
  /** A unidade limita a música agora. */
  limited: boolean;
  /** O original desta unidade (sem o ajuste e o limitador dela); null: não se sabe. */
  orig: LevelNow | null;
  /** O limitador desta unidade como está agora. */
  limit: UnitLimitNow | null;
}

/** O que acontece com uma música no alvo do campo. */
interface RowPlan {
  /** Prévia do limitador, a partir do original (null: sem alvo, fora da conta ou sem o original). */
  p: LimitPreview | null;
  /** Muda ao aplicar. */
  moves: boolean;
  /** Muda, mas sem o original conhecido: o Aplicar lê o original de novo. */
  blind: boolean;
}

const NO_PLAN: RowPlan = { p: null, moves: false, blind: false };

const undoText = () => shortcutLabel('edit.undo') || 'A tecla Desfazer';

/** O clipe tem ajuste desta unidade: ganho ou limitador. */
const touchedBy = (c: AudioClip, unitId: string) => unitFactorOf(c, unitId) !== 1 || !!c.volumeLimit?.units[unitId];

/** O passo mais novo do Desfazer do programa (undefined: nada a desfazer). */
function lastPastState(): unknown {
  const past = useStore.temporal.getState().pastStates;
  return past[past.length - 1];
}

/** Campo de texto de verdade (o Desfazer do programa não passa por cima do desfazer do campo). */
function isTextField(el: EventTarget | null): boolean {
  const e = el as HTMLElement | null;
  if (!e || typeof e.tagName !== 'string') return false;
  if (e.isContentEditable || e.tagName === 'TEXTAREA') return true;
  if (e.tagName !== 'INPUT') return false;
  const type = ((e as HTMLInputElement).type || 'text').toLowerCase();
  return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(type);
}

/**
 * Trilha da janela: a própria trilha pedida (uma filha abre nela, no modo "só esta"), a pasta da
 * selecionada, ou a primeira com áudio.
 */
function firstUnit(tracks: ReadonlyArray<Track>, clips: ReadonlyArray<AudioClip>, requested?: string | null, selected?: string | null): string | null {
  const ok = (id?: string | null): id is string => !!id && !isTimecodeTrackId(id) && tracks.some((t) => t.id === id);
  if (ok(requested)) return requested;
  if (ok(selected)) return folderOf(tracks, selected);
  const tops = routableTrackIds(tracks).filter((id) => ok(id));
  const withAudio = tops.find((id) => {
    const ids = collectFolderIds(tracks, id);
    return clips.some((c) => ids.has(c.trackId));
  });
  return withAudio ?? tops[0] ?? null;
}

interface UnitOption { id: string; label: string }

/** Pastas e trilhas soltas na ordem da tela (sem o timecode); logo abaixo da pasta escolhida, as filhas. */
function unitOptions(tracks: ReadonlyArray<Track>, clips: ReadonlyArray<AudioClip>, folderId: string): UnitOption[] {
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const audioIn = (id: string) => {
    const ids = collectFolderIds(tracks, id);
    return clips.some((c) => ids.has(c.trackId));
  };
  const tops: string[] = routableTrackIds(tracks).filter((id) => !isTimecodeTrackId(id) && byId.has(id));
  if (!tops.includes(folderId) && byId.has(folderId)) tops.push(folderId);
  const out: UnitOption[] = [];
  for (const id of tops) {
    const t = byId.get(id) as Track;
    out.push({ id, label: `${t.name}${audioIn(id) ? '' : ' (sem áudio)'}` });
    if (id !== folderId) continue;
    const inside = collectFolderIds(tracks, id);
    for (const c of tracks) {
      if (c.id === id || !inside.has(c.id)) continue;
      out.push({ id: c.id, label: `${t.name}: só ${c.name}${audioIn(c.id) ? '' : ' (sem áudio)'}` });
    }
  }
  return out;
}

function statusText(v: SongView, noun: TrackNoun): string {
  switch (v.state) {
    case 'silent': return silentRowLine(noun);
    case 'muted': return mutedRowLine(noun);
    case 'failed': return failureLine(v.failure?.kind ?? 'unreadable', v.failure?.fileName ?? 'um arquivo');
    case 'measuring': return MEASURING_ROW;
    case 'stale': return STALE_ROW;
    case 'identifying': return IDENTIFYING_ROW;
    case 'waiting': return WAITING_ROW;
    default: return '';
  }
}

const peakColor = (v: number | null) => (v === null ? 'text-white/60'
  : v >= 0 ? 'text-logic-lcd-red' : v > PEAK_CEILING_DBTP + LIMIT_SHOWN_DB ? 'text-logic-lcd-amber' : 'text-white/90');
const limitColor = (v: number | null) => (v === null ? 'text-white/60'
  : v > LIMIT_HEAVY_DB ? 'text-logic-lcd-red' : v > LIMIT_SHOWN_DB ? 'text-logic-lcd-amber' : 'text-white/60');
const gainText = (g: number | 'mixed' | null) => (g === null ? '' : g === 'mixed' ? 'misto' : fmtSigned(g));

/** Barra de nível deitada: o que toca, o risco do original, a marca âmbar no alvo e a branca onde vai ficar. */
function LevelBar({ value, original, mode, target, result }: {
  value: number;
  original: number | null;
  mode: LevelMode;
  target: number | null;
  result: number | null;
}) {
  const [lo, hi] = SCALE[mode];
  const at = (v: number) => `${Math.max(0, Math.min(1, (v - lo) / (hi - lo))) * 100}%`;
  return (
    <div className="console-well relative h-2.5 overflow-hidden" aria-hidden>
      <div className="absolute inset-y-0 left-0 bg-logic-lcd-text/60" style={{ width: at(value) }} />
      <div className="console-meter-segments is-horizontal" />
      {original !== null && Math.abs(original - value) >= AT_TARGET_DB && (
        <div className="absolute inset-y-0 w-px -translate-x-1/2 bg-white/45" style={{ left: at(original) }} />
      )}
      {target !== null && <div className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-logic-lcd-amber" style={{ left: at(target) }} />}
      {result !== null && <div className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-white" style={{ left: at(result) }} />}
    </div>
  );
}

function SongRow({ v, noun, orig, now, plan, mode, target, mark, notes, child, forced, forceKey, busy, onToggle, onForce }: {
  v: SongView;
  noun: TrackNoun;
  /** O original e o que toca agora. */
  orig: LevelRow;
  now: LevelRow;
  plan: RowPlan;
  mode: LevelMode;
  target: number | null;
  mark: 'loudest' | 'quietest' | null;
  notes: ReadonlyArray<AdvisorNote>;
  /** Modo "só esta": nomes da filha e da pasta (a coluna Pico é a saída da pasta). */
  child: { name: string; folder: string } | null;
  /** IGUALAR MESMO ASSIM ligado nesta música. */
  forced: boolean;
  /** A tecla da linha aparece (o teto da redução segura ou segurou esta música). */
  forceKey: boolean;
  busy: boolean;
  onToggle: () => void;
  onForce: () => void;
}) {
  const label = rowLabel(noun, v.song.name);
  const border = mark === 'loudest' ? 'border-logic-lcd-red' : mark === 'quietest' ? 'border-logic-lcd-amber' : 'border-transparent';
  const shown = (v.state === 'measured' || v.remeasuring) && now.measured && now.value !== null;
  const preview = target !== null;
  const will = preview && plan.moves;
  const p = plan.p;
  // ainda conferindo ou medindo, com medida guardada: vai ao alvo mesmo assim (o Aplicar lê o original)
  const status = shown ? '' : will && plan.blind ? `${statusText(v, noun)} · ${BLIND_ROW_TAG}` : statusText(v, noun);
  const note = notes[0];
  const origV = orig.measured ? orig.value : null;
  const nowV = now.value as number;
  const shownV: number | null = will ? (p ? p.result : target) : nowV;
  const peakV: number | null = will ? (p ? p.finalPeakDb : null) : now.outPeakDb;
  const limV: number | null = will ? (p ? p.limitDb : null) : v.limit?.maxDb ?? 0;
  const gainV: number | 'mixed' | null = will ? (p ? p.gainDb : null) : v.unitCv;
  const blind = will && plan.blind ? NO_ORIGINAL_TITLE : undefined;
  const peakTitle = child ? outPeakTitle(child.name, child.folder, now.outExact) : `Pico real em ${fmtTime(now.peakAt)}`;
  return (
    <div className={`${GRID} px-2 py-1 border-l-2 ${border} ${now.included ? '' : 'opacity-50'}`}>
      <input
        type="checkbox"
        className="accent-logic-lcd-amber"
        checked={now.included}
        disabled={v.state === 'muted' || busy}
        onChange={onToggle}
        aria-label={`Incluir ${label}`}
        title={now.included ? 'Entra no Aplicar e na sugestão' : 'Fica de fora: esta música não muda'}
      />
      <div className="min-w-0 flex flex-col">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-xs text-white/90 truncate" title={label}>{label}</span>
          {v.cv !== null && (
            <span className="console-readout text-logic-lcd-amber shrink-0" title={`Ganho que o Controle de volume já pôs ${inTrack(noun)} desta música`}>
              {cvTag(v.cv)}
            </span>
          )}
          {v.remeasuring && <span className="text-2xs text-logic-lcd-green shrink-0">{REMEASURING_TAG}</span>}
        </div>
        {(note || forceKey) && (
          <div className="flex items-center gap-1.5 min-w-0">
            <span className={`text-2xs truncate flex-1 ${note ? NOTE_COLOR[note.level] : ''}`} title={notes.map((n) => n.text).join('\n')}>
              {note ? note.text : ''}
            </span>
            {forceKey && (
              <button
                type="button"
                className={`console-key h-5 px-1.5 text-2xs shrink-0 disabled:opacity-40 ${forced ? 'text-white/80' : 'text-logic-lcd-amber'}`}
                aria-pressed={forced}
                disabled={busy}
                onClick={onForce}
                title={forced ? UNFORCE_TITLE : FORCE_TITLE}
              >
                {forced ? UNFORCE_KEY : FORCE_KEY}
              </button>
            )}
          </div>
        )}
      </div>
      {shown ? (
        <>
          <LevelBar value={nowV} original={origV} mode={mode} target={target} result={will ? shownV : null} />
          <span
            className="text-xs text-right tabular-nums text-white/60"
            title={origV === null ? NO_ORIGINAL_TITLE : originalTitle(noun, child, orig.outPeakDb)}
          >
            {origV === null ? '?' : fmt1(origV)}
          </span>
          <span className={`text-xs text-right tabular-nums ${will ? 'text-logic-lcd-amber' : 'text-white/90'}`} title={blind ?? (preview ? WILL_TITLE : NOW_TITLE)}>
            {shownV === null ? '?' : fmt1(shownV)}
          </span>
          <span className={`text-xs text-right tabular-nums ${peakColor(peakV)}`} title={blind ?? peakTitle}>
            {peakV === null ? '?' : `${!will && !now.outExact ? '≤' : ''}${fmt1(peakV)}`}
          </span>
          <span className={`text-xs text-right tabular-nums ${limitColor(limV)}`} title={blind ?? (preview ? WILL_LIMIT_TITLE : LIMIT_NOW_TITLE)}>
            {limV === null ? '?' : limV > LIMIT_SHOWN_DB ? fmt1(limV) : ''}
          </span>
          <span className="text-xs text-right tabular-nums text-white" title={blind ?? GAIN_TITLE}>
            {will && !p ? '?' : gainText(gainV)}
          </span>
        </>
      ) : (
        <span
          className={`col-span-6 text-2xs truncate ${v.state === 'failed' ? 'text-logic-lcd-red' : v.state === 'measuring' ? 'text-logic-lcd-green' : 'text-white/55'}`}
          title={status}
        >
          {status}
        </span>
      )}
    </div>
  );
}

/** Tudo o que depende da trilha escolhida: medidas, sugestão, lista, alvo e teclas. */
function UnitBody({ unitId, unitName, folder, noun, route, targetInputRef, confirmTargetRef, onBusy }: {
  unitId: string;
  unitName: string;
  folder: Track;
  noun: TrackNoun;
  route: UnitRoute;
  targetInputRef: MutableRefObject<HTMLInputElement | null>;
  confirmTargetRef: MutableRefObject<(() => void) | null>;
  /** O Aplicar está rodando: Esc, fechar e trocar de trilha esperam. */
  onBusy: (busy: boolean) => void;
}) {
  const tracks = useStore((s) => s.tracks);
  const clips = useStore((s) => s.clips);
  const songs = useStore((s) => s.songs);
  const playlist = useStore((s) => s.playlist);
  const trackLoudness = useStore((s) => s.trackLoudness);
  const trackLevelOriginals = useStore((s) => s.trackLevelOriginals);
  const trackLevelTargets = useStore((s) => s.trackLevelTargets);
  const lrMasterActive = useStore((s) => s.lrMasterActive);
  const levelMatch = useStore((s) => !!s.levelMatch);
  const levelMatchLufs = useStore((s) => s.levelMatchLufs);
  const songLoudness = useStore((s) => s.songLoudness);
  const timelineLocked = useStore((s) => !!s.timelineLocked);
  const isPlaying = useStore((s) => s.transport.isPlaying);
  const progressAll = useSyncExternalStore(onAnalysisProgress, analysisProgress);
  const failRev = useSyncExternalStore(onFailures, failuresRevision);
  const sourceRev = useSyncExternalStore(onSourceIds, sourceIdsRevision);
  const totalsRev = useSyncExternalStore(onSongTotals, songTotalsRevision);
  const levelBusy = useSyncExternalStore(onLevelProgress, levelProgress) !== null;
  const pastTop = useSyncExternalStore(useStore.temporal.subscribe, lastPastState);
  const rate = useMemo(() => deviceSampleRate(), []);
  const progress = progressAll && progressAll.unitId === unitId ? progressAll : null;
  const measuringSong = progress?.currentSongId ?? null;
  const isFolder = unitId === folder.id;
  /** O clipe tem ajuste do Controle de volume desta unidade (na pasta: de qualquer unidade), ganho ou limitador. */
  const marked = (c: AudioClip) => (isFolder ? hasVolumeMarks(c) || !!c.volumeLimit : touchedBy(c, unitId));

  // alvo: vazio, ou o último aplicado nesta trilha enquanto o ajuste dele ainda está nos clipes
  const [init] = useState(() => {
    const st = useStore.getState();
    const rem = st.trackLevelTargets?.[unitId];
    const ids = collectFolderIds(st.tracks, unitId);
    const applied = st.clips.some((c) => ids.has(c.trackId) && touchedBy(c, unitId));
    return rem && applied ? { mode: rem.mode, text: fmt1(rem.value), rem } : { mode: 'lufs' as LevelMode, text: '', rem: null };
  });
  const [mode, setMode] = useState<LevelMode>(init.mode);
  const [targetText, setTargetText] = useState(init.text);
  const [showRemembered, setShowRemembered] = useState(!!init.rem);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set());
  /** IGUALAR MESMO ASSIM de cada música: lembrado no alvo aplicado e nas marcas do limitador. */
  const [forced, setForced] = useState<ReadonlySet<string>>(() => {
    const st = useStore.getState();
    const out = new Set<string>(st.trackLevelTargets?.[unitId]?.forced ?? []);
    const ids = collectFolderIds(st.tracks, unitId);
    for (const c of st.clips) if (ids.has(c.trackId) && c.volumeLimit?.units[unitId]?.forced) out.add(c.songId);
    return out;
  });
  const [notice, setNotice] = useState<{ text: string; clips: AudioClip[]; extra?: string[] } | null>(null);
  /** A última mudança desta janela (para o Desfazer dela). */
  // reaberta logo depois de fechar sozinha: o Desfazer da janela continua valendo (canUndoHere confere)
  const [undoMark, setUndoMark] = useState<UndoMark | null>(() => lastDoneMark(unitId));
  // a janela mostra esta trilha (abriu de novo ou trocou para ela): o aviso do canto dela sai; o de
  // outra trilha fica até o X
  useEffect(() => { dismissVolumeControlDoneFor(unitId); }, [unitId]);
  /** O Aplicar rodando: o andamento e quando começou (para a previsão). */
  const [applying, setApplying] = useState<{ p: VolumeTargetProgress; startedAt: number } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const tickRef = useRef<{ at: number; p: VolumeTargetProgress | null }>({ at: 0, p: null });
  const busy = applying !== null;

  useEffect(() => { onBusy(busy); }, [busy, onBusy]);
  // trocou de trilha ou fechou no meio: o Aplicar para e nada muda
  useEffect(() => () => { abortRef.current?.abort(); onBusy(false); }, [onBusy]);

  const ctx = useMemo(() => unitContext(tracks, unitId, lrMasterActive), [tracks, unitId, lrMasterActive]);
  const clipsBySong = useMemo(() => {
    const m = new Map<string, AudioClip[]>();
    for (const c of clips) {
      const list = m.get(c.songId);
      if (list) list.push(c);
      else m.set(c.songId, [c]);
    }
    return m;
  }, [clips]);

  // cada música: medida que vale, medindo, falha, muda ou sem a trilha; o original e o limitador
  const { views, absent } = useMemo(() => {
    const out: SongView[] = [];
    const missing: Song[] = [];
    for (const song of songsInOrder({ songs, playlist })) {
      const songClips = clipsBySong.get(song.id) ?? [];
      const st = { clips: songClips, trackLoudness, trackLevelOriginals };
      const job = songJob(st, ctx, song.id, rate, sourceIdOf);
      if (job.plan.unitClipIds.length === 0) { missing.push(song); continue; }
      const ids = new Set(job.plan.unitClipIds);
      const soundingIds = new Set(job.plan.clips.filter((c) => c.bus === 0).map((c) => c.id));
      const unitClips = songClips.filter((c) => ids.has(c.id));
      const sounding = unitClips.filter((c) => soundingIds.has(c.id));
      const muted = sounding.length === 0;
      const failure = muted || job.level ? null : failureFor(unitId, song.id, job.sig);
      let state: RowState;
      if (muted) state = 'muted';
      else if (job.level) state = (route.format === 'mono' ? job.level.lufsM : job.level.lufsS) === null ? 'silent' : 'measured';
      else if (failure) state = 'failed';
      else if (measuringSong === song.id) state = 'measuring';
      else if (job.sig === null) state = 'identifying';
      else state = job.entry ? 'stale' : 'waiting';
      const line = unitInputLine(st, ctx, song.id, rate, sourceIdOf);
      out.push({
        song, state, job, failure, unitClips, sounding,
        cv: appliedCvDb(unitClips, isFolder ? null : unitId),
        unitCv: appliedCvDb(sounding, unitId),
        remeasuring: !!progress?.force && measuringSong === song.id && !!job.level,
        limited: line.limited,
        orig: originalLevel(line, ctx, song.id, songClips, unitId),
        limit: unitLimitNow(unitClips, unitId),
      });
    }
    return { views: out, absent: missing };
    // failRev e sourceRev: as falhas e a identidade dos arquivos ficam fora do store e avisam por fora
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, clipsBySong, songs, playlist, trackLoudness, trackLevelOriginals, rate, unitId, route.format, failRev, sourceRev, measuringSong, progress?.force, isFolder]);

  // o que toca agora e o original, no modo e no formato da saída
  const nowRows = useMemo(() => views.map((v) => makeRow({
    songId: v.song.id, level: v.job.level, format: route.format, mode, included: !excluded.has(v.song.id),
    boostRoomDb: Infinity, songSec: v.song.duration,
  })), [views, route.format, mode, excluded]);
  const origRows = useMemo(() => views.map((v) => makeRow({
    songId: v.song.id, level: v.orig, format: route.format, mode, included: !excluded.has(v.song.id),
    boostRoomDb: Infinity, songSec: v.song.duration,
  })), [views, route.format, mode, excluded]);

  // só as marcadas contam; o Aplicar só espera marcada sem nenhuma medida guardada (rc.blocking)
  const rc = rowCounts(views.map((v) => ({ state: v.state, hasEntry: !!v.job.entry, checked: !excluded.has(v.song.id) })));
  const pendingCount = rc.pending;
  const doneCount = views.filter((v) => v.state === 'measured' || v.state === 'silent' || v.state === 'muted').length;
  const failedCount = views.filter((v) => v.state === 'failed').length;
  const partial = pendingCount > 0;
  const songName = (id: string | null) => (id ? songs.find((s) => s.id === id)?.name ?? '' : '');
  const counted = useMemo(() => statRows(origRows), [origRows]);
  const counts = {
    songs: views.length,
    measured: doneCount,
    counted: counted.length,
    unchecked: nowRows.filter((r) => r.measured && !r.included).length,
    weak: nowRows.filter((r) => r.measured && r.included && r.weak).length,
    silent: views.filter((v) => v.state === 'silent' || v.state === 'muted').length,
    failed: failedCount,
  };

  // SUGESTÃO: a maioria; com menos de 3 músicas, a mix da música; sem o total, a referência
  const withAudio = useMemo(() => new Set(clips.map((c) => c.trackId)), [clips]);
  const ref = useMemo(() => unitReference(tracks, unitId, (id) => withAudio.has(id)), [tracks, unitId, withAudio]);
  const projectLufs = typeof levelMatchLufs === 'number' && Number.isFinite(levelMatchLufs) ? clampLufs(levelMatchLufs) : TARGET_LUFS_DEFAULT;
  const totalsKey = mode === 'lufs' && !partial && counted.length > 0 && counted.length < MIN_SONGS_FOR_MAJORITY
    ? counted.map((r) => r.songId).join('|') : '';
  const totals = useMemo(() => {
    const st = useStore.getState();
    return new Map(totalsKey ? totalsKey.split('|').map((id) => [id, songTotal(st, id)] as const) : []);
    // a medida que vale muda com songLoudness, clipes, trilhas e músicas; totalsRev avisa o fim de uma medida
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [totalsKey, songLoudness, clips, tracks, songs, totalsRev]);
  const suggestion = useMemo(
    () => suggestFor({ rows: origRows, mode, ref, totals, projectLufs }),
    [origRows, mode, ref, totals, projectLufs],
  );
  const sugTarget = suggestionTarget(suggestion);
  const sugCounts = useMemo(() => {
    if (sugTarget === null || suggestion?.kind !== 'majority') return null;
    const previews = new Map<string, LimitPreview>();
    for (const r of origRows) previews.set(r.songId, previewLimit(r, sugTarget, mode, { capDb: LIMIT_CAP_DB, force: forced.has(r.songId) }));
    return moveCounts(sugTarget, origRows, previews, suggestion.pick);
  }, [sugTarget, suggestion, origRows, mode, forced]);

  // alvo do campo: o que cada música faz (a mesma conta do núcleo)
  const parsed = targetText.trim() ? parseTarget(targetText, mode) : null;
  const target = parsed && 'value' in parsed ? parsed.value : null;
  const remembered = trackLevelTargets?.[unitId] ?? null;
  const sameRoute = !!remembered && remembered.format === route.format;
  const plans = useMemo(() => views.map((v, i): RowPlan => {
    const orig = origRows[i];
    const now = nowRows[i];
    if (target === null || !now.included) return NO_PLAN;
    // conferindo os arquivos ou mudada desde a medida, com medida guardada: vai ao alvo sem esperar;
    // o núcleo confere e, se a medida não valer, lê o original dentro da vez da música
    if (appliesBlind({ state: v.state, hasEntry: !!v.job.entry, checked: true })) return { p: null, moves: true, blind: true };
    if (!now.measured || now.value === null) return NO_PLAN;
    const force = forced.has(v.song.id);
    // já aplicada neste alvo, com a mesma escolha do teto: o núcleo não mexe nela
    if (v.limited && mode === 'lufs' && sameRoute && appliedHere(v.job.plan, v.unitClips, unitId, target, force, now)) return NO_PLAN;
    if (orig.measured) {
      const p = previewLimit(orig, target, mode, { capDb: LIMIT_CAP_DB, force });
      return { p, moves: songMoves(p.result, now.value), blind: false };
    }
    // sem o original: limitada (o núcleo lê o original de novo) ou ganho desigual entre os clipes
    return { p: null, moves: v.limited || Math.abs(now.value - target) >= AT_TARGET_DB, blind: true };
  }), [views, origRows, nowRows, target, mode, forced, sameRoute, unitId]);
  const moving = views.filter((_, i) => plans[i].moves).map((v) => v.song.id);
  const movingPreviews = useMemo(() => {
    const m = new Map<string, LimitPreview>();
    views.forEach((v, i) => {
      const p = plans[i].p;
      if (plans[i].moves && p) m.set(v.song.id, p);
    });
    return m;
  }, [views, plans]);
  const willList = [...movingPreviews.values()];
  const willLimited = willList.filter((p) => p.limitDb > LIMIT_SHOWN_DB);
  const anyMarked = views.some((v) => v.unitClips.some((c) => touchedBy(c, unitId)));
  const limitsNow = useMemo(() => new Map(views.filter((v) => v.limit).map((v) => [v.song.id, v.limit as UnitLimitNow])), [views]);

  // antes x agora x depois: a diferença entre a música mais alta e a mais baixa (só as da conta)
  const spreadBefore = spreadOf(counted.map((r) => ({ songId: r.songId, value: r.value })));
  const nowCounted = statRows(nowRows);
  const spreadNow = spreadOf(nowCounted.map((r) => ({ songId: r.songId, value: r.value })));
  const planBySong = new Map(views.map((v, i) => [v.song.id, plans[i]]));
  const spreadAfter = target === null ? null : spreadOf(nowCounted.map((r) => {
    const pl = planBySong.get(r.songId);
    return { songId: r.songId, value: pl?.moves ? (pl.p ? pl.p.result : target) : r.value };
  }));
  // sem ajuste nenhum desta trilha, "agora" é o mesmo que "antes"
  const spreadText = spreadSummaryLine(
    noun, spreadBefore?.spread ?? null, anyMarked ? spreadNow?.spread ?? null : null, spreadAfter?.spread ?? null, mode,
  );

  // conselheiro local: IGUALAR primeiro, depois o resto pela gravidade
  const children = useMemo(() => tracks
    .filter((t) => ctx.trackIds.has(t.id) && t.id !== folder.id)
    .map((t) => ({ id: t.id, name: t.name, mute: !!t.mute, faderDb: toDb(faderToGain(t.volume)) })), [tracks, ctx, folder.id]);
  const soloSongs = useMemo(() => new Set(clips.filter((c) => c.solo).map((c) => c.songId)), [clips]);
  const levelRange = useMemo(() => {
    if (!levelMatch) return {};
    const st = useStore.getState();
    const dbs = views
      .filter((v) => !excluded.has(v.song.id))
      .map((v) => toDb(songLevelGain(st, v.song.id)))
      .filter((d) => Number.isFinite(d));
    return dbs.length ? { minDb: Math.min(...dbs), maxDb: Math.max(...dbs) } : {};
    // a medida do IGUALAR muda com songLoudness e o alvo dele com levelMatchLufs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [levelMatch, levelMatchLufs, songLoudness, views, excluded]);
  const advice = useMemo(() => advise({
    noun,
    folderId: folder.id,
    mode,
    rows: origRows,
    nowRows,
    songName: (id) => songs.find((s) => s.id === id)?.name ?? '',
    suggestion: partial ? null : suggestion,
    target,
    route,
    followsSongLevel: !isFixedLevelTrack(folder.id, tracks),
    levelMatch: { on: levelMatch, ...levelRange, measuring: levelBusy },
    folderFaderDb: toDb(faderToGain(folder.volume)),
    antiClip: !!folder.antiClip,
    children,
    soloSongs,
    remembered: remembered ? { value: remembered.value, mode: remembered.mode, format: remembered.format } : null,
    hasVolumeMatch: anyMarked,
    previews: movingPreviews,
    limitsNow,
    capDb: LIMIT_CAP_DB,
  }), [noun, folder, mode, origRows, nowRows, songs, partial, suggestion, target, route, tracks, levelMatch, levelRange, levelBusy, children, soloSongs, remembered, anyMarked, movingPreviews, limitsNow]);

  // análise: só com a janela aberta; para ao fechar, ao trocar de trilha e enquanto aplica
  const pendingKey = views.filter((v) => PENDING.has(v.state)).map((v) => v.song.id).join('|');
  const running = progress !== null;
  useEffect(() => {
    if (!pendingKey || running || busy) return;
    void analyzeUnit(unitId);
  }, [unitId, pendingKey, running, busy]);
  useEffect(() => () => cancelTrackAnalysis(), []);
  // total das músicas (sugestão pela mix): só o que falta, e nunca durante o Aplicar
  useEffect(() => {
    if (totalsKey && !busy) requestSongTotals(totalsKey.split('|'));
    else cancelSongTotals();
  }, [totalsKey, busy]);
  useEffect(() => () => cancelSongTotals(), []);

  // Enter no alvo só confirma o valor (não aplica); fora da faixa, o texto fica e a faixa aparece
  const confirmTarget = () => {
    if (!targetText.trim()) return;
    const v = parseTarget(targetText, mode);
    if ('value' in v) setTargetText(fmt1(v.value));
  };
  useEffect(() => { confirmTargetRef.current = confirmTarget; });

  const takeTarget = (v: number) => {
    setTargetText(fmt1(v));
    setShowRemembered(false);
    setNotice(null);
  };
  const chooseMode = (m: LevelMode) => {
    if (m === mode || busy) return;
    setMode(m);
    setTargetText('');
    setShowRemembered(false);
    setNotice(null);
  };
  const toggleSong = (songId: string) => {
    if (busy) return;
    setNotice(null);
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(songId)) next.delete(songId);
      else next.add(songId);
      return next;
    });
  };
  /** Marcar ou desmarcar todas: a mesma trava da caixa de cada música (nunca durante o Aplicar). */
  const checkable = views.filter((v) => v.state !== 'muted');
  const checkedCount = checkable.filter((v) => !excluded.has(v.song.id)).length;
  const selectAll = () => {
    if (busy) return;
    setNotice(null);
    setExcluded(new Set());
  };
  const clearAll = () => {
    if (busy) return;
    setNotice(null);
    // a muda fica de fora: ela não tem caixa para voltar, e o Voltar ao original continua tirando as marcas dela
    setExcluded(new Set(checkable.map((v) => v.song.id)));
  };

  // travas: Aplicar e Voltar nunca com a música tocando, a timeline travada ou o Aplicar rodando
  const lock = lockReason({ timelineLocked, isPlaying, applying: busy });
  const levelOffBlock = levelMatchOffBlock({ timelineLocked, isPlaying, applying: busy });
  const runAction = (a: NoteAction) => {
    if (a.kind === 'measure-peak') chooseMode('peak');
    else if (a.kind === 'use-target') takeTarget(a.value);
    else if (a.kind === 'level-match-off' && levelOffBlock === null) useStore.getState().setLevelMatch(false);
  };
  const applyReason = applyBlock({
    lock, checked: checkable.length > 0 ? checkedCount : undefined, pending: rc.blocking, parsed, moving: moving.length, noun, mode,
  });
  const canApply = applyReason === null;
  const restoreViews = views.filter((v) => !excluded.has(v.song.id) && v.unitClips.some(marked));
  const restoreReason = restoreBlock({ lock, count: restoreViews.length });
  const canRestore = restoreReason === null;
  const canUndo = canUndoHere({ lock, mark: undoMark, pastTop, clips });

  /** Depois de mudar os clipes: guarda a marca do Desfazer desta janela e o aviso. */
  const remember = (text: string, extra?: string[]) => {
    const after = useStore.getState().clips;
    setUndoMark({ past: lastPastState(), clips: after });
    setNotice({ text, clips: after, extra });
  };

  /**
   * O núcleo do limitador nas músicas pedidas, num passo só de Desfazer; o aviso diz o que mudou.
   * `closeWhenDone` (só a tecla âmbar): deu certo em tudo, a janela fecha e o resumo vai para o
   * aviso do canto; senão fica aberta com o motivo.
   */
  const runApply = async (list: VolumeTargetSong[], value: number, forcedNow: ReadonlySet<string>, closeWhenDone = false) => {
    if (list.length === 0 || abortRef.current) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    cancelTrackAnalysis();
    setNotice(null);
    const startedAt = Date.now();
    tickRef.current = { at: 0, p: null };
    setApplying({ p: { unitId, done: 0, total: list.length, songId: null, phase: 'waiting', fraction: 0, waiting: null }, startedAt });
    let report: VolumeTargetReport | null = null;
    try {
      report = await applyVolumeTarget({
        unitId,
        target: { value, mode, format: route.format, at: Date.now(), forced: [...forcedNow] },
        songs: list,
        capDb: LIMIT_CAP_DB,
        signal: ctrl.signal,
        onProgress: (p) => {
          if (ctrl.signal.aborted) return;
          // a tela acompanha sem redesenhar a cada bloco
          const t = performance.now();
          const last = tickRef.current.p;
          const same = last && last.songId === p.songId && last.phase === p.phase && last.waiting === p.waiting && last.done === p.done;
          if (same && t - tickRef.current.at < 150) return;
          tickRef.current = { at: t, p };
          setApplying({ p, startedAt });
        },
      });
    } catch (err) {
      console.warn('[controle de volume] o Aplicar falhou', err);
    } finally {
      abortRef.current = null;
      setApplying(null);
    }
    const after = useStore.getState().clips;
    if (!report) {
      setNotice({ text: notAdjustedLine(list.length, 'não consegui ajustar.'), clips: after });
      return;
    }
    if (report.stopped) {
      setNotice({ text: report.message ?? STOPPED_CANCEL_LINE, clips: after });
      return;
    }
    const changed = report.songs.filter((s) => s.status === 'gain' || s.status === 'limited');
    const failed = report.songs.filter((s) => s.status === 'failed');
    const limitedCount = report.songs.filter((s) => s.status === 'limited').length;
    const cappedCount = changed.filter((s) => s.capped).length;
    const failText = failed.length > 0 ? notAdjustedLine(failed.length, failed[0].error ?? 'não consegui ajustar.') : '';
    if (report.applied) {
      setShowRemembered(false);
      const text = `${appliedLimitLine(noun, changed.length, limitedCount, cappedCount, undoText())}${failText ? ` ${failText}` : ''}`;
      // música marcada que não foi lida ficou de fora: a janela fica aberta para mostrar
      const unreadChecked = views.filter((v) => v.state === 'failed' && !excluded.has(v.song.id)).length;
      if (closesAfterApply({ closeWhenDone, applied: report.applied, stopped: !!report.stopped, failed: failed.length, unreadChecked })) {
        showVolumeControlDone({
          unitId, trackName: unitName, text, notices: report.notices,
          mark: { past: lastPastState(), clips: useStore.getState().clips },
        });
        closeVolumeControl();
        return;
      }
      remember(text, report.notices);
    } else {
      setNotice({ text: failText || nothingAppliedLine(noun), clips: after, extra: report.notices });
    }
  };

  const apply = () => {
    if (!canApply || target === null) return;
    void runApply(moving.map((songId) => ({ songId, force: forced.has(songId) })), target, forced, true);
  };

  /** IGUALAR MESMO ASSIM: a escolha da música; já aplicada neste alvo, leva só ela agora. */
  const toggleForce = (songId: string) => {
    if (busy) return;
    const next = new Set(forced);
    if (next.has(songId)) next.delete(songId);
    else next.add(songId);
    setForced(next);
    setNotice(null);
    const v = views.find((x) => x.song.id === songId);
    const appliedNow = target !== null && lock === null && mode === 'lufs' && sameRoute && !!remembered
      && remembered.mode === 'lufs' && Math.abs(remembered.value - target) < 1e-9
      && !!v?.limit && Math.abs(v.limit.target - target) < 1e-9 && !excluded.has(songId);
    if (appliedNow && target !== null) void runApply([{ songId, force: next.has(songId) }], target, next);
  };

  const restore = () => {
    if (!canRestore) return;
    const ids = restoreViews.flatMap((v) => v.unitClips.filter(marked).map((c) => c.id));
    // pasta: tudo do Controle de volume sai (o clipe volta exato ao original); filha: só o dela
    useStore.getState().clearVolumeMatch(ids, isFolder ? null : [unitId]);
    remember(isFolder
      ? restoredLine(noun, restoreViews.length, undoText())
      : restoredChildLine(unitName, folder.name, restoreViews.length, undoText()));
  };
  const undo = () => {
    if (!canUndo) return;
    useStore.temporal.getState().undo();
    setUndoMark(null);
    setNotice({ text: undoneLine(noun), clips: useStore.getState().clips });
  };
  const reanalyze = () => {
    if (busy) return;
    setNotice(null);
    // mede tudo de novo; as medidas antigas ficam na tela até as novas chegarem
    void analyzeUnit(unitId, { force: true });
  };

  const current = notice && notice.clips === clips ? notice : null;
  const reason = current?.text ?? applyReason ?? (target === null ? '' : willApplyLine(noun, {
    moving: moving.length, target, mode, limited: willLimited.length,
    maxLimitDb: willLimited.reduce((m, p) => Math.max(m, p.limitDb), 0),
    capped: willList.filter((p) => p.capped).length, heavy: willList.filter((p) => p.heavy).length,
  }));
  const reportNotes = current?.extra ?? [];
  const range = TARGET_RANGE[mode];
  const child = isFolder ? null : { name: unitName, folder: folder.name };
  const preview = target !== null;
  const unitWord = mode === 'lufs' ? 'LUFS' : 'dBTP';

  // a tecla da linha: o teto segura (prévia) ou segurou (sem mudança) esta música
  const forceKeyOf = (v: SongView, pl: RowPlan) => (pl.moves
    ? !!pl.p && (pl.p.capped || pl.p.forced)
    : !!v.limit && (v.limit.shortDb > LIMIT_SHOWN_DB || v.limit.forced));

  // o que a sugestão diz, caso por caso
  const sug = suggestion;
  const mixSong = sug?.kind === 'mix' && sug.songs === 1 && views.length > 1
    ? songName(counted.find((r) => typeof totals.get(r.songId) === 'number')?.songId ?? null) || null : null;
  const sugLines: string[] = !sug ? [noSongCountedLine(noun, counts)]
    : sug.kind === 'majority' ? [majorityLine(noun, sug.pick.members, sug.counted, sug.target, mode)]
      : sug.kind === 'mix' ? [mixLine(noun, { offsetDb: sug.offsetDb, projectLufs: sug.projectLufs, target: sug.target, songs: sug.songs, song: mixSong })]
        : sug.kind === 'mix-pending' ? [mixPendingLine(noun, sug.counted)]
          : sug.kind === 'reference' ? [referenceLine(noun, sug.ref, showKindLabel(unitName, sug.ref.kind)), referenceWhyLine(noun, sug.counted)]
            : [peakFewLine(noun, sug.counted)];
  const moveText = sugTarget === null ? '' : moveLine(sugTarget, sugCounts, mode, anyMarked && sugCounts !== null);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="console-display mx-3 mt-3 px-3 py-2 flex flex-col gap-1 shrink-0" aria-live="polite">
        <div className="flex items-center gap-2">
          <span className="console-legend uppercase text-logic-lcd-amber">Sugestão</span>
          {partial && <span className="text-2xs text-logic-lcd-amber">{partialLine(rc.done, rc.done + rc.pending)}</span>}
        </div>
        <div className={`flex flex-col gap-1 ${partial ? 'opacity-45' : ''}`}>
          {sugLines.map((s) => <span key={s} className="text-xs text-logic-lcd-text">{s}</span>)}
          {sugTarget !== null && (
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-sm font-semibold text-logic-lcd-text truncate flex-1" title={moveText}>{moveText}</span>
              <button
                type="button"
                className="console-key h-6 px-2 text-2xs text-logic-lcd-amber shrink-0 disabled:opacity-40"
                disabled={partial || busy}
                onClick={() => takeTarget(sugTarget)}
                title="Só põe o valor no alvo; quem aplica é a tecla âmbar."
              >
                {asTargetKey(sugTarget)}
              </button>
            </div>
          )}
        </div>
        {spreadText && <span className="text-2xs text-white/60">{spreadText}</span>}
      </div>

      {(advice.general.length > 0 || reportNotes.length > 0) && (
        <div className="mx-3 mt-2 flex flex-col gap-1 max-h-24 overflow-y-auto logic-scroll shrink-0">
          {reportNotes.map((t) => (
            <div key={`r-${t}`} className="text-2xs leading-snug text-logic-lcd-amber">{t}</div>
          ))}
          {advice.general.map((n) => {
            const blocked = n.action?.kind === 'level-match-off' ? levelOffBlock : busy ? APPLYING_LINE : null;
            return (
              <div key={n.id} className="flex items-start gap-2 text-2xs leading-snug">
                <span className={`flex-1 ${NOTE_COLOR[n.level]}`}>{n.text}</span>
                {n.action && (
                  <button
                    type="button"
                    className="console-key h-6 px-2 text-2xs text-logic-lcd-amber shrink-0 disabled:opacity-40"
                    disabled={blocked !== null}
                    title={blocked ?? undefined}
                    onClick={() => runAction(n.action as NoteAction)}
                  >
                    {n.action.label}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="console-well mx-3 mt-2 flex-1 min-h-0 flex flex-col">
        <div className={`${GRID} px-2 h-8 border-b border-black shrink-0 console-legend uppercase`}>
          <span />
          <span className="flex items-center gap-1.5 min-w-0">
            <span className="truncate">{noun.name} em cada música</span>
            <span className="console-readout shrink-0 text-logic-lcd-text" title={checkedCountTitle(checkedCount, checkable.length)}>
              {checkedCount}/{checkable.length}
            </span>
            <button
              type="button"
              className="console-key h-5 px-1.5 text-2xs text-white/80 shrink-0 disabled:opacity-40"
              disabled={busy || checkedCount === checkable.length}
              onClick={selectAll}
              title={busy ? APPLYING_LINE : SELECT_ALL_TITLE}
            >
              {SELECT_ALL_KEY}
            </button>
            <button
              type="button"
              className="console-key h-5 px-1.5 text-2xs text-white/80 shrink-0 disabled:opacity-40"
              disabled={busy || checkedCount === 0}
              onClick={clearAll}
              title={busy ? APPLYING_LINE : CLEAR_ALL_TITLE}
            >
              {CLEAR_ALL_KEY}
            </button>
          </span>
          <span>Nível</span>
          <span className="text-right leading-tight" title={originalTitle(noun, child, null)}>Original<br />({unitWord})</span>
          <span className="text-right leading-tight" title={preview ? WILL_TITLE : NOW_TITLE}>
            {preview ? <>Vai ficar<br />({unitWord})</> : <>Agora<br />({unitWord})</>}
          </span>
          <span className="text-right leading-tight" title={child ? outPeakTitle(child.name, child.folder, true) : undefined}>
            {child ? <>Pico pasta<br />(dBTP)</> : <>Pico<br />(dBTP)</>}
          </span>
          <span className="text-right leading-tight" title={preview ? WILL_LIMIT_TITLE : LIMIT_NOW_TITLE}>
            {preview ? <>Vai limitar<br />(dB)</> : <>Limitador<br />(dB)</>}
          </span>
          <span className="text-right leading-tight" title={GAIN_TITLE}>Ganho<br />(dB)</span>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto logic-scroll py-1">
          {views.map((v, i) => (
            <SongRow
              key={v.song.id}
              v={v}
              noun={noun}
              orig={origRows[i]}
              now={nowRows[i]}
              plan={plans[i]}
              mode={mode}
              target={target}
              mark={spreadNow && spreadNow.spread >= 0.5
                ? (v.song.id === spreadNow.loudest ? 'loudest' : v.song.id === spreadNow.quietest ? 'quietest' : null)
                : null}
              notes={advice.bySong.get(v.song.id) ?? []}
              child={child}
              forced={forced.has(v.song.id)}
              forceKey={forceKeyOf(v, plans[i])}
              busy={busy}
              onToggle={() => toggleSong(v.song.id)}
              onForce={() => toggleForce(v.song.id)}
            />
          ))}
          {absent.length > 0 && <p className="px-2 py-1.5 text-2xs text-white/55">{absentLine(noun, absent.map((s) => s.name))}</p>}
          {views.length === 0 && absent.length === 0 && <p className="px-2 py-2 text-xs text-white/60">Nenhuma música no projeto.</p>}
        </div>
      </div>

      {applying ? (
        <div className="mx-3 mt-2 flex items-center gap-2 shrink-0">
          <div className="flex-1 min-w-0 flex flex-col gap-1">
            <div className={`led-bar h-1.5 rounded-sm ${applying.p.waiting ? 'text-logic-lcd-amber' : 'text-logic-lcd-green'}`} aria-hidden>
              <div className="led-bar-fill" style={{ width: `${Math.max(3, Math.round(applying.p.fraction * 100))}%` }} />
            </div>
            <span className="text-2xs text-white/75 truncate" role="status">
              {applyingLine(noun, {
                done: applying.p.done,
                total: applying.p.total,
                song: songName(applying.p.songId) || null,
                phase: applying.p.phase,
                waiting: applying.p.waiting,
                etaSec: applying.p.fraction > 0.05
                  ? ((Date.now() - applying.startedAt) / 1000) * ((1 - applying.p.fraction) / applying.p.fraction)
                  : null,
              })}
            </span>
          </div>
          <button
            type="button"
            className="console-key h-7 px-2 text-xs text-white/80 shrink-0"
            onClick={() => abortRef.current?.abort()}
            title="Para o ajuste: nada muda."
          >
            Cancelar
          </button>
        </div>
      ) : progress && (
        <div className="mx-3 mt-2 flex flex-col gap-1 shrink-0">
          <div className={`led-bar h-1.5 rounded-sm ${progress.waiting ? 'text-logic-lcd-amber' : 'text-logic-lcd-green'}`} aria-hidden>
            <div className="led-bar-fill" style={{ width: `${Math.max(3, Math.round((progress.done / Math.max(1, progress.total)) * 100))}%` }} />
          </div>
          <span className="text-2xs text-white/75" role="status">
            {/* espera longa de verdade (outro trabalho com a vez, a música abrindo): o andamento fica e ganha o motivo */}
            {progress.waiting === 'play' ? PAUSED_LINE
              : progress.total === 0 ? `${IDENTIFYING_ROW.charAt(0).toUpperCase()}${IDENTIFYING_ROW.slice(1)} ${inTrack(noun)}...`
                : withWaitTag(progressLine(noun, progress.done, progress.total, songName(progress.currentSongId) || null, progress.etaSec), progress.waiting)}
          </span>
        </div>
      )}

      <div className="mt-2 px-3 py-2 border-t border-black flex flex-col gap-1.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="vs-volume-control-target" className="console-legend uppercase text-logic-lcd-amber">{targetLegend(noun)}</label>
          <input
            id="vs-volume-control-target"
            ref={targetInputRef}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            className={`console-readout h-7 w-20 text-sm leading-7 outline-none focus:ring-1 focus:ring-logic-lcd-amber/70 disabled:opacity-60 ${parsed && 'error' in parsed && parsed.error === 'range' ? 'text-logic-lcd-red' : 'text-logic-lcd-amber'}`}
            value={targetText}
            placeholder={mode === 'lufs' ? 'ex.: -18' : 'ex.: -6'}
            title={`De ${fmt1(range.min)} a ${fmt1(range.max)} ${mode === 'lufs' ? 'LUFS' : 'dBTP'}. Enter confirma o valor; quem aplica é a tecla âmbar.`}
            onChange={(e) => { setTargetText(e.target.value); setShowRemembered(false); setNotice(null); }}
            onBlur={confirmTarget}
          />
          <span className="text-2xs text-white/60 w-8">{mode === 'lufs' ? 'LUFS' : 'dBTP'}</span>
          <div className="flex items-center gap-1" role="group" aria-label="Medir por">
            <button
              type="button"
              className={`console-key h-7 px-2 text-xs disabled:opacity-40 ${mode === 'lufs' ? 'text-logic-lcd-amber' : 'text-white/70'}`}
              aria-pressed={mode === 'lufs'}
              disabled={busy}
              onClick={() => chooseMode('lufs')}
              title="Volume percebido (loudness integrada BS.1770, com portões: o silêncio não conta)"
            >
              LUFS
            </button>
            <button
              type="button"
              className={`console-key h-7 px-2 text-xs disabled:opacity-40 ${mode === 'peak' ? 'text-logic-lcd-amber' : 'text-white/70'}`}
              aria-pressed={mode === 'peak'}
              disabled={busy}
              onClick={() => chooseMode('peak')}
              title="Pico real (dBTP): bom para o click"
            >
              PICO
            </button>
          </div>
          <div className="flex-1" />
          <button
            type="button"
            className="console-key h-7 px-2 text-xs text-white/80 flex items-center gap-1 disabled:opacity-40"
            disabled={busy}
            onClick={reanalyze}
            title={`Mede ${theTrack(noun)} de novo em todas as músicas. As medidas de agora ficam na tela até as novas chegarem.`}
          >
            <RefreshCw size={12} aria-hidden />
            Analisar de novo
          </button>
          <button
            type="button"
            className="console-key h-7 px-2 text-xs text-white/80 flex items-center gap-1 disabled:opacity-40"
            disabled={!canRestore}
            onClick={restore}
            title={restoreReason ?? (isFolder ? restoreFolderHint(noun) : restoreChildHint(unitName, folder.name))}
          >
            <RotateCcw size={12} aria-hidden />
            Voltar ao original
          </button>
          <button
            type="button"
            className="console-key h-7 px-2 text-xs text-white/80 flex items-center gap-1 disabled:opacity-40"
            disabled={!canUndo}
            onClick={undo}
            title={canUndo ? `${UNDO_HINT} (${undoText()})` : lock ?? UNDO_GONE_HINT}
          >
            <Undo2 size={12} aria-hidden />
            Desfazer
          </button>
          <button
            type="button"
            className={`console-key h-7 px-3 text-xs disabled:opacity-40 ${canApply ? 'is-lit-amber' : 'text-logic-lcd-amber'}`}
            disabled={!canApply}
            onClick={apply}
          >
            {applyKey(noun)}
          </button>
        </div>
        <div className="flex items-center gap-3 min-h-[1rem]">
          <span className="flex-1 text-2xs text-white/75" role="status">
            {reason}
            {failedCount > 0 ? ` ${failedCountLine(failedCount)}` : ''}
          </span>
          {showRemembered && init.rem && (
            <span className="text-2xs text-white/55 shrink-0">
              Último alvo aplicado {inTrack(noun)}: {valueText(init.rem.value, init.rem.mode)}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function VolumeControlWindow({ request }: { request: VolumeControlRequest }) {
  const tracks = useStore((s) => s.tracks);
  const clips = useStore((s) => s.clips);
  const magicRoutingActive = useStore((s) => s.magicRoutingActive);
  const masterOutputChannel = useStore((s) => s.masterOutputChannel);
  const masterOutputStereo = useStore((s) => s.masterOutputStereo);
  // botão direito numa filha abre direto nela ("só esta"); a lista continua oferecendo a pasta
  // logo acima dela. Pelo menu Editar, abre na pasta da trilha do último clique: a marcada na
  // timeline, ou o canal clicado no mixer se o último clique foi lá.
  const [unitId, setUnitId] = useState<string | null>(() => {
    const st = useStore.getState();
    return firstUnit(st.tracks, st.clips, request.trackId, trackCommandTarget(st)?.id ?? null);
  });
  /** O Aplicar rodando: Esc, fechar e trocar de trilha esperam ele terminar ou ser cancelado. */
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const targetInputRef = useRef<HTMLInputElement | null>(null);
  const confirmTargetRef = useRef<(() => void) | null>(null);

  const unitTrack = unitId ? tracks.find((t) => t.id === unitId) : undefined;
  const folderId = unitTrack ? folderOf(tracks, unitTrack.id) : null;
  const folder = folderId ? tracks.find((t) => t.id === folderId) ?? unitTrack : undefined;
  const options = useMemo(() => (folderId ? unitOptions(tracks, clips, folderId) : []), [tracks, clips, folderId]);
  const route = useMemo(
    () => (unitId && folderId ? routeFormat({ tracks, magicRoutingActive, masterOutputChannel, masterOutputStereo }, folderId, unitId) : null),
    [tracks, magicRoutingActive, masterOutputChannel, masterOutputStereo, folderId, unitId],
  );
  const noun = useMemo(() => (unitTrack ? trackNoun(unitTrack.id, unitTrack.name) : null), [unitTrack]);

  // trilha apagada com a janela aberta: vai para outra, ou fecha
  useEffect(() => {
    if (unitTrack) return;
    const st = useStore.getState();
    const next = firstUnit(st.tracks, st.clips, null, null);
    if (next) setUnitId(next);
    else closeVolumeControl();
  }, [unitTrack]);

  // Esc fecha (não no meio do Aplicar); Desfazer e Refazer do programa passam (fora de campo de texto); o resto fica aqui
  useEffect(() => {
    boxRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!busyRef.current) closeVolumeControl();
        return;
      }
      if (!isTextField(e.target)) {
        const ids = matchCommands(e, getBindings(), platform);
        if (ids.includes('edit.undo') || ids.includes('edit.redo')) return;
      }
      if (e.key === 'Enter' && e.target === targetInputRef.current) {
        e.preventDefault();
        confirmTargetRef.current?.();
      }
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  if (!unitId || !unitTrack || !folder || !route || !noun) return null;

  return createPortal(
    // Desfazer e Refazer do programa passam pela trava de janela modal dos atalhos (runtime.ts)
    <div className="fixed inset-0 z-[250] flex items-center justify-center bg-black/60 animate-[fadeIn_150ms_ease-out]" role="dialog" aria-modal="true" aria-labelledby="vs-volume-control-title" data-shortcuts-pass="edit.undo edit.redo">
      <div ref={boxRef} tabIndex={-1} className="console-face w-[64rem] max-w-[calc(100vw-2rem)] h-[38rem] max-h-[calc(100vh-2rem)] flex flex-col rounded-lg border border-black shadow-2xl font-stage text-white outline-none">
        <div className="flex items-center gap-2 h-11 px-3 border-b border-black shrink-0">
          <SlidersHorizontal size={14} className="text-logic-lcd-amber shrink-0" aria-hidden />
          <span id="vs-volume-control-title" className="console-legend uppercase text-logic-lcd-amber truncate">{titleText(noun)}</span>
          <select
            className="console-well h-7 px-1.5 ml-1 text-xs text-white max-w-[16rem] disabled:opacity-60"
            value={unitId}
            disabled={busy}
            onChange={(e) => setUnitId(e.target.value)}
            aria-label="Trilha medida"
            title={busy ? APPLYING_LINE : "Escolha a trilha. A pasta mede todas as de dentro juntas; 'só' mede uma trilha de dentro (o teto vale para a saída da pasta)."}
          >
            {options.map((o) => <option key={o.id} value={o.id} className="bg-neutral-900 text-white">{o.label}</option>)}
          </select>
          <span
            className={`console-readout shrink-0 ${route.dest === 'off' ? 'text-logic-lcd-red' : 'text-logic-lcd-text'}`}
            title="Saída da pasta: o volume é medido como ela chega lá (mono soma L e R)"
          >
            {route.label}
          </span>
          {route.followsFolder && <span className="text-2xs text-white/60 truncate">segue a pasta {folder.name}</span>}
          <div className="flex-1" />
          <button
            type="button"
            className="console-key w-7 h-7 flex items-center justify-center text-white/80 shrink-0 disabled:opacity-40"
            disabled={busy}
            onClick={() => closeVolumeControl()}
            aria-label="Fechar"
            title={busy ? APPLYING_LINE : 'Fechar (Esc)'}
          >
            <X size={14} aria-hidden />
          </button>
        </div>
        <UnitBody
          key={unitId}
          unitId={unitId}
          unitName={unitTrack.name}
          folder={folder}
          noun={noun}
          route={route}
          targetInputRef={targetInputRef}
          confirmTargetRef={confirmTargetRef}
          onBusy={setBusy}
        />
      </div>
    </div>,
    document.body,
  );
}

/** Montada no App; abre por openVolumeControl (botão direito na trilha e menu Editar). */
export default function VolumeControlDialog() {
  const [open, setOpen] = useState<{ req: VolumeControlRequest; seq: number } | null>(null);
  useEffect(() => {
    let seq = 0;
    // o aviso do canto sai só quando a janela mostra a mesma trilha (UnitBody); outra trilha não o apaga
    return onVolumeControl((req) => {
      setOpen(req ? { req, seq: ++seq } : null);
    });
  }, []);
  if (!open) return null;
  return <VolumeControlWindow key={open.seq} request={open.req} />;
}
