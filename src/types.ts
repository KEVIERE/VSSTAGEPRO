import type { LyricPage, LyricStyle } from '@/lib/prompterTypes';
import type { VolumeLimitMark } from '@/lib/volumeLimitMarks';

export type TrackType = 'audio' | 'midi' | 'subgroup' | 'master';

export interface Track {
  id: string;
  name: string;
  type: TrackType;
  color: string;
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  antiClip: boolean;
  isSubgroup: boolean;
  parentId: string | null;
  children: string[];
  height: number;
  visible: boolean;
  /** -1 = sem saída (faixa "Desligado"), 0 = Master L/R, N = saída física N da interface */
  outputChannel: number;
  /** Com saída física N: true usa o par estéreo N/N+1 (L em N, R em N+1); ausente = mono */
  outputStereo?: boolean;
  /**
   * MASTER por canal: com saída própria (outputChannel > 0), o canal sai na saída dele e também no
   * Master. Ausente = desligado (projetos antigos soam igual). Não vale no timecode, no LR mágico
   * nem com a placa fora do ar (aí o canal já está no Master).
   */
  alsoMaster?: boolean;
  faderLocked?: boolean;
  /** Criada pela pessoa (botão direito > Nova trilha): a reorganização automática não mexe nela. */
  custom?: boolean;
  /**
   * Posição da faixa de topo (pasta ou canal) na ordem que a pessoa arrumou arrastando na timeline.
   * Ausente = ordem padrão (projeto novo, projeto antigo, multigrupo criado depois).
   */
  topOrder?: number;
  meterLevel: number;
  clipIndicator: boolean;
  /** Pico (linear) que causou o último clip, mantido até o usuário resolver */
  clipPeak: number;
}

export type PlayFlow = 'continuo' | 'bloco' | 'uma-uma';

export interface Marker {
  id: string;
  name: string;
  position: number;
  type: 'start' | 'end' | 'custom';
}

export interface SongRegion {
  id: string;
  name: string;
  /** Segundos no tempo original da música (independente do ajuste de BPM) */
  start: number;
  end: number;
  color: string;
  loop: boolean;
  /** Quantas vezes a região toca com o loop ligado; ausente = até desligar */
  repeat?: number;
}

/** Uma música dentro de um medley; a primeira sempre começa em 0 */
export interface MedleyPart {
  id: string;
  name: string;
  start: number;
  /** false = pulada quando a reprodução chega nela sozinha */
  enabled?: boolean;
  /** Sem valor, herda o ajuste da música */
  bpmAdjust?: number;
  tuner?: number;
}

/**
 * Narração do Maestro por IA: uma marcação de texto na faixa Maestro. O usuário escreve o que
 * quer que seja falado, escolhe a voz, e o app gera o áudio. A marcação vai de `start` a `end`
 * e o texto é falado nesse espaço; o tamanho define a velocidade.
 */
export interface MaestroNarration {
  id: string;
  text: string;
  /** Voz escolhida: 'feminina' | 'masculina' ou o nome exato de uma voz do sistema. */
  voice: string;
  /** Segundos, no tempo da música */
  start: number;
  /** Segundos, no tempo da música — o fim da marcação */
  end: number;
  status: 'pending' | 'generating' | 'ready' | 'error';
  error?: string;
  /** Clipe de áudio gerado na faixa "Maestro IA" (quando pronto) */
  clipId?: string;
  /** Assinatura do que foi gerado (texto + voz + tamanho); mudou, gera de novo */
  sig?: string;
  /** Duração (s) do áudio gerado, para conferir se coube na marcação */
  audioDuration?: number;
  /** Voz do sistema que falou de verdade (ex.: "Luciana"), para mostrar na tela. */
  voiceName?: string;
  /** Palavras por minuto que o motor usou para caber na marcação. */
  rate?: number;
  /** Aviso da última geração (ex.: a voz pedida não está instalada e outra foi usada). */
  note?: string;
  /** Masterização escolhida para o áudio desta fala: aplicada de novo sempre que a voz é regerada. */
  master?: 'manter' | 'equilibrado' | 'show' | 'streaming';
  /**
   * Velocidade fixa da voz (1 = natural), usada na contagem: a fala não estica para preencher a
   * marcação, só acelera se não couber. Sem valor, o tamanho da marcação define a velocidade.
   */
  pace?: number;
  /** Contagem (1, 2, 3, 4...) a que esta marcação pertence: um número por tempo da grade. */
  countGroup?: string;
  /** Tom da voz: mais grave ou mais agudo que o natural (sem valor = padrão). */
  pitch?: VoicePitch;
  /**
   * Contagem: segundos do começo do áudio gerado até o ataque do número. O clipe recua esse tanto
   * para o ataque cair na batida (veja clipPlacement em src/lib/narrations.ts).
   */
  lead?: number;
}

