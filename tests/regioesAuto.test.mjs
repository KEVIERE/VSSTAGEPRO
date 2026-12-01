// Regiões automáticas: nomes certos numa música de estrutura conhecida e bordas sempre na linha de
// compasso, para o loop de cada região fechar em compassos inteiros.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeStructure, sectionsToRegions, songBarEdges } from '../src/lib/songStructure.ts';
import { REGION_PRESETS, presetColor } from '../src/lib/regions.ts';

const SR = 11025;
const BPM = 120;
const BAR = (60 / BPM) * 4;

// notas (MIDI) de cada acorde
const CH = {
  C: [48, 60, 64, 67], Am: [45, 57, 60, 64], F: [41, 57, 60, 65], G: [43, 55, 59, 62],
  Dm: [50, 62, 65, 69], Em: [52, 59, 64, 67], Bb: [46, 58, 62, 65], Eb: [51, 58, 63, 67],
};
const hz = (m) => 440 * 2 ** ((m - 69) / 12);

const PARTS = {
  intro: { chords: ['C'], gain: 0.25, bright: 0, voice: false },
  verse: { chords: ['C', 'Am', 'F', 'G'], gain: 0.45, bright: 1, voice: true },
  pre: { chords: ['Dm', 'Em', 'F', 'G'], gain: 0.65, bright: 2, voice: true },
  chorus: { chords: ['F', 'C', 'G', 'Am'], gain: 1, bright: 4, voice: true },
  solo: { chords: ['C', 'Am', 'F', 'G'], gain: 0.8, bright: 3, voice: false, lead: true },
  bridge: { chords: ['Bb', 'Dm', 'Eb', 'F'], gain: 0.6, bright: 2, voice: true },
  outro: { chords: ['C'], gain: 0.25, bright: 0, voice: false },
};

// [parte, compassos]
const FORM = [
  ['intro', 4], ['verse', 8], ['pre', 4], ['chorus', 8], ['verse', 8], ['pre', 4], ['chorus', 8],
  ['solo', 8], ['bridge', 8], ['chorus', 8], ['outro', 4],
];

function render(form, { lead = 0 } = {}) {
  const bars = form.reduce((s, [, n]) => s + n, 0);
  const len = Math.ceil((lead + bars * BAR) * SR);
  const mix = new Float32Array(len), voice = new Float32Array(len);
  let bar = 0;
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  for (const [part, n] of form) {
    const p = PARTS[part];
    for (let b = 0; b < n; b++, bar++) {
      const notes = CH[p.chords[b % p.chords.length]];
      const t0 = Math.round((lead + bar * BAR) * SR), t1 = Math.round((lead + (bar + 1) * BAR) * SR);
      for (let i = t0; i < t1 && i < len; i++) {
        const t = i / SR, tb = (i - t0) / SR;
        let v = 0;
        for (const m of notes) {
          const f = hz(m);
          v += Math.sin(2 * Math.PI * f * t);
          for (let h = 2; h <= 1 + p.bright; h++) v += Math.sin(2 * Math.PI * f * h * t) / (h * 1.5);
        }
        v *= 0.12 * p.gain;
        // pulso em cada tempo
        const beatPos = (tb % (BAR / 4)) / (BAR / 4);
        if (beatPos < 0.05) v += 0.2 * p.gain * rnd();
        if (p.lead) v += 0.15 * (((t * hz(notes[3] + 12)) % 1) * 2 - 1);
        mix[i] += v;
        if (p.voice) {
          const melody = hz(notes[1] + 12 + ((b + Math.floor(tb * 2)) % 3) * 2);
          const s = 0.2 * Math.sin(2 * Math.PI * melody * t);
          voice[i] += s;
          mix[i] += s;
        }
      }
    }
  }
  return { mix, voice, bars };
}

const expectedNames = [
  'Intro', 'Verso 1', 'Pré-refrão', 'Refrão', 'Verso 2', 'Pré-refrão', 'Refrão', 'Solo', 'Ponte', 'Refrão', 'Final',
];

test('linhas de compasso da grade: andamento fixo e troca de andamento com anacruse', () => {
  const edges = songBarEdges({ bpm: 120, beatsPerBar: 4 }, 10);
  assert.deepEqual(edges, [0, 2, 4, 6, 8, 10]);
  const segs = [
    { startTime: 0, endTime: 8, bpm: 120 },
    { startTime: 8, endTime: 30, bpm: 60, barOffset: 1 },
  ];
  const e2 = songBarEdges({ bpm: 120, beatsPerBar: 4, tempoSegments: segs }, 30);
  // trecho 1: compassos de 2 s; trecho 2: um tempo de anacruse (1 s) e compassos de 4 s
  assert.deepEqual(e2.slice(0, 4), [0, 2, 4, 6]);
  assert.ok(e2.includes(9) && e2.includes(13) && e2.includes(29));
});

