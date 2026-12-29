import { useState, type FormEvent } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Building2,
  Copy,
  HelpCircle,
  Mail,
  Pencil,
  Search,
  ShieldCheck,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { copyText, formatDate, formatDateTime } from '../lib/format.js';
import { stateWord } from '../lib/stateWord.js';
import { fill, msg, useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';
import { useWorkspace } from '../lib/workspace.js';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  ErrorCard,
  Modal,
  Field,
  Input,
  PageHeader,
  Select,
  Skeleton,
  Textarea,
} from '../components/ui.js';
import { useToast } from '../components/Toast.js';
import { CardFold } from '../components/CardFold.js';
import { ActionMenu, PRIMARY_ACTION } from '../components/PageActions.js';
import { PlainRow, RowList } from '../components/RowList.js';
import { AccessGrantsCard } from '../components/access/AccessGrantsCard.js';
import { EmailTemplatesCard } from './workspaces/EmailTemplatesCard.js';
import { TwoFactorPolicyCard } from './workspaces/TwoFactorPolicyCard.js';
import { WorkspaceLimitsCard } from './workspaces/WorkspaceLimitsCard.js';
import { WorkspaceDefaultLimitsCard } from './workspaces/WorkspaceDefaultLimitsCard.js';
import { WorkspaceUsageCard } from './workspaces/WorkspaceUsageCard.js';
import type {
  WorkspaceInvitationEntry,
  WorkspaceMemberAddInput,
  WorkspaceMemberInviteEntry,
  WorkspaceRole,
} from '@ninedeploy/sdk';

/** Each role: its name, and what it may do. */
const ROLES: Record<WorkspaceRole, readonly [string, string]> = {
  owner: [msg('Owner'), msg('Full ownership, workspace deletion, transfers, billing & all admin privileges.')],
  admin: [msg('Admin'), msg('Can create/delete projects, services & databases, invite members and change roles.')],
  member: [msg('Member'), msg('Can deploy applications, edit environment variables, launch shells and view logs.')],
  viewer: [msg('Viewer'), msg('Read-only access. Can inspect service status, topologies, metrics and logs.')],
};

