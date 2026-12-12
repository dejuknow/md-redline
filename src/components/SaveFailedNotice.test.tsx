// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { SaveFailedNotice } from './SaveFailedNotice';

afterEach(cleanup);

const noop = () => {};

describe('SaveFailedNotice', () => {
  it('shows nothing without a failure, but keeps its live region mounted', () => {
    const { container } = render(
      <SaveFailedNotice failures={[]} onRetry={noop} onReload={noop} onDismiss={noop} />,
    );
    expect(container.querySelector('[data-save-failed-notice]')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('offers no Retry for a failure sending again cannot fix', () => {
    render(
      <SaveFailedNotice
        failures={[{ path: '/a/one.md', message: 'It also changed on disk.', action: 'none' }]}
        onRetry={noop}
        onReload={noop}
        onDismiss={noop}
      />,
    );
    expect(screen.getByText("Couldn't save one.md")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dismiss notification' })).toBeTruthy();
  });

  it('offers Reload for a failure only a reload gets past, and says reloading drops the edits', () => {
    const onReload = vi.fn();
    render(
      <SaveFailedNotice
        failures={[{ path: '/a/one.md', message: 'Refused.', action: 'reload' }]}
        onRetry={noop}
        onReload={onReload}
        onDismiss={noop}
      />,
    );
    expect(screen.getByText('Refused. Your edits are kept here until you reload.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('says so for several files when any of them needs a reload', () => {
    render(
      <SaveFailedNotice
        failures={[
          { path: '/a/one.md', message: 'x', action: 'retry' },
          { path: '/a/two.md', message: 'y', action: 'reload' },
        ]}
        onRetry={noop}
        onReload={noop}
        onDismiss={noop}
      />,
    );
    expect(screen.getByText('Your edits are kept here until you reload.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });

  it('names the one file, says why, and says the edits are kept', () => {
    render(
      <SaveFailedNotice
        failures={[{ path: '/docs/ro/spec.md', message: 'Permission denied.', action: 'retry' }]}
        onRetry={noop}
        onReload={noop}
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
          { path: '/a/one.md', message: 'x', action: 'retry' },
          { path: '/a/two.md', message: 'y', action: 'retry' },
        ]}
        onRetry={noop}
        onReload={noop}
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
        failures={[{ path: '/a/one.md', message: 'x', action: 'retry' }]}
        onRetry={onRetry}
        onReload={noop}
        onDismiss={onDismiss}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
