import { describe, expect, it } from 'vitest';
import { logParts } from '../src/routes/service/deployLog.js';

describe('logParts', () => {
  it('gives one heading where a step begins and keeps the output word for word', () => {
    expect(logParts('▶ Deployment #7\n##[stage:BUILD:running] Building image\nstep 1\n\n  step 2\n##[stage:BUILD:success]\n##[stage:BOOT:success] Launched\n✓ done\n')).toEqual([
      { kind: 'text', text: '▶ Deployment #7' },
      { kind: 'step', stage: 'BUILD', state: 'running', detail: 'Building image' },
      { kind: 'text', text: 'step 1\n\n  step 2' },
      { kind: 'step', stage: 'BOOT', state: 'success', detail: 'Launched' },
      { kind: 'text', text: '✓ done' },
    ]);
  });

  it('gives a failing step a second heading, and drops an error marker that says nothing', () => {
    expect(logParts('##[stage:BUILD:running]\n##[stage:BUILD:failed] npm exited with 1\n##[stage:ERROR:failed]')).toEqual([
      { kind: 'step', stage: 'BUILD', state: 'running' },
      { kind: 'step', stage: 'BUILD', state: 'failed', detail: 'npm exited with 1' },
    ]);
    expect(logParts('##[stage:ERROR:failed] timed out')).toEqual([{ kind: 'step', stage: 'ERROR', state: 'failed', detail: 'timed out' }]);
  });

  it('leaves a log without markers alone', () => {
    expect(logParts('')).toEqual([]);
    expect(logParts('plain\nwords')).toEqual([{ kind: 'text', text: 'plain\nwords' }]);
  });
});
