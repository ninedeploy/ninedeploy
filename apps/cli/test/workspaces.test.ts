import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NineDeployClient } from '@ninedeploy/sdk';
import {
  workspacesList, workspacesGet, workspacesCreate, workspacesDelete, workspacesLimits, workspacesDefaultLimits, workspacesUsage, cpuBudgetOption,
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
      defaultLimits: { get: vi.fn(), set: vi.fn() },
      usage: { get: vi.fn(), csv: vi.fn() },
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
      maxCpuMilli: 4000,
      cpuMilli: 2500,
      cpuUndeclared: 1,
      maxMemoryMb: 0,
      memoryMb: 0,
      memoryUndeclared: 1,
      maxBackupStorageMb: 0,
      backupStorageBytes: 0,
      maxVolumeStorageMb: 0,
      volumeStorageBytes: 0,
      volumeStorageUnknown: 0,
    };

    it('reads the limits and what the workspace holds, and says "none" for a limit of 0', async () => {
      vi.mocked(fakeClient.workspaces.limits.get).mockResolvedValueOnce(view);
      await workspacesLimits(fakeClient, '7');
      expect(fakeClient.workspaces.limits.get).toHaveBeenCalledWith(7);
      expect(fakeClient.workspaces.limits.set).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith('  Services:          8 held, limit 10');
      expect(logSpy).toHaveBeenCalledWith('  Databases:         1 held, limit none');
      expect(logSpy).toHaveBeenCalledWith('  Deploys at once:   2 running, limit 2');
      expect(logSpy).toHaveBeenCalledWith('  CPU budget:        2.5 CPU held, budget 4 CPU (1 service without a limit)');
      expect(logSpy).toHaveBeenCalledWith('  Memory budget:     0 MB held, budget none (1 service without a limit)');
      expect(logSpy).toHaveBeenCalledWith('  Backup storage:    0 MB held, budget none');
      expect(logSpy).toHaveBeenCalledWith('  Volume storage:    0 MB held, budget none');
    });

    it('sets only the limits whose flag was given, and prints the result', async () => {
      vi.mocked(fakeClient.workspaces.limits.set).mockResolvedValueOnce({ ...view, maxServices: 12, maxDatabases: 3, maxCpuMilli: 4000, cpuUndeclared: 0, maxMemoryMb: 8192, memoryUndeclared: 2 });
      await workspacesLimits(fakeClient, '7', { services: 12, databases: 3, cpuMilli: 4000, memoryMb: 8192 });
      expect(fakeClient.workspaces.limits.set).toHaveBeenCalledWith(7, { maxServices: 12, maxDatabases: 3, maxCpuMilli: 4000, maxMemoryMb: 8192 });
      expect(logSpy).toHaveBeenCalledWith('  Services:          8 held, limit 12');
      expect(logSpy).toHaveBeenCalledWith('  Databases:         1 held, limit 3');
      expect(logSpy).toHaveBeenCalledWith('  CPU budget:        2.5 CPU held, budget 4 CPU');
      expect(logSpy).toHaveBeenCalledWith('  Memory budget:     0 MB held, budget 8 GB (2 services without a limit)');
    });

    it('sets the backup storage budget and prints what the workspace\'s backups hold', async () => {
      vi.mocked(fakeClient.workspaces.limits.set).mockResolvedValueOnce({ ...view, maxBackupStorageMb: 512, backupStorageBytes: 524_288_000 });
      await workspacesLimits(fakeClient, '7', { backupStorageMb: 512 });
      expect(fakeClient.workspaces.limits.set).toHaveBeenCalledWith(7, { maxBackupStorageMb: 512 });
      expect(logSpy).toHaveBeenCalledWith('  Backup storage:    500 MB held, budget 512 MB');
    });

    it('sets the volume storage budget, prints the sampled hold, and names the services whose sample is gone', async () => {
      vi.mocked(fakeClient.workspaces.limits.set).mockResolvedValueOnce({
        ...view,
        maxVolumeStorageMb: 1024,
        volumeStorageBytes: 2 * 1024 * 1024 * 1024,
        volumeStorageUnknown: 1,
      });
      await workspacesLimits(fakeClient, '7', { volumeStorageMb: 1024 });
      expect(fakeClient.workspaces.limits.set).toHaveBeenCalledWith(7, { maxVolumeStorageMb: 1024 });
      expect(logSpy).toHaveBeenCalledWith('  Volume storage:    2 GB held, budget 1 GB (one service has no fresh sample — not counted)');
      vi.mocked(fakeClient.workspaces.limits.get).mockResolvedValueOnce({ ...view, maxVolumeStorageMb: 0, volumeStorageBytes: 3 * 1024 * 1024, volumeStorageUnknown: 4 });
      await workspacesLimits(fakeClient, '7');
      expect(logSpy).toHaveBeenCalledWith('  Volume storage:    3 MB held, budget none (4 services have no fresh sample — not counted)');
    });

    it('--cpu takes cores with up to three decimals and refuses anything else', () => {
      const parse = cpuBudgetOption(100_000);
      expect(['0', '0.5', '2', '2.3', '12.345', '100000'].map(parse)).toEqual([0, 500, 2000, 2300, 12345, 100_000_000]);
      for (const bad of ['x', '-1', '1.2345', '100001', '']) {
        expect(() => parse(bad)).toThrow('Not a number of CPU cores with up to three decimals, from 0 to 100000');
      }
    });

    it('rejects an invalid workspace id before any request', async () => {
      await expect(workspacesLimits(fakeClient, 'abc', { services: 1 })).rejects.toThrow('Workspace ID must be an integer');
      expect(fakeClient.workspaces.limits.set).not.toHaveBeenCalled();
    });
  });

  describe('default-limits', () => {
    const none = { maxServices: 0, maxDatabases: 0, maxConcurrentDeploys: 0, maxCpuMilli: 0, maxMemoryMb: 0, maxBackupStorageMb: 0, maxVolumeStorageMb: 0, requireWorkspace: false };

    it('reads the limits a new workspace starts with, and says "none" for 0', async () => {
      vi.mocked(fakeClient.workspaces.defaultLimits.get).mockResolvedValueOnce({ ...none, maxServices: 10 });
      await workspacesDefaultLimits(fakeClient);
      expect(fakeClient.workspaces.defaultLimits.get).toHaveBeenCalledTimes(1);
      expect(fakeClient.workspaces.defaultLimits.set).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith('\n  Limits of a new workspace');
      expect(logSpy).toHaveBeenCalledWith('  Services:          limit 10');
      expect(logSpy).toHaveBeenCalledWith('  Databases:         limit none');
      expect(logSpy).toHaveBeenCalledWith('  Deploys at once:   limit none');
      expect(logSpy).toHaveBeenCalledWith('  CPU budget:        budget none');
      expect(logSpy).toHaveBeenCalledWith('  Memory budget:     budget none');
      expect(logSpy).toHaveBeenCalledWith('  Backup storage:    budget none');
      expect(logSpy).toHaveBeenCalledWith('  Volume storage:    budget none (soft — the Doctor reports a workspace over it)');
      expect(logSpy).toHaveBeenCalledWith('  Require workspace:  off');
    });

    it('a panel older than the switch leaves its line out', async () => {
      const { requireWorkspace: _older, ...before } = none;
      vi.mocked(fakeClient.workspaces.defaultLimits.get).mockResolvedValueOnce(before);
      await workspacesDefaultLimits(fakeClient);
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Require workspace'));
    });

    it('sets the switch with either value and says what on means', async () => {
      vi.mocked(fakeClient.workspaces.defaultLimits.set).mockResolvedValueOnce({ ...none, requireWorkspace: true });
      await workspacesDefaultLimits(fakeClient, { requireWorkspace: true });
      expect(fakeClient.workspaces.defaultLimits.set).toHaveBeenCalledWith({ requireWorkspace: true });
      expect(logSpy).toHaveBeenCalledWith('  Require workspace:  on — a service in a workspace, a database in a project (operators are not bound)');
      vi.mocked(fakeClient.workspaces.defaultLimits.set).mockResolvedValueOnce(none);
      await workspacesDefaultLimits(fakeClient, { requireWorkspace: false });
      expect(fakeClient.workspaces.defaultLimits.set).toHaveBeenLastCalledWith({ requireWorkspace: false });
      expect(logSpy).toHaveBeenLastCalledWith('  Require workspace:  off');
    });

    it('sets only the limits whose flag was given, and prints the result', async () => {
      vi.mocked(fakeClient.workspaces.defaultLimits.set).mockResolvedValueOnce({ ...none, maxDatabases: 3, maxConcurrentDeploys: 2, maxCpuMilli: 4000, maxMemoryMb: 2048 });
      await workspacesDefaultLimits(fakeClient, { databases: 3, concurrentDeploys: 2, cpuMilli: 4000, memoryMb: 2048 });
      expect(fakeClient.workspaces.defaultLimits.set).toHaveBeenCalledWith({ maxDatabases: 3, maxConcurrentDeploys: 2, maxCpuMilli: 4000, maxMemoryMb: 2048 });
      expect(fakeClient.workspaces.defaultLimits.get).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith('  Databases:         limit 3');
      expect(logSpy).toHaveBeenCalledWith('  Deploys at once:   limit 2');
      expect(logSpy).toHaveBeenCalledWith('  CPU budget:        budget 4 CPU');
      expect(logSpy).toHaveBeenCalledWith('  Memory budget:     budget 2 GB');
    });
  });

  describe('usage', () => {
    const row = { serviceId: 5, name: 'api', deploys: 2, cpuCoreHours: 1.5, memoryGbHours: 2, diskGbHours: 0, egressGb: 3, requests: 400, cost: null };
    const figures = { cpuCoreHours: 1.5, memoryGbHours: 2, diskGbHours: 0, egressGb: 3, requests: 400, cost: null };
    const view = {
      workspaceId: 7,
      name: 'Acme',
      slug: 'acme',
      from: '2026-12-08T00:00:00.000Z',
      to: '2026-12-15T00:00:00.000Z',
      days: 7,
      currency: null,
      historyDays: 30,
      trafficAnalytics: true,
      services: [row],
      totals: figures,
    };

    it('prints each service and the total of the window, without a cost for a member', async () => {
      vi.mocked(fakeClient.workspaces.usage.get).mockResolvedValueOnce(view);
      await workspacesUsage(fakeClient, '7', { days: 7 });
      expect(fakeClient.workspaces.usage.get).toHaveBeenCalledWith(7, { days: 7 });
      expect(logSpy).toHaveBeenCalledWith('\n  Workspace #7: Acme — last 7 day(s)');
      expect(logSpy).toHaveBeenCalledWith('  Total: 1.5 CPU hours, 2 GiB-hours of memory, 0 GB-hours of disk, 3 GB out, 400 requests');
      expect(logSpy.mock.calls.some(([line]) => /^  5\s+api\s+2\s+1\.5\s+2\s+0\s+3\s+400\s*$/.test(line))).toBe(true);
      // Nothing is under-counted and traffic is counted: neither note is printed.
      expect(logSpy.mock.calls.some(([line]) => /under-count|Traffic analytics/.test(line))).toBe(false);
    });

    it('adds the cost for an operator, and says what the window leaves out', async () => {
      vi.mocked(fakeClient.workspaces.usage.get).mockResolvedValueOnce({
        ...view,
        days: 30,
        currency: 'EUR',
        historyDays: 1,
        trafficAnalytics: false,
        services: [{ ...row, cost: 9 }],
        totals: { ...figures, cost: 9 },
      });
      await workspacesUsage(fakeClient, '7');
      expect(fakeClient.workspaces.usage.get).toHaveBeenCalledWith(7, { days: undefined });
      expect(logSpy).toHaveBeenCalledWith('  Total: 1.5 CPU hours, 2 GiB-hours of memory, 0 GB-hours of disk, 3 GB out, 400 requests, 9 EUR');
      expect(logSpy.mock.calls.some(([line]) => /^  5\s+api\s+2\s+1\.5\s+2\s+0\s+3\s+400\s+9\s*$/.test(line))).toBe(true);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('kept for 1 day(s)'));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Traffic analytics is off'));
    });

    it('writes the CSV to stdout as it is, and nothing else', async () => {
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      vi.mocked(fakeClient.workspaces.usage.csv).mockResolvedValueOnce('\uFEFFservice_id,service_name\r\n5,api\r\n');
      await workspacesUsage(fakeClient, '7', { csv: true, days: 30 });
      expect(fakeClient.workspaces.usage.csv).toHaveBeenCalledWith(7, { days: 30 });
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith('\uFEFFservice_id,service_name\r\n5,api\r\n');
      expect(logSpy).not.toHaveBeenCalled();
      expect(fakeClient.workspaces.usage.get).not.toHaveBeenCalled();
      write.mockRestore();
    });

    it('rejects an invalid workspace id before any request', async () => {
      await expect(workspacesUsage(fakeClient, 'abc', { csv: true })).rejects.toThrow('Workspace ID must be an integer');
      expect(fakeClient.workspaces.usage.csv).not.toHaveBeenCalled();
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
