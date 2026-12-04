// Conselheiro do Controle de volume (src/lib/trackLevelAdvisor.ts): as regras, os limites e os
// textos (sempre com o nome da trilha). O alvo sempre chega: os avisos do pico viraram avisos do
// limitador (teto da redução, redução forte, click), e nenhuma regra sugere igualar todas as trilhas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLICK_PEAK_MARGIN, FAR_OUTLIER_LU, ISOLATED_PEAK_DB, LITTLE_PLAY_FRACTION, OFF_TARGET_DB, OUTLIER_LU,
  OUTPUT_PEAK_DBFS, QUIET_TARGET_LUFS, advise,
} from '../src/lib/trackLevelAdvisor.ts';
import { suggestTarget } from '../src/lib/trackLevel.ts';
import { suggestFor } from '../src/lib/trackLevelSuggest.ts';
import { previewLimit } from '../src/lib/volumeLimiterCore.ts';
import { trackNoun } from '../src/lib/trackLevelText.ts';

const row = (songId, lufs, peakDb, over = {}) => ({
  songId, measured: true, lufs, peakDb, outPeakDb: peakDb, outExact: true, out: null, value: lufs, peakAt: 157, activeSec: 120,
  short: false, weak: false, included: true, boostRoomDb: 12.04, songSec: 240, ...over,
});

const violoes = trackNoun('track-violoes', 'Violões');
const route = (over = {}) => ({ format: 'mono', dest: 'direct', magic: false, label: 'Saída 5 · mono', folderId: 'track-violoes', followsFolder: false, ...over });
const REF_VIOLOES = { kind: 'violoes', lufs: -20, label: 'violões', from: 'pasta' };

function input(over = {}) {
  const rows = over.rows ?? [row('a', -18, -8), row('b', -19, -9), row('c', -17.5, -7.5)];
  return {
    noun: violoes, folderId: 'track-violoes', mode: 'lufs', rows, songName: (id) => `Música ${id}`,
    suggestion: suggestTarget(rows, over.mode ?? 'lufs'), target: null, route: route(),
    followsSongLevel: true, levelMatch: { on: false }, folderFaderDb: 0, antiClip: true,
    children: [], soloSongs: new Set(), remembered: null, hasVolumeMatch: false, ...over,
  };
}

/** A prévia de cada música no alvo, como a janela calcula (a partir do original). */
const previewsAt = (rows, target, forced = new Set()) =>
  new Map(rows.map((r) => [r.songId, previewLimit(r, target, 'lufs', { force: forced.has(r.songId) })]));

const texts = (notes) => notes.map((n) => n.text);
const ids = (notes) => (notes ?? []).map((n) => n.id);

test('limites das regras', () => {
  assert.deepEqual(
    [OUTLIER_LU, FAR_OUTLIER_LU, LITTLE_PLAY_FRACTION, ISOLATED_PEAK_DB, CLICK_PEAK_MARGIN, QUIET_TARGET_LUFS, OFF_TARGET_DB, OUTPUT_PEAK_DBFS],
    [3, 6, 0.1, 8, 2, -30, 0.5, -0.1],
  );
});

test('IGUALAR ligado com a pasta numa saída da placa: alerta em primeiro, com a faixa real e a tecla de desligar', () => {
  const r = advise(input({
    levelMatch: { on: true, minDb: -3, maxDb: 4.5, measuring: true },
    folderFaderDb: 0,
    children: [{ id: 'v2', name: 'Violão 2', mute: true, faderDb: 0 }],
  }));
  const first = r.general[0];
  assert.equal(first.id, 'level-match-direct');
  assert.equal(first.level, 'alert');
  assert.equal(first.text, 'O IGUALAR está ligado: na Saída 5 os Violões mudam junto com o nível de cada música (de -3,0 a +4,5 dB). Para o técnico de PA receber os Violões no mesmo volume, desligue o IGUALAR.');
  assert.deepEqual(first.action, { kind: 'level-match-off', label: 'DESLIGAR O IGUALAR' });
  assert.equal(
    r.general[1].text,
    'O IGUALAR está medindo de novo as músicas que mudaram. Até a medida nova, cada uma segue com o ajuste de antes; depois o nível dela pode mudar um pouco.',
  );
  // no Master: só informação
  const m = advise(input({ levelMatch: { on: true }, route: route({ dest: 'master', label: 'Master L/R' }) }));
  assert.equal(m.general[0].level, 'info');
  assert.equal(m.general[0].text, 'Com o IGUALAR ligado, cada música sobe ou desce inteira no Master: os Violões continuam iguais em relação à banda.');
  // Guia, Click e Maestro não seguem o nível da música: sem aviso
  assert.deepEqual(ids(advise(input({ levelMatch: { on: true }, followsSongLevel: false })).general), []);
});

