import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import type { Source } from '@ninedeploy/sdk';
import { api } from '../lib/api.js';
import { fill, useT } from '../lib/i18n.js';
import { useToast } from './Toast.js';
import { Button, Input } from './ui.js';

const PROVIDER: Record<string, string> = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' };

/** The host a source names itself, as the server reads it (lib/sourceTokenHosts.ts). */
function ownHost(source: Pick<Source, 'type' | 'baseUrl'>): string | null {
  try {
    if (source.baseUrl) return new URL(source.baseUrl).hostname;
  } catch {
    // An address the panel cannot read names no host.
  }
  return PROVIDER[source.type] ?? null;
}

/**
 * Where a source's token may go. Its own host is always there; the others are
 * the operator's to list, such as a GitHub Enterprise server. Absent on an
 * older panel, for registries, GitHub Apps and sources without a token.
 */
export function TokenHosts({ source }: { source: Source }) {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (hosts: string[]) => api.sources.update(source.id, { tokenHosts: hosts }),
    onSuccess: () => {
      setDraft(null);
      qc.invalidateQueries({ queryKey: ['sources'] });
      toast(t('Allowed hosts saved'), 'success');
    },
  });
  if (source.tokenHosts === undefined || !source.hasToken) return null;
  const own = ownHost(source);
  const all = [...new Set([...(own ? [own] : []), ...source.tokenHosts])];

  if (draft === null) {
    return (
      <div className="mt-3 text-[11px] text-slate-400">
        {all.length > 0
          ? fill(t('The token goes only to {hosts}.'), { hosts: <span className="break-all font-mono text-slate-300">{all.join(', ')}</span> })
          : t('The token goes only to the server of the first repository you save with this source.')}{' '}
        <button type="button" aria-label={t('Edit the allowed hosts of {name}', { name: source.name })} className="hover:text-indigo-300 hover:underline" onClick={() => setDraft(source.tokenHosts!.join(', '))}>
          {t('Edit')}
        </button>
      </div>
    );
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(draft.split(/[\s,]+/).filter(Boolean));
  };
  return (
    <form className="mt-3 space-y-2 text-[11px] text-slate-400" onSubmit={submit}>
      <Input
        aria-label={t('Other hosts that may get the token')}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="git.example.com, github.corp.example"
        className="font-mono text-[11px]"
        autoFocus
      />
      <p>{own ? fill(t('Besides {host}. Host names only, separated by commas.'), { host: <span className="font-mono">{own}</span> }) : t('Host names only, separated by commas.')}</p>
      {save.isError && <p role="alert" className="text-rose-300">{save.error instanceof Error ? save.error.message : t('Could not save the allowed hosts')}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={save.isPending}>{t('Save')}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => { setDraft(null); save.reset(); }}>{t('Cancel')}</Button>
      </div>
    </form>
  );
}
