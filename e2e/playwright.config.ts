import { defineConfig, devices } from '@playwright/test';

/**
 * S7 (docs/plans/COMPETITIVE_ROADMAP_2026-11.md): browser journeys against a
 * panel started by scripts/smoke-browser-e2e.mjs (dind + the image under test).
 *
 * The journeys share one instance, so they run in order, in one worker:
 * `setup` creates the first admin through the real form and saves the session
 * (sessionStorage, see tests/fixtures.ts); the desktop journeys reuse it; `phone` walks the same pages at phone width.
 */
const baseURL = process.env.ND_BASE_URL;
if (!baseURL) throw new Error('ND_BASE_URL is not set: run scripts/smoke-browser-e2e.mjs, which starts the panel');

/**
 * Playwright matches a RegExp against a test file's whole path, so every
 * pattern here is anchored to the file's name. Unanchored, a checkout under a
 * directory such as `n10-acceptance` matched `1[0-3]-` and put every file
 * into the desktop projects.
 */
const JOURNEYS = /[/\\](?:0[2-9]|1[0-4])-[^/\\]*\.spec\.ts$/;
const PHONE_OR_COMPACT_ONLY = /[/\\](?:phone|08-compact|14-one-page-deploy)[^/\\]*\.spec\.ts$/;

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  outputDir: 'test-results',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    { name: 'setup', testMatch: /[/\\]01-setup\.spec\.ts$/, use: { ...devices['Desktop Chrome'] } },
    {
      name: 'desktop',
      testMatch: JOURNEYS,
      testIgnore: PHONE_OR_COMPACT_ONLY,
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } },
    },
    {
      name: 'phone',
      testMatch: /[/\\]phone\.spec\.ts$/,
      dependencies: ['desktop'],
      use: { ...devices['Pixel 7'] },
    },
    // A3/N10: the compact layout runs every desktop journey the classic
    // project runs, on the same panel and under per-layout names, plus what
    // only compact has (08), then phone width. Until N10 it repeated only the
    // journeys that touch the service page, which left first deploy, logs,
    // backup/restore, team access and Turkish unmeasured in compact.
    {
      name: 'desktop-compact',
      testMatch: JOURNEYS,
      dependencies: ['desktop'],
      use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 }, layout: 'compact', contextOptions: { reducedMotion: 'reduce' } },
    },
    {
      name: 'phone-compact',
      testMatch: /[/\\]phone\.spec\.ts$/,
      dependencies: ['desktop-compact'],
      use: { ...devices['Pixel 7'], layout: 'compact', contextOptions: { reducedMotion: 'reduce' } },
    },
    // A5: README screenshots, only with ND_SCREENSHOTS=<dir> and --project=screens.
    // N10: the README shows the layout a browser gets until it chooses one, so this project stores none.
    {
      name: 'screens',
      testMatch: /[/\\]screens\.spec\.ts$/,
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, colorScheme: 'dark', storesLayout: false },
    },
    // A5: the README's short recording, only with ND_HERO_VIDEO=<dir> and --project=hero.
    // The spec records video in a 16:9 viewport; scripts/readme-hero.mjs cuts and converts it.
    {
      name: 'hero',
      testMatch: /[/\\]hero\.spec\.ts$/,
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 810 }, colorScheme: 'dark', storesLayout: false },
    },
  ],
});
