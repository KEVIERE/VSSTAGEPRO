// Textos do Controle de volume (src/lib/trackLevelText.ts): sempre com o nome da trilha, com a
// concordância certa nas 12 pastas de fábrica e forma neutra no resto; números em pt-BR sem
// "-0,0" e sem travessão.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as T from '../src/lib/trackLevelText.ts';

const violoes = T.trackNoun('track-violoes', 'Violões');
const guia = T.trackNoun('track-guia', 'Guia');
const click = T.trackNoun('track-click', 'Click');
const perc = T.trackNoun('track-percussoes', 'Percussões');
const orq = T.trackNoun('grupo-orquestra', 'Orquestra');

test('as 12 pastas de fábrica concordam; nome trocado ou trilha criada fica neutro', () => {
  const factory = [
    ['track-guia', 'Guia', 'Guia mais alta'],
    ['track-bateria', 'Bateria', 'Bateria mais alta'],
    ['track-click', 'Click', 'Click mais alto'],
    ['track-maestro', 'Maestro', 'Maestro mais alto'],
    ['track-contrabaixo', 'Contrabaixo', 'Contrabaixo mais alto'],
    ['track-percussoes', 'Percussões', 'Percussões mais altas'],
    ['track-guitarras', 'Guitarras', 'Guitarras mais altas'],
    ['track-sanfonas', 'Sanfonas', 'Sanfonas mais altas'],
    ['track-violoes', 'Violões', 'Violões mais altos'],
    ['track-teclados', 'Teclados', 'Teclados mais altos'],
    ['track-solos', 'Solos', 'Solos mais altos'],
    ['track-outros', 'Outros', 'Outros mais altos'],
  ];
  for (const [id, name, head] of factory) {
    const t = T.trackNoun(id, name);
    assert.ok(t.gender, name);
    assert.equal(T.loudestLine(t, 'Asa Branca', -14.2, 'lufs'), `${head}: na música Asa Branca (-14,2 LUFS)`);
  }
  // nome trocado, trilha criada pela pessoa, filha: forma neutra
  assert.equal(T.trackNoun('track-violoes', 'Violões do Zé').gender, null);
  assert.equal(T.trackNoun('violao-1', 'Violão 1').gender, null);
  assert.equal(orq.gender, null);
  assert.equal(T.trackNoun('x', '  ').name, 'Trilha');
});

test('caixa SUGESTÃO: mais alto, mais baixo e meio-termo com o nome da trilha', () => {
  assert.equal(T.loudestLine(violoes, 'Asa Branca', -14.24, 'lufs'), 'Violões mais altos: na música Asa Branca (-14,2 LUFS)');
  assert.equal(T.quietestLine(violoes, 'Xote das Meninas', -21.84, 'lufs'), 'Violões mais baixos: na música Xote das Meninas (-21,8 LUFS)');
  assert.equal(T.middleLine(violoes, -18.5, 'lufs'), 'Meio-termo sugerido para os Violões: -18,5 LUFS');
  assert.equal(T.asTargetKey(-18.5), 'USAR -18,5 COMO ALVO');
  assert.equal(T.spreadLine(violoes, 7.6, 'lufs'), 'Hoje os Violões variam 7,6 LU entre as músicas');
  assert.equal(T.loweredLine(violoes, -17.6, 'lufs', 'peak'), 'Meio-termo abaixo da mediana (-17,6 LUFS) para os Violões não passarem de -1,0 dBTP nas músicas mais baixas.');
  assert.equal(T.quietestLine(guia, 'X', -20, 'lufs'), 'Guia mais baixa: na música X (-20,0 LUFS)');
  assert.equal(T.middleLine(guia, -20, 'lufs'), 'Meio-termo sugerido para a Guia: -20,0 LUFS');
  assert.equal(T.spreadLine(guia, 3, 'lufs'), 'Hoje a Guia varia 3,0 LU entre as músicas');
  assert.equal(T.loudestLine(click, 'X', -3.06, 'peak'), 'Click mais alto: na música X (-3,1 dBTP)');
  assert.equal(T.spreadLine(click, 2, 'peak'), 'Hoje o Click varia 2,0 dB entre as músicas');
  // neutro
  assert.equal(T.loudestLine(orq, 'X', -15, 'lufs'), 'Volume mais alto de Orquestra: na música X (-15,0 LUFS)');
  assert.equal(T.quietestLine(orq, 'Y', -22, 'lufs'), 'Volume mais baixo de Orquestra: na música Y (-22,0 LUFS)');
  assert.equal(T.middleLine(orq, -18, 'lufs'), 'Meio-termo sugerido para Orquestra: -18,0 LUFS');
  assert.equal(T.spreadLine(orq, 4, 'lufs'), 'Hoje o volume de Orquestra varia 4,0 LU entre as músicas');
});

