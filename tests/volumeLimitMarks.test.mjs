// Marca do limitador do Controle de volume dentro do clipe (src/lib/volumeLimitMarks.ts), o ganho
// inteiro com o limitador (withUnitFactorSet e applyVolumeTargetChanges em src/lib/volumeMatch.ts)
// e a linha do original (unitInputLine e inputSigOf em src/lib/volumeLimiterCore.ts): o alvo novo
// sempre parte do original, nunca da medida já limitada, e a medida do original continua valendo
// depois de aplicar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitWith, limitWithout, unitInputIdOf, versionKeyOf } from '../src/lib/volumeLimitMarks.ts';
import {
  CV_GAIN_MAX, applyUnitFactorsAbsolute, applyVolumeTargetChanges, clearVolumeUnitsInClips, unitFactorOf, withUnitFactorSet, withoutUnits,
} from '../src/lib/volumeMatch.ts';
import { pruneTrackLevels, structureSig } from '../src/lib/trackLevelCache.ts';
import { unitContext } from '../src/lib/trackLevelCore.ts';
import { inputSigOf, unitInputLine, unitLimits } from '../src/lib/volumeLimiterCore.ts';

const near = (got, want, msg) => assert.ok(Math.abs(got - want) < 1e-9 * Math.max(1, Math.abs(want)), `${msg ?? ''}: ${got} (esperado ${want})`);
const db = (v) => Math.pow(10, v / 20);
const unitMark = (env, extra = {}) => ({ env, maxDb: 2, target: -10, peakAt: 155, map: [48000, 0, 0, 480000], ...extra });

test('chave da versão: só do original e das envoltórias, em qualquer ordem', () => {
  const a = { pasta: { env: 'e1', map: [48000, 0, 0, 10] }, filha: { env: 'e2', map: [48000, 5, 0, 10] } };
  const b = { filha: a.filha, pasta: a.pasta };
  assert.equal(versionKeyOf('100:x', a), versionKeyOf('100:x', b));
  assert.notEqual(versionKeyOf('100:x', a), versionKeyOf('100:y', a), 'outro original');
  assert.notEqual(versionKeyOf('100:x', a), versionKeyOf('100:x', { ...a, pasta: { env: 'e3', map: [48000, 0, 0, 10] } }), 'outra envoltória');
  assert.notEqual(versionKeyOf('100:x', a), versionKeyOf('100:x', { ...a, pasta: { env: 'e1', map: [48000, 1, 0, 10] } }), 'outro lugar');
});

test('marca: pôr, trocar e tirar unidades; sem nenhuma, volta ao original', () => {
  const peaks = [0.1, 0.5];
  const one = limitWith(undefined, '100:x', 'pasta', unitMark('e1'), peaks);
  assert.equal(one.orig, '100:x');
  assert.deepEqual(one.origPeaks, peaks, 'a onda do original fica guardada na primeira vez');
  assert.equal(one.key, versionKeyOf('100:x', one.units));
  const two = limitWith(one, '999:outro', 'filha', unitMark('e2'));
  assert.equal(two.orig, '100:x', 'o original é sempre o da primeira vez');
  assert.deepEqual(two.origPeaks, peaks);
  assert.deepEqual(Object.keys(two.units).sort(), ['filha', 'pasta']);
  // tirar a filha volta exatamente à chave de antes (o mesmo áudio)
  assert.equal(limitWithout(two, ['filha']).key, one.key);
  assert.equal(limitWith(two, '100:x', 'filha', null).key, one.key);
  assert.equal(limitWithout(two, ['outra']), two, 'nada a tirar: a mesma marca');
  assert.equal(limitWithout(two, null), undefined);
  assert.equal(limitWith(one, '100:x', 'pasta', null), undefined);
});

test('entrada da unidade: o original, ou o original com as outras envoltórias', () => {
  assert.equal(unitInputIdOf(undefined, 'pasta'), null, 'sem limitador vale o arquivo de agora');
  const one = limitWith(undefined, '100:x', 'pasta', unitMark('e1'));
  assert.equal(unitInputIdOf(one, 'pasta'), '100:x');
  const two = limitWith(one, '100:x', 'filha', unitMark('e2'));
  const forFilha = unitInputIdOf(two, 'filha');
  assert.equal(forFilha, `cvx:${versionKeyOf('100:x', { pasta: one.units.pasta })}`);
  assert.notEqual(unitInputIdOf(two, 'pasta'), forFilha);
});