export function Workspaces() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { workspaces, currentWorkspace, switchWorkspace, refreshWorkspaces } = useWorkspace();

  // Compact: what waits for a yes.
  const [pending, setPending] = useState<{ kind: 'transfer' | 'leave' | 'remove'; memberId: number; who: string } | null>(null);
  const [memberSearch, setMemberSearch] = useState('');
  const [showRoleMatrix, setShowRoleMatrix] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'admin' | 'member' | 'viewer'>('member');
  const [lastInvite, setLastInvite] = useState<WorkspaceMemberInviteEntry | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const workspaceId = currentWorkspace?.id;

  const { data: detail, isLoading, isError: detailFailed, error: detailError, refetch: refetchDetail } = useQuery({
    queryKey: ['workspace-detail', workspaceId],
    // The null arm is unreachable: `enabled` only lets the query run once a
    // workspace is current.
    /* v8 ignore start */
    queryFn: () => (workspaceId ? api.workspaces.get(workspaceId) : null),
    /* v8 ignore stop */
    enabled: Boolean(workspaceId),
  });

  const isOwner = detail?.myRole === 'owner' || user?.isOperator === true;
  const isAdmin = isOwner || detail?.myRole === 'admin';

  // N10: only an admin can list invitations. A member opening this page used
  // to ask anyway and get a 403 in the console, so the page does not ask.
  const invitationsQuery = useQuery<WorkspaceInvitationEntry[]>({
    queryKey: ['workspace-invitations', workspaceId],
    /* v8 ignore next 1 -- queryFn never runs when `enabled` is false (no workspace, or not an admin) */
    queryFn: () => (workspaceId ? api.workspaces.listInvitations(workspaceId) : []),
    enabled: Boolean(workspaceId) && isAdmin,
    refetchInterval: 15_000,
  });

  const inviteMutation = useMutation({
    mutationFn: (input: WorkspaceMemberAddInput) =>
      api.workspaces.addMember(workspaceId!, input),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['workspace-detail', workspaceId] });
      queryClient.invalidateQueries({ queryKey: ['workspace-invitations', workspaceId] });
      refreshWorkspaces();
      // The unified endpoint returns either a member row or a pending
      // invitation. When it returns an invitation we surface the accept URL
      // inline so the inviter can copy it without depending on email delivery.
      if (result && 'kind' in result && result.kind === 'invitation') {
        setLastInvite(result);
        setInviteEmail('');
        setInviteRole('member');
        return;
      }
      setInviteOpen(false);
      setInviteEmail('');
      setInviteRole('member');
    },
    // A 403 or a server error used to leave a dead button — surface it in the
    // same banner the form errors use.
    onError: (err: Error) => setError(err.message),
  });

  const revokeInvitationMutation = useMutation({
    mutationFn: (inviteId: number) =>
      api.workspaces.revokeInvitation(workspaceId!, inviteId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['workspace-invitations', workspaceId] });
    },
    // No form is open for a revoke — the inline banner lives inside the
    // invite/edit dialogs — so failures toast instead of dying silently.
    onError: (err: Error) => toast(err.message, 'error'),
  });

  const copyAcceptUrl = async (url: string) => {
    if (await copyText(url)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
    /* copy failed — the link stays selectable for manual copying */
  };

  const updateRoleMutation = useMutation({
    mutationFn: ({ memberId, role }: { memberId: number; role: WorkspaceRole }) =>
      api.workspaces.updateMemberRole(workspaceId!, memberId, { role }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['workspace-detail', workspaceId] });
      refreshWorkspaces();
    },
    onError: (err: Error) => toast(err.message, 'error'),
  });

  const removeMemberMutation = useMutation({
    mutationFn: (memberId: number) => api.workspaces.removeMember(workspaceId!, memberId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['workspace-detail', workspaceId] });
      refreshWorkspaces();
    },
    onError: (err: Error) => toast(err.message, 'error'),
  });

  const updateWsMutation = useMutation({
    mutationFn: (data: { name?: string; description?: string | null }) =>
      api.workspaces.update(workspaceId!, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['workspace-detail', workspaceId] });
      refreshWorkspaces();
      setEditOpen(false);
    },
  });

  const deleteWsMutation = useMutation({
    mutationFn: () => api.workspaces.delete(workspaceId!),
    onSuccess: () => {
      refreshWorkspaces();
      setDeleteOpen(false);
    },
  });

  const handleInvite = async (e: FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim() || !workspaceId) return;
    setError(null);
    setBusy(true);
    try {
      await inviteMutation.mutateAsync({ email: inviteEmail.trim(), role: inviteRole });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to invite member'));
    } finally {
      setBusy(false);
    }
  };

  const openInvite = () => {
    setError(null);
    setLastInvite(null);
    setCopied(false);
    setInviteOpen(true);
  };

  const closeInvite = () => {
    setInviteOpen(false);
    setLastInvite(null);
    setCopied(false);
  };

  const pendingInvites = (invitationsQuery.data ?? []).filter((i) => !i.acceptedAt && !i.revokedAt);

  const handleUpdateWs = async (e: FormEvent) => {
    e.preventDefault();
    if (!editName.trim() || !workspaceId) return;
    setError(null);
    setBusy(true);
    try {
      await updateWsMutation.mutateAsync({
        name: editName.trim(),
        // Both arms are exercised by the edit tests; the instrumenter
        // cannot see this expression.
        /* v8 ignore start */
        description: editDescription.trim() || null,
        /* v8 ignore stop */
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to update workspace'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteWs = async () => {
    // Defensive: the delete dialog only opens from a loaded workspace detail.
    /* v8 ignore start */
    if (!workspaceId) return;
    /* v8 ignore stop */
    setError(null);
    setBusy(true);
    try {
      await deleteWsMutation.mutateAsync();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to delete workspace'));
    } finally {
      setBusy(false);
    }
  };

  // N17: limits and usage are read by everyone; an operator edits the limits, sees the cost, and sets what a later workspace starts with.
  const limits = (
    <>
      {workspaceId !== undefined && <WorkspaceLimitsCard workspaceId={workspaceId} />}
      {workspaceId !== undefined && <WorkspaceUsageCard workspaceId={workspaceId} />}
      <WorkspaceDefaultLimitsCard />
    </>
  );

  const matchesSearch = (m: { name?: string | null; email: string }) => {
    if (!memberSearch.trim()) return true;
    const q = memberSearch.toLowerCase();
    return (m.name?.toLowerCase().includes(q) ?? false) || m.email.toLowerCase().includes(q);
  };
  const openEdit = () => {
    setEditName(detail!.name);
    setEditDescription(detail!.description ?? '');
    setEditOpen(true);
  };
  const openDelete = () => {
    setError(null);
    setDeleteOpen(true);
  };
  const memberDialog = (
    <ConfirmDialog
      open={pending !== null}
      title={pending?.kind === 'transfer' ? t('Make {name} the owner?', { name: pending.who }) : pending?.kind === 'leave' ? t('Leave this workspace?') : t('Remove {email}?', { email: pending?.who ?? '' })}
      message={pending?.kind === 'transfer'
        ? t('A workspace has one owner. Whoever owns it now becomes an admin, and cannot take the seat back.')
        : pending?.kind === 'leave'
          ? t('You lose access to its projects, services and databases. An admin can invite you again.')
          : t('They lose access to its projects, services and databases. What they made stays.')}
      confirmLabel={pending?.kind === 'transfer' ? t('Transfer Owner') : pending?.kind === 'leave' ? t('Leave') : t('Remove')}
      onConfirm={() => {
        if (pending?.kind === 'transfer') updateRoleMutation.mutate({ memberId: pending.memberId, role: 'owner' });
        else if (pending) removeMemberMutation.mutate(pending.memberId);
      }}
      onClose={() => setPending(null)}
    />
  );
  const dialogs = (
    <>
      {/* Invite Member Dialog */}
      {inviteOpen && (
        <Modal onClose={closeInvite} title={lastInvite ? t('Invitation Sent') : t('Invite Team Member')}>
          {lastInvite ? (
            <div className="space-y-4">
              <p className="text-sm text-slate-300">
                {fill(
                  t(
                    'A pending invitation has been created for {email}. The recipient joins this workspace by opening the accept link below while signed in with that address — or after creating an account with it.',
                  ),
                  { email: <strong className="text-white">{lastInvite.email}</strong> },
                )}
              </p>
              <Field label={t('Accept link')}>
                <div className="flex items-stretch gap-2">
                  <Input
                    readOnly
                    value={lastInvite.acceptUrl}
                    onFocus={(e) => e.currentTarget.select()}
                    className="font-mono text-[11px]"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => copyAcceptUrl(lastInvite.acceptUrl)}
                    title={t('Copy accept link')}
                  >
                    <Copy size={14} />
                    <span>{copied ? t('Copied') : t('Copy')}</span>
                  </Button>
                </div>
              </Field>
              <p className="text-[11px] text-slate-500">
                {t('The link expires on {date}. An email was also dispatched if a notification channel is configured.', {
                  date: formatDateTime(lastInvite.expiresAt),
                })}
              </p>
              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" onClick={closeInvite}>
                  {t('Done')}
                </Button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleInvite} className="space-y-4">
              <Field label={t('User Email')}>
                <Input
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="developer@acme.com"
                  autoFocus
                />
              </Field>

              <Field label={t('Workspace Role')}>
                <Select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as 'admin' | 'member' | 'viewer')}
                >
                  <option value="admin">{t('Admin — Full control over workspace & members')}</option>
                  <option value="member">{t('Member — Can manage and deploy applications')}</option>
                  <option value="viewer">{t('Viewer — Read-only access to resources')}</option>
                </Select>
              </Field>

              <p className="text-[11px] text-slate-500">
                {/* r604: whether the address has an account is not revealed here. */}
                {user?.isOperator
                  ? t('If the email already belongs to a user, they are added immediately; otherwise a pending invitation is created.')
                  : t('A pending invitation is created for the address — whether or not it already has an account — and the recipient accepts it from the link.')}
              </p>

              {error && <p className="text-xs text-rose-400">{error}</p>}

              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="secondary" onClick={closeInvite}>
                  {t('Cancel')}
                </Button>
                <Button type="submit" disabled={busy || !inviteEmail.trim()}>
                  {busy ? t('Inviting…') : t('Send Invite')}
                </Button>
              </div>
            </form>
          )}
        </Modal>
      )}

      {/* Edit Workspace Dialog */}
      {editOpen && (
        <Modal onClose={() => setEditOpen(false)} title={t('Edit Workspace')}>
          <form onSubmit={handleUpdateWs} className="space-y-4">
            <Field label={t('Workspace Name')}>
              <Input
                required
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                autoFocus
              />
            </Field>

            <Field label={t('Description')}>
              <Textarea
                rows={2}
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                placeholder={t('Workspace description')}
              />
            </Field>

            {error && <p className="text-xs text-rose-400">{error}</p>}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="secondary" onClick={() => setEditOpen(false)}>
                {t('Cancel')}
              </Button>
              <Button type="submit" disabled={busy || !editName.trim()}>
                {busy ? t('Saving…') : t('Save Changes')}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Delete Workspace Confirmation Dialog */}
      {deleteOpen && (
        <Modal onClose={() => setDeleteOpen(false)} title={t('Delete Workspace')}>
          <div className="space-y-4">
            <p className="text-sm text-slate-300">
              {fill(t('Are you sure you want to permanently delete {name}? This action cannot be undone.'), {
                name: <strong className="text-white">{detail?.name}</strong>,
              })}
            </p>

            {error && <p className="text-xs text-rose-400">{error}</p>}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="secondary" onClick={() => setDeleteOpen(false)}>
                {t('Cancel')}
              </Button>
              <Button variant="danger" disabled={busy} onClick={handleDeleteWs}>
                {busy ? t('Deleting…') : t('Yes, Delete Workspace')}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );

  // Without this a workspace that did not load looked like one with nobody in it.
  const loadError = detailFailed && !detail && (
    <ErrorCard title={t('Could not load this workspace')} error={detailError} onRetry={() => void refetchDetail()} />
  );

  if (isCompact) {
    const members = detail?.members ?? [];
    return (
      <div className="space-y-10">
        <PageHeader
          title={detail?.name ?? t('Workspaces')}
          subtitle={detail?.description || t('The people here share the projects, services and databases of this workspace.')}
          actions={(
            <>
              {workspaces.length > 1 && (
                <Select aria-label={t('Active workspace')} value={currentWorkspace?.id ? String(currentWorkspace.id) : ''} onChange={(e) => switchWorkspace(Number(e.target.value))} className="h-11 w-full sm:w-auto sm:max-w-56">
                  {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                </Select>
              )}
              {isAdmin && detail && <button type="button" onClick={openInvite} className={PRIMARY_ACTION}><UserPlus size={18} aria-hidden="true" /> {t('Invite Member')}</button>}
              {detail && (
                <ActionMenu
                  label={t('Workspace actions')}
                  groups={[
                    [{ icon: Pencil, label: t('Edit Details'), run: isAdmin ? openEdit : undefined }],
                    [{ icon: Trash2, label: t('Delete Workspace'), run: isOwner ? openDelete : undefined, danger: true }],
                  ]}
                />
              )}
            </>
          )}
        />

        <section>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-xl font-semibold">{t('Team Members')}</h2>
            {/* A handful of people needs no search. */}
            {members.length > 8 && <Input type="search" aria-label={t('Search member...')} placeholder={t('Search member...')} value={memberSearch} onChange={(e) => setMemberSearch(e.target.value)} className="max-w-56" />}
          </div>
          {isLoading ? <Skeleton className="h-24 w-full" /> : loadError || (
            <RowList label={t('Team Members')}>
              {members.filter(matchesSearch).map((m) => {
                const isMe = m.userId === user?.id;
                const who = m.name || m.email;
                const mayGo = (isAdmin || isMe) && m.role !== 'owner';
                return (
                  <PlainRow
                    key={m.id}
                    mark={<span aria-hidden="true" className="grid h-9 w-9 place-items-center rounded-full bg-raised text-sm font-semibold">{who[0]?.toUpperCase()}</span>}
                    name={<span className="break-words">{who}{isMe && <span className="ml-2 text-sm font-normal text-dim">{t('You')}</span>}</span>}
                    about={m.name ? <span className="break-all">{m.email}</span> : undefined}
                    action={(
                      <div className="flex items-center gap-1">
                        {isAdmin && m.role !== 'owner' ? (
                          <Select
                            aria-label={t('Role of {name}', { name: who })}
                            value={m.role}
                            onChange={(e) => {
                              const role = e.target.value as WorkspaceRole;
                              // The owner's seat cannot be taken back: ask first.
                              if (role === 'owner') setPending({ kind: 'transfer', memberId: m.id, who });
                              else updateRoleMutation.mutate({ memberId: m.id, role });
                            }}
                            className="w-auto"
                          >
                            {(['admin', 'member', 'viewer'] as const).map((role) => <option key={role} value={role}>{t(ROLES[role][0])}</option>)}
                            {isOwner && <option value="owner">{t('Transfer Owner')}</option>}
                          </Select>
                        ) : <span className="text-sm text-dim">{t(ROLES[m.role][0])}</span>}
                        <ActionMenu
                          quiet
                          label={t('Actions for {name}', { name: who })}
                          groups={[[{ icon: UserMinus, label: isMe ? t('Leave Workspace') : t('Remove Member'), run: mayGo ? () => setPending({ kind: isMe ? 'leave' : 'remove', memberId: m.id, who }) : undefined, danger: true }]]}
                        />
                      </div>
                    )}
                  />
                );
              })}
            </RowList>
          )}
        </section>

        {isAdmin && invitationsQuery.isError && !invitationsQuery.data && (
          <ErrorCard title={t('Could not load the invitations')} error={invitationsQuery.error} onRetry={() => void invitationsQuery.refetch()} />
        )}
        {isAdmin && pendingInvites.length > 0 && (
          <section>
            <h2 className="mb-3 font-display text-xl font-semibold">{t('Invited, not here yet')}</h2>
            <RowList label={t('Invited, not here yet')}>
              {pendingInvites.map((inv) => (
                <PlainRow
                  key={inv.id}
                  mark={<Mail size={18} className="text-dim" aria-hidden="true" />}
                  name={<span className="break-all">{inv.email}</span>}
                  about={(
                    <>
                      <span>{t(ROLES[inv.role][0])}</span>
                      <span>{t('Invited by {name} · expires {date}', { name: inv.invitedByName ?? t('someone'), date: formatDate(inv.expiresAt) })}</span>
                    </>
                  )}
                  action={<Button variant="secondary" onClick={() => revokeInvitationMutation.mutate(inv.id)}>{t('Revoke')}</Button>}
                />
              ))}
            </RowList>
          </section>
        )}

        <div className="space-y-3">
          <CardFold id="workspace-roles" title={t('What each role may do')} hint={t('Owner, admin, member and viewer')}>
            <dl className="grid gap-4 px-4 text-sm sm:grid-cols-2">
              {Object.values(ROLES).map(([role, may]) => <div key={role}><dt className="font-semibold">{t(role)}</dt><dd className="mt-0.5 text-dim">{t(may)}</dd></div>)}
            </dl>
          </CardFold>
          {workspaceId !== undefined && <CardFold id="workspace-limits" title={t('Limits and usage')} hint={t('How much this workspace may use, and what it used')}>{limits}</CardFold>}
          {isAdmin && workspaceId !== undefined && (
            <>
              <CardFold id="workspace-access" title={t('Access to one project')} hint={t('For someone who should not see the whole workspace')}><AccessGrantsCard workspaceId={workspaceId} cap="admin" /></CardFold>
              <CardFold id="workspace-more" title={t('Sign-in and emails')} hint={t('Two-factor for everyone, and the text of the emails')}>
                <TwoFactorPolicyCard workspaceId={workspaceId} />
                <EmailTemplatesCard workspaceId={workspaceId} />
              </CardFold>
            </>
          )}
        </div>

        {memberDialog}
        {dialogs}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <PageHeader
        icon={<Building2 size={18} />}
        title={t('Workspaces & Teams')}
        subtitle={t('Organize applications, manage team access, and assign workspace-level roles.')}
        actions={
          <Select
            aria-label={t('Active workspace')}
            value={currentWorkspace?.id ? String(currentWorkspace.id) : ''}
            onChange={(e) => switchWorkspace(Number(e.target.value))}
            className="w-auto min-w-56 max-w-sm"
          >
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} ({w.myRole})
              </option>
            ))}
          </Select>
        }
      />

      {/* Active Workspace Info Card */}
      {detail && (
        <Card className="p-6">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2.5">
                <h2 className="text-lg font-semibold text-white">{detail.name}</h2>
                <Badge tone="indigo" className="text-xs uppercase">
                  {detail.myRole}
                </Badge>
              </div>
              <p className="text-xs text-slate-500 font-mono">{t('slug: {slug}', { slug: detail.slug })}</p>
              {detail.description && (
                <p className="text-sm text-slate-300 mt-2">{detail.description}</p>
              )}
            </div>

            {isAdmin && (
              <Button
                variant="secondary"
                size="sm"
                onClick={openEdit}
              >
                {t('Edit Details')}
              </Button>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mt-6 pt-6 border-t border-white/5">
            <div>
              <div className="text-xs text-slate-500">{t('Total Members')}</div>
              <div className="text-xl font-bold text-white mt-0.5">{detail.memberCount ?? detail.members?.length ?? 1}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">{t('Scoped Projects')}</div>
              <div className="text-xl font-bold text-white mt-0.5">{detail.projectCount ?? 0}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">{t('Your Permission')}</div>
              <div className="text-sm font-semibold text-indigo-300 mt-1 capitalize">{detail.myRole}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">{t('Created')}</div>
              <div className="text-sm text-slate-300 mt-1">
                {formatDate(detail.createdAt)}
              </div>
            </div>
          </div>
        </Card>
      )}

      {limits}

      {/* Team Members Management */}
      <Card className="p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-5">
          <div className="flex items-center gap-2">
            <Users size={18} className="text-indigo-400" />
            <h2 className="text-base font-semibold text-white">{t('Team Members')}</h2>
            <span className="text-xs text-slate-500">
              ({detail?.members?.length ?? 0})
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Search filter */}
            <div className="relative w-full sm:w-48">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
              <Input
                type="text"
                placeholder={t('Search member...')}
                value={memberSearch}
                onChange={(e) => setMemberSearch(e.target.value)}
                className="pl-7 h-8 text-xs font-mono"
              />
            </div>

            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowRoleMatrix(!showRoleMatrix)}
              title={t('View workspace role permissions guide')}
              className="text-xs h-8"
            >
              <HelpCircle size={13} />
              <span>{t('Roles Guide')}</span>
            </Button>

            {isAdmin && (
              <Button
                size="sm"
                className="h-8"
                onClick={openInvite}
              >
                <UserPlus size={14} />
                <span>{t('Invite Member')}</span>
              </Button>
            )}
          </div>
        </div>

        {/* Role Matrix Explainer Banner */}
        {showRoleMatrix && (
          <div className="mb-5 rounded-xl border border-indigo-500/20 bg-indigo-500/[0.04] p-4 text-xs space-y-3 nd-fade">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-indigo-200 flex items-center gap-1.5">
                <ShieldCheck size={14} /> {t('Workspace Role & Permissions Matrix')}
              </span>
              <button
                type="button"
                onClick={() => setShowRoleMatrix(false)}
                className="text-slate-400 hover:text-slate-200"
              >
                ✕
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-1 font-mono text-[11px]">
              <div className="rounded-lg bg-black/40 p-2.5 border border-white/5 space-y-1">
                <div className="font-bold text-indigo-300">👑 {t('Owner')}</div>
                <p className="text-slate-400 text-[10px] font-sans">{t(ROLES.owner[1])}</p>
              </div>
              <div className="rounded-lg bg-black/40 p-2.5 border border-white/5 space-y-1">
                <div className="font-bold text-emerald-300">🛡️ {t('Admin')}</div>
                <p className="text-slate-400 text-[10px] font-sans">{t(ROLES.admin[1])}</p>
              </div>
              <div className="rounded-lg bg-black/40 p-2.5 border border-white/5 space-y-1">
                <div className="font-bold text-sky-300">⚙️ {t('Member')}</div>
                <p className="text-slate-400 text-[10px] font-sans">{t(ROLES.member[1])}</p>
              </div>
              <div className="rounded-lg bg-black/40 p-2.5 border border-white/5 space-y-1">
                <div className="font-bold text-slate-300">👁️ {t('Viewer')}</div>
                <p className="text-slate-400 text-[10px] font-sans">{t(ROLES.viewer[1])}</p>
              </div>
            </div>
          </div>
        )}

        {isLoading ? (
          <div className="py-8 text-center text-sm text-slate-500 font-mono">{t('Loading team members…')}</div>
        ) : loadError || (
          <div className="divide-y divide-white/5">
            {detail?.members
              ?.filter(matchesSearch)
              .map((m) => {
                const isMe = m.userId === user?.id;
                const isWsOwner = m.role === 'owner';

                return (
                  <div
                    key={m.id}
                    className="flex flex-col sm:flex-row sm:items-center justify-between py-3.5 gap-3"
                  >
                    <div className="flex items-center gap-3">
                      <div className="grid h-9 w-9 place-items-center rounded-full bg-indigo-500/15 text-sm font-semibold text-indigo-300 ring-1 ring-inset ring-indigo-500/20">
                        {(m.name || m.email || '?')[0]?.toUpperCase()}
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-slate-200">
                            {m.name || m.email}
                          </span>
                          {isMe && (
                            <Badge tone="neutral" className="text-[10px] py-0 px-1.5">
                              {t('You')}
                            </Badge>
                          )}
                        </div>
                        <div className="text-xs text-slate-500">{m.email}</div>
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      {/* Role Selector or Badge */}
                      {isAdmin && !isWsOwner ? (
                        <Select aria-label={t('Role of {name}', { name: m.name || m.email })}
                          value={m.role}
                          onChange={(e) =>
                            updateRoleMutation.mutate({
                              memberId: m.id,
                              role: e.target.value as WorkspaceRole,
                            })
                          }
                          className="h-7 text-xs w-28"
                        >
                          <option value="admin">{t('Admin')}</option>
                          <option value="member">{t('Member')}</option>
                          <option value="viewer">{t('Viewer')}</option>
                          {isOwner && <option value="owner">{t('Transfer Owner')}</option>}
                        </Select>
                      ) : (
                        <Badge
                          tone={m.role === 'owner' ? 'indigo' : m.role === 'admin' ? 'emerald' : 'neutral'}
                          className="capitalize text-xs"
                        >
                          {stateWord(m.role, t)}
                        </Badge>
                      )}

                      {/* Member Removal / Leave */}
                      {(isAdmin || isMe) && !isWsOwner && (
                        <Button
                          variant="danger"
                          size="sm"
                          className="h-7 px-2"
                          title={isMe ? t('Leave Workspace') : t('Remove Member')}
                          onClick={() => {
                            setPending({ kind: isMe ? 'leave' : 'remove', memberId: m.id, who: m.email });
                          }}
                        >
                          <UserMinus size={13} />
                          <span className="text-xs">{isMe ? t('Leave') : t('Remove')}</span>
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        )}
      </Card>

      {/* Pending Invitations */}
      {isAdmin && invitationsQuery.isError && !invitationsQuery.data && (
        <ErrorCard title={t('Could not load the invitations')} error={invitationsQuery.error} onRetry={() => void invitationsQuery.refetch()} />
      )}
      {isAdmin && pendingInvites.length > 0 && (
        <Card className="p-6">
          <div className="flex items-center gap-2 mb-4">
            <Mail size={18} className="text-amber-300" />
            <h2 className="text-base font-semibold text-white">{t('Pending Invitations')}</h2>
            <span className="text-xs text-slate-500">({pendingInvites.length})</span>
          </div>
          <div className="divide-y divide-white/5">
            {pendingInvites.map((inv) => {
              const expires = new Date(inv.expiresAt);
              return (
                <div
                  key={inv.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between py-3 gap-3"
                >
                  <div className="space-y-0.5">
                    <div className="text-sm font-medium text-slate-200">{inv.email}</div>
                    <div className="text-[11px] text-slate-500">
                      {t('Invited by {name} · expires {date}', {
                        name: inv.invitedByName ?? t('someone'),
                        date: formatDate(expires),
                      })}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge tone="amber" className="capitalize text-[10px]">
                      {stateWord(inv.role, t)}
                    </Badge>
                    <Button
                      variant="secondary"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={async () => {
                        const acceptUrl = `${window.location.origin}/invite/${(inv as WorkspaceInvitationEntry & { token?: string }).token ?? ''}`;
                        // The list endpoint intentionally omits the cleartext
                        // token (only the accept URL is returned at create
                        // time). For revocation we don't need the URL — the
                        // backend only needs the invite id.
                        void acceptUrl;
                        revokeInvitationMutation.mutate(inv.id);
                      }}
                    >
                      {t('Revoke')}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {/* 0.15: project and environment access grants (workspace admins). */}
      {isAdmin && workspaceId !== undefined && <AccessGrantsCard workspaceId={workspaceId} cap="admin" />}
      {isAdmin && workspaceId !== undefined && <EmailTemplatesCard workspaceId={workspaceId} />}
      {isAdmin && workspaceId !== undefined && <TwoFactorPolicyCard workspaceId={workspaceId} />}

      {/* Danger Zone (Workspace Deletion) */}
      {isOwner && (
        <Card className="p-6 border-rose-500/20 bg-rose-500/[0.02]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-rose-300">{t('Delete Workspace')}</h3>
              <p className="text-xs text-slate-400 mt-1">
                {t('Permanently delete this workspace and detach all scoped resources.')}
              </p>
            </div>
            <Button
              variant="danger"
              size="sm"
              onClick={openDelete}
            >
              <Trash2 size={14} />
              <span>{t('Delete Workspace')}</span>
            </Button>
          </div>
        </Card>
      )}

      {memberDialog}
      {dialogs}
    </div>
  );
}