test('sem sugestão: a razão certa em cada caso', () => {
  const c = (over) => ({ songs: 5, measured: 5, counted: 0, unchecked: 0, weak: 0, silent: 0, failed: 0, ...over });
  assert.equal(T.noSuggestionLine(violoes, c({ songs: 0, measured: 0 })), 'Nenhuma música tem Violões.');
  assert.equal(T.noSuggestionLine(violoes, c({ songs: 1, measured: 1, counted: 1 })), 'Só uma música tem Violões: não há com o que comparar.');
  assert.equal(
    T.noSuggestionLine(violoes, c({ measured: 2, counted: 1 })),
    'Medida dos Violões em 2 de 5 músicas: a sugestão aparece com 2 músicas na conta.',
  );
  assert.equal(
    T.noSuggestionLine(violoes, c({ songs: 3, measured: 3, counted: 1, unchecked: 2 })),
    'Só 1 música entra na conta para os Violões: 2 desmarcadas.',
  );
  assert.equal(
    T.noSuggestionLine(guia, c({ songs: 4, measured: 4, weak: 2, silent: 2 })),
    'Nenhuma música entra na conta para a Guia: 2 com menos de 3 s de áudio (medida fraca), 2 sem som ou no mudo.',
  );
  assert.equal(
    T.noSuggestionLine(orq, c({ songs: 3, measured: 2, failed: 1, counted: 1, silent: 1 })),
    'Só 1 música entra na conta para Orquestra: 1 sem som ou no mudo, 1 sem leitura.',
  );
});

test('voltar ao original, desfazer, faixa do alvo e o teto na saída da pasta', () => {
  assert.equal(
    T.restoredChildLine('Violão 1', 'Violões', 3, '⌘Z'),
    'Saiu o ajuste feito só em Violão 1 em 3 músicas; o ajuste da pasta Violões continua. ⌘Z desfaz.',
  );
  assert.match(T.restoreFolderHint(violoes), /dos Violões nas músicas marcadas, também o feito em cada trilha de dentro/);
  assert.match(T.restoreChildHint('Violão 1', 'Violões'), /só o ganho .* em Violão 1 .* pasta Violões continua/);
  assert.equal(T.undoneLine(violoes), 'Desfeito: os Violões voltaram como antes da última mudança desta janela.');
  assert.equal(T.undoneLine(guia), 'Desfeito: a Guia voltou como antes da última mudança desta janela.');
  assert.equal(T.targetRangeLine(-70, -6, 'lufs'), 'O alvo vai de -70,0 a -6,0 LUFS.');
  assert.equal(T.targetRangeLine(-70, -1, 'peak'), 'O alvo vai de -70,0 a -1,0 dBTP.');
  assert.equal(T.limitTag('peak'), 'segurado pelo teto');
  assert.equal(T.limitTag('boost'), 'segurado pelo ganho máximo');
  assert.match(T.outPeakTitle('Violão 1', 'Violões', true), /saída da pasta Violões \(Violão 1 com as outras trilhas dela\)/);
  assert.match(T.outPeakTitle('Violão 1', 'Violões', false), /Valor de cima/);
});

