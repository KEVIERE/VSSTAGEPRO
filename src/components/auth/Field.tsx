import type { LucideIcon } from 'lucide-react';

// Campo rebaixado no painel de aço, com o ícone à esquerda (acende âmbar ao digitar) e o rótulo
// impresso em cima. Estilos em index.css (access-label / access-input / access-field).
export default function Field({ icon: Icon, label, className = '', children, ...props }: {
  icon: LucideIcon;
  label?: string;
  /** Botão dentro do campo, à direita (mostrar a senha, limpar o código). */
  children?: React.ReactNode;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'children'>) {
  const input = (
    <span className="access-input relative block">
      <Icon size={16} className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
      <input {...props} className={`access-field ${children ? 'pr-10' : ''} ${className}`} />
      {children}
    </span>
  );
  if (!label) return input;
  return (
    <label className="block min-w-0">
      <span className="access-label">{label}</span>
      {input}
    </label>
  );
}
