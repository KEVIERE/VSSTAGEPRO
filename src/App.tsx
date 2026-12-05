import { watchAppProblems } from '@/lib/appErrorReport';
import AiStemSeparatorDialog from '@/components/AiStemSeparatorDialog';
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Radio } from 'lucide-react';
import { useStore } from '@/store';
import { isPixReturnSearch } from '@/lib/pixReturn';
import { captureAffiliateRef } from '@/lib/affiliateRef';
import { claimAffiliateRef } from '@/lib/affiliateApi';
import { trackSiteVisit } from '@/lib/siteVisits';
import { audioEngine, headPitchFor } from '@/lib/audioEngine';
import { anyGenerating } from '@/lib/maestroVoice';
import { startInstantStartBuilder } from '@/lib/instantStart';
import { pruneAudioLibrary, retainSongs } from '@/lib/audioLibrary';
import { createClipUrlReleaser, isBlobUrl } from '@/lib/clipBlobUrls';
import { computeNextSongId } from '@/lib/playFlow';
import { watchPlaylistForNextSong } from '@/lib/transportControl';
import { beginGesture, endGesture } from '@/lib/undoGestures';
import MenuBar from '@/components/MenuBar';
import AudioDeviceDialog from '@/components/AudioDeviceDialog';
import TransportBar from '@/components/TransportBar';
import PlaylistPanel from '@/components/PlaylistPanel';
import TimelinePanel from '@/components/TimelinePanel';
import ShowModePanel from '@/components/ShowModePanel';
import { loadOpenedProject, saveCurrentProject } from '@/lib/projectQuickSave';
import { createCoalescedSave } from '@/lib/coalesceSave';
import { openProjectFromPath } from '@/lib/projectSaver';
import { metaPageView, metaRegistrationFromSession } from '@/lib/metaPixel';
import { friendlyError } from '@/lib/friendlyError';
import BounceDialog from '@/components/BounceDialog';
import ShowPdfHost from '@/components/ShowPdfHost';
import MixerPanel from '@/components/MixerPanel';
import { SamplePadPanel, ShowPadsKeys } from '@/components/SamplePadPanel';
import ProjectDialogs from '@/components/ProjectDialogs';
import { getPadsState, subscribePads } from '@/lib/samplePads';
import { PanelScopeContext, startPanelScopes } from '@/lib/panelScope';
import { whenIdleAndFree } from '@/lib/afterPaint';
import ContextMenu from '@/components/ContextMenu';
import ErrorBoundary from '@/components/ErrorBoundary';
import ShowManagerDialog from '@/components/ShowManagerDialog';
import { startMusicianBookSync } from '@/lib/musicianBookSync';
import PrompterDialog from '@/components/prompter/PrompterDialog';
import SplashScreen from '@/components/SplashScreen';
import ReopenLastBar from '@/components/ReopenLastBar';
import UpdateBanner from '@/components/UpdateBanner';
import EmailConfirmedPage from '@/components/EmailConfirmedPage';
import { confirmLanding } from '@/lib/confirmLanding';
import ResetPasswordPage from '@/components/ResetPasswordPage';
import { emailLinkType, supabase } from '@/lib/supabaseClient';
// Páginas só do site (vendas, planos, download, admin, retorno da assinatura): o programa do
// diretor nunca abre nenhuma delas, então ficam fora do carregamento da abertura.
const MacDownloadPage = lazy(() => import('@/components/MacDownloadPage'));
const SalesPage = lazy(() => import('@/components/sales/SalesPage'));
const PricingPage = lazy(() => import('@/components/sales/PricingPage'));
const SubscriptionReturn = lazy(() => import('@/components/SubscriptionReturn'));
const AdminPage = lazy(() => import('@/components/admin/AdminPage'));
const AffiliatePage = lazy(() => import('@/components/affiliate/AffiliatePage'));
const SubscriberArea = lazy(() => import('@/components/SubscriberArea'));
const StageDownloadPage = lazy(() => import('@/components/StageDownloadPage'));
const LegalPage = lazy(() => import('@/components/legal/LegalPage'));
// Telas de quem entra por um link próprio (músico, telão, produtor, controle no celular). Só
// páginas de entrada: janelas usadas durante o show continuam no pacote principal, para nunca
// dependerem de buscar arquivo com a música tocando.
const MusicianArea = lazy(() => import('@/components/MusicianArea'));
const LocalMusicianArea = lazy(() => import('@/components/LocalMusicianArea'));
const LocalLanding = lazy(() => import('@/components/LocalLanding'));
const StageScreenPage = lazy(() => import('@/components/prompter/StageScreenPage'));
const ProducerArea = lazy(() => import('@/components/prompter/ProducerArea'));
const MobileShowRemote = lazy(() => import('@/components/MobileShowRemote'));
import DirectorAccess, { TrialBadge } from '@/components/DirectorAccess';
import MissingAudioDialog from '@/components/MissingAudioDialog';
import UnsavedChangesDialog from '@/components/UnsavedChangesDialog';
import ImportDuplicateDialog from '@/components/ImportDuplicateDialog';
import MidiImportDialog from '@/components/MidiImportDialog';
import RouteReviewDialog from '@/components/RouteReviewDialog';
import UserGroupDialog from '@/components/UserGroupDialog';
import VolumeControlDialog from '@/components/VolumeControlDialog';
import { confirmLeaveProject, watchUnsavedChanges } from '@/lib/unsavedChanges';
import { installShortcuts, modalWindowIsOpen, shortcutsDialogBusy } from '@/lib/shortcuts/runtime';
import { registerAppCommands } from '@/lib/shortcuts/appCommands';
import KeyCommandsDialog from '@/components/KeyCommandsDialog';
import { trackFeature, useFeatureTracking } from '@/lib/featureUsage';
import type { License } from '@/components/DirectorAccess';
import LocalNetworkDialog from '@/components/network/LocalNetworkDialog';
import { isLocalClient } from '@/lib/localNetwork';
import { useLocalBroadcast } from '@/lib/useLocalBroadcast';
import { applyRemoteCommand } from '@/lib/remoteHost';
import { useOnlineRemote } from '@/lib/useOnlineRemote';
import { useReferenceAutoSync } from '@/lib/useReferenceAutoSync';
import { useLiveBroadcast } from '@/lib/useLiveBroadcast';
import { usePendingRequests } from '@/lib/usePendingRequests';
import JoinRequestsBanner from '@/components/JoinRequestsBanner';
import StemSplitStatus from '@/components/StemSplitStatus';
import ClickStatus from '@/components/ClickStatus';
import VolumeControlStatus from '@/components/VolumeControlStatus';
import ClickSoundChooser from '@/components/ClickSoundChooser';
import { useProjectLyricsSync } from '@/lib/useProjectLyricsSync';
import { startAudioOutputWatcher } from '@/lib/audioOutput';
import { startSongLevelWatcher } from '@/lib/songLevelWatcher';
import { startSongKeyWatcher } from '@/lib/songKeyWatcher';
import { startTempoMapWatcher } from '@/lib/tempoMapWatcher';

