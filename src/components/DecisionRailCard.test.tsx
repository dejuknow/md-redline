// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { DecisionRailCard } from './DecisionRailCard';
import type { MdComment, DecisionSpec } from '../types';

afterEach(() => cleanup());

const base = {
  id: 'd1',
  anchor: 'cap',
  text: 'Cap at 3?',
  author: 'Claude',
  timestamp: 't',
  agentInitiated: true,
  expectsReply: true,
  sessionId: 's1',
  decision: { why: 'w', stakes: 'shapes', options: [{ label: 'Keep' }, { label: 'Raise' }] },
} as MdComment & { decision: DecisionSpec };

describe('DecisionRailCard', () => {
  it('shows question, stakes, Unanswered, and Open in focus', () => {
    const onOpenFocus = vi.fn();
    render(
      <DecisionRailCard
        comment={base}
        active={false}
        onActivate={vi.fn()}
        onOpenFocus={onOpenFocus}
      />,
    );
    expect(screen.getByText('Cap at 3?')).toBeInTheDocument();
    expect(screen.getByText('Shapes scope')).toBeInTheDocument();
    expect(screen.getByText('Unanswered')).toBeInTheDocument();
    expect(screen.getByText('Claude')).toBeInTheDocument();
    expect(document.querySelector('[data-decision-rail-card]')).toHaveAttribute('tabindex', '-1');
    fireEvent.click(screen.getByRole('button', { name: 'Open in focus' }));
    expect(onOpenFocus).toHaveBeenCalledWith('d1');
  });

  it('shows the verdict label, the note, and agent replies as a thread', () => {
    const c = {
      ...base,
      replies: [
        { id: 'r1', text: 'to 5', author: 'Dennis', timestamp: 't', verdict: { option: 1 } },
        { id: 'r2', text: 'Understood, raising it.', author: 'Claude', timestamp: 't' },
      ],
    };
    render(<DecisionRailCard comment={c} active={true} onActivate={vi.fn()} />);
    expect(screen.getByText('Raise')).toBeInTheDocument();
    expect(screen.getByText('to 5')).toBeInTheDocument();
    expect(screen.getByText('Understood, raising it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open in focus' })).toBeNull();
  });

  it('a sent deck (expectsReply cleared) reads as a record, not pending', () => {
    render(
      <DecisionRailCard
        comment={{ ...base, expectsReply: undefined }}
        active={false}
        onActivate={vi.fn()}
        onOpenFocus={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Open in focus' })).toBeNull();
    expect(screen.getByText('Sent')).toBeInTheDocument();
  });
});
