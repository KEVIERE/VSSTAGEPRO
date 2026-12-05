// Janela Criar Show: arrastar na sequência (pegar a música 10 e soltar na 1 direto), com a marca
// âmbar antes/depois da linha, rolagem perto da borda, Esc que cancela, soltar fora que não muda
// nada, chave do arraste pela posição (a mesma música duas vezes), clique fantasma do soltar e
// Alt+↑/Alt+↓ na linha com foco. A lógica é pura (src/lib/sequenceDrag.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AUTO_SCROLL_MAX, GHOST_CLICK_MS, altArrowStep, autoScrollStep, dragOver, dropChangesOrder, dropInSequence, dropIndex,
  dropSpotAt, escapeCancelsDrag, finishDrop, isGhostClick, moveItem, orderLabel, sequenceRowKeys, stepMove,
} from '../src/lib/sequenceDrag.ts';

const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
const seq = (n) => Array.from({ length: n }, (_, i) => `m${i + 1}`);
/** Linhas de 24 px empilhadas a partir de y = 100 (como na janela). */
const rows = (n, top = 100, h = 24) => Array.from({ length: n }, (_, i) => ({ top: top + i * h, bottom: top + (i + 1) * h }));

test('mover de i para j: a música 10 solta antes da 1 vira a primeira, numa vez só', () => {
  const s = seq(12);
  const out = dropInSequence(s, 9, 0, 'before');
  assert.deepEqual(out.slice(0, 3), ['m10', 'm1', 'm2']);
  assert.equal(out.length, 12);
  assert.deepEqual([...out].sort(), [...s].sort(), 'nenhuma música some nem duplica');
  // a lista de antes fica intacta (o estado da janela não é mexido por baixo)
  assert.deepEqual(s, seq(12));
  // de cima para baixo: a 1 solta depois da 5 fica na quinta posição
  assert.deepEqual(dropInSequence(seq(6), 0, 4, 'after'), ['m2', 'm3', 'm4', 'm5', 'm1', 'm6']);
  // e solta antes da 5 fica na quarta
  assert.deepEqual(dropInSequence(seq(6), 0, 4, 'before'), ['m2', 'm3', 'm4', 'm1', 'm5', 'm6']);
  // até o fim: depois da última
  assert.deepEqual(dropInSequence(seq(4), 1, 3, 'after'), ['m1', 'm3', 'm4', 'm2']);
});

test('regra antes/depois: a posição final segue a playlist da timeline', () => {
  // descendo, quem sai abre um buraco antes do alvo
  assert.equal(dropIndex(0, 4, 'after'), 4);
  assert.equal(dropIndex(0, 4, 'before'), 3);
  // subindo, nada muda antes do alvo
  assert.equal(dropIndex(9, 0, 'before'), 0);
  assert.equal(dropIndex(9, 0, 'after'), 1);
  // na própria linha e nas bordas que encostam nela, a ordem não muda
  for (const [t, h] of [[3, 'before'], [3, 'after'], [2, 'after'], [4, 'before']]) {
    assert.equal(dropChangesOrder(3, t, h), false, `${t} ${h}`);
  }
  assert.equal(dropChangesOrder(3, 2, 'before'), true);
  assert.equal(dropChangesOrder(3, 4, 'after'), true);
});

test('sem mudança (ou posição inválida): devolve a mesma lista, sem redesenhar', () => {
  const s = seq(5);
  assert.equal(dropInSequence(s, 2, 2, 'before'), s);
  assert.equal(dropInSequence(s, 2, 1, 'after'), s);
  assert.equal(dropInSequence(s, 2, 9, 'before'), s, 'alvo fora da lista');
  assert.equal(dropInSequence(s, 7, 0, 'before'), s, 'origem fora da lista');
  assert.equal(moveItem(s, -1, 2), s);
  assert.equal(moveItem([], 0, 0).length, 0);
});

test('chave do arraste é a posição: com a mesma música duas vezes, anda a que está na mão', () => {
  const a1 = { id: 'a', n: 1 };
  const b = { id: 'b' };
  const a2 = { id: 'a', n: 2 };
  const c = { id: 'c' };
  const list = [a1, b, a2, c];
  // a segunda "a" (posição 2) vai para o topo: a primeira "a" fica onde estava em relação às outras
  const out = dropInSequence(list, 2, 0, 'before');
  assert.equal(out[0], a2);
  assert.deepEqual(out, [a2, a1, b, c]);
  // pela posição 0, quem anda é a primeira
  assert.deepEqual(dropInSequence(list, 0, 3, 'after'), [b, a2, c, a1]);
  // o arraste guarda só a posição (o id não diz qual das duas)
  const d = dragOver({ from: 2, over: null }, { target: 0, half: 'before' });
  assert.deepEqual(Object.keys(d).sort(), ['from', 'over']);
  assert.equal(typeof d.from, 'number');
  // as chaves das linhas não se repetem com a música repetida
  const keys = sequenceRowKeys(['a', 'b', 'a', 'c', 'a']);
  assert.equal(new Set(keys).size, 5);
  assert.deepEqual(keys, ['a#0', 'b#0', 'a#1', 'c#0', 'a#2']);
});