// Enquanto chega o código de uma página do site: só o fundo, sem piscar branco.
const releaseClipUrls = createClipUrlReleaser();

function SitePageFallback() {
  return <div className="min-h-screen bg-black" />;
}

function routeFromUrl(): 'musician' | 'screen' | 'producer' | 'download' | 'director' | 'sales' | 'subscribed' | 'admin' | 'recovery' | 'pricing' | 'remote' | 'affiliate' | 'subscriber' | 'stagedownload' | 'terms' | 'privacy' {
  const { pathname, hash, search } = window.location;
  // No build de staging (servido em /staging/, mesmo domínio), o próprio prefixo
  // entra no pathname — ignora esse primeiro segmento pra rotear igual à produção.
  const seg = pathname.replace(/^\/+|\/+$/g, '').toLowerCase().replace(/^staging\/?/, '');
  if (seg === 'show' || seg === 'controle' || seg === 'remoto' || hash.startsWith('#show') || hash.startsWith('#controle') || hash.startsWith('#remoto')) return 'remote';
  if (seg === 'admin' || hash.startsWith('#admin')) return 'admin';
  // Termos de Uso e Política de Privacidade: abrem iguais no computador e no celular
  if (seg === 'termos' || hash.startsWith('#termos')) return 'terms';
  if (seg === 'privacidade' || hash.startsWith('#privacidade')) return 'privacy';
  if (seg === 'afiliado' || hash.startsWith('#afiliado')) return 'affiliate';
  // Área do Assinante (bônus): abre igual no computador e no celular
  if (seg === 'area-do-assinante' || hash.startsWith('#area-do-assinante')) return 'subscriber';
  if (seg === 'stagedownload' || hash.startsWith('#stagedownload')) return 'stagedownload';
  if (
    seg === 'recuperar' ||
    seg === 'recuperar-senha' ||
    hash.startsWith('#recuperar') ||
    hash.startsWith('#reset') ||
    hash.includes('error_code=otp_expired') ||
    hash.includes('Email+link') ||
    hash.includes('type=recovery') ||
    search.includes('type=recovery')
  ) return 'recovery';
  if (seg === 'planos' || seg === 'assinar' || hash.startsWith('#planos') || hash.startsWith('#assinar')) return 'pricing';
  if (seg === 'baixar') return 'download';
  if (seg === 'tela') return 'screen';
  if (seg === 'produtor') return 'producer';
  if (seg === 'musico') return 'musician';
  if (hash.startsWith('#baixar')) return 'download';
  if (hash.startsWith('#tela')) return 'screen';
  if (hash.startsWith('#produtor')) return 'producer';
  if (hash.startsWith('#m=') || hash.startsWith('#join=') || hash.startsWith('#musico')
    || new URLSearchParams(search).has('musico')) return 'musician';
  // No celular/smartphone ou tablet na web pública, NUNCA abre o editor DAW (que fica tela preta no mobile).
  // Sempre direciona para a página de vendas oficial (ou áreas específicas: músico, tela, produtor, controle remoto, download, planos).
  const isMobileDevice = typeof window !== 'undefined' && (
    window.innerWidth < 768 ||
    /Android|iPhone|iPad|iPod|Opera Mini|IEMobile|WPDesktop/i.test(navigator.userAgent)
  );

  if (isMobileDevice && !window.vsDesktop) {
    if (hash.startsWith('#show') || hash.startsWith('#controle') || hash.startsWith('#remoto') || seg === 'show' || seg === 'controle' || seg === 'remoto') return 'remote';
    if (hash.startsWith('#assinatura') || seg === 'assinatura' || hash.startsWith('#obrigado') || seg === 'obrigado' || isPixReturnSearch(search)) return 'subscribed';
    if (hash.startsWith('#baixar') || seg === 'baixar') return 'download';
    if (hash.startsWith('#planos') || seg === 'planos' || hash.startsWith('#assinar')) return 'pricing';
    if (hash.startsWith('#musico') || hash.startsWith('#m=') || hash.startsWith('#join=') || new URLSearchParams(search).has('musico')) return 'musician';
    if (hash.startsWith('#tela') || seg === 'tela') return 'screen';
    if (hash.startsWith('#produtor') || seg === 'produtor') return 'producer';
    if (seg === 'admin' || hash.startsWith('#admin')) return 'admin';
    if (seg === 'afiliado' || hash.startsWith('#afiliado')) return 'affiliate';
    if (seg === 'recuperar' || hash.startsWith('#recuperar')) return 'recovery';
    return 'sales';
  }

  if (hash.startsWith('#assinatura') || seg === 'assinatura' || hash.startsWith('#obrigado') || seg === 'obrigado' || isPixReturnSearch(search)) return 'subscribed';
  if (hash.startsWith('#programa')) return 'director';

  // Na web pública, rota sem hash ou apenas "#" mostra a página de vendas (nunca o editor/tela preta).
  // No app do Mac ou em /staging/ (desktop), abre o editor.
  const isBareOrEmptyHash = !hash || hash === "#" || hash === "#/" || hash === "#!";
  if (isBareOrEmptyHash && !window.vsDesktop) {
    return /^\/staging(\/|$)/i.test(pathname) && !isMobileDevice ? "director" : "sales";
  }

  // Na web pública em navegadores (fora do app desktop oficial do Mac):
  // NUNCA abre o editor desktop (que fica tela preta). Sempre vai para a página de vendas!
  if (!window.vsDesktop) {
    if (/^\/staging(\/|$)/i.test(pathname) && !isMobileDevice) return "director";
    return "sales";
  }

  return "director";
}

