// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ReviewFiles } from './ReviewFiles';
import type { ReviewFile } from '../lib/elsewhere-in-review';

const file = (name: string, open: ReviewFile['open'], folder?: string): ReviewFile => ({
  path: `/r/${folder ? `${folder}/` : ''}${name}`,
  name,
  open,
  folder,
});
const FILES = [
  file('spec.md', 1),
  file('plan.md', 2, 'north'),
  file('notes.md', 0),
  file('shut.md', 'closed'),
  file('bad.md', 'unread'),
];

/** jsdom has no layout: `room` is what the slot has past its gap, `list` what the files take. */
function layout(room: number, list: number) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room + 8);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(list);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAID = [
  'spec.md, 1 open comment',
  'plan.md in north, 2 open comments',
  'notes.md, no open comments',
  'shut.md, tab closed',
  'bad.md, could not be read',
];
const names = (els: HTMLElement[]) => els.map((el) => el.getAttribute('aria-label'));
const menuButton = () => screen.queryByRole('button', { name: 'Review files (5)' });

describe('ReviewFiles', () => {
  it('lists each file with its open comments, marks the one on screen, and goes to one', () => {
    layout(600, 400);
    const onOpen = vi.fn();
    render(<ReviewFiles files={FILES} activeFilePath="/r/spec.md" onOpen={onOpen} />);
    const buttons = screen.getAllByRole('button');
    expect(names(buttons)).toEqual(SAID);
    expect(buttons.map((b) => b.textContent)).toEqual([
      'spec.md1',
      'plan.mdnorth2',
      'notes.md',
      'shut.md',
      'bad.md',
    ]);
    expect(buttons.filter((b) => b.getAttribute('aria-current'))).toEqual([buttons[0]]);
    expect(buttons[0].title).toBe('/r/spec.md\n1 open comment');
    fireEvent.click(buttons[3]);
    expect(onOpen).toHaveBeenCalledWith('/r/shut.md');
  });

  it('marks none while the file on screen is not one of them', () => {
    layout(600, 400);
    render(<ReviewFiles files={FILES} activeFilePath="/other.md" onOpen={vi.fn()} />);
    expect(document.querySelector('[aria-current]')).toBeNull();
  });

  it('becomes one button with a menu when the list does not fit', () => {
    layout(300, 400);
    const onOpen = vi.fn();
    const onMenuOpenChange = vi.fn();
    render(
      <ReviewFiles
        files={FILES}
        activeFilePath="/r/spec.md"
        onOpen={onOpen}
        onMenuOpenChange={onMenuOpenChange}
      />,
    );
    expect(menuButton()).toHaveTextContent('Review files (5)');
    fireEvent.click(menuButton()!);
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(true);
    const items = screen.getAllByRole('menuitem');
    expect(names(items)).toEqual(SAID);
    expect(items[0]).toHaveAttribute('aria-current', 'true');
    expect(items[3]).toHaveTextContent('Tab closed');
    fireEvent.click(items[1]);
    expect(onOpen).toHaveBeenCalledWith('/r/north/plan.md');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('works from the keyboard: focus goes in, moves with the arrows, and comes back', () => {
    layout(300, 400);
    render(<ReviewFiles files={FILES} activeFilePath="/r/notes.md" onOpen={vi.fn()} />);
    const open = () => fireEvent.click(menuButton()!, { detail: 0 });
    open();
    const items = screen.getAllByRole('menuitem');
    // From the file on screen.
    expect(items[2]).toHaveFocus();
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    press('ArrowDown');
    expect(items[3]).toHaveFocus();
    press('End');
    press('ArrowDown');
    expect(items[0]).toHaveFocus();
    press('ArrowUp');
    expect(items[4]).toHaveFocus();
    press('Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(menuButton()).toHaveFocus();
    open();
    fireEvent.click(screen.getAllByRole('menuitem')[0]);
    expect(menuButton()).toHaveFocus();
  });

  it('does not put the focus in the menu when it is opened with the mouse', () => {
    layout(300, 400);
    render(<ReviewFiles files={FILES} activeFilePath={null} onOpen={vi.fn()} />);
    fireEvent.click(menuButton()!, { detail: 1 });
    expect(screen.getByRole('menu')).not.toContainElement(document.activeElement as HTMLElement);
  });

  it('shortens the button with little room, and goes without it with none', () => {
    layout(90, 400);
    const view = render(<ReviewFiles files={FILES} activeFilePath={null} onOpen={vi.fn()} />);
    expect(menuButton()).toHaveTextContent(/^Files \(5\)$/);
    view.unmount();
    layout(0, 400);
    render(<ReviewFiles files={FILES} activeFilePath={null} onOpen={vi.fn()} />);
    expect(menuButton()).toBeNull();
  });

  it('takes no clicks while inert', () => {
    layout(600, 400);
    const onOpen = vi.fn();
    render(<ReviewFiles files={FILES} activeFilePath={null} onOpen={onOpen} inert />);
    fireEvent.click(screen.getByRole('button', { name: SAID[0] }));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('keeps the list while nothing is laid out yet', () => {
    layout(0, 0);
    render(<ReviewFiles files={FILES} activeFilePath={null} onOpen={vi.fn()} />);
    expect(screen.getAllByRole('button')).toHaveLength(5);
    expect(menuButton()).toBeNull();
  });
});
