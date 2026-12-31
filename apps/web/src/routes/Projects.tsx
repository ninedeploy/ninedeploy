import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Edit2, FolderKanban, KeyRound, Plus, Trash2, Users } from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useWorkspace } from '../lib/workspace.js';
import { useTagScope } from '../lib/projects.js';
import { ActionMenu, PRIMARY_ACTION } from '../components/PageActions.js';
import { PlainRow, RowList } from '../components/RowList.js';
import { useToast } from '../components/Toast.js';
import { Badge, Button, Card, ConfirmDialog, EmptyState, ErrorCard, Field, Input, Modal, PageHeader, Skeleton, Switch, Textarea } from '../components/ui.js';
import { formatDateTime } from '../lib/format.js';
import { useT } from '../lib/i18n.js';
import { usePanelLayout } from '../lib/layout.js';
import type { ProjectEntry } from '@ninedeploy/sdk';
import { ProjectAccessModal } from '../components/access/ProjectAccessModal.js';
import { EnvCard } from '../components/EnvCard.js';

/**
 * Projects page.
 *
 * Replaces the old placeholder that lived inside the top-bar project switcher.
 * Projects are N-N scoped: a single project can hold any number of services and
 * a service can be tagged into multiple projects, so this page is a flat list
 * with a per-row "scope" tag (workspace membership + service count). The
 * same flat structure makes it cheap to add a project — no service moves
 * around just because you reorganise the project hierarchy.
 */
