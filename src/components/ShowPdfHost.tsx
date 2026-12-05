import { useSyncExternalStore } from 'react';
import { closeShowPdf, showPdfRequest, subscribeShowPdf } from '@/lib/showPdfExport';
// Importada direto, como as outras janelas do editor: um pedaço carregado só na hora falharia com
// o site atualizado (pedaço antigo apagado) ou sem internet e derrubaria o editor inteiro.
import ShowPdfDialog from '@/components/ShowPdfDialog';

/** Abre a janela "Exportar PDF do show" quando o menu Arquivo, o menu de shows ou o atalho pedem. */
export default function ShowPdfHost() {
  const req = useSyncExternalStore(subscribeShowPdf, showPdfRequest, () => null);
  if (!req) return null;
  return <ShowPdfDialog key={req.seq} showId={req.showId} onClose={closeShowPdf} />;
}
