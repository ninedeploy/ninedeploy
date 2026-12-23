// Stand-in for the docker CLI. State is files in the directory named by the first argument.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [dir, ...a] = process.argv.slice(2); const f = (n) => `${dir}/${n}`; const nap = (ms) => new Promise((r) => setTimeout(r, ms));
appendFileSync(f('calls'), `${a[0]} ${a[1] ?? ''}\n`);
if (a[0] === 'kill') { if (existsSync(f('running'))) writeFileSync(f('killed'), ''); writeFileSync(f('kill-sent'), ''); process.exit(existsSync(f('running')) ? 0 : 1); }
if (a[0] === 'network' && a[1] === 'create' && existsSync(f('slow-start'))) for (let i = 0; i < 500 && !existsSync(f('kill-sent')); i++) await nap(10);
if (a[0] === 'run') {
  writeFileSync(f('running'), '');
  if (existsSync(f('slow-start'))) for (let i = 0; i < 150; i++) { if (existsSync(f('killed'))) process.exit(137); await nap(10); }
  process.on('exit', () => writeFileSync(f('script-finished'), '')); if (existsSync(f('big'))) for (let i = 0; i < 16; i++) process.stdout.write(`${'x'.repeat(79)}\n`.repeat(1000)); console.log('ran');
}
