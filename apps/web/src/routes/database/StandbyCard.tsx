import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Copy } from 'lucide-react';
import type { DatabaseDetail, DatabaseStandbyInfo } from '@ninedeploy/sdk';
import { api } from '../../lib/api.js';
import { formatBytes, formatDateTime, formatWait } from '../../lib/format.js';
import { useToast } from '../../components/Toast.js';
import { Badge, Button, Card, CardBody, ConfirmDialog, Input, Skeleton } from '../../components/ui.js';
import { stateWord } from '../../lib/stateWord.js';
import { useT } from '../../lib/i18n.js';

const message = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/** Where a building or a promoting standby is; the keys are the journals' phases, and a replica's words are its own. */
function phaseLabel(t: (key: string) => string, key: string | null, cache: boolean): string {
  switch (key) {
    case 'rewind': return cache ? t('Starting the previous volume as the replica again') : t('Rewinding the previous volume to the database');
    case 'backup': return t('Taking a base backup');
    case 'prepare': return t('Extracting it into the standby’s volume');
    case 'pause': return t('Holding the primary’s writes');
    case 'catchup': return cache ? t('Waiting for the standby to receive the last of the writes') : t('Switching WAL and making the primary read-only');
    case 'drain': return t('Waiting for the standby to catch up with the archive');
    case 'persist': return t('Saving the dataset on the standby’s volume');
    case 'stop-primary': return t('Stopping the primary for good');
    case 'promote': return t('Promoting the standby');
    case 'switch': return t('Pointing the database at the standby’s volume');
    default: return cache ? t('Starting the replica') : t('Starting the container');
  }
}
const LIVE = ['building', 'ready', 'promoting'];
type Confirm = null | 'create' | 'remove' | 'finalize' | 'rewind' | 'planned' | 'unplanned' | 'arm';

/**
 * N12, Database → Backups: a standby replica of a database. A PostgreSQL one is
 * built where the database runs (on the panel host, or on its node when the
 * node's agent is new enough: the status says so when it is not), from its WAL
 * archive, and may be armed for the automatic failover. A standby of a Redis
 * or Valkey database is a replica on the panel host; the words of the
 * phases, of the confirmations, of arming and of the volume a promotion
 * keeps are its own. A promotion with
 * the handover loses nothing committed; without it the primary does not
 * answer, and what it had not archived is missing. Armed, the panel promotes
 * the standby by itself once the primary is gone for two minutes, or silent
 * for ten (until an admin sets other waits, here). The volume a promotion
 * leaves is deleted, or brought back as the standby: rewound to the database
 * as it is now, with no copy of the data directory to make. Admin on the
 * database.
 */
