// Partes de uma música cantada (regiões automáticas), música por música: o refrão é o trecho cuja
// letra volta igual, o solo e as pausas são onde a voz some, o pré-refrão é o que sempre leva ao
// refrão. A IA de estrutura entra como opinião, nunca sozinha: ela foi treinada em pop estrangeiro e
// no sertanejo, no forró e no gospel ao vivo chama quase tudo de refrão.
// Só contas, sem modelo: roda igual em qualquer computador e nos testes do Node.

export interface PartsInput {
  /** Linhas de compasso (s) do trecho com som. */
  edges: number[];
  voice: VoiceTrack;
  /** Volume da banda por compasso (dB). */
  energyDb: number[];
  /** Força de uma borda antes de cada compasso pela harmonia e pelo timbre (desvios da média). */
  novelty: number[];
  /** Semelhança de acordes entre compassos. */
  chords: Float32Array[];
  /** Chance de borda (0 a 1) e de refrão por compasso, da IA; null sem ela. */
  modelEdge: number[] | null;
  modelChorus: number[] | null;
}

/** A voz quadro a quadro: o som de cada sílaba (coeficientes) e o volume (dB). */
export interface VoiceTrack { fps: number; feat: number[][]; db: number[] }

export interface Part { start: number; end: number; name: string }

const SUB = 16;
const SHIFT = 3;

interface VoiceBars {
  /** Quanto a letra de um compasso parece com a do outro (0 a 1). */
  same: Float32Array[];
  /** Parte do compasso em que a voz soa. */
  share: number[];
  /** Volume da voz no compasso (dB). */
  level: number[];
}

/** Compara a letra de todos os compassos entre si, sílaba por sílaba (16 fatias por compasso). */
export function voiceBars(v: VoiceTrack, edges: number[]): VoiceBars {
  const n = edges.length - 1;
  const dim = v.feat[0]?.length ?? 0;
  const X = new Float32Array(n * SUB * dim);
  const db = new Float32Array(n * SUB).fill(-120);
  for (let i = 0; i < n; i++) {
    const w = (edges[i + 1] - edges[i]) / SUB;
    for (let k = 0; k < SUB; k++) {
      const a = Math.max(0, Math.round((edges[i] + k * w) * v.fps));
      const b = Math.min(v.feat.length, Math.max(a + 1, Math.round((edges[i] + (k + 1) * w) * v.fps)));
      if (a >= b) continue;
      const at = (i * SUB + k) * dim;
      let level = 0;
      for (let f = a; f < b; f++) {
        for (let d = 0; d < dim; d++) X[at + d] += v.feat[f][d] / (b - a);
        level += v.db[f] / (b - a);
      }
      db[i * SUB + k] = level;
    }
  }
  const sorted = [...db].sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.9)] ?? -120;
  const on = db.map((d) => (d > ref - 18 ? 1 : 0));
  // o som médio da voz inteira sai da conta: sobra o que muda de uma sílaba para outra
  const mean = new Float64Array(dim), sd = new Float64Array(dim);
  let count = 0;
  for (let s = 0; s < n * SUB; s++) if (on[s]) { count++; for (let d = 0; d < dim; d++) mean[d] += X[s * dim + d]; }
  for (let d = 0; d < dim; d++) mean[d] /= Math.max(1, count);
  for (let s = 0; s < n * SUB; s++) if (on[s]) for (let d = 0; d < dim; d++) sd[d] += (X[s * dim + d] - mean[d]) ** 2;
  for (let d = 0; d < dim; d++) sd[d] = Math.sqrt(sd[d] / Math.max(1, count)) || 1;
  for (let s = 0; s < n * SUB; s++) {
    let norm = 0;
    for (let d = 0; d < dim; d++) {
      const x = on[s] ? (X[s * dim + d] - mean[d]) / sd[d] : 0;
      X[s * dim + d] = x;
      norm += x * x;
    }
    norm = Math.sqrt(norm) || 1;
    for (let d = 0; d < dim; d++) X[s * dim + d] /= norm;
  }
  // Cada volta da letra tem um adiantamento só: quem canta ao vivo adianta ou atrasa um pouco, mas a
  // frase inteira vai junto. Por isso a média de 3 compassos é feita com o mesmo adiantamento.
  const same = Array.from({ length: n }, () => new Float32Array(n));
  const line = new Float32Array(n), seen = new Uint8Array(n);
  for (let lag = 1; lag < n; lag++) {
    for (let shift = -SHIFT; shift <= SHIFT; shift++) {
      for (let i = 0; i + lag < n; i++) {
        let sum = 0, both = 0;
        for (let k = 0; k < SUB; k++) {
          const p = i * SUB + k, q = (i + lag) * SUB + k + shift;
          if (q < 0 || q >= n * SUB || !on[p] || !on[q]) continue;
          let dot = 0;
          for (let d = 0; d < dim; d++) dot += X[p * dim + d] * X[q * dim + d];
          sum += dot;
          both++;
        }
        seen[i] = both >= 4 ? 1 : 0;
        line[i] = both >= 4 ? sum / both : 0;
      }
      for (let i = 0; i + lag < n; i++) {
        let sum = 0, c = 0;
        for (let k = Math.max(0, i - 1); k <= Math.min(n - lag - 1, i + 1); k++) if (seen[k]) { sum += line[k]; c++; }
        const v = c >= 2 && seen[i] ? (0.5 * line[i] + 0.5 * (sum / c)) : c >= 2 ? 0.8 * (sum / c) : 0;
        if (v > same[i][i + lag]) { same[i][i + lag] = v; same[i + lag][i] = v; }
      }
    }
  }
  const share: number[] = [], level: number[] = [];
  for (let i = 0; i < n; i++) {
    let c = 0, p = 0;
    for (let k = 0; k < SUB; k++) { c += on[i * SUB + k]; p += 10 ** (db[i * SUB + k] / 10); }
    share.push(c / SUB);
    level.push(10 * Math.log10(p / SUB + 1e-12));
  }
  return { same, share, level };
}

