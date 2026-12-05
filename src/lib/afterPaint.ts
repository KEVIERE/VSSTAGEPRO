/**
 * Roda `fn` depois que a tela já foi pintada: na folga da thread principal (requestIdleCallback)
 * ou, no máximo, depois de `timeoutMs`. Serve para tirar trabalho pesado do quadro de um clique
 * (ex.: abrir a saída dos pads ao abrir o Modo Show). Devolve a função que cancela.
 */
export function afterPaint(fn: () => void, timeoutMs = 300): () => void {
  const g = globalThis as typeof globalThis & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof g.requestIdleCallback === 'function') {
    const id = g.requestIdleCallback(fn, { timeout: timeoutMs });
    return () => g.cancelIdleCallback?.(id);
  }
  const id = setTimeout(fn, Math.min(timeoutMs, 50));
  return () => clearTimeout(id);
}

/** O que o whenIdleAndFree usa do navegador (os testes passam um falso). */
export interface IdleDeps {
  /** requestIdleCallback sem prazo (undefined: o navegador não tem). */
  idle?: (cb: () => void) => number;
  cancelIdle?: (id: number) => void;
  setTimer: (cb: () => void, ms: number) => unknown;
  clearTimer: (id: unknown) => void;
}

function browserIdleDeps(): IdleDeps {
  const g = globalThis as typeof globalThis & {
    requestIdleCallback?: (cb: () => void) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  const ric = g.requestIdleCallback;
  const cic = g.cancelIdleCallback;
  return {
    idle: typeof ric === 'function' ? (cb) => ric.call(g, cb) : undefined,
    cancelIdle: typeof cic === 'function' ? (id) => cic.call(g, id) : undefined,
    setTimer: (cb, ms) => setTimeout(cb, ms),
    clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  };
}

/**
 * Roda `fn` uma vez, numa folga de verdade da thread principal e com `busy()` falso. Sem prazo: o
 * afterPaint com prazo rodava no meio do trabalho pesado quando a folga não vinha (ex.: montar o
 * painel do Modo Show escondido enquanto as músicas carregam ao abrir o programa). Ocupado, espera
 * `retryMs` e pede outra folga. Sem requestIdleCallback, tenta a cada 50 ms. Devolve a função que
 * cancela.
 */
export function whenIdleAndFree(fn: () => void, busy: () => boolean, retryMs = 500, deps: IdleDeps = browserIdleDeps()): () => void {
  let done = false;
  let idleId: number | null = null;
  let timer: unknown = null;
  const attempt = () => {
    idleId = null;
    timer = null;
    if (done) return;
    if (busy()) {
      timer = deps.setTimer(wait, retryMs);
      return;
    }
    done = true;
    fn();
  };
  function wait() {
    timer = null;
    if (done) return;
    if (deps.idle) idleId = deps.idle(attempt);
    else timer = deps.setTimer(attempt, 50);
  }
  wait();
  return () => {
    done = true;
    if (idleId !== null) deps.cancelIdle?.(idleId);
    if (timer !== null) deps.clearTimer(timer);
    idleId = null;
    timer = null;
  };
}