export function StandbyCard({ db }: { db: DatabaseDetail }) {
  const t = useT();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [confirm, setConfirm] = useState<Confirm>(null);
  // The automatic failover's waits, while they are being changed: minutes and a count, as the form takes them.
  const [waitsOpen, setWaitsOpen] = useState(false);
  const [gone, setGone] = useState('2');
  const [silent, setSilent] = useState('10');
  const [pause, setPause] = useState('3');

  // A standby is offered for a PostgreSQL database wherever it runs, and for a Redis or Valkey database on the panel host; the status says why not.
  const enabled = db.engine === 'postgres' || db.engine === 'redis' || db.engine === 'valkey';
  const status = useQuery({
    queryKey: ['database-standby', db.id],
    queryFn: () => api.databases.standby.status(db.id),
    enabled,
    refetchInterval: (q) => (LIVE.includes((q.state.data as { standby: DatabaseStandbyInfo | null } | undefined)?.standby?.status ?? '') ? 2000 : false),
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['database-standby', db.id] });
    void qc.invalidateQueries({ queryKey: ['database-detail', db.id] });
  };
  const settled = (done: string) => {
    refresh();
    setConfirm(null);
    toast(done, 'success');
  };
  const failed = (err: unknown, fallback: string) => {
    setConfirm(null);
    toast(message(err, fallback), 'error');
  };
  const create = useMutation({
    mutationFn: () => api.databases.standby.create(db.id),
    onSuccess: () => settled(t('Standby created. It is built in the background.')),
    onError: (err) => failed(err, t('Could not create the standby')),
  });
  const arm = useMutation({
    mutationFn: (on: boolean) => api.databases.standby.setAutoFailover(db.id, on),
    onSuccess: (_row, on) => settled(on ? t('Automatic failover armed.') : t('Automatic failover disarmed. The standby is promoted by hand only.')),
    onError: (err) => failed(err, t('Could not change the automatic failover')),
  });
  // Synchronous replication: the database's writes wait for the standby while it streams.
  const sync = useMutation({
    mutationFn: (on: boolean) => api.databases.standby.setAutoFailover(db.id, { synchronous: on }),
    onSuccess: (_row, on) => settled(on ? t('Synchronous replication is on.') : t('Synchronous replication is off.')),
    onError: (err) => failed(err, t('Could not change synchronous replication')),
  });
  const promote = useMutation({
    mutationFn: (handover: 'planned' | 'unplanned') => api.databases.standby.promote(db.id, handover === 'unplanned' ? { handover: 'unplanned' } : {}),
    onSuccess: () => settled(t('Promotion started.')),
    onError: (err) => failed(err, t('Could not promote the standby')),
  });
  const remove = useMutation({
    mutationFn: () => api.databases.standby.remove(db.id),
    onSuccess: () => settled(t('Standby removed.')),
    onError: (err) => failed(err, t('Could not remove the standby')),
  });
  const finalize = useMutation({
    mutationFn: () => api.databases.standby.finalize(db.id),
    onSuccess: () => settled(t('Previous volume deleted.')),
    onError: (err) => failed(err, t('Could not delete the previous volume')),
  });
  const rewind = useMutation({
    mutationFn: () => api.databases.standby.rewind(db.id),
    onSuccess: () => settled(t('The previous volume is being brought back as the standby.')),
    onError: (err) => failed(err, t('Could not bring the previous volume back')),
  });
  const saveWaits = useMutation({
    mutationFn: () => api.databases.standby.setAutoFailover(db.id, { goneAfterSeconds: Math.round(Number(gone) * 60), silentAfterSeconds: Math.round(Number(silent) * 60), pauseAfter: Number(pause) }),
    onSuccess: () => {
      setWaitsOpen(false);
      settled(t('The waits are saved.'));
    },
    onError: (err) => failed(err, t('Could not save the waits')),
  });
  const busy = create.isPending || promote.isPending || remove.isPending || finalize.isPending || rewind.isPending || arm.isPending || saveWaits.isPending || sync.isPending;

  if (!enabled) return null;
  const data = status.data;
  const s = data?.standby ?? null;
  // A standby of a Redis or Valkey database: a replica, promoted by hand or by the automatic failover. (A panel that does not say the engine has a PostgreSQL one.)
  const cache = data?.engine === 'redis' || data?.engine === 'valkey';
  const phase = (key: string | null) => phaseLabel(t, key, cache);
  const canCreate = !!data && !data.refusal;
  const downtime = t('The database stops for a few seconds; its hostname and password do not change.');
  // What arming means, in the engine's words: a standby replays an archive, or it is a replica that is promoted where it stands.
  const arming = cache
    ? t('The panel asks the database every thirty seconds. One that does not answer and whose container was stopped or removed is started again; one that is still gone two minutes later (ten when its container keeps running without answering) hands the database to the replica, where it stands. What the database had not passed on is then missing (its last moment with the link up; everything since the link went down when it was down), and its volume keeps it. Nothing asks you first.')
    : t('The panel asks the primary every thirty seconds. One that does not answer and whose container was stopped or removed is started again; one that is still gone two minutes later (ten when its container keeps running without answering) hands the database to the standby. What the primary had not passed on is then missing (its last moment with streaming; up to a minute with the archive alone), and its volume keeps it. Nothing asks you first.');

  return (
    <Card className="overflow-hidden">
      <div className="p-4 border-b border-white/[0.06] flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-400">
          <Copy size={14} /> {t('Standby replica')}
        </h2>
        {s && (
          <Badge tone={s.status === 'ready' || s.status === 'promoted' ? 'emerald' : s.status === 'failed' ? 'rose' : LIVE.includes(s.status) ? 'sky' : 'neutral'}>
            {stateWord(s.status, t)}
          </Badge>
        )}
      </div>
      <CardBody className="space-y-4">
        <p className="text-xs text-slate-400">
          {cache
            ? t('A replica of this database beside it, where it runs: every write the database acknowledges is on it within a second. You promote it by hand, or arm it to take over when the database does not come back.')
            : t('A second copy of this database beside it, on the host it runs on, replaying its WAL archive and streaming from the primary where the host can: a committed change is on it within a second. You promote it by hand, or arm it to take over when the primary does not come back.')}
        </p>

        {status.isLoading ? (
          <Skeleton className="h-12" />
        ) : !data ? (
          <p className="text-sm text-slate-500">{message(status.error, t('Could not read the standby.'))}</p>
        ) : s?.status === 'building' ? (
          <p className="rounded-lg bg-sky-500/10 p-2 text-xs text-sky-300" data-testid="standby-phase">
            {t('Building the standby: {phase}…', { phase: phase(s.phase) })}
          </p>
        ) : s?.status === 'promoting' ? (
          <>
            <p className="rounded-lg bg-sky-500/10 p-2 text-xs text-sky-300" data-testid="standby-phase">
              {t('Promoting: {phase}…', { phase: phase(s.phase) })}
            </p>
            <p className="text-xs text-slate-400">{downtime}</p>
            {/* A pass that could not finish says why; the next pass, every thirty seconds, tries again. */}
            {s.error && (
              <p className="rounded-lg bg-rose-500/10 p-2 text-xs text-rose-300" data-testid="standby-error">{s.error}</p>
            )}
          </>
        ) : s?.status === 'ready' ? (
          <>
            <div className="space-y-1 text-xs text-slate-300" data-testid="standby-ready">
              {/* How the standby gets its changes: from the primary within a second, or from the archive within a minute. */}
              <p data-testid="standby-receiving">{cache ? (s.streaming ? t('Receiving from the primary.') : t('Its link to the primary is down; it connects again by itself.')) : s.streaming ? t('Streaming from the primary.') : t('Replaying the WAL archive, about a minute behind.')}</p>
              <p>
                {t('Behind the primary')}:{' '}
                {s.lagBytes != null
                  ? t('{bytes} as of {time}', { bytes: formatBytes(s.lagBytes), time: s.measuredAt ? formatDateTime(s.measuredAt) : '' })
                  : t('unknown')}
              </p>
              <p className="font-mono text-slate-400">{s.containerName}</p>
              {s.error && <p className="text-rose-300">{s.error}</p>}
            </div>
            {/* A node whose agent is too old to stream: the standby is on the archive alone until the agent is updated. */}
            {data.streamingRefusal && (
              <p className="rounded-lg bg-amber-500/10 p-2 text-xs text-amber-200" data-testid="standby-streaming-refusal">
                {data.streamingRefusal.message}
              </p>
            )}
            {/* An armed standby whose primary does not answer: what the panel saw, and when it acts unless the primary comes back. */}
            {data.failover && (
              <p className="rounded-lg bg-amber-500/10 p-2 text-xs text-amber-200" data-testid="standby-failover">
                {t('The primary has not answered since {since}: {reason}. The standby is promoted at {at} unless the primary comes back.', {
                  since: formatDateTime(data.failover.since),
                  reason: data.failover.reason,
                  at: formatDateTime(data.failover.at),
                })}
              </p>
            )}
            {s.autoFailover && !data.failover && (
              <p className="text-xs text-slate-400" data-testid="standby-armed">{t('Automatic failover is armed.')}</p>
            )}
            {s.synchronous && (
              <p className="text-xs text-slate-400" data-testid="standby-synchronous">
                {s.streaming ? t('Synchronous replication: the database’s writes wait for the standby.') : t('Synchronous replication is on, and the standby does not stream: the database writes alone until it does.')}
              </p>
            )}
            {!waitsOpen && (
              <p className="text-xs text-slate-400" data-testid="standby-waits">
                {t('Waits: a primary gone for {gone}, or silent for {silent}; paused after {pause} automatic failovers a day.', {
                  gone: formatWait(s.goneAfterSeconds),
                  silent: formatWait(s.silentAfterSeconds),
                  pause: s.pauseAfter,
                })}
              </p>
            )}
            {waitsOpen && (
              <div className="space-y-2 rounded-lg bg-white/[0.03] p-3 text-xs text-slate-300" data-testid="standby-waits-form">
                <label className="block">
                  <span className="text-slate-400">{t('A primary that is gone, after (minutes)')}</span>
                  <Input type="number" min={0.5} step={0.5} value={gone} onChange={(e) => setGone(e.target.value)} className="mt-1 h-8" />
                </label>
                <label className="block">
                  <span className="text-slate-400">{t('A primary that is only silent, after (minutes)')}</span>
                  <Input type="number" min={0.5} step={0.5} value={silent} onChange={(e) => setSilent(e.target.value)} className="mt-1 h-8" />
                </label>
                <label className="block">
                  <span className="text-slate-400">{t('Paused after (automatic failovers a day)')}</span>
                  <Input type="number" min={1} step={1} value={pause} onChange={(e) => setPause(e.target.value)} className="mt-1 h-8" />
                </label>
                <p className="text-slate-500">{t('A primary that only does not answer is never given less time than a gone one. The shortest wait is half a minute.')}</p>
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => saveWaits.mutate()} disabled={busy}>
                    {t('Save the waits')}
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => setWaitsOpen(false)} disabled={busy}>
                    {t('Cancel')}
                  </Button>
                </div>
              </div>
            )}
            {data.promoteRefusal && (
              <p className="rounded-lg bg-amber-500/10 p-2 text-xs text-amber-200" data-testid="standby-promote-refusal">
                {data.promoteRefusal.message}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => setConfirm('planned')} disabled={busy || !!data.promoteRefusal}>
                {t('Promote the standby')}
              </Button>
              {data.promoteRefusal?.code === 'standby_primary_down' && (
                <Button size="sm" variant="secondary" onClick={() => setConfirm('unplanned')} disabled={busy}>
                  {t('Promote without the handover')}
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setGone(String((s.goneAfterSeconds ?? 120) / 60));
                  setSilent(String((s.silentAfterSeconds ?? 600) / 60));
                  setPause(String(s.pauseAfter ?? 3));
                  setWaitsOpen(true);
                }}
                disabled={busy}
              >
                {t('Change the waits')}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => (s.autoFailover ? arm.mutate(false) : setConfirm('arm'))} disabled={busy}>
                {s.autoFailover ? t('Disarm automatic failover') : t('Arm automatic failover')}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => sync.mutate(!s.synchronous)} disabled={busy}>
                {s.synchronous ? t('Turn synchronous replication off') : t('Turn synchronous replication on')}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setConfirm('remove')} disabled={busy}>
                {t('Remove standby')}
              </Button>
            </div>
          </>
        ) : s?.status === 'promoted' ? (
          <>
            <div className="space-y-1 rounded-lg bg-emerald-500/10 p-3 text-xs text-emerald-200" data-testid="standby-promoted">
              <p>
                {s.failoverReason
                  ? t('Promoted on {time} by the automatic failover, without the handover: {reason}.', { time: s.promotedAt ? formatDateTime(s.promotedAt) : '', reason: s.failoverReason })
                  : t('Promoted on {time} ({handover}). The database runs on {volume}.', {
                      time: s.promotedAt ? formatDateTime(s.promotedAt) : '',
                      handover: s.handover === 'unplanned' ? t('without the handover') : t('with the handover'),
                      volume: s.volumeName,
                    })}
              </p>
              {s.failoverReason && (
                <p className="text-amber-200">
                  {t('The database runs on {volume}, and has no standby now: nothing takes over if it fails again.', { volume: s.volumeName })}
                </p>
              )}
            </div>
            {canCreate && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => setConfirm('create')} disabled={busy}>
                  {t('Create standby')}
                </Button>
              </div>
            )}
          </>
        ) : (
          <>
            {s?.error && <p className="rounded-lg bg-rose-500/10 p-2 text-xs text-rose-300">{t('Its last error: {error}', { error: s.error })}</p>}
            {data.refusal ? (
              <p className="text-sm text-slate-500" data-testid="standby-refusal">{data.refusal.message}</p>
            ) : canCreate ? (
              <Button size="sm" onClick={() => setConfirm('create')} disabled={busy}>
                {t('Create standby')}
              </Button>
            ) : null}
          </>
        )}
        {/* The volume a promotion left, beside whichever standby is the newest now (one is built again after an armed standby took over): deleted, or brought back as the standby. */}
        {data?.previous && (
          <div className="space-y-2 rounded-lg bg-white/[0.03] p-3 text-xs text-slate-300" data-testid="standby-previous">
            <p>
              {cache
                ? t('The volume the database ran on before its last promotion, {volume}, is kept until you delete it or bring it back as the standby. It must never be started again as this database: it holds the changes the standby had not received.', {
                    volume: data.previous.volumeName,
                  })
                : t('The volume the database ran on before its last promotion, {volume}, is kept until you delete it or bring it back as the standby. It must never be started again as this database: it holds the changes the standby had not replayed.', {
                    volume: data.previous.volumeName,
                  })}
            </p>
            <p className="text-slate-400">
              {cache
                ? t('Brought back, it is made the database’s replica again, with no copy of the data directory to make; what only it had is lost. From then on it is the standby’s volume.')
                : t('Brought back, it is rewound to the database as it is now, with no copy of the data directory to make; what only it had is lost. From then on it is the standby’s volume.')}
            </p>
            {/* Why the panel would refuse it now (a standby is live, the database is not running, a node's agent is too old). */}
            {data.rewindRefusal && (
              <p className="text-amber-200" data-testid="standby-rewind-refusal">{data.rewindRefusal.message}</p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => setConfirm('rewind')} disabled={busy || !!data.rewindRefusal} data-testid="standby-rewind">
                {t('Bring back as the standby')}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setConfirm('finalize')} disabled={busy}>
                {t('Delete the previous volume')}
              </Button>
            </div>
          </div>
        )}
      </CardBody>

      <ConfirmDialog
        open={confirm === 'create'}
        title={t('Create a standby?')}
        message={cache ? t('A second server is started as the database’s replica, on a volume of its own, and receives the data from the database as it is written. Nothing is copied from the volume.') : t('A base backup is taken and extracted into a new volume, about the size of the data directory, and a second container replays the archive.')}
        confirmLabel={t('Create standby')}
        confirmDisabled={busy}
        onConfirm={() => create.mutate()}
        onClose={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'arm'}
        title={t('Arm the automatic failover?')}
        message={arming}
        confirmLabel={t('Arm automatic failover')}
        confirmWord={db.name}
        confirmDisabled={busy}
        onConfirm={() => arm.mutate(true)}
        onClose={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'planned'}
        title={t('Promote the standby?')}
        message={`${cache ? t('The database’s writes are held until the standby has the last of them, and the standby becomes the database. Nothing the database acknowledged is lost.') : t('The primary is made read-only, its last changes reach the standby, and the standby becomes the database. Nothing committed is lost.')} ${downtime}`}
        confirmLabel={t('Promote the standby')}
        confirmWord={db.name}
        confirmDisabled={busy}
        onConfirm={() => promote.mutate('planned')}
        onClose={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'unplanned'}
        title={t('Promote without the handover?')}
        message={`${cache ? t('The primary does not answer, so its writes cannot be held: what it had not passed on will be missing, and its volume keeps it.') : t('The primary does not answer, so it cannot hand over: what it had not archived (up to a minute of changes) will be missing, and its volume keeps it.')} ${downtime}`}
        confirmLabel={t('Promote without the handover')}
        confirmWord={db.name}
        confirmDisabled={busy}
        onConfirm={() => promote.mutate('unplanned')}
        onClose={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'remove'}
        title={t('Remove the standby?')}
        message={cache ? t('Its container and its volume are deleted.') : t('Its container and its volume are deleted. The base backup it was built from stays in the archive.')}
        confirmLabel={t('Remove standby')}
        confirmDisabled={busy}
        onConfirm={() => remove.mutate()}
        onClose={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'finalize'}
        title={t('Delete {volume}?', { volume: data?.previous?.volumeName ?? '' })}
        message={t('The volume the database ran on before the promotion is deleted. Nothing leads back to it afterwards.')}
        confirmLabel={t('Delete the previous volume')}
        confirmWord={db.name}
        confirmDisabled={busy}
        onConfirm={() => finalize.mutate()}
        onClose={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'rewind'}
        title={t('Bring {volume} back as the standby?', { volume: data?.previous?.volumeName ?? '' })}
        message={cache ? t('The volume is started as the database’s replica again; no copy of the data directory is made. What it holds that the database never saw is lost. From then on it is the standby’s volume: removing the standby deletes it.') : t('The volume is rewound to the database as it is now and started as its standby; no copy of the data directory is made. What it holds that the database never saw is lost. From then on it is the standby’s volume: removing the standby deletes it.')}
        confirmLabel={t('Bring back as the standby')}
        confirmWord={db.name}
        confirmDisabled={busy}
        onConfirm={() => rewind.mutate()}
        onClose={() => setConfirm(null)}
      />
    </Card>
  );
}
