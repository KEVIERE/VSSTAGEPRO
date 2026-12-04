// Aplicar, voltar ao original e desfazer o Controle de volume: o ganho fica dentro do ganho do
// clipe (src/lib/volumeMatch.ts), com o original (volumeBase) e o fator de cada unidade
// (volumeUnits). As ações do store (lidas de src/store.ts e rodadas num store zustand + zundo de
// verdade) fazem cada coisa numa mudança só. O Desfazer da janela (volumeControlGates) só vale
// para a última mudança dela. O aviso de "não salvo" conta as medidas e o alvo lembrado.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { createStore } from 'zustand/vanilla';
import { temporal } from 'zundo';
import {
  CLIP_GAIN_MAX, applyVolumeFactors, baseGainOf, boostRoomOf, clearVolumeUnitsInClips, gainCeilingOf, hasVolumeMarks,
  patchClip, unitFactorOf, volumeFactorOf, withManualGain, withUnitFactor, withoutUnits,
} from '../src/lib/volumeMatch.ts';
import { pruneTrackLevels } from '../src/lib/trackLevelCache.ts';
import { canUndoHere, lockReason } from '../src/lib/volumeControlGates.ts';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const near = (got, want, msg) => assert.ok(Math.abs(got - want) < 1e-9, `${msg ?? ''}: ${got} (esperado ${want})`);
const marksGone = (c) => !('volumeBase' in c) && !('volumeUnits' in c);

test('fator relativo ao som de agora; o original fica guardado e volta exato', () => {
  const on = withUnitFactor({ id: 'a', gain: 0.8 }, 'pasta', 2);
  near(on.gain, 1.6, 'ganho');
  assert.equal(on.volumeBase, 0.8);
  assert.deepEqual(on.volumeUnits, { pasta: 2 });
  assert.equal(baseGainOf(on), 0.8);
  assert.equal(hasVolumeMarks(on), true);
  // aplicar de novo é relativo ao que está agora (a janela calcula o fator pela medida atual)
  const again = withUnitFactor(on, 'pasta', 1.5);
  near(again.gain, 2.4, 'ganho depois de dois aplicar');
  near(unitFactorOf(again, 'pasta'), 3, 'um fator por unidade, sem acumular marcas');
  // voltar ao original grava o número guardado: exato, sem conta de ida e volta
  const off = withoutUnits(again, null);
  assert.equal(off.gain, 0.8);
  assert.ok(marksGone(off));
  // fator que volta a 1: as marcas saem e o ganho fica exatamente o original
  const back = withUnitFactor(on, 'pasta', 0.5);
  assert.equal(back.gain, 0.8);
  assert.ok(marksGone(back));
  // clipe sem ganho (1) e clipe em zero
  assert.equal(withoutUnits(withUnitFactor({ id: 'b' }, 'pasta', 0.5), null).gain, 1);
  const zero = { id: 'z', gain: 0 };
  assert.equal(withUnitFactor(zero, 'pasta', 2), zero);
});

test('volta exata depois de muitos Aplicar com fatores quebrados', () => {
  const original = 0.7123456789;
  let c = { id: 'a', gain: original };
  const factors = [1.1220184543, 0.8912509381, 1.4125375446, 0.7079457844, 1.0592537252, 0.9440608763, 1.2589254118];
  for (let i = 0; i < 40; i++) c = withUnitFactor(c, i % 3 ? 'pasta' : 'violao-1', factors[i % factors.length]);
  assert.ok(hasVolumeMarks(c), 'ainda marcado');
  assert.equal(withoutUnits(c, null).gain, original, 'o mesmo número de antes, bit a bit');
});

test('pasta e filha: cada uma com o seu fator; a filha volta e o ajuste da pasta fica', () => {
  const c = { id: 'a', gain: 0.9 };
  const folder = withUnitFactor(c, 'pasta', 2);
  const both = withUnitFactor(folder, 'violao-1', 0.5);
  assert.deepEqual(both.volumeUnits, { pasta: 2, 'violao-1': 0.5 });
  assert.equal(unitFactorOf(both, 'pasta'), 2);
  assert.equal(unitFactorOf(both, 'violao-1'), 0.5);
  near(volumeFactorOf(both), 1, 'os dois juntos');
  assert.equal(hasVolumeMarks(both), true, 'ganho igual ao original, mas com ajustes que se anulam');
  const childOff = withoutUnits(both, ['violao-1']);
  assert.equal(childOff.gain, folder.gain, 'fica o ajuste da pasta');
  assert.deepEqual(childOff.volumeUnits, { pasta: 2 });
  const allOff = withoutUnits(both, null);
  assert.equal(allOff.gain, 0.9);
  assert.ok(marksGone(allOff));
  // a filha mexer de novo não muda o fator da pasta
  const childAgain = withUnitFactor(both, 'violao-1', 3);
  assert.equal(unitFactorOf(childAgain, 'pasta'), 2);
  near(unitFactorOf(childAgain, 'violao-1'), 1.5, 'fator da filha');
});