test('ponteiro sobre a lista: metade de cima é antes, de baixo é depois; fora, a borda mais perto', () => {
  const r = rows(4);
  assert.deepEqual(dropSpotAt(r, 105), { target: 0, half: 'before' });
  assert.deepEqual(dropSpotAt(r, 118), { target: 0, half: 'after' });
  assert.deepEqual(dropSpotAt(r, 150), { target: 2, half: 'before' });
  assert.deepEqual(dropSpotAt(r, 90), { target: 0, half: 'before' }, 'acima da primeira');
  assert.deepEqual(dropSpotAt(r, 400), { target: 3, half: 'after' }, 'no vazio abaixo da última');
  assert.equal(dropSpotAt([], 100), null);
  // vão entre linhas: cai antes da linha de baixo
  assert.deepEqual(dropSpotAt([{ top: 0, bottom: 20 }, { top: 24, bottom: 44 }], 22), { target: 1, half: 'before' });
});

test('marca de soltar: só aparece onde a música vai de fato; mesmo lugar não redesenha', () => {
  const start = { from: 3, over: null };
  // sobre a própria linha: sem marca, o mesmo objeto
  assert.equal(dragOver(start, { target: 3, half: 'before' }), start);
  assert.equal(dragOver(start, { target: 2, half: 'after' }), start, 'borda que encosta na linha');
  const over = dragOver(start, { target: 0, half: 'before' });
  assert.deepEqual(over, { from: 3, over: { target: 0, half: 'before' } });
  // o dragover chega dezenas de vezes por segundo no mesmo ponto: mesmo objeto
  assert.equal(dragOver(over, { target: 0, half: 'before' }), over);
  // saiu da lista: a marca some, a linha continua na mão
  assert.deepEqual(dragOver(over, null), { from: 3, over: null });
  // sem arraste (arquivo arrastado de fora): nada
  assert.equal(dragOver(null, { target: 0, half: 'before' }), null);
});

