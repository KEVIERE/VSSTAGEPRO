import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from 'react';

/**
 * Partes da tela que ficam montadas escondidas na troca do Modo Show.
 *
 * Antes, abrir o Modo Show desmontava a timeline, o mixer e as barras de cima e montava o painel
 * do show (fechar fazia o contrário), tudo dentro do clique: com a store lida por
 * useSyncExternalStore a troca é síncrona, e montar 68 faixas com clipes e ondas travava a tela.
 * Agora as duas metades ficam montadas e a troca só muda a classe de um invólucro ('hidden' ou
 * 'contents'). O lado escondido não pode gastar processador com a música tocando: cada parte da
 * tela tem um escopo, e o que está escondido para de trabalhar em cinco pontos só:
 * - seletores da store: devolvem o último valor (useStore, src/store.ts, via withPanelScope);
 * - relógio de quadro, cursor e medidores: desligam (whileVisible);
 * - atalhos: não tomam a tecla (useCommand);
 * - janelas no <body>: somem junto (PanelPortal);
 * - fila de desenho das ondas: espera a timeline voltar.
 *
 * - 'mesa': barra de menu, transporte e timeline (escondidas no Modo Show);
 * - 'show': painel do Modo Show (escondido fora dele);
 * - 'playlist': a playlist (escondida fora do Modo Show quando a lateral está fechada);
 * - 'mixer': o mixer (escondido no Modo Show quando os pads estão no lugar dele).
 */
export type PanelScope = 'mesa' | 'show' | 'playlist' | 'mixer';

/** O escopo de um ramo da tela. O valor nunca muda: trocar de modo não redesenha quem lê. */
export const PanelScopeContext = createContext<PanelScope | null>(null);

/** O que a store diz sobre a tela (os campos que decidem o que está escondido). */
export interface PanelViewState {
  playlistMaximized: boolean;
  playlistVisible?: boolean;
  showBpmTower?: boolean;
  showTunerTower?: boolean;
}

/**
 * O escopo está escondido neste estado da store? O mixer fica de fora: os pads não moram na
 * store, e o mixer escondido sob os pads só desliga medidores (o resto dele quase não muda).
 */
export function scopeHidden(scope: PanelScope | null | undefined, s: PanelViewState): boolean {
  switch (scope) {
    case 'mesa': return s.playlistMaximized;
    case 'show': return !s.playlistMaximized;
    case 'playlist': return !s.playlistMaximized && !(s.playlistVisible || s.showBpmTower || s.showTunerTower);
    default: return false;
  }
}

/** Os quatro escopos neste estado, com os pads à vista ou não. */
export function hiddenPanels(s: PanelViewState, padsVisible: boolean): Record<PanelScope, boolean> {
  return {
    mesa: scopeHidden('mesa', s),
    show: scopeHidden('show', s),
    playlist: scopeHidden('playlist', s),
    mixer: s.playlistMaximized && padsVisible,
  };
}

// ---------- o que está escondido agora (fora do React) ----------

type VisibilityListener = (scope: PanelScope, hidden: boolean) => void;
const hiddenNow: Record<PanelScope, boolean> = { mesa: false, show: true, playlist: false, mixer: false };
const listeners = new Set<VisibilityListener>();

/** O escopo está escondido agora? Sem escopo, nunca. */
export function panelHiddenNow(scope: PanelScope | null | undefined): boolean {
  return scope ? hiddenNow[scope] : false;
}

