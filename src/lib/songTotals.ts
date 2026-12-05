// Total de cada música (a banda inteira, medida como o IGUALAR mede) para a sugestão do Controle
// de volume com menos de 3 músicas na conta: a trilha fica, em relação ao total, como o produtor
// mixou. Usa a medida guardada (songLoudness) quando ela vale para o IGUALAR (usableLoudness).
// Quando falta, mede em segundo plano pelo portão de fundo (música parada, nada abrindo), uma
// música por vez, só as que a janela aberta pede, e grava como o vigia do IGUALAR grava: a medida
// serve aos dois. Falha fica guardada pela assinatura do áudio da banda e só tenta de novo quando
// ele mudar. Play no meio ou janela fechada: não é falha, para e mede de novo quando pedir.
// Medida que passou do tempo máximo da vez do portão é falha (não mede de novo sem fim).
import { useStore } from '@/store';
import { measureSongLoudness } from '@/lib/bounceEngine';
import { RENDER_VERSION, isFixedLevelTrack, loudnessSignature, loudnessStructure, usableLoudness } from '@/lib/songLevel';
import { acquireBackgroundTurn } from '@/lib/backgroundGate';
import type { ProjectState } from '@/types';

type TotalState = Pick<ProjectState, 'songs' | 'clips' | 'tracks' | 'playlist' | 'levelMatch' | 'levelMatchLufs' | 'songLoudness'>;

const isAbort = (err: unknown) => (err as { name?: string } | null)?.name === 'AbortError';

let revision = 0;
const listeners = new Set<() => void>();
/** Música que não deu para medir, pela assinatura do áudio da banda. */
const failed = new Map<string, string>();
/** Pedidas pela janela aberta, na ordem. */
let wanted: string[] = [];
let running = false;

function bump(): void {
  revision++;
  listeners.forEach((l) => l());
}

/** Muda quando uma medida termina ou falha (para useSyncExternalStore). */
export const songTotalsRevision = () => revision;
export function onSongTotals(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** A música tem banda (algum clipe fora de click, guia, Maestro e timecode). */
function hasBand(st: TotalState, songId: string): boolean {
  return st.clips.some((c) => c.songId === songId && !isFixedLevelTrack(c.trackId, st.tracks));
}

/**
 * O total da música (LUFS integrado da banda): número quando vale; null quando não dá para medir
 * (sem banda, só silêncio, falha); undefined enquanto falta medir.
 */
export function songTotal(st: TotalState, songId: string): number | null | undefined {
  const m = usableLoudness(st, songId);
  if (m) return Number.isFinite(m.lufs) && m.peak > 0 ? m.lufs : null;
  if (!st.songs.some((s) => s.id === songId) || !hasBand(st, songId)) return null;
  if (failed.get(songId) === loudnessSignature(songId, st.clips, st.tracks)) return null;
  return undefined;
}

/** A janela pede o total destas músicas; a lista nova troca a anterior. */
export function requestSongTotals(songIds: ReadonlyArray<string>): void {
  wanted = [...new Set(songIds)];
  if (wanted.length > 0) void run();
}

/** A janela fechou ou não precisa mais: a medida em curso para no próximo ponto seguro. */
export function cancelSongTotals(): void {
  wanted = [];
}

async function run(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const next = wanted.find((id) => songTotal(useStore.getState(), id) === undefined);
      if (!next) break;
      // pedido pela janela aberta do Controle de volume: passa na frente do trabalho invisível
      const turn = await acquireBackgroundTurn({ priority: 'foreground' });
      try {
        // o estado é lido depois da espera: a música pode ter mudado
        const st = useStore.getState();
        const song = st.songs.find((s) => s.id === next);
        if (!song || !wanted.includes(next) || songTotal(st, next) !== undefined) continue;
        const sig = loudnessSignature(next, st.clips, st.tracks);
        try {
          const m = await measureSongLoudness(song, st, () => turn.shouldStop() || !wanted.includes(next));
          const now = useStore.getState();
          if (!turn.stale() && loudnessSignature(next, now.clips, now.tracks) === sig) {
            now.setSongLoudness(next, { ...m, sig, struct: loudnessStructure(next, st.clips, st.tracks), render: RENDER_VERSION });
          }
        } catch (err) {
          // Play no meio ou janela fechada: não é falha. Passou do tempo máximo da vez (o portão
          // soltou): cada nova tentativa pararia no mesmo ponto, então vira falha (antes media de
          // novo sem fim com a janela aberta). Quem diz é o portão, não um relógio daqui
          if (!(turn.stale() || (isAbort(err) && !turn.expired()))) {
            console.warn('[controle de volume] não consegui medir o total da música', song.name, err);
            failed.set(next, sig);
          }
        }
      } finally {
        turn.release();
        bump();
      }
      // o portão já espera a vez; a pausa curta deixa a tela respirar entre as músicas
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    running = false;
  }
}
