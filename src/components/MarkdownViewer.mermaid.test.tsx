// @vitest-environment jsdom

import { createRef } from 'react';
import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownViewer, type MarkdownViewerHandle } from './MarkdownViewer';
import { getVisibleTextContent } from '../lib/visible-text';
import { renderMarkdown } from '../markdown/pipeline';
import type { MdComment } from '../types';

// Mock the mermaid-renderer module so we can return a deterministic SVG
// without booting real mermaid (which jsdom can't lay out anyway).
const mockRenderMermaidBlock = vi.fn();
const mockHasMermaidBlocks = vi.fn();

vi.mock('../lib/mermaid-renderer', () => ({
  getMermaidTheme: () => 'default',
  hasMermaidBlocks: (...args: unknown[]) => mockHasMermaidBlocks(...args),
  renderMermaidBlock: (...args: unknown[]) => mockRenderMermaidBlock(...args),
}));

/** SVG mimicking a mermaid sequence-diagram fragment with an edge label
 *  "POST /auth/login" rendered inside a plain <text> element (no foreignObject). */
const SEQUENCE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 100"><g><text x="10" y="20" class="messageText">POST /auth/login</text></g></svg>`;

const SEQUENCE_MARKDOWN = `# Authentication Flow

\`\`\`mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: POST /auth/login
\`\`\`
`;

/** SVG mimicking a mermaid flowchart node, whose label is real HTML inside a
 *  foreignObject, which is the case that DOES get an HTML <mark>. */
const FLOWCHART_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 100"><g><foreignObject width="200" height="40"><div xmlns="http://www.w3.org/1999/xhtml" class="label"><span class="nodeLabel">Validate token</span></div></foreignObject></g></svg>`;

const FLOWCHART_MARKDOWN = `# Token Flow

\`\`\`mermaid
flowchart TD
    A[Validate token] --> B[Done]
\`\`\`
`;

function baseProps() {
  return {
    html: renderMarkdown(SEQUENCE_MARKDOWN),
    cleanMarkdown: SEQUENCE_MARKDOWN,
    comments: [] as MdComment[],
    activeCommentId: null as string | null,
    selectionText: null as string | null,
    selectionOffset: null as number | null,
    onHighlightClick: vi.fn(),
  };
}

async function waitForMermaidText(container: HTMLElement) {
  await waitFor(() => {
    const text = container.querySelector('.mermaid-block svg text');
    if (!text) throw new Error('mermaid text not rendered yet');
  });
  return container.querySelector('.mermaid-block svg text')!;
}

