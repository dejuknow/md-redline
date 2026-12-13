// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { DocStrip } from './DocStrip';
import { getPrimaryModifierLabel } from '../lib/platform';

// jsdom has no layout, so the strip's measured width is driven directly.
let measuredWidth = 1000;
vi.mock('../hooks/useElementNarrowerThan', () => ({
  useElementNarrowerThan: (_ref: unknown, px: number) => measuredWidth > 0 && measuredWidth < px,
}));

const mod = getPrimaryModifierLabel();

beforeEach(() => {
  measuredWidth = 1000;
});
afterEach(cleanup);

function renderStrip(overrides: Partial<React.ComponentProps<typeof DocStrip>> = {}) {
  const props: React.ComponentProps<typeof DocStrip> = {
    tabs: <div data-testid="tabs-slot">tabs</div>,
    viewMode: 'rendered',
    onViewModeChange: vi.fn(),
    hasDiffSnapshot: true,
    diffEnabled: false,
    diffChunkCount: 0,
    onDiffToggle: vi.fn(),
    searchActive: false,
    onSearch: vi.fn(),
    onCopyDocument: vi.fn(),
    copyFeedback: false,
    comments: <button type="button" data-testid="comments-slot" />,
    ...overrides,
  };
  return { props, ...render(<DocStrip {...props} />) };
}

