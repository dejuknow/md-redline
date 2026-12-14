import { describe, it, expect } from 'vitest';
import {
  isMarkdownExtension,
  isMarkdownHostPath,
  isMarkdownPath,
  isMarkdownUrlPath,
  MARKDOWN_EXTENSIONS,
} from './markdown-path';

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
    '\\\\server\\share\\a.markdown',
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

describe('isMarkdownUrlPath', () => {
  it.each(['a.md', 'a/b.MARKDOWN', './x/Spec.Markdown', 'report\\.md', 'a\\b.md'])(
    'accepts %s',
    (p) => {
      expect(isMarkdownUrlPath(p)).toBe(true);
    },
  );

  it.each(['a/.md', '.markdown', 'a.markdown/', 'a.mdx', 'a.txt', '', 'a.markdown.txt'])(
    'rejects %s',
    (p) => {
      expect(isMarkdownUrlPath(p)).toBe(false);
    },
  );

  it('treats a backslash as part of the name, not a separator', () => {
    // On POSIX `report\.md` is one file name; `a\.md` has the extension .md.
    expect(isMarkdownUrlPath('dir/a\\.md')).toBe(true);
    expect(isMarkdownUrlPath('a\\/.md')).toBe(false);
  });
});

describe('isMarkdownHostPath', () => {
  it('splits only on / for a POSIX host, so a backslash is part of the name', () => {
    expect(isMarkdownHostPath('/x/report\\.md', 'darwin')).toBe(true);
    expect(isMarkdownHostPath('/x/report\\.md', 'linux')).toBe(true);
    expect(isMarkdownHostPath('/x/a\\b', 'linux')).toBe(false);
  });

  it('splits on both separators for a Windows host or an unknown one', () => {
    expect(isMarkdownHostPath('/x/report\\.md', 'win32')).toBe(false);
    expect(isMarkdownHostPath('/x/report\\.md', null)).toBe(false);
    expect(isMarkdownHostPath('/x/report\\.md', undefined)).toBe(false);
    expect(isMarkdownHostPath('C:\\x\\b.md', 'win32')).toBe(true);
  });

  it('reads a plain path the same on every host', () => {
    for (const host of ['darwin', 'linux', 'win32', null]) {
      expect(isMarkdownHostPath('/x/a.md', host)).toBe(true);
      expect(isMarkdownHostPath('/x/a', host)).toBe(false);
    }
  });
});