test('teto do ganho: 4x, ou o original quando já passa disso; a descida não tem limite', () => {
  assert.equal(CLIP_GAIN_MAX, 4);
  const capped = withUnitFactor({ id: 'a', gain: 3 }, 'pasta', 2);
  near(capped.gain, 4, 'segura em 4x');
  assert.equal(withoutUnits(capped, null).gain, 3, 'volta');
  // o teto vale para o ganho todo (pasta × filha)
  const both = withUnitFactor(withUnitFactor({ id: 'b', gain: 1 }, 'pasta', 3), 'violao-1', 2);
  near(both.gain, 4, 'pasta 3x e filha até 4x no total');
  near(unitFactorOf(both, 'pasta'), 3, 'a pasta não muda');
  const hot = { id: 'n', gain: 15.85 };
  assert.equal(gainCeilingOf(hot), 15.85);
  assert.equal(boostRoomOf(hot), 1);
  assert.equal(withUnitFactor(hot, 'pasta', 2), hot, 'não sobe, e não corta');
  const down = withUnitFactor(hot, 'pasta', 0.5);
  near(down.gain, 7.925, 'desce');
  assert.equal(withoutUnits(down, null).gain, 15.85, 'volta sem cortar');
  near(boostRoomOf(down), 2, 'pode voltar a subir até o original');
});

test('ajuste manual e Masterizar com IA: o ganho novo vira o original e as marcas saem', () => {
  const on = withUnitFactor({ id: 'a', gain: 1, name: 'VIOLAO' }, 'pasta', 2);
  const manual = withManualGain(on, 1.2);
  assert.equal(manual.gain, 1.2);
  assert.ok(marksGone(manual));
  assert.equal(withoutUnits(manual, null), manual);
  // updateClip com ganho e sem as marcas (o Masterizar com IA volta o ganho a 1)
  const mastered = patchClip(on, { gain: 1.0, name: 'Masterizado' });
  assert.equal(mastered.gain, 1);
  assert.ok(marksGone(mastered));
  // mudança sem ganho mantém as marcas; mudança que leva as marcas junto também
  assert.equal(hasVolumeMarks(patchClip(on, { name: 'outro' })), true);
  assert.equal(hasVolumeMarks(patchClip(on, { gain: 3, volumeBase: 1.5, volumeUnits: { pasta: 2 } })), true);
  // marca que não bate com o ganho (alguém gravou o ganho direto): não vale, o ganho atual é o original
  const stale = { ...on, gain: 3 };
  assert.equal(hasVolumeMarks(stale), false);
  assert.equal(baseGainOf(stale), 3);
  assert.equal(unitFactorOf(stale, 'pasta'), 1);
  const cleaned = withoutUnits(stale, null);
  assert.equal(cleaned.gain, 3);
  assert.ok(marksGone(cleaned));
  // no código: o Masterizar grava o ganho 1 por updateClip, que passa por patchClip
  assert.match(read('src/lib/clipMastering.ts'), /updateClip\(clip\.id, \{.*\{ gain: 1\.0 \}/);
  const storeSrc = read('src/store.ts');
  assert.match(storeSrc, /patchClip\(c, safe\)/, 'updateClip');
  assert.match(storeSrc, /return patchClip\(c, patch\);/, 'updateClips');
});

test('lista de clipes: nada mudou, a mesma lista (ninguém é avisado)', () => {
  const clips = [{ id: 'a', gain: 1 }, { id: 'b', gain: 1 }, { id: 'c' }];
  const next = applyVolumeFactors(clips, 'pasta', [{ clipId: 'a', factor: 2 }, { clipId: 'b', factor: 2 }]);
  assert.notEqual(next, clips);
  assert.equal(next[2], clips[2]);
  assert.equal(applyVolumeFactors(next, 'pasta', [{ clipId: 'a', factor: 1 }]), next);
  assert.equal(clearVolumeUnitsInClips(clips, ['a', 'b'], null), clips);
  assert.deepEqual(clearVolumeUnitsInClips(next, ['a', 'b'], null), clips);
  assert.equal(clearVolumeUnitsInClips(next, ['a', 'b'], ['outra']), next, 'unidade que não mexeu: nada muda');
});

// ---------------------------------------------------------------- ações do store

/** Fim do trecho que começa em `open` (parênteses ou chaves), pulando textos e comentários. */
function closeOf(src, openAt) {
  const open = src[openAt];
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  let quote = null;
  for (let i = openAt; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); continue; }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close && --depth === 0) return i;
  }
  throw new Error('sem fim');
}