describe('DocStrip', () => {
  it('carries data-doc-strip on its root and renders the tabs slot', () => {
    const { container } = renderStrip();
    const root = container.firstElementChild as HTMLElement;
    expect(root.hasAttribute('data-doc-strip')).toBe(true);
    expect(within(root).getByTestId('tabs-slot')).toBeTruthy();
  });

  it('shows no document controls with no file open, only the tabs slot', () => {
    renderStrip({ hasDocument: false });
    expect(document.querySelector('[data-doc-strip]')).toBeTruthy();
    expect(screen.queryByTestId('panel-toolbar')).toBeNull();
  });

  it('the View menu switches views, titled "View raw markdown" in rendered mode and "Switch to rendered view" in raw mode', () => {
    const onViewModeChange = vi.fn();
    const { rerender, props } = renderStrip({ onViewModeChange });
    expect(screen.queryByTitle('View raw markdown')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View options' }));
    fireEvent.click(within(screen.getByRole('menu')).getByTitle('View raw markdown'));
    expect(onViewModeChange).toHaveBeenCalledWith('raw');

    rerender(<DocStrip {...props} viewMode="raw" />);
    fireEvent.click(screen.getByRole('button', { name: 'View options' }));
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByTitle('View raw markdown')).toBeNull();
    fireEvent.click(within(menu).getByTitle('Switch to rendered view'));
    expect(onViewModeChange).toHaveBeenLastCalledWith('rendered');
  });

  it('Diff lives in the strip\'s menu, titled "Show diff" / "Hide diff" and disabled without a snapshot', () => {
    const onDiffToggle = vi.fn();
    const { rerender, props } = renderStrip({ onDiffToggle });
    const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'View options' }));
    openMenu();
    const show = within(screen.getByRole('menu')).getByTitle('Show diff') as HTMLButtonElement;
    expect(show.disabled).toBe(false);
    expect(show.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(show);
    expect(onDiffToggle).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();

    rerender(<DocStrip {...props} diffEnabled diffChunkCount={3} />);
    openMenu();
    const hide = within(screen.getByRole('menu')).getByTitle('Hide diff');
    expect(hide.getAttribute('aria-checked')).toBe('true');
    expect(within(hide).getByText('3')).toBeTruthy();
    openMenu();

    rerender(<DocStrip {...props} hasDiffSnapshot={false} />);
    openMenu();
    const disabled = screen.getByTitle(
      'Show diff. Available after a handoff, or once an agent saves a copy before editing.',
    ) as HTMLButtonElement;
    expect(disabled.disabled).toBe(true);
  });

  it('search button has aria-label and title "Find in document (⌘+F)"', () => {
    const onSearch = vi.fn();
    renderStrip({ onSearch });
    const label = `Find in document (${mod}+F)`;
    const btn = screen.getByTitle(label);
    expect(btn.getAttribute('aria-label')).toBe(label);
    fireEvent.click(btn);
    expect(onSearch).toHaveBeenCalledTimes(1);
  });

  it('copy keeps data-testid "copy-button", is its own button and titles "Copied!" while copyFeedback', () => {
    const onCopyDocument = vi.fn();
    const { rerender, props } = renderStrip({ onCopyDocument });
    const copy = screen.getByTestId('copy-button');
    expect(copy.getAttribute('role')).toBeNull();
    expect(copy.closest('[role="menu"]')).toBeNull();
    expect(copy.getAttribute('title')).toBe('Copy document (comment markers stripped)');
    expect(copy.getAttribute('aria-label')).toBe('Copy document without comment markers');
    fireEvent.click(copy);
    // App confirms with a toast that says what was copied.
    expect(onCopyDocument).toHaveBeenCalledWith(true);

    rerender(<DocStrip {...props} copyFeedback />);
    expect(screen.getByTestId('copy-button').getAttribute('title')).toBe('Copied!');
  });

  it('renders the comments button, then Hand off last, in the controls group', () => {
    renderStrip({ handOff: <button type="button" data-testid="handoff-slot" /> });
    const group = screen.getByTestId('panel-toolbar');
    const comments = within(group).getByTestId('comments-slot');
    const handOff = within(group).getByTestId('handoff-slot');
    expect(
      comments.compareDocumentPosition(handOff) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(group.lastElementChild?.contains(handOff)).toBe(true);
  });

  it('the controls group carries data-testid "panel-toolbar"', () => {
    renderStrip();
    const group = screen.getByTestId('panel-toolbar');
    expect(within(group).getByRole('button', { name: 'View options' })).toBeTruthy();
  });

  it('when its measured width is under 600px, view and diff sit behind a "View" menu button (aria-label "View options") and search, copy and comments stay visible', () => {
    measuredWidth = 599;
    renderStrip();
    expect(screen.queryByTitle('View raw markdown')).toBeNull();
    expect(screen.queryByTitle('Show diff')).toBeNull();
    expect(screen.getByTestId('copy-button')).toBeTruthy();
    expect(screen.getByTitle(`Find in document (${mod}+F)`)).toBeTruthy();
    expect(screen.getByTestId('comments-slot')).toBeTruthy();

    const viewBtn = screen.getByLabelText('View options');
    expect(viewBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(viewBtn);
    expect(viewBtn.getAttribute('aria-expanded')).toBe('true');
    const menu = screen.getByRole('menu');
    expect(within(menu).getByTitle('View raw markdown')).toBeTruthy();
    expect(within(menu).getByTitle('Show diff')).toBeTruthy();
    expect(within(menu).queryByTestId('copy-button')).toBeNull();
  });

  it('Escape closes the View menu and goes no further, so the find bar stays open', () => {
    measuredWidth = 599;
    renderStrip();
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    try {
      const viewBtn = screen.getByRole('button', { name: 'View options' });
      fireEvent.click(viewBtn);
      expect(screen.getByRole('menu')).toBeTruthy();
      fireEvent.keyDown(viewBtn, { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(outer).not.toHaveBeenCalled();

      // Closed, the menu no longer claims the key.
      fireEvent.keyDown(viewBtn, { key: 'Escape' });
      expect(outer).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', outer);
    }
  });

  describe('View menu keyboard', () => {
    const viewBtn = () => screen.getByRole('button', { name: 'View options' });
    const items = () =>
      Array.from(
        screen.getByRole('menu').querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'),
      ).filter((el) => !el.disabled);
    // Enter on a button fires its click after the keydown.
    const openByKeyboard = () => {
      viewBtn().focus();
      fireEvent.keyDown(viewBtn(), { key: 'Enter' });
      fireEvent.click(viewBtn());
    };

    it('opening by keyboard focuses the first item; arrows move with wrap; Home and End jump', () => {
      renderStrip();
      openByKeyboard();
      const all = items();
      expect(all.map((el) => el.getAttribute('aria-label'))).toEqual([
        'Rendered view',
        'View raw markdown',
        'Show diff',
      ]);
      expect(document.activeElement).toBe(all[0]);
      const menu = screen.getByRole('menu');
      fireEvent.keyDown(menu, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(all[1]);
      fireEvent.keyDown(menu, { key: 'ArrowUp' });
      fireEvent.keyDown(menu, { key: 'ArrowUp' });
      expect(document.activeElement).toBe(all[2]);
      fireEvent.keyDown(menu, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(all[0]);
      fireEvent.keyDown(menu, { key: 'End' });
      expect(document.activeElement).toBe(all[2]);
      fireEvent.keyDown(menu, { key: 'Home' });
      expect(document.activeElement).toBe(all[0]);
    });

    it('skips a disabled item', () => {
      renderStrip({ hasDiffSnapshot: false });
      openByKeyboard();
      // Up from the first item wraps past the disabled Show diff at the end.
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowUp' });
      expect(document.activeElement?.getAttribute('aria-label')).toBe('View raw markdown');
    });

    it('ArrowDown on the button opens on the first item, ArrowUp on the last', () => {
      renderStrip();
      fireEvent.keyDown(viewBtn(), { key: 'ArrowDown' });
      expect(document.activeElement).toBe(items()[0]);
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      fireEvent.keyDown(viewBtn(), { key: 'ArrowUp' });
      const all = items();
      expect(document.activeElement).toBe(all[all.length - 1]);
    });

    it('Escape closes and focuses the button', () => {
      renderStrip();
      openByKeyboard();
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(viewBtn());
    });

    it('choosing an item closes the menu and focuses the button', () => {
      const onViewModeChange = vi.fn();
      renderStrip({ onViewModeChange });
      openByKeyboard();
      fireEvent.click(items()[1]);
      expect(onViewModeChange).toHaveBeenCalledWith('raw');
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(viewBtn());
    });

    it('Tab closes the menu, leaving focus on the button to move on from', () => {
      renderStrip();
      openByKeyboard();
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(viewBtn());
    });
    it('a mouse open and pick leave the focus where it was, such as in a comment box', () => {
      const onViewModeChange = vi.fn();
      renderStrip({ onViewModeChange });
      const box = document.createElement('textarea');
      document.body.appendChild(box);
      try {
        box.focus();
        fireEvent.click(viewBtn());
        expect(document.activeElement).toBe(box);
        fireEvent.click(items()[1]);
        expect(onViewModeChange).toHaveBeenCalledWith('raw');
        expect(screen.queryByRole('menu')).toBeNull();
        expect(document.activeElement).toBe(box);
      } finally {
        box.remove();
      }
    });
  });

  it('closes the View menu when focus moves outside it, as when the palette opens', () => {
    measuredWidth = 599;
    renderStrip();
    fireEvent.click(screen.getByRole('button', { name: 'View options' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    const input = document.createElement('input');
    document.body.appendChild(input);
    try {
      fireEvent.focusIn(input);
      expect(screen.queryByRole('menu')).toBeNull();
    } finally {
      input.remove();
    }
  });

  it('leaves Escape to another overlay that is open, such as the command palette', () => {
    measuredWidth = 599;
    renderStrip();
    const palette = document.createElement('div');
    palette.setAttribute('data-overlay', '');
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    try {
      fireEvent.click(screen.getByRole('button', { name: 'View options' }));
      document.body.appendChild(palette);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      // The palette's own listener gets the key.
      expect(outer).toHaveBeenCalledTimes(1);
    } finally {
      palette.remove();
      document.removeEventListener('keydown', outer);
    }
  });

  it('the diff pending dot is neutral, not crimson', () => {
    renderStrip({ diffPending: true });
    const dot = screen
      .getByRole('button', { name: 'View options' })
      .querySelector('.animate-pulse');
    expect(dot).toBeTruthy();
    expect(dot!.className).not.toContain('bg-primary');
  });

  it('at 600px or more the view switch is in the menu too, behind an icon of the current view', () => {
    measuredWidth = 600;
    renderStrip();
    expect(screen.queryByTitle('View raw markdown')).toBeNull();
    const viewBtn = screen.getByRole('button', { name: 'View options' });
    expect(viewBtn.textContent).not.toContain('View');
    fireEvent.click(viewBtn);
    const menu = screen.getByRole('menu');
    expect(within(menu).getByTitle('View raw markdown')).toBeTruthy();
    expect(within(menu).getByTitle('Show diff')).toBeTruthy();
    expect(within(menu).queryByTestId('copy-button')).toBeNull();
  });

  it('puts Critique between the comments button and Hand off, labelled, with its count and its title', () => {
    renderStrip({
      onCritique: vi.fn(),
      critiqueTitle: 'Resume 3 decisions left for later',
      critiqueCount: 3,
      handOff: <button type="button" data-testid="handoff-slot" />,
    });
    const critique = screen.getByRole('button', { name: /^Critique/ });
    expect(critique.getAttribute('title')).toBe('Resume 3 decisions left for later');
    const comments = screen.getByTestId('comments-slot');
    const handOff = screen.getByTestId('handoff-slot');
    expect(
      comments.compareDocumentPosition(critique) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      critique.compareDocumentPosition(handOff) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(critique.textContent).toBe('Critique3');
  });

  it('under 600px Critique and Hand off fold to icons, their words kept for screen readers', () => {
    const handOff = (
      <button type="button" data-testid="handoff-slot">
        <span data-agent-label>Hand off</span>
      </button>
    );
    const { props, rerender } = renderStrip({ onCritique: vi.fn(), handOff });
    const group = () => screen.getByRole('button', { name: /^Critique/ }).parentElement!;
    expect(group().className).not.toMatch(/sr-only/);
    measuredWidth = 599;
    rerender(<DocStrip {...props} />);
    expect(group().className).toContain('[&_[data-agent-label]]:sr-only');
    expect(group().contains(screen.getByTestId('handoff-slot'))).toBe(true);
    expect(screen.getByRole('button', { name: 'Hand off' })).toBeTruthy();
  });

  it('focus mode: "Exit focus" sits at the end of the strip, with no file open too', () => {
    const onExitFocus = vi.fn();
    const { props, rerender } = renderStrip({ onExitFocus });
    expect(document.querySelector('[data-focus-chip]')).toBeNull();
    rerender(<DocStrip {...props} focusMode hasDocument={false} />);
    const exit = screen.getByRole('button', { name: 'Exit focus' });
    expect(exit.hasAttribute('data-focus-chip')).toBe(true);
    expect(exit.getAttribute('title')).toBe('Exit focus mode');
    fireEvent.click(exit);
    expect(onExitFocus).toHaveBeenCalledTimes(1);
  });
});

describe('DocStrip edit toggle', () => {
  const toggle = () => screen.getByTestId('live-edit-toggle');

  it('reads "Edit" in reading and "Done" while editing, with names that hold the word', () => {
    const onLiveEditToggle = vi.fn();
    const { props, rerender } = renderStrip({ onLiveEditToggle });
    expect(toggle().textContent).toBe('Edit');
    expect(toggle().getAttribute('aria-label')).toBe('Edit document');
    expect(toggle().hasAttribute('aria-pressed')).toBe(false);
    expect(toggle().getAttribute('title')).toBe(`Edit document (${mod}+Shift+E)`);
    fireEvent.click(toggle());
    expect(onLiveEditToggle).toHaveBeenCalledTimes(1);
    rerender(<DocStrip {...props} liveEdit />);
    expect(toggle().textContent).toBe('Done');
    expect(toggle().getAttribute('aria-label')).toBe('Done editing');
    expect(toggle().className).toContain('bg-tint');
    expect(toggle().className).not.toMatch(/bg-primary/);
  });

  it('Edit is enabled in the raw view and reads Done while editing there', () => {
    const onLiveEditToggle = vi.fn();
    const { props, rerender } = renderStrip({ onLiveEditToggle, viewMode: 'raw' });
    expect((toggle() as HTMLButtonElement).disabled).toBe(false);
    expect(toggle().textContent).toBe('Edit');
    expect(toggle().getAttribute('title')).toBe(`Edit document (${mod}+Shift+E)`);
    fireEvent.click(toggle());
    expect(onLiveEditToggle).toHaveBeenCalledTimes(1);
    rerender(<DocStrip {...props} liveEdit editSaveState="saving" />);
    expect(toggle().textContent).toBe('Done');
    expect(toggle().getAttribute('aria-label')).toBe('Done editing');
    expect(toggle().getAttribute('title')).toBe(`Done editing (${mod}+Shift+E)`);
    expect(screen.getByTestId('save-state').getAttribute('data-state')).toBe('saving');
  });

  it('keeps an upstream reason in the raw view', () => {
    renderStrip({ onLiveEditToggle: vi.fn(), viewMode: 'raw', liveEditDisabledReason: 'Busy' });
    expect((toggle() as HTMLButtonElement).disabled).toBe(true);
    expect(toggle().getAttribute('title')).toBe('Busy');
  });

  it('diff toggle is disabled with the unavailable reason', () => {
    const onDiffToggle = vi.fn();
    // The host passes the drawn state: the diff stays on behind raw editing,
    // but nothing is drawn, so the item reads as off.
    renderStrip({
      onDiffToggle,
      viewMode: 'raw',
      diffEnabled: false,
      diffUnavailableReason: "Diff isn't shown while editing in Raw view",
    });
    fireEvent.click(screen.getByRole('button', { name: 'View options' }));
    const item = within(screen.getByRole('menu')).getByTitle(
      "Diff isn't shown while editing in Raw view",
    ) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    expect(item.getAttribute('aria-checked')).toBe('false');
    expect(item.textContent).toContain('Show diff');
    fireEvent.click(item);
    expect(onDiffToggle).not.toHaveBeenCalled();
  });

  it('keeps the save slot left of the toggle in both states, with a clock, a check or nothing', () => {
    const { props, rerender } = renderStrip({ onLiveEditToggle: vi.fn(), editSaveState: 'saving' });
    // Reserved while reading too, so entering edit mode adds no width; empty
    // there whatever a stale save state says.
    expect(screen.getByTestId('save-state').getAttribute('data-state')).toBe('idle');
    expect(screen.getByTestId('save-state').querySelector('svg')).toBeNull();
    expect(screen.queryByTestId('save-state')!.nextElementSibling).toBe(toggle());
    rerender(<DocStrip {...props} liveEdit editSaveState={null} />);
    const slot = screen.getByTestId('save-state');
    expect(slot.getAttribute('data-state')).toBe('idle');
    expect(slot.querySelector('svg')).toBeNull();
    expect(slot.nextElementSibling).toBe(toggle());
    rerender(<DocStrip {...props} liveEdit editSaveState="saving" />);
    expect(screen.getByTestId('save-state').getAttribute('title')).toBe('Saving…');
    expect(screen.getByTestId('save-state').querySelector('circle')).toBeTruthy();
    rerender(<DocStrip {...props} liveEdit editSaveState="saved" />);
    expect(screen.getByTestId('save-state').getAttribute('title')).toBe('Saved');
    expect(screen.getByTestId('save-state').querySelector('circle')).toBeNull();
  });

  it('keeps a failed save in the slot in or out of edit mode, as a button that shows the notice', () => {
    const onShowSaveFailure = vi.fn();
    const { props, rerender } = renderStrip({
      onLiveEditToggle: vi.fn(),
      editSaveState: 'failed',
      onShowSaveFailure,
    });
    const reading = screen.getByTestId('save-state');
    expect(reading.tagName).toBe('BUTTON');
    expect(reading.getAttribute('data-state')).toBe('failed');
    expect(reading.getAttribute('aria-label')).toBe("Couldn't save. Show details");
    expect(reading.nextElementSibling).toBe(toggle());
    fireEvent.click(reading);
    expect(onShowSaveFailure).toHaveBeenCalledTimes(1);
    rerender(<DocStrip {...props} liveEdit editSaveState="failed" />);
    expect(screen.getByTestId('save-state').getAttribute('data-state')).toBe('failed');
    expect(screen.getByTestId('save-status').textContent).toBe("Couldn't save");
    expect((toggle() as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the failed icon with editing off too, the only way back to a dismissed notice', () => {
    const onShowSaveFailure = vi.fn();
    renderStrip({ editSaveState: 'failed', onShowSaveFailure });
    expect(screen.queryByTestId('live-edit-toggle')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "Couldn't save. Show details" }));
    expect(onShowSaveFailure).toHaveBeenCalledTimes(1);
  });

  it('says the save state in a live region that is there before it speaks', () => {
    const { props, rerender } = renderStrip({ onLiveEditToggle: vi.fn() });
    const live = screen.getByTestId('save-status');
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(live.textContent).toBe('');
    rerender(<DocStrip {...props} liveEdit editSaveState="saving" />);
    expect(screen.getByTestId('save-status')).toBe(live);
    expect(live.textContent).toBe('Saving…');
    rerender(<DocStrip {...props} liveEdit editSaveState="saved" />);
    expect(live.textContent).toBe('Saved');
  });
});