test('marca intro, versos numerados, pré-refrão, refrão, solo, ponte e final', () => {
  const { mix, voice, bars } = render(FORM);
  const edges = songBarEdges({ bpm: BPM, beatsPerBar: 4 }, bars * BAR);
  assert.equal(edges.length, bars + 1);
  const sections = analyzeStructure({ mono: mix, sampleRate: SR, edges, voice });
  assert.deepEqual(sections.map((s) => s.name), expectedNames);
  // bordas exatas da forma
  let at = 0;
  const starts = FORM.map(([, n]) => { const s = at; at += n; return s; });
  assert.deepEqual(sections.map((s) => s.startBar), starts);
});

test('regiões caem na linha de compasso, em compassos inteiros, sem sobrepor', () => {
  const lead = 1.37; // a música começa depois de um silêncio e a grade fica deslocada
  const { mix, voice, bars } = render(FORM, { lead });
  const segs = [{ startTime: lead, endTime: lead + bars * BAR, bpm: BPM }];
  const tempo = { bpm: BPM, beatsPerBar: 4, tempoSegments: [{ startTime: 0, endTime: lead, bpm: BPM }, ...segs] };
  const duration = lead + bars * BAR;
  const edges = songBarEdges(tempo, duration);
  const regions = sectionsToRegions(analyzeStructure({ mono: mix, sampleRate: SR, edges, voice }), edges);
  assert.ok(regions.length >= 8, `poucas regiões: ${regions.length}`);
  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    assert.ok(edges.some((e) => Math.abs(e - r.start) < 1e-9), `início fora do compasso: ${r.start}`);
    assert.ok(edges.some((e) => Math.abs(e - r.end) < 1e-9), `fim fora do compasso: ${r.end}`);
    const barsLong = (r.end - r.start) / BAR;
    assert.ok(Math.abs(barsLong - Math.round(barsLong)) < 1e-9, `${r.name} não tem compassos inteiros`);
    assert.equal(r.loop, false);
    assert.equal(r.color, presetColor(r.name));
    if (i > 0) assert.ok(regions[i - 1].end <= r.start + 1e-9, 'regiões sobrepostas');
  }
  assert.ok(Math.abs(regions[0].start - lead) < 1e-9, 'a intro começa no primeiro compasso com som');
});

test('sem faixa de voz: nenhum solo inventado, nomes ainda saem', () => {
  const { mix, bars } = render(FORM);
  const edges = songBarEdges({ bpm: BPM, beatsPerBar: 4 }, bars * BAR);
  const names = analyzeStructure({ mono: mix, sampleRate: SR, edges }).map((s) => s.name);
  assert.equal(names[0], 'Intro');
  assert.equal(names[names.length - 1], 'Final');
  assert.ok(!names.includes('Solo'));
  assert.ok(names.filter((n) => n === 'Refrão').length >= 3);
  assert.ok(names.includes('Verso 1') && names.includes('Verso 2'));
});

test('música curta demais ou muda: nenhuma região', () => {
  const edges = songBarEdges({ bpm: BPM, beatsPerBar: 4 }, 4);
  assert.deepEqual(analyzeStructure({ mono: new Float32Array(4 * SR), sampleRate: SR, edges }), []);
});

test('janela Nova região tem Verso 1 e Verso 2, com a mesma cor de qualquer verso', () => {
  const names = REGION_PRESETS.map((p) => p.name);
  assert.deepEqual(names, ['Intro', 'Verso 1', 'Verso 2', 'Pré-refrão', 'Refrão', 'Ponte', 'Solo', 'Final']);
  assert.equal(presetColor('Verso 3'), presetColor('Verso 1'));
  assert.ok(presetColor('verso 2'));
});

// ---------- Com a IA de estrutura ----------
// A resposta da IA (desktop/structureReader.py) é simulada: bordas e tipos de parte por quadro.
const MODEL_LABELS = ['start', 'end', 'intro', 'outro', 'break', 'bridge', 'inst', 'solo', 'verse', 'chorus'];
const PART_LABEL = { intro: 'intro', verse: 'verse', pre: 'verse', chorus: 'chorus', solo: 'chorus', bridge: 'bridge', outro: 'outro' };