test('fora da curva: mais de 3 LU avisa, mais de 6 LU alerta; o desvio robusto (MAD) sai junto', () => {
  const rows = [row('a', -18, -8), row('b', -18.5, -8), row('c', -17.6, -8), row('d', -14.2, -5), row('e', -25, -15)];
  const r = advise(input({ rows }));
  // mediana -18
  assert.deepEqual(texts(r.bySong.get('d')), ['Fora da curva: 3,8 LU acima do normal dos Violões']);
  assert.equal(r.bySong.get('d')[0].level, 'warn');
  assert.deepEqual(texts(r.bySong.get('e')), ['Muito fora da curva: 7,0 LU abaixo do normal dos Violões']);
  assert.equal(r.bySong.get('e')[0].level, 'alert');
  assert.equal(r.bySong.get('a'), undefined);
  assert.equal(r.mad, 0.5);
  // com menos de 3 músicas na conta não há "normal"
  assert.equal(advise(input({ rows: [row('a', -18, -8), row('b', -25, -9)] })).bySong.get('b'), undefined);
});

test('pouco áudio: menos de 3 s fica fora; menos de 10% da música é só informação', () => {
  const rows = [row('a', -18, -8), row('b', -18, -8), row('w', -18, -8, { activeSec: 2, weak: true }), row('p', -18, -8, { activeSec: 23, songSec: 240 })];
  const r = advise(input({ rows }));
  assert.deepEqual(texts(r.bySong.get('w')), ['Muito pouco áudio (2 s): a medida é fraca e fica fora da sugestão']);
  assert.deepEqual(texts(r.bySong.get('p')), ['Toca pouco nesta música (0:23): a medida vale para o trecho em que toca']);
  assert.equal(r.bySong.get('p')[0].level, 'info');
});

test('pico isolado, original acima de -1 dBTP e original saturado', () => {
  // crista normal 10 dB; a música c tem 19 dB (9 dB acima)
  const rows = [row('a', -18, -8), row('b', -19, -9), row('e', -18.5, -8.5), row('f', -17.5, -7.5), row('c', -18, 1), row('d', -18, -0.6, { peakAt: 61 })];
  const r = advise(input({ rows }));
  const c = texts(r.bySong.get('c'));
  assert.ok(c.includes('Pico isolado em 2:37: confira se é um estalo (ao subir, é ele que passa pelo limitador)'));
  assert.ok(c.includes('O original chega a +1,0 dBTP (pode ter distorção gravada)'));
  assert.equal(r.bySong.get('c')[0].level, 'alert', 'o mais grave primeiro');
  assert.deepEqual(texts(r.bySong.get('d')), ['O original já passa de -1 dBTP']);
  const z = advise(input({ rows: [row('a', -18, -8), row('b', -18, 0)] }));
  assert.ok(texts(z.bySong.get('b')).includes('O original chega a 0,0 dBTP (pode ter distorção gravada)'));
});

