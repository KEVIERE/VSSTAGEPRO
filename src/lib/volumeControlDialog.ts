// Abre a janela do Controle de volume (botão direito na trilha e menu Editar). Só avisa a janela:
// quem mede é o trackLevelAnalyzer e quem aplica o ganho é o store.

export type VolumeControlRequest = { trackId?: string };

const listeners = new Set<(r: VolumeControlRequest | null) => void>();

export function openVolumeControl(req: VolumeControlRequest = {}): void {
  listeners.forEach((f) => f(req));
}

export function closeVolumeControl(): void {
  listeners.forEach((f) => f(null));
}

export function onVolumeControl(fn: (r: VolumeControlRequest | null) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
