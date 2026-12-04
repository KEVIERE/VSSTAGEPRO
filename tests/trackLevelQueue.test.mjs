// Fila da análise do Controle de volume (src/lib/trackLevelQueue.ts) com store, portão de fundo,
// arquivos e medidor falsos: ordem da playlist, uma música por vez, Play no meio (volta para a
// fila, não é falha), falha mostrada sem laço, "Analisar de novo" sem apagar nada, cancelar,
// projeto trocado, identidade dos arquivos (Masterizar com IA mede de novo) e o cache por arquivo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTrackLevelQueue } from '../src/lib/trackLevelQueue.ts';
import { abortError, MeasureFailure } from '../src/lib/trackLevelRun.ts';
import { createFileLevelCache } from '../src/lib/trackLevelFileCache.ts';
import { identifySource, knownSourceId, songJob } from '../src/lib/trackLevelCache.ts';
import { unitContext } from '../src/lib/trackLevelCore.ts';

const RATE = 8000;
const FOLDER = 'track-violoes';

const tracks = [
  { id: FOLDER, name: 'Violões', volume: 0.8, pan: 0, parentId: null, children: ['violao-1', 'violao-2'] },
  { id: 'violao-1', name: 'Violão 1', volume: 0.8, pan: 0, parentId: FOLDER },
  { id: 'violao-2', name: 'Violão 2', volume: 0.8, pan: 0, parentId: FOLDER },
];

/** Projeto falso: três músicas, a playlist em outra ordem, um violão (clipe simples de 10 s) em cada. */
function project(over = {}) {
  return {
    songs: [{ id: 's1', name: 'Um' }, { id: 's2', name: 'Dois' }, { id: 's3', name: 'Três' }],
    playlist: [{ songId: 's3', order: 0 }, { songId: 's1', order: 1 }, { songId: 's2', order: 2 }],
    tracks,
    clips: ['s1', 's2', 's3'].map((s) => ({ id: `c-${s}`, trackId: 'violao-1', songId: s, startTime: 0, duration: 10, fileName: `VIOLAO ${s}.wav` })),
    lrMasterActive: false,
    trackLoudness: {},
    transport: { isPlaying: false },
    ...over,
  };
}

/** Resultado do medidor falso para a música. */
const result = (lufs) => ({
  lufsS: lufs, lufsM: lufs - 3, peakS: 0.5, peakM: 0.4, peakFrameS: 100, peakFrameM: 100, activeSec: 10, short: false, frames: 80000,
  out: null, rest: null,
});

/** Tudo falso e controlável. */
function harness(over = {}) {
  let st = over.state ?? project();
  const blobs = new Map(st.clips.map((c) => [c.id, { name: c.id }]));
  const ids = new Map();
  const calls = [];
  const identified = [];
  let turns = 0;
  let playing = false;
  let stale = false;
  let lufsBase = -20;
  const deps = {
    getState: () => st,
    setTrackLoudness: (unitId, songId, entry) => {
      st = { ...st, trackLoudness: { ...st.trackLoudness, [unitId]: { ...(st.trackLoudness[unitId] ?? {}), [songId]: entry } } };
    },
    acquireTurn: async () => {
      turns++;
      playing = false;
      return { release() {}, shouldStop: () => playing, stale: () => stale };
    },
    rate: () => RATE,
    sourceOf: (clipId) => blobs.get(clipId) ?? null,
    identify: async (blob) => {
      identified.push(blob.name);
      const id = `arquivo:${blob.name}`;
      ids.set(blob, id);
      return id;
    },
    idOf: (clipId) => {
      const b = blobs.get(clipId);
      return b ? ids.get(b) ?? null : 'sem-arquivo';
    },
    measure: async (songId, plan, shouldStop) => {
      calls.push(songId);
      if (over.onMeasure) await over.onMeasure(songId, { shouldStop, setPlaying: (v) => { playing = v; }, setStale: (v) => { stale = v; }, state: () => st });
      if (shouldStop()) throw abortError();
      return result(lufsBase - Number(songId.slice(1)));
    },
    fileCache: over.fileCache ?? createFileLevelCache(null),
    now: () => 1000,
    clock: () => 0,
  };
  const queue = createTrackLevelQueue({ ...deps, ...(over.deps ?? {}) });
  return {
    queue,
    calls,
    identified,
    blobs,
    state: () => st,
    setState: (next) => { st = next; },
    turns: () => turns,
    setLufsBase: (v) => { lufsBase = v; },
  };
}

const entryOf = (h, songId, unit = FOLDER) => h.state().trackLoudness[unit]?.[songId];
const sigOf = (h, songId, unit = FOLDER) => {
  const ctx = unitContext(h.state().tracks, unit, false);
  const blobs = h.blobs;
  return songJob(h.state(), ctx, songId, RATE, (id) => (blobs.get(id) ? `arquivo:${blobs.get(id).name}` : 'sem-arquivo')).sig;
};

