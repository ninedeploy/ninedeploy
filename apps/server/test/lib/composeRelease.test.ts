import { describe, expect, it } from 'vitest';
import {
  ComposeReleaseRefused,
  composeReleaseBlockers,
  composeReleaseOutlook,
  createComposeRelease,
  MAX_COMPOSE_RELEASE_BYTES,
  parseComposeRelease,
  renderComposeRelease,
} from '../../src/lib/composeRelease.js';

const image = `sha256:${'a'.repeat(64)}`;
const identity = { serviceId: 1, slug: 'stack', composeService: 'web', runtimeId: 'ndcmp-stack-web-1', port: 8080, healthPath: '/ready' };
const model = () => ({ services: { web: { image: 'example:latest', build: { context: '/repo' }, environment: { PASSWORD: 'private-$HOME-$$-${TOKEN}' }, volumes: [{ type: 'volume', source: 'data', target: '/data' }] } }, volumes: { data: { name: 'ndcmp-stack_data' } } });

describe('Compose release artifacts', () => {
  it('pins actual images, removes rebuild inputs, and retains resolved environment inside the record', () => {
    const record = createComposeRelease(identity, JSON.stringify(model()), { web: image });
    expect(record.model.services).toMatchObject({ web: { image, pull_policy: 'never', environment: { PASSWORD: 'private-$HOME-$$-${TOKEN}' } } });
    expect((record.model.services as Record<string, object>).web).not.toHaveProperty('build');
    expect(parseComposeRelease(JSON.stringify(record))).toEqual(record);
    expect(record.port).toBe(8080);
  });

  it('preserves the dollar escaping already emitted by docker compose config for replay', () => {
    const canonical = model();
    canonical.services.web.environment.PASSWORD = 'private-$$HOME-$$$$-$${TOKEN}';
    const record = createComposeRelease(identity, JSON.stringify(canonical), { web: image });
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
  ])('refuses a model whose runtime is not self-contained: %j', patch => {
    const input = model();
    Object.assign(input.services.web, patch);
    let refusal: unknown;
    try {
      createComposeRelease(identity, JSON.stringify(input), { web: image });
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(ComposeReleaseRefused);
    expect((refusal as ComposeReleaseRefused).blockers.map((b) => b.service)).toEqual(['web']);
  });

  it('refuses missing images, malformed IDs, missing routing service, oversized records and future versions', () => {
    expect(() => createComposeRelease(identity, JSON.stringify(model()), {})).toThrow(/missing a container image/);
    expect(() => createComposeRelease(identity, JSON.stringify(model()), { web: 'example:latest' })).toThrow(/missing a container image/);
    expect(() => createComposeRelease({ ...identity, composeService: 'missing' }, JSON.stringify(model()), { web: image })).toThrow(/routing service/);
    expect(() => createComposeRelease(identity, ' '.repeat(MAX_COMPOSE_RELEASE_BYTES + 1), { web: image })).toThrow(/1 MiB/);
    const record = createComposeRelease(identity, JSON.stringify(model()), { web: image });
    expect(() => parseComposeRelease(JSON.stringify({ ...record, version: 2 }))).toThrow(/Invalid/);
    (record.model.services as Record<string, { image: string }>).web!.image = 'latest';
    expect(() => parseComposeRelease(JSON.stringify(record))).toThrow(/not pinned/);
  });

  it('refuses with every reason when the stored model itself is not self-contained', () => {
    const record = createComposeRelease(identity, JSON.stringify(model()), { web: image });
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

describe('what keeps a Compose model from being a restorable release (N14)', () => {
  it('is nothing for a self-contained model; the capture refuses with the first reason as its error', () => {
    expect(composeReleaseBlockers(model())).toEqual([]);
    const input = model();
    Object.assign(input.services.web, { secrets: ['cert'], environment: { A: null } });
    Object.assign(input, { secrets: { cert: { file: '/etc/cert' } } });
    expect(() => createComposeRelease(identity, JSON.stringify(input), { web: image })).toThrow('The model declares top-level secrets: a recorded release is one self-contained model');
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
      [null, 'secrets'],
      [null, 'include'],
      ['web', 'secrets'],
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
  const outlook = (services: Record<string, unknown>) => composeReleaseOutlook({ services });
  const web = { image: 'nginx:alpine', volumes: ['data:/data'], environment: { KEY: 'value' } };
  const notNamed = { service: 'web', field: 'volumes', message: 'Service web mounts a bind or anonymous volume: a recorded release keeps named volumes only' };

  it('is recordable for named volumes and resolved variables, and says nothing else', () => {
    expect(outlook({ web })).toEqual({ recordable: true, blockers: [], dependsOn: [] });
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
    expect(outlook({ web: { ...web, volumes: [volume] } })).toEqual({ recordable: false, blockers: [notNamed], dependsOn: [] });
  });

  it.each([['data:/data:ro'], ['name-1.v_2:/data'], [{ type: 'volume', source: 'data', target: '/data' }], [`\${VOL:-fallback}:/v`]])(
    'knows a named volume in either syntax: %j',
    volume => {
      expect(outlook({ web: { ...web, volumes: [volume] } }).recordable).toBe(true);
    },
  );

  it('reads secrets, configs and a watch rule, and leaves out what compose resolves away: env files, an include, a profiled service', () => {
    const result = outlook({
      web: { ...web, secrets: ['cert'], configs: [{ source: 'nginx', target: '/etc/nginx/nginx.conf' }], develop: { watch: [{ path: './src' }] } },
    });
    expect(result.blockers.map((b) => [b.service, b.field])).toEqual([
      ['web', 'secrets'],
      ['web', 'configs'],
      ['web', 'develop'],
    ]);
    expect(result.recordable).toBe(false);
    expect(outlook({ web: { ...web, env_file: ['.env'], label_file: ['labels'], include: ['other.yaml'] }, tools: { image: 'busybox', profiles: ['debug'], volumes: ['/cache'] } })).toEqual({
      recordable: true,
      blockers: [],
      dependsOn: [],
    });
  });

  it('says of a file whose services are all behind a profile that it deploys none', () => {
    expect(outlook({ web: { ...web, profiles: ['debug'] } })).toEqual({
      recordable: false,
      blockers: [{ service: null, field: 'services', message: 'The file deploys no service: every one is behind a profile' }],
      dependsOn: [],
    });
  });

  it('names a variable set with no value, and those the file passes through without one', () => {
    const result = outlook({
      web: { image: 'x', environment: { A: null, B: 'value', C: `\${UNSET}` } },
      worker: { image: 'y', environment: ['PASS', 'SET=1', 'EMPTY=', 5] },
      odd: { image: 'z', environment: 'A=1' },
    });
    expect(result.blockers).toEqual([{ service: 'web', field: 'environment', message: 'Service web sets the variable A with no value: a recorded release keeps resolved values only' }]);
    expect(result.dependsOn).toEqual(['PASS']);
    expect(result.recordable).toBe(false);
    // One passed through is not a refusal: it keeps the record only when it has a value at the deploy.
    expect(outlook({ worker: { image: 'y', environment: ['PASS'] } })).toEqual({ recordable: true, blockers: [], dependsOn: ['PASS'] });
  });

  it('follows extends within the file the way compose merges it: mounts by target, variables by name, secrets and configs together', () => {
    const base = { image: 'x', volumes: ['./data:/shared', 'keep:/keep'], secrets: ['cert'], environment: { A: '1', B: null } };
    const result = outlook({ base, web: { extends: { service: 'base' }, image: 'y', volumes: ['named:/shared'], environment: { B: '2' } } });
    // The base is a service of its own: its own bind mount and valueless variable keep the record too.
    expect(result.blockers.map((b) => [b.service, b.field])).toEqual([
      ['base', 'secrets'],
      ['base', 'volumes'],
      ['base', 'environment'],
      ['web', 'secrets'],
    ]);
    // A string form, a base that is not there, a base in another file: each ends the chain where it must.
    // With nothing overridden, the service takes all of the base's.
    expect(outlook({ base, web: { extends: 'base', image: 'y' } }).blockers.map((b) => b.service)).toEqual(['base', 'base', 'base', 'web', 'web', 'web']);
    expect(outlook({ web: { extends: { file: 'other.yaml', service: 'base' }, image: 'y' } }).recordable).toBe(true);
    expect(outlook({ a: { extends: 'b', image: 'x' }, b: { extends: 'a', image: 'y' } }).recordable).toBe(true);
    // A service that extends one behind a profile is behind it too: none is deployed.
    expect(outlook({ base: { image: 'x', profiles: ['tools'] }, web: { extends: 'base', image: 'y' } }).recordable).toBe(false);
  });

  it('keeps the limit of 64 services and the depth of an extends chain', () => {
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`s${i}`, { image: 'x' }]));
    expect(outlook(many)).toEqual({ recordable: false, blockers: [{ service: null, field: 'services', message: 'The file declares 65 services; a recorded release keeps at most 64' }], dependsOn: [] });
    const chain: Record<string, unknown> = { s0: { image: 'x' } };
    for (let i = 1; i < 40; i++) chain[`s${i}`] = { extends: `s${i - 1}`, image: 'x' };
    expect(outlook(chain).recordable).toBe(true);
  });

  it('says nothing for a file without a mapping of services', () => {
    expect(composeReleaseOutlook({})).toEqual({ recordable: false, blockers: [], dependsOn: [] });
    expect(composeReleaseOutlook({ services: 'nope' })).toEqual({ recordable: false, blockers: [], dependsOn: [] });
  });
});
