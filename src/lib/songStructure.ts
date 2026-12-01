// Regiões automáticas: a estrutura da música (intro, verso, pré-refrão, refrão, ponte, solo, final),
// medida compasso por compasso e com as bordas cravadas nas linhas de compasso da grade.
// Só contas em JS, sem modelo e sem internet: roda igual em qualquer computador.
// Caminhos relativos com extensão: os testes rodam este módulo direto no Node.
import { spectralFeatures } from './tempoMap.ts';
import { beatSpans, type GridTempo } from './grid.ts';
import { presetColor } from './regions.ts';
import { findParts } from './songParts.ts';

export interface StructureSection {
  /** Primeiro compasso (índice em `edges`). */
  startBar: number;
  /** Compasso onde a próxima seção começa (exclusivo). */
  endBar: number;
  name: string;
}

export interface StructureInput {
  mono: Float32Array;
  sampleRate: number;
  /** Linhas de compasso, em segundos: compasso i vai de edges[i] a edges[i + 1]. */
  edges: number[];
  /** Faixa de voz (mesma régua e taxa da mistura). Sem ela, o solo não é reconhecido. */
  voice?: Float32Array | null;
  /** Grupo Solos do VS (mesma régua e taxa): tocando sem voz, é solo. */
  solos?: Float32Array | null;
  /** O que a IA de estrutura ouviu (desktop/structureReader.py). Sem ela, só as contas daqui. */
  model?: StructureModel | null;
}

/** Saída do leitor de estrutura: quadro a quadro, a chance de borda e de cada tipo de parte. */
export interface StructureModel {
  fps: number;
  labels: string[];
  /** Chance (0 a 1) de uma parte começar em cada quadro. */
  section: number[];
  /** Por quadro, a chance de cada rótulo em `labels`. */
  function: number[][];
  /** Volume médio da voz por quadro (a voz separada pela IA ou a faixa de voz do VS). */
  vocals?: number[];
  /** O som da voz quadro a quadro (coeficientes, vezes 10) e o volume dela (dB), para achar a letra que volta. */
  voiceFps?: number;
  voiceFeat?: number[][];
  voiceDb?: number[];
}

/**
 * Linhas de compasso da grade entre 0 e `duration`, em ordem. Só entram compassos inteiros:
 * a última linha é o fim do último compasso que cabe na música. É daqui que saem as bordas.
 */
export function songBarEdges(tempo: GridTempo, duration: number): number[] {
  const out: number[] = [];
  const limit = duration + 0.02;
  for (const s of beatSpans(tempo)) {
    const from = Math.max(s.firstBeat, Math.ceil(-s.start / s.beat - 1e-9));
    const to = Math.min(s.lastBeat, Math.floor((limit - s.start) / s.beat + 1e-9));
    for (let k = from; k <= to; k++) {
      if ((((k - s.pickup) % s.perBar) + s.perBar) % s.perBar !== 0) continue;
      const t = s.start + k * s.beat;
      if (t < -1e-9 || t > limit) continue;
      out.push(Math.max(0, t));
    }
  }
  out.sort((a, b) => a - b);
  const edges: number[] = [];
  for (const t of out) if (!edges.length || t - edges[edges.length - 1] > 1e-6) edges.push(t);
  return edges;
}

// ---------- Medidas por compasso ----------

interface BarFeatures {
  chroma: Float32Array[];
  timbre: Float32Array[];
  energyDb: number[];
  voiceDb: number[] | null;
}

function rmsDb(x: Float32Array, a: number, b: number): number {
  const s = Math.max(0, Math.floor(a)), e = Math.min(x.length, Math.floor(b));
  if (e <= s) return -120;
  let sum = 0;
  for (let i = s; i < e; i++) sum += x[i] * x[i];
  return 10 * Math.log10(sum / (e - s) + 1e-12);
}

function dct(bands: Float32Array, count: number): Float32Array {
  const n = bands.length, out = new Float32Array(count);
  for (let k = 1; k <= count; k++) {
    let v = 0;
    for (let i = 0; i < n; i++) v += bands[i] * Math.cos((Math.PI * k * (i + 0.5)) / n);
    out[k - 1] = v;
  }
  return out;
}