/** Avisa quando um escopo some ou volta. Devolve a função que desliga. */
export function onPanelVisibility(listener: VisibilityListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Grava o que está escondido e avisa só os escopos que mudaram. */
export function setPanelsHidden(next: Partial<Record<PanelScope, boolean>>): void {
  const changed: PanelScope[] = [];
  for (const scope of Object.keys(next) as PanelScope[]) {
    const value = !!next[scope];
    if (hiddenNow[scope] === value) continue;
    hiddenNow[scope] = value;
    changed.push(scope);
  }
  for (const scope of changed) {
    for (const listener of [...listeners]) listener(scope, hiddenNow[scope]);
  }
}

interface StoreLike {
  getState: () => PanelViewState;
  subscribe: (listener: (s: PanelViewState) => void) => () => void;
}
interface PadsLike {
  visible: () => boolean;
  subscribe: (listener: () => void) => () => void;
}

let stopScopes: (() => void) | null = null;

/**
 * Liga o acompanhamento (uma vez só): a cada mudança da store ou dos pads, grava o que está
 * escondido. Roda dentro do set da store, antes do React desenhar: quem desliga e religa
 * (medidores, relógio de quadro) já sabe na mesma troca.
 */
export function startPanelScopes(store: StoreLike, pads: PadsLike): () => void {
  if (stopScopes) return stopScopes;
  const sync = () => setPanelsHidden(hiddenPanels(store.getState(), pads.visible()));
  sync();
  const offStore = store.subscribe(sync);
  const offPads = pads.subscribe(sync);
  stopScopes = () => {
    offStore();
    offPads();
    stopScopes = null;
  };
  return stopScopes;
}

/**
 * Liga `start` só enquanto o escopo está à vista: esconder desliga (chama o que `start`
 * devolveu) e voltar liga de novo. Sem escopo, liga uma vez e fica. Devolve a função que desliga.
 */
export function whileVisible(scope: PanelScope | null | undefined, start: () => (() => void) | void): () => void {
  let stop: (() => void) | null = null;
  let on = false;
  const sync = () => {
    const hide = panelHiddenNow(scope);
    if (hide && on) {
      on = false;
      const s = stop;
      stop = null;
      s?.();
    } else if (!hide && !on) {
      on = true;
      stop = start() || null;
    }
  };
  sync();
  const off = scope ? onPanelVisibility((changed) => { if (changed === scope) sync(); }) : null;
  return () => {
    off?.();
    on = false;
    const s = stop;
    stop = null;
    s?.();
  };
}

/**
 * Chama `onClose` quando o escopo some (menu, editor ou janela aberta que não pode ficar viva
 * escondida: ela voltaria aberta, ou seguiria trabalhando por trás do Modo Show). A chamada sai
 * numa microtask, fora do laço de avisos (que roda dentro do set da store): fechar costuma mexer
 * na store de novo, e um set dentro do outro chegaria aos ouvintes fora de ordem. Sem escopo,
 * nunca chama. Devolve a função que desliga (desligada antes da microtask, não chama mais).
 */
export function closeWhenHidden(scope: PanelScope | null | undefined, onClose: () => void): () => void {
  if (!scope) return () => {};
  let live = true;
  const off = onPanelVisibility((changed, hidden) => {
    if (changed !== scope || !hidden) return;
    queueMicrotask(() => { if (live) onClose(); });
  });
  return () => {
    live = false;
    off();
  };
}

// ---------- React ----------

/** O escopo deste ramo da tela (null fora de qualquer um). */
export function usePanelScope(): PanelScope | null {
  return useContext(PanelScopeContext);
}

const subscribeAny = (cb: () => void) => onPanelVisibility(() => cb());

/**
 * Este ramo está à vista? Redesenha na troca: só para quem liga ou desliga timer ou janela
 * (seletor da store, medidor e relógio de quadro não precisam).
 */
export function usePanelActive(): boolean {
  const scope = useContext(PanelScopeContext);
  return useSyncExternalStore(subscribeAny, () => !panelHiddenNow(scope));
}

/**
 * Fecha o menu, editor ou janela deste ramo quando ele some (closeWhenHidden). `open`: só escuta
 * enquanto está aberto. `onClose` pode mudar a cada desenho sem assinar de novo. Não redesenha
 * na troca (quem está fechado nem escuta).
 */
export function useCloseWhenHidden(onClose: () => void, open = true): void {
  const scope = useContext(PanelScopeContext);
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!open) return;
    return closeWhenHidden(scope, () => ref.current());
  }, [scope, open]);
}

/** `rendering`: o hook está desenhando agora (a leitura no desenho é sempre a atual). */
interface Frozen { has: boolean; v: unknown; rendering?: boolean }