/** Tom da voz do Maestro por IA (o padrão é o natural da voz). */
export type VoicePitch = 'grave' | 'agudo';

/** Formato antigo (pontos), lido apenas para converter projetos salvos antes das regiões */
export interface LegacySongMarker {
  id: string;
  name: string;
  position: number;
  color: string;
}

export interface AudioClip {
  id: string;
  trackId: string;
  name: string;
  fileName: string;
  filePath: string;
  songId: string;
  startTime: number;
  duration: number;
  sampleRate: number;
  channels: number;
  bpm: number | null;
  markers: Marker[];
  routingMethod: 'name' | 'ai' | 'manual';
  routingConfidence: number;
  /** Certeza do roteamento na importação: baixa quando nem o nome nem a IA decidiram bem (vai para "Conferir faixas"). */
  routingCertainty?: 'high' | 'low';
  /** 1º e 2º palpites da IA na importação, com a confiança de cada um. */
  routingGuesses?: Array<{ target: RoutingTarget; childName: string; confidence: number }>;
  /** Onde começa o trecho de 8 s mais forte do arquivo (segundos): o botão de ouvir da conferência toca ali. */
  previewAt?: number;
  /** A pessoa decidiu a faixa (Confirmar da conferência ou nome aprendido): a reorganização das faixas não tira o áudio de lá. */
  routingLocked?: boolean;
  waveformPeaks: number[];
  /** Segundos cortados do início do áudio (o arquivo continua inteiro) */
  trimStart?: number;
  /** Segundos cortados do fim do áudio (o arquivo continua inteiro) */
  trimEnd?: number;
  /** Identificador de agrupamento para clipes agrupados (Cmd+G / Cmd+U) */
  groupId?: string;
  // Ajustes do modo DAW: editáveis só com o DAW ligado, mas sempre valem na reprodução
  // e na exportação — desligar o DAW só esconde os controles, não desfaz o ajuste.
  /** Multiplicador de ganho do clipe (1 = original). Ex.: 0.5 = -6dB. */
  gain?: number;
  /**
   * Controle de volume da trilha: o ganho que a pessoa tinha antes do primeiro ajuste (voltar ao
   * original grava este número de volta). Só vale junto com `volumeUnits`.
   */
  volumeBase?: number;
  /**
   * Controle de volume da trilha: o fator de cada unidade que mexeu no clipe (a pasta, ou uma filha
   * no modo "só esta"). gain = volumeBase × fatores. O motor e a exportação só leem `gain`.
   */
  volumeUnits?: Record<string, number>;
  /**
   * Controle de volume com limitador: o áudio que toca é uma versão (o original × a redução de cada
   * unidade que precisou limitar só os picos). O original fica guardado e volta no Desfazer e no
   * "voltar ao original". Sem a marca, o clipe toca o próprio arquivo.
   */
  volumeLimit?: VolumeLimitMark;
  mute?: boolean;
  solo?: boolean;
  /** Segundos de fade de entrada/saída, a partir do início/fim do áudio tocável. */
  fadeIn?: number;
  fadeOut?: number;
  fadeCurveIn?: FadeCurve;
  fadeCurveOut?: FadeCurve;
}

