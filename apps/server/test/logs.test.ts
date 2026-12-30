import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteLog, logBus, pruneOldLogs, secretForms } from '../src/engine/logs.js';

const h = vi.hoisted(() => {
  const config: { paths: { logsDir: string } } = { paths: { logsDir: '' } };
  return { config };
});

vi.mock('../src/config.js', () => ({ config: h.config }));

const base = mkdtempSync(path.join(os.tmpdir(), 'nd-logs-'));
const logsDir = path.join(base, 'logs');
mkdirSync(logsDir, { recursive: true });
h.config.paths = { logsDir };

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('logBus', () => {
  it('does not decode partial UTF-8 characters at a byte boundary', () => {
    writeFileSync(path.join(logsDir, '987001.log'), 'a🙂');
    expect(logBus.read(987001, 3)).not.toContain('�');
    expect(logBus.read(987001, 3)).toContain('5 earlier bytes');
    expect(logBus.read(987001, 4)).toContain('🙂');
  });
  beforeEach(() => {
    logBus.removeAllListeners();
  });

  it('publishes a line to subscribers and persists it to disk', () => {
    const listener = vi.fn();
    const unsubscribe = logBus.subscribe(42, listener);

    logBus.publish(42, 'hello');

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('hello');
    expect(logBus.read(42)).toBe('hello\n');
    unsubscribe();
  });

  it('masks a deployment\'s secret values on disk and live, including a connection string\'s password, until its last writer ends', () => {
    const listener = vi.fn();
    const unsubscribe = logBus.subscribe(77, listener);
    logBus.beginRun(77);
    logBus.maskValues(77, ['postgres://nine:p%40ss-w0rd!@nd-db-x:5432/app', 'short', 'tok_abcdef123456']);
    logBus.publish(77, 'url=postgres://nine:p%40ss-w0rd!@nd-db-x:5432/app pw=p@ss-w0rd! raw=p%40ss-w0rd! t=tok_abcdef123456 short');
    expect(listener).toHaveBeenCalledWith('url=*** pw=*** raw=*** t=*** short');
    expect(logBus.read(77)).toBe('url=*** pw=*** raw=*** t=*** short\n');
    logBus.publish(78, 'tok_abcdef123456');
    expect(logBus.read(78)).toBe('tok_abcdef123456\n');
    logBus.end(77);
    logBus.publish(77, 'tok_abcdef123456');
    expect(logBus.read(77)).toContain('\ntok_abcdef123456\n');
    logBus.maskValues(79, ['tiny']);
    logBus.publish(79, 'tiny');
    expect(logBus.read(79)).toBe('tiny\n');
    unsubscribe();
  });

  it('derives the forms a secret appears in', () => {
    expect(secretForms('redis://:s3cret-pass@h:6379')).toEqual(['redis://:s3cret-pass@h:6379', 's3cret-pass']);
    expect(secretForms('postgres://u@h/d')).toEqual(['postgres://u@h/d']);
    expect(secretForms('http://u:%E0%A4%A@h')).toEqual(['http://u:%E0%A4%A@h', '%E0%A4%A']);
    expect(secretForms('x://[bad')).toEqual(['x://[bad']);
    expect(secretForms('abc')).toEqual([]);
  });

  it('unsubscribing stops delivery', () => {
    const listener = vi.fn();
    const unsubscribe = logBus.subscribe(43, listener);
    unsubscribe();

    logBus.publish(43, 'gone');

    expect(listener).not.toHaveBeenCalled();
  });

  it('read returns an empty string when no log file exists', () => {
    expect(logBus.read(999)).toBe('');
  });

  it('still emits to subscribers when appending to disk fails', () => {
    const blocker = path.join(base, 'blocker');
    writeFileSync(blocker, '');
    h.config.paths.logsDir = blocker;

    const listener = vi.fn();
    logBus.subscribe(7, listener);
    logBus.publish(7, 'line');

    expect(listener).toHaveBeenCalledWith('line');
  });

  it('F881: signals end-of-log only once every writer is done, and unsubscribe drops the end listener', () => {
    const onEnd = vi.fn();
    const unsubscribe = logBus.subscribe(881, () => undefined, onEnd);
    logBus.beginRun(881); // the worker's claim
    logBus.beginRun(881); // the pipeline run
    logBus.end(881);
    expect(onEnd).not.toHaveBeenCalled();
    expect(logBus.isWriting(881)).toBe(true);
    logBus.end(881);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(logBus.isWriting(881)).toBe(false);
    // A settle with no run in this process (boot recovery) still signals.
    logBus.end(881);
    expect(onEnd).toHaveBeenCalledTimes(2);
    expect(logBus.isWriting(881)).toBe(false);
    unsubscribe();
    expect(logBus.listenerCount('end:881')).toBe(0);
  });
});

