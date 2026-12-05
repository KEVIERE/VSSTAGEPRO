// Troca rápida de música sem travar a tela: a leitura do disco sai da thread principal.
//  1. worker de leitura (o código de verdade, num contexto isolado): trecho da cópia pronta escrito
//     direto no bloco compartilhado, pedaços inteiros marcados como prontos pelo próprio worker
//     (a tela parada não segura o som), pontas e "clipe completo" ficam para a tela;
//  2. WAV de 16 bits: o mesmo trecho que a leitura normal, escrito direto no bloco;
//  3. leitura inteira em memória compartilhada criada no worker (o click da música);
//  4. DiskStreamer com bloco compartilhado: nenhum read() na tela, nenhum 'append', áudio igual ao
//     arquivo e o clipe completo; sem o caminho do worker (null), volta ao read() de antes;
//  5. bloco solto com escrita do worker em andamento só volta aos guardados quando ela termina,
//     e a marca atrasada não vale para o bloco solto;
//  6. diskSource: o trecho pedido ao worker sai no quadro certo do arquivo com os cortes do clipe,
//     e o bloco recebe no quadro do clipe;
//  7. click remontado: o click em memória compartilhada vai ao worker sem cópia e volta na grade,
//     igual a remountClick + placeRemountOnGrid;
//  8. conferência dos começos prontos (instantStart) devolve a vez à tela a cada fatia.
// Cuidados da revisão:
//  9. cópia pronta lenta (> 4 s): o bloco só volta aos guardados quando o worker termina de
//     verdade (into.settled), nunca quando a leitura desiste; a pista nova não recebe áudio velho;
// 10. cópia pronta travada: a faixa cai no WAV original em ~4 s (antes ~8 s);
// 11. bloco solto sem cancelar a leitura: nada mais vai ao worker e o job para;
// 12. pedido de 0 quadros na cópia pronta devolve 0 (antes o resto do arquivo);
// 13. click com a música aberta na memória vem pelo worker quando há memória compartilhada.
// Rodar com: node --experimental-strip-types --no-warnings --test tests/troca-disco-fora-da-tela.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { register, stripTypeScriptTypes } from 'node:module';

const real = (p) => new URL(`../src/${p}`, import.meta.url).href;

// diskSource com o disco e os workers falsos: anota o que seria pedido ao worker.
register('data:text/javascript,' + encodeURIComponent(`
const stubs = {
  '@/lib/audioDecoder': 'export const deviceSampleRate = () => 48000;',
  '@/lib/audioLibrary': 'export const clipPlayLength = (c) => Math.max(0.05, c.duration - (c.trimStart ?? 0) - (c.trimEnd ?? 0)); export const getClipSource = () => globalThis.__fonte ?? null;',
  '@/lib/readyStore': 'export const entryGeneration = () => 0; export const fullCopyName = (s, c) => "f_" + c; export const readyDir = async () => ({}); export const openEntryRange = async () => globalThis.__copia ?? null;',
  '@/lib/wavReader': \`
    const log = (globalThis.__pedidos ??= []);
    export const workersRead = () => true;
    // globalThis.__into / __raw / __wavRange / __wavLayout: o teste troca o "worker" (disco lento, travado)
    export const readRangeInto = (blob, rate, s, n, into, raw) => {
      if (globalThis.__into) return globalThis.__into(blob, rate, s, n, into, raw);
      log.push({ tipo: 'into', s, n, at: into.at, raw });
      into.settled?.();
      return Promise.resolve(n);
    };
    export const readRawRange = async (blob, raw, rate, s, n) => {
      if (globalThis.__raw) return globalThis.__raw(blob, raw, rate, s, n);
      log.push({ tipo: 'raw', s, n, raw });
      return globalThis.__rawNull ? null : [new Int16Array(n)];
    };
    export const readRangeShared = async (blob, rate, s, n, raw) => { log.push({ tipo: 'shared', s, n, raw }); return null; };
    export const readWavRange = (...a) => globalThis.__wavRange ? globalThis.__wavRange(...a) : Promise.resolve(null);
    export const wavLayoutAtRate = async (...a) => globalThis.__wavLayout ? globalThis.__wavLayout(...a) : null;
  \`,
};
export async function resolve(spec, ctx, next) {
  if (stubs[spec]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  return next(spec, ctx);
}
`));

const { DiskStreamer, PRIORITY_ON_AIR, SLOT_FRAMES } = await import('../src/lib/audioStreamer.ts');
const { setSharedTransport, openSharedStore, releaseSharedStore, sharedStoreOf, blocosGuardados } = await import('../src/lib/sharedClipStore.ts');

