// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { NoFileOpen } from './NoFileOpen';
import type { RecentFile } from '../hooks/useRecentFiles';
import type { FavoriteFile } from '../hooks/useFavoriteFiles';

afterEach(cleanup);

const RECENT: RecentFile[] = [
  { path: '/docs/alpha.md', name: 'alpha.md', openedAt: '2026-12-15T10:00:00Z' },
  { path: '/docs/beta.md', name: 'beta.md', openedAt: '2026-12-15T09:00:00Z' },
];
const FAVORITES: FavoriteFile[] = [{ path: '/docs/gamma.md', name: 'gamma.md' }];

function renderCard(
  favorites: FavoriteFile[],
  recent: RecentFile[],
  canonicalFavoritePath?: (path: string) => string,
) {
  const onToggleFavorite = vi.fn();
  const element = (pf: FavoriteFile[], rf: RecentFile[]) => (
    <NoFileOpen
      favoriteFiles={pf}
      canonicalFavoritePath={canonicalFavoritePath}
      recentFiles={rf}
      explorerShown={false}
      onOpenPicker={() => {}}
      onOpenRecent={() => {}}
      onToggleFavorite={onToggleFavorite}
      onRemoveRecent={() => {}}
      onClearRecent={() => {}}
      onOpenPalette={() => {}}
      onOpenShortcuts={() => {}}
    />
  );
  const utils = render(element(favorites, recent));
  return {
    ...utils,
    onToggleFavorite,
    rerenderWith: (
      pf: FavoriteFile[],
      rf: RecentFile[],
      canonical: ((path: string) => string) | undefined = canonicalFavoritePath,
    ) => {
      canonicalFavoritePath = canonical;
      utils.rerender(element(pf, rf));
    },
  };
}

describe('NoFileOpen favorites', () => {
  it('renders the Favorites section above Recent', () => {
    const { container } = renderCard(FAVORITES, RECENT);
    const text = container.textContent ?? '';
    const favoritesAt = text.indexOf('Favorites');
    const recentAt = text.indexOf('Recent');
    expect(favoritesAt).toBeGreaterThanOrEqual(0);
    expect(recentAt).toBeGreaterThan(favoritesAt);
    expect(text.indexOf('gamma.md')).toBeGreaterThan(favoritesAt);
    expect(text.indexOf('gamma.md')).toBeLessThan(recentAt);
    expect(text.indexOf('alpha.md')).toBeGreaterThan(recentAt);
  });

  it('has no Favorites section when nothing is favorited', () => {
    const { queryByText } = renderCard([], RECENT);
    expect(queryByText('Favorites')).toBeNull();
  });

  it('keeps focus on a file added under another spelling of its path', () => {
    const canonical = (p: string) => (p === '/docs/alpha.md' ? '/real/alpha.md' : p);
    const { getByRole, rerenderWith } = renderCard([], RECENT, canonical);
    const addButton = getByRole('button', { name: 'Add alpha.md to Favorites' });
    addButton.focus();
    fireEvent.click(addButton, { detail: 0 });
    rerenderWith([{ path: '/real/alpha.md', name: 'alpha.md' }], RECENT.slice(1));
    expect(document.activeElement).toBe(
      getByRole('button', { name: 'Remove alpha.md from Favorites' }),
    );
  });

  it('moves focus to the same file Remove from Favorites button after a keyboard add', () => {
    const { getByRole, rerenderWith, onToggleFavorite } = renderCard([], RECENT);
    const addButton = getByRole('button', { name: 'Add alpha.md to Favorites' });
    addButton.focus();
    fireEvent.click(addButton, { detail: 0 });
    expect(onToggleFavorite).toHaveBeenCalledWith('/docs/alpha.md');
    rerenderWith([{ path: '/docs/alpha.md', name: 'alpha.md' }], RECENT.slice(1));
    expect(document.activeElement).toBe(
      getByRole('button', { name: 'Remove alpha.md from Favorites' }),
    );
  });

  it('moves focus to the Add to Favorites button after a keyboard remove', () => {
    const { getByRole, rerenderWith } = renderCard(FAVORITES, RECENT);
    const removeButton = getByRole('button', { name: 'Remove gamma.md from Favorites' });
    removeButton.focus();
    fireEvent.click(removeButton, { detail: 0 });
    rerenderWith([], [{ path: '/docs/gamma.md', name: 'gamma.md', openedAt: '' }, ...RECENT]);
    expect(document.activeElement).toBe(getByRole('button', { name: 'Add gamma.md to Favorites' }));
  });

  // React runs an effect it still owes for the render before a click after the
  // click handler, with the lists from before the change. Here a new
  // canonicalFavoritePath (one of the effect's deps) makes the effect run
  // with those same lists.
  it('waits for the change to land before moving focus after a keyboard remove', () => {
    const { getByRole, rerenderWith } = renderCard(FAVORITES, RECENT, (p) => p);
    const removeButton = getByRole('button', { name: 'Remove gamma.md from Favorites' });
    removeButton.focus();
    fireEvent.click(removeButton, { detail: 0 });
    rerenderWith(FAVORITES, RECENT, (p) => p);
    rerenderWith([], [{ path: '/docs/gamma.md', name: 'gamma.md', openedAt: '' }, ...RECENT]);
    expect(document.activeElement).toBe(getByRole('button', { name: 'Add gamma.md to Favorites' }));
  });

  it('falls back to Open file when the file is gone after a keyboard toggle', () => {
    const { getByRole, getByTestId, rerenderWith } = renderCard([], RECENT);
    const addButton = getByRole('button', { name: 'Add alpha.md to Favorites' });
    addButton.focus();
    fireEvent.click(addButton, { detail: 0 });
    rerenderWith([], RECENT.slice(1));
    expect(document.activeElement).toBe(getByTestId('no-file-open-button'));
  });

  it('a mouse click leaves focus alone', () => {
    const { getByRole, rerenderWith } = renderCard([], RECENT);
    const addButton = getByRole('button', { name: 'Add alpha.md to Favorites' });
    addButton.focus();
    fireEvent.click(addButton, { detail: 1 });
    rerenderWith([{ path: '/docs/alpha.md', name: 'alpha.md' }], RECENT.slice(1));
    expect(document.activeElement).not.toBe(
      getByRole('button', { name: 'Remove alpha.md from Favorites' }),
    );
  });
});
