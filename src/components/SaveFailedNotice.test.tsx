// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { SaveFailedNotice } from './SaveFailedNotice';

afterEach(cleanup);

const noop = () => {};

describe('SaveFailedNotice', () => {
  it('shows nothing without a failure, but keeps its live region mounted', () => {
    const { container } = render(
      <SaveFailedNotice failures={[]} onRetry={noop} onDismiss={noop} />,
    );
    expect(container.querySelector('[data-save-failed-notice]')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('offers no Retry for a failure sending again cannot fix', () => {
    render(
      <SaveFailedNotice
        failures={[
          { path: '/a/one.md', message: 'Reload the page to continue.', retryable: false },
        ]}
        onRetry={noop}
        onDismiss={noop}
      />,
    );
    expect(screen.getByText("Couldn't save one.md")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dismiss notification' })).toBeTruthy();
  });

  it('names the one file, says why, and says the edits are kept', () => {
    render(
      <SaveFailedNotice
        failures={[{ path: '/docs/ro/spec.md', message: 'Permission denied.', retryable: true }]}
        onRetry={noop}
        onDismiss={noop}
      />,
    );
    expect(screen.getByText("Couldn't save spec.md")).toBeTruthy();
    expect(screen.getByText('Permission denied. Your edits are kept here.')).toBeTruthy();
    expect(screen.getByRole('status').getAttribute('aria-live')).toBe('polite');
  });

  it('counts the files when more than one failed', () => {
    render(
      <SaveFailedNotice
        failures={[
          { path: '/a/one.md', message: 'x', retryable: true },
          { path: '/a/two.md', message: 'y', retryable: true },
        ]}
        onRetry={noop}
        onDismiss={noop}
      />,
    );
    expect(screen.getByText("Couldn't save 2 files")).toBeTruthy();
    // Each file with its own reason.
    expect(screen.getByText('one.md').parentElement!.textContent).toBe('one.md: x');
    expect(screen.getByText('two.md').parentElement!.textContent).toBe('two.md: y');
    expect(screen.getByText('Your edits are kept here.')).toBeTruthy();
  });

  it('retries and dismisses from its buttons', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    render(
      <SaveFailedNotice
        failures={[{ path: '/a/one.md', message: 'x', retryable: true }]}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
