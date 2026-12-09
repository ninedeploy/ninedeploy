import type { ComposePreviewRelease } from '@ninedeploy/sdk';
import { fill, useT } from '../lib/i18n.js';

/**
 * What a Compose stack's next deploy does about a restorable release record,
 * said before anything runs (N14). The server reads it from the file with the
 * rules its capture applies, so a stack that gets no record says why while it
 * can still be changed. Releases are recorded on the panel host only.
 */
export function ReleaseOutlook({ release, onNode }: { release: ComposePreviewRelease | null | undefined; onNode: boolean }) {
  const t = useT();
  if (onNode) {
    return (
      <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3 text-[11px] leading-relaxed text-slate-400">
        {t('Releases are recorded on the panel host only: a stack on a node gets no restorable release record.')}
      </div>
    );
  }
  if (!release) return null;
  if (!release.recordable) {
    return (
      <div className="rounded-xl border border-amber-500/20 bg-amber-500/[0.08] p-3 text-xs text-amber-200">
        <div className="font-semibold mb-1">{t('This stack gets no restorable release record')}</div>
        <ul className="list-disc pl-4 space-y-0.5">
          {release.blockers.map((b) => (
            <li key={`${b.service ?? ''}:${b.field}:${b.message}`}>{b.message}</li>
          ))}
        </ul>
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3 text-[11px] leading-relaxed text-slate-400 space-y-1">
      <p>{t('Recorded as a restorable release when it deploys.')}</p>
      {release.carries > 0 && (
        <p>{fill(t('The record carries {count} file(s) the stack reads, in encrypted form.'), { count: release.carries })}</p>
      )}
      {release.dependsOn.length > 0 && (
        <p>
          {fill(t('The record is made only if these variables have a value, an empty one included: {names}'), {
            names: <span className="font-mono">{release.dependsOn.join(', ')}</span>,
          })}
        </p>
      )}
    </div>
  );
}
