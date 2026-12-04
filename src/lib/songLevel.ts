// "Volume igual entre os VS" (botão IGUALAR): mede o volume percebido (LUFS) só da banda de cada
// música e aplica o ganho nos canais da banda, em qualquer saída da placa. Click, guia, Maestro e
// timecode ficam sempre no mesmo volume. Nenhuma música passa do teto de pico. Sem dependências do
// motor: o motor e a exportação só leem o ganho.
import { getClipSource } from '@/lib/audioLibrary';
import { dbToGain, gainToDb, matchGain } from '@/lib/loudness';
import { LEVEL_CEILING_DBTP, MAX_BOOST_DB, TARGET_LUFS_DEFAULT, clampLufs, isFixedLevelTrack } from '@/lib/levelTarget';
import type { AudioClip, ProjectState, SongLoudness, Track } from '@/types';

type LevelState = Pick<ProjectState, 'songs' | 'clips' | 'tracks' | 'playlist' | 'levelMatch' | 'levelMatchLufs' | 'songLoudness'>;

/** Sobe quando a forma de medir muda: a medida antiga (pico do mix inteiro) é refeita. */
const MEASURE_VERSION = 'banda-lufs-1';
/**
 * Versão da mixagem da medida (fica fora da assinatura, que o vigia do tom também usa). 2: o
 * clipe mono entra no pan como L = R, igual ao show (antes a exportação o deixava 3 dB abaixo).
 * Medida de versão anterior continua valendo para o IGUALAR até o vigia medir de novo.
 */
export const RENDER_VERSION = 2;

function bandSignature(songId: string, clips: AudioClip[], tracks: Pick<Track, 'id' | 'parentId'>[], withGain: boolean): string {
  const band = clips
    .filter((c) => c.songId === songId && !isFixedLevelTrack(c.trackId, tracks))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => {
      // o limitador do Controle de volume troca o arquivo do clipe, mas para o IGUALAR é como um
      // ajuste de ganho: a estrutura fica a do original (a medida anterior segura o ajuste da música
      // até a nova chegar) e a assinatura leva a chave da versão (a medida nova é feita)
      const lim = c.volumeLimit;
      const size = lim && !withGain ? Number(lim.orig.split(':')[0]) || 0 : getClipSource(c.id)?.size ?? 0;
      const version = lim && withGain ? `|${lim.key}` : '';
      return `${c.id}|${c.trackId}|${c.startTime.toFixed(3)}|${(c.trimStart ?? 0).toFixed(3)}|${(c.trimEnd ?? 0).toFixed(3)}|${withGain ? c.gain ?? 1 : '-'}|${c.mute ? 1 : 0}|${size}${version}`;
    })
    .join('~');
  return `${MEASURE_VERSION}~${band}`;
}

/** O que define o som gravado da banda (não entram os faders: mexer no show não muda a medida). */
export function loudnessSignature(songId: string, clips: AudioClip[], tracks: Pick<Track, 'id' | 'parentId'>[]): string {
  return bandSignature(songId, clips, tracks, true);
}

/** A mesma assinatura sem o ganho dos clipes. */
export function loudnessStructure(songId: string, clips: AudioClip[], tracks: Pick<Track, 'id' | 'parentId'>[]): string {
  return bandSignature(songId, clips, tracks, false);
}

/** A medida da banda que vale agora (o vigia mede de novo quando não vale). */
export function validLoudness(state: LevelState, songId: string): SongLoudness | null {
  const m = state.songLoudness?.[songId];
  return m && m.render === RENDER_VERSION && m.sig === loudnessSignature(songId, state.clips, state.tracks) ? m : null;
}

/**
 * A medida que o IGUALAR usa: a que vale ou, quando só o ganho de clipe mudou desde ela (o Aplicar
 * do Controle de volume, um ajuste de clipe) ou ela é da mixagem anterior, a anterior, até o vigia
 * medir de novo. Sem isso o ajuste da música sumia de uma vez (ganho 1) até a medida nova chegar.
 */
export function usableLoudness(state: LevelState, songId: string): SongLoudness | null {
  const m = state.songLoudness?.[songId];
  if (!m) return null;
  if (m.sig === loudnessSignature(songId, state.clips, state.tracks)) return m;
  return m.struct && m.struct === loudnessStructure(songId, state.clips, state.tracks) ? m : null;
}

/** O IGUALAR desta música está com a medida anterior, esperando a nova (só o ganho mudou). */
export function provisionalLoudness(state: LevelState, songId: string): boolean {
  return !validLoudness(state, songId) && usableLoudness(state, songId) !== null;
}

/** Volume (LUFS) em que a banda de todas as músicas fica: o escolhido, ou o padrão. */
export function levelTarget(state: LevelState): number {
  const v = state.levelMatchLufs;
  return typeof v === 'number' && Number.isFinite(v) ? clampLufs(v) : TARGET_LUFS_DEFAULT;
}

/**
 * Ganho (linear) da banda desta música com o IGUALAR ligado; 1 se desligado ou ainda sem medida.
 * Com só o ganho de clipe mudado desde a medida, segura o ajuste anterior até a nova chegar.
 */
export function songLevelGain(state: LevelState, songId: string): number {
  if (!state.levelMatch) return 1;
  const m = usableLoudness(state, songId);
  if (!m || m.peak <= 0 || !Number.isFinite(m.lufs)) return 1;
  return Math.min(dbToGain(MAX_BOOST_DB), matchGain(m.lufs, m.peak, levelTarget(state), LEVEL_CEILING_DBTP));
}

/**
 * A música não chega ao volume pedido sem passar do teto de pico. Serve só para avisar na tela:
 * ela continua tocando, só que um pouco abaixo das outras.
 */
export function belowTarget(state: LevelState, songId: string): boolean {
  if (!state.levelMatch) return false;
  const m = usableLoudness(state, songId);
  if (!m || m.peak <= 0 || !Number.isFinite(m.lufs)) return false;
  return m.lufs + gainToDb(songLevelGain(state, songId)) < levelTarget(state) - 0.5;
}

export { dbToGain };
export { MAX_BOOST_DB, TARGET_DB_DEFAULT, TARGET_LUFS_DEFAULT, TARGET_LUFS_MAX, TARGET_LUFS_MIN, clampLufs, isFixedLevelTrack, parseTargetLufs } from '@/lib/levelTarget';