test('alvo que passaria de -1 dBTP: o limitador entra só na música que precisa, sem aviso de alvo inalcançável', () => {
  // alvo -16; mediana -17,5 (ninguém fora da curva) e crista típica de 15 dB (sem pico isolado)
  const rows = [
    row('a', -19.5, -1.2), // +3,5 dB: o pico iria a +2,3 dBTP (3,3 dB acima do teto): o teto de 3 dB segura 0,3 dB abaixo
    row('b', -18, -6), // +2 dB: pico em -4, só o ganho
    row('c', -17, -2), // +1 dB: pico em -1 exato, sem limitador
    row('d', -18.5, -3), // +2,5 dB: pico em -0,5, limitador de 0,5 dB
    row('e', -15, -0.5), // desce 1 dB: descer nunca limita
    row('j', -15.8, -0.5), // desce 0,2 dB: o pico continua acima do teto
  ];
  const r = advise(input({ rows, target: -16, previews: previewsAt(rows, -16) }));
  assert.equal(r.general.find((n) => n.id === 'unreachable'), undefined, 'o alvo sempre chega');
  const capped = r.general.find((n) => n.id === 'capped');
  assert.equal(capped.level, 'warn');
  assert.equal(capped.text, 'Com o alvo de -16,0 LUFS, os Violões ficam um pouco abaixo dele em 1 música para não amassar (o limitador para em 3,0 dB): Música a. Na linha da música, IGUALAR MESMO ASSIM leva ao alvo.');
  assert.deepEqual(texts(r.bySong.get('a')), ['Trecho bem mais alto em 2:37 (solo?): vai ficar 0,3 dB abaixo do alvo para não amassar']);
  assert.equal(r.bySong.get('b'), undefined);
  assert.equal(r.bySong.get('c'), undefined, 'no teto exato, sem limitador');
  assert.deepEqual(texts(r.bySong.get('d')), ['Vai passar pelo limitador: até 0,5 dB nos picos']);
  assert.equal(r.bySong.get('d')[0].level, 'info');
  assert.deepEqual(texts(r.bySong.get('e')), ['O original já passa de -1 dBTP']);
  assert.deepEqual(texts(r.bySong.get('j')), ['O pico fica em -0,7 dBTP depois do ajuste: o original já passa de -1 dBTP e descer não passa pelo limitador']);
  // IGUALAR MESMO ASSIM: a música chega ao alvo; acima de 6 dB, alerta na linha e aviso geral
  const hot = [row('a', -19, -2), row('k', -22, -2)];
  const f = advise(input({ rows: hot, target: -14, previews: previewsAt(hot, -14, new Set(['a', 'k'])) }));
  assert.equal(f.general.find((n) => n.id === 'capped'), undefined);
  assert.deepEqual(texts(f.bySong.get('a')), ['Vai igualar mesmo assim: 4,0 dB de redução nos picos']);
  assert.equal(f.bySong.get('a')[0].level, 'warn');
  assert.deepEqual(texts(f.bySong.get('k')), ['Vai igualar mesmo assim: 7,0 dB de redução nos picos (acima de 6 dB o ataque perde força)']);
  assert.equal(f.bySong.get('k')[0].level, 'alert');
  assert.equal(
    f.general.find((n) => n.id === 'heavy-limit').text,
    'Os Violões vão passar de 6 dB de limitador em 1 música (o ataque perde força): Música k.',
  );
});

test('limitador como está agora (sem alvo novo): limitada, ficou abaixo pelo teto, igualada mesmo assim', () => {
  const rows = [row('a', -19.5, -8), row('b', -18, -8), row('c', -18.1, -8), row('d', -18, -8)];
  const limitsNow = new Map([
    ['a', { maxDb: 3, shortDb: 1.5, forced: false, peakAt: 155 }],
    ['b', { maxDb: 2.4, shortDb: 0, forced: false, peakAt: 10 }],
    ['c', { maxDb: 7.2, shortDb: 0, forced: true, peakAt: 61 }],
  ]);
  const r = advise(input({ rows, limitsNow, remembered: { value: -18, mode: 'lufs', format: 'mono' }, hasVolumeMatch: true }));
  assert.deepEqual(texts(r.bySong.get('a')), ['Trecho bem mais alto em 2:35 (solo?): ficou 1,5 dB abaixo do alvo para não amassar'], 'sem o aviso de fora do alvo');
  assert.equal(r.bySong.get('a')[0].level, 'warn');
  assert.deepEqual(texts(r.bySong.get('b')), ['Limitada em 2,4 dB nos picos']);
  assert.equal(r.bySong.get('b')[0].level, 'info');
  assert.deepEqual(texts(r.bySong.get('c')), ['Igualada mesmo assim: 7,2 dB de redução nos picos (acima de 6 dB o ataque perde força)']);
  assert.equal(r.bySong.get('c')[0].level, 'alert');
  assert.equal(r.bySong.get('d'), undefined);
  // a música que muda segue a prévia, não o que ficou
  const p = advise(input({ rows, limitsNow, target: -18, previews: new Map([['a', previewLimit(rows[0], -18, 'lufs')]]) }));
  assert.ok(!texts(p.bySong.get('a') ?? []).some((s) => s.startsWith('Trecho bem mais alto')));
});

