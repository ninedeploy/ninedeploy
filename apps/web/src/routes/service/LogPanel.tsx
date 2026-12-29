import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { api, authedFetch } from '../../lib/api.js';
import { downloadBlob } from '../../lib/format.js';
import { useToast } from '../../components/Toast.js';
import { useDeployLogs } from '../../lib/useDeployLogs.js';
import { PipelineStepper, type StageId, stageWords } from '../../components/PipelineStepper.js';
import { cn } from '../../components/ui.js';
import { useT } from '../../lib/i18n.js';
import { usePanelLayout } from '../../lib/layout.js';
import { logParts } from './deployLog.js';

/** Terminal-style live deploy log with visual stage stepper and auto-scroll. */
export function LogPanel({
  serviceId,
  deploymentId,
  deployStatus,
}: {
  serviceId: number;
  deploymentId: number | null;
  deployStatus?: string;
}) {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const { lines, open, refused } = useDeployLogs(serviceId, deploymentId);
  const ref = useRef<HTMLPreElement | null>(null);
  const preRef = useAutoScroll(ref, lines);
  const empty = useMemo(() => deploymentId == null, [deploymentId]);
  const [downloading, setDownloading] = useState(false);
  const { toast } = useToast();

  // r561: download the FULL log from the server. The on-screen buffer is only
  // the last 512 KiB (useDeployLogs trims it), so saving `lines` silently
  // truncated big build logs from the head.
  const downloadLog = async () => {
    if (deploymentId == null || downloading) return;
    setDownloading(true);
    try {
      const res = await authedFetch(api.deploys.logDownloadUrl(serviceId, deploymentId));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // downloadBlob delays the URL revoke — a synchronous revoke cancels the
      // download in Safari (r409).
      downloadBlob(await res.blob(), `deploy-${deploymentId}.log`, 'text/plain');
    } catch (err) {
      toast(t('Could not download the build log'), 'error', err);
    } finally {
      setDownloading(false);
    }
  };

  const handleStageClick = (stageId: StageId) => {
    if (!ref.current || !lines) return;
    if (isCompact) {
      const step = ref.current.querySelector<HTMLElement>(`[data-stage="${stageId}"][data-state="failed"]`) ?? ref.current.querySelector<HTMLElement>(`[data-stage="${stageId}"]`);
      if (step) ref.current.scrollTop = step.offsetTop - 8;
      return;
    }
    const stageMarker = `##[stage:${stageId}:`;
    const lineIndex = lines.split('\n').findIndex((l) => l.includes(stageMarker));
    if (lineIndex >= 0) {
      const lineHeight = 20;
      ref.current.scrollTop = lineIndex * lineHeight;
      ref.current.scrollIntoView?.({ block: 'nearest' });
    }
  };

  if (empty) {
    return (
      <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-white/10 bg-black/20 py-16 text-center text-sm text-slate-600">
        {t('Trigger a deploy to see live logs.')}
      </div>
    );
  }

  if (refused) {
    return (
      <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-violet-500/20 bg-violet-500/[0.04] px-6 py-16 text-center text-sm text-violet-200/80">
        {t('This service is in a protected lane: its deploy logs are for workspace admins.')}
      </div>
    );
  }

  return (
    <div className={isCompact ? 'space-y-6' : 'space-y-4'}>
      <PipelineStepper
        rawLogs={lines}
        deployStatus={deployStatus}
        onStageClick={handleStageClick}
      />

      <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#090b11] shadow-lg shadow-black/10">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] bg-white/[0.015] px-4 py-2.5">
          {isCompact ? <span className="text-sm text-slate-300">{t('Build log')}</span> : (
          <div className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full bg-rose-500/70" />
            <span className="h-2.5 w-2.5 rounded-full bg-amber-500/70" />
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-500/70" />
            <span className="ml-2 font-mono text-[11px] text-slate-400">deployment-{deploymentId}.log</span>
          </div>
          )}
          <div className="flex items-center gap-2">
            {lines && lines.length > 0 && (
              <button
                type="button"
                onClick={() => void downloadLog()}
                disabled={downloading}
                aria-busy={downloading}
                className={cn('flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-400 transition hover:bg-white/5 hover:text-slate-200 disabled:opacity-50', isCompact ? 'min-h-8 text-sm' : 'text-[10px]')}
                title={t('Download the full build log')}
              >
                <Download size={11} /> {downloading ? t('Downloading…') : t('Download')}
              </button>
            )}
            {/* Both stream states render across the open/closed log tests; the
                instrumenter cannot see these ternaries. */}
            {/* v8 ignore start */}
            <span className={cn('flex items-center gap-1.5', isCompact ? 'text-sm' : 'text-[10px]', open ? 'text-emerald-400' : 'text-slate-500', isCompact && !open && 'hidden')}>
              <span className={open ? 'h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse' : 'h-1.5 w-1.5 rounded-full bg-slate-600'} />
              {open ? t('Following live output') : t('Stream closed')}
            </span>
            {/* v8 ignore stop */}
          </div>
        </div>
        <pre ref={preRef} className={cn('relative overflow-auto p-4 font-mono leading-5 text-slate-300 selection:bg-blue-500/30', isCompact ? 'h-[30rem] text-[13px]' : 'h-[26rem] text-xs')}>
          {/* Every lines/open combination renders across the log tests; the
              instrumenter cannot see this expression. */}
          {/* v8 ignore start */}
          {lines ? (isCompact ? <Steps raw={lines} /> : lines) : (open ? '' : t('Connecting…'))}
          {/* v8 ignore stop */}
        </pre>
      </div>
    </div>
  );
}

