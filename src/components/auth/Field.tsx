import type { LucideIcon } from 'lucide-react';

// Campo rebaixado no painel de aço, com o ícone à esquerda (acende âmbar ao digitar).
// Estilos em index.css (access-input / access-field).
export default function Field({ icon: Icon, className = '', ...props }: { icon: LucideIcon } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="access-input relative">
      <Icon size={15} className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
      <input {...props} className={`access-field ${className}`} />
    </div>
  );
}