describe('MarkdownViewer: mermaid sequence-diagram comment highlights', () => {
  beforeEach(() => {
    mockHasMermaidBlocks.mockReset();
    mockRenderMermaidBlock.mockReset();
    mockHasMermaidBlocks.mockReturnValue(true);
    mockRenderMermaidBlock.mockResolvedValue({ svg: SEQUENCE_SVG });
  });

  it('does not wrap the SVG <text> content in an HTML <mark> (regression: text used to disappear)', async () => {
    // Historical bug: wrapText inserted an HTML <mark> inside an SVG <text>
    // element, which SVG cannot render — the wrapped characters became
    // invisible. Fix: wrapText detects SVG text ancestors and redirects
    // the highlight to a sibling decoration instead of mutating the text.
    const comment: MdComment = {
      id: 'c-auth',
      anchor: 'auth',
      text: 'test',
      author: 'Test',
      timestamp: '2026-04-11T00:00:00.000Z',
      contextBefore: 'POST /',
      contextAfter: '/login',
    };

    const { container } = render(<MarkdownViewer {...baseProps()} comments={[comment]} />);
    const svgText = await waitForMermaidText(container);

    // The SVG <text>'s visible content is unchanged.
    expect(svgText.textContent).toBe('POST /auth/login');

    // Crucially: there is NO HTML <mark> living inside the SVG <text>.
    // If wrapText ever regresses and injects one, this assertion fails.
    expect(svgText.querySelector('mark')).toBeNull();

    // The <text> element itself carries the highlight class + comment IDs.
    expect(svgText.classList.contains('mermaid-comment-highlight')).toBe(true);
    expect((svgText as SVGElement).dataset.commentIds).toBe('c-auth');
  });

  it('adds the active class when activeCommentId matches the SVG text comment', async () => {
    const comment: MdComment = {
      id: 'c-auth',
      anchor: 'auth',
      text: 'test',
      author: 'Test',
      timestamp: '2026-04-11T00:00:00.000Z',
      contextBefore: 'POST /',
      contextAfter: '/login',
    };

    const { container } = render(
      <MarkdownViewer {...baseProps()} comments={[comment]} activeCommentId="c-auth" />,
    );
    const svgText = await waitForMermaidText(container);

    expect(svgText.classList.contains('mermaid-comment-highlight-active')).toBe(true);
  });

  it('does not add highlight class to text when no comment anchor matches', async () => {
    const { container } = render(<MarkdownViewer {...baseProps()} />);
    const svgText = await waitForMermaidText(container);
    expect(svgText.classList.contains('mermaid-comment-highlight')).toBe(false);
    expect(svgText.querySelector('mark')).toBeNull();
  });

  it('routes selection highlight through the SVG text decoration path without mutating text', async () => {
    const { container } = render(
      <MarkdownViewer {...baseProps()} selectionText="auth" selectionOffset={null} />,
    );
    const svgText = await waitForMermaidText(container);

    // Still no HTML <mark> inside the SVG text.
    expect(svgText.querySelector('mark')).toBeNull();
    expect(svgText.textContent).toBe('POST /auth/login');
  });

  it('tags a selected diagram label as the composer anchor', async () => {
    const { container } = render(
      <MarkdownViewer {...baseProps()} selectionText="auth" selectionOffset={null} />,
    );
    const svgText = await waitForMermaidText(container);
    expect((svgText as SVGElement).dataset.composerAnchor).toBeDefined();
  });

  it('leaves a resolved anchor unpainted on an SVG <text> label', async () => {
    // A trace in a diagram would have to be a rect drawn over the label, which
    // is not faint by any reading. Diagrams keep the pre-trace behaviour.
    const comment: MdComment = {
      id: 'c-auth',
      anchor: 'auth',
      text: 'settled',
      author: 'Test',
      timestamp: '2026-04-11T00:00:00.000Z',
      status: 'resolved',
      contextBefore: 'POST /',
      contextAfter: '/login',
    };

    const { container } = render(<MarkdownViewer {...baseProps()} comments={[comment]} />);
    const svgText = await waitForMermaidText(container);

    expect(svgText.classList.contains('mermaid-comment-highlight')).toBe(false);
    expect((svgText as SVGElement).dataset.commentIds).toBeUndefined();
  });
});

describe('MarkdownViewer: mermaid flowchart foreignObject labels', () => {
  beforeEach(() => {
    mockHasMermaidBlocks.mockReset();
    mockRenderMermaidBlock.mockReset();
    mockHasMermaidBlocks.mockReturnValue(true);
    mockRenderMermaidBlock.mockResolvedValue({ svg: FLOWCHART_SVG });
  });

  function flowchartProps() {
    return {
      ...baseProps(),
      html: renderMarkdown(FLOWCHART_MARKDOWN),
      cleanMarkdown: FLOWCHART_MARKDOWN,
    };
  }

  async function waitForLabel(container: HTMLElement) {
    await waitFor(() => {
      if (!container.querySelector('.mermaid-block foreignObject .nodeLabel')) {
        throw new Error('mermaid label not rendered yet');
      }
    });
    return container.querySelector('.mermaid-block foreignObject .nodeLabel')!;
  }

  it('strips a resolved mark of everything that makes it a click target', async () => {
    // The underline cannot paint here (quirk 2), so a resolved mark left in
    // place is invisible AND still clickable: it opens a popover from blank
    // -looking label text and puts a density tick where there is no trace.
    const comment: MdComment = {
      id: 'c-token',
      anchor: 'Validate token',
      text: 'settled',
      author: 'Test',
      timestamp: '2026-04-11T00:00:00.000Z',
      status: 'resolved',
    };

    const { container } = render(<MarkdownViewer {...flowchartProps()} comments={[comment]} />);
    await waitForLabel(container);

    await waitFor(() => {
      expect(container.querySelector('.mermaid-block mark.comment-highlight-resolved')).toBeNull();
    });
    expect(
      container.querySelector('.mermaid-block mark.comment-highlight-resolved-active'),
    ).toBeNull();
    // No survivor carries the id list the click and tick paths read.
    for (const el of container.querySelectorAll('.mermaid-block [data-comment-ids]')) {
      expect((el as HTMLElement).dataset.commentIds).toBeUndefined();
    }
  });

  it('still converts an OPEN mark in a foreignObject to the inline-style treatment', async () => {
    // Guards the fix above against over-reach: only the resolved branch is
    // stripped, the open one keeps its id list and gets the mermaid classes.
    const comment: MdComment = {
      id: 'c-token',
      anchor: 'Validate token',
      text: 'live',
      author: 'Test',
      timestamp: '2026-04-11T00:00:00.000Z',
    };

    const { container } = render(<MarkdownViewer {...flowchartProps()} comments={[comment]} />);
    await waitForLabel(container);

    await waitFor(() => {
      const mark = container.querySelector('.mermaid-block mark.mermaid-comment-highlight');
      expect(mark).not.toBeNull();
      expect((mark as HTMLElement).dataset.commentIds).toBe('c-token');
    });
  });
});

