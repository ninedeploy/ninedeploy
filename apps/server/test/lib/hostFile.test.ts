import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureHostFileHelper, HostFileTooLarge, HostFileUnchecked, probeHostFile, readHostFile } from '../../src/lib/hostFile.js';

// One run of the helper as the module starts it: the test writes what the container would say and ends it.
const spawned = vi.hoisted(() => ({ stream: vi.fn(), ensure: vi.fn() }));
vi.mock('../../src/lib/spawnValidated.js', () => ({ spawnValidatedStream: spawned.stream }));
vi.mock('../../src/lib/dockerPull.js', () => ({ ensureDockerImage: spawned.ensure }));
vi.mock('../../src/lib/inventory.js', () => ({ HELPER_IMAGE: 'alpine:3.21' }));

interface Outcome {
  code: number;
  stderr: string;
}

function helper() {
  const stdout = new PassThrough();
  let finish: (outcome: Outcome) => void = () => undefined;
  const exit = new Promise<Outcome>((resolve) => {
    finish = resolve;
  });
  return {
    stdout,
    stdin: null,
    exit,
    kill: vi.fn(),
    /** What the container writes before it ends. */
    async say(outcome: Outcome, ...chunks: Buffer[]) {
      for (const chunk of chunks) stdout.write(chunk);
      await new Promise((resolve) => setImmediate(resolve));
      stdout.end();
      finish(outcome);
    },
  };
}

const mountOf = (file: string) => `"source=${file}",type=bind,target=/nd,readonly`;
const withHelper = (file: string, script: string) => ['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--mount', mountOf(file), '--entrypoint', 'sh', 'alpine:3.21', '-c', script];
// The look reads the file's first block too: on Docker Desktop for Windows a bound file that was deleted passes
// `test -f` under a fresh bind and fails to read.
const PROBE = 'test -f /nd || exit 3; dd if=/nd of=/dev/null bs=65536 count=1 2>/dev/null || exit 4';
const READ = `${PROBE}; stat -c '%a %u %g %s' /nd >&2; exec cat /nd`;

beforeEach(() => {
  spawned.stream.mockReset();
  spawned.ensure.mockReset();
});

