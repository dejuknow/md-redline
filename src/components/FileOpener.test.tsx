// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { FileOpener } from './FileOpener';
import type { RecentFile } from '../hooks/useRecentFiles';
import type { PinnedFile } from '../hooks/usePinnedFiles';
import { classifyTypedPath } from '../lib/pick-folder';

vi.mock('../lib/pick-folder', () => ({ classifyTypedPath: vi.fn() }));
const platform = vi.hoisted(() => ({ apple: true }));
vi.mock('../lib/platform', () => ({ isApplePlatform: () => platform.apple }));
const classify = vi.mocked(classifyTypedPath);

const RECENT: RecentFile[] = [
  { path: '/docs/alpha-plan.md', name: 'alpha-plan.md', openedAt: '2026-11-25T10:00:00Z' },
  { path: '/docs/beta-notes.md', name: 'beta-notes.md', openedAt: '2026-11-25T09:00:00Z' },
  { path: '/docs/alpha-review.md', name: 'alpha-review.md', openedAt: '2026-11-25T08:00:00Z' },
];

function setup(
  respond?: () => Promise<Response>,
  hostPlatform?: string | null,
  pinned: PinnedFile[] = [],
) {
  const onTogglePin = vi.fn();
  const onOpenFile = vi.fn();
  const onOpenFolder = vi.fn();
  const onOpenFolderPath = vi.fn();
  const onClose = vi.fn();
  const onError = vi.fn();
  const onRemoveRecent = vi.fn();
  const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
    respond ?? (async () => new Response(JSON.stringify({}), { status: 200 })),
  );
  vi.stubGlobal('fetch', fetchMock);
  const utils = render(
    <FileOpener
      open
      onClose={onClose}
      onOpenFile={onOpenFile}
      onOpenFolder={onOpenFolder}
      onOpenFolderPath={onOpenFolderPath}
      pinnedFiles={pinned}
      recentFiles={RECENT}
      activeFilePath={null}
      onTogglePin={onTogglePin}
      onRemoveRecent={onRemoveRecent}
      onClearRecent={() => {}}
      onError={onError}
      hostPlatform={hostPlatform}
    />,
  );
  const input = utils.getByPlaceholderText('File path or name...');
  const type = (value: string) => fireEvent.change(input, { target: { value } });
  const press = (key: string) => fireEvent.keyDown(input, { key });
  const selectedText = () =>
    utils.container.querySelector('[data-selected="true"]')?.textContent ?? '';
  const pickerCalls = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/pick-file')).length;
  return {
    onOpenFile,
    onOpenFolder,
    onOpenFolderPath,
    onClose,
    onError,
    onRemoveRecent,
    onTogglePin,
    utils,
    input,
    type,
    press,
    selectedText,
    pickerCalls,
  };
}