test('janela, linhas, teclas e rodapé sempre dizem qual trilha', () => {
  assert.equal(T.titleText(violoes), 'Controle de volume · Violões');
  assert.equal(T.rowLabel(violoes, 'Asa Branca'), 'Violões da música Asa Branca');
  assert.equal(T.rowLabel(orq, 'Asa Branca'), 'Orquestra da música Asa Branca');
  assert.equal(T.applyKey(violoes), 'APLICAR NOS VIOLÕES');
  assert.equal(T.applyKey(guia), 'APLICAR NA GUIA');
  assert.equal(T.applyKey(click), 'APLICAR NO CLICK');
  assert.equal(T.applyKey(perc), 'APLICAR NAS PERCUSSÕES');
  assert.equal(T.applyKey(orq), 'APLICAR EM ORQUESTRA');
  assert.ok(!/IGUALAR/.test(T.applyKey(violoes)));
  assert.equal(T.targetLegend(violoes), 'ALVO DOS VIOLÕES');
  assert.equal(T.targetLegend(guia), 'ALVO DA GUIA');
  assert.equal(T.targetLegend(orq), 'ALVO DE ORQUESTRA');
  assert.equal(T.mutedRowLine(violoes), 'Violões mudos nesta música');
  assert.equal(T.mutedRowLine(guia), 'Guia muda nesta música');
  assert.equal(T.mutedRowLine(click), 'Click mudo nesta música');
  assert.equal(T.mutedRowLine(perc), 'Percussões mudas nesta música');
  assert.equal(T.mutedRowLine(orq), 'Orquestra no mudo nesta música');
  assert.equal(T.absentLine(violoes, ['A', 'B', 'C']), 'Sem Violões em 3 músicas: A, B, C');
  assert.equal(T.appliedLine(violoes, 12, '⌘Z'), 'Aplicado nos Violões de 12 músicas. ⌘Z desfaz.');
  assert.equal(T.appliedLine(orq, 1, 'Ctrl+Z'), 'Aplicado em Orquestra de 1 música. Ctrl+Z desfaz.');
  assert.equal(T.restoredLine(violoes, 12, '⌘Z'), 'Os Violões voltaram ao original em 12 músicas. ⌘Z desfaz.');
  assert.equal(T.restoredLine(guia, 2, '⌘Z'), 'A Guia voltou ao original em 2 músicas. ⌘Z desfaz.');
  assert.equal(T.alreadyLine(violoes), 'Os Violões já estão no alvo em todas as músicas marcadas.');
  assert.equal(T.alreadyLine(orq), 'Orquestra já está no alvo em todas as músicas marcadas.');
  assert.equal(T.progressLine(violoes, 6, 14, 'Asa Branca', 119), 'Analisando os Violões: 6 de 14 músicas · Asa Branca · faltam cerca de 2 min');
  assert.equal(T.progressLine(violoes, 0, 14, null, null), 'Analisando os Violões: 0 de 14 músicas');
  assert.equal(T.etaText(30), 'falta menos de 1 min');
  assert.equal(T.missingLine(4), 'Faltam 4 músicas para analisar.');
  assert.equal(T.missingLine(1), 'Falta 1 música para analisar.');
  assert.equal(T.partialLine(10, 14), 'parcial: 10 de 14');
  assert.equal(T.failureLine('missing', 'VIOLAO 2.wav'), 'não consegui ler VIOLAO 2.wav (arquivo não encontrado)');
  assert.equal(T.failureLine('unreadable', 'VIOLAO 2.wav'), 'não consegui ler VIOLAO 2.wav (erro de leitura)');
  assert.equal(T.failureLine('format', 'VIOLAO 2.wav'), 'não consegui ler VIOLAO 2.wav (formato não lido)');
  assert.match(T.failureLine('memory', 'x'), /^faltou memória/);
  assert.equal(T.cvTag(2), 'CV +2,0');
  assert.equal(T.cvTag('mixed'), 'CV misto');
  assert.equal(T.silentRowLine(violoes), 'Violões sem som nesta música (abaixo de -70 LUFS)');
  assert.equal(T.willChangeLine(violoes, 9, 0), 'Ao aplicar, os Violões mudam em 9 músicas.');
  assert.equal(T.willChangeLine(guia, 1, 0), 'Ao aplicar, a Guia muda em 1 música.');
  assert.equal(T.willChangeLine(orq, 9, 2), 'Ao aplicar, Orquestra muda em 9 músicas; 2 ficam abaixo do alvo (teto de -1 dBTP ou ganho máximo do clipe).');
  assert.equal(T.willChangeLine(violoes, 9, 1), 'Ao aplicar, os Violões mudam em 9 músicas; 1 fica abaixo do alvo (teto de -1 dBTP ou ganho máximo do clipe).');
  assert.equal(T.failedCountLine(1), '1 música não foi lida e fica de fora.');
  assert.equal(T.failedCountLine(3), '3 músicas não foram lidas e ficam de fora.');
});

test('números: vírgula, sinal, sem "-0,0"', () => {
  assert.equal(T.fmt1(-0.04), '0,0');
  assert.equal(T.fmt1(-0.05), '0,0');
  assert.equal(T.fmt1(-0.06), '-0,1');
  assert.equal(T.fmt1(-18.25), '-18,2');
  assert.equal(T.fmtSigned(-0.01), '0,0');
  assert.equal(T.fmtSigned(2), '+2,0');
  assert.equal(T.fmtSigned(-1.5), '-1,5');
  assert.equal(T.valueText(-0.02, 'peak'), '0,0 dBTP');
  assert.equal(T.fmtTime(157), '2:37');
  assert.equal(T.fmtSec(2.4), '2 s');
});

test('meio passo: "-18", "-18,5", nunca "-0"; listas de nomes', () => {
  assert.equal(T.fmtHalf(-18), '-18');
  assert.equal(T.fmtHalf(-18.5), '-18,5');
  assert.equal(T.fmtHalf(-0.2), '0');
  assert.equal(T.fmtHalf(0.3), '0,5');
  assert.equal(T.halfText(-18, 'lufs'), '-18 LUFS');
  assert.equal(T.halfText(-6.5, 'peak'), '-6,5 dBTP');
  assert.equal(T.namesList(['A']), 'A');
  assert.equal(T.namesList(['A', 'B']), 'A e B');
  assert.equal(T.namesList(['A', 'B', 'C']), 'A, B e C');
  assert.equal(T.namesList(['A', 'B', 'C', 'D', 'E']), 'A, B, C e mais 2');
  assert.equal(T.namesList(['', ' ']), '');
});