/** O texto de `nome: (...) => set(...)` em src/store.ts, até fechar o set. */
function extractAction(src, name) {
  const start = src.indexOf(`      ${name}: (`);
  assert.ok(start >= 0, `achei ${name}`);
  const setAt = src.indexOf('set(', start);
  return src.slice(start, closeOf(src, setAt + 3) + 1).trim();
}

/** Uma função de nível de módulo (`export function nome` ou `function nome`), inteira. */
function extractFunction(src, name) {
  const re = new RegExp(`(?:export )?function ${name}\\(`);
  const m = re.exec(src);
  assert.ok(m, `achei ${name}`);
  const bodyAt = src.indexOf('{', src.indexOf(')', m.index + m[0].length - 1) + 1);
  return src.slice(m.index, closeOf(src, bodyAt) + 1).replace(/^export /, '');
}

const storeSrc = read('src/store.ts');
const ACTIONS = ['applyVolumeMatch', 'clearVolumeMatch', 'setClipGain', 'setClipsGain', 'setTrackLoudness'];

function makeStore(clips) {
  const body = stripTypeScriptTypes(`({\n${ACTIONS.map((n) => extractAction(storeSrc, n)).join(',\n')}\n})`);
  const clipGainIn = (g) => Math.max(0, Math.min(4, g));
  const build = new Function('set', 'get', 'applyVolumeFactors', 'clearVolumeUnitsInClips', 'withManualGain', 'clipGainIn', `return ${body};`);
  // o Desfazer do programa só guarda o que a pessoa edita (partializeHistory): clipes sim, medidas não
  return createStore(temporal((set, get) => ({
    clips, trackLoudness: {}, trackLevelTargets: {},
    ...build(set, get, applyVolumeFactors, clearVolumeUnitsInClips, withManualGain, clipGainIn),
  }), { partialize: (s) => ({ clips: s.clips }), equality: (a, b) => a.clips === b.clips }));
}

const violoes = () => [
  { id: 'a', songId: 's1', trackId: 'violao-1', gain: 1 },
  { id: 'b', songId: 's1', trackId: 'violao-2', gain: 0.5 },
  { id: 'x', songId: 's1', trackId: 'track-baixo', gain: 1 },
];

test('store: aplicar grava clipes e o alvo lembrado num set só; um Desfazer volta os clipes exatos', () => {
  const clips = violoes();
  const store = makeStore(clips);
  let notified = 0;
  store.subscribe(() => { notified++; });
  const target = { value: -18, mode: 'lufs', format: 'mono', at: 1 };
  store.getState().applyVolumeMatch('track-violoes', [{ clipId: 'a', factor: 2 }, { clipId: 'b', factor: 2 }], { target });
  assert.equal(notified, 1, 'uma mudança só');
  const s = store.getState();
  near(s.clips[0].gain, 2, 'a');
  near(s.clips[1].gain, 1, 'b mantém o equilíbrio');
  assert.deepEqual(s.clips[0].volumeUnits, { 'track-violoes': 2 });
  assert.equal(s.clips[2], clips[2], 'outra trilha não muda');
  assert.deepEqual(s.trackLevelTargets['track-violoes'], target);
  assert.equal(store.temporal.getState().pastStates.length, 1, 'um passo no Desfazer');
  store.temporal.getState().undo();
  assert.deepEqual(store.getState().clips, clips, 'Desfazer volta os clipes');
  // aplicar sem mudar nada não cria passo nem avisa ninguém
  const before = notified;
  store.getState().applyVolumeMatch('track-violoes', [{ clipId: 'x', factor: 1 }]);
  assert.equal(notified, before);
});

