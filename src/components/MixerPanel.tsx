import { useStore, routableTrackIds } from '@/store';
import { volumeToDb } from '@/lib/audioEngine';
import { audioEngine } from '@/lib/audioEngine';
import { ChevronDown, ChevronUp, Power, Volume2, Wand2 } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { belowTarget, levelTarget, parseTargetLufs, songLevelGain, TARGET_LUFS_MAX, TARGET_LUFS_MIN } from '@/lib/songLevel';
import { levelProgress, onLevelProgress } from '@/lib/songLevelWatcher';
import { LedMeter } from '@/components/MeterMask';
import OutputMenu, { MasterOutputMenu, useMasterSilenced } from '@/components/OutputMenu';
import TrackContextMenu from '@/components/TrackContextMenu';
import type { Track } from '@/types';
import TimecodeMixerChannel from '@/components/TimecodeMixerChannel';
import MasterVuPanel from '@/components/VuMeter';
import BrandPlate from '@/components/BrandPlate';
import { meterLevel, subscribeMeters } from '@/lib/meterBus';
import { usePanelScope, whileVisible } from '@/lib/panelScope';
import { gainToFader } from '@/lib/faderScale';
import { useSkin } from '@/lib/useSkin';
import { beginHistoryGesture, endHistoryGesture, historyGestureStep } from '@/lib/historyGesture';
import { trackOrderOnScreen, trackPickMode } from '@/lib/trackSelection';
import { isDragClick, swallowDragClick } from '@/lib/dragClick';
import { GfCap, GfFaderMeter, GfKey, GfKnob, GfScreen, GfTag } from '@/components/GrafitePieces';
import { EsCap, EsDbBoxes, EsKey, EsKnob, EsMeter, EsMeterScale, EsName, esTrackColor } from '@/components/EstudioPieces';
import { OfCap, OfKey, OfKnob, OfMeter, OfName, OfPeak, ofTrackColor } from '@/components/OficinaPieces';
import { VS_CAP_H, VS_CAP_W, VsCap, VsKnobFace } from '@/components/AnalogPieces';

// Volume igual entre os VS: a banda de todas as músicas fica no mesmo volume percebido (LUFS), em
// todos os canais do multipista. Click, guia e Maestro não mudam. Ligado, mostra o valor editável:
// digitar outro e apertar Enter aplica na hora.
function LevelMatchButton({ row = false }: { row?: boolean }) {
  const on = useStore((s) => !!s.levelMatch);
  const setLevelMatch = useStore((s) => s.setLevelMatch);
  const setLevelMatchLufs = useStore((s) => s.setLevelMatchLufs);
  const target = useStore((s) => levelTarget(s));
  const current = useStore((s) => s.transport.currentSongId ?? s.selectedSongId);
  const gainDb = useStore((s) => (current ? 20 * Math.log10(songLevelGain(s, current)) : 0));
  const progress = useSyncExternalStore(onLevelProgress, levelProgress);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) { inputRef.current?.focus(); inputRef.current?.select(); }
  }, [editing]);

  const commit = () => {
    const lufs = parseTargetLufs(draft);
    if (lufs !== null) setLevelMatchLufs(lufs);
    setEditing(false);
  };

  const targetText = `${target} LUFS`;
  const low = useStore((s) => (current ? belowTarget(s, current) : false));
  const title = !on
    ? 'Volume igual entre os VS: deixa a banda de todas as músicas no mesmo volume, em todos os canais do multipista. Click, guia e Maestro não mudam.'
    : `Volume igual ligado: a banda de cada música fica em ${targetText}, em todas as saídas. Click, guia e Maestro não mudam.`
      + (progress ? ` Medindo as músicas: ${progress.done} de ${progress.total}.` : '')
      + (current ? ` Esta música: ${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(1)} dB.` : '')
      + (low ? ' Ela fica um pouco abaixo das outras para não estourar.' : '')
      + ` Clique no número para escolher o volume (de ${TARGET_LUFS_MIN} a ${TARGET_LUFS_MAX} LUFS). Clique em IGUALAR para desligar.`;

  if (on && editing) {
    return (
      <input
        ref={inputRef}
        type="text"
        inputMode="decimal"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); commit(); }
          else if (e.key === 'Escape') { e.preventDefault(); setEditing(false); }
        }}
        onClick={(e) => e.stopPropagation()}
        className={`console-readout ${row ? 'w-[44px]' : 'w-[52px]'} text-logic-lcd-green outline-none ring-1 ring-logic-lcd-green/70`}
        title={`Volume da banda em LUFS (${TARGET_LUFS_MIN} a ${TARGET_LUFS_MAX}; "14" vale como -14). Enter aplica, Esc cancela.`}
        aria-label="Volume da banda em LUFS"
      />
    );
  }

  // Master da Analógica: a linha tem a altura das teclas M/S (18 px), e um embaixo do outro subia
  // por cima do ANTI-CLIP (dono, 04/12). Ligado, fica lado a lado: tecla só com o LED (desliga) e o
  // mostrador com o volume desejado, sempre clicável para escolher outro. Medindo as músicas, o LED
  // pisca e um fio no pé do mostrador enche com o andamento (antes o número sumia durante a medição).
  if (on && row) {
    return (
      <div className="flex items-center justify-center gap-1">
        <button
          className="console-key flex items-center justify-center w-[18px] h-[16px]"
          onClick={() => setLevelMatch(false)}
          title={title}
          aria-pressed
          aria-label="IGUALAR ligado"
        >
          <span className={`console-led is-on-green ${progress ? 'animate-pulse' : ''}`} />
        </button>
        <button
          className="console-readout console-glow relative overflow-hidden text-logic-lcd-green whitespace-nowrap hover:brightness-125 transition"
          onClick={() => { setDraft(String(target)); setEditing(true); }}
          title={`Volume da banda em todas as músicas: ${targetText}. Clique para digitar outro (${TARGET_LUFS_MIN} a ${TARGET_LUFS_MAX} LUFS).`
            + (progress ? ` Medindo as músicas: ${progress.done} de ${progress.total}.` : '')}
          aria-label={`Volume da banda: ${targetText}`}
        >
          {target}<span className="ml-[2px] text-[7px] opacity-70">LUFS</span>
          {progress && (
            <span
              className="vs-level-progress absolute left-0 bottom-0 h-[2px] bg-logic-lcd-green/80 pointer-events-none"
              style={{ width: `${Math.round((100 * progress.done) / Math.max(1, progress.total))}%` }}
            />
          )}
        </button>
      </div>
    );
  }

  // Ligado: "IGUALAR" vira o botão de desligar e embaixo aparece o volume desejado (clicável).
  // Um embaixo do outro: lado a lado não cabem nos 72 px do canal Master.
  return (
    <div className="flex flex-col items-center justify-center gap-0.5">
      <button
        className={`console-key vs-wide-key flex items-center justify-center gap-[3px] w-[52px] h-[16px] px-1 text-[7.5px] leading-none whitespace-nowrap tabular-nums ${on ? 'text-logic-text' : ''}`}
        onClick={() => setLevelMatch(!on)}
        title={title}
        aria-pressed={on}
      >
        <span className={`console-led ${on ? 'is-on-green' : ''}`} />
        {on && progress ? `${progress.done}/${progress.total}` : 'IGUALAR'}
      </button>
      {on && (
        <button
          className="console-readout console-glow text-logic-lcd-green hover:brightness-125 transition"
          onClick={() => { setDraft(String(target)); setEditing(true); }}
          title={`Volume da banda em todas as músicas: ${targetText}. Clique para digitar outro (${TARGET_LUFS_MIN} a ${TARGET_LUFS_MAX} LUFS).`}
        >
          {targetText}
        </button>
      )}
    </div>
  );
}

// Nível real do sinal em dBFS, em tempo real, com retenção do pico por 1,5 s (como nas mesas):
// verde até -6, amarelo até 0, vermelho em 0 dBFS ou acima.
const READOUT_HOLD_MS = 1500;
const READOUT_BASE = 'console-readout console-glow';

/** Um passo da retenção de pico: o pico novo entra na hora; o antigo fica até vencer 1,5 s. */
function readoutHold(hold: { db: number; at: number }, level: number, now: number): { db: number; at: number } {
  const db = level > 1e-5 ? 20 * Math.log10(level) : -Infinity;
  return db >= hold.db || now - hold.at > READOUT_HOLD_MS ? { db, at: now } : hold;
}

