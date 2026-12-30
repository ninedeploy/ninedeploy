import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ciJobs, services } from '@ninedeploy/db';
import { closeMigratedDb, migratedDb } from './githubAppKit.js';

const fault = vi.hoisted(() => ({ directory: '', persistent: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, rmSync: (...args: Parameters<typeof fs.rmSync>) => {
    if (String(args[0]) === fault.directory) {
      if (!fault.persistent) fault.directory = '';
      throw new Error('synthetic removal failure');
    }
    return fs.rmSync(...args);
  } };
});

it('cleans other expired jobs while one log directory stays unavailable', async () => {
  const db = await migratedDb();
  const ids = [881001, 881002, 881003];
  try {
    await db.insert(services).values({ id: 1, name: 'CI', slug: 'ci', type: 'docker' });
    await db.insert(ciJobs).values(ids.map(id => ({
      id, serviceId: 1, image: 'alpine', script: 'true', status: 'succeeded' as const, finishedAt: new Date(1000),
    })));
    for (const id of ids) {
      mkdirSync(path.dirname(logFile(id, 1)), { recursive: true });
      writeFileSync(logFile(id, 1), 'log');
    }
    fault.directory = path.dirname(logFile(ids[0]!, 1));
    fault.persistent = true;
    for (let i = 0; i < 2; i++) {
      await expect(pruneCiJobs(db, 30, 1_800_000_000_000)).rejects.toThrow('synthetic removal failure');
      expect((await db.query.ciJobs.findMany()).map(r => r.id)).toEqual([ids[0]]);
      expect(ids.map(id => existsSync(logFile(id, 1)))).toEqual([true, false, false]);
    }
    fault.directory = '';
    expect(await pruneCiJobs(db, 30, 1_800_000_000_000)).toBe(1);
  } finally {
    fault.directory = '';
    fault.persistent = false;
    closeMigratedDb(db);
  }
});
const { logFile, pruneCiJobs } = await import('../../src/lib/ci.js');

it('retries log removal after an IO error and keeps recent and running jobs', async () => {
  const db = await migratedDb();
  const now = 1_800_000_000_000;
  const ids = [880001, 880002, 880003];
  try {
    await db.insert(services).values({ id: 1, name: 'CI', slug: 'ci', type: 'docker' });
    await db.insert(ciJobs).values(ids.map((id, i) => ({
      id, serviceId: 1, image: 'alpine', script: 'true',
      status: i === 2 ? 'running' as const : 'succeeded' as const,
      finishedAt: new Date(i === 1 ? now : 1000),
    })));
    for (const id of ids) {
      mkdirSync(path.dirname(logFile(id, 1)), { recursive: true });
      writeFileSync(logFile(id, 1), 'log');
    }
    fault.directory = path.dirname(logFile(ids[0]!, 1));
    await expect(pruneCiJobs(db, 30, now)).rejects.toThrow('synthetic removal failure');
    expect(await pruneCiJobs(db, 30, now)).toBe(1);
    expect(await pruneCiJobs(db, 30, now)).toBe(0);
    expect(existsSync(logFile(ids[0]!, 1))).toBe(false);
    expect(existsSync(logFile(ids[1]!, 1))).toBe(true);
    expect(existsSync(logFile(ids[2]!, 1))).toBe(true);
    expect((await db.query.ciJobs.findMany()).map(r => r.id)).toEqual(ids.slice(1));
  } finally {
    fault.directory = '';
    closeMigratedDb(db);
  }
});
