import { useMutation, useQuery } from '@tanstack/react-query';
import { Bot, Download, Pause, Play, Search, Terminal, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { downloadBlob, formatDateTime } from '../../lib/format.js';
import { useToast } from '../../components/Toast.js';
import { Button, Card, CardBody, Input, Select, Spinner, ErrorCard } from '../../components/ui.js';
import { useT } from '../../lib/i18n.js';

/** Line counts offered; the server caps a read at 5000 (RUNTIME_LOG_TAIL_MAX). */
const TAILS = [300, 1000, 5000] as const;

/**
 * Runtime logs of the running container: live (refreshed every 3 s, pausable),
 * searchable (case-insensitive, matching lines only, matches highlighted), and
 * downloadable as the lines loaded. Coolify and Dokploy offer the same.
 * 0.16.15: and, when the operator configured an AI provider, analyzed —
 * the newest lines go (sanitized) to the provider, which answers with the
 * service's health, the problems it sees and what to do.
 * N15: a past deployment can be chosen instead — the lines the panel kept of
 * it when a later deploy removed it (read once, not refreshed).
 */
export function RuntimeLogsCard({ serviceId, slug }: { serviceId: number; slug: string }) {
  const t = useT();
  const [tail, setTail] = useState<number>(300);
  const [paused, setPaused] = useState(false);
  const [query, setQuery] = useState('');
  // N15: '' reads the running container; a deployment id reads what was kept of it.
  const [deployment, setDeployment] = useState<string>('');
  const live = deployment === '';
  const history = useQuery({ queryKey: ['runtime-log-history', serviceId], queryFn: () => api.services.logHistory(serviceId), staleTime: 30_000 });
  const logs = useQuery({
    queryKey: ['runtime-logs', serviceId, tail, deployment],
    queryFn: () =>
      api.services.logs(
        serviceId,
        live ? (tail === 300 ? undefined : { tail }) : { tail, deployment: Number(deployment) },
      ),
    refetchInterval: paused || !live ? false : 3000,
  });

  const text = logs.data?.lines ?? '';
  const all = useMemo(() => (text ? text.split('\n') : []), [text]);
  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => (needle ? all.filter((l) => l.toLowerCase().includes(needle)) : all), [all, needle]);

  // Follow new output while the reader is at the bottom (48 px of slack).
  const pre = useRef<HTMLPreElement | null>(null);
  const follow = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the shown lines — scroll whenever they change.
  useEffect(() => {
    const el = pre.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  const download = () => downloadBlob(text, live ? `${slug}-runtime.log` : `${slug}-deployment-${deployment}.log`, 'text/plain');

  const { toast } = useToast();
  const aiConfig = useQuery({ queryKey: ['ai-config'], queryFn: () => api.ai.getConfig(), staleTime: 60_000 });
  const [analysis, setAnalysis] = useState<{ text: string; model: string; lines: number } | null>(null);
  const analyze = useMutation({
    mutationFn: () => api.ai.analyzeLogs(serviceId, { tail }),
    onSuccess: (res) => setAnalysis({ text: res.analysis, model: res.model, lines: res.lines }),
    onError: (err: unknown) => toast(err instanceof Error ? err.message : t('Analysis failed'), 'error'),
  });

  return (
    <Card className="mt-5">
      <CardBody>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium text-slate-300">
            <Terminal size={15} className="text-slate-500" /> {t('Runtime logs')}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {/* N15: shown once a deploy has replaced or removed a generation of this service. */}
            {(history.data?.deployments.length ?? 0) > 0 && (
              <Select value={deployment} onChange={(e) => setDeployment(e.target.value)} aria-label={t('Deployment')} className="h-8 w-auto min-w-36 text-xs">
                <option value="">{t('Live')}</option>
                {history.data!.deployments.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {t('#{id} · {status} · {when}', {
                      id: entry.id,
                      status: entry.status,
                      when: entry.createdAt ? formatDateTime(entry.createdAt) : '',
                    })}
                  </option>
                ))}
              </Select>
            )}
            <div className="relative">
              <Search size={13} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-slate-500" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('Search')}
                aria-label={t('Search logs')}
                className="h-8 w-48 pl-7 text-xs"
              />
            </div>
            <Select value={String(tail)} onChange={(e) => setTail(Number(e.target.value))} aria-label={t('Lines')} className="h-8 w-auto text-xs">
              {TAILS.map((n) => (
                <option key={n} value={n}>
                  {t('Last {n} lines', { n })}
                </option>
              ))}
            </Select>
            {live && (
              <Button size="sm" variant="ghost" onClick={() => setPaused((p) => !p)} aria-label={paused ? t('Resume live logs') : t('Pause live logs')}>
                {paused ? <Play size={13} /> : <Pause size={13} />} {paused ? t('Resume') : t('Pause')}
              </Button>
            )}
            <Button size="sm" variant="secondary" onClick={download} disabled={!text} aria-label={t('Download logs')}>
              <Download size={13} /> {t('Download')}
            </Button>
            {live && aiConfig.data?.configured && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => analyze.mutate()}
                disabled={!text || analyze.isPending}
                aria-label={t('Analyze logs with AI')}
              >
                {analyze.isPending ? <Spinner className="h-3 w-3" /> : <Bot size={13} />} {t('Analyze')}
              </Button>
            )}
          </div>
        </div>
        {analysis && (
          <div className="mb-3 rounded-lg border border-indigo-500/20 bg-indigo-500/[0.06] p-3">
            <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-slate-400">
              <span className="flex items-center gap-1.5">
                <Bot size={13} className="text-indigo-300" /> {t('AI analysis of the last {n} lines', { n: analysis.lines })} · {analysis.model}
              </span>
              <button
                type="button"
                onClick={() => setAnalysis(null)}
                className="rounded p-1 text-slate-500 hover:bg-white/5 hover:text-slate-200"
                aria-label={t('Close the analysis')}
              >
                <X size={12} />
              </button>
            </div>
            <div className="whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-slate-200">{analysis.text}</div>
          </div>
        )}
        {/* The last lines stay on screen while the next read fails; without any, say why. */}
        {logs.isError && (
          <div className="mb-3">
            <ErrorCard title={logs.data ? t('The logs are not updating') : t('Could not load the logs')} error={logs.error} onRetry={() => void logs.refetch()} />
          </div>
        )}
        <pre
          ref={pre}
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}
          className="h-72 overflow-auto rounded-lg bg-black/40 p-3 font-mono text-xs leading-relaxed text-slate-300 ring-1 ring-inset ring-white/5"
        >
          {all.length === 0 ? (logs.data ? t('No logs yet.') : logs.isError ? '' : t('Loading…')) : shown.length === 0 ? t('No line matches.') : shown.map((line, i) => <LogLine key={i} line={line} needle={needle} eol={i < shown.length - 1} />)}
        </pre>
        <div className="mt-2 text-[11px] text-slate-600">
          {needle ? t('{shown} of {all} lines match', { shown: shown.length, all: all.length }) : t('{n} lines', { n: all.length })} ·{' '}
          {live
            ? paused
              ? t('paused')
              : t('live · refreshed every 3 s')
            : t('kept · the last lines before deployment #{id} was removed', { id: deployment })}
        </div>
      </CardBody>
    </Card>
  );
}

/** One line, with every case-insensitive occurrence of `needle` marked; `eol` ends it with a newline. */
function LogLine({ line, needle, eol }: { line: string; needle: string; eol: boolean }) {
  const end = eol ? '\n' : '';
  if (!needle) return <>{line + end}</>;
  const parts: React.ReactNode[] = [];
  const lower = line.toLowerCase();
  let at = 0;
  for (let hit = lower.indexOf(needle); hit !== -1; hit = lower.indexOf(needle, at)) {
    parts.push(line.slice(at, hit));
    parts.push(
      <mark key={hit} className="rounded-sm bg-amber-400/30 text-amber-100">
        {line.slice(hit, hit + needle.length)}
      </mark>,
    );
    at = hit + needle.length;
  }
  parts.push(line.slice(at) + end);
  return <>{parts}</>;
}