/** Texto e classe do mostrador. Abaixo de -60 dBFS é silêncio: apaga (o espaço fica, sem pular o layout). */
function readoutView(shown: number): { text: string; className: string } {
  if (!(shown > -60)) return { text: '\u00a0', className: `${READOUT_BASE} ` };
  const tone = shown >= 0 ? 'text-logic-lcd-red' : shown >= -6 ? 'text-logic-lcd-amber' : 'text-logic-lcd-green';
  return { text: `${shown > 0 ? '+' : ''}${shown.toFixed(1)}`, className: `${READOUT_BASE} ${tone}` };
}

// O nível chega ~30 vezes por segundo com o programa tocando. Antes cada chegada redesenhava o
// mostrador pelo React (um por canal e o master); agora ele ouve o meterBus e escreve o texto
// direto no elemento, só quando o número ou a cor mudam.
function LevelReadout({ id, title }: { id: string; title: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  // mixer escondido embaixo dos pads (Modo Show): o mostrador para de ouvir e volta lendo o de agora
  const scope = usePanelScope();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let hold = { db: -Infinity, at: 0 };
    let shownText = el.textContent ?? '';
    let shownClass = el.className;
    let expire = 0;
    let expireFor = -1;
    const apply = () => {
      const now = performance.now();
      hold = readoutHold(hold, meterLevel(id), now);
      const view = readoutView(hold.db);
      if (view.text !== shownText) { shownText = view.text; el.textContent = view.text; }
      if (view.className !== shownClass) { shownClass = view.className; el.className = view.className; }
      // Pico segurado: sem nova publicação (o play parou) ele vence sozinho e o mostrador apaga.
      // Só reagenda quando o pico segurado muda (não 30 vezes por segundo).
      if (hold.at !== expireFor) {
        expireFor = hold.at;
        window.clearTimeout(expire);
        if (hold.db > -60) expire = window.setTimeout(apply, READOUT_HOLD_MS - (now - hold.at) + 20);
      }
    };
    return whileVisible(scope, () => {
      apply();
      const off = subscribeMeters(apply);
      return () => { off(); window.clearTimeout(expire); expireFor = -1; };
    });
  }, [id, scope]);
  // o texto é do efeito (escrito antes de pintar); o React não guarda um nó de texto aqui
  return <span ref={ref} className={`${READOUT_BASE} `} title={title} />;
}

// Marcas impressas ao lado do fader, na mesma curva do motor de áudio (0 dB = 0,8 no fader)
const FADER_MARKS: { db: number; label: string }[] = [
  { db: 12, label: '+12' }, { db: 6, label: '+6' }, { db: 0, label: '0' },
  { db: -6, label: '−6' }, { db: -12, label: '−12' }, { db: -Infinity, label: '−∞' },
];
const SCALE_W = 14;

// Grafite: escala fina à esquerda do fader, como nas mesas digitais
const GF_SCALE_W = 15;
export const GF_CAP_H = 34;
export const GF_FADER_H = 128;
// Estúdio: capa cinza mais baixa e escala fina à esquerda
export const ES_CAP_H = 32;
export const ES_FADER_H = 128;
export const ES_SCALE_W = 9;
// Oficina: capa clara de 28 px, sem escala ao lado (as marcas ficam dentro do medidor)
export const OF_CAP_H = 30;
export const OF_FADER_H = 150;
export const ES_FADER_W = 16;

/** Valor do fader em dB, como aparece nos visores. */
export function faderDbText(volume: number): string {
  const db = volumeToDb(volume);
  return db === -Infinity ? '-∞' : `${db > 0.05 ? '+' : ''}${db.toFixed(1)}`;
}

type CapTone = 'cue' | 'band' | 'master';

// Fader de mesa: escala impressa à esquerda, fenda no painel e a capa com frisos.
// Curso exato em pixels: onde o mouse arrasta é onde a capa fica.
export function Fader({
  value,
  onChange,
  onDoubleClick,
  applied,
  width = 24,
  height = 120,
  tone = 'band',
}: {
  value: number;
  onChange: (v: number) => void;
  onDoubleClick?: () => void;
  /**
   * Valor que ficou de verdade depois do onChange. Com vários canais marcados no mixer o grupo para
   * inteiro quando um encosta no topo ou no fundo: o arrasto segue dali, sem andar no vazio.
   */
  applied?: () => number | undefined;
  width?: number;
  height?: number;
  tone?: CapTone;
}) {
  const skin = useSkin();
  const grafite = skin === 'grafite';
  const estudio = skin === 'estudio';
  const oficina = skin === 'oficina';
  const capHeight = grafite ? GF_CAP_H : estudio ? ES_CAP_H : oficina ? OF_CAP_H : VS_CAP_H;
  const travel = height - capHeight;
  const pct = Math.max(0, Math.min(1, value / 1.5));
  const bottomPx = pct * travel;
  const markY = (db: number) => (gainToFader(db === -Infinity ? 0 : Math.pow(10, db / 20)) / 1.5) * travel + capHeight / 2;

  // Fader relativo, como nas mesas: clicar não pula o volume — ele só anda o quanto o mouse
  // arrasta (encostar sem querer no palco não muda nada). Shift: ajuste fino (10× mais lento).
  const handleDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const startValue = value;
    let lastY = startY;
    let acc = startValue;
    let moved = false;
    beginHistoryGesture();

    const move = (ev: PointerEvent) => {
      const dy = lastY - ev.clientY;
      if (dy) moved = true;
      lastY = ev.clientY;
      acc += (dy / travel) * 1.5 * (ev.shiftKey ? 0.1 : 1);
      acc = Math.max(0, Math.min(1.5, acc));
      const wanted = Math.round(acc * 1000) / 1000;
      onChange(wanted);
      // o grupo parou antes (um canal encostou no limite): a capa fica junto com ele
      const got = applied?.();
      if (got !== undefined && Math.abs(got - wanted) > 0.002) acc = got;
      historyGestureStep();
    };
    const up = (ev: PointerEvent) => {
      endHistoryGesture();
      // solto fora da capa: o click que sobra não pode trocar nem apagar a seleção do mixer
      if (moved) swallowDragClick(ev);
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      try { target.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  const db = volumeToDb(value);
  const dbLabel = db === -Infinity ? '-∞' : `${db > 0.05 ? '+' : ''}${db.toFixed(1)}`;

  if (oficina) {
    // Oficina: só a fenda escura e a capa clara de frisos (as marcas de dB ficam no medidor)
    return (
      <div
        className="of-fader relative cursor-ns-resize select-none"
        style={{ width: `${width}px`, height: `${height}px`, touchAction: 'none' }}
        onPointerDown={handleDown}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => { e.stopPropagation(); onDoubleClick?.(); }}
        title={`Fader: ${dbLabel} dB. Arraste para ajustar (Shift: ajuste fino). Duplo clique: 0 dB.`}
      >
        <div className="of-slot absolute left-1/2 -translate-x-1/2 pointer-events-none" style={{ top: `${capHeight / 2 - 6}px`, bottom: `${capHeight / 2 - 6}px` }} />
        <OfCap tone={tone} className="absolute left-0 pointer-events-none" style={{ width: '100%', height: `${capHeight}px`, bottom: `${bottomPx}px` }} />
      </div>
    );
  }

  if (estudio) {
    // Estúdio: régua de risquinhos à esquerda (o 0 dB num traço branco maior), trilho fino e a
    // capa cinza translúcida por cima
    const ticks = Math.max(2, Math.floor(travel / 5));
    return (
      <div
        className="es-fader relative flex cursor-ns-resize select-none"
        style={{ width: `${width + ES_SCALE_W}px`, height: `${height}px`, touchAction: 'none' }}
        onPointerDown={handleDown}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => { e.stopPropagation(); onDoubleClick?.(); }}
        title={`Fader: ${dbLabel} dB. Arraste para ajustar (Shift: ajuste fino). Duplo clique: 0 dB.`}
      >
        <div className="relative h-full pointer-events-none" style={{ width: `${ES_SCALE_W}px` }}>
          {Array.from({ length: ticks + 1 }, (_, i) => (
            <i key={i} className="es-ruler-tick" style={{ bottom: `${capHeight / 2 + (i * travel) / ticks}px` }} />
          ))}
          <i className="es-ruler-unity" style={{ bottom: `${markY(0)}px` }} />
        </div>
        <div className="relative h-full pointer-events-none" style={{ width: `${width}px` }}>
          {Array.from({ length: ticks + 1 }, (_, i) => (
            <i key={i} className="es-ruler-tick is-left" style={{ bottom: `${capHeight / 2 + (i * travel) / ticks}px` }} />
          ))}
          <div className="es-slot absolute left-1/2 -translate-x-1/2" style={{ top: `${capHeight / 2 - 2}px`, bottom: `${capHeight / 2 - 2}px` }} />
          <EsCap tone={tone} className="absolute left-0" style={{ width: '100%', height: `${capHeight}px`, bottom: `${bottomPx}px` }} />
        </div>
      </div>
    );
  }

  if (grafite) {
    // Grafite: escala fina à esquerda, fenda escura e a capa preta fosca com a linha acesa
    return (
      <div
        className="gf-fader relative flex cursor-ns-resize select-none"
        style={{ width: `${width + GF_SCALE_W}px`, height: `${height}px`, touchAction: 'none' }}
        onPointerDown={handleDown}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => { e.stopPropagation(); onDoubleClick?.(); }}
        title={`Fader: ${dbLabel} dB. Arraste para ajustar (Shift: ajuste fino). Duplo clique: 0 dB.`}
      >
        <div className="relative h-full pointer-events-none" style={{ width: `${GF_SCALE_W}px` }}>
          {FADER_MARKS.map((m) => (
            <span key={m.label} className={`gf-scale ${m.db === 0 ? 'is-unity' : ''}`} style={{ bottom: `${markY(m.db)}px` }}>
              {m.label}<i className="gf-scale-tick" />
            </span>
          ))}
        </div>
        <div className="relative h-full pointer-events-none" style={{ width: `${width}px` }}>
          <div className="gf-slot absolute left-1/2 -translate-x-1/2" style={{ top: `${capHeight / 2 - 3}px`, bottom: `${capHeight / 2 - 3}px` }} />
          <GfCap tone={tone} className="absolute left-0" style={{ width: '100%', height: `${capHeight}px`, bottom: `${bottomPx}px` }} />
        </div>
      </div>
    );
  }

  return (
    <div
      className="console-faderbed relative flex cursor-ns-resize select-none"
      style={{ width: `${SCALE_W + width}px`, height: `${height}px`, touchAction: 'none' }}
      onPointerDown={handleDown}
        onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => { e.stopPropagation(); onDoubleClick?.(); }}
      title={`Fader: ${dbLabel} dB. Arraste para ajustar (Shift: ajuste fino). Duplo clique: 0 dB.`}
    >
      {/* Escala em dB impressa no painel */}
      <div className="relative h-full pointer-events-none" style={{ width: `${SCALE_W}px` }}>
        {FADER_MARKS.map((m) => (
          <span key={m.label} className={`console-scale ${m.db === 0 ? 'is-unity' : ''}`} style={{ bottom: `${markY(m.db)}px` }}>
            {m.label}
          </span>
        ))}
      </div>
      <div className="relative h-full pointer-events-none" style={{ width: `${width}px` }}>
        {FADER_MARKS.map((m) => (
          <div key={m.label} className={`console-tick ${m.db === 0 ? 'is-unity' : ''}`} style={{ bottom: `${markY(m.db)}px` }} />
        ))}
        {/* Fenda do fader */}
        <div
          className="console-slot absolute left-1/2 -translate-x-1/2"
          style={{ top: `${capHeight / 2 - 2}px`, bottom: `${capHeight / 2 - 2}px` }}
        />
        {/* rastro de luz do volume na fenda (só a skin padrão desenha) */}
        <div className="console-faderfill absolute left-1/2 -translate-x-1/2" style={{ bottom: `${capHeight / 2}px`, height: `${bottomPx}px` }} />
        {/* Capa do fader: em pé e cromada */}
        <VsCap
          tone={tone}
          className="absolute left-1/2 -translate-x-1/2 drop-shadow-[0_3px_3px_rgba(0,0,0,0.8)]"
          style={{ width: `${VS_CAP_W}px`, height: `${capHeight}px`, bottom: `${bottomPx}px` }}
        />
      </div>
    </div>
  );
}

