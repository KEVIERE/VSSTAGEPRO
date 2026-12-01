// Corte do silêncio das falas do Maestro por IA (todas as vozes: a do Mac, a de IA do próprio Mac
// e as online). A fala tem de começar JUSTO na linha da grade, junto com o click: o clipe começa
// na amostra em que a palavra começa, sem espaço antes.
//
// O que sai da frente:
//  - silêncio e chiado de fundo;
//  - respiração e estalos fracos antes da palavra;
//  - na contagem, o restinho da palavra anterior ("Um" anasalado que vazava no começo do "Dois").
// O que fica: consoantes fracas de verdade, como o "s" de "Seis"/"Cinco"/"Segura" (chiado com
// muitos cruzamentos por zero) e o "v" de "Vamos" (fraco, mas colado na vogal).
//
// Funções puras (amostras → posições), para testar no Node sem navegador.

/** Janela de análise (5 ms) e passo (1 ms): precisão de 1 ms no ponto de corte. */
const WIN_S = 0.005;
const HOP_S = 0.001;
/** A palavra "pegou" quando passa de 20% do volume máximo da fala. */
const STRONG = 0.2;
/** Som que ainda é fala colada na palavra: 8% do máximo... */
const VOICED = 0.08;
/** ...ou chiado de consoante ("s", "ch", "f"): fraco, mas com muitos cruzamentos por zero. */
const HISS_LEVEL = 0.015;
const HISS_ZCR = 0.2;
/** Buraco de até 20 ms entre a consoante e a vogal não separa a palavra ("s" ... "eis"). */
const MAX_INNER_GAP_S = 0.02;
/** Até onde voltar a partir do ponto forte (o "s" de "Cinco" chega a 160 ms). */
const MAX_BACK_S = 0.3;
/**
 * Palavra solta (contagem): murmúrio fraco (voz entre 8% e 20%, sem ser chiado) antes do ponto forte
 * fica no máximo 30 ms. Na voz Forte ele chegava a 100 ms e o número soava atrasado na grade.
 * O chiado de consoante ("s" de "Seis") continua podendo ir até `MAX_BACK_S`.
 */
const MAX_SOFT_LEAD_S = 0.03;
/** Pausa que separa um pedaço solto da palavra de verdade (só em palavra solta, como na contagem). */
const FRAGMENT_GAP_S = 0.02;
/** Fala comum: pausa máxima entre um começo fraco e o resto ("es" ... "pera"). */
const MAX_LEAD_GAP_S = 0.25;
/** Quanto de voz o começo fraco precisa ter para não ser confundido com estalo ou respiração. */
const MIN_LEAD_VOICED_S = 0.025;
/** No fim: o que ainda conta como som (3% do máximo) e o respiro que fica depois dele. */
const TAIL_LEVEL = 0.03;
const TAIL_KEEP_S = 0.06;
/**
 * Resto no fim: o gerador de voz às vezes começa a repetir a palavra ("Um. U..."), e o corte do arquivo
 * deixa um pedacinho do segundo começo depois de um silêncio. Ele contava como duração da fala, e o
 * número da contagem saía acelerado para caber no tempo. Uma sílaba de verdade ("oi-to") dura mais que
 * isso e a pausa dela é mais curta.
 */
const LEFTOVER_MAX_S = 0.07;
const LEFTOVER_GAP_S = 0.15;
const LEFTOVER_GAP_WORD_S = 0.1;

export interface SpeechTrimOptions {
  /**
   * Uma palavra só (cada número da contagem). Aí tudo o que vem antes de uma pausa e é mais fraco
   * que a palavra sai: é resto da palavra anterior, respiração ou estalo.
   */
  singleWord?: boolean;
}

interface Frame {
  pos: number;
  level: number;
  zcr: number;
}

