// Prova da cadeia de ganho do Controle de volume: o ganho igualado vai no ganho do clipe
// (clip.gain), que o motor aplica no sinal de cada trilha ANTES do fader da pasta, do nível da
// música e do roteamento para as saídas da placa (saída direta mono, par estéreo ou Master), e
// que a exportação multipista também aplica. O motor e a exportação são só lidos (por nome de
// função; outro time mexe no motor). No fim, uma conta de ponta a ponta: duas músicas com os
// Violões na saída 5 mono saem no mesmo volume depois de aplicar, medindo como a saída leva o som.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { unitContext } from '../src/lib/trackLevelCore.ts';
import { entryFromResult, routeFormat, songJob } from '../src/lib/trackLevelCache.ts';
import { localMeterPort, runSongMeasure } from '../src/lib/trackLevelRun.ts';
import { boostRoomDb, makeRow, matchEntries, proposeGains, suggestTarget } from '../src/lib/trackLevel.ts';
import { applyVolumeFactors } from '../src/lib/volumeMatch.ts';
import { dbToGain, integratedLoudness, matchGain, truePeak } from '../src/lib/loudness.ts';
import { LEVEL_CEILING_DBTP, MAX_BOOST_DB, TARGET_LUFS_DEFAULT, isFixedLevelTrack } from '../src/lib/levelTarget.ts';
import { faderToGain, gainToFader } from '../src/lib/faderScale.ts';
import { isTimecodeTrackId } from '../src/lib/timecode.ts';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const engineSrc = read('src/lib/audioEngine.ts');
const bounceSrc = read('src/lib/bounceEngine.ts');

/** Função de topo pelo nome (do "function nome(" até a chave que fecha na coluna 0). */
function topFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `achei a função ${name}`);
  const end = src.indexOf('\n}\n', start);
  assert.ok(end > start, `fim da função ${name}`);
  return src.slice(start, end + 2);
}

/** Método da classe pelo nome (do nome até a chave que fecha no recuo da classe). */
function method(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `achei ${signature.trim()}`);
  const end = src.indexOf('\n  }\n', start);
  assert.ok(end > start, `fim de ${signature.trim()}`);
  return src.slice(start, end + 4);
}

/** As funções do motor, lidas do código e rodadas aqui (sem importar o motor, que usa o navegador). */
function loadEngine() {
  const names = ['chainHas', 'treeHasSolo', 'channelGainFor', 'clipGainFor', 'effectivePan'];
  const sandbox = { Math, faderToGain, isTimecodeTrackId };
  vm.createContext(sandbox);
  const code = names.map((n) => stripTypeScriptTypes(topFunction(engineSrc, n))).join('\n');
  vm.runInContext(`${code}\n${names.map((n) => `this.${n} = ${n};`).join('\n')}`, sandbox);
  return sandbox;
}
const engine = loadEngine();

test('motor: clipGainFor lê só clip.gain (volumeBase e volumeUnits são só as marcas do Controle de volume)', () => {
  assert.equal(engine.clipGainFor({ gain: 0.5, volumeBase: 0.25, volumeUnits: { 'track-violoes': 2 } }, []), 0.5);
  assert.equal(engine.clipGainFor({ gain: 2.5, volumeBase: 1, volumeUnits: { 'track-violoes': 2.5 } }, []), 2.5);
  assert.equal(engine.clipGainFor({}, []), 1);
  assert.equal(engine.clipGainFor({ gain: 2, mute: true }, []), 0, 'mudo');
  assert.equal(engine.clipGainFor({ gain: 2, mute: true, solo: true }, []), 2, 'solo vence mudo');
  assert.equal(engine.clipGainFor({ gain: 2 }, [{ solo: true }]), 0, 'outro clipe da música em solo');
});

