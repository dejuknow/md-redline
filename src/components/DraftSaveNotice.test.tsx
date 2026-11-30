// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { DraftSaveNotice } from './DraftSaveNotice';

afterEach(cleanup);

describe('DraftSaveNotice', () => {
  it('says drafts are not being saved while the store is failing', () => {
    render(<DraftSaveNotice saveError />);
    expect(screen.getByText("Drafts aren't being saved. Retrying.")).toBeTruthy();
  });

  it('disappears once saving recovers', () => {
    const { rerender } = render(<DraftSaveNotice saveError />);
    rerender(<DraftSaveNotice saveError={false} />);
    expect(screen.queryByText(/Drafts aren't being saved/)).toBeNull();
  });
});
