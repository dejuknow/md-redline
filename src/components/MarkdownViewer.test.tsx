// @vitest-environment jsdom

import { StrictMode, createRef, type ComponentProps, type RefObject } from 'react';
import { cleanup, createEvent, fireEvent, render, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMMENT_MARK_SELECTOR,
  MarkdownViewer,
  type MarkdownViewerHandle,
  type ViewerContextMenuInfo,
  isInsideSvgTextContent,
  matchTableScroll,
  wrapText,
} from './MarkdownViewer';
import { renderMarkdown } from '../markdown/pipeline';
import { computeTableOverflow } from '../lib/table-overflow';
import { insertComment, parseComments } from '../lib/comment-parser';
import { anchorRange } from '../editor/comments';
import { getVisibleTextContent, getVisibleTextOffset } from '../lib/visible-text';
import type { MdComment } from '../types';

describe('matchTableScroll', () => {
  it('restores offsets to the same tables when nothing changed', () => {
    const prior = [
      { key: 'a', scrollLeft: 100 },
      { key: 'b', scrollLeft: 50 },
    ];
    expect(matchTableScroll(prior, ['a', 'b'])).toEqual([100, 50]);
  });

  it('keeps an unchanged table at its offset when a table is inserted before it', () => {
    // The reviewer's desync scenario: a new table appears at index 0. Positional
    // restore would misapply 100 to the new table and reset the real one to 0;
    // identity keying keeps table "a" at 100 and starts the new "c" at 0.
    const prior = [
      { key: 'a', scrollLeft: 100 },
      { key: 'b', scrollLeft: 50 },
    ];
    expect(matchTableScroll(prior, ['c', 'a', 'b'])).toEqual([undefined, 100, 50]);
  });

  it('restores correctly when a table is removed or the tables are reordered', () => {
    const prior = [
      { key: 'a', scrollLeft: 100 },
      { key: 'b', scrollLeft: 50 },
    ];
    expect(matchTableScroll(prior, ['b'])).toEqual([50]); // "a" removed
    expect(matchTableScroll(prior, ['b', 'a'])).toEqual([50, 100]); // reordered
  });

  it('gives two identical tables their own offsets, in order', () => {
    const prior = [
      { key: 'dup', scrollLeft: 10 },
      { key: 'dup', scrollLeft: 20 },
    ];
    expect(matchTableScroll(prior, ['dup', 'dup'])).toEqual([10, 20]);
    expect(matchTableScroll(prior, ['dup'])).toEqual([10]);
  });

  it('leaves new tables unrestored when there is no prior capture', () => {
    expect(matchTableScroll([], ['a', 'b'])).toEqual([undefined, undefined]);
  });
});

describe('computeTableOverflow', () => {
  it('reports no overflow when content fits, with 1px slack for rounding', () => {
    expect(computeTableOverflow(500, 500, 0)).toEqual({
      overflowing: false,
      overflowStart: false,
      overflowEnd: false,
    });
    // max === 1 is within slack (not > 1), so still not overflowing.
    expect(computeTableOverflow(501, 500, 0)).toEqual({
      overflowing: false,
      overflowStart: false,
      overflowEnd: false,
    });
  });

  it('fades only the end edge when scrolled to the far left', () => {
    // scrollWidth 800, clientWidth 500 → max 300; scrollLeft 0.
    expect(computeTableOverflow(800, 500, 0)).toEqual({
      overflowing: true,
      overflowStart: false,
      overflowEnd: true,
    });
  });

  it('fades only the start edge when scrolled to the far right', () => {
    expect(computeTableOverflow(800, 500, 300)).toEqual({
      overflowing: true,
      overflowStart: true,
      overflowEnd: false,
    });
  });

  it('fades both edges when scrolled to the middle', () => {
    expect(computeTableOverflow(800, 500, 150)).toEqual({
      overflowing: true,
      overflowStart: true,
      overflowEnd: true,
    });
  });

  it('applies the 1px slack to the start/end edges, not just the overflow flag', () => {
    // max = 800 - 500 = 300. Start fade needs scrollLeft > 1; end fade needs
    // scrollLeft < max - 1 (299). At the exact 1px boundaries neither edge
    // fades, so a sub-pixel rest position doesn't flicker a cue.
    expect(computeTableOverflow(800, 500, 1)).toMatchObject({ overflowStart: false });
    expect(computeTableOverflow(800, 500, 2)).toMatchObject({ overflowStart: true });
    expect(computeTableOverflow(800, 500, 299)).toMatchObject({ overflowEnd: false });
    expect(computeTableOverflow(800, 500, 298)).toMatchObject({ overflowEnd: true });
  });

  it('never reports overflow when the viewport is wider than its content', () => {
    // Negative max (clientWidth > scrollWidth) must not spuriously fade.
    expect(computeTableOverflow(400, 500, 0)).toEqual({
      overflowing: false,
      overflowStart: false,
      overflowEnd: false,
    });
  });
});

describe('isInsideSvgTextContent', () => {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  it('returns true for text nodes inside an SVG <text> element', () => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const textEl = document.createElementNS(SVG_NS, 'text');
    const tn = document.createTextNode('POST /auth/login');
    textEl.appendChild(tn);
    svg.appendChild(textEl);
    document.body.appendChild(svg);
    expect(isInsideSvgTextContent(tn)).toBe(true);
    svg.remove();
  });

  it('returns true for text nodes inside an SVG <tspan>', () => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const textEl = document.createElementNS(SVG_NS, 'text');
    const tspan = document.createElementNS(SVG_NS, 'tspan');
    const tn = document.createTextNode('auth');
    tspan.appendChild(tn);
    textEl.appendChild(tspan);
    svg.appendChild(textEl);
    document.body.appendChild(svg);
    expect(isInsideSvgTextContent(tn)).toBe(true);
    svg.remove();
  });

  it('returns false for HTML text nodes inside an SVG <foreignObject>', () => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const fo = document.createElementNS(SVG_NS, 'foreignObject');
    const div = document.createElement('div');
    const span = document.createElement('span');
    span.className = 'nodeLabel';
    const tn = document.createTextNode('auth');
    span.appendChild(tn);
    div.appendChild(span);
    fo.appendChild(div);
    svg.appendChild(fo);
    document.body.appendChild(svg);
    expect(isInsideSvgTextContent(tn)).toBe(false);
    svg.remove();
  });

  it('returns false for plain HTML text nodes', () => {
    const p = document.createElement('p');
    const tn = document.createTextNode('auth in prose');
    p.appendChild(tn);
    document.body.appendChild(p);
    expect(isInsideSvgTextContent(tn)).toBe(false);
    p.remove();
  });
});

describe('wrapText return value', () => {
  // The unpainted-anchor report (#99) hinges on this: the highlight pass
  // reads wrapText's return value to tell a real miss (the text is not in the
  // render) apart from a mark it successfully painted, so every "no match"
  // path has to report false and every path that actually marks something,
  // false or not, has to report true.
  it('returns true and wraps a <mark> when the text is found', () => {
    const container = document.createElement('div');
    container.innerHTML = '<p>Hello world</p>';
    const result = wrapText(container, 'world', (mark) => {
      mark.className = 'comment-highlight';
    });
    expect(result).toBe(true);
    expect(container.querySelector('mark.comment-highlight')?.textContent).toBe('world');
  });

  it('returns false when the text has no match anywhere in the container', () => {
    const container = document.createElement('div');
    container.innerHTML = '<p>Hello world</p>';
    const result = wrapText(container, 'a phrase that is not in the document', () => {});
    expect(result).toBe(false);
    expect(container.querySelector('mark')).toBeNull();
  });

  it('returns false for a container with no text nodes at all', () => {
    const container = document.createElement('div');
    const result = wrapText(container, 'anything', () => {});
    expect(result).toBe(false);
  });

  it('returns true when the match lands in an SVG <text> label, even though no HTML <mark> is created', () => {
    const container = document.createElement('div');
    container.innerHTML =
      '<div class="mermaid-block"><svg><text>POST /auth/login</text></svg></div>';
    const onSvgText = vi.fn();
    const result = wrapText(
      container,
      'auth',
      () => {},
      undefined,
      undefined,
      undefined,
      onSvgText,
    );
    expect(result).toBe(true);
    expect(onSvgText).toHaveBeenCalledTimes(1);
    // SVG <text> cannot hold an HTML <mark> child, so the redirect to
    // onSvgText must be the only thing that happened.
    expect(container.querySelector('mark')).toBeNull();
  });
});

describe('wrapText across inline code chips', () => {
  // A highlight that ends or starts partway into an inline code span used to
  // split the <code> in two. Each half kept the chip's padding, so the line
  // reflowed under the reader as soon as the selection landed.
  const paint = (html: string, text: string) => {
    const container = document.createElement('div');
    container.innerHTML = html;
    wrapText(container, text, (mark) => {
      mark.className = 'selection-highlight';
    });
    return container;
  };

  it('does not split a code chip the highlight ends inside', () => {
    const container = paint(
      '<p>notes (<code>slack.md</code>, <code>jira.md</code>, <code>code.md</code>)</p>',
      'notes (slack.md, ji',
    );
    const codes = Array.from(container.querySelectorAll('code')).map((c) => c.textContent);
    expect(codes).toEqual(['slack.md', 'jira.md', 'code.md']);
    const marked = Array.from(container.querySelectorAll('mark.selection-highlight'))
      .map((m) => m.textContent)
      .join('');
    expect(marked).toBe('notes (slack.md, ji');
    expect(container.querySelector('code mark.selection-highlight')?.textContent).toBe('ji');
  });

  it('does not split a code chip the highlight starts inside', () => {
    const container = paint('<p>see <code>jira.md</code> and more</p>', 'ra.md and');
    const codes = Array.from(container.querySelectorAll('code')).map((c) => c.textContent);
    expect(codes).toEqual(['jira.md']);
    expect(container.querySelector('code mark.selection-highlight')?.textContent).toBe('ra.md');
    expect(container.textContent).toBe('see jira.md and more');
  });

  it('keeps a code chip covered from its first character whole inside the mark', () => {
    const container = paint('<p>see <code>jira.md</code> and more</p>', 'jira.md and');
    expect(container.querySelectorAll('code')).toHaveLength(1);
    expect(container.querySelector('mark.selection-highlight > code')?.textContent).toBe('jira.md');
  });

  it('does not split a code chip nested in bold', () => {
    const container = paint('<p>see <strong><code>jira.md</code></strong> end</p>', 'see ji');
    const codes = Array.from(container.querySelectorAll('code')).map((c) => c.textContent);
    expect(codes).toEqual(['jira.md']);
  });
});

describe('MarkdownViewer onHighlightsPainted: unpainted anchors (#99)', () => {
  it('reports the id of an open comment whose anchor is in the file but not the render', async () => {
    // renderMarkdown defaults renderHtmlComments to false, so the HTML
    // comment's body never reaches the DOM: exactly the render gap #99 is
    // about. The anchor is still real text in cleanMarkdown, so
    // detectMissingAnchors would not flag it either; only the paint pass
    // itself knows this one failed to find a home.
    const markdown = '# Notes\n\n<!-- todo: fix this later -->\n\nBody text.\n';
    const html = renderMarkdown(markdown);
    const comment: MdComment = {
      id: 'c-hidden',
      anchor: 'todo: fix this later',
      text: 'flag before merging',
      author: 'Agent',
      timestamp: new Date().toISOString(),
    };
    const onHighlightsPainted = vi.fn();

    render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[comment]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
        onHighlightsPainted={onHighlightsPainted}
      />,
    );

    await waitFor(() => expect(onHighlightsPainted).toHaveBeenCalled());
    const reported = onHighlightsPainted.mock.calls.at(-1)?.[0] as Set<string> | null;
    expect(reported).not.toBeNull();
    expect(reported?.has('c-hidden')).toBe(true);
  });

  it('reports an empty (non-null) set once every anchor paints', async () => {
    const markdown = '# Notes\n\nHello world.\n';
    const html = renderMarkdown(markdown);
    const comment: MdComment = {
      id: 'c-ok',
      anchor: 'Hello world',
      text: 'nice',
      author: 'Agent',
      timestamp: new Date().toISOString(),
    };
    const onHighlightsPainted = vi.fn();

    render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[comment]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
        onHighlightsPainted={onHighlightsPainted}
      />,
    );

    await waitFor(() => expect(onHighlightsPainted).toHaveBeenCalled());
    const reported = onHighlightsPainted.mock.calls.at(-1)?.[0] as Set<string> | null;
    expect(reported).not.toBeNull();
    expect(reported?.size).toBe(0);
  });

  it('keeps a selection on its own copy of the words when a drawn diagram moves its offset', () => {
    const lines = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1} is about the document.`);
    const html = renderMarkdown(lines.join('\n\n'));
    // Taken from paragraph 9, while a diagram's source was still in the text
    // above it: the offset now lands nearer paragraph 10's copy.
    const text = lines.join('\n');
    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={lines.join('\n\n')}
        comments={[]}
        activeCommentId={null}
        selectionText="document"
        selectionOffset={text.lastIndexOf('document', text.indexOf('Paragraph 10')) + 30}
        selectionContextBefore="Paragraph 9 is about the "
        selectionContextAfter="."
        onHighlightClick={vi.fn()}
      />,
    );
    const marks = [...container.querySelectorAll('mark.selection-highlight')];
    expect(marks.map((m) => m.closest('p')?.textContent)).toEqual([
      'Paragraph 9 is about the document.',
    ]);
  });

  it('does not report a resolved-only group, even when its anchor fails to paint', async () => {
    // Only OPEN comments count: a resolved-only group paints no mark and
    // therefore has no margin card to withhold in the first place.
    const markdown = '# Notes\n\n<!-- todo: fix this later -->\n\nBody text.\n';
    const html = renderMarkdown(markdown);
    const comment: MdComment = {
      id: 'c-resolved-hidden',
      anchor: 'todo: fix this later',
      text: 'already handled',
      author: 'Agent',
      timestamp: new Date().toISOString(),
      status: 'resolved',
    };
    const onHighlightsPainted = vi.fn();

    render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[comment]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
        onHighlightsPainted={onHighlightsPainted}
      />,
    );

    await waitFor(() => expect(onHighlightsPainted).toHaveBeenCalled());
    const reported = onHighlightsPainted.mock.calls.at(-1)?.[0] as Set<string> | null;
    expect(reported?.has('c-resolved-hidden')).toBe(false);
  });

  it('reports null (not authoritative) while a Mermaid diagram in the document has not rendered yet', async () => {
    // No SVG for the block yet means no label text to match against, so any
    // report this pass makes would be a guess. mermaidSvgMap is passed as an
    // empty Map so the diagram source has no entry, matching the "still
    // loading" branch in the highlight effect's Mermaid pass.
    const markdown = '# Notes\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\nSome paragraph.\n';
    const html = renderMarkdown(markdown);
    const onHighlightsPainted = vi.fn();

    render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
        onHighlightsPainted={onHighlightsPainted}
        mermaidSvgMap={new Map()}
      />,
    );

    await waitFor(() => expect(onHighlightsPainted).toHaveBeenCalled());
    expect(onHighlightsPainted).toHaveBeenLastCalledWith(null);
  });

  it('still reports authoritatively when a fence useMermaidRenderer will never extract has no SVG (#99 follow-up)', async () => {
    // A ```mermaid fence indented inside a blockquote never matches
    // extractMermaidSources's ^-anchored regex (the fence marker is not at
    // column 0), so mermaidSvgMap will never get an entry for it no matter
    // how long the pass waits. It still becomes a <pre><code
    // class="language-mermaid"> in the DOM, so MarkdownViewer's mermaid loop
    // sees it and must not mistake "no entry" for "still loading" here: that
    // would freeze every report at null forever, hiding an unrelated
    // unpainted anchor (the dropped HTML comment below) permanently.
    const markdown = [
      '# Notes',
      '',
      '> ```mermaid',
      '> flowchart TD',
      '>   A --> B',
      '> ```',
      '',
      '<!-- todo: fix this later -->',
      '',
      'Body text.',
    ].join('\n');
    const html = renderMarkdown(markdown);
    const comment: MdComment = {
      id: 'c-unrelated-hidden',
      anchor: 'todo: fix this later',
      text: 'flag before merging',
      author: 'Agent',
      timestamp: new Date().toISOString(),
    };
    const onHighlightsPainted = vi.fn();

    render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[comment]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
        onHighlightsPainted={onHighlightsPainted}
        mermaidSvgMap={new Map()}
      />,
    );

    await waitFor(() => expect(onHighlightsPainted).toHaveBeenCalled());
    const reported = onHighlightsPainted.mock.calls.at(-1)?.[0] as Set<string> | null;
    expect(reported).not.toBeNull();
    expect(reported?.has('c-unrelated-hidden')).toBe(true);
  });
});

