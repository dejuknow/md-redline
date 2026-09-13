import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { ensureSyntaxTree } from '@codemirror/language';
import { extractHeadings } from './headings';
import { uniqueSlugs } from '../lib/heading-slugs';

function state(doc: string) {
  const s = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
  ensureSyntaxTree(s, s.doc.length, 5000);
  return s;
}

describe('extractHeadings', () => {
  it('returns text, level, pos and slug ids that match uniqueSlugs', () => {
    const h = extractHeadings(state('# Intro\n\ntext\n\n## Intro\n\nSetext\n======\n'));
    expect(h.map((x) => x.text)).toEqual(['Intro', 'Intro', 'Setext']);
    expect(h.map((x) => x.level)).toEqual([1, 2, 1]);
    expect(h.map((x) => x.id)).toEqual(uniqueSlugs(['Intro', 'Intro', 'Setext']));
    expect(h[1].pos).toBe('# Intro\n\ntext\n\n'.length);
  });
  it('strips inline formatting from the text', () => {
    const h = extractHeadings(state('## **Bold** and `code` ##'));
    expect(h[0].text).toBe('Bold and code');
  });
});