test('SUGESTÃO pela maioria: a frase do dono, todas juntas, o maior grupo e tudo espalhado', () => {
  assert.equal(T.majorityLine(violoes, 18, 28, -18, 'lufs'), 'A maioria dos Violões (18 de 28 músicas) está perto de -18 LUFS.');
  assert.equal(T.majorityLine(violoes, 5, 5, -18, 'lufs'), 'Os Violões estão perto de -18 LUFS em todas as 5 músicas.');
  assert.equal(T.majorityLine(guia, 4, 4, -14.5, 'lufs'), 'A Guia está perto de -14,5 LUFS em todas as 4 músicas.');
  assert.equal(T.majorityLine(click, 3, 3, -1, 'peak'), 'O Click está perto de -1 dBTP em todas as 3 músicas.');
  assert.equal(T.majorityLine(violoes, 8, 20, -18, 'lufs'), 'O maior grupo dos Violões (8 de 20 músicas) está perto de -18 LUFS.');
  assert.equal(T.majorityLine(guia, 4, 8, -18, 'lufs'), 'O maior grupo da Guia (4 de 8 músicas) está perto de -18 LUFS.', 'metade não é maioria');
  assert.equal(
    T.majorityLine(violoes, 1, 4, -20.5, 'lufs'),
    'Os Violões estão espalhados entre as músicas: nenhuma fica a até 3 LU de outra. O alvo que mexe menos é -20,5 LUFS.',
  );
  assert.equal(
    T.majorityLine(guia, 1, 3, -20, 'lufs'),
    'A Guia está espalhada entre as músicas: nenhuma fica a até 3 LU de outra. O alvo que mexe menos é -20 LUFS.',
  );
  assert.equal(
    T.majorityLine(orq, 1, 4, -25, 'lufs'),
    'O volume de Orquestra está espalhado entre as músicas: nenhuma fica a até 3 LU de outra. O alvo que mexe menos é -25 LUFS.',
  );
  const c = (over) => ({ songs: 5, measured: 5, counted: 0, unchecked: 0, weak: 0, silent: 0, failed: 0, ...over });
  assert.equal(T.noSongCountedLine(violoes, c({ songs: 0, measured: 0 })), 'Nenhuma música tem Violões.');
  assert.equal(
    T.noSongCountedLine(violoes, c({ measured: 2 })),
    'Medida dos Violões em 2 de 5 músicas: a sugestão aparece com a primeira música na conta.',
  );
  assert.equal(T.noSongCountedLine(violoes, c({ songs: 3, measured: 3, unchecked: 3 })), 'Nenhuma música entra na conta para os Violões: 3 desmarcadas.');
  assert.equal(
    T.noSongCountedLine(guia, c({ songs: 4, measured: 4, weak: 2, silent: 2 })),
    'Nenhuma música entra na conta para a Guia: 2 com menos de 3 s de áudio (medida fraca), 2 sem som ou no mudo.',
  );
  assert.equal(
    T.noSongCountedLine(orq, c({ songs: 2, measured: 1, failed: 1, silent: 1 })),
    'Nenhuma música entra na conta para Orquestra: 1 sem som ou no mudo, 1 sem leitura.',
  );
});

test('quanto a sugestão mexe: sobem, descem, ajuste fino, limitador; em relação ao original', () => {
  const m = (over) => ({ up: 0, down: 0, fineMax: null, limited: 0, heavy: 0, capped: 0, ...over });
  assert.equal(T.moveLine(-18, m({ up: 6, down: 4, fineMax: 1.4, limited: 2 }), 'lufs'), 'Sugestão: -18. Sobem 6, descem 4, 2 com limitador.');
  assert.equal(T.moveLine(-23, null, 'lufs'), 'Sugestão: -23.');
  assert.equal(T.moveLine(-18.5, m({ up: 1, down: 1 }), 'lufs'), 'Sugestão: -18,5. Sobe 1, desce 1.');
  assert.equal(T.moveLine(-18, m({ fineMax: 0.8 }), 'lufs'), 'Sugestão: -18. Só ajuste fino (até 0,8 LU).');
  assert.equal(T.moveLine(-1, m({ fineMax: 0.3 }), 'peak'), 'Sugestão: -1. Só ajuste fino (até 0,3 dB).');
  assert.equal(T.moveLine(-18, m({ fineMax: 0.02 }), 'lufs'), 'Sugestão: -18. Nenhuma muda.');
  assert.equal(T.moveLine(-18, m({}), 'lufs'), 'Sugestão: -18. Nenhuma muda.');
  assert.equal(
    T.moveLine(-16, m({ up: 3, limited: 2, heavy: 1, capped: 1 }), 'lufs'),
    'Sugestão: -16. Sobem 3, 2 com limitador (1 acima de 6 dB, 1 fica um pouco abaixo).',
  );
  assert.equal(
    T.moveLine(-16, m({ up: 4, limited: 3, capped: 2 }), 'lufs'),
    'Sugestão: -16. Sobem 4, 3 com limitador (2 ficam um pouco abaixo).',
  );
  assert.equal(
    T.moveLine(-18, m({ up: 6, down: 4, fineMax: 1.4, limited: 2 }), 'lufs', true),
    'Sugestão: -18. Em relação ao original: sobem 6, descem 4, 2 com limitador.',
  );
});