test('click: pico igual e LUFS variando sugere medir pelo pico; com limitador, também', () => {
  const click = trackNoun('track-click', 'Click');
  const rows = [row('a', -20, -3), row('b', -14, -3.2), row('c', -17, -3.1)];
  const r = advise(input({ noun: click, folderId: 'track-click', rows }));
  const n = r.general.find((x) => x.id === 'click-peak');
  assert.ok(n);
  assert.equal(n.text, 'O Click tem o mesmo pico em todas as músicas, mas o LUFS varia 6,0 LU (subdivisão e acentos). Para o click, igualar pelo pico mantém cada batida no mesmo nível.');
  assert.deepEqual(n.action, { kind: 'measure-peak', label: 'MEDIR PELO PICO' });
  // no modo PICO não repete
  assert.equal(advise(input({ noun: click, folderId: 'track-click', rows, mode: 'peak' })).general.find((x) => x.id === 'click-peak'), undefined);
  // o click passaria pelo limitador: as batidas perdem ataque
  const hot = [row('a', -20, -3), row('b', -19, -2), row('c', -18, -1.5)];
  const l = advise(input({ noun: click, folderId: 'track-click', rows: hot, target: -14, previews: previewsAt(hot, -14) }));
  const k = l.general.find((x) => x.id === 'click-limit');
  assert.equal(k.text, 'O Click passa pelo limitador com o alvo de -14,0 LUFS: as batidas perdem ataque. Para o click, igualar pelo pico mantém cada batida inteira.');
  assert.deepEqual(k.action, { kind: 'measure-peak', label: 'MEDIR PELO PICO' });
});

test('sugestão muito baixa: informação com o alvo até onde a trilha sobe sem limitador', () => {
  const rows = [row('a', -34, -20), row('b', -33, -19), row('c', -35, -21)];
  const r = advise(input({ rows }));
  const n = r.general.find((x) => x.id === 'quiet-target');
  assert.ok(n);
  // crista 14 dB: -1 - 14 - 1 = -16
  assert.equal(n.text, 'Sugestão abaixo de -30 LUFS: normal para trilha de apoio. Com alvo até -16,0 LUFS, os Violões sobem sem limitador na maioria das músicas.');
  // a sugestão nova (pela maioria) também serve
  const s = suggestFor({ rows, mode: 'lufs', ref: REF_VIOLOES, totals: new Map(), projectLufs: -14 });
  assert.ok(advise(input({ rows, suggestion: s })).general.some((x) => x.id === 'quiet-target'));
});

test('referência do instrumento como dica: a maioria longe dela (mais de 6 LU), com a tecla USAR', () => {
  const rows = [row('a', -28, -18), row('b', -28.5, -18), row('c', -27.5, -18), row('d', -28.2, -18)];
  const s = suggestFor({ rows, mode: 'lufs', ref: REF_VIOLOES, totals: new Map(), projectLufs: -14 });
  assert.equal(s.kind, 'majority');
  const r = advise(input({ rows, suggestion: s }));
  const n = r.general.find((x) => x.id === 'reference-far');
  assert.equal(n.level, 'info');
  assert.equal(n.text, 'A sugestão para os Violões (-28 LUFS) fica 8,0 LU abaixo da referência de violões numa saída separada no PA (-20 LUFS). Se o técnico de PA pedir mais sinal, use -20.');
  assert.deepEqual(n.action, { kind: 'use-target', label: 'USAR -20', value: -20 });
  // perto da referência: sem dica; instrumento desconhecido: sem o nome
  const near = rows.map((x) => ({ ...x, value: x.value + 4, lufs: x.lufs + 4 }));
  const s2 = suggestFor({ rows: near, mode: 'lufs', ref: REF_VIOLOES, totals: new Map(), projectLufs: -14 });
  assert.equal(advise(input({ rows: near, suggestion: s2 })).general.find((x) => x.id === 'reference-far'), undefined);
  const other = suggestFor({ rows, mode: 'lufs', ref: { kind: 'outro', lufs: -20, label: 'outro instrumento', from: 'padrao' }, totals: new Map(), projectLufs: -14 });
  assert.match(advise(input({ rows, suggestion: other })).general.find((x) => x.id === 'reference-far').text, /abaixo da referência numa saída separada/);
});

