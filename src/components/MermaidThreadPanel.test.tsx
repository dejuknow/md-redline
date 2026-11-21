// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MermaidThreadPanel } from './MermaidThreadPanel';
import type { MdComment } from '../types';

afterEach(() => cleanup());

const pendingDecision: MdComment = {
  id: 'd1',
  anchor: 'Login',
  text: 'Which login flow?',
  author: 'Claude',
  timestamp: 't',
  agentInitiated: true,
  expectsReply: true,
  sessionId: 's1',
  decision: { why: 'w', stakes: 'blocks', options: [{ label: 'A' }, { label: 'B' }] },
  replies: [],
};

function renderPanel(onOpenFocus?: (id: string) => void) {
  render(
    <MermaidThreadPanel
      threads={[pendingDecision]}
      activeCommentId={null}
      onSelectThread={vi.fn()}
      onReply={vi.fn()}
      onDelete={vi.fn()}
      onEdit={vi.fn()}
      onEditReply={vi.fn()}
      onDeleteReply={vi.fn()}
      onOpenFocus={onOpenFocus}
    />,
  );
}

describe('MermaidThreadPanel', () => {
  it('offers Open in focus on a pending decision and reports its id', () => {
    const onOpenFocus = vi.fn();
    renderPanel(onOpenFocus);
    fireEvent.click(screen.getByRole('button', { name: 'Open in focus' }));
    expect(onOpenFocus).toHaveBeenCalledWith('d1');
  });

  it('shows no Open in focus button without a handler', () => {
    renderPanel();
    expect(screen.queryByRole('button', { name: 'Open in focus' })).toBeNull();
  });
});
