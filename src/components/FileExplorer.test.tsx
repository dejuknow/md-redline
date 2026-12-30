// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, waitFor, fireEvent } from '@testing-library/react';
import { Profiler } from 'react';
import {
  FileExplorer,
  type ExplorerContextMenuInfo,
  type ExplorerMemory,
  type ExplorerPendingRequests,
} from './FileExplorer';

interface BrowseResult {
  dir: string;
  parent: string | null;
  directories: { name: string; path: string }[];
  files: { name: string; path: string }[];
  otherFiles?: { name: string; path: string }[];
}

function browseResult(overrides: Partial<BrowseResult> = {}): BrowseResult {
  return {
    dir: '/docs',
    parent: '/',
    directories: [],
    files: [
      { name: 'a.md', path: '/docs/a.md' },
      { name: 'b.md', path: '/docs/b.md' },
      { name: 'c.md', path: '/docs/c.md' },
    ],
    ...overrides,
  };
}

function mockFetchResolving(result: BrowseResult) {
  return vi.fn().mockResolvedValue({
    ok: true,
    text: () => Promise.resolve(JSON.stringify(result)),
  });
}

// RTL's findBy*/waitFor poll via setTimeout, which fake timers freeze. Under
// fake timers, flush the microtask queue by hand instead so the component's
// fetch -> readJsonResponse -> setData chain settles before we assert.
async function flushMicrotasks() {
  await act(async () => {
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
  });
}

// The inactive rows carry `hover:bg-tint`, so a plain substring check for
// "bg-tint" would false-positive on every non-flashed row. Check for the
// bare class token the flash applies instead.
function hasClass(el: Element, cls: string): boolean {
  return el.className.split(/\s+/).includes(cls);
}

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetchResolving(browseResult()));
  // jsdom does not implement scrollIntoView; the component calls it
  // unconditionally on every reveal/active-file effect run.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  // @ts-expect-error - test-only cleanup of the jsdom stub
  delete Element.prototype.scrollIntoView;
});

describe('FileExplorer: revealNonce forces a re-browse', () => {
  it('re-browses the same initialDir when revealNonce changes', async () => {
    const { rerender } = render(
      <FileExplorer
        initialDir="/docs"
        revealNonce={0}
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await screen.findByText('a.md');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    rerender(
      <FileExplorer
        initialDir="/docs"
        revealNonce={1}
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
    const lastCall = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1);
    expect(String(lastCall?.[0])).toContain(encodeURIComponent('/docs'));
  });
});

describe('FileExplorer: reveal flash', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('flashes a revealed file that is not the active file, then clears the flash', async () => {
    render(
      <FileExplorer
        initialDir="/docs"
        revealNonce={1}
        revealPath="/docs/b.md"
        activeFilePath="/docs/a.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await flushMicrotasks();

    const bButton = screen.getByTitle('/docs/b.md');
    expect(hasClass(bButton, 'bg-tint')).toBe(true);
    expect(hasClass(bButton, 'font-medium')).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(1600);
    });

    expect(hasClass(bButton, 'bg-tint')).toBe(false);
  });
});

describe('FileExplorer: reveal edge cases', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('scrolls without flashing when the revealed file is already the active one', async () => {
    render(
      <FileExplorer
        initialDir="/docs"
        revealNonce={1}
        revealPath="/docs/b.md"
        activeFilePath="/docs/b.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();

    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    expect(hasClass(screen.getByTitle('/docs/b.md'), 'bg-tint')).toBe(false);
  });

  it('keeps scrolling to the active file after revealing that same file', async () => {
    // The revealed row is also the active row here. If it claimed only the
    // reveal ref, the active ref would stay null and later listings would
    // scroll to nothing at all.
    const scrollIntoView = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    const { rerender } = render(
      <FileExplorer
        initialDir="/docs"
        revealNonce={1}
        revealPath="/docs/b.md"
        activeFilePath="/docs/b.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();
    scrollIntoView.mockClear();

    // Navigate away and back: a fresh listing with the reveal already spent.
    rerender(
      <FileExplorer
        initialDir="/other"
        revealNonce={1}
        revealPath="/docs/b.md"
        activeFilePath="/docs/b.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();

    expect(scrollIntoView).toHaveBeenCalled();
    expect(scrollIntoView.mock.instances.at(-1)).toBe(screen.getByTitle('/docs/b.md'));
  });

  it('does not re-fire a spent reveal when the panel remounts', async () => {
    // The panel unmounts on a sidebar toggle, an Outline switch, or entering
    // focus mode. Consumption is owned by the caller so it survives that.
    let consumed: number | null = null;
    const props = {
      initialDir: '/docs',
      revealNonce: 1,
      revealPath: '/docs/b.md',
      activeFilePath: '/docs/a.md',
      onOpenFile: vi.fn(),
      onClose: vi.fn(),
      onRevealConsumed: (nonce: number) => {
        consumed = nonce;
      },
    };

    const first = render(<FileExplorer {...props} revealConsumedNonce={consumed} />);
    await flushMicrotasks();
    expect(hasClass(screen.getByTitle('/docs/b.md'), 'bg-tint')).toBe(true);
    expect(consumed).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    first.unmount();

    render(<FileExplorer {...props} revealConsumedNonce={consumed} />);
    await flushMicrotasks();
    expect(hasClass(screen.getByTitle('/docs/b.md'), 'bg-tint')).toBe(false);
  });

  it('reveals a file that only exists in the refreshed listing', async () => {
    // Revealing into the directory already on screen runs the effect against
    // the stale listing first. Retiring there would drop the reveal of a file
    // the forced refresh is about to add.
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => {
        call += 1;
        const body =
          call === 1
            ? browseResult({ files: [{ name: 'a.md', path: '/docs/a.md' }] })
            : browseResult({
                files: [
                  { name: 'a.md', path: '/docs/a.md' },
                  { name: 'new.md', path: '/docs/new.md' },
                ],
              });
        return Promise.resolve({ ok: true, text: () => Promise.resolve(JSON.stringify(body)) });
      }),
    );

    const props = {
      initialDir: '/docs',
      activeFilePath: '/docs/a.md',
      onOpenFile: vi.fn(),
      onClose: vi.fn(),
    };
    const { rerender } = render(<FileExplorer {...props} revealNonce={0} />);
    await flushMicrotasks();
    expect(screen.queryByTitle('/docs/new.md')).toBeNull();

    rerender(<FileExplorer {...props} revealNonce={1} revealPath="/docs/new.md" />);
    await flushMicrotasks();

    const row = screen.getByTitle('/docs/new.md');
    expect(hasClass(row, 'bg-tint')).toBe(true);
  });

  it('retires a reveal whose target is missing from its own directory listing', async () => {
    const { rerender } = render(
      <FileExplorer
        initialDir="/docs"
        revealNonce={1}
        revealPath="/docs/gone.md"
        activeFilePath="/docs/a.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();
    expect(screen.queryByTitle('/docs/gone.md')).toBeNull();

    // The file reappears in a later listing under the SAME nonce. The reveal
    // was already spent, so it must not scroll to or flash the row now.
    vi.stubGlobal(
      'fetch',
      mockFetchResolving(
        browseResult({
          files: [
            { name: 'a.md', path: '/docs/a.md' },
            { name: 'gone.md', path: '/docs/gone.md' },
          ],
        }),
      ),
    );
    rerender(
      <FileExplorer
        initialDir="/docs2"
        revealNonce={1}
        revealPath="/docs/gone.md"
        activeFilePath="/docs/a.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();

    const revived = screen.queryByTitle('/docs/gone.md');
    expect(revived).not.toBeNull();
    expect(hasClass(revived!, 'bg-tint')).toBe(false);
  });
});

describe('FileExplorer: stale reveal does not hijack later activity (regression)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears the flash when another file opens before the timer expires', async () => {
    // The flash timer used to live in the reveal effect, whose cleanup ran on
    // any dep change while the effect body then short-circuited on the already
    // consumed nonce — leaving the row highlighted for good.
    const { rerender } = render(
      <FileExplorer
        initialDir="/docs"
        revealNonce={1}
        revealPath="/docs/a.md"
        activeFilePath="/docs/b.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();
    expect(hasClass(screen.getByTitle('/docs/a.md'), 'bg-tint')).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    rerender(
      <FileExplorer
        initialDir="/docs"
        revealNonce={1}
        revealPath="/docs/a.md"
        activeFilePath="/docs/c.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(hasClass(screen.getByTitle('/docs/a.md'), 'bg-tint')).toBe(false);
  });

  it('does not re-flash the previously revealed file when only activeFilePath changes', async () => {
    const scrollIntoView = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;

    const { rerender } = render(
      <FileExplorer
        initialDir="/docs"
        revealNonce={1}
        revealPath="/docs/a.md"
        activeFilePath="/docs/b.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await flushMicrotasks();

    const aButton = screen.getByTitle('/docs/a.md');
    expect(hasClass(aButton, 'bg-tint')).toBe(true);
    expect(scrollIntoView).toHaveBeenCalled();
    scrollIntoView.mockClear();

    // Let the reveal's own flash timer expire, as it would in real usage
    // before the user goes on to open another file.
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    expect(hasClass(aButton, 'bg-tint')).toBe(false);

    rerender(
      <FileExplorer
        initialDir="/docs"
        revealNonce={1}
        revealPath="/docs/a.md"
        activeFilePath="/docs/c.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();

    const cButton = screen.getByTitle('/docs/c.md');
    expect(hasClass(cButton, 'bg-primary-bg')).toBe(true);

    const aButtonAgain = screen.getByTitle('/docs/a.md');
    expect(hasClass(aButtonAgain, 'bg-tint')).toBe(false);

    // Give any (incorrectly) re-armed flash timer a chance to fire, then
    // re-check: the stale reveal must not have re-triggered a flash at all.
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    expect(hasClass(screen.getByTitle('/docs/a.md'), 'bg-tint')).toBe(false);

    expect(scrollIntoView).toHaveBeenCalled();
    // scrollIntoView is a method call on the element itself (`this`), not an arg.
    expect(scrollIntoView.mock.instances.at(-1)).toBe(cButton);
  });
});

describe('FileExplorer: loading indicator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('says it is loading only once a listing has been slow to arrive', async () => {
    // A listing that answers quickly would otherwise flash "Loading..." for a
    // frame or two before the files replace it.
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));
    render(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();
    expect(screen.queryByText('Loading...')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByText('Loading...')).toBeTruthy();
  });

  it('never says it is loading when the listing arrives in time', async () => {
    render(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flushMicrotasks();
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText('a.md')).toBeTruthy();
    expect(screen.queryByText('Loading...')).toBeNull();
  });
});

describe('FileExplorer: refused start folder', () => {
  it('offers to allow the start folder the server names when browsing with no folder', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      text: () =>
        Promise.resolve(
          JSON.stringify({
            error: 'Access denied: path outside allowed directories',
            dir: '/Users/reader',
          }),
        ),
    });
    vi.stubGlobal('fetch', fetchMock);
    const onTrustFolder = vi.fn().mockResolvedValue(false);

    render(
      <FileExplorer
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
        onTrustFolder={onTrustFolder}
      />,
    );

    const allow = await screen.findByRole('button', { name: /Allow this folder/ });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/browse');
    act(() => allow.click());
    await waitFor(() => expect(onTrustFolder).toHaveBeenCalledWith('/Users/reader'));
  });

  it('lists the folder the user allowed, not the refused start folder, after a grant', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) =>
      Promise.resolve(
        url === '/api/browse'
          ? {
              ok: false,
              status: 403,
              text: () =>
                Promise.resolve(
                  JSON.stringify({
                    error: 'Access denied: path outside allowed directories',
                    dir: '/Users/reader',
                  }),
                ),
            }
          : {
              ok: true,
              text: () =>
                Promise.resolve(
                  JSON.stringify(
                    browseResult({
                      dir: '/Users/reader/project',
                      parent: null,
                      files: [{ name: 'spec.md', path: '/Users/reader/project/spec.md' }],
                    }),
                  ),
                ),
            },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    // The app bumps grantNonce and reports the granted folder before the
    // picker's promise resolves, as handleTrustFolder does.
    const props = {
      activeFilePath: null,
      onOpenFile: vi.fn(),
      onClose: vi.fn(),
    };
    let resolveTrust: (granted: boolean) => void = () => {};
    const onTrustFolder = vi.fn(() => new Promise<boolean>((resolve) => (resolveTrust = resolve)));
    const { rerender } = render(
      <FileExplorer {...props} onTrustFolder={onTrustFolder} grantNonce={0} />,
    );

    const allow = await screen.findByRole('button', { name: /Allow this folder/ });
    act(() => allow.click());
    await waitFor(() => expect(onTrustFolder).toHaveBeenCalled());
    rerender(
      <FileExplorer
        {...props}
        onTrustFolder={onTrustFolder}
        grantNonce={1}
        grantedDir="/Users/reader/project"
      />,
    );
    await act(async () => resolveTrust(true));

    await screen.findByText('spec.md');
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.at(-1)).toBe(`/api/browse?dir=${encodeURIComponent('/Users/reader/project')}`);
    expect(urls).not.toContain(`/api/browse?dir=${encodeURIComponent('/Users/reader')}`);
  });
});