test('fader da pasta acima de 0 dB: pico na saída com e sem ANTI-CLIP', () => {
  const rows = [row('a', -18, -2), row('b', -18, -4)];
  const on = advise(input({ rows, folderFaderDb: 3, antiClip: true })).general.find((x) => x.id === 'output-peak');
  assert.equal(on.level, 'warn');
  assert.equal(on.text, 'O fader dos Violões está em +3,0 dB: o pico na saída chega a +1,0 dBFS e o ANTI-CLIP segura.');
  const off = advise(input({ rows, folderFaderDb: 3, antiClip: false })).general.find((x) => x.id === 'output-peak');
  assert.equal(off.level, 'alert');
  assert.match(off.text, /pode distorcer \(ANTI-CLIP desligado\)\.$/);
  assert.equal(advise(input({ rows, folderFaderDb: 0.5 })).general.find((x) => x.id === 'output-peak'), undefined);
  // a música que muda conta com o pico de depois (o limitador segura em -1 dBTP)
  const hot = [row('a', -24, -10), row('b', -18, -4)];
  const after = advise(input({ rows: hot, target: -14, previews: previewsAt(hot, -14), folderFaderDb: 3 })).general.find((x) => x.id === 'output-peak');
  assert.match(after.text, /chega a \+2,0 dBFS/);
});

test('modo "só esta": o pico olhado é o da saída da pasta (a filha com as outras trilhas)', () => {
  const out = { y: 1, r: 0.8, c: 0.3, kU: 1, kR: 1 };
  const rows = [
    row('a', -22, -10.5, { out, outPeakDb: -0.4 }),
    row('b', -23, -11, { out, outPeakDb: -6 }),
    row('c', -21, -9, { out, outPeakDb: -5 }),
  ];
  const r = advise(input({ rows }));
  assert.deepEqual(texts(r.bySong.get('a')), ['Na saída da pasta, com as outras trilhas, o pico já chega a -0,4 dBTP']);
  assert.equal(r.bySong.get('b'), undefined);
  // fader da pasta acima de 0: a conta usa a saída da pasta, não a filha sozinha
  const hot = advise(input({ rows, folderFaderDb: 1 })).general.find((x) => x.id === 'output-peak');
  assert.match(hot.text, /chega a \+0,6 dBFS/);
});

test('filhas mudas ou com fader fora de 0 dB, e clipe em solo', () => {
  const r = advise(input({
    children: [{ id: 'v1', name: 'Violão 1', mute: false, faderDb: 0 }, { id: 'v2', name: 'Violão 2', mute: true, faderDb: 0 }, { id: 'v3', name: 'Violão 3', mute: false, faderDb: -6 }],
    soloSongs: new Set(['b']),
  }));
  assert.ok(texts(r.general).includes('Violão 2 está mudo: a medida conta os Violões como saem hoje.'));
  assert.ok(texts(r.general).includes('Violão 3 está com o fader em -6,0 dB: a medida conta os Violões como saem hoje.'));
  assert.ok(!texts(r.general).some((s) => s.startsWith('Violão 1')));
  assert.deepEqual(texts(r.bySong.get('b')), ['Há clipe em solo nesta música: a medida segue o solo.']);
});

