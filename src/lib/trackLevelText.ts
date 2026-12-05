// Textos do Controle de volume, sempre com o nome da trilha ("Violões mais altos: na música X",
// "Violões da música X"), nunca só "música mais alta". Concordância só para as pastas de fábrica
// com o nome original; nome trocado, multigrupo, trilha criada e filha usam a forma neutra
// ("Volume mais alto de Orquestra"). Números em pt-BR, com vírgula, sem "-0,0" e sem travessão.
// Sem dependências do navegador.
import type { LevelMode } from './trackLevel.ts';

export type Gender = 'm' | 'f';

/** Como a trilha é chamada nos textos. */
export interface TrackNoun {
  name: string;
  /** null: forma neutra (sem artigo). */
  gender: Gender | null;
  plural: boolean;
}

/** As pastas de fábrica com o nome original e a concordância de cada uma. */
const FACTORY: Record<string, { name: string; gender: Gender; plural: boolean }> = {
  'track-guia': { name: 'Guia', gender: 'f', plural: false },
  'track-bateria': { name: 'Bateria', gender: 'f', plural: false },
  'track-click': { name: 'Click', gender: 'm', plural: false },
  'track-maestro': { name: 'Maestro', gender: 'm', plural: false },
  'track-contrabaixo': { name: 'Contrabaixo', gender: 'm', plural: false },
  'track-percussoes': { name: 'Percussões', gender: 'f', plural: true },
  'track-guitarras': { name: 'Guitarras', gender: 'f', plural: true },
  'track-sanfonas': { name: 'Sanfonas', gender: 'f', plural: true },
  'track-violoes': { name: 'Violões', gender: 'm', plural: true },
  'track-teclados': { name: 'Teclados', gender: 'm', plural: true },
  'track-solos': { name: 'Solos', gender: 'm', plural: true },
  'track-outros': { name: 'Outros', gender: 'm', plural: true },
};

/** O substantivo da trilha. A filha ("só esta") e qualquer nome trocado ficam na forma neutra. */
export function trackNoun(trackId: string, name: string): TrackNoun {
  const f = FACTORY[trackId];
  const clean = (name || '').trim() || 'Trilha';
  if (f && f.name === clean) return { name: clean, gender: f.gender, plural: f.plural };
  return { name: clean, gender: null, plural: false };
}

