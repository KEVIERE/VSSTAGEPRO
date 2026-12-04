// Ganho do Controle de volume por trilha, guardado dentro do ganho do clipe.
// `clip.gain` continua sendo o único ganho que o motor e a exportação leem (clipGainFor, antes da
// rota para a saída da placa). Duas marcas dizem de onde ele veio:
//  - `volumeBase`: o ganho que a pessoa tinha antes do primeiro ajuste do Controle de volume;
//  - `volumeUnits`: o fator de cada unidade que mexeu no clipe (a pasta, ou uma filha no modo
//    "só esta"), um por unidade, sem acumular.
// gain = volumeBase × fatores. Voltar ao original grava volumeBase de volta (o mesmo número, sem
// conta). Desfazer uma unidade só refaz a conta com as outras: o ajuste da pasta não some quando a
// filha volta ao original.
// Ajuste manual do ganho apaga as marcas: o ganho novo passa a ser o original. Marca que não bate
// com o ganho (alguém mexeu no ganho sem passar por aqui) não vale: o ganho atual é o original.
// Com o limitador (volumeLimiterRun), o fator é gravado inteiro (withUnitFactorSet, sem o teto de
// 4x) e o áudio do clipe vira uma versão com os picos segurados (`volumeLimit`): voltar ao original
// tira as duas coisas juntas.
// Sem dependências de navegador: o store usa e os testes rodam direto no Node.
import { limitWithout, type VolumeLimitMark } from './volumeLimitMarks.ts';

/** Até onde o Controle de volume sobe o ganho de um clipe (4x = +12 dB), o mesmo do ganho manual. */
export const CLIP_GAIN_MAX = 4;
/**
 * Teto do ganho com o limitador: o ganho vai inteiro, de qualquer tamanho (o limitador segura os
 * picos). +64 dB fica só como limite de segurança contra conta errada.
 */
export const CV_GAIN_MAX = Math.pow(10, 64 / 20);
/** Fator que conta como 1 (nenhum ajuste). */
const UNIT_EPS = 1e-9;
/** Diferença relativa aceita entre o ganho e base × fatores (arredondamento do float). */
const MARK_TOLERANCE = 1e-9;

export interface VolumeMarks {
  volumeBase?: number;
  volumeUnits?: Record<string, number>;
}

type GainClip = { id: string; gain?: number; volumeLimit?: VolumeLimitMark; waveformPeaks?: number[] } & VolumeMarks;

const positive = (v: unknown): v is number => typeof v === 'number' && v > 0 && Number.isFinite(v);

/** Produto dos fatores, sempre na mesma ordem (o mesmo número em qualquer máquina). */
function productOf(units: Record<string, number>, except?: string): number {
  let p = 1;
  for (const k of Object.keys(units).sort()) if (k !== except) p *= units[k];
  return p;
}

/** As marcas do clipe, quando valem: base e fatores positivos, e o ganho igual a base × fatores. */
export function marksOf(clip: { gain?: number } & VolumeMarks): { base: number; units: Record<string, number> } | null {
  const base = clip.volumeBase;
  const raw = clip.volumeUnits;
  if (!positive(base) || !raw || typeof raw !== 'object') return null;
  const units: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) if (positive(v)) units[k] = v;
  if (Object.keys(units).length === 0) return null;
  const gain = clip.gain ?? 1;
  const expected = base * productOf(units);
  if (!(Math.abs(gain - expected) <= MARK_TOLERANCE * Math.max(gain, expected))) return null;
  return { base, units };
}

/** O clipe tem ajuste do Controle de volume. */
export const hasVolumeMarks = (clip: { gain?: number } & VolumeMarks) => marksOf(clip) !== null;

/** Ganho do clipe sem o que o Controle de volume colocou (o "original"). */
export function baseGainOf(clip: { gain?: number } & VolumeMarks): number {
  return marksOf(clip)?.base ?? clip.gain ?? 1;
}

/** Fator que uma unidade colocou no clipe (1: nenhum). */
export function unitFactorOf(clip: { gain?: number } & VolumeMarks, unitId: string): number {
  return marksOf(clip)?.units[unitId] ?? 1;
}

/** Tudo o que o Controle de volume colocou no clipe (produto dos fatores; 1: nada). */
export function volumeFactorOf(clip: { gain?: number } & VolumeMarks): number {
  const m = marksOf(clip);
  return m ? productOf(m.units) : 1;
}

/**
 * Teto do ganho que o Controle de volume pode deixar no clipe: 4x, ou o original quando ele já
 * passa disso (o Normalizar chega a +24 dB): o original nunca é cortado.
 */
export function gainCeilingOf(clip: { gain?: number } & VolumeMarks): number {
  return Math.max(CLIP_GAIN_MAX, baseGainOf(clip));
}

