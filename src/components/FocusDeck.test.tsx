// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { FocusDeck, useFocusDocFraction } from './FocusDeck';
import { renderHook, act } from '@testing-library/react';
import type { MdComment, DecisionSpec } from '../types';
import { critiqueNote, keepCritiqueNotes } from '../lib/critique-notes';

afterEach(() => cleanup());

function decision(
  id: string,
  stakes: 'blocks' | 'shapes' | 'minor',
  answered?: { option: number; label: string } | { discuss: true } | { own: true },
  extra: Partial<DecisionSpec> = {},
  note = 'n',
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
    decision: { why: 'w', stakes, options: [{ label: 'Keep' }, { label: 'Raise' }], ...extra },
    replies: answered
      ? [{ id: 'r' + id, text: note, author: 'U', timestamp: 't', verdict: answered }]
      : [],
  };
}

function deckOf(decisions: MdComment[], removedIds: string[] = [], askId = 'ask_1') {
  return {
    sessionId: 's1',
    askId,
    filePath: '/spec.md',
    ids: [...decisions.map((d) => d.id), ...removedIds],
    agentName: 'Claude',
    decisions,
    removedIds,
    answeredCount: decisions.filter((d) => (d.replies ?? []).some((r) => r.verdict)).length,
  };
}

function resumedDeckOf(decisions: MdComment[]) {
  return {
    kind: 'resumed' as const,
    filePath: '/spec.md',
    ids: decisions.map((d) => d.id),
    decisions,
    removedIds: [] as [],
    answeredCount: decisions.filter((d) => (d.replies ?? []).some((r) => r.verdict)).length,
    askId: 'resumed:/spec.md:1',
  };
}

/** An ended review's marker: nobody is waiting on it. */
function ended(m: MdComment): MdComment {
  return { ...m, expectsReply: false };
}

