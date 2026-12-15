import { describe, it, expect } from 'vitest';
import {
  buildHighlightedHtml,
  diffChunksOf,
  type DisplayRow,
  escapeHtml,
  extractRawHeadings,
  rawRegions,
  splitHighlightedHtml,
} from './RawView';

describe('escapeHtml', () => {
  it('escapes &, <, >, "', () => {
    expect(escapeHtml('a & b < c > d "e"')).toBe('a &amp; b &lt; c &gt; d &quot;e&quot;');
  });

  it('returns empty string unchanged', () => {
    expect(escapeHtml('')).toBe('');
  });

  it('does not double-escape', () => {
    expect(escapeHtml('&amp;')).toBe('&amp;amp;');
  });
});

describe('buildHighlightedHtml', () => {
  describe('plain text', () => {
    it('returns escaped plain text when no syntax matches', () => {
      const html = buildHighlightedHtml('Just some plain text.');
      expect(html).toBe('Just some plain text.');
    });

    it('preserves empty lines', () => {
      const html = buildHighlightedHtml('line1\n\nline3');
      expect(html).toBe('line1\n\nline3');
    });
  });

  describe('headings', () => {
    it('highlights ATX headings', () => {
      const html = buildHighlightedHtml('# Hello World');
      expect(html).toContain('class="raw-heading"');
      expect(html).toContain('# Hello World');
    });

    it('highlights h2-h6', () => {
      for (const prefix of ['##', '###', '####', '#####', '######']) {
        const html = buildHighlightedHtml(`${prefix} Heading`);
        expect(html).toContain('class="raw-heading"');
      }
    });

    it('does not highlight # without space', () => {
      const html = buildHighlightedHtml('#nospace');
      expect(html).not.toContain('raw-heading');
    });
  });

  describe('bold and italic', () => {
    it('highlights bold text', () => {
      const html = buildHighlightedHtml('**bold text**');
      expect(html).toContain('class="raw-bold"');
      expect(html).toContain('**bold text**');
    });

    it('highlights italic text', () => {
      const html = buildHighlightedHtml('*italic text*');
      expect(html).toContain('class="raw-italic"');
    });

    it('does not highlight bold as italic', () => {
      const html = buildHighlightedHtml('**bold** *italic*');
      // Bold should be matched, not italic within bold
      expect(html).toContain('raw-bold');
      expect(html).toContain('raw-italic');
    });
  });

  describe('inline code', () => {
    it('highlights inline code', () => {
      const html = buildHighlightedHtml('Use `console.log()` here');
      expect(html).toContain('class="raw-inline-code"');
      expect(html).toContain('`console.log()`');
    });
  });

  describe('links', () => {
    it('highlights markdown links', () => {
      const html = buildHighlightedHtml('[click here](https://example.com)');
      expect(html).toContain('class="raw-link"');
    });
  });

  describe('blockquotes', () => {
    it('highlights blockquote lines', () => {
      const html = buildHighlightedHtml('> This is a quote');
      expect(html).toContain('class="raw-blockquote"');
    });
  });

  describe('horizontal rules', () => {
    it('highlights --- as HR', () => {
      const html = buildHighlightedHtml('---');
      expect(html).toContain('class="raw-hr"');
    });

    it('highlights ---- (4+ dashes) as HR', () => {
      const html = buildHighlightedHtml('----');
      expect(html).toContain('class="raw-hr"');
    });

    it('highlights *** as HR', () => {
      const html = buildHighlightedHtml('***');
      expect(html).toContain('class="raw-hr"');
    });
  });

  describe('tables', () => {
    it('highlights table rows', () => {
      const html = buildHighlightedHtml('| A | B |\n|---|---|\n| 1 | 2 |');
      expect(html).toContain('class="raw-table"');
    });
  });

  describe('frontmatter', () => {
    it('highlights YAML frontmatter at start of file', () => {
      const html = buildHighlightedHtml('---\ntitle: Hello\n---\n# Content');
      expect(html).toContain('class="raw-frontmatter"');
      expect(html).toContain('class="raw-heading"');
    });

    it('highlights TOML frontmatter', () => {
      // The rendered view learned `+++` when frontmatter rendering landed; the
      // raw view kept its own YAML-only regex until both were pointed at one
      // shared definition. Without it, a `# heading` inside a TOML block was
      // styled as a real heading.
      const html = buildHighlightedHtml('+++\ntitle = "Post"\n# not a heading\n+++\n\n# Real\n');
      expect(html).toContain('class="raw-frontmatter"');
    });

    it('highlights CRLF frontmatter', () => {
      const html = buildHighlightedHtml('---\r\nname: x\r\n---\r\n\r\n# Real\r\n');
      expect(html).toContain('class="raw-frontmatter"');
    });

    it('does not highlight --- in middle of file as frontmatter', () => {
      const html = buildHighlightedHtml('# Title\n\n---\n\nMore text');
      // The --- should be an HR, not frontmatter
      expect(html).not.toContain('raw-frontmatter');
    });
  });

  describe('comment markers', () => {
    const marker =
      '<!-- @comment{"id":"abc","anchor":"hello","text":"fix this","author":"User","timestamp":"2026-01-01T00:00:00Z","replies":[]} -->';

    it('highlights comment markers', () => {
      const html = buildHighlightedHtml(`Some text ${marker}hello world`);
      expect(html).toContain('raw-comment-marker');
    });

    it('adds data-comment-id attribute', () => {
      const html = buildHighlightedHtml(`${marker}hello`);
      expect(html).toContain('data-comment-id="abc"');
    });

    it('handles multiline comment markers', () => {
      // Use \\n in JSON (escaped newline) so JSON.parse succeeds — this is how the app serializes them
      const multilineMarker =
        '<!-- @comment{"id":"m1","anchor":"test","text":"long\\ncomment","author":"User","timestamp":"2026-01-01T00:00:00Z","replies":[]} -->';
      const html = buildHighlightedHtml(`before ${multilineMarker}after`);
      expect(html).toContain('data-comment-id="m1"');
      expect(html).toContain('raw-comment-marker');
    });

    it('gives comment markers priority over bold', () => {
      // When bold wraps around a comment marker: **<!-- @comment{...} -->text**
      const raw = `**${marker}hello world**`;
      const html = buildHighlightedHtml(raw);
      // Comment marker should be highlighted, not swallowed by bold
      expect(html).toContain('raw-comment-marker');
      expect(html).toContain('data-comment-id="abc"');
    });

    it('gives comment markers priority over headings', () => {
      const raw = `## ${marker}Section Title`;
      const html = buildHighlightedHtml(raw);
      expect(html).toContain('raw-comment-marker');
      expect(html).toContain('data-comment-id="abc"');
      // Heading should not overlap with the comment marker
      expect(html).not.toContain('raw-heading');
    });

    it('handles multiple comment markers', () => {
      const m1 =
        '<!-- @comment{"id":"c1","anchor":"a","text":"x","author":"U","timestamp":"2026-01-01T00:00:00Z","replies":[]} -->';
      const m2 =
        '<!-- @comment{"id":"c2","anchor":"b","text":"y","author":"U","timestamp":"2026-01-01T00:00:00Z","replies":[]} -->';
      const html = buildHighlightedHtml(`${m1}alpha ${m2}beta`);
      expect(html).toContain('data-comment-id="c1"');
      expect(html).toContain('data-comment-id="c2"');
    });
  });

  describe('overlap resolution', () => {
    it('first syntax match wins when two non-comment rules overlap', () => {
      // Inline code appears before bold in rule order
      // But if bold wraps inline code, the one that starts first wins
      const html = buildHighlightedHtml('**bold `code` more**');
      // Bold starts first, should capture everything
      expect(html).toContain('raw-bold');
    });

    it('does not apply syntax highlighting inside comment markers', () => {
      const marker =
        '<!-- @comment{"id":"x","anchor":"# heading","text":"fix","author":"U","timestamp":"2026-01-01T00:00:00Z","replies":[]} -->';
      const html = buildHighlightedHtml(marker);
      // The "# heading" inside the JSON should not be highlighted as a heading
      expect(html).not.toContain('raw-heading');
      expect(html).toContain('raw-comment-marker');
    });
  });

  describe('HTML escaping in output', () => {
    it('escapes HTML entities in plain text', () => {
      const html = buildHighlightedHtml('a < b & c > d');
      expect(html).toContain('&lt;');
      expect(html).toContain('&amp;');
      expect(html).toContain('&gt;');
    });

    it('escapes HTML inside highlighted spans', () => {
      const html = buildHighlightedHtml('## Title <script>');
      expect(html).toContain('&lt;script&gt;');
    });
  });
});

