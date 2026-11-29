// Termos de Uso e Política de Privacidade do VS Stage Pro (/termos e /privacidade).
// O Google pede a Política de Privacidade para mostrar o nome do VS Stage na tela de login.
// Ao mudar o texto de forma relevante, troque UPDATED e TERMS_VERSION (src/lib/legal.ts).
import { useEffect, type ReactNode } from 'react';
import VsLogo from '@/components/VsLogo';

const UPDATED = '29 de novembro de 2026';
const CONTACT = 'contato@vsstagepro.com.br';

type Doc = 'termos' | 'privacidade';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="font-stage font-bold text-[1.35rem] text-logic-text tracking-[-0.01em]">{title}</h2>
      <div className="space-y-3 text-[0.95rem] leading-relaxed text-logic-text-dim">{children}</div>
    </section>
  );
}

const Mail = () => <a href={`mailto:${CONTACT}`} className="text-logic-lcd-amber underline underline-offset-2">{CONTACT}</a>;

function Terms() {
  return (
    <>
      <Section title="1. O que é o VS Stage Pro">
        <p>O VS Stage Pro é um programa de VS multipista para Mac e Windows, usado por ministérios de louvor, bandas e músicos para tocar faixas, click e guia ao vivo. Junto com o programa existem recursos online, como a área do músico no celular, o controle remoto e o teleprompter.</p>
        <p>Ao criar uma conta ou usar o programa, você aceita estes Termos de Uso e a Política de Privacidade.</p>
      </Section>
      <Section title="2. Conta">
        <p>Para usar o programa você precisa de uma conta, criada com e-mail e senha ou com o Google. Você é responsável por manter seus dados corretos e sua senha em segredo.</p>
        <p>Cada conta é pessoal. Ela pode ficar aberta em um computador por vez; ao entrar em outro computador, o anterior é desconectado.</p>
      </Section>
      <Section title="3. Teste grátis">
        <p>Toda conta nova tem um teste grátis de 48 horas, que começa na primeira vez que você abre o programa. O teste é um por pessoa. Criar contas repetidas para ganhar novos testes não é permitido e pode levar ao bloqueio das contas.</p>
      </Section>
      <Section title="4. Assinatura e pagamento">
        <p>Depois do teste, o uso continua com uma assinatura mensal ou anual. O pagamento é feito por PIX ou cartão na página segura da InfinitePay. Não guardamos os dados do seu cartão.</p>
        <p>A assinatura vale pelo período pago. A renovação é feita com um novo pagamento, e avisamos antes do vencimento. Se a assinatura não for renovada, o programa deixa de abrir os shows até um novo pagamento.</p>
        <p>Você pode desistir da compra em até 7 dias após o pagamento, como garante o Código de Defesa do Consumidor. Para isso, escreva para <Mail />.</p>
      </Section>
      <Section title="5. Uso permitido">
        <p>Você pode usar o programa nos seus ensaios, cultos, eventos e apresentações. Não é permitido copiar, revender, modificar, quebrar as travas de licença ou distribuir o programa, nem usar os recursos online para prejudicar o serviço ou outras pessoas.</p>
      </Section>
      <Section title="6. Suas músicas e conteúdos">
        <p>As músicas, faixas e arquivos que você usa no programa continuam sendo seus, e você é responsável por ter o direito de usá-los. Seus arquivos de áudio ficam no seu computador. Os recursos online só recebem o necessário para funcionar, como as letras e o áudio enviados ao teleprompter, que são apagados depois.</p>
      </Section>
      <Section title="7. Disponibilidade">
        <p>Trabalhamos para o programa funcionar bem no palco, inclusive sem internet por um tempo depois da última conferência da conta. Mesmo assim, não garantimos que ele funcione sem nenhuma falha em todos os computadores. Recomendamos testar o show antes de cada apresentação.</p>
      </Section>
      <Section title="8. Encerramento">
        <p>Você pode pedir o encerramento da sua conta a qualquer momento pelo e-mail <Mail />. Podemos suspender contas que descumprirem estes termos.</p>
      </Section>
      <Section title="9. Mudanças nestes termos">
        <p>Podemos atualizar estes termos. Quando a mudança for importante, avisaremos pelo programa ou por e-mail.</p>
      </Section>
      <Section title="10. Contato">
        <p>Dúvidas sobre estes termos: <Mail />.</p>
      </Section>
    </>
  );
}