/** Trecho que volta com a mesma letra: os compassos a..b-1 são os mesmos que a+lag..b-1+lag. */
interface Stripe { a: number; b: number; lag: number; score: number }

function findStripes(same: Float32Array[], barSec: number): Stripe[] {
  const n = same.length;
  const minLen = Math.max(3, Math.round(5.5 / barSec));
  const out: Stripe[] = [];
  for (let lag = 3; lag < n; lag++) {
    const at = (i: number) => (i >= 0 && i + lag < n ? same[i][i + lag] : 0);
    const smooth = at;
    let i = 0;
    while (i + lag < n) {
      if (smooth(i) < 0.4) { i++; continue; }
      let e = i;
      while (e + lag < n && (smooth(e) >= 0.36 || smooth(e + 1) >= 0.4)) e++;
      let a = i, b = e;
      while (a < b && at(a) < 0.36) a++;
      while (b > a && at(b - 1) < 0.36) b--;
      let sum = 0;
      for (let k = a; k < b; k++) sum += at(k);
      const score = b > a ? sum / (b - a) : 0;
      if (b - a >= minLen && score >= 0.45) out.push({ a, b, lag, score });
      i = e + 1;
    }
    // dois pedaços da mesma volta com um trecho mal comparado no meio (respiro, improviso): é uma volta só
    for (let k = out.length - 1; k > 0 && out[k].lag === lag && out[k - 1].lag === lag; k--) {
      const p = out[k - 1], q = out[k];
      const gap = q.a - p.b;
      let sum = 0;
      for (let x = p.b; x < q.a; x++) sum += at(x);
      if (gap > 8 || (gap > 0 && sum / gap < 0.15)) continue;
      out[k - 1] = { a: p.a, b: q.b, lag, score: (p.score * (p.b - p.a) + q.score * (q.b - q.a)) / (p.b - p.a + q.b - q.a) };
      out.splice(k, 1);
    }
  }
  return out;
}

