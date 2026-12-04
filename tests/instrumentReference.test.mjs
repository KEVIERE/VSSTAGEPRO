// Referência por instrumento numa saída separada no PA (src/lib/instrumentReference.ts): a tabela
// do dono, o instrumento lido do nome da trilha (sem acento, palavra inteira, frases antes das
// palavras) e a referência da unidade (nome, pasta de fábrica, maioria das filhas com áudio, pasta
// da filha, padrão).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FACTORY_KIND, INSTRUMENT_REFERENCE, plainName, refKindFromName, showKindLabel, unitReference,
} from '../src/lib/instrumentReference.ts';

test('tabela do dono (LUFS numa saída separada no PA)', () => {
  const lufs = Object.fromEntries(Object.entries(INSTRUMENT_REFERENCE).map(([k, v]) => [k, v.lufs]));
  assert.deepEqual(lufs, {
    click: -20, guia: -18, maestro: -18, bateria: -18, percussao: -22, baixo: -18, violoes: -20, guitarras: -20,
    teclados: -20, sanfona: -20, cordas: -22, metais: -20, voz: -18, backing: -20, outro: -20,
  });
  assert.equal(INSTRUMENT_REFERENCE.teclados.label, 'teclados e piano');
  assert.equal(INSTRUMENT_REFERENCE.cordas.label, 'cordas e pads');
  assert.equal(FACTORY_KIND['track-solos'], undefined, 'Solos não diz o instrumento');
  assert.equal(FACTORY_KIND['track-outros'], undefined, 'Outros também não');
  for (const v of Object.values(INSTRUMENT_REFERENCE)) assert.ok(!v.label.includes('—'), v.label);
});

test('nome sem acento, número separado, só palavras', () => {
  assert.equal(plainName('Violão 1'), ' violao 1 ');
  assert.equal(plainName('VL1'), ' vl 1 ');
  assert.equal(plainName('GTR_L'), ' gtr l ');
  assert.equal(plainName('  '), '  ');
});

test('instrumento pelo nome da trilha', () => {
  const cases = [
    ['VL1', 'violoes'], ['Viola', 'violoes'], ['Violão 12 cordas', 'violoes'],
    ['Viola de Arco', 'cordas'], ['Synth Pad', 'cordas'], ['Pad', 'cordas'], ['Strings', 'cordas'], ['Orquestra', 'cordas'], ['Choir', 'cordas'],
    ['Synth Bass', 'baixo'], ['Bass Drum', 'bateria'],
    ['GTR_L', 'guitarras'], ['Guitarra Solo', 'guitarras'],
    ['Loop', 'teclados'], ['FX', 'teclados'], ['Órgão', 'teclados'],
    ['ACC', 'sanfona'], ['Sax Tenor', 'metais'], ['Marimba', 'percussao'],
    ['Voz Guia', 'guia'], ['Voz', 'voz'], ['Lead Vocal', 'voz'],
    ['BV', 'backing'], ['Coral', 'backing'], ['Vozes', 'backing'], ['Vocal', 'backing'],
    ['Contagem', 'maestro'],
    ['Tom 1', 'bateria'], ['Caixa', 'bateria'], ['Overhead L', 'bateria'],
  ];
  for (const [name, kind] of cases) assert.equal(refKindFromName(name), kind, name);
  for (const name of ['Cavaquinho', 'Flauta', 'Outros', 'Solos', 'Faixa 3', 'Extra 1', '', '  ']) {
    assert.equal(refKindFromName(name), null, `"${name}" não diz o instrumento`);
  }
});

test('referência da unidade: nome, pasta de fábrica, maioria das filhas, pasta da filha, padrão', () => {
  const T = (id, name, extra = {}) => ({ id, name, parentId: null, children: [], ...extra });
  const tracks = [
    T('track-violoes', 'Violões', { children: ['vl-1'] }),
    T('vl-1', 'Violão 1', { parentId: 'track-violoes' }),
    T('track-teclados', 'Pads'),
    T('track-sanfonas', 'Sanfonas', { children: ['faixa-3'] }),
    T('faixa-3', 'Faixa 3', { parentId: 'track-sanfonas' }),
    T('track-outros', 'Outros', { children: ['o1', 'o2', 'o3'] }),
    T('o1', 'Backvocal 1', { parentId: 'track-outros' }),
    T('o2', 'BV 2', { parentId: 'track-outros' }),
    T('o3', 'Faixa 9', { parentId: 'track-outros' }),
    T('track-solos', 'Solos', { children: ['s1', 's2'] }),
    T('s1', 'Guitarra Solo', { parentId: 'track-solos' }),
    T('s2', 'Sax Solo', { parentId: 'track-solos' }),
    T('track-extra', 'Extra 1'),
    T('metal', 'Sax Tenor'),
    T('grupo', 'Grupo 1', { children: ['g1', 'g2'] }),
    T('g1', 'Cavaquinho', { parentId: 'grupo' }),
    T('g2', 'Flauta', { parentId: 'grupo' }),
  ];
  const pick = (id, hasAudio) => {
    const r = unitReference(tracks, id, hasAudio);
    return [r.kind, r.lufs, r.from];
  };
  assert.deepEqual(pick('track-violoes'), ['violoes', -20, 'nome']);
  assert.deepEqual(pick('metal'), ['metais', -20, 'nome']);
  assert.deepEqual(pick('track-teclados'), ['cordas', -22, 'nome'], 'pasta de teclados renomeada para Pads');
  assert.deepEqual(pick('faixa-3'), ['sanfona', -20, 'pasta'], 'filha sem nome que diga: a da pasta');
  assert.deepEqual(pick('track-outros'), ['backing', -20, 'filhas'], 'Outros com backing vocal dentro');
  // só contam as filhas com áudio: sem as duas de backing, ninguém tem maioria
  assert.deepEqual(pick('track-outros', (id) => id === 'o3'), ['outro', -20, 'padrao']);
  // Solos: a maioria precisa passar da metade (1 guitarra e 1 sax empatam)
  assert.deepEqual(pick('track-solos'), ['outro', -20, 'padrao']);
  assert.deepEqual(pick('track-solos', (id) => id === 's1'), ['guitarras', -20, 'filhas']);
  assert.deepEqual(pick('track-extra'), ['outro', -20, 'padrao']);
  assert.deepEqual(pick('grupo'), ['outro', -20, 'padrao']);
  assert.deepEqual(pick('nao-existe'), ['outro', -20, 'padrao']);
  const r = unitReference(tracks, 'track-outros');
  assert.equal(r.label, 'backing vocal');
});

test('o rótulo do instrumento aparece quando o nome da trilha não diz', () => {
  assert.equal(showKindLabel('Violões', 'violoes'), false);
  assert.equal(showKindLabel('Orquestra', 'cordas'), false);
  assert.equal(showKindLabel('Pads', 'cordas'), false);
  assert.equal(showKindLabel('Outros', 'backing'), true);
  assert.equal(showKindLabel('Faixa 3', 'sanfona'), true);
});