function barFeatures(input: StructureInput): BarFeatures {
  const { mono, sampleRate: sr, edges } = input;
  const spec = spectralFeatures(mono, sr);
  const nBars = edges.length - 1;
  const chroma: Float32Array[] = [], timbre: Float32Array[] = [], energyDb: number[] = [];
  const voiceDb: number[] | null = input.voice ? [] : null;
  for (let i = 0; i < nBars; i++) {
    const a = edges[i], b = edges[i + 1];
    const fa = Math.max(0, Math.round(a * spec.fps)), fb = Math.min(spec.chroma.length, Math.max(fa + 1, Math.round(b * spec.fps)));
    const c = new Float32Array(12), bands = new Float32Array(24);
    for (let f = fa; f < fb; f++) {
      for (let k = 0; k < 12; k++) c[k] += spec.chroma[f]?.[k] ?? 0;
      for (let k = 0; k < 24; k++) bands[k] += spec.bands[f]?.[k] ?? 0;
    }
    const frames = Math.max(1, fb - fa);
    let sum = 0;
    for (let k = 0; k < 12; k++) sum += c[k];
    for (let k = 0; k < 12; k++) c[k] = sum > 0 ? c[k] / sum : 0;
    for (let k = 0; k < 24; k++) bands[k] /= frames;
    chroma.push(c);
    timbre.push(dct(bands, 12));
    energyDb.push(rmsDb(mono, a * sr, b * sr));
    if (voiceDb && input.voice) voiceDb.push(rmsDb(input.voice, a * sr, b * sr));
  }
  return { chroma, timbre, energyDb, voiceDb };
}

/** Tira a média da música (o que todo compasso tem em comum, como o tom) e iguala a escala de cada número. */
function centered(vs: Float32Array[], scale: boolean): Float32Array[] {
  const n = vs.length, d = vs[0]?.length ?? 0;
  const mean = new Float64Array(d), sd = new Float64Array(d);
  for (const v of vs) for (let k = 0; k < d; k++) mean[k] += v[k] / n;
  for (const v of vs) for (let k = 0; k < d; k++) sd[k] += (v[k] - mean[k]) ** 2 / n;
  return vs.map((v) => {
    const o = new Float32Array(d);
    for (let k = 0; k < d; k++) o[k] = (v[k] - mean[k]) / (scale ? Math.sqrt(sd[k]) || 1 : 1);
    return o;
  });
}

function cosSim(a: Float32Array, b: Float32Array): number {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x > 0 && y > 0 ? d / Math.sqrt(x * y) : 0;
}

function simMatrix(vs: Float32Array[]): Float32Array[] {
  const n = vs.length;
  const M = Array.from({ length: n }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      const v = cosSim(vs[i], vs[j]);
      M[i][j] = v; M[j][i] = v;
    }
  }
  return M;
}

/** Quanto cada compasso parece com cada outro: harmonia (acordes), timbre e os dois juntos. */
function similarity(chroma: Float32Array[], timbre: Float32Array[]): { S: Float32Array[]; C: Float32Array[]; T: Float32Array[] } {
  const C = simMatrix(centered(chroma, false)), T = simMatrix(centered(timbre, true));
  const S = C.map((row, i) => row.map((v, j) => 0.6 * v + 0.4 * T[i][j]));
  return { S, C, T };
}

// ---------- Onde uma seção vira outra ----------

function checkerboard(S: Float32Array[], i: number, w: number): number {
  const n = S.length;
  const a0 = Math.max(0, i - w), b1 = Math.min(n, i + w);
  let within = 0, wc = 0, cross = 0, cc = 0;
  for (let a = a0; a < b1; a++) {
    for (let b = a + 1; b < b1; b++) {
      const sameSide = (a < i) === (b < i);
      if (sameSide) { within += S[a][b]; wc++; } else { cross += S[a][b]; cc++; }
    }
  }
  return (wc ? within / wc : 0) - (cc ? cross / cc : 0);
}