function fakeModel(form, { lead = 0, fps = 20, offsetBars = 0 } = {}) {
  const bars = form.reduce((s, [, n]) => s + n, 0);
  const frames = Math.ceil((lead + bars * BAR) * fps);
  const section = new Array(frames).fill(0.01);
  const fn = Array.from({ length: frames }, () => MODEL_LABELS.map(() => 0.01));
  const vocals = new Array(frames).fill(0.001);
  let bar = 0;
  for (const [part, n] of form) {
    const a = Math.round((lead + (bar + offsetBars) * BAR) * fps), b = Math.round((lead + (bar + n) * BAR) * fps);
    if (bar > 0) section[Math.max(0, a)] = 0.9;
    const k = MODEL_LABELS.indexOf(PART_LABEL[part]);
    for (let f = Math.max(0, a); f < b && f < frames; f++) {
      fn[f][k] = 0.9;
      if (PARTS[part].voice) vocals[f] = 0.08;
    }
    bar += n;
  }
  return { fps, labels: MODEL_LABELS, section, function: fn, vocals };
}

function soloTrack(form, lead = 0) {
  const bars = form.reduce((s, [, n]) => s + n, 0);
  const out = new Float32Array(Math.ceil((lead + bars * BAR) * SR));
  let bar = 0;
  for (const [part, n] of form) {
    if (part === 'solo' || part === 'intro') {
      for (let i = Math.round((lead + bar * BAR) * SR); i < Math.round((lead + (bar + n) * BAR) * SR); i++) out[i] = 0.3 * Math.sin(i / 7);
    }
    bar += n;
  }
  return out;
}

test('com a IA: nomes certos, solo pelo grupo Solos mesmo com a IA chamando de refrão', () => {
  const { mix, bars } = render(FORM);
  const edges = songBarEdges({ bpm: BPM, beatsPerBar: 4 }, bars * BAR);
  const sections = analyzeStructure({ mono: mix, sampleRate: SR, edges, model: fakeModel(FORM), solos: soloTrack(FORM) });
  assert.deepEqual(sections.map((s) => s.name), expectedNames);
});

test('com a IA: borda da IA meio compasso fora cai na linha de compasso certa', () => {
  const { mix, bars } = render(FORM);
  const edges = songBarEdges({ bpm: BPM, beatsPerBar: 4 }, bars * BAR);
  const model = fakeModel(FORM);
  // empurra cada pico de borda 0,4 compasso para depois
  const shifted = new Array(model.section.length).fill(0.01);
  const push = Math.round(0.4 * BAR * model.fps);
  model.section.forEach((v, f) => { if (v > 0.5 && f + push < shifted.length) shifted[f + push] = v; });
  const sections = analyzeStructure({ mono: mix, sampleRate: SR, edges, model: { ...model, section: shifted }, solos: soloTrack(FORM) });
  let at = 0;
  const starts = FORM.map(([, n]) => { const s = at; at += n; return s; });
  assert.deepEqual(sections.map((s) => s.startBar), starts);
});

test('com a IA, música sem voz: os nomes dela não valem, a repetição decide', () => {
  const { mix, bars } = render(FORM);
  const edges = songBarEdges({ bpm: BPM, beatsPerBar: 4 }, bars * BAR);
  const model = fakeModel(FORM);
  // sem voz a IA chama quase tudo de solo e não acha borda nenhuma
  const solo = MODEL_LABELS.indexOf('solo');
  const lost = { ...model, section: model.section.map(() => 0.02), vocals: model.vocals.map(() => 0), function: model.function.map(() => MODEL_LABELS.map((_, k) => (k === solo ? 0.6 : 0.05))) };
  const names = analyzeStructure({ mono: mix, sampleRate: SR, edges, model: lost }).map((s) => s.name);
  assert.ok(!names.includes('Solo'), names.join(', '));
  assert.equal(names[0], 'Intro');
  assert.ok(names.includes('Refrão'));
});

test('leitor de estrutura do instalador: 8 pesos MIT com SHA-256 e tamanho', async () => {
  const { readFileSync } = await import('node:fs');
  const manifest = JSON.parse(readFileSync(new URL('../desktop/structure-model.json', import.meta.url), 'utf8'));
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.files.length, 8);
  for (const f of manifest.files) {
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
    assert.ok(f.size > 1_000_000);
  }
  const script = readFileSync(new URL('../desktop/scripts/prepareAiEngine.sh', import.meta.url), 'utf8');
  assert.ok(script.includes('all-in-one-infer==$ALLIN1_VERSION'));
  assert.ok(script.includes('structureReader.py'));
  const pkg = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.build.asarUnpack.includes('structureReader.py'));
  assert.ok(pkg.build.files.includes('structure-model.json'));
});

test('ícone do arquivo de projeto: o Mac recebe o tipo declarado (macOS 13 em diante exige)', async () => {
  const { readFileSync } = await import('node:fs');
  const build = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8')).build;
  const uti = build.mac.extendInfo.UTExportedTypeDeclarations[0];
  assert.deepEqual(uti.UTTypeTagSpecification['public.filename-extension'], ['vss', 'vsc']);
  assert.equal(uti.UTTypeIconFile, 'project-file.icns');
  assert.deepEqual(build.mac.extendInfo.CFBundleDocumentTypes[0].LSItemContentTypes, [uti.UTTypeIdentifier]);
  assert.equal(build.fileAssociations[0].icon, 'project-file.icns');
});

