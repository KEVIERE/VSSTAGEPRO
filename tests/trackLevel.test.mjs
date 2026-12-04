// Contas do Controle de volume (src/lib/trackLevel.ts): a linha de cada música, o meio-termo
// sugerido (mais alta, mais baixa e mediana da trilha), o ganho de cada música com o teto de
// -1 dBTP só na subida (na saída da pasta, também no modo "só esta") e os fatores de cada clipe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CEILING_ONLY_ON_BOOST, LIMIT_EPS_DB, PEAK_CEILING_DBTP, TARGET_RANGE, WEAK_ACTIVE_SEC, appliedCvDb, boostRoomDb, floorHalf,
  makeRow, matchEntries, maxGainUnderCeiling, median, moves, outPeakBound, parseTarget, proposeGains, reachOf, roundHalf,
  statRows, suggestTarget, toDb,
} from '../src/lib/trackLevel.ts';

const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${got} (esperado ${want} ±${tol})`);
const lin = (d) => 10 ** (d / 20);

/** Linha pronta: LUFS e pico (dBTP) no formato da saída. */
const row = (songId, lufs, peakDb, over = {}) => ({
  songId, measured: true, lufs, peakDb, outPeakDb: peakDb, outExact: true, out: null, value: lufs, peakAt: 0, activeSec: 120,
  short: false, weak: false, included: true, boostRoomDb: 12.04, songSec: 240, ...over,
});

test('linha: o formato da saída escolhe a medida (mono ou estéreo); modo PICO compara o pico', () => {
  const level = { lufsS: -18, lufsM: -21, peak: lin(-4), peakM: lin(-6), peakAt: 10, peakAtM: 12, activeSec: 2, short: false, shiftDb: 0 };
  const mono = makeRow({ songId: 's', level, format: 'mono', mode: 'lufs', included: true, boostRoomDb: 12, songSec: 200 });
  assert.equal(mono.lufs, -21);
  near(mono.peakDb, -6, 1e-9, 'pico mono');
  assert.equal(mono.peakAt, 12);
  assert.equal(mono.value, -21);
  assert.equal(mono.weak, true, `menos de ${WEAK_ACTIVE_SEC} s de áudio`);
  const st = makeRow({ songId: 's', level: { ...level, activeSec: 60 }, format: 'stereo', mode: 'peak', included: true, boostRoomDb: 12, songSec: 200 });
  assert.equal(st.lufs, -18);
  near(st.value, -4, 1e-9, 'modo PICO');
  assert.equal(st.weak, false);
  const none = makeRow({ songId: 's', level: null, format: 'stereo', mode: 'lufs', included: true, boostRoomDb: 12, songSec: 200 });
  assert.equal(none.measured, false);
  assert.equal(none.value, null);
  const silent = makeRow({ songId: 's', level: { ...level, lufsS: null }, format: 'stereo', mode: 'lufs', included: true, boostRoomDb: 12, songSec: 200 });
  assert.equal(silent.measured, false);
  const short = makeRow({ songId: 's', level: { ...level, activeSec: 0.3, short: true }, format: 'stereo', mode: 'lufs', included: true, boostRoomDb: 12, songSec: 200 });
  assert.equal(short.weak, true);
});

test('espaço para subir: até 4x por clipe, ou o original quando ele já passa disso (base 15,85x não é cortada)', () => {
  near(boostRoomDb([{ gain: 1 }]), 12.04, 0.01, 'ganho 1');
  near(boostRoomDb([{ gain: 2, volumeBase: 1, volumeUnits: { pasta: 2 } }]), 6.02, 0.01, 'já subiu +6 dB pelo Controle de volume');
  near(boostRoomDb([{ gain: 8, volumeBase: 16, volumeUnits: { pasta: 0.5 } }]), 6.02, 0.01, 'original de 16x: pode voltar até ele');
  assert.equal(boostRoomDb([{ gain: 15.85 }]), 0, 'Normalizar em +24 dB: não sobe, mas não corta');
  near(boostRoomDb([{ gain: 1 }, { gain: 2 }]), 6.02, 0.01, 'o menor espaço entre os clipes');
  near(boostRoomDb([{ gain: 1 }, { gain: 0 }]), 12.04, 0.01, 'clipe em zero não segura');
  assert.equal(boostRoomDb([]), 0);
});

test('ganho: o teto de -1 dBTP só segura a subida', () => {
  assert.equal(CEILING_ONLY_ON_BOOST, true);
  const rows = [
    row('sobe', -22, -10),
    row('desce', -12, 0.5),
    row('pico', -22, -3),
    row('teto', -30, -20, { boostRoomDb: 6.02 }),
    row('igual', -18.02, -6),
  ];
  const [sobe, desce, pico, teto, igual] = proposeGains(rows, -18, 'lufs');
  near(sobe.gainDb, 4, 1e-9, 'sobe até o alvo');
  assert.equal(sobe.limited, null);
  // desce o que o alvo pede; o original passa de -1 dBTP: aviso, sem atenuar além do alvo
  near(desce.gainDb, -6, 1e-9, 'desce até o alvo');
  near(desce.finalPeakDb, -5.5, 1e-9, 'pico final');
  assert.equal(desce.overPeak, false);
  // queria +4, só cabem +2 até -1 dBTP
  near(pico.gainDb, 2, 1e-9, 'segura no pico');
  assert.equal(pico.limited, 'peak');
  near(pico.shortBy, 2, 1e-9, 'ficou 2 dB abaixo');
  near(pico.finalPeakDb, -1, 1e-9, 'pico final em -1');
  // queria +12, o clipe só tem +6 de espaço
  near(teto.gainDb, 6.02, 1e-9, 'segura no teto do ganho');
  assert.equal(teto.limited, 'boost');
  // diferença menor que 0,05 dB não move nada
  assert.equal(moves(igual), false);
  assert.ok(LIMIT_EPS_DB === 0.05);
  // original acima de -1 que precisa descer pouco: continua acima, com aviso
  const [hot] = proposeGains([row('quente', -17, 0.5)], -18, 'lufs');
  near(hot.gainDb, -1, 1e-9, 'só o que o alvo pede');
  near(hot.finalPeakDb, -0.5, 1e-9, 'pico final acima de -1');
  assert.equal(hot.overPeak, true);
  assert.equal(hot.limited, null);
  // subir com o original já acima de -1: não sobe
  const [stuck] = proposeGains([row('preso', -20, -0.5)], -18, 'lufs');
  assert.equal(stuck.gainDb, 0);
  assert.equal(stuck.limited, 'peak');
  assert.equal(stuck.overPeak, true);
});

test('regra estrita (CEILING_ONLY_ON_BOOST = false): quem desce também desce até o pico caber', () => {
  const [hot, up] = proposeGains([row('quente', -17, 0), row('preso', -20, -0.5)], -18, 'lufs', false);
  near(hot.gainDb, -1, 1e-9, 'o alvo já põe o pico em -1');
  const [hotter] = proposeGains([row('quente', -17, 1.5)], -18, 'lufs', false);
  near(hotter.gainDb, -2.5, 1e-9, 'desce além do alvo para o pico ficar em -1');
  assert.equal(hotter.limited, 'peak');
  near(hotter.finalPeakDb, -1, 1e-9, 'pico final');
  near(up.gainDb, -0.5, 1e-9, 'nem sobe: desce até -1');
});

test('ganho no modo PICO e músicas fora da conta', () => {
  const [a, b] = proposeGains([row('a', -20, -8, { value: -8 }), row('b', -20, -3, { value: -3, boostRoomDb: 1 })], -1, 'peak');
  near(a.gainDb, 7, 1e-9, 'pico de -8 para -1');
  assert.equal(a.limited, null);
  near(b.gainDb, 1, 1e-9, 'teto do ganho');
  assert.equal(b.limited, 'boost');
  const out = proposeGains([row('fora', -20, -8, { included: false }), row('sem', -20, -8, { measured: false, value: null })], -18, 'lufs');
  assert.ok(out.every((p) => p.skipped && p.gainDb === 0));
});

test('sugestão: mais alta, mais baixa e meio-termo (mediana em 0,5, nunca acima do que 70% alcançam)', () => {
  const rows = [
    row('a', -21.3, -8),
    row('b', -15.2, -4),
    row('c', -18.6, -7),
    row('d', -17.9, -6),
    row('e', -19.4, -9),
  ];
  const s = suggestTarget(rows, 'lufs');
  assert.equal(s.loudest.songId, 'b');
  assert.equal(s.quietest.songId, 'a');
  near(s.median, -18.6, 1e-9, 'mediana');
  near(s.spread, 6.1, 1e-9, 'diferença');
  assert.equal(s.target, -18.5);
  assert.equal(s.lowered, null);
  assert.equal(s.counted, 5);
  assert.equal(roundHalf(-18.6), -18.5);
  assert.equal(roundHalf(-18.8), -19);
  assert.equal(floorHalf(-18.2), -18.5);
  assert.equal(floorHalf(-18.5), -18.5);
  assert.equal(median([3, 1, 2, 10]), 2.5);
  // par: média dos dois do meio
  const even = suggestTarget(rows.slice(0, 4), 'lufs');
  near(even.median, (-18.6 + -17.9) / 2, 1e-9, 'mediana par');
});

test('sugestão: o pico segura o meio-termo (P30 do alcance)', () => {
  // as músicas baixas não sobem: o pico já está perto de -1
  const rows = [
    row('a', -24, -1.5),
    row('b', -23, -1.2),
    row('c', -18, -6),
    row('d', -17, -6),
    row('e', -16, -6),
    row('f', -22, -2),
    row('g', -20, -5),
  ];
  const reach = rows.map((r) => reachOf(r)).sort((x, y) => x - y);
  // alcance: -23,5 -22,8 -21 -16 -13 -12 -11; P30 = índice 2
  near(reach[2], -21, 1e-9, 'P30');
  const s = suggestTarget(rows, 'lufs');
  near(s.median, -20, 1e-9, 'mediana');
  assert.equal(s.target, -21);
  assert.equal(s.lowered, 'peak');
});

test('sugestão: medida fraca fica fora; menos de 2 músicas, sem sugestão; modo PICO nunca acima de -1', () => {
  const rows = [row('a', -20, -8), row('b', -10, -2, { weak: true }), row('c', -22, -9, { included: false })];
  assert.equal(statRows(rows).length, 1);
  assert.equal(suggestTarget(rows, 'lufs'), null);
  const peak = suggestTarget([row('a', -20, -0.2, { value: -0.2 }), row('b', -20, -0.6, { value: -0.6 })], 'peak');
  assert.equal(peak.target, -1);
  assert.equal(peak.lowered, 'peak');
});

test('alvo digitado: "18" vira -18, vírgula e unidade; fora da faixa volta o erro com a faixa (nada cortado em silêncio)', () => {
  assert.deepEqual(parseTarget('-18', 'lufs'), { value: -18 });
  assert.deepEqual(parseTarget('18', 'lufs'), { value: -18 });
  assert.deepEqual(parseTarget('-18,5 LUFS', 'lufs'), { value: -18.5 });
  assert.deepEqual(parseTarget('6 dBTP', 'peak'), { value: -6 });
  // trilha baixa de verdade (pad a -45 LUFS) tem alvo dela: a faixa vai até o portão de -70
  assert.equal(TARGET_RANGE.lufs.min, -70);
  assert.deepEqual(parseTarget('-45', 'lufs'), { value: -45 });
  assert.deepEqual(parseTarget('-70', 'lufs'), { value: -70 });
  assert.deepEqual(parseTarget('-80', 'lufs'), { error: 'range', min: -70, max: -6 });
  assert.deepEqual(parseTarget('3', 'lufs'), { error: 'range', min: -70, max: -6 });
  assert.deepEqual(parseTarget('0', 'peak'), { error: 'range', min: -70, max: -1 });
  assert.deepEqual(parseTarget('-1', 'peak'), { value: -1 });
  assert.equal(parseTarget('abc', 'lufs').error, 'empty');
  assert.equal(parseTarget('', 'lufs').error, 'empty');
});

// ---------------------------------------------------------------- modo "só esta": teto na saída da pasta

/** Sinal de teste determinístico (ruído com envelope). */
function signal(n, seed, amp) {
  let s = seed;
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    x[i] = amp * ((s / 2 ** 32) * 2 - 1) * (0.5 + 0.5 * Math.sin(i / 70));
  }
  return x;
}
const peakOf = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const mixPeak = (c, r, K, kR) => {
  let m = 0;
  for (let i = 0; i < c.length; i++) m = Math.max(m, Math.abs(K * c[i] + kR * r[i]));
  return m;
};

test('limite do pico da saída da pasta: nunca abaixo do pico de verdade, exato quando filha e resto mudam juntos', () => {
  // a filha e o resto com uma parte em comum (os dois violões tocam o mesmo acorde)
  const n = 4000;
  const common = signal(n, 11, 0.3);
  const c = signal(n, 3, 0.25).map((v, i) => v + common[i]);
  const r = signal(n, 7, 0.35).map((v, i) => v + 0.8 * common[i]);
  const o = { y: mixPeak(c, r, 1, 1), r: peakOf(r), c: peakOf(c) };
  for (const K of [0.25, 0.5, 0.9, 1, 1.3, 2, 3.5]) {
    for (const kR of [0.5, 1, 1.7]) {
      const real = mixPeak(c, r, K, kR);
      const bound = outPeakBound(o, K, kR);
      assert.ok(bound >= real - 1e-12, `K ${K}, kR ${kR}: limite ${bound} abaixo do real ${real}`);
      if (K === kR) near(bound, real, 1e-12, `K = kR = ${K}: exato`);
    }
  }
});

test('modo "só esta": o ganho da filha segura a saída da pasta em -1 dBTP, mesmo com a filha bem abaixo', () => {
  const n = 4000;
  const common = signal(n, 5, 0.5);
  const c = signal(n, 9, 0.1).map((v, i) => 0.3 * v + 0.25 * common[i]);
  const r = signal(n, 13, 0.2).map((v, i) => v + 0.6 * common[i]);
  const y = mixPeak(c, r, 1, 1);
  const level = {
    lufsS: -24, lufsM: -24, peak: peakOf(c), peakM: peakOf(c), peakAt: 0, peakAtM: 0, activeSec: 60, short: false, shiftDb: 0,
    out: { y, yM: y, r: peakOf(r), rM: peakOf(r), c: peakOf(c), cM: peakOf(c), kU: 1, kR: 1 },
  };
  const r0 = makeRow({ songId: 's', level, format: 'stereo', mode: 'lufs', included: true, boostRoomDb: 12.04, songSec: 200 });
  assert.ok(r0.peakDb < -6, `a filha sozinha está bem abaixo do teto (${r0.peakDb})`);
  near(r0.outPeakDb, toDb(y), 1e-9, 'a coluna Pico mostra a saída da pasta');
  assert.equal(r0.outExact, true);
  // o alvo pede +10 dB; a filha sozinha caberia, a saída da pasta não
  const [p] = proposeGains([r0], -14, 'lufs');
  assert.equal(p.limited, 'peak');
  assert.ok(p.gainDb < 10 && p.gainDb > 0, `subiu ${p.gainDb}`);
  assert.ok(p.finalPeakDb <= PEAK_CEILING_DBTP + 1e-6, `saída da pasta ${p.finalPeakDb} dBTP`);
  const real = toDb(mixPeak(c, r, lin(p.gainDb), 1));
  assert.ok(real <= PEAK_CEILING_DBTP + 1e-6, `pico de verdade na saída ${real} dBTP`);
  near(real, PEAK_CEILING_DBTP, 0.06, 'segura no teto, sem sobrar muito');
  // a filha já subiu desde a medida (kU 2) e o resto não: o limite fica de cima e a coluna mostra "≤"
  const moved = makeRow({ songId: 's', level: { ...level, out: { ...level.out, kU: 2 } }, format: 'stereo', mode: 'lufs', included: true, boostRoomDb: 6, songSec: 200 });
  assert.equal(moved.outExact, false);
  assert.ok(moved.outPeakDb >= toDb(mixPeak(c, r, 2, 1)) - 1e-9, 'limite de cima');
  const g = maxGainUnderCeiling(moved, 6);
  assert.ok(g !== null && toDb(mixPeak(c, r, 2 * lin(g), 1)) <= PEAK_CEILING_DBTP + 1e-6, 'o ganho dado cabe de verdade');
  // na pasta inteira, a conta é a de sempre: o próprio pico
  const folder = makeRow({ songId: 's', level: { ...level, out: null }, format: 'stereo', mode: 'lufs', included: true, boostRoomDb: 12.04, songSec: 200 });
  near(folder.outPeakDb, folder.peakDb, 1e-12, 'pasta');
  near(maxGainUnderCeiling(folder, 20), PEAK_CEILING_DBTP - folder.peakDb, 1e-9, 'conta direta');
});

test('fatores: o mesmo em todos os clipes da unidade na música que muda', () => {
  const proposals = [
    { songId: 's1', gainDb: 6, skipped: false },
    { songId: 's2', gainDb: 0.01, skipped: false },
    { songId: 's3', gainDb: -3, skipped: true },
  ];
  const clips = [
    { id: 'a', songId: 's1', trackId: 'violao-1' },
    { id: 'b', songId: 's1', trackId: 'violao-2' },
    { id: 'x', songId: 's1', trackId: 'track-baixo' },
    { id: 'c', songId: 's2', trackId: 'violao-1' },
    { id: 'd', songId: 's3', trackId: 'violao-1' },
  ];
  const out = matchEntries(proposals, clips, new Set(['track-violoes', 'violao-1', 'violao-2']));
  assert.deepEqual(out.map((e) => e.clipId), ['a', 'b']);
  for (const e of out) near(e.factor, lin(6), 1e-12, e.clipId);
});

test('ganho já aplicado nos clipes: "CV +2,0", misto ou nada; na filha, só o dela', () => {
  const cv = (units) => ({ gain: Object.values(units).reduce((p, k) => p * k, 1), volumeBase: 1, volumeUnits: units });
  assert.equal(appliedCvDb([{}, { gain: 1 }]), null);
  near(appliedCvDb([cv({ pasta: lin(2) }), cv({ pasta: lin(2) })]), 2, 1e-9, 'igual em todos');
  assert.equal(appliedCvDb([cv({ pasta: lin(2) }), {}]), 'mixed');
  assert.equal(appliedCvDb([]), null);
  // pasta +2 e filha -3: a pasta mostra o total, a filha só o dela
  const both = [cv({ pasta: lin(2), 'violao-1': lin(-3) })];
  near(appliedCvDb(both), -1, 1e-9, 'total');
  near(appliedCvDb(both, 'violao-1'), -3, 1e-9, 'só a filha');
  near(appliedCvDb(both, 'pasta'), 2, 1e-9, 'só a pasta');
  // marca que não bate com o ganho (ajuste manual por fora): não conta
  assert.equal(appliedCvDb([{ ...cv({ pasta: lin(2) }), gain: 0.3 }]), null);
});