function analyze(samples: Float32Array, rate: number): { frames: Frame[]; max: number } {
  const win = Math.max(1, Math.round(rate * WIN_S));
  const hop = Math.max(1, Math.round(rate * HOP_S));
  const frames: Frame[] = [];
  let max = 0;
  for (let pos = 0; pos + win <= samples.length; pos += hop) {
    let sum = 0;
    let zc = 0;
    let prev = samples[pos];
    for (let i = pos; i < pos + win; i++) {
      const v = samples[i];
      sum += v * v;
      if ((v >= 0) !== (prev >= 0)) zc++;
      prev = v;
    }
    const level = Math.sqrt(sum / win);
    frames.push({ pos, level, zcr: zc / win });
    if (level > max) max = level;
  }
  return { frames, max };
}

/**
 * Onde a fala começa e termina (em amostras): `start` é a primeira amostra da palavra e `end` o fim
 * com um respiro de 60 ms. Sem som nenhum, devolve o áudio inteiro.
 */
export function speechBounds(samples: Float32Array, rate: number, opts: SpeechTrimOptions = {}): { start: number; end: number } {
  const n = samples.length;
  const { frames, max } = analyze(samples, rate);
  if (frames.length === 0 || max <= 0) return { start: 0, end: n };
  const hopS = Math.max(1, Math.round(rate * HOP_S)) / rate;
  const r = (i: number) => frames[i].level / max;
  const hiss = (i: number) => r(i) >= HISS_LEVEL && frames[i].zcr >= HISS_ZCR;
  const attached = (i: number) => r(i) >= VOICED || hiss(i);

  // Palavra solta: a palavra de verdade é o trecho do volume máximo. O que vem antes dele, depois de
  // uma pausa, é sobra (fim da palavra anterior, respiração, estalo) e sai.
  let floor = 0;
  if (opts.singleWord) {
    let peak = 0;
    for (let i = 1; i < frames.length; i++) if (frames[i].level > frames[peak].level) peak = i;
    let quiet = 0;
    for (let j = peak - 1; j >= 0; j--) {
      if (attached(j)) { quiet = 0; continue; }
      quiet++;
      if (quiet * hopS >= FRAGMENT_GAP_S) {
        // tudo antes desta pausa só sai se for mais fraco que a palavra (nunca corta metade dela)
        let before = 0;
        for (let k = 0; k < j; k++) before = Math.max(before, r(k));
        if (before < 0.6) floor = j + quiet;
        break;
      }
    }
  }

  let strong = -1;
  for (let i = floor; i < frames.length; i++) if (r(i) >= STRONG) { strong = i; break; }
  if (strong < 0) strong = floor;

  // Volta do ponto forte enquanto ainda é a mesma palavra: som de voz (8%+) ou chiado de consoante,
  // atravessando buracos curtos (o "s" de "Seis" e a vogal têm 5 a 10 ms de folga entre eles).
  let first = strong;
  let quiet = 0;
  const maxBack = Math.round(MAX_BACK_S / hopS);
  const maxSoft = Math.round(MAX_SOFT_LEAD_S / hopS);
  for (let j = strong - 1; j >= floor && strong - j <= maxBack; j--) {
    // palavra solta: chiado vale até MAX_BACK_S; murmúrio fraco só até MAX_SOFT_LEAD_S
    if (opts.singleWord && !hiss(j) && attached(j) && strong - j > maxSoft) break;
    if (attached(j)) { first = j; quiet = 0; continue; }
    quiet++;
    if (quiet * hopS > MAX_INNER_GAP_S) break;
  }

  // Frase ou palavra comum: o começo pode ser mais fraco e vir antes de uma pausa curta, como o "es"
  // de "Espera" antes do "p" ou o "Da" de "Da ponte". Se antes da pausa houver voz de verdade, ele
  // fica. Respiração é só chiado e não conta como voz. O número da contagem não passa por aqui.
  if (!opts.singleWord) {
    const maxGap = Math.round(MAX_LEAD_GAP_S / hopS);
    const minVoiced = Math.round(MIN_LEAD_VOICED_S / hopS);
    for (;;) {
      let j = first - 1;
      while (j >= 0 && first - j <= maxGap && r(j) < VOICED) j--;
      if (j < 0 || first - j > maxGap) break;
      let begin = j;
      let voiced = 0;
      let gap = 0;
      for (let k = j; k >= 0; k--) {
        if (attached(k)) {
          begin = k;
          gap = 0;
          if (r(k) >= VOICED && !hiss(k)) voiced++;
        } else if (++gap * hopS > MAX_INNER_GAP_S) break;
      }
      if (voiced < minVoiced) break;
      first = begin;
    }
  }

  // Dentro da janela, a primeira amostra que já é som (1% do pico da fala).
  let peakAbs = 0;
  for (let i = 0; i < n; i++) peakAbs = Math.max(peakAbs, Math.abs(samples[i]));
  const winLen = Math.max(1, Math.round(rate * WIN_S));
  let start = frames[first].pos;
  const stop = Math.min(n, start + winLen);
  while (start < stop && Math.abs(samples[start]) < peakAbs * 0.01) start++;
  if (start >= stop) start = frames[first].pos;

  let last = frames.length - 1;
  const sound = (i: number) => r(i) >= TAIL_LEVEL || hiss(i);
  while (last > first && !sound(last)) last--;
  const gapMin = Math.round((opts.singleWord ? LEFTOVER_GAP_WORD_S : LEFTOVER_GAP_S) / hopS);
  for (;;) {
    let a = last;
    // buraco de até 20 ms não separa o pedacinho
    let hole = 0;
    let j = last;
    while (j > strong && hole * hopS <= MAX_INNER_GAP_S) {
      if (sound(j)) { a = j; hole = 0; } else hole++;
      j--;
    }
    if ((last - a) * hopS > LEFTOVER_MAX_S) break;
    let before = a - 1;
    while (before > strong && !sound(before)) before--;
    if (before <= strong || a - before < gapMin) break;
    last = before;
  }
  const end = Math.min(n, frames[last].pos + winLen + Math.round(rate * TAIL_KEEP_S));
  return { start, end: Math.max(start + 1, end) };
}

