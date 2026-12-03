// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { LoadError, NOT_FOUND_ERROR } from './LoadError';

afterEach(cleanup);

const FILE = '/home/user/notes/plans/rollout-plan.md';

function renderCard(overrides: Partial<React.ComponentProps<typeof LoadError>> = {}) {
  const props = {
    filePath: FILE,
    error: NOT_FOUND_ERROR,
    homeDir: '/home/user',
    onRetry: vi.fn(),
    onShowFolder: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<LoadError {...props} />) };
}

describe('LoadError', () => {
  it('names the file and its tilde-shortened path', () => {
    renderCard();
    expect(screen.getByText('rollout-plan.md')).toBeTruthy();
    expect(screen.getByTitle(FILE).textContent).toBe('~/notes/plans/rollout-plan.md');
  });

  it("explains the server's not-found error instead of repeating it", () => {
    renderCard();
    expect(screen.getByTestId('load-error-detail').textContent).toBe(
      'It may have been moved, renamed or deleted.',
    );
    expect(screen.queryByText(NOT_FOUND_ERROR)).toBeNull();
  });

  it('shows any other error as it was worded', () => {
    renderCard({ error: 'File too large to open (9000000 bytes; limit 5000000)' });
    expect(screen.getByTestId('load-error-detail').textContent).toBe(
      'File too large to open (9000000 bytes; limit 5000000)',
    );
  });

  it('wires Try again, Show folder and Close tab', () => {
    const { props } = renderCard();
    fireEvent.click(screen.getByTestId('load-error-retry'));
    expect(props.onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('load-error-show-folder'));
    expect(props.onShowFolder).toHaveBeenCalledWith('/home/user/notes/plans');
    fireEvent.click(screen.getByTestId('load-error-close'));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the card up during a retry and ignores a second press', () => {
    const { props } = renderCard({ pending: true });
    const retry = screen.getByTestId('load-error-retry');
    expect(retry.textContent).toBe('Trying again…');
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(retry);
    expect(props.onRetry).not.toHaveBeenCalled();
  });

  it('leaves out Show folder when the path has no parent', () => {
    renderCard({ filePath: 'notes.md' });
    expect(screen.queryByTestId('load-error-show-folder')).toBeNull();
    expect(screen.getByTestId('load-error-close')).toBeTruthy();
  });
});
