// IA de tom: descobre em segundo plano o tom de cada música do show (uma por vez, a do ar e a
// próxima primeiro) e guarda no projeto. Só refaz se o áudio da música mudar. O tom corrigido
// à mão (song.musicKey) sempre vale por cima do detectado.
// A análise mixa a música inteira na thread da tela: só roda pelo portão de fundo, com a música
// parada e nada abrindo (antes bastava passar 5 s do Play, e ela rodava no meio do show). Se o
// Play vier no meio, ela para no próximo pedaço e a música é analisada de novo depois (antes ela
// ia até o fim da música, travando a tela com o show tocando).
import { useStore } from '@/store';
import { detectSongKey } from '@/lib/bounceEngine';
import { loudnessSignature, loudnessStructure } from '@/lib/songLevel';
import { acquireBackgroundTurn } from '@/lib/backgroundGate';

const isAbort = (err: unknown) => (err as { name?: string } | null)?.name === 'AbortError';

let running = false;
let again = false;
const failed = new Map<string, string>();

/**
 * Assinatura do tom: a da música sem o ganho dos clipes. O Aplicar do Controle de volume e o
 * IGUALAR mudam só o volume, e o tom não muda com o volume. O tom guardado pela assinatura antiga
 * (com ganho, das versões anteriores) continua valendo se nada mudou desde ela: só troca a
 * assinatura, sem analisar de novo.
 */
function keySig(id: string): string {
  const st = useStore.getState();
  const sig = loudnessStructure(id, st.clips, st.tracks);
  const k = st.songKeys?.[id];
  if (sig && k && k.sig !== sig && k.sig === loudnessSignature(id, st.clips, st.tracks)) {
    st.setSongDetectedKey(id, { key: k.key, sig });
  }
  return sig;
}

function pending(): string[] {
  const st = useStore.getState();
  const order: string[] = [];
  const add = (id: string | null | undefined) => { if (id && !order.includes(id)) order.push(id); };
  add(st.transport.currentSongId);
  add(st.transport.nextSongId);
  add(st.selectedSongId);
  st.playlist.forEach((p) => add(p.songId));
  return order.filter((id) => {
    const song = st.songs.find((s) => s.id === id);
    if (!song || song.musicKey) return false;
    const sig = keySig(id);
    if (!sig || failed.get(id) === sig) return false;
    return useStore.getState().songKeys?.[id]?.sig !== sig;
  });
}

async function run() {
  if (running) { again = true; return; }
  running = true;
  try {
    do {
      again = false;
      for (const id of pending()) {
        // o show tem a vez: música tocando, abrindo, o começo da música no ar, clique recente
        const turn = await acquireBackgroundTurn();
        let stopped = false;
        try {
          // o estado é lido depois da espera: durante o show a música pode ter mudado
          const st = useStore.getState();
          const song = st.songs.find((s) => s.id === id);
          if (!song || song.musicKey) continue;
          const sig = keySig(id);
          if (!sig || failed.get(id) === sig || useStore.getState().songKeys?.[id]?.sig === sig) continue;
          try {
            const r = await detectSongKey(song, st, turn.shouldStop);
            // projeto trocado no meio: o resultado é de outro projeto
            if (turn.stale()) continue;
            if (r) useStore.getState().setSongDetectedKey(id, { key: r.key, sig });
            else failed.set(id, sig);
          } catch (err) {
            if (turn.stale()) continue;
            // passou do tempo máximo da vez: o portão soltou e cada nova tentativa pararia no
            // mesmo ponto. Isso vira falha (não fica refazendo para sempre). Quem diz é o portão
            if (isAbort(err) && turn.shouldStop() && !turn.expired()) {
              // o Play veio no meio: não é falha, analisa de novo quando o portão liberar
              stopped = true;
            } else {
              console.warn('[tom] não consegui analisar', song.name, err);
              failed.set(id, sig);
            }
          }
        } finally {
          turn.release();
        }
        if (stopped) { again = true; break; }
        await new Promise((r) => setTimeout(r, 200));
      }
    } while (again);
  } finally {
    running = false;
  }
}

export function startSongKeyWatcher(): () => void {
  const kick = () => { window.setTimeout(() => void run(), 1500); };
  kick();
  return useStore.subscribe((s, prev) => {
    if (s.clips !== prev.clips || s.playlist !== prev.playlist || s.songs !== prev.songs) kick();
  });
}
