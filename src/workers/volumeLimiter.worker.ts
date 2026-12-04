/// <reference lib="webworker" />

// Limitador do Controle de volume fora da thread da tela: uma sessão por música (begin → pedidos →
// end), com os trechos dos clipes transferidos sem cópia. Cada pedido tem um número (seq) e volta
// com a resposta ou o erro. O cálculo está em src/lib/volumeLimiterSession.ts; o cliente em
// src/lib/volumeLimiterRun.ts.
import { LimiterSession, runSessionCall, type SessionCall, type SessionSetup } from '@/lib/volumeLimiterSession';

export type VolumeLimiterRequest =
  | { type: 'begin'; id: number; seq: number; setup: SessionSetup }
  | { type: 'call'; id: number; seq: number; call: SessionCall }
  | { type: 'end'; id: number; seq: number };

export type VolumeLimiterResponse =
  | { id: number; seq: number; ok: true; value: unknown }
  | { id: number; seq: number; ok: false; error: string };

const sessions = new Map<number, LimiterSession>();

self.onmessage = (ev: MessageEvent<VolumeLimiterRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'begin') {
      sessions.set(msg.id, new LimiterSession(msg.setup));
      self.postMessage({ id: msg.id, seq: msg.seq, ok: true, value: true } satisfies VolumeLimiterResponse);
      return;
    }
    if (msg.type === 'end') {
      sessions.delete(msg.id);
      self.postMessage({ id: msg.id, seq: msg.seq, ok: true, value: true } satisfies VolumeLimiterResponse);
      return;
    }
    const s = sessions.get(msg.id);
    if (!s) throw new Error('sessão do limitador não existe');
    const { value, transfer } = runSessionCall(s, msg.call);
    self.postMessage({ id: msg.id, seq: msg.seq, ok: true, value } satisfies VolumeLimiterResponse, transfer);
  } catch (err) {
    if (msg.type !== 'end') sessions.delete(msg.id);
    self.postMessage({ id: msg.id, seq: msg.seq, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies VolumeLimiterResponse);
  }
};
