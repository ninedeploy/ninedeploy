import { ensureDockerImage } from './dockerPull.js';
import { HELPER_IMAGE } from './inventory.js';
import { spawnValidatedStream } from './spawnValidated.js';

/**
 * A file of the Docker host, read where the daemon sees it. The panel may be
 * in a container with no path of its own to the host (its `/data` is a named
 * volume there), so nothing here looks at a path from this process: a
 * throwaway container of the pinned helper binds the file itself with
 * `--mount type=bind`, and the daemon resolves the path as it does for a stack.
 *
 * Measured on Docker 29.10.1:
 * - a file is bound and read, and a symbolic link to it is followed, by an
 *   absolute or a relative target (the way Let's Encrypt serves certificates);
 * - a source that is not there is refused by the daemon (`bind source path
 *   does not exist`) and nothing is made in its place;
 * - a source that is a folder is bound as one.
 * On Docker Desktop for Windows a missing source on a shared drive is made
 * into an empty folder first, and a file a running container has bound, once
 * deleted, is a folder there at once — while a fresh bind of it still passes
 * `test -f` and fails to read. So a look reads the file's first block too, and
 * what cannot be read is not called a file. A path with a comma in it needs
 * its whole field quoted.
 */

/** How long one look may take: the helper is small and already there. */
export const HOST_FILE_TIMEOUT_MS = 60_000;

export type HostFile = 'file' | 'folder' | 'unreadable' | 'missing';

export interface HostFileBytes {
  bytes: Buffer;
  /** Its mode as `stat` counts it: 0o600 is 384. */
  mode: number;
  uid: number;
  gid: number;
}

/** The path could not be looked at: the helper is not there, the daemon did not answer, or it said something else. */
export class HostFileUnchecked extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'HostFileUnchecked';
  }
}

export class HostFileTooLarge extends Error {
  constructor(readonly bytes: number) {
    super('too large');
    this.name = 'HostFileTooLarge';
  }
}

/** The helper that reads the host: the panel's pinned one, present before it is used. */
export function ensureHostFileHelper(log: (line: string) => void = () => undefined): Promise<void> {
  return ensureDockerImage(HELPER_IMAGE, log);
}

const TARGET = '/nd';
const NOT_THERE = /bind source path does not exist/;
const STAT = /^(\d{1,7}) (\d{1,10}) (\d{1,10}) (\d{1,20})$/m;
/** Exit 3 for what is not a regular file, 4 for one whose first block cannot be read. */
const LOOK = `test -f ${TARGET} || exit 3; dd if=${TARGET} of=/dev/null bs=65536 count=1 2>/dev/null || exit 4`;
const READ = `${LOOK}; stat -c '%a %u %g %s' ${TARGET} >&2; exec cat ${TARGET}`;

/** What the daemon or the helper said, in one short line: the log never carries more of it. */
function reasonOf(code: number, stderr: string): string {
  if (/timed out/i.test(stderr)) return 'it timed out';
  if (/No such image|Unable to find image/i.test(stderr)) return 'the helper image is not there';
  const first = stderr.split('\n').find((line) => line.trim() && !line.startsWith('Run '))?.trim() ?? '';
  return first ? `it exited ${code}: ${first.slice(0, 200)}` : `it exited ${code}`;
}

/** What one run of the look says of the path; null when it says nothing that is known. */
function verdictOf(code: number, stderr: string): HostFile | null {
  if (code === 0) return 'file';
  if (code === 3) return 'folder';
  if (code === 4) return 'unreadable';
  if (code === 125 && NOT_THERE.test(stderr)) return 'missing';
  return null;
}

/** One run of the helper with the file bound at `TARGET`: at most `maxBytes` of it are kept, the rest stops the run. */
async function through(file: string, script: string, maxBytes: number): Promise<{ code: number; stderr: string; stdout: Buffer; tooLarge: boolean }> {
  const child = spawnValidatedStream(
    'docker',
    ['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--mount', `"source=${file.replace(/"/g, '""')}",type=bind,target=${TARGET},readonly`, '--entrypoint', 'sh', HELPER_IMAGE, '-c', script],
    { timeoutMs: HOST_FILE_TIMEOUT_MS },
  );
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= maxBytes) {
      chunks.push(chunk);
      return;
    }
    // Past the limit: a file of any size is stopped at the limit, not read to its end. `stat` wrote its line first.
    if (!tooLarge) child.kill();
    tooLarge = true;
  });
  // The stream's own promise only resolves; a rejection here is nobody's verdict of the path.
  const { code, stderr } = await child.exit.catch((err: unknown) => ({ code: 1, stderr: err instanceof Error ? err.message : String(err) }));
  return { code, stderr, stdout: Buffer.concat(chunks), tooLarge };
}

/**
 * What a path is where the daemon looks. Throws {@link HostFileUnchecked} when it could not be looked at.
 */
export async function probeHostFile(file: string): Promise<HostFile> {
  const { code, stderr } = await through(file, LOOK, 0);
  const verdict = verdictOf(code, stderr);
  if (verdict) return verdict;
  throw new HostFileUnchecked(reasonOf(code, stderr));
}

/**
 * The bytes of a file as the daemon sees it, with its owner and mode. Null when the path is not a file: missing,
 * or a folder in its place. Throws {@link HostFileTooLarge} past `maxBytes`, {@link HostFileUnchecked} for a file
 * that cannot be read and when the path could not be looked at.
 */
export async function readHostFile(file: string, maxBytes: number): Promise<HostFileBytes | null> {
  const { code, stderr, stdout, tooLarge } = await through(file, READ, maxBytes);
  const stat = STAT.exec(stderr);
  if (tooLarge) throw new HostFileTooLarge(stat ? Number(stat[4]) : maxBytes + 1);
  const verdict = verdictOf(code, stderr);
  if (verdict === 'folder' || verdict === 'missing') return null;
  if (verdict === 'unreadable') throw new HostFileUnchecked('it cannot be read');
  if (verdict !== 'file') throw new HostFileUnchecked(reasonOf(code, stderr));
  if (!stat) throw new HostFileUnchecked('the owner and the mode of the file could not be read');
  return { bytes: stdout, mode: Number.parseInt(stat[1]!, 8), uid: Number(stat[2]), gid: Number(stat[3]) };
}
