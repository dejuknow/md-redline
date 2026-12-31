// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ConfirmDialog } from './ConfirmDialog';
import { RemovedCommentsDialog } from './RemovedCommentsDialog';

afterEach(cleanup);

const button = (name: string) => screen.getByRole('button', { name });
const tab = (shiftKey = false) =>
  fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey });

function setup() {
  const page = (open: boolean) => (
    <>
      <button>Delete this</button>
      <button>Something else</button>
      <ConfirmDialog
        open={open}
        title="Delete it?"
        message="It can't be brought back."
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />
    </>
  );
  const { rerender } = render(page(false));
  button('Delete this').focus();
  rerender(page(true));
  return { close: () => rerender(page(false)) };
}

describe('ConfirmDialog', () => {
  it('reads out its message with its title', () => {
    setup();
    expect(screen.getByRole('alertdialog', { name: 'Delete it?' })).toHaveAccessibleDescription(
      "It can't be brought back.",
    );
  });

  it('keeps Tab among its buttons, both ways', () => {
    setup();
    expect(button('Delete')).toHaveFocus();
    tab();
    expect(button('Cancel')).toHaveFocus();
    tab();
    expect(button('Delete')).toHaveFocus();
    tab(true);
    expect(button('Cancel')).toHaveFocus();
    tab(true);
    expect(button('Delete')).toHaveFocus();
    (document.activeElement as HTMLElement).blur();
    tab(true);
    expect(button('Delete')).toHaveFocus();
  });

  // The one under it hears a key before the one on top, or, rendered again since, after it.
  it.each([false, true])('has the keys to itself over another dialog (%s)', (renderedAgain) => {
    const [under, over] = [vi.fn(), vi.fn()];
    let onClose = () => under();
    const page = (open: boolean) => (
      <>
        <RemovedCommentsDialog
          fileName="plan.md"
          comments={[]}
          onPutBack={vi.fn()}
          onClose={onClose}
        />
        <ConfirmDialog
          open={open}
          title="Quit?"
          message="Not saved."
          onConfirm={vi.fn()}
          onCancel={over}
        />
      </>
    );
    const { rerender } = render(page(false));
    over.mockImplementation(() => rerender(page(false)));
    rerender(page(true));
    if (renderedAgain) {
      onClose = () => under();
      rerender(page(true));
    }
    tab();
    expect(button('Cancel')).toHaveFocus();
    // Not fireEvent, which has it close only after everything heard the key.
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(under).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect([under.mock.calls.length, over.mock.calls.length]).toEqual([1, 1]);
  });

  it('leaves Ctrl+Tab, the desktop app switching tabs, alone', () => {
    setup();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', ctrlKey: true });
    expect(button('Delete')).toHaveFocus();
  });

  it('gives the focus back, unless it has gone elsewhere', () => {
    const first = setup();
    first.close();
    expect(button('Delete this')).toHaveFocus();
    cleanup();

    const second = setup();
    button('Something else').focus();
    second.close();
    expect(button('Something else')).toHaveFocus();
  });
});
