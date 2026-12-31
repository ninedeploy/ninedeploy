import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { ToastProvider } from '../src/components/Toast.js';
import { SettingsTab } from '../src/routes/service/SettingsTab.js';
import { quiet } from './caseKit.js';

const update = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/api.js', () => ({
  api: { services: { get: vi.fn(async () => null), update }, environments: { list: vi.fn(async () => []) } },
}));
vi.mock('../src/lib/auth.js', () => ({ useAuth: () => ({ user: { id: 1, isOperator: true } }) }));

async function submitReplicas(value: string) {
  update.mockClear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const svc = { id: 1, name: 'api', slug: 'api', type: 'docker', replicas: 4, port: 3000, build: { buildPack: 'auto', baseDir: '/' } };
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SettingsTab serviceId={1} svc={svc as never} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  const input = await screen.findByLabelText('Replicas (1-10)');
  fireEvent.change(input, { target: { value } });
  const button = screen.getByRole('button', { name: 'Save replicas' });
  fireEvent.click(button);
  await act(async () => quiet(client));
  unmount();
  return update.mock.calls.map(([, body]) => body.replicas);
}

it('sends the chosen replica count and refuses invalid input instead of scaling down', async () => {
  expect(await submitReplicas('3')).toEqual([3]);
  for (const value of ['oops', '', '0', '1.5', '11']) {
    expect(await submitReplicas(value)).toEqual([]);
  }
});
