import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fireEvent, screen } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { useWatchedQuery } from '../src/lib/watchQuery.js';
import { createQueryClient, renderWithProviders } from './web-utils.js';

it('watches a query of another component without stopping its refetch', async () => {
  const load = vi.fn().mockResolvedValueOnce(1).mockResolvedValue(2);
  function Owner() {
    const qc = useQueryClient();
    const q = useQuery({ queryKey: ['x'], queryFn: load });
    return <button type="button" onClick={() => void qc.invalidateQueries({ queryKey: ['x'] })}>{`owner ${q.data}`}</button>;
  }
  // The watcher renders after its child: its options are the last the query gets.
  function Page() {
    const seen = useWatchedQuery<number>(['x']);
    return <><Owner /><p>{`seen ${seen.data}`}</p></>;
  }
  renderWithProviders(<Page />, { queryClient: createQueryClient() });
  fireEvent.click(await screen.findByRole('button', { name: 'owner 1' }));
  expect(await screen.findByText('seen 2')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'owner 2' })).toBeInTheDocument();
  expect(load).toHaveBeenCalledTimes(2);
});

it('no page watches a query with skipToken: it takes the owner’s function away', () => {
  const root = path.resolve(import.meta.dirname, '../src');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
  expect(files.length).toBeGreaterThan(100);
  expect(files.filter((f) => /\bskipToken\b.*from '@tanstack/.test(readFileSync(path.join(root, f), 'utf8')))).toEqual([]);
});