/**
 * Seletor congelável: com o escopo escondido devolve o último valor (o componente não redesenha
 * e o seletor nem roda), lendo playlistMaximized do mesmo estado que o seletor receberia. Assim
 * não depende da ordem das assinaturas e a troca não redesenha ninguém do lado que some. Na
 * volta, a mesma mudança da store faz o seletor ler de novo, no mesmo desenho que mostra o painel.
 * Só congela fora do desenho (conferências do React depois de assinar e de cada mudança): um
 * componente escondido que redesenha por props novas (o pai mudou) lê o valor de agora com o
 * seletor novo, e não o que ficou guardado com as props velhas.
 */
export function gateSelector<S extends PanelViewState, T>(
  scope: PanelScope | null,
  box: Frozen,
  selector: (s: S) => T,
): (s: S) => T {
  return (s) => {
    if (box.has && !box.rendering && scopeHidden(scope, s)) return box.v as T;
    const v = selector(s);
    box.has = true;
    box.v = v;
    return v;
  };
}

const identity = <T,>(s: T) => s;

/** O que o useScopedStore precisa da store (o hook do zustand traz isso tudo junto). */
export interface ScopeStoreLike<S> {
  getState: () => S;
  getInitialState?: () => S;
  subscribe: (listener: (s: S, prev: S) => void) => () => void;
}

/** A store vista de um escopo: getState de sempre e um subscribe que cala com o escopo escondido. */
export interface ScopedStoreApi<S> {
  getState: () => S;
  getInitialState: () => S;
  subscribe: (cb: () => void) => () => void;
}

/**
 * Assinatura de um escopo inteiro na store: os componentes do escopo assinam aqui (um Set) e só um
 * ouvinte fica na store, que repassa a mudança só com o escopo à vista. Antes cada seletor da
 * timeline escondida era chamado a cada mudança da store (10 vezes por segundo tocando, centenas
 * de seletores) só para devolver o valor guardado. A mudança que mostra o escopo de novo já chega
 * (o estado novo diz que ele está à vista) e cada componente confere o seu seletor como antes.
 * Sem assinantes, o ouvinte sai da store.
 */
export function scopedStoreApi<S extends PanelViewState>(store: ScopeStoreLike<S>, scope: PanelScope): ScopedStoreApi<S> {
  const subs = new Set<() => void>();
  let off: (() => void) | null = null;
  const forward = (s: S) => {
    if (scopeHidden(scope, s)) return;
    subs.forEach((cb) => cb());
  };
  return {
    getState: () => store.getState(),
    getInitialState: () => (store.getInitialState ? store.getInitialState() : store.getState()),
    subscribe(cb) {
      subs.add(cb);
      if (!off) off = store.subscribe(forward);
      return () => {
        subs.delete(cb);
        if (subs.size > 0 || !off) return;
        const stop = off;
        off = null;
        stop();
      };
    },
  };
}

/**
 * Envolve o hook da store (zustand): fora de um escopo, ou no do mixer, é o mesmo hook de antes.
 * Dentro, o componente assina pela store do escopo (scopedStoreApi), com o seletor congelável:
 * o mesmo useSyncExternalStore do useStore do zustand 5, só com outro subscribe. getState,
 * setState, subscribe e o temporal (desfazer) continuam no mesmo objeto.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function withPanelScope<H extends (...args: any[]) => any>(hook: H): H {
  const store = hook as unknown as ScopeStoreLike<PanelViewState>;
  const apis: Partial<Record<PanelScope, ScopedStoreApi<PanelViewState>>> = {};
  const apiFor = (scope: PanelScope) => {
    let api = apis[scope];
    if (!api) {
      api = scopedStoreApi(store, scope);
      apis[scope] = api;
    }
    return api;
  };
  function useScopedStore(selector?: (s: PanelViewState) => unknown) {
    const scope = useContext(PanelScopeContext);
    const box = useRef<Frozen | null>(null);
    const sel = selector ?? identity;
    if (scope === null || scope === 'mixer') return hook(sel);
    if (box.current === null) box.current = { has: false, v: undefined, rendering: false };
    const frozen = box.current;
    const api = apiFor(scope);
    const gated = gateSelector(scope, frozen, sel);
    frozen.rendering = true;
    try {
      return useSyncExternalStore(api.subscribe, () => gated(api.getState()), () => sel(api.getInitialState()));
    } finally {
      frozen.rendering = false;
    }
  }
  return Object.assign(useScopedStore, hook) as unknown as H;
}