function props(over: Partial<React.ComponentProps<typeof FocusDeck>> = {}) {
  return {
    deck: deckOf([
      decision('d1', 'blocks'),
      decision('d2', 'shapes', { option: 1, label: 'Raise' }),
      decision('d3', 'minor'),
    ]),
    missingAnchors: new Set<string>(),
    sectionLabelFor: () => '§4',
    onShowDecision: vi.fn(),
    onPick: vi.fn(),
    onDiscuss: vi.fn(),
    onOwn: vi.fn(),
    onClear: vi.fn(),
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

  it('does not re-show the decision when comments re-parse with the same current id', () => {
    const p = props();
    const { rerender } = render(<FocusDeck {...p} />);
    expect(p.onShowDecision).toHaveBeenCalledTimes(1);
    // A pick or note save re-parses the file: new objects, same current id.
    rerender(
      <FocusDeck
        {...p}
        deck={deckOf([
          decision('d1', 'blocks'),
          decision('d2', 'shapes', { option: 1, label: 'Raise' }),
          decision('d3', 'minor'),
        ])}
      />,
    );
    expect(p.onShowDecision).toHaveBeenCalledTimes(1);
  });

  it('starts on the first unanswered card and reports it to the parent', () => {
    const p = props();
    render(<FocusDeck {...p} />);
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    expect(p.onShowDecision).toHaveBeenLastCalledWith('d1');
    expect(screen.getByTestId('focus-progress')).toHaveTextContent('1 / 3 answered');
  });

  it('splits the progress by stakes tier: what is left per tier, bars sized by tier', () => {
    const p = props({
      deck: deckOf([
        decision('b1', 'blocks', { option: 0, label: 'Keep' }),
        decision('b2', 'blocks'),
        decision('s1', 'shapes', { option: 0, label: 'Keep' }),
      ]),
    });
    const { container } = render(<FocusDeck {...p} />);
    const label = (t: string) =>
      container.querySelector(`[data-focus-progress-tier="${t}"]`) as HTMLElement;
    const bar = (t: string) =>
      container.querySelector(`[data-focus-progress-bar="${t}"]`) as HTMLElement;
    expect(label('blocks')).toHaveTextContent('Blocks launch · 1 left');
    // A finished tier shows a check instead of a count.
    expect(label('shapes')).toHaveTextContent('Shapes scope ✓');
    expect(bar('blocks').style.flexGrow).toBe('2');
    expect(bar('shapes').style.flexGrow).toBe('1');
    // The deck opens on b2, so its tier is the current one.
    expect(label('blocks')).toHaveAttribute('data-current', 'true');
    expect(label('shapes')).not.toHaveAttribute('data-current');
    // A tier with no cards gets no label and no segment.
    expect(label('minor')).toBeNull();
    expect(bar('minor')).toBeNull();
  });

  it('counts an own answer or a question with no words yet as still to do', () => {
    const p = props({
      deck: deckOf([
        decision('d1', 'blocks', { own: true }, {}, ''),
        decision('d2', 'blocks', { discuss: true }, {}, '  '),
        decision('d3', 'blocks', { own: true }, {}, 'Keep it'),
      ]),
    });
    render(<FocusDeck {...p} />);
    expect(screen.getByTestId('focus-progress')).toHaveTextContent('1 / 3 answered');
    expect(document.querySelector('[data-focus-progress-tier="blocks"]')!.textContent).toContain(
      '2 left',
    );
  });

  it('says in the summary that comments left while deciding go with the Send', () => {
    const { unmount } = render(<FocusDeck {...props({ initialSummary: true, carriedCount: 2 })} />);
    expect(screen.getByText('The 2 comments you left while deciding go with them.')).toBeTruthy();
    unmount();
    render(<FocusDeck {...props({ initialSummary: true })} />);
    expect(document.querySelector('[data-focus-carried]')).toBeNull();
  });

  it('leaves the tier bar out of the summary, whose headings carry the counts', () => {
    const { container } = render(<FocusDeck {...props()} />);
    expect(container.querySelector('[data-focus-progress-tier]')).not.toBeNull();
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(container.querySelector('[data-focus-progress-tier]')).toBeNull();
    expect(screen.getByTestId('focus-progress')).toHaveTextContent('1 / 3 answered');
  });

  it('counts the unanswered cards in each summary tier heading', () => {
    const p = props();
    const { container } = render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(container.querySelector('[data-focus-summary-tier="blocks"]')).toHaveTextContent(
      'Blocks launch · 1 unanswered',
    );
    // A tier with every card answered shows only its name.
    expect(container.querySelector('[data-focus-summary-tier="shapes"]')?.textContent).toBe(
      'Shapes scope',
    );
  });

  it('Next and Prev move through the deck, keys included', () => {
    const p = props();
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: 'n' });
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Q d3' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Prev' }));
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'p' });
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'j' });
    fireEvent.keyDown(document, { key: 'n' });
    expect(screen.getByRole('heading', { name: 'Q d3' })).toBeInTheDocument();
  });

  it('number keys pick, a focuses the note, and picking stays on the card', () => {
    const p = props();
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: '2' });
    expect(p.onPick).toHaveBeenCalledWith('d1', 1, 'Raise', '');
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'a' });
    expect(p.onDiscuss).toHaveBeenCalledWith('d1', '');
    expect(screen.getByLabelText('Add a note for the agent')).toHaveFocus();
    // Keys typed into the note are not shortcuts.
    fireEvent.keyDown(screen.getByLabelText('Add a note for the agent'), { key: '1' });
    expect(p.onPick).toHaveBeenCalledTimes(1);
  });

  it('w records an own answer', () => {
    const p = props();
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: 'w' });
    expect(p.onOwn).toHaveBeenCalledWith('d1', '');
  });

  it('the way forward is Decide later until the card has an answer, then Next', () => {
    const p = props();
    render(<FocusDeck {...p} />);
    expect(screen.getByRole('button', { name: 'Decide later' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    fireEvent.keyDown(document, { key: 'n' });
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Decide later' })).toBeNull();
    // The skip key does nothing on an answered card either.
    fireEvent.keyDown(document, { key: 's' });
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
  });

  it('holds Send while an own answer or a question has no words', () => {
    const p = props({
      deck: deckOf([
        decision('d1', 'blocks', { own: true }, {}, ''),
        decision('d2', 'shapes', { option: 1, label: 'Raise' }),
      ]),
      initialSummary: true,
    });
    render(<FocusDeck {...p} />);
    expect(screen.getByText('1 answer needs your words')).toBeInTheDocument();
    expect(screen.getByTestId('focus-summary-row-d1')).toHaveTextContent(
      'Own answer · needs your words',
    );
    expect(screen.getByRole('button', { name: 'Send 2 decisions' })).toBeDisabled();
  });

  it('a number key picks with the note the card shows, as a click does', () => {
    const p = props({
      deck: deckOf([decision('d1', 'blocks', { own: true }, {}, 'keep it')]),
    });
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: '1' });
    expect(p.onPick).toHaveBeenCalledWith('d1', 0, 'Keep', 'keep it');
  });

  it('leaving the summary drops an open send confirm', () => {
    const p = props({ initialSummary: true });
    render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 decision' }));
    expect(screen.getByRole('button', { name: 'Send anyway' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('focus-summary-row-d1'));
    expect(screen.queryByRole('button', { name: 'Send anyway' })).toBeNull();
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.queryByRole('button', { name: 'Send anyway' })).toBeNull();
    expect(p.onSend).not.toHaveBeenCalled();
  });

  it('Skip moves the card to the end and marks it', () => {
    render(<FocusDeck {...props()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Decide later' }));
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.keyDown(document, { key: 'n' });
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    expect(screen.getByText('Skipped earlier')).toBeInTheDocument();
  });

  it('Next on the last card opens the summary grouped by stakes with the verdicts', () => {
    render(<FocusDeck {...props()} />);
    for (let i = 0; i < 3; i++) fireEvent.keyDown(document, { key: 'n' });
    const summary = screen.getByTestId('focus-summary');
    expect(summary).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Blocks launch · 1 unanswered' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Shapes scope' })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Nice to settle · 1 unanswered' }),
    ).toBeInTheDocument();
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
    expect(
      screen.getByText(
        '2 unanswered will stay in the file for later, including 1 that blocks launch: "Q d1"',
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    await waitFor(() => expect(p.onSend).toHaveBeenCalled());
    await waitFor(() => expect(p.onSent).toHaveBeenCalledWith(2, 1, 'ask_1'));
  });

  it('a failed send keeps the deck open and toasts the error', async () => {
    const p = props({ onSend: vi.fn().mockResolvedValue({ ok: false, error: 'boom' }) });
    render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 decision' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    await waitFor(() => expect(p.showToast).toHaveBeenCalledWith("Couldn't send: boom", 'error'));
    expect(p.onSent).not.toHaveBeenCalled();
    expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
    // Unfrozen again: the rows reopen their cards.
    fireEvent.click(screen.getByTestId('focus-summary-row-d1'));
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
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

  it('document mode returns to the card on Escape and o while 2 and n do nothing', () => {
    const p = props({ fullDocument: true, keyMode: 'document' });
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: '2' });
    fireEvent.keyDown(document, { key: 'n' });
    fireEvent.keyDown(document, { key: 's' });
    expect(p.onPick).not.toHaveBeenCalled();
    expect(p.onToggleFullDocument).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(p.onToggleFullDocument).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'o' });
    expect(p.onToggleFullDocument).toHaveBeenCalledTimes(2);
  });

  it('document mode ignores Escape while typing', () => {
    const p = props({ fullDocument: true, keyMode: 'document' });
    render(
      <>
        <FocusDeck {...p} />
        <textarea data-testid="doc-field" />
      </>,
    );
    const field = screen.getByTestId('doc-field');
    field.focus();
    fireEvent.keyDown(field, { key: 'Escape' });
    fireEvent.keyDown(field, { key: 'o' });
    expect(p.onToggleFullDocument).not.toHaveBeenCalled();
  });

  it('off mode ignores every key, including Escape and o', () => {
    const p = props({ fullDocument: true, keyMode: 'off' });
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: '2' });
    fireEvent.keyDown(document, { key: 'n' });
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.keyDown(document, { key: 'o' });
    expect(p.onPick).not.toHaveBeenCalled();
    expect(p.onToggleFullDocument).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
  });

  it.each(['dialog', 'alertdialog'])('a number typed inside a %s does not pick', (role) => {
    const p = props();
    render(
      <>
        <FocusDeck {...p} />
        <div role={role}>
          <button data-testid="in-dialog">ok</button>
        </div>
      </>,
    );
    const btn = screen.getByTestId('in-dialog');
    fireEvent.keyDown(btn, { key: '2' });
    fireEvent.keyDown(btn, { key: 'n' });
    fireEvent.keyDown(btn, { key: 'Escape' });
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
    render(<FocusDeck {...props({ deck: deckOf([d]) })} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.getByText('Raise (picked)')).toBeInTheDocument();
  });
});

