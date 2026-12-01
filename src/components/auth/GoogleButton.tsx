// Botão "Continuar com o Google" no padrão da marca do Google: fundo branco liso, "G" colorido
// oficial à esquerda e texto escuro no meio. O mesmo botão entra e cria conta, por isso o texto é
// um só nas duas telas. Fica no topo do formulário, acima do e-mail.
// Estilos em index.css (access-google, access-divider).
import { Loader2 } from 'lucide-react';

export function GoogleMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

export default function GoogleButton({ label = 'Continuar com o Google', loading = false, className = '', ...rest }: {
  label?: string;
  loading?: boolean;
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" aria-busy={loading || undefined} {...rest} className={`access-google ${className}`}>
      <span className="access-google-mark">
        {loading ? <Loader2 size={20} className="animate-spin text-[#5f6368]" /> : <GoogleMark size={20} />}
      </span>
      <span className="access-google-label">{loading ? 'Abrindo o Google...' : label}</span>
    </button>
  );
}

/** Esperando a pessoa terminar no navegador (programa de computador). */
export function GoogleWaiting({ onCancel }: { onCancel: () => void }) {
  return (
    <div className="access-google-wait" role="status">
      <span className="flex items-center gap-3 text-left min-w-0">
        <Loader2 size={18} className="animate-spin text-logic-lcd-amber shrink-0" />
        Termine no navegador. O VS Stage volta sozinho.
      </span>
      <button type="button" onClick={onCancel} className="access-link shrink-0 underline underline-offset-2">Cancelar</button>
    </div>
  );
}

/** Linha "ou com e-mail" entre o Google e o formulário. */
export function OrDivider({ children = 'ou com e-mail' }: { children?: React.ReactNode }) {
  return (
    <div className="access-divider" role="separator">
      <span>{children}</span>
    </div>
  );
}