/** Compassos sem voz de verdade (instrumental): 2 seguidos ou mais. Gritos e falas soltas não contam. */
function instrumentalBars(vb: VoiceBars, covered: boolean[], barSec: number): boolean[] {
  const n = vb.share.length;
  const sung = vb.level.filter((_, i) => vb.share[i] >= 0.6).sort((a, b) => a - b);
  const ref = sung.length ? sung[Math.floor(sung.length / 2)] : -120;
  const raw = vb.share.map((s, i) => (!covered[i] || s < 0.2) && (s < 0.3 || vb.level[i] < ref - 7));
  for (let i = 1; i < n - 1; i++) if (!raw[i] && raw[i - 1] && raw[i + 1] && !covered[i] && vb.share[i] < 0.8) raw[i] = true;
  const minLen = Math.max(2, Math.round(3.4 / barSec));
  const out = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n;) {
    if (!raw[i]) { i++; continue; }
    let e = i;
    while (e < n && raw[e]) e++;
    if (e - i >= minLen || i === 0 || e === n) for (let k = i; k < e; k++) out[k] = true;
    i = e;
  }
  return out;
}

const LENGTH: Record<number, number> = { 2: -0.9, 3: -0.8, 4: 0.1, 5: -0.7, 6: 0, 7: -0.6, 8: 0.6, 10: -0.3, 12: 0.1, 14: -0.4, 16: 0.5, 18: -0.5, 20: -0.3, 24: -0.1, 32: -0.2 };

/** Divide um trecho cantado em frases: bordas fortes e tamanhos comuns. */
function split(a: number, b: number, strength: number[]): number[] {
  const n = b - a;
  const best = new Array(n + 1).fill(-Infinity), from = new Array(n + 1).fill(0);
  best[0] = 0;
  for (let e = 1; e <= n; e++) {
    for (let len = 1; len <= Math.min(36, e); len++) {
      if (best[e - len] === -Infinity || (len < 2 && n > 1)) continue;
      const edge = e === len || e === n;
      const base = LENGTH[len] ?? -0.9;
      const v = best[e - len] + (edge ? Math.max(base, -0.4) : base) + (e < n ? strength[a + e] - 0.9 : 0);
      if (v > best[e]) { best[e] = v; from[e] = e - len; }
    }
  }
  if (best[n] === -Infinity) return [a, b];
  const cuts = [b];
  for (let e = n; e > 0; e = from[e]) cuts.push(a + from[e]);
  return cuts.reverse();
}

const mean = (v: number[], a: number, b: number) => {
  let s = 0;
  for (let i = a; i < b; i++) s += v[i];
  return b > a ? s / (b - a) : 0;
};

interface Seg { a: number; b: number; inst: boolean; group: number; name: string }

/** Compasso longo (BPM marcado pela metade): a conta usa meio compasso, e a borda volta para a linha. */
const LONG_BAR = 3;

export function findParts(input: PartsInput): Part[] {
  const n = input.edges.length - 1;
  const barSec = (input.edges[n] - input.edges[0]) / n;
  if (barSec <= LONG_BAR) return partsByBar(input);
  const half: number[] = [];
  for (let i = 0; i < n; i++) half.push(input.edges[i], (input.edges[i] + input.edges[i + 1]) / 2);
  half.push(input.edges[n]);
  const twice = (v: number[]) => v.flatMap((x) => [x, x]);
  const parts = partsByBar({
    edges: half,
    voice: input.voice,
    energyDb: twice(input.energyDb),
    novelty: input.novelty.slice(0, n).flatMap((x) => [x, -1]),
    chords: twice(input.energyDb).map((_, i, all) => Float32Array.from(all, (__, j) => input.chords[i >> 1][j >> 1])),
    modelEdge: input.modelEdge && input.modelEdge.flatMap((x) => [x, 0]),
    modelChorus: input.modelChorus && twice(input.modelChorus),
  });
  const out: Part[] = [];
  for (const p of parts) {
    const start = out.length ? out[out.length - 1].end : Math.round(p.start / 2);
    const end = p === parts[parts.length - 1] ? n : Math.round(p.end / 2);
    if (end > start) out.push({ start, end, name: p.name });
  }
  // as que ficaram vizinhas de mesmo nome viram uma só
  return out.reduce<Part[]>((list, p) => {
    const prev = list[list.length - 1];
    if (prev && prev.name === p.name) prev.end = p.end;
    else list.push(p);
    return list;
  }, []);
}