/** Envelope do ataque: janela de 10 ms centrada no ponto, passo de 1 ms. */
const ATTACK_WIN_S = 0.01;
/** O ataque da palavra: onde o envelope passa de 50% do maior volume dela. */
const ATTACK_LEVEL = 0.5;

/**
 * Segundos do início do áudio até o ataque da palavra: o primeiro ponto em que o volume (RMS numa
 * janela de 10 ms centrada nele) passa de 50% do volume máximo. Na contagem é esse ponto que tem de
 * cair na batida, não o primeiro murmúrio. Sem som, 0.
 */
export function attackOffset(samples: Float32Array, rate: number): number {
  const n = samples.length;
  if (n === 0 || !(rate > 0)) return 0;
  const half = Math.max(1, Math.round((rate * ATTACK_WIN_S) / 2));
  const hop = Math.max(1, Math.round(rate * HOP_S));
  // soma acumulada dos quadrados: RMS de qualquer janela em O(1)
  const acc = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) acc[i + 1] = acc[i] + samples[i] * samples[i];
  const rms = (c: number) => {
    const a = Math.max(0, c - half);
    const b = Math.min(n, c + half);
    return b > a ? Math.sqrt((acc[b] - acc[a]) / (b - a)) : 0;
  };
  let max = 0;
  for (let c = 0; c < n; c += hop) max = Math.max(max, rms(c));
  if (max <= 0) return 0;
  const limit = max * ATTACK_LEVEL;
  for (let c = 0; c < n; c += hop) if (rms(c) >= limit) return c / rate;
  return 0;
}

/** Mistura os canais em mono (só para a análise). */
export function monoMix(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const n = Math.min(...channels.map((c) => c.length));
  const out = new Float32Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) out[i] += ch[i] / channels.length;
  return out;
}

/**
 * Corta a fala nos limites de `speechBounds` com uma entrada de 1 ms (só para não estalar: a voz
 * entra no volume em que foi gerada). Devolve os canais novos.
 */
export function trimSpeechChannels(channels: Float32Array[], rate: number, opts: SpeechTrimOptions = {}): Float32Array[] {
  const { start, end } = speechBounds(monoMix(channels), rate, opts);
  const fade = Math.max(1, Math.round(rate * 0.001));
  return channels.map((ch) => {
    const out = ch.slice(start, end);
    for (let i = 0; i < Math.min(fade, out.length); i++) out[i] *= (i + 1) / (fade + 1);
    return out;
  });
}