const SR = 48000;
const HEADER = 6 * 4; // HEADER_INTS do readyStore

// ---------------------------------------------------------------- worker num contexto isolado

const workerSrc = stripTypeScriptTypes(fs.readFileSync(new URL('../src/workers/wavReader.worker.ts', import.meta.url), 'utf8'));
function loadWorker() {
  const waiting = new Map();
  const box = {
    self: { postMessage: (m) => { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } } },
    Map, Float32Array, Int16Array, Int32Array, Uint8Array, DataView, Math, String, Promise, Number, Array, Blob,
    SharedArrayBuffer, Atomics, ArrayBuffer,
  };
  vm.createContext(box);
  vm.runInContext(workerSrc, box);
  let id = 0;
  return (req) => new Promise((resolve) => {
    const myId = ++id;
    waiting.set(myId, resolve);
    box.self.onmessage({ data: { id: myId, targetRate: SR, probeOnly: false, ...req } });
  });
}

function ramp(n, seed) {
  const a = new Int16Array(n);
  for (let i = 0; i < n; i++) a[i] = ((i * 7 + seed) % 60000) - 30000;
  return a;
}

/** Cópia pronta no formato do readyStore: cabeçalho e os canais um depois do outro. */
function readyCopy(channels) {
  const frames = channels[0].length;
  const head = new Int32Array([0x56535244, SR, channels.length, frames, frames, frames]);
  const blob = new Blob([head, ...channels]);
  return { blob, raw: { offsets: channels.map((_, c) => HEADER + c * frames * 2), frames } };
}

function sharedI16(n) {
  return new Int16Array(new SharedArrayBuffer(Math.max(1, n) * 2), 0, n);
}

function iguais(a, b, msg) {
  assert.equal(a.length, b.length, `${msg}: tamanho`);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) assert.fail(`${msg}: quadro ${i}: ${a[i]} != ${b[i]}`);
}

test('worker: trecho da cópia pronta vai direto para o bloco e marca só os pedaços inteiros', async () => {
  const ask = loadWorker();
  const total = SLOT_FRAMES * 5 + 1000; // último pedaço menor
  const L = ramp(total, 1), R = ramp(total, 9);
  const { blob, raw } = readyCopy([L, R]);
  const left = sharedI16(total), right = sharedI16(total);
  const slots = Math.ceil(total / SLOT_FRAMES);
  const ready = new Int32Array(new SharedArrayBuffer((slots + 1) * 4));
  // começa no meio do pedaço 1 e termina no meio do pedaço 3
  const s = SLOT_FRAMES + 100, n = SLOT_FRAMES * 2;
  const r = await ask({ blob, raw, startFrame: s, maxFrames: n, into: { left, right, at: s, ready, slotShift: 14, total } });
  assert.equal(r.ok, true);
  assert.equal(r.frames, n);
  assert.equal(r.channels.length, 0, 'nenhum áudio volta para a tela');
  iguais(left.subarray(s, s + n), L.subarray(s, s + n), 'esquerdo');
  iguais(right.subarray(s, s + n), R.subarray(s, s + n), 'direito');
  assert.equal(left[s - 1], 0, 'nada antes do trecho');
  assert.equal(left[s + n], 0, 'nada depois do trecho');
  // só o pedaço 2 ficou inteiro dentro do trecho; as pontas (1 e 3) dependem de outro trecho
  assert.deepEqual(Array.from(ready), [0, 0, 1, 0, 0, 0, 0]);
  // até o fim do clipe: o último pedaço (menor) conta como inteiro; "completo" é da tela
  const s2 = SLOT_FRAMES * 4;
  const r2 = await ask({ blob, raw, startFrame: s2, maxFrames: 1 << 20, into: { left, right, at: s2, ready, slotShift: 14, total } });
  assert.equal(r2.frames, total - s2);
  assert.deepEqual(Array.from(ready), [0, 0, 1, 0, 1, 1, 0]);
});

