import { Check, Copy, Download, Redo2, RefreshCw, Sparkles, Undo2, Upload } from 'lucide-react';
import { Fragment, type ReactNode, useState } from 'react';
import type { NinedeployManifest } from '@ninedeploy/sdk';
import { NINEDEPLOY_MANIFEST_MAX_BYTES } from '@ninedeploy/schemas';
import { ActionMenu, PRIMARY_ACTION } from '../../components/PageActions.js';
import { cn, PageHeader } from '../../components/ui.js';
import { msg, useT } from '../../lib/i18n.js';
import { CardGroup } from '../service/SettingsParts.js';
import { type YamlLine, YAML_TOKEN_CLASS } from './highlightYaml.js';
import { PRESETS } from './presets.js';
import type { SecretLintHit } from './secretScan.js';
import type { SectionId } from './state.js';
import type { ManifestIssue } from './validation.js';

type Line = readonly [id: SectionId, title: string, about: string];

/** What most apps need, in the order one thinks of it. */
const MAIN: readonly Line[] = [
  ['runtime', msg('Language'), msg('Which language, and which version')],
  ['build', msg('Build and start'), msg('The commands that install, build and start it')],
  ['run', msg('Port and health check'), msg('Where it listens, and how to tell that it is well')],
  ['env', msg('Variables it needs'), msg('Names only; the values stay in the panel')],
  ['database', msg('Database'), msg('One of the databases in this panel')],
  ['volume', msg('Files to keep'), msg('A folder that survives a deploy, and its backups')],
  ['routing', msg('Addresses'), msg('The domains it answers on')],
];

const MORE: readonly Line[] = [
  ['resources', msg('CPU and memory'), msg('The most it may use')],
  ['phases', msg('Extra build steps'), msg('System packages and commands')],
  ['watch', msg('When to deploy'), msg('Only when these folders change')],
  ['previews', msg('Pull request previews'), msg('The address of a preview')],
  ['notifications', msg('Who hears about it'), msg('The channels for a deploy, a failure or an alert')],
  ['alerts', msg('Alerts'), msg('What to warn about')],
];

/** The schema has them, a deploy from the repository does not use them (applyManifestToService, pipeline). */
export const UNUSED: readonly Line[] = [
  ['hooks', msg('Hooks'), msg('Set them in Service → Settings')],
  ['static', msg('Static site'), msg('Set it in the panel')],
  ['network', msg('Network'), msg('Set it in the panel')],
];

/** What a part holds, in one line: "node, 22" for a closed line. */
function words(value: unknown): string {
  const found: string[] = [];
  const walk = (v: unknown, key: string) => {
    if (v === true) found.push(key);
    else if (typeof v === 'string' || typeof v === 'number') found.push(String(v));
    else if (v && typeof v === 'object') for (const [k, inner] of Object.entries(v)) walk(inner, Array.isArray(v) ? key : k);
  };
  walk(value, '');
  const text = found.filter(Boolean).join(', ');
  return text.length > 90 ? `${text.slice(0, 88)}…` : text;
}

/** The file with line numbers and colours. */
export function ManifestCode({ lines, className }: { lines: readonly YamlLine[]; className?: string }) {
  return (
    <pre className={cn('overflow-auto rounded-lg border border-white/10 bg-black/50 p-3 text-xs leading-relaxed text-slate-200', className)}>
      {lines.map((line, i) => (
        <Fragment key={i}>
          <span className="mr-4 inline-block w-7 select-none text-right text-slate-600">{i + 1}</span>
          {line.tokens.map((token, j) => <span key={j} className={YAML_TOKEN_CLASS[token.kind]}>{token.text}</span>)}
          {'\n'}
        </Fragment>
      ))}
    </pre>
  );
}

export interface ManifestCompactProps {
  manifest: NinedeployManifest;
  replace: (next: NinedeployManifest) => void;
  history: { undo: () => void; redo: () => void; reset: () => void; canUndo: boolean; canRedo: boolean };
  section: (id: SectionId) => ReactNode;
  isFilled: (id: SectionId) => boolean;
  issues: readonly ManifestIssue[];
  secrets: readonly SecretLintHit[];
  lines: readonly YamlLine[];
  bytes: number;
  presetId: string | undefined;
  copied: boolean;
  onCopy: () => void;
  onDownload: () => void;
  onImport: () => void;
  onAi: () => void;
  notice: ReactNode;
  dialogs: ReactNode;
}

/**
 * The .ninedeploy file in the Compact layout: questions on the left, each a
 * closed line that says what is set, and the file itself beside them, growing
 * as they are answered.
 */
