import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoInsights } from '@ninedeploy/schemas';
import { analyzeRepo, summarizeInsights } from '../../src/lib/frameworks.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'nd-frameworks-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('analyzeRepo — workspace enumeration honors MAX_WORKSPACE_PACKAGES', () => {
  it('returns at most 100 workspace packages for a monorepo with 150 members', () => {
    // The cap used to be checked only when a walk frame entered, never inside
    // a directory's entry loop — one huge directory analyzed and returned
    // every member, doing unbounded synchronous lstat/readJson work on the
    // inspection request path.
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'monorepo', workspaces: ['apps/*'] }));
    for (let i = 0; i < 150; i++) {
      const name = `app-${String(i).padStart(4, '0')}`;
      mkdirSync(path.join(dir, 'apps', name), { recursive: true });
      writeFileSync(path.join(dir, 'apps', name, 'package.json'), JSON.stringify({ name, dependencies: { express: '^4' } }));
    }
    const insights = analyzeRepo(dir);
    expect(insights.monorepo).toBe(true);
    expect(insights.workspacePackages.length).toBeLessThanOrEqual(100);
  });
});

/** Write a fixture file. `rel` is test-controlled and containment-checked so
 * the helper itself enforces the temp-dir boundary. */
const write = (rel: string, content: string) => {
  const root = path.resolve(dir);
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`fixture path escapes the temp dir: ${rel}`);
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
};

const pkgJson = (fields: Record<string, unknown>) => write('package.json', JSON.stringify(fields));

describe('repository preflight', () => {
  it('reports files and a final-stage port from the selected app and exposes only template keys', () => {
    write('.env.example', 'ROOT_ONLY=ignored\n');
    write('apps/web/Dockerfile', 'FROM scratch AS build\nEXPOSE 5000\nFROM scratch\nEXPOSE 8080/tcp 53/udp\n');
    write('apps/web/compose.yaml', 'services: {}\n');
    write('apps/web/.env.example', '# settings\nexport API_TOKEN=example-private-value\nPUBLIC_URL=\nMULTILINE="first\nNOT_AN_ENV_KEY=embedded"\n');
    write('apps/web/.env', 'PRODUCTION_ONLY=do-not-read\n');

    const result = analyzeRepo(dir, '/apps/web');
    expect(result.preflight).toEqual({
      dockerfile: 'Dockerfile',
      composeFiles: ['compose.yaml'],
      exposedTcpPort: 8080,
      envTemplate: { file: '.env.example', keys: ['API_TOKEN', 'MULTILINE', 'PUBLIC_URL'] },
    });
    expect(JSON.stringify(result)).not.toMatch(/example-private-value|NOT_AN_ENV_KEY|PRODUCTION_ONLY|ROOT_ONLY/);
  });

  it.each(['EXPOSE 8080 8081', 'EXPOSE $PORT', 'RUN <<EOF\nEXPOSE 8080\nEOF', 'EXPOSE 5353/udp'])(
    'leaves the port undecided for %j', (instruction) => {
      write('Dockerfile', `FROM scratch\n${instruction}\n`);
      expect(analyzeRepo(dir).preflight?.exposedTcpPort).toBeNull();
    },
  );

  it('uses the first readable example file and caps the number of returned keys', () => {
    write('.env.example', 'X'.repeat(65_537));
    write('.env.sample', Array.from({ length: 120 }, (_, index) => `KEY_${index}=value`).join('\n'));
    write('.env.template', 'ALTERNATIVE=\n');
    expect(analyzeRepo(dir).preflight?.envTemplate).toEqual({
      file: '.env.sample', keys: Array.from({ length: 120 }, (_, index) => `KEY_${index}`).sort().slice(0, 100),
    });
  });
});

