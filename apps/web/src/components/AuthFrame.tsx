import { type ReactNode, useMemo } from 'react';
import { useT } from '../lib/i18n.js';
import { useMediaQuery } from '../lib/useMediaQuery.js';
import type { YardLink, YardState } from '../scene/yardLayout.js';
import { LanguageSwitch } from './LanguageSwitch.js';
import { Logo } from './Logo.js';
import { QuietLabels } from './ui.js';
import { type YardItem, YardScene } from './YardScene.js';

/** A yard that is nobody's: whoever sees this page has not signed in, so nothing here comes from the server. */
const drawn = (key: string, kind: YardItem['kind'], state: YardState, levels = 1): YardItem => ({ key, kind, state, levels, name: '', status: '' });
const PICTURE: YardItem[] = [
  drawn('a', 'service', 'live', 2), drawn('b', 'service', 'live'), drawn('c', 'service', 'live', 3), drawn('d', 'service', 'asleep'), drawn('e', 'service', 'live'),
  drawn('f', 'service', 'live'), drawn('g', 'service', 'live', 2), drawn('h', 'database', 'live'), drawn('i', 'database', 'live'),
];
const PICTURE_LINKS: YardLink[] = [
  { from: 'gate', to: 'a' }, { from: 'gate', to: 'c' }, { from: 'gate', to: 'e' }, { from: 'a', to: 'h' }, { from: 'c', to: 'i' },
];
const FIRST_LINKS: YardLink[] = [{ from: 'gate', to: 'first' }];

/**
 * The pages before the panel: sign-in, first setup, a new password, an
 * invitation. The form on one side, the yard on the other. With `progress`
 * (0 to 1) the yard is empty but for the first container, which the crane
 * lowers as the form fills up. `wide` is for a page that holds whole cards.
 */
export function AuthFrame({ title, subtitle, progress, wide = false, children }: { title: string; subtitle?: ReactNode; progress?: number; wide?: boolean; children?: ReactNode }) {
  const t = useT();
  // Not just hidden on a phone: mounted, the scene would still fetch three.js.
  const roomForYard = useMediaQuery('(min-width: 1024px)');
  const items = useMemo<YardItem[]>(
    () => (progress === undefined ? PICTURE : [{ ...drawn('first', 'service', progress >= 1 ? 'live' : 'busy'), lift: 0.8 * (1 - progress) }]),
    [progress],
  );
  return (
    <div className="grid min-h-dvh bg-page text-ink lg:grid-cols-[minmax(26rem,2fr)_3fr]">
      <main className="nd-fade flex flex-col px-6 py-7 sm:px-12">
        <div className="flex items-center gap-2.5">
          <Logo className="h-9 w-9" />
          <span className="font-display text-xl font-bold tracking-tight">NineDeploy</span>
        </div>
        <div className={`mx-auto flex w-full ${wide ? 'max-w-xl' : 'max-w-sm'} flex-1 flex-col justify-center py-10`}>
          <h1 className="text-balance font-display text-3xl font-bold tracking-tight">{title}</h1>
          {subtitle && <p className="mt-2 text-dim">{subtitle}</p>}
          <div className="mt-7"><QuietLabels value={true}>{children}</QuietLabels></div>
        </div>
        <div className="flex justify-center"><LanguageSwitch /></div>
      </main>
      <aside className="relative hidden overflow-hidden bg-surface lg:block" aria-hidden="true">
        {roomForYard && <YardScene items={items} links={progress === undefined ? PICTURE_LINKS : FIRST_LINKS} showNames={false} label="" className="absolute inset-x-0 top-0 h-[78%]" />}
        <p className="absolute inset-x-12 bottom-12 max-w-[22ch] font-display text-3xl font-semibold leading-tight">{t('Your apps, on your own server.')}</p>
      </aside>
    </div>
  );
}

/** The one button a page before the panel has. */
export const AUTH_BUTTON =
  'flex h-12 w-full items-center justify-center rounded-xl bg-accent text-base font-semibold text-on-accent transition hover:brightness-110 active:scale-[.99] disabled:opacity-45 disabled:pointer-events-none';

/** What went wrong or right, above the button. */
export function Notice({ tone, children }: { tone: 'bad' | 'ok' | 'busy'; children: ReactNode }) {
  const look = { bad: 'border-bad text-bad', ok: 'border-ok text-ok', busy: 'border-busy text-busy' }[tone];
  return <p role={tone === 'ok' ? 'status' : 'alert'} className={`border-l-2 pl-3 text-sm ${look}`}>{children}</p>;
}
