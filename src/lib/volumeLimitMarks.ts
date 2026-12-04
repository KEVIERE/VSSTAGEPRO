// Marca do limitador do Controle de volume dentro do clipe (`clip.volumeLimit`): o áudio que toca é
// uma versão, o original × a envoltória de redução de cada unidade que precisou limitar. O original
// fica guardado (pela identidade do conteúdo) e a versão tem uma chave que depende só do original e
// das envoltórias: a mesma conta dá a mesma chave em qualquer máquina, e desfazer volta à chave de
// antes (o áudio de antes). Sem dependências: o volumeMatch, o store e os testes usam direto.

/** Onde a envoltória de uma unidade cai no arquivo do clipe: [taxa, quadro do plano, quadro do arquivo, quadros]. */
export type LimitMap = [number, number, number, number];

export interface VolumeLimitUnitMark {
  /** Chave da envoltória (a redução do limitador, por bloco, na linha do tempo da música). */
  env: string;
  /** Maior redução do limitador nesta música (dB, positivo). */
  maxDb: number;
  /** Alvo aplicado (LUFS). */
  target: number;
  /** A pessoa pediu "IGUALAR MESMO ASSIM": a redução passou do teto. */
  forced?: boolean;
  /** Ficou abaixo do alvo por causa do teto da redução (dB). */
  shortDb?: number;
  /** Segundos da música onde fica o trecho mais alto (o pico que pediu a redução). */
  peakAt?: number;
  /**
   * Pico real da saída logo depois de aplicar (dBTP). Serve para conferir se a música ainda está
   * como ficou (o ganho ou o resto da pasta podem ter mudado depois); marcas antigas não têm.
   */
  peakDb?: number;
  map: LimitMap;
}

export interface VolumeLimitMark {
  /** Identidade do conteúdo do arquivo original ("tamanho:impressão"). */
  orig: string;
  /** Chave da versão: o original com as envoltórias de todas as unidades. */
  key: string;
  units: Record<string, VolumeLimitUnitMark>;
  /** Picos da onda do original: voltam para o clipe quando o limitador sai. */
  origPeaks?: number[];
}

/** Hash curto de um texto (dois FNV-1a de 32 bits), o mesmo em qualquer máquina. */
export function limitHash(s: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x6b43a9b5;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** Chave da versão: o original e, em ordem fixa, cada unidade com a envoltória e onde ela cai. */
export function versionKeyOf(orig: string, units: Record<string, Pick<VolumeLimitUnitMark, 'env' | 'map'>>): string {
  const parts = [orig];
  for (const u of Object.keys(units).sort()) parts.push(`${u}:${units[u].env}:${units[u].map.join(',')}`);
  return `v${limitHash(parts.join('|'))}`;
}

/** A marca sem estas unidades (null: sem nenhuma). Sem unidade nenhuma, o clipe volta ao original. */
export function limitWithout(limit: VolumeLimitMark | undefined, unitIds: ReadonlyArray<string> | null): VolumeLimitMark | undefined {
  if (!limit) return undefined;
  if (unitIds === null) return undefined;
  if (!unitIds.some((u) => u in limit.units)) return limit;
  const units: Record<string, VolumeLimitUnitMark> = {};
  for (const [u, m] of Object.entries(limit.units)) if (!unitIds.includes(u)) units[u] = m;
  if (Object.keys(units).length === 0) return undefined;
  return { ...limit, key: versionKeyOf(limit.orig, units), units };
}

/** A marca com a unidade trocada (null tira a unidade). `origPeaks`: os picos do original, na primeira vez. */
export function limitWith(
  limit: VolumeLimitMark | undefined,
  orig: string,
  unitId: string,
  mark: VolumeLimitUnitMark | null,
  origPeaks?: number[],
): VolumeLimitMark | undefined {
  const units: Record<string, VolumeLimitUnitMark> = { ...(limit?.units ?? {}) };
  if (mark) units[unitId] = mark;
  else delete units[unitId];
  if (Object.keys(units).length === 0) return undefined;
  const base = limit?.orig ?? orig;
  const peaks = limit ? limit.origPeaks : origPeaks;
  return { orig: base, key: versionKeyOf(base, units), units, ...(peaks ? { origPeaks: peaks } : {}) };
}

/**
 * Identidade do áudio "sem a redução desta unidade" de um clipe: o original quando só esta unidade
 * limitou; o original com as outras envoltórias (uma identidade virtual) quando outras também
 * limitaram; null quando o clipe não tem limitador (vale o arquivo de agora).
 */
export function unitInputIdOf(limit: VolumeLimitMark | undefined, unitId: string): string | null {
  if (!limit) return null;
  const others: Record<string, VolumeLimitUnitMark> = {};
  for (const [u, m] of Object.entries(limit.units)) if (u !== unitId) others[u] = m;
  if (Object.keys(others).length === 0) return limit.orig;
  return `cvx:${versionKeyOf(limit.orig, others)}`;
}
