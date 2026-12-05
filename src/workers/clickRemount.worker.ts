// Remonta o click fora da thread da tela: achar as batidas de uma música inteira leva tempo.
import { findClickBeats, placeRemountOnGrid, remountClick } from '../lib/clickRemount.ts';

type Req = {
  id: number;
  left: Int16Array;
  right: Int16Array;
  sampleRate: number;
  tempo: number;
  /** Batidas já achadas numa remontagem anterior deste clipe. */
  hits: number[] | null;
  /**
   * Devolve já com cada batida na grade (o mesmo resultado de remountClick seguido de
   * placeRemountOnGrid) em memória compartilhada criada aqui: a tela não aloca, não preenche e não
   * copia o click do tamanho da música.
   */
  grid?: boolean;
};

self.onmessage = (ev: MessageEvent<Req>) => {
  const { id, left, right, sampleRate, tempo } = ev.data;
  try {
    const hits = ev.data.hits ?? findClickBeats(left, right, sampleRate);
    if (!hits) {
      (self as unknown as Worker).postMessage({ id, ok: true, hits: null });
      return;
    }
    if (ev.data.grid && typeof SharedArrayBuffer !== 'undefined') {
      const length = Math.ceil(left.length / tempo);
      const make = () => new Int16Array(new SharedArrayBuffer(Math.max(1, length) * 2), 0, length);
      const outL = make();
      const outR = right === left ? outL : make();
      placeRemountOnGrid(left, right, { left: outL, right: outR, hits }, sampleRate, tempo);
      (self as unknown as Worker).postMessage({ id, ok: true, hits, left: outL, right: outR, grid: true });
      return;
    }
    const out = remountClick(left, right, hits, sampleRate, tempo);
    const transfer = out.left === out.right ? [out.left.buffer] : [out.left.buffer, out.right.buffer];
    (self as unknown as Worker).postMessage({ id, ok: true, hits, left: out.left, right: out.right }, transfer as Transferable[]);
  } catch (e) {
    (self as unknown as Worker).postMessage({ id, ok: false, error: (e as Error).message });
  }
};

export {};
