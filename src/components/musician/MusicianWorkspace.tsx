import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Maximize2, Minimize2, MonitorPlay, PenLine, Radio, Sun, X } from 'lucide-react';
import LivePanel, { defaultSignalHint } from '@/components/musician/LivePanel';
import SheetPanel from '@/components/musician/SheetPanel';
import StageView from '@/components/musician/StageView';
import { ProfilePhotoButton } from '@/components/musician/MusicianAvatar';
import { useKeepAwake } from '@/lib/useWakeLock';
import { currentPart, liveSheetKey, resolveKey } from '@/lib/medleySheets';
import { computeLiveView, holdForward } from '@/lib/liveClock';
import { isLocalClient } from '@/lib/localNetwork';
import type { MusicianState, SetlistSong, SheetBackend, SheetInfo } from '@/lib/musicianTypes';

const SPLIT_LS = 'vs_musician_split';
const STAGE_LS = 'vs_musician_stage';
const HINT_LS = 'vs_musician_notebook_hint';
const TICK_MS = 250;
const WIDE_QUERY = '(min-width: 768px)';
// celular deitado: o Modo show fica compacto para sobrar altura para a cifra
const SHORT_QUERY = '(max-height: 500px)';

type Panel = 'live' | 'sheet';

const PANEL_LABELS: Record<Panel, string> = { live: 'Playlist do show', sheet: 'Partitura / Cifra' };

function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatch(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [query]);
  return match;
}

function usePanelFocus() {
  const [focus, setFocus] = useState<Panel | null>(null);

  const exit = useCallback(() => {
    setFocus(null);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }, []);

  const enter = useCallback((panel: Panel) => {
    setFocus(panel);
    const el = document.documentElement;
    if (!document.fullscreenElement && el.requestFullscreen) el.requestFullscreen().catch(() => {});
  }, []);

  useEffect(() => {
    if (!focus) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') exit(); };
    const onFs = () => { if (!document.fullscreenElement) setFocus(null); };
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onFs);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onFs);
    };
  }, [focus, exit]);

  return { focus, enter, exit };
}

