// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { SaveFailedNotice } from './SaveFailedNotice';

afterEach(cleanup);

const noop = () => {};

describe('SaveFailedNotice', () => {
  it('renders nothing without a failure', () => {
    const { container } = render(
      <SaveFailedNotice failures={[]} onRetry={noop} onDismiss={noop} />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('names the one file, says why, and says the edits are kept', () => {
    render(
      <SaveFailedNotice
        failures={[{ path: '/docs/ro/spec.md', message: 'Permission denied.' }]}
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
          { path: '/a/one.md', message: 'x' },
          { path: '/a/two.md', message: 'y' },
        ]}
        onRetry={noop}
        onDismiss={noop}
      />,
    );
    expect(screen.getByText("Couldn't save 2 files")).toBeTruthy();
    expect(screen.getByText('Your edits are kept here.')).toBeTruthy();
  });

  it('retries and dismisses from its buttons', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    render(
      <SaveFailedNotice
        failures={[{ path: '/a/one.md', message: 'x' }]}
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
