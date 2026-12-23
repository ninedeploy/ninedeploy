import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HELP_TOPICS } from '../src/help/content.js';
import { useHelpTopics } from '../src/help/useHelpTopics.js';
import { LocaleProvider } from '../src/lib/i18n.js';

// The Turkish chunk cannot be fetched (a dropped connection, a new release).
vi.mock('../src/help/tr/index.js', () => ({
  get HELP_TOPICS_TR(): never {
    throw new Error('chunk not found');
  },
}));

describe('useHelpTopics', () => {
  beforeEach(() => localStorage.clear());

  it('gives the English topics at once in an English panel', () => {
    const { result } = renderHook(() => useHelpTopics(true));
    expect(result.current).toBe(HELP_TOPICS);
  });

  it('falls back to the English topics when the Turkish ones do not load', async () => {
    localStorage.setItem('ninedeploy.locale', 'tr');
    const { result } = renderHook(() => useHelpTopics(true), { wrapper: LocaleProvider });
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toBe(HELP_TOPICS));
  });
});
