/** The deploy wizard corrected after a failed attempt. */
import { configure, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
/** The service the server holds; `triggered` is the repository of each accepted deploy. */
const w = vi.hoisted(() => {
  const st = { svc: null as null | Record<string, unknown>, failFirst: false, n: 0, triggered: [] as unknown[], tags: [] as unknown[], refuseTags: false };
  const list = async () => [];
  const api = {
    sources: { list, repos: list, reposWithDiagnostics: async () => ({ repos: [], warning: null }), branches: list },
    servers: { list }, projects: { list: async () => [{ id: 1, name: 'Shop' }] }, environments: { list }, serviceTags: { get: async () => ({ projects: [], workspaces: [{ id: 6 }], labels: [{ id: 8 }] }), set: async (_i: number, v: unknown) => { st.tags.push(v); if (st.refuseTags) throw new Error('admins only'); return {}; } }, databases: {}, attachments: {}, templates: {}, insights: { analyze: async () => null },
    services: {
      create: async (v: Record<string, unknown>) => { st.svc = { id: 9, ...v }; return st.svc; },
      update: async (_i: number, v: Record<string, unknown>) => { st.svc = { ...st.svc, ...v }; return st.svc; },
      remove: async () => { st.svc = null; }, composePreview: async () => null, github: { link: async () => ({}) },
    },
    env: { create: async () => ({}) },
    deploys: { trigger: async () => { if (st.failFirst && st.n++ === 0) throw new Error('queue down'); st.triggered.push(st.svc!.repoUrl); return { deploymentId: 4 }; } },
    workspaces: { defaultLimits: { get: async () => null } },
  };
  return { st, mod: { api } };
});
vi.mock('../src/lib/api.js', () => w.mod);
vi.mock('../src/lib/auth.js', () => ({ useAuth: () => ({ user: { id: 1, isOperator: true, email: 'a@test', name: 'A' } }) }));
import { DeployWizard } from '../src/components/DeployWizard.js';
import { correction } from '../src/lib/deployRun.js';
import { ToastProvider } from '../src/components/Toast.js';
import { ModeProvider } from '../src/lib/mode.js';

// A whole tab is rendered: its first query may take longer than the default second on a busy machine.
configure({ asyncUtilTimeout: 15_000 });

const REPO = 'https://github.com/you/repo';
async function deploy(failFirst: boolean, project = false) {
  Object.assign(w.st, { svc: null, failFirst, n: 0, triggered: [], tags: [] });
  localStorage.setItem('ninedeploy:experience_mode', 'advanced');
  const user = userEvent.setup();
  const { unmount } = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><ModeProvider><ToastProvider><DeployWizard onClose={() => {}} /></ToastProvider></ModeProvider></MemoryRouter></QueryClientProvider>);
  await user.type(screen.getByPlaceholderText('my-app'), 'app');
  await user.type(screen.getByPlaceholderText(REPO), 'https://github.com/x/wrong');
  const go = async () => { for (let i = 0; i < 6 && screen.queryByRole('button', { name: /continue/i }); i++) await user.click(screen.getByRole('button', { name: /continue/i })); };
  await go();
  if (failFirst) {
    await user.click(screen.getByRole('button', { name: /^deploy/i }));
    await screen.findByText('Failed — try again');
  }
  for (let i = 0; i < 6 && !screen.queryByPlaceholderText(REPO); i++) await user.click(screen.getByRole('button', { name: /back/i }));
  const repo = screen.getByPlaceholderText(REPO);
  if (!(repo as HTMLInputElement).disabled && !(repo as HTMLInputElement).readOnly) {
    await user.clear(repo);
    await user.type(repo, 'https://github.com/x/right');
  }
  if (project) {
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.selectOptions(await screen.findByLabelText('Project'), 'Shop');
  }
  await go();
  // What the Review step tells the person will be deployed.
  const shown = document.body.textContent!.match(/https:\/\/github\.com\/x\/(?:right|wrong)/)?.[0];
  await user.click(screen.getByRole('button', { name: /try again|^deploy/i }));
  await waitFor(() => { if (!w.st.triggered.length) throw new Error('not triggered'); });
  unmount();
  return { shown, deployed: String(w.st.triggered[0]) };
}
// Contract: DeployWizard.tsx:1533, the Review step names the repository that is deployed. A fix may send the edit or lock the field.
it('a correction made after a failed attempt reaches the deploy', async () => {
  const plain = await deploy(false);
  expect(plain.shown === 'https://github.com/x/right' && plain.deployed === plain.shown, JSON.stringify(plain)).toBe(true);
  const retry = await deploy(true);
  expect(retry.deployed).toEqual(retry.shown);
});
it('a correction carries what changed and clears what was emptied', () => {
  const sent = { name: 'app', type: 'docker' as const, repoUrl: 'https://x.test/a.git', branch: 'main', sourceId: 3, publishedPort: 8080, volumeMount: '/data', memLimitMb: 256, port: 3000, tagProjectIds: [1], build: { baseDir: '/api', buildCmd: 'make' } };
  expect(correction(sent, { name: 'app', type: 'docker', repoUrl: 'https://x.test/b.git', branch: 'main', port: 3000 })).toEqual({
    repoUrl: 'https://x.test/b.git', sourceId: null, publishedPort: null, volumeMount: '', memLimitMb: 0,
    build: { buildPack: 'auto', baseDir: '/', installCmd: '', buildCmd: '', startCmd: '' },
  });
  expect(correction(sent, sent)).toEqual({});
});
it('a project picked after a failed attempt is set, and a refusal does not stop the deploy', async () => {
  for (const refused of [false, true]) {
    w.st.refuseTags = refused;
    expect((await deploy(true, true)).deployed).toBe('https://github.com/x/right');
    expect(w.st.tags).toEqual([{ projectIds: [1], workspaceIds: [6], labelIds: [8] }]);
  }
});
