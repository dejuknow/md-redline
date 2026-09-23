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
    onDraftNote: vi.fn(),
    onPrev: vi.fn(),
    onNext: vi.fn(),
    onSkip: vi.fn(),
    canPrev: true,
    canNext: true,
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
    // Two agent options plus Discuss, all in the one "Your call" group.
    expect(screen.getAllByRole('radio')).toHaveLength(3);
  });

  it('picking an option calls onPick with the current note and stays on the card', () => {
    const p = renderCard({ draftNote: 'hmm' });
    fireEvent.click(screen.getByRole('radio', { name: /Raise/ }));
    expect(p.onPick).toHaveBeenCalledWith(1, 'hmm');
    expect(p.onNext).not.toHaveBeenCalled();
  });

  it('shows the stored verdict as checked and the note in the field', () => {
    renderCard({
      decision: make({
        replies: [
          { id: 'r', text: 'go to 5', author: 'U', timestamp: 't', verdict: { option: 1 } },
        ],
      }),
    });
    expect(screen.getByRole('radio', { name: /Raise/ })).toBeChecked();
    expect(screen.getByLabelText('Add a note for the agent')).toHaveValue('go to 5');
  });

  it('Discuss with an empty note goes pending and records once the note has text', () => {
    const p = renderCard();
    fireEvent.click(screen.getByRole('radio', { name: 'Discuss' }));
    expect(p.onDiscuss).not.toHaveBeenCalled();
    const note = screen.getByLabelText('Add a note for the agent');
    expect(note).toHaveFocus();
    expect(screen.getByText('What should the agent answer before you decide?')).toBeInTheDocument();
    expect(screen.getByText(/Discuss is recorded when you move on/)).toBeInTheDocument();
    fireEvent.change(note, { target: { value: 'why 3?' } });
    fireEvent.blur(note);
    expect(p.onDiscuss).toHaveBeenCalledWith('why 3?');
  });

  it('Discuss with a note already written records immediately', () => {
    const p = renderCard({ draftNote: 'why 3?' });
    fireEvent.click(screen.getByRole('radio', { name: 'Discuss' }));
    expect(p.onDiscuss).toHaveBeenCalledWith('why 3?');
  });

  it('picking an option cancels a pending Discuss', () => {
    const p = renderCard();
    fireEvent.click(screen.getByRole('radio', { name: 'Discuss' }));
    fireEvent.click(screen.getByRole('radio', { name: /Raise/ }));
    const note = screen.getByLabelText('Add a note for the agent');
    fireEvent.change(note, { target: { value: 'later' } });
    fireEvent.blur(note);
    expect(p.onDiscuss).not.toHaveBeenCalled();
    expect(p.onPick).toHaveBeenCalledWith(1, '');
  });

  it('shows one answer at a time: a pending Discuss hides the stored option until abandoned', () => {
    const p = renderCard({
      decision: make({
        replies: [{ id: 'r', text: '', author: 'U', timestamp: 't', verdict: { option: 1 } }],
      }),
    });
    expect(screen.getByRole('radio', { name: /Raise/ })).toBeChecked();
    expect(screen.getByText('Anything to add? The agent acts on your choice.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Discuss' }));
    expect(screen.getByRole('radio', { name: /Raise/ })).not.toBeChecked();
    expect(screen.getByText(/Leave it empty to keep your earlier choice/)).toBeInTheDocument();

    // Moving on with an empty note abandons Discuss and brings the option back.
    fireEvent.blur(screen.getByLabelText('Add a note for the agent'));
    expect(p.onDiscuss).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: /Raise/ })).toBeChecked();
  });

  it('a Discuss verdict renders as the chosen state', () => {
    renderCard({
      decision: make({
        replies: [
          { id: 'r', text: 'why?', author: 'U', timestamp: 't', verdict: { discuss: true } },
        ],
      }),
    });
    expect(screen.getByRole('radio', { name: 'Discuss' })).toBeChecked();
  });

  it('an edited note on an answered card saves when the field loses focus', () => {
    const p = renderCard({
      decision: make({
        replies: [
          { id: 'r', text: 'go to 5', author: 'U', timestamp: 't', verdict: { option: 1 } },
        ],
      }),
    });
    const note = screen.getByLabelText('Add a note for the agent');
    fireEvent.change(note, { target: { value: 'go to 5, not 10' } });
    fireEvent.blur(note);
    expect(p.onPick).toHaveBeenCalledWith(1, 'go to 5, not 10');
  });

  it('an unchanged note does not rewrite the verdict on blur', () => {
    const p = renderCard({
      decision: make({
        replies: [
          { id: 'r', text: 'go to 5', author: 'U', timestamp: 't', verdict: { option: 1 } },
        ],
      }),
    });
    fireEvent.blur(screen.getByLabelText('Add a note for the agent'));
    expect(p.onPick).not.toHaveBeenCalled();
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

  it('disables Prev and Next at the ends', () => {
    renderCard({ canPrev: false, canNext: false });
    expect(screen.getByRole('button', { name: 'Prev' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });
});