test('soltar: aplica a marca; Esc cancela e soltar fora não muda nada', () => {
  const s = seq(10);
  let d = { from: 9, over: null };
  d = dragOver(d, dropSpotAt(rows(10), 101));
  assert.deepEqual(finishDrop(s, d), ['m10', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9']);
  // Esc no meio do arraste: o arraste vira null e o soltar que viesse depois não mexe
  assert.equal(escapeCancelsDrag(true, 1000, 0), true);
  assert.equal(finishDrop(s, null), s);
  // soltou fora da lista: a marca saiu (over null) e a sequência é a mesma
  assert.equal(finishDrop(s, dragOver(d, null)), s);
  // soltou na própria linha
  assert.equal(finishDrop(s, dragOver({ from: 4, over: null }, { target: 4, half: 'after' })), s);
});

test('Esc: com arraste na mão (ou logo depois dele) só cancela; sem arraste, a janela segue a regra dela', () => {
  assert.equal(escapeCancelsDrag(true, 5000, 0), true);
  assert.equal(escapeCancelsDrag(false, 5000, 4900), true, 'o mesmo Esc que cancelou não fecha a janela');
  assert.equal(escapeCancelsDrag(false, 5000, 0), false, 'nunca arrastou');
  assert.equal(escapeCancelsDrag(false, 5000, 5000 - GHOST_CLICK_MS - 1), false);
});

test('clique fantasma: o clique logo depois de soltar não escolhe nem tira música', () => {
  assert.equal(isGhostClick(1100, 1000), true);
  assert.equal(isGhostClick(1000 + GHOST_CLICK_MS, 1000), false);
  assert.equal(isGhostClick(5000, 0), false, 'sem arraste antes, clique normal');
  assert.equal(isGhostClick(900, 1000), false, 'relógio para trás não trava os cliques');
});

test('rolagem automática perto da borda de uma lista longa', () => {
  // lista de 100 a 400: no meio não rola
  assert.equal(autoScrollStep(250, 100, 400), 0);
  assert.ok(autoScrollStep(105, 100, 400) < 0, 'perto de cima sobe');
  assert.ok(autoScrollStep(395, 100, 400) > 0, 'perto de baixo desce');
  // mais perto da borda, mais rápido; nunca passa do máximo
  assert.ok(Math.abs(autoScrollStep(101, 100, 400)) > Math.abs(autoScrollStep(130, 100, 400)));
  assert.equal(autoScrollStep(50, 100, 400), -AUTO_SCROLL_MAX);
  assert.equal(autoScrollStep(900, 100, 400), AUTO_SCROLL_MAX);
  // lista sem altura: não rola
  assert.equal(autoScrollStep(100, 100, 100), 0);
});

test('Subir/Descer e Alt+↑/Alt+↓: uma posição por vez; nada de ⌘, Ctrl ou Shift junto', () => {
  assert.deepEqual(stepMove(seq(3), 2, -1), ['m1', 'm3', 'm2']);
  assert.deepEqual(stepMove(seq(3), 0, 1), ['m2', 'm1', 'm3']);
  const s = seq(3);
  assert.equal(stepMove(s, 0, -1), s, 'a primeira não sobe');
  assert.equal(stepMove(s, 2, 1), s, 'a última não desce');
  assert.equal(altArrowStep({ key: 'ArrowUp', altKey: true }), -1);
  assert.equal(altArrowStep({ key: 'ArrowDown', altKey: true }), 1);
  assert.equal(altArrowStep({ key: 'ArrowUp' }), null);
  assert.equal(altArrowStep({ key: 'ArrowUp', altKey: true, metaKey: true }), null);
  assert.equal(altArrowStep({ key: 'ArrowDown', altKey: true, shiftKey: true }), null);
  assert.equal(altArrowStep({ key: 'ArrowDown', altKey: true, ctrlKey: true }), null);
  assert.equal(altArrowStep({ key: 'a', altKey: true }), null);
});

test('número de ordem com dois dígitos (01, 02...)', () => {
  assert.equal(orderLabel(0), '01');
  assert.equal(orderLabel(9), '10');
  assert.equal(orderLabel(99), '100');
});

test('janela: a lista usa o arraste puro, com a posição como chave, e segura o clique fantasma', () => {
  const src = read('components/ShowEditorDialog.tsx');
  // linha arrastável com a posição; chave da linha que não repete
  assert.match(src, /<SequenceRow\s*key=\{rowKeys\[i\]\}\s*index=\{i\}/);
  assert.match(src, /data-seq-index=\{index\}/);
  assert.match(src, /draggable\s*onDragStart=\{\(e\) => dnd\.start\(e, index\)\}\s*onDragEnd=\{dnd\.end\}/);
  assert.match(src, /const d: SeqDrag = \{ from: index, over: null \};/);
  // a lista inteira recebe o arraste; soltar aplica a função pura
  assert.match(src, /onDragOver=\{dnd\.over\}\s*onDragLeave=\{dnd\.leave\}\s*onDrop=\{dnd\.drop\}/);
  assert.match(src, /setSequence\(\(seq\) => finishDrop\(seq, final\)\)/);
  // arquivo ou texto arrastado de fora não é aceito; o dado do arraste é de um tipo próprio
  assert.match(src, /over\(e: React\.DragEvent<HTMLOListElement>\) \{\s*\/\/[^\n]*\n\s*if \(!dragRef\.current\) return;/);
  assert.match(src, /e\.dataTransfer\.setData\(SEQ_DRAG_TYPE, String\(index\)\)/);
  assert.doesNotMatch(src, /setData\('text\/plain'/);
  // rolagem automática no quadro, com a marca acompanhando
  assert.match(src, /const step = autoScrollStep\(a\.y, r\.top, r\.bottom\);/);
  // Esc com arraste: cancela antes de limpar a busca ou fechar
  const esc = src.indexOf('escapeCancelsDrag(dragRef.current !== null');
  assert.ok(esc > 0 && esc < src.indexOf("escapeAction(queryRef.current"), 'o Esc do arraste vem antes do Esc da janela');
  // clique fantasma: a janela inteira segura o clique logo depois de soltar
  assert.match(src, /onClickCapture=\{swallowGhostClick\}/);
  assert.match(src, /if \(dragRef\.current \|\| isGhostClick\(performance\.now\(\), dragEndedAt\.current\)\) \{\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);/);
  // linha na mão marcada, marca âmbar antes/depois, número 01, 02...
  assert.match(src, /const view = rowDragView\(drag, i\);/);
  assert.match(src, /held=\{view\.held\}\s*mark=\{view\.mark\}/);
  assert.match(src, /\{mark && <DropMark half=\{mark\} \/>\}/);
  assert.match(src, /bg-logic-lcd-amber/);
  assert.match(src, /\{orderLabel\(index\)\}/);
  // Subir/Descer continuam, Alt+↑/↓ na linha com foco; tirar do show pela posição
  assert.match(src, /label=\{`Subir \(/);
  assert.match(src, /label=\{`Descer \(/);
  assert.match(src, /const step = altArrowStep\(e\);/);
  assert.match(src, /actions\.removeAt\(index\)/);
});
