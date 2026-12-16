// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { NoFileOpen } from './NoFileOpen';
import type { RecentFile } from '../hooks/useRecentFiles';
import type { PinnedFile } from '../hooks/usePinnedFiles';

afterEach(cleanup);

const RECENT: RecentFile[] = [
  { path: '/docs/alpha.md', name: 'alpha.md', openedAt: '2026-12-15T10:00:00Z' },
  { path: '/docs/beta.md', name: 'beta.md', openedAt: '2026-12-15T09:00:00Z' },
];
const PINNED: PinnedFile[] = [{ path: '/docs/gamma.md', name: 'gamma.md' }];

function renderCard(
  pinned: PinnedFile[],
  recent: RecentFile[],
  canonicalPinPath?: (path: string) => string,
) {
  const onTogglePin = vi.fn();
  const element = (pf: PinnedFile[], rf: RecentFile[]) => (
    <NoFileOpen
      pinnedFiles={pf}
      canonicalPinPath={canonicalPinPath}
      recentFiles={rf}
      explorerShown={false}
      onOpenPicker={() => {}}
      onOpenRecent={() => {}}
      onTogglePin={onTogglePin}
      onRemoveRecent={() => {}}
      onClearRecent={() => {}}
      onOpenPalette={() => {}}
      onOpenShortcuts={() => {}}
    />
  );
  const utils = render(element(pinned, recent));
  return {
    ...utils,
    onTogglePin,
    rerenderWith: (pf: PinnedFile[], rf: RecentFile[]) => utils.rerender(element(pf, rf)),
  };
}

describe('NoFileOpen pinned files', () => {
  it('renders the Pinned section above Recent', () => {
    const { container } = renderCard(PINNED, RECENT);
    const text = container.textContent ?? '';
    const pinnedAt = text.indexOf('Pinned');
    const recentAt = text.indexOf('Recent');
    expect(pinnedAt).toBeGreaterThanOrEqual(0);
    expect(recentAt).toBeGreaterThan(pinnedAt);
    expect(text.indexOf('gamma.md')).toBeGreaterThan(pinnedAt);
    expect(text.indexOf('gamma.md')).toBeLessThan(recentAt);
    expect(text.indexOf('alpha.md')).toBeGreaterThan(recentAt);
  });

  it('has no Pinned section when nothing is pinned', () => {
    const { queryByText } = renderCard([], RECENT);
    expect(queryByText('Pinned')).toBeNull();
  });

  it('keeps focus on a file pinned under another spelling of its path', () => {
    const canonical = (p: string) => (p === '/docs/alpha.md' ? '/real/alpha.md' : p);
    const { getByRole, rerenderWith } = renderCard([], RECENT, canonical);
    const pin = getByRole('button', { name: 'Pin alpha.md' });
    pin.focus();
    fireEvent.click(pin, { detail: 0 });
    rerenderWith([{ path: '/real/alpha.md', name: 'alpha.md' }], RECENT.slice(1));
    expect(document.activeElement).toBe(getByRole('button', { name: 'Unpin alpha.md' }));
  });

  it('moves focus to the same file Unpin button after a keyboard pin', () => {
    const { getByRole, rerenderWith, onTogglePin } = renderCard([], RECENT);
    const pin = getByRole('button', { name: 'Pin alpha.md' });
    pin.focus();
    fireEvent.click(pin, { detail: 0 });
    expect(onTogglePin).toHaveBeenCalledWith('/docs/alpha.md');
    rerenderWith([{ path: '/docs/alpha.md', name: 'alpha.md' }], RECENT.slice(1));
    expect(document.activeElement).toBe(getByRole('button', { name: 'Unpin alpha.md' }));
  });

  it('moves focus to the Pin button after a keyboard unpin', () => {
    const { getByRole, rerenderWith } = renderCard(PINNED, RECENT);
    const unpin = getByRole('button', { name: 'Unpin gamma.md' });
    unpin.focus();
    fireEvent.click(unpin, { detail: 0 });
    rerenderWith([], [{ path: '/docs/gamma.md', name: 'gamma.md', openedAt: '' }, ...RECENT]);
    expect(document.activeElement).toBe(getByRole('button', { name: 'Pin gamma.md' }));
  });

  it('falls back to Open file when the file is gone after a keyboard toggle', () => {
    const { getByRole, getByTestId, rerenderWith } = renderCard([], RECENT);
    const pin = getByRole('button', { name: 'Pin alpha.md' });
    pin.focus();
    fireEvent.click(pin, { detail: 0 });
    rerenderWith([], RECENT.slice(1));
    expect(document.activeElement).toBe(getByTestId('no-file-open-button'));
  });

  it('a mouse click leaves focus alone', () => {
    const { getByRole, rerenderWith } = renderCard([], RECENT);
    const pin = getByRole('button', { name: 'Pin alpha.md' });
    pin.focus();
    fireEvent.click(pin, { detail: 1 });
    rerenderWith([{ path: '/docs/alpha.md', name: 'alpha.md' }], RECENT.slice(1));
    expect(document.activeElement).not.toBe(getByRole('button', { name: 'Unpin alpha.md' }));
  });
});