export function ManifestCompact({ manifest, replace, history, section, isFilled, issues, secrets, lines, bytes, presetId, copied, onCopy, onDownload, onImport, onAi, notice, dialogs }: ManifestCompactProps) {
  const t = useT();
  const empty = Object.keys(manifest).length <= 1;
  // Read once: the examples do not fold away under the hand that picked one.
  const [startsEmpty] = useState(empty);
  const preset = PRESETS.find((p) => p.id === presetId);
  const wrong = (id: SectionId) => issues.filter((issue) => issue.sectionId === id);
  const titles = [...MAIN, ...MORE, ...UNUSED];
  const place = (issue: ManifestIssue) => {
    const line = titles.find(([id]) => id === issue.sectionId);
    return line ? t(line[1]) : issue.path || '.ninedeploy';
  };
  const row = ([id, title, about]: Line) => (
    <CardGroup key={id} title={t(title)} summary={isFilled(id) ? words(manifest[id === 'routing' ? 'routes' : id as keyof NinedeployManifest]) || t('set') : t(about)} openWhen={wrong(id).length > 0}>
      <div className="px-2">{section(id)}</div>
    </CardGroup>
  );
  const group = (title: string, about: string, rows: readonly Line[]) => (
    <CardGroup title={title} summary={about} on={rows.filter(([id]) => isFilled(id)).map(([, name]) => t(name))} openWhen={rows.some(([id]) => wrong(id).length > 0)}>
      <div className="pl-4">{rows.map(row)}</div>
    </CardGroup>
  );
  const tooBig = bytes > NINEDEPLOY_MANIFEST_MAX_BYTES;
  const small = 'grid h-10 w-10 place-items-center rounded-lg text-dim transition-colors hover:bg-raised hover:text-ink disabled:pointer-events-none disabled:opacity-35';

  return (
    <div className="space-y-8">
      <PageHeader
        title={t('Manifest Creator')}
        subtitle={t('One file in your repository that says how the app is built and run. Answer only what the app needs.')}
        actions={(
          <>
            <button type="button" onClick={onDownload} className={PRIMARY_ACTION}><Download size={18} aria-hidden="true" /> {t('Download')}</button>
            <ActionMenu
              label={t('More actions')}
              groups={[
                [{ icon: Upload, label: t('Open a file I have'), run: onImport }, { icon: Sparkles, label: t('Fill with AI'), run: onAi }],
                [{ icon: RefreshCw, label: t('Start over'), run: empty ? undefined : history.reset, danger: true }],
              ]}
            />
          </>
        )}
      />
      {notice}
      <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,26rem)]">
        <div className="min-w-0">
          <CardGroup title={t('Start from an example')} summary={preset && preset.id !== 'empty' ? t(preset.label) : t('Node, Python, Go, Laravel and more')} openWhen={startsEmpty}>
            <div className="space-y-3 px-2">
              <div className="flex flex-wrap gap-2">
                {PRESETS.filter((p) => p.id !== 'empty').map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    title={t(p.description)}
                    aria-pressed={p.id === presetId}
                    onClick={() => replace(p.manifest)}
                    className={cn('inline-flex min-h-10 items-center gap-2 rounded-lg px-3 text-sm transition-colors', p.id === presetId ? 'bg-accent font-semibold text-on-accent' : 'bg-raised text-ink hover:brightness-110')}
                  >
                    <p.icon size={15} aria-hidden="true" /> {t(p.label)}
                  </button>
                ))}
              </div>
              {!empty && <p className="text-sm text-dim">{t('An example replaces what is in the file. Undo brings it back.')}</p>}
            </div>
          </CardGroup>
          {MAIN.map(row)}
          {group(t('Rarely needed'), t('Limits, extra build steps, previews, alerts'), MORE)}
          {/* Shown only where a file already has them: a form for something a deploy ignores helps nobody. */}
          {UNUSED.some(([id]) => isFilled(id)) && group(t('Not used by a deploy'), t('The file has them, but a deploy does not read them'), UNUSED.filter(([id]) => isFilled(id)))}
        </div>

        <section aria-label={t('The file')} className="min-w-0 space-y-3 lg:sticky lg:top-6">
          <div className="flex items-center gap-1">
            <h2 className="mr-auto font-mono text-base font-semibold text-ink">.ninedeploy</h2>
            <button type="button" className={small} onClick={history.undo} disabled={!history.canUndo} aria-label={t('Undo')} title={t('Undo')}><Undo2 size={17} /></button>
            <button type="button" className={small} onClick={history.redo} disabled={!history.canRedo} aria-label={t('Redo')} title={t('Redo')}><Redo2 size={17} /></button>
            <button type="button" className={small} onClick={onCopy} aria-label={copied ? t('Copied') : t('Copy')} title={copied ? t('Copied') : t('Copy')}>{copied ? <Check size={17} className="text-ok" /> : <Copy size={17} />}</button>
          </div>
          {issues.length > 0 && (
            <div role="alert" className="rounded-xl bg-surface p-4 text-sm">
              <p className="font-semibold text-bad">{t('A deploy would refuse this file')}</p>
              <ul className="mt-1 space-y-1">
                {issues.map((issue, i) => <li key={i}><span className="font-medium text-ink">{place(issue)}</span> <span className="text-dim">{issue.message}</span></li>)}
              </ul>
            </div>
          )}
          {secrets.length > 0 && (
            <div role="alert" className="rounded-xl bg-surface p-4 text-sm">
              <p className="font-semibold text-bad">{t('This looks like a secret; anyone with the repository could read it')}</p>
              <ul className="mt-1 space-y-1">
                {secrets.map((hit, i) => <li key={i}><code className="font-mono text-ink">{hit.path}</code> <span className="text-dim">{hit.description} ({hit.redacted})</span></li>)}
              </ul>
            </div>
          )}
          {tooBig && <p role="alert" className="text-sm font-medium text-bad">{t('The file is too big: a deploy reads at most {max} KiB.', { max: Math.round(NINEDEPLOY_MANIFEST_MAX_BYTES / 1024) })}</p>}
          <ManifestCode lines={lines} className="max-h-[60vh]" />
          <p className="text-sm text-dim">{t('Commit it as .ninedeploy in the root of the repository. The next deploy uses it; what you set in the panel wins.')}</p>
        </section>
      </div>
      {dialogs}
    </div>
  );
}