export type FadeCurve = 'linear' | 'exponential' | 'logarithmic' | 's-curve';

export function evaluateFadeCurve(curve: FadeCurve = 'linear', fraction: number, isFadeIn: boolean): number {
  const x = Math.max(0, Math.min(1, fraction));
  let val = x;
  if (curve === 'exponential') {
    val = isFadeIn ? Math.pow(x, 2) : 1 - Math.pow(1 - x, 2);
  } else if (curve === 'logarithmic') {
    val = isFadeIn ? Math.sqrt(x) : 1 - Math.sqrt(1 - x);
  } else if (curve === 's-curve') {
    val = 0.5 * (1 - Math.cos(Math.PI * x));
  }
  return isFadeIn ? val : 1 - val;
}

export interface SongTempoSegment {
  startTime: number;
  endTime: number;
  bpm: number;
  downbeat?: number;
  /** Tempos antes do primeiro 1 do trecho (anacruse). Sem valor: o trecho começa no 1. */
  barOffset?: number;
  /** Compasso deste trecho, quando difere do da música (ex.: uma valsa dentro do medley). */
  beatsPerBar?: number;
  /** Compasso do ritardando final, medido no áudio: não é troca de música. */
  rit?: boolean;
}

export interface Song {
  id: string;
  name: string;
  clips: string[];
  bpm: number;
  bpmDetected?: boolean;
  /** 'click' quando o BPM foi medido batida a batida na faixa de click */
  bpmSource?: 'click' | 'audio' | 'manual';
  /** A medição automática não encontrou o BPM */
  bpmMissing?: boolean;
  /** Segundos (tempo original) do primeiro tempo forte; base da grade de compassos */
  downbeat?: number;
  beatsPerBar?: 3 | 4 | 6;
  bpmAdjust: number;
  tuner: number;
  duration: number;
  timelineStart: number;
  blockId: string | null;
  /** Ausente em projetos salvos antes das regiões existirem */
  regions?: SongRegion[];
  markers?: LegacySongMarker[];
  medley?: MedleyPart[];
  /** Segmentos de andamento dinâmico (múltiplos BPMs / aceleração) */
  tempoSegments?: SongTempoSegment[];
  /** De onde veio o mapa de andamento. Projeto antigo não tem este registro. 'midi': o arquivo MIDI do VS, escolhido na importação. */
  tempoMapSource?: 'click' | 'audio' | 'manual' | 'reaper' | 'midi';
  /** Assinatura do mapa quando foi medido: se ele mudou depois, foi editado à mão. */
  tempoMapSig?: string;
  /** Mapa que a pessoa recusou trocar (desfez a correção): nenhum computador troca de novo. */
  tempoMapKept?: string;
  /** Versão e identidade da última conferência do tempo 1 do compasso. Não entra no Desfazer. */
  tempoBarCheck?: string;
  /** Tom corrigido à mão (cifra curta, ex.: "G", "Em"); sem valor vale o detectado pela IA. */
  musicKey?: string;
  /** Marcações de texto do Maestro por IA (réguas de fala na faixa Maestro). */
  narrations?: MaestroNarration[];
}

export interface Block {
  id: string;
  name: string;
  color: string;
  order: number;
}

export type SequenceStatus = 'idle' | 'playing' | 'paused' | 'stopped';

export interface PlaylistEntry {
  id: string;
  songId: string;
  name: string;
  order: number;
  bpm?: number;
  blockId: string | null;
  duration: number;
}

export interface ShowSet {
  id: string;
  name: string;
  playlist: PlaylistEntry[];
}

export type ImportStatus = 'idle' | 'decoding' | 'detecting-bpm' | 'classifying' | 'routing' | 'done' | 'error';

