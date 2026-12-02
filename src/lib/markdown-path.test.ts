import { describe, it, expect } from 'vitest';
import { isMarkdownExtension, isMarkdownPath, MARKDOWN_EXTENSIONS } from './markdown-path';

describe('isMarkdownPath', () => {
  it('lists the supported extensions', () => {
    expect([...MARKDOWN_EXTENSIONS]).toEqual(['.md', '.markdown']);
  });

  it.each([
    'a.md',
    'A.MD',
    'notes.markdown',
    'NOTES.MARKDOWN',
    '/x/y/Spec.Markdown',
    'C:\\x\\b.markdown',
  ])('accepts %s', (p) => {
    expect(isMarkdownPath(p)).toBe(true);
  });

  it.each([
    'a.mdx',
    'a.txt',
    'a.markdown.txt',
    'a.md.bak',
    'a.markdownx',
    'markdown',
    '.markdown',
    '.md',
    '/x/.md',
  ])('rejects %s', (p) => {
    expect(isMarkdownPath(p)).toBe(false);
  });
});

describe('isMarkdownExtension', () => {
  it('compares a dotted extension case-insensitively', () => {
    expect(isMarkdownExtension('.md')).toBe(true);
    expect(isMarkdownExtension('.MARKDOWN')).toBe(true);
    expect(isMarkdownExtension('.mdx')).toBe(false);
    expect(isMarkdownExtension('')).toBe(false);
    expect(isMarkdownExtension('md')).toBe(false);
  });
});