/** Quanto o clipe ainda pode subir (multiplicador), até o teto. 0 quando o ganho é 0. */
export function boostRoomOf(clip: { gain?: number } & VolumeMarks): number {
  const g = clip.gain ?? 1;
  return g > 0 ? gainCeilingOf(clip) / g : 0;
}

/** Sem as marcas (o ganho fica como está). */
export function stripVolumeMarks<T extends VolumeMarks>(clip: T): T {
  if (clip.volumeBase === undefined && clip.volumeUnits === undefined) return clip;
  const next = { ...clip };
  delete next.volumeBase;
  delete next.volumeUnits;
  return next;
}

/** O clipe com estes fatores: sem nenhum, o ganho volta a ser exatamente a base. */
function withMarks<T extends GainClip>(clip: T, base: number, units: Record<string, number>): T {
  const kept: Record<string, number> = {};
  for (const k of Object.keys(units).sort()) if (Math.abs(units[k] - 1) > UNIT_EPS) kept[k] = units[k];
  const next = stripVolumeMarks({ ...clip });
  if (Object.keys(kept).length === 0) {
    next.gain = base;
  } else {
    next.gain = base * productOf(kept);
    next.volumeBase = base;
    next.volumeUnits = kept;
  }
  const same = next.gain === clip.gain
    && next.volumeBase === clip.volumeBase
    && JSON.stringify(next.volumeUnits ?? null) === JSON.stringify(clip.volumeUnits ?? null);
  return same ? clip : next;
}

/**
 * O fator da unidade multiplicado por `k` (relativo ao som de agora). A subida para no teto do
 * ganho do clipe; a descida não tem limite. Clipe com ganho 0 não muda (não há o que subir).
 */
export function withUnitFactor<T extends GainClip>(clip: T, unitId: string, k: number): T {
  if (!positive(k)) return clip;
  const gainNow = clip.gain ?? 1;
  if (!(gainNow > 0)) return clip;
  const m = marksOf(clip);
  const base = m ? m.base : gainNow;
  const units = { ...(m?.units ?? {}) };
  const others = productOf(units, unitId);
  const mineNow = units[unitId] ?? 1;
  let mine = mineNow * k;
  const ceiling = Math.max(CLIP_GAIN_MAX, base);
  if (k > 1 && base * others * mine > ceiling) mine = Math.max(mineNow, ceiling / (base * others));
  units[unitId] = mine;
  return withMarks(clip, base, units);
}

/**
 * Tira o ajuste destas unidades (null: de todas). Sem nenhum, volta exatamente ao original. O
 * limitador delas sai junto: o áudio volta ao original (ou à versão só com as outras unidades).
 */
export function withoutUnits<T extends GainClip>(clip: T, unitIds: ReadonlyArray<string> | null): T {
  const m = marksOf(clip);
  let next: T;
  if (!m) next = stripVolumeMarks(clip);
  else if (unitIds === null) next = withMarks(clip, m.base, {});
  else {
    const units = { ...m.units };
    for (const id of unitIds) delete units[id];
    next = withMarks(clip, m.base, units);
  }
  return withoutLimitOf(next, unitIds);
}

/** O clipe sem o limitador destas unidades (null: de todas). Nada a tirar: o mesmo clipe. */
function withoutLimitOf<T extends GainClip>(clip: T, unitIds: ReadonlyArray<string> | null): T {
  if (!clip.volumeLimit) return clip;
  const limit = limitWithout(clip.volumeLimit, unitIds);
  if (limit === clip.volumeLimit) return clip;
  const next = { ...clip };
  if (limit) next.volumeLimit = limit;
  else {
    // de volta ao arquivo original: a onda dele volta junto
    const peaks = clip.volumeLimit.origPeaks;
    delete next.volumeLimit;
    if (peaks && peaks.length) next.waveformPeaks = peaks;
  }
  return next;
}

/**
 * O fator da unidade passa a ser exatamente `k` (absoluto: sobre o original e as outras unidades),
 * sem o teto de 4x: com o limitador segurando os picos, o ganho vai inteiro, para subir ou descer.
 * Clipe com ganho 0 não muda (não há o que subir).
 */
export function withUnitFactorSet<T extends GainClip>(clip: T, unitId: string, k: number): T {
  if (!positive(k)) return clip;
  const gainNow = clip.gain ?? 1;
  if (!(gainNow > 0)) return clip;
  const m = marksOf(clip);
  const base = m ? m.base : gainNow;
  const units = { ...(m?.units ?? {}) };
  const cap = CV_GAIN_MAX / (base * productOf(units, unitId));
  units[unitId] = k <= cap ? k : cap;
  return withMarks(clip, base, units);
}