test('motor (por nome): o ganho do clipe entra antes do canal da pasta, do nível da música e da saída da placa', () => {
  // quem monta o reprodutor do clipe usa o ganho do clipe (fader da filha × clipGainFor)
  const setups = engineSrc.match(/gain: \(track\.parentId \? channelGainFor\(track, tracks, track\.volume\) : 1\) \* clipGainFor\(clip, clips\)/g) ?? [];
  assert.ok(setups.length >= 1, 'o ganho do reprodutor vem de clipGainFor');

  const clipPlayer = method(engineSrc, '  private makeClipPlayer(');
  assert.match(clipPlayer, /clipGain\.gain\.value = o\.gain/, 'o nó do clipe recebe o ganho do clipe');
  assert.match(clipPlayer, /clipGain\.connect\(clipPan\)/, 'filha: ganho do clipe, depois o pan da filha');
  assert.match(clipPlayer, /clipPan\.connect\(\(early \?\? openChannel\(\)\)\.gain\)/, 'filha: depois o canal da pasta');
  assert.match(clipPlayer, /clipGain\.connect\(\(early \?\? openChannel\(\)\)\.gain\)/, 'trilha solta: direto no canal');
  assert.match(clipPlayer, /return this\.makeTrackClip\(/, 'o reprodutor por faixa segue pelo mesmo caminho');

  const trackClip = method(engineSrc, '  private makeTrackClip(');
  assert.match(trackClip, /pool\.ensure\(track\.id, channel\.gain, !!track\.parentId\)/, 'reprodutor por faixa: pista ligada no canal da pasta');
  assert.match(trackClip, /shim\.gain\.value = o\.gain/, 'reprodutor por faixa: o ganho do clipe vai na pista, antes da soma');

  const channel = method(engineSrc, '  private ensureChannel(');
  assert.match(channel, /gain\.connect\(panner\)/, 'canal: fader da pasta, depois o pan');
  assert.match(channel, /panner\.connect\(level\)/, 'canal: depois o nível da música');
  assert.match(channel, /new AntiClipInsert\(ctx, level, analyser\)/, 'canal: depois o anti-clip');
  assert.match(channel, /this\.routeChannel\(trackId\)/, 'canal: e só então a saída');

  const route = method(engineSrc, '  private routeChannel(');
  assert.match(route, /ch\.analyser\.connect\(this\.masterGain\)/, 'Master');
  assert.match(route, /splitter\.connect\(this\.outputMerger, 0, physical - 1\)/, 'par estéreo: L');
  assert.match(route, /splitter\.connect\(this\.outputMerger, 1, physical\)/, 'par estéreo: R');
  // a saída própria sai do analisador pelo ramo directOut (o geral do Master desligado fica nele)
  assert.match(route, /ch\.analyser\.connect\(directOut\);/, 'saída própria: depois do analisador, pelo directOut');
  assert.match(route, /directOut\.connect\(splitter\);/, 'par estéreo: o ramo antes do divisor');
  assert.match(route, /directOut\.connect\(this\.outputMerger, 0, physical - 1\)/, 'saída mono: o Web Audio soma 0,5·(L+R)');

  // mudança com a música tocando (Aplicar, Desfazer): o motor refaz o ganho do clipe com rampa
  const update = method(engineSrc, '  updateClipParams(');
  assert.match(update, /clipGainFor\(clip, songClips\)/);
  assert.match(update, /this\.invalidatePrepared\(clip\.songId\)/, 'o preparo da música é refeito');
  const app = read('src/App.tsx');
  assert.match(app, /p\.gain !== c\.gain/, 'o App percebe o ganho do clipe que mudou');
  assert.match(app, /audioEngine\.updateClipParams\(c\.id\)/);
});

test('motor (por nome): o nível da música (IGUALAR) vale em todo canal da banda, sem olhar a saída', () => {
  // Se o time do motor passar a aplicar o IGUALAR só no Master, este teste falha de propósito:
  // o aviso "desligue o IGUALAR" da janela precisa ser revisto.
  const level = method(engineSrc, '  private channelLevel(');
  assert.match(level, /isFixedLevelTrack\(trackId, st\.tracks\) \? magic : this\.songLevel \* magic/);
  const line = level.split('\n').find((l) => l.includes('this.songLevel'));
  assert.ok(line && !/route/.test(line), 'o nível da música não depende da saída');
});

test('exportação (por nome): o multipista leva o ganho do clipe e não leva o IGUALAR', () => {
  assert.match(bounceSrc, /import \{[^}]*\bclipGainFor\b[^}]*\} from '@\/lib\/audioEngine'/, 'a mesma clipGainFor do motor');
  const slice = topFunction(bounceSrc, 'renderSliceOffline');
  assert.match(slice, /const baseGain = trackVolumeGain \* clipGainFor\(clip, songClips\);/);
  assert.match(slice, /clipGain\.connect\(clipPan\)/);
  assert.match(slice, /clipPan\.connect\(channel\.gain\)/);
  assert.match(slice, /clipGain\.connect\(channel\.gain\)/);
  const jobs = topFunction(bounceSrc, 'multitrackJobs');
  assert.match(jobs, /\(t\) => t\.id === track\.id/, 'uma faixa por arquivo');
  assert.ok(!jobs.includes('songLevelGain'), 'o multipista não leva o IGUALAR');
});

