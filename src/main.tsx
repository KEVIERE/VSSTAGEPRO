import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import './sw';
import { applySkin, savedSkin } from './lib/skins';
import { applyPerfMode } from './lib/perfMode';
import { watchStuckDrags } from './lib/stuckDragGuard';
// Controle de volume com limitador: o áudio de cada clipe segue a marca dele (Desfazer, voltar ao
// original, abrir projeto), e os originais vão junto no arquivo do projeto.
import './lib/volumeVariants';

// Veste a skin escolhida antes de desenhar, para a tela não piscar na padrão.
applySkin(savedSkin());
// Modo leve (versão Intel, ou escolhido em Visualizar): menos efeitos de desenho desde o começo.
applyPerfMode();
// Soltou o botão e o aviso se perdeu: o arraste acaba em vez de seguir o mouse.
watchStuckDrags(window);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
