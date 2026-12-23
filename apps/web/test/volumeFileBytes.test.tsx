/** Editing a file whose bytes are not UTF-8. */
import { configure, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { ToastProvider } from '../src/components/Toast.js';
vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
import { api } from '../src/lib/api.js';
import { VolumeBrowser } from '../src/components/VolumeBrowser.js';
import { mockOf } from './helpers.js';
import { quiet } from './caseKit.js';

// A whole tab is rendered: its first query may take longer than the default second on a busy machine.
configure({ asyncUtilTimeout: 15_000 });

/** Opens the file, appends "x" and saves; returns the stored bytes in hex. */
async function edit(bytes: number[]) {
  let stored = bytes;
  mockOf(api.volumes.listFiles).mockResolvedValue({ path: '', entries: [{ name: 'app.conf', type: 'file', sizeBytes: bytes.length, modifiedAt: null }] } as never);
  mockOf(api.volumes.readFile).mockResolvedValue({ content: btoa(String.fromCharCode(...bytes)), encoding: 'base64' } as never);
  mockOf(api.volumes.writeFile).mockImplementation((async (_v: string, i: { contentBase64: string }) => { stored = [...atob(i.contentBase64)].map((c) => c.charCodeAt(0)); return { ok: true }; }) as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(<QueryClientProvider client={client}><ToastProvider><VolumeBrowser volume="v" onClose={() => {}} /></ToastProvider></QueryClientProvider>);
  fireEvent.click(await screen.findByText('app.conf'));
  await quiet(client);
  const box = screen.queryByRole('textbox', { name: 'File editor' }) as HTMLTextAreaElement | null;
  if (box) {
    fireEvent.change(box, { target: { value: `${box.value}x` } });
    const save = screen.queryByRole('button', { name: 'Save' }) as HTMLButtonElement | null;
    if (save && !save.disabled) fireEvent.click(save);
    await quiet(client);
  }
  unmount();
  return stored.map((b) => b.toString(16).padStart(2, '0')).join(' ');
}
// Contract: VolumeBrowser.tsx:104-107 "safe viewing/editing ... binary protection"; :355 "Direct text editing is
// disabled to protect against data corruption". A fix may refuse to edit or keep the bytes.
it('an edit leaves the bytes the user did not touch as they were', async () => {
  const utf8 = await edit([0x61, 0xc3, 0xa9]);
  expect(utf8 === '61 c3 a9 78', JSON.stringify(utf8)).toBe(true);
  const latin1 = await edit([0x61, 0x3d, 0xe9, 0x0a]);
  expect(latin1.slice(0, 11)).toEqual('61 3d e9 0a');
});
