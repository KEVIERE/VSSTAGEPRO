// Mixer: o nome do canal vira display âmbar aceso de mesa digital nos 4 visuais (mais brilho no
// canal marcado) e o display de roteamento ganha só um destaque leve, com os estados Desligado
// apagado, indisponível vermelho e o "+M" pronto para o MASTER por canal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  channelRouteLook, masterRouteLook, ROUTE_LOOK_CLASS, routeShowsMaster, trackAlsoMaster,
} from '../src/lib/routeDisplay.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const css = read('../src/index.css');
const sectionAt = css.indexOf('/* ================= Mixer: nome do canal em display âmbar');
const section = css.slice(sectionAt);

// canal de música na Saída 5, com a placa tendo a saída
const base = { timecode: false, outputChannel: 5, off: false, unavailable: false, tcCut: false, unassigned: false };

test('roteamento: cada estado do display', () => {
  assert.equal(channelRouteLook(base), 'normal');
  assert.equal(channelRouteLook({ ...base, outputChannel: 0 }), 'normal', 'no Master');
  assert.equal(channelRouteLook({ ...base, outputChannel: -1, off: true }), 'off', 'Desligado apagado');
  assert.equal(channelRouteLook({ ...base, outputChannel: 17, unavailable: true }), 'bad', 'a placa não tem: vermelho');
  const tc = { ...base, timecode: true };
  assert.equal(channelRouteLook(tc), 'timecode');
  assert.equal(channelRouteLook({ ...tc, tcCut: true }), 'bad', 'Master em cima do timecode: vermelho');
  assert.equal(channelRouteLook({ ...tc, outputChannel: -1, unassigned: true }), 'pending');
  assert.deepEqual(ROUTE_LOOK_CLASS, { normal: '', off: 'is-off', bad: 'is-bad', pending: 'is-pending', timecode: 'is-tc' });
});

test('"+M" só com o MASTER por canal ligado num canal com saída própria que a placa tem', () => {
  assert.equal(routeShowsMaster({ ...base, alsoMaster: true }), true);
  assert.equal(routeShowsMaster(base), false, 'campo ausente: projetos de hoje sem +M');
  assert.equal(routeShowsMaster({ ...base, alsoMaster: false }), false);
  assert.equal(routeShowsMaster({ ...base, alsoMaster: true, outputChannel: 0 }), false, 'já está no Master');
  assert.equal(routeShowsMaster({ ...base, alsoMaster: true, outputChannel: -1, off: true }), false, 'desligado');
  assert.equal(routeShowsMaster({ ...base, alsoMaster: true, unavailable: true }), false, 'o som já caiu no Master');
  assert.equal(routeShowsMaster({ ...base, alsoMaster: true, timecode: true }), false, 'timecode nunca vai ao Master');
  // o campo da trilha (chega com o MASTER por canal): só true conta
  assert.equal(trackAlsoMaster({ id: 'a', outputChannel: 5 }), false);
  assert.equal(trackAlsoMaster({ id: 'a', outputChannel: 5, alsoMaster: true }), true);
  assert.equal(trackAlsoMaster({ id: 'a', outputChannel: 5, alsoMaster: 'sim' }), false, 'valor estranho do arquivo');
});

test('saída do Master: calado apagado, com "?" vermelho', () => {
  assert.equal(masterRouteLook({ silenced: false, off: false, fellBack: false }), 'normal');
  assert.equal(masterRouteLook({ silenced: true, off: true, fellBack: false }), 'off');
  assert.equal(masterRouteLook({ silenced: false, off: true, fellBack: false }), 'bad', 'Desligado ? (voltou a tocar)');
  assert.equal(masterRouteLook({ silenced: false, off: false, fellBack: true }), 'bad', 'M 3/4 ? (a placa não tem)');
});