function partsByBar(input: PartsInput): Part[] {
  const { edges } = input;
  const n = edges.length - 1;
  const barSec = (edges[n] - edges[0]) / n;
  const vb = voiceBars(input.voice, edges);
  const stripes = findStripes(vb.same, barSec);
  const covered = new Array<boolean>(n).fill(false);
  for (const s of stripes) for (let i = s.a; i < s.b; i++) { covered[i] = true; covered[i + s.lag] = true; }
  const inst = instrumentalBars(vb, covered, barSec);

  // força de cada borda: onde uma repetição começa ou acaba, o que a IA ouviu e a harmonia
  const strength = new Array(n + 1).fill(0);
  const rep = new Array(n + 1).fill(0);
  for (const s of stripes) {
    const w = Math.min(1, (s.b - s.a) / 6) * Math.min(1, (s.score - 0.3) / 0.3);
    for (const at of [s.a, s.a + s.lag]) rep[at] += w;
    for (const at of [s.b, s.b + s.lag]) rep[at] += 0.7 * w;
  }
  const edgeTop = input.modelEdge ? Math.max(0.12, ...input.modelEdge.slice(2, n - 1)) : 1;
  // o ponto em que a repetição começa pode escapar por um compasso (a frase entra antes da barra)
  const near = rep.map((v, i) => Math.max(v, ...[rep[i - 1] ?? 0, rep[i + 1] ?? 0].map((x) => (x < 0.7 ? 0.6 * x : 0))));
  for (let i = 1; i < n; i++) {
    strength[i] = 1.6 * Math.min(1.6, near[i]) + (input.modelEdge ? 1.1 * Math.min(1, input.modelEdge[i] / edgeTop) : 0) + 0.3 * Math.max(-1, Math.min(2.5, input.novelty[i]));
  }

  // trechos instrumentais cortam a música; o resto é dividido em frases
  const cutAll = (): Seg[] => {
    const out: Seg[] = [];
    for (let i = 0; i < n;) {
      let e = i;
      while (e < n && inst[e] === inst[i]) e++;
      if (inst[i]) out.push({ a: i, b: e, inst: true, group: -1, name: '' });
      else {
        const cuts = split(i, e, strength);
        for (let k = 0; k + 1 < cuts.length; k++) out.push({ a: cuts[k], b: cuts[k + 1], inst: false, group: -1, name: '' });
      }
      i = e;
    }
    return out;
  };
  // a divisão achada numa volta vale para as outras voltas da mesma letra
  const found = new Set(cutAll().map((s) => s.a));
  const extra = new Array(n + 1).fill(0);
  for (const s of stripes) {
    for (const c of found) {
      if (c > s.a + 1 && c < s.b - 1) extra[c + s.lag] = Math.max(extra[c + s.lag], 1.2);
      if (c - s.lag > s.a + 1 && c - s.lag < s.b - 1) extra[c - s.lag] = Math.max(extra[c - s.lag], 1.2);
    }
  }
  for (let i = 1; i < n; i++) strength[i] += found.has(i) ? 0 : extra[i];
  const segs = cutAll();
  nameParts(segs, stripes, vb, input, covered, barSec);
  return join(segs);
}

