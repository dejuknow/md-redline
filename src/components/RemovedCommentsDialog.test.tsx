// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { MdComment } from '../types';
import { RemovedCommentsDialog } from './RemovedCommentsDialog';

afterEach(cleanup);

const comment = (id: string, text: string, more: Partial<MdComment> = {}): MdComment => ({
  id,
  anchor: `words of ${id}`,
  text,
  author: 'Sam Rivera',
  timestamp: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...more,
});

function setup(comments: MdComment[]) {
  const props = { fileName: 'plan.md', comments, onPutBack: vi.fn(), onClose: vi.fn() };
  return { props, ...render(<RemovedCommentsDialog {...props} />) };
}

const reply = { id: 'r1', text: 'And this.', author: 'Sam Rivera', timestamp: '', agent: false };

describe('RemovedCommentsDialog', () => {
  it('shows what each one said, about which words, and who wrote it when', () => {
    setup([comment('a', 'Which week?', { replies: [reply] }), comment('b', 'Say why.')]);
    const dialog = screen.getByRole('dialog', { name: 'Removed comments' });
    expect(dialog).toHaveAccessibleDescription(/plan\.md/);
    const [first, second] = within(dialog).getAllByRole('listitem');
    expect(first).toHaveTextContent('“words of a”');
    expect(first).toHaveTextContent('Which week?');
    expect(first).toHaveTextContent('Sam Rivera · 5m ago · 1 reply');
    expect(second).toHaveTextContent('Say why.');
    expect(second).not.toHaveTextContent('repl');
  });

  it('puts back the one it is asked to', () => {
    const { props } = setup([comment('a', 'Which week?'), comment('b', 'Say why.')]);
    const second = screen.getAllByRole('button', { name: 'Put it back' })[1];
    expect(second).toHaveAccessibleDescription('Say why.');
    fireEvent.click(second);
    expect(props.onPutBack.mock.calls).toEqual([['b']]);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape, on its button and on a press outside, not on one inside', () => {
    const { props } = setup([comment('a', 'Which week?')]);
    fireEvent.click(screen.getByText('Which week?'));
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    expect(props.onClose).toHaveBeenCalledTimes(3);
  });

  it('keeps the focus when the row it was in goes', () => {
    const { props, rerender } = setup([comment('a', 'Which week?'), comment('b', 'Say why.')]);
    screen.getAllByRole('button', { name: 'Put it back' })[0].focus();
    rerender(<RemovedCommentsDialog {...props} comments={[comment('b', 'Say why.')]} />);
    expect(screen.getByRole('dialog')).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
  });
});
