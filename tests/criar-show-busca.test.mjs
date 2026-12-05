// Janela de criar show: busca por música (sem acento, sem pontuação e pelo nome das partes do
// medley que tocam), Enter e Esc da janela e tom e BPM no ponto de entrada da música (songMeta).
// (A prévia de 15 s saiu da janela por decisão do dono: ver criar-show-sem-previa.test.mjs.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

const real = (p) => new URL(`../src/${p}`, import.meta.url).href;

// '@/...' para o node: os módulos puros vêm do próprio src.
register('data:text/javascript,' + encodeURIComponent(`
const real = ${JSON.stringify({
  '@/lib/medley': real('lib/medley.ts'),
  '@/lib/grid': real('lib/grid.ts'),
  '@/lib/musicKey': real('lib/musicKey.ts'),
  '@/lib/musicianApi': real('lib/musicianApi.ts'),
  './musicianTypes': real('lib/musicianTypes.ts'),
})};
const stubs = {
  './supabaseClient': 'export const supabase = {};',
  '@/lib/timeStretch': 'export const bpmAdjustToAlpha = (b) => 120 / (120 + b);',
};
export async function resolve(spec, ctx, next) {
  if (real[spec]) return { shortCircuit: true, url: real[spec] };
  if (stubs[spec]) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]) };
  return next(spec, ctx);
}
`));

const meta = await import('../src/lib/songMeta.ts');

const song = (over = {}) => ({
  id: 's1', name: 'Música', bpm: 120, bpmDetected: true, bpmAdjust: 0, tuner: 0, duration: 200, musicKey: 'G', ...over,
});

// ------------------------------------------------------------------------------------- busca

test('busca: "sao joao" acha "São João" (sem acento e sem maiúscula)', () => {
  const lib = [{ id: 'a', name: 'São João Batista' }, { id: 'b', name: 'Asa Branca' }];
  assert.deepEqual(meta.filterSongs(lib, 'sao joao').map((s) => s.id), ['a']);
  assert.deepEqual(meta.filterSongs(lib, '  SÃO   JOÃO ').map((s) => s.id), ['a']);
  assert.deepEqual(meta.filterSongs(lib, '').map((s) => s.id), ['a', 'b']);
});

test('busca: pontuação e ordinal não atrapalham ("dele" acha "D\'Ele", "1a" acha "1ª Parte")', () => {
  const lib = [{ id: 'a', name: "Tudo é D'Ele" }, { id: 'b', name: '1ª Parte do Culto' }, { id: 'c', name: 'Rocha' }];
  assert.deepEqual(meta.filterSongs(lib, 'dele').map((s) => s.id), ['a']);
  assert.deepEqual(meta.filterSongs(lib, "d'ele").map((s) => s.id), ['a']);
  assert.deepEqual(meta.filterSongs(lib, '1a parte').map((s) => s.id), ['b']);
});

test('busca: acha pelo nome de uma parte do medley que toca, e mostra qual parte bateu', () => {
  const lib = [
    { id: 'm', name: 'Medley Forró', medley: [{ id: 'p1', name: 'Xote das Meninas', start: 0 }, { id: 'p2', name: 'Asa Branca', start: 60 }] },
    { id: 'x', name: 'Outra' },
  ];
  assert.deepEqual(meta.filterSongs(lib, 'xote').map((s) => s.id), ['m']);
  assert.deepEqual(meta.filterSongs(lib, 'meninas').map((s) => s.id), ['m']);
  assert.equal(meta.matchedPart(lib[0], 'xote'), 'Xote das Meninas');
  // o nome da música já explica: não mostra parte
  assert.equal(meta.matchedPart(lib[0], 'forro'), null);
});

test('busca: parte pulada e nome padrão "Música N" do medley não contam', () => {
  const lib = [
    { id: 'm', name: 'Medley Louvor', medley: [{ id: 'p1', name: 'Asa Branca', start: 0, enabled: false }, { id: 'p2', name: 'Música 2', start: 60 }] },
  ];
  assert.deepEqual(meta.filterSongs(lib, 'asa branca'), []);
  assert.deepEqual(meta.filterSongs(lib, 'musica'), []);
  assert.deepEqual(meta.filterSongs(lib, '2'), []);
  assert.deepEqual(meta.filterSongs(lib, 'louvor').map((s) => s.id), ['m']);
});

test('Enter na busca: com um resultado só põe a música; de novo não tira; sem busca ou com vários, nada', () => {
  const lib = [{ id: 'a', name: 'São João' }, { id: 'b', name: 'João e Maria' }, { id: 'c', name: 'Asa Branca' }];
  const found = meta.filterSongs(lib, 'sao joao');
  assert.deepEqual(meta.searchEnter('sao joao', found, []), { id: 'a', added: true });
  // já está na sequência: o segundo Enter não tira a música
  assert.deepEqual(meta.searchEnter('sao joao', found, ['a']), { id: 'a', added: false });
  assert.equal(meta.searchEnter('joao', meta.filterSongs(lib, 'joao'), []), null);
  assert.equal(meta.searchEnter('zzz', meta.filterSongs(lib, 'zzz'), []), null);
  // projeto de uma música e busca vazia: o Enter não mexe na sequência
  assert.equal(meta.searchEnter('', [{ id: 'a' }], ['a']), null);
  assert.equal(meta.searchEnter('   ', [{ id: 'a' }], []), null);
});

test('Esc na janela: limpa a busca (foco nela ou fora de campo) antes de fechar; no nome do show, fecha', () => {
  assert.equal(meta.escapeAction('asa', true), 'limpar');
  assert.equal(meta.escapeAction('', true), 'fechar');
  assert.equal(meta.escapeAction('asa', false), 'fechar');
  assert.equal(meta.escapeAction('', false), 'fechar');
});

// ---------------------------------------------------------------------------- tom e BPM

test('songListMeta: medley usa a primeira parte marcada, com o tuner e o BPM dela', () => {
  const s = song({
    medley: [
      { id: 'p1', name: 'Um', start: 0, enabled: false, tuner: 5, bpmAdjust: -20 },
      { id: 'p2', name: 'Dois', start: 60, tuner: 2, bpmAdjust: 12 },
      { id: 'p3', name: 'Três', start: 120, tuner: -1 },
    ],
  });
  // G + 2 = A; 120 com +12 = 132
  assert.deepEqual(meta.songListMeta(s, {}), { key: 'A', bpm: '132' });
});

test('songListMeta: música com ajuste mostra o tom transposto (também o tom detectado)', () => {
  assert.equal(meta.songListMeta(song({ tuner: 3 })).key, 'Bb');
  const detected = song({ musicKey: '', tuner: -2 });
  assert.equal(meta.songListMeta(detected, { s1: { key: 'Em', sig: 'x' } }).key, 'Dm');
  assert.equal(meta.songListMeta(song({ musicKey: '' }), {}).key, '');
});

test('songListMeta: BPM que falta fica vazio, como o tom desconhecido', () => {
  assert.equal(meta.songListMeta(song({ bpmMissing: true, bpmDetected: false })).bpm, '');
  assert.equal(meta.songListMeta(song({ bpm: 0 })).bpm, '');
  assert.equal(meta.songListMeta(song({ bpmAdjust: -12 })).bpm, '108');
});
