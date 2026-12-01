// Separar vozes (botão direito na Guia): primeira voz na Guia 1, segunda na Guia 2, coro no Backing Vocal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { instrumentTrackIn } from '../src/lib/customTracks.ts';

const ler = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('na Guia em pasta, a primeira voz cai na Guia 1 e a segunda na Guia 2', () => {
  const guia = { id: 'track-guia', name: 'Guia', isSubgroup: true, parentId: null, children: [], type: 'subgroup' };
  const clip = (id, name) => ({ id, songId: 's', trackId: 'track-guia', name, fileName: `${name}.wav` });
  const a = clip('a', 'REPELENTE - Primeira Voz'), b = clip('b', 'REPELENTE - Segunda Voz');
  const p1 = instrumentTrackIn([guia], [], 'track-guia', a);
  assert.deepEqual(p1, { create: { name: 'Guia 1' } });
  const g1 = { id: 'g1', name: 'Guia 1', parentId: 'track-guia', children: [], isSubgroup: false };
  const p2 = instrumentTrackIn([{ ...guia, children: ['g1'] }, g1], [{ ...a, trackId: 'g1' }], 'track-guia', b);
  assert.deepEqual(p2, { create: { name: 'Guia 2' } });
});

test('o original sai e as vozes entram num passo só do Desfazer, agrupando a Guia', () => {
  assert.match(ler('src/lib/clipStemSplit.ts'), /applyClickEdit\(\{ songId: clip\.songId, removeClipIds: \[clip\.id\], addClips \}\)/);
  const store = ler('src/store.ts');
  const body = store.slice(store.indexOf('applyClickEdit: ({'), store.indexOf('removeClip: (clipId) => set'));
  assert.match(body, /groupGuides\(/);
});

test('o programa leva o pedido até o motor, e sem modelo avisa em vez de devolver o Padrão', () => {
  assert.match(ler('desktop/main.js'), /'avancado', 'vozes', 'playback'/);
  const js = ler('desktop/stemSeparatorLocal.js');
  assert.match(js, /'--vozes'/);
  assert.match(js, /if \(voices && !modelDir\) \{ await cleanup\(\); throw/);
  assert.match(js, /if \(voices && advanced !== 'ok'\) throw/);
});

test('no Avançado a segunda voz fica na Guia: só o coro sai para o Backing Vocal', () => {
  const py = ler('desktop/stemAdvanced.py');
  const body = py.slice(py.indexOf('def advanced('));
  assert.match(body, /choir = split_second_voice\(get\("backing"\)\)\[1\]/);
  assert.match(body, /vocal = vocal - choir/);
});

test('a voz que já está em outra faixa não entra na banda, e o título da música não engana', async () => {
  const src = ler('src/lib/clipStemSplit.ts');
  const body = src.slice(src.indexOf('export function isOtherVoice'), src.indexOf('/** Volume em que a banda vai'));
  const fn = new Function('clip', 'trackName', body.slice(body.indexOf('return'), body.lastIndexOf('}')));
  assert.equal(fn({ name: 'X - Backing Vocal', routingMethod: 'ai' }, 'Backing Vocal'), true);
  assert.equal(fn({ name: 'Minha Voz - Violões', routingMethod: 'ai' }, 'Violões'), false);
  assert.equal(fn({ name: 'Coro 1', routingMethod: 'name' }, 'Coro'), true);
});

test('o click não faz a Guia virar pasta', () => {
  assert.match(ler('src/store.ts'), /placed\.clips\.some\(\(c\) => c\.trackId === 'track-guia'\) \? groupGuides/);
});

test('o motor que morre ouvindo os instrumentos deixa o VS Padrão, e o Windows não quebra as linhas', () => {
  const js = ler('desktop/stemSeparatorLocal.js');
  assert.match(js, /code !== 0 && phase === 'instrumentos' && !voices/);
  assert.match(js, /split\(\/\\r\?\\n\/\)/);
  assert.match(js, /PYTHONIOENCODING: 'utf-8'/);
  assert.match(ler('desktop/stemAdvanced.py'), /swap_folder\(ready, stems_dir\)/);
});

test('o Separar vozes baixa só as duas peças dele', async () => {
  const { createRequire } = await import('node:module');
  const model = createRequire(import.meta.url)('../desktop/advancedModel.js');
  const os = await import('node:os'), path = await import('node:path'), crypto = await import('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-vozes-'));
  const f = (n) => ({ name: n, size: n.length, sha256: crypto.createHash('sha256').update(n).digest('hex') });
  const pedidas = [];
  await model._run(null, undefined, {
    manifest: { baseUrl: 'https://x', files: ['corpo.pt', 'harp.pt', 'back-vocal.pt'].map(f) }, dir, only: model.VOICE_FILES,
    fetchFile: async (url, file) => { const n = path.basename(url); pedidas.push(n); fs.writeFileSync(`${file}.part`, n); return `${file}.part`; },
  });
  assert.deepEqual(pedidas, ['corpo.pt', 'back-vocal.pt']);
  assert.equal(model.whyFailed({ code: 'ENOSPC' }), 'faltou espaço no disco para baixar o modelo');
  assert.equal(model.status().voicesBytes < 80e6, true);
});

const python = [process.env.VS_TEST_PYTHON, 'python3'].find((p) => p && spawnSync(p, ['-c', 'import torch']).status === 0);
test('voz sozinha no centro vai para a segunda voz, coro aberto vai para o coro, e a soma é o áudio', { skip: !python }, () => {
  const r = spawnSync(python, ['-c', `
import sys, json, math, torch
sys.path.insert(0, sys.argv[1])
from stemAdvanced import split_second_voice
SR = 44100; n = 12 * SR; t = torch.arange(n) / SR
def voice(f, ph): return sum(torch.sin(2 * math.pi * f * h * t + ph * h + 0.3 * torch.sin(2 * math.pi * 5 * t)) / h for h in range(1, 12)) * 0.05
solo = voice(220.0, 0.0)[None].repeat(2, 1)
left = voice(330.0, 1.0) + voice(392.0, 2.0); right = voice(331.5, 2.5) + voice(390.0, 0.4)
choir = torch.stack([left, right]) * 0.7
db = lambda y: 10 * math.log10(float(y.pow(2).mean()) + 1e-12)
a, b = split_second_voice(solo); c, d = split_second_voice(solo + choir); e, f = split_second_voice(choir)
g, _ = split_second_voice(torch.stack([solo[0], solo[0] * 0])); k, _ = split_second_voice(torch.stack([solo[0], solo[0] * 0.3]))
print(json.dumps(dict(lado=db(g) - db(torch.stack([solo[0], solo[0] * 0])), desloc=db(k) - db(torch.stack([solo[0], solo[0] * 0.3])), soma=db(solo + choir - c - d), so_coro_vaza=db(b) - db(solo), mistura=db(solo - c) - db(solo), coro=db(e) - db(choir))))
`, new URL('../desktop', import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.ok(o.lado > -1 && o.desloc > -1, `voz fora do centro: ${o.lado} ${o.desloc}`);
  assert.ok(o.soma < -80, `soma ${o.soma}`);
  assert.ok(o.so_coro_vaza < -20, `voz sozinha vazou ${o.so_coro_vaza}`);
  assert.ok(o.mistura < -6, `erro da segunda voz ${o.mistura}`);
  assert.ok(o.coro < -8, `coro foi para a segunda voz ${o.coro}`);
});
