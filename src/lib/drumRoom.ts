// Faixa Sala da bateria: as peças separadas tocando numa sala de gravação simulada (roomImpulse.ts), cada
// uma no seu lugar, captadas por um par de microfones e comprimidas como se faz no estúdio. Só o som da
// sala: a bateria seca continua nas faixas das peças. Antes a Sala era o resto da separação (vazamento e
// artefato), que não soava como sala nenhuma.
// Usada em "Separar stems" de um áudio de bateria (a criação do VS não faz Sala: pedido do dono, mais rápido).
import { PIECE_AT, PIECE_SEND, ROOMS, roomImpulse, shapeRoom, type RoomId } from './roomImpulse.ts';

export type DrumPieces = Partial<Record<keyof typeof PIECE_AT, AudioBuffer>>;

/** Volume da Sala em relação à bateria (dB). */
const ROOM_LEVEL_DB = -11;
export const DEFAULT_ROOM: RoomId = 'viva';

export function rms(buffer: AudioBuffer): number {
  let sum = 0;
  let n = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i += 16) { sum += d[i] * d[i]; n++; }
  }
  return n ? Math.sqrt(sum / n) : 0;
}

/** A faixa Sala destas peças, do tamanho da bateria; null sem peça nenhuma com som. */
export async function simulateDrumRoom(pieces: DrumPieces, drums: AudioBuffer, room: RoomId = DEFAULT_ROOM): Promise<AudioBuffer | null> {
  const list = (Object.keys(PIECE_AT) as Array<keyof typeof PIECE_AT>).filter((id) => pieces[id] && rms(pieces[id]!) > 1e-5);
  const level = rms(drums);
  if (!list.length || level <= 1e-5) return null;
  const rate = drums.sampleRate;
  const ctx = new OfflineAudioContext(2, drums.length, rate);
  // Duas salas bastam: o bumbo no chão e o resto em volta da caixa (a conta cai pela metade).
  const rooms = new Map<string, ConvolverNode>();
  for (const id of list) {
    const spot = id === 'bumbo' ? 'bumbo' : 'caixa';
    const src = ctx.createBufferSource();
    src.buffer = pieces[id]!;
    // a peça chega em mono na sala; o estéreo vem dos dois microfones
    const send = ctx.createGain();
    send.channelCount = 1;
    send.channelCountMode = 'explicit';
    send.gain.value = PIECE_SEND[id];
    let conv = rooms.get(spot);
    if (!conv) {
      const [left, right] = roomImpulse(ROOMS[room], spot, rate);
      const ir = ctx.createBuffer(2, left.length, rate);
      ir.getChannelData(0).set(left);
      ir.getChannelData(1).set(right);
      conv = ctx.createConvolver();
      conv.normalize = false;
      conv.channelCount = 1;
      conv.channelCountMode = 'explicit';
      conv.buffer = ir;
      conv.connect(ctx.destination);
      rooms.set(spot, conv);
    }
    src.connect(send);
    send.connect(conv);
    src.start();
  }
  const out = await ctx.startRendering();
  shapeRoom([out.getChannelData(0), out.getChannelData(1)], rate, level * 10 ** (ROOM_LEVEL_DB / 20));
  return out;
}