describe('MarkdownViewer comment highlights — markdown-formatted anchor fallback', () => {
  it('highlights a comment anchor that uses markdown bold formatting', async () => {
    // The agent wrote the anchor as "**Hello world**" but the DOM renders it as
    // plain text "Hello world" inside a <strong> element. wrapText must strip
    // the markdown formatting and still find the match.
    const markdown = '# Doc\n\n**Hello world** is the greeting.\n';
    const html = renderMarkdown(markdown);

    const comment = {
      id: 'cmt_bold',
      anchor: '**Hello world**',
      text: 'Nice greeting',
      author: 'Claude',
      timestamp: new Date().toISOString(),
      cleanOffset: 0,
    };

    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[comment]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      const mark = container.querySelector('mark.comment-highlight');
      expect(mark).not.toBeNull();
      expect(mark?.textContent).toBe('Hello world');
    });
  });
});

describe('MarkdownViewer comment highlights: an anchor quoting blocks as source (#471)', () => {
  function painted(markdown: string, anchor: string, cleanOffset = markdown.indexOf(anchor)) {
    const { container } = render(
      <MarkdownViewer
        html={renderMarkdown(markdown)}
        cleanMarkdown={markdown}
        comments={[
          {
            id: 'c1',
            anchor,
            text: 't',
            author: 'A',
            timestamp: '2026-01-01T00:00:00Z',
            cleanOffset,
          },
        ]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );
    return [...container.querySelectorAll('mark.comment-highlight')].map((m) => m.textContent);
  }
  const table = '| Col | Two **b** |\n| :-- | --: |\n| a1 | `x \\| y` |\n| | [li](http://e.x) |';

  it('marks the text around a table and in its cells', () => {
    const doc = `# Top\n\nBefore words.\n\n${table}\n\nAfter words.\n`;
    expect(painted(doc, `Before words.\n\n${table}\n\nAfter words`)).toEqual([
      'Before words.',
      'Col',
      'Two b',
      'a1',
      'x | y',
      'li',
      'After words',
    ]);
  });

  it('marks the copy nearest the comment when the page repeats it', () => {
    const part = `Before words.\n\n${table}\n\nAfter words.`;
    const doc = `${part}\n\nMiddle.\n\n${part}\n\n${part}\n`;
    const { container } = render(
      <MarkdownViewer
        html={renderMarkdown(doc)}
        cleanMarkdown={doc}
        comments={[
          {
            id: 'c1',
            anchor: part,
            text: 't',
            author: 'A',
            timestamp: '2026-01-01T00:00:00Z',
            cleanOffset: doc.indexOf(part, 5),
          },
        ]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );
    const tables = [...container.querySelectorAll('table')];
    expect(tables.map((t) => t.querySelectorAll('mark').length > 0)).toEqual([false, true, false]);
  });

  it('marks the text around a rule and an image', () => {
    const quote = 'Before words.\n\n---\n\n![alt](x.png)\n\nAfter words';
    expect(painted(`${quote}.\n`, quote)).toEqual(['Before words.', 'After words']);
  });

  it('reads a table in a quote, and a link whose definition is elsewhere', () => {
    const quote =
      'Before words.\n\n> | Col | Two |\n> | - | - |\n> | a1 | [spec][1] |\n\nAfter words';
    expect(painted(`${quote}.\n\n[1]: http://e.x\n`, quote)).toEqual([
      'Before words.',
      'Col',
      'Two',
      'a1',
      'spec',
      'After words',
    ]);
  });

  it("reads rows without the table's head, as a selection inside its source has them", () => {
    const doc = '| H1 | H2 |\n| - | - |\n| Alpha | Beta \\| b |\n| Gamma | Delta |\n\nAfter.\n';
    expect(painted(doc, 'Alpha | Beta \\| b |\n| Gamma | Delta')).toEqual([
      'Alpha',
      'Beta | b',
      'Gamma',
      'Delta',
    ]);
    expect(painted(doc, 'lpha | Beta')).toEqual(['lpha', 'Beta']);
    expect(painted(doc, '| - | - |\n| Alpha | Beta \\| b |')).toEqual(['Alpha', 'Beta | b']);
    expect(painted(doc, '| Gamma | Delta |\n\nAfter')).toEqual(['Gamma', 'Delta', 'After']);
    // A piece of the head no longer has as many cells as its divider.
    expect(painted(doc, 'H2 |\n| - | - |\n| Alpha | Beta')).toEqual(['H2', 'Alpha', 'Beta']);
    expect(painted(doc, 'H1 | H2 |\n| - ')).toEqual(['H1', 'H2']);
  });

  it('reads rows out of a table in a quote', () => {
    const doc = '> | H1 | H2 |\n> | - | - |\n> | a1 | b1 |\n> | c1 | d1 |\n>\n> After.\n';
    expect(painted(doc, 'a1 | b1 |\n> | c1 | d1')).toEqual(['a1', 'b1', 'c1', 'd1']);
    expect(painted(doc, 'd1 |\n>\n> After')).toEqual(['d1', 'After']);
  });

  it('marks nothing for a table the page no longer has', () => {
    const doc = 'Before words.\n\n| Col | Two |\n| - | - |\n| new | cell |\n\nAfter words.\n';
    expect(painted(doc, `Before words.\n\n${table}\n\nAfter words`, 0)).toEqual([]);
  });
});

describe('MarkdownViewer comment highlights — frontmatter fields', () => {
  it('paints a highlight on a frontmatter value, from a marker parsed out of the file', async () => {
    // End to end for the frontmatter feature: insertComment relocates the
    // marker past the closing fence, parseComments reads it back, and the
    // highlight has to land on the rendered field rather than nowhere.
    const source =
      '---\nname: mcp2cli\ndescription: Use when a server should be driven from the shell\n---\n\n# Overview\n\nBody text.\n';
    const raw = insertComment(
      source,
      'Use when a server should be driven from the shell',
      'too vague?',
    );
    const { comments, cleanMarkdown } = parseComments(raw);
    expect(comments).toHaveLength(1);
    expect(cleanMarkdown).toBe(source);

    const { container } = render(
      <MarkdownViewer
        html={renderMarkdown(cleanMarkdown)}
        cleanMarkdown={cleanMarkdown}
        comments={comments}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      const mark = container.querySelector('mark.comment-highlight');
      expect(mark).not.toBeNull();
      expect(mark?.textContent).toBe('Use when a server should be driven from the shell');
      expect(mark?.closest('.doc-frontmatter')).not.toBeNull();
    });
  });
});

describe('MarkdownViewer comment highlights — comments that relocate to a shared offset', () => {
  it('keeps two comments on repeated text inside one code fence on separate highlights', async () => {
    // insertComment pushes both markers to the opening fence line, so both
    // comments carry the same cleanOffset. Grouping on offset + anchor alone
    // merged them into one <mark> on the first occurrence.
    const doc = '# Config\n\n```yaml\ndraft: false\narchived: false\n```\n\nBody.\n';
    let raw = insertComment(doc, 'false', 'first', 'User', 'draft: ', '\narchived');
    raw = insertComment(raw, 'false', 'second', 'User', 'archived: ', '\n```');
    const { comments, cleanMarkdown } = parseComments(raw);
    expect(comments).toHaveLength(2);
    expect(comments[0].cleanOffset).toBe(comments[1].cleanOffset);

    const { container } = render(
      <MarkdownViewer
        html={renderMarkdown(cleanMarkdown)}
        cleanMarkdown={cleanMarkdown}
        comments={comments}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      const marks = Array.from(container.querySelectorAll('mark'));
      expect(marks).toHaveLength(2);
      // One id per mark: neither comment rides along on the other's highlight.
      for (const mark of marks) {
        expect((mark as HTMLElement).dataset.commentIds?.split(',')).toHaveLength(1);
      }
    });
  });

  it('still merges two comments that genuinely share one anchor occurrence', async () => {
    // Same offset, same anchor, same context: one highlight carrying both ids.
    const doc = '# Doc\n\nThe quick brown fox.\n';
    let raw = insertComment(doc, 'quick', 'first', 'User');
    raw = insertComment(raw, 'quick', 'second', 'User');
    const { comments, cleanMarkdown } = parseComments(raw);

    const { container } = render(
      <MarkdownViewer
        html={renderMarkdown(cleanMarkdown)}
        cleanMarkdown={cleanMarkdown}
        comments={comments}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      const marks = Array.from(container.querySelectorAll('mark'));
      expect(marks).toHaveLength(1);
      expect((marks[0] as HTMLElement).dataset.commentIds?.split(',')).toHaveLength(2);
    });
  });
});

describe('MarkdownViewer comment highlights — numbered heading anchors', () => {
  it('highlights a multi-block anchor whose heading opens with a list-like number', async () => {
    // stripInlineFormatting reads "1. " at a line start as an ordered-list
    // marker, so the stripped variant of this anchor loses it and matches
    // nothing. findMatchRange must fall through to the flexible search on the
    // original text rather than giving up, or the anchor is reported lost.
    const markdown = '## 1. Current Strategy\n\n### 1.1 The thesis\n\nOwn the lead journey.\n';
    // Block tags butt against each other, as they do once the viewer has
    // re-rendered: the concatenated text nodes carry no separator, so the
    // anchor's newlines cannot match literally and the tiered search runs.
    const html = '<h2>1. Current Strategy</h2><h3>1.1 The thesis</h3><p>Own the lead journey.</p>';

    const comment = {
      id: 'cmt_numbered',
      anchor: '1. Current Strategy\n1.1 The thesis\nOwn the lead journey.',
      text: 'Section note',
      author: 'Dennis',
      timestamp: new Date().toISOString(),
      cleanOffset: 0,
    };

    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[comment]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      const marks = container.querySelectorAll('mark.comment-highlight');
      expect(marks.length).toBeGreaterThan(0);
      expect(marks[0].textContent).toContain('1. Current Strategy');
    });
  });
});

