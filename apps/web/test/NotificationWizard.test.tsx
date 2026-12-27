import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../src/components/Toast.js';
import { deferred } from './web-utils.js';

const apiMock = vi.hoisted(() => ({
  api: {
    notifications: {
      createChannel: vi.fn(),
      updateChannel: vi.fn(),
      testChannel: vi.fn(),
      removeChannel: vi.fn(),
    },
  },
}));

vi.mock('../src/lib/api.js', () => apiMock);

import { fcmServiceAccountError, NotificationWizard } from '../src/components/NotificationWizard.js';

function renderWizard(onClose = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <NotificationWizard onClose={onClose} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...utils, onClose };
}

describe('NotificationWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.api.notifications.createChannel.mockResolvedValue({ id: 1, name: 'ch', type: 'telegram' });
    apiMock.api.notifications.updateChannel.mockResolvedValue({ id: 1, active: true });
    apiMock.api.notifications.testChannel.mockResolvedValue({ ok: true });
    apiMock.api.notifications.removeChannel.mockResolvedValue(undefined);
  });

  /** From the first step to the last one, with this target. */
  async function toTest(user: ReturnType<typeof userEvent.setup>, type: string, field: string, target: string) {
    await user.click(screen.getByText(type));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.change(screen.getByLabelText(field), { target: { value: target } });
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
  }

  it.each([
    ['Telegram', 'Bot token : Chat ID', '789123456:AAExSECRET:-100555', 'chat -100555'],
    ['Telegram', 'Bot token : Chat ID', '789123456:AAExSECRET', 'kept secret'],
    ['Slack', 'Slack Webhook URL', 'https://hooks.slack.com/services/T0/B0/SECRET', 'hooks.slack.com'],
    ['Pushover', 'App token @ User key', 'azSECRET@uQi', 'kept secret'],
  ])('%s: the summary says where messages go and never shows the secret', async (type, field, target, shown) => {
    const user = userEvent.setup();
    renderWizard();
    await toTest(user, type, field, target);
    expect(screen.getByText(shown)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('SECRET');
  });

  it('says why a test failed, and removes the channel made for it when the window is closed', async () => {
    apiMock.api.notifications.testChannel.mockRejectedValue(new Error('Test failed: invalid_token'));
    const user = userEvent.setup();
    const { onClose } = renderWizard();
    await toTest(user, 'Discord', 'Discord Webhook URL', 'https://discord.com/x');
    await user.click(screen.getByRole('button', { name: /send test/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Test failed: invalid_token');
    expect(screen.getByText('The channel is kept only when you press Create channel.')).toBeInTheDocument();
    apiMock.api.notifications.removeChannel.mockRejectedValue(new Error('away'));
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(apiMock.api.notifications.removeChannel).toHaveBeenCalledWith(1);
    expect(await screen.findByText(/could not be removed. Delete it from the list/)).toBeInTheDocument();
  });

  it('removes a channel that is still being made when the window is closed', async () => {
    const making = deferred<{ id: number }>();
    apiMock.api.notifications.createChannel.mockReturnValue(making.promise);
    const user = userEvent.setup();
    renderWizard();
    await toTest(user, 'Discord', 'Discord Webhook URL', 'https://discord.com/x');
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    making.resolve({ id: 9 });
    await waitFor(() => expect(apiMock.api.notifications.removeChannel).toHaveBeenCalledWith(9));
    expect(apiMock.api.notifications.testChannel).not.toHaveBeenCalled();
  });

  it('keeps the channel once it is created, and says that no event chosen means every event', async () => {
    const user = userEvent.setup();
    const { onClose } = renderWizard();
    await user.click(screen.getByText('Discord'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.change(screen.getByLabelText('Discord Webhook URL'), { target: { value: 'https://discord.com/x' } });
    await user.click(screen.getByRole('button', { name: /continue/i }));
    for (const name of ['Deployments', 'Services', 'Alerts']) await user.click(screen.getByRole('button', { name: new RegExp(`^${name}`) }));
    expect(screen.getByText('With nothing chosen, this channel gets every event.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await user.click(await screen.findByRole('button', { name: /create channel/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(apiMock.api.notifications.removeChannel).not.toHaveBeenCalled();
  });

  it('renders all channel types on the first step and requires a selection', async () => {
    const user = userEvent.setup();
    renderWizard();
    expect(screen.getByText('Telegram')).toBeInTheDocument();
    expect(screen.getByText('Discord')).toBeInTheDocument();
    expect(screen.getByText('Webhook')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.click(screen.getByText('Telegram'));
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('keeps what was entered while the password for a mail channel is asked, also on Escape', async () => {
    const user = userEvent.setup();
    const create = apiMock.api.notifications.createChannel;
    create.mockReset().mockRejectedValue(Object.assign(new Error('Confirm'), { code: 'reauth_required' }));
    const { onClose } = renderWizard();
    await user.click(screen.getByText('Email (Resend)'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    for (const field of screen.getAllByRole('textbox')) fireEvent.change(field, { target: { value: 'a@example.com' } });
    for (const field of document.querySelectorAll('input[type="password"]')) fireEvent.change(field, { target: { value: 're_key' } });
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await user.type(await screen.findByLabelText('Your password'), 'mine');
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    create.mockReset().mockRejectedValueOnce(Object.assign(new Error('Confirm'), { code: 'reauth_required' })).mockResolvedValueOnce({ id: 1 });
    await user.click(await screen.findByRole('button', { name: /send test/i }));
    await user.type(await screen.findByLabelText('Your password'), 'mine');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(apiMock.api.notifications.testChannel).toHaveBeenCalledWith(1));
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'resend', password: 'mine' }));
  });

  // G1.5: FCM channels were CLI-only.
  it('creates an FCM channel with its device token and service account JSON', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Firebase push (FCM)'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('fMEP0vJqS0-…'), 'device-token');
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    const sa = screen.getByLabelText('Service account JSON');
    fireEvent.change(sa, { target: { value: '{"project_id":"p"}' } });
    expect(screen.getByText('The service account has no client_email')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    const json = JSON.stringify({ project_id: 'p', client_email: 'a@p.iam.gserviceaccount.com', private_key: 'KEY' });
    fireEvent.change(sa, { target: { value: json } });
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith({
        name: 'fcm channel',
        type: 'fcm',
        target: 'device-token',
        eventFilter: 'deploy,service,alert',
        configJson: json,
      }),
    );
  });

  // G3.7
  it('creates a PagerDuty channel from a routing key and region, keeping the key out of the summary', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('PagerDuty'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.type(screen.getByLabelText('Routing key'), 'R0UTINGKEY');
    await user.selectOptions(screen.getByLabelText('Region'), 'eu');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('EU region')).toBeInTheDocument();
    expect(screen.queryByText(/R0UTINGKEY/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'pagerduty', target: JSON.stringify({ routingKey: 'R0UTINGKEY', region: 'eu' }) }),
      ),
    );
  });

  it('clears an Opsgenie target when its key is emptied', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Opsgenie'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByLabelText('API key'), 'k');
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
    await user.clear(screen.getByLabelText('API key'));
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
  });

  it('creates a Matrix channel and shows only the room in the summary', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Matrix'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('https://matrix.example.org'), 'https://m.example.org');
    await user.type(screen.getByPlaceholderText('!abcdef:example.org'), '!room:m.example.org');
    await user.type(screen.getByPlaceholderText('syt_…'), 'syt_token');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('!room:m.example.org')).toBeInTheDocument();
    expect(screen.queryByText(/syt_token/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'matrix',
          target: JSON.stringify({ homeserver: 'https://m.example.org', roomId: '!room:m.example.org', accessToken: 'syt_token' }),
        }),
      ),
    );
  });

  it('shows the Mattermost and Google Chat connect forms', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Mattermost'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Mattermost incoming webhook')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /back/i }));
    await user.click(screen.getByText('Google Chat'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByPlaceholderText('https://chat.googleapis.com/v1/spaces/…')).toBeInTheDocument();
  });

  it.each([
    ['Mattermost', 'mattermost', 'https://mattermost.example.com/hooks/…', 'https://mattermost.example.com/hooks/test'],
    ['Google Chat', 'googlechat', 'https://chat.googleapis.com/v1/spaces/…', 'https://chat.googleapis.com/v1/spaces/test'],
  ])('creates and tests a %s webhook channel', async (label, type, placeholder, url) => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText(label));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText(placeholder), url);
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() => expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(expect.objectContaining({ type, target: url })));
    await waitFor(() => expect(apiMock.api.notifications.testChannel).toHaveBeenCalledWith(1));
    expect(screen.getByText('Test message sent!')).toBeInTheDocument();
  });

  it('validates an FCM service account JSON', () => {
    expect(fcmServiceAccountError(' ')).toBe('Paste the service account JSON');
    expect(fcmServiceAccountError('{')).toBe('Not valid JSON');
    expect(fcmServiceAccountError('[1]')).toBe('Not a service account JSON object');
    expect(fcmServiceAccountError('null')).toBe('Not a service account JSON object');
    expect(fcmServiceAccountError('{"project_id":"p","client_email":"e","private_key":""}')).toBe('The service account has no private_key');
    expect(fcmServiceAccountError('{"project_id":"p","client_email":"e","private_key":"k"}')).toBeNull();
  });

  it('shows the telegram connect form', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('1. Create bot')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('789123456:AAEx…:987654321')).toBeInTheDocument();
  });

  it('shows the discord connect form', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Discord'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Create Discord Webhook')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('https://discord.com/api/webhooks/…')).toBeInTheDocument();
  });

  it('shows the webhook connect form', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Webhook'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Generic Webhook')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('https://your-app.com/webhook')).toBeInTheDocument();
  });

  it('requires a target before advancing from the connect step', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'tok:chat');
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('toggles events on the events step', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'tok:chat');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Deployments')).toBeInTheDocument();
    await user.click(screen.getByText('Domains'));
    await user.click(screen.getByText('Deployments'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // "Events" text appears in both the stepper label and the summary row
    // header — use getAllByText to assert the stepper rendered.
    expect(screen.getAllByText('Events').length).toBeGreaterThan(0);
  });

  // N15: a log destination that keeps failing, or a capture that paused, is an event a channel can take.
  it('creates a channel that takes log delivery events', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'tok:chat');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByText('Deployments'));
    await user.click(screen.getByText('Services'));
    await user.click(screen.getByText('Alerts'));
    await user.click(screen.getByText('Log delivery'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'telegram', eventFilter: 'logdrain' }),
      ),
    );
  });

  it('tests the channel successfully and creates it', async () => {
    const { onClose } = renderWizard();
    const user = userEvent.setup();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'tok:chat');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Test step
    expect(screen.getByText('Ready to test?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith({
        name: 'telegram channel',
        type: 'telegram',
        target: 'tok:chat',
        eventFilter: 'deploy,service,alert',
      }),
    );
    await waitFor(() => expect(apiMock.api.notifications.testChannel).toHaveBeenCalledWith(1));
    expect(screen.getByText('Test message sent!')).toBeInTheDocument();

    // Finish: the channel already exists from the test, so the final step
    // PATCHes it (no second create) and closes.
    await user.click(screen.getByRole('button', { name: /create channel/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.updateChannel).toHaveBeenCalledWith(1, {
        name: 'telegram channel',
        target: 'tok:chat',
        eventFilter: 'deploy,service,alert',
      }),
    );
    expect(apiMock.api.notifications.createChannel).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(screen.getByText('Notification channel created!')).toBeInTheDocument();
  });

  it('toasts when saving the channel on the final step fails', async () => {
    // Test succeeds, but the final PATCH (sync of post-test edits) rejects.
    apiMock.api.notifications.updateChannel.mockRejectedValue(new Error('save blew up'));
    const { onClose } = renderWizard();
    const user = userEvent.setup();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'tok:chat');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() => expect(screen.getByText('Test message sent!')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /create channel/i }));
    await waitFor(() => expect(screen.getByText('Could not save the channel')).toBeInTheDocument());
    // The wizard stays open so the user can retry.
    expect(onClose).not.toHaveBeenCalled();
  });

  it('patches the existing channel when retrying the test after a delivery failure', async () => {
    // First delivery fails AFTER the channel row was created…
    apiMock.api.notifications.testChannel.mockRejectedValueOnce(new Error('no route'));
    const { onClose } = renderWizard();
    const user = userEvent.setup();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'tok:chat');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() => expect(screen.getByText('Test failed — check your settings')).toBeInTheDocument());
    expect(apiMock.api.notifications.createChannel).toHaveBeenCalledTimes(1);

    // …retrying syncs the (possibly edited) settings via PATCH instead of
    // creating a duplicate channel.
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.updateChannel).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ target: 'tok:chat' }),
      ),
    );
    await waitFor(() => expect(apiMock.api.notifications.testChannel).toHaveBeenCalledTimes(2));
    expect(apiMock.api.notifications.createChannel).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByText('Test message sent!')).toBeInTheDocument());

    // Finishing PATCHes the final state and closes.
    await user.click(screen.getByRole('button', { name: /create channel/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('shows a failure state when the test fails', async () => {
    apiMock.api.notifications.testChannel.mockRejectedValue(new Error('nope'));
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Discord'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('https://discord.com/api/webhooks/…'), 'https://discord.com/x');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() => expect(screen.getByText('Test failed — check your settings')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /send test/i })).toBeInTheDocument();
  });

  it('shows the testing label while a test is in flight', async () => {
    const d = deferred();
    apiMock.api.notifications.testChannel.mockReturnValue(d.promise);
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Webhook'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('https://your-app.com/webhook'), 'https://hook.example.com/x');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    expect(screen.getByText('Testing…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /testing/i })).toBeDisabled();
    d.resolve({ ok: true });
  });

  it('uses a custom channel name when creating the channel', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'x'.repeat(60));
    const nameInput = screen.getByPlaceholderText(/Telegram alerts/i) as HTMLInputElement;
    await user.type(nameInput, 'My Alerts');
    await waitFor(() => expect(nameInput.value).toBe('My Alerts'));
    // Step 3 summary truncates the long target with an ellipsis.
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // The target holds the bot's token: not even its beginning is shown.
    expect(await screen.findByText('kept secret')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('xxx');
    // Run the test + create and verify the custom name is sent.
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'My Alerts' }),
      ),
    );
    await user.click(screen.getByRole('button', { name: /create channel/i }));
    // Exactly one create ever; the finish step syncs via PATCH.
    await waitFor(() =>
      expect(apiMock.api.notifications.updateChannel).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ name: 'My Alerts' }),
      ),
    );
    expect(apiMock.api.notifications.createChannel).toHaveBeenCalledTimes(1);
  });

  it('submitting the form without a target does not advance', async () => {
    renderWizard();
    const user = userEvent.setup();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    const form = document.querySelector('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form!);
    expect(screen.getByPlaceholderText('789123456:AAEx…:987654321')).toBeInTheDocument();
  });

  it('shows the discord confirmation when a discord channel tests ok', async () => {
    const { onClose } = renderWizard();
    const user = userEvent.setup();
    await user.click(screen.getByText('Discord'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('https://discord.com/api/webhooks/…'), 'https://discord.com/api/webhooks/abc');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() => expect(screen.getByText('Check your Discord for a test message.')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /create channel/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('shows the webhook confirmation when a webhook channel tests ok', async () => {
    const { onClose } = renderWizard();
    const user = userEvent.setup();
    await user.click(screen.getByText('Webhook'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('https://your-app.com/webhook'), 'https://hooks.example.com/x');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() => expect(screen.getByText('Check your Webhook for a test message.')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /create channel/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('shows "all" in the summary when no events are selected', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'tok:chat');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByText('Deployments'));
    await user.click(screen.getByText('Services'));
    await user.click(screen.getByText('Alerts'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('all')).toBeInTheDocument();
  });

  it('goes back between steps and hides back on the first step', async () => {
    const user = userEvent.setup();
    renderWizard();
    // The footer "Back" button is the only one whose accessible name is
    // exactly "Back" — step 2 (Events) also renders an event-group card
    // titled "Backups" which matches `/back/i`. Grab the footer button
    // up front while there's exactly one.
    const footerBack = screen.getByRole('button', { name: /^Back$/ });
    expect(footerBack.className).toContain('invisible');
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'tok:chat');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(footerBack);
    expect(screen.getByPlaceholderText('789123456:AAEx…:987654321')).toBeInTheDocument();
  });

  it('closes via X and the backdrop', async () => {
    const user = userEvent.setup();
    const { onClose } = renderWizard();
    const closeBtn = screen.getByRole('button', { name: 'Close dialog' });
    await user.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    const backdrop = screen.getByRole('button', { name: 'Close dialog', hidden: true });
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('renders the success summary with the channel-specific instructions and shows Creating… while pending', async () => {
    let resolveCreate: (v: { id: number; name: string; type: string }) => void = () => {};
    const createPromise = new Promise<{ id: number; name: string; type: string }>((res) => {
      resolveCreate = res;
    });
    // doTest calls createChannel then testChannel — resolve createChannel so
    // testChannel (mocked to resolve) runs and tested flips to 'ok'.
    apiMock.api.notifications.createChannel.mockImplementation(() => createPromise);
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Telegram'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByPlaceholderText('789123456:AAEx…:987654321'), 'tok:chat');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    // Run the test: flip tested='ok' → success copy renders.
    await user.click(screen.getByRole('button', { name: /send test/i }));
    expect(screen.getByText('Testing…')).toBeInTheDocument();
    resolveCreate({ id: 1, name: 'ch', type: 'telegram' });
    await waitFor(() => expect(screen.getByText('Test message sent!')).toBeInTheDocument());
    // "Check your Telegram" appears inside a <p> with surrounding sibling
    // text — use a function matcher scoped to the test summary block.
    const matches = screen.getAllByText(
      (_, el) => (el?.textContent ?? '').includes('Check your Telegram'),
    );
    expect(matches.length).toBeGreaterThan(0);
    // The create-button copy flips from "Send test" to "Create channel"
    // (covers the tested === 'ok' branch of the footer button label).
    expect(screen.getByRole('button', { name: /create channel/i })).toBeInTheDocument();
    // Submit create: mock updateChannel with a fresh deferred so we can
    // assert the 'Saving…' label appears while the mutation is pending.
    const savePromise = new Promise<{ id: number; active: boolean }>(() => {});
    apiMock.api.notifications.updateChannel.mockReturnValueOnce(savePromise);
    await user.click(screen.getByRole('button', { name: /create channel/i }));
    expect(screen.getByText('Saving…')).toBeInTheDocument();
  });

  it('shows the slack connect form and creates a slack channel', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Slack'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Create Slack Webhook')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('https://hooks.slack.com/services/…'), 'https://hooks.slack.com/services/T/B/x');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'slack', target: 'https://hooks.slack.com/services/T/B/x' }),
      ),
    );
    await waitFor(() => expect(screen.getByText('Check your Slack for a test message.')).toBeInTheDocument());
  });

  it('shows the ntfy connect form and creates an ntfy channel', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('ntfy'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('ntfy topic')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('https://ntfy.sh/my-ninedeploy-alerts'), 'https://ntfy.sh/alerts');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'ntfy', target: 'https://ntfy.sh/alerts' }),
      ),
    );
    await waitFor(() => expect(screen.getByText('Check your ntfy for a test message.')).toBeInTheDocument());
  });

  it('composes an email target as JSON from the SMTP fields', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Email (SMTP)'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('SMTP settings')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('smtp.example.com'), 'smtp.example.com');
    await user.type(screen.getByPlaceholderText('587'), '587');
    await user.type(screen.getByPlaceholderText('ninedeploy@example.com'), 'alerts@example.com');
    await user.type(screen.getByPlaceholderText('you@example.com'), 'ops@example.com');
    const emailInputs = document.querySelectorAll('input');
    await user.type(emailInputs[emailInputs.length - 3] as HTMLInputElement, 'smtp-user');
    await user.type(document.querySelector('input[type="password"]') as HTMLInputElement, 'smtp-secret');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'email',
          target: JSON.stringify({ host: 'smtp.example.com', port: '587', from: 'alerts@example.com', to: 'ops@example.com', user: 'smtp-user', pass: 'smtp-secret' }),
        }),
      ),
    );
    await waitFor(() => expect(screen.getByText('Check your inbox for a test message.')).toBeInTheDocument());
  });

  it('shows the Teams connect form and creates a teams channel', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Microsoft Teams'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Microsoft Teams webhook')).toBeInTheDocument();
    const url = 'https://prod-00.westeurope.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke';
    await user.type(screen.getByPlaceholderText('https://prod-00.westeurope.logic.azure.com:443/workflows/…'), url);
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(expect.objectContaining({ type: 'teams', target: url })),
    );
    await waitFor(() => expect(screen.getByText('Check your Microsoft Teams for a test message.')).toBeInTheDocument());
  });

  it('composes a Resend target as JSON and keeps the API key out of the summary', async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(screen.getByText('Email (Resend)'));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Resend')).toBeInTheDocument();
    const key = document.querySelector('input[type="password"]') as HTMLInputElement;
    await user.type(key, 're_secretkey');
    await user.type(screen.getByPlaceholderText('ninedeploy@example.com'), 'alerts@example.com');
    await user.type(screen.getByPlaceholderText('you@example.com'), 'ops@example.com, dev@example.com');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('ops@example.com, dev@example.com')).toBeInTheDocument();
    expect(screen.queryByText(/re_secretkey/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /send test/i }));
    await waitFor(() =>
      expect(apiMock.api.notifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'resend',
          target: JSON.stringify({ apiKey: 're_secretkey', from: 'alerts@example.com', to: 'ops@example.com, dev@example.com' }),
        }),
      ),
    );
    await waitFor(() => expect(screen.getByText('Check your inbox for a test message.')).toBeInTheDocument());
  });
});