test('display de roteamento: classe de estado, 20 px mantidos e o "+M" no canto', () => {
  const menu = read('../src/components/OutputMenu.tsx');
  assert.match(menu, /className=\{`vs-route \$\{ROUTE_LOOK_CLASS\[look\]\} relative w-full flex items-center justify-center gap-\[3px\] text-2xs /);
  // altura: 2xs (14 px de linha) + py-0.5 + borda = 20 px, como antes
  assert.match(menu, /\} border rounded-sm px-1 py-0\.5 text-center hover:border-logic-accent transition-colors`\}/);
  assert.doesNotMatch(menu, /bg-logic-lcd-bg|text-logic-lcd-red border|cellTone|tone=\{/, 'a cor de cada estado agora fica no index.css');
  assert.match(menu, /<span className="min-w-0 truncate">\{label\}<\/span>/);
  assert.match(menu, /\{plusMaster && <span className="vs-route-m" aria-label="também no Master">\+M<\/span>\}/);
  assert.match(menu, /alsoMaster: trackAlsoMaster\(track\),/);
  assert.match(menu, /const look = channelRouteLook\(routeState\);\s*const plusMaster = routeShowsMaster\(routeState\);/);
  assert.match(menu, /look=\{look\}\s*plusMaster=\{plusMaster\}/);
  assert.match(menu, /const cellLook = masterRouteLook\(\{ silenced, off, fellBack \}\);/);
  assert.match(menu, /look=\{cellLook\}/);
  // CSS: destaque leve sem mexer na altura; Desligado apagado; indisponível vermelho
  const route = section.slice(section.indexOf('button.vs-route {'));
  const rule = route.slice(0, route.indexOf('}'));
  assert.match(rule, /border-color: rgba\(255, 255, 255, 0\.14\);/, 'borda sutil');
  assert.match(rule, /0 0 4px rgba\(255, 255, 255, 0\.06\)/, 'brilho sutil');
  assert.match(rule, /color: color-mix\(in srgb, rgb\(var\(--lg-lcd-text\)\) 80%, #ffffff\);/, 'texto um pouco mais claro');
  assert.doesNotMatch(rule, /height|padding|font-size|line-height/, 'a altura continua a das classes do botão');
  assert.match(section, /button\.vs-route\.is-off \{[^}]*color: rgb\(var\(--lg-lcd-text\) \/ 0\.4\);[^}]*text-shadow: none;/);
  assert.match(section, /button\.vs-route\.is-bad \{[^}]*\n\s+color: rgb\(var\(--lg-lcd-red\)\);/);
  assert.match(section, /button\.vs-route\.is-pending \{[^}]*\n\s+color: rgb\(var\(--lg-lcd-amber\)\);/);
  assert.match(section, /button\.vs-route\.is-tc \{\s*color: rgb\(var\(--lg-lcd-green\)\);/);
  assert.match(section, /\.vs-route-m \{[\s\S]{0,500}background: #ffbf5c;/, '+M aceso em âmbar');
  // +M no canto, por cima: dentro do texto "Saída 1 +M" não cabia e virava "Saída…" (dono, 04/12)
  assert.match(section, /\.vs-route-m \{\s*position: absolute;\s*top: -4px;\s*right: -4px;/, '+M fora do texto');
  assert.match(menu, /className=\{`vs-route \$\{ROUTE_LOOK_CLASS\[look\]\} relative /, 'display é a referência do +M');
  // passar o mouse acende a borda, depois dos estados (mesmo peso de seletor)
  const hover = section.indexOf('button.vs-route:hover {');
  assert.ok(hover > section.indexOf('button.vs-route.is-tc {'));
  assert.match(section.slice(hover), /^[^}]*border-color: rgb\(var\(--lg-accent\)\);/);
  // Oficina: a pílula segue sem borda (mesma altura); a borda sutil vira anel por dentro
  const of = section.slice(section.indexOf(":root[data-skin='oficina'] .console-strip .of-top > button.vs-route {"));
  assert.match(of, /^[^}]*box-shadow: inset 0 0 0 1px var\(--vs-route-ring, rgba\(255, 255, 255, 0\.16\)\)/);
  assert.doesNotMatch(of.slice(0, of.indexOf('}')), /border-width|height|padding-top|padding-bottom/, 'altura da pílula como era');
});

test('nome do canal em display âmbar aceso nos 4 visuais, mais brilhante no canal marcado', () => {
  assert.ok(sectionAt > css.indexOf('/* ================= Skin padrão: VS Stage'), 'depois das skins: vale nos 4 visuais');
  assert.ok(sectionAt > css.indexOf('.of-name.is-selected .of-name-text'), 'depois da caixa clara da Oficina');
  const names = '.console-lcdname, .of-name-text, .es-name, .gf-screen-name';
  const lit = section.indexOf(`:root .console-strip :is(${names}) {`);
  assert.ok(lit > 0, 'Analógica, Oficina, Estúdio e Grafite');
  assert.match(section.slice(lit), /^[^}]*color: var\(--vs-name-amber\);\s*text-shadow: var\(--vs-name-glow\);/);
  assert.match(section, /:root \.console-strip :is\(\.console-lcdname, \.of-name-text, \.es-name, \.gf-screen\) \{\s*background: var\(--vs-name-glass\);/);
  assert.match(section, /--vs-name-amber: #ffc66b;/, 'o mesmo âmbar do visor da Analógica');
  // marcado: mais brilho
  assert.match(section, new RegExp(`:root \\.console-strip\\.is-selected :is\\(${names.replace(/\./g, '\\.')}\\) \\{\\s*color: var\\(--vs-name-amber-hi\\);\\s*text-shadow: var\\(--vs-name-glow-hi\\);`));
  assert.match(section, /:root \.console-strip\.is-selected :is\(\.console-lcdname, \.of-name-text, \.es-name, \.gf-screen\) \{\s*background: var\(--vs-name-glass-hi\);/);
  // Master desligado continua apagado
  assert.match(section, /:root \.console-strip\.vs-master-off :is\(\.console-lcdname, \.of-name-text, \.es-name, \.gf-screen-name, \.gf-screen-value\) \{\s*text-shadow: none;/);
  // só no mixer e no nome das faixas da timeline (.console-row, pedido do dono em 04/12)
  const selectors = [...section.matchAll(/^\s*([^@/{}\s][^{}\n]*)\{/gm)].map((m) => m[1].trim());
  assert.ok(selectors.length > 10);
  for (const sel of selectors) {
    for (const part of sel.split(/,(?![^(]*\))/).map((x) => x.trim())) {
      assert.ok(/^(:root(\[data-skin='oficina'\])? )?\.console-(strip|row)\b|^\.vs-route-m$/.test(part), `regra fora do mixer: ${part}`);
    }
  }
  // as telas do músico seguem com o visor preto de letra clara no visual padrão
  assert.match(css, /:root:not\(\[data-skin\]\) \.console-lcdname \{\n\s+font-family: 'Montserrat'[\s\S]{0,120}color: #f4f4f6;/);
  // a timeline acende o nome da faixa no mesmo âmbar do mixer, mais forte na faixa marcada
  assert.match(section, /:root \.console-row \.console-lcdname \{\s*color: var\(--vs-name-amber\);\s*text-shadow: var\(--vs-name-glow\);\s*background: var\(--vs-name-glass\);/);
  assert.match(section, /:root \.console-row\.is-selected \.console-lcdname \{\s*color: var\(--vs-name-amber-hi\);/);
  assert.match(section, /\.console-strip,\s*\.console-row \{\s*--vs-name-amber: #ffc66b;/);
});

test('telas: o canal marcado no mixer acende o display; Estúdio com a cor da faixa num fio em cima', () => {
  const mixer = read('../src/components/MixerPanel.tsx');
  assert.equal((mixer.match(/\$\{isSelected \? 'is-selected' : ''\}/g) ?? []).length, 4, 'os 4 visuais');
  assert.match(mixer, /const isSelected = isPicked;/, 'seleção do mixer');
  const es = read('../src/components/EstudioPieces.tsx');
  assert.match(es, /<div className="es-name" style=\{\{ '--ch': color \} as React\.CSSProperties\} title=\{title\}>/);
  assert.doesNotMatch(es, /style=\{\{ background: color \}\}/, 'fundo em linha cobriria o display');
  assert.match(css, /\.es-name \{[\s\S]{0,400}background: var\(--ch\);/, 'fora do mixer segue na cor da faixa');
  assert.match(section, /\.es-name \{\s*box-shadow: inset 0 2px 0 var\(--ch, #636366\)/);
});