function meanOf(v: number[], a: number, b: number): number {
  const s = Math.max(0, a), e = Math.min(v.length, b);
  if (e <= s) return 0;
  let sum = 0;
  for (let i = s; i < e; i++) sum += v[i];
  return sum / (e - s);
}

/** Força de uma borda antes de cada compasso (índice 1..n-1), já em desvios da média. */
function boundaryStrength(S: Float32Array[], energyDb: number[], voiced: number[] | null): number[] {
  const n = S.length;
  const raw = new Array(n + 1).fill(0);
  for (let i = 1; i < n; i++) {
    const harm = checkerboard(S, i, 4) + 0.5 * checkerboard(S, i, 8);
    const energy = Math.min(1.5, Math.abs(meanOf(energyDb, i, i + 2) - meanOf(energyDb, i - 2, i)) / 6);
    const voice = voiced ? Math.abs(meanOf(voiced, i, i + 2) - meanOf(voiced, i - 2, i)) : 0;
    raw[i] = harm + 0.5 * energy + 0.5 * voice;
  }
  const inner = raw.slice(1, n);
  const m = inner.reduce((a, b) => a + b, 0) / Math.max(1, inner.length);
  const sd = Math.sqrt(inner.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, inner.length)) || 1;
  return raw.map((v, i) => (i > 0 && i < n ? (v - m) / sd : 0));
}

// Frases de 8 compassos são as mais comuns; 4 e 16 vêm logo depois. Cada seção já paga um custo,
// para a música não virar uma fileira de pedacinhos.
const LENGTH_SCORE: Record<number, number> = { 2: -0.6, 4: 0.1, 6: -0.5, 8: 0.6, 12: -0.1, 16: 0.2, 24: -0.4, 32: -0.6 };
const MAX_SECTION = 32;

function lengthScore(len: number, edge: boolean): number {
  const base = LENGTH_SCORE[len] ?? -1.2;
  // a primeira e a última seção (intro e final) podem ter qualquer tamanho
  return edge && len <= 16 ? Math.max(base, -0.4) : base;
}

/** Melhor divisão dos compassos em seções: bordas fortes e frases de tamanho comum. */
function segment(strength: number[], n: number): number[] {
  const best = new Array(n + 1).fill(-Infinity);
  const from = new Array(n + 1).fill(0);
  best[0] = 0;
  for (let b = 1; b <= n; b++) {
    for (let len = 1; len <= Math.min(MAX_SECTION, b); len++) {
      const a = b - len;
      if (best[a] === -Infinity) continue;
      const edge = a === 0 || b === n;
      if (len < 2) continue;
      const v = best[a] + lengthScore(len, edge) + (b < n ? strength[b] : 0);
      if (v > best[b]) { best[b] = v; from[b] = a; }
    }
  }
  const cuts: number[] = [n];
  for (let b = n; b > 0; b = from[b]) cuts.push(from[b]);
  return cuts.reverse();
}

// ---------- Quais seções se repetem ----------

interface SimSet { C: Float32Array[]; T: Float32Array[] }

/** Média compasso a compasso, com a segunda seção adiantada ou atrasada `shift` compassos. */
function aligned(M: Float32Array[], a: [number, number], b: [number, number], shift: number): number {
  const m = Math.min(a[1] - a[0], b[1] - b[0]);
  let sum = 0, c = 0;
  for (let k = 0; k < m; k++) {
    const j = b[0] + k + shift;
    if (j < 0 || j >= M.length) continue;
    sum += M[a[0] + k][j]; c++;
  }
  return c ? sum / c : -1;
}

/**
 * Quanto duas seções são a mesma parte: pesa a sequência de acordes (o arranjo muda de uma volta
 * para outra, os acordes não). Uma borda que caiu um compasso fora não esconde a repetição.
 */