describe('FileExplorer: opening a file in the background', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
  afterEach(() => {
    if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
    else delete (navigator as unknown as Record<string, unknown>).platform;
  });

  async function renderExplorer() {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    const onOpenFile = vi.fn();
    const onOpenFileInBackground = vi.fn();
    render(
      <FileExplorer
        initialDir="/docs"
        activeFilePath="/docs/a.md"
        onOpenFile={onOpenFile}
        onOpenFileInBackground={onOpenFileInBackground}
        onClose={vi.fn()}
      />,
    );
    const row = await screen.findByTitle('/docs/b.md');
    return { row, onOpenFile, onOpenFileInBackground };
  }

  it('opens in the background on a middle click', async () => {
    const { row, onOpenFile, onOpenFileInBackground } = await renderExplorer();
    fireEvent.mouseDown(row, { button: 1 });
    fireEvent(row, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
    expect(onOpenFileInBackground).toHaveBeenCalledWith('/docs/b.md');
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('opens in the background on Cmd-click', async () => {
    const { row, onOpenFile, onOpenFileInBackground } = await renderExplorer();
    fireEvent.click(row, { metaKey: true });
    expect(onOpenFileInBackground).toHaveBeenCalledWith('/docs/b.md');
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('still opens and switches on a plain click', async () => {
    const { row, onOpenFile, onOpenFileInBackground } = await renderExplorer();
    fireEvent.click(row);
    expect(onOpenFile).toHaveBeenCalledWith('/docs/b.md');
    expect(onOpenFileInBackground).not.toHaveBeenCalled();
  });

  it('ignores the side buttons', async () => {
    const { row, onOpenFile, onOpenFileInBackground } = await renderExplorer();
    fireEvent(row, new MouseEvent('auxclick', { button: 3, bubbles: true }));
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(onOpenFileInBackground).not.toHaveBeenCalled();
  });
});

describe('FileExplorer: other files', () => {
  const OTHERS = [
    { name: 'photo.png', path: '/docs/photo.png' },
    { name: 'data.csv', path: '/docs/data.csv' },
    { name: 'notes.txt', path: '/docs/notes.txt' },
  ];
  const KEY = 'md-redline-explorer-other-files-open';
  const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', mockFetchResolving(browseResult({ otherFiles: OTHERS })));
  });
  afterEach(() => {
    localStorage.clear();
    if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
    else delete (navigator as unknown as Record<string, unknown>).platform;
  });

  function renderOthers(props: Record<string, unknown> = {}) {
    const handlers = {
      onOpenFile: vi.fn(),
      onOpenFileInBackground: vi.fn(),
      onActivateOtherFile: vi.fn(),
      onContextMenu: vi.fn(),
    };
    const utils = render(
      <FileExplorer
        initialDir="/docs"
        activeFilePath="/docs/a.md"
        onClose={vi.fn()}
        {...handlers}
        {...props}
      />,
    );
    return { ...utils, ...handlers };
  }

  async function openGroup() {
    const header = await screen.findByRole('treeitem', { name: /other files?$/ });
    fireEvent.click(header);
    return header;
  }

  it('shows a collapsed "Show 3 other files" line and no rows by default', async () => {
    renderOthers();
    const header = await screen.findByRole('treeitem', { name: /other files?$/ });
    expect(header.textContent).toBe('Show 3 other files');
    expect(header.getAttribute('aria-expanded')).toBe('false');
    for (const f of OTHERS) {
      expect(screen.queryByTitle(f.path)).toBeNull();
      expect(screen.queryByText(f.name)).toBeNull();
    }
  });

  it('expands to list the files and remembers that across a remount', async () => {
    const first = renderOthers();
    const header = await openGroup();
    expect(header.getAttribute('aria-expanded')).toBe('true');
    for (const f of OTHERS) expect(screen.getByTitle(f.path)).toBeTruthy();
    expect(localStorage.getItem(KEY)).toBe('1');
    first.unmount();

    renderOthers();
    const again = await screen.findByRole('treeitem', { name: /other files?$/ });
    expect(again.getAttribute('aria-expanded')).toBe('true');
    // The label keeps the count when open and says what a click does.
    expect(again.textContent).toBe('Hide 3 other files');
    expect(await screen.findByTitle('/docs/photo.png')).toBeTruthy();
  });

  it('says "Show 1 other file" for a single file', async () => {
    vi.stubGlobal('fetch', mockFetchResolving(browseResult({ otherFiles: [OTHERS[0]] })));
    renderOthers();
    const header = await screen.findByRole('treeitem', { name: /other files?$/ });
    expect(header.textContent).toBe('Show 1 other file');
  });

  it('lists the other files after every markdown file, in their own order', async () => {
    // Names that would sort among the markdown files stay below them.
    vi.stubGlobal(
      'fetch',
      mockFetchResolving(
        browseResult({
          otherFiles: [
            { name: 'a-mock.png', path: '/docs/a-mock.png' },
            { name: 'z.csv', path: '/docs/z.csv' },
          ],
        }),
      ),
    );
    renderOthers();
    await openGroup();
    const order = Array.from(document.querySelectorAll('button[title^="/docs/"]')).map((b) =>
      b.getAttribute('title'),
    );
    expect(order).toEqual([
      '/docs/a.md',
      '/docs/b.md',
      '/docs/c.md',
      '/docs/a-mock.png',
      '/docs/z.csv',
    ]);
  });

  it('lines the other files up with the markdown files, and the line with their names', async () => {
    // A root with folders gives its files a chevron gutter; the other files take it too.
    for (const directories of [[], [{ name: 'sub', path: '/docs/sub' }]]) {
      vi.stubGlobal('fetch', mockFetchResolving(browseResult({ directories, otherFiles: OTHERS })));
      const view = renderOthers();
      const header = await openGroup();
      const mdPad = parseFloat(screen.getByTitle('/docs/a.md').style.paddingLeft);
      expect(parseFloat(screen.getByTitle('/docs/photo.png').style.paddingLeft)).toBe(mdPad);
      // The icon (14px) and its gap (8px) come before a file's name.
      expect(parseFloat(header.style.paddingLeft)).toBe(mdPad + 22);
      expect(header.querySelector('svg')).toBeNull();
      view.unmount();
      localStorage.removeItem(KEY);
    }
  });

  it('scrolls the first other file into view when opened, not on a remembered open', async () => {
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    const first = renderOthers();
    const header = await screen.findByRole('treeitem', { name: /other files?$/ });
    scroll.mockClear();
    fireEvent.click(header);
    const photo = screen.getByTitle('/docs/photo.png');
    expect(scroll.mock.contexts).toContain(photo);
    first.unmount();

    scroll.mockClear();
    renderOthers();
    const remembered = await screen.findByTitle('/docs/photo.png');
    expect(scroll.mock.contexts).not.toContain(remembered);
  });

  it('reads each row with what a click does, or by name alone without a hint', async () => {
    const first = renderOthers({ otherFileHint: 'Show in Finder' });
    await openGroup();
    const local = screen.getByRole('treeitem', { name: 'data.csv, Show in Finder' });
    expect(local.getAttribute('aria-haspopup')).toBeNull();
    first.unmount();

    renderOthers();
    const remote = await screen.findByRole('treeitem', { name: 'data.csv' });
    expect(remote.getAttribute('aria-haspopup')).toBeNull();
  });

  it('renders no group when the folder has no other files', async () => {
    vi.stubGlobal('fetch', mockFetchResolving(browseResult({ otherFiles: [] })));
    renderOthers();
    await screen.findByTitle('/docs/a.md');
    expect(screen.queryByText(/other files?$/)).toBeNull();
  });

  it('renders no group when the response has no otherFiles field', async () => {
    vi.stubGlobal('fetch', mockFetchResolving(browseResult()));
    renderOthers();
    await screen.findByTitle('/docs/a.md');
    expect(screen.queryByText(/other files?$/)).toBeNull();
  });

  it('a click on an other file activates it and never opens a tab', async () => {
    const { onActivateOtherFile, onOpenFile, onOpenFileInBackground } = renderOthers();
    await openGroup();
    fireEvent.click(screen.getByTitle('/docs/data.csv'), { clientX: 40, clientY: 90, detail: 1 });
    expect(onActivateOtherFile).toHaveBeenCalledTimes(1);
    const [info, viaKeyboard] = onActivateOtherFile.mock.calls[0] as [
      ExplorerContextMenuInfo,
      boolean,
    ];
    expect(info).toEqual({
      type: 'other',
      path: '/docs/data.csv',
      name: 'data.csv',
      x: 40,
      y: 90,
    });
    expect(viaKeyboard).toBe(false);
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(onOpenFileInBackground).not.toHaveBeenCalled();
  });

  it('a middle click or Cmd-click on an other file does nothing', async () => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    const { onActivateOtherFile, onOpenFile, onOpenFileInBackground } = renderOthers();
    await openGroup();
    const row = screen.getByTitle('/docs/data.csv');
    fireEvent.mouseDown(row, { button: 1 });
    fireEvent(row, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
    fireEvent.click(row, { metaKey: true });
    expect(onActivateOtherFile).not.toHaveBeenCalled();
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(onOpenFileInBackground).not.toHaveBeenCalled();
  });

  it('Enter on an other file activates it from the keyboard', async () => {
    const { onActivateOtherFile, onOpenFile } = renderOthers();
    await openGroup();
    const row = screen.getByTitle('/docs/notes.txt');
    row.getBoundingClientRect = () => ({ left: 12, bottom: 77 }) as DOMRect;
    // Enter on a button dispatches a click with detail 0.
    fireEvent.click(row, { detail: 0 });
    expect(onActivateOtherFile).toHaveBeenCalledTimes(1);
    const [info, viaKeyboard] = onActivateOtherFile.mock.calls[0] as [
      ExplorerContextMenuInfo,
      boolean,
    ];
    expect(info).toMatchObject({ type: 'other', path: '/docs/notes.txt', x: 12, y: 77 });
    expect(viaKeyboard).toBe(true);
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('a right click on an other file opens the context menu', async () => {
    const { onContextMenu } = renderOthers();
    await openGroup();
    fireEvent.contextMenu(screen.getByTitle('/docs/photo.png'), { clientX: 5, clientY: 6 });
    expect(onContextMenu).toHaveBeenCalledWith({
      type: 'other',
      path: '/docs/photo.png',
      name: 'photo.png',
      x: 5,
      y: 6,
    });
  });

  it('still toggles when storage throws', async () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    try {
      renderOthers();
      const header = await screen.findByRole('treeitem', { name: /other files?$/ });
      expect(header.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(header);
      expect(header.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByTitle('/docs/photo.png')).toBeTruthy();
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });

  it('says only "N other files" when only other files exist', async () => {
    vi.stubGlobal('fetch', mockFetchResolving(browseResult({ files: [], otherFiles: OTHERS })));
    renderOthers();
    await screen.findByRole('treeitem', { name: /other files?$/ });
    expect(screen.queryByText('No markdown files')).toBeNull();
  });

  it('says "No markdown files" in a folder with nothing in it', async () => {
    vi.stubGlobal('fetch', mockFetchResolving(browseResult({ files: [] })));
    renderOthers();
    expect(await screen.findByText('No markdown files')).toBeTruthy();
  });
});

describe('FileExplorer: file actions', () => {
  function actions(overrides: Record<string, unknown> = {}) {
    return {
      create: vi.fn().mockResolvedValue({ ok: true, path: '/docs/Untitled.md' }),
      rename: vi.fn().mockResolvedValue({ ok: true, path: '/docs/z.md' }),
      failed: vi.fn(),
      trash: vi.fn(),
      ...overrides,
    };
  }

  function setup(props: Partial<React.ComponentProps<typeof FileExplorer>> = {}) {
    const fileActions = (props.fileActions ?? actions()) as NonNullable<
      React.ComponentProps<typeof FileExplorer>['fileActions']
    >;
    const utils = render(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
        fileActions={fileActions}
        {...props}
      />,
    );
    return { ...utils, fileActions };
  }

  it('has no New file button without fileActions', async () => {
    render(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await screen.findByText('a.md');
    expect(screen.queryByLabelText('New file')).toBeNull();
  });

  it('shows the field with Untitled selected from the New file button', async () => {
    setup();
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
    expect(input.value).toBe('Untitled.md');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(8);
  });

  it('skips a taken Untitled name', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchResolving(
        browseResult({ files: [{ name: 'Untitled.md', path: '/docs/Untitled.md' }] }),
      ),
    );
    setup();
    await screen.findByText('Untitled.md');
    fireEvent.click(screen.getByLabelText('New file'));
    expect(((await screen.findByLabelText('File name')) as HTMLInputElement).value).toBe(
      'Untitled 2.md',
    );
  });

  it('commits a new file on Enter', async () => {
    const { fileActions } = setup();
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const input = await screen.findByLabelText('File name');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(fileActions.create).toHaveBeenCalledWith('/docs', 'Untitled.md'));
    await waitFor(() => expect(screen.queryByLabelText('File name')).toBeNull());
  });

  it('keeps the field and shows the error when the action fails', async () => {
    const fa = actions({
      create: vi.fn().mockResolvedValue({ ok: false, error: 'A file named x.md already exists.' }),
    });
    setup({ fileActions: fa as never });
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'x.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toBe(
      'A file named x.md already exists.',
    );
    expect((screen.getByLabelText('File name') as HTMLInputElement).value).toBe('x.md');
    // Shown in the field, so not said twice.
    expect(fa.failed).not.toHaveBeenCalled();
    expect((screen.getByLabelText('File name') as HTMLInputElement).readOnly).toBe(false);
  });

  it.each([
    ['made', { ok: true, path: '/docs/x.md' }, 0],
    ['refused', { ok: false, error: 'A file named x.md already exists.' }, 1],
  ])(
    'New file pressed while another is out opens a field of its own (that one %s)',
    async (_, answer, told) => {
      let resolve!: (v: unknown) => void;
      const fa = actions({ create: vi.fn().mockReturnValue(new Promise((r) => (resolve = r))) });
      setup({ fileActions: fa as never });
      await screen.findByText('a.md');
      fireEvent.click(screen.getByLabelText('New file'));
      const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'x.md' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.click(screen.getByLabelText('New file'));
      await act(async () => resolve(answer));
      expect(fa.failed).toHaveBeenCalledTimes(told);
      expect(screen.queryByRole('alert')).toBeNull();
      const next = screen.getByLabelText('File name') as HTMLInputElement;
      expect(next.value).toBe('Untitled.md');
      expect(next.readOnly).toBe(false);
      fireEvent.keyDown(next, { key: 'Enter' });
      expect(fa.create).toHaveBeenLastCalledWith('/docs', 'Untitled.md');
    },
  );

  it('says a rename failed when the panel was hidden meanwhile (#454)', async () => {
    let resolve!: (v: unknown) => void;
    const fa = actions({ rename: vi.fn().mockReturnValue(new Promise((r) => (resolve = r))) });
    const { unmount } = setup({
      fileActions: fa as never,
      renameRequest: { path: '/docs/a.md', nonce: 1 },
    });
    const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'x.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(fa.rename).toHaveBeenCalledTimes(1);
    unmount();
    resolve({ ok: false, error: 'A file named x.md already exists.' });
    await waitFor(() =>
      expect(fa.failed).toHaveBeenCalledWith(
        "Couldn't rename a.md. A file named x.md already exists.",
      ),
    );
  });

  it('ignores a second commit while the request is out', async () => {
    let resolve!: (v: unknown) => void;
    const fa = actions({ create: vi.fn().mockReturnValue(new Promise((r) => (resolve = r))) });
    setup({ fileActions: fa as never });
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(fa.create).toHaveBeenCalledTimes(1);
    expect(input.readOnly).toBe(true);
    await act(async () => resolve({ ok: true, path: '/docs/Untitled.md' }));
  });

  it('cancels on Escape without calling anything', async () => {
    const { fileActions } = setup();
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const input = await screen.findByLabelText('File name');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByLabelText('File name')).toBeNull();
    expect(fileActions.create).not.toHaveBeenCalled();
  });

  it('commits on blur', async () => {
    const { fileActions } = setup();
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    fireEvent.blur(await screen.findByLabelText('File name'));
    await waitFor(() => expect(fileActions.create).toHaveBeenCalledTimes(1));
  });

  it('keeps the field open with its text when the window loses focus', async () => {
    const { fileActions } = setup();
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'later.md' } });
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    try {
      fireEvent.blur(input);
    } finally {
      hasFocus.mockRestore();
    }
    await act(async () => {});
    expect(fileActions.create).not.toHaveBeenCalled();
    const kept = screen.getByLabelText('File name') as HTMLInputElement;
    expect(kept.value).toBe('later.md');
    expect(kept.readOnly).toBe(false);
    // Back in the window, Enter still commits it.
    fireEvent.keyDown(kept, { key: 'Enter' });
    await waitFor(() => expect(fileActions.create).toHaveBeenCalledWith('/docs', 'later.md'));
  });

  it('drops an open name field when file actions turn off', async () => {
    const { rerender, fileActions } = setup();
    const row = (await screen.findByText('a.md')).closest('button')!;
    fireEvent.keyDown(row, { key: 'F2' });
    const input = await screen.findByLabelText('File name');
    fireEvent.change(input, { target: { value: 'z.md' } });
    const props = {
      initialDir: '/docs',
      activeFilePath: null,
      onOpenFile: vi.fn(),
      onClose: vi.fn(),
    };
    rerender(<FileExplorer {...props} />);
    await waitFor(() => expect(screen.queryByLabelText('File name')).toBeNull());
    expect(screen.getByText('a.md')).toBeTruthy();
    // Turned on again: the old field does not come back.
    rerender(<FileExplorer {...props} fileActions={fileActions} />);
    await act(async () => {});
    expect(screen.queryByLabelText('File name')).toBeNull();
    expect(fileActions.rename).not.toHaveBeenCalled();
  });

  it('F2 on a row starts rename with the stem selected; unchanged Enter does nothing', async () => {
    const { fileActions } = setup();
    const row = (await screen.findByText('a.md')).closest('button')!;
    fireEvent.keyDown(row, { key: 'F2' });
    const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
    expect(input.value).toBe('a.md');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(1);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(fileActions.rename).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('File name')).toBeNull();
    expect(screen.getByText('a.md')).toBeTruthy();
  });

  it('commits a rename with the file path and new name', async () => {
    const { fileActions } = setup();
    const row = (await screen.findByText('a.md')).closest('button')!;
    fireEvent.keyDown(row, { key: 'F2' });
    const input = await screen.findByLabelText('File name');
    fireEvent.change(input, { target: { value: 'z.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(fileActions.rename).toHaveBeenCalledWith('/docs/a.md', 'z.md'));
  });

  it('Delete and Cmd+Backspace on a row call trash', async () => {
    const { fileActions } = setup();
    const row = (await screen.findByText('b.md')).closest('button')!;
    fireEvent.keyDown(row, { key: 'Delete' });
    fireEvent.keyDown(row, { key: 'Backspace', metaKey: true });
    expect(fileActions.trash).toHaveBeenCalledTimes(2);
    expect(fileActions.trash).toHaveBeenCalledWith('/docs/b.md');
  });

  it('does nothing on F2 or Delete without fileActions', async () => {
    render(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const row = (await screen.findByText('a.md')).closest('button')!;
    fireEvent.keyDown(row, { key: 'F2' });
    expect(screen.queryByLabelText('File name')).toBeNull();
  });

  it('reports a keyboard context menu anchored to the row', async () => {
    const onContextMenu = vi.fn();
    setup({ onContextMenu });
    const row = (await screen.findByText('a.md')).closest('button')!;
    fireEvent.contextMenu(row, { button: -1 });
    const info = onContextMenu.mock.calls[0][0] as ExplorerContextMenuInfo;
    expect(info.viaKeyboard).toBe(true);
    expect(info.type).toBe('file');
  });

  it('opens the row menu from Shift+F10 anchored to the row, and not twice', async () => {
    const onContextMenu = vi.fn();
    setup({ onContextMenu });
    const row = (await screen.findByText('a.md')).closest('button')!;
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true });
    expect(onContextMenu).toHaveBeenCalledTimes(1);
    const info = onContextMenu.mock.calls[0][0] as ExplorerContextMenuInfo;
    expect(info.viaKeyboard).toBe(true);
    expect(info.type).toBe('file');
    expect(info.path).toBe('/docs/a.md');
    // A native contextmenu that trails the key does not open or move it.
    fireEvent.contextMenu(row, { button: 0, clientX: 40, clientY: 50 });
    expect(onContextMenu).toHaveBeenCalledTimes(1);
  });

  it('opens the row menu from the Menu key, with file actions off too', async () => {
    const onContextMenu = vi.fn();
    render(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
        onContextMenu={onContextMenu}
      />,
    );
    const row = (await screen.findByText('a.md')).closest('button')!;
    fireEvent.keyDown(row, { key: 'ContextMenu' });
    expect(onContextMenu).toHaveBeenCalledTimes(1);
    expect((onContextMenu.mock.calls[0][0] as ExplorerContextMenuInfo).viaKeyboard).toBe(true);
    fireEvent.keyDown(row, { key: 'F10' });
    expect(onContextMenu).toHaveBeenCalledTimes(1);
  });

  it('opens a folder row menu from Shift+F10', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchResolving(browseResult({ directories: [{ name: 'sub', path: '/docs/sub' }] })),
    );
    const onContextMenu = vi.fn();
    setup({ onContextMenu });
    const dirRow = (await screen.findByText('sub')).closest('button')!;
    fireEvent.keyDown(dirRow, { key: 'F10', shiftKey: true });
    const info = onContextMenu.mock.calls[0][0] as ExplorerContextMenuInfo;
    expect(info.type).toBe('directory');
    expect(info.viaKeyboard).toBe(true);
  });

  it('does not mark a pointer context menu as keyboard', async () => {
    const onContextMenu = vi.fn();
    setup({ onContextMenu });
    const row = (await screen.findByText('a.md')).closest('button')!;
    fireEvent.contextMenu(row, { button: 2, clientX: 40, clientY: 50 });
    const info = onContextMenu.mock.calls[0][0] as ExplorerContextMenuInfo;
    expect(info.viaKeyboard).toBeUndefined();
    expect(info.x).toBe(40);
  });

  it('opens a rename field for a renameRequest on a listed file', async () => {
    setup({ renameRequest: { path: '/docs/c.md', nonce: 1 } });
    const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
    expect(input.value).toBe('c.md');
  });

  it('opens the new-file field for a createRequest', async () => {
    setup({ createRequest: { dir: '/docs', nonce: 1 } });
    expect(((await screen.findByLabelText('File name')) as HTMLInputElement).value).toBe(
      'Untitled.md',
    );
  });

  it('re-fetches the folder on screen when listingNonce changes', async () => {
    const { rerender, fileActions } = setup({ listingNonce: 0 });
    await screen.findByText('a.md');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    rerender(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
        fileActions={fileActions}
        listingNonce={1}
      />,
    );
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
    expect(String((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[1][0])).toContain(
      encodeURIComponent('/docs'),
    );
  });

  it('flashes a row for a flashRequest', async () => {
    setup({ flashRequest: { path: '/docs/b.md', nonce: 1 } });
    await screen.findByText('b.md');
    await waitFor(() =>
      expect(hasClass(screen.getByTitle('/docs/b.md'), 'explorer-row-flash')).toBe(true),
    );
    expect(hasClass(screen.getByTitle('/docs/a.md'), 'explorer-row-flash')).toBe(false);
  });

  it('drops a rename request when the listing that lands lacks the file', async () => {
    const { rerender, fileActions } = setup({
      renameRequest: { path: '/elsewhere/q.md', nonce: 1 },
    });
    await screen.findByText('a.md');
    expect(screen.queryByLabelText('File name')).toBeNull();
    // Browsing to that folder later does not resurrect the request.
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      text: () =>
        Promise.resolve(
          JSON.stringify(
            browseResult({
              dir: '/elsewhere',
              files: [{ name: 'q.md', path: '/elsewhere/q.md' }],
            }),
          ),
        ),
    });
    rerender(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
        fileActions={fileActions}
        renameRequest={{ path: '/elsewhere/q.md', nonce: 1 }}
        listingNonce={1}
      />,
    );
    await screen.findByText('q.md');
    expect(screen.queryByLabelText('File name')).toBeNull();
  });

  it('serves a rename request when the file is already listed', async () => {
    const { rerender, fileActions } = setup();
    await screen.findByText('a.md');
    rerender(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
        fileActions={fileActions}
        renameRequest={{ path: '/docs/b.md', nonce: 1 }}
      />,
    );
    expect(((await screen.findByLabelText('File name')) as HTMLInputElement).value).toBe('b.md');
  });

  it('drops a flash request when the listing that lands lacks the file', async () => {
    setup({ flashRequest: { path: '/docs/nope.md', nonce: 1 } });
    await screen.findByText('a.md');
    expect(document.querySelector('.explorer-row-flash')).toBeNull();
  });

  describe('a create request for another folder', () => {
    const docs = browseResult({ directories: [{ name: 'other', path: '/other' }] });
    const other = browseResult({
      dir: '/other',
      parent: '/',
      files: [{ name: 'x.md', path: '/other/x.md' }],
    });
    const ok = (result: BrowseResult) => ({
      ok: true,
      text: () => Promise.resolve(JSON.stringify(result)),
    });
    // Waits for the listing of /other to render, then for any effect after it.
    async function landOther() {
      // A double-click goes into a folder; a single click opens it in place.
      fireEvent.click(screen.getByText('other'), { detail: 1 });
      fireEvent.click(screen.getByText('other'), { detail: 2 });
      await screen.findByText('x.md');
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    // `otherAnswer` decides how a listing of /other answers; /docs always lists.
    function stubBrowse(otherAnswer: () => Promise<unknown>) {
      const fetchMock = vi.fn((url: string) =>
        String(url).includes(encodeURIComponent('/other'))
          ? otherAnswer()
          : Promise.resolve(ok(docs)),
      );
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }
    function withCreate(
      fileActions: React.ComponentProps<typeof FileExplorer>['fileActions'],
      extra: Partial<React.ComponentProps<typeof FileExplorer>> = {},
    ) {
      return (
        <FileExplorer
          initialDir="/docs"
          activeFilePath={null}
          onOpenFile={vi.fn()}
          onClose={vi.fn()}
          fileActions={fileActions}
          createRequest={{ dir: '/other', nonce: 1 }}
          {...extra}
        />
      );
    }

    it('is dropped when the listing of that folder fails', async () => {
      let otherOk = false;
      stubBrowse(() =>
        otherOk
          ? Promise.resolve(ok(other))
          : Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('{}') }),
      );
      const { rerender, fileActions } = setup();
      await screen.findByText('other');
      rerender(withCreate(fileActions));
      await waitFor(() =>
        expect(
          (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) =>
            String(c[0]).includes(encodeURIComponent('/other')),
          ),
        ).toBe(true),
      );
      // Let the failed listing settle; the /docs rows stay on screen.
      await act(async () => {
        for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
      });
      expect(screen.queryByLabelText('File name')).toBeNull();
      // Going to that folder later does not open the field.
      otherOk = true;
      await landOther();
      expect(screen.queryByLabelText('File name')).toBeNull();
    });

    it('survives a refresh while the listing of that folder is on its way', async () => {
      let otherOk = false;
      stubBrowse(() => (otherOk ? Promise.resolve(ok(other)) : new Promise(() => {})));
      const { rerender, fileActions } = setup();
      await screen.findByText('other');
      rerender(withCreate(fileActions));
      await waitFor(() =>
        expect(
          (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) =>
            String(c[0]).includes(encodeURIComponent('/other')),
          ),
        ).toBe(true),
      );
      // A refresh asks for the listing on its way again rather than
      // cancelling it with a listing of the folder still on screen.
      otherOk = true;
      rerender(withCreate(fileActions, { listingNonce: 1 }));
      expect(((await screen.findByLabelText('File name')) as HTMLInputElement).value).toBe(
        'Untitled.md',
      );
      const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
      expect(
        fetchMock.mock.calls.filter((c) => !String(c[0]).includes(encodeURIComponent('/other')))
          .length,
      ).toBe(1);
    });
  });

  it('returns focus to the New file button when a create is cancelled', async () => {
    setup();
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    fireEvent.keyDown(await screen.findByLabelText('File name'), { key: 'Escape' });
    expect(document.activeElement).toBe(screen.getByLabelText('New file'));
  });

  it('cancels a create with an empty name and returns focus', async () => {
    const { fileActions } = setup();
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const input = await screen.findByLabelText('File name');
    fireEvent.change(input, { target: { value: '  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(fileActions.create).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByLabelText('New file'));
  });

  it('keeps the typed text and selection when the listing refreshes mid-typing', async () => {
    const { rerender, fileActions } = setup({ listingNonce: 0 });
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'draft' } });
    input.setSelectionRange(5, 5);
    rerender(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
        fileActions={fileActions}
        listingNonce={1}
      />,
    );
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
    await flushMicrotasks();
    const after = screen.getByLabelText('File name') as HTMLInputElement;
    expect(after.value).toBe('draft');
    expect(after.selectionStart).toBe(5);
    expect(after.selectionEnd).toBe(5);
  });

  it('sends one request for Enter followed by blur', async () => {
    const { fileActions } = setup();
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const input = await screen.findByLabelText('File name');
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    await flushMicrotasks();
    expect(fileActions.create).toHaveBeenCalledTimes(1);
  });

  it('does not let Escape bubble out of the field', async () => {
    setup();
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    fireEvent.keyDown(await screen.findByLabelText('File name'), { key: 'Escape' });
    document.removeEventListener('keydown', seen);
    expect(seen).not.toHaveBeenCalled();
  });

  it('ignores F2 and Delete on folder rows and while a field is open', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchResolving(browseResult({ directories: [{ name: 'sub', path: '/docs/sub' }] })),
    );
    const { fileActions } = setup();
    const folder = (await screen.findByText('sub')).closest('button')!;
    fireEvent.keyDown(folder, { key: 'F2' });
    fireEvent.keyDown(folder, { key: 'Delete' });
    expect(screen.queryByLabelText('File name')).toBeNull();
    expect(fileActions.trash).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('New file'));
    await screen.findByLabelText('File name');
    const row = screen.getByText('a.md').closest('button')!;
    fireEvent.keyDown(row, { key: 'F2' });
    fireEvent.keyDown(row, { key: 'Delete' });
    expect(screen.getAllByLabelText('File name')).toHaveLength(1);
    expect(fileActions.trash).not.toHaveBeenCalled();
  });

  it('shows a network error and keeps the field', async () => {
    const fa = actions({
      create: vi
        .fn()
        .mockResolvedValue({ ok: false, uncertain: true, error: 'Could not reach md-redline.' }),
    });
    setup({ fileActions: fa as never });
    await screen.findByText('a.md');
    fireEvent.click(screen.getByLabelText('New file'));
    fireEvent.keyDown(await screen.findByLabelText('File name'), { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toBe('Could not reach md-redline.');
    expect(screen.getByLabelText('File name')).toBeTruthy();
  });
});