export interface ImportProgress {
  clipId: string;
  status: ImportStatus;
  message: string;
  current?: number;
  total?: number;
}

/** As pastas que o programa traz de fábrica. */
export type FixedRoutingTarget =
  | 'track-guia'
  | 'track-click'
  | 'track-maestro'
  | 'track-bateria'
  | 'track-percussoes'
  | 'track-contrabaixo'
  | 'track-guitarras'
  | 'track-violoes'
  | 'track-sanfonas'
  | 'track-teclados'
  | 'track-solos'
  | 'track-outros';

/** Multigrupo criado pela pessoa (Orquestra, Metais, Backs...): uma pasta como as de fábrica. */
export type UserGroupId = `track-grupo-${string}`;

export type RoutingTarget = FixedRoutingTarget | UserGroupId;

/**
 * Multigrupo criado pela pessoa. Fica só no projeto em que foi criado (salvo dentro do .vss);
 * nada vai para o computador fora dele. Arquivo com uma das palavras no nome vai para ele.
 */
export interface UserGroup {
  id: UserGroupId;
  name: string;
  color: string;
  /** Palavras do nome do arquivo que mandam o áudio para este grupo (sem acento, minúsculas). */
  words: string[];
}

export interface TransportState {
  isPlaying: boolean;
  isPaused: boolean;
  isStopped: boolean;
  currentTime: number;
  bpm: number;
  playFlow: PlayFlow;
  currentSongId: string | null;
  /** Música dona do `currentTime` com o transporte parado (o cursor pode estar em outra que não a última tocada). */
  cursorSongId?: string | null;
  nextSongId: string | null;
  songProgress: number;
  nextSongCountdown: number;
}

export type ExportFormat = 'vs_stage' | 'reaper' | 'logicpro';
export type ExportMode = 'lr' | 'multipista';
export type ExportScope = 'musica' | 'projeto';

export interface ExportConfig {
  scope: ExportScope;
  mode: ExportMode;
  songId?: string;
}

export type PanelVisibility = {
  mixer: boolean;
  playlist: boolean;
  timeline: boolean;
};

/** Caderno de um músico numa música (cifra, partitura, desenho). `deleted` = apagado pelo músico. */
export interface MusicianSheetRecord {
  id: string;
  song_id: string;
  title?: string;
  content?: string;
  shared_from?: string | null;
  updated_at: string;
  /** Cópia recebida de um colega: hora da chegada. Igual a `updated_at` enquanto o músico não mexer nela. */
  received_at?: string;
  deleted?: boolean;
}

/**
 * Conta de um músico no show: usuário e senha próprios, criada por ele e aprovada pelo diretor.
 * A senha só existe embaralhada (bcrypt $2a$, o mesmo formato do Supabase).
 */
export interface MusicianAccount {
  id: string;
  username: string;
  name: string;
  instrument: string;
  avatar: string | null;
  /** null = o diretor zerou: o músico cria outra no próximo acesso (com o PIN dos músicos) */
  passwordHash: string | null;
  status: 'pending' | 'approved' | 'blocked';
  /** aparelhos lembrados (só o hash do código) */
  remember: string[];
  createdAt: string;
  updatedAt: string;
  sheets: Record<string, MusicianSheetRecord>;
  /** "Desconectar" do diretor: quem entrou antes disso cai e precisa entrar de novo (continua na lista) */
  disconnectedAt?: string | null;
  /** aparelhos desconectados pelo diretor (só o hash), para o celular dizer por que saiu */
  dropped?: string[];
}

/** As contas dos músicos guardadas no projeto do show. */
export interface MusicianBook {
  id: string;
  accounts: MusicianAccount[];
  /** contas apagadas pelo diretor (não voltam ao juntar com a cópia de segurança) */
  removed: string[];
}

