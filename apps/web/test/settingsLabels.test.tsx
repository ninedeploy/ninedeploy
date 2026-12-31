import { expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { api } from '../src/lib/api.js';
import { renderWithProviders, mockOf } from './helpers.js';
import { DomainItemRow } from '../src/routes/service/NetworkTab.js';
import { ConfigCenterSection } from '../src/routes/settings/ConfigCenterSection.js';
import { FirewallSection } from '../src/routes/settings/FirewallSection.js';
import { LogDrainsSection } from '../src/routes/settings/LogDrainsSection.js';
import { PluginsSection } from '../src/routes/settings/PluginsSection.js';
import { StorageSection } from '../src/routes/settings/StorageSection.js';

vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
vi.mock('../src/lib/auth.js', async () => ({
  ...(await import('./apiMock.js')).createAuthMock(),
  useAuth: () => ({ user: { id: 1, name: 'Admin', isOperator: true } }),
}));

async function openForm(form: string) {
  switch (form) {
    case 'network':
      renderWithProviders(
        <DomainItemRow domain={{ id: 1, hostname: 'app.example.com', path: '/', status: 'active', ssl: true }}
          serviceId={1} challenge={null} onChallenge={vi.fn()} />,
      );
      fireEvent.click(await screen.findByTitle(/Configure Basic Auth/));
      break;
    case 'edit':
    case 'config':
      mockOf(api.config.list).mockResolvedValue({ entries: [{
        key: 'system.site_name', pluginId: null, type: 'string', isSecret: false, label: 'Site Name',
        category: 'general', tags: [], value: 'Demo', isConfigured: true, updatedAt: '2026-01-01T00:00:00Z',
      }] } as never);
      renderWithProviders(<ConfigCenterSection />);
      await screen.findByText('system.site_name');
      fireEvent.click(form === 'edit' ? screen.getByTitle('Edit Value') : screen.getByText('New Setting'));
      break;
    case 'plugins':
      mockOf(api.plugins.list).mockResolvedValue({ plugins: [] });
      mockOf(api.plugins.marketplace).mockResolvedValue({ catalog: [] });
      renderWithProviders(<PluginsSection />);
      fireEvent.click(await screen.findByText('Install Plugin'));
      fireEvent.click(await screen.findByText('Custom Package / Repo'));
      break;
    case 'drain':
      mockOf(api.services.list).mockResolvedValue([]);
      mockOf(api.logDrains.list).mockResolvedValue([]);
      renderWithProviders(<LogDrainsSection />);
      fireEvent.click(await screen.findByText('Add Log Drain'));
      break;
    case 'firewall':
      renderWithProviders(<FirewallSection />);
      await screen.findByPlaceholderText('e.g. 8080, 25565');
      break;
    case 'storage':
      mockOf(api.housekeeping.getAutoPrune).mockResolvedValue({
        enabled: true, thresholdPercent: 85, maxAgeHours: 168, diskUsedPercent: 65,
        diskTotalBytes: 1024, diskFreeBytes: 256, pruneImages: true, pruneBuildCache: true,
        pruneContainers: false, pruneVolumes: false,
      } as never);
      renderWithProviders(<StorageSection />);
      await screen.findByText('65%');
      break;
  }
}

it.each([
  ['network', 'Basic Auth (user:pass or htpasswd)'],
  ['network', 'IP Allowlist (CIDR comma-separated)'],
  ['network', 'Rate Limit (Average req/sec)'],
  ['network', 'Rate Limit (Burst peak)'],
  ['edit', 'Value (string)'],
  ['config', 'Key Name'],
  ['config', 'Value'],
  ['config', 'Target Plugin'],
  ['config', 'Category'],
  ['config', 'Description (optional)'],
  ['config', 'Tags (comma-separated)'],
  ['firewall', 'Port Number'],
  ['firewall', 'Protocol'],
  ['firewall', 'Action'],
  ['firewall', 'Source IP (Optional)'],
  ['drain', 'Destination Name'],
  ['drain', 'Sink Type'],
  ['drain', 'Log Format'],
  ['drain', 'Endpoint Ingestion URL'],
  ['drain', 'API Key / Ingest Token (Optional)'],
  ['drain', 'Scope Service Filter'],
  ['plugins', 'NPM Package Name'],
  ['plugins', 'Display Name (Optional)'],
  ['plugins', 'Version'],
  ['plugins', 'Description (Optional)'],
  ['storage', 'Keep what is newer than (hours)'],
])('links the %s field to its visible label "%s"', async (form, text) => {
  await openForm(form);
  const field = screen.getByLabelText(text);
  expect(field).toHaveAccessibleName(text);
  expect(field).toBe(screen.getByText(text, { selector: 'label' }).nextElementSibling);
});
