import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLocation, useNavigate } from 'react-router';
import { api } from '../src/lib/api.js';
import { useAuth } from '../src/lib/auth.js';
import { NewStart } from '../src/routes/NewStart.js';
import { mockOf, renderWithProviders } from './helpers.js';

vi.mock('../src/lib/api.js', async () => (await import('./apiMock.js')).createFakeApiModule());
vi.mock('../src/lib/theme.js', async () => (await import('./apiMock.js')).createThemeMock());
vi.mock('../src/lib/auth.js', async () => (await import('./apiMock.js')).createAuthMock());
vi.mock('../src/components/DeployWizard.js', () => ({ DeployWizard: ({ preset, template, onClose }: { preset?: unknown; template?: { id: string }; onClose: () => void }) => <div role="dialog" aria-label="wizard" data-preset={JSON.stringify(preset ?? template)}><button type="button" onClick={onClose}>close wizard</button></div> }));
vi.mock('../src/components/DatabaseWizard.js', async (original) => ({ ...(await original<object>()), DatabaseWizard: ({ initialEngine, onClose, onCreated }: { initialEngine: string; onClose: () => void; onCreated: (d: { id: number }) => void }) => <div role="dialog" aria-label={`db ${initialEngine}`}><button type="button" onClick={onClose}>close db</button><button type="button" onClick={() => onCreated({ id: 4 })}>made</button></div> }));
vi.mock('../src/components/UploadSource.js', () => ({ UploadSourceModal: ({ onClose }: { onClose: () => void }) => <button type="button" onClick={onClose}>close upload</button> }));
vi.mock('../src/components/ImportPlanReview.js', () => ({ ImportPlanReview: ({ onClose }: { onClose: () => void }) => <button type="button" onClick={onClose}>close plan</button> }));
const logs = vi.hoisted(() => ({ lines: '' }));
vi.mock('../src/lib/useDeployLogs.js', () => ({ useDeployLogs: () => ({ lines: logs.lines, open: true, refused: false }) }));

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return <><div data-testid="location">{location.pathname}{location.search}</div><button type="button" onClick={() => navigate('/new')}>shell New</button></>;
}
const show = (route = '/new') => renderWithProviders(<><NewStart /><Where /></>, { route });
const box = () => screen.getAllByRole('textbox', { name: 'What do you want to deploy?' })[0]!;
const paste = (value: string) => fireEvent.change(box(), { target: { value } });
const deployButton = () => within(screen.getByRole('form', { name: 'Deploy settings' })).getByRole('button', { name: 'Deploy' });
const insight = (over: object = {}) => ({
  framework: { id: 'express', name: 'Express', emoji: '🟧', category: 'backend', port: 3100, installCmd: 'npm ci', buildCmd: null, startCmd: 'npm start', env: [{ key: 'NODE_ENV', value: 'production' }], notes: [] },
  hasDockerfile: false, preflight: { dockerfile: null, composeFiles: [], exposedTcpPort: 8088, envTemplate: { file: '.env.example', keys: ['DATABASE_URL', 'SITE_NAME'] } }, ...over,
});

