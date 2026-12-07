// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { DiffStrip } from './DiffStrip';
import type { DiffMark } from '../hooks/useDiffMarks';

const MARKS: DiffMark[] = [
  { index: 0, y01: 0.1, h01: 0.02, parts: [{ type: 'added', height: 40 }], label: 'Added: new' },
  {
    index: 1,
    y01: 0.5,
    h01: 0.1,
    parts: [
      { type: 'removed', height: 60 },
      { type: 'added', height: 140 },
    ],
    label: 'Changed: rewritten',
  },
];

afterEach(() => cleanup());

describe('DiffStrip', () => {
  it('draws one mark per change, a rewrite as red over green', () => {
    render(<DiffStrip marks={MARKS} onJump={vi.fn()} />);
    const strip = document.querySelector('[data-diff-strip]') as HTMLElement;
    expect(strip.querySelectorAll('[data-diff-mark-index]').length).toBe(2);
    const first = strip.querySelector('[data-diff-mark-index="0"]') as HTMLElement;
    expect(first.getAttribute('data-mark-top-pct')).toBe('10.000');
    const rewrite = strip.querySelector('[data-diff-mark-index="1"]') as HTMLElement;
    expect(rewrite.title).toBe('Changed: rewritten');
    const parts = [...rewrite.querySelectorAll<HTMLElement>('[data-diff-mark-part]')];
    expect(parts.map((p) => p.dataset.diffMarkPart)).toEqual(['removed', 'added']);
    expect(parts[0].style.backgroundColor).toBe('var(--color-diff-removed-text)');
    expect(parts[1].style.backgroundColor).toBe('var(--color-diff-added-text)');
    // Each half takes its block's share of the mark.
    expect(parts[0].style.flex).toContain('60');
    expect(parts[1].style.flex).toContain('140');
  });

  it('jumps to the change it marks', () => {
    const onJump = vi.fn();
    render(<DiffStrip marks={MARKS} onJump={onJump} />);
    fireEvent.click(document.querySelector('[data-diff-mark-index="1"]')!);
    expect(onJump).toHaveBeenCalledWith(1);
  });

  it('draws nothing without changes', () => {
    render(<DiffStrip marks={[]} onJump={vi.fn()} />);
    expect(document.querySelector('[data-diff-strip]')).toBeNull();
  });
});