test('store: voltar ao original da pasta (tudo) e da filha (só o dela), sempre exato', () => {
  const store = makeStore(violoes());
  const st = () => store.getState();
  st().applyVolumeMatch('track-violoes', [{ clipId: 'a', factor: 1.3 }, { clipId: 'b', factor: 1.3 }]);
  st().applyVolumeMatch('violao-1', [{ clipId: 'a', factor: 0.7 }]);
  near(st().clips[0].gain, 0.91, 'pasta e filha');
  // a filha volta: fica o da pasta
  st().clearVolumeMatch(['a'], ['violao-1']);
  near(st().clips[0].gain, 1.3, 'fica a pasta');
  assert.deepEqual(st().clips[0].volumeUnits, { 'track-violoes': 1.3 });
  // a pasta volta: tudo sai, o original exato
  st().applyVolumeMatch('violao-1', [{ clipId: 'a', factor: 0.7 }]);
  st().clearVolumeMatch(['a', 'b'], null);
  assert.deepEqual(st().clips.map((c) => c.gain), [1, 0.5, 1]);
  assert.ok(st().clips.every(marksGone));
  assert.equal(store.temporal.getState().pastStates.length, 5, 'um passo por ação');
  // voltar sem nada para tirar: nenhum passo
  st().clearVolumeMatch(['a', 'b'], null);
  assert.equal(store.temporal.getState().pastStates.length, 5);
});

test('store: ajuste manual apaga as marcas; medidas fora do Desfazer', () => {
  const store = makeStore([{ id: 'a', songId: 's1', trackId: 't', gain: 1 }, { id: 'b', songId: 's1', trackId: 't', gain: 2 }]);
  const st = () => store.getState();
  st().applyVolumeMatch('t', [{ clipId: 'a', factor: 2 }]);
  st().setClipGain('a', 1.3);
  assert.equal(st().clips[0].gain, 1.3);
  assert.ok(marksGone(st().clips[0]));
  st().applyVolumeMatch('t', [{ clipId: 'b', factor: 2 }]);
  st().setClipsGain(['b'], 9);
  assert.equal(st().clips[1].gain, 4, 'manual continua limitado a 4x');
  assert.ok(marksGone(st().clips[1]));
  // medidas: guardam, apagam e não entram no Desfazer
  const steps = store.temporal.getState().pastStates.length;
  st().setTrackLoudness('u', 's1', { v: 3, sig: 'S' });
  assert.equal(st().trackLoudness.u.s1.sig, 'S');
  st().setTrackLoudness('u', 's1', null);
  assert.deepEqual(st().trackLoudness.u, {});
  const same = st().trackLoudness;
  st().setTrackLoudness('u', 'nada', null);
  assert.equal(st().trackLoudness, same, 'apagar o que não existe não muda nada');
  assert.equal(store.temporal.getState().pastStates.length, steps);
});

test('Desfazer da janela: só a última mudança dela, com a música parada', () => {
  const store = makeStore(violoes());
  const st = () => store.getState();
  const top = () => { const p = store.temporal.getState().pastStates; return p[p.length - 1]; };
  const stopped = lockReason({ timelineLocked: false, isPlaying: false });
  assert.equal(stopped, null);
  assert.equal(canUndoHere({ lock: null, mark: null, pastTop: top(), clips: st().clips }), false, 'nada feito na janela');
  st().applyVolumeMatch('track-violoes', [{ clipId: 'a', factor: 2 }]);
  const mark = { past: top(), clips: st().clips };
  assert.equal(canUndoHere({ lock: null, mark, pastTop: top(), clips: st().clips }), true);
  // tocando ou com a timeline travada: não
  const playing = lockReason({ timelineLocked: false, isPlaying: true });
  assert.ok(playing);
  assert.equal(canUndoHere({ lock: playing, mark, pastTop: top(), clips: st().clips }), false);
  assert.equal(canUndoHere({ lock: lockReason({ timelineLocked: true, isPlaying: false }), mark, pastTop: top(), clips: st().clips }), false);
  // outra mudança depois (um knob de clipe): o Desfazer da janela não desfaria a mudança dela
  st().setClipGain('x', 0.5);
  assert.equal(canUndoHere({ lock: null, mark, pastTop: top(), clips: st().clips }), false);
  // o Desfazer do programa desfaz o knob: a mudança da janela volta a ser a última
  store.temporal.getState().undo();
  assert.equal(canUndoHere({ lock: null, mark, pastTop: top(), clips: st().clips }), true);
  // desfeita pelo programa: some
  store.temporal.getState().undo();
  assert.equal(canUndoHere({ lock: null, mark, pastTop: top(), clips: st().clips }), false);
});

