import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { inlineMarkup } from '../src/lib/inlineMarkup.js';

describe('inlineMarkup', () => {
  it('renders bold and code, and leaves the rest as text', () => {
    const { container } = render(<p>{inlineMarkup('Open **Workspaces → Usage** or run `ninedeploy usage <id>` * now')}</p>);
    expect(container.querySelector('strong')?.textContent).toBe('Workspaces → Usage');
    expect(container.querySelector('code')?.textContent).toBe('ninedeploy usage <id>');
    expect(container.textContent).toBe('Open Workspaces → Usage or run ninedeploy usage <id> * now');
  });
});