describe('a file of the Docker host, read where the daemon sees it', () => {
  it('binds the file itself for the pinned helper, with no network and nothing written, and keeps the path out of the script', async () => {
    const run = helper();
    spawned.stream.mockReturnValue(run);
    const probing = probeHostFile('/etc/certs/my,cert.pem');
    await run.say({ code: 0, stderr: '' });
    expect(await probing).toBe('file');
    expect(spawned.stream).toHaveBeenCalledTimes(1);
    expect(spawned.stream).toHaveBeenCalledWith('docker', withHelper('/etc/certs/my,cert.pem', PROBE), { timeoutMs: 60_000 });
    // A quote in a path is doubled, as the field's quoting needs.
    const quoted = helper();
    spawned.stream.mockReturnValue(quoted);
    const reading = readHostFile('/etc/it"s.pem', 64 * 1024);
    await quoted.say({ code: 0, stderr: '600 0 0 0' });
    expect(await reading).toEqual({ bytes: Buffer.alloc(0), mode: 0o600, uid: 0, gid: 0 });
    expect(spawned.stream).toHaveBeenLastCalledWith('docker', withHelper('/etc/it""s.pem', READ), { timeoutMs: 60_000 });
    // The path is in the mount and nowhere else: the script is the same for every file.
    expect(withHelper('/etc/it""s.pem', READ).some((part) => part !== mountOf('/etc/it""s.pem') && part.includes('/etc/'))).toBe(false);
  });

  it('the helper is the panel\'s pinned one, made present before it is used', async () => {
    const log = vi.fn();
    await ensureHostFileHelper(log);
    expect(spawned.ensure).toHaveBeenCalledWith('alpine:3.21', log);
    // With no log of the caller's, one that says nothing is given: the pull never speaks to nobody.
    await ensureHostFileHelper();
    expect(spawned.ensure).toHaveBeenLastCalledWith('alpine:3.21', expect.any(Function));
  });

  it('says of a path whether it is a file, a folder, one that cannot be read, or nothing where the daemon looks', async () => {
    for (const [outcome, verdict] of [
      [{ code: 0, stderr: '' }, 'file'],
      [{ code: 3, stderr: '' }, 'folder'],
      [{ code: 4, stderr: '' }, 'unreadable'],
      [{ code: 125, stderr: 'docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /etc/gone.pem\n\nRun \'docker run --help\' for more information' }, 'missing'],
    ] as const) {
      const run = helper();
      spawned.stream.mockReturnValue(run);
      const probing = probeHostFile('/etc/gone.pem');
      await run.say(outcome);
      expect(await probing).toBe(verdict);
    }
  });

  it('throws what could not be looked at, in a short line: an image that is not there, a timeout, or the daemon\'s own word', async () => {
    const unchecked = async (outcome: Outcome) => {
      const run = helper();
      spawned.stream.mockReturnValue(run);
      const probing = probeHostFile('/etc/cert.pem');
      await run.say(outcome);
      return probing.catch((err: unknown) => err);
    };
    expect(await unchecked({ code: 125, stderr: "docker: Error response from daemon: No such image: alpine:3.21\n\nRun 'docker run --help' for more information" })).toEqual(new HostFileUnchecked('the helper image is not there'));
    expect(await unchecked({ code: 125, stderr: "Unable to find image 'alpine:3.21' locally\ndocker: Error response from daemon: pull access denied" })).toEqual(new HostFileUnchecked('the helper image is not there'));
    expect(await unchecked({ code: 124, stderr: 'Operation timed out after 60000ms — killed' })).toEqual(new HostFileUnchecked('it timed out'));
    expect(await unchecked({ code: 125, stderr: "docker: Error response from daemon: driver failed programming external connectivity on endpoint x\n\nRun 'docker run --help' for more information" })).toEqual(
      new HostFileUnchecked('it exited 125: docker: Error response from daemon: driver failed programming external connectivity on endpoint x'),
    );
    expect(await unchecked({ code: 1, stderr: '' })).toEqual(new HostFileUnchecked('it exited 1'));
    // An exit that is neither the script's nor the daemon's is not a verdict of the path.
    expect(await unchecked({ code: 126, stderr: 'docker: executable file not found' })).toBeInstanceOf(HostFileUnchecked);
    spawned.stream.mockReturnValue({ ...helper(), exit: Promise.reject(new Error('spawn docker ENOENT')) });
    await expect(probeHostFile('/etc/cert.pem')).rejects.toBeInstanceOf(HostFileUnchecked);
  });

  it('reads the bytes as the daemon gives them, with the owner and mode the file has there', async () => {
    const run = helper();
    spawned.stream.mockReturnValue(run);
    const bytes = Buffer.from([0, 1, 2, 255, 10, 13]);
    const reading = readHostFile('/etc/cert.pem', 6);
    await run.say({ code: 0, stderr: '1777 1000 1010 6\n' }, bytes.subarray(0, 2), bytes.subarray(2));
    expect(await reading).toEqual({ bytes, mode: 0o1777, uid: 1000, gid: 1010 });
    expect(run.kill).not.toHaveBeenCalled();
  });

  it('is not a file when the container says so, or when the daemon would not bind the path', async () => {
    for (const outcome of [
      { code: 3, stderr: '' },
      { code: 125, stderr: 'docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /etc/gone.pem' },
    ]) {
      const run = helper();
      spawned.stream.mockReturnValue(run);
      const reading = readHostFile('/etc/gone.pem', 1024);
      await run.say(outcome);
      expect(await reading).toBeNull();
    }
  });

  it('stops at the limit, without reading a larger file to its end, and says its size', async () => {
    const run = helper();
    spawned.stream.mockReturnValue(run);
    const reading = readHostFile('/var/lib/big.pem', 4);
    const stopped = reading.catch((err: unknown) => err);
    await run.say({ code: 0, stderr: '644 0 0 70000\n' }, Buffer.alloc(3), Buffer.alloc(3));
    expect(await stopped).toEqual(new HostFileTooLarge(70000));
    expect(run.kill).toHaveBeenCalledTimes(1);
    // Past the limit with no word of its size: the limit is the least that is known.
    const silent = helper();
    spawned.stream.mockReturnValue(silent);
    const stoppedToo = readHostFile('/var/lib/big.pem', 4).catch((err: unknown) => err);
    await silent.say({ code: 1, stderr: '' }, Buffer.alloc(5));
    expect(await stoppedToo).toEqual(new HostFileTooLarge(5));
  });

  it('throws what could not be read: the helper did not run, or said nothing of the owner and the mode', async () => {
    const unreadable = async (outcome: Outcome, ...chunks: Buffer[]) => {
      const run = helper();
      spawned.stream.mockReturnValue(run);
      const reading = readHostFile('/etc/private.pem', 1024);
      await run.say(outcome, ...chunks);
      return reading.catch((err: unknown) => err);
    };
    expect(await unreadable({ code: 1, stderr: 'cat: read error: Permission denied' }, Buffer.alloc(0))).toEqual(new HostFileUnchecked('it exited 1: cat: read error: Permission denied'));
    // A file that is there and cannot be read is not "not a file": the record says it could not be read.
    expect(await unreadable({ code: 4, stderr: '' })).toEqual(new HostFileUnchecked('it cannot be read'));
    expect(await unreadable({ code: 0, stderr: '' }, Buffer.from('bytes'))).toEqual(new HostFileUnchecked('the owner and the mode of the file could not be read'));
    // The reason of a helper that is not there does not carry the path.
    expect(await unreadable({ code: 125, stderr: "docker: Error response from daemon: No such image: alpine:3.21" })).toEqual(new HostFileUnchecked('the helper image is not there'));
    // A path that could not be looked at at all is never read as "not there".
    expect(await unreadable({ code: 125, stderr: "docker: Error response from daemon: driver failed programming external connectivity\n\nRun 'docker run --help' for more information" }, Buffer.alloc(0))).toEqual(
      new HostFileUnchecked('it exited 125: docker: Error response from daemon: driver failed programming external connectivity'),
    );
  });
});