describe('FileExplorer: folders expanded in place', () => {
  type Answer = BrowseResult | { status: number } | (() => Promise<unknown>);
  const ok = (result: BrowseResult) => ({
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify(result)),
  });
  /** Answers each /api/browse by its folder; `routes` can change during a test. */
  function routeFetch(routes: Record<string, Answer>) {
    const fetchMock = vi.fn((url: string) => {
      const dir = new URL(String(url), 'http://x').searchParams.get('dir') ?? '/docs';
      const answer = routes[dir];
      if (typeof answer === 'function') return answer();
      if (!answer) return Promise.resolve({ ok: false, status: 404, text: () => '{}' });
      if ('status' in answer) {
        return Promise.resolve({
          ok: false,
          status: answer.status,
          text: () => Promise.resolve(JSON.stringify({ error: 'Access denied' })),
        });
      }
      return Promise.resolve(ok(answer));
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  const calls = (fetchMock: ReturnType<typeof vi.fn>, dir: string) =>
    fetchMock.mock.calls.filter(
      (c) => new URL(String(c[0]), 'http://x').searchParams.get('dir') === dir,
    ).length;
  function deferred() {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  }
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
    });

  const docs = browseResult({
    directories: [
      { name: 'sub', path: '/docs/sub' },
      { name: 'empty', path: '/docs/empty' },
    ],
  });
  const sub = browseResult({
    dir: '/docs/sub',
    parent: '/docs',
    directories: [{ name: 'deep', path: '/docs/sub/deep' }],
    files: [{ name: 'x.md', path: '/docs/sub/x.md' }],
    otherFiles: [{ name: 'pic.png', path: '/docs/sub/pic.png' }],
  });
  const deep = browseResult({
    dir: '/docs/sub/deep',
    parent: '/docs/sub',
    files: [{ name: 'y.md', path: '/docs/sub/deep/y.md' }],
  });
  const empty = browseResult({ dir: '/docs/empty', parent: '/docs', files: [] });

  type Props = Partial<React.ComponentProps<typeof FileExplorer>>;
  function setup(props: Props = {}) {
    let current: Props = {
      initialDir: '/docs',
      activeFilePath: null,
      onOpenFile: vi.fn(),
      onClose: vi.fn(),
      ...props,
    };
    const view = () => <FileExplorer {...(current as React.ComponentProps<typeof FileExplorer>)} />;
    const utils = render(view());
    return {
      ...utils,
      update(next: Props) {
        current = { ...current, ...next };
        utils.rerender(view());
      },
    };
  }
  const folder = (path: string) =>
    document.querySelector(`[data-folder-path="${path}"]`) as HTMLButtonElement;
  const click = (el: Element, detail = 1) => fireEvent.click(el, { detail });

  it('a click opens a folder in place and a second click closes it', async () => {
    routeFetch({ '/docs': docs, '/docs/sub': sub });
    setup();
    await screen.findByText('a.md');
    click(folder('/docs/sub'));
    expect(await screen.findByText('x.md')).toBeTruthy();
    expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('deep')).toBeTruthy();
    // Still the same folder on screen.
    expect(screen.getByText('a.md')).toBeTruthy();
    click(folder('/docs/sub'));
    expect(screen.queryByText('x.md')).toBeNull();
    expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('false');
  });

  it('Enter (a click with no count) opens and closes a folder too', async () => {
    routeFetch({ '/docs': docs, '/docs/sub': sub });
    setup();
    await screen.findByText('a.md');
    click(folder('/docs/sub'), 0);
    expect(await screen.findByText('x.md')).toBeTruthy();
  });

  it('a double-click goes into the folder and leaves it as it was', async () => {
    const fetchMock = routeFetch({ '/docs': docs, '/docs/sub': sub });
    const onTreeChange = vi.fn();
    setup({ onTreeChange });
    await screen.findByText('a.md');
    click(folder('/docs/sub'), 1);
    click(folder('/docs/sub'), 2);
    expect(await screen.findByTitle('Go up to docs')).toBeTruthy();
    await screen.findByText('x.md');
    expect(screen.queryByText('a.md')).toBeNull();
    expect(calls(fetchMock, '/docs/sub')).toBeGreaterThanOrEqual(1);
    expect(onTreeChange).toHaveBeenLastCalledWith({ expanded: [], otherOpen: [] });
  });

  it('expands to any depth, each level indented further', async () => {
    routeFetch({ '/docs': docs, '/docs/sub': sub, '/docs/sub/deep': deep });
    setup();
    await screen.findByText('a.md');
    click(folder('/docs/sub'));
    await screen.findByText('deep');
    click(folder('/docs/sub/deep'));
    const y = await screen.findByTitle('/docs/sub/deep/y.md');
    const x = screen.getByTitle('/docs/sub/x.md');
    const a = screen.getByTitle('/docs/a.md');
    const pad = (el: HTMLElement) => parseInt(el.style.paddingLeft, 10);
    expect(pad(x)).toBeGreaterThan(pad(a));
    expect(pad(y)).toBeGreaterThan(pad(x));
    // Files line up with the folder icons beside them.
    expect(pad(a)).toBe(parseInt(folder('/docs/sub').style.paddingLeft, 10) + 16);
  });

  it('says an expanded folder is empty, refused or failed', async () => {
    routeFetch({
      '/docs': browseResult({
        directories: [
          { name: 'empty', path: '/docs/empty' },
          { name: 'locked', path: '/docs/locked' },
          { name: 'broken', path: '/docs/broken' },
        ],
      }),
      '/docs/empty': empty,
      '/docs/locked': { status: 403 },
      '/docs/broken': { status: 500 },
    });
    setup();
    await screen.findByText('a.md');
    click(folder('/docs/empty'));
    click(folder('/docs/locked'));
    click(folder('/docs/broken'));
    expect(await screen.findByText('Empty folder')).toBeTruthy();
    expect(await screen.findByText('No access to this folder')).toBeTruthy();
    expect(await screen.findByText('Access denied')).toBeTruthy();
  });

  it('gives an expanded folder its own other files line', async () => {
    routeFetch({ '/docs': docs, '/docs/sub': sub });
    setup();
    await screen.findByText('a.md');
    click(folder('/docs/sub'));
    const line = await screen.findByRole('treeitem', { name: 'Show 1 other file' });
    expect(screen.queryByText('pic.png')).toBeNull();
    fireEvent.click(line);
    expect(await screen.findByText('pic.png')).toBeTruthy();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('comes back with the same folders open after a remount, level by level', async () => {
    routeFetch({ '/docs': docs, '/docs/sub': sub, '/docs/sub/deep': deep });
    let tree: { expanded: string[]; otherOpen: string[] } | null = null;
    const props = {
      treeMemory: () => tree,
      onTreeChange: (t: { expanded: string[]; otherOpen: string[] }) => (tree = t),
    };
    const first = setup(props);
    await screen.findByText('a.md');
    click(folder('/docs/sub'));
    await screen.findByText('deep');
    click(folder('/docs/sub/deep'));
    await screen.findByText('y.md');
    first.unmount();
    setup(props);
    expect(await screen.findByText('y.md')).toBeTruthy();
    expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
  });

  it('lists open folders again when the folder on screen is re-listed', async () => {
    const fetchMock = routeFetch({ '/docs': docs, '/docs/sub': sub });
    const { update } = setup({ listingNonce: 0 });
    await screen.findByText('a.md');
    click(folder('/docs/sub'));
    await screen.findByText('x.md');
    expect(calls(fetchMock, '/docs/sub')).toBe(1);
    update({ listingNonce: 1 });
    await waitFor(() => expect(calls(fetchMock, '/docs/sub')).toBe(2));
  });

  it('drops an older answer for a folder that lands after a newer one', async () => {
    const first = deferred();
    const second = deferred();
    let n = 0;
    routeFetch({
      '/docs': docs,
      '/docs/sub': () => (++n === 1 ? first.promise : second.promise),
    });
    setup();
    await screen.findByText('a.md');
    click(folder('/docs/sub'));
    click(folder('/docs/sub'));
    click(folder('/docs/sub'));
    await waitFor(() => expect(n).toBe(2));
    second.resolve(ok({ ...sub, files: [{ name: 'new.md', path: '/docs/sub/new.md' }] }));
    expect(await screen.findByText('new.md')).toBeTruthy();
    first.resolve(ok(sub));
    await settle();
    expect(screen.queryByText('x.md')).toBeNull();
  });

  it('opens a folder menu on right-click', async () => {
    routeFetch({ '/docs': docs });
    const onContextMenu = vi.fn();
    setup({ onContextMenu });
    await screen.findByText('a.md');
    fireEvent.contextMenu(folder('/docs/sub'), { clientX: 5, clientY: 6 });
    expect(onContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'directory', path: '/docs/sub', x: 5, y: 6 }),
    );
  });

  it('opening a folder does not pull the list back to the active file', async () => {
    routeFetch({ '/docs': docs, '/docs/sub': sub });
    setup({ activeFilePath: '/docs/a.md' });
    await screen.findByText('a.md');
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scroll.mockClear();
    click(folder('/docs/sub'));
    await screen.findByText('x.md');
    await settle();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('scrolls to the active file once its open folder has listed', async () => {
    const subAnswer = deferred();
    routeFetch({ '/docs': docs, '/docs/sub': () => subAnswer.promise });
    setup({
      activeFilePath: '/docs/sub/x.md',
      treeMemory: () => ({ expanded: ['/docs/sub'], otherOpen: [] }),
    });
    await screen.findByText('a.md');
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scroll.mockClear();
    subAnswer.resolve(ok(sub));
    const x = await screen.findByTitle('/docs/sub/x.md');
    await waitFor(() => expect(scroll.mock.contexts).toContain(x));
  });

  it('opening a closed folder that holds the active file does not scroll to it', async () => {
    routeFetch({ '/docs': docs, '/docs/sub': sub });
    setup({ activeFilePath: '/docs/sub/x.md' });
    await screen.findByText('a.md');
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    await settle();
    scroll.mockClear();
    fireEvent.click(screen.getByRole('treeitem', { name: 'sub' }), { detail: 1 });
    expect(await screen.findByTitle('/docs/sub/x.md')).toBeTruthy();
    await settle();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('two quick clicks on the chevron open and close the folder, never go in', async () => {
    routeFetch({ '/docs': docs, '/docs/sub': sub });
    setup();
    await screen.findByText('a.md');
    const chevron = folder('/docs/sub').querySelector('[data-chevron]')!;
    click(chevron, 1);
    click(chevron, 2);
    await settle();
    expect(screen.getByText('a.md')).toBeTruthy();
    expect(screen.queryByTitle('Go up to docs')).toBeNull();
    expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('false');
  });

  describe('a reveal of a file below the folder on screen', () => {
    it('opens the folders down to it instead of leaving the folder', async () => {
      const fetchMock = routeFetch({ '/docs': docs, '/docs/sub': sub, '/docs/sub/deep': deep });
      const onRevealConsumed = vi.fn();
      const { update } = setup({ onRevealConsumed, activeFilePath: '/docs/a.md' });
      await screen.findByText('a.md');
      update({ initialDir: '/docs/sub/deep', revealNonce: 1, revealPath: '/docs/sub/deep/y.md' });
      const y = await screen.findByTitle('/docs/sub/deep/y.md');
      await waitFor(() => expect(onRevealConsumed).toHaveBeenCalledWith(1));
      expect(screen.getByText('a.md')).toBeTruthy();
      expect(calls(fetchMock, '/docs/sub/deep')).toBe(1);
      expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
      expect(hasClass(y, 'bg-tint')).toBe(true);
    });

    it('waits for a fresh listing of the file folder, not a cached one', async () => {
      // Open sub with its old contents; a duplicate then lands a new file there.
      const refresh = deferred();
      let n = 0;
      routeFetch({
        '/docs': docs,
        '/docs/sub': () => (++n === 1 ? Promise.resolve(ok(sub)) : refresh.promise),
      });
      const onRevealConsumed = vi.fn();
      const { update } = setup({
        onRevealConsumed,
        fileActions: { create: vi.fn(), rename: vi.fn(), failed: vi.fn() },
      });
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      update({
        initialDir: '/docs/sub',
        revealNonce: 1,
        revealPath: '/docs/sub/copy.md',
        flashRequest: { path: '/docs/sub/copy.md', nonce: 1 },
      });
      await settle();
      expect(onRevealConsumed).not.toHaveBeenCalled();
      refresh.resolve(
        ok({ ...sub, files: [...sub.files, { name: 'copy.md', path: '/docs/sub/copy.md' }] }),
      );
      const copy = await screen.findByTitle('/docs/sub/copy.md');
      await waitFor(() => expect(hasClass(copy, 'explorer-row-flash')).toBe(true));
      expect(onRevealConsumed).toHaveBeenCalledWith(1);
    });

    it('opens a rename field two levels down once each level has arrived', async () => {
      const subAnswer = deferred();
      const deepAnswer = deferred();
      routeFetch({
        '/docs': docs,
        '/docs/sub': () => subAnswer.promise,
        '/docs/sub/deep': () => deepAnswer.promise,
      });
      const { update } = setup({
        fileActions: { create: vi.fn(), rename: vi.fn(), failed: vi.fn() },
      });
      await screen.findByText('a.md');
      update({
        initialDir: '/docs/sub/deep',
        revealNonce: 1,
        revealPath: '/docs/sub/deep/y.md',
        renameRequest: { path: '/docs/sub/deep/y.md', nonce: 1 },
      });
      await settle();
      subAnswer.resolve(ok(sub));
      await settle();
      expect(screen.queryByLabelText('File name')).toBeNull();
      deepAnswer.resolve(ok(deep));
      const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
      expect(input.value).toBe('y.md');
      const row = input.closest('div') as HTMLElement;
      expect(parseInt(row.style.paddingLeft, 10)).toBeGreaterThan(12);
    });

    it('keeps going when the folder on screen is re-listed mid-way', async () => {
      const deepAnswer = deferred();
      routeFetch({
        '/docs': docs,
        '/docs/sub': sub,
        '/docs/sub/deep': () => deepAnswer.promise,
      });
      const onRevealConsumed = vi.fn();
      const { update } = setup({ onRevealConsumed, listingNonce: 0 });
      await screen.findByText('a.md');
      update({ initialDir: '/docs/sub/deep', revealNonce: 1, revealPath: '/docs/sub/deep/y.md' });
      await screen.findByText('deep');
      update({ listingNonce: 1 });
      await settle();
      deepAnswer.resolve(ok(deep));
      await waitFor(() => expect(onRevealConsumed).toHaveBeenCalledWith(1));
      expect(screen.getByText('y.md')).toBeTruthy();
      expect(screen.getByText('a.md')).toBeTruthy();
    });

    it('is spent when the reader goes elsewhere first, and a later move is followed', async () => {
      const deepAnswer = deferred();
      routeFetch({
        '/docs': docs,
        '/docs/sub': sub,
        '/docs/sub/deep': () => deepAnswer.promise,
        '/elsewhere': browseResult({
          dir: '/elsewhere',
          parent: '/',
          files: [{ name: 'q.md', path: '/elsewhere/q.md' }],
        }),
      });
      const onRevealConsumed = vi.fn();
      const { update } = setup({ onRevealConsumed, placement: 0 });
      await screen.findByText('a.md');
      update({ initialDir: '/docs/sub/deep', revealNonce: 1, revealPath: '/docs/sub/deep/y.md' });
      await screen.findByText('deep');
      // Into sub before deep has listed.
      click(folder('/docs/sub'), 1);
      click(folder('/docs/sub'), 2);
      await screen.findByTitle('Go up to docs');
      await waitFor(() => expect(onRevealConsumed).toHaveBeenCalledWith(1));
      // The app then moves the panel: it goes there, not back to the reveal.
      update({ initialDir: '/elsewhere', placement: 1 });
      expect(await screen.findByText('q.md')).toBeTruthy();
    });

    it('carries on in place when the panel comes back mid-reveal', async () => {
      const deepAnswer = deferred();
      routeFetch({
        '/docs': docs,
        '/docs/sub': sub,
        '/docs/sub/deep': () => deepAnswer.promise,
      });
      let memory: { dir: string; placement: number; revealNonce: number } | null = null;
      let tree: { expanded: string[]; otherOpen: string[] } | null = null;
      const props = {
        memory: () => memory,
        onRemember: (m: typeof memory) => (memory = m),
        treeMemory: () => tree,
        onTreeChange: (t: typeof tree) => (tree = t),
        onRevealConsumed: vi.fn(),
      };
      const first = setup(props);
      await screen.findByText('a.md');
      first.update({
        initialDir: '/docs/sub/deep',
        revealNonce: 1,
        revealPath: '/docs/sub/deep/y.md',
      });
      await screen.findByText('deep');
      first.unmount();
      deepAnswer.resolve(ok(deep));
      setup({
        ...props,
        initialDir: '/docs/sub/deep',
        revealNonce: 1,
        revealPath: '/docs/sub/deep/y.md',
      });
      expect(await screen.findByText('y.md')).toBeTruthy();
      expect(screen.getByText('a.md')).toBeTruthy();
      await waitFor(() => expect(props.onRevealConsumed).toHaveBeenCalledWith(1));
    });

    describe('a rename or flash waiting on a reveal when the panel hides', () => {
      // The app drops a request once the panel has taken it, so what was
      // still waiting is kept above the panel, as `memory` is.
      function hideMidReveal(request: Props) {
        const deepAnswer = deferred();
        routeFetch({
          '/docs': docs,
          '/docs/sub': sub,
          '/docs/sub/deep': () => deepAnswer.promise,
        });
        let pending: ExplorerPendingRequests | null = null;
        const props: Props = {
          fileActions: { create: vi.fn(), rename: vi.fn(), failed: vi.fn() },
          pendingRequests: () => pending,
          onPendingRequests: (p) => (pending = p),
        };
        const first = setup(props);
        return {
          deepAnswer,
          props,
          async hide() {
            await screen.findByText('a.md');
            first.update({
              initialDir: '/docs/sub/deep',
              revealNonce: 1,
              revealPath: '/docs/sub/deep/y.md',
              ...request,
            });
            await screen.findByText('deep');
            first.unmount();
          },
        };
      }

      it('still opens the rename field when the panel comes back', async () => {
        const run = hideMidReveal({ renameRequest: { path: '/docs/sub/deep/y.md', nonce: 1 } });
        await run.hide();
        run.deepAnswer.resolve(ok(deep));
        setup({
          ...run.props,
          initialDir: '/docs/sub/deep',
          revealNonce: 1,
          revealPath: '/docs/sub/deep/y.md',
        });
        const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
        expect(input.value).toBe('y.md');
      });

      it('still flashes the row when the panel comes back', async () => {
        const run = hideMidReveal({ flashRequest: { path: '/docs/sub/deep/y.md', nonce: 1 } });
        await run.hide();
        run.deepAnswer.resolve(ok(deep));
        setup({
          ...run.props,
          initialDir: '/docs/sub/deep',
          revealNonce: 1,
          revealPath: '/docs/sub/deep/y.md',
        });
        const y = await screen.findByTitle('/docs/sub/deep/y.md');
        await waitFor(() => expect(hasClass(y, 'explorer-row-flash')).toBe(true));
      });

      it('is dropped when a later reveal came while the panel was hidden', async () => {
        const run = hideMidReveal({ renameRequest: { path: '/docs/sub/deep/y.md', nonce: 1 } });
        await run.hide();
        run.deepAnswer.resolve(ok(deep));
        setup({
          ...run.props,
          initialDir: '/docs/sub/deep',
          revealNonce: 2,
          revealPath: '/docs/sub/deep/y.md',
        });
        await screen.findByText('y.md');
        await settle();
        expect(screen.queryByLabelText('File name')).toBeNull();
      });

      it('is dropped when the setting is turned off while it waits', async () => {
        const deepAnswer = deferred();
        routeFetch({
          '/docs': docs,
          '/docs/sub': sub,
          '/docs/sub/deep': () => deepAnswer.promise,
        });
        let pending: ExplorerPendingRequests | null = null;
        const actions = { create: vi.fn(), rename: vi.fn(), failed: vi.fn() };
        const view = setup({
          fileActions: actions,
          pendingRequests: () => pending,
          onPendingRequests: (p) => (pending = p),
        });
        await screen.findByText('a.md');
        view.update({
          initialDir: '/docs/sub/deep',
          revealNonce: 1,
          revealPath: '/docs/sub/deep/y.md',
          renameRequest: { path: '/docs/sub/deep/y.md', nonce: 1 },
        });
        await screen.findByText('deep');
        view.update({ fileActions: undefined });
        view.update({ fileActions: actions });
        view.unmount();
        expect(pending).toBeNull();
        deepAnswer.resolve(ok(deep));
        setup({
          fileActions: actions,
          initialDir: '/docs/sub/deep',
          revealNonce: 1,
          revealPath: '/docs/sub/deep/y.md',
          pendingRequests: () => pending,
        });
        await screen.findByText('y.md');
        await settle();
        expect(screen.queryByLabelText('File name')).toBeNull();
      });

      it('is served once: hiding again after it opened does not bring it back', async () => {
        const run = hideMidReveal({ renameRequest: { path: '/docs/sub/deep/y.md', nonce: 1 } });
        await run.hide();
        run.deepAnswer.resolve(ok(deep));
        const reveal = {
          initialDir: '/docs/sub/deep',
          revealNonce: 1,
          revealPath: '/docs/sub/deep/y.md',
        };
        const second = setup({ ...run.props, ...reveal });
        await screen.findByLabelText('File name');
        second.unmount();
        setup({ ...run.props, ...reveal, revealConsumedNonce: 1 });
        await screen.findByText('y.md');
        await settle();
        expect(screen.queryByLabelText('File name')).toBeNull();
      });
    });

    describe('a New file waiting on its folder when the panel hides (#453)', () => {
      // What App keeps above the panel: where it was, its open folders, and
      // what was still waiting.
      function hideWhileListing(held: string) {
        const answer = deferred();
        let holding = true;
        const fetchMock = routeFetch({
          '/docs': docs,
          '/docs/sub': () =>
            holding && held === '/docs/sub' ? answer.promise : Promise.resolve(ok(sub)),
          '/docs/sub/deep': () =>
            holding && held === '/docs/sub/deep' ? answer.promise : Promise.resolve(ok(deep)),
        });
        let pending: ExplorerPendingRequests | null = null;
        let memory: ExplorerMemory | null = null;
        let tree = { expanded: [] as string[], otherOpen: [] as string[] };
        const props: Props = {
          fileActions: { create: vi.fn(), rename: vi.fn(), failed: vi.fn() },
          placement: 0,
          revealNonce: 0,
          pendingRequests: () => pending,
          onPendingRequests: (p) => (pending = p),
          memory: () => memory,
          onRemember: (m) => (memory = m),
          treeMemory: () => tree,
          onTreeChange: (t) => (tree = t),
        };
        return { fetchMock, props, pending: () => pending, release: () => (holding = false) };
      }
      const field = () => screen.findByLabelText('File name');

      it('opens the field in the folder it was asked for when the panel comes back', async () => {
        const run = hideWhileListing('/docs/sub');
        const first = setup(run.props);
        await screen.findByText('a.md');
        const asked = { initialDir: '/docs/sub', placement: 1, revealNonce: 1 };
        first.update({ ...asked, createRequest: { dir: '/docs/sub', nonce: 1 } });
        first.unmount();
        run.release();
        setup({ ...run.props, ...asked });
        await field();
        expect(screen.getByTitle('Go up to docs')).toBeTruthy();
        expect(run.pending()).toBeNull();
      });

      it('goes to that folder when the app had not moved the panel there', async () => {
        const run = hideWhileListing('/docs/sub');
        const first = setup(run.props);
        await screen.findByText('a.md');
        first.update({ createRequest: { dir: '/docs/sub', nonce: 1 } });
        first.unmount();
        run.release();
        setup(run.props);
        await field();
        expect(screen.getByTitle('Go up to docs')).toBeTruthy();
      });

      it('opens it in place again when it came from a folder row', async () => {
        const run = hideWhileListing('/docs/sub');
        const first = setup(run.props);
        await screen.findByText('a.md');
        first.update({ createRequest: { dir: '/docs/sub', nonce: 1, inPlace: true } });
        await waitFor(() => expect(calls(run.fetchMock, '/docs/sub')).toBe(1));
        first.unmount();
        run.release();
        setup(run.props);
        await field();
        expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByText('a.md')).toBeTruthy();
      });

      it('waits for the folders above it to list again first', async () => {
        const run = hideWhileListing('/docs/sub/deep');
        const first = setup(run.props);
        await screen.findByText('a.md');
        fireEvent.click(folder('/docs/sub'), { detail: 1 });
        await screen.findByText('x.md');
        first.update({ createRequest: { dir: '/docs/sub/deep', nonce: 1, inPlace: true } });
        await waitFor(() => expect(calls(run.fetchMock, '/docs/sub/deep')).toBe(1));
        first.unmount();
        run.release();
        setup(run.props);
        await field();
        expect(folder('/docs/sub/deep').getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByText('a.md')).toBeTruthy();
      });

      it.each([
        ['a folder of its own', false],
        ['a folder row', true],
      ])('is dropped when the app has moved the panel on since, from %s', async (_, inPlace) => {
        const run = hideWhileListing('/docs/sub');
        const first = setup(run.props);
        await screen.findByText('a.md');
        first.update({ createRequest: { dir: '/docs/sub', nonce: 1, inPlace } });
        first.unmount();
        run.release();
        setup({ ...run.props, placement: 1 });
        await screen.findByText('a.md');
        await settle();
        expect(screen.queryByLabelText('File name')).toBeNull();
      });

      it('is dropped when the setting is turned off while it waits', async () => {
        const run = hideWhileListing('/docs/sub');
        const first = setup(run.props);
        await screen.findByText('a.md');
        first.update({ createRequest: { dir: '/docs/sub', nonce: 1 } });
        first.update({ fileActions: undefined });
        first.unmount();
        expect(run.pending()).toBeNull();
      });

      it('is dropped when a folder above it closes before its row is back', async () => {
        // Asked from /docs/sub/deep/inner, with both folders above it open.
        const run = hideWhileListing('');
        const subAnswer = deferred();
        routeFetch({
          '/docs': docs,
          '/docs/sub': () => subAnswer.promise,
          '/docs/sub/deep': browseResult({
            dir: '/docs/sub/deep',
            parent: '/docs/sub',
            directories: [{ name: 'inner', path: '/docs/sub/deep/inner' }],
          }),
          '/docs/sub/deep/inner': browseResult({
            dir: '/docs/sub/deep/inner',
            parent: '/docs/sub/deep',
          }),
        });
        const inner = '/docs/sub/deep/inner';
        const kept: ExplorerPendingRequests = {
          rename: null,
          flash: null,
          create: { dir: inner, inPlace: true, placed: { placement: 0, revealNonce: 0 } },
        };
        setup({
          ...run.props,
          pendingRequests: () => kept,
          treeMemory: () => ({ expanded: ['/docs/sub', '/docs/sub/deep', inner], otherOpen: [] }),
        });
        await screen.findByText('a.md');
        fireEvent.click(folder('/docs/sub'), { detail: 1 });
        await settle();
        subAnswer.resolve(ok(sub));
        fireEvent.click(folder('/docs/sub'), { detail: 1 });
        await screen.findByText('inner');
        await settle();
        expect(screen.queryByLabelText('File name')).toBeNull();
      });

      it('comes back to the folder it showed when that folder cannot be listed', async () => {
        const run = hideWhileListing('/docs/sub');
        const first = setup(run.props);
        await screen.findByText('a.md');
        first.update({ createRequest: { dir: '/docs/sub', nonce: 1 } });
        first.unmount();
        routeFetch({ '/docs': docs });
        setup(run.props);
        expect(await screen.findByText('a.md')).toBeTruthy();
        await settle();
        expect(screen.queryByLabelText('File name')).toBeNull();
      });

      it.each([
        ['a folder of its own', false],
        ['a folder row', true],
      ])('is dropped when the reader had left for another folder, from %s', async (_, inPlace) => {
        const run = hideWhileListing('/docs/sub');
        const first = setup(run.props);
        await screen.findByText('a.md');
        first.update({ createRequest: { dir: '/docs/sub', nonce: 1, inPlace } });
        // A second click goes into the folder, whose listing has not come either.
        fireEvent.click(folder('/docs/empty'), { detail: 2 });
        first.unmount();
        expect(run.pending()).toBeNull();
      });

      it('is served once: hiding again after it opened does not bring it back', async () => {
        const run = hideWhileListing('/docs/sub');
        const first = setup(run.props);
        await screen.findByText('a.md');
        first.update({ createRequest: { dir: '/docs/sub', nonce: 1, inPlace: true } });
        first.unmount();
        run.release();
        const second = setup(run.props);
        await field();
        second.unmount();
        setup(run.props);
        await screen.findByText('x.md');
        await settle();
        expect(screen.queryByLabelText('File name')).toBeNull();
      });
    });

    it('is spent by a later placement, which never falls back to the revealed folder', async () => {
      const elsewhere = deferred();
      routeFetch({
        '/docs': docs,
        '/a': () => elsewhere.promise,
        '/c': browseResult({
          dir: '/c',
          parent: '/',
          files: [{ name: 'c.md', path: '/c/c.md' }],
        }),
      });
      const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
      const onRevealConsumed = vi.fn();
      const { update } = setup({ onRevealConsumed, placement: 0 });
      await screen.findByText('a.md');
      // A reveal outside the folder on screen, then a file opened from
      // outside before its folder has listed.
      update({ initialDir: '/a', placement: 1, revealNonce: 1, revealPath: '/a/spec.md' });
      update({ initialDir: '/c', placement: 2 });
      expect(await screen.findByText('c.md')).toBeTruthy();
      await waitFor(() => expect(onRevealConsumed).toHaveBeenCalledWith(1));
      await settle();
      expect(calls(fetchMock, '/a')).toBe(1);
      expect(screen.getByText('c.md')).toBeTruthy();
    });

    it('a panel hidden mid-reveal follows a later placement when it comes back', async () => {
      const aAnswer = deferred();
      routeFetch({
        '/docs': docs,
        '/a': () => aAnswer.promise,
        '/z': browseResult({
          dir: '/z',
          parent: '/',
          files: [{ name: 'z.md', path: '/z/z.md' }],
        }),
      });
      const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
      const first = setup({ placement: 0 });
      await screen.findByText('a.md');
      first.update({ initialDir: '/a', placement: 1, revealNonce: 1, revealPath: '/a/b/x.md' });
      first.unmount();
      setup({ initialDir: '/z', placement: 2, revealNonce: 1, revealPath: '/a/b/x.md' });
      expect(await screen.findByText('z.md')).toBeTruthy();
      await settle();
      expect(calls(fetchMock, '/a/b')).toBe(0);
      expect(screen.getByText('z.md')).toBeTruthy();
    });

    it('lists the file folder itself when a folder on the way is not listed', async () => {
      routeFetch({
        '/docs': docs,
        '/docs/.hidden': browseResult({
          dir: '/docs/.hidden',
          parent: '/docs',
          files: [{ name: 'h.md', path: '/docs/.hidden/h.md' }],
        }),
      });
      const onRevealConsumed = vi.fn();
      const { update } = setup({ onRevealConsumed });
      await screen.findByText('a.md');
      update({ initialDir: '/docs/.hidden', revealNonce: 1, revealPath: '/docs/.hidden/h.md' });
      expect(await screen.findByTitle('Go up to docs')).toBeTruthy();
      expect(screen.getByText('h.md')).toBeTruthy();
      await waitFor(() => expect(onRevealConsumed).toHaveBeenCalledWith(1));
    });

    it('drops a rename whose reveal failed, and a later re-listing does not revive it', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': { status: 500 } });
      const { update } = setup({
        fileActions: { create: vi.fn(), rename: vi.fn(), failed: vi.fn() },
        listingNonce: 0,
      });
      await screen.findByText('a.md');
      update({
        initialDir: '/docs/sub',
        revealNonce: 1,
        revealPath: '/docs/sub/x.md',
        renameRequest: { path: '/docs/sub/x.md', nonce: 1 },
      });
      await settle();
      // The fallback listing of /docs/sub fails too.
      expect(screen.queryByLabelText('File name')).toBeNull();
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      update({ listingNonce: 1 });
      await settle();
      expect(screen.queryByLabelText('File name')).toBeNull();
    });
  });

  it('a reveal outside the folder on screen goes to the file folder', async () => {
    routeFetch({
      '/docs': docs,
      '/elsewhere': browseResult({
        dir: '/elsewhere',
        parent: '/',
        files: [{ name: 'q.md', path: '/elsewhere/q.md' }],
      }),
    });
    const { update } = setup();
    await screen.findByText('a.md');
    update({ initialDir: '/elsewhere', revealNonce: 1, revealPath: '/elsewhere/q.md' });
    expect(await screen.findByText('q.md')).toBeTruthy();
    expect(screen.queryByText('a.md')).toBeNull();
  });

  it('a reveal of a folder alone goes into it', async () => {
    routeFetch({ '/docs': docs, '/docs/sub': sub });
    const { update } = setup();
    await screen.findByText('a.md');
    update({ initialDir: '/docs/sub', revealNonce: 1 });
    expect(await screen.findByTitle('Go up to docs')).toBeTruthy();
    expect(screen.queryByText('a.md')).toBeNull();
  });
  describe('New File… on a folder row (inPlace)', () => {
    const fileActions = () => ({
      create: vi.fn().mockResolvedValue({ ok: true, path: '/docs/sub/new.md' }),
      rename: vi.fn(),
      failed: vi.fn(),
    });
    const inPlace = (dir: string, nonce = 1) => ({
      createRequest: { dir, nonce, inPlace: true },
    });
    const field = () => screen.findByLabelText('File name') as Promise<HTMLInputElement>;

    it('opens the folder in place and puts the field among its rows, the root unchanged', async () => {
      const fetchMock = routeFetch({
        '/docs': docs,
        '/docs/sub': {
          ...sub,
          files: [...sub.files, { name: 'Untitled.md', path: '/docs/sub/Untitled.md' }],
        },
      });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      const input = await field();
      // Named against that folder's own files.
      expect(input.value).toBe('Untitled 2.md');
      expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
      // Still the same folder on screen; nothing went into /docs/sub.
      expect(screen.getByText('a.md')).toBeTruthy();
      expect(screen.queryByTitle('Go up to docs')).toBeNull();
      expect(calls(fetchMock, '/docs')).toBe(1);
      // After the subfolders, before the files, at the files' indent.
      const x = screen.getByTitle('/docs/sub/x.md');
      const row = input.closest('div[style]') as HTMLElement;
      expect(folder('/docs/sub/deep').compareDocumentPosition(input)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      expect(input.compareDocumentPosition(x)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(row.style.paddingLeft).toBe(x.style.paddingLeft);
    });

    it('creates the file in that folder and keeps it open', async () => {
      const fetchMock = routeFetch({ '/docs': docs, '/docs/sub': sub });
      const actions = fileActions();
      const { update } = setup({ fileActions: actions });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      const input = await field();
      fireEvent.change(input, { target: { value: 'new.md' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(actions.create).toHaveBeenCalledWith('/docs/sub', 'new.md');
      await waitFor(() => expect(screen.queryByLabelText('File name')).toBeNull());
      // The folder on screen and the open folder are listed again.
      await waitFor(() => expect(calls(fetchMock, '/docs')).toBe(2));
      await waitFor(() => expect(calls(fetchMock, '/docs/sub')).toBe(2));
      expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText('a.md')).toBeTruthy();
    });

    it('waits for the folder listing before opening the field', async () => {
      const pending = deferred();
      routeFetch({
        '/docs': docs,
        '/docs/sub': () => pending.promise.then(() => ok(sub)),
      });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      await settle();
      expect(screen.queryByLabelText('File name')).toBeNull();
      pending.resolve(undefined);
      expect((await field()).value).toBe('Untitled.md');
    });

    it('opens the field at once in a folder already open', async () => {
      const fetchMock = routeFetch({ '/docs': docs, '/docs/sub': sub });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      update(inPlace('/docs/sub'));
      expect((await field()).value).toBe('Untitled.md');
      expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
      expect(calls(fetchMock, '/docs/sub')).toBe(1);
    });

    it('opens a nested open folder in place too', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub, '/docs/sub/deep': deep });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      await screen.findByText('deep');
      update(inPlace('/docs/sub/deep'));
      const input = await field();
      const y = screen.getByTitle('/docs/sub/deep/y.md');
      expect((input.closest('div[style]') as HTMLElement).style.paddingLeft).toBe(
        y.style.paddingLeft,
      );
      expect(screen.getByText('a.md')).toBeTruthy();
    });

    it('opens nothing when the folder cannot be listed, and a later open does not revive it', async () => {
      const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': { status: 500 } };
      routeFetch(routes);
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      expect(await screen.findByText('Access denied')).toBeTruthy();
      await settle();
      expect(screen.queryByLabelText('File name')).toBeNull();
      routes['/docs/sub'] = sub;
      click(folder('/docs/sub'));
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      await settle();
      expect(screen.queryByLabelText('File name')).toBeNull();
    });

    it('is not dropped by an error left from an earlier opening of the folder', async () => {
      const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': { status: 500 } };
      routeFetch(routes);
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      expect(await screen.findByText('Access denied')).toBeTruthy();
      click(folder('/docs/sub'));
      routes['/docs/sub'] = sub;
      update(inPlace('/docs/sub'));
      expect((await field()).value).toBe('Untitled.md');
    });

    it('is dropped when the reader closes the folder before it lists', async () => {
      const pending = deferred();
      routeFetch({
        '/docs': docs,
        '/docs/sub': () => pending.promise.then(() => ok(sub)),
      });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      await settle();
      click(folder('/docs/sub'));
      pending.resolve(undefined);
      await settle();
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      await settle();
      expect(screen.queryByLabelText('File name')).toBeNull();
    });

    it('asks again for an open folder whose listing failed, then opens the field', async () => {
      const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': { status: 500 } };
      const fetchMock = routeFetch(routes);
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      expect(await screen.findByText('Access denied')).toBeTruthy();
      routes['/docs/sub'] = sub;
      update(inPlace('/docs/sub'));
      expect((await field()).value).toBe('Untitled.md');
      expect(calls(fetchMock, '/docs/sub')).toBe(2);
      expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
    });

    it('leaves a field the reader opened while the folder was loading', async () => {
      const pending = deferred();
      routeFetch({
        '/docs': docs,
        '/docs/sub': () => pending.promise.then(() => ok(sub)),
      });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      await settle();
      fireEvent.keyDown(screen.getByTitle('/docs/c.md'), { key: 'F2' });
      expect((await field()).value).toBe('c.md');
      pending.resolve(undefined);
      await screen.findByText('x.md');
      await settle();
      expect((screen.getByLabelText('File name') as HTMLInputElement).value).toBe('c.md');
    });

    it('does not call a folder empty while its new-file field is open', async () => {
      routeFetch({ '/docs': docs, '/docs/empty': empty });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update(inPlace('/docs/empty'));
      expect((await field()).value).toBe('Untitled.md');
      expect(screen.queryByText('Empty folder')).toBeNull();
      fireEvent.keyDown(screen.getByLabelText('File name'), { key: 'Escape' });
      expect(await screen.findByText('Empty folder')).toBeTruthy();
    });

    it('says a file was not made when its folder was closed meanwhile (#454)', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      const request = deferred();
      const actions = { ...fileActions(), create: vi.fn().mockReturnValue(request.promise) };
      const { update } = setup({ fileActions: actions });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      const input = await field();
      fireEvent.change(input, { target: { value: 'x' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      click(folder('/docs/sub'));
      expect(screen.queryByLabelText('File name')).toBeNull();
      request.resolve({ ok: false, error: 'A file named x.md already exists.' });
      await waitFor(() =>
        expect(actions.failed).toHaveBeenCalledWith(
          "Couldn't create x.md. A file named x.md already exists.",
        ),
      );
      expect(actions.failed).toHaveBeenCalledTimes(1);
    });

    it('says so when the listing itself went meanwhile, and leaves a lost answer open (#454)', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      const request = deferred();
      const actions = { ...fileActions(), create: vi.fn().mockReturnValue(request.promise) };
      const { update } = setup({ fileActions: actions });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      const input = await field();
      fireEvent.change(input, { target: { value: 'x' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      // The app points the panel at a folder that can't be listed.
      update({ initialDir: '/gone', placement: 9 });
      await waitFor(() => expect(screen.queryByLabelText('File name')).toBeNull());
      request.resolve({ ok: false, uncertain: true, error: 'Could not reach md-redline.' });
      await waitFor(() =>
        expect(actions.failed).toHaveBeenCalledWith(
          'x.md may not have been created. Could not reach md-redline.',
        ),
      );
    });

    it('closing the folder backs out of the field without creating a file', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      const actions = fileActions();
      const { update } = setup({ fileActions: actions });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      await field();
      // The press keeps focus in the field (no blur to commit it).
      expect(fireEvent.mouseDown(folder('/docs/sub'), { button: 0 })).toBe(false);
      click(folder('/docs/sub'));
      expect(screen.queryByLabelText('File name')).toBeNull();
      expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(folder('/docs/sub'));
      await settle();
      expect(actions.create).not.toHaveBeenCalled();
    });

    it('keeps the field when a press on its folder ends without a click', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      const input = await field();
      fireEvent.change(input, { target: { value: 'half' } });
      fireEvent.mouseDown(folder('/docs/sub'), { button: 0 });
      // Dragged off: no click follows.
      expect((screen.getByLabelText('File name') as HTMLInputElement).value).toBe('half');
      expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
    });

    it('is dropped when Editing is turned off while the folder loads', async () => {
      const pending = deferred();
      routeFetch({
        '/docs': docs,
        '/docs/sub': () => pending.promise.then(() => ok(sub)),
      });
      const actions = fileActions();
      const { update } = setup({ fileActions: actions });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      await settle();
      update({ fileActions: undefined });
      pending.resolve(undefined);
      await screen.findByText('x.md');
      await settle();
      update({ fileActions: actions });
      await settle();
      expect(screen.queryByLabelText('File name')).toBeNull();
    });

    it('returns focus to the folder row on Escape', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub'));
      fireEvent.keyDown(await field(), { key: 'Escape' });
      expect(screen.queryByLabelText('File name')).toBeNull();
      expect(document.activeElement).toBe(folder('/docs/sub'));
    });

    it('goes into a folder whose row is not on screen, as before', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub, '/docs/sub/deep': deep });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update(inPlace('/docs/sub/deep'));
      expect((await field()).value).toBe('Untitled.md');
      expect(await screen.findByTitle('Go up to sub')).toBeTruthy();
      expect(screen.queryByText('a.md')).toBeNull();
    });

    it('without inPlace, goes into the folder as before', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      const { update } = setup({ fileActions: fileActions() });
      await screen.findByText('a.md');
      update({ createRequest: { dir: '/docs/sub', nonce: 1 } });
      expect((await field()).value).toBe('Untitled.md');
      expect(await screen.findByTitle('Go up to docs')).toBeTruthy();
      expect(screen.queryByText('a.md')).toBeNull();
    });
  });

  describe('closing a folder that holds a rename field (#449)', () => {
    const fileActions = () => ({ create: vi.fn(), rename: vi.fn(), failed: vi.fn() });
    /** Opens /docs/sub (and /docs/sub/deep when asked) and starts renaming `path`. */
    async function renaming(path: string, openDeep = false) {
      routeFetch({ '/docs': docs, '/docs/sub': sub, '/docs/sub/deep': deep });
      const actions = fileActions();
      setup({ fileActions: actions });
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      if (openDeep) {
        click(folder('/docs/sub/deep'));
        await screen.findByText('y.md');
      }
      const name = path.slice(path.lastIndexOf('/') + 1);
      fireEvent.keyDown(screen.getByText(name).closest('button')!, { key: 'F2' });
      const input = (await screen.findByLabelText('File name')) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'half typed.md' } });
      return actions;
    }

    it('cancels the rename, keeps the old name and focuses the folder row', async () => {
      const actions = await renaming('/docs/sub/x.md');
      // The press keeps focus in the field (no blur to commit it).
      expect(fireEvent.mouseDown(folder('/docs/sub'), { button: 0 })).toBe(false);
      click(folder('/docs/sub'));
      expect(screen.queryByLabelText('File name')).toBeNull();
      expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(folder('/docs/sub'));
      await settle();
      expect(actions.rename).not.toHaveBeenCalled();
      // Opened again, the file still has its old name.
      click(folder('/docs/sub'));
      expect(await screen.findByText('x.md')).toBeTruthy();
    });

    it('cancels a rename in a folder below the one closed', async () => {
      const actions = await renaming('/docs/sub/deep/y.md', true);
      expect(fireEvent.mouseDown(folder('/docs/sub'), { button: 0 })).toBe(false);
      click(folder('/docs/sub'));
      expect(screen.queryByLabelText('File name')).toBeNull();
      expect(document.activeElement).toBe(folder('/docs/sub'));
      await settle();
      expect(actions.rename).not.toHaveBeenCalled();
    });

    it('keeps the field when a press on its folder ends without a click', async () => {
      await renaming('/docs/sub/x.md');
      fireEvent.mouseDown(folder('/docs/sub'), { button: 0 });
      // Dragged off: no click follows.
      expect((screen.getByLabelText('File name') as HTMLInputElement).value).toBe('half typed.md');
      expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
    });

    it('leaves a rename alone when a folder that does not hold it closes', async () => {
      await renaming('/docs/sub/x.md', true);
      // /docs/sub/deep is open but x.md is not inside it.
      expect(fireEvent.mouseDown(folder('/docs/sub/deep'), { button: 0 })).toBe(true);
      click(folder('/docs/sub/deep'));
      expect(folder('/docs/sub/deep').getAttribute('aria-expanded')).toBe('false');
      expect((screen.getByLabelText('File name') as HTMLInputElement).value).toBe('half typed.md');
    });
  });

  describe('tree keys', () => {
    const item = (name: string) => screen.getByRole('treeitem', { name });
    const focused = () => (document.activeElement as HTMLElement | null)?.textContent?.trim();
    /** Presses a key on the focused row; true when the tree took it. */
    const press = (key: string, init: Record<string, unknown> = {}) =>
      !fireEvent.keyDown(document.activeElement!, { key, ...init });
    const tabStops = () => screen.getAllByRole('treeitem').filter((el) => el.tabIndex === 0);

    it('is a tree of rows with their level, position and open state', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      setup();
      await screen.findByText('a.md');
      const tree = screen.getByRole('tree', { name: 'Files in docs' });
      expect(tree).toBeTruthy();
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      expect(item('sub').getAttribute('aria-expanded')).toBe('true');
      expect(item('empty').getAttribute('aria-expanded')).toBe('false');
      expect(item('Go up to /').getAttribute('aria-level')).toBe('1');
      expect(item('a.md').getAttribute('aria-level')).toBe('1');
      expect(item('x.md').getAttribute('aria-level')).toBe('2');
      // Root: .., sub, empty, a, b, c. In sub: deep, x.md, the other files line.
      expect(item('a.md').getAttribute('aria-posinset')).toBe('4');
      expect(item('a.md').getAttribute('aria-setsize')).toBe('6');
      expect(item('x.md').getAttribute('aria-posinset')).toBe('2');
      expect(item('x.md').getAttribute('aria-setsize')).toBe('3');
      expect(item('Show 1 other file').getAttribute('aria-expanded')).toBe('false');
      // A file has no open state.
      expect(item('a.md').hasAttribute('aria-expanded')).toBe(false);
      // An open folder's rows sit in a group.
      expect(item('x.md').closest('[role="group"]')).toBeTruthy();
      expect(item('a.md').closest('[role="group"]')).toBeNull();
    });

    it('is one Tab stop: the open file, else the first row', async () => {
      routeFetch({ '/docs': docs });
      const { update } = setup({ activeFilePath: '/docs/b.md' });
      await screen.findByText('a.md');
      await waitFor(() => expect(tabStops()).toEqual([item('b.md')]));
      update({ activeFilePath: null });
      await waitFor(() => expect(tabStops()).toEqual([item('Go up to /')]));
    });

    it('Up and Down move through the visible rows and stop at the ends', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      setup();
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      item('Go up to /').focus();
      expect(press('ArrowUp')).toBe(true);
      expect(document.activeElement).toBe(item('Go up to /'));
      const seen: (string | undefined)[] = [];
      for (let i = 0; i < 9; i++) {
        press('ArrowDown');
        seen.push(focused());
      }
      expect(seen).toEqual([
        'sub',
        'deep',
        'x.md',
        'Show 1 other file',
        'empty',
        'a.md',
        'b.md',
        'c.md',
        'c.md',
      ]);
      press('ArrowUp');
      expect(focused()).toBe('b.md');
      // The row that has focus is the one Tab stop.
      expect(tabStops()).toEqual([item('b.md')]);
    });

    it('Home and End go to the first and last rows', async () => {
      routeFetch({ '/docs': docs });
      setup();
      await screen.findByText('a.md');
      item('a.md').focus();
      expect(press('End')).toBe(true);
      expect(focused()).toBe('c.md');
      expect(press('Home')).toBe(true);
      expect(document.activeElement).toBe(item('Go up to /'));
    });

    it('Right opens a folder, then steps to its first row', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      setup();
      await screen.findByText('a.md');
      item('sub').focus();
      expect(press('ArrowRight')).toBe(true);
      expect(await screen.findByText('x.md')).toBeTruthy();
      expect(focused()).toBe('sub');
      press('ArrowRight');
      expect(focused()).toBe('deep');
    });

    it('Right on an open folder with nothing listed stays put', async () => {
      routeFetch({ '/docs': docs, '/docs/empty': empty });
      setup();
      await screen.findByText('a.md');
      item('empty').focus();
      press('ArrowRight');
      await screen.findByText('Empty folder');
      press('ArrowRight');
      expect(focused()).toBe('empty');
      press('ArrowDown');
      // The note is not a row.
      expect(focused()).toBe('a.md');
    });

    it('Left closes an open folder, else steps to the folder above', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub, '/docs/sub/deep': deep });
      setup();
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      await screen.findByText('deep');
      click(folder('/docs/sub/deep'));
      await screen.findByText('y.md');
      item('y.md').focus();
      expect(press('ArrowLeft')).toBe(true);
      expect(focused()).toBe('deep');
      press('ArrowLeft');
      expect(screen.queryByText('y.md')).toBeNull();
      expect(focused()).toBe('deep');
      press('ArrowLeft');
      expect(focused()).toBe('sub');
      press('ArrowLeft');
      expect(screen.queryByText('x.md')).toBeNull();
      press('ArrowLeft');
      // Nothing above the top level.
      expect(focused()).toBe('sub');
    });

    it('works the other files line like a folder', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      setup();
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      item('Show 1 other file').focus();
      press('ArrowRight');
      expect(await screen.findByText('pic.png')).toBeTruthy();
      expect(focused()).toBe('Hide 1 other file');
      press('ArrowRight');
      expect(focused()).toBe('pic.png');
      expect(item('pic.png').getAttribute('aria-level')).toBe('3');
      press('ArrowRight');
      expect(focused()).toBe('pic.png');
      press('ArrowLeft');
      expect(focused()).toBe('Hide 1 other file');
      press('ArrowLeft');
      expect(screen.queryByText('pic.png')).toBeNull();
      press('ArrowLeft');
      expect(focused()).toBe('sub');
    });

    it('Right and Left do nothing on a file at the top or the .. row', async () => {
      routeFetch({ '/docs': docs });
      setup();
      await screen.findByText('a.md');
      item('a.md').focus();
      expect(press('ArrowRight')).toBe(true);
      expect(press('ArrowLeft')).toBe(true);
      expect(focused()).toBe('a.md');
      item('Go up to /').focus();
      press('ArrowRight');
      press('ArrowLeft');
      expect(document.activeElement).toBe(item('Go up to /'));
      expect(screen.getByText('a.md')).toBeTruthy();
    });

    it('leaves arrows with a modifier to the app (Alt+Left is Back)', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      setup();
      await screen.findByText('a.md');
      item('sub').focus();
      expect(press('ArrowRight', { altKey: true })).toBe(false);
      expect(press('ArrowDown', { metaKey: true })).toBe(false);
      expect(press('ArrowDown', { shiftKey: true })).toBe(false);
      expect(focused()).toBe('sub');
      expect(item('sub').getAttribute('aria-expanded')).toBe('false');
    });

    it('a folder closed by click while a row inside had focus takes the focus', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      setup();
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      item('x.md').focus();
      click(folder('/docs/sub'));
      expect(screen.queryByText('x.md')).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(item('sub')));
      expect(tabStops()).toEqual([item('sub')]);
    });

    it('a focused folder gone after going into it hands the focus to the first row', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      setup();
      await screen.findByText('a.md');
      item('sub').focus();
      click(folder('/docs/sub'), 2);
      await screen.findByTitle('Go up to docs');
      await waitFor(() => expect(document.activeElement).toBe(item('Go up to docs')));
      expect(tabStops()).toEqual([item('Go up to docs')]);
    });

    it('a row that loses focus to the page does not take it back when it goes', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      setup();
      await screen.findByText('a.md');
      item('sub').focus();
      item('sub').blur();
      await act(async () => {});
      click(folder('/docs/sub'), 2);
      await screen.findByTitle('Go up to docs');
      await settle();
      expect(document.activeElement).toBe(document.body);
    });

    it('a click on a row makes it the Tab stop', async () => {
      routeFetch({ '/docs': docs, '/docs/sub': sub });
      setup({ activeFilePath: '/docs/a.md' });
      await screen.findByText('a.md');
      click(folder('/docs/sub'));
      await screen.findByText('x.md');
      await waitFor(() => expect(tabStops()).toEqual([item('sub')]));
    });
  });
});