function Privacy() {
  return (
    <>
      <Section title="1. Quem cuida dos seus dados">
        <p>Esta política explica quais dados o VS Stage Pro coleta, por que coleta e quais são os seus direitos, de acordo com a Lei Geral de Proteção de Dados (Lei 13.709/2018, LGPD). Para qualquer assunto sobre seus dados, escreva para <Mail />.</p>
      </Section>
      <Section title="2. Dados que coletamos">
        <p><strong className="text-logic-text">Conta:</strong> nome, telefone, e-mail e senha. A senha é guardada cifrada pelo serviço de login, e nem nós conseguimos lê-la. Se você entra com o Google, recebemos do Google seu nome, e-mail e foto de perfil.</p>
        <p><strong className="text-logic-text">Assinatura:</strong> plano, datas e situação do pagamento. Para gerar a cobrança, o CPF ou CNPJ de quem paga é enviado à InfinitePay. Os dados do cartão ficam só com a InfinitePay.</p>
        <p><strong className="text-logic-text">Computador:</strong> um código que identifica o computador (gerado a partir do equipamento), o sistema, a versão do programa e sinais de funcionamento. Usamos isso para manter a conta em um computador por vez, conferir a licença e encontrar erros.</p>
        <p><strong className="text-logic-text">Site:</strong> no site usamos o Pixel da Meta para medir os anúncios (visitas, cliques em baixar, cadastros e compras). O Pixel não roda dentro do programa.</p>
        <p><strong className="text-logic-text">Seus arquivos:</strong> as músicas e faixas ficam no seu computador. Os recursos online, como o teleprompter, recebem só o necessário e apagam o conteúdo depois do uso.</p>
      </Section>
      <Section title="3. Para que usamos">
        <p>Para criar e proteger sua conta, liberar o teste e a assinatura, cobrar, dar suporte, avisar sobre vencimentos e novidades do programa, corrigir erros e evitar fraudes, como contas repetidas para ganhar novos testes.</p>
        <p>Você pode parar de receber mensagens de novidades a qualquer momento, pelo link de descadastro no e-mail ou pedindo pelo contato.</p>
      </Section>
      <Section title="4. Com quem compartilhamos">
        <p>Não vendemos seus dados. Usamos empresas que nos ajudam a prestar o serviço, e cada uma recebe só o necessário:</p>
        <ul className="list-disc pl-5 space-y-1.5">
          <li>Supabase: banco de dados e login.</li>
          <li>Google: login com a conta Google, quando você escolhe essa opção.</li>
          <li>InfinitePay: pagamentos por PIX e cartão.</li>
          <li>Meta: Pixel de medição dos anúncios, só no site.</li>
          <li>Hostinger: servidor do site e dos instaladores.</li>
          <li>Resend e Twilio: envio de e-mails e mensagens de WhatsApp.</li>
        </ul>
        <p>Também podemos informar dados quando a lei ou uma autoridade exigir.</p>
      </Section>
      <Section title="5. Por quanto tempo guardamos">
        <p>Guardamos os dados enquanto sua conta existir. Se você pedir o encerramento, apagamos os dados da conta, exceto os que a lei manda guardar, como os registros de pagamento.</p>
      </Section>
      <Section title="6. Seus direitos">
        <p>Você pode pedir para ver, corrigir, levar para outro serviço ou apagar seus dados, saber com quem foram compartilhados e retirar consentimentos. Basta escrever para <Mail />.</p>
      </Section>
      <Section title="7. Segurança">
        <p>Usamos conexões cifradas, senhas cifradas e controle de acesso aos dados. Nenhum sistema é totalmente imune a falhas; se acontecer algum incidente que afete você, avisaremos.</p>
      </Section>
      <Section title="8. Mudanças nesta política">
        <p>Podemos atualizar esta política. Quando a mudança for importante, avisaremos pelo programa ou por e-mail.</p>
      </Section>
    </>
  );
}

export default function LegalPage({ doc }: { doc: Doc }) {
  useEffect(() => {
    window.scrollTo(0, 0);
    document.title = doc === 'termos' ? 'Termos de Uso · VS Stage Pro' : 'Política de Privacidade · VS Stage Pro';
  }, [doc]);
  const tab = (d: Doc, label: string) => (
    <a href={`/${d}`} className={`console-key h-9 px-4 text-[0.95rem] flex items-center ${doc === d ? 'is-lit-amber' : ''}`}>{label}</a>
  );
  return (
    <div className="min-h-screen bg-black text-logic-text">
      <header className="sticky top-0 z-10 bg-black/85 backdrop-blur border-b border-white/10">
        <div className="max-w-3xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
          <a href="/" className="flex items-center gap-2.5">
            <VsLogo size={24} />
            <span className="vs-brand text-sm text-white">VS Stage Pro</span>
          </a>
          <nav className="console-well flex gap-1 p-1 rounded-md">
            {tab('termos', 'Termos')}
            {tab('privacidade', 'Privacidade')}
          </nav>
        </div>
      </header>
      <main className="max-w-3xl mx-auto px-4 py-10 sm:py-14">
        <h1 className="font-stage font-bold text-[2.2rem] sm:text-[2.6rem] leading-tight text-logic-text">
          {doc === 'termos' ? 'Termos de Uso' : 'Política de Privacidade'}
        </h1>
        <p className="console-legend uppercase tracking-[0.12em] mt-2 mb-10">Atualizado em {UPDATED}</p>
        <div className="space-y-9">{doc === 'termos' ? <Terms /> : <Privacy />}</div>
      </main>
      <footer className="border-t border-white/10 py-8 text-center text-xs text-logic-text-muted">
        VS Stage Pro · <a href={`mailto:${CONTACT}`} className="hover:text-logic-text">{CONTACT}</a>
      </footer>
    </div>
  );
}