test('SUGESTÃO pela mix da música e pela referência do instrumento', () => {
  assert.equal(
    T.mixLine(violoes, { offsetDb: -9, projectLufs: -14, target: -23, songs: 1 }),
    'Na mix desta música, os Violões estão 9 dB abaixo do total. Com a música no nível de referência do projeto (-14 LUFS), eles ficam em -23.',
  );
  assert.equal(
    T.mixLine(guia, { offsetDb: -4.5, projectLufs: -14, target: -18.5, songs: 2 }),
    'Na mix das 2 músicas, a Guia está, em média, 4,5 dB abaixo do total. Com as músicas no nível de referência do projeto (-14 LUFS), ela fica em -18,5.',
  );
  assert.equal(
    T.mixLine(orq, { offsetDb: -11, projectLufs: -14, target: -25, songs: 1, song: 'Asa Branca' }),
    'Na mix da música Asa Branca, Orquestra está 11 dB abaixo do total. Com a música no nível de referência do projeto (-14 LUFS), Orquestra fica em -25.',
  );
  assert.equal(
    T.mixLine(click, { offsetDb: 2, projectLufs: -16, target: -14, songs: 1 }),
    'Na mix desta música, o Click está 2 dB acima do total. Com a música no nível de referência do projeto (-16 LUFS), ele fica em -14.',
  );
  assert.equal(
    T.mixLine(perc, { offsetDb: 0.2, projectLufs: -14, target: -14, songs: 1 }),
    'Na mix desta música, as Percussões estão no mesmo nível do total. Com a música no nível de referência do projeto (-14 LUFS), elas ficam em -14.',
  );
  // a diferença arredonda como o alvo (empate para baixo): -14 + (-9) = -23, a conta fecha
  assert.match(T.mixLine(violoes, { offsetDb: -8.75, projectLufs: -14, target: -23, songs: 2 }), /em média, 9 dB abaixo do total\..* ficam em -23\.$/);
  assert.equal(T.mixPendingLine(violoes, 1), 'Medindo a mix da música para sugerir o alvo dos Violões...');
  assert.equal(T.mixPendingLine(guia, 2), 'Medindo a mix das músicas para sugerir o alvo da Guia...');
  assert.equal(T.referenceLine(violoes, { lufs: -20, label: 'violões' }, false), 'Referência para os Violões numa saída separada no PA: -20 LUFS.');
  assert.equal(
    T.referenceLine(orq, { lufs: -22, label: 'cordas e pads' }, true),
    'Referência para Orquestra (cordas e pads) numa saída separada no PA: -22 LUFS.',
  );
  assert.equal(
    T.referenceWhyLine(violoes, 1),
    'Só 1 música entra na conta para os Violões e não deu para medir o total dela: a sugestão vem da referência do instrumento.',
  );
  assert.equal(
    T.referenceWhyLine(guia, 2),
    'Só 2 músicas entram na conta para a Guia e não deu para medir o total delas: a sugestão vem da referência do instrumento.',
  );
  assert.equal(
    T.peakFewLine(click, 2),
    'Só 2 músicas entram na conta para o Click (a sugestão pela maioria precisa de 3). No modo PICO não há referência por instrumento: digite o alvo em dBTP.',
  );
  assert.equal(
    T.referenceFarLine(violoes, -28, -20, 'violões'),
    'A sugestão para os Violões (-28 LUFS) fica 8,0 LU abaixo da referência de violões numa saída separada no PA (-20 LUFS). Se o técnico de PA pedir mais sinal, use -20.',
  );
  assert.equal(
    T.referenceFarLine(guia, -11, -18, 'guia'),
    'A sugestão para a Guia (-11 LUFS) fica 7,0 LU acima da referência de guia numa saída separada no PA (-18 LUFS). Se o sinal chegar quente na mesa, use -18.',
  );
  assert.equal(
    T.referenceFarLine(orq, -30, -20, null),
    'A sugestão para Orquestra (-30 LUFS) fica 10,0 LU abaixo da referência numa saída separada no PA (-20 LUFS). Se o técnico de PA pedir mais sinal, use -20.',
  );
});

test('antes e depois no topo: a diferença entre a mais alta e a mais baixa', () => {
  assert.equal(
    T.spreadSummaryLine(violoes, 6.8, 1.2, 0, 'lufs'),
    'Diferença entre a música mais alta e a mais baixa dos Violões: antes 6,8 LU, agora 1,2 LU, vai ficar 0,0 LU.',
  );
  assert.equal(T.spreadSummaryLine(guia, 4.04, null, 0.03, 'lufs'), 'Diferença entre a música mais alta e a mais baixa da Guia: antes 4,0 LU, vai ficar 0,0 LU.');
  assert.equal(T.spreadSummaryLine(click, 2, null, null, 'peak'), 'Diferença entre a música mais alta e a mais baixa do Click: antes 2,0 dB.');
  assert.equal(T.spreadSummaryLine(orq, null, null, null, 'lufs'), '');
});