describe('MarkdownViewer: a draft on a diagram label that also carries a comment', () => {
  beforeEach(() => {
    mockHasMermaidBlocks.mockReset();
    mockRenderMermaidBlock.mockReset();
    mockHasMermaidBlocks.mockReturnValue(true);
    mockRenderMermaidBlock.mockResolvedValue({ svg: SEQUENCE_SVG });
  });

  it('keeps the comment id on the label and records the draft ids apart', async () => {
    const comment: MdComment = {
      id: 'c-auth',
      anchor: 'POST /auth/login',
      text: 'check',
      author: 'A',
      timestamp: new Date().toISOString(),
    };
    const props = { ...baseProps(), comments: [comment] };
    const ref = createRef<MarkdownViewerHandle>();
    const { container, rerender } = render(<MarkdownViewer ref={ref} {...props} />);
    const textEl = await waitForMermaidText(container);
    await waitFor(() => expect((textEl as HTMLElement).dataset.commentIds).toBe('c-auth'));
    const offset = getVisibleTextContent(container).indexOf('POST /auth/login');
    const sel = (text: string, at: number) => ({
      text,
      contextBefore: '',
      contextAfter: '',
      offset: at,
    });
    rerender(
      <MarkdownViewer
        ref={ref}
        {...props}
        drafts={[
          { id: 'draft:a', selection: sel('POST', offset) },
          { id: 'draft:b', selection: sel('login', offset + 'POST /auth/'.length) },
        ]}
      />,
    );
    const label = container.querySelector('.mermaid-block svg text') as HTMLElement;
    await waitFor(() => expect(label.dataset.draftIds).toBe('draft:a,draft:b'));
    expect(label.dataset.commentIds).toBe('c-auth');
    expect(ref.current?.getDraftRect('draft:a')).not.toBeNull();
    expect(ref.current?.getDraftRect('draft:b')).not.toBeNull();
    const scrollIntoView = vi.fn();
    label.scrollIntoView = scrollIntoView;
    ref.current?.scrollToComment('c-auth');
    expect(scrollIntoView).toHaveBeenCalled();
  });
});

describe('MarkdownViewer: drafts while a diagram is loading', () => {
  beforeEach(() => {
    mockHasMermaidBlocks.mockReset();
    mockRenderMermaidBlock.mockReset();
    mockHasMermaidBlocks.mockReturnValue(true);
  });

  it('paints no draft until the SVG arrives, then paints it', async () => {
    let resolveSvg!: (r: { svg: string }) => void;
    mockRenderMermaidBlock.mockReturnValue(
      new Promise<{ svg: string }>((r) => {
        resolveSvg = r;
      }),
    );
    const onHighlightsPainted = vi.fn();
    // The heading's words sit before the diagram, so the saved offset reads
    // the same either way: only the loading guard keeps it unpainted.
    const offset = 'Authentication '.length;
    const { container } = render(
      <MarkdownViewer
        {...baseProps()}
        onHighlightsPainted={onHighlightsPainted}
        drafts={[
          {
            id: 'draft:flow',
            selection: { text: 'Flow', contextBefore: '', contextAfter: '', offset },
          },
        ]}
      />,
    );
    // The diagram's source is still a code block.
    expect(container.querySelector('code.language-mermaid')).not.toBeNull();
    expect(container.querySelector('mark.comment-highlight-draft')).toBeNull();
    expect(onHighlightsPainted).toHaveBeenLastCalledWith(null);

    resolveSvg({ svg: SEQUENCE_SVG });
    await waitForMermaidText(container);
    await waitFor(() => {
      const mark = container.querySelector('mark.comment-highlight-draft') as HTMLElement | null;
      expect(mark?.textContent).toBe('Flow');
      expect(mark?.dataset.commentIds).toBe('draft:flow');
    });
    expect(onHighlightsPainted).toHaveBeenLastCalledWith(new Set());
  });
});
