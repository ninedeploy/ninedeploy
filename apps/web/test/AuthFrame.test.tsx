import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AuthFrame } from '../src/components/AuthFrame.js';
import { Field, Input } from '../src/components/ui.js';

vi.mock('../src/components/YardScene.js', () => ({ YardScene: () => <div data-testid="yard" /> }));

const width = (wide: boolean) => vi.stubGlobal('matchMedia', () => ({ matches: wide, addEventListener() {}, removeEventListener() {} }));

describe('AuthFrame', () => {
  it('mounts the scene only where there is room for it: a phone must not fetch three.js', () => {
    width(false);
    const phone = render(<AuthFrame title="Sign in" />);
    expect(screen.queryByTestId('yard')).not.toBeInTheDocument();
    phone.unmount();
    width(true);
    render(<AuthFrame title="Sign in" />);
    expect(screen.getByTestId('yard')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('labels are quiet here in both layouts, and keep their small capitals on a Classic page', () => {
    localStorage.setItem('ninedeploy_layout', 'classic');
    const field = <Field label="Email"><Input /></Field>;
    const page = render(field);
    expect(screen.getByText('Email')).toHaveClass('uppercase');
    page.unmount();
    render(<AuthFrame title="Sign in">{field}</AuthFrame>);
    expect(screen.getByText('Email')).not.toHaveClass('uppercase');
  });

  it('a Compact page has quiet labels too', () => {
    localStorage.setItem('ninedeploy_layout', 'compact');
    render(<Field label="Email"><Input /></Field>);
    expect(screen.getByText('Email')).not.toHaveClass('uppercase');
  });
});