describe('pruneOldLogs', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'nd-prune-'));
    h.config.paths.logsDir = dir;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('removes only .log files older than the max age', () => {
    const oldFile = path.join(dir, '1.log');
    const newFile = path.join(dir, '2.log');
    const ignored = path.join(dir, 'readme.txt');
    writeFileSync(oldFile, 'old');
    writeFileSync(newFile, 'new');
    writeFileSync(ignored, 'keep me');

    // Age the old file back by 10 days; leave the new one current.
    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, old, old);

    const removed = pruneOldLogs(7 * 24 * 60 * 60 * 1000); // 7-day cutoff

    expect(removed).toBe(1);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(newFile)).toBe(true);
    expect(existsSync(ignored)).toBe(true); // non-.log files are never touched
  });

  it('keeps the log of a non-terminal deployment whatever its age (r302)', () => {
    // A `running` deployment stops writing its log once it is up; the mtime
    // sweep used to delete the build log of the deploy currently serving.
    const live = path.join(dir, '7.log');
    const finished = path.join(dir, '8.log');
    writeFileSync(live, 'live');
    writeFileSync(finished, 'done');
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(live, old, old);
    utimesSync(finished, old, old);

    expect(pruneOldLogs(30 * 24 * 60 * 60 * 1000, new Set([7]))).toBe(1);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(finished)).toBe(false);
  });

  it('returns 0 when the logs directory is missing', () => {
    h.config.paths.logsDir = path.join(dir, 'does-not-exist');
    expect(pruneOldLogs(60_000)).toBe(0);
  });

  it('N15: takes a kept runtime log by its age too, build log or none (the third bound)', () => {
    // A generation's runtime log is written once, when it is removed; 30 days later the sweep takes it.
    const oldKept = path.join(dir, '9.runtime.log');
    const newKept = path.join(dir, '10.runtime.log');
    writeFileSync(oldKept, 'old version');
    writeFileSync(newKept, 'recent version');
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(oldKept, old, old);

    expect(pruneOldLogs(30 * 24 * 60 * 60 * 1000)).toBe(1);
    expect(existsSync(oldKept)).toBe(false);
    expect(existsSync(newKept)).toBe(true);
  });
});

/**
 * Removing a deployment row has to take its log file with it: the row is the
 * only thing that explains the file, and build logs routinely echo
 * configuration. `pruneOldLogs` judges files by mtime alone, so it cannot be
 * the mechanism for a targeted delete.
 */
describe('deleteLog', () => {
  const dir = path.join(base, 'delete-log');

  beforeEach(() => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    h.config.paths.logsDir = dir;
  });

  it('removes the file for one deployment and reports it', () => {
    const file = path.join(dir, '77.log');
    writeFileSync(file, 'build output');
    // A neighbour must survive — the delete is keyed on the id, not a sweep.
    writeFileSync(path.join(dir, '78.log'), 'other');

    expect(deleteLog(77)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(path.join(dir, '78.log'))).toBe(true);
  });

  it('reports false for a deployment that never wrote a log', () => {
    // The normal case for a deploy that failed before producing output — not
    // an error, and it must not abort the row deletion it accompanies.
    expect(deleteLog(999)).toBe(false);
  });

  it('N15: takes the kept runtime log of the deployment with its build log, and only that deployment’s', () => {
    writeFileSync(path.join(dir, '77.log'), 'build output');
    writeFileSync(path.join(dir, '77.runtime.log'), 'runtime output');
    writeFileSync(path.join(dir, '78.runtime.log'), 'other');

    expect(deleteLog(77)).toBe(true);
    expect(existsSync(path.join(dir, '77.log'))).toBe(false);
    expect(existsSync(path.join(dir, '77.runtime.log'))).toBe(false);
    expect(existsSync(path.join(dir, '78.runtime.log'))).toBe(true);
  });

  it('N15: a deployment with a kept runtime log and no build log still has a file to remove', () => {
    writeFileSync(path.join(dir, '80.runtime.log'), 'runtime output');

    expect(deleteLog(80)).toBe(true);
    expect(existsSync(path.join(dir, '80.runtime.log'))).toBe(false);
  });

  it('swallows a filesystem failure rather than aborting the caller', () => {
    // A directory where the log file should be: `existsSync` says yes and the
    // non-recursive `rmSync` throws EISDIR. Stands in for any unlink failure —
    // the row deletion this accompanies must still go through.
    mkdirSync(path.join(dir, '5.log'), { recursive: true });

    expect(deleteLog(5)).toBe(false);
  });
});

