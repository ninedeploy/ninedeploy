/** Resource limit fields given text that is no number. */
import { configure, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
const w = vi.hoisted(() => {
  const stored: Record<string, number> = {};
  /** The server's rule (packages/schemas setLimits): null or 0 removes, an absent field stays. */
  const setService = async (_id: number, v: Record<string, number | null | undefined>) => {
    for (const [k, x] of Object.entries(v)) if (x !== undefined) stored[k] = x ?? 0;
    return { ...stored, liveApplied: true };
  };
  return { stored, mod: { api: { services: { get: vi.fn(), update: vi.fn() }, limits: { setService }, environments: { list: vi.fn(async () => []) } } } };
});
vi.mock('../src/lib/api.js', () => w.mod);
vi.mock('../src/lib/auth.js', () => ({ useAuth: () => ({ user: { id: 1, isOperator: true, email: 'a@test', name: 'A' } }) }));
import { ToastProvider } from '../src/components/Toast.js';
import { SettingsTab } from '../src/routes/service/SettingsTab.js';
import { quiet } from './caseKit.js';

// A whole tab is rendered: its first query may take longer than the default second on a busy machine.
configure({ asyncUtilTimeout: 15_000 });

const svc = { id: 1, name: 'api', slug: 'api', type: 'docker', branch: 'main', port: 3000, repoUrl: 'https://github.com/x/y', status: 'running', healthPath: '/', cpuShares: 0, cpuLimitMilli: 1000, memLimitMb: 256, build: { buildPack: 'auto', baseDir: '/' } };
async function save(cpu: string, mem: string) {
  Object.assign(w.stored, { cpuShares: 0, cpuLimitMilli: 1000, memLimitMb: 256 });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(<QueryClientProvider client={client}><ToastProvider><SettingsTab serviceId={1} svc={svc as never} /></ToastProvider></QueryClientProvider>);
  fireEvent.change(await screen.findByLabelText('CPU limit cores (0 = no cap)'), { target: { value: cpu } });
  fireEvent.change(screen.getByLabelText('Memory limit MiB (0 = unlimited)'), { target: { value: mem } });
  const button = screen.getByRole('button', { name: 'Save limits' });
  fireEvent.submit(button.closest('form')!);
  await quiet(client);
  const said = document.body.textContent?.includes('Limits saved') ?? false;
  unmount();
  return { cpu: w.stored.cpuLimitMilli, mem: w.stored.memLimitMb, said };
}
// Contract: packages/schemas/src/service.ts setLimits, the field labels ("0 = no cap", "0 = unlimited": only 0 or blank removes a limit). A fix may refuse or read the unit.
it('text the field cannot read does not remove the stored limit', async () => {
  const good = await save('0.5', '512');
  expect(good.cpu === 500 && good.mem === 512 && good.said, JSON.stringify(good)).toBe(true);
  const bad = await save('500m', '512m');
  expect({ cpuCapGone: bad.cpu === 0, memLimitGone: bad.mem === 0 }).toEqual({ cpuCapGone: false, memLimitGone: false });
});
