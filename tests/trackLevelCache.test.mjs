// Cache das medidas do Controle de volume (src/lib/trackLevelCache.ts e trackLevelFileCache.ts):
// assinatura da estrutura com a identidade do conteúdo de cada arquivo, medida deslocada por ganho
// uniforme (sem medir de novo), formato da saída de cada unidade, atalho por arquivo (guardado
// neste computador) e limpeza do que vai para o projeto.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MEASURE_VERSION, MIN_SHIFTED_LUFS, NO_SOURCE, entryFromFileLevel, entryFromResult, fileFingerprint, fileLevelFrom, fileLevelKey,
  identifySource, knownSourceId, levelNow, measuredGains, onSourceIds, pruneFileLevels, pruneTrackLevels, routeFormat,
  soleSimpleClip, songJob, sourceIdsRevision, structureSig,
} from '../src/lib/trackLevelCache.ts';
import { FILE_CACHE_STORAGE_KEY, createFileLevelCache } from '../src/lib/trackLevelFileCache.ts';
import { buildPlan, unitContext, windowRequests } from '../src/lib/trackLevelCore.ts';
import { createMixMeter } from '../src/lib/trackLevelRun.ts';

const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${got} (esperado ${want} ±${tol})`);

const tracks = [
  { id: 'track-violoes', volume: 0.8, pan: 0, children: ['violao-1', 'violao-2'], outputChannel: 5, outputStereo: false },
  { id: 'violao-1', parentId: 'track-violoes', volume: 0.8, pan: 0 },
  { id: 'violao-2', parentId: 'track-violoes', volume: 0.8, pan: 0.3 },
];
const base = [
  { id: 'a', trackId: 'violao-1', songId: 's1', startTime: 1, duration: 30, fileName: 'VIOLAO 1.wav' },
  { id: 'b', trackId: 'violao-2', songId: 's1', startTime: 2, duration: 30, fileName: 'VIOLAO 2.wav', gain: 0.5 },
];
const idOf = (id) => `1000:conteudo-${id}`;
const sigOf = (clips, opts = {}) => {
  const ctx = unitContext(opts.tracks ?? tracks, opts.unit ?? 'track-violoes', !!opts.lr);
  return structureSig(ctx, 's1', clips, opts.rate ?? 48000, opts.idOf ?? idOf);
};

test('assinatura muda com conteúdo, corte, fade, pan, trilha, taxa e LR; não muda com ganho nem com o nome', () => {
  const ref = sigOf(base);
  const change = (i, over) => base.map((c, k) => (k === i ? { ...c, ...over } : c));
  assert.equal(sigOf(change(0, { gain: 3 })), ref, 'ganho fica fora');
  assert.equal(sigOf(change(1, { gain: 0.1, volumeBase: 0.05, volumeUnits: { p: 2 } })), ref, 'ganho do Controle de volume fica fora');
  assert.equal(sigOf([...base].reverse()), ref, 'ordem dos clipes não importa');
  assert.equal(sigOf(change(0, { fileName: 'OUTRO.wav' })), ref, 'nome do arquivo não muda o som');
  const differs = [
    ['conteúdo do arquivo (Masterizar com IA, mesmo nome e tamanho)', sigOf(base, { idOf: (id) => (id === 'a' ? '1000:outro' : idOf(id)) })],
    ['início', sigOf(change(0, { startTime: 1.5 }))],
    ['corte do início', sigOf(change(0, { trimStart: 0.2 }))],
    ['corte do fim', sigOf(change(0, { trimEnd: 0.2 }))],
    ['duração', sigOf(change(0, { duration: 31 }))],
    ['fade de entrada', sigOf(change(0, { fadeIn: 1 }))],
    ['fade de saída', sigOf(change(0, { fadeOut: 1 }))],
    ['curva do fade', sigOf(change(0, { fadeOut: 1, fadeCurveOut: 's-curve' }))],
    ['pan da filha', sigOf(base, { tracks: tracks.map((t) => (t.id === 'violao-2' ? { ...t, pan: 0.6 } : t)) })],
    ['pan da pasta', sigOf(base, { tracks: tracks.map((t) => (t.id === 'track-violoes' ? { ...t, pan: -0.2 } : t)) })],
    ['trilha do clipe', sigOf(change(1, { trackId: 'violao-1' }))],
    ['taxa', sigOf(base, { rate: 44100 })],
    ['LR', sigOf(base, { lr: true })],
    ['clipe novo', sigOf([...base, { id: 'c', trackId: 'violao-1', songId: 's1', startTime: 40, duration: 5 }])],
  ];
  for (const [what, sig] of differs) assert.notEqual(sig, ref, what);
  // arquivo ainda não identificado: sem assinatura (a janela mostra "conferindo os arquivos")
  assert.equal(sigOf(base, { idOf: (id) => (id === 'b' ? null : idOf(id)) }), null);
  assert.match(MEASURE_VERSION, /^trilha-lufs-/);
});

test('modo "só esta": o resto da pasta entra na assinatura (a saída da pasta depende dele)', () => {
  const ref = sigOf(base, { unit: 'violao-1' });
  assert.notEqual(ref, sigOf(base), 'outra unidade');
  assert.notEqual(sigOf(base.map((c) => (c.id === 'b' ? { ...c, startTime: 9 } : c)), { unit: 'violao-1' }), ref, 'o resto mudou de lugar');
  assert.notEqual(sigOf(base, { unit: 'violao-1', idOf: (id) => (id === 'b' ? '1000:outro' : idOf(id)) }), ref, 'o resto mudou de conteúdo');
  assert.equal(sigOf(base.map((c) => (c.id === 'b' ? { ...c, gain: 0.9 } : c)), { unit: 'violao-1' }), ref, 'ganho do resto fica fora');
});

test('identidade do conteúdo: tamanho e impressão digital; o mesmo conteúdo dá o mesmo id', async () => {
  const bytes = (n, seed, patchAt = -1) => {
    const b = new Uint8Array(n);
    let s = seed;
    for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) >>> 0; b[i] = s >>> 24; }
    if (patchAt >= 0) b[patchAt] ^= 0xff;
    return b;
  };
  const n = 200_000;
  const a = new Blob([bytes(n, 1)]);
  const same = new Blob([bytes(n, 1)]);
  const mastered = new Blob([bytes(n, 1, Math.floor(n * 0.5) + 10)]);
  assert.equal(knownSourceId(null), NO_SOURCE, 'clipe sem arquivo');
  assert.equal(knownSourceId(a), null, 'ainda não lido');
  let told = 0;
  const off = onSourceIds(() => { told++; });
  const rev = sourceIdsRevision();
  const idA = await identifySource(a);
  assert.match(idA, /^200000:[0-9a-f]{16}$/);
  assert.equal(knownSourceId(a), idA);
  assert.equal(await identifySource(a), idA, 'lido uma vez por arquivo');
  assert.equal(told, 1);
  assert.equal(sourceIdsRevision(), rev + 1);
  assert.equal(await identifySource(same), idA, 'mesmo conteúdo, outro arquivo aberto');
  assert.notEqual(await identifySource(mastered), idA, 'mesmo tamanho, conteúdo novo');
  off();
  assert.equal(await fileFingerprint(new Blob([bytes(100, 3)])), await fileFingerprint(new Blob([bytes(100, 3)])), 'arquivo pequeno');
});

const entry = (over = {}) => ({
  v: 3, sig: 'S', gains: { a: 1, b: 0.5, m: 0 },
  lufsS: -20, lufsM: -23, peak: 0.5, peakM: 0.4, peakAt: 10, peakAtM: 11, activeSec: 120, ...over,
});

test('levelNow: ganho uniforme desloca a medida; desigual, mudo ou estrutura nova pedem medir de novo', () => {
  const same = levelNow(entry(), 'S', { a: 1, b: 0.5, m: 0 });
  assert.deepEqual([same.lufsS, same.lufsM, same.peak, same.shiftDb, same.out], [-20, -23, 0.5, 0, null]);
  // todos os clipes x2 (o próprio Aplicar): +6,02 dB, pico x2, sem medir
  const up = levelNow(entry(), 'S', { a: 2, b: 1, m: 0 });
  near(up.shiftDb, 6.0206, 1e-4, 'deslocamento');
  near(up.lufsS, -20 + 6.0206, 1e-4, 'estéreo deslocado');
  near(up.lufsM, -23 + 6.0206, 1e-4, 'mono deslocado');
  near(up.peak, 1, 1e-12, 'pico');
  near(up.peakM, 0.8, 1e-12, 'pico mono');
  assert.equal(up.peakAt, 10);
  // 0 com 0 é neutro; desigual dá null
  assert.equal(levelNow(entry(), 'S', { a: 2, b: 0.5, m: 0 }), null);
  // clipe que saiu do mudo (0 para outro valor) ou entrou no mudo: mede de novo
  assert.equal(levelNow(entry(), 'S', { a: 1, b: 0.5, m: 1 }), null);
  assert.equal(levelNow(entry(), 'S', { a: 1, b: 0, m: 0 }), null);
  // estrutura nova, ou ainda sem assinatura (arquivo por identificar)
  assert.equal(levelNow(entry(), 'OUTRA', { a: 1, b: 0.5, m: 0 }), null);
  assert.equal(levelNow(entry(), null, { a: 1, b: 0.5, m: 0 }), null);
  // deslocada para perto do portão de -70: mede de novo
  const quiet = entry({ lufsS: -55, lufsM: -58 });
  assert.equal(levelNow(quiet, 'S', { a: 0.1, b: 0.05, m: 0 }), null);
  assert.ok(-58 - 20 < MIN_SHIFTED_LUFS);
  // versão antiga da medida não vale
  assert.equal(levelNow({ ...entry(), v: 2 }, 'S', { a: 1, b: 0.5, m: 0 }), null);
  assert.equal(levelNow(null, 'S', {}), null);
});

test('levelNow no modo "só esta": a saída da pasta e quanto a filha e o resto mudaram', () => {
  const e = entry({ gains: { a: 1 }, restGains: { b: 0.5 }, outPeak: 0.9, outPeakM: 0.7, restPeak: 0.6, restPeakM: 0.5 });
  const now = levelNow(e, 'S', { a: 1 }, { b: 0.5 });
  assert.deepEqual(now.out, { y: 0.9, yM: 0.7, r: 0.6, rM: 0.5, c: 0.5, cM: 0.4, kU: 1, kR: 1 });
  const moved = levelNow(e, 'S', { a: 2 }, { b: 1.5 });
  near(moved.out.kU, 2, 1e-12, 'filha');
  near(moved.out.kR, 3, 1e-12, 'resto');
  near(moved.shiftDb, 6.0206, 1e-4, 'a medida da filha anda com ela');
  // resto desigual ou clipe novo no resto: a saída da pasta mudou de forma, mede de novo
  assert.equal(levelNow({ ...e, restGains: { b: 0.5, c: 1 } }, 'S', { a: 1 }, { b: 0.5, c: 0.2 }), null);
  assert.equal(levelNow(e, 'S', { a: 1 }, { b: 0.5, novo: 1 }), null);
});

test('ganhos medidos: clipe (mudo e solo) x fader e mudo da filha; o resto à parte', () => {
  const t = tracks.map((x) => (x.id === 'violao-2' ? { ...x, volume: 0.4 } : x));
  const ctx = unitContext(t, 'track-violoes', false);
  const g = measuredGains(ctx, 's1', [...base, { id: 'm', trackId: 'violao-1', songId: 's1', startTime: 0, duration: 1, mute: true }]);
  assert.equal(g.a, 1);
  near(g.b, 0.25, 1e-12, 'clipe 0,5 x fader 0,4 (0,5)');
  assert.equal(g.m, 0);
  const child = unitContext(t, 'violao-1', false);
  assert.deepEqual(Object.keys(measuredGains(child, 's1', base)), ['a']);
  const rest = measuredGains(child, 's1', base, 'rest');
  assert.deepEqual(Object.keys(rest), ['b']);
  near(rest.b, 0.25, 1e-12, 'resto');
});

test('formato da saída: saída mono, par estéreo, Master, desligada, LR mágico e a filha seguindo a pasta', () => {
  const s = (folder, extra = {}) => ({ tracks: [{ id: 'f', ...folder }, { id: 'k', parentId: 'f' }], ...extra });
  const mono = routeFormat(s({ outputChannel: 5, outputStereo: false }), 'f');
  assert.deepEqual([mono.format, mono.dest, mono.label], ['mono', 'direct', 'Saída 5 · mono']);
  const pair = routeFormat(s({ outputChannel: 5, outputStereo: true }), 'f');
  assert.deepEqual([pair.format, pair.dest, pair.label], ['stereo', 'direct', 'Saída 5/6 · estéreo']);
  const master = routeFormat(s({ outputChannel: 0 }), 'f');
  assert.deepEqual([master.format, master.dest, master.label], ['stereo', 'master', 'Master L/R']);
  const masterMono = routeFormat(s({ outputChannel: 0 }, { masterOutputChannel: 3, masterOutputStereo: false }), 'f');
  assert.deepEqual([masterMono.format, masterMono.dest, masterMono.label], ['mono', 'master', 'Master L/R · mono']);
  const off = routeFormat(s({ outputChannel: -1 }), 'f');
  assert.deepEqual([off.format, off.dest, off.label], ['stereo', 'off', 'Desligado']);
  const magic = routeFormat(s({ outputChannel: 5, outputStereo: true }, { magicRoutingActive: true }), 'f');
  assert.deepEqual([magic.format, magic.dest, magic.magic], ['mono', 'master', true]);
  const child = routeFormat(s({ outputChannel: 5, outputStereo: false }), 'f', 'k');
  assert.equal(child.followsFolder, true);
  assert.equal(child.folderId, 'f');
  assert.equal(child.format, 'mono');
  // sem saída marcada: Master
  assert.equal(routeFormat(s({}), 'f').dest, 'master');
});

// ---------------------------------------------------------------- atalho por arquivo

const SR = 8000;
function noise(sec, seed, amp) {
  let s = seed;
  const x = new Float32Array(Math.round(sec * SR));
  for (let i = 0; i < x.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    x[i] = amp * ((s / 2 ** 32) * 2 - 1) * (0.6 + 0.4 * Math.sin(i / 900));
  }
  return x;
}

/** Mede um plano com os arquivos na memória (como o worker faria). */
function measurePlan(plan, files) {
  const m = createMixMeter(plan);
  for (let w = 0; w < plan.windows; w++) {
    const parts = windowRequests(plan, w).map((q) => ({
      clip: q.clip, local: q.local, offset: q.offset, frames: q.frames,
      data: files[q.clipId].map((ch) => ch.subarray(q.srcFrame, q.srcFrame + q.frames)),
    }));
    m.window(w, parts);
  }
  return m.result();
}

test('atalho por arquivo: a medida do arquivo vale em outra música com outro ganho e início (±0,05 LU)', () => {
  const file = noise(12, 3, 0.4);
  const folder = [{ id: 'track-violoes', volume: 0.8, pan: 0 }];
  const ctx = unitContext(folder, 'track-violoes', false);
  const clipsA = [{ id: 'a', trackId: 'track-violoes', songId: 's1', startTime: 3, duration: 12 }];
  const planA = buildPlan(ctx, 's1', clipsA, SR);
  const c = soleSimpleClip(planA, clipsA);
  assert.equal(c?.id, 'a');
  const sigA = structureSig(ctx, 's1', clipsA, SR, idOf);
  const eA = entryFromResult(measurePlan(planA, { a: [file] }), planA, sigA, measuredGains(ctx, 's1', clipsA));
  assert.equal(eA.v, 3);
  const fl = fileLevelFrom(eA, planA, 1234);
  assert.equal(fl.frames, 12 * SR);
  assert.equal(fl.at, 1234);
  assert.equal(fileLevelKey('1000:abc', SR), `1000:abc|${SR}`);
  // o mesmo arquivo em outra música: ganho 2 (+6 dB), começando em 40 s
  const clipsB = [{ id: 'b', trackId: 'track-violoes', songId: 's2', startTime: 40, duration: 12, gain: 2 }];
  const planB = buildPlan(ctx, 's2', clipsB, SR);
  const sigB = structureSig(ctx, 's2', clipsB, SR, idOf);
  const viaFile = entryFromFileLevel(fl, planB, sigB, measuredGains(ctx, 's2', clipsB));
  const direct = entryFromResult(measurePlan(planB, { b: [file] }), planB, sigB, measuredGains(ctx, 's2', clipsB));
  near(viaFile.lufsS, direct.lufsS, 0.05, 'estéreo');
  near(viaFile.lufsM, direct.lufsM, 0.05, 'mono');
  near(viaFile.peak, direct.peak, 1e-6, 'pico');
  near(viaFile.peakAt, direct.peakAt, 1e-6, 'posição do pico');
  assert.equal(viaFile.activeSec, direct.activeSec);
  assert.equal(viaFile.v, 3);
  // outro tamanho ou outra taxa: não usa o atalho
  assert.equal(entryFromFileLevel({ ...fl, frames: fl.frames - 1 }, planB, sigB, {}), null);
  assert.equal(entryFromFileLevel({ ...fl, rate: 44100 }, planB, sigB, {}), null);
});

test('atalho por arquivo só para clipe único, inteiro, sem fade, sem pan, com 3 s ou mais e sem o resto da pasta', () => {
  const folder = [{ id: 'f', volume: 0.8, pan: 0, children: ['k', 'j'] }, { id: 'k', parentId: 'f', volume: 0.8, pan: 0 }, { id: 'j', parentId: 'f', volume: 0.8, pan: 0.5 }];
  const ctx = unitContext(folder, 'f', false);
  const one = (over) => {
    const clips = [{ id: 'x', trackId: 'f', songId: 's', startTime: 0, duration: 10, ...over }];
    return soleSimpleClip(buildPlan(ctx, 's', clips, SR), clips);
  };
  assert.ok(one({}));
  assert.equal(one({ trimStart: 1 }), null);
  assert.equal(one({ trimEnd: 1 }), null);
  assert.equal(one({ fadeIn: 0.5 }), null);
  assert.equal(one({ duration: 2 }), null);
  assert.equal(one({ trackId: 'j' }), null, 'filha com pan');
  const two = [
    { id: 'x', trackId: 'f', songId: 's', startTime: 0, duration: 10 },
    { id: 'y', trackId: 'f', songId: 's', startTime: 20, duration: 10, mute: true },
  ];
  assert.equal(soleSimpleClip(buildPlan(ctx, 's', two, SR), two), null, 'outro clipe da unidade, mesmo mudo');
  // modo "só esta" com o resto tocando junto: a medida é da saída da pasta, não do arquivo
  const childCtx = unitContext(folder, 'k', false);
  const withRest = [
    { id: 'x', trackId: 'k', songId: 's', startTime: 0, duration: 10 },
    { id: 'z', trackId: 'j', songId: 's', startTime: 5, duration: 10 },
  ];
  assert.equal(soleSimpleClip(buildPlan(childCtx, 's', withRest, SR), withRest), null);
  const alone = [withRest[0], { ...withRest[1], startTime: 30 }];
  assert.ok(soleSimpleClip(buildPlan(childCtx, 's', alone, SR), alone), 'o resto fora do trecho da filha não conta');
});

test('songJob junta plano, assinatura, ganhos e a medida que vale agora; o Masterizar com IA pede medir de novo', () => {
  const ctx = unitContext(tracks, 'track-violoes', false);
  const sig = structureSig(ctx, 's1', base, 48000, idOf);
  const gains = measuredGains(ctx, 's1', base);
  const st = { clips: base, trackLoudness: { 'track-violoes': { s1: entry({ sig, gains }) } } };
  const job = songJob(st, ctx, 's1', 48000, idOf);
  assert.equal(job.sig, sig);
  assert.equal(job.level.lufsS, -20);
  assert.deepEqual(job.restGains, {});
  const doubled = { ...st, clips: base.map((c) => ({ ...c, gain: (c.gain ?? 1) * 2 })) };
  near(songJob(doubled, ctx, 's1', 48000, idOf).level.shiftDb, 6.0206, 1e-4, 'Aplicar não obriga a medir de novo');
  // o áudio do clipe "a" foi trocado pelo masterizado (mesmo nome, mesmo tamanho)
  const masteredId = (id) => (id === 'a' ? '1000:masterizado' : idOf(id));
  const after = songJob(st, ctx, 's1', 48000, masteredId);
  assert.notEqual(after.sig, sig);
  assert.equal(after.level, null, 'a medida antiga não vale');
  assert.ok(after.entry, 'mas fica guardada (Desfazer o Masterizar volta a ela)');
  // ainda lendo a impressão digital: sem assinatura e sem medida
  const reading = songJob(st, ctx, 's1', 48000, (id) => (id === 'a' ? null : idOf(id)));
  assert.equal(reading.sig, null);
  assert.equal(reading.level, null);
});

test('o que vai para o projeto: só trilhas e músicas que existem, campos vazios fora', () => {
  const st = {
    tracks: [{ id: 'u1' }],
    songs: [{ id: 's1' }],
    trackLoudness: { u1: { s1: entry(), sumiu: entry() }, apagada: { s1: entry() } },
    trackLevelTargets: { u1: { value: -18, mode: 'lufs', format: 'mono', at: 1 }, apagada: { value: -20, mode: 'lufs', format: 'mono', at: 1 } },
  };
  const out = pruneTrackLevels(st);
  assert.deepEqual(Object.keys(out.trackLoudness), ['u1']);
  assert.deepEqual(Object.keys(out.trackLoudness.u1), ['s1']);
  assert.deepEqual(Object.keys(out.trackLevelTargets), ['u1']);
  assert.equal('trackLevelFiles' in out, false);
  assert.deepEqual(pruneTrackLevels({ tracks: [], songs: [] }), {});
  const files = { k1: { v: 1, at: 1 }, k2: { v: 1, at: 3 }, k3: { v: 1, at: 2 } };
  assert.deepEqual(Object.keys(pruneFileLevels(files, 1)), ['k2']);
  assert.deepEqual(Object.keys(pruneFileLevels(files, 2)).sort(), ['k2', 'k3']);
});

test('medida nova: posição do pico em segundos da música; sem sinal vira null; o resto vai junto no modo "só esta"', () => {
  const plan = { originFrame: 48000, sampleRate: 48000 };
  const r = { lufsS: -Infinity, lufsM: -Infinity, peakS: 0, peakM: 0, peakFrameS: -1, peakFrameM: -1, activeSec: 0, short: false, frames: 10, out: null, rest: null };
  const e = entryFromResult(r, plan, 'S', {});
  assert.equal(e.lufsS, null);
  assert.equal(e.peakAt, 0);
  assert.equal(e.short, undefined);
  assert.equal('outPeak' in e, false);
  const f = entryFromResult({ ...r, lufsS: -20, lufsM: -23, peakS: 0.5, peakM: 0.4, peakFrameS: 96000, peakFrameM: 24000, activeSec: 0.3, short: true }, plan, 'S', {});
  assert.equal(f.peakAt, 3);
  assert.equal(f.peakAtM, 1.5);
  assert.equal(f.short, true);
  const child = entryFromResult(
    { ...r, lufsS: -20, lufsM: -23, peakS: 0.5, peakM: 0.4, out: { peakS: 0.9, peakM: 0.7 }, rest: { peakS: 0.6, peakM: 0.5 } },
    plan, 'S', { a: 1 }, { b: 0.5 },
  );
  assert.deepEqual(
    [child.restGains, child.outPeak, child.outPeakM, child.restPeak, child.restPeakM],
    [{ b: 0.5 }, 0.9, 0.7, 0.6, 0.5],
  );
});

// ---------------------------------------------------------------- cache deste computador

function memoryStorage() {
  const data = new Map();
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
  };
}
const level = (at) => ({ v: 1, rate: 48000, frames: 480000, lufsS: -20, lufsM: -23, peak: 0.5, peakM: 0.4, peakAt: 1, peakAtM: 1, activeSec: 10, at });

test('cache por arquivo deste computador: fica de um projeto para outro, sem salvar o projeto', () => {
  const storage = memoryStorage();
  const first = createFileLevelCache(storage, 3);
  assert.equal(first.get('k'), null);
  first.put('k', level(1));
  // outro projeto aberto depois (cache novo lendo o mesmo armazenamento)
  const second = createFileLevelCache(storage, 3);
  assert.deepEqual(second.get('k'), level(1));
  // no limite saem os medidos há mais tempo
  second.put('a', level(2));
  second.put('b', level(3));
  second.put('c', level(4));
  assert.equal(second.get('k'), null);
  assert.deepEqual(Object.keys(JSON.parse(storage.data.get(FILE_CACHE_STORAGE_KEY))).sort(), ['a', 'b', 'c']);
  // entrada estragada é ignorada; armazenamento ilegível não derruba nada
  storage.setItem(FILE_CACHE_STORAGE_KEY, JSON.stringify({ ok: level(5), ruim: { v: 9 } }));
  const third = createFileLevelCache(storage, 3);
  assert.ok(third.get('ok'));
  assert.equal(third.get('ruim'), null);
  storage.setItem(FILE_CACHE_STORAGE_KEY, '{quebrado');
  assert.equal(createFileLevelCache(storage, 3).get('ok'), null);
  // sem armazenamento (ou cheio): fica na memória
  const mem = createFileLevelCache(null);
  mem.put('x', level(1));
  assert.ok(mem.get('x'));
  const full = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } };
  const cache = createFileLevelCache(full);
  cache.put('y', level(1));
  assert.ok(cache.get('y'));
});
