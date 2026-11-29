// Entrar com o Google no programa de computador.
//
// O login abre no navegador padrão do sistema (o Google não aceita login dentro de janela
// embutida) e volta por um endereço local: http://127.0.0.1:<porta>/auth/google. Escolhemos o
// retorno local em vez de um protocolo próprio (vsstage://) porque ele funciona igual no Mac
// Apple Silicon, no Intel, no Catalina, no Windows e no programa de teste sem instalador: o
// protocolo próprio só passa a abrir o programa depois de instalado e registrado no sistema, e o
// vsstage:// já é o endereço interno da tela. Só escuta em 127.0.0.1 (nada de fora do computador
// alcança), uma entrada por vez, e fecha assim que o retorno chega ou o tempo acaba.
//
// A troca do código pela sessão (PKCE) é feita na tela, que guarda o verificador; aqui só passa
// o código de volta.
const http = require('http');

// Fixas porque cada uma precisa estar liberada no Supabase (Redirect URLs). Se a primeira estiver
// ocupada por outro programa, tenta as seguintes.
const PORTS = [47821, 47822, 47823];
const CALLBACK_PATH = '/auth/google';
// Sem retorno nesse tempo (navegador fechado, pessoa desistiu): o botão volta ao normal.
const TIMEOUT_MS = 3 * 60 * 1000;
// Único endereço de login que o programa abre no navegador: o do projeto Supabase do VS Stage.
const SUPABASE_HOST = 'eknjqqiamuztomdygalv.supabase.co';

function redirectFor(port) {
  return `http://127.0.0.1:${port}${CALLBACK_PATH}`;
}

/** Endereço que pode ser aberto no navegador: só a autorização do Google no projeto Supabase. */
function isAllowedAuthUrl(raw, host = SUPABASE_HOST) {
  try {
    const u = new URL(String(raw));
    return u.protocol === 'https:' && u.host === host && !u.username && !u.password
      && u.pathname === '/auth/v1/authorize' && u.searchParams.get('provider') === 'google';
  } catch {
    return false;
  }
}

/** Lê o retorno: { code } ou { error, description }, ou null se não for o endereço de retorno. */
function parseCallback(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl), 'http://127.0.0.1'); } catch { return null; }
  if (u.pathname !== CALLBACK_PATH) return null;
  // o Supabase pode mandar o erro na busca ou depois do # (o # não chega ao servidor)
  const code = u.searchParams.get('code');
  const error = u.searchParams.get('error') || u.searchParams.get('error_code');
  if (code) return { code };
  if (error) return { error, description: u.searchParams.get('error_description') || '' };
  // sem código e sem erro: não encerra a entrada (a página tenta ler o erro depois do #)
  return { empty: true };
}

/**
 * O retorno de verdade é o navegador indo para a página (veio do Supabase). Imagem, fetch ou
 * quadro embutido em outra página não contam: assim uma página qualquer aberta no navegador não
 * consegue interromper a entrada em andamento. Navegador sem esses cabeçalhos passa.
 */
