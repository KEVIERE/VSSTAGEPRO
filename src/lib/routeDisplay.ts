// Como o display de roteamento do mixer aparece (a lista de saída no alto de cada canal e do
// Master): a cor de cada estado e o "+M" do MASTER por canal. Sem dependência do programa, para
// rodar também nos testes. A cor de cada estado fica no index.css (classes .vs-route.is-*).

/**
 * - normal: saída escolhida e disponível (destaque leve, texto claro);
 * - off: "Desligado", apagado;
 * - bad: a saída escolhida não dá (a placa não tem, ou o Master ficou em cima do timecode), vermelho
 *   e com "?";
 * - pending: timecode ainda sem saída, âmbar pedindo a escolha;
 * - timecode: saída do timecode, verde.
 */
export type RouteLook = 'normal' | 'off' | 'bad' | 'pending' | 'timecode';

/** Classe de cada estado no index.css (o normal não tem classe a mais). */
export const ROUTE_LOOK_CLASS: Record<RouteLook, string> = {
  normal: '',
  off: 'is-off',
  bad: 'is-bad',
  pending: 'is-pending',
  timecode: 'is-tc',
};

export interface ChannelRouteState {
  /** Canal do timecode (LTC). */
  timecode: boolean;
  /** Saída escolhida: 0 = Master, N = saída física N, -1 = nenhuma. */
  outputChannel: number;
  /** Faixa de música desligada (não toca em lugar nenhum). */
  off: boolean;
  /** A placa atual não tem a saída escolhida. */
  unavailable: boolean;
  /** Timecode calado porque o Master voltou para a saída dele. */
  tcCut: boolean;
  /** Timecode ainda sem saída escolhida. */
  unassigned: boolean;
  /** MASTER por canal ligado: o canal sai na saída dele e também no Master. */
  alsoMaster?: boolean;
}

/** Estado do display de um canal. */
export function channelRouteLook(s: ChannelRouteState): RouteLook {
  if (s.off) return 'off';
  if (s.unavailable || s.tcCut) return 'bad';
  if (s.unassigned) return 'pending';
  return s.timecode ? 'timecode' : 'normal';
}

/**
 * Mostra o "+M" aceso no canto? Só com o MASTER por canal ligado num canal de música com saída
 * própria que a placa tem. No Master, desligado ou com a saída indisponível (o som já cai no
 * Master), o "+M" não diz nada e fica escondido.
 */
export function routeShowsMaster(s: ChannelRouteState): boolean {
  return !!s.alsoMaster && !s.timecode && !s.off && !s.unavailable && s.outputChannel > 0;
}

/** O MASTER por canal está ligado nesta faixa? Campo ausente (projetos de hoje) vale desligado. */
export function trackAlsoMaster(track: object): boolean {
  return (track as { alsoMaster?: unknown }).alsoMaster === true;
}

/**
 * Estado do display de saída do Master: calado de verdade fica apagado; "Desligado" que voltou a
 * tocar ou saída que a placa não tem (os dois com "?") ficam vermelhos.
 */
export function masterRouteLook(m: { silenced: boolean; off: boolean; fellBack: boolean }): RouteLook {
  if (m.silenced) return 'off';
  if (m.off || m.fellBack) return 'bad';
  return 'normal';
}
