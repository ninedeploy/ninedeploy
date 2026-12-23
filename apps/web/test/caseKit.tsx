/** Shared by tests that drive a card over a stateful fake api. */
import { fireEvent, screen } from '@testing-library/react';
import { ToastProvider } from '../src/components/Toast.js';
import { EnvCard } from '../src/components/EnvCard.js';
import { createQueryClient, renderWithProviders } from './web-utils.js';

const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
/** Every mutation and refetch of this client has finished: an observable end, whatever a fix does. */
export async function quiet(qc: { isMutating(): number; isFetching(): number }) {
  for (let calm = 0, i = 0; calm < 3; i++) {
    if (i > 2000) throw new Error('the client never went quiet');
    await settle(10);
    calm = qc.isMutating() + qc.isFetching() === 0 ? calm + 1 : 0;
  }
}

export interface Row { id: number; key: string; value: string; isSecret: boolean }
/** Stateful variables behind the fake api; `writes` is every call the card made. */
export function store(rows: Row[]) {
  let data = rows.map((r) => ({ ...r }));
  const writes: string[] = [];
  return {
    writes, map: () => Object.fromEntries(data.map((r) => [r.key, r.value])),
    api: {
      list: async () => data.map((r) => ({ ...r })),
      create: async (_s: number, v: { key: string; value: string }) => { writes.push(`create ${v.key}`); data = [...data, { id: 100 + data.length, isSecret: false, ...v }]; return data.at(-1); },
      update: async (_s: number, id: number, v: { key: string; value: string }) => { writes.push(`update ${v.key}`); data = data.map((r) => (r.id === id ? { ...r, ...v, isSecret: r.isSecret } : r)); return {}; },
      remove: async (_s: number, id: number) => { writes.push(`remove ${id}`); data = data.filter((r) => r.id !== id); },
    },
  };
}
let qc: ReturnType<typeof createQueryClient>;
export async function openCard(key: string) {
  qc = createQueryClient();
  renderWithProviders(<ToastProvider><EnvCard serviceId={7} /></ToastProvider>, { queryClient: qc });
  await screen.findByText(key);
}
/** Opens the raw editor and appends one unrelated line, then applies. False when Apply is not possible. */
export async function appendAndApply(line: string): Promise<boolean> {
  fireEvent.click(screen.getByRole('button', { name: /Edit as \.env/ }));
  const text = screen.getByLabelText('Raw .env content') as HTMLTextAreaElement;
  fireEvent.change(text, { target: { value: `${text.value}\n${line}` } });
  const apply = screen.getByRole('button', { name: /Apply \d+ var/ }) as HTMLButtonElement;
  if (apply.disabled) return false;
  fireEvent.click(apply);
  await quiet(qc);
  return true;
}
