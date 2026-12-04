// Sugestão do Controle de volume (src/lib/trackLevelSuggest.ts): a maioria (a janela de 3 dB com
// mais músicas), a mix real da música com menos de 3 músicas, a referência do instrumento como
// reserva e como dica, o antes e depois, o original de cada música e as marcas do limitador.
// Sinais sintéticos: as medidas entram prontas, como o medidor devolve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAJORITY_WINDOW_LU, MIN_SONGS_FOR_MAJORITY, REFERENCE_HINT_LU, appliedHere, clampTarget, majorityTarget, moveCounts,
  originalLevel, songMoves, spreadOf, suggestFor, suggestionTarget, toHalfStep, unitLimitNow,
} from '../src/lib/trackLevelSuggest.ts';
import { previewLimit } from '../src/lib/volumeLimiterCore.ts';
import { measuredGains } from '../src/lib/trackLevelCache.ts';
import { unitContext } from '../src/lib/trackLevelCore.ts';
import { majorityLine, mixLine, moveLine, trackNoun } from '../src/lib/trackLevelText.ts';

const row = (songId, lufs, peakDb, over = {}) => ({
  songId, measured: true, lufs, peakDb, outPeakDb: peakDb, outExact: true, out: null, value: lufs, peakAt: 157, activeSec: 120,
  short: false, weak: false, included: true, boostRoomDb: Infinity, songSec: 240, ...over,
});
const set = (values) => values.map((value, i) => ({ songId: `s${String(i).padStart(2, '0')}`, value }));
const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${got} (esperado ${want})`);
const REF = { kind: 'violoes', lufs: -20, label: 'violões', from: 'pasta' };
const violoes = trackNoun('track-violoes', 'Violões');
const suggest = (rows, over = {}) => suggestFor({ rows, mode: 'lufs', ref: REF, totals: new Map(), projectLufs: -14, ...over });

test('limites: janela de 3 dB, maioria a partir de 3 músicas, dica da referência acima de 6 LU', () => {
  assert.deepEqual([MAJORITY_WINDOW_LU, MIN_SONGS_FOR_MAJORITY, REFERENCE_HINT_LU], [3, 3, 6]);
});

test('passo de 0,5 com o empate para baixo, sem "-0"; o alvo dentro da faixa (PICO nunca acima de -1 dBTP)', () => {
  assert.equal(toHalfStep(-18.2), -18);
  assert.equal(toHalfStep(-18.3), -18.5);
  assert.equal(toHalfStep(-18.25), -18.5, 'empate: meio passo para baixo (mais folga)');
  assert.equal(toHalfStep(-17.75), -18);
  assert.ok(Object.is(toHalfStep(-0.1), 0));
  assert.ok(Object.is(toHalfStep(0.1), 0));
  assert.equal(clampTarget(-0.5, 'peak'), -1);
  assert.equal(clampTarget(-3, 'lufs'), -6);
  assert.equal(clampTarget(-80, 'lufs'), -70);
});

test('maioria: a janela de 3 dB com mais músicas; alvo = mediana dela em passos de 0,5', () => {
  const p = majorityTarget(set([-25, -23, -18.8, -18.5, -18, -17.6, -17.2, -18.3, -12, -11]), 'lufs');
  assert.equal(p.target, -18);
  assert.deepEqual([p.members, p.counted, p.lo, p.hi, p.up, p.down], [6, 10, -18.8, -17.2, 2, 2]);
  near(p.median, -18.15, 1e-9, 'mediana da janela');
  near(p.fineMax, 0.8, 1e-9, 'maior ajuste fino');
  near(p.movement, 27.8, 1e-9, 'movimento total');
  // Guia: uma música fora (a gravação mais baixa) e 4 juntas
  const g = majorityTarget(set([-20.3, -14, -13.5, -15, -14.5]), 'lufs');
  assert.deepEqual([g.target, g.members, g.up, g.down], [-14.5, 4, 1, 0]);
  assert.equal(majorityTarget([], 'lufs'), null);
});

test('maioria: borda inclusiva; empate na contagem fica com o menor movimento e, de novo empatado, com o alvo mais baixo', () => {
  const edge = majorityTarget(set([-20.3, -17.3, -10]), 'lufs');
  assert.equal(edge.members, 2, 'a 3,0 LU exatos ainda é da janela');
  const tie = majorityTarget(set([-20, -17, -14]), 'lufs');
  // duas janelas de 2 músicas com o mesmo movimento (7,5): fica a mais baixa
  assert.deepEqual([tie.target, tie.members, tie.lo, tie.hi, tie.up, tie.down], [-18.5, 2, -20, -17, 0, 1]);
  // espalhadas (nenhuma a até 3 LU de outra): o alvo que mexe menos; -25 e -20 empatam, fica -25
  const far = majorityTarget(set([-30, -25, -20, -15]), 'lufs');
  assert.deepEqual([far.target, far.members], [-25, 1]);
  // a contagem manda antes do movimento
  const count = majorityTarget(set([-30, -29, -28, -10, -10.5]), 'lufs');
  assert.equal(count.target, -29);
});

test('exemplo do dono: 18 de 28 músicas perto de -18; sobem 6, descem 4, 2 com limitador', () => {
  const rows = [];
  const lows = [[-26, -8], [-25.5, -8], [-25, -15], [-24.5, -14.5], [-24, -14], [-23.5, -13.5]];
  lows.forEach(([v, pk], i) => rows.push(row(`baixa${i}`, v, pk)));
  const mids = [-19.4, -19.2, -19, -18.8, -18.6, -18.4, -18.2, -18.1, -18, -18, -17.9, -17.8, -17.6, -17.4, -17.2, -17, -16.8, -16.6];
  mids.forEach((v, i) => rows.push(row(`meio${i}`, v, v + 10)));
  [-12, -11.5, -11, -10.5].forEach((v, i) => rows.push(row(`alta${i}`, v, v + 10)));
  const s = suggest(rows);
  assert.equal(s.kind, 'majority');
  assert.deepEqual([s.target, s.counted, s.pick.members, s.refFar], [-18, 28, 18, null]);
  const previews = new Map(rows.map((r) => [r.songId, previewLimit(r, s.target, 'lufs')]));
  const c = moveCounts(s.target, rows, previews, s.pick);
  assert.deepEqual([c.up, c.down, c.limited, c.heavy, c.capped], [6, 4, 2, 0, 0]);
  near(c.fineMax, 1.4, 1e-9, 'ajuste fino dentro da janela');
  near(c.maxLimitDb, 1, 1e-9, 'maior redução');
  assert.equal(majorityLine(violoes, s.pick.members, s.counted, s.target, 'lufs'), 'A maioria dos Violões (18 de 28 músicas) está perto de -18 LUFS.');
  assert.equal(moveLine(s.target, c, 'lufs'), 'Sugestão: -18. Sobem 6, descem 4, 2 com limitador.');
  // desmarcada e medida fraca ficam fora da conta
  const out = suggest(rows.map((r, i) => (i < 2 ? { ...r, included: false } : i < 4 ? { ...r, weak: true } : r)));
  assert.equal(out.counted, 24);
  // fora da maioria (sem janela), sobe e desce pelo sinal do ganho
  const plain = moveCounts(-18, [row('a', -20, -10), row('b', -18.05, -8), row('c', -15, -5)], new Map(), null);
  assert.deepEqual([plain.up, plain.down, plain.fineMax], [1, 1, null]);
});

test('PICO com 3 músicas ou mais: a maioria, nunca acima de -1 dBTP; sem dica de referência', () => {
  const rows = [row('a', -20, -0.5, { value: -0.5 }), row('b', -20, -0.8, { value: -0.8 }), row('c', -20, -0.6, { value: -0.6 })];
  const s = suggestFor({ rows, mode: 'peak', ref: REF, totals: new Map(), projectLufs: -14 });
  assert.equal(s.kind, 'majority');
  assert.equal(s.target, -1);
  assert.equal(s.refFar, null);
});

test('referência do instrumento como dica: só com a maioria a mais de 6 LU dela', () => {
  const at = (v) => suggest([row('a', v, v + 10), row('b', v - 0.5, v + 10), row('c', v + 0.5, v + 10)]);
  assert.equal(at(-28).refFar, -8);
  assert.equal(at(-26).refFar, null, '6 LU exatos: sem dica');
  assert.equal(at(-13).refFar, 7);
  assert.equal(at(-23).refFar, null);
});

test('menos de 3 músicas: pela mix real da música (o total como o IGUALAR mede)', () => {
  const one = [row('a', -23, -10)];
  const s = suggest(one, { totals: new Map([['a', -14]]) });
  assert.deepEqual(
    [s.kind, s.target, s.offsetDb, s.songs, s.projectLufs, s.counted],
    ['mix', -23, -9, 1, -14, 1],
  );
  assert.equal(moveLine(s.target, null, 'lufs'), 'Sugestão: -23.');
  assert.equal(
    mixLine(violoes, s),
    'Na mix desta música, os Violões estão 9 dB abaixo do total. Com a música no nível de referência do projeto (-14 LUFS), eles ficam em -23.',
  );
  // o nível de referência do projeto é o alvo do IGUALAR
  assert.equal(suggest(one, { totals: new Map([['a', -14]]), projectLufs: -16 }).target, -25);
  // 2 músicas: a mediana das diferenças (-9 e -8)
  const two = [row('a', -23, -10), row('b', -21, -8)];
  const m = suggest(two, { totals: new Map([['a', -14], ['b', -13]]) });
  assert.deepEqual([m.kind, m.target, m.songs], ['mix', -22.5, 2]);
  near(m.offsetDb, -8.5, 1e-9, 'diferença do meio');
  // uma sem total (não dá para medir) e a outra medida: a medida vale
  assert.deepEqual(
    (({ kind, target, songs }) => [kind, target, songs])(suggest(two, { totals: new Map([['a', -14], ['b', null]]) })),
    ['mix', -23, 1],
  );
  // uma ainda medindo: espera
  assert.equal(suggest(two, { totals: new Map([['a', -14]]) }).kind, 'mix-pending');
  assert.equal(suggestionTarget(suggest(two, { totals: new Map([['a', -14]]) })), null);
});

test('sem o total da música: a referência do instrumento; no PICO não há referência; sem música na conta, nada', () => {
  const two = [row('a', -23, -10), row('b', -21, -8)];
  const r = suggest(two, { totals: new Map([['a', null], ['b', null]]) });
  assert.deepEqual([r.kind, r.target, r.counted], ['reference', -20, 2]);
  assert.equal(suggestionTarget(r), -20);
  const pads = suggest(two, { totals: new Map([['a', null], ['b', null]]), ref: { kind: 'cordas', lufs: -22, label: 'cordas e pads', from: 'nome' } });
  assert.equal(pads.target, -22);
  const peak = suggestFor({ rows: two, mode: 'peak', ref: REF, totals: new Map(), projectLufs: -14 });
  assert.deepEqual([peak.kind, peak.counted, suggestionTarget(peak)], ['peak-none', 2, null]);
  assert.equal(suggest([row('a', -20, -10, { included: false })]), null);
  assert.equal(suggestionTarget(null), null);
});

test('antes e depois: diferença entre a mais alta e a mais baixa; a música muda a partir de 0,1 dB', () => {
  const s = spreadOf([{ songId: 'a', value: -14 }, { songId: 'b', value: -20.8 }, { songId: 'c', value: null }]);
  near(s.spread, 6.8, 1e-9, 'diferença');
  assert.deepEqual([s.loudest, s.quietest], ['a', 'b']);
  assert.equal(spreadOf([{ songId: 'a', value: -14 }]), null);
  assert.equal(songMoves(-18, -18.05), false);
  assert.equal(songMoves(-18, -18.3), true);
  assert.equal(songMoves(null, -18), false);
  assert.equal(songMoves(-18, null), true);
});

test('original da música: a medida sem o ganho desta unidade (o Desfazer e outro alvo partem dele)', () => {
  const tracks = [
    { id: 'track-violoes', volume: 0.8, pan: 0, children: ['violao-1', 'violao-2'], outputChannel: 5, outputStereo: false },
    { id: 'violao-1', parentId: 'track-violoes', volume: 0.8, pan: 0 },
    { id: 'violao-2', parentId: 'track-violoes', volume: 0.8, pan: 0.3 },
  ];
  const clipsWith = (fa, fb) => [
    { id: 'a', trackId: 'violao-1', songId: 's1', startTime: 1, duration: 30, gain: fa, ...(fa !== 1 ? { volumeBase: 1, volumeUnits: { 'track-violoes': fa } } : {}) },
    { id: 'b', trackId: 'violao-2', songId: 's1', startTime: 2, duration: 30, gain: 0.5 * fb, ...(fb !== 1 ? { volumeBase: 0.5, volumeUnits: { 'track-violoes': fb } } : {}) },
  ];
  const ctx = unitContext(tracks, 'track-violoes', false);
  const entryAt = (clips) => ({
    v: 3, sig: 'S', gains: measuredGains(ctx, 's1', clips, 'unit'),
    lufsS: -14, lufsM: -17, peak: 0.5, peakM: 0.4, peakAt: 10, peakAtM: 11, activeSec: 120,
  });
  // aplicado +6,02 dB (x2) nos dois clipes: o original fica 6,02 dB abaixo do que toca
  const up = clipsWith(2, 2);
  const o = originalLevel({ entry: entryAt(up), sig: 'S', restGains: {} }, ctx, 's1', up, 'track-violoes');
  near(o.lufsS, -14 - 20 * Math.log10(2), 1e-9, 'LUFS do original');
  near(o.peak, 0.25, 1e-12, 'pico do original');
  // sem ajuste: o original é o que toca
  const plain = clipsWith(1, 1);
  const same = originalLevel({ entry: entryAt(plain), sig: 'S', restGains: {} }, ctx, 's1', plain, 'track-violoes');
  assert.deepEqual([same.lufsS, same.shiftDb], [-14, 0]);
  // ganho desigual entre os clipes: não dá para saber sem medir de novo
  const mixed = clipsWith(2, 1);
  assert.equal(originalLevel({ entry: entryAt(mixed), sig: 'S', restGains: {} }, ctx, 's1', mixed, 'track-violoes'), null);
  assert.equal(originalLevel({ entry: null, sig: 'S', restGains: {} }, ctx, 's1', up, 'track-violoes'), null);
  assert.equal(originalLevel({ entry: entryAt(up), sig: null, restGains: {} }, ctx, 's1', up, 'track-violoes'), null);
});

test('marca do limitador: já aplicada neste alvo (a mesma conta do núcleo) e a redução de agora', () => {
  const plan = {
    sampleRate: 48000,
    clips: [{ id: 'a', trackId: 'violao-1', at: 100, srcFrame: 0, frames: 4800, bus: 0 }, { id: 'r', trackId: 'x', at: 0, srcFrame: 0, frames: 10, bus: 1 }],
  };
  const mark = (over = {}) => ({ orig: 'o', key: 'k', units: { 'track-violoes': { env: 'e', maxDb: 3, target: -18, map: [48000, 100, 0, 4800], ...over } } });
  const clips = (over) => [{ id: 'a', volumeLimit: mark(over) }];
  const u = 'track-violoes';
  assert.equal(appliedHere(plan, clips(), u, -18, false), true);
  assert.equal(appliedHere(plan, clips(), u, -17.5, false), false, 'outro alvo');
  assert.equal(appliedHere(plan, clips({ map: [48000, 101, 0, 4800] }), u, -18, false), false, 'o clipe mudou de lugar');
  assert.equal(appliedHere({ ...plan, sampleRate: 44100 }, clips(), u, -18, false), false, 'outra taxa');
  assert.equal(appliedHere(plan, clips({ shortDb: 1.2 }), u, -18, false), true, 'segurada pelo teto, sem IGUALAR MESMO ASSIM');
  assert.equal(appliedHere(plan, clips({ shortDb: 1.2 }), u, -18, true), false, 'pediu IGUALAR MESMO ASSIM');
  assert.equal(appliedHere(plan, clips({ forced: true }), u, -18, true), true);
  assert.equal(appliedHere(plan, clips({ forced: true }), u, -18, false), false, 'voltou ao teto');
  assert.equal(appliedHere(plan, [{ id: 'a' }], u, -18, false), false, 'sem marca');
  assert.equal(appliedHere({ ...plan, clips: [plan.clips[1]] }, clips(), u, -18, false), false, 'nenhum clipe da unidade soa');
  const env = (over) => ({ env: 'e', target: -18, map: [1, 0, 0, 1], ...over });
  const two = [
    { id: 'a', volumeLimit: { orig: 'o', key: 'k', units: { u: env({ maxDb: 2 }) } } },
    { id: 'b', volumeLimit: { orig: 'o', key: 'k', units: { u: env({ maxDb: 3.5, shortDb: 0.8, peakAt: 155 }), outra: env({ maxDb: 9 }) } } },
    { id: 'c' },
  ];
  assert.deepEqual(unitLimitNow(two, 'u'), { maxDb: 3.5, shortDb: 0.8, forced: false, peakAt: 155, target: -18 });
  assert.equal(unitLimitNow(two, 'nenhuma'), null);
});
