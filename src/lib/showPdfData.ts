// Dados do PDF do show: a mesma lista da playlist do show (modo largo do PlaylistPanel), com o
// número, o nome, o BPM, o tom e o tempo de cada música, e a barra de cada bloco. Sem React e
// sem store: quem chama passa a sequência, as músicas, os blocos e os tons detectados.
import { songListMeta } from '@/lib/songMeta';
import { playedDuration } from '@/lib/medley';
import { formatTime } from '@/lib/formatTime';
import { sanitize } from '@/lib/exportPlan';
import { refreshEntries } from '@/lib/shows';
import { orderBlocks, resolveBlocks } from '@/lib/blocks';
import type { Block, PlaylistEntry, Song } from '@/types';

/** Barra de bloco: aparece quando o bloco muda, como na playlist. */
export interface ShowPdfBlockItem {
  kind: 'block';
  name: string;
  /** Soma das músicas do bloco ("0:00" quando não há tempo). */
  time: string;
}

/** Uma música da lista. */
export interface ShowPdfSongItem {
  kind: 'song';
  /** "01", "02"... seguidos, na ordem do show. */
  num: string;
  name: string;
  /** BPM que toca, com o ajuste ("?" quando falta). */
  bpm: string;
  /** Tom que o público ouve, com o ajuste de tom ("?" quando falta). */
  key: string;
  time: string;
}

export type ShowPdfItem = ShowPdfBlockItem | ShowPdfSongItem;

/** Tudo o que vai na folha. Os textos ainda não passaram por escape (o construtor do HTML faz). */
export interface ShowPdfDoc {
  showName: string;
  /** Vazio: nada sai no lugar do nome da banda. */
  bandName: string;
  songCount: number;
  /** Duração somada do show, como a playlist mostra. */
  totalTime: string;
  items: ShowPdfItem[];
}

type SongKeys = Parameters<typeof songListMeta>[1];

/** Tempo que conta na soma: o tempo tocado da música, sem valor estranho (como showTotalSeconds). */
function entrySeconds(song: Song | undefined, entry: PlaylistEntry): number {
  const d = playedDuration(song, entry.duration ?? 0);
  return Number.isFinite(d) && d > 0 ? d : 0;
}

/**
 * Lista do PDF a partir da sequência do show. Mesmas regras da playlist: barra do bloco quando a
 * música tem bloco e o bloco é diferente do da música anterior; duração do bloco = soma das músicas
 * dele; numeração seguida; tom e BPM pelo songListMeta (medley pela primeira parte marcada).
 */
export function showPdfDoc(input: {
  showName: string;
  bandName: string;
  playlist: PlaylistEntry[];
  songs: Song[];
  blocks: Block[];
  songKeys?: SongKeys;
}): ShowPdfDoc {
  const playlist = Array.isArray(input.playlist) ? input.playlist.filter(Boolean) : [];
  const songById = new Map<string, Song>();
  for (const sg of input.songs ?? []) if (!songById.has(sg.id)) songById.set(sg.id, sg);
  const blockById = new Map((input.blocks ?? []).map((b) => [b.id, b]));

  const blockSeconds = new Map<string, number>();
  let total = 0;
  for (const p of playlist) {
    const d = entrySeconds(songById.get(p.songId), p);
    total += d;
    if (p.blockId) blockSeconds.set(p.blockId, (blockSeconds.get(p.blockId) ?? 0) + d);
  }

  const items: ShowPdfItem[] = [];
  let prev: PlaylistEntry | null = null;
  playlist.forEach((entry, index) => {
    const block = entry.blockId ? blockById.get(entry.blockId) ?? null : null;
    if (block && (!prev || prev.blockId !== block.id)) {
      items.push({ kind: 'block', name: block.name ?? '', time: formatTime(blockSeconds.get(block.id) ?? 0) });
    }
    prev = entry;
    const song = songById.get(entry.songId);
    const meta = song ? songListMeta(song, input.songKeys) : null;
    items.push({
      kind: 'song',
      num: String(index + 1).padStart(2, '0'),
      name: entry.name ?? song?.name ?? '',
      bpm: meta?.bpm || '?',
      key: meta?.key || '?',
      time: formatTime(entrySeconds(song, entry)),
    });
  });

  return {
    showName: input.showName ?? '',
    bandName: input.bandName ?? '',
    songCount: playlist.length,
    totalTime: formatTime(total),
    items,
  };
}

/**
 * Sequência e blocos de um show que não está na Playlist agora (outro show, ou o Show Padrão com
 * outro show ativo), como a timeline mostra quando ele é ativado (activateShow do store:
 * switchShow + resolveBlocks + orderBlocks): só as músicas que existem, cada música no bloco do
 * cabeçalho logo acima dela e os blocos de nome automático ("Bloco 01"...) renumerados pela
 * posição. O show ativo não passa por aqui: usa a Playlist viva e os blocos do store.
 */
export function inactiveShowList(entries: PlaylistEntry[], songs: Song[], blocks: Block[]): { playlist: PlaylistEntry[]; blocks: Block[] } {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  const playlist = resolveBlocks(refreshEntries(list, Array.isArray(songs) ? songs : []));
  return { playlist, blocks: orderBlocks(Array.isArray(blocks) ? blocks : [], playlist) };
}

/** Nome sugerido do arquivo: o nome do show sem os caracteres que o Windows não aceita. */
export function showPdfFileName(showName: string): string {
  const clean = (showName ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  // sem ponto nem espaço no fim (o Windows não aceita) e com um tamanho que cabe no caminho
  const base = clean ? sanitize(clean).slice(0, 120).replace(/[. ]+$/, '') : '';
  return `${base || 'Show'}.pdf`;
}
