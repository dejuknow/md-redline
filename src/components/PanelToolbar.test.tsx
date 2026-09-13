// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { PanelToolbar } from './PanelToolbar';

afterEach(cleanup);

function renderPanelToolbar(overrides: Partial<React.ComponentProps<typeof PanelToolbar>> = {}) {
  return render(
    <PanelToolbar
      viewMode="rendered"
      onViewModeChange={vi.fn()}
      searchActive={false}
      onSearch={vi.fn()}
      commentCounts={new Map()}
      activeFilePath={null}
      hasDiffSnapshot={false}
      diffEnabled={false}
      diffChunkCount={0}
      onDiffToggle={vi.fn()}
      onDiffPrev={vi.fn()}
      onDiffNext={vi.fn()}
      onMarkReviewed={vi.fn()}
      onCopyDocument={vi.fn()}
      copyFeedback={false}
      {...overrides}
    />,
  );
}

describe('PanelToolbar edit pencil', () => {
  it('stays mounted and disabled in the raw view, with the reason as its title', () => {
    renderPanelToolbar({ viewMode: 'raw', onLiveEditToggle: vi.fn() });
    const pencil = screen.getByTestId('live-edit-toggle') as HTMLButtonElement;
    expect(pencil.disabled).toBe(true);
    expect(pencil.getAttribute('title')).toBe('Switch to the rendered view to edit');
  });
});