test('worker: WAV de 16 bits escrito no bloco é igual à leitura normal do mesmo trecho', async () => {
  const ask = loadWorker();
  const frames = 70000;
  const L = ramp(frames, 3), R = ramp(frames, 11);
  const data = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) { data[2 * i] = L[i]; data[2 * i + 1] = R[i]; }
  const hdr = new DataView(new ArrayBuffer(44));
  const tag = (o, t) => { for (let i = 0; i < 4; i++) hdr.setUint8(o + i, t.charCodeAt(i)); };
  tag(0, 'RIFF'); hdr.setUint32(4, 36 + data.byteLength, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  hdr.setUint32(16, 16, true); hdr.setUint16(20, 1, true); hdr.setUint16(22, 2, true); hdr.setUint32(24, SR, true);
  hdr.setUint32(28, SR * 4, true); hdr.setUint16(32, 4, true); hdr.setUint16(34, 16, true); tag(36, 'data'); hdr.setUint32(40, data.byteLength, true);
  const blob = new Blob([hdr.buffer, data]);
  const normal = await ask({ blob, key: 'w', startFrame: 1234, maxFrames: 40000 });
  const left = sharedI16(frames), right = sharedI16(frames);
  const into = await ask({ blob, key: 'w', startFrame: 1234, maxFrames: 40000, into: { left, right, at: 1234 } });
  assert.equal(into.frames, 40000);
  iguais(left.subarray(1234, 1234 + 40000), normal.channels[0], 'esquerdo');
  iguais(right.subarray(1234, 1234 + 40000), normal.channels[1], 'direito');
});

test('worker: leitura inteira em memória compartilhada criada no worker (click da música)', async () => {
  const ask = loadWorker();
  const total = (1 << 20) + 777; // passa de um pedaço de leitura
  const L = ramp(total, 5), R = ramp(total, 6);
  const { blob, raw } = readyCopy([L, R]);
  const r = await ask({ blob, raw, startFrame: 0, maxFrames: total, shared: true });
  assert.equal(r.ok, true);
  assert.equal(r.channels.length, 2);
  for (const ch of r.channels) assert.ok(ch.buffer instanceof SharedArrayBuffer, 'bloco compartilhado');
  iguais(r.channels[0], L, 'esquerdo');
  iguais(r.channels[1], R, 'direito');
});

// ---------------------------------------------------------------- DiskStreamer com o worker

function workerReader(channels, { count, nullInto = false } = {}) {
  const ask = loadWorker();
  const { blob, raw } = readyCopy(channels);
  const total = channels[0].length;
  return {
    sampleRate: SR, length: total, channelCount: channels.length,
    read: async (s, n) => {
      count.read++;
      const r = await ask({ blob, raw, startFrame: s, maxFrames: n });
      return r.channels;
    },
    // como readRangeInto: o aviso do fim (settled) não vai ao worker e é dado quando ele responde
    readInto: async (s, n, { settled, ...into }) => {
      count.into++;
      try {
        if (nullInto) return null;
        const r = await ask({ blob, raw, startFrame: s, maxFrames: n, into });
        return r.ok ? r.frames : null;
      } finally {
        settled?.();
      }
    },
  };
}

test('DiskStreamer com bloco compartilhado: o disco vai ao bloco sem read() nem append na tela', async () => {
  setSharedTransport(true);
  const total = SLOT_FRAMES * 9 + 321;
  const L = ramp(total, 2), R = ramp(total, 4);
  const count = { read: 0, into: 0 };
  const sent = [];
  const port = { postMessage: (m) => sent.push(m.type) };
  const ds = new DiskStreamer({ chunkFrames: SLOT_FRAMES * 2 });
  const h = ds.start(port, workerReader([L, R], { count }), { from: SLOT_FRAMES * 3, priority: PRIORITY_ON_AIR });
  assert.equal(await h.first, true);
  await h.done;
  const store = sharedStoreOf(port);
  assert.ok(store, 'bloco compartilhado do reprodutor');
  assert.equal(count.read, 0, 'nenhuma leitura pela tela');
  assert.ok(count.into >= 5);
  assert.deepEqual(sent, ['stream'], 'só o stream inicial, nenhum append');
  iguais(store.left.subarray(0, total), L, 'esquerdo');
  iguais(store.right.subarray(0, total), R, 'direito');
  assert.equal(store.isComplete(), true);
  assert.ok(Array.from(store.ready).every((v) => v === 1), 'todos os pedaços e o completo marcados');
  assert.deepEqual(h.delivered(), [[0, total]]);
  assert.equal(store.pendingWrites(), 0);
  releaseSharedStore(port);
});

test('DiskStreamer: sem o caminho do worker (null) o trecho vai pelo read() de antes', async () => {
  setSharedTransport(true);
  const total = SLOT_FRAMES * 4;
  const L = ramp(total, 8);
  const count = { read: 0, into: 0 };
  const port = { postMessage() {} };
  const ds = new DiskStreamer({ chunkFrames: SLOT_FRAMES * 2 });
  const h = ds.start(port, workerReader([L], { count, nullInto: true }), { from: 0, priority: PRIORITY_ON_AIR });
  await h.done;
  const store = sharedStoreOf(port);
  assert.equal(count.read, count.into, 'cada trecho que voltou null foi lido pelo read()');
  iguais(store.left.subarray(0, total), L, 'mono');
  assert.equal(store.isComplete(), true);
  releaseSharedStore(port);
});