const art = (t: TrackNoun) => (t.gender === null ? '' : `${t.gender === 'm' ? 'o' : 'a'}${t.plural ? 's' : ''}`);
const withArt = (t: TrackNoun) => (t.gender === null ? t.name : `${art(t)} ${t.name}`);
/** "os Violões", "a Guia", "Orquestra". */
export const theTrack = withArt;
/** "dos Violões", "da Guia", "de Orquestra". */
export const ofTrack = (t: TrackNoun) => (t.gender === null ? `de ${t.name}` : `d${art(t)} ${t.name}`);
/** "nos Violões", "na Guia", "em Orquestra". */
export const inTrack = (t: TrackNoun) => (t.gender === null ? `em ${t.name}` : `n${art(t)} ${t.name}`);
/** "para os Violões", "para Orquestra". */
export const forTrack = (t: TrackNoun) => `para ${withArt(t)}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Concordância do adjetivo: alto/alta/altos/altas. */
const agree = (t: TrackNoun, stem: string) => `${stem}${t.gender === 'f' ? 'a' : 'o'}${t.plural ? 's' : ''}`;
const verb = (t: TrackNoun, one: string, many: string) => (t.plural ? many : one);

// ---------------------------------------------------------------- números

/** Uma casa, vírgula, sem "-0,0". */
export function fmt1(v: number): string {
  if (!Number.isFinite(v)) return v > 0 ? '+∞' : '-∞';
  const r = Math.round(v * 10) / 10;
  const s = (Object.is(r, -0) || r === 0 ? 0 : r).toFixed(1);
  return s.replace('.', ',');
}

/** Com sinal: "+2,0", "-1,5", "0,0". */
export function fmtSigned(v: number): string {
  const s = fmt1(v);
  return s === '0,0' || s.startsWith('-') ? s : `+${s}`;
}

/** "-14,2 LUFS" ou "-3,1 dBTP". */
export function valueText(v: number, mode: LevelMode): string {
  return `${fmt1(v)} ${mode === 'lufs' ? 'LUFS' : 'dBTP'}`;
}

/** Diferença no modo: "LU" para LUFS, "dB" para pico. */
export const deltaUnit = (mode: LevelMode) => (mode === 'lufs' ? 'LU' : 'dB');

/** Tempo da música: "2:37". */
export function fmtTime(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Segundos de áudio: "2 s". */
export const fmtSec = (sec: number) => `${Math.max(0, Math.round(sec))} s`;

/** "faltam cerca de 2 min", "falta menos de 1 min". */
export function etaText(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return 'falta menos de 1 min';
  return `faltam cerca de ${Math.round(sec / 60)} min`;
}

const songs = (n: number) => `${n} ${n === 1 ? 'música' : 'músicas'}`;

// ---------------------------------------------------------------- frases da janela

export const titleText = (t: TrackNoun) => `Controle de volume · ${t.name}`;

/** "Violões mais altos: na música Asa Branca (-14,2 LUFS)". Neutro: "Volume mais alto de Orquestra: ...". */
export function loudestLine(t: TrackNoun, song: string, v: number, mode: LevelMode): string {
  const head = t.gender === null ? `Volume mais alto ${ofTrack(t)}` : `${t.name} mais ${agree(t, 'alt')}`;
  return `${head}: na música ${song} (${valueText(v, mode)})`;
}

export function quietestLine(t: TrackNoun, song: string, v: number, mode: LevelMode): string {
  const head = t.gender === null ? `Volume mais baixo ${ofTrack(t)}` : `${t.name} mais ${agree(t, 'baix')}`;
  return `${head}: na música ${song} (${valueText(v, mode)})`;
}

/** "Meio-termo sugerido para os Violões: -18,5 LUFS". */
export const middleLine = (t: TrackNoun, v: number, mode: LevelMode) => `Meio-termo sugerido ${forTrack(t)}: ${valueText(v, mode)}`;

/** Tecla do meio-termo (o nome não começa com "use": não é hook do React). */
export const asTargetKey = (v: number) => `USAR ${fmt1(v)} COMO ALVO`;

/** "Hoje os Violões variam 7,6 LU entre as músicas". */
export function spreadLine(t: TrackNoun, spread: number, mode: LevelMode): string {
  const subject = t.gender === null ? `o volume ${ofTrack(t)}` : theTrack(t);
  const v = t.gender === null ? 'varia' : verb(t, 'varia', 'variam');
  return `Hoje ${subject} ${v} ${fmt1(spread)} ${deltaUnit(mode)} entre as músicas`;
}

/** Por que o meio-termo ficou abaixo da mediana. */
export function loweredLine(t: TrackNoun, median: number, mode: LevelMode, reason: 'peak' | 'boost'): string {
  const why = reason === 'peak'
    ? `para ${theTrack(t)} não ${t.gender === null ? 'passar' : verb(t, 'passar', 'passarem')} de -1,0 dBTP nas músicas mais baixas`
    : 'porque o ganho dos clipes já está perto do máximo nas músicas mais baixas';
  return `Meio-termo abaixo da mediana (${valueText(median, mode)}) ${why}.`;
}

/** O que a janela sabe das músicas quando não há sugestão (menos de 2 músicas na conta). */
export interface CountState {
  /** Músicas em que a trilha tem clipe. */
  songs: number;
  /** Com medida que vale agora (inclui as sem som). */
  measured: number;
  /** Na conta: medidas, marcadas e com medida forte. */
  counted: number;
  /** Medidas, mas desmarcadas. */
  unchecked: number;
  /** Medidas, marcadas, mas com pouco áudio (menos de 3 s). */
  weak: number;
  /** Sem som (abaixo de -70 LUFS) ou no mudo. */
  silent: number;
  /** Que não puderam ser lidas. */
  failed: number;
}

/**
 * Por que não há sugestão, caso por caso: nenhuma música com a trilha, só uma, ainda medindo,
 * músicas desmarcadas, medidas fracas ou sem som.
 */
export function noSuggestionLine(t: TrackNoun, c: CountState): string {
  if (c.songs === 0) return `Nenhuma música tem ${t.name}.`;
  if (c.songs === 1) return `Só uma música tem ${t.name}: não há com o que comparar.`;
  const left = c.songs - c.measured - c.failed;
  if (left > 0) return `Medida ${ofTrack(t)} em ${c.measured} de ${songs(c.songs)}: a sugestão aparece com 2 músicas na conta.`;
  const why: string[] = [];
  if (c.unchecked > 0) why.push(`${c.unchecked} ${c.unchecked === 1 ? 'desmarcada' : 'desmarcadas'}`);
  if (c.weak > 0) why.push(`${c.weak} com menos de 3 s de áudio (medida fraca)`);
  if (c.silent > 0) why.push(`${c.silent} sem som ou no mudo`);
  if (c.failed > 0) why.push(`${c.failed} sem leitura`);
  const head = `${c.counted === 0 ? 'Nenhuma música entra' : 'Só 1 música entra'} na conta ${forTrack(t)}`;
  return why.length ? `${head}: ${why.join(', ')}.` : `${head}.`;
}

export const partialLine = (done: number, total: number) => `parcial: ${done} de ${total}`;

/** "Violões da música Asa Branca". */
export const rowLabel = (t: TrackNoun, song: string) => `${t.name} da música ${song}`;

/** Tecla âmbar: "APLICAR NOS VIOLÕES", "APLICAR EM ORQUESTRA". */
export const applyKey = (t: TrackNoun) => `Aplicar ${inTrack(t)}`.toUpperCase();

/** Rodapé: "ALVO DOS VIOLÕES". */
export const targetLegend = (t: TrackNoun) => `Alvo ${ofTrack(t)}`.toUpperCase();

/** "Analisando os Violões: 6 de 14 músicas · Asa Branca · faltam cerca de 2 min". */
export function progressLine(t: TrackNoun, done: number, total: number, song: string | null, etaSec: number | null): string {
  const parts = [`Analisando ${theTrack(t)}: ${done} de ${songs(total)}`];
  if (song) parts.push(song);
  const eta = etaSec !== null ? etaText(etaSec) : '';
  if (eta) parts.push(eta);
  return parts.join(' · ');
}

export const PAUSED_LINE = 'Pausado: a música está tocando. A análise continua sozinha quando parar.';
/**
 * Vai no fim do andamento (a análise e o Aplicar) quando outro trabalho do programa segura a vez há
 * um tempo: o tom, o IGUALAR, uma cópia, uma versão limitada (o "5 de 25" fica).
 */
export const WAIT_TURN_TAG = 'esperando a vez (outro trabalho do programa na frente)';
/** A mesma espera quando é a música que vem primeiro (abrindo ou começando a tocar, sem o Play aceso). */
export const WAIT_SHOW_TAG = 'esperando a vez (a música vem primeiro)';

/** O motivo da espera longa no fim do andamento ('' sem aviso; 'play' tem a linha própria na análise). */
export function waitTag(waiting: 'play' | 'busy' | 'show' | null): string {
  if (waiting === 'busy') return WAIT_TURN_TAG;
  if (waiting === 'show') return WAIT_SHOW_TAG;
  return '';
}

/** O andamento com o motivo da espera longa no fim, quando há. */
export function withWaitTag(line: string, waiting: 'play' | 'busy' | 'show' | null): string {
  const tag = waitTag(waiting);
  return tag ? `${line} · ${tag}` : line;
}

/** Teclas da coluna de marcar: todas entram no Aplicar e na sugestão, ou nenhuma. */
export const SELECT_ALL_KEY = 'Selecionar todas';
export const CLEAR_ALL_KEY = 'Desmarcar todas';
export const SELECT_ALL_TITLE = 'Marca todas as músicas: todas entram no Aplicar e na sugestão.';
export const CLEAR_ALL_TITLE = 'Desmarca todas as músicas: depois marque só as que vão mudar.';
/** Contador da coluna de marcar: "5 de 25 músicas marcadas". */
export const checkedCountTitle = (checked: number, total: number) =>
  `${checked} de ${total} ${total === 1 ? 'música marcada' : 'músicas marcadas'}`;
/** Nenhuma música marcada: o Aplicar não tem onde mexer. */
export const NONE_CHECKED_LINE = 'Nenhuma música marcada: marque as que vão mudar (ou Selecionar todas).';
/** Linha que ainda confere ou mede, com alvo: vai ao alvo mesmo assim, o Aplicar lê o original dela. */
export const BLIND_ROW_TAG = 'vai ao alvo ao aplicar';

/** "Aplicado nos Violões de 12 músicas. ⌘Z desfaz." */
export const appliedLine = (t: TrackNoun, n: number, undo: string) => `Aplicado ${inTrack(t)} de ${songs(n)}. ${undo} desfaz.`;

export const restoredLine = (t: TrackNoun, n: number, undo: string) => `${cap(theTrack(t))} ${t.gender === null || !t.plural ? 'voltou' : 'voltaram'} ao original em ${songs(n)}. ${undo} desfaz.`;

/** Filha ("só esta"): só o ajuste feito nela sai; o da pasta continua. */
export const restoredChildLine = (child: string, folder: string, n: number, undo: string) =>
  `Saiu o ajuste feito só em ${child} em ${songs(n)}; o ajuste da pasta ${folder} continua. ${undo} desfaz.`;

/** Dica da tecla Voltar ao original na pasta e na filha. */
export const restoreFolderHint = (t: TrackNoun) =>
  `Tira todo o ganho do Controle de volume ${ofTrack(t)} nas músicas marcadas, também o feito em cada trilha de dentro. O ganho de clipe que você tinha volta exato.`;
export const restoreChildHint = (child: string, folder: string) =>
  `Tira só o ganho que o Controle de volume pôs em ${child} nas músicas marcadas. O ajuste feito na pasta ${folder} continua.`;

/** "Desfeito: os Violões voltaram como estavam antes do último Aplicar." */
export const undoneLine = (t: TrackNoun) => `Desfeito: ${theTrack(t)} ${t.gender !== null && t.plural ? 'voltaram' : 'voltou'} como antes da última mudança desta janela.`;
export const UNDO_HINT = 'Desfaz só a última mudança feita nesta janela (Aplicar ou Voltar ao original).';
export const UNDO_GONE_HINT = 'Nada desta janela para desfazer (ou houve outra mudança depois dela).';

/** Alvo fora da faixa: "O alvo vai de -70,0 a -6,0 LUFS." */
export const targetRangeLine = (min: number, max: number, mode: LevelMode) => `O alvo vai de ${fmt1(min)} a ${fmt1(max)} ${mode === 'lufs' ? 'LUFS' : 'dBTP'}.`;

/** O IGUALAR muda o nível das músicas na hora: não desliga com a música tocando. */
export const LEVEL_MATCH_STOP_LINE = 'Pare a música para desligar o IGUALAR: o nível das músicas muda na hora.';

/** Marca na linha da música: o que segurou a subida. */
export const limitTag = (reason: 'peak' | 'boost') => (reason === 'peak' ? 'segurado pelo teto' : 'segurado pelo ganho máximo');

/** Explicação do teto na filha: o pico olhado é o da saída da pasta. */
export function outPeakTitle(child: string, folder: string, exact: boolean): string {
  const head = `Pico real na saída da pasta ${folder} (${child} com as outras trilhas dela): o teto de -1,0 dBTP vale para essa soma.`;
  return exact ? head : `${head} Valor de cima: o ganho mudou desde a medida.`;
}

/** "Os Violões já estão no alvo em todas as músicas marcadas." */
export const alreadyLine = (t: TrackNoun) => `${cap(theTrack(t))} já ${t.gender === null ? 'está' : verb(t, 'está', 'estão')} no alvo em todas as músicas marcadas.`;

export const CHOOSE_TARGET_LINE = 'Escolha o alvo (ou use a sugestão) para aplicar.';
export const missingLine = (n: number) => `${n === 1 ? 'Falta 1 música' : `Faltam ${n} músicas`} para analisar.`;
export const STOP_TO_APPLY_LINE = 'Pare a música para aplicar.';
export const LOCKED_LINE = 'A timeline está travada: destrave para aplicar.';

/** Linha da música em que a unidade não soa: "Violões mudos nesta música". */
export function mutedRowLine(t: TrackNoun): string {
  if (t.gender === null) return `${t.name} no mudo nesta música`;
  return `${t.name} ${agree(t, 'mud')} nesta música`;
}

/** A unidade só tem silêncio na música (nada passa do portão de -70 LUFS). */
export const silentRowLine = (t: TrackNoun) => `${t.name} sem som nesta música (abaixo de -70 LUFS)`;

/** Antes de aplicar: "Ao aplicar, os Violões mudam em 9 músicas; 2 ficam abaixo do alvo (...)". */
export function willChangeLine(t: TrackNoun, n: number, short: number): string {
  const head = `Ao aplicar, ${theTrack(t)} ${t.gender !== null && t.plural ? 'mudam' : 'muda'} em ${songs(n)}`;
  if (short <= 0) return `${head}.`;
  return `${head}; ${short} ${short === 1 ? 'fica' : 'ficam'} abaixo do alvo (teto de -1 dBTP ou ganho máximo do clipe).`;
}

/** Músicas que não puderam ser lidas: ficam de fora do Aplicar e da sugestão. */
export const failedCountLine = (n: number) => (n === 1 ? '1 música não foi lida e fica de fora.' : `${n} músicas não foram lidas e ficam de fora.`);

/** "Sem Violões em 3 músicas: A, B, C". */
export const absentLine = (t: TrackNoun, names: string[]) => `Sem ${t.name} em ${songs(names.length)}: ${names.join(', ')}`;

/** "não consegui ler VIOLAO 2.wav (arquivo não encontrado)". */
export function failureLine(kind: 'missing' | 'unreadable' | 'format' | 'memory', fileName: string): string {
  if (kind === 'memory') return 'faltou memória para ler esta música: feche outros programas e analise de novo';
  const why = kind === 'missing' ? 'arquivo não encontrado' : kind === 'format' ? 'formato não lido' : 'erro de leitura';
  return `não consegui ler ${fileName} (${why})`;
}

export const WAITING_ROW = 'esperando a análise';
export const MEASURING_ROW = 'analisando...';
export const STALE_ROW = 'mudou desde a última medida: medindo de novo';
export const IDENTIFYING_ROW = 'conferindo os arquivos';
/** "Analisar de novo": a medida antiga fica na tela até a nova chegar. */
export const REMEASURING_TAG = 'medindo de novo';

/** Etiqueta do ganho já aplicado: "CV +2,0" ou "CV misto". */
export const cvTag = (db: number | 'mixed') => (db === 'mixed' ? 'CV misto' : `CV ${fmtSigned(db)}`);

// ---------------------------------------------------------------- sugestão pela maioria e pela mix

/** Meio passo: "-18", "-18,5", "0". */
export function fmtHalf(v: number): string {
  if (!Number.isFinite(v)) return fmt1(v);
  const r = Math.round(v * 2) / 2;
  const x = Object.is(r, -0) || r === 0 ? 0 : r;
  return (Number.isInteger(x) ? String(x) : x.toFixed(1)).replace('.', ',');
}

/** "-18 LUFS", "-6,5 dBTP". */
export const halfText = (v: number, mode: LevelMode) => `${fmtHalf(v)} ${mode === 'lufs' ? 'LUFS' : 'dBTP'}`;

const many = (t: TrackNoun) => t.gender !== null && t.plural;
/** "estão" / "está". */
const isAre = (t: TrackNoun) => (many(t) ? 'estão' : 'está');
/** "ficam" / "fica". */
const stays = (t: TrackNoun) => (many(t) ? 'ficam' : 'fica');
/** "eles", "elas", "ele", "ela"; na forma neutra, o nome. */
const pronoun = (t: TrackNoun) => (t.gender === null ? t.name : `${t.gender === 'm' ? 'ele' : 'ela'}${t.plural ? 's' : ''}`);
const someSongs = (n: number, one: string, more: string) => (n <= 1 ? `Só 1 música ${one}` : `Só ${n} músicas ${more}`);

/** "A", "A e B", "A, B e C", "A, B, C e mais 2". */
export function namesList(names: ReadonlyArray<string>, max = 3): string {
  const list = names.filter((n) => !!n && !!n.trim());
  if (list.length === 0) return '';
  if (list.length > max) return `${list.slice(0, max).join(', ')} e mais ${list.length - max}`;
  if (list.length === 1) return list[0];
  return `${list.slice(0, -1).join(', ')} e ${list[list.length - 1]}`;
}

/**
 * Cabeça da sugestão pela maioria (3 músicas ou mais): "A maioria dos Violões (18 de 28 músicas)
 * está perto de -18 LUFS." Todas juntas, o maior grupo sem maioria e tudo espalhado têm frase própria.
 */
export function majorityLine(t: TrackNoun, count: number, counted: number, target: number, mode: LevelMode): string {
  const at = halfText(target, mode);
  if (count >= counted) return `${cap(theTrack(t))} ${isAre(t)} perto de ${at} em todas as ${songs(counted)}.`;
  if (count <= 1) {
    const head = t.gender === null ? `O volume ${ofTrack(t)} está espalhado` : `${cap(theTrack(t))} ${isAre(t)} ${agree(t, 'espalhad')}`;
    return `${head} entre as músicas: nenhuma fica a até 3 ${deltaUnit(mode)} de outra. O alvo que mexe menos é ${at}.`;
  }
  if (count * 2 > counted) return `A maioria ${ofTrack(t)} (${count} de ${songs(counted)}) está perto de ${at}.`;
  return `O maior grupo ${ofTrack(t)} (${count} de ${songs(counted)}) está perto de ${at}.`;
}

/**
 * Nenhuma música na conta (a sugestão aparece com a primeira): ainda medindo, ou por quê (desmarcadas,
 * medida fraca, sem som, sem leitura).
 */
export function noSongCountedLine(t: TrackNoun, c: CountState): string {
  if (c.songs === 0) return `Nenhuma música tem ${t.name}.`;
  if (c.songs - c.measured - c.failed > 0) return `Medida ${ofTrack(t)} em ${c.measured} de ${songs(c.songs)}: a sugestão aparece com a primeira música na conta.`;
  const why: string[] = [];
  if (c.unchecked > 0) why.push(`${c.unchecked} ${c.unchecked === 1 ? 'desmarcada' : 'desmarcadas'}`);
  if (c.weak > 0) why.push(`${c.weak} com menos de 3 s de áudio (medida fraca)`);
  if (c.silent > 0) why.push(`${c.silent} sem som ou no mudo`);
  if (c.failed > 0) why.push(`${c.failed} sem leitura`);
  const head = `Nenhuma música entra na conta ${forTrack(t)}`;
  return why.length ? `${head}: ${why.join(', ')}.` : `${head}.`;
}

/** Quanto a sugestão mexe nas músicas da conta. */
export interface MoveText {
  up: number;
  down: number;
  /** Maior ajuste dentro da janela da maioria (null fora da maioria). */
  fineMax: number | null;
  limited: number;
  heavy: number;
  capped: number;
}

/**
 * "Sugestão: -18. Sobem 6, descem 4, 2 com limitador." Sem as contagens (a sugestão pela mix ou pela
 * referência): "Sugestão: -23." Com ganho do Controle de volume já aplicado, as contagens dizem que
 * são em relação ao original.
 */
export function moveLine(target: number, c: MoveText | null, mode: LevelMode, fromOriginal = false): string {
  const head = `Sugestão: ${fmtHalf(target)}.`;
  if (!c) return head;
  const parts: string[] = [];
  if (c.up > 0) parts.push(c.up === 1 ? 'sobe 1' : `sobem ${c.up}`);
  if (c.down > 0) parts.push(c.down === 1 ? 'desce 1' : `descem ${c.down}`);
  if (c.up === 0 && c.down === 0) {
    parts.push(c.fineMax !== null && c.fineMax >= 0.05 ? `só ajuste fino (até ${fmt1(c.fineMax)} ${deltaUnit(mode)})` : 'nenhuma muda');
  }
  if (c.limited > 0) {
    const extra: string[] = [];
    if (c.heavy > 0) extra.push(`${c.heavy} acima de 6 dB`);
    if (c.capped > 0) extra.push(`${c.capped} ${c.capped === 1 ? 'fica' : 'ficam'} um pouco abaixo`);
    parts.push(`${c.limited} com limitador${extra.length ? ` (${extra.join(', ')})` : ''}`);
  }
  const body = parts.join(', ');
  return `${head} ${fromOriginal ? `Em relação ao original: ${body}` : cap(body)}.`;
}

/**
 * Sugestão pela mix (menos de 3 músicas): "Na mix desta música, os Violões estão 9 dB abaixo do
 * total. Com a música no nível de referência do projeto (-14 LUFS), eles ficam em -23."
 */
export function mixLine(t: TrackNoun, o: { offsetDb: number; projectLufs: number; target: number; songs: number; song?: string | null }): string {
  // o mesmo meio passo do alvo (empate para baixo): nível do projeto (inteiro) + diferença = alvo
  const d = -Math.round(-2 * o.offsetDb) / 2;
  const rel = d < 0 ? `${fmtHalf(-d)} dB abaixo do total` : d > 0 ? `${fmtHalf(d)} dB acima do total` : 'no mesmo nível do total';
  const one = o.songs <= 1;
  const where = one ? (o.song ? `Na mix da música ${o.song}` : 'Na mix desta música') : `Na mix das ${o.songs} músicas`;
  const avg = one ? '' : ', em média,';
  return `${where}, ${theTrack(t)} ${isAre(t)}${avg} ${rel}. Com ${one ? 'a música' : 'as músicas'} no nível de referência do projeto (${fmtHalf(o.projectLufs)} LUFS), ${pronoun(t)} ${stays(t)} em ${fmtHalf(o.target)}.`;
}

/** Enquanto o total da música é medido (como o IGUALAR mede). */
export const mixPendingLine = (t: TrackNoun, n: number) =>
  `Medindo a mix ${n <= 1 ? 'da música' : 'das músicas'} para sugerir o alvo ${ofTrack(t)}...`;

/** "Referência para os Violões numa saída separada no PA: -20 LUFS." */
export function referenceLine(t: TrackNoun, ref: { lufs: number; label: string }, showKind: boolean): string {
  return `Referência ${forTrack(t)}${showKind ? ` (${ref.label})` : ''} numa saída separada no PA: ${halfText(ref.lufs, 'lufs')}.`;
}

/** Por que a sugestão veio da referência do instrumento. */
export const referenceWhyLine = (t: TrackNoun, n: number) =>
  `${someSongs(n, 'entra', 'entram')} na conta ${forTrack(t)} e não deu para medir o total ${n <= 1 ? 'dela' : 'delas'}: a sugestão vem da referência do instrumento.`;

export const PEAK_NO_REFERENCE_LINE = 'No modo PICO não há referência por instrumento: digite o alvo em dBTP.';

/** Menos de 3 músicas no modo PICO. */
export const peakFewLine = (t: TrackNoun, n: number) =>
  `${someSongs(n, 'entra', 'entram')} na conta ${forTrack(t)} (a sugestão pela maioria precisa de 3). ${PEAK_NO_REFERENCE_LINE}`;

/**
 * Dica: a sugestão longe da referência do instrumento (mais de 6 LU). `label` null: sem instrumento
 * conhecido.
 */
export function referenceFarLine(t: TrackNoun, target: number, refLufs: number, label: string | null): string {
  const d = target - refLufs;
  const side = d < 0 ? 'abaixo' : 'acima';
  const tail = d < 0 ? 'Se o técnico de PA pedir mais sinal' : 'Se o sinal chegar quente na mesa';
  return `A sugestão ${forTrack(t)} (${halfText(target, 'lufs')}) fica ${fmt1(Math.abs(d))} LU ${side} da referência${label ? ` de ${label}` : ''} numa saída separada no PA (${halfText(refLufs, 'lufs')}). ${tail}, use ${fmtHalf(refLufs)}.`;
}

/**
 * Antes e depois, no topo: "Diferença entre a música mais alta e a mais baixa dos Violões: antes
 * 6,8 LU, agora 1,2 LU, vai ficar 0,0 LU." O que for null não entra.
 */
export function spreadSummaryLine(t: TrackNoun, before: number | null, now: number | null, after: number | null, mode: LevelMode): string {
  const u = deltaUnit(mode);
  const parts: string[] = [];
  if (before !== null) parts.push(`antes ${fmt1(before)} ${u}`);
  if (now !== null) parts.push(`agora ${fmt1(now)} ${u}`);
  if (after !== null) parts.push(`vai ficar ${fmt1(after)} ${u}`);
  if (parts.length === 0) return '';
  return `Diferença entre a música mais alta e a mais baixa ${ofTrack(t)}: ${parts.join(', ')}.`;
}

// ---------------------------------------------------------------- limitador na janela

/** Tecla da linha que o teto da redução segurou: leva só aquela música ao alvo. */
export const FORCE_KEY = 'IGUALAR MESMO ASSIM';
/** A mesma tecla com a escolha ligada: volta ao teto da redução. */
export const UNFORCE_KEY = 'VOLTAR AO TETO';
export const FORCE_TITLE = 'Leva só esta música ao alvo, com o limitador segurando os picos o quanto precisar. Acima de 6 dB de redução o ataque perde força.';
export const UNFORCE_TITLE = 'A redução volta ao teto de 3 dB: a música fica um pouco abaixo do alvo, sem amassar.';

const heavyTail = (db: number) => (db > 6 + 1e-9 ? ' (acima de 6 dB o ataque perde força)' : '');

/** Prévia: "Vai passar pelo limitador: até 3,1 dB nos picos". */
export const limitNote = (db: number) => `Vai passar pelo limitador: até ${fmt1(db)} dB nos picos${heavyTail(db)}`;
/** Depois de aplicar: "Limitada em 2,4 dB nos picos". */
export const limitedNowNote = (db: number) => `Limitada em ${fmt1(db)} dB nos picos${heavyTail(db)}`;
/** "IGUALAR MESMO ASSIM" ligado. */
export const forcedNote = (db: number, future: boolean) =>
  `${future ? 'Vai igualar mesmo assim' : 'Igualada mesmo assim'}: ${fmt1(db)} dB de redução nos picos${heavyTail(db)}`;

/** Descer nunca passa pelo limitador: o pico do original continua acima do teto. */
export const overAfterNote = (db: number) =>
  `O pico fica em ${fmtSigned(db)} dBTP depois do ajuste: o original já passa de -1 dBTP e descer não passa pelo limitador`;

/** O teto da redução segurou: "Trecho bem mais alto em 2:35 (solo?): vai ficar 1,5 dB abaixo do alvo para não amassar". */
export const cappedNote = (peakAt: number, shortDb: number, future: boolean) =>
  `Trecho bem mais alto em ${fmtTime(peakAt)} (solo?): ${future ? 'vai ficar' : 'ficou'} ${fmt1(shortDb)} dB abaixo do alvo para não amassar`;

/** Aviso geral das músicas que o teto da redução segura. */
export function cappedLine(t: TrackNoun, target: number, mode: LevelMode, names: ReadonlyArray<string>, capDb: number): string {
  return `Com o alvo de ${valueText(target, mode)}, ${theTrack(t)} ${stays(t)} um pouco abaixo dele em ${songs(names.length)} para não amassar (o limitador para em ${fmt1(capDb)} dB): ${namesList(names)}. Na linha da música, ${FORCE_KEY} leva ao alvo.`;
}

/** Aviso geral: redução acima de 6 dB. */
export function heavyLimitLine(t: TrackNoun, names: ReadonlyArray<string>, future: boolean): string {
  const v = future ? (many(t) ? 'vão passar' : 'vai passar') : (many(t) ? 'passaram' : 'passou');
  return `${cap(theTrack(t))} ${v} de 6 dB de limitador em ${songs(names.length)} (o ataque perde força): ${namesList(names)}.`;
}

/** Click com limitador: as batidas perdem ataque. */
export const clickLimitLine = (t: TrackNoun, target: number, mode: LevelMode) =>
  `${cap(theTrack(t))} ${many(t) ? 'passam' : 'passa'} pelo limitador com o alvo de ${valueText(target, mode)}: as batidas perdem ataque. Para o click, igualar pelo pico mantém cada batida inteira.`;

/** Rodapé antes de aplicar. */
export function willApplyLine(t: TrackNoun, o: {
  moving: number; target: number; mode: LevelMode; limited: number; maxLimitDb: number; capped: number; heavy: number;
}): string {
  let s = `Ao aplicar, ${theTrack(t)} ${many(t) ? 'mudam' : 'muda'} em ${songs(o.moving)} e ${stays(t)} em ${valueText(o.target, o.mode)}`;
  if (o.capped === 0) s += ' em todas as músicas marcadas';
  if (o.limited > 0) s += `; ${o.limited} ${o.limited === 1 ? 'passa' : 'passam'} pelo limitador (até ${fmt1(o.maxLimitDb)} dB)`;
  if (o.capped > 0) s += `; ${o.capped} ${o.capped === 1 ? 'fica' : 'ficam'} um pouco abaixo para não amassar`;
  if (o.heavy > 0) s += `; ${o.heavy} acima de 6 dB (o ataque perde força)`;
  return `${s}.`;
}

/** Depois de aplicar: "Aplicado nos Violões de 12 músicas; 3 com limitador. ⌘Z desfaz." */
export function appliedLimitLine(t: TrackNoun, n: number, limited: number, capped: number, undo: string): string {
  let s = `Aplicado ${inTrack(t)} de ${songs(n)}`;
  if (limited > 0) s += `; ${limited} com limitador`;
  if (capped > 0) s += `; ${capped} ${capped === 1 ? 'ficou' : 'ficaram'} um pouco abaixo do alvo para não amassar`;
  return `${s}. ${undo} desfaz.`;
}

/** O Aplicar terminou sem mudar nada (todas já estavam no alvo). */
export const nothingAppliedLine = (t: TrackNoun) => `${cap(theTrack(t))} já ${isAre(t)} no alvo: nada mudou.`;

/** Músicas que o Aplicar não conseguiu ajustar (ficam como estavam). */
export const notAdjustedLine = (n: number, first: string) =>
  `${n === 1 ? '1 música não foi ajustada e ficou como estava' : `${n} músicas não foram ajustadas e ficaram como estavam`}: ${first}`;

export type ApplyPhase = 'waiting' | 'reading' | 'checking' | 'writing';
const PHASE_TEXT: Record<ApplyPhase, string> = {
  waiting: 'esperando a vez',
  reading: 'lendo o original',
  checking: 'conferindo o pico',
  writing: 'gravando a versão limitada',
};

/** "Aplicando nos Violões: 2 de 5 músicas · Asa Branca · gravando a versão limitada · faltam cerca de 2 min". */
export function applyingLine(t: TrackNoun, o: {
  done: number; total: number; song: string | null; phase: ApplyPhase | null; waiting: 'play' | 'busy' | 'show' | null; etaSec: number | null;
}): string {
  const parts = [`Aplicando ${inTrack(t)}: ${Math.min(o.total, o.done + 1)} de ${songs(o.total)}`];
  if (o.song) parts.push(o.song);
  // espera longa: o mesmo texto da análise, na mesma janela
  const tag = waitTag(o.waiting);
  if (tag) parts.push(tag);
  else if (o.phase) parts.push(PHASE_TEXT[o.phase]);
  const eta = o.etaSec !== null ? etaText(o.etaSec) : '';
  if (eta) parts.push(eta);
  return parts.join(' · ');
}

export const APPLYING_LINE = 'Aplicando: espere terminar ou cancele.';

export const NOW_TITLE = 'Como toca agora: com o ganho e o limitador do Controle de volume.';
export const WILL_TITLE = 'Onde a música vai ficar depois de aplicar o alvo.';
export const GAIN_TITLE = 'Ganho do Controle de volume sobre o original. O Aplicar parte sempre do original, nunca do que já foi ajustado.';
export const LIMIT_NOW_TITLE = 'Redução do limitador nos picos desta música (dB). Acima de 6 dB o ataque perde força.';
export const WILL_LIMIT_TITLE = 'Estimativa da redução do limitador nos picos (o valor exato sai ao aplicar). Acima de 6 dB o ataque perde força.';
export const NO_ORIGINAL_TITLE = 'Sem a medida do original desta música (o corte, o fade ou a posição mudou depois do limitador). O Aplicar lê o original de novo.';

/** Dica da coluna Original. */
export function originalTitle(t: TrackNoun, child: { name: string; folder: string } | null, peakDb: number | null): string {
  const peak = peakDb !== null && Number.isFinite(peakDb) ? ` Pico real: ${fmt1(peakDb)} dBTP.` : '';
  if (child) return `Como ${child.name} era nesta música sem o ajuste feito só nesta trilha; o ajuste da pasta ${child.folder} continua.${peak}`;
  return `Como ${theTrack(t)} ${many(t) ? 'eram' : 'era'} nesta música sem o Controle de volume (o que veio no VS).${peak}`;
}