/**
 * r667: every WebSocket subscriber, the failure-hint scan and AI diagnosis
 * read the WHOLE deploy log into memory, however large a runaway build made
 * it. A read now loads at most the tail, starting at a full line.
 */
describe('r667: bounded deploy-log reads', () => {
  beforeEach(() => {
    h.config.paths.logsDir = logsDir;
  });

  it('returns only the tail of an over-long log, from a line boundary, saying what was left out', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line-${String(i).padStart(2, '0')}`);
    writeFileSync(path.join(logsDir, '777.log'), `${lines.join('\n')}\n`);
    const out = logBus.read(777, 64);
    const [marker, ...rest] = out.split('\n');
    expect(marker).toMatch(/^… \d+ earlier bytes of this log omitted/);
    expect(rest.at(-1)).toBe('');
    expect(rest.slice(0, -1).every((l) => /^line-\d\d$/.test(l))).toBe(true);
    expect(rest).toContain('line-49');
    expect(out).not.toContain('line-00');
  });

  it('returns a log under the cap unchanged', () => {
    writeFileSync(path.join(logsDir, '778.log'), 'a\nb\n');
    expect(logBus.read(778)).toBe('a\nb\n');
  });
});

// ── N15: the stage-marker state machine over ##[stage:<NAME>:<state>] lines ──
type StageEvent = { deploymentId: number; stage: string; outcome: string; startedAt: Date; finishedAt: Date };

describe('N15: the stage-marker state machine', () => {
  beforeEach(() => {
    logBus.removeAllListeners();
  });

  /** The stage events a publish sequence emitted. */
  const stageEvents = async (id: number, lines: string[]): Promise<StageEvent[]> => {
    const seen: StageEvent[] = [];
    const onStage = (row: StageEvent) => seen.push(row);
    logBus.on('stage', onStage);
    try {
      for (const line of lines) logBus.publish(id, line);
      logBus.end(id);
      await Promise.resolve();
    } finally {
      logBus.off('stage', onStage);
    }
    return seen;
  };

  it('opens on :running, closes on :success, and a second stage closes an open one as interrupted', async () => {
    const seen = await stageEvents(900, [
      '##[stage:PREPARE:running] Resolving',
      '##[stage:PREPARE:success]',
      '##[stage:BUILD:running] Building',
      '##[stage:HEALTHCHECK:running] Probing',
      '##[stage:HEALTHCHECK:success]',
    ]);
    expect(seen.map((e) => [e.stage, e.outcome])).toEqual([
      ['PREPARE', 'success'],
      ['BUILD', 'interrupted'],
      ['HEALTHCHECK', 'success'],
    ]);
    for (const e of seen) {
      expect(e.deploymentId).toBe(900);
      expect(e.startedAt.getTime()).toBeLessThanOrEqual(e.finishedAt.getTime());
    }
  });

  it(':failed closes the stage with that outcome; stage:ERROR:failed closes every open stage', async () => {
    const seen = await stageEvents(901, [
      '##[stage:BUILD:running] Building',
      '##[stage:BUILD:failed]',
      '##[stage:DEPENDENCIES:running] Reconciling',
      '##[stage:ERROR:failed]',
    ]);
    expect(seen.map((e) => [e.stage, e.outcome])).toEqual([
      ['BUILD', 'failed'],
      ['DEPENDENCIES', 'failed'],
    ]);
  });

  it('end() closes an open stage as interrupted; plain and repeated lines change nothing', async () => {
    const seen = await stageEvents(902, [
      '##[stage:BUILD:running] Building',
      'a plain build line',
      '##[stage:BUILD:running] again (repeated marker)',
    ]);
    expect(seen.map((e) => [e.stage, e.outcome])).toEqual([['BUILD', 'interrupted']]);
  });

  it('a marker may carry trailing text — the pipeline writes its descriptions after the bracket', async () => {
    const seen = await stageEvents(903, [
      '##[stage:BUILD:running] Building image and compiling dependencies',
      '##[stage:BUILD:success]',
    ]);
    expect(seen.map((e) => [e.stage, e.outcome])).toEqual([['BUILD', 'success']]);
  });
});
