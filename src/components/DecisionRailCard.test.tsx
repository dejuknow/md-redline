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
  it('shows question, stakes, Unanswered, and Open decision', () => {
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
    expect(screen.getByText('Claude · Shapes scope')).toBeInTheDocument();
    // Unanswered shows no answer block: the status line says where it stands.
    expect(screen.queryByText('Your answer')).toBeNull();
    expect(screen.getByText('Needs your answer')).toBeInTheDocument();
    expect(document.querySelector('[data-decision-rail-card]')).toHaveAttribute('tabindex', '0');
    const card = screen.getByRole('article', { name: 'Cap at 3?' });
    expect(card).toBe(document.querySelector('[data-decision-rail-card]'));
    fireEvent.click(screen.getByRole('button', { name: 'Open decision' }));
    expect(onOpenFocus).toHaveBeenCalledWith('d1');
  });

  it('shows the verdict label, the note, and agent replies as a thread', () => {
    const c = {
      ...base,
      replies: [
        {
          id: 'r1',
          text: 'to 5',
          author: 'Dennis',
          timestamp: 't',
          verdict: { option: 1, label: 'Raise' },
        },
        { id: 'r2', text: 'Understood, raising it.', author: 'Claude', timestamp: 't' },
      ],
    };
    render(<DecisionRailCard comment={c} active={true} onActivate={vi.fn()} />);
    expect(screen.getByText('Ready to send')).toBeInTheDocument();
    expect(screen.getByText('Raise')).toBeInTheDocument();
    expect(screen.getByText('to 5')).toBeInTheDocument();
    expect(screen.getByText('Understood, raising it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open decision' })).toBeNull();
  });

  it('after Send now it says the agent received it, and offers Resolve and Delete', () => {
    const onResolve = vi.fn();
    const onDelete = vi.fn();
    const sentAt = new Date(Date.now() - 5 * 60_000).toISOString();
    render(
      <DecisionRailCard
        comment={{
          ...base,
          expectsReply: undefined,
          decision: { ...base.decision, sentAt },
          replies: [
            {
              id: 'r',
              text: '',
              author: 'Dennis',
              timestamp: 't',
              verdict: { option: 0, label: 'Keep' },
            },
          ],
        }}
        active={false}
        onActivate={vi.fn()}
        onOpenFocus={vi.fn()}
        onResolve={onResolve}
        onDelete={onDelete}
      />,
    );
    expect(screen.getByText('Keep')).toBeInTheDocument();
    expect(screen.getByText('Sent · 5m ago')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open decision' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    expect(onResolve).toHaveBeenCalledWith('d1');
    fireEvent.click(screen.getByRole('button', { name: 'Delete this decision' }));
    expect(onDelete).toHaveBeenCalledWith('d1');
  });

  it('renders a legacy sentAt marker as a read-only Sent record with no pick controls', () => {
    const legacy = {
      ...base,
      expectsReply: undefined,
      decision: { ...base.decision, sentAt: '2026-01-01T00:00:00Z' },
      replies: [
        {
          id: 'r',
          text: 'to 5',
          author: 'Dennis',
          timestamp: 't',
          verdict: { option: 1, label: 'Raise' },
        },
      ],
    };
    render(<DecisionRailCard comment={legacy} active={false} onActivate={vi.fn()} />);
    expect(document.querySelector('[data-decision-rail-card]')).toHaveAttribute(
      'data-decision-state',
      'sent',
    );
    expect(screen.getByText(/^Sent · /)).toBeInTheDocument();
    expect(screen.getByText('Raise')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open decision' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/Needs your answer|Ready to send/)).toBeNull();
  });

  it('after End review it says the answer was never sent', () => {
    render(
      <DecisionRailCard
        comment={{
          ...base,
          expectsReply: undefined,
          replies: [
            {
              id: 'r',
              text: '',
              author: 'Dennis',
              timestamp: 't',
              verdict: { option: 1, label: 'Raise' },
            },
          ],
        }}
        active={false}
        onActivate={vi.fn()}
      />,
    );
    expect(screen.getByText('Raise')).toBeInTheDocument();
    expect(screen.getByText('Not sent')).toBeInTheDocument();
    expect(screen.queryByText(/^Sent/)).toBeNull();
  });

  it('while pending there is no Resolve or Delete, so a live deck cannot be cleared by accident', () => {
    render(
      <DecisionRailCard
        comment={base}
        active={false}
        onActivate={vi.fn()}
        onResolve={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Resolve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete this decision' })).toBeNull();
  });

  it('a Discuss answer without a note says so instead of showing a blank reply', () => {
    render(
      <DecisionRailCard
        comment={{
          ...base,
          replies: [
            { id: 'r', text: '', author: 'Dennis', timestamp: 't', verdict: { discuss: true } },
          ],
        }}
        active={false}
        onActivate={vi.fn()}
      />,
    );
    expect(screen.getByText('Ask before deciding')).toBeInTheDocument();
    expect(screen.getByText(/No question yet/)).toBeInTheDocument();
  });
  describe('Resume critique', () => {
    const ended = { ...base, expectsReply: undefined } as MdComment & { decision: DecisionSpec };

    it('an ended unresolved marker offers Resume critique and opens it by id', () => {
      const onOpenFocus = vi.fn();
      render(
        <DecisionRailCard
          comment={ended}
          active={false}
          onActivate={vi.fn()}
          onOpenFocus={onOpenFocus}
        />,
      );
      expect(screen.queryByRole('button', { name: 'Open decision' })).toBeNull();
      const resume = screen.getByRole('button', { name: 'Resume critique' });
      expect(resume).toHaveAttribute('data-decision-resume');
      fireEvent.click(resume);
      expect(onOpenFocus).toHaveBeenCalledWith('d1');
    });

    it('a resolved ended marker does not offer it', () => {
      render(
        <DecisionRailCard
          comment={{ ...ended, status: 'resolved' }}
          active={false}
          onActivate={vi.fn()}
          onOpenFocus={vi.fn()}
        />,
      );
      expect(screen.queryByRole('button', { name: 'Resume critique' })).toBeNull();
    });

    it('a sent marker does not offer it', () => {
      render(
        <DecisionRailCard
          comment={{ ...ended, decision: { ...ended.decision, sentAt: '2026-01-01T00:00:00Z' } }}
          active={false}
          onActivate={vi.fn()}
          onOpenFocus={vi.fn()}
        />,
      );
      expect(screen.queryByRole('button', { name: 'Resume critique' })).toBeNull();
    });

    it('a pending marker shows Open decision, not Resume critique', () => {
      render(
        <DecisionRailCard
          comment={base}
          active={false}
          onActivate={vi.fn()}
          onOpenFocus={vi.fn()}
        />,
      );
      expect(screen.getByRole('button', { name: 'Open decision' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Resume critique' })).toBeNull();
    });

    it('without onOpenFocus there is no Resume critique', () => {
      render(<DecisionRailCard comment={ended} active={false} onActivate={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'Resume critique' })).toBeNull();
    });
  });
});
