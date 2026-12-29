import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { doctorAction } from '../src/commands/doctor.js';
import * as serverRunner from '../src/lib/serverRunner.js';
import * as configMod from '../src/config.js';
import type { NineDeployClient } from '../src/client.js';

vi.mock('../src/lib/serverRunner.js', () => ({
  isDockerAvailable: vi.fn(),
  getContainerState: vi.fn(),
  isServerReachable: vi.fn(),
  startServerContainer: vi.fn(),
}));

vi.mock('../src/config.js', () => ({
  loadConfig: vi.fn(),
}));

describe('doctorAction', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let mockClient: NineDeployClient;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockClient = {
      auth: {
        me: vi.fn(),
      },
    } as unknown as NineDeployClient;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('reports all checks passed when everything is healthy and authenticated', async () => {
    vi.mocked(serverRunner.isDockerAvailable).mockResolvedValue(true);
    vi.mocked(serverRunner.getContainerState).mockResolvedValue({ exists: true, running: true, status: 'running' });
    vi.mocked(configMod.loadConfig).mockReturnValue({ baseUrl: 'http://localhost:3000', token: 'tok123' });
    vi.mocked(serverRunner.isServerReachable).mockResolvedValue(true);
    (mockClient.auth.me as any).mockResolvedValue({ email: 'admin@nine.io', isOperator: true });

    await doctorAction(mockClient);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('1. Local Environment'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('2. Docker'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('running'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('connected'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('admin@nine.io (operator)'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('All critical checks passed'));
  });

  it('labels a session without an operator seat as a member', async () => {
    vi.mocked(serverRunner.isDockerAvailable).mockResolvedValue(true);
    vi.mocked(serverRunner.getContainerState).mockResolvedValue({ exists: true, running: true, status: 'running' });
    vi.mocked(configMod.loadConfig).mockReturnValue({ baseUrl: 'http://localhost:3000', token: 'tok123' });
    vi.mocked(serverRunner.isServerReachable).mockResolvedValue(true);
    (mockClient.auth.me as any).mockResolvedValue({ email: 'dev@nine.io', isOperator: false });

    await doctorAction(mockClient);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('dev@nine.io (member)'));
  });

  it('handles docker not available and stopped container', async () => {
    vi.mocked(serverRunner.isDockerAvailable).mockResolvedValue(false);
    vi.mocked(configMod.loadConfig).mockReturnValue({ baseUrl: 'http://localhost:3000' });
    vi.mocked(serverRunner.isServerReachable).mockResolvedValue(true);

    await doctorAction(mockClient);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('not found or daemon not running'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('not logged in'));
  });

  it('reports stopped and not created container states when docker is available', async () => {
    vi.mocked(serverRunner.isDockerAvailable).mockResolvedValue(true);
    vi.mocked(serverRunner.getContainerState).mockResolvedValueOnce({ exists: true, running: false, status: 'exited' });
    vi.mocked(configMod.loadConfig).mockReturnValue({ baseUrl: 'http://localhost:3000', token: 'tok' });
    vi.mocked(serverRunner.isServerReachable).mockResolvedValue(true);
    (mockClient.auth.me as any).mockResolvedValue({ email: 'admin@nine.io', isOperator: true });

    await doctorAction(mockClient);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('stopped'));

    // Test not created container state
    vi.mocked(serverRunner.getContainerState).mockResolvedValueOnce({ exists: false, running: false, status: 'not found' });
    await doctorAction(mockClient);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('not in use (baremetal / systemd mode)'));
  });

  it('handles unreachable server and invalid token with issues summary and prescriptions', async () => {
    vi.mocked(serverRunner.isDockerAvailable).mockResolvedValue(true);
    vi.mocked(serverRunner.getContainerState).mockResolvedValue({ exists: true, running: true, status: 'running' });
    vi.mocked(configMod.loadConfig).mockReturnValue({ baseUrl: 'http://localhost:3000', token: 'bad-tok' });
    vi.mocked(serverRunner.isServerReachable).mockResolvedValue(false);

    await doctorAction(mockClient);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('unreachable'));
    // A panel that gives no answer says nothing about the session.
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('not checked'));
    expect(mockClient.auth.me).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Found 1 issue(s)'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Prescriptions & Solutions'));
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [Object.assign(new Error('unauthorized'), { status: 401 }), 'invalid or expired'],
    [Object.assign(new Error('Internal server error'), { status: 500 }), 'could not be checked: Internal server error'],
    ['odd', 'could not be checked: odd'],
  ])('tells a refused session from one it could not check', async (error, said) => {
    vi.mocked(serverRunner.isDockerAvailable).mockResolvedValue(true);
    vi.mocked(serverRunner.getContainerState).mockResolvedValue({ exists: true, running: true, status: 'running' });
    vi.mocked(configMod.loadConfig).mockReturnValue({ baseUrl: 'http://localhost:3000', token: 'tok' });
    vi.mocked(serverRunner.isServerReachable).mockResolvedValue(true);
    (mockClient.auth.me as any).mockRejectedValue(error);

    await doctorAction(mockClient);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(said));
    expect(process.exitCode).toBe(1);
  });

  it('does not ask for Docker on a laptop whose panel runs elsewhere', async () => {
    vi.mocked(serverRunner.isDockerAvailable).mockResolvedValue(false);
    vi.mocked(configMod.loadConfig).mockReturnValue({ baseUrl: 'https://panel.example.com', token: 'tok' });
    vi.mocked(serverRunner.isServerReachable).mockResolvedValue(true);
    (mockClient.auth.me as any).mockResolvedValue({ email: 'admin@nine.io', isOperator: true });

    await doctorAction(mockClient);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('only the machine that runs the panel needs it'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('All critical checks passed'));
    expect(process.exitCode).toBeUndefined();
  });

  it('heals stopped container and missing data directory when --fix is provided', async () => {
    vi.mocked(serverRunner.isDockerAvailable).mockResolvedValue(true);
    vi.mocked(serverRunner.getContainerState).mockResolvedValue({ exists: true, running: false, status: 'exited' });
    vi.mocked(serverRunner.startServerContainer).mockResolvedValue(undefined as any);
    vi.mocked(configMod.loadConfig).mockReturnValue({ baseUrl: 'http://localhost:3000', token: 'tok' });
    vi.mocked(serverRunner.isServerReachable).mockResolvedValue(true);
    (mockClient.auth.me as any).mockResolvedValue({ email: 'admin@nine.io', isOperator: true });

    await doctorAction(mockClient, { fix: true });

    expect(serverRunner.startServerContainer).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Healed Issues (--fix)'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Started stopped ninedeploy Docker container'));
  });

  it('handles --fix failure gracefully when starting container errors', async () => {
    vi.mocked(serverRunner.isDockerAvailable).mockResolvedValue(true);
    vi.mocked(serverRunner.getContainerState).mockResolvedValue({ exists: true, running: false, status: 'exited' });
    vi.mocked(serverRunner.startServerContainer).mockRejectedValue(new Error('port busy'));
    vi.mocked(configMod.loadConfig).mockReturnValue({ baseUrl: 'http://localhost:3000', token: 'tok' });
    vi.mocked(serverRunner.isServerReachable).mockResolvedValue(true);
    (mockClient.auth.me as any).mockResolvedValue({ email: 'admin@nine.io', isOperator: true });

    await doctorAction(mockClient, { fix: true });

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('port busy'));
  });
});