test('ganho inteiro com o limitador: fator absoluto, sem o teto de 4x, sobre o original', () => {
  const c = { id: 'a', gain: 0.5 };
  const up = withUnitFactorSet(c, 'pasta', db(20));
  near(up.gain, 0.5 * db(20), '+20 dB inteiros');
  assert.equal(up.volumeBase, 0.5);
  // de novo com outro alvo: absoluto, não acumula
  const again = withUnitFactorSet(up, 'pasta', db(6));
  near(again.gain, 0.5 * db(6), 'parte do original');
  near(unitFactorOf(again, 'pasta'), db(6));
  // com a filha também: o fator dela fica
  const both = withUnitFactorSet(withUnitFactorSet(c, 'filha', 2), 'pasta', 3);
  near(both.gain, 0.5 * 2 * 3);
  near(unitFactorOf(both, 'filha'), 2);
  // descer também é absoluto
  near(withUnitFactorSet(both, 'pasta', 0.5).gain, 0.5 * 2 * 0.5);
  // teto de segurança contra conta errada
  near(withUnitFactorSet(c, 'pasta', 1e9).gain, CV_GAIN_MAX);
  // ganho 0 não sobe
  const zero = { id: 'z', gain: 0 };
  assert.equal(withUnitFactorSet(zero, 'pasta', 4), zero);
  // fator 1 sem nenhum outro: volta exatamente ao original
  const back = withUnitFactorSet(up, 'pasta', 1);
  assert.equal(back.gain, 0.5);
  assert.ok(!('volumeBase' in back) && !('volumeUnits' in back));
});

test('aplicar com limitador num passo: ganho, marca e onda; sem nada novo, a mesma lista', () => {
  const peaksOrig = [0.2, 0.9];
  const peaksNew = [0.2, 0.6];
  const clips = [{ id: 'a', gain: 1, waveformPeaks: peaksOrig }, { id: 'b', gain: 1 }];
  const mark = limitWith(undefined, '100:x', 'pasta', unitMark('e1'), peaksOrig);
  const next = applyVolumeTargetChanges(clips, 'pasta', [
    { clipId: 'a', factor: db(8), limit: mark, peaks: peaksNew },
    { clipId: 'b', factor: db(8) },
  ]);
  near(next[0].gain, db(8));
  assert.equal(next[0].volumeLimit, mark);
  assert.equal(next[0].waveformPeaks, peaksNew);
  near(next[1].gain, db(8));
  assert.equal(next[1].volumeLimit, undefined, 'sem limite pedido: a marca não muda');
  // a mesma coisa de novo: nada muda
  assert.equal(applyVolumeTargetChanges(next, 'pasta', [{ clipId: 'a', factor: db(8), limit: mark, peaks: peaksNew }]), next);
  // tirar o limitador: a onda do original volta
  const off = applyVolumeTargetChanges(next, 'pasta', [{ clipId: 'a', factor: db(2), limit: null }]);
  assert.equal(off[0].volumeLimit, undefined);
  assert.equal(off[0].waveformPeaks, peaksOrig);
  near(off[0].gain, db(2));
  // fatores absolutos em lote
  const abs = applyUnitFactorsAbsolute(next, 'pasta', [{ clipId: 'b', factor: db(-3) }]);
  near(abs[1].gain, db(-3));
  assert.equal(abs[0], next[0]);
  assert.equal(applyUnitFactorsAbsolute(next, 'pasta', [{ clipId: 'b', factor: db(8) }]), next);
});

test('voltar ao original tira o limitador junto; a filha volta e o da pasta fica', () => {
  const peaksOrig = [0.3];
  let c = { id: 'a', gain: 1, waveformPeaks: [0.2] };
  c = withUnitFactorSet(c, 'pasta', db(6));
  c = withUnitFactorSet(c, 'filha', db(3));
  const pasta = limitWith(undefined, '100:x', 'pasta', unitMark('e1'), peaksOrig);
  c = { ...c, volumeLimit: limitWith(pasta, '100:x', 'filha', unitMark('e2')) };
  const noChild = withoutUnits(c, ['filha']);
  assert.equal(noChild.volumeLimit.key, pasta.key, 'a versão só com a pasta');
  near(noChild.gain, db(6));
  assert.deepEqual(noChild.waveformPeaks, [0.2], 'ainda limitado: a onda não volta');
  const all = withoutUnits(c, null);
  assert.equal(all.volumeLimit, undefined);
  assert.equal(all.waveformPeaks, peaksOrig, 'a onda do original volta');
  assert.equal(all.gain, 1, 'o ganho volta exato');
  const [cleared] = clearVolumeUnitsInClips([c], ['a'], ['pasta', 'filha']);
  assert.equal(cleared.volumeLimit, undefined);
  assert.equal(cleared.gain, 1);
});

test('arquivo do projeto: a medida do original vai junto, só de trilhas e músicas que existem', () => {
  const entry = { v: 3, sig: 'x', gains: {}, lufsS: -20, lufsM: -23, peak: 0.5, peakM: 0.4, peakAt: 1, peakAtM: 1, activeSec: 30 };
  const out = pruneTrackLevels({
    tracks: [{ id: 'track-violoes' }],
    songs: [{ id: 's1' }],
    trackLevelOriginals: { 'track-violoes': { s1: entry, apagada: entry }, sumiu: { s1: entry } },
  });
  assert.deepEqual(out.trackLevelOriginals, { 'track-violoes': { s1: entry } });
  assert.equal('trackLevelOriginals' in pruneTrackLevels({ tracks: [], songs: [], trackLevelOriginals: {} }), false);
});