test('limitador na linha da música: prévia, agora, IGUALAR MESMO ASSIM, teto e descida', () => {
  assert.equal(T.FORCE_KEY, 'IGUALAR MESMO ASSIM');
  assert.equal(T.UNFORCE_KEY, 'VOLTAR AO TETO');
  assert.equal(T.limitNote(3.12), 'Vai passar pelo limitador: até 3,1 dB nos picos');
  assert.equal(T.limitNote(6), 'Vai passar pelo limitador: até 6,0 dB nos picos');
  assert.equal(T.limitNote(7), 'Vai passar pelo limitador: até 7,0 dB nos picos (acima de 6 dB o ataque perde força)');
  assert.equal(T.limitedNowNote(2.4), 'Limitada em 2,4 dB nos picos');
  assert.equal(T.forcedNote(4, true), 'Vai igualar mesmo assim: 4,0 dB de redução nos picos');
  assert.equal(T.forcedNote(7.2, false), 'Igualada mesmo assim: 7,2 dB de redução nos picos (acima de 6 dB o ataque perde força)');
  assert.equal(
    T.overAfterNote(-0.7),
    'O pico fica em -0,7 dBTP depois do ajuste: o original já passa de -1 dBTP e descer não passa pelo limitador',
  );
  assert.equal(T.cappedNote(155, 1.5, true), 'Trecho bem mais alto em 2:35 (solo?): vai ficar 1,5 dB abaixo do alvo para não amassar');
  assert.equal(T.cappedNote(155, 1.5, false), 'Trecho bem mais alto em 2:35 (solo?): ficou 1,5 dB abaixo do alvo para não amassar');
  assert.equal(
    T.originalTitle(violoes, null, -3),
    'Como os Violões eram nesta música sem o Controle de volume (o que veio no VS). Pico real: -3,0 dBTP.',
  );
  assert.equal(T.originalTitle(guia, null, null), 'Como a Guia era nesta música sem o Controle de volume (o que veio no VS).');
  assert.equal(
    T.originalTitle(violoes, { name: 'Violão 1', folder: 'Violões' }, -0.02),
    'Como Violão 1 era nesta música sem o ajuste feito só nesta trilha; o ajuste da pasta Violões continua. Pico real: 0,0 dBTP.',
  );
});

