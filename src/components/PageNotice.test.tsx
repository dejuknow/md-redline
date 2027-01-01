// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { PageLoadingLine, PageNotice, PAGE_LOADING_DELAY_MS, hasPageNotice } from './PageNotice';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Props = React.ComponentProps<typeof PageNotice>;

function renderNotice(overrides: Partial<Props> = {}) {
  const props: Props = {
    error: null,
    errorKind: null,
    accessRequestShown: false,
    onTrustFolder: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<PageNotice {...props} />) };
}

describe('PageNotice', () => {
  it('renders nothing when there is nothing to say', () => {
    renderNotice();
    expect(document.querySelector('[data-page-notices]')).toBeNull();
    // The live region is there, empty, ready to announce.
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('access denied with retained content: "Lost access to this file\'s folder" and the allow button', () => {
    const { props } = renderNotice({
      error: 'Access denied: cannot resolve path',
      errorKind: 'access-denied',
    });
    expect(screen.getByText('Lost access to this file’s folder.')).toBeTruthy();
    expect(screen.queryByText(/cannot resolve path/)).toBeNull();
    fireEvent.click(screen.getByTestId('toolbar-allow-access'));
    expect(props.onTrustFolder).toHaveBeenCalledTimes(1);
  });

  it('says nothing about a refusal while the permission card shows', () => {
    renderNotice({
      error: 'Access denied: path outside allowed directories',
      errorKind: 'access-denied',
      accessRequestShown: true,
    });
    expect(document.querySelector('[data-page-notices]')).toBeNull();
  });

  it('never offers Keep my edits when only comment work is unsaved', () => {
    renderNotice({ editConflict: 'read', onKeepEdits: vi.fn(), onTakeDisk: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Keep my edits' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Use the file on disk' })).toBeTruthy();
    cleanup();
    renderNotice({ editConflict: 'edit', onKeepEdits: vi.fn(), onTakeDisk: vi.fn() });
    expect(screen.getByRole('button', { name: 'Keep my edits' })).toBeTruthy();
  });

  it('shows a generic error with its full text in a title', () => {
    renderNotice({ error: 'File not found', errorKind: 'generic' });
    // Clamped at three lines, so the whole of it is in the title, as sentences.
    expect(screen.getByText('File not found.').parentElement?.getAttribute('title')).toBe(
      'File not found. Showing the last version loaded.',
    );
  });

  it('outlines a notice that reports a problem, and not the rest', () => {
    const bar = () => document.querySelector('[data-page-notices]')!.classList;
    renderNotice({ editConflict: 'deleted' });
    expect(bar().contains('border-danger')).toBe(true);
    cleanup();
    renderNotice({ error: 'Access denied', errorKind: 'access-denied' });
    expect(bar().contains('border-danger')).toBe(false);
    expect(bar().contains('border-border')).toBe(true);
  });

  it('says the unsaved edits are still there when the page shows them', () => {
    renderNotice({ error: 'Failed to reload file', errorKind: 'generic', unsavedEdits: true });
    expect(screen.getByText('Your unsaved edits are still here.')).toBeTruthy();
    expect(screen.queryByText('Showing the last version loaded.')).toBeNull();
  });

  it('leaves a generic error to the load-error card while it shows', () => {
    renderNotice({ error: 'File not found', errorKind: 'generic', loadErrorShown: true });
    expect(document.querySelector('[data-page-notices]')).toBeNull();
  });

  it('offers Retry on a failed reload, saying the page shows the last version', () => {
    const onRetry = vi.fn();
    renderNotice({ error: 'Failed to reload file', errorKind: 'generic', onRetry });
    expect(screen.getByText('Showing the last version loaded.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('offers no Retry on a file grown too large, which reading again cannot help', () => {
    renderNotice({
      error: 'This file is now too large to show',
      errorKind: 'too-large',
      onRetry: vi.fn(),
    });
    expect(screen.getByText('This file is now too large to show.')).toBeTruthy();
    expect(screen.getByText('Showing the last version loaded.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('while a Retry is out, the button says so, keeps the focus and does nothing', () => {
    const onRetry = vi.fn();
    renderNotice({ error: 'Failed to reload file', errorKind: 'generic', onRetry, retrying: true });
    const busy = screen.getByRole('button', { name: 'Retrying...' });
    // aria-disabled, not disabled: the focused button keeps the focus.
    expect(busy.getAttribute('aria-disabled')).toBe('true');
    expect((busy as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(busy);
    expect(onRetry).not.toHaveBeenCalled();
  });
});

describe('hasPageNotice', () => {
  it('agrees with what PageNotice shows', () => {
    const base = { error: null, errorKind: null, accessRequestShown: false } as const;
    const cases: Partial<Props>[] = [
      {},
      { editConflict: 'edit' },
      { editConflict: 'deleted', error: 'x', errorKind: 'generic' },
      { error: 'x', errorKind: 'generic' },
      { error: 'x', errorKind: 'generic', loadErrorShown: true },
      { error: 'x', errorKind: 'access-denied' },
      { error: 'x', errorKind: 'access-denied', accessRequestShown: true },
    ];
    for (const c of cases) {
      cleanup();
      renderNotice(c);
      const shown = document.querySelector('[data-page-notices]') !== null;
      expect(hasPageNotice({ ...base, ...c }), JSON.stringify(c)).toBe(shown);
    }
  });
});

describe('PageLoadingLine', () => {
  it('shows Loading only once a load has run long enough to notice', () => {
    vi.useFakeTimers();
    const { rerender } = render(<PageLoadingLine isLoading />);
    expect(document.querySelector('[data-page-loading]')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(PAGE_LOADING_DELAY_MS);
    });
    expect(screen.getByText('Loading...')).toBeTruthy();
    rerender(<PageLoadingLine isLoading={false} />);
    expect(document.querySelector('[data-page-loading]')).toBeNull();
  });
});
