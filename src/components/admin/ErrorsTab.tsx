import { Fragment, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { friendlyError } from '@/lib/friendlyError';
import { adminApi, num } from '@/components/admin/adminApi';
import type { AppErrorRow } from '@/components/admin/adminApi';
import { btnGhost, Empty, ErrorBox, Kpi, Loading, Panel, PeriodPicker } from '@/components/admin/ui';

// Problemas que o programa mandou do computador dos clientes: criação do VS que falhou, som mudo, engasgo,
// Play lento, volume sem efeito, quedas e o programa que fechou sozinho. Cada linha traz o computador (sistema, processador, memória, disco livre).

const KIND_LABELS: Record<string, string> = {
  separacao: 'Criar VS com IA falhou',
  separacao_avancado: 'Avançado voltou ao Padrão',
  som_travado: 'Som travou e voltou sozinho',
  som_mudo: 'Tocou sem som',
  play_lento: 'Play demorou para sair som',
  engasgo: 'Som engasgou',
  disco_atrasado: 'Faixas esperando o disco',
  aviso_tocando: 'Aviso na tela tocando',
  reprodutor_caiu: 'Reprodutor de faixa caiu',
  volume_sem_efeito: 'Volume não mudou o som',
  erro_saida_som: 'Saída de som deu erro',
  erro_tela: 'Erro na tela',
  queda_processo: 'Parte do programa caiu',
  fechou_sozinho: 'Programa fechou sozinho',
  erro_principal: 'Erro no processo principal',
};
const QUALITY_LABELS: Record<string, string> = { padrao: 'Padrão', avancado: 'Avançado', playback: 'Playback' };
const SYSTEM_LABELS: Record<string, string> = { win32: 'Windows', darwin: 'Mac', linux: 'Linux' };

function when(iso: string) {
  return new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function computer(r: AppErrorRow) {
  const m = r.detail.machine;
  if (!m) return '—';
  const system = SYSTEM_LABELS[m.platform ?? ''] ?? m.platform ?? '';
  const parts = [
    `${system}${m.arch ? ` ${m.arch}` : ''}`,
    m.cpu,
    m.ramGb ? `${m.ramGb} GB${m.freeRamGb !== undefined ? ` (${String(m.freeRamGb).replace('.', ',')} livres)` : ''}` : null,
    m.freeDiskGb !== null && m.freeDiskGb !== undefined ? `disco livre ${String(m.freeDiskGb).replace('.', ',')} GB` : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

function song(r: AppErrorRow) {
  const d = r.detail;
  const parts = [
    d.quality ? QUALITY_LABELS[d.quality] ?? d.quality : null,
    d.durationSec ? `${Math.floor(d.durationSec / 60)}:${String(d.durationSec % 60).padStart(2, '0')}` : null,
    d.fileType ? `${d.fileType.toUpperCase()}${d.fileMb ? ` ${d.fileMb} MB` : ''}` : null,
  ];
  return parts.filter(Boolean).join(' · ') || '—';
}

export default function ErrorsTab() {
  const [days, setDays] = useState(30);
  const [rows, setRows] = useState<AppErrorRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);

  const load = async (d = days) => {
    setLoading(true);
    setError(null);
    try { setRows(await adminApi.appErrors(d)); } catch (e) { setError(friendlyError((e as Error).message)); } finally { setLoading(false); }
  };
  useEffect(() => { load(days); }, [days]); // eslint-disable-line react-hooks/exhaustive-deps

  const stats = useMemo(() => {
    const failed = rows.filter((r) => r.kind === 'separacao');
    return {
      failed: failed.length,
      accounts: new Set(failed.map((r) => r.email ?? '')).size,
      windows: failed.filter((r) => r.detail.machine?.platform === 'win32').length,
      fellBack: rows.filter((r) => r.kind === 'separacao_avancado').length,
    };
  }, [rows]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-lg font-semibold">Erros do programa</h2>
          <p className="text-xs text-logic-text-dim">O que falhou no computador dos clientes, com os dados do computador. Clique numa linha para ver a mensagem inteira.</p>
        </div>
        <div className="flex items-center gap-2">
          <PeriodPicker value={days} onChange={setDays} />
          <button type="button" className={btnGhost} onClick={() => load()} aria-label="Atualizar">
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {error && <ErrorBox text={error} />}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi label="VS que falharam" value={num(stats.failed)} accent={stats.failed ? 'text-logic-lcd-red' : undefined} />
        <Kpi label="Contas afetadas" value={num(stats.accounts)} />
        <Kpi label="Falhas no Windows" value={num(stats.windows)} />
        <Kpi label="Avançado voltou ao Padrão" value={num(stats.fellBack)} />
      </div>

      <Panel>
        {loading && rows.length === 0 ? <Loading /> : rows.length === 0 ? <Empty text="Nenhum erro neste período." /> : (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-2xs uppercase tracking-wider text-logic-text-muted border-b border-logic-border">
                <th className="px-4 py-2.5 font-semibold">Quando</th>
                <th className="px-3 py-2.5 font-semibold">O quê</th>
                <th className="px-3 py-2.5 font-semibold">Conta</th>
                <th className="px-3 py-2.5 font-semibold">Música</th>
                <th className="px-3 py-2.5 font-semibold">Computador</th>
                <th className="px-4 py-2.5 font-semibold">Versão</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-logic-border/60">
              {rows.map((r) => (
                <Fragment key={r.id}>
                  <tr className="cursor-pointer hover:bg-logic-bg-elevated/40" onClick={() => setOpen(open === r.id ? null : r.id)}>
                    <td className="px-4 py-2.5 tabular-nums text-logic-text-dim whitespace-nowrap">{when(r.created_at)}</td>
                    <td className={`px-3 py-2.5 font-medium whitespace-nowrap ${r.kind === 'separacao' ? 'text-logic-lcd-red' : 'text-logic-lcd-amber'}`}>{KIND_LABELS[r.kind] ?? r.kind}</td>
                    <td className="px-3 py-2.5">{r.email ?? '—'}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">{song(r)}</td>
                    <td className="px-3 py-2.5 text-logic-text-dim">{computer(r)}</td>
                    <td className="px-4 py-2.5 tabular-nums text-logic-text-dim">{r.detail.machine?.appVersion || '—'}</td>
                  </tr>
                  {open === r.id && (
                    <tr className="bg-logic-bg-deep/60">
                      <td colSpan={6} className="px-4 py-3">
                        <pre className="whitespace-pre-wrap break-words font-mono text-2xs text-logic-text leading-relaxed">{r.message}</pre>
                        {r.detail.machine?.os && <p className="mt-2 text-2xs text-logic-text-muted">Sistema: {r.detail.machine.os} · {r.detail.machine.threads} núcleos</p>}
                        {r.kind === 'som_travado' && (
                          <p className="mt-1 text-2xs text-logic-text-muted">
                            {r.detail.playing ? 'Estava tocando. ' : 'Estava parado. '}
                            {typeof r.detail.secondsSinceAi === 'number' ? `Criou um VS com IA ${Math.round(r.detail.secondsSinceAi / 60)} min antes.` : 'Não criou VS com IA desde que abriu o programa.'}
                          </p>
                        )}
                        {r.kind !== 'separacao' && r.kind !== 'separacao_avancado' && r.kind !== 'som_travado' && (
                          <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-2xs text-logic-text-muted">{JSON.stringify({ ...r.detail, machine: undefined }, null, 1)}</pre>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}