beforeEach(() => {
  platform.apple = true;
  classify.mockReset();
  classify.mockResolvedValue('file');
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(cb, 0));
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('FileOpener Enter', () => {
  it('opens the best matching recent file when the query matches', () => {
    const { onOpenFile, type, press, selectedText, pickerCalls } = setup();
    type('beta');
    expect(selectedText()).toContain('beta-notes.md');
    press('Enter');
    expect(onOpenFile).toHaveBeenCalledWith('/docs/beta-notes.md');
    expect(pickerCalls()).toBe(0);
  });

  it('picks the first match in recent order when several match', () => {
    const { onOpenFile, type, press } = setup();
    type('alpha');
    press('Enter');
    expect(onOpenFile).toHaveBeenCalledWith('/docs/alpha-plan.md');
  });

  it('keeps the system picker selected with an empty query', () => {
    const { onOpenFile, press, selectedText, pickerCalls } = setup();
    expect(selectedText()).toContain('Open file…');
    press('Enter');
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(pickerCalls()).toBe(1);
  });

  it('keeps the system picker selected when nothing matches', () => {
    const { onOpenFile, type, press, selectedText, pickerCalls } = setup();
    type('zzz-nothing');
    expect(selectedText()).toContain('Open file…');
    press('Enter');
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(pickerCalls()).toBe(1);
  });

  it('opens a typed path directly even when it matches a recent file', async () => {
    const { onOpenFile, type, press, selectedText, pickerCalls } = setup();
    type('/docs/alpha');
    expect(selectedText()).toContain('Open file…');
    press('Enter');
    await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith('/docs/alpha'));
    expect(pickerCalls()).toBe(0);
  });

  it('opens a typed folder path as a folder', async () => {
    classify.mockResolvedValue('folder');
    const { onOpenFile, onOpenFolderPath, onClose, type, press } = setup();
    type('/docs/notes.md');
    press('Enter');
    await waitFor(() => expect(onOpenFolderPath).toHaveBeenCalledWith('/docs/notes.md'));
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('passes the server host platform to the classifier', async () => {
    const { type, press } = setup(undefined, 'linux');
    type('/docs/report\\.md');
    press('Enter');
    await waitFor(() => expect(classify).toHaveBeenCalled());
    expect(classify.mock.calls[0][0]).toBe('/docs/report\\.md');
    expect(classify.mock.calls[0][2]).toBe('linux');
  });

  it('judges by the host separators when the server cannot be asked', async () => {
    classify.mockRejectedValue(new Error('down'));
    const posix = setup(undefined, 'darwin');
    posix.type('/docs/report\\.md');
    posix.press('Enter');
    await waitFor(() => expect(posix.onOpenFile).toHaveBeenCalledWith('/docs/report\\.md'));
    cleanup();
    const windows = setup(undefined, 'win32');
    windows.type('/docs/report\\.md');
    windows.press('Enter');
    await waitFor(() => expect(windows.onOpenFolderPath).toHaveBeenCalledWith('/docs/report\\.md'));
    expect(windows.onOpenFile).not.toHaveBeenCalled();
  });

  it('does nothing when the classification lands after the opener closed', async () => {
    let resolve!: (v: 'folder' | 'file') => void;
    classify.mockReturnValue(new Promise((r) => (resolve = r)));
    const { onOpenFile, onOpenFolderPath, type, press, utils } = setup();
    type('/docs/x');
    press('Enter');
    utils.rerender(
      <FileOpener
        open={false}
        onClose={() => {}}
        onOpenFile={onOpenFile}
        onOpenFolder={() => {}}
        onOpenFolderPath={onOpenFolderPath}
        pinnedFiles={[]}
        recentFiles={RECENT}
        activeFilePath={null}
        onTogglePin={vi.fn()}
        onRemoveRecent={() => {}}
        onClearRecent={() => {}}
      />,
    );
    expect(classify.mock.calls[0][1]?.aborted).toBe(true);
    resolve('folder');
    await new Promise((r) => setTimeout(r, 20));
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(onOpenFolderPath).not.toHaveBeenCalled();
  });

  it('lets a newer Enter supersede an older classification', async () => {
    const resolvers: Array<(v: 'folder' | 'file') => void> = [];
    classify.mockImplementation(() => new Promise((r) => resolvers.push(r)));
    const { onOpenFile, onOpenFolderPath, type, press } = setup();
    type('/docs/a');
    press('Enter');
    type('/docs/b');
    press('Enter');
    expect(classify.mock.calls[0][1]?.aborted).toBe(true);
    resolvers[0]('folder');
    resolvers[1]('file');
    await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith('/docs/b'));
    expect(onOpenFolderPath).not.toHaveBeenCalled();
  });

  describe('a pending typed-path classification', () => {
    function pending() {
      let resolve!: (v: 'folder' | 'file') => void;
      classify.mockReturnValue(new Promise((r) => (resolve = r)));
      return (v: 'folder' | 'file') => resolve(v);
    }

    it('is dropped when the query changes', async () => {
      const settle = pending();
      const { onOpenFile, onOpenFolderPath, onClose, type, press } = setup();
      type('/docs/alpha');
      press('Enter');
      type('/docs/alpha-p');
      expect(classify.mock.calls[0][1]?.aborted).toBe(true);
      settle('folder');
      await new Promise((r) => setTimeout(r, 20));
      expect(onOpenFile).not.toHaveBeenCalled();
      expect(onOpenFolderPath).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('is dropped when the system picker row takes over', async () => {
      const settle = pending();
      const { onOpenFile, onOpenFolderPath, type, press, utils, pickerCalls } = setup();
      type('/docs/alpha');
      press('Enter');
      fireEvent.click(utils.getByText('Open file…'));
      settle('folder');
      await waitFor(() => expect(pickerCalls()).toBe(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(onOpenFile).not.toHaveBeenCalledWith('/docs/alpha');
      expect(onOpenFolderPath).not.toHaveBeenCalled();
    });

    it('is dropped when a recent file is clicked', async () => {
      const settle = pending();
      const { onOpenFile, onOpenFolderPath, type, press, utils } = setup();
      type('/docs/alpha');
      press('Enter');
      fireEvent.click(utils.getByText('alpha-plan.md'));
      expect(onOpenFile).toHaveBeenCalledTimes(1);
      expect(onOpenFile).toHaveBeenCalledWith('/docs/alpha-plan.md');
      settle('file');
      await new Promise((r) => setTimeout(r, 20));
      expect(onOpenFile).toHaveBeenCalledTimes(1);
      expect(onOpenFolderPath).not.toHaveBeenCalled();
    });
  });

  it('lets arrow keys move off the best match, and typing again re-selects it', () => {
    const { onOpenFile, type, press, selectedText } = setup();
    type('alpha');
    press('ArrowDown');
    expect(selectedText()).toContain('alpha-review.md');
    press('ArrowUp');
    press('ArrowUp');
    expect(selectedText()).toContain('Open folder');
    press('ArrowUp');
    expect(selectedText()).toContain('Open file…');
    type('alpha-');
    expect(selectedText()).toContain('alpha-plan.md');
    press('Enter');
    expect(onOpenFile).toHaveBeenCalledWith('/docs/alpha-plan.md');
  });
});

describe('FileOpener Open folder row', () => {
  it('renders second, under the system picker, and opens and closes on click', () => {
    const { utils, onOpenFolder, onClose } = setup();
    const rows = [...utils.container.querySelectorAll('button')].map((b) => b.textContent);
    expect(rows[0]).toContain('Open file…');
    expect(rows[1]).toBe('Open folder\u2026');
    fireEvent.click(utils.getByText('Open folder\u2026'));
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
  });

  it('is reached by arrows between the system row and the first recent file', () => {
    const { press, selectedText } = setup();
    press('ArrowDown');
    expect(selectedText()).toContain('Open folder');
    press('ArrowDown');
    expect(selectedText()).toContain('alpha-plan.md');
    press('ArrowUp');
    expect(selectedText()).toContain('Open folder');
  });

  it('opens the folder picker on Enter when its row is selected', () => {
    const { press, onOpenFolder } = setup();
    press('ArrowDown');
    press('Enter');
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
  });

  it('still opens the matching recent file for a name query', () => {
    const { onOpenFile, type, press } = setup();
    type('review');
    press('Enter');
    expect(onOpenFile).toHaveBeenCalledWith('/docs/alpha-review.md');
    onOpenFile.mockClear();
    type('beta');
    press('Enter');
    expect(onOpenFile).toHaveBeenCalledWith('/docs/beta-notes.md');
  });
});

describe('FileOpener system picker errors', () => {
  const REFUSAL = 'Only markdown files (.md, .markdown) are supported';

  it('closes and reports the server message when the pick is refused', async () => {
    const { press, onClose, onError, onOpenFile } = setup(
      async () => new Response(JSON.stringify({ error: REFUSAL }), { status: 400 }),
    );
    press('Enter');
    await waitFor(() => expect(onError).toHaveBeenCalledWith(REFUSAL));
    expect(onClose).toHaveBeenCalled();
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('reports the server message when the picker could not be launched (500)', async () => {
    const MSG = 'Could not open the system file picker';
    const { press, onClose, onError } = setup(
      async () => new Response(JSON.stringify({ error: MSG }), { status: 500 }),
    );
    press('Enter');
    await waitFor(() => expect(onError).toHaveBeenCalledWith(MSG));
    expect(onClose).toHaveBeenCalled();
  });

  it('closes and reports a generic message when the request fails', async () => {
    const { press, onClose, onError } = setup(async () => {
      throw new Error('network down');
    });
    press('Enter');
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Failed to open system file picker'));
    expect(onClose).toHaveBeenCalled();
  });

  it('stays silent when the user cancels the picker', async () => {
    const { press, onClose, onError, onOpenFile, pickerCalls } = setup(
      async () => new Response(JSON.stringify({ cancelled: true }), { status: 200 }),
    );
    press('Enter');
    await waitFor(() => expect(pickerCalls()).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onOpenFile).not.toHaveBeenCalled();
  });
});

describe('FileOpener remove', () => {
  it('removes a recent file without opening it', () => {
    const { onOpenFile, onRemoveRecent, utils } = setup();
    fireEvent.click(utils.getByRole('button', { name: 'Remove beta-notes.md from Recent' }));
    expect(onRemoveRecent).toHaveBeenCalledWith('/docs/beta-notes.md');
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('keeps the selection on its file when a row above it goes', () => {
    const { onRemoveRecent, utils, press, selectedText } = setup();
    press('ArrowDown');
    press('ArrowDown');
    press('ArrowDown');
    expect(selectedText()).toContain('beta-notes.md');
    fireEvent.click(utils.getByRole('button', { name: 'Remove alpha-plan.md from Recent' }));
    expect(onRemoveRecent).toHaveBeenCalledWith('/docs/alpha-plan.md');
    utils.rerender(
      <FileOpener
        open
        onClose={() => {}}
        onOpenFile={() => {}}
        onOpenFolder={() => {}}
        onOpenFolderPath={() => {}}
        pinnedFiles={[]}
        recentFiles={RECENT.filter((f) => f.path !== '/docs/alpha-plan.md')}
        activeFilePath={null}
        onTogglePin={vi.fn()}
        onRemoveRecent={onRemoveRecent}
        onClearRecent={() => {}}
      />,
    );
    expect(selectedText()).toContain('beta-notes.md');
  });

  it('hides Clear while a query filters the list', () => {
    const { utils, type } = setup();
    expect(utils.queryByRole('button', { name: 'Clear' })).not.toBeNull();
    type('alpha');
    expect(utils.queryByRole('button', { name: 'Clear' })).toBeNull();
  });
});

describe('FileOpener pinned files', () => {
  const PINNED: PinnedFile[] = [
    { path: '/docs/gamma-spec.md', name: 'gamma-spec.md' },
    { path: '/docs/alpha-pinned.md', name: 'alpha-pinned.md' },
  ];

  it('renders the Pinned header and rows above Recent', () => {
    const { utils } = setup(undefined, undefined, PINNED);
    const text = utils.container.textContent ?? '';
    const pinnedAt = text.indexOf('Pinned');
    const recentAt = text.indexOf('Recent');
    expect(pinnedAt).toBeGreaterThanOrEqual(0);
    expect(recentAt).toBeGreaterThan(pinnedAt);
    expect(text.indexOf('gamma-spec.md')).toBeGreaterThan(pinnedAt);
    expect(text.indexOf('gamma-spec.md')).toBeLessThan(recentAt);
    expect(text.indexOf('gamma-spec.md')).toBeLessThan(text.indexOf('alpha-pinned.md'));
    expect(text.indexOf('alpha-plan.md')).toBeGreaterThan(recentAt);
  });

  it('shows no Pinned header when nothing is pinned', () => {
    const { utils } = setup();
    expect(utils.queryByText('Pinned')).toBeNull();
  });

  it('filters both groups by the query', () => {
    const { utils, type } = setup(undefined, undefined, PINNED);
    type('alpha');
    expect(utils.queryByText('alpha-pinned.md')).not.toBeNull();
    expect(utils.queryByText('alpha-plan.md')).not.toBeNull();
    expect(utils.queryByText('alpha-review.md')).not.toBeNull();
    expect(utils.queryByText('gamma-spec.md')).toBeNull();
    expect(utils.queryByText('beta-notes.md')).toBeNull();
    expect(utils.queryByText('Pinned')).not.toBeNull();
  });

  it('Cmd+D toggles the pin of the selected recent row', () => {
    const { input, onTogglePin, press } = setup();
    press('ArrowDown');
    press('ArrowDown');
    fireEvent.keyDown(input, { key: 'd', metaKey: true });
    expect(onTogglePin).toHaveBeenCalledTimes(1);
    expect(onTogglePin).toHaveBeenCalledWith('/docs/alpha-plan.md');
  });

  it('on Apple platforms Ctrl+D does not toggle and is not cancelled', () => {
    const { input, onTogglePin, press } = setup();
    press('ArrowDown');
    press('ArrowDown');
    const notCancelled = fireEvent.keyDown(input, { key: 'd', ctrlKey: true });
    expect(onTogglePin).not.toHaveBeenCalled();
    expect(notCancelled).toBe(true);
  });

  it('on other platforms Ctrl+D toggles the selected recent row', () => {
    platform.apple = false;
    const { input, onTogglePin, press } = setup();
    press('ArrowDown');
    press('ArrowDown');
    fireEvent.keyDown(input, { key: 'd', ctrlKey: true });
    expect(onTogglePin).toHaveBeenCalledTimes(1);
    expect(onTogglePin).toHaveBeenCalledWith('/docs/alpha-plan.md');
  });

  it('on other platforms Cmd+D does not toggle and is not cancelled', () => {
    platform.apple = false;
    const { input, onTogglePin, press } = setup();
    press('ArrowDown');
    press('ArrowDown');
    const notCancelled = fireEvent.keyDown(input, { key: 'd', metaKey: true });
    expect(onTogglePin).not.toHaveBeenCalled();
    expect(notCancelled).toBe(true);
  });

  it('matches the D key by code too', () => {
    const { input, onTogglePin, press } = setup();
    press('ArrowDown');
    press('ArrowDown');
    fireEvent.keyDown(input, { key: 'Unidentified', code: 'KeyD', metaKey: true });
    expect(onTogglePin).toHaveBeenCalledWith('/docs/alpha-plan.md');
  });

  it('does not take another letter whose physical key is D (Dvorak Cmd+E)', () => {
    const { input, onTogglePin, press } = setup();
    press('ArrowDown');
    press('ArrowDown');
    fireEvent.keyDown(input, { key: 'e', code: 'KeyD', metaKey: true });
    expect(onTogglePin).not.toHaveBeenCalled();
  });

  it('a held pin key (repeat) toggles nothing', () => {
    const { input, onTogglePin, press } = setup();
    press('ArrowDown');
    press('ArrowDown');
    fireEvent.keyDown(input, { key: 'd', metaKey: true, repeat: true });
    expect(onTogglePin).not.toHaveBeenCalled();
  });

  it.each([
    ['Shift+Cmd+D', { shiftKey: true, metaKey: true }],
    ['Alt+Cmd+D', { altKey: true, metaKey: true }],
    ['Ctrl+Cmd+D', { ctrlKey: true, metaKey: true }],
  ])('%s does not toggle on Apple platforms', (_n, mods) => {
    const { input, onTogglePin, press } = setup();
    press('ArrowDown');
    press('ArrowDown');
    fireEvent.keyDown(input, { key: 'd', ...mods });
    expect(onTogglePin).not.toHaveBeenCalled();
  });

  it('Shift+Ctrl+D does not toggle on other platforms', () => {
    platform.apple = false;
    const { input, onTogglePin, press } = setup();
    press('ArrowDown');
    press('ArrowDown');
    fireEvent.keyDown(input, { key: 'd', ctrlKey: true, shiftKey: true });
    expect(onTogglePin).not.toHaveBeenCalled();
  });

  it('a name query selects the pinned match before a recent one', () => {
    const { type, selectedText } = setup(undefined, undefined, PINNED);
    type('alpha');
    expect(selectedText()).toContain('alpha-pinned.md');
  });

  it('reopening the opener starts on Open file, not the last toggled row', () => {
    const element = (open: boolean) => (
      <FileOpener
        open={open}
        onClose={() => {}}
        onOpenFile={() => {}}
        onOpenFolder={() => {}}
        onOpenFolderPath={() => {}}
        pinnedFiles={[]}
        recentFiles={RECENT}
        activeFilePath={null}
        onTogglePin={() => {}}
        onRemoveRecent={() => {}}
        onClearRecent={() => {}}
      />
    );
    const utils = render(element(true));
    const input = utils.getByPlaceholderText('File path or name...');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'd', metaKey: true });
    utils.rerender(element(false));
    utils.rerender(element(true));
    const selected = utils.container.querySelector('[data-selected="true"]');
    expect(selected?.textContent).toContain('Open file');
  });

  describe('selection follows a toggled file', () => {
    const pinnedBeta: PinnedFile[] = [{ path: '/docs/beta-notes.md', name: 'beta-notes.md' }];
    const recentWithoutBeta = RECENT.filter((f) => f.path !== '/docs/beta-notes.md');

    function renderOpener(
      pinned: PinnedFile[],
      recent: RecentFile[],
      canonicalPinPath?: (path: string) => string,
    ) {
      const onTogglePin = vi.fn();
      const element = (pf: PinnedFile[], rf: RecentFile[]) => (
        <FileOpener
          open
          canonicalPinPath={canonicalPinPath}
          onClose={() => {}}
          onOpenFile={() => {}}
          onOpenFolder={() => {}}
          onOpenFolderPath={() => {}}
          pinnedFiles={pf}
          recentFiles={rf}
          activeFilePath={null}
          onTogglePin={onTogglePin}
          onRemoveRecent={() => {}}
          onClearRecent={() => {}}
        />
      );
      const utils = render(element(pinned, recent));
      const input = utils.getByPlaceholderText('File path or name...');
      const selectedText = () =>
        utils.container.querySelector('[data-selected="true"]')?.textContent ?? '';
      const rerenderWith = (pf: PinnedFile[], rf: RecentFile[]) => utils.rerender(element(pf, rf));
      return { input, selectedText, rerenderWith, onTogglePin };
    }

    it('stays on a file the server pinned under another spelling of its path', () => {
      const canonical = (p: string) => (p === '/docs/beta-notes.md' ? '/real/beta-notes.md' : p);
      const { input, selectedText, rerenderWith } = renderOpener([], RECENT, canonical);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(selectedText()).toContain('beta-notes.md');
      fireEvent.keyDown(input, { key: 'd', metaKey: true });
      rerenderWith([{ path: '/real/beta-notes.md', name: 'beta-notes.md' }], recentWithoutBeta);
      expect(selectedText()).toContain('/real/beta-notes.md');
    });

    it('stays on the file through a pin and a refused pin that puts it back in Recent', () => {
      const { input, selectedText, rerenderWith } = renderOpener([], RECENT);
      // beta-notes.md is the second file row.
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(selectedText()).toContain('beta-notes.md');
      fireEvent.keyDown(input, { key: 'd', metaKey: true });

      rerenderWith(pinnedBeta, recentWithoutBeta);
      expect(selectedText()).toContain('beta-notes.md');
      expect(selectedText()).toContain('/docs/beta-notes.md');

      rerenderWith([], RECENT);
      expect(selectedText()).toContain('beta-notes.md');
    });

    it('lands on the Open file row when the file disappears from the rows', () => {
      const { input, selectedText, rerenderWith } = renderOpener([], RECENT);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'd', metaKey: true });
      rerenderWith([], recentWithoutBeta);
      expect(selectedText()).toContain('Open file');
    });

    it('stops following once the arrows move selection', () => {
      const { input, selectedText, rerenderWith } = renderOpener([], RECENT);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'd', metaKey: true });
      rerenderWith(pinnedBeta, recentWithoutBeta);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(selectedText()).toContain('Open folder');
      rerenderWith([], RECENT);
      expect(selectedText()).toContain('Open folder');
    });
  });

  it('Cmd+D on an action row does nothing', () => {
    const { input, onTogglePin } = setup();
    fireEvent.keyDown(input, { key: 'd', metaKey: true });
    expect(onTogglePin).not.toHaveBeenCalled();
  });

  it('Cmd+D on a selected pinned row toggles that path', () => {
    const { input, onTogglePin, press } = setup(undefined, undefined, PINNED);
    press('ArrowDown');
    press('ArrowDown');
    fireEvent.keyDown(input, { key: 'd', metaKey: true });
    expect(onTogglePin).toHaveBeenCalledWith('/docs/gamma-spec.md');
  });

  it('the pin button toggles the pin and does not open the file', () => {
    const { utils, onTogglePin, onOpenFile } = setup();
    fireEvent.click(utils.getByRole('button', { name: 'Pin beta-notes.md' }));
    expect(onTogglePin).toHaveBeenCalledWith('/docs/beta-notes.md');
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('the pinned row button offers Unpin and does not open the file', () => {
    const { utils, onTogglePin, onOpenFile } = setup(undefined, undefined, PINNED);
    fireEvent.click(utils.getByRole('button', { name: 'Unpin gamma-spec.md' }));
    expect(onTogglePin).toHaveBeenCalledWith('/docs/gamma-spec.md');
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('pinned rows have no Remove from Recent button, recent rows do', () => {
    const { utils } = setup(undefined, undefined, PINNED);
    expect(utils.queryByRole('button', { name: /Remove gamma-spec.md from Recent/ })).toBeNull();
    expect(utils.queryByRole('button', { name: /Remove alpha-pinned.md from Recent/ })).toBeNull();
    expect(
      utils.queryByRole('button', { name: 'Remove alpha-plan.md from Recent' }),
    ).not.toBeNull();
  });

  it('Enter on a selected pinned row opens it', () => {
    const { onOpenFile, press } = setup(undefined, undefined, PINNED);
    press('ArrowDown');
    press('ArrowDown');
    press('Enter');
    expect(onOpenFile).toHaveBeenCalledWith('/docs/gamma-spec.md');
  });
});
