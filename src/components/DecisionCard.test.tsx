// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { DecisionCard } from './DecisionCard';
import type { MdComment, DecisionSpec } from '../types';

afterEach(() => cleanup());

function make(over: Partial<MdComment> = {}): MdComment & { decision: DecisionSpec } {
  return {
    id: 'd1',
    anchor: 'cap',
    text: 'Cap at 3?',
    author: 'Claude',
    timestamp: 't',
    agentInitiated: true,
    expectsReply: true,
    sessionId: 's1',
    decision: {
      why: 'Only lever.',
      stakes: 'blocks',
      options: [{ label: 'Keep', detail: 'smallest change' }, { label: 'Raise' }],
      suggested: 0,
    },
    replies: [],
    ...over,
  } as MdComment & { decision: DecisionSpec };
}

function renderCard(over: Partial<React.ComponentProps<typeof DecisionCard>> = {}) {
  const props = {
    decision: make(),
    index: 2,
    total: 11,
    sectionLabel: '§4 Pricing',
    draftNote: '',
    onPick: vi.fn(),
    onDiscuss: vi.fn(),
    onOwn: vi.fn(),
    onClear: vi.fn(),
    onDraftNote: vi.fn(),
    onNext: vi.fn(),
    ...over,
  };
  render(<DecisionCard {...props} />);
  return props;
}