describe('FileExplorer: tree keys around the name field', () => {
  it('leaves arrows in the rename field to the text', async () => {
    render(
      <FileExplorer
        initialDir="/docs"
        activeFilePath={null}
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
        fileActions={{
          create: vi.fn().mockResolvedValue({ ok: true, path: '/docs/Untitled.md' }),
          rename: vi.fn().mockResolvedValue({ ok: true, path: '/docs/z.md' }),
          failed: vi.fn(),
          trash: vi.fn(),
        }}
      />,
    );
    const b = await screen.findByRole('treeitem', { name: 'b.md' });
    b.focus();
    fireEvent.keyDown(b, { key: 'F2' });
    const input = await screen.findByRole('textbox', { name: 'File name' });
    // The field takes the focus from the row it replaced.
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(fireEvent.keyDown(input, { key: 'ArrowDown' })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'Home' })).toBe(true);
    expect(document.activeElement).toBe(input);
    // Down from the row above skips the field.
    screen.getByRole('treeitem', { name: 'a.md' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: 'c.md' }));
  });
});

describe('FileExplorer: quiet re-list of what is on screen (#440)', () => {
  type Answer = BrowseResult | { status: number } | (() => Promise<unknown>);
  const respond = (answer: Answer | undefined) => {
    if (typeof answer === 'function') return answer();
    if (!answer) return Promise.resolve({ ok: false, status: 404, text: () => '{}' });
    if ('status' in answer) {
      return Promise.resolve({
        ok: false,
        status: answer.status,
        text: () => Promise.resolve(JSON.stringify({ error: 'Broken' })),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(answer)),
    });
  };
  /** Answers each /api/browse by its folder; `routes` can change during a test. */
  function routeFetch(routes: Record<string, Answer>) {
    const fetchMock = vi.fn((url: string, _init?: RequestInit) => {
      void _init;
      const dir = new URL(String(url), 'http://x').searchParams.get('dir') ?? '/docs';
      return respond(routes[dir]);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  const calls = (fetchMock: ReturnType<typeof vi.fn>, dir: string) =>
    fetchMock.mock.calls.filter(
      (c) => new URL(String(c[0]), 'http://x').searchParams.get('dir') === dir,
    ).length;
  function deferred() {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  }
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const folder = (path: string) =>
    document.querySelector(`[data-folder-path="${path}"]`) as HTMLButtonElement;
  const click = (el: Element, detail = 1) => fireEvent.click(el, { detail });

  const docs = browseResult({
    directories: [{ name: 'sub', path: '/docs/sub' }],
  });
  const sub = browseResult({
    dir: '/docs/sub',
    parent: '/docs',
    directories: [{ name: 'deep', path: '/docs/sub/deep' }],
    files: [{ name: 'x.md', path: '/docs/sub/x.md' }],
  });
  const deep = browseResult({
    dir: '/docs/sub/deep',
    parent: '/docs/sub',
    files: [{ name: 'y.md', path: '/docs/sub/deep/y.md' }],
  });
  const withFile = (listing: BrowseResult, name: string): BrowseResult => ({
    ...listing,
    files: [...listing.files, { name, path: `${listing.dir}/${name}` }].sort((a, b) =>
      a.name.localeCompare(b.name),
    ),
  });

  type Props = Partial<React.ComponentProps<typeof FileExplorer>>;
  function setup(props: Props = {}) {
    let current: Props = {
      initialDir: '/docs',
      activeFilePath: null,
      onOpenFile: vi.fn(),
      onClose: vi.fn(),
      ...props,
    };
    const view = () => <FileExplorer {...(current as React.ComponentProps<typeof FileExplorer>)} />;
    const utils = render(view());
    return {
      ...utils,
      update(next: Props) {
        current = { ...current, ...next };
        utils.rerender(view());
      },
    };
  }

  let visibility: DocumentVisibilityState = 'visible';
  const setVisibility = (state: DocumentVisibilityState) =>
    act(async () => {
      visibility = state;
      document.dispatchEvent(new Event('visibilitychange'));
    });

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    // @ts-expect-error - drop the test-only override, back to jsdom's own
    delete document.visibilityState;
  });

  it('shows a file added to the folder on screen without scrolling the list', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    routeFetch(routes);
    setup({ activeFilePath: '/docs/a.md' });
    await advance(0);
    expect(screen.getByText('a.md')).toBeTruthy();
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scroll.mockClear();
    routes['/docs'] = withFile(docs, 'new.md');
    await advance(2000);
    expect(screen.getByText('new.md')).toBeTruthy();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('follows files added, removed and renamed in an open folder', async () => {
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': sub };
    routeFetch(routes);
    setup();
    await advance(0);
    click(folder('/docs/sub'));
    await advance(0);
    expect(screen.getByText('x.md')).toBeTruthy();

    routes['/docs/sub'] = withFile(sub, 'added.md');
    await advance(2000);
    expect(screen.getByText('added.md')).toBeTruthy();

    routes['/docs/sub'] = { ...sub, files: [{ name: 'added.md', path: '/docs/sub/added.md' }] };
    await advance(2000);
    expect(screen.queryByText('x.md')).toBeNull();

    routes['/docs/sub'] = { ...sub, files: [{ name: 'renamed.md', path: '/docs/sub/renamed.md' }] };
    await advance(2000);
    expect(screen.queryByText('added.md')).toBeNull();
    expect(screen.getByText('renamed.md')).toBeTruthy();
  });

  it('re-lists one folder at a time, outermost first, and nothing when nothing changed', async () => {
    const routes: Record<string, Answer> = {
      '/docs': docs,
      '/docs/sub': sub,
      '/docs/sub/deep': deep,
    };
    const fetchMock = routeFetch(routes);
    let commits = 0;
    render(
      <Profiler id="x" onRender={() => commits++}>
        <FileExplorer
          initialDir="/docs"
          activeFilePath={null}
          onOpenFile={vi.fn()}
          onClose={vi.fn()}
          treeMemory={() => ({ expanded: ['/docs/sub', '/docs/sub/deep'], otherOpen: [] })}
        />
      </Profiler>,
    );
    await advance(0);
    await advance(0);
    expect(screen.getByText('y.md')).toBeTruthy();

    const order: string[] = [];
    let open = 0;
    let most = 0;
    fetchMock.mockImplementation((url: string) => {
      const dir = new URL(String(url), 'http://x').searchParams.get('dir') ?? '/docs';
      order.push(dir);
      open++;
      most = Math.max(most, open);
      return respond(routes[dir]).finally(() => open--);
    });
    commits = 0;
    await advance(2000);
    expect(order).toEqual(['/docs', '/docs/sub', '/docs/sub/deep']);
    expect(most).toBe(1);
    expect(commits).toBe(0);
  });

  it('keeps re-listing after a reveal of a folder alone', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    routeFetch(routes);
    setup({ revealNonce: 1, placement: 1 });
    await advance(0);
    routes['/docs'] = withFile(docs, 'new.md');
    await advance(2000);
    expect(screen.getByText('new.md')).toBeTruthy();
  });

  it('drops an answer that lands after the panel went to another folder', async () => {
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': sub };
    routeFetch(routes);
    setup();
    await advance(0);
    const late = deferred();
    routes['/docs'] = () => late.promise;
    await advance(2000);
    // Into the subfolder while the quiet answer is out.
    click(folder('/docs/sub'), 1);
    click(folder('/docs/sub'), 2);
    await advance(0);
    expect(screen.getByText('x.md')).toBeTruthy();
    late.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(withFile(docs, 'stale.md'))),
    });
    await advance(0);
    expect(screen.queryByText('stale.md')).toBeNull();
    expect(screen.getByText('x.md')).toBeTruthy();
  });

  it('never stands in for the listing a rename request waits for', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    routeFetch(routes);
    const fileActions = {
      create: vi.fn().mockResolvedValue({ ok: true, path: '/docs/Untitled.md' }),
      rename: vi.fn().mockResolvedValue({ ok: true, path: '/docs/z.md' }),
      failed: vi.fn(),
      trash: vi.fn(),
    };
    const view = setup({ fileActions, listingNonce: 0 });
    await advance(0);
    // The request names a file the next listing will have.
    view.update({ renameRequest: { path: '/docs/new.md', nonce: 1 } });
    await advance(0);
    // A quiet answer without it lands first: the request must still wait.
    routes['/docs'] = withFile(docs, 'other.md');
    await advance(2000);
    expect(screen.getByText('other.md')).toBeTruthy();
    expect(screen.queryByLabelText('File name')).toBeNull();
    routes['/docs'] = withFile(withFile(docs, 'other.md'), 'new.md');
    view.update({ listingNonce: 1 });
    await advance(0);
    expect((screen.getByLabelText('File name') as HTMLInputElement).value).toBe('new.md');
  });

  it('leaves the list alone while a name field is open', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    const fetchMock = routeFetch(routes);
    setup({
      fileActions: {
        create: vi.fn().mockResolvedValue({ ok: true, path: '/docs/Untitled.md' }),
        rename: vi.fn().mockResolvedValue({ ok: true, path: '/docs/z.md' }),
        failed: vi.fn(),
        trash: vi.fn(),
      },
    });
    await advance(0);
    fireEvent.click(screen.getByLabelText('New file'));
    await advance(0);
    const before = calls(fetchMock, '/docs');
    routes['/docs'] = withFile(docs, 'new.md');
    await advance(4000);
    expect(calls(fetchMock, '/docs')).toBe(before);
    expect(screen.queryByText('new.md')).toBeNull();
    fireEvent.keyDown(screen.getByLabelText('File name'), { key: 'Escape' });
    await advance(2000);
    expect(screen.getByText('new.md')).toBeTruthy();
  });

  it('stops re-listing the folders under one that closed', async () => {
    const routes: Record<string, Answer> = {
      '/docs': docs,
      '/docs/sub': sub,
      '/docs/sub/deep': deep,
    };
    const fetchMock = routeFetch(routes);
    setup({ treeMemory: () => ({ expanded: ['/docs/sub', '/docs/sub/deep'], otherOpen: [] }) });
    await advance(0);
    await advance(0);
    expect(screen.getByText('y.md')).toBeTruthy();
    click(folder('/docs/sub'));
    await advance(0);
    const before = calls(fetchMock, '/docs/sub/deep');
    await advance(6000);
    expect(calls(fetchMock, '/docs/sub/deep')).toBe(before);
    expect(calls(fetchMock, '/docs/sub')).toBeGreaterThan(0);
  });

  it('drops an answer for a folder that closed while it was out', async () => {
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': sub };
    routeFetch(routes);
    setup();
    await advance(0);
    click(folder('/docs/sub'));
    await advance(0);
    const late = deferred();
    routes['/docs/sub'] = () => late.promise;
    await advance(2000);
    click(folder('/docs/sub'));
    late.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(withFile(sub, 'stale.md'))),
    });
    await advance(0);
    // Reopened with its listing held: the late answer must not show meanwhile.
    const reopen = deferred();
    routes['/docs/sub'] = () => reopen.promise;
    click(folder('/docs/sub'));
    await advance(0);
    expect(screen.queryByText('stale.md')).toBeNull();
    reopen.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(sub)),
    });
    await advance(0);
    expect(screen.queryByText('stale.md')).toBeNull();
    expect(screen.getByText('x.md')).toBeTruthy();
  });

  it('lists an open folder whose first listing failed once it lists again', async () => {
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': { status: 500 } };
    routeFetch(routes);
    setup();
    await advance(0);
    click(folder('/docs/sub'));
    await advance(0);
    expect(screen.getByText('Broken')).toBeTruthy();
    routes['/docs/sub'] = sub;
    await advance(2000);
    expect(screen.queryByText('Broken')).toBeNull();
    expect(screen.getByText('x.md')).toBeTruthy();
  });

  // #446
  it('says when the folder on screen is deleted, and shows it again when it is back', async () => {
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': sub };
    const gone: Answer = () =>
      Promise.resolve({
        ok: false,
        status: 404,
        text: () => Promise.resolve(JSON.stringify({ error: 'Nope', missing: true })),
      });
    const fetchMock = routeFetch(routes);
    setup({ initialDir: '/docs/sub', fileActions: {} as never });
    await advance(0);
    expect(screen.getByText('x.md')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New file' })).toBeTruthy();

    routes['/docs/sub'] = gone;
    await advance(2000);
    expect(screen.getByRole('status').textContent).toBe('Directory not found');
    expect(screen.queryByRole('tree')).toBeNull();
    // The path above it stays, for the way out; nothing can be made in it.
    expect(screen.getAllByText('sub').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'New file' })).toBeNull();

    // Asked about on a sweep, not at every probe.
    const asked = calls(fetchMock, '/docs/sub');
    await advance(10_000);
    expect(calls(fetchMock, '/docs/sub') - asked).toBeLessThanOrEqual(6);

    routes['/docs/sub'] = withFile(sub, 'again.md');
    await advance(2500);
    expect(screen.getByText('again.md')).toBeTruthy();
    expect(screen.queryByText('Directory not found')).toBeNull();
  });

  it('still says so when the folder above it is gone too, and is reachable by keyboard after', async () => {
    const gone: Answer = () =>
      Promise.resolve({
        ok: false,
        status: 404,
        text: () => Promise.resolve(JSON.stringify({ error: 'Nope', missing: true })),
      });
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': sub };
    routeFetch(routes);
    const onFolderGone = vi.fn();
    const { update } = setup({ initialDir: '/docs/sub', onFolderGone });
    await advance(0);
    routes['/docs/sub'] = gone;
    routes['/docs'] = gone;
    await advance(2000);
    expect(onFolderGone).toHaveBeenLastCalledWith('/docs/sub');

    fireEvent.click(screen.getByRole('button', { name: 'docs' }));
    await advance(0);
    expect(screen.getByText('Directory not found')).toBeTruthy();
    expect(screen.queryByRole('tree')).toBeNull();

    // Another file becomes active meanwhile, then the same folder comes back.
    update({ activeFilePath: '/elsewhere/z.md' });
    routes['/docs/sub'] = sub;
    routes['/docs'] = docs;
    await advance(2500);
    expect(onFolderGone).toHaveBeenLastCalledWith(null);
    expect(screen.getAllByRole('treeitem').filter((r) => r.tabIndex === 0)).toHaveLength(1);
  });

  it('keeps the rows when the folder can only not be read, or access to it went', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    routeFetch(routes);
    setup();
    await advance(0);
    for (const status of [404, 403]) {
      routes['/docs'] = { status };
      await advance(4500);
      expect(screen.getByText('a.md')).toBeTruthy();
      expect(screen.queryByText('Directory not found')).toBeNull();
    }
  });

  it('keeps the rows when a re-list fails, and a stalled one does not hold up the rest', async () => {
    const routes: Record<string, Answer> = {
      '/docs': docs,
      '/docs/sub': sub,
      '/docs/sub/deep': deep,
    };
    routeFetch(routes);
    setup({ treeMemory: () => ({ expanded: ['/docs/sub', '/docs/sub/deep'], otherOpen: [] }) });
    await advance(0);
    await advance(0);
    routes['/docs'] = { status: 500 };
    // Never answers, unless aborted.
    routes['/docs/sub'] = () => new Promise(() => {});
    routes['/docs/sub/deep'] = withFile(deep, 'later.md');
    await advance(2000);
    expect(screen.queryByText('later.md')).toBeNull();
    await advance(5000);
    expect(screen.getByText('later.md')).toBeTruthy();
    expect(screen.getByText('a.md')).toBeTruthy();
    expect(screen.getByText('x.md')).toBeTruthy();
    expect(screen.queryByText('Broken')).toBeNull();
  });

  it('keeps re-listing after a rename whose row never shows', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    routeFetch(routes);
    setup({
      fileActions: {
        create: vi.fn().mockResolvedValue({ ok: true, path: '/docs/Untitled.md' }),
        // Renamed, then moved away by someone else before the refresh.
        rename: vi.fn().mockResolvedValue({ ok: true, path: '/docs/gone.md' }),
        failed: vi.fn(),
        trash: vi.fn(),
      },
    });
    await advance(0);
    const b = screen.getByRole('treeitem', { name: 'b.md' });
    b.focus();
    fireEvent.keyDown(b, { key: 'F2' });
    await advance(0);
    const input = screen.getByLabelText('File name');
    fireEvent.change(input, { target: { value: 'gone.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await advance(0);
    expect(screen.queryByLabelText('File name')).toBeNull();
    routes['/docs'] = withFile(docs, 'later.md');
    await advance(2000);
    expect(screen.getByText('later.md')).toBeTruthy();
  });

  it('asks a folder that fails less and less often, and as before once it lists', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    const fetchMock = routeFetch(routes);
    setup();
    await advance(0);
    routes['/docs'] = { status: 500 };
    const before = calls(fetchMock, '/docs');
    // Ten sweeps: asked on the 1st, 3rd and 7th.
    await advance(20000);
    expect(calls(fetchMock, '/docs') - before).toBe(3);
    routes['/docs'] = withFile(docs, 'back.md');
    await advance(20000);
    expect(screen.getByText('back.md')).toBeTruthy();
    const after = calls(fetchMock, '/docs');
    await advance(4000);
    expect(calls(fetchMock, '/docs') - after).toBe(2);
  });

  it('lists a folder deleted and made again afresh, not with its old rows', async () => {
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': sub };
    routeFetch(routes);
    setup();
    await advance(0);
    click(folder('/docs/sub'));
    await advance(0);
    expect(screen.getByText('x.md')).toBeTruthy();
    routes['/docs'] = { ...docs, directories: [] };
    routes['/docs/sub'] = { status: 404 };
    await advance(2000);
    expect(folder('/docs/sub')).toBeNull();
    routes['/docs'] = docs;
    routes['/docs/sub'] = { ...sub, files: [{ name: 'new.md', path: '/docs/sub/new.md' }] };
    await advance(2000);
    await advance(0);
    expect(folder('/docs/sub').getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByText('x.md')).toBeNull();
    expect(screen.getByText('new.md')).toBeTruthy();
  });

  it('scrolls once to an open file whose row a quiet listing brings in', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    routeFetch(routes);
    // Opened a moment after an agent wrote it, before any listing had it.
    setup({ activeFilePath: '/docs/new.md' });
    await advance(0);
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scroll.mockClear();
    routes['/docs'] = withFile(docs, 'new.md');
    await advance(2000);
    expect(screen.getByText('new.md')).toBeTruthy();
    expect(scroll).toHaveBeenCalledTimes(1);
    routes['/docs'] = withFile(withFile(docs, 'new.md'), 'other.md');
    await advance(2000);
    expect(screen.getByText('other.md')).toBeTruthy();
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('asks a failing folder again at once after a real listing of it lands', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    const fetchMock = routeFetch(routes);
    const view = setup({ listingNonce: 0 });
    await advance(0);
    routes['/docs'] = { status: 500 };
    // Three failures: the next ask is 8 sweeps away.
    await advance(14000);
    routes['/docs'] = docs;
    view.update({ listingNonce: 1 });
    await advance(0);
    const before = calls(fetchMock, '/docs');
    routes['/docs'] = withFile(docs, 'soon.md');
    await advance(2000);
    expect(calls(fetchMock, '/docs') - before).toBe(1);
    expect(screen.getByText('soon.md')).toBeTruthy();
  });

  it('forgets the folders under a dropped one even when its own listing failed', async () => {
    const a = browseResult({
      dir: '/docs/a',
      parent: '/docs',
      directories: [{ name: 'b', path: '/docs/a/b' }],
      files: [],
    });
    const b = browseResult({
      dir: '/docs/a/b',
      parent: '/docs/a',
      files: [{ name: 'old.md', path: '/docs/a/b/old.md' }],
    });
    const withA = browseResult({ directories: [{ name: 'a', path: '/docs/a' }] });
    const routes: Record<string, Answer> = { '/docs': withA, '/docs/a': a, '/docs/a/b': b };
    routeFetch(routes);
    setup({ treeMemory: () => ({ expanded: ['/docs/a', '/docs/a/b'], otherOpen: [] }) });
    await advance(0);
    await advance(0);
    expect(screen.getByText('old.md')).toBeTruthy();
    // Closed and opened again, `a` fails to list; `b` keeps its listing.
    routes['/docs/a'] = { status: 500 };
    click(folder('/docs/a'));
    click(folder('/docs/a'));
    await advance(0);
    expect(screen.getByText('Broken')).toBeTruthy();
    // Deleted, then made again with other files.
    routes['/docs'] = { ...withA, directories: [] };
    await advance(2000);
    expect(folder('/docs/a')).toBeNull();
    routes['/docs'] = withA;
    routes['/docs/a'] = a;
    routes['/docs/a/b'] = { ...b, files: [{ name: 'new.md', path: '/docs/a/b/new.md' }] };
    await advance(2000);
    await advance(0);
    await advance(0);
    expect(screen.queryByText('old.md')).toBeNull();
    expect(screen.getByText('new.md')).toBeTruthy();
  });

  it('forgets a row focus whose listing failed', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    routeFetch(routes);
    setup({
      fileActions: {
        create: vi.fn().mockResolvedValue({ ok: true, path: '/docs/Untitled.md' }),
        rename: vi.fn().mockResolvedValue({ ok: true, path: '/docs/gone.md' }),
        failed: vi.fn(),
        trash: vi.fn(),
      },
    });
    await advance(0);
    const b = screen.getByRole('treeitem', { name: 'b.md' });
    b.focus();
    fireEvent.keyDown(b, { key: 'F2' });
    await advance(0);
    const input = screen.getByLabelText('File name');
    fireEvent.change(input, { target: { value: 'gone.md' } });
    // The refresh after the rename fails.
    routes['/docs'] = { status: 500 };
    fireEvent.keyDown(input, { key: 'Enter' });
    await advance(0);
    await advance(0);
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    outside.focus();
    routes['/docs'] = withFile(docs, 'gone.md');
    await advance(2000);
    expect(screen.getByText('gone.md')).toBeTruthy();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('still scrolls to the active file when another folder recovers quietly', async () => {
    const two = browseResult({
      directories: [
        { name: 'a', path: '/docs/a' },
        { name: 'b', path: '/docs/b' },
      ],
    });
    const a = browseResult({
      dir: '/docs/a',
      parent: '/docs',
      files: [{ name: 'x.md', path: '/docs/a/x.md' }],
    });
    const held = deferred();
    const routes: Record<string, Answer> = {
      '/docs': two,
      '/docs/a': () => held.promise,
      '/docs/b': { status: 500 },
    };
    routeFetch(routes);
    setup({
      activeFilePath: '/docs/a/x.md',
      treeMemory: () => ({ expanded: ['/docs/a', '/docs/b'], otherOpen: [] }),
    });
    await advance(0);
    routes['/docs/b'] = browseResult({ dir: '/docs/b', parent: '/docs', files: [] });
    await advance(2000);
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scroll.mockClear();
    held.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(a)) });
    await advance(0);
    expect(screen.getByText('x.md')).toBeTruthy();
    expect(scroll).toHaveBeenCalled();
  });

  it('does not scroll when the reader reopens the folder of a file written just now', async () => {
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': sub };
    routeFetch(routes);
    setup({
      activeFilePath: '/docs/sub/new.md',
      treeMemory: () => ({ expanded: ['/docs/sub'], otherOpen: [] }),
    });
    await advance(0);
    await advance(0);
    click(folder('/docs/sub'));
    await advance(0);
    routes['/docs/sub'] = withFile(sub, 'new.md');
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scroll.mockClear();
    click(folder('/docs/sub'));
    await advance(0);
    expect(screen.getByText('new.md')).toBeTruthy();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('does not back off for a failure that answered after a real listing', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    const fetchMock = routeFetch(routes);
    const view = setup({ listingNonce: 0 });
    await advance(0);
    const held = deferred();
    routes['/docs'] = () => held.promise;
    await advance(2000);
    // A real listing lands while the quiet one is out, which then fails.
    routes['/docs'] = docs;
    view.update({ listingNonce: 1 });
    await advance(0);
    held.resolve({ ok: false, status: 500, text: () => Promise.resolve('{}') });
    await advance(0);
    routes['/docs'] = withFile(docs, 'soon.md');
    const before = calls(fetchMock, '/docs');
    await advance(2000);
    expect(calls(fetchMock, '/docs') - before).toBe(1);
    expect(screen.getByText('soon.md')).toBeTruthy();
  });

  it('asks the browser not to answer from its cache', async () => {
    const fetchMock = routeFetch({ '/docs': docs });
    setup();
    await advance(0);
    fetchMock.mockClear();
    await advance(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: 'no-store' });
  });

  it('pauses while the page is hidden and catches up at once when it shows again', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    const fetchMock = routeFetch(routes);
    setup();
    await advance(0);
    await setVisibility('hidden');
    const before = fetchMock.mock.calls.length;
    await advance(10000);
    expect(fetchMock.mock.calls.length).toBe(before);
    routes['/docs'] = withFile(docs, 'new.md');
    await setVisibility('visible');
    await advance(0);
    expect(fetchMock.mock.calls.length).toBe(before + 1);
    expect(screen.getByText('new.md')).toBeTruthy();
  });

  it('drops an answer that lands after the page was hidden or the panel unmounted', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    const fetchMock = routeFetch(routes);
    const view = setup();
    await advance(0);
    let signal: AbortSignal | undefined;
    let answer: ReturnType<typeof deferred> | undefined;
    // Answers only when told to, whatever the signal says.
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      answer = deferred();
      return answer.promise;
    });
    const changed = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(withFile(docs, 'late.md'))),
    };
    await advance(2000);
    expect(signal?.aborted).toBe(false);
    await setVisibility('hidden');
    expect(signal?.aborted).toBe(true);
    answer!.resolve(changed);
    await advance(0);
    expect(screen.queryByText('late.md')).toBeNull();
    await setVisibility('visible');
    await advance(0);
    const second = signal;
    expect(second?.aborted).toBe(false);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    view.unmount();
    expect(second?.aborted).toBe(true);
    answer!.resolve(changed);
    await advance(0);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('closes a rename field whose file is no longer listed', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    routeFetch(routes);
    const view = setup({
      listingNonce: 0,
      fileActions: {
        create: vi.fn().mockResolvedValue({ ok: true, path: '/docs/Untitled.md' }),
        rename: vi.fn().mockResolvedValue({ ok: true, path: '/docs/z.md' }),
        failed: vi.fn(),
        trash: vi.fn(),
      },
    });
    await advance(0);
    const b = screen.getByRole('treeitem', { name: 'b.md' });
    b.focus();
    fireEvent.keyDown(b, { key: 'F2' });
    await advance(0);
    expect(screen.getByLabelText('File name')).toBeTruthy();
    routes['/docs'] = { ...docs, files: docs.files.filter((f) => f.name !== 'b.md') };
    view.update({ listingNonce: 1 });
    await advance(0);
    expect(screen.queryByLabelText('File name')).toBeNull();
    // And the re-list goes on.
    routes['/docs'] = withFile(routes['/docs'] as BrowseResult, 'later.md');
    await advance(2000);
    expect(screen.getByText('later.md')).toBeTruthy();
  });

  it('does not hand the focus to a file made later under a name a rename lost', async () => {
    const routes: Record<string, Answer> = { '/docs': docs };
    routeFetch(routes);
    setup({
      fileActions: {
        create: vi.fn().mockResolvedValue({ ok: true, path: '/docs/Untitled.md' }),
        rename: vi.fn().mockResolvedValue({ ok: true, path: '/docs/gone.md' }),
        failed: vi.fn(),
        trash: vi.fn(),
      },
    });
    await advance(0);
    const b = screen.getByRole('treeitem', { name: 'b.md' });
    b.focus();
    fireEvent.keyDown(b, { key: 'F2' });
    await advance(0);
    const input = screen.getByLabelText('File name');
    fireEvent.change(input, { target: { value: 'gone.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    // The refresh lands without it: moved away before it was listed.
    await advance(0);
    await advance(0);
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    outside.focus();
    routes['/docs'] = withFile(docs, 'gone.md');
    await advance(2000);
    expect(screen.getByText('gone.md')).toBeTruthy();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('keeps an open folder whose name only starts with a deleted one', async () => {
    // On macOS and Linux a backslash is part of a name, not a separator.
    const odd = '/docs/a\\archive';
    const routes: Record<string, Answer> = {
      '/docs': browseResult({
        directories: [
          { name: 'a', path: '/docs/a' },
          { name: 'a\\archive', path: odd },
        ],
      }),
      '/docs/a': browseResult({ dir: '/docs/a', parent: '/docs', files: [] }),
      [odd]: browseResult({
        dir: odd,
        parent: '/docs',
        files: [{ name: 'k.md', path: `${odd}/k.md` }],
      }),
    };
    const fetchMock = routeFetch(routes);
    setup({ treeMemory: () => ({ expanded: ['/docs/a', odd], otherOpen: [] }) });
    await advance(0);
    await advance(0);
    const kRow = screen.getByText('k.md');
    routes['/docs'] = browseResult({ directories: [{ name: 'a\\archive', path: odd }] });
    const before = calls(fetchMock, odd);
    await advance(2000);
    await advance(0);
    expect(folder('/docs/a')).toBeNull();
    // Not dropped and listed again: the same row, asked once by the sweep.
    expect(screen.getByText('k.md')).toBe(kRow);
    expect(calls(fetchMock, odd) - before).toBe(1);
  });

  it('drops a listing still on its way for a folder a quiet listing removed', async () => {
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': sub };
    routeFetch(routes);
    const view = setup({ listingNonce: 0 });
    await advance(0);
    click(folder('/docs/sub'));
    await advance(0);
    // A refresh lists the folder on screen, then the open folder (held).
    const held = deferred();
    routes['/docs/sub'] = () => held.promise;
    view.update({ listingNonce: 1 });
    await advance(0);
    // The folder is deleted before its listing answers.
    routes['/docs'] = { ...docs, directories: [] };
    await advance(2000);
    expect(folder('/docs/sub')).toBeNull();
    held.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(withFile(sub, 'old.md'))),
    });
    await advance(0);
    // Made again with other files.
    routes['/docs'] = docs;
    routes['/docs/sub'] = { ...sub, files: [{ name: 'new.md', path: '/docs/sub/new.md' }] };
    await advance(2000);
    await advance(0);
    expect(screen.queryByText('old.md')).toBeNull();
    expect(screen.getByText('new.md')).toBeTruthy();
  });

  it('does not scroll to the active file when a folder that failed lists quietly', async () => {
    const routes: Record<string, Answer> = { '/docs': docs, '/docs/sub': { status: 500 } };
    routeFetch(routes);
    setup({
      activeFilePath: '/docs/sub/x.md',
      treeMemory: () => ({ expanded: ['/docs/sub'], otherOpen: [] }),
    });
    await advance(0);
    await advance(0);
    expect(screen.getByText('Broken')).toBeTruthy();
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scroll.mockClear();
    routes['/docs/sub'] = sub;
    await advance(2000);
    expect(screen.getByText('x.md')).toBeTruthy();
    expect(scroll).not.toHaveBeenCalled();
  });

  describe('with folder stamps (#445)', () => {
    /** A server that stamps its folders: `stamps` is each one's now, and
     *  `failing` makes it refuse to say, and `gate` holds its answer. */
    function stampedFetch(routes: Record<string, BrowseResult>) {
      const server = {
        stamps: {} as Record<string, string | null>,
        failing: false,
        gate: null as Promise<void> | null,
      };
      for (const dir of Object.keys(routes)) server.stamps[dir] = '1';
      const asked: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string, init?: RequestInit) => {
          if (String(url) === '/api/browse/stamps') {
            const { dirs } = JSON.parse(String(init!.body)) as { dirs: string[] };
            asked.push(`stamps ${dirs.join(' ')}`);
            if (server.failing) return respond({ status: 500 });
            const stamps = Object.fromEntries(
              dirs.filter((d) => d in server.stamps).map((d) => [d, server.stamps[d]]),
            );
            const answer = {
              ok: true,
              status: 200,
              text: () => Promise.resolve(JSON.stringify({ stamps })),
            };
            return server.gate ? server.gate.then(() => answer) : Promise.resolve(answer);
          }
          const dir = new URL(String(url), 'http://x').searchParams.get('dir') ?? '/docs';
          asked.push(dir);
          return respond(
            routes[dir] && ({ ...routes[dir], stamp: server.stamps[dir] } as BrowseResult),
          );
        }),
      );
      return Object.assign(server, {
        /** What was asked since the last look, stamps apart. */
        listed: () => asked.splice(0).filter((a) => !a.startsWith('stamps')),
        asked: () => asked.splice(0),
      });
    }
    const open = async (routes: Record<string, BrowseResult>, props: Props = {}) => {
      const server = stampedFetch(routes);
      const utils = setup(props);
      await advance(0);
      if (routes['/docs/sub']) {
        click(folder('/docs/sub'));
        await advance(0);
      }
      server.asked();
      return { server, ...utils };
    };

    it('lists only the folder that changed, a moment later', async () => {
      const routes: Record<string, BrowseResult> = { '/docs': docs, '/docs/sub': sub };
      const { server } = await open(routes);
      await advance(400);
      expect(server.asked()).toEqual(['stamps /docs /docs/sub']);

      routes['/docs/sub'] = withFile(sub, 'added.md');
      server.stamps['/docs/sub'] = '2';
      await advance(400);
      expect(server.listed()).toEqual(['/docs/sub']);
      expect(screen.getByText('added.md')).toBeTruthy();
      await advance(4000);
      expect(server.listed()).toEqual([]);
    });

    it('lists once for a change that leaves the listing as it was', async () => {
      const { server } = await open({ '/docs': docs });
      server.stamps['/docs'] = '2';
      await advance(400);
      expect(server.listed()).toEqual(['/docs']);
      await advance(4000);
      expect(server.listed()).toEqual([]);
    });

    it('lists again until the folder has come to rest', async () => {
      const routes: Record<string, BrowseResult> = { '/docs': docs };
      const { server } = await open(routes);
      server.stamps['/docs'] = null;
      await advance(1200);
      expect(server.listed()).toHaveLength(3);
      server.stamps['/docs'] = '2';
      await advance(400);
      expect(server.listed()).toEqual(['/docs']);
      await advance(2000);
      expect(server.listed()).toEqual([]);
    });

    it('lists every folder now and then, for a disk that keeps no folder times', async () => {
      const routes: Record<string, BrowseResult> = { '/docs': docs, '/docs/sub': sub };
      const { server } = await open(routes);
      routes['/docs'] = withFile(docs, 'untold.md');
      await advance(9000);
      expect(server.listed()).toEqual([]);
      await advance(1500);
      expect(server.listed()).toEqual(['/docs', '/docs/sub']);
      expect(screen.getByText('untold.md')).toBeTruthy();
    });

    it('lists as before while the server does not say', async () => {
      const routes: Record<string, BrowseResult> = { '/docs': docs };
      const { server } = await open(routes);
      server.failing = true;
      await advance(400);
      server.listed();
      await advance(6000);
      expect(server.listed().length).toBeGreaterThanOrEqual(3);
      // A folder it leaves out (one slow to answer) too, and only that one.
      server.failing = false;
      delete server.stamps['/docs'];
      await advance(2400);
      server.listed();
      await advance(4000);
      expect(server.listed().length).toBeLessThanOrEqual(2);
    });

    it('asks nothing while a name field is open or the page is hidden, and catches up after', async () => {
      const routes: Record<string, BrowseResult> = { '/docs': docs };
      const { server } = await open(routes, {
        fileActions: {
          create: vi.fn(),
          rename: vi.fn(),
          failed: vi.fn(),
          trash: vi.fn(),
        },
      });
      const a = screen.getByRole('treeitem', { name: 'a.md' });
      a.focus();
      fireEvent.keyDown(a, { key: 'F2' });
      await advance(0);
      server.stamps['/docs'] = '2';
      await advance(5000);
      expect(server.asked()).toEqual([]);
      fireEvent.keyDown(screen.getByLabelText('File name'), { key: 'Escape' });
      await advance(2000);
      expect(server.listed()).toEqual(['/docs']);

      await setVisibility('hidden');
      await advance(5000);
      expect(server.asked()).toEqual([]);
      // Whatever the stamps say.
      await setVisibility('visible');
      await advance(0);
      expect(server.asked()).toEqual(['/docs']);
      await advance(400);
      expect(server.asked()).toEqual(['stamps /docs']);
    });

    it('lists about as often as before while the server never answers', async () => {
      const { server } = await open({ '/docs': docs });
      server.gate = new Promise(() => {});
      await advance(3200);
      expect(server.listed()).toEqual(['/docs']);
      await advance(6400);
      expect(server.listed()).toEqual(['/docs', '/docs']);
    });

    it('does not list a folder that was closed while it asked', async () => {
      const routes: Record<string, BrowseResult> = { '/docs': docs, '/docs/sub': sub };
      const { server } = await open(routes);
      let answer = () => {};
      server.gate = new Promise((done) => (answer = done));
      server.stamps['/docs/sub'] = '2';
      await advance(500);
      expect(server.asked()).toEqual(['stamps /docs /docs/sub']);
      click(folder('/docs/sub'));
      server.gate = null;
      answer();
      await advance(0);
      expect(server.asked()).toEqual([]);
    });

    it('goes on when the clock is set back', async () => {
      const routes: Record<string, BrowseResult> = { '/docs': docs };
      const { server } = await open(routes);
      vi.setSystemTime(Date.now() - 3_600_000);
      routes['/docs'] = withFile(docs, 'untold.md');
      await advance(10_500);
      expect(server.listed()).toEqual(['/docs']);
      server.failing = true;
      vi.setSystemTime(Date.now() - 3_600_000);
      await advance(5000);
      expect(server.listed().length).toBeGreaterThanOrEqual(2);
    });

    it('rests after a listing that took long', async () => {
      const slow = () =>
        new Promise((done) =>
          setTimeout(
            () =>
              done({
                ok: true,
                status: 200,
                text: () => Promise.resolve(JSON.stringify({ ...docs, stamp: null })),
              }),
            300,
          ),
        );
      const routes: Record<string, BrowseResult> = { '/docs': docs };
      const { server } = await open(routes);
      const { fetch: quick } = globalThis;
      vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
        String(url).startsWith('/api/browse?')
          ? Promise.all([quick(url, init), slow()]).then(([, answer]) => answer)
          : quick(url, init),
      );
      server.stamps['/docs'] = null;
      await advance(700);
      expect(server.listed()).toEqual(['/docs']);
      // Four times the 300 ms it took, not the 400 ms between two probes.
      await advance(1100);
      expect(server.asked()).toEqual([]);
      await advance(200);
      expect(server.listed()).toEqual(['/docs']);
    });

    it('drops the rows of an open folder that was deleted', async () => {
      const routes: Record<string, BrowseResult> = { '/docs': docs, '/docs/sub': sub };
      const { server } = await open(routes);
      expect(screen.getByText('x.md')).toBeTruthy();
      routes['/docs'] = { ...docs, directories: [] };
      delete routes['/docs/sub'];
      server.stamps['/docs'] = '2';
      server.stamps['/docs/sub'] = null;
      await advance(400);
      expect(screen.queryByText('x.md')).toBeNull();
    });
  });
});