test('bloco solto com escrita do worker em andamento só volta aos guardados quando ela termina', async () => {
  setSharedTransport(true);
  const total = SLOT_FRAMES * 4;
  const port = { postMessage() {} };
  let open;
  const gate = new Promise((r) => { open = r; });
  const reader = {
    sampleRate: SR, length: total, channelCount: 2,
    read: async () => { throw new Error('não devia ler pela tela'); },
    readInto: async (s, n, into) => {
      await gate;
      into.left.fill(7, into.at, into.at + n);
      into.settled?.();
      return n;
    },
  };
  const ds = new DiskStreamer({ chunkFrames: total });
  const h = ds.start(port, reader, { from: 0, priority: PRIORITY_ON_AIR });
  await new Promise((r) => setTimeout(r, 5));
  const store = sharedStoreOf(port);
  assert.equal(store.pendingWrites(), 1);
  const antes = blocosGuardados().quantos;
  h.cancel();
  releaseSharedStore(port);
  assert.equal(blocosGuardados().quantos, antes, 'o bloco não volta com o worker ainda escrevendo');
  open();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(store.pendingWrites(), 0);
  assert.equal(blocosGuardados().quantos, antes + 2, 'os dois canais voltam depois da escrita');
  assert.deepEqual(store.ranges(), [], 'a marca atrasada não vale para o bloco solto');
});

test('markWritten marca o trecho escrito por fora sem copiar e as pontas pelo que já chegou', () => {
  setSharedTransport(true);
  const port = { postMessage() {} };
  const total = SLOT_FRAMES * 3;
  const store = openSharedStore(port, total, false);
  store.markWritten(100, SLOT_FRAMES * 2);
  assert.deepEqual(Array.from(store.ready), [0, 1, 0, 0], 'o pedaço 0 ainda não tem o começo');
  store.write(0, new Int16Array(100));
  assert.deepEqual(Array.from(store.ready), [1, 1, 0, 0]);
  store.markWritten(SLOT_FRAMES * 2, total);
  assert.deepEqual(Array.from(store.ready), [1, 1, 1, 1], 'completo');
  releaseSharedStore(port);
});

// ---------------------------------------------------------------- diskSource

test('diskSource: o worker lê no quadro do arquivo (com o corte) e escreve no quadro do clipe', async () => {
  globalThis.__pedidos = [];
  globalThis.__fonte = new Blob([new Uint8Array(10)]);
  const frames = SR * 10;
  globalThis.__copia = {
    sampleRate: SR, channelCount: 2, frames, fullFrames: frames, file: new Blob([new Uint8Array(4)]),
    offsets: [HEADER, HEADER + frames * 2],
    read: async (s, n) => [new Int16Array(n), new Int16Array(n)],
  };
  const { openRangeReader } = await import(real('lib/diskSource.ts'));
  const clip = { id: 'c1', songId: 's1', trackId: 't', startTime: 0, duration: 10, trimStart: 1, trimEnd: 2 };
  const reader = await openRangeReader(clip);
  assert.equal(reader.length, SR * 7);
  const left = sharedI16(reader.length);
  assert.equal(await reader.readInto(1000, 5000, { left, right: null, at: 1000 }), 5000);
  // pede além do fim do clipe: o worker recebe só até o fim
  await reader.readInto(reader.length - 10, 5000, { left, right: null, at: reader.length - 10 });
  await reader.read(2000, 300);
  await reader.readShared(0, reader.length);
  const [a, b, c, d] = globalThis.__pedidos;
  assert.deepEqual([a.tipo, a.s, a.n, a.at], ['into', SR + 1000, 5000, 1000]);
  assert.deepEqual(a.raw, { offsets: [HEADER, HEADER + frames * 2], frames });
  assert.deepEqual([b.s, b.n, b.at], [SR + reader.length - 10, 10, reader.length - 10]);
  assert.deepEqual([c.tipo, c.s, c.n], ['raw', SR + 2000, 300]);
  assert.deepEqual([d.tipo, d.s, d.n], ['shared', SR, SR * 7]);
});

// ---------------------------------------------------------------- click remontado