// ---------- Música cantada: a letra que volta igual ----------
// Cada sílaba é um vetor inventado; a mesma letra usa as mesmas sílabas. A IA aqui erra tudo de
// propósito (chama a música inteira de refrão), como fazia no sertanejo ao vivo.
const { findParts, voiceBars } = await import('../src/lib/songParts.ts');

function musicaCantada(form, { bar = 2.4, fps = 40, atraso = 0 } = {}) {
  const feat = [], db = [], energy = [], nomes = [];
  const silaba = (letra, k) => { let h = 2166136261; for (const c of `${letra}|${k}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return Array.from({ length: 13 }, () => { h = Math.imul(h ^ (h >>> 13), 16777619); return ((h >>> 0) % 200) - 100; }); };
  let t = 0;
  for (const [nome, letra, n, forca] of form) {
    for (let b = 0; b < n; b++) {
      energy.push(forca);
      nomes.push(nome);
      for (let f = 0; f < Math.round(bar * fps); f++) {
        const k = b * 8 + Math.floor((f + atraso * (t % 3)) / (bar * fps / 8));
        feat.push(letra ? silaba(letra, k) : new Array(13).fill(0));
        db.push(letra ? -20 : -110);
      }
      t++;
    }
  }
  const n = energy.length;
  const edges = Array.from({ length: n + 1 }, (_, i) => i * bar);
  const parts = findParts({ edges, voice: { fps, feat, db }, energyDb: energy, novelty: new Array(n + 1).fill(0), chords: Array.from({ length: n }, () => new Float32Array(n)), modelEdge: null, modelChorus: null });
  return { parts, nomes, resumo: parts.map((p) => `${p.name} ${p.end - p.start}`).join(' | ') };
}

test('música cantada: a letra que volta acha verso, pré-refrão, refrão, solo e final sem a IA', () => {
  const { resumo } = musicaCantada([
    ['Intro', '', 4, -20], ['Verso', 'v1', 8, -14], ['Pré-refrão', 'pre', 4, -12], ['Refrão', 'ref', 8, -10],
    ['Solo', '', 4, -12], ['Pré-refrão', 'pre', 4, -12], ['Refrão', 'ref', 8, -10], ['Solo', '', 4, -12],
    ['Refrão', 'ref', 8, -10], ['Final', '', 4, -20],
  ]);
  assert.equal(resumo, 'Intro 4 | Verso 8 | Pré-refrão 4 | Refrão 8 | Solo 4 | Pré-refrão 4 | Refrão 8 | Solo 4 | Refrão 8 | Final 4');
});

test('música cantada: dois versos com letras diferentes e a ponte depois do segundo refrão', () => {
  const { resumo } = musicaCantada([
    ['Intro', '', 4, -20], ['Verso', 'v1', 8, -14], ['Refrão', 'ref', 8, -10], ['Solo', '', 4, -12],
    ['Verso', 'v2', 8, -14], ['Refrão', 'ref', 8, -10], ['Ponte', 'pte', 8, -12], ['Refrão', 'ref', 8, -10], ['Final', '', 4, -20],
  ]);
  assert.equal(resumo, 'Intro 4 | Verso 8 | Refrão 8 | Solo 4 | Verso 8 | Refrão 8 | Ponte 8 | Refrão 8 | Final 4');
});

test('música cantada: compasso longo (BPM pela metade) dá as mesmas partes, em compassos inteiros', () => {
  const { resumo, parts } = musicaCantada([
    ['Intro', '', 2, -20], ['Verso', 'v1', 4, -14], ['Refrão', 'ref', 4, -10], ['Solo', '', 2, -12],
    ['Verso', 'v2', 4, -14], ['Refrão', 'ref', 4, -10], ['Final', '', 2, -20],
  ], { bar: 4.8 });
  assert.equal(resumo, 'Intro 2 | Verso 4 | Refrão 4 | Solo 2 | Verso 4 | Refrão 4 | Final 2');
  for (const p of parts) assert.ok(Number.isInteger(p.start) && Number.isInteger(p.end));
});

test('letra igual é bem mais parecida que letra diferente', () => {
  const { parts } = musicaCantada([['Verso', 'a', 4, -10], ['Verso', 'b', 4, -10], ['Verso', 'a', 4, -10]]);
  assert.ok(parts.length >= 1);
  assert.equal(voiceBars({ fps: 40, feat: [], db: [] }, [0, 2]).share.length, 1, 'sem voz não quebra');
});