/** Depois de editar clipes com a música parada, espera a edição sossegar antes de preparar de novo. */
const REPREPARE_AFTER_EDIT_MS = 1200;

/**
 * A limpeza da memória precisa percorrer o histórico do desfazer de novo? Com os mesmos clipes e
 * o mesmo histórico da última vez, a volta não solta nada: trocar a selecionada ou a próxima (logo
 * depois do Play, no meio da largada) não paga mais essa volta. O desfazer troca pastStates ou
 * futureStates por uma lista nova a cada passo (gravar, desfazer, refazer, limpar), então comparar
 * as duas listas pega qualquer mudança no histórico. Se alguma música estava abrindo, a limpeza
 * pulou o áudio dela: a próxima volta confere de novo, como antes.
 */
function createPruneGate() {
  let clips: unknown = null;
  let past: unknown = null;
  let future: unknown = null;
  let again = true;
  return (now: { clips: unknown; past: unknown; future: unknown; loading: boolean }): boolean => {
    if (!again && now.clips === clips && now.past === past && now.future === future) return false;
    clips = now.clips;
    past = now.past;
    future = now.future;
    again = now.loading;
    return true;
  };
}

function App() {
  const [route, setRoute] = useState(routeFromUrl);
  // No app do Mac a abertura é uma janela própria, transparente, por cima da área de trabalho.
  const [splash, setSplash] = useState(() => !window.vsDesktop);

  useEffect(() => {
    const onHash = () => setRoute(routeFromUrl());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Visitas do site para a aba "Acessos" do admin (o próprio admin não conta).
  useEffect(() => {
    if (route !== 'admin') trackSiteVisit(route);
    // Pixel da Meta: só nas páginas públicas do site, nunca no programa do Mac.
    metaPageView(route);
  }, [route]);

  // Trava scroll apenas quando o editor/DAW estiver aberto. Em páginas públicas
  // (vendas, downloads, planos, admin), o scroll vertical nativo corre livremente.
  useEffect(() => {
    if (route === 'director') {
      document.documentElement.style.height = '100%';
      document.documentElement.style.overflow = 'hidden';
      document.body.style.height = '100%';
      document.body.style.overflow = 'hidden';
      const root = document.getElementById('root');
      if (root) {
        root.style.height = '100%';
        root.style.overflow = 'hidden';
      }
      return () => {
        document.documentElement.style.height = '';
        document.documentElement.style.overflow = '';
        document.body.style.height = '';
        document.body.style.overflow = '';
        if (root) {
          root.style.height = '';
          root.style.overflow = '';
        }
      };
    }
  }, [route]);

  const [isRecovery, setIsRecovery] = useState(() => emailLinkType === 'recovery');

  useEffect(() => {
    // Link de afiliado (?ref=CODIGO): guarda o código por 60 dias. Quando a pessoa entra na
    // conta (qualquer tela de cadastro ou login do site), liga a conta ao afiliado uma vez.
    if (!window.vsDesktop) captureAffiliateRef();
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (session?.user && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION')) {
        // fora do fluxo do Supabase Auth: chamar o banco dentro do aviso pode travar a sessão
        window.setTimeout(() => { claimAffiliateRef().catch(() => {}); }, 0);
        // Conta recém-criada (Google, telefone ou e-mail confirmado agora): cadastro no Pixel.
        metaRegistrationFromSession(session.user);
      }
      if (event === "PASSWORD_RECOVERY") {
        try { sessionStorage.setItem("vs_password_recovery", "1"); } catch {}
        setIsRecovery(true);
        setRoute("recovery");
      }
    });
    return () => sub?.subscription?.unsubscribe();
  }, []);

  // Link ou rota de recuperação de senha: abre a página dedicada para criar nova senha
  if (emailLinkType === 'recovery' || isRecovery || route === 'recovery') {
    return (
      <ErrorBoundary>
        <ResetPasswordPage />
      </ErrorBoundary>
    );
  }

  // Link de confirmação de e-mail: nunca o editor por trás, qualquer que seja a rota do link.
  // Conta do programa vai direto para a página de downloads; conta do músico, para o card dele.
  const landing = confirmLanding(emailLinkType, window.location.search);
  if (landing === 'musician') {
    return (
      <ErrorBoundary>
        <EmailConfirmedPage />
      </ErrorBoundary>
    );
  }
  if (landing === 'download') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><MacDownloadPage /></Suspense>
      </ErrorBoundary>
    );
  }

  if (route === 'screen') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><StageScreenPage /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'download') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><MacDownloadPage /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'remote') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><MobileShowRemote /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'producer') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><ProducerArea /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'musician') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}>{isLocalClient() ? <LocalMusicianArea /> : <MusicianArea />}</Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'admin') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><AdminPage /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'affiliate') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><AffiliatePage /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'stagedownload') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><StageDownloadPage /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'subscriber') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><SubscriberArea /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'subscribed') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><SubscriptionReturn /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'terms' || route === 'privacy') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><LegalPage doc={route === 'terms' ? 'termos' : 'privacidade'} /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'pricing') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><PricingPage /></Suspense>
      </ErrorBoundary>
    );
  }
  if (route === 'sales') {
    return (
      <ErrorBoundary>
        <Suspense fallback={<SitePageFallback />}><SalesPage /></Suspense>
      </ErrorBoundary>
    );
  }
  if (isLocalClient()) return <Suspense fallback={<SitePageFallback />}><LocalLanding /></Suspense>;
  return (
    <>
      <DirectorAccess>
        {(license) => <DirectorApp license={license} />}
      </DirectorAccess>
      {splash && <SplashScreen onDone={() => setSplash(false)} />}
    </>
  );
}

