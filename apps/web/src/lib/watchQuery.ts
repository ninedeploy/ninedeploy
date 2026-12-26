import { hashKey, notifyManager, useQueryClient } from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';

/**
 * Reads what another component's query loaded, straight from the cache, and
 * never fetches itself.
 *
 * Not a `useQuery` with `skipToken`: that observer overwrote the query's own
 * function, so the owner's next invalidation failed ("Missing queryFn") and
 * its card went on showing what it had before the save.
 */
export function useWatchedQuery<T>(queryKey: readonly unknown[]): { data: T | undefined; isError: boolean } {
  const cache = useQueryClient().getQueryCache();
  const hash = hashKey(queryKey);
  const state = useSyncExternalStore(
    useCallback((changed: () => void) => cache.subscribe(notifyManager.batchCalls(changed)), [cache]),
    () => cache.get(hash)?.state,
  );
  return { data: state?.data as T | undefined, isError: state?.status === 'error' };
}

/** Whether any of these cache entries holds data that passes `test`; like above, it never fetches. */
export function useWatchedSome<T>(queryKeys: readonly (readonly unknown[])[], test: (data: T) => boolean): boolean {
  const cache = useQueryClient().getQueryCache();
  return useSyncExternalStore(
    useCallback((changed: () => void) => cache.subscribe(notifyManager.batchCalls(changed)), [cache]),
    () => queryKeys.some((key) => {
      const data = cache.get(hashKey(key))?.state.data as T | undefined;
      return data !== undefined && test(data);
    }),
  );
}