describe('MarkdownViewer comment highlights — mermaid-node anchor fallback', () => {
  it('highlights a Mermaid label even when the anchor includes markdown formatting inside the brackets', async () => {
    // Covers the deepest fallback branch in findMatchRange: Mermaid node
    // syntax where the inner label itself carries markdown markup the SVG
    // strips out (e.g. "E[**Important** Step]" renders as "Important Step").
    const markdown = [
      '# Doc',
      '',
      '```mermaid',
      'flowchart LR',
      '  E[Important Step]',
      '  F[Done]',
      '  E --> F',
      '```',
    ].join('\n');
    const html = renderMarkdown(markdown);

    const comment = {
      id: 'cmt_mermaid_stripped',
      anchor: 'E[**Important** Step]',
      text: 'Drop the emphasis',
      author: 'Claude',
      timestamp: new Date().toISOString(),
      cleanOffset: 0,
    };

    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[comment]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      const htmlMark = container.querySelector(
        'mark.comment-highlight, mark.comment-highlight-sent',
      );
      const svgMark = container.querySelector('.mermaid-comment-highlight');
      expect(htmlMark ?? svgMark).not.toBeNull();
    });
  });

  it('highlights a comment anchor written in Mermaid node syntax by extracting the inner label', async () => {
    // The agent wrote the anchor as "E[Clicks Discover Pages]" (Mermaid source syntax).
    // The rendered SVG only contains the inner label text; wrapText must extract it
    // and still place a highlight.
    const markdown = [
      '# Doc',
      '',
      '```mermaid',
      'flowchart LR',
      '  E[Clicks Discover Pages]',
      '  F[Loads results]',
      '  E --> F',
      '```',
    ].join('\n');
    const html = renderMarkdown(markdown);

    const comment = {
      id: 'cmt_mermaid',
      anchor: 'E[Clicks Discover Pages]',
      text: 'Label is too long',
      author: 'Claude',
      timestamp: new Date().toISOString(),
      cleanOffset: 0,
    };

    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[comment]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      // The mark may land on either an HTML <mark> (foreignObject) or a mermaid SVG
      // text element. Either way, the rendered label text must appear highlighted.
      const htmlMark = container.querySelector(
        'mark.comment-highlight, mark.comment-highlight-sent',
      );
      const svgMark = container.querySelector('.mermaid-comment-highlight');
      // At least one highlight form must be present.
      expect(htmlMark ?? svgMark).not.toBeNull();
      if (htmlMark) {
        expect(htmlMark.textContent).toContain('Clicks Discover Pages');
      }
    });
  });
});

describe('MarkdownViewer selection highlights', () => {
  it('does not leave behind an empty inline code element when selection starts with inline code', async () => {
    const markdown =
      '# PRD: md-redline\n\n## Summary\n\n`md-redline` is a local-first markdown review app built for workflows where humans and AI agents collaborate directly through `.md` files.';

    const html = renderMarkdown(markdown);

    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[]}
        activeCommentId={null}
        selectionText={'md-redline is a local-first markdown review app built'}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('mark.selection-highlight')).not.toBeNull();
    });

    const paragraph = Array.from(container.querySelectorAll('.prose p')).find((el) =>
      el.textContent?.includes('local-first markdown review app'),
    );

    expect(paragraph).not.toBeNull();
    expect(paragraph?.innerHTML).not.toContain('<code></code>');

    const leadingCode = paragraph?.querySelector('mark.selection-highlight > code');
    expect(leadingCode?.textContent).toBe('md-redline');
  });

  it('tags the selection highlight as the composer anchor', async () => {
    const markdown = 'Alpha beta gamma.\n\nDelta epsilon zeta.';
    const html = renderMarkdown(markdown);
    const comment: MdComment = {
      id: 'c1',
      anchor: 'epsilon',
      text: 'note',
      author: 'Test',
      timestamp: '2026-04-11T00:00:00.000Z',
    };
    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[comment]}
        activeCommentId={null}
        selectionText="beta"
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector('mark.selection-highlight')).not.toBeNull();
    });
    const selection = container.querySelectorAll('mark.selection-highlight');
    for (const m of selection) expect((m as HTMLElement).dataset.composerAnchor).toBeDefined();
    for (const m of container.querySelectorAll('[data-comment-ids]')) {
      expect((m as HTMLElement).dataset.composerAnchor).toBeUndefined();
    }
  });

  it('paints the occurrence at the selection offset, not a copy just before it', async () => {
    // Table cells run together in the rendered text, so a row ending in
    // "knowledge source" puts a second "source" a few characters before the
    // bold one that starts the next row.
    const markdown =
      '| Say this | Engineering calls it |\n| --- | --- |\n| **library** | knowledge source |\n| **source** (one connected channel) | connector |\n';
    const props = {
      html: renderMarkdown(markdown),
      cleanMarkdown: markdown,
      comments: [],
      activeCommentId: null,
      onHighlightClick: vi.fn(),
    };

    // jsdom has no ResizeObserver, and the viewer observes every table for
    // its scroll cues.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      const { container, rerender } = render(
        <MarkdownViewer {...props} selectionText={null} selectionOffset={null} />,
      );
      const prose = container.querySelector('.prose') as HTMLElement;
      const target = Array.from(prose.querySelectorAll('td strong')).find(
        (el) => el.textContent === 'source',
      );
      // The offset the selection resolver reports for a double-click on it.
      const offset = getVisibleTextOffset(prose, target!.firstChild!, 0);

      rerender(<MarkdownViewer {...props} selectionText="source" selectionOffset={offset} />);

      await waitFor(() => {
        expect(container.querySelector('mark.selection-highlight')).not.toBeNull();
      });
      const row = container.querySelector('mark.selection-highlight')?.closest('tr');
      expect(row?.querySelector('td')?.textContent).toBe('source (one connected channel)');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('MarkdownViewer comment highlights — resolved anchors', () => {
  const markdown = '# Doc\n\nThe timing question is two questions being conflated here.\n';
  const html = renderMarkdown(markdown);

  const base = {
    anchor: 'two questions',
    text: 'Worth splitting?',
    author: 'Dennis',
    timestamp: new Date().toISOString(),
  };

  function renderWith(comments: Parameters<typeof MarkdownViewer>[0]['comments']) {
    return render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={comments}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );
  }

  it('paints a resolved anchor as a trace rather than dropping it', async () => {
    // Resolved anchors used to be skipped entirely, which left no sign that a
    // passage had ever been discussed.
    const { container } = renderWith([{ ...base, id: 'c1', status: 'resolved' as const }]);

    await waitFor(() => {
      const mark = container.querySelector('mark.comment-highlight-resolved');
      expect(mark).not.toBeNull();
      expect(mark?.textContent).toBe('two questions');
      expect((mark as HTMLElement).dataset.commentIds).toBe('c1');
    });
    expect(container.querySelector('mark.comment-highlight')).toBeNull();
  });

  it('keeps the full highlight when one comment on the anchor is still open', async () => {
    // Same anchor and offset puts both comments in one highlight group, and
    // that group paints one mark. The passage still has something live on it,
    // so the open treatment has to win.
    //
    // The resolved id stays OUT of that mark. Consumers read this list as the
    // comments the mark answers for: the click handler and context menu take
    // the first, drag-resize rewrites the anchor of every one, and the density
    // strip emits a tick per one. A settled id riding along in a mark that
    // paints as live reaches all three, and the drag one writes to the file.
    const { container } = renderWith([
      { ...base, id: 'c1', status: 'resolved' as const },
      { ...base, id: 'c2' },
    ]);

    await waitFor(() => {
      const mark = container.querySelector('mark.comment-highlight');
      expect(mark).not.toBeNull();
      expect((mark as HTMLElement).dataset.commentIds).toBe('c2');
    });
    expect(container.querySelector('mark.comment-highlight-resolved')).toBeNull();
  });

  it('clicking a mixed group activates the open comment, not the resolved one', async () => {
    // The mark paints as open, and the rail is holding the open comment's card.
    // Handing the click to the resolved id would open the settled thread in a
    // popover while the card the user is looking at stays untouched.
    const onHighlightClick = vi.fn();
    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[
          { ...base, id: 'c1', status: 'resolved' as const },
          { ...base, id: 'c2' },
        ]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={onHighlightClick}
      />,
    );

    const mark = await waitFor(() => {
      const el = container.querySelector('mark.comment-highlight');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    fireEvent.click(mark);
    expect(onHighlightClick).toHaveBeenCalledWith('c2');
  });

  it('does not light a mixed group when the resolved member is the active one', async () => {
    // The active styles are the open ones here, and getActiveMarks feeds
    // drag-resize off `.comment-highlight-active`. Letting a settled comment
    // switch them on puts the full fill on the passage and hands out anchor
    // handles for a thread that cannot even be edited.
    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[
          { ...base, id: 'c1', status: 'resolved' as const },
          { ...base, id: 'c2' },
        ]}
        activeCommentId="c1"
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('mark.comment-highlight')).not.toBeNull();
    });
    expect(container.querySelector('mark.comment-highlight-active')).toBeNull();
    expect(container.querySelector('mark.comment-highlight-resolved-active')).toBeNull();
  });

  it('marks the active resolved trace without giving it the open active fill', async () => {
    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[{ ...base, id: 'c1', status: 'resolved' as const }]}
        activeCommentId="c1"
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('mark.comment-highlight-resolved-active')).not.toBeNull();
    });
    expect(container.querySelector('mark.comment-highlight-active')).toBeNull();
  });
});