test('saída trocada desde o último Aplicar e música nova fora do alvo lembrado (pelo que toca agora)', () => {
  const rem = { value: -18, mode: 'lufs', format: 'stereo' };
  const r = advise(input({ remembered: rem, hasVolumeMatch: true }));
  assert.ok(texts(r.general).includes('O alvo foi aplicado com a saída em estéreo; agora ela é mono. Aplique de novo.'));
  // mesma saída: a música que ficou fora do alvo ganha a nota
  const rows = [row('a', -18, -8), row('b', -18.2, -8), row('novo', -21, -8)];
  const s = advise(input({ rows, remembered: { ...rem, format: 'mono' }, hasVolumeMatch: true }));
  assert.deepEqual(texts(s.bySong.get('novo')), ['fora do alvo aplicado antes (-18,0 LUFS)']);
  assert.equal(s.bySong.get('b'), undefined, 'dentro de 0,5');
  // sem ajuste do Controle de volume nos clipes, não há o que lembrar
  assert.equal(advise(input({ rows, remembered: { ...rem, format: 'mono' }, hasVolumeMatch: false })).bySong.get('novo'), undefined);
  // o original difere, mas o que toca agora está no alvo: sem nota
  const orig = [row('a', -24, -14), row('b', -12, -2)];
  const now = [row('a', -18, -8), row('b', -18, -8)];
  assert.equal(advise(input({ rows: orig, nowRows: now, remembered: { ...rem, format: 'mono' }, hasVolumeMatch: true })).bySong.get('a'), undefined);
});

test('saída desligada: aviso', () => {
  const r = advise(input({ route: route({ dest: 'off', format: 'stereo', label: 'Desligado' }) }));
  assert.ok(texts(r.general).includes('Os Violões estão sem saída (Desligado): a medida vale para quando voltarem a tocar.'));
});

test('nenhuma regra sugere igualar todas as trilhas; as teclas só preenchem o alvo, mudam a medida ou desligam o IGUALAR', () => {
  const rows = [row('a', -28, -2), row('b', -28.5, -18), row('c', -27.5, -18), row('d', -40, -30), row('e', -12, 0.5)];
  const s = suggestFor({ rows, mode: 'lufs', ref: REF_VIOLOES, totals: new Map(), projectLufs: -14 });
  const r = advise(input({
    rows, suggestion: s, target: -14, previews: previewsAt(rows, -14, new Set(['a'])), levelMatch: { on: true },
    folderId: 'track-click', noun: trackNoun('track-click', 'Click'),
  }));
  const all = [...r.general, ...[...r.bySong.values()].flat()];
  assert.ok(all.length > 4);
  for (const n of all) {
    assert.ok(!/igualar todas|todas as trilhas/i.test(n.text), n.text);
    if (n.action) assert.ok(['measure-peak', 'use-target', 'level-match-off'].includes(n.action.kind));
  }
});

test('nenhum texto do conselheiro com travessão nem "-0,0"', () => {
  const rows = [row('a', -24, 0), row('b', -14, -0.5, { activeSec: 2, weak: true }), row('c', -18, -8, { activeSec: 10 }), row('d', -40, -30), row('f', -13.9, -0.6)];
  const limitsNow = new Map([['c', { maxDb: 3, shortDb: 0.04, forced: false, peakAt: 1 }], ['d', { maxDb: 6.5, shortDb: 0, forced: true, peakAt: 0 }]]);
  for (const forced of [new Set(), new Set(['a', 'd'])]) {
    const r = advise(input({
      rows, target: -10, levelMatch: { on: true, minDb: -0.01, maxDb: 2, measuring: true }, folderFaderDb: 2, antiClip: false,
      children: [{ id: 'k', name: 'K', mute: true, faderDb: 0 }], soloSongs: new Set(['a']),
      remembered: { value: -18, mode: 'lufs', format: 'stereo' }, hasVolumeMatch: true,
      previews: previewsAt(rows.slice(0, 2), -10, forced), limitsNow,
    }));
    const all = [...texts(r.general), ...[...r.bySong.values()].flatMap(texts)];
    assert.ok(all.length > 5);
    for (const s of all) {
      assert.ok(!s.includes('—'), s);
      assert.ok(!s.includes('-0,0'), s);
    }
  }
});
