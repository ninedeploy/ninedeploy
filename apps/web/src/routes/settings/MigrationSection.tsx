import { useRef, useState } from 'react';
import { Download, GitBranch, Upload } from 'lucide-react';
import { Link } from 'react-router';
import { authedFetch } from '../../lib/api.js';
import { useToast } from '../../components/Toast.js';
import { downloadBlob } from '../../lib/format.js';
import { Card, CardBody, ConfirmDialog } from '../../components/ui.js';
import { answerError } from '../../lib/failureReason.js';
import { useT } from '../../lib/i18n.js';
import { usePanelLayout } from '../../lib/layout.js';

/** Migration: full-system export/import plus quick links. */
export function MigrationSection() {
  const { toast } = useToast();
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  // The chosen file waits here for the yes: an import replaces the whole panel.
  const [chosen, setChosen] = useState<File | null>(null);
  const { isCompact } = usePanelLayout();

  const doExport = async () => {
    try {
      toast(t('Preparing export…'), 'info');
      const res = await authedFetch('/v1/system/export');
      if (!res.ok) throw await answerError(res);
      downloadBlob(await res.blob(), `ninedeploy-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`);
      toast(t('Export downloaded'), 'success');
    } catch (err) {
      toast(t('Export failed'), 'error', err);
    }
  };

  const doImport = async (file: File) => {
    setImporting(true);
    try {
      toast(t('Importing… this may take a moment'), 'info');
      const buf = await file.arrayBuffer();
      const res = await authedFetch('/v1/system/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
      // A JSON error body must not be reported as a successful import.
      const json = (await res.json().catch(() => null)) as { message?: string; error?: { message?: string } } | null;
      if (!res.ok) {
        throw new Error(json?.error?.message || json?.message || t('Import failed'));
      }
      toast(json?.message || t('Import complete — restart NineDeploy'), 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : t('Import failed'), 'error');
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      <Card className="mb-5">
        <CardBody>
          {!isCompact && <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500">{t('Migration')}</h2>}
          <p className="mb-3 text-xs text-slate-500">
            {t('Moves the panel to another server: export here, import there, then restart NineDeploy there. The data of your apps and databases is not in the file; bring it over with your backups.')}
          </p>
          <p className="mb-3 text-xs text-amber-300">{t('The file is not encrypted and holds the encryption key of the panel. Keep it as safe as a password.')}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button"
              onClick={doExport}
              className="flex items-center gap-2 rounded-lg bg-white/[0.04] px-4 py-2 text-sm text-slate-300 transition hover:bg-white/[0.08]"
            >
              <Download size={15} /> {t('Export backup')}
            </button>
            <button type="button"
              onClick={() => fileRef.current?.click()}
              disabled={importing}
              className="flex items-center gap-2 rounded-lg bg-white/[0.04] px-4 py-2 text-sm text-slate-300 transition hover:bg-white/[0.08] disabled:opacity-50"
            >
              <Upload size={15} /> {importing ? t('Importing…') : t('Import backup')}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".gz,.tar.gz,application/gzip"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) setChosen(f);
                e.target.value = '';
              }}
            />
          </div>
        </CardBody>
      </Card>

      <ConfirmDialog
        open={chosen !== null}
        title={t('Replace this panel with the backup?')}
        message={t('{name} takes the place of everything in this panel: users, projects, services and settings. The present files are moved aside on the server. Restart NineDeploy afterwards.', { name: chosen?.name ?? '' })}
        confirmLabel={t('Replace this panel')}
        onConfirm={() => {
          if (chosen) void doImport(chosen);
          setChosen(null);
        }}
        onClose={() => setChosen(null)}
      />

      {/* Quick links — in-app navigation, never raw API endpoints */}
      {!isCompact && (
        <Card>
          <CardBody>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500">{t('Quick Links')}</h2>
            <div className="flex flex-wrap gap-2 text-sm">
              <Link to="/monitoring" className="rounded-lg bg-white/[0.04] px-3 py-1.5 text-slate-400 transition hover:bg-white/[0.08] hover:text-slate-200">{t('Activity log')}</Link>
              <Link to="/monitoring" className="rounded-lg bg-white/[0.04] px-3 py-1.5 text-slate-400 transition hover:bg-white/[0.08] hover:text-slate-200">{t('Health check')}</Link>
              <a href="https://github.com/ninedeploy/ninedeploy" target="_blank" rel="noreferrer" className="flex items-center gap-1.5 rounded-lg bg-white/[0.04] px-3 py-1.5 text-slate-400 transition hover:bg-white/[0.08] hover:text-slate-200"><GitBranch size={13} /> GitHub ↗</a>
            </div>
          </CardBody>
        </Card>
      )}

    </>
  );
}