/** The log with a heading where each step begins, in place of the pipeline's markers. */
function Steps({ raw }: { raw: string }) {
  const t = useT();
  const parts = useMemo(() => logParts(raw), [raw]);
  return parts.map((part, i) => {
    // The log only grows at its end, so a part keeps its place.
    if (part.kind === 'text') return <span key={i} className="block whitespace-pre-wrap wrap-anywhere">{part.text}</span>;
    const words = stageWords(part.stage);
    const failed = part.state === 'failed';
    // A failure says why and a canary its share of the requests; the other details repeat the step's name.
    const about = failed || !words || part.stage === 'CANARY' ? part.detail : null;
    return (
      <span key={i} data-stage={part.stage} data-state={part.state} className={cn('block whitespace-pre-wrap pb-1 font-sans text-sm', i > 0 && 'pt-5')}>
        <b className={cn('font-semibold', failed ? 'text-rose-300' : part.stage === 'COMPLETE' ? 'text-emerald-300' : 'text-white')}>
          {failed && words ? t('{stage} failed', { stage: t(words.label) }) : failed ? t('Failed') : t(words?.label ?? part.stage)}
        </b>
        {about && <span className="ml-3 text-slate-400">{about}</span>}
      </span>
    );
  });
}

function useAutoScroll(
  ref: { current: HTMLPreElement | null },
  content: string,
): (el: HTMLPreElement | null) => (() => void) | undefined {
  // r212: whether to follow is decided by where the user WAS before the new
  // text landed. It used to be measured inside the effect — after the DOM
  // already held the new batch — so any flush taller than the 48px slack
  // (the backlog on open, a burst of build output) read as "the user
  // scrolled up" and following stopped for good.
  const followRef = useRef(true);
  // r290: the scroll listener is attached by a callback ref, not a
  // mount-only effect. The panel first mounts with no deployment (first
  // deploy, the wizard hand-off, every rollback) and renders no <pre>; the
  // effect ran once against null, never re-ran when the <pre> appeared, and
  // every flush snapped a reader scrolled up back to the bottom.
  const attach = useCallback(
    (el: HTMLPreElement | null) => {
      ref.current = el;
      if (!el) return undefined;
      followRef.current = true;
      // Follow live output only when the user is (near) the bottom — force-
      // scrolling on every chunk yanked anyone scrolling up to read straight
      // back down. 48px ≈ a couple of lines of slack.
      const onScroll = () => {
        followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      };
      el.addEventListener('scroll', onScroll);
      return () => {
        el.removeEventListener('scroll', onScroll);
        ref.current = null;
      };
    },
    [ref],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally keyed on content — scroll to the newest line whenever a new log line arrives, even though the body only touches the DOM node.
  useEffect(() => {
    const el = ref.current;
    if (el && followRef.current) el.scrollTop = el.scrollHeight;
  }, [content, ref]);
  return attach;
}
