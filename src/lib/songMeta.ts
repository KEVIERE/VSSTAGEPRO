// Tom, BPM e busca das músicas nas listas do show (janela de criar show e, depois, o PDF do show).
// Sem React e sem store: quem chama passa a música e os tons detectados (songKeys).
import { bpmAt } from '@/lib/grid';
import { entryPoint, paramsAt } from '@/lib/medley';
import { effectiveBpm } from '@/lib/musicianApi';
import { songKeyLabel } from '@/lib/musicKey';
import type { Song } from '@/types';

export interface SongListMeta {
  /** Tom que o público ouve ('' quando ainda não se sabe). */
  key: string;
  /** BPM que toca, já com o ajuste ('' quando falta). */
  bpm: string;
}

type SongKeys = Record<string, { key: string } | undefined> | null | undefined;

/**
 * Tom e BPM no ponto de entrada da música: no medley, na primeira parte marcada, com o tuner e o
 * ajuste de BPM dela. O BPM é o do trecho de andamento da régua onde esse ponto cai.
 */
export function songListMeta(song: Song, songKeys?: SongKeys): SongListMeta {
  const at = entryPoint(song);
  const p = paramsAt(song, at);
  const key = songKeyLabel({ musicKey: song.musicKey || songKeys?.[song.id]?.key, tuner: p.tuner });
  if (song.bpmMissing && !song.bpmDetected) return { key, bpm: '' };
  const bpm = effectiveBpm(bpmAt(song, at) || song.bpm, song.bpmDetected, p.bpmAdjust);
  return { key, bpm: bpm ? String(bpm) : '' };
}

// Acentos e marcas soltos pelo NFKD (U+0300 a U+036F), a mesma regra de customTracks.ts. O NFKD
// também abre o ordinal: "1ª" vira "1a".
const ACCENTS = new RegExp(`[${String.fromCharCode(0x300)}-${String.fromCharCode(0x36f)}]`, 'g');
// Pontuação e símbolos saem sem deixar espaço: "D'Ele" vira "dele".
const PUNCTUATION = /[\p{P}\p{S}]/gu;

/** Texto sem acento, sem pontuação, sem diferença de maiúscula e com um espaço só entre as palavras. */
export function foldText(text: string): string {
  return text.normalize('NFKD').replace(ACCENTS, '').replace(PUNCTUATION, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

type Searchable = Pick<Song, 'name' | 'medley'>;

/** Nome padrão que o medley dá às partes ("Música 1"): não é nome de música para a busca. */
const DEFAULT_PART = /^musica \d+$/;

/** Partes do medley que tocam e têm nome dado pela pessoa. */
function partNames(song: Searchable): string[] {
  return (song.medley ?? [])
    .filter((p) => p.enabled !== false && p.name && !DEFAULT_PART.test(foldText(p.name)))
    .map((p) => p.name);
}

function queryWords(query: string): string[] {
  return foldText(query).split(' ').filter(Boolean);
}

/**
 * A música aparece na busca: cada palavra pedida está no nome dela ou no nome de uma parte do
 * medley que toca (parte pulada e nome padrão "Música N" não contam).
 */
export function songMatches(song: Searchable, query: string): boolean {
  const words = queryWords(query);
  if (words.length === 0) return true;
  const text = foldText([song.name, ...partNames(song)].join(' '));
  return words.every((w) => text.includes(w));
}

/**
 * Parte do medley que a busca achou, quando o nome da música sozinho não basta: a linha mostra
 * por que a música apareceu. null quando o nome já explica (ou não é medley).
 */
export function matchedPart(song: Searchable, query: string): string | null {
  const words = queryWords(query);
  if (words.length === 0) return null;
  const name = foldText(song.name);
  if (words.every((w) => name.includes(w))) return null;
  return partNames(song).find((p) => words.some((w) => foldText(p).includes(w))) ?? null;
}

/** Músicas que a busca acha, na mesma ordem da lista. */
export function filterSongs<T extends Searchable>(songs: T[], query: string): T[] {
  return foldText(query) ? songs.filter((s) => songMatches(s, query)) : songs;
}

/** Enter no campo de busca: com um resultado só, a música achada. */
export function enterPick<T extends { id: string }>(results: T[]): string | null {
  return results.length === 1 ? results[0].id : null;
}

/**
 * Enter na busca: só com algo pesquisado e um resultado só. A música entra no fim da sequência
 * (`added`); se ela já está lá, nada muda (o Enter nunca tira música). null: o Enter não faz nada.
 */
export function searchEnter<T extends { id: string }>(query: string, results: T[], sequence: string[]): { id: string; added: boolean } | null {
  if (!foldText(query)) return null;
  const id = enterPick(results);
  if (!id) return null;
  return { id, added: !sequence.includes(id) };
}

/**
 * Esc na janela: com a busca preenchida e o foco nela (ou fora de qualquer campo de texto), só
 * limpa a busca; senão fecha. Com o foco no nome do show, o Esc fecha a janela.
 */
export function escapeAction(query: string, focusInSearchOrOutsideText: boolean): 'limpar' | 'fechar' {
  return query && focusInSearchOrOutsideText ? 'limpar' : 'fechar';
}
