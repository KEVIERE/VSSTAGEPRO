import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AudioWaveform,
  CheckCircle2,
  Clock,
  FileAudio,
  Loader2,
  Music,
  Plus,
  Sparkles,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import { decodeFile } from '@/lib/audioDecoder';
import { reportAppError } from '@/lib/appErrorReport';
import {
  ADVANCED_MAX_SEC,
  SEPARATION_CANCELLED,
  cancelStemSeparation,
  separateSongToVS,
  type StemSeparationProgress,
} from '@/lib/stemSeparator';

import type { SeparationCheck } from '@/lib/appErrorReport';
import { computerLabel, estimateSeconds, runningTimeLine, heavyWarning, modeLabel, readHistory, recommendMode, rememberSeparation, slowAdvice, timeLabel, type ComputerSpeed } from '@/lib/separationTime';

type Quality = 'playback' | 'padrao' | 'avancado';
const QUALITY_KEY = 'vs-separacao-modo';
function savedQuality(): Quality {
  try {
    const v = localStorage.getItem(QUALITY_KEY);
    return v === 'avancado' || v === 'playback' ? v : 'padrao';
  } catch { return 'padrao'; }
}

interface AiStemSeparatorDialogProps {
  open: boolean;
  onClose: () => void;
}

export default function AiStemSeparatorDialog({ open, onClose }: AiStemSeparatorDialogProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [songName, setSongName] = useState('');
  const [includeClick, setIncludeClick] = useState(true);
  const [beatsPerBar, setBeatsPerBar] = useState<4 | 3 | 6>(4);
  const [quality, setQualityState] = useState<Quality>(savedQuality);
  // modo Avançado: se este programa tem, e se o modelo já foi baixado
  const [advanced, setAdvanced] = useState<{ available: boolean; ready: boolean; bytes: number } | null>(null);
  const mode: Quality = quality === 'avancado' && !advanced?.available ? 'padrao' : quality;
  // Quanto leva neste computador: a medida dele, a duração da música e o que já foi criado aqui
  const [speed, setSpeed] = useState<ComputerSpeed | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const [durationSec, setDurationSec] = useState(0);
  const history = useMemo(() => (open ? readHistory() : {}), [open]);
  // sem a duração lida, vale uma música de 4 min
  const shownDuration = durationSec || 240;
  // música longa demais para o Avançado sai no Padrão
  const tooLong = durationSec > ADVANCED_MAX_SEC;
  const secondsFor = (q: Quality) => estimateSeconds(q === 'avancado' && tooLong ? 'padrao' : q, shownDuration, speed, history);
  const hasEstimate = (['playback', 'padrao', 'avancado'] as const).some((q) => secondsFor(q) !== null);
  // o melhor modo para este computador e o aviso quando a escolha pesa demais para ele
  const recommended = recommendMode(secondsFor, speed, !!advanced?.available);
  const heavy = heavyWarning(mode, recommended, secondsFor, speed);
  const advice = heavy ? null : slowAdvice(mode === 'avancado' && tooLong ? 'padrao' : mode, secondsFor(mode));
  // Disco livre e memória para o modo escolhido (separationCheck.js): sem espaço não começa
  const [check, setCheck] = useState<SeparationCheck | null>(null);
  useEffect(() => {
    setCheck(null);
    const ask = window.vsDesktop?.separationCheck;
    if (!open || !ask) return;
    let alive = true;
    void ask(mode === 'avancado' && tooLong ? 'padrao' : mode, durationSec).then((c) => { if (alive) setCheck(c); }).catch(() => {});
    return () => { alive = false; };
  }, [open, mode, durationSec, tooLong]);
  const setQuality = (q: Quality) => {
    setQualityState(q);
    try { localStorage.setItem(QUALITY_KEY, q); } catch { /* sem armazenamento: vale só agora */ }
  };
  useEffect(() => {
    setDurationSec(0);
    if (!file) return;
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => { if (Number.isFinite(audio.duration)) setDurationSec(audio.duration); };
    audio.src = url;
    return () => { audio.onloadedmetadata = null; audio.removeAttribute('src'); URL.revokeObjectURL(url); };
  }, [file]);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const ask = window.vsDesktop?.separationSpeed;
    if (ask) {
      setMeasuring(true);
      void ask().then((s) => { if (alive) setSpeed(s); }).catch(() => {}).finally(() => { if (alive) setMeasuring(false); });
    }
    void window.vsDesktop?.advancedSeparationStatus?.().then((s) => { if (alive) setAdvanced(s); }).catch(() => {});
    return () => { alive = false; };
  }, [open]);


  const [busy, setBusy] = useState(false);
  // última etapa da criação (vai no aviso de VS que não terminou)
  const lastStepRef = useRef<string | null>(null);
  // Criando: quando começou e o tempo que a tela prometia para o modo escolhido
  const [run, setRun] = useState<{ startedAt: number; estimate: number | null } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!busy || !run) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [busy, run]);
  const runLine = busy && run ? runningTimeLine(run.estimate, (nowMs - run.startedAt) / 1000) : null;
  const [progress, setProgress] = useState<StemSeparationProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Cancelado pela pessoa: o resultado da separação que estava rodando é descartado.
  const cancelRef = useRef(false);
  const [cancelling, setCancelling] = useState(false);
  const closeTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!open) {
      setFile(null);
      setSongName('');
      setBusy(false);
      setProgress(null);
      setError(null);
      setCancelling(false);
      cancelRef.current = true;
    }
  }, [open]);

  useEffect(() => () => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
  }, []);

  // Cancelar vale em qualquer momento: antes de começar, durante a IA ou na montagem do VS.
  const handleCancel = useCallback(() => {
    cancelRef.current = true;
    if (!busy) { onClose(); return; }
    setCancelling(true);
    void cancelStemSeparation();
  }, [busy, onClose]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); handleCancel(); }
    };
    if (open) window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, handleCancel]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    if (!selected) return;
    setFile(selected);
    const defaultName = selected.name.replace(/\.[^/.]+$/, '').trim();
    setSongName(defaultName);
    setError(null);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    if (busy) return;
    const dropped = e.dataTransfer.files?.[0];
    if (dropped && /\.(mp3|wav|m4a|aac|ogg|flac|aif|aiff)$/i.test(dropped.name)) {
      setFile(dropped);
      const defaultName = dropped.name.replace(/\.[^/.]+$/, '').trim();
      setSongName(defaultName);
      setError(null);
    }
  };

  const handleStartSeparation = async () => {
    if (!file) return;
    cancelRef.current = false;
    setCancelling(false);
    setError(null);
    const now = await window.vsDesktop?.separationCheck?.(mode === 'avancado' && tooLong ? 'padrao' : mode, durationSec).catch(() => null);
    if (now) setCheck(now);
    if (now?.block) { setError(now.block); return; }
    setBusy(true);
    // a estimativa continua na tela enquanto cria: guardada agora, com o relógio andando
    setRun({ startedAt: Date.now(), estimate: secondsFor(mode) });
    setNowMs(Date.now());
    lastStepRef.current = 'Lendo o arquivo de áudio';

    const startedAt = performance.now();
    try {
      // 1. Decodifica áudio original
      setProgress({
        step: 'analyzing',
        message: 'Lendo e decodificando arquivo de áudio...',
        percent: 5,
      });

      const decoded = await decodeFile(file);
      if (cancelRef.current) throw new Error(SEPARATION_CANCELLED);

      // 2. Separa stems e cria o VS via Demucs v4
      const made = await separateSongToVS(
        decoded.audioBuffer,
        file,
        {
          includeClick,
          beatsPerBar,
          songName: songName.trim() || undefined,
          quality: mode,
        },
        (p) => { lastStepRef.current = p.message; if (!cancelRef.current) setProgress(p); },
        () => cancelRef.current
      );
      if (cancelRef.current) { onClose(); return; }
      // o tempo de verdade, para a próxima estimativa (não conta o Avançado que voltou ao Padrão nem a vez em que
      // o motor ou o modelo ainda ia baixar)
      const ready = hasEstimate && (mode !== 'avancado' || advanced?.ready);
      if (made.mode === mode && ready) rememberSeparation(mode, (performance.now() - startedAt) / 1000, made.duration);

      // Finaliza e fecha modal
      closeTimer.current = window.setTimeout(() => {
        onClose();
      }, 700);
    } catch (err) {
      const cancelled = cancelRef.current || (err instanceof Error && err.message === SEPARATION_CANCELLED);
      if (cancelled) {
        // Cancelou de propósito: fecha sem mensagem de erro nem VS pela metade.
        setBusy(false);
        setProgress(null);
        setCancelling(false);
        onClose();
        return;
      }
      console.error('[AiStemSeparator] erro', err);
      // VS que não terminou de criar: em qualquer etapa (a da IA já avisou com a mesma mensagem e não repete)
      {
        const msg = err instanceof Error ? err.message : String(err);
        reportAppError('separacao', msg, { modo: mode, etapa: lastStepRef.current, duracaoS: Math.round(durationSec), pilha: err instanceof Error ? String(err.stack ?? '').slice(0, 1200) : null }, msg);
      }
      const why = err instanceof Error ? err.message : 'Falha ao processar o áudio.';
      // separateSongToVS já mandou o erro do motor de IA para o painel de administração
      setError(window.vsDesktop?.separateStemsLocal ? `${why}\n\nO erro foi enviado para o suporte do VS Stage, junto com os dados deste computador.` : why);
      setBusy(false);
      setCancelling(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[250] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-[fadeIn_150ms_ease-out]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Criar VS com IA"
        className="w-full max-w-lg max-h-[calc(100vh-2rem)] bg-[#121319] border border-white/15 rounded-2xl shadow-2xl overflow-hidden flex flex-col"
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
      >
        {/* Topo / Header */}
        <div className="shrink-0 flex items-center justify-between px-5 h-12 border-b border-white/10 bg-white/[0.02]">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-lg bg-logic-lcd-green/20 text-logic-lcd-green flex items-center justify-center font-bold">
              <Sparkles size={14} />
            </div>
            <span className="font-bold text-sm text-white">Criar VS com IA a partir de Música</span>
          </div>

          <button
            onClick={handleCancel}
            disabled={cancelling}
            className="text-logic-text-muted hover:text-white p-1 rounded-lg transition disabled:opacity-40"
            title={busy ? 'Cancelar e parar a IA' : 'Fechar'}
          >
            <X size={16} />
          </button>
        </div>

        {/* Conteúdo */}
        <div className="p-6 space-y-5 min-h-0 overflow-y-auto">
          {error && (
            <div className="p-3 rounded-xl bg-logic-lcd-red/15 border border-logic-lcd-red/40 text-xs text-logic-lcd-red flex items-center gap-2">
              <AlertTriangle size={15} className="shrink-0" />
              <span className="whitespace-pre-line">{error}</span>
            </div>
          )}

          {/* Área de Seleção de Arquivo */}
          {!file ? (
            <div
              onClick={() => fileInputRef.current?.click()}
              className="border-2 border-dashed border-white/20 hover:border-logic-lcd-green/60 bg-white/[0.02] hover:bg-white/[0.04] rounded-2xl p-8 text-center cursor-pointer transition group flex flex-col items-center justify-center gap-3"
            >
              <div className="w-14 h-14 rounded-2xl bg-logic-lcd-green/10 text-logic-lcd-green flex items-center justify-center group-hover:scale-110 transition">
                <Upload size={24} />
              </div>

              <div>
                <p className="text-sm font-bold text-white mb-1">
                  Clique para escolher ou arraste uma música aqui
                </p>
                <p className="text-2xs text-logic-text-dim">
                  Compatível com MP3, WAV, M4A, FLAC, AAC, AIFF e OGG
                </p>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*"
                className="hidden"
                onChange={handleFileChange}
              />
            </div>
          ) : (
            <div className="p-4 rounded-xl bg-white/[0.04] border border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-logic-lcd-green/20 text-logic-lcd-green flex items-center justify-center shrink-0">
                  <FileAudio size={20} />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-white truncate">{file.name}</p>
                  <p className="text-[10px] text-logic-text-dim mt-0.5">
                    {(file.size / (1024 * 1024)).toFixed(1)} MB · Pronto para separação
                  </p>
                </div>
              </div>

              {!busy && (
                <button
                  type="button"
                  onClick={() => setFile(null)}
                  className="text-2xs text-logic-text-muted hover:text-white underline shrink-0 px-2 py-1"
                >
                  Trocar arquivo
                </button>
              )}
            </div>
          )}

          {/* Configurações da Música */}
          {file && !busy && (
            <div className="space-y-4 pt-1">
              <div>
                <label className="block text-2xs font-semibold text-logic-text-muted uppercase tracking-wider mb-1">
                  Nome da Música no Repertório
                </label>
                <input
                  type="text"
                  value={songName}
                  onChange={(e) => setSongName(e.target.value)}
                  placeholder="Nome da música..."
                  className="w-full bg-black/50 text-xs text-white px-3 h-9 rounded-xl border border-white/15 outline-none focus:border-logic-lcd-green transition"
                />
              </div>

              {/* Modo da separação */}
              <div role="radiogroup" aria-label="Modo da separação" className="grid grid-cols-3 gap-2">
                {([
                  ['playback', 'Playback', 'Mais leve', 'Só a voz separada do resto da música. Ideal para computador mais simples.'],
                  ['padrao', 'Padrão', 'Completo', 'Bateria inteira, baixo, violões ou guitarras, teclados, voz e outros.'],
                  ['avancado', 'Avançado', 'Mais instrumentos', 'Violão, guitarra, sanfona, piano, órgão, cordas, metais, sopros, percussão, backing e público, cada um na sua faixa. Bateria em peças.'],
                ] as const).map(([id, title, tag, text]) => {
                  const on = mode === id;
                  const off = id === 'avancado' && !advanced?.available;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      disabled={off}
                      onClick={() => setQuality(id)}
                      className={`text-left p-3 rounded-xl border transition flex flex-col gap-1 disabled:opacity-40 disabled:cursor-not-allowed ${
                        on ? 'bg-logic-lcd-green/15 border-logic-lcd-green/60' : 'bg-white/[0.02] border-white/10 hover:bg-white/[0.05]'
                      }`}
                    >
                      <span className="flex flex-col items-start gap-0.5">
                        {recommended === id && !off && (
                          <span className="mb-0.5 px-1.5 py-px rounded text-[9px] font-bold uppercase tracking-wider bg-logic-lcd-amber/20 text-logic-lcd-amber">Recomendado</span>
                        )}
                        <span className="flex items-center gap-2 text-xs font-bold text-white">
                          <span className={`w-2 h-2 rounded-full ${on ? 'bg-logic-lcd-green shadow-[0_0_6px_currentColor] text-logic-lcd-green' : 'bg-white/20'}`} />
                          {title}
                        </span>
                        <span className={`text-[10px] font-bold ${on ? 'text-logic-lcd-green' : 'text-logic-text-dim'}`}>{tag}</span>
                      </span>
                      <span className="text-[10px] leading-snug text-logic-text-dim">{off ? 'Não disponível nesta versão do programa.' : text}</span>
                      {!off && (secondsFor(id) !== null ? (
                        <span className={`mt-auto pt-1 text-[10px] font-bold tabular-nums ${slowAdvice(id, secondsFor(id)) ? 'text-logic-lcd-amber' : 'text-white'}`}>{timeLabel(secondsFor(id)!)}</span>
                      ) : measuring ? <span className="mt-auto pt-1 text-[10px] text-logic-text-dim">medindo este computador...</span> : null)}
                    </button>
                  );
                })}
              </div>
              {mode === 'avancado' && advanced && (
                <p className="text-[10px] leading-relaxed text-logic-text-dim -mt-1">
                  Entram só os instrumentos que a música tem. É mais demorado, ainda mais em computador Intel ou sem placa de vídeo, e vale para músicas de até {ADVANCED_MAX_SEC / 60} minutos.
                  {!advanced.ready && ` Na primeira vez baixa ${Math.round(advanced.bytes / 1e6)} MB, uma vez só.`}
                  {' '}Modelos: MVSep Mega 53 (ZFTurbo, licença MIT) e UVR Crowd (Aufr33, Ultimate Vocal Remover).
                </p>
              )}

              {hasEstimate && (
                <p className="text-[10px] leading-relaxed text-logic-text-dim -mt-1">
                  Tempo estimado para este computador{computerLabel(speed) ? ` (${computerLabel(speed)})` : ''}{durationSec ? '' : ', numa música de 4 min'}.
                  {tooLong && mode === 'avancado' && ' Esta música passa de 15 minutos e sai no Padrão.'}
                  {advice && <span className="text-logic-lcd-amber"> {advice}</span>}
                </p>
              )}

              {heavy && recommended && (
                <div className="flex items-start gap-2 p-2.5 rounded-lg border text-[11px] leading-relaxed -mt-1 bg-logic-lcd-amber/10 border-logic-lcd-amber/40 text-logic-lcd-amber">
                  <AlertTriangle size={14} className="shrink-0 mt-px" />
                  <span className="flex-1">
                    {heavy}
                    <button type="button" onClick={() => setQuality(recommended)} className="block mt-1.5 px-2.5 h-7 rounded-md border border-logic-lcd-amber/60 font-bold hover:bg-logic-lcd-amber/15 transition">
                      Usar o {modeLabel(recommended)}
                    </button>
                  </span>
                </div>
              )}

              {check && (check.block || (!heavy && check.warnings.length > 0)) && (
                <div className={`flex items-start gap-2 p-2.5 rounded-lg border text-[11px] leading-relaxed -mt-1 ${check.block ? 'bg-logic-lcd-red/10 border-logic-lcd-red/40 text-logic-lcd-red' : 'bg-logic-lcd-amber/10 border-logic-lcd-amber/40 text-logic-lcd-amber'}`}>
                  <AlertTriangle size={14} className="shrink-0 mt-px" />
                  <span>{[check.block, ...(heavy ? [] : check.warnings)].filter(Boolean).join(' ')}</span>
                </div>
              )}

              {/* Opções de Click e Compasso */}
              <div className="grid grid-cols-2 gap-3 pt-1">
                <label className="flex items-center gap-2.5 p-3 rounded-xl bg-white/[0.02] border border-white/10 cursor-pointer hover:bg-white/[0.04] transition">
                  <input
                    type="checkbox"
                    checked={includeClick}
                    onChange={(e) => setIncludeClick(e.target.checked)}
                    className="accent-logic-lcd-green w-4 h-4 rounded cursor-pointer"
                  />
                  <div className="text-xs min-w-0">
                    <span className="font-bold text-white block">Click Automático (Sincronizado)</span>
                    <span className="text-[10px] text-logic-text-dim block">1 compasso de metrônomo antes da música</span>
                  </div>
                </label>

                <div className="p-3 rounded-xl bg-white/[0.02] border border-white/10 flex flex-col justify-between">
                  <span className="text-[10px] font-bold text-logic-text-muted uppercase tracking-wider">
                    Fórmula de Compasso
                  </span>
                  <div className="flex gap-1.5 mt-1">
                    {([4, 3, 6] as const).map((b) => (
                      <button
                        key={b}
                        type="button"
                        onClick={() => setBeatsPerBar(b)}
                        className={`flex-1 py-1 rounded-lg text-xs font-bold transition border ${
                          beatsPerBar === b
                            ? 'bg-logic-lcd-green/20 border-logic-lcd-green/50 text-logic-lcd-green'
                            : 'bg-black/30 border-white/10 text-logic-text-dim hover:text-white'
                        }`}
                      >
                        {b}/4
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Explicação de Stems Separadas */}
              <div className="p-3 rounded-xl bg-logic-lcd-green/[0.07] border border-logic-lcd-green/20 text-2xs text-logic-text-dim space-y-1">
                <p className="font-bold text-white text-xs flex items-center gap-1.5">
                  <Sparkles size={13} className="text-logic-lcd-green" />
                  <span>Stems separadas automaticamente:</span>
                </p>
                {mode === 'playback' ? (
                  <p className="leading-relaxed">
                    <strong>Voz</strong>: pasta Guia. <strong>A música sem a voz</strong>: faixa Playback, na pasta Outros. <strong>Click</strong>: pasta Click.
                  </p>
                ) : (
                <p className="leading-relaxed">
                  <strong>Bateria</strong>: pasta Bateria{mode === 'avancado' ? ' (em Bumbo, Caixa, Pratos e Tons)' : ' inteira'}. <strong>Baixo</strong>: pasta Contrabaixo.{' '}
                  {mode === 'avancado'
                    ? <><strong>Cada instrumento que a música tem</strong>: na pasta dele (Violões, Guitarras, Sanfonas, Teclados, Percussões ou Outros). </>
                    : <><strong>Violões ou guitarras</strong>: na pasta que a IA ouvir. <strong>Teclados</strong>: pasta Teclados. </>}
                  <strong>Voz</strong>: pasta Guia. <strong>O resto</strong>: pasta Outros. <strong>Click</strong>: pasta Click.
                </p>
                )}
              </div>
            </div>
          )}

          {/* Barra de Progresso Durante Processamento */}
          {busy && (progress || cancelling) && (
            <div className="py-4 space-y-3">
              {cancelling && (
                <div className="p-3 rounded-xl bg-logic-lcd-amber/10 border border-logic-lcd-amber/40 text-xs text-logic-lcd-amber flex items-center gap-2">
                  <Loader2 size={14} className="animate-spin shrink-0" />
                  <span>Cancelando... a inteligência artificial está sendo encerrada.</span>
                </div>
              )}
              {progress && (
                <>
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-bold text-white flex items-center gap-2">
                      <Loader2 size={14} className="animate-spin text-logic-lcd-green" />
                      <span>{progress.message}</span>
                    </span>
                    <span className="font-mono text-logic-lcd-green font-bold tabular-nums">
                      {progress.percent}%
                    </span>
                  </div>

                  <div className="w-full bg-black/60 h-2.5 rounded-full overflow-hidden border border-white/10">
                    <div
                      className="h-full bg-logic-lcd-green rounded-full transition-all duration-300"
                      style={{ width: `${progress.percent}%` }}
                    />
                  </div>
                  {runLine && <p className="text-[10px] tabular-nums text-logic-text-dim">{runLine}</p>}
                </>
              )}
            </div>
          )}
        </div>

        {/* Rodapé / Ações */}
        <div className="shrink-0 px-5 py-3.5 border-t border-white/10 bg-white/[0.02] flex items-center justify-between">
          <button
            type="button"
            onClick={handleCancel}
            disabled={cancelling}
            title={busy ? 'Cancelar e parar a inteligência artificial' : 'Fechar sem criar o VS'}
            className={`px-4 py-2 rounded-xl text-xs font-semibold transition flex items-center gap-1.5 disabled:opacity-50 ${
              busy
                ? 'text-logic-lcd-red bg-logic-lcd-red/15 border border-logic-lcd-red/40 hover:bg-logic-lcd-red/25'
                : 'text-logic-text-dim hover:text-white'
            }`}
          >
            {cancelling && <Loader2 size={12} className="animate-spin" />}
            {cancelling ? 'Cancelando...' : 'Cancelar'}
          </button>

          <button
            type="button"
            onClick={handleStartSeparation}
            disabled={!file || busy || !!check?.block}
            className="px-5 py-2.5 rounded-xl btn-neon-green text-black font-extrabold text-xs flex items-center gap-2 shadow-lg hover:scale-[1.02] transition disabled:opacity-40 disabled:pointer-events-none"
          >
            {busy ? (
              <>
                <Loader2 size={14} className="animate-spin" />
                <span>Processando Stems...</span>
              </>
            ) : (
              <>
                <Sparkles size={14} />
                <span>Criar VS Agora</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