describe('analyzeRepo — Node frameworks', () => {
  it('detects Next.js with version, lockfile package manager and node engine', () => {
    pkgJson({
      name: 'web',
      dependencies: { next: '^15.1.2', react: '^19.0.0' },
      devDependencies: { typescript: '^5' },
      scripts: { build: 'next build', start: 'next start' },
      engines: { node: '>=20' },
    });
    write('pnpm-lock.yaml', '');

    const insights = analyzeRepo(dir);
    expect(insights.framework.id).toBe('nextjs');
    expect(insights.framework.name).toBe('Next.js');
    expect(insights.frameworkVersion).toBe('15.1.2');
    expect(insights.packageManager).toBe('pnpm');
    expect(insights.nodeVersion).toBe('>=20');
    expect(insights.framework.port).toBe(3000);
    // Commands adapt to the detected package manager.
    expect(insights.framework.installCmd).toBe('pnpm install --frozen-lockfile');
    expect(insights.framework.buildCmd).toBe('pnpm run build');
    expect(insights.framework.startCmd).toBe('pnpm start');
    expect(insights.dependencyCount).toBe(2);
    expect(insights.devDependencyCount).toBe(1);
    expect(insights.scripts['start']).toBe('next start');
    // Next.js telemetry is part of the preset.
    expect(insights.framework.env.map((e) => e.key)).toContain('NEXT_TELEMETRY_DISABLED');
  });

  it('prefers the packageManager field over the lockfile', () => {
    pkgJson({ dependencies: { express: '^4' }, packageManager: 'yarn@4.1.0' });
    write('package-lock.json', '');

    const insights = analyzeRepo(dir);
    expect(insights.packageManager).toBe('yarn');
    expect(insights.framework.id).toBe('node-backend');
    // F125: the suggestion follows the lockfile that is actually present —
    // there is no yarn.lock, so `yarn install --immutable` would abort.
    expect(insights.framework.installCmd).toBe('yarn install');
  });

  it('falls back to npm install without a lockfile', () => {
    pkgJson({ dependencies: { express: '^4' } });

    const insights = analyzeRepo(dir);
    expect(insights.packageManager).toBeNull();
    expect(insights.framework.installCmd).toBe('npm install');
  });

  it('detects Nuxt 3 and suggests the Nitro server start command', () => {
    pkgJson({ dependencies: { nuxt: '^3.12.0', vue: '^3.4.0' } });

    const insights = analyzeRepo(dir);
    expect(insights.framework.id).toBe('nuxt');
    expect(insights.framework.startCmd).toBe('node .output/server/index.mjs');
    expect(insights.framework.env.map((e) => e.key)).toContain('HOST');
  });

  it('treats Vite as a static SPA with no start command', () => {
    pkgJson({
      dependencies: { react: '^18.0.0' },
      devDependencies: { vite: '^5.0.0' },
      scripts: { build: 'vite build' },
    });

    const insights = analyzeRepo(dir);
    expect(insights.framework.id).toBe('vite');
    expect(insights.framework.category).toBe('spa');
    expect(insights.framework.startCmd).toBeNull();
    expect(insights.framework.port).toBe(4173);
  });

  it('detects NestJS with the dist entrypoint', () => {
    pkgJson({ dependencies: { '@nestjs/core': '^10.0.0' } });

    const insights = analyzeRepo(dir);
    expect(insights.framework.id).toBe('nestjs');
    expect(insights.framework.startCmd).toBe('node dist/main');
  });

  it('recognizes monorepos and Dockerfiles', () => {
    pkgJson({ workspaces: ['apps/*'] });
    write('Dockerfile', 'FROM node:20\n');

    const insights = analyzeRepo(dir);
    expect(insights.monorepo).toBe(true);
    expect(insights.hasDockerfile).toBe(true);
    // A repo Dockerfile re-anchors the notes: suggestions apply to Nixpacks only.
    expect(insights.framework.notes[0]).toContain('Dockerfile');
    expect(insights.detectedFiles).toContain('Dockerfile');
    expect(insights.detectedFiles).toContain('package.json');
  });

  it('enumerates workspace packages with per-package framework labels', () => {
    pkgJson({ private: true, workspaces: ['apps/*', 'packages/*'] });
    write('apps/web/package.json', JSON.stringify({ name: '@acme/web', dependencies: { next: '^15.0.0' } }));
    write('apps/api/package.json', JSON.stringify({ name: '@acme/api', dependencies: { express: '^4.18.0' } }));
    // A directory matching the glob but without a package.json is not a member.
    write('apps/scripts/run.sh', 'echo hi\n');
    // node_modules-looking directories are never descended into.
    write('apps/web/node_modules/next/package.json', JSON.stringify({ name: 'next' }));

    const insights = analyzeRepo(dir);
    expect(insights.monorepo).toBe(true);
    const dirs = insights.workspacePackages.map((p) => p.dir);
    expect(dirs).toEqual(['apps/api', 'apps/web']);
    const web = insights.workspacePackages.find((p) => p.dir === 'apps/web');
    expect(web?.name).toBe('@acme/web');
    expect(web?.framework).toBe('Next.js');
    expect(web?.frameworkVersion).toBe('15.0.0');
    const api = insights.workspacePackages.find((p) => p.dir === 'apps/api');
    expect(api?.framework).toBe('Express');
  });

  it('reads workspace globs from pnpm-workspace.yaml and lerna.json', () => {
    pkgJson({ private: true });
    write('pnpm-workspace.yaml', 'packages:\n  - "packages/**"\n');
    write('packages/ui/package.json', JSON.stringify({ name: '@acme/ui', dependencies: { vite: '^5.0.0' } }));
    expect(analyzeRepo(dir).workspacePackages.map((p) => p.dir)).toEqual(['packages/ui']);
  });

  it('does not list workspace members for a base-dir scoped analysis', () => {
    pkgJson({ private: true, workspaces: ['apps/*'] });
    write('apps/web/package.json', JSON.stringify({ dependencies: { next: '^15.0.0' } }));

    const scoped = analyzeRepo(dir, '/apps/web');
    expect(scoped.framework.id).toBe('nextjs');
    expect(scoped.workspacePackages).toEqual([]);
    expect(scoped.monorepo).toBe(false);
  });
});