export default function MusicianWorkspace({
  state, sync, sheets, backend, onSheetsChanged, onCreateAccount, status, onLogout, signalHint,
}: {
  state: MusicianState;
  sync: { lagMs: number; receivedAt: number };
  sheets: SheetInfo[];
  backend: SheetBackend;
  onSheetsChanged: () => Promise<void>;
  onCreateAccount: (() => void) | null;
  /** Shown in the middle of the top bar, e.g. the show name or the connection state. */
  status: ReactNode;
  onLogout: () => void;
  /** Motivo do "Sem sinal do diretor", quando se sabe (Rede Local: o diretor fechou o repertório) */
  signalHint?: string;
}) {
  const [now, setNow] = useState(Date.now());
  const [photoMsg, setPhotoMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!photoMsg) return;
    const t = setTimeout(() => setPhotoMsg(null), 3500);
    return () => clearTimeout(t);
  }, [photoMsg]);
  const shownTimeRef = useRef<{ songId: string | null; t: number }>({ songId: null, t: 0 });
  const [follow, setFollow] = useState(true);
  const [pinnedSongId, setPinnedSongId] = useState<string | null>(null);
  const [mobileTab, setMobileTab] = useState<Panel>('live');
  const [showHint, setShowHint] = useState(() => localStorage.getItem(HINT_LS) !== '1');
  const [split, setSplit] = useState(() => {
    const v = Number(localStorage.getItem(SPLIT_LS));
    return v >= 0.25 && v <= 0.7 ? v : 0.38;
  });
  const splitRef = useRef<HTMLDivElement>(null);
  const wide = useMedia(WIDE_QUERY);
  const short = useMedia(SHORT_QUERY);
  // Modo Show: só os displays Tocando/Próxima em cima e a partitura (ou foto dela) da música no ar embaixo
  const [stage, setStage] = useState(() => { try { return localStorage.getItem(STAGE_LS) === '1'; } catch { return false; } });
  const saveStage = (on: boolean) => { setStage(on); try { localStorage.setItem(STAGE_LS, on ? '1' : '0'); } catch { /* conveniência */ } };
  const { focus, enter: enterFocus, exit: exitFocus } = usePanelFocus();
  // O celular não apaga enquanto o músico lê a cifra: a trava nativa do navegador sempre (pedida de
  // novo ao voltar para a página e no toque). Sem ela (Rede Local, em http, ou pedido recusado), o
  // vídeo invisível só entra no botão "Manter a tela acesa": ele tem faixa de som e no iPhone pode
  // pausar o som de outro app (o click do músico, por exemplo).
  const awake = useKeepAwake(true, 'botao');
  const [awakeDismissed, setAwakeDismissed] = useState(false);
  const awakeAsk = !awakeDismissed
    && (awake.state === 'precisaBotao' || awake.state === 'precisaToque' || awake.state === 'falhou');

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);

  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const box = splitRef.current?.getBoundingClientRect();
    if (!box) return;
    let last = split;
    const move = (ev: PointerEvent) => {
      last = Math.max(0.25, Math.min(0.7, (ev.clientX - box.left) / box.width));
      setSplit(last);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      localStorage.setItem(SPLIT_LS, String(last));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const live = state.show?.live ?? null;
  const setlist = state.show?.setlist ?? null;
  const songMap = new Map((setlist?.songs ?? []).map((s) => [s.id, s]));
  const currentSong = live?.currentSongId ? songMap.get(live.currentSongId) : null;
  const nextSong = live?.nextSongId ? songMap.get(live.nextSongId) : null;
  const orderedSongs = (setlist?.order ?? []).map((id) => songMap.get(id)).filter((s): s is SetlistSong => !!s);
  const lv = holdForward(
    computeLiveView(live, currentSong?.duration, sync.lagMs, sync.receivedAt, now),
    live?.currentSongId ?? null, shownTimeRef.current, currentSong?.duration,
  );

  // Num medley, o caderno no ar é o da parte tocando (cada parte tem o seu).
  const livePart = currentPart(currentSong, live, lv.currentTime);
  const liveKey = live?.currentSongId ? liveSheetKey(currentSong, live, lv.currentTime, sheets) ?? live.currentSongId : null;
  const sheetSongId = (follow ? (liveKey ?? pinnedSongId) : pinnedSongId) ?? orderedSongs[0]?.id ?? null;
  const { song: sheetSong, part: sheetPart } = resolveKey(songMap, sheetSongId);
  const sheetName = sheetPart ? `${sheetPart.name} (${sheetSong?.name ?? 'medley'})` : sheetSong?.name ?? '';

  const dismissHint = () => {
    setShowHint(false);
    localStorage.setItem(HINT_LS, '1');
  };

  const openTab = (p: Panel) => {
    setMobileTab(p);
    if (p === 'sheet') dismissHint();
  };

  const selectSong = (id: string) => {
    setPinnedSongId(id);
    setFollow(id === liveKey);
    openTab('sheet');
    if (focus === 'live') enterFocus('sheet');
  };

  // estável entre os tiques do relógio: o caderno (SheetPanel, com memo) não redesenha à toa
  const toggleFollow = useCallback(() => {
    if (follow) setPinnedSongId(sheetSongId);
    setFollow(!follow);
  }, [follow, sheetSongId]);

  const livePanel = (
    <LivePanel
      lv={lv} live={live} currentSong={currentSong} nextSong={nextSong}
      orderedSongs={orderedSongs} sheets={sheets} selectedSongId={sheetSongId} livePartId={livePart?.id ?? null}
      onSelectSong={selectSong} onCreateAccount={onCreateAccount} signalHint={signalHint}
    />
  );
  const sheetPanel = (
    <SheetPanel
      backend={backend} songId={sheetSongId ?? null} songName={sheetName}
      sheet={sheets.find((s) => s.song_id === sheetSongId)}
      follow={follow} onToggleFollow={toggleFollow} onSheetsChanged={onSheetsChanged}
      liveSongId={liveKey} liveSongName={livePart ? `${livePart.name} (${currentSong?.name ?? 'medley'})` : currentSong?.name ?? null}
    />
  );

  // O aviso "Sem sinal do diretor" já aparece na playlist e no Modo show; na Partitura (aba do
  // celular ou tela inteira) vai numa faixa logo abaixo do trilho.
  const bannerOnScreen = stage || focus === 'live' || (!focus && (wide || mobileTab === 'live'));
  // Modo show no celular deitado: sem o trilho de cima (a tecla de sair vai na barra do Modo show)
  const compactStage = stage && short;

  // Altura exata da tela (como no VS Stage Remote). Com "100%" a página do músico crescia do
  // tamanho da cifra, porque nada acima dela tem altura fixa: a área da cifra nunca tinha o que
  // rolar e o "Rolar sozinho" ficava parado (quem rolava era a página inteira, com o dedo).
  return (
    <div className="relative flex flex-col bg-logic-bg-deep h-[100dvh] overflow-hidden">
      {photoMsg && (
        <div
          role="status"
          className="absolute left-1/2 top-12 z-50 -translate-x-1/2 max-w-[90%] px-3 py-2 rounded-lg console-face border border-black text-[13px] text-logic-text shadow-xl animate-[fadeIn_150ms_ease-out]"
        >
          {photoMsg}
        </div>
      )}
      {!compactStage && (
        <div className="console-rail flex items-center justify-between gap-3 px-3 py-1.5">
          <div className="flex items-center gap-2 min-w-0">
            {/* foto de perfil: o diretor musical vê a mesma foto no programa */}
            <ProfilePhotoButton backend={backend} name={state.musician.name} onMessage={setPhotoMsg} onLogout={onLogout} />
            {/* nome do músico no visor do canal, como o nome do canal na mesa */}
            <div className="min-w-0 flex items-center gap-2">
              <span className="console-tape console-lcdname px-2 py-1 !text-[12px] truncate max-w-[160px]">{state.musician.name}</span>
              {state.musician.instrument && <span className="console-legend truncate hidden sm:block">{state.musician.instrument}</span>}
            </div>
          </div>
          <div className="min-w-0 hidden lg:block">{status}</div>
          {/* abaixo de 1024 px o status não cabe: fica o LED da ligação com o diretor, como no Remote */}
          <span
            className="lg:hidden flex items-center gap-1.5 shrink-0 console-legend"
            title={lv.status === 'nosignal' ? 'Sem sinal do diretor' : lv.status === 'live' ? 'Ligado ao diretor' : 'Show fora do ar'}
          >
            <span className={`console-led ${lv.status === 'live' ? 'is-on-green' : lv.status === 'nosignal' ? 'is-on-amber animate-pulse' : ''}`} />
            {isLocalClient() ? 'Rede local' : 'Online'}
          </span>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <button
              onClick={() => { if (focus) exitFocus(); saveStage(!stage); }}
              className={`console-key flex items-center gap-1.5 h-8 px-2.5 text-[13px] ${stage ? 'is-lit-green' : ''}`}
              title={stage ? 'Voltar para playlist e caderno' : 'Modo show: a tela quase toda para a sua partitura da música no ar, com Tocando e Próxima numa faixa fina em cima'}
              aria-pressed={stage}
            >
              <MonitorPlay size={14} /> <span className="hidden sm:inline">Modo show</span>
            </button>
            {stage ? null : focus ? (
              <button
                onClick={exitFocus}
                className="console-key is-lit-blue flex items-center gap-1.5 h-8 px-3 text-[13px]"
                title="Voltar ao normal (Esc)"
              >
                <Minimize2 size={14} /> <span className="hidden sm:inline">Recolher</span>
              </button>
            ) : (
              (wide ? (['live', 'sheet'] as const) : [mobileTab]).map((p) => (
                <button
                  key={p}
                  onClick={() => enterFocus(p)}
                  className="console-key flex items-center gap-1.5 h-8 px-2.5 text-[13px]"
                  title={`Expandir ${PANEL_LABELS[p]} para tela inteira`}
                >
                  <Maximize2 size={13} /> <span className="hidden sm:inline">{wide ? (p === 'live' ? 'Playlist' : 'Partitura') : 'Tela inteira'}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      {awakeAsk && (
        <div role="status" className="console-rail flex items-center gap-2 px-3 py-1.5 border-b border-black">
          <span className="console-led is-on-amber shrink-0" />
          <span className="min-w-0 flex-1 text-xs leading-snug text-logic-text-dim">
            {awake.state === 'falhou'
              ? 'A tela ainda pode apagar. Toque de novo no botão ou desligue o bloqueio automático da tela do aparelho.'
              : 'A tela pode apagar durante o show.'}
            {' '}No iPhone, o botão pode pausar o som de outro app.
          </span>
          {/* o vídeo precisa começar dentro deste clique */}
          <button
            onClick={awake.startVideo}
            className="console-key is-lit-amber flex items-center gap-1.5 h-8 px-2.5 text-[13px] shrink-0"
          >
            <Sun size={14} /> Manter a tela acesa
          </button>
          <button
            onClick={() => setAwakeDismissed(true)}
            className="console-key w-8 h-8 flex items-center justify-center shrink-0"
            aria-label="Fechar aviso da tela acesa"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {lv.status === 'nosignal' && !bannerOnScreen && (
        <div role="alert" className="flex items-center gap-2 px-4 py-2 bg-logic-lcd-amber/10 border-b border-logic-lcd-amber/40 text-sm text-logic-lcd-amber">
          <span className="console-led is-on-amber animate-pulse shrink-0" />
          <span className="min-w-0">Sem sinal do diretor. {signalHint ?? defaultSignalHint()}</span>
        </div>
      )}

      {stage ? (
        <StageView
          lv={lv} live={live} currentSong={currentSong} nextSong={nextSong}
          backend={backend} sheets={sheets} onSheetsChanged={onSheetsChanged}
          onEdit={(id) => { saveStage(false); setPinnedSongId(id); setFollow(id === liveKey); openTab('sheet'); }}
          compact={short} onExit={() => saveStage(false)} signalHint={signalHint}
        />
      ) : focus ? (
        <div key={focus} className="flex-1 min-h-0 flex flex-col overflow-hidden animate-[fadeIn_200ms_ease-out]">
          {focus === 'live' ? livePanel : sheetPanel}
        </div>
      ) : wide ? (
        <div ref={splitRef} className="flex-1 min-h-0 flex">
          <div className="min-h-0 flex flex-col overflow-hidden" style={{ width: `${split * 100}%` }}>{livePanel}</div>
          <div
            onPointerDown={startDrag}
            title="Arraste para ajustar"
            className="w-1.5 flex-shrink-0 cursor-col-resize bg-black hover:bg-logic-accent/60 active:bg-logic-accent transition-colors"
          />
          <div className="flex-1 min-w-0 min-h-0 flex flex-col">{sheetPanel}</div>
        </div>
      ) : (
        <>
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">{mobileTab === 'live' ? livePanel : sheetPanel}</div>
          {/* barra de baixo em grafite, acima da barrinha do iPhone (a página vai até a borda da tela) */}
          <div
            className="console-rail vs-legend-bar relative flex items-center justify-around gap-2 px-2 pt-1.5 border-t border-black"
            style={{ paddingBottom: 'max(0.375rem, env(safe-area-inset-bottom))' }}
          >
            {showHint && mobileTab === 'live' && (
              <div className="absolute bottom-full right-3 mb-2 max-w-[240px] flex items-start gap-2 pl-3 pr-1.5 py-2 rounded-lg bg-logic-accent text-white shadow-2xl animate-[fadeIn_200ms_ease-out]">
                <p className="text-xs leading-snug">
                  <span className="font-semibold block">Seu caderno está aqui</span>
                  Cifras, partituras, pincel, marca-texto e borracha.
                </p>
                <button onClick={dismissHint} className="p-1 rounded hover:bg-white/15 transition-colors" aria-label="Fechar aviso"><X size={14} /></button>
                <span className="absolute -bottom-1 right-[22%] w-2.5 h-2.5 rotate-45 bg-logic-accent" />
              </div>
            )}
            {([['live', 'Ao vivo', Radio], ['sheet', 'Partitura', PenLine]] as const).map(([id, label, Icon]) => (
              <button
                key={id}
                onClick={() => openTab(id)}
                className={`console-key relative flex-1 flex flex-col items-center gap-0.5 px-6 py-1 ${mobileTab === id ? 'is-lit-blue' : ''}`}
              >
                <Icon size={20} />
                <span className="text-[11px]">{label}</span>
                {id === 'sheet' && showHint && mobileTab !== 'sheet' && (
                  <span className="absolute top-0.5 right-5 w-2 h-2 rounded-full bg-logic-accent animate-pulse" />
                )}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