function sectionSim(sim: SimSet, a: [number, number], b: [number, number]): number {
  const one = (x: [number, number], y: [number, number]) => {
    let best = -Infinity;
    for (const shift of [-1, 0, 1]) best = Math.max(best, 0.8 * aligned(sim.C, x, y, shift) + 0.2 * aligned(sim.T, x, y, shift));
    return best;
  };
  const la = a[1] - a[0], lb = b[1] - b[0], m = Math.min(la, lb);
  const v = Math.max(one(a, b), one(b, a));
  return Math.abs(la - lb) > m ? v - 0.15 : v;
}

/**
 * Agrupa as seções que são a mesma parte. Dois grupos só se juntam quando, na média, todos os
 * membros de um parecem com todos do outro: uma parte parecida com duas não emenda as duas.
 */
function clusters(sim: SimSet, secs: Array<[number, number]>): number[] {
  const n = secs.length;
  const P = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const all: number[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const v = sectionSim(sim, secs[i], secs[j]);
      P[i][j] = v; P[j][i] = v;
      all.push(v);
    }
  }
  const groups = secs.map((_, i) => [i]);
  if (!all.length) return secs.map((_, i) => i);
  const m = all.reduce((a, b) => a + b, 0) / all.length;
  const sd = Math.sqrt(all.reduce((a, b) => a + (b - m) ** 2, 0) / all.length);
  const thr = Math.max(0.5, Math.min(0.75, m + 1.0 * sd));
  const link = (a: number[], b: number[]) => {
    let sum = 0;
    for (const i of a) for (const j of b) sum += P[i][j];
    return sum / (a.length * b.length);
  };
  for (;;) {
    let best = -Infinity, bi = -1, bj = -1;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const v = link(groups[i], groups[j]);
        if (v > best) { best = v; bi = i; bj = j; }
      }
    }
    if (best < thr) break;
    groups[bi].push(...groups[bj]);
    groups.splice(bj, 1);
  }
  const out = new Array<number>(n).fill(0);
  groups.forEach((g, k) => { for (const i of g) out[i] = k; });
  return out;
}

// ---------- Nomes ----------

const VERSE = 'Verso';

/**
 * Estrutura da música, do primeiro ao último compasso com som. Sem compassos suficientes, nada.
 * A primeira seção é a intro e a última o final; o grupo que mais se repete e soa mais forte é o
 * refrão; o trecho curto entre o verso e o refrão é o pré-refrão; o trecho sem voz é o solo; a seção
 * que não se repete depois do primeiro refrão é a ponte. Versos saem numerados (Verso 1, Verso 2...).
 */
export function analyzeStructure(input: StructureInput): StructureSection[] {
  const nBars = input.edges.length - 1;
  if (nBars < 4 || input.mono.length < input.sampleRate) return [];
  if (input.model && input.model.section.length > 0) return analyzeWithModel(input);
  const fx = barFeatures(input);

  // compassos em silêncio no começo e no fim ficam fora
  const peak = Math.max(...fx.energyDb);
  const loud = (i: number) => fx.energyDb[i] > peak - 40;
  let first = 0, last = nBars - 1;
  while (first < nBars && !loud(first)) first++;
  while (last > first && !loud(last)) last--;
  const n = last - first + 1;
  if (n < 4) return [];

  const pick = <T>(v: T[]) => v.slice(first, last + 1);
  const { S, C, T } = similarity(pick(fx.chroma), pick(fx.timbre));
  const energy = pick(fx.energyDb);

  // voz: compasso cantado é o que chega perto do volume forte da própria faixa de voz
  let voiced: number[] | null = null;
  if (fx.voiceDb) {
    const v = pick(fx.voiceDb);
    const sorted = [...v].sort((a, b) => a - b);
    const ref = sorted[Math.floor(sorted.length * 0.9)] ?? -120;
    if (ref > -60) voiced = v.map((d) => (d > ref - 15 ? 1 : 0));
  }

  const strength = boundaryStrength(S, energy, voiced);
  const cuts = segment(strength, n);
  const secs: Array<[number, number]> = [];
  for (let i = 0; i + 1 < cuts.length; i++) secs.push([cuts[i], cuts[i + 1]]);
  const group = clusters({ C, T }, secs);

  const names = nameByRepetition(secs, group, energy, voiced);
  return finishSections(secs, group, names, first);
}

