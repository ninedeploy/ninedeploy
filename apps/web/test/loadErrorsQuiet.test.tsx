import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { UploadSourceCard } from '../src/components/UploadSource.js';
import { NewResource } from '../src/routes/NewResource.js';
import { BuildArgsField } from '../src/routes/service/BuildArgsField.js';
import { DangerZone } from '../src/routes/service/DangerZone.js';
import { GithubCard } from '../src/routes/service/GithubCard.js';
import { PendingChangesTray } from '../src/routes/service/PendingChangesTray.js';
import { DnsRecordCard } from '../src/routes/settings/DnsRecordCard.js';
import { api } from '../src/lib/api.js';
import { useAuth } from '../src/lib/auth.js';
import { mockOf, renderWithProviders } from './helpers.js';

/** A card that could not load says so. It neither vanishes nor claims that there is nothing. */

vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
vi.mock('../src/lib/auth.js', async () => (await import('./apiMock.js')).createAuthMock());

const svc = { id: 1, slug: 'api', repoUrl: 'https://example.test/a.git', isEphemeralPreview: false, previewParentServiceId: null } as never;
const CASES: Array<[string, () => unknown, () => ReactElement, string]> = [
  ['pending changes', () => api.services.pending.get, () => <PendingChangesTray serviceId={1} />, "Couldn't load the pending changes"],
  ['uploads', () => api.services.sourceUploads, () => <UploadSourceCard serviceId={1} />, "Couldn't load the uploads"],
  ['app catalog', () => api.templates.list, () => <NewResource />, "Couldn't load the catalog"],
  ['GitHub App link', () => api.services.github.get, () => <GithubCard svc={svc} />, "Couldn't load the GitHub App link"],
  ['DNS providers', () => api.domainPresets.list, () => <DnsRecordCard />, "Couldn't load the DNS providers"],
  ['data volume', () => api.volumes.list, () => <DangerZone slug="api" name="api" confirmDelete="" setConfirmDelete={() => {}} onDelete={() => {}} deleting={false} />, 'It could not be checked whether this service has a data volume.'],
  ['build variables', () => api.env.list, () => <BuildArgsField serviceId={1} value="TOKEN" onChange={() => {}} />, 'The variables of this service could not be loaded, so secrets among these names are not marked.'],
];

describe('a failed load is said', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOf(useAuth).mockReturnValue({ user: { id: 1, isOperator: true }, loading: false } as never);
  });

  it.each(CASES)('%s', async (_name, call, ui, text) => {
    mockOf(call() as never).mockRejectedValue(new Error('down') as never);
    renderWithProviders(ui());
    expect(await screen.findByText(text)).toBeInTheDocument();
    const again = screen.queryAllByRole('button', { name: 'Try again' });
    if (!text.startsWith("Couldn't")) return expect(again).toHaveLength(0);
    const asked = mockOf(call() as never).mock.calls.length;
    fireEvent.click(again[0]!);
    await waitFor(() => expect(mockOf(call() as never).mock.calls.length).toBeGreaterThan(asked));
  });
});