/** StereoPannerNode com entrada mono, pela especificação do Web Audio. */
function panMono(p, x) {
  const a = ((p + 1) / 2) * (Math.PI / 2);
  return [x * Math.cos(a), x * Math.sin(a)];
}

test('exportação: clipe mono vira L = R antes do pan, como na reprodução (sem os -3 dB da lei mono)', () => {
  // reprodução: o reprodutor do clipe sai sempre com 2 canais
  assert.match(method(engineSrc, '  private createPlayer('), /outputChannelCount: \[2\]/);
  // exportação: o ganho do clipe força 2 canais com mistura "speakers" (mono vira L = R)
  const slice = topFunction(bounceSrc, 'renderSliceOffline');
  const at = slice.indexOf('const clipGain = ctx.createGain();');
  const chain = slice.slice(at, slice.indexOf('source.connect(clipGain);', at));
  assert.match(chain, /clipGain\.channelCount = 2;/);
  assert.match(chain, /clipGain\.channelCountMode = 'explicit';/);
  assert.match(chain, /clipGain\.channelInterpretation = 'speakers';/);
  // por que importa: no centro, a lei mono põe cada lado 3 dB abaixo da lei estéreo com L = R
  const [ml] = panMono(0, 1);
  const [sl] = pan(0, 1, 1);
  assert.ok(Math.abs(20 * Math.log10(ml / sl) + 3.0103) < 1e-3, 'diferença de 3 dB no centro');
  // e com pan 0,4 também não bate
  const [ml4, mr4] = panMono(0.4, 1);
  const [sl4, sr4] = pan(0.4, 1, 1);
  assert.ok(Math.abs(ml4 - sl4) > 0.1 && Math.abs(mr4 - sr4) > 0.1);
});

// ---------------------------------------------------------------- de ponta a ponta

const SR = 48000;
const SEC = 6;
const N = SR * SEC;

function noise(seed, amp) {
  const out = new Float32Array(N);
  let s = seed >>> 0;
  for (let i = 0; i < N; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = ((s / 4294967296) - 0.5) * 2 * amp;
  }
  return out;
}

// Violões na saída 5 mono. Na música A, um violão estéreo largo (L e R diferentes); na música B,
// dois violões mono, o Violão 2 com o fader a -6 dB e pan 0,4. O Contrabaixo vai em outra saída.
const tracks = [
  { id: 'track-violoes', name: 'Violões', volume: 0.8, pan: 0, mute: false, solo: false, parentId: null, children: ['violao-1', 'violao-2'], outputChannel: 5, outputStereo: false },
  { id: 'violao-1', name: 'Violão 1', volume: 0.8, pan: 0, mute: false, solo: false, parentId: 'track-violoes', children: [] },
  { id: 'violao-2', name: 'Violão 2', volume: gainToFader(dbToGain(-6)), pan: 0.4, mute: false, solo: false, parentId: 'track-violoes', children: [] },
  { id: 'track-contrabaixo', name: 'Contrabaixo', volume: 0.8, pan: 0, mute: false, solo: false, parentId: null, children: [], outputChannel: 7, outputStereo: false },
];
const byId = new Map(tracks.map((t) => [t.id, t]));
const songs = [{ id: 's-a', name: 'Asa Branca' }, { id: 's-b', name: 'Xote' }];
const clip = (id, trackId, songId, startTime, fileName) => ({ id, trackId, songId, startTime, duration: SEC, fileName });
const clips = [
  clip('a1', 'violao-1', 's-a', 0.5, 'VIOLAO ESTEREO.wav'),
  clip('ab', 'track-contrabaixo', 's-a', 0.5, 'BAIXO A.wav'),
  clip('b1', 'violao-1', 's-b', 1, 'VIOLAO 1.wav'),
  clip('b2', 'violao-2', 's-b', 1, 'VIOLAO 2.wav'),
  clip('bb', 'track-contrabaixo', 's-b', 1, 'BAIXO B.wav'),
];
const files = {
  a1: [noise(1, 0.06), noise(2, 0.06)],
  ab: [noise(3, 0.3)],
  b1: [noise(4, 0.1)],
  b2: [noise(5, 0.1)],
  bb: [noise(6, 0.05)],
};
const UNIT = 'track-violoes';
/** Identidade do conteúdo de cada arquivo (no programa vem da impressão digital do arquivo). */
const idOf = (clipId) => `teste:${clipId}`;

