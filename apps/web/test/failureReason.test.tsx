import { fireEvent, render, screen } from '@testing-library/react';
import { NineDeployError } from '@ninedeploy/sdk';
import { describe, expect, it } from 'vitest';
import { ToastProvider, useToast } from '../src/components/Toast.js';
import { failureReason } from '../src/lib/failureReason.js';

const t = (text: string) => text;

function Ask({ cause }: { cause?: unknown }) {
  const { toast } = useToast();
  return <button type="button" onClick={() => toast('Could not toggle SSL', 'error', cause)}>go</button>;
}

describe('the reason of a failed call', () => {
  it("is the server's own words", () => {
    expect(failureReason(new NineDeployError(409, 'conflict', 'That port is taken by "api"'), t)).toBe('That port is taken by "api"');
    expect(failureReason(new Error('x'.repeat(900)), t)).toHaveLength(400);
  });

  it('is a plain sentence when nobody answered or the panel broke', () => {
    expect(failureReason(new TypeError('Failed to fetch'), t)).toMatch(/^The panel did not answer/);
    expect(failureReason(new NineDeployError(500, 'internal_error', 'Internal server error'), t)).toMatch(/^The panel ran into an error/);
  });

  it('is nothing when nothing is known', () => {
    expect(failureReason(undefined, t)).toBeUndefined();
    expect(failureReason('text', t)).toBeUndefined();
    expect(failureReason(new Error(''), t)).toBeUndefined();
  });

  it('stands under the message, once', () => {
    const { rerender } = render(<ToastProvider><Ask cause={new Error('That port is taken')} /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    expect(screen.getByText('Could not toggle SSL')).toBeInTheDocument();
    expect(screen.getByText('That port is taken')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('That port is taken')).not.toBeInTheDocument();
    rerender(<ToastProvider><Ask cause={new Error('Could not toggle SSL')} /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    expect(screen.getAllByText('Could not toggle SSL')).toHaveLength(1);
  });
});
