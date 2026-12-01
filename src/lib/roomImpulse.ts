// Resposta de uma sala de gravação de bateria (o que um par de microfones a uns 3 m da bateria ouve de
// um estalo em cada peça). Método das imagens: cada parede espelha a fonte; o atraso vem da distância e a
// perda vem do material, por faixa de frequência. As imagens são embaralhadas alguns centímetros, porque
// uma caixa perfeita soa metálica (eco que zumbe) e nenhuma sala de verdade é uma caixa perfeita.
// Sem arquivo e sem dependência: a mesma sala sai igual em qualquer computador.

export interface RoomShape {
  /** Largura, profundidade e altura (m). */
  size: [number, number, number];
  /** Tempo de queda de 60 dB (s) em 125, 250, 500, 1k, 2k, 4k e 8 kHz. */
  rt60: [number, number, number, number, number, number, number];
  /** Distância dos microfones até a bateria e abertura do par (m). */
  micDistance: number;
  micSpread: number;
}

export type RoomId = 'seca' | 'viva' | 'grande';

export const ROOMS: Record<RoomId, RoomShape> = {
  seca: { size: [5.4, 4.6, 2.9], rt60: [0.34, 0.32, 0.3, 0.29, 0.28, 0.25, 0.2], micDistance: 1.9, micSpread: 1.8 },
  viva: { size: [7.4, 6.1, 3.7], rt60: [0.62, 0.64, 0.68, 0.7, 0.66, 0.54, 0.38], micDistance: 2.8, micSpread: 2.6 },
  grande: { size: [11.5, 8.7, 5.2], rt60: [1.05, 1.1, 1.15, 1.15, 1.05, 0.85, 0.55], micDistance: 4, micSpread: 3.4 },
};

/** Onde cada peça fica, em relação ao centro da bateria: lado, frente/fundo e altura (m). */
export const PIECE_AT: Record<'bumbo' | 'caixa' | 'tons' | 'pratos', [number, number, number]> = {
  bumbo: [0, 0.25, 0.35],
  caixa: [-0.3, 0, 0.75],
  tons: [0.2, 0.1, 0.8],
  pratos: [0.1, -0.05, 1.35],
};

/** Quanto de cada peça vai para a sala: o bumbo fica atrás, a caixa e os pratos aparecem. */
export const PIECE_SEND: Record<keyof typeof PIECE_AT, number> = { bumbo: 0.4, caixa: 1.35, tons: 0.95, pratos: 1.25 };

const BANDS = [125, 250, 500, 1000, 2000, 4000, 8000];
const SOUND = 343;
/** Absorção do ar (dB por metro) em cada faixa. */
const AIR_DB = [0.0004, 0.001, 0.002, 0.0045, 0.009, 0.028, 0.09];

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Passa-baixa de 12 dB por oitava, ida e volta (sem atraso de fase), no lugar. */
function lowpassZero(x: Float32Array, rate: number, hz: number): Float32Array {
  const w = Math.tan((Math.PI * Math.min(hz, rate * 0.49)) / rate);
  const k = 1 / (1 + Math.SQRT2 * w + w * w);
  const b0 = w * w * k, a1 = 2 * (w * w - 1) * k, a2 = (1 - Math.SQRT2 * w + w * w) * k;
  const out = Float32Array.from(x);
  for (let pass = 0; pass < 2; pass++) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let n = 0; n < out.length; n++) {
      const i = pass ? out.length - 1 - n : n;
      const v = out[i];
      const y = b0 * (v + 2 * x1 + x2) - a1 * y1 - a2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = y;
      out[i] = y;
    }
  }
  return out;
}

