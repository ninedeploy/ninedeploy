import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Button, Card, PageHeader } from '../src/components/ui.js';

// `new URL` would be rewritten by Vite; the test process starts in apps/web.
const css = readFileSync('src/index.css', 'utf8');
afterEach(() => localStorage.removeItem('ninedeploy_layout'));

describe('the quiet look of Compact', () => {
  it('its rules name the classes the shared card and button really carry, so a rename cannot switch it off', () => {
    render(<><Card data-testid="card">x</Card><Button>Go</Button></>);
    const selectors = [...css.matchAll(/html\[data-layout='compact'\] body \.nd-card(\S+) \{/g)].map((m) => m[1]!.slice(1).replaceAll('\\', ''));
    expect(selectors.length).toBeGreaterThan(1);
    for (const name of selectors) expect(screen.getByTestId('card').classList.contains(name), name).toBe(true);
    expect(screen.getByRole('button', { name: 'Go' })).toHaveClass('nd-primary');
  });

  it('a card with colours of its own keeps them', () => {
    render(<Card data-testid="warning" className="border-rose-500/20 bg-rose-500/[0.04]">x</Card>);
    expect(screen.getByTestId('warning')).not.toHaveClass('border-white/[0.08]');
  });

  it('every rule needs the mark only the Compact shell sets', () => {
    const block = css.slice(css.indexOf('/* ── Compact: one quiet look'));
    for (const line of block.split('\n').filter((l) => /\{/.test(l) && !l.trim().startsWith('/*') && !l.trim().startsWith('*') && !l.startsWith('@media'))) expect(line).toContain("[data-layout='compact']");
  });

  it('the page title drops its icon box in Compact and keeps it in Classic', () => {
    localStorage.setItem('ninedeploy_layout', 'classic');
    const classic = render(<PageHeader icon={<i data-testid="icon" />} title="Backups" subtitle="sub" actions={<b>act</b>} />);
    expect(screen.getByTestId('icon')).toBeInTheDocument();
    classic.unmount();
    localStorage.setItem('ninedeploy_layout', 'compact');
    render(<PageHeader icon={<i data-testid="icon" />} title="Backups" subtitle="sub" actions={<b>act</b>} />);
    expect(screen.queryByTestId('icon')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Backups' })).toBeInTheDocument();
    expect(screen.getByText('act')).toBeInTheDocument();
  });
});