describe('extractRawHeadings', () => {
  it('extracts headings with stable slug ids and line indexes', () => {
    const headings = extractRawHeadings('# Title\n\n## Section One\n\n## Section One\n');
    expect(headings).toEqual([
      { id: 'title', text: 'Title', level: 1, lineIndex: 0 },
      { id: 'section-one', text: 'Section One', level: 2, lineIndex: 2 },
      { id: 'section-one-1', text: 'Section One', level: 2, lineIndex: 4 },
    ]);
  });

  it('ignores inline comment markers when matching heading lines', () => {
    const headings = extractRawHeadings(
      '# Intro\n\n## <!-- @comment{"id":"c1","anchor":"Heading","text":"Fix","author":"U","timestamp":"2026-01-01T00:00:00Z","replies":[]} -->Heading\n',
    );
    expect(headings).toEqual([
      { id: 'intro', text: 'Intro', level: 1, lineIndex: 0 },
      { id: 'heading', text: 'Heading', level: 2, lineIndex: 2 },
    ]);
  });
});

describe('splitHighlightedHtml', () => {
  it('splits plain text into one segment per source line', () => {
    const raw = 'line1\nline2\nline3';
    const html = buildHighlightedHtml(raw);
    const lines = splitHighlightedHtml(raw, html);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('line1');
    expect(lines[1]).toBe('line2');
    expect(lines[2]).toBe('line3');
  });

  it('handles a single line with no newlines', () => {
    const raw = 'hello world';
    const html = buildHighlightedHtml(raw);
    const lines = splitHighlightedHtml(raw, html);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe('hello world');
  });

  it('preserves empty lines', () => {
    const raw = 'a\n\nb';
    const html = buildHighlightedHtml(raw);
    const lines = splitHighlightedHtml(raw, html);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('a');
    expect(lines[1]).toBe('');
    expect(lines[2]).toBe('b');
  });

  it('closes and reopens spans that cross line boundaries', () => {
    const raw = '```mermaid\ngraph TD\n```';
    const html = buildHighlightedHtml(raw);
    const lines = splitHighlightedHtml(raw, html);
    expect(lines).toHaveLength(3);
    // Each line should have balanced tags
    for (const line of lines) {
      const opens = (line.match(/<span/g) ?? []).length;
      const closes = (line.match(/<\/span>/g) ?? []).length;
      expect(opens).toBe(closes);
    }
  });

  it('matches source line count even with syntax-highlighted content', () => {
    const raw = '# Title\n\n**bold** and *italic*\n\n> quote';
    const html = buildHighlightedHtml(raw);
    const lines = splitHighlightedHtml(raw, html);
    expect(lines).toHaveLength(raw.split('\n').length);
  });
});