describe('FileExplorer: favorite rows', () => {
  function renderWith(isFavorite?: (path: string) => boolean) {
    return render(
      <FileExplorer
        initialDir="/docs"
        revealNonce={0}
        activeFilePath="/docs/c.md"
        onOpenFile={vi.fn()}
        onClose={vi.fn()}
        isFavorite={isFavorite}
      />,
    );
  }
  const row = (path: string) => document.querySelector(`[data-file-path="${path}"]`)!;

  it('ends a favorite row with a star that reads as favorite, and only that row', async () => {
    renderWith((p) => p === '/docs/b.md' || p === '/docs/c.md');
    await screen.findByText('a.md');
    expect(row('/docs/b.md').querySelector('[title="Favorite"] svg')).not.toBeNull();
    expect(row('/docs/b.md').textContent).toContain(', favorite');
    expect(row('/docs/a.md').querySelector('[title="Favorite"]')).toBeNull();
    // The active row's star takes the accent color with the rest of the row.
    const activeStar = row('/docs/c.md').querySelector('[title="Favorite"] svg')!;
    expect(activeStar.getAttribute('class')).toContain('text-primary-text');
  });

  it('shows no stars before favorites have loaded', async () => {
    renderWith(undefined);
    await screen.findByText('a.md');
    expect(document.querySelector('[title="Favorite"]')).toBeNull();
  });
});