test('click remontado: o click compartilhado vai ao worker sem cópia e volta na grade', async () => {
  const { remountClick, placeRemountOnGrid } = await import('../src/lib/clickRemount.ts');
  // click de 1 batida por 0,5 s: um estalo curto e silêncio
  const frames = SR * 6;
  const make = () => {
    const a = sharedI16(frames);
    for (let b = 0; b < frames; b += SR / 2) for (let i = 0; i < 200; i++) a[b + i] = i % 2 ? 20000 : -20000;
    return a;
  };
  const left = make(), right = make();
  const hits = Array.from({ length: 12 }, (_, k) => k * (SR / 2));
  const tempo = 1.1;
  // o worker de verdade
  const replies = [];
  globalThis.self = { postMessage: (m) => replies.push(m) };
  await import('../src/workers/clickRemount.worker.ts');
  globalThis.self.onmessage({ data: { id: 1, left, right, sampleRate: SR, tempo, hits, grid: true } });
  const r = replies[0];
  assert.equal(r.ok, true);
  assert.equal(r.grid, true);
  assert.ok(r.left.buffer instanceof SharedArrayBuffer && r.right.buffer instanceof SharedArrayBuffer);
  const ref = remountClick(left, right, hits, SR, tempo);
  placeRemountOnGrid(left, right, { ...ref, hits }, SR, tempo);
  iguais(r.left, ref.left, 'esquerdo na grade');
  iguais(r.right, ref.right, 'direito na grade');

  // o cliente: manda o próprio bloco (sem slice e sem transferir) e devolve grid
  const posted = [];
  globalThis.window = globalThis;
  globalThis.Worker = class {
    postMessage(m, transfer) { posted.push({ m, transfer }); queueMicrotask(() => this.onmessage({ data: { id: m.id, ok: true, hits, left: r.left, right: r.right, grid: true } })); }
    terminate() {}
  };
  const { remountClickAudio } = await import('../src/lib/clickRemountClient.ts');
  const made = await remountClickAudio('k1', [left, right], SR, tempo);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].m.left, left, 'o mesmo bloco, sem cópia');
  assert.equal(posted[0].m.right, right);
  assert.equal(posted[0].m.grid, true);
  assert.equal(posted[0].transfer, undefined, 'nada transferido');
  assert.equal(made.grid, true);
  // click comum (não compartilhado): cópia transferida, como antes
  const plain = new Int16Array(left);
  await remountClickAudio('k2', [plain], SR, tempo);
  assert.notEqual(posted[1].m.left, plain);
  assert.equal(posted[1].m.grid, undefined);
  assert.equal(posted[1].transfer.length, 1);
});

// ---------------------------------------------------------------- instantStart

test('conferência dos começos prontos: devolve a vez à tela a cada fatia de trabalho', async () => {
  const src = fs.readFileSync(new URL('../src/lib/instantStart.ts', import.meta.url), 'utf8');
  const fn = src.match(/export function sliceYielder[\s\S]*?\n}\n/);
  assert.ok(fn, 'sliceYielder existe');
  assert.match(src, /const breathe = sliceYielder\(\);\s*\n\s*for \(const song of songs\) \{[\s\S]{0,400}await breathe\(\);/);
  const box = { setTimeout, Promise, performance };
  vm.createContext(box);
  vm.runInContext(`${stripTypeScriptTypes(fn[0].replace('export ', ''))}; this.sliceYielder = sliceYielder;`, box);
  let t = 0;
  const breathe = box.sliceYielder(6, () => t);
  const order = [];
  // dentro da fatia: continua na mesma tarefa (antes de um timer já marcado)
  setTimeout(() => order.push('timer1'), 0);
  t = 3;
  await breathe();
  order.push('sem pausa');
  // passou da fatia: a continuação vem depois do timer marcado antes
  setTimeout(() => order.push('timer2'), 0);
  t = 10;
  await breathe();
  order.push('com pausa');
  assert.deepEqual(order, ['sem pausa', 'timer1', 'timer2', 'com pausa']);
});