export interface ProjectState {
  projectName: string;
  tracks: Track[];
  /** Multigrupos criados pela pessoa (projeto antigo não tem: fica vazio). */
  userGroups?: UserGroup[];
  clips: AudioClip[];
  songs: Song[];
  blocks: Block[];
  playlist: PlaylistEntry[];
  playlistOrder: string[];
  shows: ShowSet[];
  activeShowId: string | null;
  defaultPlaylist: PlaylistEntry[] | null;
  timelineOrder: string[];
  transport: TransportState;
  selectedTrackId: string | null;
  /** Faixas selecionadas (⌘ soma, Shift seleciona um trecho); a `selectedTrackId` é a âncora. */
  selectedTrackIds: string[];
  selectedSongId: string | null;
  selectedClipIds: string[];
  selectedBlockId: string | null;
  mixerVisible: boolean;
  playlistVisible: boolean;
  playlistMaximized: boolean;
  timelineVisible: boolean;
  mixerHeight: number;
  zoomH: number;
  zoomV: number;
  /** Largura (px) da coluna de nomes das faixas, na timeline. */
  trackHeaderWidth: number;
  importProgress: ImportProgress | null;
  lrMasterActive: boolean;
  magicRoutingActive: boolean;
  /** Mostra as ferramentas de edição por clipe (ganho, mute, solo, fade). Os ajustes
   * já feitos continuam valendo na reprodução mesmo com isso desligado — só a edição
   * fica escondida. */
  dawMode: boolean;
  audioInterface: string;
  /** Indica se a interface desejada está conectada agora; não é salvo no .vss. */
  audioInterfaceConnected: boolean;
  showBpmTower: boolean;
  showTunerTower: boolean;
  exportProgress: { active: boolean; message: string } | null;
  masterVolume: number;
  masterMeterLevel: number;
  masterClipPeak: number;
  playbackError: string | null;
  preparingParams: { done: number; total: number } | null;
  lyricMaps: Record<string, LyricPage[]>;
  /** Tamanho, cor, fonte, alinhamento e "sai antes" da letra, vindos da Área do Produtor. */
  lyricStyle?: LyricStyle | null;
  /** Contas e cadernos dos músicos (Rede Local e Show Online). Fica no projeto. */
  musicianBook: MusicianBook | null;
  /** Anti-clip do master: limitador de pico em -0,1 dBFS na saída do master (igual ao dos canais). */
  masterAntiClip?: boolean;
  /** Saída física do Master (primeira do par, ou a saída mono). Projeto antigo: 1. */
  masterOutputChannel: number;
  /** Master em par estéreo N/N+1 (false = mono, L e R somados). */
  masterOutputStereo: boolean;
  /** Master desligado: só os canais com saída própria tocam. Guarda a saída para quando religar. */
  masterOutputOff?: boolean;
  /** Volume igual entre os VS: a banda de cada música recebe o ganho para o mesmo LUFS, sem clipar. */
  levelMatch?: boolean;
  /** Pico usado pelas versões antigas do IGUALAR (mantido para o projeto abrir nelas). */
  levelMatchDb?: number;
  /** Alvo em LUFS do "volume igual" (a banda das músicas sobe ou desce até ele). */
  levelMatchLufs?: number;
  /** Medida da banda de cada música (LUFS integrado e true peak, faders em 0 dB). */
  songLoudness?: Record<string, SongLoudness>;
  /**
   * Controle de volume: medida de cada unidade (pasta, ou filha no modo "só esta") em cada música.
   * Não entra no Desfazer, mas conta no aviso de "não salvo" (medir de novo leva tempo). A medida
   * de cada arquivo inteiro fica fora do projeto (trackLevelFileCache, neste computador).
   */
  trackLoudness?: Record<string, Record<string, TrackLevelEntry>>;
  /** Controle de volume: o último alvo aplicado em cada unidade. */
  trackLevelTargets?: Record<string, TrackLevelTarget>;
  /**
   * Controle de volume com limitador: a medida do original (antes da redução) de cada unidade em
   * cada música limitada. É o "antes" da janela e o ponto de partida de outro alvo (nunca limitar
   * duas vezes). Fora do Desfazer, como as medidas; conta no "não salvo".
   */
  trackLevelOriginals?: Record<string, Record<string, TrackLevelEntry>>;
  /** Tom detectado pela IA em cada música (cifra curta) e o que foi analisado. */
  songKeys?: Record<string, { key: string; sig: string }>;
}

