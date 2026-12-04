// Referência de volume por instrumento numa saída separada no PA (tabela do dono, num lugar só).
// Entra na sugestão do Controle de volume só quando não dá para medir a mix da música (menos de 3
// músicas na conta e sem o total da música), e como dica quando a maioria fica longe dela.
// O instrumento sai do nome da trilha (sem acento, palavra inteira), depois da pasta de fábrica,
// depois da maioria das trilhas de dentro, e por último das regras de nome do roteamento
// (nameRouter). Sem dependências do navegador: testado direto no Node.
import { routeByFixedName } from './nameRouter.ts';
import { collectFolderIds, folderOf } from './trackLevelCore.ts';

export type RefKind =
  | 'click' | 'guia' | 'maestro' | 'bateria' | 'percussao' | 'baixo' | 'violoes' | 'guitarras'
  | 'teclados' | 'sanfona' | 'cordas' | 'metais' | 'voz' | 'backing' | 'outro';

/**
 * LUFS de referência de cada instrumento numa saída separada no PA (decisão do dono). O Maestro
 * não estava na tabela: fica com o valor da Guia (voz de comando).
 */
export const INSTRUMENT_REFERENCE: Record<RefKind, { lufs: number; label: string }> = {
  click: { lufs: -20, label: 'click' },
  guia: { lufs: -18, label: 'guia' },
  maestro: { lufs: -18, label: 'maestro' },
  bateria: { lufs: -18, label: 'bateria' },
  percussao: { lufs: -22, label: 'percussão' },
  baixo: { lufs: -18, label: 'baixo' },
  violoes: { lufs: -20, label: 'violões' },
  guitarras: { lufs: -20, label: 'guitarras' },
  teclados: { lufs: -20, label: 'teclados e piano' },
  sanfona: { lufs: -20, label: 'sanfona' },
  cordas: { lufs: -22, label: 'cordas e pads' },
  metais: { lufs: -20, label: 'metais' },
  voz: { lufs: -18, label: 'voz' },
  backing: { lufs: -20, label: 'backing vocal' },
  outro: { lufs: -20, label: 'outro instrumento' },
};

/** Nome sem acento, minúsculo, letra e número separados e só palavras: " violao 1 ". */
export function plainName(name: string): string {
  const s = (name || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/(\p{L})(\d)/gu, '$1 $2')
    .replace(/(\d)(\p{L})/gu, '$1 $2')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return ` ${s} `;
}

/** Frases que decidem antes das palavras soltas ("Bass Drum" é bateria, não baixo). */
const PHRASES: Array<[string, RefKind]> = [
  ['bass drum', 'bateria'], ['kick drum', 'bateria'],
  ['viola de arco', 'cordas'], ['contrabaixo de arco', 'cordas'], ['contrabaixo arco', 'cordas'], ['synth pad', 'cordas'],
  ['synth bass', 'baixo'], ['bass synth', 'baixo'],
  ['acoustic guitar', 'violoes'], ['electric guitar', 'guitarras'],
  ['voz guia', 'guia'], ['guia de voz', 'guia'], ['guide vocal', 'guia'], ['vocal guide', 'guia'],
  ['lead vocal', 'voz'], ['lead vox', 'voz'], ['voz principal', 'voz'], ['voz lead', 'voz'],
  ['backing vocal', 'backing'], ['back vocal', 'backing'], ['voz de apoio', 'backing'], ['vozes de apoio', 'backing'],
];

/** Palavras inteiras, nesta ordem (a primeira lista que bater decide). */
const WORDS: Array<[RefKind, string[]]> = [
  ['click', ['click', 'clicks', 'clique', 'clic', 'clik', 'klick', 'clk', 'metronomo', 'metronome', 'metro']],
  ['maestro', ['maestro', 'regente', 'condutor', 'cue', 'cues', 'contagem', 'gps']],
  ['guia', ['guia', 'guias', 'guide']],
  ['backing', ['bv', 'bvs', 'bkv', 'bk', 'bkvox', 'backing', 'backings', 'back', 'backs', 'backvocal', 'backvocals', 'coro', 'coros', 'coral', 'corais', 'vocais', 'vozes', 'vocal', 'vocals', 'vox', 'apoio']],
  ['voz', ['voz', 'cantor', 'cantora', 'vocalista']],
  ['metais', ['metais', 'metaleira', 'brass', 'sopro', 'sopros', 'naipe', 'horn', 'horns', 'trompete', 'trompetes', 'trumpet', 'trumpets', 'trombone', 'trombones', 'tuba', 'trompa', 'fliscorne', 'flugelhorn', 'sax', 'saxofone', 'saxophone']],
  ['sanfona', ['sanfona', 'sanfonas', 'sanf', 'sanfoneiro', 'acordeon', 'acordeom', 'acordeao', 'accordion', 'acc', 'sf', 'gaita', 'fole', 'musette']],
  ['violoes', ['violao', 'violoes', 'vl', 'vls', 'vlo', 'nylon', 'acustico', 'acustica', 'acoustic', 'viola', 'violas', 'caipira']],
  ['guitarras', ['guitarra', 'guitarras', 'guitar', 'guitars', 'gtr', 'gtrs', 'gt', 'guita', 'guit']],
  ['cordas', ['cordas', 'corda', 'strings', 'string', 'str', 'orquestra', 'orchestra', 'violino', 'violinos', 'violin', 'violins', 'violoncelo', 'cello', 'cellos', 'harpa', 'harp', 'pad', 'pads', 'choir', 'ensemble']],
  ['baixo', ['baixo', 'baixos', 'bass', 'bx', 'contrabaixo', 'contrabaixos']],
  ['bateria', ['bateria', 'batera', 'drum', 'drums', 'kit', 'kick', 'bumbo', 'snare', 'caixa', 'tom', 'toms', 'surdo', 'chimbal', 'hihat', 'hh', 'hat', 'hats', 'overhead', 'overheads', 'room', 'prato', 'pratos', 'crash', 'ride']],
  ['percussao', ['percussao', 'percussoes', 'perc', 'percs', 'pandeiro', 'pandeirola', 'conga', 'congas', 'shaker', 'cajon', 'zabumba', 'triangulo', 'tamborim', 'agogo', 'timbau', 'timbal', 'bongo', 'bongos', 'ganza', 'caxixi', 'cowbell', 'clap', 'claps', 'marimba']],
  ['teclados', ['teclado', 'teclados', 'keys', 'key', 'kb', 'kbd', 'piano', 'pno', 'rhodes', 'wurlitzer', 'wurli', 'orgao', 'organ', 'hammond', 'synth', 'synths', 'sintetizador', 'mellotron', 'moog']],
];