// Arrastar o knob de pan para os lados; duplo clique volta ao centro. Com várias faixas
// selecionadas, todas andam juntas, e o arrasto inteiro é um passo só no Desfazer.
function panKnobProps(trackId: string, pan: number, setPan: (id: string, v: number, absolute?: boolean) => void) {
  return {
    onDoubleClick: (e: React.MouseEvent) => { e.stopPropagation(); setPan(trackId, 0, true); },
    // o clique que sobra do arrasto não pode trocar a seleção (desfazia o grupo selecionado)
    onClick: (e: React.MouseEvent) => e.stopPropagation(),
    onMouseDown: (e: React.MouseEvent) => {
      e.stopPropagation();
      const startX = e.clientX;
      let moved = false;
      beginHistoryGesture();
      const onMove = (ev: MouseEvent) => {
        // botão já solto e o aviso se perdeu: acaba aqui
        if (!(ev.buttons & 1)) { onUp(); return; }
        if (ev.clientX !== startX) moved = true;
        const delta = (ev.clientX - startX) / 50;
        setPan(trackId, Math.max(-1, Math.min(1, pan + delta)));
        historyGestureStep();
      };
      const onUp = (ev?: MouseEvent) => {
        endHistoryGesture();
        // Ir de C a R100 pede 50 px e o knob tem uns 28: o mouse quase sempre sai dele. Solto fora,
        // o navegador manda o click ao canal ou ao fundo do mixer, e ele não pode mexer na seleção.
        if (moved && ev) swallowDragClick(ev);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    title: `Pan: ${pan > 0 ? 'R' : pan < 0 ? 'L' : 'C'} ${Math.abs(Math.round(pan * 100))} (duplo clique = centro)`,
  };
}

/** Estúdio: os nomes das linhas do mixer na lateral (Pan, dB, Mute / Solo, Nome), como nas DAWs. */
function EsRowLabels() {
  return (
    <div className="es-rowlabels flex flex-col items-end w-[62px] min-w-[62px] py-1.5 pr-2 gap-[3px]" aria-hidden="true">
      <span className="h-[20px]">Saída</span>
      <span className="h-[28px]">Pan</span>
      <span className="h-[16px]">dB</span>
      <span className="mt-auto" style={{ height: ES_FADER_H }} />
      <span className="h-[18px]">Mute / Solo</span>
      <span className="h-[28px] -mb-1.5">Nome</span>
    </div>
  );
}

// memo: o canal já lê a própria faixa; mexer no fader de um canal não redesenha os outros.
const MixerChannel = memo(function MixerChannel({ trackId, index, onMenu: openMenu }: {
  trackId: string;
  index: number;
  /** Botão direito no canal: o mesmo menu da faixa na timeline (cor, nome...). */
  onMenu: (track: Track, x: number, y: number) => void;
}) {
  const track = useStore((s) => s.tracks.find((t) => t.id === trackId));
  const setVolumeLinked = useStore((s) => s.setVolumeLinked);
  const setVolumeOne = useStore((s) => s.setVolume);
  const setPanLinked = useStore((s) => s.setPanLinked);
  const toggleMuteLinked = useStore((s) => s.toggleMuteLinked);
  const toggleSoloLinked = useStore((s) => s.toggleSoloLinked);
  const toggleAntiClipLinked = useStore((s) => s.toggleAntiClipLinked);
  const clearClipIndicator = useStore((s) => s.clearClipIndicator);
  // seleção do mixer, separada da timeline: marcar canais aqui não mexe nas faixas marcadas lá
  const isPicked = useStore((s) => s.mixerSelectedIds.includes(trackId));
  const pickMixerChannel = useStore((s) => s.pickMixerChannel);
  // clique escolhe este canal; ⌘ soma ou tira; Shift vai do último clicado até este
  const onPick = (e: React.MouseEvent) => {
    // a lista de saída abre num portal, mas o clique nela sobe pela árvore do React até aqui
    if (!e.currentTarget.contains(e.target as Node)) return;
    // o click que sobrou de arrastar o pan ou o fader não troca a seleção
    if (isDragClick(e)) return;
    pickMixerChannel(trackId, trackPickMode(e), trackOrderOnScreen('data-mixer-track'));
  };
  // As ações do canal valem para todos os canais marcados no mixer, cada uma num passo só do
  // Desfazer. O fader anda junto mantendo a diferença entre eles; o duplo clique leva só este a 0 dB.
  const setVolume = (id: string, v: number) => setVolumeLinked(id, v, false, 'mixer');
  const volumeNow = () => useStore.getState().tracks.find((t) => t.id === trackId)?.volume;
  const resetVolume = () => setVolumeOne(trackId, 0.8);
  const setPan = (id: string, v: number, absolute?: boolean) => setPanLinked(id, v, absolute, 'mixer');
  const toggleMute = (id: string) => toggleMuteLinked(id, 'mixer');
  const toggleSolo = (id: string) => toggleSoloLinked(id, 'mixer');
  const toggleAntiClip = (id: string) => toggleAntiClipLinked(id, 'mixer');
  const onMenu = (e: React.MouseEvent) => {
    if (!track) return;
    e.preventDefault();
    e.stopPropagation();
    openMenu(track, e.clientX, e.clientY);
  };
  const skin = useSkin();
  const grafite = skin === 'grafite';

  if (!track) return null;

  const isSelected = isPicked;
  const isClipping = track.clipIndicator;

  if (skin === 'oficina') {
    // Oficina (editor clássico): em cima, a parte tingida na cor do canal com a saída em pílula e o
    // knob branco; embaixo, escura, o volume, o fader cromado, o medidor e os botões M / S / AC; no
    // pé, o nome na cor do canal e o número numa faixa colorida.
    const color = ofTrackColor(track.color, index);
    return (
      <div
        className={`console-strip of-strip flex flex-col items-center w-[72px] min-w-[72px] cursor-pointer relative ${isSelected ? 'is-selected' : ''}`}
        style={{ '--ch': color } as React.CSSProperties}
        data-mixer-track={track.id}
        data-selectable="mixer"
        onClick={onPick}
        onContextMenu={onMenu}
      >
        <div className="of-top w-full flex flex-col items-center gap-[4px] px-[4px] pt-[5px] pb-[6px]">
          <OutputMenu track={track} />
          <div className="w-[26px] h-[26px] relative cursor-ew-resize select-none" {...panKnobProps(track.id, track.pan, setPan)}>
            <OfKnob value={track.pan} className="absolute inset-0 w-full h-full pointer-events-none" />
          </div>
        </div>
        <div className="w-full flex items-center px-[6px] pt-[3px] h-[15px]" title={`Fader: ${faderDbText(track.volume)} dB`}>
          <OfPeak meterId={track.id} title="Pico do sinal agora (dBFS, últimos 1,5 s)" />
        </div>
        <div className="flex items-start gap-[3px] mt-auto mb-[4px]">
          <Fader
            value={track.volume}
            onChange={(v) => setVolume(track.id, v)}
            onDoubleClick={resetVolume}
            applied={volumeNow}
            width={16}
            height={OF_FADER_H}
            tone={track.isSubgroup && track.id !== 'track-guia' ? 'band' : 'cue'}
          />
          <div style={{ marginTop: 4 }}>
            <OfMeter
              id={track.id}
              height={OF_FADER_H - 8}
              off={track.mute}
              clipping={isClipping}
              onClick={(e) => { e.stopPropagation(); if (isClipping) clearClipIndicator(track.id); }}
            />
          </div>
          <div className="flex flex-col gap-[4px]" style={{ marginTop: 4 }}>
            <OfKey
              label="M"
              kind="m"
              lit={track.mute}
              onClick={(e) => { e.stopPropagation(); toggleMute(track.id); }}
              title={track.mute ? 'Canal mudo: clique para voltar' : 'Silenciar o canal'}
            />
            <OfKey
              label="S"
              kind="s"
              lit={track.solo}
              onClick={(e) => { e.stopPropagation(); toggleSolo(track.id); }}
              title={track.solo ? 'Solo ligado: clique para desligar' : 'Ouvir só este canal (solo)'}
            />
            <OfKey
              label="AC"
              kind="fx"
              lit={track.antiClip || isClipping}
              alert={!track.antiClip && isClipping}
              pulse={!track.antiClip && isClipping}
              onClick={(e) => { e.stopPropagation(); toggleAntiClip(track.id); }}
              title={track.antiClip
                ? 'Anti-Clip ligado: a saída deste canal não passa de -0,1 dBFS (limitador de pico). Clique para desligar.'
                : 'Anti-Clip desligado: clique para limitar a saída deste canal em -0,1 dBFS, sem mudar o volume do resto.'}
            />
          </div>
        </div>
        <OfName name={track.name} number={index + 1} color={color} selected={isSelected} title={track.name} />
      </div>
    );
  }

  if (skin === 'estudio') {
    // Estúdio (DAW do Mac): pan, caixinhas de dB, fader com o medidor, M / S / AC e o nome
    // embaixo na cor da faixa.
    const color = esTrackColor(track.color, index);
    return (
      <div
        className={`console-strip es-strip flex flex-col items-center w-[72px] min-w-[72px] py-1.5 px-[4px] gap-[3px] cursor-pointer relative ${isSelected ? 'is-selected' : ''}`}
        data-mixer-track={track.id}
        data-selectable="mixer"
        onClick={onPick}
        onContextMenu={onMenu}
      >
        <OutputMenu track={track} />
        <div className="w-[28px] h-[28px] relative cursor-ew-resize select-none" {...panKnobProps(track.id, track.pan, setPan)}>
          <EsKnob value={track.pan} className="absolute inset-0 w-full h-full pointer-events-none" />
        </div>
        <EsDbBoxes volume={track.volume} meterId={track.id} title="Volume do fader e pico do sinal agora (dBFS, últimos 1,5 s)" />
        <div className="flex items-start gap-[2px] mt-auto">
          <Fader
            value={track.volume}
            onChange={(v) => setVolume(track.id, v)}
            onDoubleClick={resetVolume}
            applied={volumeNow}
            width={ES_FADER_W}
            height={ES_FADER_H}
            tone={track.isSubgroup && track.id !== 'track-guia' ? 'band' : 'cue'}
          />
          <div className="flex gap-[1px]" style={{ marginTop: ES_CAP_H / 2 }}>
            <EsMeterScale height={ES_FADER_H - ES_CAP_H} />
            <EsMeter
              id={track.id}
              height={ES_FADER_H - ES_CAP_H}
              off={track.mute}
              clipping={isClipping}
              onClick={(e) => { e.stopPropagation(); if (isClipping) clearClipIndicator(track.id); }}
            />
          </div>
        </div>
        <div className="flex gap-[2px] w-full">
          <EsKey
            label="M"
            tone="mute"
            lit={track.mute}
            className="flex-1"
            onClick={(e) => { e.stopPropagation(); toggleMute(track.id); }}
            title={track.mute ? 'Canal mudo: clique para voltar' : 'Silenciar o canal'}
          />
          <EsKey
            label="S"
            tone="solo"
            lit={track.solo}
            className="flex-1"
            onClick={(e) => { e.stopPropagation(); toggleSolo(track.id); }}
            title={track.solo ? 'Solo ligado: clique para desligar' : 'Ouvir só este canal (solo)'}
          />
          <EsKey
            label="AC"
            tone={!track.antiClip && isClipping ? 'alert' : 'on'}
            lit={track.antiClip || isClipping}
            pulse={!track.antiClip && isClipping}
            className="flex-1"
            onClick={(e) => { e.stopPropagation(); toggleAntiClip(track.id); }}
            title={track.antiClip
              ? 'Anti-Clip ligado: a saída deste canal não passa de -0,1 dBFS (limitador de pico). Clique para desligar.'
              : 'Anti-Clip desligado: clique para limitar a saída deste canal em -0,1 dBFS, sem mudar o volume do resto.'}
          />
        </div>
        <EsName name={track.name} color={color} title={track.name} />
      </div>
    );
  }

  if (grafite) {
    // Grafite (mesa digital): tela do canal, encoder com anel de LED, teclas SOLO / MUTE / CLIP que
    // acendem por dentro e, embaixo, o fader com o medidor fino ao lado.
    return (
      <div
        className={`console-strip gf-strip flex flex-col items-center w-[72px] min-w-[72px] py-1.5 px-[3px] gap-[3px] cursor-pointer relative ${isSelected ? 'is-selected' : ''}`}
        style={{ '--ch': track.color } as React.CSSProperties}
        data-mixer-track={track.id}
        data-selectable="mixer"
        onClick={onPick}
        onContextMenu={onMenu}
      >
        <OutputMenu track={track} />
        <GfScreen
          number={index + 1}
          name={track.name}
          value={faderDbText(track.volume)}
          color={track.color}
          pan={track.pan}
          tags={<><GfTag on={track.solo} tone="solo">S</GfTag><GfTag on={track.mute} tone="mute">M</GfTag></>}
        />
        <div className="w-[30px] h-[30px] relative cursor-ew-resize select-none" {...panKnobProps(track.id, track.pan, setPan)}>
          <GfKnob value={track.pan} color={track.color} className="absolute inset-0 w-full h-full pointer-events-none" />
        </div>
        <div className="flex gap-[2px] w-full">
          <GfKey
            label="SOLO"
            tone="solo"
            lit={track.solo}
            className="flex-1"
            onClick={(e) => { e.stopPropagation(); toggleSolo(track.id); }}
            title={track.solo ? 'Solo ligado: clique para desligar' : 'Ouvir só este canal (solo)'}
          />
          <GfKey
            label="MUTE"
            tone="mute"
            lit={track.mute}
            className="flex-1"
            onClick={(e) => { e.stopPropagation(); toggleMute(track.id); }}
            title={track.mute ? 'Canal mudo: clique para voltar' : 'Silenciar o canal'}
          />
          <GfKey
            label="CLIP"
            tone={!track.antiClip && isClipping ? 'mute' : 'clip'}
            lit={track.antiClip || isClipping}
            pulse={!track.antiClip && isClipping}
            className="w-[17px]"
            onClick={(e) => { e.stopPropagation(); toggleAntiClip(track.id); }}
            title={track.antiClip
              ? 'Anti-Clip ligado: a saída deste canal não passa de -0,1 dBFS (limitador de pico). Clique para desligar.'
              : 'Anti-Clip desligado: clique para limitar a saída deste canal em -0,1 dBFS, sem mudar o volume do resto.'}
          />
        </div>
        <div className="flex items-start gap-[3px] mt-auto">
          <Fader
            value={track.volume}
            onChange={(v) => setVolume(track.id, v)}
            onDoubleClick={resetVolume}
            applied={volumeNow}
            width={24}
            height={GF_FADER_H}
            tone={track.isSubgroup && track.id !== 'track-guia' ? 'band' : 'cue'}
          />
          <div style={{ marginTop: GF_CAP_H / 2 }}>
            <GfFaderMeter
              id={track.id}
              height={GF_FADER_H - GF_CAP_H}
              off={track.mute}
              clipping={isClipping}
              onClick={(e) => { e.stopPropagation(); if (isClipping) clearClipIndicator(track.id); }}
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`console-strip flex flex-col items-center w-[72px] min-w-[72px] border-r border-logic-border-dark py-1.5 px-1 gap-[3px] cursor-pointer transition-colors duration-75 relative
        ${isSelected ? 'is-selected' : ''}`}
      data-mixer-track={track.id}
      data-selectable="mixer"
      onClick={onPick}
      onContextMenu={onMenu}
    >
      <OutputMenu track={track} />

      {/* Knob de pan */}
      <div className="w-7 h-7 relative cursor-ew-resize select-none" {...panKnobProps(track.id, track.pan, setPan)}>
        <PanKnob pan={track.pan} />
      </div>

      {/* Nome do canal na fita crepe, inteiro em até 2 linhas */}
      <div className="console-tape console-lcdname w-full h-[22px] flex items-center justify-center px-1" title={track.name}>
        <span className="line-clamp-2 break-words text-center">{track.name}</span>
      </div>

      {/* Fader (com a escala) e medidor */}
      <div className="flex gap-[3px] items-end">
        <Fader
          value={track.volume}
          onChange={(v) => setVolume(track.id, v)}
          onDoubleClick={resetVolume}
          applied={volumeNow}
          width={24}
          height={120}
          tone={track.isSubgroup && track.id !== 'track-guia' ? 'band' : 'cue'}
        />
        <LedMeter
          stereo
          id={track.id}
          off={track.mute}
          clipping={isClipping}
          onClick={(e) => { e.stopPropagation(); if (isClipping) clearClipIndicator(track.id); }}
          title={isClipping ? 'Clique para apagar o indicador de clip' : undefined}
        />
      </div>

      <LevelReadout id={track.id} title="Nível do sinal agora (dBFS, pico das últimas 1,5 s). Em silêncio fica apagado." />

      {/* Anti-clip: liga/desliga o limitador de pico do canal em -0,1 dBFS. O LED verde mostra que está ligado. */}
      <button
        className={`console-key vs-wide-key flex items-center justify-center gap-[3px] w-[52px] h-[16px] px-1 text-[7.5px] leading-none whitespace-nowrap ${
          !track.antiClip && isClipping ? 'is-lit-red animate-pulse' : ''
        } ${track.antiClip ? 'text-logic-text' : ''}`}
        onClick={(e) => { e.stopPropagation(); toggleAntiClip(track.id); }}
        aria-pressed={track.antiClip}
        title={track.antiClip
          ? 'Anti-Clip ligado: a saída deste canal não passa de -0,1 dBFS (limitador de pico). Clique para desligar.'
          : 'Anti-Clip desligado: clique para limitar a saída deste canal em -0,1 dBFS, sem mudar o volume do resto.'}
      >
        <span className={`console-led ${track.antiClip ? 'is-on-green' : ''}`} />
        ANTI-CLIP
      </button>

      {/* Teclas M (mudo) e S (solo): acendem quando ligadas */}
      <div className="flex gap-1">
        <button
          className={`console-key w-6 h-[18px] text-[11px] leading-none ${track.mute ? 'is-lit-amber' : ''}`}
          onClick={(e) => { e.stopPropagation(); toggleMute(track.id); }}
          aria-pressed={track.mute}
          title={track.mute ? 'Canal mudo: clique para voltar' : 'Silenciar o canal'}
        >M</button>
        <button
          className={`console-key w-6 h-[18px] text-[11px] leading-none ${track.solo ? 'is-lit-amber' : ''}`}
          onClick={(e) => { e.stopPropagation(); toggleSolo(track.id); }}
          aria-pressed={track.solo}
          title={track.solo ? 'Solo ligado: clique para desligar' : 'Ouvir só este canal (solo)'}
        >S</button>
      </div>
    </div>
  );
});

// Knob de pan da skin padrão: o mesmo knob do volume das faixas, com o anel acendendo do centro.
function PanKnob({ pan }: { pan: number }) {
  return <VsKnobFace value={(Math.max(-1, Math.min(1, pan)) + 1) / 2} bipolar />;
}

/**
 * Tecla liga/desliga do Master, nos 4 visuais: acesa em âmbar ligado, apagada desligado. Desligar
 * guarda a saída escolhida e religar volta para ela (toggleMasterPower).
 */
function MasterPowerKey({ className }: { className: string }) {
  const on = useStore((s) => !s.masterOutputOff);
  const silenced = useMasterSilenced();
  const togglePower = useStore((s) => s.toggleMasterPower);
  const title = on
    ? 'Master ligado. Clique para desligar: só os canais com saída própria continuam tocando.'
    : silenced
      ? 'Master desligado. Clique para religar na mesma saída de antes.'
      : 'Master desligado, mas tocando para o show não ficar mudo (há canal sem saída própria na placa). Clique para religar.';
  return (
    <button
      className={`console-key vs-master-power flex items-center justify-center ${className} ${on ? 'is-lit-amber' : ''}`}
      onClick={(e) => { e.stopPropagation(); togglePower(); }}
      aria-pressed={on}
      aria-label={on ? 'Desligar o Master' : 'Ligar o Master'}
      title={title}
    >
      <Power size={13} strokeWidth={2.4} />
    </button>
  );
}

// Altura dos canais com o mixer no tamanho normal (300 px menos o trilho de cima e a borda).
const BED_H = 271;
const RAIL_H = 28;
/** altura da barra de rolar da mesa: sempre reservada, para a barra aparecer quando os canais não cabem */
const MIXER_SCROLL_H = 12;
/** Última escala do mixer do Modo Show (só existe um), para a próxima abertura já nascer certa. */
let lastFitBox: { scale: number; w: number } | null = null;

/**
 * Ids dos canais de topo (subgrupos e tracks soltas; as filhas tocam pelo canal do pai), guardados
 * pela lista de faixas. O seletor roda a cada mudança da store (10 vezes por segundo tocando):
 * antes refazia a ordem e um `some` por canal (68 x 68 voltas) a cada vez. Agora só refaz quando
 * as faixas mudam, e devolve o mesmo array quando a lista de canais é a mesma.
 */
let channelsMemo: { tracks: Track[]; ids: string[] } | null = null;
export function topChannelIds(tracks: Track[]): string[] {
  if (channelsMemo && channelsMemo.tracks === tracks) return channelsMemo.ids;
  const top = new Set<string>();
  for (const t of tracks) if (!t.parentId) top.add(t.id);
  const ids = routableTrackIds(tracks).filter((id) => top.has(id));
  const prev = channelsMemo?.ids;
  const same = !!prev && prev.length === ids.length && prev.every((id, i) => id === ids[i]);
  channelsMemo = { tracks, ids: same && prev ? prev : ids };
  return channelsMemo.ids;
}

/**
 * Mixer. `fit` (Modo Show): os canais se ajustam à largura da tela, sem rolar e sem sobrar
 * espaço; com poucos canais o mixer cresce (até 60% da altura), com muitos ele encolhe.
 */
// memo: sem props que mudem, o mixer só redesenha pelo que lê da store (antes redesenhava junto
// com o App inteiro, a cada conferência da Rede Local e do Show Online).
export default memo(MixerPanel);

function MixerPanel({ fit = false, concealed = false }: { fit?: boolean; concealed?: boolean } = {}) {
  const mixerVisible = useStore((s) => s.mixerVisible);
  const toggleMixer = useStore((s) => s.toggleMixer);
  const magicRoutingActive = useStore((s) => s.magicRoutingActive);
  const toggleMagicRouting = useStore((s) => s.toggleMagicRouting);
  const masterVolume = useStore((s) => s.masterVolume);
  // Só "está em clip": cada recorde novo do pico do master não redesenha o mixer inteiro.
  const masterIsClipping = useStore((s) => s.masterClipPeak >= 1);
  const setMasterVolume = useStore((s) => s.setMasterVolume);
  const clearMasterClipIndicator = useStore((s) => s.clearMasterClipIndicator);
  const masterAntiClip = useStore((s) => !!s.masterAntiClip);
  const toggleMasterAntiClip = useStore((s) => s.toggleMasterAntiClip);
  // Master calado de verdade: os medidores e o display dele apagam (MASTER DESLIGADO)
  const masterDark = useMasterSilenced();
  const clearMixerSelection = useStore((s) => s.clearMixerSelection);
  // Clique na área vazia do mixer tira a seleção dos canais do mixer (a da timeline fica como está).
  // A lista de saída aberta fica fora do mixer (no body): clique nela não conta.
  const onBedClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (!e.currentTarget.contains(target)) return;
    // arrastar o pan e soltar em cima do canal vizinho: o click cai aqui e não pode apagar a seleção
    if (isDragClick(e)) return;
    if (target.closest('[data-mixer-track], button, input, [role="button"]')) return;
    clearMixerSelection();
  };
  const skin = useSkin();
  // menu da faixa (cor, nome...) aberto com o botão direito num canal
  const [trackMenu, setTrackMenu] = useState<{ track: Track; x: number; y: number } | null>(null);
  // estável: com o canal em memo, uma função nova a cada render redesenharia todos os canais
  const openTrackMenu = useCallback((track: Track, x: number, y: number) => setTrackMenu({ track, x, y }), []);
  const grafite = skin === 'grafite';
  const faceRef = useRef<HTMLDivElement>(null);
  const channelsRef = useRef<HTMLDivElement>(null);
  const leftSideRef = useRef<HTMLDivElement>(null);
  const rightSideRef = useRef<HTMLDivElement>(null);
  // O mixer do Modo Show nasce na última escala medida: sem isso ele montava sem escala e o
  // setFitBox do efeito abaixo pedia um segundo render e outro layout no quadro de abrir.
  const [fitBox, setFitBox] = useState<{ scale: number; w: number } | null>(() => (fit && mixerVisible ? lastFitBox : null));
  // O mesmo mixer serve a timeline e o Modo Show (não é mais desmontado na troca): ao entrar no
  // Modo Show ele já desenha na última escala medida, sem esperar o efeito pedir outro desenho.
  const box = fit && mixerVisible ? fitBox ?? lastFitBox : null;

  // Só os ids dos canais de topo (subgrupos e tracks soltas; as filhas tocam pelo canal do pai).
  // Mexer no fader cria outro array de faixas, mas a lista de canais é a mesma: o mixer não redesenha.
  const allChannels = useStore(useShallow((s) => topChannelIds(s.tracks)));

  useLayoutEffect(() => {
    if (!fit || !mixerVisible) { setFitBox(null); return; }
    const face = faceRef.current;
    const inner = channelsRef.current;
    if (!face || !inner) return;
    const host = face.parentElement;
    const update = () => {
      const w = inner.offsetWidth;
      if (!w) return;
      const maxH = Math.max(BED_H * 0.6, (host?.clientHeight ?? 900) * 0.42 - RAIL_H - 1 - MIXER_SCROLL_H);
      // o tamanho dos faders depende só da altura da mesa, nunca da quantidade de canais: com mais
      // multigrupos o tamanho fica igual e o que não couber na largura rola para os lados
      // no máximo do tamanho da mesa da timeline (escala 1), para a playlist continuar com espaço no palco
      const scale = Math.max(0.55, Math.min(1, maxH / BED_H));
      const next = { scale: Math.floor(scale * 1000) / 1000, w };
      if (!lastFitBox || lastFitBox.scale !== next.scale || lastFitBox.w !== next.w) lastFitBox = next;
      setFitBox((prev) => (prev && prev.scale === next.scale && prev.w === next.w ? prev : next));
    };
    const ro = new ResizeObserver(update);
    ro.observe(face);
    ro.observe(inner);
    if (host) ro.observe(host);
    update();
    return () => ro.disconnect();
  }, [fit, mixerVisible, skin, allChannels.length]);

  // Rolagem dos canais na troca do Modo Show: o mixer não remonta mais, e a rolagem de um modo
  // (em outra escala) passava para o outro, com canais cortados no começo. Cada troca volta ao
  // começo, como quando ele remontava. Escondido (pads por cima, sem largura) a rolagem não muda:
  // fica marcado e zera quando ele aparece, antes da pintura.
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollFit = useRef(fit);
  const scrollReset = useRef(false);
  useLayoutEffect(() => {
    if (scrollFit.current !== fit) {
      scrollFit.current = fit;
      scrollReset.current = true;
    }
    if (!scrollReset.current) return;
    const el = scrollRef.current;
    if (!el || el.clientWidth === 0) return;
    scrollReset.current = false;
    if (el.scrollLeft !== 0) el.scrollLeft = 0;
  }, [fit, concealed, mixerVisible]);

  if (!mixerVisible) {
    return (
      <div
        className={`${concealed ? 'hidden' : 'flex'} items-center justify-center h-7 bg-logic-bg-deep border-t border-logic-border-dark cursor-pointer hover:bg-logic-bg-panel transition-colors`}
        onClick={toggleMixer}
      >
        <div className="flex items-center gap-2 text-2xs text-logic-text-muted uppercase tracking-wider">
          <ChevronUp size={12} />
          <Volume2 size={12} />
          <span>Mostrar Mixer</span>
        </div>
      </div>
    );
  }

  return (
    // concealed: pads no lugar do mixer (Modo Show). Ele fica montado, só escondido, e a escala do
    // Modo Show continua medindo a coluna de fora (o pai direto, por isso a classe vai aqui).
    // 60vh: fora do Modo Show o mixer era filho da tela inteira (h-screen); agora fica dentro da
    // coluna da playlist e da timeline, e o limite continua o mesmo de antes.
    <div
      ref={faceRef}
      className={`console-face console-screws ${concealed ? 'hidden' : 'flex'} flex-col shrink-0 border-t border-black overflow-hidden`}
      style={box ? { height: `${RAIL_H + 1 + MIXER_SCROLL_H + Math.ceil(BED_H * box.scale)}px` } : { height: '300px', maxHeight: '60vh' }}
    >
      {/* Trilho de cima */}
      <div
        className="console-rail flex items-center justify-between px-3 h-7 cursor-pointer"
        onClick={toggleMixer}
      >
        <div className="flex items-center gap-2">
          <Volume2 size={13} className="text-logic-text-dim" />
          <span className="font-stage text-[13px] font-semibold tracking-wide text-logic-text-dim">Mixer</span>
        </div>
        <button className="text-logic-text-muted hover:text-logic-text transition-colors" aria-label="Esconder o mixer">
          <ChevronDown size={14} />
        </button>
      </div>

      {/* Canais */}
      {/* A marca (esquerda) e os VUs (direita) ficam sempre inteiros; com muitos canais só a fileira do
          meio rola para os lados, na timeline e no Modo Show. */}
      {/* data-selectable: clicar no mixer não apaga a seleção da timeline (são separadas) */}
      <div className="console-bed flex-1 flex overflow-hidden min-h-0" data-selectable="mixer" onClick={onBedClick}>
        {/* sobra à esquerda: painel do aparelho, a lateral de metal colada nos canais e a placa da marca */}
        {/* No Modo Show (fit) as laterais ficam escondidas: a placa e os VUs nem montam (os VUs
            rodavam quadro a quadro e o loudness redesenhava 10 vezes por segundo sem aparecer) */}
        <div ref={leftSideRef} className={`vs-bed-side is-left ${fit ? 'hidden' : `flex-1 ${skin === 'analogica' ? 'min-w-[168px]' : 'min-w-0'} flex`} items-center justify-center`}>
          {!fit && skin === 'analogica' && <BrandPlate />}
        </div>
        <div ref={scrollRef} className="vs-mixer-scroll flex min-w-0 shrink overflow-x-auto overflow-y-hidden">
        {/* no Modo Show os canais ficam no tamanho natural e são escalados (até 80%) para caber */}
        <div className="shrink-0" style={box ? { width: box.w * box.scale, height: BED_H * box.scale } : { display: 'contents' }}>
        <div
          ref={channelsRef}
          className={`vs-plate flex min-w-fit border-l border-r border-logic-border-dark ${fit ? 'w-max origin-top-left' : ''}`}
          style={fit ? { height: BED_H, transform: box ? `scale(${box.scale})` : undefined } : undefined}
        >
          {skin === 'estudio' && <EsRowLabels />}
          <TimecodeMixerChannel />
          {allChannels.map((trackId, i) => (
            <MixerChannel key={trackId} trackId={trackId} index={i} onMenu={openTrackMenu} />
          ))}

          {skin === 'oficina' ? (
            // Master da Oficina: em cima, cinza, o IGUALAR e o roteamento mágico; embaixo o fader
            <div className={`console-strip of-strip is-master flex flex-col items-center w-[72px] min-w-[72px] ${masterDark ? 'vs-master-off' : ''}`} style={{ '--ch': '#8f8f8f' } as React.CSSProperties}>
              <div className="of-top w-full flex flex-col items-center gap-[4px] px-[4px] pt-[5px] pb-[6px]">
                <div className="min-h-[20px] flex items-center justify-center">
                  <LevelMatchButton />
                </div>
                <div className="flex items-center gap-[4px]">
                  <MasterPowerKey className="w-[26px] h-[24px]" />
                  <button
                    className={`console-key flex items-center justify-center w-[26px] h-[24px] ${magicRoutingActive ? 'is-lit-green animate-pulse' : ''}`}
                    onClick={() => toggleMagicRouting()}
                    aria-pressed={magicRoutingActive}
                    title="Roteamento mágico: Guia/Click/Maestro → L e Banda → R. O timecode não é alterado. Clique novamente para restaurar."
                  >
                    <Wand2 size={12} />
                  </button>
                </div>
              </div>
              <div className="w-full flex items-center px-[6px] pt-[3px] h-[15px]" title={`Fader: ${faderDbText(masterVolume)} dB`}>
                <OfPeak meterId="master" title="Pico da saída agora (dBFS, depois do limiter)" />
              </div>
              <div className="flex items-start gap-[3px] mt-auto mb-[4px]">
                <Fader
                  value={masterVolume}
                  onChange={(v) => { setMasterVolume(v); audioEngine.setMasterVolume(v); }}
                  onDoubleClick={() => { setMasterVolume(0.8); audioEngine.setMasterVolume(0.8); }}
                  width={16}
                  height={OF_FADER_H}
                  tone="master"
                />
                <div style={{ marginTop: 4 }}>
                  <OfMeter
                    id="master"
                    height={OF_FADER_H - 8}
                    off={masterDark}
                    clipping={masterIsClipping}
                    onClick={() => { if (masterIsClipping) clearMasterClipIndicator(); }}
                  />
                </div>
                <div className="flex flex-col gap-[4px]" style={{ marginTop: 4 }}>
                  <OfKey
                    label="AC"
                    kind="fx"
                    lit={masterAntiClip || masterIsClipping}
                    alert={!masterAntiClip && masterIsClipping}
                    pulse={!masterAntiClip && masterIsClipping}
                    onClick={toggleMasterAntiClip}
                    title={masterAntiClip
                      ? 'Anti-Clip ligado: a saída do master não passa de -0,1 dBFS (limitador de pico). Clique para desligar.'
                      : 'Anti-Clip desligado: clique para limitar a saída do master em -0,1 dBFS, sem mexer no fader.'}
                  />
                </div>
              </div>
              <MasterOutputMenu>{(route) => <OfName name={route ?? 'MASTER'} number="M" color="#8f8f8f" />}</MasterOutputMenu>
            </div>
          ) : skin === 'estudio' ? (
            // Master da Estúdio: IGUALAR em cima, roteamento mágico, dB, fader, AC e o nome
            <div className={`console-strip es-strip is-master flex flex-col items-center w-[72px] min-w-[72px] py-1.5 px-[4px] gap-[3px] ${masterDark ? 'vs-master-off' : ''}`}>
              <div className="min-h-[20px] flex items-center justify-center">
                <LevelMatchButton />
              </div>
              <div className="flex items-center gap-[4px]">
                <MasterPowerKey className="w-[28px] h-[28px] !rounded-full" />
                <button
                  className={`console-key flex items-center justify-center w-[28px] h-[28px] !rounded-full ${magicRoutingActive ? 'is-lit-blue animate-pulse' : ''}`}
                  onClick={() => toggleMagicRouting()}
                  aria-pressed={magicRoutingActive}
                  title="Roteamento mágico: Guia/Click/Maestro → L e Banda → R. O timecode não é alterado. Clique novamente para restaurar."
                >
                  <Wand2 size={13} />
                </button>
              </div>
              <EsDbBoxes volume={masterVolume} meterId="master" title="Volume do master e pico da saída agora (dBFS, depois do limiter)" />
              <div className="flex items-start gap-[2px] mt-auto">
                <Fader
                  value={masterVolume}
                  onChange={(v) => { setMasterVolume(v); audioEngine.setMasterVolume(v); }}
                  onDoubleClick={() => { setMasterVolume(0.8); audioEngine.setMasterVolume(0.8); }}
                  width={ES_FADER_W}
                  height={ES_FADER_H}
                  tone="master"
                />
                <div className="flex gap-[1px]" style={{ marginTop: ES_CAP_H / 2 }}>
                  <EsMeterScale height={ES_FADER_H - ES_CAP_H} />
                  <EsMeter
                    id="master"
                    height={ES_FADER_H - ES_CAP_H}
                    off={masterDark}
                    clipping={masterIsClipping}
                    onClick={() => { if (masterIsClipping) clearMasterClipIndicator(); }}
                  />
                </div>
              </div>
              <div className="flex gap-[2px] w-full">
                <EsKey
                  label="ANTI-CLIP"
                  tone={!masterAntiClip && masterIsClipping ? 'alert' : 'on'}
                  lit={masterAntiClip || masterIsClipping}
                  pulse={!masterAntiClip && masterIsClipping}
                  className="flex-1"
                  onClick={toggleMasterAntiClip}
                  title={masterAntiClip
                    ? 'Anti-Clip ligado: a saída do master não passa de -0,1 dBFS (limitador de pico). Clique para desligar.'
                    : 'Anti-Clip desligado: clique para limitar a saída do master em -0,1 dBFS, sem mexer no fader.'}
                />
              </div>
              <MasterOutputMenu>{(route) => <EsName name={route ?? 'Master'} color="#636366" />}</MasterOutputMenu>
            </div>
          ) : grafite ? (
            // Master da Grafite: tela vermelha, roteamento mágico, IGUALAR, CLIP e o fader
            <div className={`console-strip gf-strip is-master flex flex-col items-center w-[72px] min-w-[72px] py-1.5 px-[3px] gap-[3px] ${masterDark ? 'vs-master-off' : ''}`}>
              <div className="min-h-[20px] flex items-center justify-center">
                <LevelMatchButton />
              </div>
              <MasterOutputMenu>
                {(route, dark) => (
                  <GfScreen
                    number={dark ? 'OFF' : route ?? 'LR'}
                    name="MASTER"
                    value={dark ? 'DESLIGADO' : faderDbText(masterVolume)}
                    unit={dark ? '' : 'dB'}
                    color="#ff4d42"
                    tags={<GfTag on={masterAntiClip} tone="clip">L</GfTag>}
                  />
                )}
              </MasterOutputMenu>
              <div className="flex items-center gap-[4px]">
                <MasterPowerKey className="w-[28px] h-[28px] !rounded-full" />
                <button
                  className={`console-key flex items-center justify-center w-[28px] h-[28px] !rounded-full ${magicRoutingActive ? 'is-lit-amber animate-pulse' : ''}`}
                  onClick={() => toggleMagicRouting()}
                  aria-pressed={magicRoutingActive}
                  title="Roteamento mágico: Guia/Click/Maestro → L e Banda → R. O timecode não é alterado. Clique novamente para restaurar."
                >
                  <Wand2 size={13} />
                </button>
              </div>
              <div className="flex gap-[2px] w-full">
                <GfKey
                  label="ANTI-CLIP"
                  tone={!masterAntiClip && masterIsClipping ? 'mute' : 'clip'}
                  lit={masterAntiClip || masterIsClipping}
                  pulse={!masterAntiClip && masterIsClipping}
                  className="flex-1"
                  onClick={toggleMasterAntiClip}
                  title={masterAntiClip
                    ? 'Anti-Clip ligado: a saída do master não passa de -0,1 dBFS (limitador de pico). Clique para desligar.'
                    : 'Anti-Clip desligado: clique para limitar a saída do master em -0,1 dBFS, sem mexer no fader.'}
                />
              </div>
              <div className="flex items-start gap-[3px] mt-auto">
                <Fader
                  value={masterVolume}
                  onChange={(v) => { setMasterVolume(v); audioEngine.setMasterVolume(v); }}
                  onDoubleClick={() => { setMasterVolume(0.8); audioEngine.setMasterVolume(0.8); }}
                  width={24}
                  height={GF_FADER_H}
                  tone="master"
                />
                <div style={{ marginTop: GF_CAP_H / 2 }}>
                  <GfFaderMeter
                    id="master"
                    height={GF_FADER_H - GF_CAP_H}
                    off={masterDark}
                    clipping={masterIsClipping}
                    onClick={() => { if (masterIsClipping) clearMasterClipIndicator(); }}
                  />
                </div>
              </div>
            </div>
          ) : (
          // Master: módulo separado, mais escuro, com capa de fader vermelha.
          // O topo repete as duas linhas dos canais (saída + knob de pan, aqui o LR mágico) para
          // a fita, o fader, a tecla ANTI-CLIP e o M/S caírem nas mesmas alturas dos outros.
          <div className={`console-strip flex flex-col items-center w-[72px] min-w-[72px] bg-black/25 border-l-2 border-black py-1.5 px-1 gap-[3px] ${masterDark ? 'vs-master-off' : ''}`}>
          {/* Saída do Master: o mesmo botão de lista dos canais, na mesma altura (2xs: 14px de linha
              + py-0.5 + borda), para escolher a saída ou Desligado */}
          <MasterOutputMenu />

          {/* Tecla liga/desliga e botão mágico (Guia/Click/Maestro → L (1) e Banda → R (2)).
              h-7 = knob de pan dos canais, para a fita e o fader caírem nas mesmas linhas. */}
          <div className="flex items-center gap-1">
            <MasterPowerKey className="w-7 h-7 !rounded-full" />
            <button
              className={`console-key flex items-center justify-center w-7 h-7 !rounded-full ${
                magicRoutingActive ? 'is-lit-amber animate-pulse' : ''
              }`}
              onClick={() => toggleMagicRouting()}
              aria-pressed={magicRoutingActive}
              title="Roteamento mágico: Guia/Click/Maestro → L e Banda → R. O timecode não é alterado. Clique novamente para restaurar."
            >
              <Wand2 size={14} />
            </button>
          </div>

          {/* mesma altura da fita dos canais (h-[22px]): a fita do master não pode levantar o fader */}
          <MasterOutputMenu>
            {(route, dark) => (
              <div className="console-tape console-lcdname w-full h-[22px] flex items-center justify-center px-1.5 text-[11.5px] tracking-wide whitespace-nowrap">
                {dark ? <><span>MASTER</span><span>DESLIGADO</span></> : route ?? 'MASTER'}
              </div>
            )}
          </MasterOutputMenu>

          <div className="flex gap-[3px] items-end">
            <Fader
              value={masterVolume}
              onChange={(v) => {
                setMasterVolume(v);
                audioEngine.setMasterVolume(v);
              }}
              onDoubleClick={() => {
                setMasterVolume(0.8);
                audioEngine.setMasterVolume(0.8);
              }}
              width={24}
              height={120}
              tone="master"
            />
            {/* mesma escala dos canais */}
            <LedMeter
              stereo
              id="master"
              off={masterDark}
              clipping={masterIsClipping}
              onClick={() => { if (masterIsClipping) clearMasterClipIndicator(); }}
              title={masterIsClipping ? 'Clique para apagar o indicador de clip' : undefined}
            />
          </div>

          <LevelReadout id="master" title="Nível de saída do master agora (dBFS, pico das últimas 1,5 s, depois do limiter)" />

          {/* Anti-clip: o mesmo dos canais — liga/desliga o limitador de pico do master em -0,1 dBFS. LED verde = ligado. */}
          <button
            className={`console-key vs-wide-key flex items-center justify-center gap-[3px] w-[52px] h-[16px] px-1 text-[7.5px] leading-none whitespace-nowrap ${
              !masterAntiClip && masterIsClipping ? 'is-lit-red animate-pulse' : ''
            } ${masterAntiClip ? 'text-logic-text' : ''}`}
            onClick={toggleMasterAntiClip}
            aria-pressed={masterAntiClip}
            title={masterAntiClip
              ? 'Anti-Clip ligado: a saída do master não passa de -0,1 dBFS (limitador de pico). Clique para desligar.'
              : 'Anti-Clip desligado: clique para limitar a saída do master em -0,1 dBFS, sem mexer no fader.'}
          >
            <span className={`console-led ${masterAntiClip ? 'is-on-green' : ''}`} />
            ANTI-CLIP
          </button>

          {/* Mesma altura das teclas M/S dos canais: o IGUALAR fica embaixo do ANTI-CLIP. */}
          <div className="flex gap-1 h-[18px] items-center justify-center">
            <LevelMatchButton row />
          </div>

          </div>
          )}
        </div>
        </div>
        </div>
        {/* sobra à direita: na skin padrão, os VUs de ponteiro do master e o relógio (só com espaço) */}
        <div ref={rightSideRef} className={`vs-bed-side is-right ${fit ? 'hidden' : `flex-1 ${skin === 'analogica' ? 'min-w-[180px]' : 'min-w-0'} flex`} items-center justify-center`}>
          {!fit && skin === 'analogica' && <MasterVuPanel />}
        </div>
      </div>
      {trackMenu && (
        <TrackContextMenu track={trackMenu.track} x={trackMenu.x} y={trackMenu.y} onClose={() => setTrackMenu(null)} scope="mixer" />
      )}
    </div>
  );
}
