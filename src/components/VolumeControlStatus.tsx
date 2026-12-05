import { useSyncExternalStore } from 'react';
import { Check, SlidersHorizontal, Undo2, X } from 'lucide-react';
import { useStore } from '@/store';
import { onAudioLibraryCleared } from '@/lib/audioLibrary';
import { openVolumeControl } from '@/lib/volumeControlDialog';
import {
  dismissVolumeControlDone, getVolumeControlDone, markVolumeControlUndone, resetVolumeControlDone, subscribeVolumeControlDone,
  type VolumeControlDoneStatus,
} from '@/lib/volumeControlStatus';
import { canUndoHere, lockReason } from '@/lib/volumeControlGates';
import { trackNoun, UNDO_HINT, undoneLine } from '@/lib/trackLevelText';

// Projeto aberto ou novo (store.loadProject e newProject limpam a biblioteca de áudio): o aviso da
// trilha antiga sai do canto e as marcas do Desfazer do projeto anterior são soltas.
onAudioLibraryCleared(resetVolumeControlDone);

/** O passo mais novo do Desfazer do programa (undefined: nada a desfazer). */
function lastPastState(): unknown {
  const past = useStore.temporal.getState().pastStates;
  return past[past.length - 1];
}

/**
 * Aviso no canto depois do Aplicar do Controle de volume que deu certo (a janela fecha sozinha): o
 * resumo, os avisos de cada música em âmbar, Desfazer (só a última mudança da janela, enquanto
 * nada mudou depois e com a música parada) e Abrir de novo.
 */
export default function VolumeControlStatus() {
  const st = useSyncExternalStore(subscribeVolumeControlDone, getVolumeControlDone);
  // parado no canto sem aviso: não escuta o projeto (nada redesenha a cada mudança de clipe)
  if (st.state === 'idle') return null;
  return <DonePanel st={st} />;
}

function DonePanel({ st }: { st: VolumeControlDoneStatus }) {
  const clips = useStore((s) => s.clips);
  const timelineLocked = useStore((s) => !!s.timelineLocked);
  const isPlaying = useStore((s) => s.transport.isPlaying);
  const pastTop = useSyncExternalStore(useStore.temporal.subscribe, lastPastState);
  const lock = lockReason({ timelineLocked, isPlaying });
  const canUndo = st.state === 'done' && canUndoHere({ lock, mark: st.mark, pastTop, clips });
  const undo = () => {
    if (!canUndo) return;
    useStore.temporal.getState().undo();
    markVolumeControlUndone(undoneLine(trackNoun(st.unitId ?? '', st.trackName)));
  };
  const reopen = () => {
    if (st.unitId) openVolumeControl({ trackId: st.unitId });
  };
  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-auto w-[320px] console-face rounded-lg border border-black shadow-2xl p-3 flex flex-col gap-2 animate-[fadeIn_150ms_ease-out]"
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className="console-led is-on-green" />
        <SlidersHorizontal size={13} className="shrink-0 text-logic-lcd-amber" />
        <span className="console-legend shrink-0">Controle de volume</span>
        <span className="flex-1 min-w-0 truncate text-[12px] text-logic-text-dim">{st.trackName}</span>
        <button className="p-1 rounded text-logic-text-muted hover:text-logic-text" onClick={dismissVolumeControlDone} aria-label="Fechar">
          <X size={13} />
        </button>
      </div>
      <p className="text-[13px] leading-snug text-logic-text">
        <Check size={13} className="inline mr-1 -mt-0.5 text-logic-lcd-green" />
        {st.text}
      </p>
      {st.notices.length > 0 && (
        <div className="max-h-24 overflow-y-auto logic-scroll flex flex-col gap-1">
          {st.notices.map((t) => <span key={t} className="text-2xs leading-snug text-logic-lcd-amber">{t}</span>)}
        </div>
      )}
      {st.state === 'done' && (
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            className="console-key h-7 px-3 text-[12px] text-white/80 flex items-center gap-1 disabled:opacity-40"
            disabled={!canUndo}
            onClick={undo}
            title={canUndo ? UNDO_HINT : lock ?? undefined}
          >
            <Undo2 size={12} aria-hidden />
            Desfazer
          </button>
          <button
            type="button"
            className="console-key h-7 px-3 text-[12px] text-logic-lcd-amber"
            onClick={reopen}
            title="Abre o Controle de volume desta trilha de novo."
          >
            Abrir de novo
          </button>
        </div>
      )}
    </div>
  );
}
