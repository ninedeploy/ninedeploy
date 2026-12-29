import { useQuery } from '@tanstack/react-query';
import type { Database } from '@ninedeploy/schemas';
import { api } from '../../../lib/api.js';
import { cn, Field, Input, LoadNote } from '../../../components/ui.js';
import { useT } from '../../../lib/i18n.js';

export function DatabaseSection({
  value,
  onChange,
}: {
  value: Database | undefined;
  onChange: (next: Database | undefined) => void;
}) {
  // Managed-DB slugs are the attach key, so offer the live list instead of
  // making the operator type a slug from memory. When the query
  // fails, manual entry keeps working and a line says why no list is here.
  const t = useT();
  const databases = useQuery({
    queryKey: ['databases-for-manifest'],
    queryFn: () => api.databases.list(),
    staleTime: 30_000,
  });
  const suggestions = databases.data ?? [];
  const ref = value?.ref ?? '';
  return (
    <div className="space-y-4">
      {suggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-slate-500">{t('Managed databases:')}</span>
          {suggestions.map((db) => {
            const active = ref === db.slug;
            return (
              <button
                key={db.slug}
                type="button"
                aria-label={t('Use {slug} ({engine})', { slug: db.slug, engine: db.engine })}
                aria-pressed={active}
                onClick={() => onChange({ ref: db.slug, env: value?.env ?? 'DATABASE_URL' })}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium ring-1 ring-inset transition',
                  active
                    ? 'bg-indigo-500/15 text-indigo-200 ring-indigo-500/30'
                    : 'bg-white/[0.03] text-slate-400 ring-white/[0.08] hover:bg-white/[0.06] hover:text-slate-200',
                )}
              >
                {db.slug}
                <span className="font-mono text-[10px] text-slate-500">{db.engine}</span>
              </button>
            );
          })}
        </div>
      )}
      {databases.isError && !databases.data && (
        <LoadNote onRetry={() => void databases.refetch()}>{t('Your databases could not be listed. You can still type the slug.')}</LoadNote>
      )}
      <Field
        label={t('Managed DB slug')}
        hint={t('The slug of a managed database in this instance (run `ninedeploy databases list` to find one)')}
      >
        <Input
          value={ref}
          placeholder="app-db"
          onChange={(e) => {
            const v = e.target.value.trim();
            if (!v) {
              onChange(undefined);
              return;
            }
            onChange({ ref: v, env: value?.env ?? 'DATABASE_URL' });
          }}
        />
      </Field>
      <Field
        label={t('Connection-string env key')}
        hint={t('The key the app reads for the connection (default: DATABASE_URL)')}
      >
        <Input
          value={value?.env ?? ''}
          placeholder="DATABASE_URL"
          disabled={!value?.ref}
          onChange={(e) => onChange({ ref: value?.ref ?? '', env: e.target.value || 'DATABASE_URL' })}
        />
      </Field>
    </div>
  );
}