test('avisos do limitador, rodapé, resultado e andamento do Aplicar com o nome da trilha', () => {
  assert.equal(
    T.cappedLine(violoes, -18, 'lufs', ['A', 'B'], 3),
    'Com o alvo de -18,0 LUFS, os Violões ficam um pouco abaixo dele em 2 músicas para não amassar (o limitador para em 3,0 dB): A e B. Na linha da música, IGUALAR MESMO ASSIM leva ao alvo.',
  );
  assert.equal(
    T.cappedLine(guia, -16, 'lufs', ['X'], 3),
    'Com o alvo de -16,0 LUFS, a Guia fica um pouco abaixo dele em 1 música para não amassar (o limitador para em 3,0 dB): X. Na linha da música, IGUALAR MESMO ASSIM leva ao alvo.',
  );
  assert.equal(
    T.heavyLimitLine(violoes, ['A'], true),
    'Os Violões vão passar de 6 dB de limitador em 1 música (o ataque perde força): A.',
  );
  assert.equal(
    T.heavyLimitLine(guia, ['A', 'B', 'C', 'D'], false),
    'A Guia passou de 6 dB de limitador em 4 músicas (o ataque perde força): A, B, C e mais 1.',
  );
  assert.equal(
    T.clickLimitLine(click, -14, 'lufs'),
    'O Click passa pelo limitador com o alvo de -14,0 LUFS: as batidas perdem ataque. Para o click, igualar pelo pico mantém cada batida inteira.',
  );
  const w = (over) => ({ moving: 9, target: -18, mode: 'lufs', limited: 0, maxLimitDb: 0, capped: 0, heavy: 0, ...over });
  assert.equal(
    T.willApplyLine(violoes, w({ limited: 2, maxLimitDb: 3.12 })),
    'Ao aplicar, os Violões mudam em 9 músicas e ficam em -18,0 LUFS em todas as músicas marcadas; 2 passam pelo limitador (até 3,1 dB).',
  );
  assert.equal(
    T.willApplyLine(guia, w({ moving: 3, limited: 1, maxLimitDb: 3, capped: 1 })),
    'Ao aplicar, a Guia muda em 3 músicas e fica em -18,0 LUFS; 1 passa pelo limitador (até 3,0 dB); 1 fica um pouco abaixo para não amassar.',
  );
  assert.equal(
    T.willApplyLine(violoes, w({ moving: 2, target: -14, limited: 2, maxLimitDb: 7.4, heavy: 1 })),
    'Ao aplicar, os Violões mudam em 2 músicas e ficam em -14,0 LUFS em todas as músicas marcadas; 2 passam pelo limitador (até 7,4 dB); 1 acima de 6 dB (o ataque perde força).',
  );
  assert.equal(
    T.willApplyLine(orq, w({ moving: 1, target: -20 })),
    'Ao aplicar, Orquestra muda em 1 música e fica em -20,0 LUFS em todas as músicas marcadas.',
  );
  assert.equal(
    T.appliedLimitLine(violoes, 12, 3, 1, '⌘Z'),
    'Aplicado nos Violões de 12 músicas; 3 com limitador; 1 ficou um pouco abaixo do alvo para não amassar. ⌘Z desfaz.',
  );
  assert.equal(T.appliedLimitLine(guia, 1, 0, 0, 'Ctrl+Z'), 'Aplicado na Guia de 1 música. Ctrl+Z desfaz.');
  assert.equal(T.nothingAppliedLine(violoes), 'Os Violões já estão no alvo: nada mudou.');
  assert.equal(T.nothingAppliedLine(orq), 'Orquestra já está no alvo: nada mudou.');
  assert.equal(T.notAdjustedLine(1, 'não consegui ler X.wav'), '1 música não foi ajustada e ficou como estava: não consegui ler X.wav');
  assert.equal(T.notAdjustedLine(3, 'x'), '3 músicas não foram ajustadas e ficaram como estavam: x');
  const a = (over) => ({ done: 1, total: 5, song: 'Asa Branca', phase: 'writing', waiting: null, etaSec: 119, ...over });
  assert.equal(T.applyingLine(violoes, a({})), 'Aplicando nos Violões: 2 de 5 músicas · Asa Branca · gravando a versão limitada · faltam cerca de 2 min');
  assert.equal(T.applyingLine(violoes, a({ phase: 'reading', etaSec: null })), 'Aplicando nos Violões: 2 de 5 músicas · Asa Branca · lendo o original');
  assert.equal(T.applyingLine(violoes, a({ phase: 'checking', etaSec: 20 })), 'Aplicando nos Violões: 2 de 5 músicas · Asa Branca · conferindo o pico · falta menos de 1 min');
  // espera longa: o mesmo texto da análise (o motivo certo), no lugar da fase
  assert.equal(
    T.applyingLine(guia, a({ done: 0, total: 3, song: null, phase: 'waiting', waiting: 'busy', etaSec: null })),
    'Aplicando na Guia: 1 de 3 músicas · esperando a vez (outro trabalho do programa na frente)',
  );
  assert.equal(
    T.applyingLine(guia, a({ done: 0, total: 3, song: null, phase: 'waiting', waiting: 'show', etaSec: null })),
    'Aplicando na Guia: 1 de 3 músicas · esperando a vez (a música vem primeiro)',
  );
  assert.equal(T.applyingLine(guia, a({ done: 0, total: 3, song: null, phase: 'waiting', etaSec: null })), 'Aplicando na Guia: 1 de 3 músicas · esperando a vez');
  assert.equal(T.withWaitTag('Analisando os Violões: 5 de 25 músicas', 'busy'), `Analisando os Violões: 5 de 25 músicas · ${T.WAIT_TURN_TAG}`);
  assert.equal(T.withWaitTag('x', 'show'), `x · ${T.WAIT_SHOW_TAG}`);
  assert.equal(T.withWaitTag('x', null), 'x');
  assert.equal(T.withWaitTag('x', 'play'), 'x', 'tocando tem a linha própria (Pausado)');
  assert.equal(T.BUSY_LINE, undefined, 'o "programa está ocupado" saiu');
  assert.equal(T.applyingLine(violoes, a({ done: 5, song: null, phase: null, etaSec: null })), 'Aplicando nos Violões: 5 de 5 músicas');
  assert.equal(T.APPLYING_LINE, 'Aplicando: espere terminar ou cancele.');
});