describe('rawRegions', () => {
  it('returns marker regions with id and summary first', () => {
    const marker =
      '<!-- @comment{"id":"c1","author":"Dennis","text":"Tighten this","anchor":"x"} -->';
    const regions = rawRegions(`${marker}\n**bold**`);
    expect(regions.map((r) => r.className)).toEqual(['raw-comment-marker', 'raw-bold']);
    expect(regions[0].id).toBe('c1');
    expect(regions[0].summary).toBe('Dennis: Tighten this');
  });
});

describe('buildHighlightedHtml output is unchanged', () => {
  it('matches the pre-refactor snapshot for a fixture covering every rule', () => {
    const fixture = [
      '---',
      'title: Sample',
      '---',
      '# Heading',
      'Text with **bold**, *italic*, `code` and [a link](https://example.com).',
      '> quoted',
      '- item',
      '1. numbered',
      '***',
      '| a | b |',
      '<!-- plain comment -->',
      '<!-- @comment{"id":"c1","author":"Dennis","text":"Tighten this","anchor":"x"} -->',
      '```js',
      'const x = "<&>";',
      '```',
    ].join('\n');
    expect(buildHighlightedHtml(fixture)).toMatchInlineSnapshot(`
      "<span class="raw-frontmatter">---
      title: Sample
      ---
      </span><span class="raw-heading"># Heading</span>
      Text with <span class="raw-bold">**bold**</span>, <span class="raw-italic">*italic*</span>, <span class="raw-inline-code">\`code\`</span> and <span class="raw-link">[a link](https://example.com)</span>.
      <span class="raw-blockquote">&gt; quoted</span>
      <span class="raw-list-marker">- </span>item
      <span class="raw-list-marker">1. </span>numbered
      <span class="raw-hr">***</span>
      <span class="raw-table">| a | b |</span>
      <span class="raw-html-comment">&lt;!-- plain comment --&gt;</span>
      <span class="raw-comment-marker raw-marker-folded" data-comment-id="c1"><span class="raw-marker-pill">Dennis: Tighten this</span><span class="raw-marker-json">&lt;!-- @comment{&quot;id&quot;:&quot;c1&quot;,&quot;author&quot;:&quot;Dennis&quot;,&quot;text&quot;:&quot;Tighten this&quot;,&quot;anchor&quot;:&quot;x&quot;} --&gt;</span></span>
      <span class="raw-code-block">\`\`\`js
      const x = &quot;&lt;&amp;&gt;&quot;;
      \`\`\`</span>"
    `);
  });
});

describe('diffChunksOf', () => {
  const row = (type: DisplayRow['type'], marker?: true): DisplayRow => ({
    type,
    html: '',
    lineNo: 1,
    ...(marker ? { marker } : {}),
  });

  it('keeps one change across a comment-marker row inside it', () => {
    const rows = [
      row('same'),
      row('removed'),
      row('added'),
      row('same', true),
      row('removed'),
      row('added'),
      row('same'),
    ];
    expect(diffChunksOf(rows)).toEqual([{ startRow: 1, endRow: 5 }]);
  });

  it('ends a change at its last changed row, not at a marker row after it', () => {
    const rows = [row('added'), row('same', true), row('same'), row('added')];
    expect(diffChunksOf(rows)).toEqual([
      { startRow: 0, endRow: 0 },
      { startRow: 3, endRow: 3 },
    ]);
  });

  it('splits changes at an unchanged content row', () => {
    const rows = [row('added'), row('same'), row('removed'), row('same', true)];
    expect(diffChunksOf(rows)).toEqual([
      { startRow: 0, endRow: 0 },
      { startRow: 2, endRow: 2 },
    ]);
  });
});