/**
 * Medida de uma unidade numa música (Controle de volume): a saída do canal da pasta, com o ganho
 * dos clipes, o fader e o mudo das filhas e os pans, medida em estéreo e em mono 0,5·(L+R).
 */
export interface TrackLevelEntry {
  v: 3;
  /**
   * Assinatura do que foi medido (conteúdo dos arquivos, cortes, fades, pans, taxa, LR): mudou,
   * mede de novo.
   */
  sig: string;
  /** Ganho de cada clipe da unidade na medida (clipe × fader e mudo da filha). */
  gains: Record<string, number>;
  /**
   * Modo "só esta" (uma filha): o ganho de cada clipe das outras trilhas da pasta na medida, e o
   * pico real da saída da pasta (a filha mais o resto) e do resto sozinho. O teto de -1 dBTP vale
   * para a saída da pasta. Na pasta inteira não há resto: a saída é a própria medida.
   */
  restGains?: Record<string, number>;
  outPeak?: number;
  outPeakM?: number;
  restPeak?: number;
  restPeakM?: number;
  /** LUFS integrado (BS.1770-4) na saída estéreo e na mono; null: nada passou dos portões. */
  lufsS: number | null;
  lufsM: number | null;
  /** Pico real (linear) de L e R e da soma mono. */
  peak: number;
  peakM: number;
  /** Segundos da música onde fica o maior pico (estéreo e mono). */
  peakAt: number;
  peakAtM: number;
  /** Segundos que passaram pelos portões (o trecho em que a trilha toca). */
  activeSec: number;
  /** Menos de 400 ms de áudio: um bloco só. */
  short?: boolean;
}

/**
 * Medida de um arquivo inteiro, com ganho 1 e pan 0 (atalho do Controle de volume). Fica neste
 * computador, pela identidade do conteúdo: vale em qualquer projeto.
 */
export interface FileLevel {
  v: 1;
  rate: number;
  /** Quadros medidos (o arquivo inteiro, na taxa `rate`): outro tamanho não usa esta medida. */
  frames: number;
  lufsS: number | null;
  lufsM: number | null;
  peak: number;
  peakM: number;
  /** Segundos desde o começo do arquivo. */
  peakAt: number;
  peakAtM: number;
  activeSec: number;
  short?: boolean;
  /** Quando foi medido (ms): no limite de entradas, saem as mais antigas. */
  at: number;
}

/** Último alvo aplicado numa unidade do Controle de volume. */
export interface TrackLevelTarget {
  value: number;
  mode: 'lufs' | 'peak';
  /** Formato da saída na hora de aplicar (a medida muda 3 dB entre mono e estéreo). */
  format: 'mono' | 'stereo';
  at: number;
  /** Músicas com "IGUALAR MESMO ASSIM" (sem o teto da redução do limitador): a escolha fica guardada. */
  forced?: string[];
}

export interface SongLoudness {
  lufs: number;
  /** true peak linear */
  peak: number;
  /** o que foi medido (clipes, cortes, ganhos): mudou, mede de novo */
  sig: string;
  /**
   * O mesmo sem o ganho dos clipes. Mudou só o ganho (o Controle de volume, um ajuste de clipe):
   * a medida antiga segura o IGUALAR até a nova chegar, em vez de ele sumir de repente.
   */
  struct?: string;
  /** Versão da mixagem da medida (songLevel.RENDER_VERSION); sem ela, mede de novo. */
  render?: number;
}