test('aviso de "não salvo": medidas novas e o alvo lembrado contam; snapshot antigo não acusa', () => {
  const code = ['partializeHistory', 'projectSnapshot', 'sameSavedTracks', 'hasUnsavedChanges']
    .map((n) => extractFunction(storeSrc, n)).join('\n');
  const fns = new Function('TRANSIENT_TRACK_KEYS', `${stripTypeScriptTypes(code)}\nreturn { projectSnapshot, hasUnsavedChanges };`)(
    new Set(['meterLevel', 'clipIndicator', 'clipPeak']),
  );
  const state = {
    projectName: 'P', tracks: [{ id: 't' }], clips: [{ id: 'a' }], songs: [{ id: 's' }], blocks: [], playlist: [], playlistOrder: [],
    shows: [], lyricMaps: {}, lyricStyle: null, musicianBook: {}, trackLoudness: {}, trackLevelTargets: {},
  };
  const saved = fns.projectSnapshot(state);
  assert.equal(fns.hasUnsavedChanges({ ...state, savedSnapshot: saved }), false);
  const measured = { ...state, trackLoudness: { t: { s: { v: 3 } } }, savedSnapshot: saved };
  assert.equal(fns.hasUnsavedChanges(measured), true, 'a medida nova se perde sem salvar');
  const remembered = { ...state, trackLevelTargets: { t: { value: -18 } }, savedSnapshot: saved };
  assert.equal(fns.hasUnsavedChanges(remembered), true, 'o alvo lembrado também');
  const old = { history: saved.history, lyricMaps: saved.lyricMaps, lyricStyle: saved.lyricStyle, musicianBook: saved.musicianBook };
  assert.equal(fns.hasUnsavedChanges({ ...measured, savedSnapshot: old }), false, 'snapshot sem as medidas');
});

test('store: Normalizar e fala regenerada respeitam as marcas; Desfazer não guarda medidas', () => {
  // normalizar (clipe e faixa) é ajuste manual
  const normClip = storeSrc.slice(storeSrc.indexOf('      normalizeClip: ('), storeSrc.indexOf('      normalizeTrack: ('));
  assert.match(normClip, /withManualGain\(c, gain\)/);
  const normTrack = storeSrc.slice(storeSrc.indexOf('      normalizeTrack: ('), storeSrc.indexOf('      applyVolumeMatch: ('));
  assert.match(normTrack, /withManualGain\(c, gain\)/);
  // fala do Maestro regenerada: o ganho e as marcas passam para o áudio novo
  const narr = storeSrc.slice(storeSrc.indexOf('      setNarrationAudio: ('), storeSrc.indexOf('      syncNarrationLinks: ('));
  assert.match(narr, /gain: old\.gain,[^}]*volumeBase: old\.volumeBase, volumeUnits: old\.volumeUnits/);
  // o Desfazer não olha as medidas
  const history = extractFunction(storeSrc, 'partializeHistory');
  assert.match(history, /clips: state\.clips/);
  assert.doesNotMatch(history, /trackLoudness|trackLevelTargets/);
  // projeto novo começa vazio
  const initial = storeSrc.slice(storeSrc.indexOf('const INITIAL_STATE'), storeSrc.indexOf('const INITIAL_STATE') + 6000);
  assert.match(initial, /trackLoudness: \{\},\n\s*trackLevelTargets: \{\},/);
});

test('arquivo do projeto: as medidas vão só quando existem, sem trilha ou música apagada', () => {
  const saver = read('src/lib/projectSaver.ts');
  const manifest = saver.slice(saver.indexOf('function manifestFrom'), saver.indexOf('function manifestFrom') + 4000);
  assert.match(manifest, /\.\.\.pruneTrackLevels\(state\),/);
  // o ganho (com volumeBase e volumeUnits) vai dentro de cada clipe, que é salvo inteiro
  assert.match(manifest, /clips,/);
  assert.doesNotMatch(saver, /trackLevelFiles/, 'a medida por arquivo fica neste computador, não no projeto');
  assert.deepEqual(pruneTrackLevels({ tracks: [{ id: 't' }], songs: [{ id: 's' }], trackLoudness: {}, trackLevelTargets: {} }), {});
  const full = pruneTrackLevels({
    tracks: [{ id: 't' }], songs: [{ id: 's' }],
    trackLoudness: { t: { s: { v: 3 } } }, trackLevelTargets: { t: { value: -18, mode: 'lufs', format: 'mono', at: 1 } },
  });
  assert.deepEqual(Object.keys(full).sort(), ['trackLevelTargets', 'trackLoudness']);
});