describe('DecisionCard', () => {
  it('renders position, stakes, question, why, options with the suggested one marked', () => {
    renderCard();
    expect(screen.getByText('Decision 3 of 11 · §4 Pricing')).toBeInTheDocument();
    expect(screen.getByText('Blocks launch')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Cap at 3?' })).toBeInTheDocument();
    expect(screen.getByText('Only lever.')).toBeInTheDocument();
    expect(screen.getByText('Suggested')).toBeInTheDocument();
    expect(screen.getByText('smallest change')).toBeInTheDocument();
    // Two agent options plus an own answer and Ask before deciding, all in
    // the one "Your call" group.
    expect(screen.getAllByRole('radio')).toHaveLength(4);
  });

  it('picking an option calls onPick with the current note and stays on the card', () => {
    const p = renderCard({ draftNote: 'hmm' });
    fireEvent.click(screen.getByRole('radio', { name: /Raise/ }));
    expect(p.onPick).toHaveBeenCalledWith(1, 'Raise', 'hmm');
    expect(p.onNext).not.toHaveBeenCalled();
  });

  it('shows the stored verdict as checked and the note in the field', () => {
    renderCard({
      decision: make({
        replies: [
          {
            id: 'r',
            text: 'go to 5',
            author: 'U',
            timestamp: 't',
            verdict: { option: 1, label: 'Raise' },
          },
        ],
      }),
    });
    expect(screen.getByRole('radio', { name: /Raise/ })).toBeChecked();
    expect(screen.getByLabelText('Add a note for the agent')).toHaveValue('go to 5');
  });

  it('Discuss is recorded at once, like an option, and moves to the empty note', () => {
    const p = renderCard();
    fireEvent.click(screen.getByRole('radio', { name: 'Ask before deciding' }));
    expect(p.onDiscuss).toHaveBeenCalledWith('');
    expect(screen.getByLabelText('Add a note for the agent')).toHaveFocus();
  });

  it('Discuss with a note already written records it with the note', () => {
    const p = renderCard({ draftNote: 'why 3?' });
    fireEvent.click(screen.getByRole('radio', { name: 'Ask before deciding' }));
    expect(p.onDiscuss).toHaveBeenCalledWith('why 3?');
  });

  it('a Discuss answer without a note stays chosen and is flagged until one is typed', () => {
    const p = renderCard({
      decision: make({
        replies: [{ id: 'r', text: '', author: 'U', timestamp: 't', verdict: { discuss: true } }],
      }),
    });
    expect(screen.getByRole('radio', { name: 'Ask before deciding' })).toBeChecked();
    expect(screen.getByText('What should the agent answer before you decide?')).toBeInTheDocument();
    expect(screen.getByText(/Write your question/)).toBeInTheDocument();

    const note = screen.getByLabelText('Add a note for the agent');
    // Losing focus with nothing typed keeps Discuss; it never reverts.
    fireEvent.blur(note);
    expect(screen.getByRole('radio', { name: 'Ask before deciding' })).toBeChecked();

    fireEvent.change(note, { target: { value: 'why 3?' } });
    expect(screen.queryByText(/Write your question/)).toBeNull();
    fireEvent.blur(note);
    expect(p.onDiscuss).toHaveBeenCalledWith('why 3?');
  });

  it('with an option chosen, the note says the agent acts on the choice', () => {
    renderCard({
      decision: make({
        replies: [
          {
            id: 'r',
            text: '',
            author: 'U',
            timestamp: 't',
            verdict: { option: 1, label: 'Raise' },
          },
        ],
      }),
    });
    expect(screen.getByText('Anything to add? The agent acts on your choice.')).toBeInTheDocument();
  });

  it('a Discuss verdict renders as the chosen state', () => {
    renderCard({
      decision: make({
        replies: [
          { id: 'r', text: 'why?', author: 'U', timestamp: 't', verdict: { discuss: true } },
        ],
      }),
    });
    expect(screen.getByRole('radio', { name: 'Ask before deciding' })).toBeChecked();
  });

  it('an edited note on an answered card saves when the field loses focus', () => {
    const p = renderCard({
      decision: make({
        replies: [
          {
            id: 'r',
            text: 'go to 5',
            author: 'U',
            timestamp: 't',
            verdict: { option: 1, label: 'Raise' },
          },
        ],
      }),
    });
    const note = screen.getByLabelText('Add a note for the agent');
    fireEvent.change(note, { target: { value: 'go to 5, not 10' } });
    fireEvent.blur(note);
    expect(p.onPick).toHaveBeenCalledWith(1, 'Raise', 'go to 5, not 10');
  });

  it('a note-only edit keeps the picked label after the options change', () => {
    const p = renderCard({
      decision: make({
        replies: [
          {
            id: 'r',
            text: 'go',
            author: 'U',
            timestamp: 't',
            verdict: { option: 1, label: 'Raise it' },
          },
        ],
      }),
    });
    const note = screen.getByLabelText('Add a note for the agent');
    fireEvent.change(note, { target: { value: 'go, but later' } });
    fireEvent.blur(note);
    expect(p.onPick).toHaveBeenCalledWith(1, 'Raise it', 'go, but later');
  });

  it('an unchanged note does not rewrite the verdict on blur', () => {
    const p = renderCard({
      decision: make({
        replies: [
          {
            id: 'r',
            text: 'go to 5',
            author: 'U',
            timestamp: 't',
            verdict: { option: 1, label: 'Raise' },
          },
        ],
      }),
    });
    fireEvent.blur(screen.getByLabelText('Add a note for the agent'));
    expect(p.onPick).not.toHaveBeenCalled();
  });

  describe('a note changed in another window', () => {
    const answered = (text: string) =>
      make({
        replies: [
          {
            id: 'r',
            text,
            author: 'U',
            timestamp: 't',
            verdict: { option: 1, label: 'Raise' },
          },
        ],
      });

    it('an untouched field follows the stored note and its commit writes nothing', () => {
      const commitRef = { current: null as (() => void) | null };
      const onPick = vi.fn();
      const props = {
        index: 0,
        total: 1,
        draftNote: '',
        onPick,
        onDiscuss: vi.fn(),
        onOwn: vi.fn(),
        onClear: vi.fn(),
        onDraftNote: vi.fn(),
        onNext: vi.fn(),
        noteCommitRef: commitRef,
      };
      const { rerender } = render(<DecisionCard {...props} decision={answered('go to 5')} />);
      expect(screen.getByLabelText('Add a note for the agent')).toHaveValue('go to 5');
      rerender(<DecisionCard {...props} decision={answered('go to 7')} />);
      expect(screen.getByLabelText('Add a note for the agent')).toHaveValue('go to 7');
      commitRef.current?.();
      fireEvent.blur(screen.getByLabelText('Add a note for the agent'));
      expect(onPick).not.toHaveBeenCalled();
    });

    function setup() {
      const commitRef = { current: null as (() => void) | null };
      const onPick = vi.fn();
      const props = {
        index: 0,
        total: 1,
        draftNote: '',
        onPick,
        onDiscuss: vi.fn(),
        onOwn: vi.fn(),
        onClear: vi.fn(),
        onDraftNote: vi.fn(),
        onNext: vi.fn(),
        noteCommitRef: commitRef,
      };
      const view = render(<DecisionCard {...props} decision={answered('go to 5')} />);
      const field = () => screen.getByLabelText('Add a note for the agent');
      return { commitRef, onPick, props, view, field };
    }

    it('edit, commit lands, then an outside change refreshes the field', () => {
      const { commitRef, onPick, props, view, field } = setup();
      fireEvent.change(field(), { target: { value: 'go to 6' } });
      commitRef.current?.();
      expect(onPick).toHaveBeenCalledWith(1, 'Raise', 'go to 6');
      view.rerender(<DecisionCard {...props} decision={answered('go to 6')} />);
      view.rerender(<DecisionCard {...props} decision={answered('go to 9')} />);
      expect(field()).toHaveValue('go to 9');
      onPick.mockClear();
      commitRef.current?.();
      expect(onPick).not.toHaveBeenCalled();
    });

    it('an edit reverted to the stored text follows a later outside change', () => {
      const { commitRef, onPick, props, view, field } = setup();
      fireEvent.change(field(), { target: { value: 'go to 6' } });
      fireEvent.change(field(), { target: { value: 'go to 5' } });
      view.rerender(<DecisionCard {...props} decision={answered('go to 7')} />);
      expect(field()).toHaveValue('go to 7');
      commitRef.current?.();
      expect(onPick).not.toHaveBeenCalled();
    });

    it('a field edited here commits its local value', () => {
      const commitRef = { current: null as (() => void) | null };
      const p = renderCard({ decision: answered('go to 5'), noteCommitRef: commitRef });
      fireEvent.change(screen.getByLabelText('Add a note for the agent'), {
        target: { value: 'go to 6' },
      });
      commitRef.current?.();
      expect(p.onPick).toHaveBeenCalledWith(1, 'Raise', 'go to 6');
    });
  });

  it('note edits report drafts; Cmd+Enter in the note advances', () => {
    const p = renderCard();
    const note = screen.getByLabelText('Add a note for the agent');
    fireEvent.change(note, { target: { value: 'draft' } });
    expect(p.onDraftNote).toHaveBeenCalledWith('draft');
    fireEvent.keyDown(note, { key: 'Enter', metaKey: true });
    expect(p.onNext).toHaveBeenCalled();
  });

  it('shows the skipped-earlier and passage-changed notices', () => {
    renderCard({ skippedEarlier: true, anchorMissing: true });
    expect(screen.getByText('Skipped earlier')).toBeInTheDocument();
    expect(screen.getByText(/passage changed/i)).toBeInTheDocument();
  });

  it('an own answer records at once, asks for its words, and says it is final', () => {
    const p = renderCard();
    fireEvent.click(screen.getByRole('radio', { name: 'Write my own answer' }));
    expect(p.onOwn).toHaveBeenCalledWith('');
    expect(screen.getByLabelText('Add a note for the agent')).toHaveFocus();
    cleanup();
    const q = renderCard({
      decision: make({
        replies: [{ id: 'r', text: '', author: 'U', timestamp: 't', verdict: { own: true } }],
      }),
    });
    expect(screen.getByRole('radio', { name: 'Write my own answer' })).toBeChecked();
    expect(screen.getByText('Your answer. The agent applies it as written.')).toBeInTheDocument();
    expect(screen.getByText(/Write your answer so the agent knows/)).toBeInTheDocument();
    const note = screen.getByLabelText('Add a note for the agent');
    fireEvent.change(note, { target: { value: 'Keep the current behavior.' } });
    fireEvent.blur(note);
    expect(q.onOwn).toHaveBeenCalledWith('Keep the current behavior.');
  });

  it('picking the chosen option again takes it back and keeps its note as the draft', () => {
    const p = renderCard({
      decision: make({
        replies: [
          {
            id: 'r',
            text: 'go to 5',
            author: 'U',
            timestamp: 't',
            verdict: { option: 1, label: 'Raise' },
          },
        ],
      }),
    });
    fireEvent.click(screen.getByRole('radio', { name: /Raise/ }));
    expect(p.onDraftNote).toHaveBeenCalledWith('go to 5');
    expect(p.onClear).toHaveBeenCalledTimes(1);
    expect(p.onPick).not.toHaveBeenCalled();
  });

  it('picking a chosen own answer or Ask before deciding again takes it back', () => {
    const own = renderCard({
      decision: make({
        replies: [
          { id: 'r', text: 'keep it', author: 'U', timestamp: 't', verdict: { own: true } },
        ],
      }),
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Write my own answer' }));
    expect(own.onClear).toHaveBeenCalledTimes(1);
    expect(own.onOwn).not.toHaveBeenCalled();
    cleanup();
    const ask = renderCard({
      decision: make({
        replies: [
          { id: 'r', text: 'why?', author: 'U', timestamp: 't', verdict: { discuss: true } },
        ],
      }),
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Ask before deciding' }));
    expect(ask.onDraftNote).toHaveBeenCalledWith('why?');
    expect(ask.onClear).toHaveBeenCalledTimes(1);
    expect(ask.onDiscuss).not.toHaveBeenCalled();
  });

  it('a frozen card cannot take its answer back', () => {
    const p = renderCard({
      frozen: true,
      decision: make({
        replies: [{ id: 'r', text: 'x', author: 'U', timestamp: 't', verdict: { own: true } }],
      }),
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Write my own answer' }));
    expect(p.onClear).not.toHaveBeenCalled();
  });

  it('has no Prev, Skip or Next of its own: the deck footer carries them', () => {
    renderCard();
    expect(screen.queryByRole('button', { name: 'Prev' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
  });

  it('shows what would change the suggestion', () => {
    renderCard({
      decision: make({
        decision: {
          why: 'w',
          stakes: 'blocks',
          options: [{ label: 'Keep' }, { label: 'Raise' }],
          suggested: 0,
          unless: 'legal needs a higher cap',
        },
      }),
    });
    // A quiet tag on the label, and the condition as its own sentence below.
    expect(screen.getByText('Suggested')).toBeInTheDocument();
    expect(screen.getByText('Unless legal needs a higher cap')).toBeInTheDocument();
  });

  it('a legacy suggestion without unless keeps the plain tag', () => {
    renderCard();
    expect(screen.getByText('Suggested')).toBeInTheDocument();
    expect(screen.queryByText(/unless/)).not.toBeInTheDocument();
  });

  it('shows the replies that are not the verdict', () => {
    renderCard({
      decision: make({
        replies: [
          { id: 'v', text: '', author: 'U', timestamp: 't', verdict: { discuss: true } },
          { id: 'a', text: 'Answer', author: 'Claude', timestamp: 't' },
        ],
      }),
    });
    const section = document.querySelector('[data-decision-replies]') as HTMLElement;
    expect(section).toHaveTextContent('Replies');
    expect(section).toHaveTextContent('Claude');
    expect(section).toHaveTextContent('Answer');
  });

  it('shows no replies section when only the verdict exists', () => {
    renderCard({
      decision: make({
        replies: [{ id: 'v', text: '', author: 'U', timestamp: 't', verdict: { discuss: true } }],
      }),
    });
    expect(screen.queryByText('Replies')).not.toBeInTheDocument();
    expect(document.querySelector('[data-decision-replies]')).toBeNull();
  });
});