/** Nomes pela repetição: o que mais volta e soa mais forte é o refrão, e assim por diante. */
function nameByRepetition(secs: Array<[number, number]>, group: number[], energy: number[], voiced: number[] | null): string[] {
  const count = new Map<number, number>();
  for (const g of group) count.set(g, (count.get(g) ?? 0) + 1);
  const secEnergy = secs.map(([a, b]) => meanOf(energy, a, b));
  const eMean = secEnergy.reduce((a, b) => a + b, 0) / secEnergy.length;
  const eSd = Math.sqrt(secEnergy.reduce((a, b) => a + (b - eMean) ** 2, 0) / secEnergy.length) || 1;
  const eZ = secEnergy.map((e) => (e - eMean) / eSd);
  const voicedShare = secs.map(([a, b]) => (voiced ? meanOf(voiced, a, b) : 1));

  const names: string[] = new Array(secs.length).fill('');
  const lastIdx = secs.length - 1;
  // abre cantando e a mesma parte volta depois: não é intro, é uma parte da música
  const opensSung = voiced !== null && voicedShare[0] >= 0.5 && (count.get(group[0]) ?? 0) > 1;
  if (!opensSung) names[0] = 'Intro';
  if (lastIdx > 0) names[lastIdx] = 'Final';
  const middle = secs.map((_, i) => i).filter((i) => !names[i]);

  // refrão: o grupo que mais se repete no meio da música, desempatado pela força
  const midCount = new Map<number, number>();
  for (const i of middle) midCount.set(group[i], (midCount.get(group[i]) ?? 0) + 1);
  let chorus: number | null = null, chorusScore = -Infinity;
  for (const [g, c] of midCount) {
    if (c < 2) continue;
    const members = middle.filter((i) => group[i] === g);
    const score = c + members.reduce((s, i) => s + eZ[i], 0) / members.length;
    if (score > chorusScore) { chorusScore = score; chorus = g; }
  }
  if (chorus === null && middle.length) {
    const loudest = middle.reduce((b, i) => (eZ[i] > eZ[b] ? i : b), middle[0]);
    chorus = group[loudest];
  }
  for (const i of middle) if (group[i] === chorus) names[i] = 'Refrão';
  // a segunda metade do refrão: parte curta que só aparece logo depois do refrão, toda vez
  const after = new Map<number, number[]>();
  for (const i of middle) if (!names[i]) after.set(group[i], [...(after.get(group[i]) ?? []), i]);
  for (const members of after.values()) {
    const tail = members.length >= 2 && members.every((i) => names[i - 1] === 'Refrão' && secs[i][1] - secs[i][0] <= 8);
    if (tail) for (const i of members) names[i] = 'Refrão';
  }

  // solo: trecho do meio sem voz (só com a faixa de voz)
  if (voiced) for (const i of middle) if (voicedShare[i] < 0.25 && secs[i][1] - secs[i][0] >= 2) names[i] = 'Solo';

  // pré-refrão: trecho curto logo antes do refrão, depois de outra parte que não é a intro
  for (const i of middle) {
    if (names[i]) continue;
    const len = secs[i][1] - secs[i][0];
    const prev = i - 1;
    if (names[i + 1] === 'Refrão' && len <= 8 && prev >= 0 && !names[prev] && group[prev] !== group[i]) names[i] = 'Pré-refrão';
  }

  const firstChorus = names.indexOf('Refrão');
  const verseGroups = new Set<number>();
  for (const i of middle) {
    if (names[i]) continue;
    if (firstChorus < 0 || i < firstChorus) { names[i] = VERSE; verseGroups.add(group[i]); }
  }
  for (const i of middle) {
    if (names[i]) continue;
    const repeated = (count.get(group[i]) ?? 0) > 1;
    names[i] = verseGroups.has(group[i]) || repeated ? VERSE : 'Ponte';
  }

  return names;
}

