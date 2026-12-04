// Revisão da troca de música (reprodutor por faixa, chave vs_track_player), 04/12:
// - P1 (03:16, "DAMA DE VERMELHO" sem Piano, Violão, Violino, Metais, Click e Maestro): na virada
//   automática da playlist contínua o fim da música não marca a próxima antes da largada, o App
//   nunca solta a música que está largando, a largada sem fonte recomeça, e tocando com 0 pistas a
//   música larga de novo, com limite;
// - Stop e Play seguidos da mesma música: a largada que desiste não apaga os nós da que ficou;
// - click remontado e LTC de música que larga pelo começo guardado;
// - começos guardados (startCache): só com a chave, conferência sem mexer na fila, teto por
//   prioridade, trecho transferido não fica contando, envio sem memória compartilhada manda cópia;
// - diário 'som' pelo relógio do contexto (a Scarlett 18i20 somava ~1,5 s pelo getOutputTimestamp).
// Os métodos do motor são lidos do código e rodados aqui com um "this" de mentira (o motor usa o
// navegador e não é importado). Rodar com: node --experimental-strip-types --test tests/motor-revisao-troca.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { dropIfOwned, emptyRelaunch, EMPTY_RELAUNCH_MAX, outputTimeOf } from '../src/lib/songSwitch.ts';
import {
  clearStartCache, configureStartCache, fromStartCache, getStart, hasStart, putStart, rankByOrder,
  startCacheEpoch, startCacheStats, startSlice,
} from '../src/lib/startCache.ts';
import { DiskStreamer, PRIORITY_ON_AIR } from '../src/lib/audioStreamer.ts';

const engineSrc = fs.readFileSync(new URL('../src/lib/audioEngine.ts', import.meta.url), 'utf8');
const appSrc = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');

/** Método da classe pelo começo da assinatura (até a chave que fecha no recuo da classe). */
function method(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `achei ${signature.trim()}`);
  const end = src.indexOf('\n  }\n', start);
  assert.ok(end > start, `fim de ${signature.trim()}`);
  return src.slice(start, end + 4);
}

/** Classe só com os métodos pedidos do motor, rodando num contexto isolado com `deps` como globais. */
function engineClass(signatures, deps = {}) {
  const body = signatures.map((s) => method(engineSrc, s)).join('\n');
  const code = stripTypeScriptTypes(`class Motor {\n${body}\n}\nthis.Motor = Motor;`);
  const sandbox = { console, Map, Set, WeakSet, Promise, Math, Number, Array, ...deps };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.Motor;
}

// ---------- P1: virada automática da playlist contínua ----------

