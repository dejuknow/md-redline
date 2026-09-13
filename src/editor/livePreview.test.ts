// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, EditorSelection } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { computeHiddenSyntaxRanges } from './livePreview';

function stateAt(doc: string, cursor: number): EditorState {
  return EditorState.create({
    doc,
    selection: EditorSelection.single(cursor),
    extensions: [markdown({ base: markdownLanguage })],
  });
}

describe('computeHiddenSyntaxRanges', () => {
  it('hides heading marks on lines that do not contain the cursor', () => {
    const doc = '# Title\n\nbody text';
    const cursor = doc.indexOf('body'); // cursor on the body line, not the heading
    const ranges = computeHiddenSyntaxRanges(stateAt(doc, cursor));
    // The "#" at offset 0 should be inside a hidden range.
    expect(ranges.some((r) => r.from <= 0 && r.to > 0)).toBe(true);
  });

  it('reveals marks on the active line (cursor present)', () => {
    const doc = '# Title\n\nbody text';
    const cursor = 2; // inside the heading line
    const firstNewline = doc.indexOf('\n');
    const ranges = computeHiddenSyntaxRanges(stateAt(doc, cursor));
    // Nothing on line 1 (offsets before the first newline) should be hidden.
    expect(ranges.every((r) => r.from >= firstNewline)).toBe(true);
  });

  it('hides emphasis marks off the active line', () => {
    const doc = 'plain\n\nThis is **bold** and *italic*.';
    const cursor = 0; // on the "plain" line, not the emphasis line
    const ranges = computeHiddenSyntaxRanges(stateAt(doc, cursor));
    const starIdx = doc.indexOf('**');
    expect(ranges.some((r) => r.from === starIdx)).toBe(true);
  });

  it('does NOT hide fenced-code fence backticks or marks inside the block', () => {
    const doc = 'before\n\n```bash\necho **hi**\n```\n\nafter';
    const ranges = computeHiddenSyntaxRanges(stateAt(doc, 0)); // cursor far away
    const openFence = doc.indexOf('```bash');
    const closeFence = doc.lastIndexOf('```');
    const innerStars = doc.indexOf('**'); // inside the code, must stay literal
    expect(ranges.some((r) => r.from <= openFence && r.to > openFence)).toBe(false);
    expect(ranges.some((r) => r.from <= closeFence && r.to > closeFence)).toBe(false);
    expect(ranges.some((r) => r.from <= innerStars && r.to > innerStars)).toBe(false);
  });

  it('still hides inline-code backticks off the active line', () => {
    const doc = 'plain\n\nUse `npm run dev` here.';
    const ranges = computeHiddenSyntaxRanges(stateAt(doc, 0));
    const tickIdx = doc.indexOf('`');
    expect(ranges.some((r) => r.from === tickIdx)).toBe(true);
  });
});