describe('FocusDeck send integrity', () => {
  describe('a note typed before the answer', () => {
    beforeEach(() => localStorage.clear());
    const field = () => screen.getByLabelText('Add a note for the agent');
    const type = (value: string) => fireEvent.change(field(), { target: { value } });
    const [open1, open2] = [decision('d1', 'blocks'), decision('d2', 'shapes')];
    const answered = decision('d1', 'blocks', { option: 1, label: 'Raise' }, {}, 'two weeks');

    it('is there again when the ended deck is resumed, and goes with the answer', () => {
      const live = render(<FocusDeck {...props({ deck: deckOf([open1, open2]) })} />);
      type('two weeks');
      live.unmount();

      const p = props({ deck: resumedDeckOf([open1, open2].map(ended)) });
      render(<FocusDeck {...p} />);
      expect(field()).toHaveValue('two weeks');
      fireEvent.keyDown(document, { key: '2' });
      expect(p.onPick).toHaveBeenCalledWith('d1', 1, 'Raise', 'two weeks');
    });

    // The answer shows before it is saved, and a save can be refused.
    it('outlasts an answer that never reached the file', () => {
      const p = props({ deck: deckOf([open1]) });
      const first = render(<FocusDeck {...p} />);
      type('two weeks');
      first.rerender(<FocusDeck {...p} deck={deckOf([answered])} />);
      first.unmount();
      render(<FocusDeck {...p} />);
      expect(field()).toHaveValue('two weeks');
    });

    it('stays when its answer is taken back, and goes when it is emptied', () => {
      const p = props({ deck: deckOf([answered]) });
      const first = render(<FocusDeck {...p} />);
      fireEvent.click(screen.getByRole('radio', { checked: true }));
      expect(p.onClear).toHaveBeenCalledWith('d1');
      first.unmount();

      const second = render(<FocusDeck {...p} deck={deckOf([open1])} />);
      expect(field()).toHaveValue('two weeks');
      type('');
      second.unmount();
      render(<FocusDeck {...p} deck={deckOf([open1])} />);
      expect(field()).toHaveValue('');
    });

    it('is forgotten once its answer was sent; one left for later is not', async () => {
      keepCritiqueNotes(
        '/spec.md',
        new Map([
          ['d1', 'two weeks'],
          ['d2', 'ask Sam'],
        ]),
      );
      const onSend = vi.fn(async () => ({ ok: true as const, decided: 1, skipped: 1 }));
      const p = props({ deck: deckOf([answered, open2]), onSend, initialSummary: true });
      render(<FocusDeck {...p} />);
      fireEvent.click(screen.getByRole('button', { name: /^Send 1 decision/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
      await waitFor(() => expect(p.onSent).toHaveBeenCalled());
      expect(critiqueNote('/spec.md', 'd1')).toBeUndefined();
      expect(critiqueNote('/spec.md', 'd2')).toBe('ask Sam');
    });

    it('gives way to what another window has typed since', () => {
      const p = props({ deck: deckOf([open1, open2]) });
      const here = render(<FocusDeck {...p} />);
      type('two weeks');
      const newer = 'two weeks, three for admins';
      keepCritiqueNotes('/spec.md', new Map([['d1', newer]]));
      here.rerender(<FocusDeck {...p} deck={deckOf([open1, { ...open2, text: 'reworded' }])} />);
      expect(critiqueNote('/spec.md', 'd1')).toBe(newer);
      fireEvent.keyDown(document, { key: 'n' });
      fireEvent.keyDown(document, { key: 'p' });
      expect(field()).toHaveValue(newer);
    });

    it('is forgotten once a resumed deck was copied', async () => {
      keepCritiqueNotes('/spec.md', new Map([['d1', 'two weeks']]));
      const onCopy = vi.fn(async () => 1);
      const deck = resumedDeckOf([ended(answered)]);
      render(<FocusDeck {...props({ deck, onCopy, initialSummary: true })} />);
      fireEvent.click(screen.getByRole('button', { name: /^Copy 1 decision/ }));
      await waitFor(() => expect(critiqueNote('/spec.md', 'd1')).toBeUndefined());
    });

    it('is written with an own answer whose words never reached the file', () => {
      keepCritiqueNotes('/spec.md', new Map([['d1', 'call it the seat plan']]));
      const p = props({ deck: deckOf([decision('d1', 'blocks', { own: true }, {}, '')]) });
      render(<FocusDeck {...p} />);
      const own = screen.getByRole('textbox');
      expect(own).toHaveValue('call it the seat plan');
      fireEvent.blur(own);
      expect(p.onOwn).toHaveBeenCalledWith('d1', 'call it the seat plan');
    });
  });

  it('freezes picks, notes and navigation while sending', async () => {
    let finish!: (r: { ok: false; error: string }) => void;
    const onSend = vi.fn(
      () => new Promise<{ ok: false; error: string }>((resolve) => (finish = resolve)),
    );
    const d = decision('d1', 'blocks', { option: 0, label: 'Keep' });
    const p = props({ deck: deckOf([d]), onSend });
    render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 decision' }));
    expect(onSend).toHaveBeenCalledTimes(1);
    // Frozen: the row does not reopen its card, the keys do nothing.
    fireEvent.click(screen.getByTestId('focus-summary-row-d1'));
    fireEvent.keyDown(document, { key: 'p' });
    expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send 1 decision' })).toBeDisabled();
    await act(async () => finish({ ok: false, error: 'boom' }));
    fireEvent.keyDown(document, { key: 'p' });
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
  });

  it('a frozen card takes no picks and its note is read-only', () => {
    const p = props({ frozen: true });
    render(<FocusDeck {...p} />);
    fireEvent.keyDown(document, { key: '1' });
    fireEvent.click(screen.getByRole('radio', { name: /Keep/ }));
    expect(p.onPick).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Add a note for the agent')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Decide later' })).toBeDisabled();
  });

  it('the full-document compact card is frozen too', () => {
    const p = props({ frozen: true, fullDocument: true });
    render(<FocusDeck {...p} />);
    const compact = document.querySelector('[data-decision-compact]')!;
    expect(compact).toHaveTextContent('Q d1');
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Prev' })).toBeDisabled();
    fireEvent.click(next);
    expect(compact).toHaveTextContent('Q d1');
  });

  it('resets its cursor, skips and drafts for a new askId', () => {
    const p = props();
    const { rerender } = render(<FocusDeck key="ask_1" {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Decide later' }));
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
    const next = deckOf([decision('d1', 'blocks'), decision('d3', 'minor')], [], 'ask_2');
    rerender(<FocusDeck key="ask_2" {...p} deck={next} />);
    expect(screen.getByRole('heading', { name: 'Q d1' })).toBeInTheDocument();
    expect(screen.queryByText('Skipped earlier')).not.toBeInTheDocument();
  });

  it('the summary shows a note only when the stored verdict carries it', () => {
    render(<FocusDeck {...props()} />);
    // A draft on an unanswered card is not sent, so the summary does not show it.
    fireEvent.change(screen.getByLabelText('Add a note for the agent'), {
      target: { value: 'just a draft' },
    });
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.queryByText('just a draft')).not.toBeInTheDocument();
    // d2's stored verdict carries the note 'n'.
    expect(screen.getByTestId('focus-summary-row-d2')).toHaveTextContent('n');
  });

  it('lists a removed card in the summary and counts it as unanswered', () => {
    const p = props({
      deck: deckOf([decision('d1', 'blocks', { option: 0, label: 'Keep' })], ['gone']),
    });
    render(<FocusDeck {...p} />);
    expect(screen.getByTestId('focus-progress')).toHaveTextContent('1 / 2 answered');
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.getByTestId('focus-summary-removed-gone')).toHaveTextContent(
      'Removed from the file',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 decision' }));
    expect(screen.getByText('1 unanswered will stay in the file for later.')).toBeInTheDocument();
  });

  it('a deck with every marker removed opens on its summary', () => {
    render(<FocusDeck {...props({ deck: deckOf([], ['g1', 'g2']) })} />);
    expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
    expect(screen.getByTestId('focus-progress')).toHaveTextContent('0 / 2 answered');
  });

  it('initialSummary opens on the summary', () => {
    render(<FocusDeck {...props({ initialSummary: true })} />);
    expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
  });

  it('tells the parent when its summary shows, and that it is gone on closing', () => {
    // The review row hides its Go to summary while the summary has Send.
    const onSummaryChange = vi.fn();
    const { unmount } = render(<FocusDeck {...props({ onSummaryChange })} />);
    expect(onSummaryChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
    expect(onSummaryChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'Prev' }));
    expect(onSummaryChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(onSummaryChange).toHaveBeenLastCalledWith(true);
    unmount();
    expect(onSummaryChange).toHaveBeenLastCalledWith(false);
  });

  it('the shown card registers a commit of its note with the parent', async () => {
    // The parent calls it before building a send, so a note still in the
    // field goes out with its verdict.
    const commit = { current: null as (() => void) | null };
    const d = decision('d1', 'blocks', { option: 0, label: 'Keep' });
    const p = props({ deck: deckOf([d]), noteCommitRef: commit });
    render(<FocusDeck {...p} />);
    expect(commit.current).toBeTypeOf('function');
    fireEvent.change(screen.getByLabelText('Add a note for the agent'), {
      target: { value: 'but make it 14 days' },
    });
    act(() => commit.current!());
    expect(p.onPick).toHaveBeenCalledWith('d1', 0, 'Keep', 'but make it 14 days');
  });

  it('progress, Prev and the way forward share one bar, outside the scroll area', () => {
    render(<FocusDeck {...props()} />);
    const scroll = document.querySelector('[data-focus-deck-scroll]')!;
    const bar = document.querySelector('[data-focus-deck-bar]')!;
    const prev = screen.getByRole('button', { name: 'Prev' });
    const forward = screen.getByRole('button', { name: 'Decide later' });
    const progress = screen.getByTestId('focus-progress');
    expect(scroll.contains(forward)).toBe(false);
    for (const el of [prev, progress, forward]) expect(bar.contains(el)).toBe(true);
    // Progress, then Prev right beside the way forward.
    expect(progress.compareDocumentPosition(prev) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(prev.compareDocumentPosition(forward) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(prev).toBeDisabled();
  });

  it('keeps Prev on the summary, back to the card it came from', () => {
    render(<FocusDeck {...props()} />);
    fireEvent.keyDown(document, { key: 'n' });
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Prev' }));
    expect(screen.getByRole('heading', { name: 'Q d2' })).toBeInTheDocument();
  });

  it('shows how many answers match the suggestion, hidden when none had one', () => {
    const sug = { suggested: 0, unless: 'u' };
    const p = props({
      deck: deckOf([
        decision('d1', 'blocks', { option: 0, label: 'Keep' }, sug),
        decision('d2', 'shapes', { option: 1, label: 'Raise' }, sug),
        decision('d3', 'minor', { discuss: true }, sug),
        decision('d4', 'minor', undefined, sug),
      ]),
    });
    const { unmount } = render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.getByText('1 of 3 match the suggestion')).toBeInTheDocument();
    unmount();
    render(<FocusDeck {...props()} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    expect(screen.queryByText(/match the suggestion/)).not.toBeInTheDocument();
  });

  it('the confirm names the unanswered cards that block launch', () => {
    const p = props({
      deck: deckOf([
        decision('d1', 'blocks'),
        decision('d2', 'shapes', { option: 1, label: 'Raise' }),
        decision('d3', 'minor'),
      ]),
    });
    render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 decision' }));
    expect(
      screen.getByText(
        '2 unanswered will stay in the file for later, including 1 that blocks launch: "Q d1"',
      ),
    ).toBeInTheDocument();
  });

  it('the confirm lists at most 3 blocking questions, then counts the rest', () => {
    const p = props({
      deck: deckOf([
        decision('a', 'blocks'),
        decision('b', 'blocks'),
        decision('c', 'blocks'),
        decision('d', 'blocks'),
        decision('e', 'blocks'),
        decision('f', 'minor', { option: 0, label: 'Keep' }),
      ]),
    });
    render(<FocusDeck {...p} />);
    fireEvent.click(screen.getByTestId('focus-progress'));
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 decision' }));
    expect(
      screen.getByText(
        '5 unanswered will stay in the file for later, including 5 that block launch: "Q a", "Q b", "Q c", and 2 more',
      ),
    ).toBeInTheDocument();
  });

  describe('resumed deck', () => {
    function mixed() {
      const agentReply = {
        id: 'ra',
        text: 'Here is my take',
        author: 'Claude',
        timestamp: 't',
      };
      const c2 = ended(decision('c2', 'blocks', { discuss: true }));
      c2.replies = [...(c2.replies ?? []), agentReply];
      return [
        ended(decision('c1', 'blocks', { option: 0, label: 'Keep' })),
        c2,
        ended(decision('c3', 'shapes', { discuss: true }, {}, 'what about X?')),
        ended(decision('c4', 'minor')),
      ];
    }

    it('copies instead of sending, counting only copyable answers', async () => {
      const onCopy = vi.fn().mockResolvedValue(2);
      render(
        <FocusDeck {...props({ deck: resumedDeckOf(mixed()), onCopy, initialSummary: true })} />,
      );
      const btn = screen.getByRole('button', { name: 'Copy 2 decisions for an agent' });
      expect(document.querySelector('[data-focus-send]')).toBeNull();
      fireEvent.click(btn);
      await waitFor(() => expect(document.querySelector('[data-focus-copied]')).toBeTruthy());
      expect(onCopy).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-focus-copied]')!.textContent).toMatch(/^Copied 2 · /);
    });

    it('disables the copy while an own answer has no note', () => {
      const d = ended(decision('c1', 'blocks', { own: true }, {}, ''));
      render(<FocusDeck {...props({ deck: resumedDeckOf([d]), initialSummary: true })} />);
      expect(screen.getByRole('button', { name: /^Copy 1 decision for an agent$/ })).toBeDisabled();
    });

    it('opens on initialCardId', () => {
      render(<FocusDeck {...props({ deck: resumedDeckOf(mixed()), initialCardId: 'c3' })} />);
      expect(screen.getByRole('heading', { name: 'Q c3' })).toBeInTheDocument();
    });

    it('commits the note before the summary shows (Next on the last card, progress button)', () => {
      const commit = vi.fn();
      const ref = { current: commit as (() => void) | null };
      const d = ended(decision('c1', 'blocks', { option: 0, label: 'Keep' }));
      const { unmount } = render(
        <FocusDeck {...props({ deck: resumedDeckOf([d]), noteCommitRef: ref })} />,
      );
      // The card sets the ref on mount; keep a spy in front of it.
      const real = ref.current;
      const spy = vi.fn(() => real?.());
      ref.current = spy;
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
      unmount();

      const ref2 = { current: null as (() => void) | null };
      render(<FocusDeck {...props({ deck: resumedDeckOf([d]), noteCommitRef: ref2 })} />);
      const spy2 = vi.fn(() => undefined);
      ref2.current = spy2;
      fireEvent.click(screen.getByTestId('focus-progress'));
      expect(spy2).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('focus-summary')).toBeInTheDocument();
    });

    it('keeps the shown card when a card before it leaves the deck', () => {
      const cards = [
        ended(decision('c1', 'blocks')),
        ended(decision('c2', 'blocks')),
        ended(decision('c3', 'blocks')),
      ];
      const { rerender } = render(
        <FocusDeck {...props({ deck: resumedDeckOf(cards), initialCardId: 'c2' })} />,
      );
      expect(screen.getByRole('heading', { name: 'Q c2' })).toBeInTheDocument();
      rerender(
        <FocusDeck {...props({ deck: resumedDeckOf(cards.slice(1)), initialCardId: 'c2' })} />,
      );
      expect(screen.getByRole('heading', { name: 'Q c2' })).toBeInTheDocument();
      // Navigation still works from the new index.
      fireEvent.keyDown(document, { key: 'n' });
      expect(screen.getByRole('heading', { name: 'Q c3' })).toBeInTheDocument();
    });

    it('shows Agent replied on an agent-answered Discuss row', () => {
      render(<FocusDeck {...props({ deck: resumedDeckOf(mixed()), initialSummary: true })} />);
      expect(screen.getByTestId('focus-summary-row-c2')).toHaveTextContent('Agent replied');
      expect(screen.getByTestId('focus-summary-row-c3')).not.toHaveTextContent('Agent replied');
    });

    it('clears Copied N when the copyable count changes', async () => {
      const onCopy = vi.fn().mockResolvedValue(2);
      const deck = resumedDeckOf(mixed());
      const { rerender } = render(<FocusDeck {...props({ deck, onCopy, initialSummary: true })} />);
      fireEvent.click(screen.getByRole('button', { name: 'Copy 2 decisions for an agent' }));
      await waitFor(() => expect(document.querySelector('[data-focus-copied]')).toBeTruthy());
      rerender(
        <FocusDeck
          {...props({
            deck: resumedDeckOf(mixed().filter((d) => d.id !== 'c1')),
            onCopy,
            initialSummary: true,
          })}
        />,
      );
      expect(document.querySelector('[data-focus-copied]')).toBeNull();
    });

    it('survives the deck shrinking under the cursor', () => {
      const cards = [
        ended(decision('c1', 'blocks')),
        ended(decision('c2', 'blocks')),
        ended(decision('c3', 'blocks')),
      ];
      const { rerender } = render(
        <FocusDeck {...props({ deck: resumedDeckOf(cards), initialCardId: 'c3' })} />,
      );
      expect(screen.getByRole('heading', { name: 'Q c3' })).toBeInTheDocument();
      rerender(
        <FocusDeck {...props({ deck: resumedDeckOf(cards.slice(0, 2)), initialCardId: 'c3' })} />,
      );
      expect(screen.getByRole('heading', { name: 'Q c2' })).toBeInTheDocument();
    });
  });

  it('a live deck still shows Send N decisions on the summary', () => {
    render(<FocusDeck {...props({ initialSummary: true })} />);
    expect(screen.getByRole('button', { name: 'Send 1 decision' })).toBeInTheDocument();
    expect(document.querySelector('[data-focus-copy]')).toBeNull();
  });
});