const tracks = [
  { id: 'track-violoes', volume: 0.8, pan: 0, children: ['violao-1', 'violao-2'] },
  { id: 'violao-1', parentId: 'track-violoes', volume: 0.8, pan: 0 },
  { id: 'violao-2', parentId: 'track-violoes', volume: 0.8, pan: 0.3 },
];
const clips0 = [
  { id: 'a', trackId: 'violao-1', songId: 's1', startTime: 1, duration: 30, gain: 1 },
  { id: 'b', trackId: 'violao-2', songId: 's1', startTime: 2, duration: 30, gain: 0.5 },
];
const idOf = (id) => `1000:conteudo-${id}`;

test('linha do original: a medida do original continua valendo depois de aplicar', () => {
  const ctx = unitContext(tracks, 'track-violoes', false);
  const sigBefore = structureSig(ctx, 's1', clips0, 48000, idOf);
  // antes: sem limitador, a linha é a medida de sempre
  const entry = { v: 3, sig: sigBefore, gains: { a: 1 * 0.512, b: 0.5 * 0.512 }, lufsS: -20, lufsM: -23, peak: 0.9, peakM: 0.8, peakAt: 3, peakAtM: 3, activeSec: 29 };
  assert.equal(unitLimits(clips0, ctx, 's1'), false);
  // aplicar: +8 dB nos dois e limitador no clipe a (a versão nova tem outra identidade)
  const mark = limitWith(undefined, idOf('a'), 'track-violoes', unitMark('e1'));
  const after = applyVolumeTargetChanges(clips0, 'track-violoes', [
    { clipId: 'a', factor: db(8), limit: mark },
    { clipId: 'b', factor: db(8) },
  ]);
  const idAfter = (id) => (id === 'a' ? '2000:versao-a' : idOf(id));
  assert.equal(unitLimits(after, ctx, 's1'), true);
  assert.equal(inputSigOf(after, ctx, 's1', 48000, idAfter), sigBefore, 'a entrada é o original: a mesma assinatura de antes');
  assert.notEqual(structureSig(ctx, 's1', after, 48000, idAfter), sigBefore, 'o áudio que toca mudou');
  // a linha lê a medida do original, deslocada pelo ganho novo (para a prévia de outro alvo)
  const gainsBefore = { a: 1, b: 0.5 };
  const line = unitInputLine({ clips: after, trackLevelOriginals: { 'track-violoes': { s1: { ...entry, gains: Object.fromEntries(Object.entries(gainsBefore).map(([k, v]) => [k, v * ctx.trackGain.get(k === 'a' ? 'violao-1' : 'violao-2')])) } } } }, ctx, 's1', 48000, idAfter);
  assert.equal(line.limited, true);
  assert.ok(line.level, 'a medida do original vale');
  near(line.level.lufsS, -20 + 8, 'deslocada pelo ganho de agora');
  // sem a medida do original, precisa medir (nunca usa a medida já limitada)
  const none = unitInputLine({ clips: after, trackLoudness: { 'track-violoes': { s1: entry } } }, ctx, 's1', 48000, idAfter);
  assert.equal(none.level, null);
});

test('linha do original da filha: o original com a envoltória da pasta (identidade virtual)', () => {
  const ctx = unitContext(tracks, 'violao-1', false);
  const pasta = limitWith(undefined, idOf('a'), 'track-violoes', unitMark('e1'));
  const withFolder = clips0.map((c) => (c.id === 'a' ? { ...c, volumeLimit: pasta } : c));
  const versionA = (id) => (id === 'a' ? '2000:versao-pasta' : idOf(id));
  // a filha ainda não limita: a entrada dela é o arquivo de agora (a versão da pasta)
  const sigNow = structureSig(ctx, 's1', withFolder, 48000, versionA);
  assert.equal(unitInputLine({ clips: withFolder }, ctx, 's1', 48000, versionA).sig, sigNow);
  // a filha limita também: a entrada vira o original com a envoltória da pasta
  const both = withFolder.map((c) => (c.id === 'a' ? { ...c, volumeLimit: limitWith(pasta, idOf('a'), 'violao-1', unitMark('e2')) } : c));
  const sigIn = inputSigOf(both, ctx, 's1', 48000, (id) => (id === 'a' ? '3000:versao-dupla' : idOf(id)));
  const expected = structureSig(ctx, 's1', both, 48000, (id) => (id === 'a' ? `cvx:${versionKeyOf(idOf('a'), { 'track-violoes': pasta.units['track-violoes'] })}` : idOf(id)));
  assert.equal(sigIn, expected);
});
