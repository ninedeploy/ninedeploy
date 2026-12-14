import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NineDeployClient } from '@ninedeploy/sdk';
import {
  workspacesList, workspacesGet, workspacesCreate, workspacesDelete, workspacesLimits,
} from '../src/commands/workspaces.js';

describe('CLI workspaces commands', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  const fakeClient = {
    workspaces: {
      list: vi.fn(),
      get: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
      limits: { get: vi.fn(), set: vi.fn() },
    },
  } as unknown as NineDeployClient;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  describe('limits', () => {
    const view = {
      workspaceId: 7,
      maxServices: 10,
      maxDatabases: 0,
      maxConcurrentDeploys: 2,
      services: 8,
      databases: 1,
      deploys: 2,
    };

    it('reads the limits and what the workspace holds, and says "none" for a limit of 0', async () => {
      vi.mocked(fakeClient.workspaces.limits.get).mockResolvedValueOnce(view);
      await workspacesLimits(fakeClient, '7');
      expect(fakeClient.workspaces.limits.get).toHaveBeenCalledWith(7);
      expect(fakeClient.workspaces.limits.set).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith('  Services:          8 held, limit 10');
      expect(logSpy).toHaveBeenCalledWith('  Databases:         1 held, limit none');
      expect(logSpy).toHaveBeenCalledWith('  Deploys at once:   2 running, limit 2');
    });

    it('sets only the limits whose flag was given, and prints the result', async () => {
      vi.mocked(fakeClient.workspaces.limits.set).mockResolvedValueOnce({ ...view, maxServices: 12, maxDatabases: 3 });
      await workspacesLimits(fakeClient, '7', { services: 12, databases: 3 });
      expect(fakeClient.workspaces.limits.set).toHaveBeenCalledWith(7, { maxServices: 12, maxDatabases: 3 });
      expect(logSpy).toHaveBeenCalledWith('  Services:          8 held, limit 12');
      expect(logSpy).toHaveBeenCalledWith('  Databases:         1 held, limit 3');
    });

    it('rejects an invalid workspace id before any request', async () => {
      await expect(workspacesLimits(fakeClient, 'abc', { services: 1 })).rejects.toThrow('Workspace ID must be an integer');
      expect(fakeClient.workspaces.limits.set).not.toHaveBeenCalled();
    });
  });

  it('lists workspaces when empty', async () => {
    vi.mocked(fakeClient.workspaces.list).mockResolvedValueOnce([]);
    await workspacesList(fakeClient);
    expect(logSpy).toHaveBeenCalledWith('  No workspaces found.');
  });

  it('lists workspaces when items exist', async () => {
    vi.mocked(fakeClient.workspaces.list).mockResolvedValueOnce([
      {
        id: 1,
        name: 'Acme Corp',
        slug: 'acme-corp',
        myRole: 'owner',
        memberCount: 3,
        projectCount: 5,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    await workspacesList(fakeClient);
    expect(fakeClient.workspaces.list).toHaveBeenCalled();
  });

  it('handles workspacesList error', async () => {
    vi.mocked(fakeClient.workspaces.list).mockRejectedValueOnce(new Error('Network error'));
    await expect(workspacesList(fakeClient)).rejects.toThrow('Network error');
  });

  it('gets workspace detail with members and description', async () => {
    vi.mocked(fakeClient.workspaces.get).mockResolvedValueOnce({
      id: 1,
      name: 'Acme Corp',
      slug: 'acme-corp',
      description: 'Production workspace',
      myRole: 'owner',
      memberCount: 2,
      projectCount: 4,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      members: [
        { id: 10, userId: 1, name: 'Admin User', email: 'admin@acme.com', role: 'owner', createdAt: '2026-01-01' },
        { id: 11, userId: 2, name: null, email: 'dev@acme.com', role: 'member', createdAt: '2026-01-01' },
      ],
    });
    await workspacesGet(fakeClient, '1');
    expect(logSpy).toHaveBeenCalledWith('\n  Workspace #1: Acme Corp (acme-corp)');
    expect(logSpy).toHaveBeenCalledWith('  Description: Production workspace');
  });

  it('gets workspace detail without description', async () => {
    vi.mocked(fakeClient.workspaces.get).mockResolvedValueOnce({
      id: 2,
      name: 'No Desc Corp',
      slug: 'no-desc-corp',
      description: null,
      myRole: 'admin',
      memberCount: 1,
      projectCount: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      members: [
        { id: 10, userId: 1, name: 'Admin', email: 'admin@acme.com', role: 'admin', createdAt: '2026-01-01' },
      ],
    });
    await workspacesGet(fakeClient, '2');
    expect(logSpy).toHaveBeenCalledWith('\n  Workspace #2: No Desc Corp (no-desc-corp)');
  });

  it('rejects invalid workspace id in get', async () => {
    await expect(workspacesGet(fakeClient, 'abc')).rejects.toThrow('Workspace ID must be an integer');
  });

  it('handles workspacesGet error', async () => {
    vi.mocked(fakeClient.workspaces.get).mockRejectedValueOnce(new Error('Not found'));
    await expect(workspacesGet(fakeClient, '99')).rejects.toThrow('Not found');
  });

  it('creates a workspace', async () => {
    vi.mocked(fakeClient.workspaces.create).mockResolvedValueOnce({
      id: 2,
      name: 'Team Beta',
      slug: 'team-beta',
      description: 'Beta testing',
      myRole: 'owner',
      memberCount: 1,
      projectCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await workspacesCreate(fakeClient, 'Team Beta', { description: 'Beta testing' });
    expect(logSpy).toHaveBeenCalledWith('  ✓ Workspace #2 created: Team Beta (team-beta)');
  });

  it('handles workspacesCreate error', async () => {
    vi.mocked(fakeClient.workspaces.create).mockRejectedValueOnce(new Error('Duplicate'));
    await expect(workspacesCreate(fakeClient, 'Duplicate', {})).rejects.toThrow('Duplicate');
  });

  it('deletes a workspace', async () => {
    vi.mocked(fakeClient.workspaces.delete).mockResolvedValueOnce({ ok: true });
    await workspacesDelete(fakeClient, '2');
    expect(logSpy).toHaveBeenCalledWith('  ✓ Workspace #2 deleted.');
  });

  it('rejects invalid workspace id in delete', async () => {
    await expect(workspacesDelete(fakeClient, 'invalid')).rejects.toThrow('Workspace ID must be an integer');
  });

  it('handles workspacesDelete error', async () => {
    vi.mocked(fakeClient.workspaces.delete).mockRejectedValueOnce(new Error('Forbidden'));
    await expect(workspacesDelete(fakeClient, '1')).rejects.toThrow('Forbidden');
  });
});
