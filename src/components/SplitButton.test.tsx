// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SplitButton } from './SplitButton';

afterEach(cleanup);

function setup(disabled = false) {
  const [plain, other, behind] = [vi.fn(), vi.fn(), vi.fn()];
  render(
    <div onKeyDown={behind}>
      <textarea aria-label="Words" />
      <button>Elsewhere</button>
      <SplitButton
        main={{ label: 'Comment', hint: 'With the rest', keys: 'Cmd+Enter', onPick: plain }}
        shifted={{ label: 'Send now', hint: 'By itself', keys: 'Cmd+Shift+Enter', onPick: other }}
        menuLabel="More ways to comment"
        disabled={disabled}
      />
    </div>,
  );
  return { plain, other, behind };
}
const arrow = () => screen.getByRole<HTMLButtonElement>('button', { name: 'More ways to comment' });
// jsdom has no top layer, and takes a popover for hidden.
const menu = () => screen.queryByRole('menu', { hidden: true });
const item = (name: string) => screen.getByRole('menuitem', { name, hidden: true });
/** A click with the mouse has a count; one made by a key has none. */
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
const press = (key: string, more = {}) =>
  fireEvent.keyDown(document.activeElement!, { key, ...more });

describe('SplitButton', () => {
  it('does the first thing by itself, and either one from its menu', () => {
    const { plain, other } = setup();
    click(screen.getByRole('button', { name: 'Comment' }));
    expect(plain).toHaveBeenCalledTimes(1);
    expect(arrow().getAttribute('aria-expanded')).toBe('false');
    click(arrow());
    expect(arrow().getAttribute('aria-expanded')).toBe('true');
    expect(menu()!.textContent).toBe(
      'CommentCmd+EnterWith the restSend nowCmd+Shift+EnterBy itself',
    );
    click(item('Send now'));
    expect(other).toHaveBeenCalledTimes(1);
    expect(menu()).toBeNull();
    click(arrow());
    click(item('Comment'));
    expect(plain).toHaveBeenCalledTimes(2);
  });

  it('is worked with the keys, which the page behind it does not hear', () => {
    const { other, behind } = setup();
    arrow().focus();
    press('ArrowDown');
    expect(document.activeElement).toBe(item('Comment'));
    press('ArrowUp');
    expect(document.activeElement).toBe(item('Send now'));
    press('ArrowDown');
    expect(document.activeElement).toBe(item('Comment'));
    press('End');
    expect(document.activeElement).toBe(item('Send now'));
    press('Home');
    press('d');
    expect(behind).not.toHaveBeenCalled();
    // The box's own keys, whichever entry has the focus.
    press('Enter', { metaKey: true, shiftKey: true });
    expect(other).toHaveBeenCalledTimes(1);
    expect(behind).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
  });

  it.each(['Escape', 'Tab'])('%s closes it, back where the reader was', (key) => {
    const { plain, other } = setup();
    arrow().focus();
    fireEvent.click(arrow());
    press(key);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(arrow());
    // The mouse left the caret in the box.
    const field = screen.getByRole('textbox', { name: 'Words' });
    field.focus();
    click(arrow());
    expect(document.activeElement).toBe(menu());
    press(key);
    expect(document.activeElement).toBe(field);
    expect(plain.mock.calls.length + other.mock.calls.length).toBe(0);
  });

  it('closes on a press elsewhere, on a second one of the arrow, and when the page moves', () => {
    setup();
    const field = screen.getByRole('textbox', { name: 'Words' });
    field.focus();
    for (const leave of [
      () => fireEvent.mouseDown(document.body),
      () => click(arrow()),
      () => fireEvent.scroll(document),
      () => click(item('Comment')),
    ]) {
      click(arrow());
      expect(menu()).not.toBeNull();
      leave();
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(field);
    }
  });

  it('leaves the focus where the reader took it', () => {
    setup();
    screen.getByRole('textbox', { name: 'Words' }).focus();
    click(arrow());
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    act(() => elsewhere.focus());
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('has nothing to open while it is off', () => {
    setup(true);
    click(arrow());
    expect(menu()).toBeNull();
  });
});
