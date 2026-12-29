import { msg, type Translate } from './i18n.js';

/** Roles, states and triggers the API answers with that no page writes out itself: listed so they are translated. */
export const STATE_WORDS: readonly string[] = [
  msg('accepted'),
  msg('api'),
  msg('applied'),
  msg('cli'),
  msg('declined'),
  msg('disconnected'),
  msg('drain'),
  msg('ended'),
  msg('exec'),
  msg('exited'),
  msg('failure'),
  msg('fatal'),
  msg('finalized'),
  msg('high'),
  msg('invited'),
  msg('leader'),
  msg('lost'),
  msg('low'),
  msg('medium'),
  msg('missing'),
  msg('negligible'),
  msg('offline'),
  msg('online'),
  msg('owner'),
  msg('preview'),
  msg('promoted'),
  msg('promoting'),
  msg('provisioning'),
  msg('ready'),
  msg('rejected'),
  msg('restore'),
  msg('rollback'),
  msg('rolled back'),
  msg('schedule'),
  msg('skipped'),
  msg('succeeded'),
  msg('success'),
  msg('viewer'),
  msg('warning'),
  msg('webhook'),
  msg('worker'),
];

/** A word of the API in the language of the panel: `rolled_back` is "rolled back". An answer without the field says nothing. */
export function stateWord(value: string | null | undefined, t: Translate): string {
  if (!value) return '';
  const own = t(value);
  return own === value ? t(value.replaceAll('_', ' ')) : own;
}