/**
 * Barra de menu e transporte: escondidas no Modo Show, sem desmontar. A troca só muda a classe do
 * invólucro; o escopo 'mesa' faz elas pararem de redesenhar e de tomar teclas enquanto somem
 * (src/lib/panelScope.ts). Recebe as barras prontas do App: só este pedaço redesenha na troca.
 */
const MesaBars = memo(function MesaBars({ children }: { children: ReactNode }) {
  const playlistMaximized = useStore((s) => s.playlistMaximized);
  return (
    <div className={playlistMaximized ? 'hidden' : 'contents'}>
      <PanelScopeContext.Provider value="mesa">{children}</PanelScopeContext.Provider>
    </div>
  );
});

/** Salvar como e Abrir: no App (e não na barra de menu) para abrir também no Modo Show. */
function ProjectDialogsHost() {
  const saveDialogOpen = useStore((s) => s.saveDialogOpen);
  const openDialogOpen = useStore((s) => s.openDialogOpen);
  const close = useCallback(() => {
    const st = useStore.getState();
    st.setSaveDialogOpen(false);
    st.setOpenDialogOpen(false);
  }, []);
  return <ProjectDialogs mode={saveDialogOpen ? 'save' : openDialogOpen ? 'open' : null} onClose={close} />;
}

/**
 * Miolo da tela nos dois modos: playlist, timeline, mixer, pads e o painel do Modo Show.
 *
 * Antes, cada troca do Modo Show desmontava uma metade e montava a outra inteira dentro do clique
 * (fechar remontava a timeline com 68 faixas, clipes e ondas, e o mixer com 68 canais): a tela
 * demorava a trocar. Agora tudo fica montado em posições fixas da árvore e a troca só alterna a
 * visibilidade dos invólucros ('hidden' ou 'contents', que não mexe no layout de quem está à vista).
 * O lado escondido para de trabalhar pelo escopo de cada ramo (src/lib/panelScope.ts): seletores
 * da store congelam, medidores, cursor e barras saem do relógio, atalhos não tomam a tecla.
 * - O mixer é um só: embaixo da timeline fora do Modo Show e com `fit` dentro dele (escondido
 *   embaixo dos pads quando eles estão abertos).
 * - O painel do Modo Show monta escondido logo depois de o programa abrir (ou no primeiro ⌘M):
 *   abrir é só mostrar, inclusive na primeira vez.
 * Fora do Modo Show o desenho é o de antes: a coluna da esquerda ocupa a largura toda (playlist e
 * timeline em cima, mixer de ponta a ponta embaixo).
 */
const ShowWorkspace = memo(function ShowWorkspace({ showName, openAiSeparator }: { showName: string; openAiSeparator: () => void }) {
  const playlistMaximized = useStore((s) => s.playlistMaximized);
  const playlistVisible = useStore((s) => s.playlistVisible || s.showBpmTower || s.showTunerTower);
  const padsVisible = useSyncExternalStore(subscribePads, () => getPadsState().visible);
  const showPads = playlistMaximized && padsVisible;
  const [showMounted, setShowMounted] = useState(playlistMaximized);
  useEffect(() => {
    if (showMounted) return;
    if (playlistMaximized) { setShowMounted(true); return; }
    // Numa folga de verdade e sem música carregando, sem prazo: o primeiro ⌘M já encontra o painel
    // pronto, e montar não disputa o processador com a abertura do programa (com prazo de 2 s ele
    // montava no meio da carga das músicas quando a folga não vinha). O ⌘M monta na hora (acima).
    return whenIdleAndFree(() => setShowMounted(true), () => useStore.getState().loadingSongIds.length > 0);
  }, [showMounted, playlistMaximized]);

  return (
    <div className="flex flex-1 overflow-hidden">
      <div className="flex flex-col flex-1 min-w-0 min-h-0">
        {/* A playlist fica no mesmo lugar da árvore nos dois modos: no Modo Show ela ocupa a coluna
            (caixa em bloco), fora dele fica ao lado da timeline (caixa em linha). Com a lateral
            fechada fora do Modo Show ela fica montada e escondida (escopo 'playlist'). */}
        <div className={playlistMaximized ? 'flex-1 min-h-0 overflow-hidden' : 'flex flex-1 min-h-0 overflow-hidden'}>
          <div className={playlistMaximized || playlistVisible ? 'contents' : 'hidden'}>
            <PanelScopeContext.Provider value="playlist">
              <PlaylistPanel maximized={playlistMaximized} onOpenAiSeparator={openAiSeparator} />
            </PanelScopeContext.Provider>
          </div>
          <div className={playlistMaximized ? 'hidden' : 'contents'}>
            <PanelScopeContext.Provider value="mesa">
              <TimelinePanel />
            </PanelScopeContext.Provider>
          </div>
        </div>
        {/* Pads (tecla P) no lugar do mixer (tecla M): o mixer fica montado, escondido embaixo */}
        {showPads && <SamplePadPanel />}
        <PanelScopeContext.Provider value="mixer">
          <MixerPanel fit={playlistMaximized} concealed={showPads} />
        </PanelScopeContext.Provider>
        {playlistMaximized && <ShowPadsKeys />}
      </div>
      {(showMounted || playlistMaximized) && (
        <div className={playlistMaximized ? 'contents' : 'hidden'}>
          <PanelScopeContext.Provider value="show">
            <ShowModePanel showName={showName} />
          </PanelScopeContext.Provider>
        </div>
      )}
    </div>
  );
});

// Partes da tela escondidas pelo Modo Show, fora do React: medidores, relógio de quadro, atalhos
// e janelas no <body> sabem na mesma troca (dentro do set da store, antes do desenho).
startPanelScopes(useStore, { visible: () => getPadsState().visible, subscribe: subscribePads });

