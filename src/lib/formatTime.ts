/**
 * Tempo de música e de show como a playlist mostra: "3:07", "12:40", "1:05:09" (segundos
 * arredondados). Sem React e sem store: a playlist, o Modo Show e o PDF do show usam o mesmo.
 */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}` : `${m}:${s.toString().padStart(2, '0')}`;
}
