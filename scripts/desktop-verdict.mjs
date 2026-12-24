// Whether a release may go out without its macOS disk images.
//
// GitHub sometimes has no macOS runner: the job then ends "cancelled" after 15
// minutes with no runner and no step. That says nothing about the code, so it
// must not hold a release. A build that ran and failed does, on any platform.
//
// Usage: gh api .../actions/runs/<id>/jobs --jq '.jobs[]' | node scripts/desktop-verdict.mjs
// Prints `no-runner`, or the reason on stderr with exit code 1.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** @returns {{ macos: 'no-runner' } | { failed: string[] }} */
export function desktopVerdict(jobs) {
  const desktop = jobs.filter((job) => job.name.startsWith('desktop / '));
  const bad = desktop.filter((job) => job.conclusion !== 'success');
  const [only] = bad;
  const neverRan = bad.length === 1 && only.name.includes('macos-latest') && only.conclusion === 'cancelled' && !only.runner_id && (only.steps ?? []).length === 0;
  if (desktop.length === 3 && neverRan) return { macos: 'no-runner' };
  return { failed: bad.length > 0 ? bad.map((job) => `${job.conclusion} ${job.name}`) : [`expected 3 desktop jobs, found ${desktop.length}`] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const jobs = readFileSync(0, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const verdict = desktopVerdict(jobs);
  if (verdict.failed) {
    console.error(verdict.failed.join('\n'));
    process.exit(1);
  }
  console.log(verdict.macos);
}
