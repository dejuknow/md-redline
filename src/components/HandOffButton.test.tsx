// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { formatGivenAt, type HandoffState } from '../lib/handed-off';
import { HandOffButton } from './HandOffButton';

const GIVEN_AT = new Date().setHours(14, 14, 0, 0);
const NOTHING: HandoffState = { fresh: 0, edited: false, givenAt: null };
/** What there is to hand off, from each file's count of new comments. */
const fresh = (counts: Record<string, number>) =>
  new Map(Object.entries(counts).map(([path, n]) => [path, { ...NOTHING, fresh: n }]));

afterEach(cleanup);

function openPicker() {
  fireEvent.click(screen.getByTitle('Hand off other open files too'));
}

describe('HandOffButton picker', () => {
  it('drops a file whose last comment went away while the picker was open', async () => {
    const onCopy = vi.fn(() => Promise.resolve(true));
    const { rerender } = render(
      <HandOffButton
        activeFilePath="/a.md"
        states={fresh({ '/a.md': 1, '/b.md': 1, '/c.md': 1 })}
        onCopyAgentPrompt={onCopy}
      />,
    );
    openPicker();
    fireEvent.click(screen.getByTitle('/b.md'));
    expect(screen.getByText('Copy handoff for 2 files')).toBeTruthy();

    // An agent resolves b.md's only comment while the picker is open.
    rerender(
      <HandOffButton
        activeFilePath="/a.md"
        states={fresh({ '/a.md': 1, '/b.md': 0, '/c.md': 1 })}
        onCopyAgentPrompt={onCopy}
      />,
    );
    fireEvent.click(screen.getByText('Copy handoff for 1 file'));

    await waitFor(() => expect(onCopy).toHaveBeenCalledWith(['/a.md']));
  });

  it('keeps the picker open with its selection when the handoff is refused', async () => {
    const onCopy = vi.fn(() => Promise.resolve(false));
    render(
      <HandOffButton
        activeFilePath="/a.md"
        states={fresh({ '/a.md': 1, '/b.md': 1 })}
        onCopyAgentPrompt={onCopy}
      />,
    );
    openPicker();
    fireEvent.click(screen.getByTitle('/b.md'));
    fireEvent.click(screen.getByText('Copy handoff for 2 files'));

    await waitFor(() => expect(onCopy).toHaveBeenCalledWith(['/a.md', '/b.md']));
    expect(screen.getByText('Copy handoff for 2 files')).toBeTruthy();
  });
});

describe('HandOffButton look', () => {
  it('is the filled crimson primary at 13px when enabled, both segments alike', () => {
    render(
      <HandOffButton
        activeFilePath="/a.md"
        states={fresh({ '/a.md': 1, '/b.md': 1 })}
        onCopyAgentPrompt={vi.fn()}
      />,
    );
    for (const el of [
      screen.getByTestId('handoff-button'),
      screen.getByTestId('handoff-chevron'),
    ]) {
      expect(el.className).toMatch(/\bbg-primary\b/);
      expect(el.className).toMatch(/\btext-on-primary\b/);
      expect(el.className).not.toMatch(/\bbg-primary-bg\b/);
    }
    expect(screen.getByTestId('handoff-button').className).toMatch(/\btext-\[13px\]/);
  });

  it('shows the labeled button outlined and faded when disabled', () => {
    render(
      <HandOffButton
        activeFilePath="/a.md"
        states={fresh({ '/a.md': 0 })}
        onCopyAgentPrompt={vi.fn()}
      />,
    );
    const button = screen.getByTestId('handoff-button');
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.className).not.toMatch(/\bbg-primary\b/);
    expect(button.className).toMatch(/\bring-control-border\b/);
    expect(button.className).toMatch(/\btext-content-muted\b/);
    expect(button.className).toMatch(/\bopacity-40\b/);
    // The visible label, with no count: the "1" belongs to the hidden width copy.
    const visible = Array.from(button.children).find((el) => !el.hasAttribute('aria-hidden'));
    expect(visible?.textContent).toBe('Hand off');
  });

  const renderQuiet = (state: Partial<HandoffState>, joined = false) => {
    const onCopy = vi.fn(() => Promise.resolve(true));
    render(
      <HandOffButton
        activeFilePath="/a.md"
        states={new Map([['/a.md', { ...NOTHING, ...state }]])}
        onCopyAgentPrompt={onCopy}
        joined={joined}
      />,
    );
    const button = screen.getByTestId('handoff-button') as HTMLButtonElement;
    const visible = Array.from(button.children).find((el) => !el.hasAttribute('aria-hidden'));
    return { onCopy, button, visible };
  };

  it.each([
    [
      'the reader only edited the text',
      { edited: true },
      'You edited this file. Copies a note asking the agent to read your changes.',
    ],
    [
      'everything has been handed off',
      { givenAt: GIVEN_AT },
      `Handed off ${formatGivenAt(GIVEN_AT)}. Nothing new since. Click to copy again.`,
    ],
  ])('is outlined, clickable and without a count when %s', (_name, state, title) => {
    const { onCopy, button, visible } = renderQuiet(state, true);
    expect(button.disabled).toBe(false);
    expect(button.title).toBe(title);
    expect(visible?.textContent).toBe('Hand off');
    expect(button.className).not.toMatch(/\bbg-primary\b/);
    expect(button.className).toMatch(/\bring-control-border\b/);
    expect(button.outerHTML).not.toMatch(/\bopacity-40\b/);
    fireEvent.click(button);
    expect(onCopy).toHaveBeenCalledWith(['/a.md']);
  });

  it('does not reopen the picker by itself after the count has gone', () => {
    const button = (states: Map<string, HandoffState>) => (
      <HandOffButton activeFilePath="/a.md" states={states} onCopyAgentPrompt={vi.fn()} />
    );
    const { rerender } = render(button(fresh({ '/a.md': 1, '/b.md': 1 })));
    openPicker();
    expect(screen.getByText(/Copy handoff for/)).toBeTruthy();
    rerender(button(fresh({ '/a.md': 0, '/b.md': 1 })));
    rerender(button(fresh({ '/a.md': 1, '/b.md': 1 })));
    expect(screen.queryByText(/Copy handoff for/)).toBeNull();
  });
});
