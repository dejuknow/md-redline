// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ElsewhereInReview } from './ElsewhereInReview';
import type { ElsewhereFile } from '../lib/elsewhere-in-review';

afterEach(cleanup);

const file = (name: string, open: ElsewhereFile['open'], folder?: string): ElsewhereFile => ({
  path: `/r/${name}`,
  name,
  open,
  folder,
});

describe('ElsewhereInReview', () => {
  it('counts what is open, and says what it cannot count', () => {
    const onOpen = vi.fn();
    render(
      <ElsewhereInReview
        files={[
          file('plan.md', 3, 'north'),
          file('design.md', 1),
          file('notes.md', 'closed'),
          file('old.md', 'unread'),
        ]}
        onOpen={onOpen}
      />,
    );
    expect(screen.getByRole('region')).toHaveTextContent('Elsewhere in this review4 open');
    const rows = screen.getAllByRole('button');
    expect(rows.map((r) => r.textContent)).toEqual([
      'plan.mdnorth3',
      'design.md1',
      'notes.mdTab closed',
      'old.mdCould not be read',
    ]);
    expect(rows.map((r) => r.getAttribute('aria-label'))).toEqual([
      'plan.md in north, 3 open comments',
      'design.md, 1 open comment',
      'notes.md, tab closed',
      'old.md, could not be read',
    ]);
    fireEvent.click(rows[1]);
    expect(onOpen.mock.calls).toEqual([['/r/design.md']]);
  });

  it('gives no total when it knows of none, and is not there with no files', () => {
    const { rerender, container } = render(
      <ElsewhereInReview files={[file('notes.md', 'closed')]} onOpen={vi.fn()} />,
    );
    expect(screen.queryByText(/ open$/)).toBeNull();
    rerender(<ElsewhereInReview files={[]} onOpen={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
