// Metrônomo de pêndulo, no mesmo traço dos ícones do programa (lucide): botão "Contagem no click".
export default function MetronomeIcon({ size = 12, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9.2 3h5.6l4.7 18H4.5z" />
      <path d="M4.5 21h15" />
      <path d="M12 17.5 15.6 6.5" />
      <path d="M12.6 12.2h3" />
      <path d="M7.5 17.5h9" />
    </svg>
  );
}