// O ⌘M pode chegar pelo menu do app do Mac e pelo teclado ao mesmo tempo: um aperto troca uma vez só.
let lastShowToggle = 0;
function toggleShowMode() {
  // janela de atalhos aberta (ou gravando): o ⌘M do menu do sistema não troca o Modo Show
  if (shortcutsDialogBusy()) return;
  // nem por trás de outra janela modal (Criar Show, Volume...)
  if (modalWindowIsOpen()) return;
  const now = Date.now();
  if (now - lastShowToggle < 300) return;
  lastShowToggle = now;
  useStore.getState().togglePlaylistMaximized();
}

export function DirectorApp({ license }: { license: License }) {
  // todo problema do programa vai ao painel do dono e ao Telegram dele (appErrorReport.ts)
  useEffect(() => { watchAppProblems(); }, []);
  const [showManagerOpen, setShowManagerOpen] = useState(false);
  const [prompterOpen, setPrompterOpen] = useState(false);
  const [localOpen, setLocalOpen] = useState(false);
  const [aiSeparatorOpen, setAiSeparatorOpen] = useState(false);
  const broadcast = useLiveBroadcast();
  const local = useLocalBroadcast();
  // VS Stage Remote pelo Show Online (na Rede Local ele vai pelo servidor do Mac)
  useOnlineRemote(local.mode === 'online' && !broadcast.yielded);
  const joinRequests = usePendingRequests(broadcast.show);
  const pendingRequests = joinRequests.pending.length;
  const lyricsSync = useProjectLyricsSync(broadcast.show);
  const referenceSync = useReferenceAutoSync(broadcast.show);
  // Troca do Modo Show na hora: adiar com startTransition não servia, porque tocando a store
  // muda a cada 100 ms (prioridade síncrona) e descartava a montagem adiada; só atrasava a troca.
  // Por isso nada é montado na troca: ShowWorkspace e MesaBars só mudam o que está à vista, e o
  // App nem lê o Modo Show (não redesenha na troca).
  const audioDeviceDialogOpen = useStore((s) => s.audioDeviceDialogOpen);
  // Funções e o selo do teste estáveis: a barra de menu, o transporte, a playlist e o Modo Show
  // estão em memo e não redesenham só porque o App redesenhou (consulta da rede, janela aberta).
  const openShowManager = useCallback(() => setShowManagerOpen(true), []);
  const openPrompter = useCallback(() => setPrompterOpen(true), []);
  const openLocal = useCallback(() => setLocalOpen(true), []);
  const openAiSeparator = useCallback(() => setAiSeparatorOpen(true), []);
  const trialBadge = useMemo(() => <TrialBadge license={license} />, [license]);

  // Quando o produtor salva as letras, o programa guarda o projeto sozinho.
  // Mas gravar no arquivo pode precisar da permissão do Mac, que só vale com um clique da
  // pessoa: sem clique, a gravação falhava em silêncio e as letras ficavam só na memória
  // (sumiam ao fechar). Agora, se não gravar, fica uma faixa de aviso até o diretor salvar.
  const [lyricsNotSaved, setLyricsNotSaved] = useState(false);
  const saveKind = useStore((s) => s.saveStatus?.kind);
  useEffect(() => { if (saveKind === 'saved') setLyricsNotSaved(false); }, [saveKind]);
  // O produtor pode salvar várias vezes seguidas: vale a última. Espera os pedidos pararem e salva
  // uma vez só (e nunca enquanto outro salvamento ainda está gravando). Com a música tocando, espera
  // ela parar (como o Salvar do músico): gravar o .vss invalida os trechos que o motor ainda está
  // lendo do disco, e a faixa que ainda não tinha chegado ficava muda. A letra já está no programa.
  const producerSave = useMemo(() => createCoalescedSave({
    delayMs: 3000,
    busy: () => {
      const s = useStore.getState();
      return s.saveStatus?.kind === 'saving' || s.transport.isPlaying;
    },
    run: () => saveCurrentProject(),
    onDone: (ok) => { if (!ok) setLyricsNotSaved(true); },
  }), []);
  useEffect(() => {
    if (!lyricsSync.received && local.lyricsReceived === null) return;
    producerSave.request();
    lyricsSync.confirm();
    local.dismissLyrics();
  }, [lyricsSync, local, producerSave]);

  useFeatureTracking();
  // contas e cadernos dos músicos: projeto <-> rede local
  useEffect(() => startMusicianBookSync(), []);
  useEffect(() => { if (showManagerOpen) trackFeature('show_manager'); }, [showManagerOpen]);
  useEffect(() => { if (prompterOpen) trackFeature('teleprompter'); }, [prompterOpen]);
  useEffect(() => { if (localOpen) trackFeature('local_network'); }, [localOpen]);
  useEffect(() => { if (broadcast.onAir) trackFeature('broadcast'); }, [broadcast.onAir]);

  // Teclado: um tratador só (src/lib/shortcuts) consulta os atalhos do usuário. Aqui ficam as
  // ações que valem no programa inteiro; a timeline, os pads e as partes registram as delas.
  useEffect(() => installShortcuts(), []);
  useEffect(() => registerAppCommands({
    toggleShowMode,
    openPrompter: () => setPrompterOpen(true),
    openAiSeparator: () => setAiSeparatorOpen(true),
  }), []);

  // ⌘M pelo menu Visualizar → Modo Show do app do Mac
  useEffect(() => window.vsDesktop?.onMenuShowMode?.(toggleShowMode), []);
  // Duplo clique no arquivo do projeto no Finder: o app do Mac manda o arquivo e ele abre aqui.
  useEffect(() => {
    if (!window.vsDesktop?.onOpenProjectFile) return;
    return window.vsDesktop.onOpenProjectFile(async ({ name, path: filePath }) => {
      // Com alteração não salva no projeto aberto, pergunta Salvar / Não salvar / Cancelar antes de trocar.
      if (!(await confirmLeaveProject())) {
        window.vsDesktop?.projectTaken?.();
        return;
      }
      const st = useStore.getState();
      const finish = () => window.vsDesktop?.projectTaken?.();
      window.vsDesktop?.projectTaken?.();
      st.setExportProgress({ active: true, message: `Abrindo "${name}"...` });
      openProjectFromPath(name, filePath, (message) => useStore.getState().setExportProgress({ active: true, message }))
        .then((loaded) => {
          const done = loadOpenedProject(loaded);
          useStore.getState().setExportProgress({ active: false, message: done });
          window.setTimeout(() => {
            if (useStore.getState().exportProgress?.message === done) useStore.getState().setExportProgress(null);
          }, 4000);
        })
        .catch((err) => {
          useStore.getState().setExportProgress(null);
          const message = friendlyError(err, 'Não foi possível abrir este projeto.');
          useStore.getState().setSaveStatus({ kind: 'error', message });
          window.setTimeout(() => {
            if (useStore.getState().saveStatus?.message === message) useStore.getState().setSaveStatus(null);
          }, 8000);
        })
        .finally(finish);
    });
  }, []);

  useEffect(() => {
    useStore.getState().reconcileTracks();
  }, []);

  // Fechar o app (ou a aba) com alteração não salva pergunta antes
  useEffect(() => watchUnsavedChanges(), []);

  useEffect(() => watchPlaylistForNextSong(), []);

  useEffect(() => {
    const id = requestAnimationFrame(() => window.vsDesktop?.appReady());
    return () => cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    if (!window.vsDesktop?.onRemoteTransport) return;
    // VS Stage Remote pela Rede Local: o comando chega do servidor do Mac
    return window.vsDesktop.onRemoteTransport((cmd) => applyRemoteCommand(cmd));
  }, []);

  useEffect(() => startInstantStartBuilder({ isBusy: () => audioEngine.isStarting(), pitchFor: headPitchFor }), []);
  // a placa de som escolhida volta a ser a saída ao abrir o programa, um projeto ou ao reconectar
  useEffect(() => startAudioOutputWatcher(), []);
  // volume igual entre os VS: mede o loudness das músicas em segundo plano quando ligado
  useEffect(() => startSongLevelWatcher(), []);
  // IA de tom: descobre o tom das músicas do show em segundo plano
  useEffect(() => startSongKeyWatcher(), []);
  // mapa de andamento salvo errado: confere contra a faixa de click, com o programa parado
  useEffect(() => startTempoMapWatcher(), []);

  useEffect(() => {
    window.addEventListener('pointerdown', beginGesture, true);
    window.addEventListener('pointerup', endGesture, true);
    window.addEventListener('pointercancel', endGesture, true);
    window.addEventListener('blur', endGesture);
    return () => {
      window.removeEventListener('pointerdown', beginGesture, true);
      window.removeEventListener('pointerup', endGesture, true);
      window.removeEventListener('pointercancel', endGesture, true);
      window.removeEventListener('blur', endGesture);
    };
  }, []);

  useEffect(() => {
    const prewarm = () => {
      audioEngine.prewarm().catch(() => {});
      window.removeEventListener('pointerdown', prewarm);
      window.removeEventListener('keydown', prewarm);
    };
    window.addEventListener('pointerdown', prewarm, { once: true });
    window.addEventListener('keydown', prewarm, { once: true });
    return () => {
      window.removeEventListener('pointerdown', prewarm);
      window.removeEventListener('keydown', prewarm);
    };
  }, []);

  const handleBackdropMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement;
    if (el.closest('[data-selectable], button, input, textarea, select, [contenteditable], [role="menu"], [role="menuitem"]')) return;
    const st = useStore.getState();
    // A música atual NUNCA é desmarcada ao clicar no fundo: só muda se selecionar outra na playlist
    if (st.selectedTrackId) st.selectTrack(null);
    if (st.selectedBlockId) st.selectBlock(null);
  };

  // Mantém o motor de áudio em dia APENAS quando campos relevantes mudam.
  // Mudanças de medidor (meterLevel, clipIndicator, clipPeak) são ignoradas
  // aqui para não disparar rampas de volume/pan 30 vezes por segundo —
  // essa cascata era o que causava o som trêmulo e a lentidão.
  useEffect(() => {
    let prevTracks = useStore.getState().tracks;
    let prevLr = useStore.getState().lrMasterActive;

    const soloHashOf = (ts: typeof prevTracks) => {
      let h = '';
      for (const t of ts) if (t.solo) h += t.id + '|';
      return h;
    };
    const muteHashOf = (ts: typeof prevTracks) => {
      let h = '';
      for (const t of ts) if (t.mute) h += t.id + '|';
      return h;
    };
    let prevSoloHash = soloHashOf(prevTracks);
    let prevMuteHash = muteHashOf(prevTracks);

    const unsub = useStore.subscribe((state) => {
      if (state.tracks !== prevTracks) {
        const nextSoloHash = soloHashOf(state.tracks);
        const nextMuteHash = muteHashOf(state.tracks);
        const soloOrMuteChanged = nextSoloHash !== prevSoloHash || nextMuteHash !== prevMuteHash;
        const prevById = new Map(prevTracks.map((t) => [t.id, t]));
        const toUpdate: typeof prevTracks = [];
        for (const t of state.tracks) {
          const p = prevById.get(t.id);
          if (!p) { toUpdate.push(t); continue; }
          if (p.volume !== t.volume || p.pan !== t.pan || p.mute !== t.mute || p.solo !== t.solo) {
            toUpdate.push(t);
          }
        }
        if (soloOrMuteChanged) {
          for (const track of state.tracks) {
            audioEngine.updateTrackParams(track.id, track, state.tracks);
          }
        } else if (toUpdate.length > 0) {
          for (const track of toUpdate) {
            audioEngine.updateTrackParams(track.id, track, state.tracks);
          }
        }
        prevTracks = state.tracks;
        prevSoloHash = nextSoloHash;
        prevMuteHash = nextMuteHash;
      }
      if (state.lrMasterActive !== prevLr) {
        prevLr = state.lrMasterActive;
        audioEngine.applyLRMaster(state.lrMasterActive);
      }
    });
    return unsub;
  }, []);

  // Idem para gain/mute/solo por clipe (modo DAW): como o solo de um clipe silencia os
  // outros da mesma música, um solo mudando reaplica a música inteira; senão, só o clipe
  // que mudou.
  useEffect(() => {
    let prevClips = useStore.getState().clips;
    const soloHashOf = (cs: typeof prevClips) => {
      let h = '';
      for (const c of cs) if (c.solo) h += c.id + '|';
      return h;
    };
    let prevSoloHash = soloHashOf(prevClips);

    const unsub = useStore.subscribe((state) => {
      if (state.clips === prevClips) return;
      const nextSoloHash = soloHashOf(state.clips);
      // Se clipes foram removidos (Delete, Undo ou fala regerada em solo), para os nós de áudio
      // imediatamente, mesmo quando o solo mudou junto: senão a voz antiga soa junto com a nova.
      const nextIds = new Set(state.clips.map((c) => c.id));
      const removed = prevClips.filter((c) => !nextIds.has(c.id)).map((c) => c.id);
      if (removed.length > 0) {
        audioEngine.stopClipsLive(removed);
      }
      if (nextSoloHash !== prevSoloHash) {
        for (const c of state.clips) audioEngine.updateClipParams(c.id);
      } else {
        const prevById = new Map(prevClips.map((c) => [c.id, c]));

        for (const c of state.clips) {
          const p = prevById.get(c.id);
          if (p) {
            // Se o startTime ou o corte do clipe mudar (ex.: mover clipe ou Cmd+Z Desfazer),
            // reposiciona o áudio imediatamente em tempo real sem sair do ritmo
            if (p.startTime !== c.startTime || p.trimStart !== c.trimStart || p.trimEnd !== c.trimEnd) {
              const activeSong = state.songs.find((song) => song.id === c.songId);
              const noProcessing = !!activeSong && (activeSong.bpmAdjust ?? 0) === 0 && activeSong.tuner === 0
                && !activeSong.medley?.some((part) => (part.bpmAdjust ?? 0) !== 0 || (part.tuner ?? 0) !== 0);
              const endCutOnly = noProcessing && p.startTime === c.startTime && (p.trimStart ?? 0) === (c.trimStart ?? 0)
                && (c.trimEnd ?? 0) >= (p.trimEnd ?? 0);
              audioEngine.updateLiveClipPosition(c.id, c.startTime, endCutOnly);
              if (!audioEngine.refreshPreparedAfterEndCut(c.songId)) audioEngine.invalidatePrepared(c.songId);
            }
            if (
              p.gain !== c.gain ||
              p.mute !== c.mute ||
              p.fadeIn !== c.fadeIn ||
              p.fadeOut !== c.fadeOut ||
              p.fadeCurveIn !== c.fadeCurveIn ||
              p.fadeCurveOut !== c.fadeCurveOut
            ) {
              audioEngine.updateClipParams(c.id);
            }
          }
        }
      }
      prevClips = state.clips;
      prevSoloHash = nextSoloHash;
    });
    return unsub;
  }, []);

  // Mantém na memória só o áudio da música em uso, da selecionada e da próxima;
  // o das outras é liberado. O carregamento acontece em segundo plano. Reage apenas a
  // mudanças estruturais — BPM/afinador são aplicados ao vivo no preparo em cache.
  useEffect(() => {
    let timer: number | null = null;
    const needsPrune = createPruneGate();
    const schedule = (delay = 150) => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const st = useStore.getState();
        // Durante a leitura dos arquivos de uma importação, a memória fica toda para ela.
        if (st.importProgress?.status === 'decoding') return;
        const selId = st.selectedSongId ?? st.playlist[0]?.songId ?? null;
        const playingId = st.transport.isStopped ? null : st.transport.currentSongId;
        const anchor = playingId ?? selId;
        const nextId = st.transport.nextSongId
          ?? (anchor ? computeNextSongId(anchor, st.playlist, st.playlistOrder, st.transport.playFlow) : null);
        // a música que o motor está largando (ou que está no ar) fica, mesmo que a tela já aponte outra
        const keep = [playingId, selId, nextId, ...audioEngine.heldSongIds()];
        const { pastStates, futureStates } = useStore.temporal.getState();
        if (needsPrune({ clips: st.clips, past: pastStates, future: futureStates, loading: st.loadingSongIds.length > 0 })) {
          const historyIds = new Set<string>();
          const urlsInUse = new Set<string>();
          const noteUrl = (path: unknown) => { if (isBlobUrl(path)) urlsInUse.add(path); };
          for (const h of [...pastStates, ...futureStates]) {
            h.clips?.forEach((c) => { historyIds.add(c.id); noteUrl(c.filePath); });
          }
          st.clips.forEach((c) => noteUrl(c.filePath));
          pruneAudioLibrary(new Set(st.clips.map((c) => c.id)), historyIds);
          releaseClipUrls(urlsInUse);
        }
        retainSongs(keep);
        audioEngine.releaseUnretained(keep);
        const first = selId ?? playingId;
        const loadNext = () => {
          if (nextId && nextId !== first) audioEngine.prepareSong(nextId).catch(() => { /* silencioso */ });
        };
        if (first) audioEngine.prepareSong(first).catch(() => { /* silencioso */ }).finally(loadNext);
        else loadNext();
      }, delay);
    };

    // Preparar de novo depois de editar: espera a edição sossegar e as falas do Maestro IA
    // terminarem de ser geradas (preparar a cada fala que chega deixava a geração lenta).
    let editTimer: number | null = null;
    const scheduleAfterEdit = () => {
      if (editTimer !== null) window.clearTimeout(editTimer);
      editTimer = window.setTimeout(() => {
        editTimer = null;
        if (anyGenerating() || useStore.getState().transport.isPlaying) { scheduleAfterEdit(); return; }
        schedule(0);
      }, REPREPARE_AFTER_EDIT_MS);
    };

    let prev = useStore.getState();
    schedule(0);
    const unsub = useStore.subscribe((state) => {
      const transportStopped = prev.transport.isPlaying && !state.transport.isPlaying;
      const selectionChanged = state.selectedSongId !== prev.selectedSongId;
      const nextChanged = state.transport.nextSongId !== prev.transport.nextSongId
        || state.transport.currentSongId !== prev.transport.currentSongId;
      const clipsChanged = state.clips !== prev.clips;
      const playlistChanged = state.playlist !== prev.playlist;
      // BPM/afinador NÃO entram aqui: são aplicados ao vivo pelo
      // applySongPlaybackParams, que também atualiza o preparo em cache.
      // Reconstruir a cada clique no botão de BPM travaria o aplicativo.
      // Cortes e edições de clipes são tratados diretamente por audioEngine.updateLiveClipPosition
      // e stopClipsLive. Disparar reconstrução completa do preparo travaria o Play logo após o corte.
      // Clipes mudaram com a música parada (falas do Maestro geradas, gravação, arraste): o preparo
      // tinha sido descartado e o próximo Play largava "a frio", criando todos os reprodutores de uma
      // vez (o que desalinhava instrumentos até o segundo Play). Prepara de novo, depois de a
      // edição sossegar, para o Play sair do preparo.
      const editedWhileStopped = clipsChanged && !state.transport.isPlaying;
      if (
        selectionChanged ||
        nextChanged ||
        playlistChanged ||
        transportStopped
      ) {
        prev = state;
        schedule(selectionChanged || nextChanged ? 0 : 180);
      } else if (editedWhileStopped) {
        prev = state;
        scheduleAfterEdit();
      } else {
        prev = state;
      }
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      if (editTimer !== null) window.clearTimeout(editTimer);
      unsub();
    };
  }, []);

  return (
    <ErrorBoundary>
      <div className="flex flex-col h-screen bg-logic-bg-deep text-logic-text overflow-hidden relative" onMouseDown={handleBackdropMouseDown}>
        <MesaBars>
          <MenuBar
            trialBadge={trialBadge}
            onOpenShowManager={openShowManager} onOpenPrompter={openPrompter}
            onOpenLocal={openLocal} onOpenAiSeparator={openAiSeparator} broadcast={broadcast} local={local}
            pendingRequests={pendingRequests}
          />
          <TransportBar />
        </MesaBars>
        <ReopenLastBar />
        <UpdateBanner />
        {lyricsNotSaved && (
          <div className="flex items-center gap-2 px-3 h-6 border-b border-logic-border-dark text-2xs text-logic-text-dim animate-[fadeIn_200ms_ease-out]" role="status">
            <span className="w-1.5 h-1.5 rounded-full bg-logic-lcd-amber shrink-0" />
            <span className="flex-1 min-w-0 truncate" title="As letras estão no programa: salve para não perder quando fechar.">
              Letras do produtor ainda não gravadas no arquivo do projeto.
            </span>
            <button
              onClick={() => { void saveCurrentProject().then((ok) => { if (ok) setLyricsNotSaved(false); }); }}
              className="shrink-0 text-logic-text-muted hover:text-logic-text hover:underline underline-offset-2"
            >
              Salvar agora
            </button>
          </div>
        )}
        <JoinRequestsBanner
          show={broadcast.show}
          pending={joinRequests.pending}
          onChanged={joinRequests.refresh}
          onOpenList={() => setShowManagerOpen(true)}
        />
        {broadcast.onAir && broadcast.yielded && (
          <div className="flex items-center gap-3 px-3 h-8 bg-logic-lcd-amber/10 border-b border-logic-lcd-amber/30 text-xs text-logic-lcd-amber animate-[fadeIn_200ms_ease-out]">
            <Radio size={13} />
            <span className="flex-1 truncate">O show está sendo transmitido por outra aba deste computador. Esta aba não envia nada para músicos e teleprompter.</span>
            <button className="px-2 h-6 rounded bg-logic-lcd-amber text-black font-semibold hover:brightness-110 transition" onClick={broadcast.takeOver}>
              Transmitir daqui
            </button>
          </div>
        )}

        {/* playlist, timeline, mixer, pads e o painel do Modo Show: todos montados, a troca do
            Modo Show só muda o que está à vista (ShowWorkspace, acima) */}
        <ShowWorkspace showName={broadcast.showName} openAiSeparator={openAiSeparator} />
        <ContextMenu />
        {/* Avisos do canto (Separar stems, Recriar metrônomo...) numa pilha: antes cada um era
            desenhado no mesmo lugar e um escondia o outro (a separação parecia não fazer nada). */}
        <div className="fixed bottom-4 right-4 z-[120] flex flex-col-reverse gap-2 pointer-events-none">
          <StemSplitStatus />
          <ClickStatus />
          <VolumeControlStatus />
        </div>
        {/* janela de sons do click: fora da pilha do canto, que ignora o mouse */}
        <ClickSoundChooser />
        <BounceDialog />
        <ShowPdfHost />
        <ShowManagerDialog open={showManagerOpen} onClose={() => setShowManagerOpen(false)} broadcast={broadcast} />
        {/* fica aqui (e não na barra de menu) para abrir também no Modo Show */}
        <AudioDeviceDialog open={audioDeviceDialogOpen} onClose={() => useStore.getState().setAudioDeviceDialogOpen(false)} />
        <ProjectDialogsHost />
        <KeyCommandsDialog />
        {localOpen && <LocalNetworkDialog local={local} referenceSync={referenceSync} onClose={() => setLocalOpen(false)} />}
        {prompterOpen && (
          <PrompterDialog
            broadcast={broadcast}
            lyricSongs={lyricsSync.songsInProject}
            referenceSync={referenceSync}
            onClose={() => setPrompterOpen(false)}
            onOpenShowManager={() => { setPrompterOpen(false); setShowManagerOpen(true); }}
          />
        )}
        <AiStemSeparatorDialog
          open={aiSeparatorOpen}
          onClose={() => setAiSeparatorOpen(false)}
        />
        <MissingAudioDialog />
        <UnsavedChangesDialog />
        <ImportDuplicateDialog />
        <MidiImportDialog />
        <RouteReviewDialog />
        <UserGroupDialog />
        <VolumeControlDialog />
      </div>
    </ErrorBoundary>
  );
}

export default App;
