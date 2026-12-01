// Arraste preso: região e fala do Maestro IA mudavam de tamanho com o botão do mouse já solto,
// quando o aviso 'pointerup' se perdia.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.PointerEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
const { watchStuckDrags } = await import('../src/lib/stuckDragGuard.ts');

function cenario() {
  const h = {};
  const win = { addEventListener: (t, f) => { h[t] = f; }, removeEventListener: (t) => { delete h[t]; }, dispatchEvent: () => {} };
  const item = { isConnected: true, avisos: [], dispatchEvent(e) { this.avisos.push(e); } };
  const desliga = watchStuckDrags(win);
  const ev = (o) => ({ isTrusted: true, pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1, clientX: 5, clientY: 6, altKey: false, composedPath: () => [item], ...o });
  return { h, item, desliga, ev };
}
const espera = () => new Promise((r) => setTimeout(r, 5));

test('movimento com o botão solto acaba o arraste uma vez só', () => {
  const { h, item, ev } = cenario();
  h.pointerdown(ev({}));
  h.pointermove(ev({ clientX: 70 }));
  assert.equal(item.avisos.length, 0, 'apertado: segue arrastando');
  h.pointermove(ev({ buttons: 0, clientX: 300 }));
  h.pointermove(ev({ buttons: 0 }));
  assert.equal(item.avisos.length, 1);
  assert.equal(item.avisos[0].type, 'pointercancel');
  assert.equal(item.avisos[0].bubbles, true);
  assert.equal(item.avisos[0].clientX, 70, 'acaba no último ponto com o botão apertado');
});

test('soltar normal não manda aviso extra', async () => {
  const { h, item, ev } = cenario();
  h.pointerdown(ev({}));
  h.pointerup(ev({ buttons: 0 }));
  h.lostpointercapture(ev({ buttons: 0 }));
  h.pointermove(ev({ buttons: 0 }));
  await espera();
  assert.equal(item.avisos.length, 0);
});

test('outro botão apertado não segura o arraste do esquerdo', () => {
  const { h, item, ev } = cenario();
  h.pointerdown(ev({}));
  h.pointermove(ev({ buttons: 2 }));
  assert.equal(item.avisos.length, 1);
});

test('apertar de novo acaba o arraste anterior', () => {
  const { h, item, ev } = cenario();
  h.pointerdown(ev({}));
  h.pointerdown(ev({}));
  assert.equal(item.avisos.length, 1);
});

test('captura perdida no meio: o item recebe o fim quando o botão é solto em outro lugar', async () => {
  const { h, item, ev } = cenario();
  h.pointerdown(ev({}));
  h.lostpointercapture(ev({}));
  h.pointerup(ev({ buttons: 0 }));
  await espera();
  assert.equal(item.avisos.length, 1);
});

test('item que saiu da tela no meio do arraste também recebe o fim', () => {
  const { h, item, ev } = cenario();
  h.pointerdown(ev({}));
  item.isConnected = false;
  h.pointermove(ev({ buttons: 0 }));
  assert.equal(item.avisos.length, 1);
  assert.equal(item.avisos[0].bubbles, false);
});

test('toque e evento simulado ficam de fora; desligar tira tudo', () => {
  const { h, item, ev, desliga } = cenario();
  h.pointerdown(ev({ pointerType: 'touch' }));
  h.pointermove(ev({ pointerType: 'touch', buttons: 0 }));
  h.pointerdown(ev({}));
  h.pointermove(ev({ isTrusted: false, buttons: 0 }));
  assert.equal(item.avisos.length, 0);
  desliga();
  assert.deepEqual(Object.keys(h), []);
});