/** Junta vizinhas de mesmo nome, numera os versos e devolve os compassos na régua da música. */
function finishSections(secs: Array<[number, number]>, group: number[], names: string[], first: number): StructureSection[] {
  // seções vizinhas com o mesmo nome viram uma só (um refrão de 16 que saiu como 8 + 8)
  // (só junta partes diferentes quando a soma ainda é uma frase curta, para o verso não virar a música toda)
  const merged: Array<StructureSection & { groups: Set<number> }> = [];
  secs.forEach(([a, b], i) => {
    const prev = merged[merged.length - 1];
    const sameGroup = prev?.groups.has(group[i]);
    if (prev && prev.name === names[i] && (sameGroup || b + first - prev.startBar <= 16)) {
      prev.endBar = b + first;
      prev.groups.add(group[i]);
    } else merged.push({ startBar: a + first, endBar: b + first, name: names[i], groups: new Set([group[i]]) });
  });
  let verse = 0;
  for (const s of merged) if (s.name === VERSE) s.name = `${VERSE} ${++verse}`;
  return merged.map(({ startBar, endBar, name }) => ({ startBar, endBar, name }));
}

// ---------- Com a IA de estrutura ----------
// A IA (All-In-One, desktop/structureReader.py) diz onde as partes mudam e o tipo de cada trecho.
// Aqui as bordas vão para a linha de compasso mais provável e os nomes ganham o que só o VS sabe:
// onde a voz canta, onde o grupo Solos toca e quais partes se repetem.

const MODEL_NAME: Record<string, string> = {
  intro: 'Intro', outro: 'Final', verse: VERSE, chorus: 'Refrão', bridge: 'Ponte', solo: 'Solo', inst: 'Solo', break: 'Ponte',
};

function frames(m: StructureModel, a: number, b: number): [number, number] {
  const fa = Math.max(0, Math.floor(a * m.fps));
  return [fa, Math.min(m.section.length, Math.max(fa + 1, Math.ceil(b * m.fps)))];
}

/** Volume (dB) por compasso de uma série por quadro da IA. */
function framesDb(m: StructureModel, v: number[], edges: number[], i: number): number {
  const [a, b] = frames(m, edges[i], edges[i + 1]);
  let sum = 0;
  for (let f = a; f < b; f++) sum += v[f] ?? 0;
  return 20 * Math.log10(sum / Math.max(1, b - a) + 1e-9);
}

/** 1 nos compassos em que a faixa toca perto do volume forte dela; null se ela quase não toca. */
function activeBars(db: number[], below: number): number[] | null {
  const sorted = [...db].sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.9)] ?? -120;
  if (ref < -50) return null;
  return db.map((d) => (d > ref - below ? 1 : 0));
}