test('P1: o fim da música chama a próxima sem marcar a seguinte antes da largada', () => {
  const calls = [];
  const store = {
    transport: { playFlow: 'continua', nextSongId: null },
    playlistOrder: ['s23', 's24', 's25'],
    playlist: [],
    songs: [{ id: 's23' }, { id: 's24' }, { id: 's25' }],
    setNextSong: (id) => calls.push(['setNextSong', id]),
    stop: () => calls.push(['stop']),
    selectSong: (id) => calls.push(['selectSong', id]),
    setPlaybackError: () => calls.push(['erro']),
  };
  const Motor = engineClass(['  private onSongEnd() {'], {
    useStore: { getState: () => store },
    computeNextSongId: (cur) => ({ s23: 's24', s24: 's25' })[cur] ?? null,
    entryPoint: () => 0,
  });
  const m = new Motor();
  Object.assign(m, {
    switchArming: 0, songEndGen: -1, playGeneration: 7, songEndTimeout: null, currentSongId: 's23', isPlaying: true, startsInFlight: 1,
    playSong: (id, at) => { calls.push(['playSong', id, at]); return new Promise(() => {}); },
    stopAll: () => calls.push(['stopAll']),
  });
  m.onSongEnd();
  assert.deepEqual(calls, [['playSong', 's24', 0]], 'só a largada da 24: a 25 não vira "próxima" antes dela entrar');
  // o segundo aviso de fim da mesma passada (último reprodutor + timer) não larga outra
  m.onSongEnd();
  assert.equal(calls.length, 1);
  // a próxima da próxima é marcada pela própria largada, depois de a música entrar no ar
  const cold = engineSrc.slice(engineSrc.indexOf('    if (decides) this.markOnAir(songId);'), engineSrc.indexOf('  private applyPendingSeek() {'));
  assert.match(cold, /setNextSong\(computeNextSongId\(songId/);
});

test('P1: o App nunca solta a música que está largando (nem o preparo dela), mesmo apontando a seguinte', () => {
  const Motor = engineClass(['  heldSongIds(): string[] {', '  releaseUnretained(keepSongIds'], {});
  const m = new Motor();
  Object.assign(m, {
    startingSongId: 's24', isPlaying: true, currentSongId: 's23',
    spareLanes: new Map([['s24', {}], ['s9', {}]]),
    prepared: new Map([['s24', { claimed: 3 }], ['s25', {}], ['s9', {}]]),
    dropped: [], invalidated: [],
    dropSpares(id) { this.dropped.push(id); this.spareLanes.delete(id); },
    invalidatePrepared(id) { this.invalidated.push(id); this.prepared.delete(id); },
    retainTimecodes() {},
  });
  // 03:16: a tela já via a 25 como próxima e a 23 como a do ar; a 24 estava largando
  m.releaseUnretained(['s23', 's23', 's25']);
  assert.ok(m.prepared.has('s24'), 'o preparo armado da 24 fica');
  assert.ok(m.spareLanes.has('s24'), 'as pistas guardadas da 24 ficam');
  assert.deepEqual(m.invalidated, ['s9']);
  assert.deepEqual(m.dropped, ['s9']);
  assert.ok(m.wanted.has('s24') && m.wanted.has('s23'), 'a que larga e a do ar continuam "em uso"');
  // e o App soma o que o motor segura à lista do que fica na memória
  assert.match(appSrc, /const keep = \[playingId, selId, nextId, \.\.\.audioEngine\.heldSongIds\(\)\];/);
});

test('P1: a largada nunca segue sem fonte; preparo que cai recomeça (inclusive o armado que cai no stopAll)', () => {
  const start = method(engineSrc, '  private async startSong(');
  // preparo derrubado na espera, ou trocado: recomeça
  assert.ok((start.match(/return this\.restartStart\(songId, startOffset, options\)/g) ?? []).length >= 4, 'recomeço nos pontos de queda do preparo');
  // sem preparo que sirva e sem fonte aberta depois do stopAll: recomeça em vez do caminho frio vazio
  const after = start.slice(start.indexOf('this.stopAll();'));
  assert.match(after, /if \(!useBundle && !sourcesOpened && !disk && !heads && !isSongLoaded\(songId\)\) return this\.restartStart\(songId, startOffset, options\);/);
  // fonte aberta e nenhuma faixa com áudio: não finge que está tocando
  assert.match(start, /if \(pending\.length === 0\) \{[\s\S]*?tipo: 'largada-vazia'[\s\S]*?return;/);
  // o recomeço tem limite: depois do segundo o preparo sai e a música larga a frio
  assert.match(method(engineSrc, '  private restartStart('), /if \(\+\+this\.startRestarts > 2\) this\.invalidatePrepared\(songId\);/);
});

test('P1: tocando com 0 pistas a música larga de novo do ponto, no máximo 2 vezes em 30 s; depois para e avisa', () => {
  let now = 1000;
  const diag = [];
  const reports = [];
  const store = {
    songs: [{ id: 's1', name: 'DAMA DE VERMELHO' }],
    stopped: [], errors: [],
    stop(p) { this.stopped.push(p); },
    setPlaybackError(e) { this.errors.push(e); },
  };
  const Motor = engineClass(['  private checkEmptyLaunch() {'], {
    registrarDiag: (d) => diag.push(d),
    reportAppError: (...a) => reports.push(a),
    useStore: { getState: () => store },
    emptyRelaunch,
    performance: { now: () => now },
  });
  const m = new Motor();
  Object.assign(m, {
    ctx: {}, isPlaying: true, currentSongId: 's1', startsInFlight: 0, activeClips: new Map(), launchPending: null,
    emptyTicks: 0, emptyReported: new Set(), emptyRelaunches: new Map(), played: [], stops: 0,
    playableClipIds: () => ['piano', 'violao'],
    getCurrentTime: () => 12.3,
    playSong(id, pos) { this.played.push([id, pos]); return Promise.resolve(); },
    stopAll() { this.stops++; this.isPlaying = false; },
  });
  const twoTicks = () => { m.checkEmptyLaunch(); m.checkEmptyLaunch(); };
  m.checkEmptyLaunch();
  assert.equal(m.played.length, 0, 'uma volta do vigia só não basta');
  m.checkEmptyLaunch();
  assert.deepEqual(m.played, [['s1', 12.3]], 'larga de novo do ponto atual');
  now += 1000; twoTicks();
  assert.equal(m.played.length, EMPTY_RELAUNCH_MAX);
  now += 1000; twoTicks();
  assert.equal(m.played.length, EMPTY_RELAUNCH_MAX, 'a terceira em 30 s não larga: desiste');
  assert.equal(m.stops, 1, 'para o motor');
  assert.deepEqual(store.stopped, [12.3], 'e a tela');
  assert.match(store.errors[0], /sem nenhuma faixa tocando/);
  assert.equal(diag.filter((d) => d.faixa === 'desistiu').length, 1);
  // com pistas no ar, ou com uma largada em andamento, nada acontece
  Object.assign(m, { isPlaying: true, activeClips: new Map([['piano', {}]]) });
  twoTicks(); twoTicks();
  assert.equal(m.played.length, EMPTY_RELAUNCH_MAX);
});

test('rede da largada vazia: política de relargadas por janela de tempo', () => {
  let h = [];
  const at = (t) => { const v = emptyRelaunch(h, t); h = v.history; return v.relaunch; };
  assert.equal(at(0), true);
  assert.equal(at(1000), true);
  assert.equal(at(2000), false, 'terceira em 30 s');
  assert.equal(at(29_000), false);
  assert.equal(at(30_500), true, 'a primeira saiu da janela');
});

// ---------- Stop e Play seguidos da mesma música ----------

test('Stop e Play da mesma música com a largada anterior presa no pré-aquecimento: o purge dela não apaga os nós da nova', () => {
  const purgeText = engineSrc.slice(engineSrc.indexOf('    const purgePending = () => {'), engineSrc.indexOf('    if (disk) this.diskSongs.add(songId);'));
  assert.ok(purgeText.length > 0);
  assert.doesNotMatch(purgeText, /this\.clip(Gains|Panners)\.delete/, 'nada de apagar pela chave');
  const code = stripTypeScriptTypes(`this.makePurge = function (pending) {\n${purgeText}\nreturn purgePending; };`);
  const sandbox = { releaseSharedStore: () => {}, dropIfOwned };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const node = () => ({ port: { sent: [], postMessage(m) { this.sent.push(m); } }, disconnect() {} });
  const gain = (n) => ({ n, disconnect() {} });
  const motor = { clipGains: new Map(), clipPanners: new Map(), dbgStopped: new WeakSet(), unfeed() {} };
  // 1ª largada: monta os nós e fica no pré-aquecimento (até 180 ms; com BPM/tom, mais)
  const first = [{ clipId: 'violao', node: node(), clipGain: gain(1), clipPan: gain(1) }, { clipId: 'click', node: node(), clipGain: gain(1), clipPan: null }];
  for (const p of first) { motor.clipGains.set(p.clipId, p.clipGain); if (p.clipPan) motor.clipPanners.set(p.clipId, p.clipPan); }
  // Stop e Play: a 2ª largada monta os nós dela nos mesmos clipes e fica no ar
  const second = [{ clipId: 'violao', node: node(), clipGain: gain(2), clipPan: gain(2) }, { clipId: 'click', node: node(), clipGain: gain(2), clipPan: null }];
  for (const p of second) { motor.clipGains.set(p.clipId, p.clipGain); if (p.clipPan) motor.clipPanners.set(p.clipId, p.clipPan); }
  // a 1ª vê a geração trocada e desiste
  sandbox.makePurge.call(motor, first)();
  assert.equal(first.length, 0, 'a lista dela esvazia');
  assert.equal(motor.clipGains.get('violao').n, 2, 'fader, mudo e solo continuam valendo na que ficou');
  assert.equal(motor.clipGains.get('click').n, 2);
  assert.equal(motor.clipPanners.get('violao').n, 2, 'pan da faixa da pasta também');
  // quando é a dona que desiste, a entrada sai
  const ownSecond = second.slice();
  sandbox.makePurge.call(motor, ownSecond)();
  assert.equal(motor.clipGains.size, 0);
  assert.equal(motor.clipPanners.size, 0);
  // nó morto no pré-aquecimento (launchLoop) também só solta o que é dele
  const dead = engineSrc.slice(engineSrc.indexOf('      if (this.deadNodes.has(p.node)) {'), engineSrc.indexOf('      const whenWall = scheduledStart + Math.max(0, (p.clip.startTime - startOffset)) * alpha;'));
  assert.match(dead, /dropIfOwned\(this\.clipGains, p\.clipId, p\.clipGain\)/);
  assert.match(dead, /dropIfOwned\(this\.clipPanners, p\.clipId, p\.clipPan\)/);
});

// ---------- click remontado e LTC ----------

test('click remontado que fica pronto antes do launched: a troca espera o relógio certo', () => {
  const Motor = engineClass(['  private deliverClickRemount(songId: string, clip: AudioClip) {'], {
    useStore: { getState: () => ({ songs: [{ id: 's1' }] }) },
    paramsAt: () => ({ bpmAdjust: 4, tuner: 0 }),
    sliceParams: () => ({ bpmAdjust: 4, tuner: 0 }),
    tempoFromBpm: (b) => 1 + b / 100,
  });
  const m = new Motor();
  const node = {};
  Object.assign(m, {
    ctx: { currentTime: 5 }, isPlaying: true, currentSongId: 's1', playbackStartTime: 0, playbackAlpha: 1,
    clickAfterLaunch: new Set(), handed: 0, swapped: 0, provisional: true,
    songNodes: () => [{ clipId: 'click', node }],
    clockProvisional(id) { return this.provisional && id === 's1'; },
    nodeRenderKey: new Map(),
    handClickRemount() { this.handed++; this.nodeRenderKey.set(node, '1.04|1'); return true; },
    clickStock: new Map([['k', { hits: [0] }]]),
    clickStockKey: () => 'k',
    swapClickQuietly() { this.swapped++; },
  });
  m.deliverClickRemount('s1', { id: 'click' });
  assert.equal(m.handed, 0, 'nada vai à pista com o relógio provisório (seek sem armar desarmava a pista)');
  assert.ok(m.clickAfterLaunch.has('s1'), 'fica para o launched');
  m.provisional = false;
  m.deliverClickRemount('s1', { id: 'click' });
  assert.equal(m.handed, 1);
  assert.equal(m.swapped, 1, 'a troca sai com o relógio acertado');
  // o launched entrega o que ficou guardado, depois de acertar o relógio
  const launched = method(engineSrc, '  private noteLaunched(');
  const keep = launched.indexOf('const clickLater = this.clickAfterLaunch.delete(p.songId);');
  const clock = launched.indexOf('this.playbackStartTime += d;');
  const deliver = launched.indexOf('if (clickLater) void this.ensureClickRemounts(p.songId);');
  assert.ok(keep >= 0 && clock > keep && deliver > clock, 'guarda, acerta o relógio e só então entrega');
});

test('música que larga pelo começo guardado: LTC e click remontado ficam prontos antes do Play, sem disputar a largada', () => {
  const timers = [];
  let settling = true;
  const Motor = engineClass(['  private prepareSideAudio(songId: string) {'], {
    useStore: { getState: () => ({ songs: [{ id: 's1' }, { id: 's2' }] }) },
    songNeedsProcessing: (s) => s.id === 's1',
    PREPARE_AFTER_START_MS: 3000,
    performance: { now: () => 1000 },
    window: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } },
  });
  const m = new Motor();
  Object.assign(m, {
    sideTimers: new Map(), startsInFlight: 0, lastStartAt: 0, tc: [], click: [],
    isWanted: () => true,
    isSettling: () => settling,
    preloadTimecode(id) { this.tc.push(id); return Promise.resolve(); },
    ensureClickRemounts(id) { this.click.push(id); return Promise.resolve(); },
  });
  m.prepareSideAudio('s1');
  m.prepareSideAudio('s1');
  assert.equal(timers.length, 1, 'com uma largada assentando, espera (uma espera por música)');
  assert.deepEqual(m.tc, []);
  settling = false;
  timers[0].fn();
  assert.deepEqual(m.tc, ['s1'], 'LTC aberto e montado antes do Play');
  assert.deepEqual(m.click, ['s1'], 'click remontado (BPM ou tom mudado)');
  m.prepareSideAudio('s2');
  assert.deepEqual(m.tc, ['s1', 's2']);
  assert.deepEqual(m.click, ['s1'], 'sem BPM nem tom mudado, sem click remontado');
  // o startsReady não sai mais antes disso
  const prep = method(engineSrc, '  async prepareSong(songId: string): Promise<void> {');
  assert.match(prep, /if \(this\.startsReady\(songId\)\) \{\s*this\.prepareSideAudio\(songId\);\s*return;\s*\}/);
});

// ---------- começos guardados (startCache) ----------

const win = (frames, start = 0, fill = 0) => [{ start, channels: [new Int16Array(frames).fill(fill)] }];

test('começos guardados: a conferência (hasStart) não mexe na fila e o teto não solta a selecionada nem a próxima', () => {
  clearStartCache();
  configureStartCache({ seconds: 1, bytes: 3000 });
  const order = ['sel', 'next', 'a', 'b'];
  const rank = rankByOrder(order);
  assert.ok(putStart('sel|1', 'sel', win(500), rank));
  assert.ok(putStart('next|1', 'next', win(500), rank));
  assert.ok(putStart('a|1', 'a', win(500), rank));
  // volta seguinte do aquecimento: confere na ordem (a selecionada e a próxima primeiro)
  for (const k of ['sel|1', 'next|1', 'a|1']) assert.ok(hasStart(k));
  // teto cheio: a de baixo da lista não entra soltando quem vem antes dela
  assert.equal(putStart('b|1', 'b', win(500), rank), false);
  for (const k of ['sel|1', 'next|1', 'a|1']) assert.ok(hasStart(k), `${k} continua`);
  assert.equal(hasStart('b|1'), false);
  // a selecionada passou a ser a b: agora ela entra e sai a menos importante (a), nunca sel/next
  const rank2 = rankByOrder(['b', 'sel', 'next', 'a']);
  assert.ok(putStart('b|1', 'b', win(500), rank2));
  assert.equal(hasStart('a|1'), false);
  assert.ok(hasStart('sel|1') && hasStart('next|1') && hasStart('b|1'));
  assert.equal(startCacheStats().bytes, 3000);
});

test('começos guardados: começo de busca só no espaço livre; não tira a próxima e sai primeiro', () => {
  clearStartCache();
  configureStartCache({ seconds: 1, bytes: 4000 });
  const rank = rankByOrder(['sel', 'next', 'c']);
  // aquecimento: entrada da selecionada e da próxima
  assert.ok(putStart('sel|0', 'sel', win(500), rank));
  assert.ok(putStart('next|0', 'next', win(500), rank));
  // buscas na selecionada (prioridade 0): ocupam só o espaço livre
  assert.ok(putStart('sel|s1', 'sel', win(500), rank, true));
  assert.ok(putStart('sel|s2', 'sel', win(500), rank, true));
  assert.equal(putStart('sel|s3', 'sel', win(500), rank, true), false, 'teto cheio: a busca não entra');
  assert.ok(hasStart('next|0'), 'a próxima continua guardada');
  // o aquecimento da terceira (prioridade 2) tira as buscas da selecionada, não a entrada dela
  assert.ok(putStart('c|0', 'c', win(500), rank));
  assert.equal(hasStart('sel|s1'), false);
  assert.equal(hasStart('sel|s2'), false, 'as buscas saem juntas');
  assert.ok(hasStart('sel|0') && hasStart('next|0') && hasStart('c|0'));
  // buscas de uma música que também perde espaço: saem as buscas, a entrada dela fica
  clearStartCache();
  configureStartCache({ seconds: 1, bytes: 5000 });
  assert.ok(putStart('next|0', 'next', win(500), rank));
  assert.ok(putStart('c|0', 'c', win(500), rank));
  assert.ok(putStart('c|s1', 'c', win(500), rank, true));
  assert.ok(putStart('c|s2', 'c', win(500), rank, true));
  assert.ok(putStart('sel|0', 'sel', win(500), rank));
  assert.ok(putStart('sel|1', 'sel', win(500), rank));
  assert.equal(hasStart('c|s1') || hasStart('c|s2'), false);
  assert.ok(hasStart('c|0'), 'a saída das buscas não puxa a entrada da música');
  assert.ok(hasStart('next|0') && hasStart('sel|0') && hasStart('sel|1'));
  // no motor: o começo que não é o da entrada vai marcado
  const keep = method(engineSrc, '  private keepStarts(');
  assert.match(keep, /putStart\(key, songId, copy, rank, windows\[0\]\.start !== entryFrom\)/);
});

test('começos guardados: hasStart confere sem renovar; getStart (o Play) renova', () => {
  clearStartCache();
  configureStartCache({ seconds: 1, bytes: 2000 });
  assert.ok(putStart('x|1', 'x', win(500)));
  assert.ok(putStart('y|1', 'y', win(500)));
  assert.ok(hasStart('x|1'));
  assert.ok(putStart('z|1', 'z', win(500)));
  assert.equal(hasStart('x|1'), false, 'conferida continua a mais antiga: sai primeiro');
  assert.ok(hasStart('y|1') && hasStart('z|1'));
  assert.ok(getStart('y|1'));
  assert.ok(putStart('w|1', 'w', win(500)));
  assert.equal(hasStart('z|1'), false, 'a usada no Play foi para o fim da fila');
  assert.ok(hasStart('y|1') && hasStart('w|1'));
});

test('começos guardados: a música que começa a sair pelo teto sai inteira (começo pela metade não serve)', () => {
  clearStartCache();
  configureStartCache({ seconds: 1, bytes: 4000 });
  const rank = rankByOrder(['z', 'x', 'y']);
  for (const k of ['x|1', 'x|2']) assert.ok(putStart(k, 'x', win(500), rank));
  for (const k of ['y|1', 'y|2']) assert.ok(putStart(k, 'y', win(500), rank));
  assert.ok(putStart('z|1', 'z', win(500), rank));
  assert.equal(hasStart('y|1'), false);
  assert.equal(hasStart('y|2'), false, 'a y sai inteira, não só o que faltava para caber');
  assert.ok(hasStart('x|1') && hasStart('x|2') && hasStart('z|1'));
});

test('começos guardados: trecho transferido sai do guardado e para de contar no teto', () => {
  clearStartCache();
  configureStartCache({ seconds: 1, bytes: 1e6 });
  const w = win(1000);
  assert.ok(putStart('k', 's', w));
  const before = startCacheEpoch();
  // envio sem memória compartilhada que transferisse o próprio guardado
  structuredClone(w[0].channels[0].buffer, { transfer: [w[0].channels[0].buffer] });
  assert.equal(w[0].channels[0].length, 0, 'transferido: vazio');
  assert.equal(hasStart('k'), false);
  assert.equal(getStart('k'), null);
  assert.equal(startCacheStats().bytes, 0, 'não fica contando no teto');
  assert.ok(startCacheEpoch() > before, 'quem guardava "música completa" confere de novo');
});

test('começos guardados: o envio sem memória compartilhada manda cópia, e o guardado continua inteiro', async () => {
  clearStartCache();
  configureStartCache({ seconds: 1, bytes: 1e6 });
  const ch = new Int16Array(4800).fill(7);
  assert.ok(putStart('k', 's', [{ start: 0, channels: [ch] }]));
  assert.ok(fromStartCache(ch));
  const msgs = [];
  const port = { postMessage: (m, t) => msgs.push({ m, t: t ?? [] }) };
  const reader = { sampleRate: 48000, length: 48000, channelCount: 1, read: async (s, n) => [new Int16Array(n)] };
  const ds = new DiskStreamer({ concurrency: 1 });
  const h = ds.start(port, reader, { from: 0, priority: PRIORITY_ON_AIR, initial: getStart('k') });
  const stream = msgs.find((x) => x.m.type === 'stream');
  assert.ok(stream, 'sem memória compartilhada vai por mensagem');
  assert.notEqual(stream.m.pieces[0].left, ch, 'uma cópia');
  assert.equal(stream.m.pieces[0].left.length, 4800);
  assert.equal(stream.m.pieces[0].left[100], 7);
  assert.ok(!stream.t.includes(ch.buffer), 'o bloco do guardado não é transferido');
  assert.equal(ch.length, 4800);
  assert.ok(getStart('k'));
  h.cancel();
  await h.done;
});

test('começos guardados: só a janela de startCacheSeconds, emendando os trechos lidos', () => {
  const first = { start: 100, channels: [Int16Array.from({ length: 70 }, (_, i) => i), Int16Array.from({ length: 70 }, (_, i) => -i)] };
  const extra = { start: 170, channels: [Int16Array.from({ length: 330 }, (_, i) => 70 + i), Int16Array.from({ length: 330 }, (_, i) => -(70 + i))] };
  const out = startSlice([first, extra], 100);
  assert.equal(out.length, 1);
  assert.equal(out[0].start, 100);
  assert.equal(out[0].channels[0].length, 100, 'só o que vale guardar, não os 4 s lidos');
  assert.equal(out[0].channels[0][99], 99);
  assert.equal(out[0].channels[1][80], -80);
  assert.notEqual(out[0].channels[0].buffer, first.channels[0].buffer, 'cópia própria');
  // menos lido que o pedido: guarda o que tem
  assert.equal(startSlice([first], 100)[0].channels[0].length, 70);
  // trecho com buraco: só até o buraco
  assert.equal(startSlice([first, { start: 200, channels: extra.channels }], 100)[0].channels[0].length, 70);
  // trecho transferido (vazio): nada a guardar
  assert.equal(startSlice([{ start: 0, channels: [new Int16Array(0)] }], 100), null);
});

test('começos guardados: chave desligada solta tudo e não guarda mais (o motor relê a chave a cada volta)', () => {
  clearStartCache();
  configureStartCache({ seconds: 1, bytes: 1e6 });
  assert.ok(putStart('k', 's', win(100)));
  configureStartCache({ seconds: 1, bytes: 0 });
  assert.equal(startCacheStats().bytes, 0);
  assert.equal(hasStart('k'), false);
  assert.equal(putStart('k2', 's', win(100)), false);
  // no motor: o aquecimento e o guardar da largada a frio só com a chave do reprodutor por faixa
  const sync = method(engineSrc, '  private syncStartCache(): boolean {');
  assert.match(sync, /readTrackPlayerKey\(\) && sharedTransportOn\(\)/);
  assert.match(sync, /configureStartCache\(on \? this\.startPlan : \{ seconds: this\.startPlan\.seconds, bytes: 0 \}\)/);
  const warm = method(engineSrc, '  private async warmStep() {');
  assert.ok(warm.indexOf('if (!this.syncStartCache()) return;') >= 0 && warm.indexOf('if (!this.syncStartCache()) return;') < warm.indexOf('openRangeReaders'), 'a chave vem antes de qualquer leitura');
  assert.doesNotMatch(warm, /getStart\(/, 'conferência sem mexer na fila do guardado');
  assert.match(warm, /putStart\(key, songId, \[\{ start: from, channels \}\], rank\)/);
  const keep = method(engineSrc, '  private keepStarts(');
  assert.match(keep, /!this\.startCacheOn \|\| !this\.trackModeFor\(songId\)/);
  assert.match(keep, /this\.keepQueue\.push\(run\)/, 'a cópia não roda no caminho do clique');
  assert.doesNotMatch(keep, /\.slice\(\)/);
  assert.match(method(engineSrc, '  async playSong('), /this\.flushKeeps\(\);/);
  // projeto trocado: o guardado do anterior sai
  assert.match(engineSrc, /onAudioLibraryCleared\(\(\) => \{[\s\S]*?clearStartCache\(\);[\s\S]*?\}\);/);
});

// ---------- diário 'som' ----------

test("diário 'som': conta pelo relógio do contexto quando o da placa discorda (Scarlett 18i20: ~1,5 s a mais)", () => {
  // valores lidos no programa (04/12, Scarlett 18i20): currentTime 14501,317; getOutputTimestamp
  // contextTime 14499,811 (1,507 s atrás) e performanceTime 6,7 ms à frente; latência informada 67 ms
  const now = 14_502_485.3;
  const ctxNow = 14501.317369614513;
  const stamp = { contextTime: 14499.810652999999, performanceTime: 14_502_492 };
  const at = ctxNow + 0.01; // largada 10 ms à frente
  const t = outputTimeOf(at, now, ctxNow, 0.023219954648526078 + 0.044, stamp, 80);
  assert.ok(Math.abs(t - now - 77.2) < 0.5, `pelo contexto: 10 ms + 67 ms de saída (deu ${t - now})`);
  // com o relógio da placa coerente, vale o dele
  const good = { contextTime: ctxNow - 0.067, performanceTime: now - 3 };
  const t2 = outputTimeOf(at, now, ctxNow, 0.067, good, 80);
  assert.ok(Math.abs(t2 - (now - 3 + 77)) < 0.5);
  // sem relógio da placa
  assert.ok(Math.abs(outputTimeOf(at, now, ctxNow, 0.067, null, 80) - (now + 77)) < 0.5);
  const sound = method(engineSrc, '  private noteSound(');
  assert.match(sound, /outputTimeOf\(/);
  assert.match(sound, /SOUND_TS_TOLERANCE_MS/);
});
