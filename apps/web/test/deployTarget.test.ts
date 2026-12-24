import { describe, expect, it } from 'vitest';
import { knownPort, looksSecret, readAs, readTarget, serviceNameFrom } from '../src/lib/deployTarget.js';

describe('readTarget: what was pasted into the one box', () => {
  it.each([
    ['https://github.com/acme/Web_Shop', 'https://github.com/acme/Web_Shop', 'web-shop', null],
    ['github.com/acme/shop/', 'https://github.com/acme/shop', 'shop', null],
    ['https://github.com/acme/shop.git', 'https://github.com/acme/shop.git', 'shop', null],
    ['https://github.com/acme/shop/tree/feature/new-ui', 'https://github.com/acme/shop', 'shop', 'feature/new-ui'],
    ['https://gitlab.com/a/b/shop/-/tree/dev?ref_type=heads', 'https://gitlab.com/a/b/shop', 'shop', 'dev'],
    ['git@github.com:acme/shop.git', 'git@github.com:acme/shop.git', 'shop', null],
    ['git.example.com/acme/shop.git', 'https://git.example.com/acme/shop.git', 'shop', null],
    ['git clone https://github.com/acme/shop.git', 'https://github.com/acme/shop.git', 'shop', null],
  ])('%s is a repository', (text, value, name, branch) => {
    expect(readTarget(text)).toEqual({ kind: 'repo', value, name, branch, either: false });
  });

  it.each([
    ['nginx', 'nginx', false],
    ['nginx:1.27-alpine', 'nginx', false],
    ['ghcr.io/acme/api:v2', 'api', false],
    ['registry.local:5000/api', 'api', false],
    ['$ docker pull postgres:18', 'postgres', false],
    ['traefik/whoami', 'whoami', true],
    ['traefik/whoami:latest', 'whoami', false],
  ])('%s is an image', (text, name, either) => {
    expect(readTarget(text)).toMatchObject({ kind: 'image', name, either });
  });

  it('a Compose file is a Compose file, indentation kept', () => {
    const file = 'version: "3"\nservices:\n  app:\n    image: nginx\n';
    expect(readTarget(file)).toMatchObject({ kind: 'compose', value: file.trimEnd() });
  });

  it.each(['', '   ', 'two words', 'Not An Image', '$(rm -rf /)'])('%j is nothing to deploy', (text) => {
    expect(readTarget(text)).toBeNull();
  });

  it('owner/name can be read either way, and back', () => {
    const image = readTarget('acme/shop')!;
    const repo = readAs(image, 'repo');
    expect(repo).toMatchObject({ kind: 'repo', value: 'https://github.com/acme/shop', either: true });
    expect(readAs(repo, 'image')).toEqual(image);
    expect(readAs(readTarget('nginx')!, 'repo').kind).toBe('image');
  });
});

it('ports, names and secrets', () => {
  expect(knownPort(readTarget('ghcr.io/x/nginx:1')!)).toBe(80);
  expect(knownPort(readTarget('acme/shop')!)).toBeNull();
  expect(knownPort(readTarget('github.com/a/nginx')!)).toBeNull();
  expect(serviceNameFrom(`--A b__c!${'x'.repeat(60)}`)).toMatch(/^a-b-c-x{34}$/);
  for (const [key, value] of [
    ['DB_PASSWORD', 'x'], ['API_KEY', 'x'], ['SENTRY_DSN', 'x'], ['DATABASE_URL', 'x'], ['jwt_secret', 'x'], ['MONGO_URI', 'x'], ['SMTP_AUTH', 'x'], ['SLACK_WEBHOOK', 'x'],
    ['REDIS_URL', 'redis://user:pw@cache:6379'], ['CACHE', 'redis://:pw@cache'], ['STRIPE', 'sk_live_51Habcdefghij0123456789'], ['CERT', '-----BEGIN PRIVATE KEY-----'],
  ]) expect([key, looksSecret(key!, value!)]).toEqual([key, true]);
  for (const [key, value] of [['PORT', '3000'], ['NODE_ENV', 'production'], ['API_URL', 'https://api.example.com/v1/some/long/path'], ['KEYBOARD', 'qwerty'], ['AUTHOR', 'Ada'], ['TITLE', 'A long sentence with 1 number in it']]) {
    expect([key, looksSecret(key!, value!)]).toEqual([key, false]);
  }
});