function analyzeWithModel(input: StructureInput): StructureSection[] {
  const m = input.model as StructureModel;
  const { edges, sampleRate: sr } = input;
  const nBars = edges.length - 1;
  const fx = barFeatures(input);

  const peak = Math.max(...fx.energyDb);
  const loud = (i: number) => fx.energyDb[i] > peak - 40;
  let first = 0, last = nBars - 1;
  while (first < nBars && !loud(first)) first++;
  while (last > first && !loud(last)) last--;
  const n = last - first + 1;
  if (n < 4) return [];
  const pick = <T>(v: T[]) => v.slice(first, last + 1);
  const { S, C, T } = similarity(pick(fx.chroma), pick(fx.timbre));
  const energy = pick(fx.energyDb);

  // onde canta: a voz que a IA separou (ou a faixa de voz do VS)
  const voiceDb = m.vocals?.length ? pick(edges.slice(0, -1).map((_, i) => framesDb(m, m.vocals as number[], edges, i))) : null;
  const voiced = voiceDb ? activeBars(voiceDb, 15) : null;
  // onde o grupo Solos toca
  const solosDb = input.solos ? pick(edges.slice(0, -1).map((_, i) => rmsDb(input.solos as Float32Array, edges[i] * sr, edges[i + 1] * sr))) : null;
  const solos = solosDb ? activeBars(solosDb, 12) : null;

  // borda: o pico da IA até meio compasso antes ou depois da linha, mais a mudança de acordes e timbre.
  // Sem nenhum pico claro (música sem voz, a IA se perde), valem só as contas daqui.
  const novelty = boundaryStrength(S, energy, voiced);
  const modelHears = Math.max(...m.section) > 0.3;
  // música cantada: as partes saem da letra que volta, das pausas da voz e da harmonia
  if (m.voiceFeat?.length && m.voiceDb?.length && m.voiceFps && voiced && meanOf(voiced, 0, n) > 0.2) {
    const own = edges.slice(first, last + 2);
    const chorusAt = m.labels.indexOf('chorus');
    const perBar = (f: (a: number, b: number) => number) => own.slice(0, -1).map((e, i) => f(e, own[i + 1]));
    const parts = findParts({
      edges: own,
      voice: { fps: m.voiceFps, feat: m.voiceFeat, db: m.voiceDb },
      energyDb: energy,
      novelty,
      chords: C,
      modelEdge: perBar((a, b) => {
        const half = (b - a) / 2;
        const [fa, fb] = frames(m, Math.max(0, a - half), a + half);
        let p = 0;
        for (let f = fa; f < fb; f++) p = Math.max(p, m.section[f] ?? 0);
        return p;
      }),
      modelChorus: chorusAt < 0 ? null : perBar((a, b) => {
        const [fa, fb] = frames(m, a, b);
        let sum = 0;
        for (let f = fa; f < fb; f++) sum += m.function[f]?.[chorusAt] ?? 0;
        return sum / Math.max(1, fb - fa);
      }),
    });
    let verse = 0;
    return parts.map((p) => ({ startBar: p.start + first, endBar: p.end + first, name: p.name === VERSE ? `${VERSE} ${++verse}` : p.name }));
  }
  const strength = new Array(n + 1).fill(0);
  for (let i = 1; i < n; i++) {
    const at = first + i;
    const half = (edges[at + 1] - edges[at - 1]) / 4;
    const [a, b] = frames(m, edges[at] - half, edges[at] + half);
    let p = 0;
    for (let f = a; f < b; f++) p = Math.max(p, m.section[f] ?? 0);
    // o grupo Solos entrando ou saindo também marca troca de parte
    const solo = solos ? Math.abs(meanOf(solos, i, i + 2) - meanOf(solos, i - 2, i)) : 0;
    strength[i] = (modelHears ? 4 * (p - 0.3) + 0.3 * novelty[i] : novelty[i]) + 1.2 * solo;
  }
  const cuts = segment(strength, n);
  let secs: Array<[number, number]> = [];
  for (let i = 0; i + 1 < cuts.length; i++) secs.push([cuts[i], cuts[i + 1]]);
  // pedaço de até 2 compassos no meio não é parte: vai para a vizinha mais parecida
  for (let i = 1; i < secs.length - 1; i++) {
    if (secs[i][1] - secs[i][0] > 2) continue;
    const toPrev = sectionSim({ C, T }, secs[i - 1], secs[i]) >= sectionSim({ C, T }, secs[i], secs[i + 1]);
    if (toPrev) secs[i - 1] = [secs[i - 1][0], secs[i][1]];
    else secs[i + 1] = [secs[i][0], secs[i + 1][1]];
    secs = secs.filter((_, k) => k !== i);
    i--;
  }
  const group = clusters({ C, T }, secs);
  const voicedShare = secs.map(([a, b]) => (voiced ? meanOf(voiced, a, b) : 0));
  // volume da voz em cada trecho, comparado com o volume de quando ela canta de verdade
  const secVoiceDb = secs.map(([a, b]) => (voiceDb ? meanOf(voiceDb, a, b) : -120));
  const sungLevels = secVoiceDb.filter((_, i) => voicedShare[i] >= 0.5).sort((a, b) => a - b);
  const sungRef = sungLevels.length ? sungLevels[Math.floor(sungLevels.length / 2)] : -120;
  const solosShare = secs.map(([a, b]) => (solos ? meanOf(solos, a, b) : 0));
  const sung = modelHears && voiced !== null && meanOf(voiced, 0, n) > 0.2;

  // o tipo que a IA deu a cada trecho (média do trecho; início e fim da música não contam)
  const kind = secs.map(([a, b]) => {
    const [fa, fb] = frames(m, edges[a + first], edges[b + first]);
    let best = '', top = -1;
    m.labels.forEach((label, k) => {
      if (!MODEL_NAME[label]) return;
      let sum = 0;
      for (let f = fa; f < fb; f++) sum += m.function[f]?.[k] ?? 0;
      if (sum > top) { top = sum; best = label; }
    });
    return best;
  });

  let names: string[];
  if (sung) {
    names = kind.map((k) => MODEL_NAME[k] ?? VERSE);
    const lastIdx = secs.length - 1;
    // antes da primeira voz é intro; depois da última, final
    const firstSung = voicedShare.findIndex((v) => v >= 0.5);
    let lastSung = -1;
    voicedShare.forEach((v, i) => { if (v >= 0.5) lastSung = i; });
    names = names.map((name, i) => {
      if (i === 0 || (firstSung >= 0 && i < firstSung)) return 'Intro';
      if (i === lastIdx || (lastSung >= 0 && i > lastSung)) return 'Final';
      if ((name === 'Intro' || name === 'Final') && voicedShare[i] >= 0.5) return VERSE;
      if ((name === 'Intro' || name === 'Final')) return 'Solo';
      // a IA chama de solo, mas a voz canta o trecho todo: é parte cantada
      if (name === 'Solo' && voicedShare[i] >= 0.6) return VERSE;
      return name;
    });
  } else {
    // sem voz, a IA acha que tudo é instrumental (chama metade da música de solo): os nomes vêm da
    // repetição, e o solo só do grupo Solos, logo abaixo
    names = nameByRepetition(secs, group, energy, null);
  }

  // o grupo Solos tocando com a voz bem mais baixa (ou calada) é solo; na intro e no final, não
  names = names.map((name, i) => {
    if (name === 'Intro' || name === 'Final') return name;
    const quiet = !sung || voicedShare[i] < 0.3 || secVoiceDb[i] < sungRef - 4;
    if (solosShare[i] >= 0.5 && quiet) return 'Solo';
    return name;
  });

  // pré-refrão: o trecho de verso logo antes do refrão, com outra melodia que o verso de antes
  for (let i = 1; i < secs.length - 1; i++) {
    if (names[i] !== VERSE || names[i + 1] !== 'Refrão' || secs[i][1] - secs[i][0] > 8) continue;
    const prev = i - 1;
    if (names[prev] === VERSE && group[prev] !== group[i]) names[i] = 'Pré-refrão';
  }
  // e o mesmo trecho quando volta, mesmo que a IA tenha chamado de outra coisa
  const preGroups = new Set(secs.map((_, i) => i).filter((i) => names[i] === 'Pré-refrão').map((i) => group[i]));
  for (let i = 1; i < secs.length - 1; i++) {
    const beforeChorusOrSolo = names[i + 1] === 'Refrão' || names[i + 1] === 'Solo';
    if (preGroups.has(group[i]) && beforeChorusOrSolo && secs[i][1] - secs[i][0] <= 8 && names[i] !== 'Solo') names[i] = 'Pré-refrão';
  }
  return finishSections(secs, group, names, first);
}

/** Regiões prontas para a timeline: bordas nas linhas de compasso, cor de cada parte, loop desligado. */
export function sectionsToRegions(sections: StructureSection[], edges: number[]): Array<{ name: string; start: number; end: number; color: string; loop: false }> {
  return sections
    .filter((s) => s.endBar > s.startBar && s.startBar >= 0 && s.endBar < edges.length)
    .map((s) => ({ name: s.name, start: edges[s.startBar], end: edges[s.endBar], color: presetColor(s.name) ?? '#f2f2f7', loop: false as const }));
}