/** StereoPannerNode com entrada estéreo, pela especificação do Web Audio (independente do core). */
function pan(p, l, r) {
  const x = p <= 0 ? p + 1 : p;
  const gL = Math.cos((x * Math.PI) / 2);
  const gR = Math.sin((x * Math.PI) / 2);
  return p <= 0 ? [l + r * gL, r * gR] : [l * gL, r + l * gR];
}

/**
 * A cadeia do motor para um canal (pasta ou trilha solta) numa música, com as funções do motor:
 * clipe × (fader da filha × clipGainFor) → pan da filha → canal (fader da pasta) → pan da pasta →
 * nível da música. Devolve L e R antes da saída, a partir do primeiro clipe do canal (ou do
 * começo da música, para somar canais).
 */
function renderChannel(channelId, songId, clipsNow, songLevel = 1, fromSongStart = false) {
  const songClips = clipsNow.filter((c) => c.songId === songId);
  const mine = songClips.filter((c) => {
    const t = byId.get(c.trackId);
    return (t.parentId ? t.parentId : t.id) === channelId;
  });
  const startOf = (c) => Math.round(c.startTime * SR);
  const origin = fromSongStart ? 0 : Math.min(...mine.map(startOf));
  const total = Math.max(...mine.map((c) => startOf(c) + N)) - origin;
  const L = new Float64Array(total);
  const R = new Float64Array(total);
  for (const c of mine) {
    const t = byId.get(c.trackId);
    const g = (t.parentId ? engine.channelGainFor(t, tracks, t.volume) : 1) * engine.clipGainFor(c, songClips);
    const childPan = t.parentId ? engine.effectivePan(t.id, t.pan, false) : null;
    const [dl, dr = dl] = files[c.id];
    const at = startOf(c) - origin;
    for (let i = 0; i < N; i++) {
      let x = dl[i] * g;
      let y = dr[i] * g;
      if (childPan !== null) [x, y] = pan(childPan, x, y);
      L[at + i] += x;
      R[at + i] += y;
    }
  }
  const folder = byId.get(channelId);
  const fg = engine.channelGainFor(folder, tracks, folder.volume);
  const fp = engine.effectivePan(folder.id, folder.pan, false);
  const outL = new Float32Array(total);
  const outR = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const [x, y] = pan(fp, L[i] * fg, R[i] * fg);
    outL[i] = x * songLevel;
    outR[i] = y * songLevel;
  }
  return { L: outL, R: outR };
}

/** O que a saída 5 mono leva: o Web Audio soma 0,5·(L+R). */
const monoOut = (o) => Float32Array.from(o.L, (l, i) => 0.5 * (l + o.R[i]));
const violoesOnOutput5 = (songId, clipsNow, songLevel = 1) => integratedLoudness([monoOut(renderChannel(UNIT, songId, clipsNow, songLevel))], SR);

/** Mede os Violões em cada música pelo caminho do programa (plano, janelas, worker local). */
async function measure(clipsNow) {
  const ctx = unitContext(tracks, UNIT, false);
  const loud = {};
  for (const s of songs) {
    const job = songJob({ clips: clipsNow }, ctx, s.id, SR, idOf);
    const readPart = async (q) => files[q.clipId].map((ch) => ch.slice(q.srcFrame, q.srcFrame + q.frames));
    const r = await runSongMeasure({ plan: job.plan, read: readPart, meter: localMeterPort(job.plan), shouldStop: () => false });
    loud[s.id] = entryFromResult(r, job.plan, job.sig, job.gains);
  }
  return { ctx, loud };
}

/** Linhas, alvo sugerido e o Aplicar, como a janela faz, medindo no formato pedido. */
function applyMatch(ctx, loud, format) {
  const rows = songs.map((s) => {
    const job = songJob({ clips, trackLoudness: { [UNIT]: loud } }, ctx, s.id, SR, idOf);
    const sounding = clips.filter((c) => job.plan.clips.some((p) => p.id === c.id));
    return makeRow({ songId: s.id, level: job.level, format, mode: 'lufs', included: true, boostRoomDb: boostRoomDb(sounding), songSec: SEC });
  });
  const target = suggestTarget(rows, 'lufs').target;
  const proposals = proposeGains(rows, target, 'lufs');
  assert.ok(proposals.every((p) => !p.skipped && !p.limited), 'nenhuma música segurada pelo teto');
  return { target, applied: applyVolumeFactors(clips, UNIT, matchEntries(proposals, clips, ctx.trackIds)) };
}