/** Uma mudança do Controle de volume com limitador num clipe. */
export interface VolumeTargetChange {
  clipId: string;
  /** Fator absoluto da unidade (null: o ganho não muda). */
  factor: number | null;
  /** O limitador do clipe depois (null: sem limitador, o arquivo original; ausente: não muda). */
  limit?: VolumeLimitMark | null;
  /** Picos da onda do áudio novo. */
  peaks?: number[];
}

function sameLimit(a: VolumeLimitMark | undefined, b: VolumeLimitMark | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.key === b.key && a.orig === b.orig && JSON.stringify(a.units) === JSON.stringify(b.units);
}

/**
 * Aplica o alvo com limitador numa mudança só (um passo no Desfazer): o fator absoluto da unidade,
 * o limitador (a versão do áudio) e a onda de cada clipe. Saindo o limitador, a onda do original
 * volta. Nada mudou: devolve a mesma lista.
 */
export function applyVolumeTargetChanges<T extends GainClip>(clips: T[], unitId: string, changes: ReadonlyArray<VolumeTargetChange>): T[] {
  const byId = new Map(changes.map((c) => [c.clipId, c]));
  let changed = false;
  const next = clips.map((c) => {
    const ch = byId.get(c.id);
    if (!ch) return c;
    let out = ch.factor !== null ? withUnitFactorSet(c, unitId, ch.factor) : c;
    if (ch.limit !== undefined) {
      const was = out.volumeLimit;
      const now = ch.limit ?? undefined;
      if (!sameLimit(was, now)) {
        out = { ...out };
        if (now) out.volumeLimit = now;
        else {
          delete out.volumeLimit;
          if (!ch.peaks && was?.origPeaks?.length) out.waveformPeaks = was.origPeaks;
        }
      }
    }
    if (ch.peaks && ch.peaks.length && out.waveformPeaks !== ch.peaks) out = { ...out, waveformPeaks: ch.peaks };
    if (out !== c) changed = true;
    return out;
  });
  return changed ? next : clips;
}

/** Grava o fator absoluto da unidade em cada clipe pedido. Nada mudou: devolve a mesma lista. */
export function applyUnitFactorsAbsolute<T extends GainClip>(
  clips: T[],
  unitId: string,
  entries: ReadonlyArray<{ clipId: string; factor: number }>,
): T[] {
  const byId = new Map(entries.map((e) => [e.clipId, e.factor]));
  let changed = false;
  const next = clips.map((c) => {
    const k = byId.get(c.id);
    if (k === undefined) return c;
    const out = withUnitFactorSet(c, unitId, k);
    if (out !== c) changed = true;
    return out;
  });
  return changed ? next : clips;
}

/** Ajuste manual do ganho: grava o valor e o Controle de volume deixa de valer neste clipe. */
export function withManualGain<T extends VolumeMarks & { gain?: number }>(clip: T, gain: number): T {
  return stripVolumeMarks({ ...clip, gain });
}

/**
 * Mudança qualquer num clipe (updateClip, updateClips). Ganho novo sem as marcas junto é ajuste
 * manual (o Masterizar com IA, por exemplo, volta o ganho a 1): as marcas saem.
 */
export function patchClip<T extends VolumeMarks & { gain?: number }>(clip: T, patch: Partial<T>): T {
  const next = { ...clip, ...patch };
  if ('gain' in patch && !('volumeBase' in patch) && !('volumeUnits' in patch)) return stripVolumeMarks(next);
  return next;
}

/** Aplica os fatores da unidade numa lista de clipes. Nada mudou: devolve a mesma lista. */
export function applyVolumeFactors<T extends GainClip>(
  clips: T[],
  unitId: string,
  entries: ReadonlyArray<{ clipId: string; factor: number }>,
): T[] {
  const byId = new Map(entries.map((e) => [e.clipId, e.factor]));
  let changed = false;
  const next = clips.map((c) => {
    const k = byId.get(c.id);
    if (k === undefined) return c;
    const out = withUnitFactor(c, unitId, k);
    if (out !== c) changed = true;
    return out;
  });
  return changed ? next : clips;
}

/** Tira o ajuste das unidades (null: de todas) nos clipes pedidos. Nada mudou: a mesma lista. */
export function clearVolumeUnitsInClips<T extends GainClip>(
  clips: T[],
  clipIds: ReadonlyArray<string>,
  unitIds: ReadonlyArray<string> | null,
): T[] {
  const ids = new Set(clipIds);
  let changed = false;
  const next = clips.map((c) => {
    if (!ids.has(c.id)) return c;
    const out = withoutUnits(c, unitIds);
    if (out !== c) changed = true;
    return out;
  });
  return changed ? next : clips;
}
