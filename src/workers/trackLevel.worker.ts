/// <reference lib="webworker" />

// Medida do Controle de volume fora da thread da tela. Uma sessão por música:
//   begin {id, plan} → window {id, w, parts} (respondida com ack; a tela manda uma por vez)
//   → end {id} (respondida com o resultado) ou abort {id}.
// Cada janela chega com os trechos dos clipes (transferidos, sem cópia); aqui eles são somados
// com ganho, fades e pans e medidos (filtro K, portões e pico real 8x; no modo "só esta", também
// o pico da saída da pasta e do resto).
// O cálculo está em src/lib/trackLevelRun.ts; o cliente em src/lib/trackLevelAnalyzer.ts.
import { createMixMeter, type MixMeter, type MixResult } from '@/lib/trackLevelRun';
import type { SongPlan, WindowPart } from '@/lib/trackLevelCore';

export type TrackLevelWorkerRequest =
  | { type: 'begin'; id: number; plan: SongPlan }
  | { type: 'window'; id: number; w: number; parts: WindowPart[] }
  | { type: 'end'; id: number }
  | { type: 'abort'; id: number };

export type TrackLevelWorkerResponse =
  | { type: 'ack'; id: number; w: number }
  | { type: 'result'; id: number; result: MixResult }
  | { type: 'error'; id: number; error: string };

const sessions = new Map<number, MixMeter>();

const reply = (msg: TrackLevelWorkerResponse) => self.postMessage(msg);

self.onmessage = (ev: MessageEvent<TrackLevelWorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'begin') {
      sessions.set(msg.id, createMixMeter(msg.plan));
    } else if (msg.type === 'window') {
      const m = sessions.get(msg.id);
      if (!m) { reply({ type: 'error', id: msg.id, error: 'sessao' }); return; }
      m.window(msg.w, msg.parts);
      reply({ type: 'ack', id: msg.id, w: msg.w });
    } else if (msg.type === 'abort') {
      sessions.delete(msg.id);
    } else if (msg.type === 'end') {
      const m = sessions.get(msg.id);
      sessions.delete(msg.id);
      if (!m) { reply({ type: 'error', id: msg.id, error: 'sessao' }); return; }
      reply({ type: 'result', id: msg.id, result: m.result() });
    }
  } catch (err) {
    sessions.delete(msg.id);
    reply({ type: 'error', id: msg.id, error: String(err) });
  }
};