function isNavigation(headers = {}) {
  const dest = headers['sec-fetch-dest'];
  const mode = headers['sec-fetch-mode'];
  if (dest && dest !== 'document') return false;
  if (mode && mode !== 'navigate') return false;
  return true;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Quando o Supabase manda o erro depois do #, o servidor não vê: a página repassa na busca.
const HASH_ERROR_SCRIPT = `<script>(function(){var h=location.hash.slice(1);`
  + `if(/(^|&)error(_code)?=/.test(h))location.replace(location.pathname+'?'+h);})();</script>`;

// Ícone oficial do programa (o mesmo do Dock), embutido: a página sai do programa sem arquivos do site.
const LOGO_SRC = require('./googleAuthLogo');
const LOGO_IMG = `<img src="${LOGO_SRC}" width="104" height="104" alt="VS Stage Pro">`;

/** Página que o navegador mostra depois do Google. ok: true (entrou), false (erro) ou 'pending'.
 *  Mesmo visual da entrada do programa: palco escuro com feixes de luz e um módulo de mesa de som. */
function resultPage(ok) {
  const pending = ok === 'pending';
  const tone = pending ? 'amber' : ok ? 'green' : 'red';
  const label = pending ? 'Conectando' : ok ? 'Conectado' : 'Não conectado';
  const kicker = pending ? 'Só um instante' : ok ? 'Tudo certo' : 'Algo deu errado';
  const title = pending ? 'Voltando ao VS Stage' : ok ? 'Bem-vindo ao VS Stage Pro' : 'Não deu para entrar';
  const text = pending
    ? 'Aguarde um instante e volte ao VS Stage.'
    : ok
    ? 'Você entrou com sua conta do Google e o programa já está pronto para o seu show. Pode fechar esta aba e voltar ao VS Stage.'
    : 'Volte ao VS Stage e tente de novo. Se o problema continuar, entre com e-mail e senha.';
  const icon = pending
    ? '<span class="spin"></span>'
    : ok
    ? '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M5 12.5l4.2 4.2L19 7" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    : '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>';
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>VS Stage Pro</title>
<style>
:root{--amber:#ffab1f;--green:#5ff08a;--red:#ff5a4a;--tone:var(--${tone})}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;overflow:hidden;color:#e7e2d6;
  font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI",Roboto,"Helvetica Neue",sans-serif;
  background:radial-gradient(120% 75% at 50% 0%,#16181b 0%,#050506 55%,#000 100%)}
.beams{position:fixed;inset:0;pointer-events:none}
.beam{position:absolute;top:-10%;left:50%;width:34vw;height:120vh;transform-origin:50% 0;
  background:linear-gradient(180deg,rgba(255,190,90,.20),rgba(255,190,90,.05) 45%,transparent 75%);
  clip-path:polygon(44% 0,56% 0,100% 100%,0 100%);filter:blur(6px);animation:sway 9s ease-in-out infinite alternate}
.beam:nth-child(1){margin-left:-38vw;rotate:-14deg;animation-duration:11s}
.beam:nth-child(2){margin-left:-17vw;opacity:.8}
.beam:nth-child(3){margin-left:4vw;rotate:14deg;animation-duration:13s}
@keyframes sway{from{transform:rotate(-4deg)}to{transform:rotate(4deg)}}
.card{position:relative;width:440px;max-width:calc(100vw - 32px);border-radius:12px;overflow:hidden;
  background:linear-gradient(180deg,#24262b 0%,#1a1c20 100%);
  box-shadow:0 0 0 1px #000,inset 0 1px 0 rgba(255,255,255,.07),0 30px 80px rgba(0,0,0,.7),0 0 120px rgba(255,171,31,.06);
  animation:rise .6s cubic-bezier(.2,.7,.2,1) both}
@keyframes rise{from{opacity:0;transform:translateY(14px) scale(.98)}to{opacity:1;transform:none}}
.rail{display:flex;align-items:center;justify-content:space-between;height:36px;padding:0 16px;
  background:linear-gradient(180deg,#d9dade,#a9abb1);color:#2b2d31;border-bottom:1px solid #000}
.legend{font:600 11px/1 ui-monospace,"SF Mono",Menlo,monospace;letter-spacing:.16em;text-transform:uppercase}
.led{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--tone);
  box-shadow:0 0 6px var(--tone),0 0 12px var(--tone)}
.status{display:flex;align-items:center;gap:7px}
.body{padding:34px 30px 28px;text-align:center}
.logo{width:104px;height:104px;margin:0 auto 14px}
.logo img{display:block;width:104px;height:104px;filter:drop-shadow(0 10px 26px rgba(77,123,255,.25)) drop-shadow(0 0 40px rgba(255,140,40,.12))}
.display{display:flex;align-items:center;gap:14px;margin:0 auto 22px;padding:12px 16px;border-radius:8px;text-align:left;
  background:#07080a;box-shadow:inset 0 2px 8px rgba(0,0,0,.9),0 0 0 1px #000,0 1px 0 rgba(255,255,255,.06)}
.badge{flex:none;display:grid;place-items:center;width:42px;height:42px;border-radius:50%;color:var(--tone);
  background:radial-gradient(circle,rgba(255,255,255,.04),transparent 70%);
  box-shadow:0 0 0 2px var(--tone),0 0 18px var(--tone);animation:pop .5s .25s cubic-bezier(.2,1.4,.4,1) both}
@keyframes pop{from{transform:scale(.4);opacity:0}to{transform:none;opacity:1}}
.dtext .legend{color:var(--tone);letter-spacing:.2em}
.dtext p{margin:6px 0 0;font:500 13px/1.3 ui-monospace,"SF Mono",Menlo,monospace;color:#8d929b}
.kicker{margin:0;color:var(--amber);font:600 11px/1 ui-monospace,"SF Mono",Menlo,monospace;letter-spacing:.24em;text-transform:uppercase}
h1{margin:10px 0 12px;font-size:30px;line-height:1.05;font-weight:700;letter-spacing:-.02em;color:#f3efe6}
.text{margin:0 auto;max-width:340px;color:#a9adb5;font-size:15px;line-height:1.55}
.foot{display:flex;align-items:center;justify-content:center;gap:8px;padding:12px;border-top:1px solid #000;
  background:linear-gradient(180deg,#141518,#101114);color:#6f747c}
.spin{width:22px;height:22px;border-radius:50%;border:2.5px solid rgba(255,171,31,.25);border-top-color:var(--amber);animation:r 0.9s linear infinite}
@keyframes r{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.beam,.card,.badge,.spin{animation:none}}
</style></head><body>
<div class="beams" aria-hidden="true"><span class="beam"></span><span class="beam"></span><span class="beam"></span></div>
<main class="card">
<div class="rail"><span class="legend">VS Stage Pro</span><span class="status legend"><span class="led"></span>${escapeHtml(label)}</span></div>
<div class="body">
<div class="logo">${LOGO_IMG}</div>
<div class="display"><span class="badge">${icon}</span><div class="dtext"><span class="legend">${escapeHtml(label)}</span><p>${pending ? 'Recebendo a resposta do Google' : ok ? 'Conta do Google ligada ao programa' : 'O Google não confirmou a entrada'}</p></div></div>
<p class="kicker">${escapeHtml(kicker)}</p>
<h1>${escapeHtml(title)}</h1>
<p class="text">${escapeHtml(text)}</p>
</div>
<div class="foot legend">vsstagepro.com.br</div>
</main>${pending ? HASH_ERROR_SCRIPT : ''}</body></html>`;
}

class GoogleAuthFlow {
  constructor({ openExternal, focusWindow, ports = PORTS, timeoutMs = TIMEOUT_MS } = {}) {
    this.openExternal = openExternal;
    this.focusWindow = focusWindow || (() => {});
    this.ports = ports;
    this.timeoutMs = timeoutMs;
    this.pending = null;
    // último fim de entrada: se a pessoa cancelou antes do wait, o wait responde 'cancelled'
    this.last = null;
  }

  /** Abre o endereço de retorno e diz qual é. Uma entrada nova cancela a anterior. */
  async prepare() {
    this.cancel();
    for (const port of this.ports) {
      const server = await listen(port).catch(() => null);
      if (!server) continue;
      const p = { server, port, done: null, timer: null, result: null, waiters: [] };
      this.pending = p;
      server.on('request', (req, res) => this.onRequest(p, req, res));
      return { redirectTo: redirectFor(port) };
    }
    return { error: 'google_port_busy' };
  }

  /** Abre o Google no navegador e espera o retorno: { status: 'ok', code } | 'error' | 'cancelled' | 'timeout'. */
  async wait(authUrl) {
    const p = this.pending;
    if (!p) {
      if (this.last?.status === 'cancelled') return { status: 'cancelled' };
      return { status: 'error', error: 'google_not_prepared' };
    }
    if (!isAllowedAuthUrl(authUrl)) { this.finish(p, { status: 'error', error: 'google_bad_url' }); return p.result; }
    if (p.result) return p.result;
    const out = new Promise((resolve) => p.waiters.push(resolve));
    if (!p.timer) {
      p.timer = setTimeout(() => this.finish(p, { status: 'timeout' }), this.timeoutMs);
      try {
        await this.openExternal(authUrl);
      } catch {
        this.finish(p, { status: 'error', error: 'google_open_failed' });
      }
    }
    return out;
  }

  /** A pessoa desistiu no programa. */
  cancel() {
    if (this.pending) this.finish(this.pending, { status: 'cancelled' });
  }

  onRequest(p, req, res) {
    const parsed = req.method === 'GET' && isNavigation(req.headers) ? parseCallback(req.url) : null;
    if (!parsed) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.end('');
      return;
    }
    const ok = parsed.empty ? 'pending' : Boolean(parsed.code);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
    res.end(resultPage(ok));
    if (p.result || parsed.empty) return;
    this.focusWindow();
    this.finish(p, ok ? { status: 'ok', code: parsed.code } : { status: 'error', error: parsed.error, description: parsed.description });
  }

  finish(p, result) {
    if (p.result) return;
    p.result = result;
    this.last = result;
    clearTimeout(p.timer);
    if (this.pending === p) this.pending = null;
    // deixa a página de resposta terminar de sair antes de fechar as conexões
    setTimeout(() => {
      try { p.server.close(); } catch { /* já fechado */ }
      try { p.server.closeAllConnections?.(); } catch { /* sem conexões */ }
    }, 300);
    for (const w of p.waiters.splice(0)) w(result);
  }

  stop() { this.cancel(); }
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server); });
  });
}

module.exports = { GoogleAuthFlow, PORTS, CALLBACK_PATH, TIMEOUT_MS, SUPABASE_HOST, redirectFor, parseCallback, isAllowedAuthUrl, isNavigation, resultPage };
