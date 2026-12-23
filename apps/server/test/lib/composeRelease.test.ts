import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  carriedFilesOf,
  ComposeReleaseFileTooLarge,
  ComposeReleaseRefused,
  composeBesideFileReasons,
  composeFileSources,
  composeImageDigests,
  composeReleaseBlockers,
  composeReleaseOutlook,
  composeReleaseWithImages,
  createComposeRelease,
  MAX_COMPOSE_RELEASE_BYTES,
  MAX_COMPOSE_RELEASE_FILE_BYTES,
  MAX_COMPOSE_RELEASE_IMAGE_DIGESTS,
  parseComposeRelease,
  renderComposeRelease,
  tarOfCarriedFiles,
  type CarriedFileAt,
  type ComposeFileBytes,
  type ComposeFileReader,
  type ComposeRelease,
} from '../../src/lib/composeRelease.js';

const image = `sha256:${'a'.repeat(64)}`;
const identity = { serviceId: 1, slug: 'stack', composeService: 'web', runtimeId: 'ndcmp-stack-web-1', port: 8080, healthPath: '/ready' };
const model = () => ({ services: { web: { image: 'example:latest', build: { context: '/repo' }, environment: { PASSWORD: 'private-$HOME-$$-${TOKEN}' }, volumes: [{ type: 'volume', source: 'data', target: '/data' }] } }, volumes: { data: {} } });
// A model whose two services read a secret and a config, as `docker compose config` resolves it: the short
// syntax has no target of its own (measured on Compose 5.8.1), and the paths are absolute.
const withFiles = (cert: unknown, conf: unknown) => ({
  name: 'stack',
  services: {
    web: { image: 'example:latest', environment: { TOKEN: 'x' }, secrets: [{ source: 'cert', target: '/etc/certs/tls.pem' }], configs: [{ source: 'nginxconf', target: '/etc/nginx/nginx.conf' }] },
    db: { image: 'example:db', secrets: ['cert'] },
  },
  secrets: { cert: { name: 'stack_cert', file: cert } },
  configs: { nginxconf: { name: 'stack_nginxconf', file: conf } },
});
const images = { web: image, db: image };