/** Pasta de destino do roteamento por nome para o instrumento da tabela. */
const ROUTE_KIND: Record<string, RefKind> = {
  'track-click': 'click',
  'track-guia': 'guia',
  'track-maestro': 'maestro',
  'track-bateria': 'bateria',
  'track-contrabaixo': 'baixo',
  'track-percussoes': 'percussao',
  'track-guitarras': 'guitarras',
  'track-violoes': 'violoes',
  'track-sanfonas': 'sanfona',
  'track-teclados': 'teclados',
};

/** Nome de trilha que o roteamento cria e que não é o instrumento da pasta dele. */
const ROUTE_NAME_KIND: Record<string, RefKind> = {
  strings: 'cordas', choir: 'cordas', pad: 'cordas',
  backvocal: 'backing',
  metais: 'metais', trompete: 'metais', trombone: 'metais', tuba: 'metais', trompa: 'metais', fliscorne: 'metais', saxofone: 'metais',
  violino: 'cordas', violoncelo: 'cordas', 'viola de arco': 'cordas', 'contrabaixo arco': 'cordas', harpa: 'cordas',
};

function fromRouter(name: string, depth = 0): RefKind | null {
  const r = routeByFixedName(name);
  if (!r || r.confidence < 0.5) return null;
  const child = plainName(r.instrumentName).trim();
  if (r.target === 'track-solos' && depth === 0) return fromRouter(r.instrumentName.replace(/\s+solo$/i, ''), 1);
  if (ROUTE_NAME_KIND[child]) return ROUTE_NAME_KIND[child];
  return ROUTE_KIND[r.target] ?? null;
}

/** O instrumento que o nome diz; null quando o nome não diz ("Outros", "Faixa 3"). */
export function refKindFromName(name: string): RefKind | null {
  const p = plainName(name);
  if (p.trim() === '') return null;
  for (const [phrase, kind] of PHRASES) if (p.includes(` ${phrase} `)) return kind;
  for (const [kind, words] of WORDS) for (const w of words) if (p.includes(` ${w} `)) return kind;
  return fromRouter(name);
}

/** As pastas de fábrica (Solos e Outros não dizem o instrumento). */
export const FACTORY_KIND: Record<string, RefKind> = {
  'track-click': 'click',
  'track-guia': 'guia',
  'track-maestro': 'maestro',
  'track-bateria': 'bateria',
  'track-percussoes': 'percussao',
  'track-contrabaixo': 'baixo',
  'track-guitarras': 'guitarras',
  'track-violoes': 'violoes',
  'track-sanfonas': 'sanfona',
  'track-teclados': 'teclados',
};

export interface UnitReference {
  kind: RefKind;
  lufs: number;
  label: string;
  /** De onde veio: o nome da trilha, a pasta, a maioria das trilhas de dentro ou o padrão. */
  from: 'nome' | 'pasta' | 'filhas' | 'padrao';
}

type RefTrack = { id: string; name: string; parentId?: string | null; children?: string[] };

/**
 * Referência da unidade (a pasta, ou uma filha no modo "só esta"): o nome dela; sendo pasta de
 * fábrica, o instrumento da pasta; sendo pasta, a maioria das trilhas de dentro que têm áudio;
 * sendo filha sem nome que diga, a da pasta; senão, "outro".
 */
export function unitReference(tracks: ReadonlyArray<RefTrack>, unitId: string, hasAudio: (trackId: string) => boolean = () => true, depth = 0): UnitReference {
  const make = (kind: RefKind, from: UnitReference['from']): UnitReference => ({ kind, ...INSTRUMENT_REFERENCE[kind], from });
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const unit = byId.get(unitId);
  const byName = unit ? refKindFromName(unit.name) : null;
  if (byName) return make(byName, 'nome');
  if (FACTORY_KIND[unitId]) return make(FACTORY_KIND[unitId], 'pasta');
  const inside = [...collectFolderIds(tracks, unitId)].filter((id) => id !== unitId && hasAudio(id));
  if (inside.length > 0) {
    const counts = new Map<RefKind, number>();
    for (const id of inside) {
      const k = refKindFromName(byId.get(id)?.name ?? '');
      if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const [k, n] of counts) if (n * 2 > inside.length) return make(k, 'filhas');
  }
  const folderId = folderOf(tracks, unitId);
  if (folderId !== unitId && depth < 4) {
    const f = unitReference(tracks, folderId, hasAudio, depth + 1);
    if (f.from !== 'padrao') return { ...f, from: 'pasta' };
  }
  return make('outro', 'padrao');
}

/** O nome da trilha não diz o instrumento da referência: o texto mostra o rótulo junto. */
export const showKindLabel = (name: string, kind: RefKind) => refKindFromName(name) !== kind;
