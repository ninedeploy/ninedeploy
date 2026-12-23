/** Changing the hostname of a domain that routes to one service of a stack. */
import { configure, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';

/** A stateful stand-in for the domain routes: like modules/domains.ts serialize(), a row carries neither setting. */
const world = vi.hoisted(() => {
  type D = { id: number; hostname: string; path: string; ssl: boolean; redirectWww: boolean; status: string; ipAllowlist: string | null };
  const state = { rows: [] as D[], auth: new Map<number, unknown>(), route: new Map<number, unknown>(), next: 20 };
  const api = {
    domains: {
      list: async () => state.rows.map((r) => ({ ...r })),
      create: async (_s: number, v: Partial<D>) => { const r = { id: state.next++, hostname: v.hostname!, path: v.path ?? '/', ssl: !!v.ssl, redirectWww: false, status: 'active', ipAllowlist: v.ipAllowlist ?? null }; state.rows.push(r); return { ...r, verification: null }; },
      update: async () => ({}),
      remove: async (_s: number, id: number) => { state.rows = state.rows.filter((r) => r.id !== id); state.auth.delete(id); state.route.delete(id); },
      dnsCheck: async () => ({}),
      forwardAuth: { get: async (id: number) => ({ domainId: id, forwardAuth: state.auth.get(id) ?? null }), set: async (id: number, v: unknown) => { state.auth.set(id, v); return { domainId: id, forwardAuth: v }; } },
      composeRoute: { get: async (id: number) => ({ domainId: id, route: state.route.get(id) ?? null, services: ['web', 'admin'] }), set: async (id: number, v: unknown) => { state.route.set(id, v); return { domainId: id, route: v, services: ['web', 'admin'] }; } },
    },
    services: { update: async () => ({}), routing: async () => ({ live: true, liveNote: null, container: null, http: [], ports: [] }), hostAddresses: async () => ({ detected: false, addresses: [] }) },
  };
  return { state, mod: { api, authedFetch: async () => new Response('{}') } };
});
vi.mock('../src/lib/api.js', () => world.mod);
vi.mock('../src/lib/auth.js', () => ({ useAuth: () => ({ user: { id: 1, isOperator: true, email: 'a@test', name: 'A' } }) }));
import { ToastProvider } from '../src/components/Toast.js';
import { NetworkTab } from '../src/routes/service/NetworkTab.js';
import { quiet } from './caseKit.js';

// A whole tab is rendered: its first query may take longer than the default second on a busy machine.
configure({ asyncUtilTimeout: 15_000 });

// Contract: NetworkTab.tsx "a change adds the new host with this row's settings, and the old one goes".
// Any fix may carry the setting over or refuse the change; the service may not end up served without it.
it('changing a hostname keeps the stack service the domain routes to', async () => {
  world.state.rows = [{ id: 9, hostname: 'app.example.com', path: '/', ssl: false, redirectWww: false, status: 'active', ipAllowlist: '10.0.0.0/8' }];
  world.state.route.set(9, { service: 'admin', port: 8080 });
  const svc = { id: 1, name: 'web', slug: 'web', type: 'compose', branch: 'main', port: 3000, publishedPort: null, repoUrl: null, image: 'nginx', serverId: null, status: 'running', healthPath: '/' };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ToastProvider><NetworkTab serviceId={1} svc={svc as never} /></ToastProvider></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit app.example.com' }));
  fireEvent.change(screen.getByLabelText('New hostname'), { target: { value: 'shop.example.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await quiet(client);
  expect(world.state.rows.length > 0 && world.state.rows.every((r) => r.ipAllowlist === '10.0.0.0/8'), JSON.stringify(world.state.rows)).toBe(true);
  expect(world.state.rows.filter((r) => !world.state.route.get(r.id)).map((r) => r.hostname)).toEqual([]);
});