test('mede o que falta, na ordem da playlist, uma música por vez; a medida fica no projeto', async () => {
  const seen = [];
  const h = harness();
  h.queue.onProgress(() => { const p = h.queue.progress(); if (p) seen.push({ ...p }); });
  assert.deepEqual(h.queue.pendingSongs(FOLDER), ['s3', 's1', 's2']);
  await h.queue.analyzeUnit(FOLDER);
  assert.deepEqual(h.calls, ['s3', 's1', 's2'], 'ordem da playlist');
  assert.deepEqual(h.identified.sort(), ['c-s1', 'c-s2', 'c-s3'], 'conferiu cada arquivo uma vez');
  assert.equal(h.turns(), 3, 'uma vez no portão por música');
  for (const s of ['s1', 's2', 's3']) {
    const e = entryOf(h, s);
    assert.equal(e.v, 3);
    assert.equal(e.lufsS, -20 - Number(s.slice(1)));
  }
  assert.equal(h.queue.progress(), null, 'terminou');
  assert.deepEqual(h.queue.pendingSongs(FOLDER), []);
  assert.ok(seen.some((p) => p.total === 0), 'primeiro confere os arquivos');
  assert.ok(seen.some((p) => p.total === 3 && p.currentSongId === 's1'), 'depois mede, com a música da vez');
  // nada mudou: analisar de novo sem force não mede nada
  await h.queue.analyzeUnit(FOLDER);
  assert.equal(h.calls.length, 3);
});

test('Play no meio: a música volta para a fila (não é falha) e é medida quando parar', async () => {
  let first = true;
  const h = harness({
    onMeasure: async (songId, t) => {
      if (songId === 's1' && first) { first = false; t.setPlaying(true); }
    },
  });
  await h.queue.analyzeUnit(FOLDER);
  assert.deepEqual(h.calls, ['s3', 's1', 's1', 's2'], 's1 de novo depois do Play');
  assert.equal(h.queue.failureFor(FOLDER, 's1', sigOf(h, 's1')), null, 'não é falha');
  assert.ok(entryOf(h, 's1'));
});

test('arquivo que não abre: a falha aparece e a fila não tenta de novo sem parar; Analisar de novo tenta', async () => {
  const h = harness({
    onMeasure: async (songId) => {
      if (songId === 's2') throw new MeasureFailure('missing', 'c-s2');
    },
  });
  await h.queue.analyzeUnit(FOLDER);
  const f = h.queue.failureFor(FOLDER, 's2', sigOf(h, 's2'));
  assert.deepEqual([f.kind, f.fileName], ['missing', 'VIOLAO s2.wav']);
  assert.equal(entryOf(h, 's2'), undefined);
  assert.deepEqual(h.queue.pendingSongs(FOLDER), [], 'falha não fica pendente');
  await h.queue.analyzeUnit(FOLDER);
  assert.equal(h.calls.filter((s) => s === 's2').length, 1, 'sem laço');
  // a estrutura mudou (outro corte): tenta de novo
  h.setState({ ...h.state(), clips: h.state().clips.map((c) => (c.id === 'c-s2' ? { ...c, trimEnd: 1 } : c)) });
  assert.equal(h.queue.failureFor(FOLDER, 's2', sigOf(h, 's2')), null);
  assert.deepEqual(h.queue.pendingSongs(FOLDER), ['s2']);
  // Analisar de novo esquece as falhas
  const rev = h.queue.failuresRevision();
  await h.queue.analyzeUnit(FOLDER, { force: true });
  assert.ok(h.queue.failuresRevision() > rev);
});

test('arquivo que não abre nem para conferir: identidade só dele, a medida falha e não há laço', async () => {
  // um "arquivo" que não lê (permissão negada, disco desligado)
  const broken = { size: 1234, slice: () => ({ arrayBuffer: () => Promise.reject(Object.assign(new Error('não lê'), { name: 'NotReadableError' })) }) };
  const h = harness({
    deps: {
      identify: (blob) => identifySource(blob),
      idOf: (clipId) => (clipId === 'c-s1' ? knownSourceId(broken) : `arquivo:${clipId}`),
      sourceOf: (clipId) => (clipId === 'c-s1' ? broken : { name: clipId }),
    },
    onMeasure: async (songId) => {
      if (songId === 's1') throw new MeasureFailure('missing', 'c-s1');
    },
  });
  await h.queue.analyzeUnit(FOLDER);
  const id = knownSourceId(broken);
  assert.match(id, /^1234:ilegivel-\d+$/);
  await h.queue.analyzeUnit(FOLDER);
  assert.equal(h.calls.filter((s) => s === 's1').length, 1, 'tentou medir uma vez e mostrou a falha');
});