const certBytes = Buffer.from([0, 1, 2, 255, 10, 0, 13, 200, 65, 66]);
const small = Buffer.from('server {}\n');
const file = (bytes: Buffer, owner: Partial<ComposeFileBytes> = {}): ComposeFileBytes => ({ bytes, mode: 0o600, uid: 0, gid: 0, ...owner });
type Answer = ComposeFileBytes | null | Error;
/** A reader with one answer per path; a path nobody declared is an error, as it would be at a deploy. */
const readerOf = (table: Record<string, Answer>): ComposeFileReader & { read: string[] } => {
  const reader = async (path: string): Promise<ComposeFileBytes | null> => {
    reader.read.push(path);
    if (!Object.hasOwn(table, path)) throw new Error(`read ${path}, which nothing declared`);
    const answer = table[path];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  reader.read = [];
  return reader;
};
const noFiles: ComposeFileReader = async () => {
  throw new Error('a file was read for a model that names none');
};
const make = (json: string, read: ComposeFileReader = noFiles) => createComposeRelease(identity, json, images, read);
const refusalOf = async (json: string, read: ComposeFileReader): Promise<ComposeReleaseRefused> => {
  try {
    await make(json, read);
  } catch (err) {
    expect(err).toBeInstanceOf(ComposeReleaseRefused);
    return err as ComposeReleaseRefused;
  }
  throw new Error('the record was made');
};
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** One ustar archive as the test reads it back: each entry's name, owner, mode and bytes. */
function untar(archive: Buffer): Array<{ name: string; mode: number; uid: number; gid: number; type: string; bytes: Buffer }> {
  const entries: Array<{ name: string; mode: number; uid: number; gid: number; type: string; bytes: Buffer }> = [];
  const octal = (header: Buffer, at: number, width: number) => Number.parseInt(header.subarray(at, at + width).toString('latin1').replace(/\0.*$/, ''), 8);
  for (let offset = 0; archive.subarray(offset, offset + 512).some((byte) => byte !== 0); ) {
    const header = archive.subarray(offset, offset + 512);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    expect(sum).toBe(octal(header, 148, 8));
    expect(header.subarray(257, 263).toString('latin1')).toBe('ustar\0');
    expect(header.subarray(263, 265).toString('latin1')).toBe('00');
    const size = octal(header, 124, 12);
    const prefix = header.subarray(345, 500).toString('latin1').replace(/\0.*$/, '');
    entries.push({
      name: `${prefix}/${header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')}`.replace(/^\//, ''),
      mode: octal(header, 100, 8),
      uid: octal(header, 108, 8),
      gid: octal(header, 116, 8),
      type: String.fromCharCode(header[156]!),
      bytes: archive.subarray(offset + 512, offset + 512 + size),
    });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

describe('Compose release artifacts', () => {
  it('pins actual images, removes rebuild inputs, and retains resolved environment inside the record', async () => {
    const record = await make(JSON.stringify(model()));
    expect(record.model.services).toMatchObject({ web: { image, pull_policy: 'never', environment: { PASSWORD: 'private-$HOME-$$-${TOKEN}' } } });
    expect((record.model.services as Record<string, object>).web).not.toHaveProperty('build');
    expect(parseComposeRelease(JSON.stringify(record))).toEqual(record);
    expect(record.port).toBe(8080);
    // A stack that reads no file carries none: the record keeps the shape it had before files were carried.
    expect(record).not.toHaveProperty('files');
  });

  it('preserves the dollar escaping already emitted by docker compose config for replay', async () => {
    const canonical = model();
    canonical.services.web.environment.PASSWORD = 'private-$$HOME-$$$$-$${TOKEN}';
    const record = await make(JSON.stringify(canonical));
    const output = JSON.parse(renderComposeRelease(record));
    expect(output.services.web.environment.PASSWORD).toBe('private-$$HOME-$$$$-$${TOKEN}');
    expect((record.model.services as Record<string, { environment: object }>).web?.environment).toEqual(canonical.services.web.environment);
  });

  it.each([
    { volumes: [{ type: 'bind', source: '/host/secret', target: '/data' }] },
    { volumes: [{ type: 'volume', target: '/anonymous' }] },
    { configs: ['config'] },
    { secrets: ['secret'] },
    { profiles: ['optional'] },
    { env_file: ['.env'] },
    { label_file: ['labels.txt'] },
    { environment: { UNRESOLVED: null } },
  ])('refuses a model whose runtime is not self-contained: %j', async (patch) => {
    const input = model();
    Object.assign(input.services.web, patch);
    const refusal = await make(JSON.stringify(input)).catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(ComposeReleaseRefused);
    expect((refusal as ComposeReleaseRefused).blockers.map((b) => b.service)).toEqual(['web']);
  });

  it('refuses missing images, malformed IDs, missing routing service, oversized records and future versions', async () => {
    // A model that names no file asks no reader for one.
    const watch = readerOf({});
    await make(JSON.stringify(model()), watch);
    expect(watch.read).toEqual([]);
    await expect(createComposeRelease(identity, JSON.stringify(model()), {}, noFiles)).rejects.toThrow(/missing a container image/);
    await expect(createComposeRelease(identity, JSON.stringify(model()), { web: 'example:latest' }, noFiles)).rejects.toThrow(/missing a container image/);
    await expect(createComposeRelease({ ...identity, composeService: 'missing' }, JSON.stringify(model()), { web: image }, noFiles)).rejects.toThrow(/routing service/);
    await expect(make(' '.repeat(MAX_COMPOSE_RELEASE_BYTES + 1))).rejects.toThrow(/1 MiB/);
    const record = await make(JSON.stringify(model()));
    expect(() => parseComposeRelease(JSON.stringify({ ...record, version: 2 }))).toThrow(/Invalid/);
    (record.model.services as Record<string, { image: string }>).web!.image = 'latest';
    expect(() => parseComposeRelease(JSON.stringify(record))).toThrow(/not pinned/);
  });

  it('refuses with every reason when the stored model itself is not self-contained', async () => {
    const record = await make(JSON.stringify(model()));
    (record.model.services as Record<string, { volumes: unknown }>).web!.volumes = [{ type: 'bind', source: '/etc', target: '/etc' }];
    try {
      parseComposeRelease(JSON.stringify(record));
      expect.unreachable('the record is read');
    } catch (err) {
      expect(err).toBeInstanceOf(ComposeReleaseRefused);
      expect((err as ComposeReleaseRefused).blockers.map((b) => b.field)).toEqual(['volumes']);
    }
  });
});

describe('files a recorded release carries (N14)', () => {
  const answered = readerOf({ '/etc/cert.pem': file(certBytes, { mode: 0o644, uid: 1000, gid: 1010 }), '/etc/nginx/nginx.conf': file(small) });
  const full = () => JSON.stringify(withFiles('/etc/cert.pem', '/etc/nginx/nginx.conf'));

  it('lists every file the services read, with the services that read it', () => {
    expect(composeFileSources(withFiles('/etc/cert.pem', '/etc/nginx/nginx.conf'))).toEqual([
      { kind: 'secrets', name: 'cert', file: '/etc/cert.pem', readers: ['web', 'db'] },
      { kind: 'configs', name: 'nginxconf', file: '/etc/nginx/nginx.conf', readers: ['web'] },
    ]);
    expect(composeFileSources(model())).toEqual([]);
    // What has no file to carry is not a source.
    expect(composeFileSources({ services: { web: { secrets: ['ext'] } }, secrets: { ext: { external: true } } })).toEqual([]);
  });

  it('carries the bytes of each file by kind and name, binary as they are, with their owner and mode and where the deploy read them', async () => {
    const record = await make(full(), answered);
    expect(answered.read).toEqual(['/etc/cert.pem', '/etc/nginx/nginx.conf']);
    expect(Object.keys(record.files!).sort()).toEqual(['configs/nginxconf', 'secrets/cert']);
    expect(record.files!['secrets/cert']).toEqual({ path: '/etc/cert.pem', sha256: sha256(certBytes), content: certBytes.toString('base64'), mode: 0o644, uid: 1000, gid: 1010 });
    expect(record.files!['configs/nginxconf']).toEqual({ path: '/etc/nginx/nginx.conf', sha256: sha256(small), content: small.toString('base64'), mode: 0o600, uid: 0, gid: 0 });
    // The model stays as Compose resolved it: the record keeps what the stack was given.
    expect((record.model.secrets as Record<string, unknown>).cert).toEqual({ name: 'stack_cert', file: '/etc/cert.pem' });
    expect(parseComposeRelease(JSON.stringify(record))).toEqual(record);
    // The model's own reasons come before a file is read.
    const unresolved = withFiles('/etc/cert.pem', '/etc/nginx/nginx.conf');
    (unresolved.services.web as unknown as { environment: Record<string, unknown> }).environment.TOKEN = null;
    const unread = readerOf({});
    expect((await refusalOf(JSON.stringify(unresolved), unread)).blockers.map((b) => b.message)).toEqual(['Service web has a variable with no value: a recorded release keeps resolved values only']);
    expect(unread.read).toEqual([]);
  });

  it('refuses the record when a file is not a file, cannot be read or is too large, naming the secret and its readers and never a path or a byte', async () => {
    const gone = await refusalOf(full(), readerOf({ '/etc/cert.pem': null, '/etc/nginx/nginx.conf': null }));
    expect(gone.blockers.map((b) => [b.service, b.field])).toEqual([
      ['web', 'secrets'],
      ['web', 'configs'],
    ]);
    expect(gone.blockers.map((b) => b.message)).toEqual([
      'The secret cert, read by web, db, is not a file: it is missing, or a folder was made in its place',
      'The config nginxconf, read by web, is not a file: it is missing, or a folder was made in its place',
    ]);
    expect(gone.message).toBe(gone.blockers[0]!.message);

    const unreadable = await refusalOf(JSON.stringify(withFiles('/private/cert.pem', '/private/nginx.conf')), readerOf({ '/private/cert.pem': new Error('EACCES: /private/cert.pem, made up for the test'), '/private/nginx.conf': new Error('it timed out') }));
    expect(unreadable.blockers.map((b) => b.message)).toEqual(['The secret cert, read by web, db, could not be read', 'The config nginxconf, read by web, could not be read']);
    expect(JSON.stringify(unreadable.blockers)).not.toContain('/private');
    // A path nobody declared is not read twice for: it is one more "could not be read".
    expect((await refusalOf(full(), readerOf({}))).blockers.map((b) => b.message)).toEqual(['The secret cert, read by web, db, could not be read', 'The config nginxconf, read by web, could not be read']);

    const large = await refusalOf(JSON.stringify(withFiles('/big/cert.pem', '/etc/nginx/nginx.conf')), readerOf({ '/big/cert.pem': file(Buffer.alloc(MAX_COMPOSE_RELEASE_FILE_BYTES + 1)), '/etc/nginx/nginx.conf': file(small) }));
    expect(large.blockers.map((b) => b.message)).toEqual(['The secret cert, read by web, db, is larger than 64 KiB: a recorded release carries files of at most that size']);
    // One the reader itself refuses by its size, without reading it, is named by that size.
    const sized = await refusalOf(JSON.stringify(withFiles('/big/cert.pem', '/etc/nginx/nginx.conf')), readerOf({ '/big/cert.pem': new ComposeReleaseFileTooLarge(3 * 1024 * 1024), '/etc/nginx/nginx.conf': file(small) }));
    expect(sized.blockers.map((b) => b.message)).toEqual(['The secret cert, read by web, db, is 3.0 MiB: a recorded release carries files of at most 64 KiB']);
    // Exactly the limit is carried.
    const atLimit = await make(JSON.stringify(withFiles('/limit/cert.pem', '/etc/nginx/nginx.conf')), readerOf({ '/limit/cert.pem': file(Buffer.alloc(MAX_COMPOSE_RELEASE_FILE_BYTES)), '/etc/nginx/nginx.conf': file(small) }));
    expect(atLimit.files!['secrets/cert'].content).toHaveLength(4 * Math.ceil(MAX_COMPOSE_RELEASE_FILE_BYTES / 3));
    // An owner a container cannot be given is not carried.
    const ownerless = await refusalOf(full(), readerOf({ '/etc/cert.pem': file(certBytes, { uid: 5_000_000 }), '/etc/nginx/nginx.conf': file(small) }));
    expect(ownerless.blockers.map((b) => b.message)).toEqual(['The secret cert, read by web, db, could not be carried: its owner is beyond what a container can be given']);

    const many: Record<string, { file: string }> = {};
    for (let i = 0; i < 65; i++) many[`s${i}`] = { file: `/etc/s${i}` };
    const tooMany = await refusalOf(JSON.stringify({ services: { web: { image: 'x', secrets: Object.keys(many) } }, secrets: many }), readerOf(Object.fromEntries(Object.keys(many).map((name) => [`/etc/${name}`, file(small)]))));
    expect(tooMany.blockers[0]!.message).toBe('The model reads 65 files; a recorded release carries at most 64');
  });

  it('keeps as reasons of the model a secret or config that is external or read from an environment variable, and one a service reads without a definition', () => {
    const blockers = composeReleaseBlockers({
      services: { web: { image: 'x', secrets: ['env', 'ext', 'none', 'odd', 'cert'], configs: 'nginx' } },
      secrets: { env: { name: 's_env', environment: 'KEY' }, ext: { name: 'ext', external: true }, none: {}, odd: 'x', cert: { file: '/etc/cert' } },
    });
    expect(blockers.map((b) => [b.service, b.message])).toEqual([
      [null, 'The secret env is read from an environment variable at the deploy: a recorded release carries files only'],
      [null, 'The secret ext is external: it has no file on this host to carry'],
      [null, 'The secret none has no file to carry'],
      [null, 'The secret odd has no file to carry'],
      ['web', 'Service web reads the secret odd, which the model does not define'],
      ['web', 'Service web declares configs as something other than a list'],
    ]);
    expect(composeReleaseBlockers({ services: { web: { image: 'x' } }, secrets: ['x'] })).toEqual([{ service: null, field: 'secrets', message: 'The model declares top-level secrets as something other than a mapping' }]);
    expect(composeReleaseBlockers({ services: { web: { image: 'x', secrets: [{ target: '/run/secrets/x' }] } }, secrets: { cert: { file: '/etc/cert' } } })).toEqual([
      { service: 'web', field: 'secrets', message: 'Service web reads the secret (unnamed), which the model does not define' },
    ]);
  });

  it('keeps from the record a service a restore could not give its file to, and says it before the deploy', () => {
    const definitions = { secrets: { cert: { name: 'stack_cert', file: '/etc/cert.pem' } }, configs: { nginxconf: { name: 'stack_nginxconf', file: '/etc/nginx/nginx.conf' } } };
    const read = 'Service web reads a secret or a config from a file with a read-only root filesystem: a restore could not write the file into its container';
    const over = 'Service web mounts over the place it reads the secret cert: a restore could not put the file there';
    const place = 'Service web reads the secret cert at a place a restore could not write to';
    const reasons = (patch: Record<string, unknown>) => composeReleaseBlockers({ services: { web: { image: 'x', secrets: ['cert'], ...patch } }, ...definitions }).map((b) => b.message);
    expect(reasons({ read_only: true })).toEqual([read]);
    expect(reasons({ read_only: false })).toEqual([]);
    // A service that reads no file may be read-only.
    expect(composeReleaseBlockers({ services: { web: { image: 'x', read_only: true } }, ...definitions }).map((b) => b.message)).toEqual([]);
    expect(reasons({ volumes: [{ type: 'volume', source: 'data', target: '/run/secrets' }] })).toEqual([over]);
    expect(reasons({ volumes: [{ type: 'volume', source: 'data', target: '/run/secrets/' }] })).toEqual([over]);
    expect(reasons({ tmpfs: ['/run/secrets'] })).toEqual([over]);
    // As `docker compose config` writes a tmpfs that has options of its own: an object with its target.
    expect(reasons({ tmpfs: [{ target: '/run/secrets', size: '64m' }] })).toEqual([over]);
    expect(reasons({ tmpfs: [{ target: '/run', size: '64m' }, { size: 1000 }] })).toEqual([over]);
    expect(reasons({ tmpfs: [{ size: 1000 }] })).toEqual([]);
    expect(reasons({ volumes: [{ type: 'volume', source: 'data', target: '/etc/certs' }] })).toEqual([]);
    expect(reasons({ secrets: [{ source: 'cert', target: '/run/../etc/cert' }] })).toEqual([place]);

    // The same from the file as written, where the target is the usual place.
    const written = (patch: Record<string, unknown>) => composeReleaseOutlook({ services: { web: { image: 'x', secrets: ['cert'], ...patch } }, secrets: { cert: { file: '/etc/cert.pem' } } }).blockers.map((b) => b.message);
    expect(written({ read_only: true })).toEqual([read]);
    expect(written({ volumes: ['data:/run/secrets'] })).toEqual([over]);
    expect(written({ volumes: ['data:/data'] })).toEqual([]);
    // The same for a tmpfs, in either syntax.
    expect(written({ tmpfs: ['/run'] })).toEqual([over]);
    expect(written({ tmpfs: [{ target: '/run/secrets' }] })).toEqual([over]);
    expect(written({ tmpfs: ['/data'] })).toEqual([]);
    // F2085: a tmpfs may be written as one string.
    expect(written({ tmpfs: '/run' })).toEqual([over]);
    expect(written({ tmpfs: '/data' })).toEqual([]);
    // F2087: a place whose name no archive entry holds is refused here, not while the stack is down.
    const long = (name: number, depth = 0) => ({ secrets: [{ source: 'cert', target: `/etc/${'d/'.repeat(depth)}${'n'.repeat(name)}` }] });
    for (const say of [reasons, written]) {
      expect([say(long(96)), say(long(100)), say(long(101)), say(long(90, 60)), say(long(90, 90))]).toEqual([[], [], [place], [], [place]]);
    }
  });

  it('F2086: every name Compose takes for a secret or a config is one the record reads back', async () => {
    for (const name of ['_key', '-k', '.k', 'k'.repeat(65), 'K9_a.b-c']) {
      const json = JSON.stringify({ services: { web: { image: 'x', secrets: [{ source: name, target: '/run/secrets/k' }] } }, secrets: { [name]: { file: '/etc/k' } } });
      const record = await createComposeRelease(identity, json, { web: image }, async () => file(small));
      expect(Object.keys(parseComposeRelease(JSON.stringify(record)).files!)).toEqual([`secrets/${name}`]);
    }
  });

  it('reads back only a record whose carried files are the ones its model reads, with the bytes their digest says', async () => {
    const record = await make(full(), answered);
    type Shape = { files: Record<string, Record<string, unknown>>; model: { secrets: Record<string, unknown>; services: Record<string, { secrets: unknown }> } };
    const changed = (change: (copy: Shape) => void) => {
      const copy = JSON.parse(JSON.stringify(record)) as Shape;
      change(copy);
      expect(() => parseComposeRelease(JSON.stringify(copy))).toThrow('Invalid Compose release record');
    };
    changed((copy) => {
      copy.files['secrets/cert'].content = Buffer.from('rotated').toString('base64');
    });
    changed((copy) => {
      delete copy.files['secrets/cert'];
    });
    changed((copy) => {
      copy.files['secrets/other'] = copy.files['secrets/cert'];
    });
    changed((copy) => {
      copy.files['configs/nginxconf'].sha256 = 'f'.repeat(64);
    });
    changed((copy) => {
      copy.files['secrets/cert'].content = `not base64 ${'!'}`;
    });
    changed((copy) => {
      copy.files['secrets/cert'].mode = 0o10000;
    });
    changed((copy) => {
      copy.files['secrets/cert'].uid = -1;
    });
    changed((copy) => {
      copy.files['secrets/cert'].gid = 5_000_000;
    });
    changed((copy) => {
      (copy as Record<string, unknown>).files = [];
    });
    // A place in a container that a restore could not write to is not read back as a record, and the reason is said.
    const nowhere = JSON.parse(JSON.stringify(record));
    nowhere.model.services.web.secrets = [{ source: 'cert', target: '/' }];
    expect(() => parseComposeRelease(JSON.stringify(nowhere))).toThrow('Service web reads the secret cert at a place a restore could not write to');
    // A model that names no file for a service's secret is refused as a model, not as a record.
    const noFile = JSON.parse(JSON.stringify(record));
    noFile.model.secrets.cert = { environment: 'KEY' };
    try {
      parseComposeRelease(JSON.stringify(noFile));
      expect.unreachable('the record is read');
    } catch (err) {
      expect(err).toBeInstanceOf(ComposeReleaseRefused);
      expect((err as ComposeReleaseRefused).blockers.map((b) => b.message)).toEqual(['The secret cert is read from an environment variable at the deploy: a recorded release carries files only']);
    }
  });

  it('runs a restore on a model that reads nothing from the host, and gives each carried file its place, owner and mode in an archive', async () => {
    const record = await make(full(), answered);
    // The model a restore runs: no service reads a file, and nothing defines one.
    const restored = JSON.parse(renderComposeRelease(record));
    expect(restored).not.toHaveProperty('secrets');
    expect(restored).not.toHaveProperty('configs');
    expect(restored.services.web).not.toHaveProperty('secrets');
    expect(restored.services.web).not.toHaveProperty('configs');
    expect(restored.services.web).toMatchObject({ image, environment: { TOKEN: 'x' } });
    expect(restored.services.db).not.toHaveProperty('secrets');
    // The record itself is as it was.
    expect((record.model.services as Record<string, { secrets: unknown }>).web.secrets).toEqual([{ source: 'cert', target: '/etc/certs/tls.pem' }]);

    const plan = carriedFilesOf(record);
    expect(plan.map(({ service, files }) => [service, files.map((at) => [at.key, at.target, at.file.content === certBytes.toString('base64') ? 'cert' : 'conf'])])).toEqual([
      ['web', [['secrets/cert', '/etc/certs/tls.pem', 'cert'], ['configs/nginxconf', '/etc/nginx/nginx.conf', 'conf']]],
      ['db', [['secrets/cert', '/run/secrets/cert', 'cert']]],
    ]);
    expect(untar(tarOfCarriedFiles(plan[0]!.files))).toEqual([
      { name: 'etc/certs/tls.pem', mode: 0o644, uid: 1000, gid: 1010, type: '0', bytes: certBytes },
      { name: 'etc/nginx/nginx.conf', mode: 0o600, uid: 0, gid: 0, type: '0', bytes: small },
    ]);
    // A target longer than a name field holds is split into a prefix.
    const deep = JSON.parse(JSON.stringify(record));
    const long = `/etc/${'a-folder/'.repeat(14)}tls.pem`;
    deep.model.services.web.secrets = [{ source: 'cert', target: long }];
    expect(Buffer.byteLength(deep.model.services.web.secrets[0].target)).toBeGreaterThan(100);
    expect(untar(tarOfCarriedFiles(carriedFilesOf(parseComposeRelease(JSON.stringify(deep)))[0]!.files))[0]).toMatchObject({ name: long.slice(1), bytes: certBytes });

    // Bytes that are not what the record says are given to no container.
    const tampered = JSON.parse(JSON.stringify(record));
    tampered.files['secrets/cert'].content = Buffer.from('rotated').toString('base64');
    expect(() => tarOfCarriedFiles(carriedFilesOf(tampered)[0]!.files)).toThrow('does not match its record');

    // A record without files: the model is rendered as it is, and there is nothing to put into a container.
    const plain = await make(JSON.stringify(model()));
    expect(JSON.parse(renderComposeRelease(plain))).toEqual(plain.model);
    expect(carriedFilesOf(plain)).toEqual([]);
    expect(tarOfCarriedFiles([] as CarriedFileAt[])).toEqual(Buffer.alloc(1024));
  });

  it('names a file as four services read it and as none does, and keeps carried files within the record\'s own size', async () => {
    // Four readers: three are named and the rest counted. One that no service reads is named so; `docker compose
    // config` drops such a definition from the resolved model (measured on Compose 5.8.1), so a deploy meets none.
    const four = { services: Object.fromEntries(['web', 'b', 'c', 'd'].map((name) => [name, { image: 'example:latest', secrets: ['cert'] }])), secrets: { cert: { file: '/gone/cert.pem' } } };
    const watch = readerOf({ '/gone/cert.pem': null });
    // Each service has an image of its own here: the shared table knows two.
    const refused = (json: string, read: ComposeFileReader) => createComposeRelease(identity, json, { web: image, b: image, c: image, d: image }, read).catch((err: unknown) => err as ComposeReleaseRefused);
    expect((await refused(JSON.stringify(four), watch)).blockers).toEqual([{ service: 'web', field: 'secrets', message: 'The secret cert, read by web, b, c and 1 more, is not a file: it is missing, or a folder was made in its place' }]);
    expect(watch.read).toEqual(['/gone/cert.pem']);
    const nobody = { services: { web: { image: 'example:latest' } }, secrets: { cert: { file: '/gone/cert.pem' } } };
    expect((await refusalOf(JSON.stringify(nobody), readerOf({ '/gone/cert.pem': null }))).blockers).toEqual([{ service: null, field: 'secrets', message: 'The secret cert, read by no service, is not a file: it is missing, or a folder was made in its place' }]);

    // Each carried file is within its own limit; eleven are within the record's, sixteen are past it.
    const definitions: Record<string, { file: string }> = {};
    for (let i = 0; i < 16; i++) definitions[`s${i}`] = { file: `/etc/s${i}` };
    const carried = readerOf(Object.fromEntries(Object.values(definitions).map((at) => [at.file, file(Buffer.alloc(MAX_COMPOSE_RELEASE_FILE_BYTES))])));
    const stack = (count: number) =>
      JSON.stringify({ services: { web: { image: 'example:latest', secrets: Object.keys(definitions).slice(0, count) } }, secrets: Object.fromEntries(Object.entries(definitions).slice(0, count)) });
    const eleven = await make(stack(11), carried);
    expect(Object.keys(eleven.files!)).toHaveLength(11);
    expect(Buffer.byteLength(JSON.stringify(eleven))).toBeLessThan(MAX_COMPOSE_RELEASE_BYTES);
    await expect(make(stack(16), carried)).rejects.toThrow('Compose release exceeds 1 MiB');

    // Read back: the record's size first, then its routing service, then each carried file's own shape.
    expect(() => parseComposeRelease('x'.repeat(MAX_COMPOSE_RELEASE_BYTES + 1))).toThrow('Compose release exceeds 1 MiB');
    const record = await make(full(), answered);
    expect(() => parseComposeRelease(JSON.stringify({ ...record, composeService: 'missing' }))).toThrow('Compose release routing service is absent');
    type Shape = { files: Record<string, Record<string, unknown>> };
    for (const spoil of [
      (copy: Shape) => {
        copy.files['secrets/cert']!.path = '';
      },
      (copy: Shape) => {
        copy.files['secrets/cert']!.path = `/${'a'.repeat(4096)}`;
      },
      (copy: Shape) => {
        copy.files['secrets/cert']!.sha256 = 'not a digest';
      },
    ]) {
      const copy = JSON.parse(JSON.stringify(record)) as Shape;
      spoil(copy);
      expect(() => parseComposeRelease(JSON.stringify(copy))).toThrow('Invalid Compose release record');
    }
    // What is not a mapping is not a model.
    await expect(make('[]')).rejects.toThrow('Invalid Compose model');
    await expect(make('null')).rejects.toThrow('Invalid Compose model');
  });
});

describe('the registry digests a recorded release carries (N14)', () => {
  const other = `sha256:${'b'.repeat(64)}`;
  const third = `sha256:${'c'.repeat(64)}`;
  const fourth = `sha256:${'d'.repeat(64)}`;
  const fifth = `sha256:${'e'.repeat(64)}`;
  /** A repository digest as a daemon writes it in `RepoDigests`. */
  const digest = (repo: string, mark: string): string => `${repo}@sha256:${mark.repeat(64)}`;

  it('carries the digests of the images that came from a registry, each asked for once, and asks for none of an image a service built or kept without a pull', async () => {
    // The daemon cannot tell an image built here from one pulled (on the containerd image store the first has a
    // digest of its own); the model can.
    const input = { services: {
      web: { image: 'example:latest', environment: { TOKEN: 'x' } },
      api: { image: 'example:latest', pull_policy: 'always' },
      built: { image: 'example:built', build: { context: '/repo' } },
      kept: { image: 'example:kept', pull_policy: 'never' },
      fromBuild: { image: 'example:from-build', pull_policy: 'build' },
      // An image one service builds is what every service naming it runs.
      runner: { image: 'example:built' },
      fromRegistry: { image: 'example:base' },
    } };
    const table: Record<string, string[]> = { [image]: [digest('example', '1')], [other]: [digest('example', '2')], [third]: [digest('example', '3')], [fifth]: [digest('example', '5')] };
    const asked: string[][] = [];
    const record = await createComposeRelease(identity, JSON.stringify(input), { web: image, api: image, built: other, kept: third, fromBuild: fourth, runner: other, fromRegistry: fifth }, noFiles, async (ids) => {
      asked.push(ids);
      return table;
    });
    expect(asked).toEqual([[image, fifth].sort()]);
    expect(record.images).toEqual({ [image]: [digest('example', '1')], [fifth]: [digest('example', '5')] });
    expect(parseComposeRelease(JSON.stringify(record))).toEqual(record);

    // No image came from a registry: the daemon is not asked, and the record keeps the shape it had before.
    let times = 0;
    const own = await createComposeRelease(identity, JSON.stringify(model()), images, noFiles, async () => {
      times++;
      return {};
    });
    expect(times).toBe(0);
    expect(own).not.toHaveProperty('images');
  });

  it('keeps what the daemon writes of a repository digest, and eight to an image at most', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => digest('example', String(i % 10)));
    const said = composeImageDigests(
      [
        `${image} ${JSON.stringify([...ten, `nginx:1@sha256:${'f'.repeat(64)}`, `Example@sha256:${'e'.repeat(64)}`, `user:pass@example@sha256:${'d'.repeat(64)}`, `example@sha512:${'c'.repeat(128)}`, 7])}`,
        `${other} not json`,
        `${third} []`,
        '   ',
        'sha256:short x',
      ].join('\n'),
    );
    expect(said).toEqual({ [image]: ten });
    const record = await createComposeRelease(identity, JSON.stringify({ services: { web: { image: 'example:latest' } } }), { web: image }, noFiles, async () => said);
    expect(record.images).toEqual({ [image]: ten.slice(0, MAX_COMPOSE_RELEASE_IMAGE_DIGESTS) });
    expect(MAX_COMPOSE_RELEASE_IMAGE_DIGESTS).toBe(8);
  });

  it('reads back only digests beside an image the model names, each one a repository answers to', async () => {
    const record = await createComposeRelease(identity, JSON.stringify({ services: { web: { image: 'example:latest' } } }), { web: image }, noFiles, async () => ({ [image]: [digest('example', '1')] }));
    const read = (images: unknown): unknown => {
      try {
        return parseComposeRelease(JSON.stringify({ ...record, images }));
      } catch (err) {
        return err;
      }
    };
    expect(read({ [image]: [digest('docker.io/library/example', '1'), digest('registry.example.com:5000/team/app', '2'), digest('localhost:5000/x', '3'), digest('lan-host:5000/x', '4')] })).toMatchObject({ images: { [image]: expect.any(Array) } });
    // Nothing; something other than a mapping; an image the model does not name; no digest, or too many.
    for (const images of [{}, 'x', [digest('example', '1')], { [other]: [digest('example', '1')] }, { [image]: [] }, { [image]: Array.from({ length: 9 }, (_, i) => digest('example', String(i))) }]) {
      expect(read(images), JSON.stringify(images)).toBeInstanceOf(Error);
    }
    // Not what a repository answers to: a tag, an uppercase name, a login, another algorithm, something else than a string.
    for (const bad of [`example:1@sha256:${'a'.repeat(64)}`, `Example@sha256:${'a'.repeat(64)}`, `user:pass@example@sha256:${'a'.repeat(64)}`, `example@sha512:${'a'.repeat(128)}`, `example@sha256:${'a'.repeat(63)}`, 7]) {
      expect(read({ [image]: [bad] }), String(bad)).toBeInstanceOf(Error);
    }
    // A record made before digests were carried reads as it did.
    expect(read(undefined)).not.toHaveProperty('images');
  });

  it('names, for a daemon that pulled its images elsewhere, the image the pull gave there, in the services and beside the digests; and is the same record when nothing moved', async () => {
    const input = { services: { web: { image: 'example:latest' }, api: { image: 'example:latest' }, db: { image: 'example:db' }, own: { image: 'example:own', build: { context: '/repo' } } } };
    const record = await createComposeRelease(identity, JSON.stringify(input), { web: image, api: image, db: other, own: third }, noFiles, async () => ({ [image]: [digest('example', '1')], [other]: [digest('example', '2'), digest('mirror.example', '3')] }));
    const imagesOf = (of: ComposeRelease) => Object.values(of.model.services as Record<string, { image: string }>).map((service) => service.image);
    expect(composeReleaseWithImages(record, new Map([[image, image]]))).toBe(record);
    const settled = composeReleaseWithImages(record, new Map([[image, fourth], [other, fifth]]));
    expect(imagesOf(settled)).toEqual([fourth, fourth, fifth, third]);
    expect(settled.images).toEqual({ [fourth]: [digest('example', '1')], [fifth]: [digest('example', '2'), digest('mirror.example', '3')] });
    expect(settled).toMatchObject({ serviceId: identity.serviceId, runtimeId: identity.runtimeId, composeService: identity.composeService });
    expect(parseComposeRelease(JSON.stringify(settled))).toEqual(settled);
    // The record it came from is not touched.
    expect(imagesOf(record)).toEqual([image, image, other, third]);
    expect(record.images).toEqual({ [image]: [digest('example', '1')], [other]: [digest('example', '2'), digest('mirror.example', '3')] });
  });
});

describe('what keeps a Compose model from being a restorable release (N14)', () => {
  it('is nothing for a self-contained model; the capture refuses with the first reason as its error', async () => {
    expect(composeReleaseBlockers(model())).toEqual([]);
    const input = model();
    Object.assign(input.services.web, { secrets: ['cert'], environment: { A: null } });
    Object.assign(input, { secrets: { cert: { file: '/etc/cert' } } });
    let refusal: unknown;
    try {
      await createComposeRelease(identity, JSON.stringify(input), { web: image }, async () => null);
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(ComposeReleaseRefused);
    expect((refusal as ComposeReleaseRefused).message).toBe('Service web has a variable with no value: a recorded release keeps resolved values only');
  });

  it('lists every reason in the order the capture refuses them, naming services and fields and never a value', () => {
    const blockers = composeReleaseBlockers({
      services: {
        web: { image: 'x', volumes: [{ type: 'bind', source: '/etc/passwd', target: '/h' }], environment: { TOKEN: null }, secrets: ['cert'] },
        db: { image: 'y', develop: { watch: [{ path: './src' }] }, profiles: ['tools'] },
        bare: 'not-a-mapping',
      },
      secrets: { cert: { file: '/etc/cert' } },
      include: { extra: {} },
    });
    expect(blockers.map((b) => [b.service, b.field])).toEqual([
      [null, 'include'],
      ['web', 'volumes'],
      ['web', 'environment'],
      ['db', 'develop'],
      ['db', 'profiles'],
      ['bare', 'service'],
    ]);
    for (const b of blockers) {
      expect(b.message).not.toContain('/etc/passwd');
      expect(b.message).not.toContain('TOKEN');
    }
    // Declared but empty is nothing: compose drops it.
    expect(composeReleaseBlockers({ services: { web: { image: 'x', secrets: [], profiles: [], configs: {}, volumes: [], environment: {} } } })).toEqual([]);
  });

  it('names the limits of the model itself: no service, more than 64, nesting', () => {
    expect(composeReleaseBlockers({})).toEqual([{ service: null, field: 'services', message: 'The model declares no services' }]);
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`s${i}`, { image: 'x' }]));
    expect(composeReleaseBlockers({ services: many })).toEqual([{ service: null, field: 'services', message: 'The model declares 65 services; a recorded release keeps at most 64' }]);
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 70; i++) {
      deep.next = {};
      deep = deep.next as Record<string, unknown>;
    }
    expect(composeReleaseBlockers({ services: { web: { image: 'x' } }, deep: root })).toEqual([{ service: null, field: 'model', message: 'The model nests deeper than 64 levels' }]);
  });
});

