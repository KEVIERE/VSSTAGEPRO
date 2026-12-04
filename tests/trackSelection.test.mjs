// Seleção de várias faixas, como numa DAW: ⌘ soma ou tira; Shift vai da última clicada até a de
// agora, na ordem da tela. Vale na timeline e no mixer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { nextTrackSelection, trackPickMode } from '../src/lib/trackSelection.ts';

const order = ['guia', 'click', 'maestro', 'bateria', 'baixo', 'guitarras'];

test('clique simples escolhe só a faixa clicada', () => {
  assert.deepEqual(nextTrackSelection(['guia', 'click'], 'guia', 'baixo', 'single', order), { ids: ['baixo'], anchor: 'baixo' });
});

test('⌘ + clique soma a faixa; de novo, tira', () => {
  const a = nextTrackSelection(['guia'], 'guia', 'maestro', 'toggle', order);
  assert.deepEqual(a, { ids: ['guia', 'maestro'], anchor: 'maestro' });
  const b = nextTrackSelection(a.ids, a.anchor, 'maestro', 'toggle', order);
  assert.deepEqual(b.ids, ['guia']);
  assert.equal(b.anchor, 'guia');
});

test('Shift + clique seleciona da âncora até a clicada, para cima ou para baixo', () => {
  assert.deepEqual(nextTrackSelection(['guia'], 'guia', 'bateria', 'range', order).ids, ['guia', 'click', 'maestro', 'bateria']);
  assert.deepEqual(nextTrackSelection(['guitarras'], 'guitarras', 'maestro', 'range', order).ids, ['maestro', 'bateria', 'baixo', 'guitarras']);
  // a âncora não muda: outro Shift + clique refaz o trecho a partir dela
  const r = nextTrackSelection(['guia'], 'guia', 'bateria', 'range', order);
  assert.equal(r.anchor, 'guia');
  assert.deepEqual(nextTrackSelection(r.ids, r.anchor, 'click', 'range', order).ids, ['guia', 'click']);
  // sem âncora (nada clicado antes): vira um clique simples
  assert.deepEqual(nextTrackSelection([], null, 'baixo', 'range', order).ids, ['baixo']);
});

test('as teclas: Shift é trecho, ⌘ (ou Ctrl) soma, sem tecla é simples', () => {
  assert.equal(trackPickMode({ shiftKey: true }), 'range');
  assert.equal(trackPickMode({ metaKey: true }), 'toggle');
  assert.equal(trackPickMode({ ctrlKey: true }), 'toggle');
  assert.equal(trackPickMode({}), 'single');
});

test('a timeline e o mixer usam a seleção de várias faixas, na ordem da tela', () => {
  const tl = fs.readFileSync(new URL('../src/components/TimelinePanel.tsx', import.meta.url), 'utf8');
  assert.match(tl, /pickTrack\(track\.id, trackPickMode\(e\), trackOrderOnScreen\('data-track-row'\)\)/);
  assert.match(tl, /data-track-row=\{track\.id\}/);
  const mx = fs.readFileSync(new URL('../src/components/MixerPanel.tsx', import.meta.url), 'utf8');
  // o mixer tem a seleção dele, separada da timeline
  assert.match(mx, /pickMixerChannel\(trackId, trackPickMode\(e\), trackOrderOnScreen\('data-mixer-track'\)\)/);
  assert.equal((mx.match(/data-mixer-track=\{track\.id\}/g) ?? []).length, 4, 'em todas as skins');
  // botão direito no canal abre o menu da faixa (cor, nome...)
  assert.match(mx, /<TrackContextMenu track=\{trackMenu\.track\}/);
  const store = fs.readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8');
  // escolher uma faixa marca só ela; o atalho de faixa passa a valer para a seleção da timeline
  assert.match(store, /selectTrack: \(id\) => set\(id\s*\? \{ selectedTrackId: id, selectedTrackIds: \[id\], lastPickScope: 'timeline' \}\s*: \{ selectedTrackId: null, selectedTrackIds: \[\] \}\),/);
});

