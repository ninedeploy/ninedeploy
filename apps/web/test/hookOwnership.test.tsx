import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCopy } from '../src/lib/format.js';
import { useManifestForm } from '../src/routes/manifestCreator/state.js';
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });
it('F2392 clipboard completion after unmount leaves no timer', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
  const control = renderHook(() => useCopy());
  await act(async () => { await control.result.current.copy('x'); });
  act(() => vi.advanceTimersByTime(1500));
  control.unmount();
  expect(vi.getTimerCount()).toBe(0);
  console.log('CONTROL OK');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.stubGlobal('navigator', { clipboard: { writeText: () => gate } });
  const hook = renderHook(() => useCopy());
  let pending!: Promise<boolean>;
  act(() => { pending = hook.result.current.copy('x'); });
  hook.unmount();
  await act(async () => { release(); await pending; });
  const count = vi.getTimerCount();
  console.log('EXPECTED: 0 ACTUAL:', count);
  console.log(count === 0 ? 'PROBLEM NOT REPRODUCED' : 'PROBLEM CONFIRMED');
  expect(count).toBe(0);
});
it('F2393 undo redo preserves all fifty retained snapshots', () => {
  const exercise = (redo: boolean) => {
    localStorage.clear();
    const hook = renderHook(() => useManifestForm());
    for (let i = 1; i <= 50; i++) act(() => hook.result.current.replace({ version: '1', resources: { memMb: i } }));
    if (redo) {
      act(() => hook.result.current.undo());
      act(() => hook.result.current.redo());
    }
    for (let i = 0; i < 50; i++) act(() => hook.result.current.undo());
    const oldest = hook.result.current.manifest.resources?.memMb;
    hook.unmount();
    return oldest;
  };
  expect(exercise(false)).toBeUndefined();
  console.log('CONTROL OK');
  const actual = exercise(true);
  console.log('EXPECTED: undefined ACTUAL:', actual);
  console.log(actual === undefined ? 'PROBLEM NOT REPRODUCED' : 'PROBLEM CONFIRMED');
  expect(actual).toBeUndefined();
});