/** Os dois microfones (esquerdo e direito) ouvindo uma peça nesta sala. */
export function roomImpulse(room: RoomShape, piece: keyof typeof PIECE_AT, rate: number, seed = 7): [Float32Array, Float32Array] {
  const [W, D, H] = room.size;
  const volume = W * D * H, surface = 2 * (W * D + W * H + D * H);
  // perda a cada batida na parede (Eyring), por faixa
  const beta = room.rt60.map((t) => Math.sqrt(Math.exp((-0.161 * volume) / (surface * t))));
  const longest = Math.max(...room.rt60);
  const length = Math.ceil((longest * 1.05 + 0.02) * rate);
  const center: [number, number] = [W * 0.47, D * 0.26];
  const at = PIECE_AT[piece];
  const src: [number, number, number] = [center[0] + at[0], center[1] + at[1], at[2]];
  const micY = Math.min(D - 0.6, center[1] + room.micDistance);
  const mics: Array<[number, number, number]> = [[W * 0.49 - room.micSpread / 2, micY, 1.75], [W * 0.49 + room.micSpread / 2, micY + 0.07, 1.7]];
  const rnd = random(seed + piece.length * 101 + Math.round(W * 10));
  const reach = (length / rate) * SOUND;
  // imagens até 110 ms; depois a cauda é ruído com a mesma queda (a sala já virou difusa)
  const early = Math.min(reach, 0.11 * SOUND);
  const trains = mics.map(() => BANDS.map(() => new Float32Array(length)));
  const nx = Math.ceil(early / (2 * W)), ny = Math.ceil(early / (2 * D)), nz = Math.ceil(early / (2 * H));
  for (let ix = -nx; ix <= nx; ix++) for (let iy = -ny; iy <= ny; iy++) for (let iz = -nz; iz <= nz; iz++) {
    for (let p = 0; p < 8; p++) {
      const px = p & 1, py = (p >> 1) & 1, pz = (p >> 2) & 1;
      const hits = Math.abs(2 * ix - px) + Math.abs(2 * iy - py) + Math.abs(2 * iz - pz);
      const blur = hits === 0 ? 0 : Math.min(0.28, 0.035 * hits);
      const x = (1 - 2 * px) * src[0] + 2 * ix * W + (rnd() - 0.5) * 2 * blur;
      const y = (1 - 2 * py) * src[1] + 2 * iy * D + (rnd() - 0.5) * 2 * blur;
      const z = (1 - 2 * pz) * src[2] + 2 * iz * H + (rnd() - 0.5) * 2 * blur;
      const sign = hits === 0 ? 1 : rnd() < 0.5 && hits > 2 ? -1 : 1;
      for (let m = 0; m < 2; m++) {
        const d = Math.hypot(x - mics[m][0], y - mics[m][1], z - mics[m][2]);
        if (d >= early) continue;
        const t = (d / SOUND) * rate;
        const i = Math.floor(t), f = t - i;
        if (i + 1 >= length) continue;
        for (let b = 0; b < BANDS.length; b++) {
          const g = (sign * beta[b] ** hits * 10 ** ((-AIR_DB[b] * d) / 20)) / Math.max(0.7, d);
          trains[m][b][i] += g * (1 - f);
          trains[m][b][i + 1] += g * f;
        }
      }
    }
  }
  // cauda: ruído com a energia que a sala teria ali (densidade de reflexões constante em dB)
  const from = Math.floor(0.085 * rate), full = Math.floor(0.11 * rate);
  for (let b = 0; b < BANDS.length; b++) {
    const decay = Math.log(1e-3) / (room.rt60[b] * rate);
    for (let m = 0; m < 2; m++) {
      const tr = trains[m][b];
      let e = 0;
      for (let i = Math.floor(0.05 * rate); i < from; i++) e += tr[i] * tr[i] * Math.exp(-2 * decay * i);
      const level = Math.sqrt(e / Math.max(1, from - Math.floor(0.05 * rate)));
      for (let i = from; i < length; i++) {
        const fadeIn = i < full ? (i - from) / (full - from) : 1;
        const u = rnd() + rnd() + rnd() - 1.5;
        tr[i] += 2 * u * level * Math.exp(decay * i) * Math.sqrt(fadeIn);
      }
    }
  }
  return trains.map((bands) => {
    const out = new Float32Array(length);
    for (let b = 0; b < BANDS.length; b++) {
      const top = b === BANDS.length - 1 ? null : lowpassZero(bands[b], rate, BANDS[b] * Math.SQRT2);
      const low = b === 0 ? null : lowpassZero(bands[b], rate, BANDS[b] / Math.SQRT2);
      for (let i = 0; i < length; i++) out[i] += (top ? top[i] : bands[b][i]) - (low ? low[i] : 0);
    }
    // fim sem degrau
    const fade = Math.floor(0.02 * rate);
    for (let k = 0; k < fade; k++) out[length - 1 - k] *= k / fade;
    return out;
  }) as [Float32Array, Float32Array];
}

/**
 * O que o técnico faz com o microfone de sala: tira o grave que embola, comprime forte (a sala "respira" com
 * o groove e a caixa cresce) e esquenta um pouco. Mexe nos canais no lugar; `target` é o volume médio final.
 */
export function shapeRoom(channels: Float32Array[], rate: number, target: number): void {
  const n = channels[0]?.length ?? 0;
  if (!n) return;
  for (const x of channels) {
    // corte de grave (12 dB por oitava em 85 Hz), o "caixote" da sala (250 a 560 Hz) mais baixo e o
    // brilho do microfone aberto acima de 3,5 kHz
    const hp = Math.exp((-2 * Math.PI * 85) / rate);
    const lo = 1 - Math.exp((-2 * Math.PI * 250) / rate), hi = 1 - Math.exp((-2 * Math.PI * 560) / rate);
    const shelf = 1 - Math.exp((-2 * Math.PI * 3500) / rate), air = 1 - Math.exp((-2 * Math.PI * 14000) / rate);
    let px = 0, py = 0, qx = 0, qy = 0, a = 0, b = 0, c = 0, d = 0;
    for (let i = 0; i < n; i++) {
      const y = hp * (py + x[i] - px);
      px = x[i]; py = y;
      const z = hp * (qy + y - qx);
      qx = y; qy = z;
      a += lo * (z - a);
      b += hi * (z - b);
      const v = z - 0.45 * (b - a);
      c += shelf * (v - c);
      d += air * (v + 0.6 * (v - c) - d);
      x[i] = d;
    }
  }
  let sum = 0, c = 0;
  for (const x of channels) for (let i = 0; i < n; i += 7) { sum += x[i] * x[i]; c++; }
  const rms = Math.sqrt(sum / Math.max(1, c)) || 1;
  const atk = 1 - Math.exp(-1 / (0.009 * rate)), rel = 1 - Math.exp(-1 / (0.14 * rate));
  const thr = rms * 0.9;
  let env = 0;
  for (let i = 0; i < n; i++) {
    let p = 0;
    for (const x of channels) p = Math.max(p, Math.abs(x[i]));
    env += (p > env ? atk : rel) * (p - env);
    const g = env > thr ? (thr / env) ** 0.78 : 1;
    for (const x of channels) {
      const v = (x[i] / rms) * (0.25 + 0.75 * g) * 0.55;
      x[i] = Math.tanh(v);
    }
  }
  sum = 0; c = 0;
  for (const x of channels) for (let i = 0; i < n; i += 7) { sum += x[i] * x[i]; c++; }
  const k = target / (Math.sqrt(sum / Math.max(1, c)) || 1);
  for (const x of channels) for (let i = 0; i < n; i++) x[i] *= k;
}
