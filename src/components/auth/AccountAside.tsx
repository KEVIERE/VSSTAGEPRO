// Painel ao lado do formulário de entrar e criar conta: lembra o que o programa faz e, ao criar
// conta, o tempo do teste grátis no visor. Estilos em index.css (access-aside).
import VsLogo from '@/components/VsLogo';
import SegmentDisplay from '@/components/SegmentDisplay';

const POINTS = [
  'VS multipista com mixer, click e pads',
  'A IA cria o VS do seu MP3 ou WAV',
  'Marcadores de região automáticos',
  'Letra automática no teleprompter',
  'Letra e cifra no celular da banda',
  'Maestro que fala as entradas do show',
];

export default function AccountAside({ trial = false }: { trial?: boolean }) {
  return (
    <>
      <div className="flex items-center gap-3">
        <VsLogo size={44} />
        <span className="vs-brand text-[1.15rem] text-[#e7e2d6]">VS Stage Pro</span>
      </div>

      <p className="font-stage font-bold text-[2.05rem] leading-[1.02] tracking-[-0.01em] text-[#f1ecdf] mt-auto">
        Uma timeline por música. <span className="text-[#a7a297]">Todo o show na sua mão.</span>
      </p>

      <ul className="mt-5 space-y-2.5">
        {POINTS.map((t) => (
          <li key={t} className="flex items-center gap-3 text-[0.86rem] text-[#c9c4b8]">
            <span className="console-led is-on-green shrink-0" /> {t}
          </li>
        ))}
      </ul>

      {trial ? (
        <div className="console-bezel mt-auto">
          <div className="console-display px-4 py-3 flex items-center justify-between gap-4">
            <div>
              <p className="console-legend uppercase tracking-[0.12em] text-[#e7e2d6]">Teste grátis</p>
              <p className="console-legend uppercase tracking-[0.12em] mt-1.5 text-[#8a867d]">Sem cartão</p>
            </div>
            <SegmentDisplay text="48:00" className="h-9 text-logic-lcd-green" />
          </div>
        </div>
      ) : <span className="mt-auto" aria-hidden="true" />}
    </>
  );
}