// ---------------------------------------------------------------- cuidados da revisão

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('readRangeInto de verdade: o aviso do fim vem quando o worker responde ou para, e não vai na mensagem', async () => {
  const posted = [];
  let recusa = false;
  globalThis.Worker = class {
    postMessage(m) {
      // como o navegador: função ou memória recusada na mensagem dá DataCloneError
      if (recusa || Object.values(m).concat(m.into ? Object.values(m.into) : []).some((v) => typeof v === 'function')) {
        throw new DOMException('não copia', 'DataCloneError');
      }
      posted.push({ w: this, m });
    }
    terminate() { this.parou = true; }
  };
  // o aviso de worker parado (30 s) não segura o teste
  globalThis.window = { setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, clearTimeout };
  const wr = await import('../src/lib/wavReader.ts');
  const blob = new Blob([new Uint8Array(8)]);
  const raw = { offsets: [HEADER, HEADER + 2000], frames: 1000 };
  const left = sharedI16(1000);
  const avisos = [];
  let naHora = () => {};
  const into = (nome) => ({ left, right: null, at: 0, settled: () => { naHora(); avisos.push(nome); } });

  const p = wr.readRangeInto(blob, SR, 0, 500, into('a'), raw);
  await sleep(0);
  assert.equal(posted.length, 1, 'o pedido foi ao worker (a função ficou na tela)');
  assert.equal('settled' in posted[0].m.into, false);
  assert.deepEqual(avisos, [], 'sem resposta do worker: o bloco segue preso');
  posted[0].w.onmessage({ data: { id: posted[0].m.id, ok: true, frames: 500, channels: [] } });
  assert.equal(await p, 500);
  assert.deepEqual(avisos, ['a']);

  // worker com erro: é encerrado e só então avisa
  const q = wr.readRangeInto(blob, SR, 0, 500, into('b'), raw);
  await sleep(0);
  const w2 = posted[1].w;
  let parouAntes = null;
  naHora = () => { parouAntes = !!w2.parou; };
  w2.onerror();
  await assert.rejects(q);
  naHora = () => {};
  assert.deepEqual(avisos, ['a', 'b']);
  assert.equal(parouAntes, true, 'o worker parou antes de o bloco ser solto');

  // 0 quadros: nada vai ao worker
  assert.equal(await wr.readRangeInto(blob, SR, 0, 0, into('c'), raw), 0);
  const vazio = await wr.readRawRange(blob, raw, SR, 600, 0);
  assert.deepEqual(vazio.map((c) => c.length), [0, 0]);
  assert.equal(posted.length, 2);
  assert.deepEqual(avisos, ['a', 'b', 'c']);

  // o navegador recusa mandar a memória compartilhada: avisa na hora e devolve null
  recusa = true;
  assert.equal(await wr.readRangeInto(blob, SR, 0, 500, into('d'), raw), null);
  assert.deepEqual(avisos, ['a', 'b', 'c', 'd']);
});