describe('analyzeRepo — non-Node stacks', () => {
  it('detects FastAPI from requirements.txt', () => {
    write('requirements.txt', 'fastapi==0.110.0\nuvicorn[standard]\n');

    const insights = analyzeRepo(dir);
    expect(insights.framework.id).toBe('fastapi');
    expect(insights.language).toBe('python');
    expect(insights.framework.port).toBe(8000);
    expect(insights.framework.installCmd).toBe('pip install -r requirements.txt');
    expect(insights.framework.startCmd).toContain('uvicorn');
  });

  it('detects Django and keeps the project placeholder explicit', () => {
    write('requirements.txt', 'django>=5.0\ngunicorn\n');

    const insights = analyzeRepo(dir);
    expect(insights.framework.id).toBe('django');
    expect(insights.framework.startCmd).toContain('PROJECT.wsgi');
    expect(insights.framework.notes.join(' ')).toContain('ALLOWED_HOSTS');
  });

  it('detects Go, Rust and plain static sites', () => {
    write('go.mod', 'module example.com/app\n');
    expect(analyzeRepo(dir).framework.id).toBe('go');

    const rust = mkdtempSync(path.join(tmpdir(), 'nd-rust-'));
    try {
      writeFileSync(path.join(rust, 'Cargo.toml'), '[package]\nname = "app"\n');
      expect(analyzeRepo(rust).framework.id).toBe('rust');
    } finally {
      rmSync(rust, { recursive: true, force: true });
    }

    const staticDir = mkdtempSync(path.join(tmpdir(), 'nd-static-'));
    try {
      writeFileSync(path.join(staticDir, 'index.html'), '<html></html>');
      const insights = analyzeRepo(staticDir);
      expect(insights.framework.id).toBe('static');
      expect(insights.framework.category).toBe('static');
    } finally {
      rmSync(staticDir, { recursive: true, force: true });
    }
  });

  describe('PHP, Ruby and Java', () => {
    const composer = (pkg: string, v: string) => JSON.stringify({ require: { php: '^8.2', [pkg]: v } });
    const pom = '<project>\n  <parent>\n    <groupId>org.springframework.boot</groupId>\n    <artifactId>spring-boot-starter-parent</artifactId>\n    <version>4.2.1</version>\n  </parent>\n  <version>0.0.1</version>\n</project>';
    it.each<[string, Record<string, string>, { id: string; version: string | null; language: string; port: number }]>([
      ['Laravel', { 'composer.json': composer('laravel/framework', '^12.4') }, { id: 'laravel', version: '12.4', language: 'php', port: 8080 }],
      ['Symfony', { 'composer.json': composer('symfony/framework-bundle', '7.3.*') }, { id: 'symfony', version: '7.3', language: 'php', port: 8080 }],
      ['plain PHP', { 'index.php': '<?php echo 1;' }, { id: 'php', version: null, language: 'php', port: 8080 }],
      ['Rails, with the locked version', { Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 8.1.0"\n', 'Gemfile.lock': 'GEM\n  specs:\n    rails (8.1.3)\n      railties (= 8.1.3)\n' }, { id: 'rails', version: '8.1.3', language: 'ruby', port: 3000 }],
      ['Rails without a lock', { Gemfile: "gem 'rails', '~> 7.2'\n" }, { id: 'rails', version: '7.2', language: 'ruby', port: 3000 }],
      ['Sinatra', { Gemfile: "gem 'sinatra'\n" }, { id: 'sinatra', version: null, language: 'ruby', port: 3000 }],
      ['plain Ruby: a gem that only starts with rails is not Rails', { Gemfile: "gem 'rails-i18n'\n" }, { id: 'ruby', version: null, language: 'ruby', port: 3000 }],
      ['Spring Boot with Maven', { 'pom.xml': pom }, { id: 'spring', version: '4.2.1', language: 'java', port: 8080 }],
      ['Spring Boot with Gradle', { 'build.gradle': "plugins {\n  id 'java'\n  id 'org.springframework.boot' version '3.5.2'\n}\n" }, { id: 'spring', version: '3.5.2', language: 'java', port: 8080 }],
      ['Spring Boot with Kotlin Gradle', { 'build.gradle.kts': 'plugins {\n  id("org.springframework.boot") version "3.5.2"\n}\n' }, { id: 'spring', version: '3.5.2', language: 'java', port: 8080 }],
      ['plain Java', { 'pom.xml': '<project/>' }, { id: 'java', version: null, language: 'java', port: 8080 }],
    ])('detects %s, and leaves the commands to Nixpacks', (_name, files, want) => {
      for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text);
      const got = analyzeRepo(dir);
      expect(got).toMatchObject({ language: want.language, frameworkVersion: want.version, framework: { id: want.id, port: want.port, category: 'backend', installCmd: null, buildCmd: null, startCmd: null } });
      expect(repoInsights.parse(got)).toBeTruthy();
    });

    it('comes before the package.json of its assets, as Nixpacks builds it', () => {
      const write = (file: string, text: string) => writeFileSync(path.join(dir, file), text);
      write('package.json', JSON.stringify({ devDependencies: { vite: '^7.0.0' } }));
      expect(analyzeRepo(dir).framework.id).toBe('vite');
      // Gradle without its wrapper: Nixpacks passes over it and builds the Node app.
      write('build.gradle', "id 'org.springframework.boot' version '3.5.2'\n");
      expect(analyzeRepo(dir).framework.id).toBe('vite');
      write('Gemfile', "gem 'rails'\n");
      expect(analyzeRepo(dir).framework.id).toBe('rails');
      write('composer.json', composer('laravel/framework', '^12.0'));
      expect(analyzeRepo(dir).framework.id).toBe('laravel');
      write('gradlew', '#!/bin/sh\n');
      expect(analyzeRepo(dir)).toMatchObject({ framework: { id: 'spring' }, packageManager: null, scripts: {} });
    });

    it('says what stops Nixpacks: a Ruby without a version, a Gradle without its wrapper', () => {
      const notes = () => analyzeRepo(dir).framework.notes.join(' ');
      writeFileSync(path.join(dir, 'Gemfile'), "gem 'rails'\n");
      expect(notes()).toContain('.ruby-version');
      writeFileSync(path.join(dir, 'Gemfile'), "ruby '3.4.1'\ngem 'rails'\n");
      expect(notes()).not.toContain('.ruby-version');
      writeFileSync(path.join(dir, 'build.gradle'), "plugins { id 'java' }\n");
      rmSync(path.join(dir, 'Gemfile'));
      expect(notes()).toContain('commit gradlew');
    });

    it('recognises the starters of this repository', () => {
      const starter = (name: string) => analyzeRepo(fileURLToPath(new URL(`../../../../examples/${name}`, import.meta.url)));
      expect(starter('laravel')).toMatchObject({ framework: { id: 'laravel' }, frameworkVersion: expect.stringMatching(/^\d+\.\d+/) });
      expect(starter('rails')).toMatchObject({ framework: { id: 'rails', port: 3000 }, frameworkVersion: expect.stringMatching(/^8\./) });
      expect(starter('spring')).toMatchObject({ framework: { id: 'spring', port: 8080 }, frameworkVersion: expect.stringMatching(/^4\./) });
    });
  });

  it('returns a usable unknown preset for an empty directory', () => {
    const insights = analyzeRepo(dir);
    expect(insights.framework.id).toBe('unknown');
    expect(insights.framework.installCmd).toBeNull();
    expect(insights.analyzedAt).toBeTruthy();
  });
});

describe('analyzeRepo — baseDir', () => {
  it('analyzes a monorepo subdirectory as the build context', () => {
    write('apps/web/package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }));
    write('package.json', JSON.stringify({ private: true, workspaces: ['apps/*'] }));

    const root = analyzeRepo(dir);
    expect(root.framework.id).toBe('node');
    const sub = analyzeRepo(dir, '/apps/web');
    expect(sub.framework.id).toBe('nextjs');
    expect(sub.baseDir).toBe('/apps/web');
  });
});

describe('analyzeRepo — hostile marker files', () => {
  it('parses 2 MiB pathological markers in linear time (ReDoS F127)', () => {
    // Each of these backtracked O(n^2) before F127 — `(^|\n)\s*django` over
    // blank lines, `(\d+)\.(\d+)` over a digit run, and the pnpm-workspace
    // block regex over "packages:" + blank lines — blocking the event loop
    // for tens of minutes per analysis at the 2 MiB marker cap.
    const n = 2 * 1024 * 1024 - 64;
    write('requirements.txt', '\n'.repeat(n));
    let start = performance.now();
    expect(analyzeRepo(dir).framework.id).toBe('python');
    expect(performance.now() - start).toBeLessThan(2000);

    rmSync(path.join(dir, 'requirements.txt'));
    pkgJson({ dependencies: { next: '1'.repeat(n - 40) } });
    write('pnpm-workspace.yaml', `packages:${'\n'.repeat(n - 10)}`);
    start = performance.now();
    expect(analyzeRepo(dir).framework.id).toBe('nextjs');
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('summarizeInsights', () => {
  it('renders a single-line summary for the deploy log', () => {
    pkgJson({ dependencies: { next: '^15.1.2' } });
    write('.nvmrc', '20.11.0\n');
    write('pnpm-lock.yaml', '');

    const line = summarizeInsights(analyzeRepo(dir));
    expect(line).toBe('Detected Next.js 15.1.2 · pnpm · Node 20.11.0');
  });
});