test('Analisar de novo: mede todas sem apagar; a medida antiga fica até a nova chegar', async () => {
  const during = [];
  let h;
  h = harness({
    onMeasure: async (songId) => {
      const p = h.queue.progress();
      if (p?.force) during.push([songId, entryOf(h, songId)?.lufsS ?? null, p.force]);
    },
  });
  await h.queue.analyzeUnit(FOLDER);
  h.setLufsBase(-30);
  await h.queue.analyzeUnit(FOLDER, { force: true });
  assert.deepEqual(during, [['s3', -23, true], ['s1', -21, true], ['s2', -22, true]], 'a medida antiga continua lá durante a nova');
  assert.equal(entryOf(h, 's1').lufsS, -31, 'trocada pela nova');
});

test('cancelar ou trocar de trilha no meio: a análise anterior para e não grava nada', async () => {
  let h;
  h = harness({
    onMeasure: async (songId) => {
      if (songId === 's1') h.queue.cancel();
    },
  });
  await h.queue.analyzeUnit(FOLDER);
  assert.ok(entryOf(h, 's3'), 'a primeira já estava gravada');
  assert.equal(entryOf(h, 's1'), undefined, 'a do meio não grava');
  assert.equal(entryOf(h, 's2'), undefined, 'e a fila para');
  assert.deepEqual(h.calls, ['s3', 's1']);
  assert.equal(h.queue.progress(), null);
  // trocar de unidade no meio: a anterior para
  let g;
  g = harness({
    onMeasure: async (songId, t) => {
      if (songId === 's3' && t.state().trackLoudness['violao-1'] === undefined && !g.started) {
        g.started = true;
        void g.queue.analyzeUnit('violao-1');
      }
    },
  });
  await g.queue.analyzeUnit(FOLDER);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(entryOf(g, 's3'), undefined, 'a pasta não gravou');
  assert.ok(entryOf(g, 's1', 'violao-1') && entryOf(g, 's2', 'violao-1') && entryOf(g, 's3', 'violao-1'), 'a filha mediu tudo');
});

test('projeto trocado durante a medida: o resultado não vale e nada é gravado', async () => {
  const h = harness({
    onMeasure: async (songId, t) => {
      if (songId === 's3') t.setStale(true);
    },
  });
  await h.queue.analyzeUnit(FOLDER);
  assert.equal(Object.keys(h.state().trackLoudness[FOLDER] ?? {}).length, 0);
  assert.equal(h.queue.failureFor(FOLDER, 's3', sigOf(h, 's3')), null, 'não é falha');
});

test('conteúdo novo no arquivo (Masterizar com IA): confere de novo e mede só aquela música', async () => {
  const h = harness();
  await h.queue.analyzeUnit(FOLDER);
  assert.equal(h.calls.length, 3);
  // o áudio do clipe da s1 foi trocado pelo masterizado (outro Blob, mesmo nome)
  h.blobs.set('c-s1', { name: 'c-s1-masterizado' });
  assert.deepEqual(h.queue.pendingSongs(FOLDER), ['s1'], 'sem a identidade nova, a medida antiga não vale');
  await h.queue.analyzeUnit(FOLDER);
  assert.deepEqual(h.calls.slice(3), ['s1']);
  assert.ok(h.identified.includes('c-s1-masterizado'));
});

test('cache por arquivo: o mesmo arquivo noutro projeto não mede de novo; Analisar de novo mede', async () => {
  const fileCache = createFileLevelCache(null);
  const a = harness({ fileCache });
  await a.queue.analyzeUnit(FOLDER);
  assert.equal(a.calls.length, 3);
  // outro projeto, os mesmos arquivos em outras músicas, com outro ganho
  const other = project({
    songs: [{ id: 's9', name: 'Nove' }],
    playlist: [{ songId: 's9', order: 0 }],
    clips: [{ id: 'c-s1', trackId: 'violao-1', songId: 's9', startTime: 30, duration: 10, gain: 2, fileName: 'VIOLAO s1.wav' }],
  });
  const b = harness({ fileCache, state: other });
  await b.queue.analyzeUnit(FOLDER);
  assert.deepEqual(b.calls, [], 'veio do cache por arquivo');
  const e = entryOf(b, 's9');
  assert.ok(Math.abs(e.lufsS - (-21 + 20 * Math.log10(2))) < 1e-9, 'deslocado pelo ganho do clipe');
  assert.equal(e.peakAt, 30 + 100 / RATE, 'posição na música nova');
  await b.queue.analyzeUnit(FOLDER, { force: true });
  assert.deepEqual(b.calls, ['s9'], 'Analisar de novo não usa o atalho');
});
