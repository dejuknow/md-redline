// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ConfirmDialog } from './ConfirmDialog';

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
