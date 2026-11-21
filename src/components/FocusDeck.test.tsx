// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { FocusDeck, useFocusDocFraction } from './FocusDeck';
import { renderHook, act } from '@testing-library/react';
import type { MdComment } from '../types';

afterEach(() => cleanup());

function decision(
  id: string,
  stakes: 'blocks' | 'shapes' | 'minor',
  answered?: { option: number; label: string } | { discuss: true },
): MdComment {
  return {
    id,
    anchor: 'a',
    text: `Q ${id}`,
    author: 'Claude',
    timestamp: 't',
    agentInitiated: true,
    expectsReply: true,
    sessionId: 's1',
    decision: { why: 'w', stakes, options: [{ label: 'Keep' }, { label: 'Raise' }] },
    replies: answered
      ? [{ id: 'r' + id, text: 'n', author: 'U', timestamp: 't', verdict: answered }]
      : [],
  };
}

function props(over: Partial<React.ComponentProps<typeof FocusDeck>> = {}) {
  return {
    deck: {
      sessionId: 's1',
      askId: 'ask_1',
      agentName: 'Claude',
      decisions: [
        decision('d1', 'blocks'),
        decision('d2', 'shapes', { option: 1, label: 'Raise' }),
        decision('d3', 'minor'),
      ],
      answeredCount: 1,
    },
    missingAnchors: new Set<string>(),
    sectionLabelFor: () => '§4',
    onShowDecision: vi.fn(),
    onPick: vi.fn(),
    onDiscuss: vi.fn(),
    onSend: vi.fn().mockResolvedValue({ ok: true, decided: 2, skipped: 1 }),
    onSent: vi.fn(),
    onExit: vi.fn(),
    fullDocument: false,
    onToggleFullDocument: vi.fn(),
    showToast: vi.fn(),
    ...over,
  };
}

describe('FocusDeck', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('starts on the first unanswered card and reports it to the parent', () => {
    const p = props();
    render(<FocusDeck {...p} />);
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    expect(p.onShowDecision).toHaveBeenLastCalledWith('d1');
    expect(screen.getByTestId('focus-progress')).toHaveTextContent('1 / 3 answered');
  });

  it('Next and Prev move through the deck, keys included', () => {
    const p = props();
    render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'p' });
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'j' });
    fireEvent.keyDown(document, { key: 'n' });
    expect(screen.getByRole('heading', { name: 'Q d3' })).toBeInTheDocument();
  });

  it('number keys pick, d focuses the note, and picking stays on the card', () => {
    const p = props();
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: '2' });
    expect(p.onPick).toHaveBeenCalledWith('d1', 1, 'Raise', '');
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'd' });
    expect(screen.getByLabelText('Add a note for the agent')).toHaveFocus();
    // Keys typed into the note are not shortcuts.
    fireEvent.keyDown(screen.getByLabelText('Add a note for the agent'), { key: '1' });
    expect(p.onPick).toHaveBeenCalledTimes(1);
  });

  it('Skip moves the card to the end and marks it', () => {
    render(<FocusDeck {...props()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    expect(screen.getByText('Skipped earlier')).toBeInTheDocument();
  });

  it('Next on the last card opens the summary grouped by stakes with the verdicts', () => {
    render(<FocusDeck {...props()} />);
    for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const summary = screen.getByTestId('focus-summary');
    expect(summary).toBeInTheDocument();
    expect(screen.getByText('Blocks launch')).toBeInTheDocument();
    expect(screen.getByText('Shapes scope')).toBeInTheDocument();
    expect(screen.getByText('Nice to settle')).toBeInTheDocument();
    expect(screen.getByText('Raise')).toBeInTheDocument();
    expect(screen.getAllByText('Unanswered')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Send 1 decision' })).toBeInTheDocument();
  });

  it('a summary row reopens its card; the progress bar opens the summary', () => {
    const p = props();
    render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    fireEvent.click(screen.getByTestId('focus-summary-row-d3'));
    expect(screen.getByRole('heading', { name: 'Q d3' })).toBeInTheDocument();
    expect(p.onShowDecision).toHaveBeenLastCalledWith('d3');
  });

  it('Send confirms when cards are unanswered, then reports and exits', async () => {
    const p = props();
    render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 decision' }));
    expect(screen.getByText('2 unanswered will be reported as skipped.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    await waitFor(() => expect(p.onSend).toHaveBeenCalled());
    await waitFor(() => expect(p.onSent).toHaveBeenCalledWith(2, 1, 's1'));
  });

  it('a failed send keeps the deck open and toasts the error', async () => {
    const p = props({ onSend: vi.fn().mockResolvedValue({ ok: false, error: 'boom' }) });
    render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 decision' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    await waitFor(() => expect(p.showToast).toHaveBeenCalledWith('Send failed: boom', 'error'));
    expect(p.onSent).not.toHaveBeenCalled();
    expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
  });

  it('opens the next card at its top, not at the scroll offset of the last one', () => {
    render(<FocusDeck {...props()} />);
    const column = document.querySelector<HTMLElement>('[data-focus-deck-scroll]')!;
    column.scrollTop = 240;
    fireEvent.keyDown(document, { key: 'n' });
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
    expect(column.scrollTop).toBe(0);
    // The summary shares the column, so it starts at its top too.
    column.scrollTop = 240;
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
    expect(column.scrollTop).toBe(0);
  });

  it('o and Escape toggle the full document', () => {
    const p = props({ fullDocument: true });
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(p.onToggleFullDocument).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'o' });
    expect(p.onToggleFullDocument).toHaveBeenCalledTimes(2);
  });

  it('keysActive false ignores every key, including Escape and o', () => {
    const p = props({ fullDocument: true, keysActive: false });
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: '2' });
    fireEvent.keyDown(document, { key: 'n' });
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.keyDown(document, { key: 'o' });
    expect(p.onPick).not.toHaveBeenCalled();
    expect(p.onToggleFullDocument).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
  });
});

describe('useFocusDocFraction', () => {
  it('defaults to 0.4, clamps, and persists', () => {
    localStorage.clear();
    const { result } = renderHook(() => useFocusDocFraction());
    expect(result.current[0]).toBe(0.4);
    act(() => result.current[1](0.9));
    expect(result.current[0]).toBe(0.6);
    expect(JSON.parse(localStorage.getItem('md-redline-focus-doc-fraction') ?? '0')).toBe(0.6);
  });
});

describe('FocusDeck summary label', () => {
  it('shows the label stored at pick time, not the current option text', () => {
    const d = decision('d1', 'blocks', { option: 1, label: 'Raise (picked)' });
    render(
      <FocusDeck {...props({ deck: { ...props().deck, decisions: [d], answeredCount: 1 } })} />,
    );
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.getByText('Raise (picked)')).toBeInTheDocument();
  });
});