test('worker: pedido de 0 quadros na cópia pronta devolve 0, não o resto do arquivo', async () => {
  const ask = loadWorker();
  const frames = 100000;
  const { blob, raw } = readyCopy([ramp(frames, 3)]);
  const r = await ask({ blob, raw, startFrame: 60000, maxFrames: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.channels[0].length, 0);
  const left = sharedI16(frames);
  const w = await ask({ blob, raw, startFrame: 60000, maxFrames: 0, into: { left, right: null, at: 60000 } });
  assert.equal(w.frames, 0);
  assert.ok(left.every((v) => v === 0), 'nada escrito');
  // sem startFrame (arquivo inteiro), 0 continua sendo "tudo"
  const tudo = await ask({ blob, raw, maxFrames: 0 });
  assert.equal(tudo.channels[0].length, frames);
});

test('diskSource: leitura de 0 quadros na cópia pronta não vai ao worker', async () => {
  globalThis.__pedidos = [];
  globalThis.__fonte = new Blob([new Uint8Array(10)]);
  const frames = SR * 4;
  globalThis.__copia = {
    sampleRate: SR, channelCount: 2, frames, fullFrames: frames, file: new Blob([new Uint8Array(4)]),
    offsets: [HEADER, HEADER + frames * 2], read: async (s, n) => [new Int16Array(n), new Int16Array(n)],
  };
  const { openRangeReader } = await import(real('lib/diskSource.ts'));
  // fim cortado: depois do fim do clipe ainda há 1 s de arquivo
  const reader = await openRangeReader({ id: 'zero', songId: 's1', trackId: 't', startTime: 0, duration: 4, trimEnd: 1 });
  const out = await reader.read(reader.length, 0);
  assert.deepEqual(out.map((c) => c.length), [0, 0]);
  assert.deepEqual(globalThis.__pedidos, [], 'nenhum pedido ao worker');
});

test('bloco solto sem cancelar a leitura: nada mais vai ao worker e o bloco reaproveitado fica intacto', async () => {
  setSharedTransport(true);
  const total = SLOT_FRAMES * 24; // tamanho só deste teste
  const port1 = { postMessage() {} };
  let pedidos = 0;
  const reader = {
    sampleRate: SR, length: total, channelCount: 1,
    read: async () => { throw new Error('não devia ler pela tela'); },
    readInto: (s, n, into) => {
      pedidos++;
      return new Promise((res) => setTimeout(() => { into.left.fill(7, into.at, into.at + n); into.settled?.(); res(n); }, 60));
    },
  };
  const h = new DiskStreamer({ chunkFrames: SLOT_FRAMES, concurrency: 1 }).start(port1, reader, { from: 0, priority: PRIORITY_ON_AIR });
  const store1 = sharedStoreOf(port1);
  await sleep(80);
  // a pista sai ('stop' e bloco solto) sem cancelar a leitura do disco
  releaseSharedStore(port1);
  assert.equal(store1.isReleased(), true);
  assert.equal(store1.hold(), false, 'bloco solto não aceita escrita nova do worker');
  await sleep(380); // a escrita em voo terminou e a quarentena (300 ms) passou
  assert.equal(h.finished, true, 'a leitura parou sozinha');
  assert.ok(pedidos <= 2, `pedidos depois de solto: ${pedidos}`);
  const port2 = { postMessage() {} };
  const store2 = openSharedStore(port2, total, false);
  assert.equal(store2.left.buffer, store1.left.buffer, 'o bloco reaproveitado é o mesmo');
  store2.write(0, new Int16Array(total).fill(5));
  await sleep(300);
  assert.ok(store2.left.subarray(0, total).every((v) => v === 5), 'a pista nova ficou só com o áudio dela');
  releaseSharedStore(port2);
});

test('launchLoop: faixa apagada na espera da largada também para a leitura do disco (unfeed)', () => {
  const engine = fs.readFileSync(new URL('../src/lib/audioEngine.ts', import.meta.url), 'utf8');
  assert.match(engine, /if \(!track\) \{\s*(?:\/\/[^\n]*\n\s*)*this\.unfeed\(p\.node\);\s*try \{ p\.node\.port\.postMessage\(\{ type: 'stop' \}\)/);
});

test('click com a música aberta na memória: com memória compartilhada vem pelo worker, sem cópia na tela', async () => {
  const src = fs.readFileSync(new URL('../src/lib/audioEngine.ts', import.meta.url), 'utf8');
  const m = src.match(/ {2}private async clickSamples\([\s\S]*?\n {2}\}\n/);
  assert.ok(m, 'clickSamples existe');
  const fnSrc = stripTypeScriptTypes(m[0].replace('private async clickSamples', 'async function clickSamples'));
  const open = { channels: [new Int16Array(10)], sampleRate: SR };
  const sharedCh = [sharedI16(10), sharedI16(10)];
  const env = { shared: true, open: open, readShared: async () => sharedCh, abriu: 0 };
  const box = {
    setTimeout, Promise, Array, Int16Array, Math,
    CLICK_SHARED_READ_MS: 20000, CLICK_OPEN_SHARED_READ_MS: 3000, DISK_CHUNK_FRAMES: 1 << 16,
    getClipPlayAudio: () => env.open,
    sharedTransportOn: () => env.shared,
    openRangeReader: async () => {
      env.abriu++;
      return { sampleRate: SR, length: 10, channelCount: 2, read: async () => [new Int16Array(10)], readShared: (s, n) => env.readShared(s, n) };
    },
  };
  vm.createContext(box);
  vm.runInContext(`${fnSrc}; this.clickSamples = clickSamples;`, box);
  // compartilhada ligada: o click vem do worker já compartilhado (nada copiado na tela)
  const a = await box.clickSamples({ id: 'k' });
  assert.equal(a.channels, sharedCh);
  // o worker não deu: o áudio aberto, como antes
  env.readShared = async () => null;
  const b = await box.clickSamples({ id: 'k' });
  assert.equal(b.channels, open.channels);
  // sem memória compartilhada: o áudio aberto, sem consultar o disco
  env.shared = false;
  const antes = env.abriu;
  const c = await box.clickSamples({ id: 'k' });
  assert.equal(c.channels, open.channels);
  assert.equal(env.abriu, antes);
});

test('cópia pronta travada: a faixa cai no WAV original em ~4 s, não em ~8 s', async () => {
  setSharedTransport(true);
  const frames = SLOT_FRAMES * 4;
  const copia = {
    sampleRate: SR, channelCount: 2, frames, fullFrames: frames, file: new Blob([new Uint8Array(4)]),
    offsets: [HEADER, HEADER + frames * 2], read: () => new Promise(() => {}),
  };
  globalThis.__copia = copia;
  globalThis.__fonte = new Blob([new Uint8Array(10)]);
  const nunca = () => new Promise(() => {});
  // a cópia não responde; o WAV original abre em trechos e responde na hora
  globalThis.__into = (blob, rate, s, n, into) => {
    if (blob === copia.file) return nunca();
    into.left.fill(5, into.at, into.at + n);
    if (into.right) into.right.fill(5, into.at, into.at + n);
    into.settled?.();
    return Promise.resolve(n);
  };
  globalThis.__raw = () => nunca();
  globalThis.__wavLayout = async () => ({ frames, channels: 2 });
  globalThis.__wavRange = async (blob, rate, s, n) => [new Int16Array(n).fill(5), new Int16Array(n).fill(5)];
  try {
    const { openRangeReader } = await import(real('lib/diskSource.ts'));
    const reader = await openRangeReader({ id: 'travada', songId: 's1', trackId: 't', startTime: 0, duration: frames / SR });
    const port = { postMessage() {} };
    const t0 = performance.now();
    const h = new DiskStreamer({ chunkFrames: frames }).start(port, reader, { from: 0, priority: PRIORITY_ON_AIR });
    assert.equal(await h.first, true);
    const ms = performance.now() - t0;
    assert.ok(ms < 5500, `a faixa ficou ${Math.round(ms)} ms sem som (antes ~8000)`);
    await h.done;
    const store = sharedStoreOf(port);
    assert.ok(store.left.subarray(0, frames).every((v) => v === 5), 'áudio do WAV original');
    assert.equal(store.isComplete(), true);
    releaseSharedStore(port);
  } finally {
    globalThis.__into = globalThis.__raw = globalThis.__wavLayout = globalThis.__wavRange = null;
  }
});

test('cópia pronta lenta (> 4 s): o bloco só volta quando o worker termina, e a pista nova fica intacta', async () => {
  setSharedTransport(true);
  const frames = SLOT_FRAMES * 40; // tamanho só deste teste
  globalThis.__copia = {
    sampleRate: SR, channelCount: 2, frames, fullFrames: frames, file: new Blob([new Uint8Array(4)]),
    offsets: [HEADER, HEADER + frames * 2], read: async (s, n) => [new Int16Array(n), new Int16Array(n)],
  };
  globalThis.__fonte = new Blob([new Uint8Array(10)]);
  let escreveu = false;
  // worker de trechos com o disco lento: escreve a música anterior (9) aos 5 s e só então avisa o fim
  globalThis.__into = (blob, rate, s, n, into) => new Promise((resolve) => setTimeout(() => {
    into.left.fill(9, into.at, into.at + n);
    if (into.right) into.right.fill(9, into.at, into.at + n);
    escreveu = true;
    resolve(n);
    into.settled?.();
  }, 5000));
  try {
    const { openRangeReader } = await import(real('lib/diskSource.ts'));
    const reader = await openRangeReader({ id: 'lenta', songId: 's1', trackId: 't', startTime: 0, duration: frames / SR });
    const portA = { postMessage() {} };
    const h = new DiskStreamer({ chunkFrames: frames, concurrency: 1 }).start(portA, reader, { from: 0, priority: PRIORITY_ON_AIR });
    const storeA = sharedStoreOf(portA);
    await sleep(50);
    assert.equal(storeA.pendingWrites(), 1, 'worker escrevendo: bloco preso');
    // troca de música: a pista sai
    h.cancel();
    const guardados = blocosGuardados().quantos;
    releaseSharedStore(portA);
    await sleep(4400); // a leitura da cópia já desistiu (4 s)
    assert.equal(escreveu, false);
    assert.equal(storeA.pendingWrites(), 1, 'o worker ainda pode escrever: o bloco segue preso');
    assert.equal(blocosGuardados().quantos, guardados, 'o bloco não voltou aos guardados');
    // a pista da música nova abre o bloco dela e recebe o começo
    const portB = { postMessage() {} };
    const storeB = openSharedStore(portB, frames, true);
    const deA = new Set([storeA.left.buffer, storeA.right.buffer]);
    assert.ok(!deA.has(storeB.left.buffer) && !deA.has(storeB.right.buffer), 'a pista nova não pega o bloco preso');
    storeB.write(0, new Int16Array(frames).fill(3), new Int16Array(frames).fill(3));
    await sleep(900); // o worker escreve aos 5 s
    assert.equal(escreveu, true);
    assert.ok(storeB.left.subarray(0, frames).every((v) => v === 3) && storeB.right.subarray(0, frames).every((v) => v === 3),
      'a pista nova ficou só com o áudio dela');
    assert.equal(storeA.pendingWrites(), 0);
    assert.equal(blocosGuardados().quantos, guardados + 2, 'o bloco volta quando o worker termina');
    releaseSharedStore(portB);
  } finally {
    globalThis.__into = null;
  }
});