test('volume e cor andam juntos em todas as faixas selecionadas', async () => {
  const { linkedTrackIds, linkedVolumes } = await import('../src/lib/trackSelection.ts');
  assert.deepEqual(linkedTrackIds(['guia', 'click'], 'click'), ['guia', 'click']);
  assert.deepEqual(linkedTrackIds(['guia', 'click'], 'bateria'), ['bateria'], 'fora da seleção: só ela');
  assert.deepEqual(linkedTrackIds(['guia'], 'guia'), ['guia']);
  const tracks = [
    { id: 'guia', volume: 0.8 },
    { id: 'click', volume: 0.5 },
    { id: 'bateria', volume: 1.4 },
    { id: 'timecode', volume: 0.4, faderLocked: true },
  ];
  const v = linkedVolumes(tracks, ['guia', 'click', 'bateria', 'timecode'], 'guia', 1);
  assert.equal(v.get('guia'), 1);
  assert.equal(v.get('click'), 0.7, 'anda o mesmo tanto');
  assert.equal(v.get('bateria'), 1.5, 'para no máximo');
  assert.equal(v.has('timecode'), false, 'fader travado fica');
});

test('o arrasto inteiro vira um passo só no desfazer; mixer e timeline usam o volume em grupo', () => {
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const gesture = read('src/lib/historyGesture.ts');
  assert.match(gesture, /temporal\.getState\(\)\.pause\(\)/);
  assert.match(gesture, /temporal\.getState\(\)\.resume\(\)/);
  for (const f of ['src/components/MixerPanel.tsx', 'src/components/MiniFader.tsx', 'src/components/AnalogPieces.tsx']) {
    const src = read(f);
    assert.match(src, /beginHistoryGesture\(\)/, f);
    assert.match(src, /historyGestureStep\(\)/, f);
    assert.match(src, /endHistoryGesture\(\)/, f);
  }
  assert.match(read('src/components/MixerPanel.tsx'), /s\.setVolumeLinked/);
  assert.match(read('src/components/TimelinePanel.tsx'), /s\.setVolumeLinked/);
  assert.match(read('src/components/TrackContextMenu.tsx'), /s\.setTrackColorLinked/);
});

test('tudo em grupo: mudo, solo, anti-clip, balanço e saída valem para as selecionadas', () => {
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const store = read('src/store.ts');
  for (const a of ['toggleMuteLinked', 'toggleSoloLinked', 'toggleAntiClipLinked', 'setPanLinked', 'setOutputChannelLinked']) {
    assert.match(store, new RegExp(`${a}: \\(`), a);
  }
  assert.match(store, /const mute = !clicked\.mute;/, 'todas ficam como a clicada ficou');
  assert.match(store, /const ids = isTimecodeTrackId\(trackId\)\s*\?\s*\[trackId\]/, 'a saída do timecode não vai para o grupo');
  const mixer = read('src/components/MixerPanel.tsx');
  for (const a of ['setPanLinked', 'toggleMuteLinked', 'toggleSoloLinked', 'toggleAntiClipLinked']) assert.match(mixer, new RegExp(`s\\.${a}\\)`), a);
  // no mixer o duplo clique no fader leva só o canal clicado a 0 dB, em todos os visuais
  assert.match(mixer, /const resetVolume = \(\) => setVolumeOne\(trackId, 0\.8\);/, 'duplo clique: só o clicado');
  assert.equal((mixer.match(/onDoubleClick=\{resetVolume\}/g) ?? []).length, 4, 'nos 4 visuais');
  const timeline = read('src/components/TimelinePanel.tsx');
  assert.match(timeline, /s\.toggleMuteLinked\)/);
  assert.match(timeline, /s\.toggleSoloLinked\)/);
  assert.match(read('src/components/OutputMenu.tsx'), /s\.setOutputChannelLinked\)/);
  assert.match(read('src/components/TrackContextMenu.tsx'), /s\.setOutputChannelLinked\)/);
});