export function Projects() {
  const t = useT();
  const { isCompact } = usePanelLayout();
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { workspaces, currentWorkspace } = useWorkspace();
  const scope = useTagScope();
  const operator = user?.isOperator === true;
  const activeWorkspaceId = currentWorkspace?.id ?? null;

  const { data: projects = [], isLoading, isError, error, refetch } = useQuery({
    queryKey: ['projects', activeWorkspaceId],
    queryFn: async () => {
      const list = await api.projects.list(activeWorkspaceId ? `?workspaceId=${activeWorkspaceId}` : '');
      return list ?? [];
    },
  });

  // ── Create / edit / delete dialogs share a single set of state ─────────
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ProjectEntry | null>(null);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  // X4: the project's private network — set on an existing project only.
  const [privateNetwork, setPrivateNetwork] = useState(false);
  const [workspaceId, setWorkspaceId] = useState<number | ''>('');
  const [pendingDelete, setPendingDelete] = useState<ProjectEntry | null>(null);
  // 0.15: who reaches a project and why (project admins; the server decides).
  const [accessFor, setAccessFor] = useState<ProjectEntry | null>(null);
  // 0.16.1: shared variables, deep-linkable as /projects?env=<id> (the
  // service Environment tab links here for the variables it inherits).
  const [searchParams, setSearchParams] = useSearchParams();
  const envProjectId = Number(searchParams.get('env')) || null;
  const envProject = envProjectId != null ? (projects.find((p) => p.id === envProjectId) ?? null) : null;
  const openEnv = (id: number | null) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id == null) next.delete('env');
        else next.set('env', String(id));
        return next;
      },
      { replace: true },
    );

  const openCreate = () => {
    setEditing(null);
    setName('');
    setSlug('');
    setDescription('');
    setPrivateNetwork(false);
    setWorkspaceId(activeWorkspaceId ?? '');
    setShowForm(true);
  };
  const openEdit = (p: ProjectEntry) => {
    setEditing(p);
    setName(p.name);
    setSlug(p.slug);
    setDescription(p.description ?? '');
    setPrivateNetwork(p.privateNetwork === true);
    setWorkspaceId(p.workspaceId ?? '');
    setShowForm(true);
  };
  const closeForm = () => {
    setShowForm(false);
  };

  const saveMutation = useMutation({
    mutationFn: () => {
      const descriptionValue: string | null = description.trim() ? description.trim() : null;
      const payload = {
        name: name.trim(),
        // r214: the slug is set once, at create. The update schema has no
        // slug, so an edited one was silently stripped while the form said
        // "changing it is fine" and the save toasted success.
        ...(!editing && slug.trim() ? { slug: slug.trim() } : {}),
        description: descriptionValue,
        workspaceId: workspaceId === '' ? null : Number(workspaceId),
        // X4: the private network belongs to an existing project.
        ...(editing ? { privateNetwork } : {}),
      };
      return editing
        ? api.projects.update(editing.id, payload)
        : api.projects.create(payload);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      setShowForm(false);
      toast(editing ? t('Project updated') : t('Project created'), 'success');
    },
    onError: (err: unknown) => {
      toast(err instanceof Error ? err.message : t('Could not save the project'), 'error');
    },
  });
  const submitForm = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      toast(t('Name is required'), 'error');
      return;
    }
    saveMutation.mutate();
  };

  const deleteMutation = useMutation({
    mutationFn: (id: number) => api.projects.remove(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      queryClient.invalidateQueries({ queryKey: ['services'] });
      setPendingDelete(null);
      toast(t('Project deleted — services inside it were detached, not removed'), 'success');
    },
    onError: (err: unknown) => {
      toast(err instanceof Error ? err.message : t('Could not delete the project'), 'error');
    },
  });

  // `/services` filters off the shared tag scope, not a query string: set the
  // chip so the list actually narrows and the selection stays visible.
  const showServices = (p: ProjectEntry) => {
    scope.setProjectIds([p.id]);
    navigate('/services');
  };
  const dialogs = (
    <>
      {/* Create / Edit form modal */}
      {showForm && (
        <Modal
          onClose={closeForm}
          title={editing ? t('Edit project') : t('New project')}
        >
          <form onSubmit={submitForm} className="space-y-4">
            <Field label={t('Name')}>
              <Input
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('e.g. Acme Web')}
                maxLength={63}
              />
            </Field>
            <Field
              label={t('Slug')}
              hint={editing
                ? t('The unique identifier. It is fixed once the project exists.')
                : t('Optional. Lower-case, hyphen-separated. Generated from the name when empty.')}
            >
              <Input
                value={slug}
                readOnly={!!editing}
                disabled={!!editing}
                onChange={(e) => setSlug(e.target.value)}
                placeholder={editing ? '' : 'acme-web'}
                maxLength={63}
              />
            </Field>
            <Field label={t('Description')} hint={t('A short note about what this project is for. Optional.')}>
              <Textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('Frontend, marketing site, and any related infra.')}
                maxLength={500}
              />
            </Field>
            {/* X4: the private network — an existing project's switch. */}
            {editing && (
              <div className="flex items-start justify-between gap-4 rounded-lg border border-slate-800 bg-slate-900/40 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-slate-200">{t('Private network')}</div>
                  <div className="text-xs text-slate-500 mt-0.5">
                    {t('The Docker services of this project reach each other by service name (http://<service slug>:<port>) on the same server, and its Swarm services reach each other and those on the panel server. Each one joins at its next deploy. Compose stacks do not join.')}
                  </div>
                </div>
                <Switch checked={privateNetwork} onChange={setPrivateNetwork} label={t('Private network')} />
              </div>
            )}
            <Field
              label={t('Workspace')}
              hint={t('Pick a workspace to scope this project. Operators may also leave it unscoped (shared).')}
            >
              <select
                value={String(workspaceId)}
                onChange={(e) => setWorkspaceId(e.target.value === '' ? '' : Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-1.5 text-sm outline-none focus:border-indigo-500"
              >
                <option value="">{t('No workspace (operator-shared)')}</option>
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </Field>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="secondary" onClick={closeForm}>
                {t('Cancel')}
              </Button>
              <Button type="submit" disabled={saveMutation.isPending || !name.trim()}>
                {saveMutation.isPending ? t('Saving…') : editing ? t('Save changes') : t('Create project')}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      <ConfirmDialog
        open={pendingDelete != null}
        title={t('Delete project')}
        message={
          pendingDelete
            ? // F922: the server refuses (409) deleting a workspace project
              // that still holds databases; only a personal one detaches them.
              pendingDelete.workspaceId != null && pendingDelete.databaseCount > 0
              ? pendingDelete.databaseCount === 1
                ? t('"{name}" still holds {n} database: a workspace project cannot be deleted while it holds databases — delete them first. Services inside it are detached when it is deleted — they are NOT deleted.', { name: pendingDelete.name, n: pendingDelete.databaseCount })
                : t('"{name}" still holds {n} databases: a workspace project cannot be deleted while it holds databases — delete them first. Services inside it are detached when it is deleted — they are NOT deleted.', { name: pendingDelete.name, n: pendingDelete.databaseCount })
              : t('Delete "{name}"? The services and databases in it stay and keep running; they only leave the project.', { name: pendingDelete.name })
            : ''
        }
        confirmLabel={t('Delete')}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        onClose={() => setPendingDelete(null)}
      />

      {accessFor && <ProjectAccessModal project={accessFor} onClose={() => setAccessFor(null)} />}

      {envProject && (
        <Modal wide onClose={() => openEnv(null)} title={t('{name} · shared variables', { name: envProject.name })}>
          <EnvCard serviceId={envProject.id} variant="project" />
        </Modal>
      )}
    </>
  );

  if (isCompact) {
    const noTeam = !operator && workspaces.length === 0;
    return (
      <div>
        <PageHeader
          title={t('Projects')}
          subtitle={t('Services that belong together, with variables they share. A service can be in several projects.')}
          actions={projects.length > 0 && !noTeam && <button type="button" onClick={openCreate} className={PRIMARY_ACTION}><Plus size={18} aria-hidden="true" /> {t('New project')}</button>}
        />
        {noTeam ? (
          <EmptyState icon={<FolderKanban size={26} />} title={t('No workspaces yet')} hint={t('Projects need a workspace to live in. Ask an operator to invite you into one first.')} />
        ) : isLoading ? <Skeleton className="h-32 w-full" /> : isError ? (
          <ErrorCard title={t("Couldn't load projects")} error={error} onRetry={() => refetch()} />
        ) : projects.length === 0 ? (
          <EmptyState
            icon={<FolderKanban size={26} />}
            title={t('No projects yet')}
            hint={t('Create your first project to start grouping services and shared env vars.')}
            action={<Button onClick={openCreate}><Plus size={16} /> {t('Create project')}</Button>}
          />
        ) : (
          <RowList label={t('Projects')}>
            {projects.map((p) => (
              <PlainRow
                key={p.id}
                mark={<FolderKanban size={18} className="text-dim" aria-hidden="true" />}
                name={<button type="button" onClick={() => showServices(p)} title={t('Show its services')} className="break-words text-left underline-offset-4 hover:underline">{p.name}</button>}
                about={(
                  <>
                    <span>{p.serviceCount === 1 ? t('{n} service', { n: 1 }) : t('{n} services', { n: p.serviceCount })}</span>
                    {p.databaseCount > 0 && <span>{p.databaseCount === 1 ? t('{n} database', { n: 1 }) : t('{n} databases', { n: p.databaseCount })}</span>}
                    {p.privateNetwork && <span>{t('Private network')}</span>}
                    {/* One workspace needs no name: everything is in it. */}
                    {workspaces.length > 1 && <span>{p.workspaceId ? (workspaces.find((w) => w.id === p.workspaceId)?.name ?? t('Another workspace')) : t('No workspace')}</span>}
                    {p.description && <span className="min-w-0 truncate">{p.description}</span>}
                  </>
                )}
                action={(
                  <ActionMenu
                    quiet
                    label={t('Actions for {name}', { name: p.name })}
                    groups={[
                      [
                        { icon: KeyRound, label: t('Shared variables'), run: () => openEnv(p.id) },
                        { icon: Users, label: t('Who has access'), run: p.workspaceId != null ? () => setAccessFor(p) : undefined },
                        { icon: Edit2, label: t('Edit project'), run: operator ? () => openEdit(p) : undefined },
                      ],
                      [{ icon: Trash2, label: t('Delete project'), run: operator ? () => setPendingDelete(p) : undefined, danger: true }],
                    ]}
                  />
                )}
              />
            ))}
          </RowList>
        )}
        {dialogs}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<FolderKanban size={18} />}
        title={t('Projects')}
        subtitle={t('Group services and shared environment variables by purpose. A service can be tagged into many projects.')}
        actions={
          <Button onClick={openCreate} disabled={!operator && workspaces.length === 0}>
            <Plus size={16} /> {t('New project')}
          </Button>
        }
      />

      {!operator && workspaces.length === 0 && (
        <Card>
          <EmptyState
            icon={<FolderKanban size={26} />}
            title={t('No workspaces yet')}
            hint={t('Projects need a workspace to live in. Ask an operator to invite you into one first.')}
          />
        </Card>
      )}

      {isLoading ? (
        <Card className="p-5"><Skeleton className="h-10 w-full" /></Card>
      ) : isError ? (
        <ErrorCard title={t("Couldn't load projects")} error={error} onRetry={() => refetch()} />
      ) : projects.length === 0 ? (
        <Card>
          <EmptyState
            icon={<FolderKanban size={26} />}
            title={t('No projects yet')}
            hint={operator
              ? t('Create your first project to start grouping services and shared env vars.')
              : t('No projects in this workspace yet. Ask an operator to create one.')}
            action={
              operator ? (
                <Button onClick={openCreate}>
                  <Plus size={16} /> {t('Create project')}
                </Button>
              ) : null
            }
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <table className="nd-stack w-full text-sm">
            <thead>
              <tr className="border-b border-white/5 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-5 py-3 font-medium">{t('Name')}</th>
                <th className="px-5 py-3 font-medium">{t('Scope')}</th>
                <th className="px-5 py-3 font-medium">{t('Resources')}</th>
                <th className="px-5 py-3 font-medium">{t('Updated')}</th>
                <th className="px-5 py-3" />
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => {
                const ws = p.workspaceId ? workspaces.find((w) => w.id === p.workspaceId) : null;
                return (
                  <tr key={p.id} className="border-b border-white/5 last:border-0 hover:bg-white/[0.02]">
                    <td className="px-5 py-3">
                      <button
                        type="button"
                        onClick={() => showServices(p)}
                        className="text-left"
                      >
                        <div className="font-medium text-slate-200 hover:text-indigo-300">{p.name}</div>
                        {p.description && (
                          <div className="text-xs text-slate-500 mt-0.5 line-clamp-1 max-w-md">{p.description}</div>
                        )}
                        {p.privateNetwork && (
                          <Badge tone="indigo" className="mt-1 text-[10px] uppercase">{t('Private network')}</Badge>
                        )}
                        <div className="text-[10px] font-mono text-slate-600 mt-0.5">/{p.slug}</div>
                      </button>
                    </td>
                    <td className="px-5 py-3">
                      <Badge tone={ws ? 'indigo' : 'neutral'} className="text-[10px] uppercase">
                        {ws ? ws.name : t('No workspace')}
                      </Badge>
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-300">
                      <span title={t('{s} service(s), {d} database(s)', { s: String(p.serviceCount), d: String(p.databaseCount) })}>
                        {t('{s} svc · {d} db', { s: p.serviceCount, d: p.databaseCount })}
                      </span>
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-500">
                      {formatDateTime(p.updatedAt)}
                    </td>
                    <td className="px-5 py-3 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => openEnv(p.id)}
                          title={t('Shared variables: every service in this project receives them')}
                          className="h-7 w-7 p-0"
                          aria-label={t('Shared variables')}
                        >
                          <KeyRound size={13} />
                        </Button>
                        {p.workspaceId != null && (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => setAccessFor(p)}
                            title={t('Who has access')}
                            className="h-7 w-7 p-0"
                            aria-label={t('Project access')}
                          >
                            <Users size={13} />
                          </Button>
                        )}
                        {operator && (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => openEdit(p)}
                            title={t('Edit project')}
                            className="h-7 w-7 p-0"
                            aria-label={t('Edit project')}
                          >
                            <Edit2 size={13} />
                          </Button>
                        )}
                        {operator && (
                          <Button
                            variant="danger"
                            size="sm"
                            onClick={() => setPendingDelete(p)}
                            title={t('Delete project')}
                            className="h-7 w-7 p-0"
                            aria-label={t('Delete project')}
                          >
                            <Trash2 size={13} />
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}

      {dialogs}
    </div>
  );
}
