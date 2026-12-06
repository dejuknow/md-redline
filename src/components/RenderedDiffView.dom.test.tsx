// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { RenderedDiffView } from './RenderedDiffView';
import { computeDiff } from '../lib/diff';

afterEach(cleanup);

function props(before: string, after: string) {
  return {
    rawMarkdown: after,
    diffSnapshot: before,
    diffLines: computeDiff(before, after),
    keepLineBreaks: false,
  };
}

describe('RenderedDiffView', () => {
  it('drops the rendered document when the diff empties (Mark reviewed)', () => {
    const before = '# Title\n\nOld line.\n';
    const after = '# Title\n\nNew line.\n';
    const { container, rerender } = render(<RenderedDiffView {...props(before, after)} />);
    expect(container.querySelector('[data-diff-view] h1')).toBeTruthy();

    // Mark reviewed moves the reference to the current text: no chunks left.
    rerender(<RenderedDiffView {...props(after, after)} />);

    expect(container.textContent).toContain('No changes yet');
    // The document rendered for the diff must not linger under the empty
    // state's classes (it showed as unstyled, centered prose).
    expect(container.querySelector('h1')).toBeNull();
    expect(container.textContent).not.toContain('New line.');
  });

  it('renders the diff cleanly when changes come back after an empty state', () => {
    const before = '# Title\n\nOld line.\n';
    const after = '# Title\n\nNew line.\n';
    const { container, rerender } = render(<RenderedDiffView {...props(before, before)} />);
    expect(container.textContent).toContain('No changes yet');

    rerender(<RenderedDiffView {...props(before, after)} />);

    expect(container.textContent).not.toContain('No changes yet');
    expect(container.querySelector('[data-diff-view].prose h1')).toBeTruthy();
    expect(container.querySelector('.rendered-diff-added')?.textContent).toContain('New line.');
  });
});