test('de ponta a ponta: Violões na saída 5 mono saem iguais nas duas músicas; medir em estéreo não serve; o IGUALAR desfaz', async (t) => {
  assert.equal(routeFormat({ tracks }, UNIT).format, 'mono', 'a pasta está na saída 5 mono');
  const before = Math.abs(violoesOnOutput5('s-a', clips) - violoesOnOutput5('s-b', clips));
  assert.ok(before > 6, `antes, os Violões variam ${before.toFixed(2)} LU entre as músicas`);
  t.diagnostic(`antes de aplicar: ${before.toFixed(2)} LU de diferença na saída 5`);

  const { ctx, loud } = await measure(clips);
  // a medida do programa bate com a cadeia do motor (mesmo sinal na saída 5)
  for (const s of songs) {
    const engineLufs = violoesOnOutput5(s.id, clips);
    assert.ok(Math.abs(loud[s.id].lufsM - engineLufs) < 0.01, `medida de ${s.name}: ${loud[s.id].lufsM} contra ${engineLufs}`);
    t.diagnostic(`${s.name}: programa ${loud[s.id].lufsM.toFixed(3)} LUFS, cadeia do motor ${engineLufs.toFixed(3)} LUFS`);
  }

  // 1. medindo como a saída leva o som (mono): ficam iguais
  const mono = applyMatch(ctx, loud, 'mono');
  const a = violoesOnOutput5('s-a', mono.applied);
  const b = violoesOnOutput5('s-b', mono.applied);
  t.diagnostic(`alvo ${mono.target}: depois de aplicar, ${a.toFixed(3)} e ${b.toFixed(3)} LUFS`);
  assert.ok(Math.abs(a - b) < 0.1, `depois de aplicar: ${a.toFixed(3)} e ${b.toFixed(3)} LUFS`);
  assert.ok(Math.abs(a - mono.target) < 0.1, `no alvo (${mono.target})`);
  // só o ganho dos clipes dos Violões muda: faders (tracks) nem entram; o Contrabaixo fica igual
  for (const c of mono.applied) {
    const was = clips.find((x) => x.id === c.id);
    if (c.trackId === 'track-contrabaixo') assert.equal(c, was, 'o Contrabaixo não muda');
    else assert.ok(typeof c.gain === 'number' && typeof c.volumeUnits?.[UNIT] === 'number', `${c.id} ganhou ganho marcado`);
  }

  // 2. a mesma conta medindo em estéreo deixa a saída mono desigual
  const stereo = applyMatch(ctx, loud, 'stereo');
  const wrong = Math.abs(violoesOnOutput5('s-a', stereo.applied) - violoesOnOutput5('s-b', stereo.applied));
  assert.ok(wrong >= 2.5, `medindo em estéreo, sobram ${wrong.toFixed(2)} LU na saída mono`);
  t.diagnostic(`medindo em estéreo: sobram ${wrong.toFixed(2)} LU na saída mono`);

  // 3. com o IGUALAR ligado, o nível de cada música entra também na saída 5 (channelLevel)
  const igualar = songs.map((s) => {
    const band = ['track-violoes', 'track-contrabaixo'].filter((id) => !isFixedLevelTrack(id, tracks)).map((id) => renderChannel(id, s.id, mono.applied, 1, true));
    const len = Math.max(...band.map((x) => x.L.length));
    const L = new Float32Array(len);
    const R = new Float32Array(len);
    for (const x of band) for (let i = 0; i < x.L.length; i++) { L[i] += x.L[i]; R[i] += x.R[i]; }
    const g = Math.min(dbToGain(MAX_BOOST_DB), matchGain(integratedLoudness([L, R], SR), truePeak([L, R]), TARGET_LUFS_DEFAULT, LEVEL_CEILING_DBTP));
    return violoesOnOutput5(s.id, mono.applied, g);
  });
  const spread = Math.abs(igualar[0] - igualar[1]);
  assert.ok(spread >= 1, `com o IGUALAR, os Violões voltam a variar ${spread.toFixed(2)} LU na saída 5`);
  t.diagnostic(`com o IGUALAR ligado: os Violões voltam a variar ${spread.toFixed(2)} LU na saída 5`);
});