describe('the outlook of a Compose file before its deploy (N14)', () => {
  const file = (services: Record<string, unknown>, top: Record<string, unknown> = {}) => composeReleaseOutlook({ services, ...top });
  const clean = { recordable: true, blockers: [], dependsOn: [], carries: 0 };
  const web = { image: 'nginx:alpine', volumes: ['data:/data'], environment: { KEY: 'value' } };
  const notNamed = { service: 'web', field: 'volumes', message: 'Service web mounts a bind or anonymous volume: a recorded release keeps named volumes only' };

  it('is recordable for named volumes and resolved variables, and says nothing else', () => {
    expect(file({ web })).toEqual(clean);
  });

  it.each([
    ['./data:/data'],
    ['/srv/data:/data:ro'],
    ['~/certs:/certs'],
    ['..\\data:/data'],
    ['C:\\data:/data'],
    ['\\srv\\x:/x'],
    ['data\\x:/x'],
    ['a/b:/x'],
    ['/cache'],
    ['/cache:ro'],
    [123],
    [{ type: 'bind', source: '/etc', target: '/etc-host' }],
    [{ type: 'volume', target: '/anonymous' }],
    [{ type: 'volume', source: '', target: '/empty' }],
    [{ type: 'tmpfs' }],
    [{ source: './x', target: '/x' }],
    [{ target: '/x' }],
  ])('reads a bind, an anonymous or another mount from the file as written: %j', volume => {
    expect(file({ web: { ...web, volumes: [volume] } })).toEqual({ recordable: false, blockers: [notNamed], dependsOn: [], carries: 0 });
  });

  it.each([['data:/data:ro'], ['name-1.v_2:/data'], [{ type: 'volume', source: 'data', target: '/data' }], [`\${VOL:-fallback}:/v`]])(
    'knows a named volume in either syntax: %j',
    volume => {
      expect(file({ web: { ...web, volumes: [volume] } }).recordable).toBe(true);
    },
  );

  it('counts the files the record would carry: a secret or config read from a file on the host, each said once', () => {
    const result = file(
      {
        web: { ...web, secrets: ['cert', 'cert:again', { source: 'key', target: '/keys/key' }], configs: [{ source: 'nginx', target: '/etc/nginx/nginx.conf' }] },
        worker: { image: 'busybox', secrets: ['cert'] },
      },
      { secrets: { cert: { file: '/etc/stack/cert.pem' }, key: { file: 'C:\\certs\\key.pem' } }, configs: { nginx: { file: '/etc/stack/nginx.conf' } } },
    );
    expect(result).toEqual({ ...clean, carries: 3 });
  });

  it('says of a secret or config read from an environment variable, or external, or without a file, that the record does not carry it', () => {
    const result = file(
      { web: { ...web, secrets: ['env', 'ext', 'none'], configs: ['odd'] } },
      { secrets: { env: { environment: 'KEY' }, ext: { external: true }, none: { driver: 'x' } }, configs: { odd: 5 } },
    );
    expect(result.blockers.map((b) => b.message)).toEqual([
      'Service web reads the secret env from an environment variable: a recorded release does not carry it',
      'Service web reads the secret ext, which is external: it has no file on this host to carry',
      'Service web reads the secret none, which has no file to carry',
    ]);
    expect(result).toMatchObject({ recordable: false, carries: 0 });
    // One that is not defined is for `docker compose config` to refuse: nothing is said of the record.
    expect(file({ web: { ...web, secrets: ['gone'] } })).toEqual(clean);
  });

  it('refuses, before the deploy, a secret or config read from a file next to the Compose file, and says it for the preview too', () => {
    const stacked = (cert: unknown) => file({ web: { ...web, secrets: ['cert'], configs: ['nginx'] } }, { secrets: { cert: { file: cert } }, configs: { nginx: { file: './nginx.conf' } } });
    const result = stacked('cert.pem');
    expect(result.blockers).toEqual([
      { service: 'web', field: 'secrets', message: 'Service web reads the secret cert from a file next to the Compose file: a stack in the panel has no other file, so its path must be absolute' },
      { service: 'web', field: 'configs', message: 'Service web reads the config nginx from a file next to the Compose file: a stack in the panel has no other file, so its path must be absolute' },
    ]);
    expect(result).toMatchObject({ recordable: false, carries: 0 });
    expect(composeBesideFileReasons({ services: { web: { ...web, secrets: ['cert'] } }, secrets: { cert: { file: './cert.pem' } } })).toEqual([result.blockers[0]!.message]);
    // Said once for two services that read it: the preview needs one line, the outlook one per service.
    const twoReaders = { services: { web: { ...web, secrets: ['cert'] }, worker: { image: 'x', secrets: ['cert'] } }, secrets: { cert: { file: 'cert.pem' } } };
    expect(composeBesideFileReasons(twoReaders)).toHaveLength(1);
    expect(composeReleaseOutlook(twoReaders).blockers).toHaveLength(2);
    // On the host, or behind a variable: nothing to refuse here.
    expect(composeBesideFileReasons({ services: { web: { ...web, secrets: ['cert'] } }, secrets: { cert: { file: '/etc/stack/cert.pem' } } })).toEqual([]);
    expect(stacked('/etc/stack/cert.pem').blockers.map((b) => b.field)).toEqual(['configs']);
    // A drive's path is absolute on every platform, a Linux runner as well as a Windows panel: from the drive's
    // root it is carried, and a drive without its root is a file beside the Compose file.
    expect(stacked('C:\\certs\\cert.pem').blockers.map((b) => b.field)).toEqual(['configs']);
    expect(stacked('C:/certs/cert.pem').blockers.map((b) => b.field)).toEqual(['configs']);
    expect(file({ web: { ...web, secrets: ['cert'] } }, { secrets: { cert: { file: 'C:certs\\cert.pem' } } }).blockers).toHaveLength(1);
    // A path written with a variable is not known before the deploy: neither carried nor refused.
    const variable = stacked(`\${CERT_FILE}`).blockers;
    expect(variable.map((b) => b.field)).toEqual(['configs']);
    expect(composeBesideFileReasons({ services: { web: { ...web, secrets: ['cert'] } }, secrets: { cert: { file: `\${CERT_FILE}` } } })).toEqual([]);
  });

  it('reads a watch rule, and leaves out what compose resolves away: env files, an include, a profiled service', () => {
    const result = file({ web: { ...web, develop: { watch: [{ path: './src' }] } } });
    expect(result.blockers.map((b) => [b.service, b.field])).toEqual([['web', 'develop']]);
    expect(result.recordable).toBe(false);
    expect(file({ web: { ...web, env_file: ['.env'], label_file: ['labels'], include: ['other.yaml'] }, tools: { image: 'busybox', profiles: ['debug'], volumes: ['/cache'] } })).toEqual(clean);
  });

  it('says of a file whose services are all behind a profile that it deploys none', () => {
    expect(file({ web: { ...web, profiles: ['debug'] } })).toEqual({
      recordable: false,
      blockers: [{ service: null, field: 'services', message: 'The file deploys no service: every one is behind a profile' }],
      dependsOn: [],
      carries: 0,
    });
  });

  it('names a variable set with no value, and those the file passes through without one', () => {
    const result = file({
      web: { image: 'x', environment: { A: null, B: 'value', C: `\${UNSET}` } },
      worker: { image: 'y', environment: ['PASS', 'SET=1', 'EMPTY=', 5] },
      odd: { image: 'z', environment: 'A=1' },
    });
    expect(result.blockers).toEqual([{ service: 'web', field: 'environment', message: 'Service web sets the variable A with no value: a recorded release keeps resolved values only' }]);
    expect(result.dependsOn).toEqual(['PASS']);
    expect(result.recordable).toBe(false);
    // One passed through is not a refusal: it keeps the record only when it has a value at the deploy.
    expect(file({ worker: { image: 'y', environment: ['PASS'] } })).toEqual({ recordable: true, blockers: [], dependsOn: ['PASS'], carries: 0 });
  });

  it('follows extends within the file the way compose merges it: mounts by target, variables by name, secrets and configs together', () => {
    const base = { image: 'x', volumes: ['./data:/shared', 'keep:/keep'], secrets: ['cert'], environment: { A: '1', B: null } };
    const top = { secrets: { cert: { file: 'cert.pem' } } };
    const result = file({ base, web: { extends: { service: 'base' }, image: 'y', volumes: ['named:/shared'], environment: { B: '2' } } }, top);
    // The base is a service of its own: its own bind mount and valueless variable keep the record too.
    expect(result.blockers.map((b) => [b.service, b.field])).toEqual([
      ['base', 'secrets'],
      ['base', 'volumes'],
      ['base', 'environment'],
      ['web', 'secrets'],
    ]);
    // A string form, a base that is not there, a base in another file: each ends the chain where it must.
    // With nothing overridden, the service takes all of the base's.
    expect(file({ base, web: { extends: 'base', image: 'y' } }, top).blockers.map((b) => b.service)).toEqual(['base', 'base', 'base', 'web', 'web', 'web']);
    expect(file({ web: { extends: { file: 'other.yaml', service: 'base' }, image: 'y' } }).recordable).toBe(true);
    expect(file({ a: { extends: 'b', image: 'x' }, b: { extends: 'a', image: 'y' } }).recordable).toBe(true);
    // A service that extends one behind a profile is behind it too: none is deployed.
    expect(file({ base: { image: 'x', profiles: ['tools'] }, web: { extends: 'base', image: 'y' } }).recordable).toBe(false);
  });

  it('keeps the limit of 64 services and the depth of an extends chain', () => {
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`s${i}`, { image: 'x' }]));
    expect(file(many)).toEqual({ recordable: false, blockers: [{ service: null, field: 'services', message: 'The file declares 65 services; a recorded release keeps at most 64' }], dependsOn: [], carries: 0 });
    const chain: Record<string, unknown> = { s0: { image: 'x' } };
    for (let i = 1; i < 40; i++) chain[`s${i}`] = { extends: `s${i - 1}`, image: 'x' };
    expect(file(chain).recordable).toBe(true);
  });

  it('says nothing for a file without a mapping of services', () => {
    expect(composeReleaseOutlook({})).toEqual({ recordable: false, blockers: [], dependsOn: [], carries: 0 });
    expect(composeReleaseOutlook({ services: 'nope' })).toEqual({ recordable: false, blockers: [], dependsOn: [], carries: 0 });
  });
});