/** Parte do trecho mais curto que volta, com a mesma letra, dentro do outro. */
function overlap(x: Seg, y: Seg, stripes: Stripe[]): number {
  const [p, q] = x.a < y.a ? [x, y] : [y, x];
  let best = 0;
  for (const s of stripes) {
    const a = Math.max(s.a, p.a, q.a - s.lag), b = Math.min(s.b, p.b, q.b - s.lag);
    best = Math.max(best, (b - a) / Math.min(p.b - p.a, q.b - q.a));
  }
  return Math.max(0, best);
}

function nameParts(segs: Seg[], stripes: Stripe[], vb: VoiceBars, input: PartsInput, covered: boolean[], barSec: number): void {
  const sung = segs.filter((s) => !s.inst);
  // mesma parte = mesma letra
  let groups = 0;
  for (const s of sung) {
    const twin = sung.filter((o) => o.group >= 0 && o !== s).map((o) => ({ o, v: overlap(s, o, stripes) })).sort((p, q) => q.v - p.v)[0];
    // um pedaço de 1 ou 2 compassos é curto demais para dizer que a letra é a mesma
    s.group = twin && twin.v >= 0.55 && Math.min(s.b - s.a, twin.o.b - twin.o.a) >= 3 ? twin.o.group : groups++;
  }
  const eAll = input.energyDb.filter((_, i) => vb.share[i] >= 0.5);
  const eMean = eAll.reduce((a, b) => a + b, 0) / Math.max(1, eAll.length);
  const eSd = Math.sqrt(eAll.reduce((a, b) => a + (b - eMean) ** 2, 0) / Math.max(1, eAll.length)) || 1;
  const chorusTop = input.modelChorus ? Math.max(0.05, ...sung.map((s) => mean(input.modelChorus!, s.a, s.b))) : 1;
  const score = new Map<number, number>();
  const members = (g: number) => sung.filter((s) => s.group === g);
  for (let g = 0; g < groups; g++) {
    const m = members(g);
    const bars = m.reduce((t, s) => t + s.b - s.a, 0);
    const energy = m.reduce((t, s) => t + mean(input.energyDb, s.a, s.b) * (s.b - s.a), 0) / bars;
    const model = input.modelChorus ? m.reduce((t, s) => t + mean(input.modelChorus!, s.a, s.b) * (s.b - s.a), 0) / bars / chorusTop : 0.5;
    // o refrão fecha a volta: depois dele vem instrumental, o fim ou ele mesmo
    let closes = 0;
    for (const s of m) {
      const next = segs[segs.indexOf(s) + 1];
      if (!next || next.inst || next.group === g) closes++;
    }
    // quantas vezes cada compasso volta (refrão dobrado conta como mais voltas)
    let turns = 0;
    for (const st of stripes) for (const s of m) turns += Math.max(0, Math.min(st.b, s.b) - Math.max(st.a, s.a)) + Math.max(0, Math.min(st.b + st.lag, s.b) - Math.max(st.a + st.lag, s.a));
    turns /= bars;
    const opens = m.some((s) => s === sung[0]) ? 0.8 : 0;
    score.set(g, 0.7 * Math.min(4, turns) + 2.4 * model + 0.5 * Math.max(-1.5, Math.min(1.5, (energy - eMean) / eSd)) + 0.5 * (closes / m.length) - opens + (bars * barSec < 7 ? -1 : 0));
  }
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]);
  const chorus = ranked[0]?.[0] ?? -1;
  for (const s of sung) if (s.group === chorus) s.name = 'Refrão';
  // O refrão inteiro, quando ele saiu repartido: o pedaço colado que a IA também ouve como refrão, e o
  // que só aparece logo depois dele, toda vez, com a mesma letra.
  const heard = (list: Seg[]) => {
    if (!input.modelChorus) return 0;
    let t = 0, c = 0;
    for (const s of list) { t += mean(input.modelChorus, s.a, s.b) * (s.b - s.a); c += s.b - s.a; }
    return t / Math.max(1, c);
  };
  const at = (s: Seg) => segs.indexOf(s);
  for (let pass = 0; pass < 3; pass++) {
    const ref = heard(sung.filter((s) => s.name === 'Refrão'));
    for (let g = 0; g < groups; g++) {
      const m = members(g);
      if (m.some((s) => s.name)) continue;
      const beside = m.filter((s) => segs[at(s) - 1]?.name === 'Refrão' || segs[at(s) + 1]?.name === 'Refrão').length;
      const h = heard(m);
      const follows = m.length >= 2 && h >= 0.3 * ref && m.every((s) => segs[at(s) - 1]?.name === 'Refrão');
      // o que vem antes e volta menos vezes que o refrão é o pré-refrão, não um pedaço dele
      const runs = segs.filter((s, i) => s.name === 'Refrão' && segs[i - 1]?.name !== 'Refrão').length;
      const onlyBefore = m.every((s) => segs[at(s) - 1]?.name !== 'Refrão');
      if (onlyBefore && m.length < runs) continue;
      // sem se repetir, só vale se ao menos parte dele volta: logo depois do refrão a IA ouve refrão
      // também no improviso e na fala do cantor
      const back = m.length >= 2 ? h >= Math.max(0.33, 0.65 * ref) : h >= 0.9 * ref && covered.slice(m[0].a, m[0].b).filter(Boolean).length > 0.5 * (m[0].b - m[0].a);
      if (follows || (beside >= 0.6 * m.length && back)) for (const s of m) s.name = 'Refrão';
    }
  }
  // primeira metade do refrão: vem colada antes dele toda vez, tantas vezes quanto ele, e antes dela há
  // outra parte que volta menos (o pré-refrão de verdade, que a última volta costuma pular)
  for (let g = 0; g < groups; g++) {
    const m = members(g);
    if (m.some((s) => s.name) || m.length < 2) continue;
    const leads = m.filter((s) => segs[segs.indexOf(s) + 1]?.name === 'Refrão').length;
    const before = m.map((s) => segs[segs.indexOf(s) - 1]).filter((p) => p && !p.inst && !p.name);
    if (leads === m.length && m.length >= 3 && before.some((p) => members(p.group).length >= 2 && members(p.group).length < m.length)) for (const s of m) s.name = 'Refrão';
  }

  // o resto de uma volta do refrão (a última frase, o improviso, a primeira linha): canta a letra dele
  for (let pass = 0; pass < 2; pass++) {
    segs.forEach((s, i) => {
      if (s.inst || s.name) return;
      const prev = segs[i - 1]?.name === 'Refrão', next = segs[i + 1]?.name === 'Refrão';
      const need = prev && next ? 0.4 : prev || next ? 0.6 : heard([s]) >= 0.5 * heard(sung.filter((x) => x.name === 'Refrão')) ? 0.6 : 2;
      if (segs.some((o) => o.name === 'Refrão' && o.b - o.a >= 3 && overlap(s, o, stripes) * Math.min(1, (o.b - o.a) / (s.b - s.a)) >= need)) s.name = 'Refrão';
    });
  }

  // pré-refrão: o que vem colado antes do refrão, com outra parte cantada antes dele na primeira volta
  const firstChorus = segs.findIndex((s) => s.name === 'Refrão');
  const preGroups = new Set<number>();
  for (const s of sung) {
    const i = segs.indexOf(s);
    if (s.name || segs[i + 1]?.name !== 'Refrão') continue;
    const firstTurn = i < firstChorus;
    const prev = segs[i - 1];
    const before = prev && !prev.inst && prev.name !== 'Refrão';
    const repeated = members(s.group).length > 1;
    const grows = mean(input.energyDb, s.a, s.b) > (before ? mean(input.energyDb, prev.a, prev.b) : eMean - 99) + 0.8;
    if (before && (repeated || grows || (s.b - s.a) * barSec <= 16) && (firstTurn || repeated || grows)) preGroups.add(s.group);
  }
  for (const s of sung) if (!s.name && preGroups.has(s.group)) s.name = 'Pré-refrão';

  // verso: o que se canta antes do primeiro refrão e o que volta com a mesma letra ou os mesmos acordes
  const verses = sung.filter((s) => !s.name && segs.indexOf(s) < firstChorus);
  for (const s of verses) s.name = 'Verso';
  let choruses = 0;
  segs.forEach((s, i) => {
    if (s.name === 'Refrão' && segs[i - 1]?.name !== 'Refrão') choruses++;
    if (s.inst || s.name) return;
    const next = segs[i + 1];
    const likeVerse = verses.some((v) => v.group === s.group || chordLike(input.chords, s, v));
    const toPre = next?.name === 'Pré-refrão';
    s.name = choruses >= 2 && !toPre && !likeVerse ? 'Ponte' : 'Verso';
  });

  // grito, fala ou improviso entre o refrão e a próxima volta: não é verso, é o instrumental
  // (um compasso de sobra da repetição vizinha não conta)
  const free = (s: Seg) => { let c = 0; for (let i = s.a; i < s.b; i++) if (!covered[i]) c++; return c / (s.b - s.a); };
  segs.forEach((s, i) => {
    if (s.inst || s.name === 'Refrão' || free(s) < 0.5 || members(s.group).length > 1) return;
    const prev = segs[i - 1], next = segs[i + 1];
    const besideInst = (prev?.inst ?? false) || (next?.inst ?? false);
    const len = (s.b - s.a) * barSec;
    let back = i - 1;
    while (back >= 0 && segs[back].inst) back--;
    const afterChorus = back >= 0 && segs[back].name === 'Refrão';
    const backToStart = !!next && !next.inst && members(next.group).length > 1;
    if (afterChorus && next && len <= 10 && (besideInst || backToStart)) s.inst = true;
    else if (besideInst && s.b - s.a <= 1) s.inst = true;
  });
  // depois do último refrão não volta mais nada: é o final
  const lastChorus = segs.map((s) => s.name).lastIndexOf('Refrão');
  if (choruses >= 2) for (let i = lastChorus + 1; i < segs.length; i++) if (segs[i].inst || free(segs[i]) >= 0.5 || (segs[i].b - segs[i].a) * barSec < 12) segs[i].name = 'Final';

  // sem voz: antes de cantar é intro, depois de cantar é final, no meio é solo
  const firstSung = segs.findIndex((s) => !s.inst);
  let lastSung = -1;
  segs.forEach((s, i) => { if (!s.inst && s.name !== 'Final') lastSung = i; });
  const chorusAt = segs.findIndex((s) => s.name === 'Refrão');
  segs.forEach((s, i) => {
    if (!s.inst || s.name === 'Final') return;
    // respiro no meio do verso, antes do primeiro refrão, não é solo
    const quiet = mean(vb.share, s.a, s.b) < 0.15 && (s.b - s.a) * barSec >= 6;
    if (i > firstSung && i < chorusAt && !quiet) s.name = segs[i - 1].name || 'Verso';
    else s.name = i < firstSung ? 'Intro' : i > lastSung ? 'Final' : 'Solo';
  });
}

/** Mesma sequência de acordes (o começo de um trecho contra o do outro). */
function chordLike(C: Float32Array[], x: Seg, y: Seg): boolean {
  const m = Math.min(x.b - x.a, y.b - y.a);
  let best = -1;
  for (let shift = 0; shift + m <= y.b - y.a; shift++) {
    let s = 0;
    for (let k = 0; k < m; k++) s += C[x.a + k][y.a + shift + k];
    best = Math.max(best, s / m);
  }
  return best > 0.6;
}

/** Vizinhas de mesmo nome viram uma só; pausa curta no meio da mesma parte não separa. */
function join(segs: Seg[]): Part[] {
  const out: Part[] = [];
  for (const s of segs) {
    const prev = out[out.length - 1];
    if (prev && prev.name === s.name) prev.end = s.b;
    else out.push({ start: s.a, end: s.b, name: s.name });
  }
  return out;
}