describe('MarkdownViewer comment highlights — overlapping resolved and open anchors', () => {
  // Anchors that OVERLAP without matching land in different highlight groups,
  // so the mixed-group rules above never see them. wrapText walks into marks
  // that are already painted, so the shorter anchor nests inside the longer
  // one and `closest` hands a click on the shared words to the inner mark.
  const markdown = '# Doc\n\nThe system blocks brute force attacks reliably.\n';
  const html = renderMarkdown(markdown);

  const base = {
    text: 'Worth a look',
    author: 'Dennis',
    timestamp: new Date().toISOString(),
  };

  function renderOverlapping(onHighlightClick: () => void) {
    return render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[
          { ...base, id: 'open-1', anchor: 'brute force attacks' },
          { ...base, id: 'settled-1', anchor: 'brute force', status: 'resolved' as const },
        ]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={onHighlightClick}
      />,
    );
  }

  it('nests the trace inside the live highlight', async () => {
    const { container } = renderOverlapping(vi.fn());

    // Pins the premise the click test below depends on. If painting ever
    // stops nesting these, that test would pass for the wrong reason.
    const trace = await waitFor(() => {
      const el = container.querySelector('mark.comment-highlight-resolved');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(trace.closest('mark.comment-highlight')).not.toBeNull();
  });

  it('gives a click on the overlap to the open comment, not the settled one', async () => {
    const onHighlightClick = vi.fn();
    const { container } = renderOverlapping(onHighlightClick);

    const trace = await waitFor(() => {
      const el = container.querySelector('mark.comment-highlight-resolved');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    // A click that lands squarely on the trace: the innermost mark is the
    // settled thread, and taking it would open a resolved comment while the
    // live one's card sits untouched in the rail.
    fireEvent.click(trace);
    expect(onHighlightClick).toHaveBeenCalledWith('open-1');
  });

  it('still opens a trace that no live highlight encloses', async () => {
    // The preference is for an OPEN ancestor, not against traces: a trace
    // standing on its own is the only thing on that passage and stays
    // clickable.
    const onHighlightClick = vi.fn();
    const { container } = render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[
          { ...base, id: 'open-1', anchor: 'The system blocks' },
          { ...base, id: 'settled-1', anchor: 'reliably', status: 'resolved' as const },
        ]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={onHighlightClick}
      />,
    );

    const trace = await waitFor(() => {
      const el = container.querySelector('mark.comment-highlight-resolved');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    fireEvent.click(trace);
    expect(onHighlightClick).toHaveBeenCalledWith('settled-1');
  });
});

describe('MarkdownViewer viewport scroll anchor', () => {
  // jsdom does no layout — every element's getBoundingClientRect() is a zero
  // rect — so these DOM-level tests fake a simple vertical stack: each direct
  // child of the `.prose` container occupies a fixed-height slot in document
  // order, and its viewport-relative rect is computed from that slot minus
  // the scroller's live scrollTop, exactly as a real browser would report it
  // as scrollTop changes. Installed as an Element.prototype override (rather
  // than patched onto individual nodes) because the rebuild the effect does
  // replaces every node — a per-instance patch on the "before" elements
  // wouldn't reach the "after" ones the restore step measures.
  const ELEMENT_HEIGHT = 50;
  const VIEWPORT_HEIGHT = 500;

  function fakeRect(top: number, bottom: number): DOMRect {
    return {
      top,
      bottom,
      left: 0,
      right: 100,
      width: 100,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON() {
        return this;
      },
    } as DOMRect;
  }

  function installFakeLayout(prose: HTMLElement, scroller: HTMLElement): () => void {
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      if (this === scroller) return fakeRect(0, VIEWPORT_HEIGHT);
      if (this.parentElement === prose) {
        const idx = Array.from(prose.children).indexOf(this);
        const top = idx * ELEMENT_HEIGHT - scroller.scrollTop;
        return fakeRect(top, top + ELEMENT_HEIGHT);
      }
      return original.call(this);
    };
    return () => {
      Element.prototype.getBoundingClientRect = original;
    };
  }

  // Eight top-level blocks: a title, five filler paragraphs, the reader's
  // anchor heading, and one paragraph after it — each with unique text so
  // viewportAnchorKey can't collide two of them by accident.
  const baseMarkdown = [
    '# Doc Title',
    '',
    'Paragraph one with unique text alpha.',
    '',
    'Paragraph two with unique text bravo.',
    '',
    'Paragraph three with unique text charlie.',
    '',
    'Paragraph four with unique text delta.',
    '',
    'Paragraph five with unique text echo.',
    '',
    '## Target Heading',
    '',
    'Paragraph after target with unique text foxtrot.',
  ].join('\n');

  // Three new paragraphs prepended above everything: an edit above the reader.
  const insertedAbove = [
    'Inserted paragraph one unique text zulu.',
    '',
    'Inserted paragraph two unique text yankee.',
    '',
    'Inserted paragraph three unique text xray.',
  ].join('\n');

  function renderViewer(markdown: string) {
    const html = renderMarkdown(markdown);
    return render(
      <div className="overflow-y-auto" style={{ height: `${VIEWPORT_HEIGHT}px` }}>
        <MarkdownViewer
          html={html}
          cleanMarkdown={markdown}
          comments={[]}
          activeCommentId={null}
          selectionText={null}
          selectionOffset={null}
          onHighlightClick={vi.fn()}
        />
      </div>,
    );
  }

  function findByText(root: HTMLElement, text: string): HTMLElement {
    const el = Array.from(root.children).find((c) => c.textContent?.includes(text));
    expect(el).toBeDefined();
    return el as HTMLElement;
  }

  it('preserves the reader viewport position when content is inserted above it', () => {
    const { container, rerender } = renderViewer(baseMarkdown);
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const prose = container.querySelector('.prose') as HTMLElement;
    expect(scroller).not.toBeNull();
    expect(prose).not.toBeNull();
    // jsdom implements no Element.scrollTo.
    scroller.scrollTo = ((options: ScrollToOptions) => {
      scroller.scrollTop = options.top ?? scroller.scrollTop;
    }) as typeof scroller.scrollTo;

    const restoreLayout = installFakeLayout(prose, scroller);
    try {
      scroller.scrollTop = 300;

      const targetBefore = findByText(prose, 'Target Heading');
      const scrollerRect = scroller.getBoundingClientRect();
      const offsetBefore = targetBefore.getBoundingClientRect().top - scrollerRect.top;

      const updatedMarkdown = `${insertedAbove}\n\n${baseMarkdown}`;
      const updatedHtml = renderMarkdown(updatedMarkdown);

      rerender(
        <div className="overflow-y-auto" style={{ height: `${VIEWPORT_HEIGHT}px` }}>
          <MarkdownViewer
            html={updatedHtml}
            cleanMarkdown={updatedMarkdown}
            comments={[]}
            activeCommentId={null}
            selectionText={null}
            selectionOffset={null}
            onHighlightClick={vi.fn()}
          />
        </div>,
      );

      const targetAfter = findByText(prose, 'Target Heading');
      // The innerHTML rebuild replaces every node, so native scroll anchoring
      // has no node to hold the reader's place with.
      expect(targetAfter).not.toBe(targetBefore);

      const offsetAfter =
        targetAfter.getBoundingClientRect().top - scroller.getBoundingClientRect().top;

      // Without the fix, offsetAfter would be ~150px lower (3 inserted
      // paragraphs x 50px) because scrollTop never moved to compensate.
      expect(Math.abs(offsetAfter - offsetBefore)).toBeLessThanOrEqual(2);
    } finally {
      restoreLayout();
    }
  });

  it('leaves scroll position untouched when a re-render changes nothing', () => {
    const { container, rerender } = renderViewer(baseMarkdown);
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const prose = container.querySelector('.prose') as HTMLElement;

    const restoreLayout = installFakeLayout(prose, scroller);
    try {
      scroller.scrollTop = 300;

      // Force the highlight effect to re-run (a fresh `comments` array is a
      // dep) without changing the rendered markdown at all.
      rerender(
        <div className="overflow-y-auto" style={{ height: `${VIEWPORT_HEIGHT}px` }}>
          <MarkdownViewer
            html={renderMarkdown(baseMarkdown)}
            cleanMarkdown={baseMarkdown}
            comments={[]}
            activeCommentId={null}
            selectionText={null}
            selectionOffset={null}
            onHighlightClick={vi.fn()}
          />
        </div>,
      );

      expect(scroller.scrollTop).toBeCloseTo(300, 0);
    } finally {
      restoreLayout();
    }
  });

  it('corrects the position without animating', () => {
    const { container, rerender } = renderViewer(baseMarkdown);
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const prose = container.querySelector('.prose') as HTMLElement;

    // Held to more than the page needs: a scroll that does not ask to be instant
    // counts as starting an animation, so nothing has moved on the tick that
    // asked for it. A correction by
    // plain scrollTop assignment or a smooth scrollTo fails here the way it
    // animates in the browser.
    let top = 0;
    const behaviors: (ScrollBehavior | undefined)[] = [];
    const readerScrollsTo = (v: number) => {
      top = v;
    };
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: () => {},
    });
    scroller.scrollTo = ((options: ScrollToOptions) => {
      behaviors.push(options.behavior);
      if (options.behavior === 'instant') top = options.top ?? top;
    }) as typeof scroller.scrollTo;

    const restoreLayout = installFakeLayout(prose, scroller);
    try {
      readerScrollsTo(300);
      const offsetBefore =
        findByText(prose, 'Target Heading').getBoundingClientRect().top -
        scroller.getBoundingClientRect().top;

      const updatedMarkdown = `${insertedAbove}\n\n${baseMarkdown}`;
      rerender(
        <div className="overflow-y-auto" style={{ height: `${VIEWPORT_HEIGHT}px` }}>
          <MarkdownViewer
            html={renderMarkdown(updatedMarkdown)}
            cleanMarkdown={updatedMarkdown}
            comments={[]}
            activeCommentId={null}
            selectionText={null}
            selectionOffset={null}
            onHighlightClick={vi.fn()}
          />
        </div>,
      );

      const offsetAfter =
        findByText(prose, 'Target Heading').getBoundingClientRect().top -
        scroller.getBoundingClientRect().top;
      expect(Math.abs(offsetAfter - offsetBefore)).toBeLessThanOrEqual(2);
      expect(behaviors).toEqual(['instant']);
    } finally {
      restoreLayout();
    }
  });

  // Stands in for Element.scrollTo, which jsdom does not implement.
  function stubScrollTo(scroller: HTMLElement) {
    scroller.scrollTo = ((options: ScrollToOptions) => {
      scroller.scrollTop = options.top ?? scroller.scrollTop;
    }) as typeof scroller.scrollTo;
  }

  it('keeps the reader on the same copy of a repeated block', () => {
    // Nine blocks; the two horizontal rules share a key. With 50px blocks and
    // scrollTop 300 the second rule (index 6) is at the top of the viewport.
    const markdown = [
      '# Doc Title',
      '',
      'Paragraph one unique alpha.',
      '',
      '---',
      '',
      'Paragraph two unique bravo.',
      '',
      'Paragraph three unique charlie.',
      '',
      'Paragraph four unique delta.',
      '',
      '---',
      '',
      'Paragraph five unique echo.',
      '',
      'Paragraph six unique foxtrot.',
    ].join('\n');
    const { container, rerender } = renderViewer(markdown);
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const prose = container.querySelector('.prose') as HTMLElement;
    stubScrollTo(scroller);

    const restoreLayout = installFakeLayout(prose, scroller);
    try {
      scroller.scrollTop = 300;
      expect(prose.children[6].tagName).toBe('HR');

      // Three paragraphs inserted above both rules: the second rule moves to
      // index 9, and the first one (now at 5) is the wrong copy to land on.
      const updatedMarkdown = `${insertedAbove}\n\n${markdown}`;
      rerender(
        <div className="overflow-y-auto" style={{ height: `${VIEWPORT_HEIGHT}px` }}>
          <MarkdownViewer
            html={renderMarkdown(updatedMarkdown)}
            cleanMarkdown={updatedMarkdown}
            comments={[]}
            activeCommentId={null}
            selectionText={null}
            selectionOffset={null}
            onHighlightClick={vi.fn()}
          />
        </div>,
      );

      expect(prose.children[9].tagName).toBe('HR');
      expect(scroller.scrollTop).toBe(450);
    } finally {
      restoreLayout();
    }
  });

  it('leaves a reader at the very top there when content is inserted above', () => {
    const { container, rerender } = renderViewer(baseMarkdown);
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const prose = container.querySelector('.prose') as HTMLElement;
    stubScrollTo(scroller);

    const restoreLayout = installFakeLayout(prose, scroller);
    try {
      expect(scroller.scrollTop).toBe(0);

      const updatedMarkdown = `${insertedAbove}\n\n${baseMarkdown}`;
      rerender(
        <div className="overflow-y-auto" style={{ height: `${VIEWPORT_HEIGHT}px` }}>
          <MarkdownViewer
            html={renderMarkdown(updatedMarkdown)}
            cleanMarkdown={updatedMarkdown}
            comments={[]}
            activeCommentId={null}
            selectionText={null}
            selectionOffset={null}
            onHighlightClick={vi.fn()}
          />
        </div>,
      );

      expect(scroller.scrollTop).toBe(0);
      expect(findByText(prose, 'Inserted paragraph one').getBoundingClientRect().top).toBe(0);
    } finally {
      restoreLayout();
    }
  });

  // --- A scroller laid out like a browser's, for what the fake layout above
  // cannot show: what reading layout at the wrong moment costs, and which
  // passes issue a correction at all.

  /** `count` unique paragraphs: tall enough (50px each) to scroll. */
  function paragraphs(count: number, from = 0): string {
    return Array.from({ length: count }, (_, i) => `Paragraph ${from + i} unique text.`).join(
      '\n\n',
    );
  }

  /**
   * The scroller as a browser lays it out: reading scrollTop clamps it to what
   * the viewer's blocks allow, and the clamp sticks. Records every scrollTo's
   * behavior; only one that asks to be instant moves it this tick.
   */
  function modelScroller(scroller: HTMLElement) {
    let top = 0;
    const behaviors: (ScrollBehavior | undefined)[] = [];
    const max = () =>
      Math.max(
        0,
        (scroller.querySelector('.prose')?.children.length ?? 0) * ELEMENT_HEIGHT - VIEWPORT_HEIGHT,
      );
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => (top = Math.min(top, max())),
      set: (v: number) => {
        top = Math.max(0, Math.min(v, max()));
      },
    });
    scroller.scrollTo = ((options: ScrollToOptions) => {
      behaviors.push(options.behavior);
      if (options.behavior === 'instant') scroller.scrollTop = options.top ?? 0;
    }) as typeof scroller.scrollTo;
    return behaviors;
  }

  /**
   * installFakeLayout for a viewer that may be remounted (its container is
   * looked up on every call), with `shift.px` added below the first block:
   * content above the reader changing height partway through a pass, as an
   * image above them collapsing while it refetches, or a diagram landing.
   */
  function installLiveLayout(scroller: HTMLElement, shift = { px: 0 }): () => void {
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      if (this === scroller) return fakeRect(0, VIEWPORT_HEIGHT);
      const prose = scroller.querySelector('.prose');
      if (prose && this.parentElement === prose) {
        const idx = Array.from(prose.children).indexOf(this);
        const top = idx * ELEMENT_HEIGHT + (idx > 0 ? shift.px : 0) - scroller.scrollTop;
        return fakeRect(top, top + ELEMENT_HEIGHT);
      }
      return original.call(this);
    };
    return () => {
      Element.prototype.getBoundingClientRect = original;
    };
  }

  type ViewerProps = Parameters<typeof MarkdownViewer>[0];

  function viewerFor(markdown: string, props: Partial<ViewerProps> = {}) {
    return (
      <MarkdownViewer
        html={renderMarkdown(markdown)}
        cleanMarkdown={markdown}
        comments={[]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
        {...props}
      />
    );
  }

  it('keeps the offset through a remount instead of measuring the empty viewer', () => {
    // App mounts a new viewer when the diff overlay closes. It starts empty,
    // and a layout read before it is filled clamps the scroller to that empty
    // height: the reader dropped to the top.
    const markdown = paragraphs(30);
    const { container, rerender } = render(
      <div className="overflow-y-auto">{viewerFor(markdown)}</div>,
    );
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    modelScroller(scroller);
    const restoreLayout = installLiveLayout(scroller);
    try {
      scroller.scrollTop = 600;

      rerender(
        <div className="overflow-y-auto">
          <section>{viewerFor(markdown)}</section>
        </div>,
      );

      expect(scroller.scrollTop).toBe(600);
    } finally {
      restoreLayout();
    }
  });

  /** jsdom implements no scrollIntoView; the search pass calls it. */
  function stubIntoView() {
    const original = Element.prototype.scrollIntoView;
    const intoView = vi.fn();
    Element.prototype.scrollIntoView = intoView;
    return { intoView, restore: () => (Element.prototype.scrollIntoView = original) };
  }

  it('does not correct the position on a pass that moves the active comment or the search', () => {
    // A jump to a comment starts its smooth scroll before the commit that
    // marks it active, and a find-bar step starts one in the search pass. If
    // anything above the reader changes height meanwhile, a correction would
    // be an instant scrollTo, which aborts the jump.
    const markdown = paragraphs(30);
    const shift = { px: 0 };
    const { intoView, restore } = stubIntoView();
    const search = { searchQuery: 'unique text', searchActiveIndex: 0 };
    const { container, rerender } = render(
      <div className="overflow-y-auto">{viewerFor(markdown, search)}</div>,
    );
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const behaviors = modelScroller(scroller);
    const restoreLayout = installLiveLayout(scroller, shift);
    try {
      scroller.scrollTop = 600;
      intoView.mockClear();

      rerender(
        <div className="overflow-y-auto">
          {viewerFor(markdown, {
            ...search,
            activeCommentId: 'c1',
            // Runs partway through the pass, after the rebuild.
            onSearchCount: () => {
              shift.px = 40;
            },
          })}
        </div>,
      );
      expect(intoView).not.toHaveBeenCalled();

      rerender(
        <div className="overflow-y-auto">
          {viewerFor(markdown, {
            ...search,
            searchActiveIndex: 1,
            activeCommentId: 'c1',
            onSearchCount: () => {
              shift.px = 80;
            },
          })}
        </div>,
      );
      expect(intoView).toHaveBeenCalledTimes(1);

      expect(behaviors).toEqual([]);
    } finally {
      restoreLayout();
      restore();
    }
  });

  it('corrects the position on a pass that only repaints the selection', () => {
    // Highlights do not move text, but the rebuild re-inserts every image and
    // diagram, and one that refetches or collapses still shifts what is below.
    const markdown = paragraphs(30);
    const shift = { px: 0 };
    const { container, rerender } = render(
      <div className="overflow-y-auto">{viewerFor(markdown)}</div>,
    );
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const behaviors = modelScroller(scroller);
    const restoreLayout = installLiveLayout(scroller, shift);
    try {
      scroller.scrollTop = 600;

      rerender(
        <div className="overflow-y-auto">
          {viewerFor(markdown, {
            selectionText: 'Paragraph 3 unique text.',
            onSearchCount: () => {
              shift.px = 40;
            },
          })}
        </div>,
      );

      expect(behaviors).toEqual(['instant']);
      expect(scroller.scrollTop).toBe(640);
    } finally {
      restoreLayout();
    }
  });

  it('corrects an edit that also clears the active comment', () => {
    // Deleting a comment rewrites the file and clears the active comment in
    // one commit. The deletion started no jump, so the edit is corrected.
    const markdown = paragraphs(30);
    const { container, rerender } = render(
      <div className="overflow-y-auto">{viewerFor(markdown, { activeCommentId: 'c1' })}</div>,
    );
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const behaviors = modelScroller(scroller);
    const restoreLayout = installLiveLayout(scroller);
    try {
      scroller.scrollTop = 600;

      const edited = `${insertedAbove}\n\n${markdown}`;
      rerender(
        <div className="overflow-y-auto">{viewerFor(edited, { activeCommentId: null })}</div>,
      );

      expect(behaviors).toEqual(['instant']);
      expect(scroller.scrollTop).toBe(750);
    } finally {
      restoreLayout();
    }
  });

  it('corrects a pass that opens or closes the find bar with no query', () => {
    // App passes the query only while the bar is open: closing it turns
    // 'Paragraph' into undefined, opening it turns undefined into ''. Neither
    // scrolls anywhere, so neither is a jump to protect.
    const markdown = paragraphs(30);
    const shift = { px: 0 };
    const { intoView, restore } = stubIntoView();
    const { container, rerender } = render(
      <div className="overflow-y-auto">
        {viewerFor(markdown, { searchQuery: 'Paragraph 2 unique', searchActiveIndex: 0 })}
      </div>,
    );
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const behaviors = modelScroller(scroller);
    const restoreLayout = installLiveLayout(scroller, shift);
    try {
      scroller.scrollTop = 600;
      intoView.mockClear();

      rerender(
        <div className="overflow-y-auto">
          {viewerFor(markdown, {
            searchQuery: undefined,
            searchActiveIndex: 0,
            onSearchCount: () => {
              shift.px = 40;
            },
          })}
        </div>,
      );
      expect(behaviors).toEqual(['instant']);
      expect(scroller.scrollTop).toBe(640);

      rerender(
        <div className="overflow-y-auto">
          {viewerFor(markdown, {
            searchQuery: '',
            searchActiveIndex: 0,
            onSearchCount: () => {
              shift.px = 80;
            },
          })}
        </div>,
      );
      expect(behaviors).toEqual(['instant', 'instant']);
      expect(scroller.scrollTop).toBe(680);
      expect(intoView).not.toHaveBeenCalled();
    } finally {
      restoreLayout();
      restore();
    }
  });

  it('keeps the reader in place through an edit with the find bar open, without jumping to the match', () => {
    // The reader moved on from the match they found. An agent edit above them
    // must neither send them back to it nor leave them displaced by the edit.
    const markdown = paragraphs(30);
    const { intoView, restore } = stubIntoView();
    const search = { searchQuery: 'Paragraph 2 unique', searchActiveIndex: 0 };
    const { container, rerender } = render(
      <div className="overflow-y-auto">{viewerFor(markdown, search)}</div>,
    );
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const behaviors = modelScroller(scroller);
    const restoreLayout = installLiveLayout(scroller);
    try {
      scroller.scrollTop = 600;
      intoView.mockClear();

      const edited = `${insertedAbove}\n\n${markdown}`;
      rerender(<div className="overflow-y-auto">{viewerFor(edited, search)}</div>);

      expect(intoView).not.toHaveBeenCalled();
      // Paragraph 12 was at the top; three paragraphs landed above it.
      expect(behaviors).toEqual(['instant']);
      expect(scroller.scrollTop).toBe(750);
    } finally {
      restoreLayout();
      restore();
    }
  });

  it('leaves an arriving document to App, carrying no place over from the one before', () => {
    // The reader is on Paragraph 12 of one file. The next file has a block
    // with the same text further down; correcting toward it would scroll the
    // arriving document to a place that belongs to the other one.
    const { container, rerender } = render(
      <div className="overflow-y-auto">{viewerFor(paragraphs(30), { documentKey: '/a.md' })}</div>,
    );
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const behaviors = modelScroller(scroller);
    const restoreLayout = installLiveLayout(scroller);
    try {
      scroller.scrollTop = 600;

      const other = `${paragraphs(5, 100)}\n\n${paragraphs(30)}`;
      rerender(<div className="overflow-y-auto">{viewerFor(other, { documentKey: '/b.md' })}</div>);

      expect(behaviors).toEqual([]);
      expect(scroller.scrollTop).toBe(600);
    } finally {
      restoreLayout();
    }
  });

  it('scrolls to the active match when a document arrives, once its content is in', () => {
    const { intoView, restore } = stubIntoView();
    const search = { searchQuery: 'Paragraph 20 unique', searchActiveIndex: 0 };
    try {
      // A tab on its first load: nothing to show, nothing to scroll to.
      const { rerender } = render(
        <div className="overflow-y-auto">{viewerFor('', { ...search, documentKey: '/a.md' })}</div>,
      );
      expect(intoView).not.toHaveBeenCalled();

      // Its content lands: still the arrival.
      rerender(
        <div className="overflow-y-auto">
          {viewerFor(paragraphs(30), { ...search, documentKey: '/a.md' })}
        </div>,
      );
      expect(intoView).toHaveBeenCalledTimes(1);

      // A switch to another file.
      rerender(
        <div className="overflow-y-auto">
          {viewerFor(paragraphs(30), { ...search, documentKey: '/b.md' })}
        </div>,
      );
      expect(intoView).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  it('finds a reader anchored on a Mermaid diagram again once its SVG lands', () => {
    // The diagram is a <pre> of source until its SVG renders, then a
    // .mermaid-block of SVG text with a per-render id: keyed by tag and text,
    // the anchor captured on the first never matches the second.
    const source = 'graph TD\n  A --> B';
    const markdown = `${paragraphs(10)}\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\n${paragraphs(19, 11)}`;
    const shift = { px: 0 };
    const { container, rerender } = render(
      <div className="overflow-y-auto">{viewerFor(markdown, { mermaidSvgMap: new Map() })}</div>,
    );
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const prose = container.querySelector('.prose') as HTMLElement;
    modelScroller(scroller);
    const restoreLayout = installLiveLayout(scroller, shift);
    try {
      expect(prose.children[10].tagName).toBe('PRE');
      // The diagram's top is 20px above the viewport.
      scroller.scrollTop = 520;

      rerender(
        <div className="overflow-y-auto">
          {viewerFor(markdown, {
            mermaidSvgMap: new Map([
              [
                source,
                {
                  svg: '<svg id="mermaid-svg-3"><style>#mermaid-svg-3 .node{fill:red}</style><text>A</text><text>B</text></svg>',
                },
              ],
            ]),
            onSearchCount: () => {
              shift.px = 40;
            },
          })}
        </div>,
      );

      expect(prose.children[10].classList.contains('mermaid-block')).toBe(true);
      // Still 20px above the viewport, 40px further down the document.
      expect(scroller.scrollTop).toBe(560);
    } finally {
      restoreLayout();
    }
  });
});

describe('MarkdownViewer: native selection across a rebuild', () => {
  // WebKit (Safari) does not collapse a selection whose text
  // nodes the rebuild destroys. It keeps a corrupt range that still paints,
  // and copies, whole blocks around the painted selection mark. jsdom, like
  // Chromium, collapses it on its own, so these tests pin the explicit
  // collapse the viewer does for WebKit's sake.
  const markdown = '# Notes\n\nFirst paragraph with some source text.\n\nSecond paragraph.\n';

  it('collapses a selection inside the viewer to its start before rebuilding', async () => {
    const html = renderMarkdown(markdown);
    const props = {
      html,
      cleanMarkdown: markdown,
      comments: [],
      activeCommentId: null,
      selectionOffset: null,
      onHighlightClick: vi.fn(),
    };
    const { container, rerender } = render(<MarkdownViewer {...props} selectionText={null} />);
    const paragraph = await waitFor(() => {
      const p = container.querySelector('.prose p');
      expect(p).not.toBeNull();
      return p!;
    });
    const prose = paragraph.closest('.prose')!;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    selection.removeAllRanges();
    selection.addRange(range);

    const collapse = vi.spyOn(selection, 'collapse');
    try {
      rerender(<MarkdownViewer {...props} selectionText="source" />);
      await waitFor(() =>
        expect(container.querySelector('mark.selection-highlight')).not.toBeNull(),
      );
      expect(collapse).toHaveBeenCalledWith(prose, 0);
      expect(selection.isCollapsed).toBe(true);
    } finally {
      collapse.mockRestore();
      selection.removeAllRanges();
    }
  });

  it('leaves a selection outside the viewer alone', async () => {
    const html = renderMarkdown(markdown);
    const props = {
      html,
      cleanMarkdown: markdown,
      comments: [],
      activeCommentId: null,
      selectionOffset: null,
      onHighlightClick: vi.fn(),
    };
    const outside = document.createElement('p');
    outside.textContent = 'Text in another panel';
    document.body.appendChild(outside);
    const { container, rerender } = render(<MarkdownViewer {...props} selectionText={null} />);
    await waitFor(() => expect(container.querySelector('.prose p')).not.toBeNull());
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(outside);
    selection.removeAllRanges();
    selection.addRange(range);

    const collapse = vi.spyOn(selection, 'collapse');
    try {
      rerender(<MarkdownViewer {...props} selectionText="source" />);
      await waitFor(() =>
        expect(container.querySelector('mark.selection-highlight')).not.toBeNull(),
      );
      expect(collapse).not.toHaveBeenCalled();
      expect(selection.toString()).toBe('Text in another panel');
    } finally {
      collapse.mockRestore();
      selection.removeAllRanges();
      outside.remove();
    }
  });
});

describe('a comment on words that are there more than once', () => {
  const around = {
    contextBefore: 'fault timeout for interactive sessions is ',
    contextAfter: ' in production and staging.',
  };
  const mark = (extra = {}) =>
    `<!-- @comment${JSON.stringify({ id: 'c1', anchor: '15 minutes', text: 'x', author: 'A', timestamp: '2026-12-29T00:00:00.000Z', ...around, ...extra })} -->`;
  const view = (raw: string, props: Partial<ComponentProps<typeof MarkdownViewer>> = {}) => {
    const { comments, cleanMarkdown } = parseComments(raw);
    return render(
      <MarkdownViewer
        html={renderMarkdown(cleanMarkdown)}
        cleanMarkdown={cleanMarkdown}
        comments={comments}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
        {...props}
      />,
    );
  };
  /** The block (or table cell) each view shows the comment in. */
  const shownIn = (raw: string) => {
    const { container } = view(raw);
    const read = [...container.querySelectorAll('mark[data-comment-ids]')].map(
      (el) => el.closest('tr, p, li')?.textContent,
    );
    const span = anchorRange(raw, 'c1');
    const lineAt = (i: number) => raw.slice(raw.lastIndexOf('\n', i) + 1).split('\n')[0];
    return { read, edit: span && lineAt(span.from).replace(/<!--.*?-->/g, '') };
  };

  it('is on the ones that moved away from its marker, in both views (#543)', () => {
    const moved =
      'Default timeout for interactive sessions is 15 minutes in production and staging.';
    const near = 'A break lasts 15 minutes at most.';
    const { read, edit } = shownIn(`${mark()}See the handbook.\n\n${near}\n\nMore.\n\n${moved}\n`);
    expect(read).toEqual([moved]);
    expect(edit).toBe(moved);
  });

  it('is on the ones at its marker, though others have what was around it', () => {
    const now = 'Sessions now end after 15 minutes, no matter what.';
    const other = 'The break for all sessions is 15 minutes in production and staging.';
    const { read, edit } = shownIn(`${now.replace('15', `${mark()}15`)}\n\n${other}\n`);
    expect(read).toEqual([now]);
    expect(edit).toBe(now);
  });

  it('is on the one at its marker in a table, whose cells run together on the page', () => {
    const rows = [
      '| 15 minutes | x |',
      `| ${mark()}15 minutes | gone |`,
      '| sessions is 15 minutes | in |',
    ];
    const { read, edit } = shownIn(`| A | B |\n| --- | --- |\n${rows.join('\n')}\n`);
    expect(read).toHaveLength(1);
    expect(read[0]).toContain('gone');
    expect(edit).toBe('| 15 minutes | gone |');
  });

  it('is on its own paragraph past a footnote, which the page puts last', () => {
    const now = 'Sessions end after 15 minutes in production.';
    const { read, edit } = shownIn(
      `Breaks last 15 minutes.[^1]\n\n[^1]: Audits take 15 minutes.\n\n${now.replace('15', `${mark()}15`)}\n`,
    );
    expect(read).toEqual([now]);
    expect(edit).toBe(now);
  });

  it('is on words written in bold or over two lines, not on another copy that reads alike', () => {
    const other = 'A break always lasts 15 minutes at most.';
    for (const words of ['**15** minutes', '15\nminutes', '15&#32;minutes']) {
      const moved = `The timeout for interactive sessions is ${words} in production and staging.`;
      const { read, edit } = shownIn(`${mark()}See the handbook.\n\n${other}\n\n${moved}\n`);
      expect(read.length, words).toBeGreaterThan(0);
      for (const block of read) expect(block, words).toContain('interactive sessions');
      expect(edit, words).toContain('interactive sessions');
    }
  });

  it('is on the ones further on in the lines at its marker', () => {
    const now = 'Sessions now end after 15 minutes, no matter what.';
    const other =
      'Default timeout for interactive sessions is 15 minutes in production and staging.';
    const { read, edit } = shownIn(`${mark()}${now}\n\n${other}\n`);
    expect(read).toEqual([now]);
    expect(edit).toBe(now);
  });

  it('is on code in a list, not on the same words of the item it is in', () => {
    for (const item of ['Run npm install:', 'npm install']) {
      const doc = `1. ${item}\n   \`\`\`\n   npm install\n   \`\`\`\n`;
      const at = doc.lastIndexOf('npm install');
      const raw = insertComment(doc, 'npm install', 'x', 'A', `${item}\n`, '\n', at, 'c1');
      const span = anchorRange(raw, 'c1')!;
      expect(span.from, item).toBe(raw.lastIndexOf('npm install'));
      const { container, unmount } = view(raw);
      const marks = [...container.querySelectorAll('mark[data-comment-ids]')];
      expect(marks.map((m) => m.closest('pre')?.textContent?.trim())).toEqual(['npm install']);
      unmount();
    }
  });

  it('is on the label it was put on in a diagram, which draws them in its own order', () => {
    const doc = '```mermaid\nflowchart LR\n  A[Start] -->|Retry| B[Retry]\n```\n';
    const raw = insertComment(doc, 'Retry', 'x', 'A', 'Start', 'End', doc.indexOf('Retry'), 'c1');
    const { container } = view(raw, {
      mermaidSvgMap: new Map([
        [
          'flowchart LR\n  A[Start] -->|Retry| B[Retry]',
          {
            svg: '<svg><text>Retry</text><text>Start</text><text>Retry</text><text>End</text></svg>',
          },
        ],
      ]),
    });
    const labels = [...container.querySelectorAll('.mermaid-block text')];
    expect(labels).toHaveLength(4);
    const lit = labels.map((l) => l.classList.contains('mermaid-comment-highlight'));
    expect(lit).toEqual([false, false, true, false]);
  });

  it('is on a numbered heading with its number', () => {
    const raw = `## 1. Current Strategy\n${mark({ anchor: '1. Current Strategy', contextBefore: undefined, contextAfter: undefined })}\nText.\n`;
    const marks = [...view(raw).container.querySelectorAll('mark[data-comment-ids]')];
    expect(marks.map((m) => m.textContent)).toEqual(['1. Current Strategy']);
  });

  const markedIn = (raw: string) =>
    [...view(raw).container.querySelectorAll('mark[data-comment-ids]')].map((m) => [
      m.closest('pre') ? 'code' : 'text',
      m.textContent,
    ]);

  it('is on a line of code in a list, not on the item that opens the same way', () => {
    const doc = '10. retry\n\n    ```\n    10. retry\n    ```\n';
    const raw = insertComment(doc, '10. retry', 'x', 'A', 'retry\n', '\n', 6, 'c1');
    expect(raw).toMatch(/^<!--.*-->\n/);
    expect(anchorRange(raw, 'c1')!.from).toBe(raw.lastIndexOf('10. retry'));
    expect(markedIn(raw)).toEqual([['code', '10. retry']]);
  });

  it('is on the list item an agent quotes with its bullet, not on code that says as much', () => {
    const at = { anchor: '- retry', contextBefore: undefined, contextAfter: undefined };
    const raw = `${mark(at)}\n- retry\n\n  \`\`\`\n  retry()\n  \`\`\`\n`;
    expect(anchorRange(raw, 'c1')!.from).toBe(raw.indexOf('\n- retry') + 1);
    expect(markedIn(raw)).toEqual([['text', 'retry']]);
  });

  it('is on its own word beside a footnote number or a rare character', () => {
    for (const [doc, before] of [
      ['The Mlimit[^1] applies. Later the limit applies.\n\n[^1]: Note.', 'The '],
      [
        'The limit[^1] applies. Later the Mlimit applies.\n\n[^1]: Note.',
        'The limit1 applies. Later the ',
      ],
      ['The limit here. \u{20BB7} says the Mlimit there.', 'The limit here. \u{20BB7} says the '],
      ['A limit[^1], a Mlimit[^1], a limit[^1].\n\n[^1]: Note.', 'A limit1, a '],
    ]) {
      const { container } = view(doc.replace('M', mark({ anchor: 'limit' })));
      const marks = [...container.querySelectorAll('mark[data-comment-ids]')];
      const ahead = marks.map((m) => {
        const range = document.createRange();
        range.setStart(m.closest('p')!, 0);
        range.setEndBefore(m);
        return range.toString();
      });
      expect(ahead, doc).toEqual([before]);
      cleanup();
    }
  });

  it('is on its own words beside others that only the page or only the file has', () => {
    const doc = (m: string) =>
      `tar<!-- gap -->get decoy. Real ${m}target is correct. <!-- target --> end.`;
    const raw = doc(
      mark({ anchor: 'target', contextBefore: 'decoy. Real ', contextAfter: ' is correct. ' }),
    );
    const { cleanMarkdown } = parseComments(raw);
    const html = renderMarkdown(cleanMarkdown, undefined, { renderHtmlComments: false });
    const marks = [...view(raw, { html }).container.querySelectorAll('mark[data-comment-ids]')];
    expect(marks.map((m) => m.previousSibling?.textContent?.slice(-5))).toEqual(['Real ']);
    expect(anchorRange(raw, 'c1')!.from).toBe(raw.lastIndexOf('target is'));
  });

  it('is found in a paragraph that says one word ten thousand times', () => {
    const raw = `${mark({ anchor: '**x**', contextBefore: undefined, contextAfter: undefined })}\n${'x '.repeat(10_000)}\n`;
    const start = performance.now();
    const marks = [...view(raw).container.querySelectorAll('mark[data-comment-ids]')];
    expect(marks.map((m) => m.previousSibling?.textContent ?? '')).toEqual(['']);
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it('is on the frontmatter it was put on, not on the text that opens with the same words', () => {
    const doc = '---\nlimit: 15 minutes\n---\n15 minutes is the limit.\n';
    for (const [hint, text, line] of [
      [doc.indexOf('15'), 'limit: ', 'limit: 15 minutes'],
      [doc.lastIndexOf('15'), '', '15 minutes is the limit.'],
    ] as const) {
      const after = text ? '\n' : ' is the limit.';
      const raw = insertComment(doc, '15 minutes', 'x', 'A', text, after, hint, 'c1');
      expect(raw).not.toBe(doc);
      expect(shownIn(raw).edit).toBe(line);
      expect(shownIn(raw).read).toEqual([text ? undefined : line]);
    }
  });
});

describe('MarkdownViewer draft highlights', () => {
  const baseProps = {
    comments: [] as MdComment[],
    activeCommentId: null,
    selectionText: null,
    selectionOffset: null,
  };

  /** Renders with no drafts, then reads where `text` sits in the visible text
   *  (the space a recorded selection offset lives in) for its nth copy. */
  function renderForDrafts(markdown: string, extra: Record<string, unknown> = {}) {
    const html = renderMarkdown(markdown);
    const props = {
      html,
      cleanMarkdown: markdown,
      ...baseProps,
      onHighlightClick: vi.fn(),
      ...extra,
    };
    const utils = render(<MarkdownViewer {...props} />);
    const visible = getVisibleTextContent(utils.container);
    const offsetOf = (text: string, nth = 0) => {
      let at = -1;
      for (let n = 0; n <= nth; n++) at = visible.indexOf(text, at + 1);
      return at;
    };
    const setDrafts = (
      drafts: Array<{
        id: string;
        selection: { text: string; contextBefore: string; contextAfter: string; offset: number };
      }>,
    ) => utils.rerender(<MarkdownViewer {...props} drafts={drafts} />);
    return { ...utils, offsetOf, setDrafts };
  }

  it('paints a draft as a draft mark with its id', async () => {
    const { container, offsetOf, setDrafts } = renderForDrafts('# Notes\n\nHello brave world.\n');
    setDrafts([
      {
        id: 'draft:one',
        selection: {
          text: 'brave world',
          contextBefore: 'Hello ',
          contextAfter: '.',
          offset: offsetOf('brave world'),
        },
      },
    ]);
    const mark = container.querySelector('mark.comment-highlight-draft') as HTMLElement;
    expect(mark.textContent).toBe('brave world');
    expect(mark.dataset.commentIds).toBe('draft:one');
  });

  it('a draft on repeated text paints the copy at its offset', () => {
    const { container, offsetOf, setDrafts } = renderForDrafts(
      '# Notes\n\nFirst: same words here.\n\nSecond: same words here.\n',
    );
    setDrafts([
      {
        id: 'draft:two',
        selection: {
          text: 'same words here',
          contextBefore: 'Second: ',
          contextAfter: '.',
          offset: offsetOf('same words here', 1),
        },
      },
    ]);
    const marks = container.querySelectorAll('mark.comment-highlight-draft');
    expect(marks).toHaveLength(1);
    expect(marks[0].closest('p')?.textContent).toContain('Second:');
  });

  it('reports a draft unpainted, with no mark, when its text is only at another offset', () => {
    // The recorded offset points at the first copy's neighbor; the context
    // even matches the second copy. Neither may win: the text at the recorded
    // offset is not the draft's words.
    const onHighlightsPainted = vi.fn();
    const { container, offsetOf, setDrafts } = renderForDrafts(
      '# Notes\n\nFirst: same words here.\n\nSecond: same words here.\n',
      { onHighlightsPainted },
    );
    setDrafts([
      {
        id: 'draft:shifted',
        selection: {
          text: 'same words here',
          contextBefore: 'Second: ',
          contextAfter: '.',
          offset: offsetOf('same words here', 1) + 3,
        },
      },
    ]);
    expect(container.querySelector('mark.comment-highlight-draft')).toBeNull();
    const reported = onHighlightsPainted.mock.calls.at(-1)?.[0] as Set<string>;
    expect(reported.has('draft:shifted')).toBe(true);
  });

  it('paints a draft that spans two paragraphs, stored with a blank line between them', () => {
    const { container, offsetOf, setDrafts } = renderForDrafts(
      '# Notes\n\nFirst para here.\n\nSecond para here.\n',
    );
    setDrafts([
      {
        id: 'draft:blocks',
        selection: {
          text: 'para here.\n\nSecond para',
          contextBefore: 'First ',
          contextAfter: ' here.',
          offset: offsetOf('para here.', 0),
        },
      },
    ]);
    const marks = container.querySelectorAll('mark.comment-highlight-draft');
    expect(marks.length).toBeGreaterThan(1);
    expect(Array.from(marks, (m) => m.textContent).join('')).toBe('para here.Second para');
  });

  it('paints a draft that spans a heading and its paragraph', () => {
    const { container, offsetOf, setDrafts } = renderForDrafts('# Notes\n\nBody text follows.\n');
    setDrafts([
      {
        id: 'draft:heading',
        selection: {
          text: 'Notes\n\nBody text',
          contextBefore: '',
          contextAfter: ' follows.',
          offset: offsetOf('Notes'),
        },
      },
    ]);
    expect(container.querySelectorAll('mark.comment-highlight-draft').length).toBeGreaterThan(1);
  });

  it('leaves a cross-block draft unpainted when its offset points at a different copy', () => {
    const onHighlightsPainted = vi.fn();
    const { container, offsetOf, setDrafts } = renderForDrafts(
      '# Notes\n\nAlpha one.\n\nBeta two.\n\nAlpha one.\n\nBeta two.\n',
      { onHighlightsPainted },
    );
    setDrafts([
      {
        id: 'draft:wrongcopy',
        selection: {
          text: 'one.\n\nBeta',
          contextBefore: 'Alpha ',
          contextAfter: ' two.',
          // Points inside the second paragraph's text, where it does not start.
          offset: offsetOf('Beta two.', 0),
        },
      },
    ]);
    expect(container.querySelector('mark.comment-highlight-draft')).toBeNull();
    const reported = onHighlightsPainted.mock.calls.at(-1)?.[0] as Set<string>;
    expect(reported.has('draft:wrongcopy')).toBe(true);
  });

  it('reports an unpainted draft id', () => {
    const onHighlightsPainted = vi.fn();
    const { offsetOf, setDrafts } = renderForDrafts('# Notes\n\nHello world.\n', {
      onHighlightsPainted,
    });
    setDrafts([
      {
        id: 'draft:gone',
        selection: { text: 'not in the page', contextBefore: '', contextAfter: '', offset: 0 },
      },
      {
        id: 'draft:ok',
        selection: {
          text: 'Hello world',
          contextBefore: '',
          contextAfter: '.',
          offset: offsetOf('Hello world'),
        },
      },
    ]);
    const reported = onHighlightsPainted.mock.calls.at(-1)?.[0] as Set<string>;
    expect(reported.has('draft:gone')).toBe(true);
    expect(reported.has('draft:ok')).toBe(false);
  });

  it('a click on a draft mark calls onDraftClick, not onHighlightClick', () => {
    const onHighlightClick = vi.fn();
    const onDraftClick = vi.fn();
    const { container, offsetOf, setDrafts } = renderForDrafts('# Notes\n\nHello brave world.\n', {
      onHighlightClick,
      onDraftClick,
    });
    setDrafts([
      {
        id: 'draft:click',
        selection: {
          text: 'brave',
          contextBefore: 'Hello ',
          contextAfter: ' world',
          offset: offsetOf('brave'),
        },
      },
    ]);
    fireEvent.click(container.querySelector('mark.comment-highlight-draft') as HTMLElement);
    expect(onDraftClick).toHaveBeenCalledWith('draft:click');
    expect(onHighlightClick).not.toHaveBeenCalled();
  });

  it('draft marks are not comment marks, and the handle reports their rect', () => {
    const ref = createRef<MarkdownViewerHandle>();
    const { container, offsetOf, setDrafts } = renderForDrafts('# Notes\n\nHello brave world.\n', {
      ref,
    });
    setDrafts([
      {
        id: 'draft:plain',
        selection: {
          text: 'brave',
          contextBefore: 'Hello ',
          contextAfter: ' world',
          offset: offsetOf('brave'),
        },
      },
    ]);
    const mark = container.querySelector('mark.comment-highlight-draft') as HTMLElement;
    expect(mark.classList.contains('comment-highlight')).toBe(false);
    expect(mark.matches(COMMENT_MARK_SELECTOR)).toBe(false);
    expect(ref.current?.getDraftRect('draft:plain')).not.toBeNull();
    expect(ref.current?.getDraftRect('draft:missing')).toBeNull();
  });
  it('revealDraft opens the section its mark is folded away in', () => {
    const ref = createRef<MarkdownViewerHandle>();
    const { container, offsetOf, setDrafts } = renderForDrafts(
      '<details><summary>Notes</summary>\n\nHello brave world.\n\n</details>\n',
      { ref },
    );
    setDrafts([
      {
        id: 'draft:folded',
        selection: {
          text: 'brave',
          contextBefore: 'Hello ',
          contextAfter: ' world',
          offset: offsetOf('brave'),
        },
      },
    ]);
    const details = container.querySelector('details')!;
    expect(details.querySelector('mark.comment-highlight-draft')).not.toBeNull();
    expect(details.open).toBe(false);
    ref.current!.revealDraft('draft:folded');
    expect(details.open).toBe(true);
  });

  it('revealDraft scrolls an offscreen mark to the middle at once, and leaves a visible one', () => {
    const markdown = '# Notes\n\nHello brave world.\n';
    const ref = createRef<MarkdownViewerHandle>();
    const props = {
      html: renderMarkdown(markdown),
      cleanMarkdown: markdown,
      ...baseProps,
      onHighlightClick: vi.fn(),
    };
    const { container, rerender } = render(
      <div className="overflow-y-auto">
        <MarkdownViewer ref={ref} {...props} />
      </div>,
    );
    const offset = getVisibleTextContent(container).indexOf('brave');
    rerender(
      <div className="overflow-y-auto">
        <MarkdownViewer
          ref={ref}
          {...props}
          drafts={[
            {
              id: 'draft:far',
              selection: { text: 'brave', contextBefore: 'Hello ', contextAfter: ' world', offset },
            },
          ]}
        />
      </div>,
    );
    const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    const mark = container.querySelector('mark.comment-highlight-draft') as HTMLElement;
    scroller.getBoundingClientRect = () => new DOMRect(0, 100, 600, 500);
    scroller.scrollTop = 40;
    const scrollTo = vi.fn();
    scroller.scrollTo = scrollTo as unknown as typeof scroller.scrollTo;

    mark.getBoundingClientRect = () => new DOMRect(10, 1500, 50, 20);
    ref.current!.revealDraft('draft:far');
    // Its middle lands on the scroller's: 40 + 1500 - 100 - 250 + 10.
    expect(scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'instant' });

    scrollTo.mockClear();
    mark.getBoundingClientRect = () => new DOMRect(10, 300, 50, 20);
    ref.current!.revealDraft('draft:far');
    ref.current!.revealDraft('draft:missing');
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

describe('MarkdownViewer pending selection with the Custom Highlight API', () => {
  // Viewers left mounted by earlier tests would still own painted ranges.
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A stand-in for CSS.highlights, which jsdom lacks. */
  function stubHighlights() {
    const entries = new Map<string, Range[]>();
    vi.stubGlobal(
      'Highlight',
      class {
        ranges: Range[];
        constructor(...ranges: Range[]) {
          this.ranges = ranges;
        }
      },
    );
    vi.stubGlobal('CSS', {
      highlights: {
        set: (name: string, h: { ranges: Range[] }) => entries.set(name, h.ranges),
        delete: (name: string) => entries.delete(name),
      },
    });
    return () => (entries.get('pending-selection') ?? []).map((r) => r.toString());
  }

  const markdown =
    'The parser keeps every line it reads from the stream. Rather than drop the rest, **it waits** for more.\n\nA second paragraph.\n';
  const props = {
    html: renderMarkdown(markdown),
    cleanMarkdown: markdown,
    comments: [],
    activeCommentId: null,
    onHighlightClick: vi.fn(),
  };

  it('paints the selection without wrapping or splitting the text', async () => {
    const painted = stubHighlights();
    try {
      const { container } = render(
        <MarkdownViewer {...props} selectionText="every line it reads" selectionOffset={null} />,
      );
      await waitFor(() => expect(painted()).toEqual(['every line it reads']));
      expect(container.querySelector('mark')).toBeNull();
      // The sentence is still one text node up to the bold, so the line after
      // the selection is laid out exactly as it was before it.
      const p = container.querySelector('.prose p')!;
      expect(p.firstChild?.nodeType).toBe(Node.TEXT_NODE);
      expect((p.firstChild as Text).data).toBe(
        'The parser keeps every line it reads from the stream. Rather than drop the rest, ',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('paints one range per block, across inline formatting', async () => {
    const painted = stubHighlights();
    try {
      render(
        <MarkdownViewer
          {...props}
          selectionText={'the rest, it waits for more.\nA second'}
          selectionOffset={null}
        />,
      );
      await waitFor(() => expect(painted()).toEqual(['the rest, it waits for more.', 'A second']));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the whole selection when a search match wraps part of it', async () => {
    const painted = stubHighlights();
    // jsdom has no scrolling, and the search scrolls to its active match.
    const proto = Element.prototype as unknown as { scrollIntoView?: () => void };
    const hadScroll = 'scrollIntoView' in proto;
    const priorScroll = proto.scrollIntoView;
    proto.scrollIntoView = () => {};
    try {
      const { container } = render(
        <MarkdownViewer
          {...props}
          selectionText="every line it re"
          selectionOffset={null}
          searchQuery="reads"
          searchActiveIndex={0}
        />,
      );
      await waitFor(() => expect(painted()).toEqual(['every line it re']));
      expect(container.querySelector('mark.search-highlight')?.textContent).toBe('reads');
    } finally {
      if (hadScroll) proto.scrollIntoView = priorScroll;
      else delete proto.scrollIntoView;
      vi.unstubAllGlobals();
    }
  });

  it('flags a code chip the selection covers whole, and not one it covers partway', async () => {
    stubHighlights();
    const md = 'Run `npm ci` and then `npm run dev` to start.\n';
    const { container } = render(
      <MarkdownViewer
        {...props}
        html={renderMarkdown(md)}
        cleanMarkdown={md}
        selectionText="Run npm ci and then npm run"
        selectionOffset={null}
      />,
    );
    await waitFor(() => {
      const chips = Array.from(container.querySelectorAll('.prose code'));
      expect(chips.map((c) => c.hasAttribute('data-selected-chip'))).toEqual([true, false]);
    });
  });

  it('falls back to marks for the whole selection where WebKit may not paint a range', async () => {
    const painted = stubHighlights();
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
    );
    const md = 'Intro line here.\n\n<div>Bare words<p>A block</p></div>\n';
    const { container } = render(
      <MarkdownViewer
        {...props}
        html={renderMarkdown(md)}
        cleanMarkdown={md}
        selectionText={'line here.\nBare words'}
        selectionOffset={null}
      />,
    );
    await waitFor(() => {
      const marks = Array.from(container.querySelectorAll('mark.selection-highlight'));
      expect(marks.map((m) => m.textContent)).toEqual(['line here.', 'Bare words']);
    });
    expect(painted()).toEqual([]);
  });

  it('keeps ranges for text beside a block in engines that paint it', async () => {
    const painted = stubHighlights();
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
    );
    const md = 'Intro line here.\n\n<div>Bare words<p>A block</p></div>\n';
    const { container } = render(
      <MarkdownViewer
        {...props}
        html={renderMarkdown(md)}
        cleanMarkdown={md}
        selectionText="Bare words"
        selectionOffset={null}
      />,
    );
    await waitFor(() => expect(painted()).toEqual(['Bare words']));
    expect(container.querySelector('mark')).toBeNull();
  });

  it('clears the painted selection when it goes away and on unmount', async () => {
    const painted = stubHighlights();
    try {
      const { rerender, unmount } = render(
        <MarkdownViewer {...props} selectionText="keeps every line" selectionOffset={null} />,
      );
      await waitFor(() => expect(painted()).toEqual(['keeps every line']));
      rerender(<MarkdownViewer {...props} selectionText={null} selectionOffset={null} />);
      await waitFor(() => expect(painted()).toEqual([]));

      rerender(
        <MarkdownViewer {...props} selectionText="keeps every line" selectionOffset={null} />,
      );
      await waitFor(() => expect(painted()).toEqual(['keeps every line']));
      unmount();
      expect(painted()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('the right-click menu over a code block', () => {
  const markdown = 'Intro text.\n\n```bash\nnpm install\nnpm run dev\n```\n';

  // jsdom has no layout, and no Range rects at all: resolving the live
  // selection reads one.
  const rangeProto = Range.prototype as unknown as Record<string, unknown>;
  const hadRect = typeof rangeProto.getBoundingClientRect === 'function';
  beforeAll(() => {
    if (!hadRect) rangeProto.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  });
  afterAll(() => {
    if (!hadRect) delete rangeProto.getBoundingClientRect;
  });

  function renderWithMenu(onContextMenu: (info: ViewerContextMenuInfo) => boolean) {
    const html = renderMarkdown(markdown);
    return render(
      <MarkdownViewer
        html={html}
        cleanMarkdown={markdown}
        comments={[]}
        activeCommentId={null}
        selectionText={null}
        selectionOffset={null}
        onHighlightClick={vi.fn()}
        onContextMenu={onContextMenu}
      />,
    );
  }

  function selectInCode(container: HTMLElement): HTMLElement {
    const code = container.querySelector('pre > code') as HTMLElement;
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const text = walker.nextNode() as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 3);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    return code;
  }

  it('passes the block text along with the selection menu', () => {
    const onContextMenu = vi.fn<(info: ViewerContextMenuInfo) => boolean>(() => true);
    const { container } = renderWithMenu(onContextMenu);
    const code = selectInCode(container);
    fireEvent.contextMenu(code);
    expect(onContextMenu).toHaveBeenCalledTimes(1);
    expect(onContextMenu.mock.calls[0][0]).toMatchObject({
      type: 'selection',
      codeText: 'npm install\nnpm run dev',
    });
    window.getSelection()?.removeAllRanges();
  });

  it('falls back to a menu of the block when the selection menu is refused', () => {
    const onContextMenu = vi.fn((info: ViewerContextMenuInfo) => info.type === 'code');
    const { container } = renderWithMenu(onContextMenu);
    const code = selectInCode(container);
    const event = createEvent.contextMenu(code);
    fireEvent(code, event);
    expect(onContextMenu.mock.calls.map(([info]) => info.type)).toEqual(['selection', 'code']);
    expect(onContextMenu.mock.calls[1][0].codeText).toBe('npm install\nnpm run dev');
    expect(event.defaultPrevented).toBe(true);
    window.getSelection()?.removeAllRanges();
  });

  it('adds no block text outside a code block', () => {
    const onContextMenu = vi.fn<(info: ViewerContextMenuInfo) => boolean>(() => true);
    const { container } = renderWithMenu(onContextMenu);
    const p = container.querySelector('p') as HTMLElement;
    const range = document.createRange();
    range.selectNodeContents(p);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.contextMenu(p);
    expect(onContextMenu).toHaveBeenCalledTimes(1);
    expect(onContextMenu.mock.calls[0][0].codeText).toBeUndefined();
    window.getSelection()?.removeAllRanges();
  });
});

describe('MarkdownViewer: a highlight leaves the page as it is (#86, #550)', () => {
  const md = 'The quick brown fox.\n\nRun `npm test` now.\n\n- parent words\n  - child\n';
  let painted: Map<string, Range[]>;

  beforeEach(() => {
    painted = new Map();
    class FakeHighlight {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    vi.stubGlobal('Highlight', FakeHighlight);
    vi.stubGlobal('CSS', {
      highlights: {
        set: (name: string, h: FakeHighlight) => painted.set(name, h.ranges),
        delete: (name: string) => painted.delete(name),
      },
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const texts = () => (painted.get('pending-selection') ?? []).map((r) => r.toString());

  /** The viewer, shown again with other props each time; its props keep their identity. */
  function show(
    source = md,
    wrapper?: typeof StrictMode,
    ref?: RefObject<MarkdownViewerHandle | null>,
  ) {
    const base: ComponentProps<typeof MarkdownViewer> = {
      html: renderMarkdown(source),
      cleanMarkdown: source,
      documentKey: 'a.md',
      comments: [],
      activeCommentId: null,
      selectionText: null,
      selectionOffset: null,
      onHighlightClick: vi.fn(),
      mermaidSvgMap: new Map(),
    };
    const view = render(<MarkdownViewer ref={ref} {...base} />, { wrapper });
    const prose = view.container.querySelector('.prose') as HTMLElement;
    return {
      ...view,
      prose,
      select: (text: string | null, over: Partial<typeof base> = {}) =>
        view.rerender(
          <MarkdownViewer
            ref={ref}
            {...base}
            selectionText={text}
            selectionOffset={text === null ? null : prose.textContent!.indexOf(text)}
            {...over}
          />,
        ),
    };
  }

  it('a selection is painted, replaced and dropped over the same elements', () => {
    const { prose, select } = show();
    const before = [...prose.children];
    const native = document.createRange();
    native.selectNodeContents(prose.querySelector('p')!);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(native);

    select('quick brown');
    expect(texts()).toEqual(['quick brown']);
    // One fill, the viewer's: the browser's own selection is collapsed.
    expect(window.getSelection()!.isCollapsed).toBe(true);
    select('npm test');
    expect(texts()).toEqual(['npm test']);
    expect(prose.querySelectorAll('code[data-selected-chip]')).toHaveLength(1);
    select(null);
    expect(texts()).toEqual([]);
    expect(prose.querySelectorAll('[data-selected-chip]')).toHaveLength(0);
    expect([...prose.children]).toEqual(before);
    before.forEach((el, i) => expect(prose.children[i]).toBe(el));
  });

  it('dropping a selection leaves the next one being made alone', () => {
    const { prose, select } = show();
    select('quick brown');
    const next = document.createRange();
    next.selectNodeContents(prose.querySelectorAll('p')[1]);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(next);
    select(null);
    expect(window.getSelection()!.toString()).toBe('Run npm test now.');
  });

  it('a selection is painted again when the page is built for another reason', () => {
    const { prose, select } = show();
    select('quick brown');
    const before = prose.firstElementChild;
    select('quick brown', { sentCommentIds: ['c1'] });
    expect(prose.firstElementChild).not.toBe(before);
    expect(texts()).toEqual(['quick brown']);
    expect(prose.contains(painted.get('pending-selection')![0].startContainer)).toBe(true);
  });

  it('a selection goes into the page as marks where WebKit cannot paint it, and out again', () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 AppleWebKit/605.1.15 Safari/605.1.15' });
    const { prose, select } = show(`${md}\n<div>bare words<p>beside a block</p></div>\n`);
    const marks = () => [...prose.querySelectorAll('mark')].map((m) => m.textContent);
    select('bare words');
    expect(marks()).toEqual(['bare words']);
    expect(texts()).toEqual([]);
    select('quick brown');
    expect(marks()).toEqual([]);
    expect(texts()).toEqual(['quick brown']);
    select('bare words');
    select(null);
    expect(marks()).toEqual([]);
    expect(prose.querySelector(':scope > div > p')!.previousSibling!.textContent).toBe(
      'bare words',
    );
  });

  it('a selection above a nested list is painted over the page in WebKit too (#551)', () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 AppleWebKit/605.1.15 Safari/605.1.15' });
    const { prose, select } = show();
    const before = prose.firstElementChild;
    select('parent words');
    expect(texts()).toEqual(['parent words']);
    expect(prose.querySelectorAll('mark')).toHaveLength(0);
    select(null);
    expect(prose.firstElementChild).toBe(before);
  });

  it('a selection is gone with the viewer, and shown by one mounted twice', () => {
    const { select, prose, unmount } = show(md, StrictMode);
    expect(prose.querySelectorAll('p').length).toBeGreaterThan(0);
    select('quick brown');
    expect(texts()).toEqual(['quick brown']);
    unmount();
    expect(texts()).toEqual([]);
  });

  it('a mark of the same class in the document does not count as a selection', () => {
    const { prose, select } = show('A <mark class="selection-highlight">mark</mark> of ours.\n');
    expect(prose.querySelectorAll('mark.selection-highlight')).toHaveLength(1);
    const before = prose.firstElementChild;
    select('of ours');
    select(null);
    expect(prose.firstElementChild).toBe(before);
  });

  it('is built again once an anchor drag has drawn its own marks in it', () => {
    const viewer = createRef<MarkdownViewerHandle>();
    const { prose, select } = show(md, undefined, viewer);
    const before = prose.firstElementChild;
    viewer.current!.forgetPage();
    select('quick brown');
    expect(prose.firstElementChild).not.toBe(before);
    expect(texts()).toEqual(['quick brown']);
    const built = prose.firstElementChild;
    select(null);
    expect(prose.firstElementChild).toBe(built);
  });

  it('a word the browser has selected stays selected while the search moves over it', () => {
    Element.prototype.scrollIntoView ??= () => {};
    const { prose, select } = show();
    const word = document.createRange();
    const text = prose.querySelector('p')!.firstChild!;
    const at = text.textContent!.indexOf('quick');
    word.setStart(text, at);
    word.setEnd(text, at + 'quick brown'.length);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(word);
    for (const searchQuery of ['uick bro', 'brown fox', 'quick', undefined]) {
      select(null, { searchQuery });
      expect(window.getSelection()!.toString(), String(searchQuery)).toBe('quick brown');
    }
  });

  it('a drag that ends on the highlight it began on does not open its comment', () => {
    const source = insertComment(md, 'quick brown', 'Why?', 'Sam', '', '', 4);
    const { cleanMarkdown, comments } = parseComments(source);
    const onHighlightClick = vi.fn();
    const base = { cleanMarkdown, comments, onHighlightClick };
    const { prose, select } = show(cleanMarkdown);
    select(null, base);
    const mark = prose.querySelector('mark')!;
    fireEvent.mouseDown(mark);
    select('quick', base);
    fireEvent.click(mark, { detail: 1 });
    expect(onHighlightClick).not.toHaveBeenCalled();
    // Pressed with that selection up, which the release drops.
    fireEvent.mouseDown(mark);
    select(null, base);
    fireEvent.click(mark, { detail: 1 });
    expect(onHighlightClick).toHaveBeenCalledTimes(1);
    // From the keyboard, with a selection up.
    select('quick', base);
    fireEvent.click(mark, { detail: 0 });
    expect(onHighlightClick).toHaveBeenCalledTimes(2);
    // Dragged over again: the same selection, and the browser's own is still up.
    fireEvent.mouseDown(mark);
    window.getSelection()!.selectAllChildren(mark);
    fireEvent.click(mark, { detail: 1 });
    expect(onHighlightClick).toHaveBeenCalledTimes(2);
    expect(window.getSelection()!.isCollapsed).toBe(true);
  });

  it('a drag over words that are not painted does not open the comment they are in', () => {
    const source = insertComment(md, 'quick brown', 'Why?', 'Sam', '', '', 4);
    const { cleanMarkdown, comments } = parseComments(source);
    const onHighlightClick = vi.fn();
    const { prose, select } = show(cleanMarkdown);
    select(null, { cleanMarkdown, comments, onHighlightClick });
    const mark = prose.querySelector('mark')!;
    fireEvent.mouseDown(mark);
    window.getSelection()!.selectAllChildren(mark);
    fireEvent.click(mark, { detail: 1 });
    expect(onHighlightClick).not.toHaveBeenCalled();
    // The reader still has it, to copy.
    expect(window.getSelection()!.toString()).toBe('quick brown');
  });

  it('is built again for the next comment on the same label of a diagram', () => {
    const diagram = 'sequenceDiagram\n  A->>B: POST /checkout';
    const svg = '<svg><text x="1" y="1">POST /checkout</text></svg>';
    const text = `Intro.\n\n\`\`\`mermaid\n${diagram}\n\`\`\`\n`;
    const at = (id: string, anchor: string): MdComment => ({
      id,
      anchor,
      text: id,
      author: 'Sam',
      timestamp: '2026-01-01T00:00:00Z',
      cleanOffset: text.indexOf(anchor),
    });
    const over = {
      comments: [at('verb', 'POST'), at('path', '/checkout')],
      mermaidSvgMap: new Map([[diagram, { svg }]]),
    };
    const { prose, select } = show(text);
    select(null, { ...over, activeCommentId: 'verb' });
    const label = prose.querySelector<SVGElement>('svg text')!;
    expect(label.dataset.commentIds).toBe('verb,path');
    const before = prose.firstElementChild;
    select(null, { ...over, activeCommentId: 'path' });
    expect(prose.firstElementChild).not.toBe(before);
  });

  it('a selection goes into the page when the search that let it be painted closes', () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 AppleWebKit/605.1.15 Safari/605.1.15' });
    Element.prototype.scrollIntoView ??= () => {};
    // Its text is an anonymous flex item, unless a match makes an element of it.
    const { prose, select } = show('One <mark class="flex">needle</mark> here.\n');
    const style = document.createElement('style');
    style.textContent = '.flex { display: flex }';
    prose.parentElement!.append(style);
    select(null, { searchQuery: 'needle', searchActiveIndex: 0 });
    select('needle', { searchQuery: 'needle', searchActiveIndex: 0 });
    expect(texts()).toEqual(['needle']);
    select('needle');
    expect(texts()).toEqual([]);
    expect(prose.querySelector('mark.selection-highlight')?.textContent).toBe('needle');
  });

  it('a jump into a section the reader has folded away opens it, and is told of once', () => {
    Element.prototype.scrollIntoView ??= () => {};
    const viewer = createRef<MarkdownViewerHandle>();
    const source =
      '<details open><summary>The needle notes</summary>\n\nThe needle and the thread.\n\n</details>\n';
    const at = source.lastIndexOf('thread');
    const over = {
      comments: [
        {
          id: 'c1',
          anchor: 'thread',
          text: 'Why?',
          author: 'Sam',
          timestamp: '2026-01-01T00:00:00Z',
          cleanOffset: at,
        },
      ],
      onSearchJump: vi.fn(),
      onCommentJump: vi.fn(),
    };
    const { prose, select } = show(source, undefined, viewer);
    select(null, over);
    const section = prose.querySelector('details')!;
    section.open = false;
    // On the summary, which shows.
    select(null, { ...over, searchQuery: 'needle', searchActiveIndex: 0 });
    expect(section.open).toBe(false);
    over.onSearchJump.mockImplementation(() => expect(section.open).toBe(false));
    select(null, { ...over, searchQuery: 'needle', searchActiveIndex: 1 });
    expect(section.open).toBe(true);
    expect(over.onSearchJump).toHaveBeenCalledTimes(2);
    section.open = false;
    prose.parentElement!.className = 'overflow-y-auto';
    prose.parentElement!.scrollTo = () => {};
    viewer.current!.scrollToComment('c1');
    expect(section.open).toBe(true);
    expect(over.onCommentJump).toHaveBeenCalledTimes(1);
    expect(prose.querySelector('details')).toBe(section);
  });

  it('a build leaves each section as the reader left it, also one an agent wrote in', () => {
    const doc = (words: string) =>
      `<details><summary>Notes</summary>\n\n${words}\n\n</details>\n\n` +
      '<details open><summary>More</summary>\n\nOne.\n\n</details>\n\n' +
      '<details open><summary>More</summary>\n\nTwo.\n\n</details>\n';
    const { prose, select } = show(doc('First words.'));
    const stand = () => [...prose.querySelectorAll('details')].map((d) => d.open);
    expect(stand()).toEqual([false, true, true]);
    const [notes, more] = prose.querySelectorAll('details');
    notes.open = true;
    more.open = false;
    select(null, { html: renderMarkdown(doc('Other words.')) });
    expect(prose.contains(notes)).toBe(false);
    expect(stand()).toEqual([true, false, true]);
    // Another file starts as it says.
    select(null, { html: renderMarkdown(doc('First words.')), documentKey: 'b.md' });
    expect(stand()).toEqual([false, true, true]);
  });

  it('comes to the same page as a build, whatever changed on the way', () => {
    const diagram = 'flowchart LR\n  A[quick start] --> B[the end]';
    const svg =
      '<svg viewBox="0 0 100 40"><text x="1" y="1"><tspan x="1">quick start</tspan></text>' +
      '<g><foreignObject><div><p>the end</p></div></foreignObject></g></svg>';
    const text = [
      'The **quick** brown fox and the quick dog, `quick code` and all.',
      '- a quick parent\n  - a quick child',
      '| quick | slow |\n|---|---|\n| the end | of it |',
      `\`\`\`mermaid\n${diagram}\n\`\`\``,
      'The quick end, and then some.',
    ].join('\n\n');
    const comment = (id: string, anchor: string, over: Partial<MdComment> = {}): MdComment => ({
      id,
      anchor,
      text: id,
      author: 'Sam',
      timestamp: '2026-01-01T00:00:00Z',
      cleanOffset: text.indexOf(anchor),
      ...over,
    });
    const base: ComponentProps<typeof MarkdownViewer> = {
      html: renderMarkdown(text),
      cleanMarkdown: text,
      documentKey: 'a.md',
      comments: [
        comment('open', 'brown fox and the'),
        comment('inner', 'fox'),
        comment('sent', 'quick child'),
        comment('done', 'slow', { status: 'resolved' }),
        comment('label', 'quick start'),
        comment('box', 'the end]'.slice(0, -1), { cleanOffset: text.indexOf('the end]') }),
      ],
      sentCommentIds: ['sent'],
      activeCommentId: null,
      selectionText: null,
      selectionOffset: null,
      onHighlightClick: () => {},
      mermaidSvgMap: new Map([[diagram, { svg }]]),
    };
    Element.prototype.scrollIntoView ??= () => {};
    const view = render(<MarkdownViewer {...base} />);
    const page = view.container.querySelector('.prose') as HTMLElement;
    const pageText = page.textContent!;
    let seed = 7;
    const pick = <T,>(list: readonly T[]): T => {
      seed = (seed * 48271) % 2147483647;
      return list[seed % list.length];
    };
    let props = base;
    let kept = 0;
    for (let step = 0; step < 150; step++) {
      const what = pick(['open', 'open', 'find', 'find', 'select'] as const);
      if (what === 'open') {
        const activeCommentId = pick([null, 'open', 'inner', 'sent', 'done', 'label', 'box']);
        props = { ...props, activeCommentId };
      } else if (what === 'find') {
        const searchQuery = pick([undefined, '', 'quick', 'the', 'fox and', 'end']);
        props = { ...props, searchQuery, searchActiveIndex: pick([0, 1, 2]) };
      } else {
        const selectionText = pick([null, 'brown', 'fox and the quick', 'quick code', 'then some']);
        const selectionOffset = selectionText === null ? null : pageText.indexOf(selectionText);
        props = { ...props, selectionText, selectionOffset };
      }
      const first = page.firstElementChild;
      view.rerender(<MarkdownViewer {...props} />);
      if (page.firstElementChild === first) kept++;
      const painted = texts();
      const fresh = render(<MarkdownViewer {...props} />);
      const built = fresh.container.querySelector('.prose')!;
      expect(page.innerHTML, `step ${step}: ${what}`).toBe(built.innerHTML);
      // Both viewers paint under one name: this one's first, then the other's.
      expect(texts(), `step ${step}: ${what}`).toEqual([...painted, ...painted]);
      fresh.unmount();
    }
    // Only a comment on the diagram takes a build.
    expect(kept).toBeGreaterThan(100);
  }, 30_000);
});