test('nenhum texto com travessão', () => {
  const src = fs.readFileSync(new URL('../src/lib/trackLevelText.ts', import.meta.url), 'utf8');
  assert.ok(!src.includes('—'), 'travessão no código dos textos');
  const nouns = [violoes, guia, click, perc, orq];
  const all = [];
  for (const t of nouns) {
    all.push(T.loudestLine(t, 'A', -14, 'lufs'), T.quietestLine(t, 'B', -20, 'peak'), T.middleLine(t, -0.04, 'lufs'));
    all.push(T.spreadLine(t, 3, 'lufs'), T.loweredLine(t, -17, 'lufs', 'peak'), T.loweredLine(t, -17, 'lufs', 'boost'));
    const count = { songs: 4, measured: 4, counted: 1, unchecked: 1, weak: 1, silent: 1, failed: 0 };
    all.push(T.noSuggestionLine(t, { ...count, songs: 0 }), T.noSuggestionLine(t, { ...count, songs: 1 }), T.noSuggestionLine(t, count));
    all.push(T.noSuggestionLine(t, { ...count, measured: 1 }), T.applyKey(t), T.targetLegend(t), T.mutedRowLine(t));
    all.push(T.restoreFolderHint(t), T.undoneLine(t));
    all.push(T.appliedLine(t, 3, '⌘Z'), T.restoredLine(t, 3, '⌘Z'), T.alreadyLine(t), T.progressLine(t, 1, 2, 'A', 200));
    all.push(T.silentRowLine(t), T.willChangeLine(t, 3, 1), T.absentLine(t, ['A']));
    // sugestão nova, limitador e Aplicar
    for (const mode of ['lufs', 'peak']) {
      all.push(T.majorityLine(t, 18, 28, -0.2, mode), T.majorityLine(t, 1, 4, -0.1, mode), T.majorityLine(t, 4, 4, -18, mode));
      all.push(T.majorityLine(t, 3, 8, -18, mode), T.spreadSummaryLine(t, 0.04, -0.01, 0, mode));
      all.push(T.moveLine(-0.2, { up: 0, down: 0, fineMax: 0.03, limited: 0, heavy: 0, capped: 0 }, mode));
      all.push(T.moveLine(-0.1, { up: 2, down: 1, fineMax: null, limited: 2, heavy: 1, capped: 1 }, mode, true));
      all.push(T.cappedLine(t, -0.02, mode, ['A', 'B', 'C', 'D'], 3), T.clickLimitLine(t, -0.04, mode));
      all.push(T.willApplyLine(t, { moving: 2, target: -0.03, mode, limited: 1, maxLimitDb: 7, capped: 1, heavy: 1 }));
    }
    all.push(T.noSongCountedLine(t, count), T.noSongCountedLine(t, { ...count, measured: 1 }));
    all.push(T.mixLine(t, { offsetDb: -0.2, projectLufs: -14, target: -14, songs: 1 }));
    all.push(T.mixLine(t, { offsetDb: -4.4, projectLufs: -14, target: -18.5, songs: 2, song: 'A' }), T.mixPendingLine(t, 2));
    all.push(T.referenceLine(t, { lufs: -20, label: 'violões' }, true), T.referenceWhyLine(t, 1), T.referenceWhyLine(t, 2));
    all.push(T.peakFewLine(t, 2), T.referenceFarLine(t, -28, -20, 'violões'), T.referenceFarLine(t, -12, -20, null));
    all.push(T.heavyLimitLine(t, ['A'], true), T.heavyLimitLine(t, ['A', 'B'], false), T.appliedLimitLine(t, 3, 2, 1, '⌘Z'));
    all.push(T.nothingAppliedLine(t), T.originalTitle(t, null, -0.01), T.originalTitle(t, { name: 'A', folder: 'B' }, -0.03));
    all.push(T.applyingLine(t, { done: 0, total: 2, song: 'A', phase: 'waiting', waiting: 'busy', etaSec: 90 }));
    all.push(T.applyingLine(t, { done: 0, total: 2, song: 'A', phase: 'waiting', waiting: 'show', etaSec: 90 }));
  }
  all.push(T.FORCE_KEY, T.UNFORCE_KEY, T.FORCE_TITLE, T.UNFORCE_TITLE, T.PEAK_NO_REFERENCE_LINE, T.APPLYING_LINE);
  all.push(T.limitNote(0.02), T.limitedNowNote(7), T.forcedNote(-0.01, true), T.overAfterNote(-0.02), T.cappedNote(0, 0.01, true));
  all.push(T.notAdjustedLine(2, 'x'), T.NOW_TITLE, T.WILL_TITLE, T.GAIN_TITLE, T.LIMIT_NOW_TITLE, T.WILL_LIMIT_TITLE, T.NO_ORIGINAL_TITLE);
  all.push(T.PAUSED_LINE, T.WAIT_TURN_TAG, T.WAIT_SHOW_TAG, T.CHOOSE_TARGET_LINE, T.STOP_TO_APPLY_LINE, T.LOCKED_LINE, T.WAITING_ROW, T.MEASURING_ROW, T.STALE_ROW);
  all.push(T.IDENTIFYING_ROW, T.REMEASURING_TAG, T.UNDO_HINT, T.UNDO_GONE_HINT, T.LEVEL_MATCH_STOP_LINE, T.limitTag('peak'), T.limitTag('boost'));
  all.push(T.restoredChildLine('A', 'B', 2, '⌘Z'), T.restoreChildHint('A', 'B'), T.outPeakTitle('A', 'B', false), T.targetRangeLine(-70, -1, 'peak'));
  for (const s of all) {
    assert.ok(!s.includes('—'), s);
    assert.ok(!s.includes('-0,0'), s);
    assert.ok(!/-0(?![,\d])/.test(s), `"-0" sozinho: ${s}`);
  }
});