describe('NewStart', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    logs.lines = '';
    mockOf(useAuth).mockReturnValue({ user: { id: 1, isOperator: true }, loading: false });
    mockOf(api.templates.list).mockResolvedValue([
      { id: 'n8n', name: 'n8n', tagline: 'Workflows', category: 'automation', emoji: '🔗', featured: true },
      { id: 'ghost', name: 'Ghost', tagline: 'Blog', category: 'cms', emoji: '👻', runtimeVerified: true },
      { id: 'odd', name: 'Odd', tagline: 'x', category: 'x', emoji: '?' },
    ]);
    mockOf(api.sources.list).mockResolvedValue([]);
    mockOf(api.services.create).mockResolvedValue({ id: 7 });
    mockOf(api.deploys.trigger).mockResolvedValue({ deploymentId: 70 });
    mockOf(api.deploys.list).mockResolvedValue([{ id: 70, status: 'building' }]);
    mockOf(api.domains.all).mockResolvedValue([]);
    mockOf(api.domains.create).mockResolvedValue({ status: 'active' });
    mockOf(api.env.create).mockResolvedValue({});
    mockOf(api.insights.analyze).mockResolvedValue(insight());
  });

  it('deploys an image from one box and turns into the deploy', async () => {
    show();
    paste('nginx:1.27');
    expect(screen.getByText('Docker image', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('nginx');
    expect(screen.getByLabelText('Port')).toHaveValue('80');
    fireEvent.change(screen.getByLabelText('Your own domain (optional)'), { target: { value: 'https://web.example.com/' } });
    fireEvent.click(deployButton());
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/new?service=7&deployment=70&name=nginx'));
    expect(api.services.create).toHaveBeenCalledWith({ name: 'nginx', type: 'docker', image: 'nginx:1.27', branch: 'main', port: 80, healthPath: '/' });
    expect(api.domains.create).toHaveBeenCalledWith(7, { hostname: 'web.example.com' });
  });

  it('reads a repository, lays out the values its example file asks for, and sends only the filled ones', async () => {
    show();
    paste('https://github.com/acme/shop/tree/dev');
    expect(await screen.findByText('Express', { exact: false }, { timeout: 4000 })).toBeInTheDocument();
    expect(api.insights.analyze).toHaveBeenCalledWith({ repoUrl: 'https://github.com/acme/shop', branch: 'dev' });
    const env = screen.getByRole('textbox', { name: 'Environment variables' });
    expect(env).toHaveValue('DATABASE_URL=\nSITE_NAME=');
    expect(screen.getByLabelText('Port')).toHaveValue('3100');
    fireEvent.change(env, { target: { value: 'DATABASE_URL=postgres://x\nSITE_NAME=' } });
    fireEvent.click(deployButton());
    await waitFor(() => expect(api.deploys.trigger).toHaveBeenCalledWith(7));
    expect(api.services.create).toHaveBeenCalledWith({
      name: 'shop', type: 'docker', repoUrl: 'https://github.com/acme/shop', branch: 'dev', port: 3100, healthPath: '/', build: { installCmd: 'npm ci', startCmd: 'npm start' },
    });
    expect(mockOf(api.env.create).mock.calls.map(([, row]) => row)).toEqual([
      { key: 'NODE_ENV', value: 'production', isSecret: false }, { key: 'DATABASE_URL', value: 'postgres://x', isSecret: true },
    ]);
  });

  it('a Dockerfile builds the app: its port, and none of the framework commands', async () => {
    mockOf(api.insights.analyze).mockResolvedValue(insight({ hasDockerfile: true }));
    show();
    paste('github.com/acme/shop');
    expect(await screen.findByText(/the app is built with it/, {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByLabelText('Port')).toHaveValue('8088');
    fireEvent.click(deployButton());
    await waitFor(() => expect(api.services.create).toHaveBeenCalled());
    expect(mockOf(api.services.create).mock.calls[0]![0]).not.toHaveProperty('build');
    expect(api.env.create).not.toHaveBeenCalled();
  });

  it('a private repository: names the way out, then reads it with the credential', async () => {
    mockOf(api.insights.analyze).mockRejectedValue(new Error('repository not found'));
    const { unmount } = show();
    paste('github.com/acme/secret');
    expect(await screen.findByText(/repository not found/, {}, { timeout: 4000 })).toHaveTextContent('add a credential first');
    unmount();
    mockOf(api.sources.list).mockResolvedValue([{ id: 3, name: 'acme app', type: 'github_app' }, { id: 4, name: 'reg', type: 'registry' }]);
    mockOf(api.sources.reposWithDiagnostics).mockResolvedValue({ repos: [{ url: 'https://github.com/acme/secret', repoId: 55 }], warning: null });
    mockOf(api.services.github.link).mockResolvedValue({});
    show();
    paste('github.com/acme/secret');
    const credential = await screen.findByLabelText('Credential, for a private repository', {}, { timeout: 4000 });
    expect(within(credential).queryByRole('option', { name: 'reg' })).not.toBeInTheDocument();
    mockOf(api.insights.analyze).mockResolvedValue(insight());
    fireEvent.change(credential, { target: { value: '3' } });
    await waitFor(() => expect(api.insights.analyze).toHaveBeenLastCalledWith({ repoUrl: 'https://github.com/acme/secret', branch: 'main', sourceId: 3 }));
    await waitFor(() => expect(api.sources.reposWithDiagnostics).toHaveBeenCalledWith(3));
    await act(async () => {});
    fireEvent.click(deployButton());
    await waitFor(() => expect(api.services.github.link).toHaveBeenCalledWith(7, { sourceId: 3, repoId: 55 }));
  });

  it('owner/name is an image until the person says it is a repository', async () => {
    show();
    paste('acme/shop');
    expect(screen.getByText('Check it: the port the app listens on')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'It is a GitHub repository' }));
    await waitFor(() => expect(api.insights.analyze).toHaveBeenCalledWith({ repoUrl: 'https://github.com/acme/shop', branch: 'main' }), { timeout: 4000 });
    fireEvent.click(screen.getByRole('button', { name: 'It is a Docker image' }));
    expect(screen.getByText('Docker image', { selector: 'strong' })).toBeInTheDocument();
  });

  it('a Compose file: refused with its reasons, or deployed behind the chosen service', async () => {
    mockOf(api.services.composePreview).mockResolvedValueOnce({ ok: false, reasons: ['privileged is not allowed'], services: ['app'], suggestedService: null, configurableEnv: [], warnings: [] });
    show();
    paste('services:\n  app:\n    privileged: true');
    expect(await screen.findByText('privileged is not allowed', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(deployButton()).toBeDisabled();
    mockOf(api.services.composePreview).mockResolvedValue({ ok: true, reasons: [], services: ['web', 'api'], suggestedService: 'web', configurableEnv: [{ key: 'TAG', value: '1' }], warnings: [] });
    paste('services:\n  web:\n    image: nginx\n  api:\n    image: x');
    expect(await screen.findByText(/with 2 services: web, api/, {}, { timeout: 4000 })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'stack' } });
    fireEvent.change(screen.getByLabelText('Service visitors reach'), { target: { value: 'api' } });
    fireEvent.click(deployButton());
    await waitFor(() => expect(api.services.create).toHaveBeenCalledWith(expect.objectContaining({ type: 'compose', composeService: 'api', name: 'stack' })));
    expect(api.env.create).toHaveBeenCalledWith(7, { key: 'TAG', value: '1', isSecret: false });
  });

  it('a member is told that a Compose file is for operators', () => {
    mockOf(useAuth).mockReturnValue({ user: { id: 2, isOperator: false }, loading: false });
    show();
    paste('services:\n  a:\n    image: x');
    expect(screen.getByText(/only an operator can deploy one/)).toBeInTheDocument();
    expect(deployButton()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Docker Compose' })).not.toBeInTheDocument();
  });

  it('a failed start says why, and trying again does not make a second service', async () => {
    mockOf(api.deploys.trigger).mockRejectedValueOnce(new Error('queue is full'));
    show();
    paste('nginx');
    fireEvent.click(deployButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('queue is full');
    expect(screen.getByRole('alert')).toHaveTextContent('retrying resumes');
    fireEvent.click(deployButton());
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('deployment=70'));
    expect(api.services.create).toHaveBeenCalledTimes(1);
  });

  it('New after a deploy starts from nothing: the next app is a service of its own', async () => {
    mockOf(api.deploys.list).mockResolvedValue([{ id: 70, status: 'running' }]);
    show();
    paste('nginx');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'first' } });
    fireEvent.click(deployButton());
    await screen.findByRole('heading', { level: 1, name: 'first is live' });
    fireEvent.click(screen.getByText('shell New'));
    expect(box()).toHaveValue('');
    paste('caddy');
    expect(screen.getByLabelText('Name')).toHaveValue('caddy');
    mockOf(api.services.create).mockResolvedValue({ id: 8 });
    fireEvent.click(deployButton());
    await waitFor(() => expect(api.services.create).toHaveBeenCalledTimes(2));
    expect(api.services.update).not.toHaveBeenCalled();
  });

  it('after a failed try it says which service the next one changes, and can start a new one instead', async () => {
    mockOf(api.deploys.trigger).mockRejectedValueOnce(new Error('queue is full'));
    show();
    paste('nginx');
    expect(screen.queryByText(/first try made/)).not.toBeInTheDocument();
    fireEvent.click(deployButton());
    expect(await screen.findByText(/This changes the service nginx that the first try made/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Make a new one instead' }));
    expect(screen.queryByText(/first try made/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'other' } });
    fireEvent.click(deployButton());
    await waitFor(() => expect(api.services.create).toHaveBeenCalledTimes(2));
  });

  it('a credential is for the address it was chosen for: another address never gets it', async () => {
    mockOf(api.sources.list).mockResolvedValue([{ id: 4, name: 'token', type: 'github' }]);
    show();
    paste('github.com/acme/shop');
    fireEvent.change(await screen.findByLabelText('Credential, for a private repository'), { target: { value: '4' } });
    await waitFor(() => expect(api.insights.analyze).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: 4 })), { timeout: 4000 });
    mockOf(api.insights.analyze).mockClear();
    paste('https://git.evil.example/acme/shop');
    expect(screen.getByLabelText('Credential, for a private repository')).toHaveValue('');
    await waitFor(() => expect(api.insights.analyze).toHaveBeenCalled(), { timeout: 4000 });
    expect(mockOf(api.insights.analyze).mock.calls).toEqual([[{ repoUrl: 'https://git.evil.example/acme/shop', branch: 'main' }]]);
  });

  it('names the variables that are stored as secrets', () => {
    show();
    paste('nginx');
    fireEvent.click(screen.getByRole('button', { name: 'Add environment variables' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Environment variables' }), { target: { value: 'REDIS_URL=redis://u:p@cache:6379\nMODE=x' } });
    expect(screen.getByText('Stored as secrets: REDIS_URL. The others stay readable in the panel.')).toBeInTheDocument();
  });

  it('an unreadable variable line stops the deploy and is named', () => {
    show();
    paste('nginx');
    fireEvent.click(screen.getByRole('button', { name: 'Add environment variables' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Environment variables' }), { target: { value: 'nonsense' } });
    expect(screen.getByText('Line 1: expected KEY=VALUE')).toBeInTheDocument();
    expect(deployButton()).toBeDisabled();
  });

  it('hands everything typed so far to the full wizard', () => {
    show();
    paste('nginx');
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '81x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show every setting' }));
    expect(JSON.parse(screen.getByRole('dialog', { name: 'wizard' }).dataset['preset']!)).toEqual({
      type: 'docker', mode: 'image', start: { name: 'nginx', port: '81', domain: '', env: [], branch: 'main', sourceId: '', image: 'nginx' },
    });
    fireEvent.click(screen.getByText('close wizard'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('Enter goes to the Deploy button, Shift+Enter starts a new line', () => {
    show();
    paste('nginx');
    expect(fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(box(), { key: 'Enter' })).toBe(false);
    expect(deployButton()).toHaveFocus();
    paste('services:\n  a:\n    image: x');
    expect(fireEvent.keyDown(box(), { key: 'Enter' })).toBe(true);
    paste('no match at all');
    expect(fireEvent.keyDown(box(), { key: 'Enter' })).toBe(false);
  });

  it('a name the catalogue knows shows the app before the bare image', async () => {
    show();
    await screen.findByRole('button', { name: 'Deploy Ghost' });
    const appFirst = () => !!(screen.getByRole('button', { name: 'Deploy Ghost' }).compareDocumentPosition(screen.getByRole('form', { name: 'Deploy settings' })) & Node.DOCUMENT_POSITION_FOLLOWING);
    paste('ghost');
    expect(appFirst()).toBe(true);
    paste('postgres');
    expect(screen.getByRole('button', { name: 'PostgreSQL database' }).compareDocumentPosition(screen.getByRole('form', { name: 'Deploy settings' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('typing a name narrows the catalogue; an app, a database and the special ways open from here', async () => {
    mockOf(api.templates.get).mockRejectedValueOnce(new Error('gone')).mockResolvedValue({ id: 'ghost' });
    show();
    expect((await screen.findAllByRole('button', { name: /^Deploy / })).map((b) => b.getAttribute('aria-label'))).toEqual(['Deploy n8n', 'Deploy Ghost', 'Deploy Odd']);
    expect(await screen.findByRole('link', { name: /GitHub App: connect one first/ })).toHaveAttribute('href', '/sources');
    paste('ghost');
    expect(screen.queryByRole('button', { name: 'Deploy n8n' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Deploy Ghost' }));
    expect(await screen.findByText(/Could not load the template: gone/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Deploy Ghost' }));
    fireEvent.click(await screen.findByText('close wizard'));
    paste('');
    fireEvent.click(screen.getByRole('button', { name: 'Upload source' }));
    fireEvent.click(screen.getByText('close upload'));
    fireEvent.click(screen.getByRole('button', { name: 'Review migration plan' }));
    fireEvent.click(screen.getByText('close plan'));
    fireEvent.click(screen.getByRole('button', { name: 'Redis database' }));
    fireEvent.click(screen.getByText('close db'));
    fireEvent.click(screen.getByRole('button', { name: 'PostgreSQL database' }));
    fireEvent.click(screen.getByText('made'));
    expect(screen.getByTestId('location')).toHaveTextContent('/databases/4');
    fireEvent.click(screen.getByRole('button', { name: 'Dockerfile' }));
    expect(screen.getByTestId('location')).toHaveTextContent('?deploy=dockerfile');
  });

  describe('the launch', () => {
    const at = '/new?service=7&deployment=70&name=shop';
    it('names the step that runs, and ends with the address', async () => {
      logs.lines = '##[stage:PREPARE:success]\n##[stage:BUILD:running]\nstep 1/4';
      show(at);
      expect(await screen.findByRole('heading', { level: 1, name: 'Building it' })).toBeInTheDocument();
      expect(screen.getByText('step 1/4')).toBeInTheDocument();
      mockOf(api.deploys.list).mockResolvedValue([{ id: 70, status: 'running' }]);
      mockOf(api.domains.all).mockResolvedValue([{ id: 1, serviceId: 7, hostname: '*.example.com', ssl: true }, { id: 2, serviceId: 7, hostname: 'shop.example.com', ssl: true, path: '/app' }]);
      expect(await screen.findByRole('heading', { level: 1, name: 'shop is live' }, { timeout: 4000 })).toBeInTheDocument();
      expect(await screen.findByRole('link', { name: /Open shop.example.com/ })).toHaveAttribute('href', 'https://shop.example.com/app');
    });

    it('keeps the step that finished named until the next one starts', async () => {
      logs.lines = '##[stage:PREPARE:success]\n##[stage:BUILD:success]\n##[stage:BOOT:success]\n##[stage:HEALTHCHECK:success]';
      show(at);
      expect(await screen.findByRole('heading', { level: 1, name: 'Checking that it answers' })).toBeInTheDocument();
    });

    it('without an address it offers a domain', async () => {
      mockOf(api.deploys.list).mockResolvedValue([{ id: 70, status: 'running' }]);
      show(at);
      expect(await screen.findByRole('link', { name: 'Add a domain' })).toHaveAttribute('href', '/services/7?tab=network');
    });

    it.each([['awaiting_approval', /workspace admin/], ['awaiting_ci', /Waiting for CI/], ['queued', /its turn/]])('%s waits in words', async (status, words) => {
      mockOf(api.deploys.list).mockResolvedValue([{ id: 70, status }]);
      show(at);
      expect(await screen.findByRole('heading', { level: 1, name: words })).toBeInTheDocument();
    });

    it('a failure gives the reason; after a reload trying again leads to the settings', async () => {
      logs.lines = '##[stage:BUILD:running]\n##[stage:BUILD:failed] npm exited with 1\nlast words';
      mockOf(api.deploys.list).mockResolvedValue([{ id: 70, status: 'failed' }]);
      show(at);
      expect(await screen.findByRole('heading', { level: 1, name: 'shop did not start' })).toBeInTheDocument();
      expect(screen.getByText('npm exited with 1')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Change and try again' }));
      expect(screen.getByTestId('location')).toHaveTextContent('/services/7?tab=settings');
    });

    it('a repository keeps its branch and credential for the second try', async () => {
      mockOf(api.sources.list).mockResolvedValue([{ id: 4, name: 'token', type: 'github' }]);
      mockOf(api.deploys.list).mockResolvedValue([{ id: 70, status: 'failed' }]);
      show();
      paste('github.com/acme/shop');
      fireEvent.change(screen.getByLabelText('Branch'), { target: { value: 'dev' } });
      fireEvent.change(await screen.findByLabelText('Credential, for a private repository'), { target: { value: '4' } });
      await screen.findByText(/the build is set up for it/, {}, { timeout: 4000 });
      fireEvent.click(deployButton());
      fireEvent.click(await screen.findByRole('button', { name: 'Change and try again' }));
      expect(screen.getByLabelText('Branch')).toHaveValue('dev');
      expect(await screen.findByLabelText('Credential, for a private repository')).toHaveValue('4');
      await screen.findByText(/the build is set up for it/, {}, { timeout: 4000 });
      fireEvent.click(deployButton());
      await waitFor(() => expect(api.deploys.trigger).toHaveBeenCalledTimes(2));
      expect(api.services.update).not.toHaveBeenCalled();
    });

    it('a deploy that a newer one replaced, one that is not there and a server that does not answer all end the wait', async () => {
      mockOf(api.deploys.list).mockResolvedValue([{ id: 70, status: 'superseded' }]);
      const first = show(at);
      expect(await screen.findByRole('heading', { level: 1, name: 'A newer deploy took over' })).toBeInTheDocument();
      first.unmount();
      mockOf(api.deploys.list).mockResolvedValue([{ id: 71, status: 'running' }]);
      const second = show(at);
      expect(await screen.findByRole('heading', { level: 1, name: 'This deploy was not found' })).toBeInTheDocument();
      second.unmount();
      mockOf(api.deploys.list).mockRejectedValue(new Error('Service not found'));
      show(at);
      expect(await screen.findByRole('heading', { level: 1, name: 'This deploy was not found' }, { timeout: 8000 })).toBeInTheDocument();
      expect(screen.getByText('Service not found')).toBeInTheDocument();
      expect(screen.queryByText(/You can leave this page/)).not.toBeInTheDocument();
    });

    it('started here, trying again comes back to the form as it was, and corrects the same service', async () => {
      mockOf(api.deploys.list).mockResolvedValue([{ id: 70, status: 'failed' }]);
      mockOf(api.services.update).mockResolvedValue({});
      show();
      paste('nginx');
      fireEvent.change(screen.getByLabelText('Your own domain (optional)'), { target: { value: 'a.example.com' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add environment variables' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Environment variables' }), { target: { value: 'MODE=x' } });
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'front' } });
      fireEvent.click(deployButton());
      fireEvent.click(await screen.findByRole('button', { name: 'Change and try again' }));
      expect(box()).toHaveValue('nginx');
      expect(screen.getByLabelText('Name')).toHaveValue('front');
      expect(screen.getByLabelText('Your own domain (optional)')).toHaveValue('a.example.com');
      expect(screen.getByRole('textbox', { name: 'Environment variables' })).toHaveValue('MODE=x');
      // The service exists now: the full wizard would make a second one.
      expect(screen.queryByRole('button', { name: 'Show every setting' })).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Show every setting' })).toHaveAttribute('href', '/services/7?tab=settings');
      fireEvent.change(screen.getByLabelText('Port'), { target: { value: '8080' } });
      fireEvent.click(deployButton());
      await waitFor(() => expect(api.services.update).toHaveBeenCalledWith(7, { port: 8080 }));
      expect(api.services.create).toHaveBeenCalledTimes(1);
    });
  });
});
