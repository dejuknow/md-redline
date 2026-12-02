import { describe, it, expect } from 'vitest';
import { posixDirname, posixResolve, classifyUrl, getExt } from './rewriteLocalUrls';

describe('posixDirname', () => {
  it('returns the parent of a file path', () => {
    expect(posixDirname('/Users/me/notes/file.md')).toBe('/Users/me/notes');
  });

  it('returns "/" for a root file', () => {
    expect(posixDirname('/file.md')).toBe('/');
  });

  it('returns "/" for "/"', () => {
    expect(posixDirname('/')).toBe('/');
  });

  it('handles trailing slash on a directory', () => {
    expect(posixDirname('/Users/me/notes/')).toBe('/Users/me');
  });
});

describe('posixResolve', () => {
  it('resolves a same-directory relative path', () => {
    expect(posixResolve('/Users/me/notes', './file.md')).toBe('/Users/me/notes/file.md');
  });

  it('resolves a parent-directory relative path', () => {
    expect(posixResolve('/Users/me/notes', '../other/file.md')).toBe('/Users/me/other/file.md');
  });

  it('resolves a bare relative path (no leading dot)', () => {
    expect(posixResolve('/Users/me/notes', 'sub/file.md')).toBe('/Users/me/notes/sub/file.md');
  });

  it('collapses multiple "../" segments', () => {
    expect(posixResolve('/a/b/c/d', '../../x.md')).toBe('/a/b/x.md');
  });

  it('does not climb above root', () => {
    expect(posixResolve('/a', '../../../x.md')).toBe('/x.md');
  });

  it('returns absolute paths unchanged', () => {
    expect(posixResolve('/Users/me', '/abs/file.md')).toBe('/abs/file.md');
  });

  it('does not produce an absolute path when base is empty', () => {
    expect(posixResolve('', 'file.md')).toBe('file.md');
  });

  it('handles "." segments', () => {
    expect(posixResolve('/a/b', './c/./d.md')).toBe('/a/b/c/d.md');
  });

  it('does not climb above a Windows drive root', () => {
    expect(posixResolve('C:/a', '../../img.png')).toBe('C:/img.png');
  });

  it('preserves a UNC share root', () => {
    expect(posixResolve('//server/share/docs', '../img.png')).toBe('//server/share/img.png');
    expect(posixResolve('//server/share', '../../img.png')).toBe('//server/share/img.png');
  });
});

describe('classifyUrl', () => {
  it('classifies a non-file scheme as external', () => {
    expect(classifyUrl('https://example.com/x.png')).toEqual({ kind: 'external' });
    expect(classifyUrl('mailto:foo@bar')).toEqual({ kind: 'external' });
    expect(classifyUrl('data:image/png;base64,xxx')).toEqual({ kind: 'external' });
    expect(classifyUrl('tel:555')).toEqual({ kind: 'external' });
  });

  it('classifies a percent-encoded scheme as external (XSS regression)', () => {
    // [x](javascript%3aalert%281%29) — the colon is encoded so the literal
    // scheme regex misses it. The rewriter MUST still classify this as
    // external, otherwise it returns kind:'relative' and the rewriter
    // leaves the original href alone, which the browser then decodes on
    // click → script execution.
    expect(classifyUrl('javascript%3aalert%281%29')).toEqual({ kind: 'external' });
    expect(classifyUrl('JAVASCRIPT%3Aalert(1)')).toEqual({ kind: 'external' });
    expect(classifyUrl('data%3Atext/html,<script>alert(1)</script>')).toEqual({
      kind: 'external',
    });
    expect(classifyUrl('vbscript%3Amsgbox(1)')).toEqual({ kind: 'external' });
  });

  it('classifies a pure fragment as fragment', () => {
    expect(classifyUrl('#section')).toEqual({ kind: 'fragment' });
  });

  it('classifies protocol-relative URLs as external', () => {
    expect(classifyUrl('//cdn.example.com/x.png')).toEqual({ kind: 'external' });
  });

  it('classifies file:// URLs as absolute file paths', () => {
    expect(classifyUrl('file:///abs/path/x.png')).toEqual({
      kind: 'absolute',
      path: '/abs/path/x.png',
      fragment: undefined,
    });
  });

  it('classifies file:// URLs with a host as external', () => {
    expect(classifyUrl('file://host/share/x.png')).toEqual({ kind: 'external' });
  });

  it('classifies POSIX-absolute paths as absolute', () => {
    expect(classifyUrl('/Users/me/img.png')).toEqual({
      kind: 'absolute',
      path: '/Users/me/img.png',
      fragment: undefined,
    });
  });

  it('classifies a relative path as relative', () => {
    expect(classifyUrl('./diagram.png')).toEqual({
      kind: 'relative',
      path: './diagram.png',
      fragment: undefined,
    });
    expect(classifyUrl('../assets/logo.svg')).toEqual({
      kind: 'relative',
      path: '../assets/logo.svg',
      fragment: undefined,
    });
    expect(classifyUrl('notes/feedback.md')).toEqual({
      kind: 'relative',
      path: 'notes/feedback.md',
      fragment: undefined,
    });
  });

  it('classifies Windows backslash paths as external (left alone)', () => {
    expect(classifyUrl('C:\\foo\\bar.png')).toEqual({ kind: 'external' });
  });

  it('separates fragment from relative paths', () => {
    expect(classifyUrl('./other.md#intro')).toEqual({
      kind: 'relative',
      path: './other.md',
      fragment: 'intro',
    });
  });

  it('separates fragment from absolute paths', () => {
    expect(classifyUrl('/abs/other.md#intro')).toEqual({
      kind: 'absolute',
      path: '/abs/other.md',
      fragment: 'intro',
    });
  });

  it('strips query strings from relative paths', () => {
    expect(classifyUrl('./img.png?v=2')).toEqual({
      kind: 'relative',
      path: './img.png',
      fragment: undefined,
    });
  });

  it('decodes percent-encoded paths', () => {
    expect(classifyUrl('./my%20file.md')).toEqual({
      kind: 'relative',
      path: './my file.md',
      fragment: undefined,
    });
  });

  it('reads an editor-style line suffix off a .md path', () => {
    expect(classifyUrl('/Users/me/bank.md:1700')).toEqual({
      kind: 'absolute',
      path: '/Users/me/bank.md',
      fragment: undefined,
      line: 1700,
    });
  });

  it('ignores the column in a .md:line:column suffix', () => {
    expect(classifyUrl('./bank.md:12:5')).toMatchObject({ kind: 'relative', line: 12 });
  });

  it('classifies a bare relative .md:N path as local, not a URL scheme', () => {
    expect(classifyUrl('bank.md:12')).toEqual({
      kind: 'relative',
      path: 'bank.md',
      fragment: undefined,
      line: 12,
    });
  });

  it('reads a line suffix off .markdown paths, any case, with or without a column', () => {
    expect(classifyUrl('spec.markdown:12')).toEqual({
      kind: 'relative',
      path: 'spec.markdown',
      fragment: undefined,
      line: 12,
    });
    expect(classifyUrl('./SPEC.MARKDOWN:12:3')).toMatchObject({ kind: 'relative', line: 12 });
  });

  it('keeps a literal ? and # that survive decoding in a .markdown name', () => {
    expect(classifyUrl('./a%3F.markdown:4')).toMatchObject({
      path: './a?.markdown',
      line: 4,
    });
    expect(classifyUrl('./a%23b.markdown')).toMatchObject({ path: './a#b.markdown' });
  });

  it('does not read a line suffix off a non-markdown path', () => {
    expect(classifyUrl('./a.mdx:12')).not.toHaveProperty('line');
    expect(classifyUrl('./.md:12')).not.toHaveProperty('line');
  });

  it('keeps the fragment after a line suffix', () => {
    expect(classifyUrl('/a/bank.md:12#intro')).toMatchObject({ line: 12, fragment: 'intro' });
  });

  it('reads a #L line fragment, ranges and columns included', () => {
    expect(classifyUrl('/a/bank.md#L40')).toMatchObject({ line: 40, fragment: undefined });
    expect(classifyUrl('/a/bank.md#L40-L52')).toMatchObject({ line: 40 });
    expect(classifyUrl('/a/bank.md#L40C3')).toMatchObject({ line: 40 });
  });

  it('leaves a heading fragment that only looks like a line alone', () => {
    expect(classifyUrl('/a/bank.md#l40')).toMatchObject({ fragment: 'l40' });
    expect(classifyUrl('/a/bank.md#l40')).not.toHaveProperty('line');
  });

  it('ignores line 0 and keeps no line', () => {
    expect(classifyUrl('/a/bank.md:0')).not.toHaveProperty('line');
  });

  it('does not read a line suffix off a non-.md path', () => {
    expect(classifyUrl('/a/script.ts:12')).toMatchObject({ path: '/a/script.ts:12' });
  });

  it('keeps an https URL with a .md:N tail external', () => {
    expect(classifyUrl('https://github.com/x/README.md:12')).toEqual({ kind: 'external' });
  });

  it('reads the line off a file:// .md URL', () => {
    expect(classifyUrl('file:///a/bank.md:9')).toMatchObject({
      kind: 'absolute',
      path: '/a/bank.md',
      line: 9,
    });
  });

  it('classifies an empty string as external (leave alone)', () => {
    expect(classifyUrl('')).toEqual({ kind: 'external' });
  });
});

describe('getExt', () => {
  it('returns empty string for a path with no extension', () => {
    expect(getExt('foo')).toBe('');
  });

  it('returns empty string for a dotfile like ".hidden"', () => {
    expect(getExt('.hidden')).toBe('');
  });

  it('returns empty string when the dot is in a directory segment', () => {
    expect(getExt('/foo.bar/baz')).toBe('');
  });

  it('returns the extension lowercased', () => {
    expect(getExt('/foo/bar.PNG')).toBe('.png');
  });

  it('returns the extension for a relative path', () => {
    expect(getExt('./diagram.svg')).toBe('.svg');
  });
});

import { unified } from 'unified';
import rehypeParse from 'rehype-parse';
import rehypeStringify from 'rehype-stringify';
import { rewriteLocalUrls } from './rewriteLocalUrls';

function runPlugin(html: string, filePath?: string): string {
  const file = unified()
    .use(rehypeParse, { fragment: true })
    .use(rewriteLocalUrls, { filePath })
    .use(rehypeStringify)
    .processSync(html);
  return String(file);
}

describe('rewriteLocalUrls plugin', () => {
  const FILE = '/Users/me/notes/index.md';

  it('rewrites a relative image src to /api/asset', () => {
    const out = runPlugin('<img src="./diagram.png" alt="d">', FILE);
    expect(out).toContain(
      `src="/api/asset?path=${encodeURIComponent('/Users/me/notes/diagram.png')}"`,
    );
  });

  it('rewrites a parent-directory relative image src', () => {
    const out = runPlugin('<img src="../assets/logo.svg" alt="l">', FILE);
    expect(out).toContain(
      `src="/api/asset?path=${encodeURIComponent('/Users/me/assets/logo.svg')}"`,
    );
  });

  it('rewrites a POSIX-absolute image src', () => {
    const out = runPlugin('<img src="/abs/img.png" alt="">', FILE);
    expect(out).toContain(`src="/api/asset?path=${encodeURIComponent('/abs/img.png')}"`);
  });

  it('drops the fragment from an image src', () => {
    const out = runPlugin('<img src="./img.png#small" alt="">', FILE);
    expect(out).toContain(`src="/api/asset?path=${encodeURIComponent('/Users/me/notes/img.png')}"`);
    expect(out).not.toContain('#small');
  });

  it('leaves an https image src unchanged', () => {
    const out = runPlugin('<img src="https://example.com/x.png" alt="">', FILE);
    expect(out).toContain('src="https://example.com/x.png"');
  });

  it('leaves an image with a non-image extension alone', () => {
    const out = runPlugin('<img src="./script.sh" alt="">', FILE);
    expect(out).toContain('src="./script.sh"');
  });

  it('handles uppercase image extensions case-insensitively', () => {
    const out = runPlugin('<img src="./PHOTO.JPG" alt="">', FILE);
    expect(out).toContain(
      `src="/api/asset?path=${encodeURIComponent('/Users/me/notes/PHOTO.JPG')}"`,
    );
  });

  it('rewrites a relative .md anchor href to data attributes', () => {
    const out = runPlugin('<a href="./other.md">x</a>', FILE);
    expect(out).toContain('href="#"');
    expect(out).toContain(`data-mdr-local-md="${'/Users/me/notes/other.md'}"`);
    expect(out).not.toContain('data-mdr-fragment');
  });

  it('preserves the fragment on a .md anchor', () => {
    const out = runPlugin('<a href="./other.md#intro">x</a>', FILE);
    expect(out).toContain('href="#"');
    expect(out).toContain(`data-mdr-local-md="${'/Users/me/notes/other.md'}"`);
    expect(out).toContain('data-mdr-fragment="intro"');
  });

  it('rewrites a POSIX-absolute .md anchor', () => {
    const out = runPlugin('<a href="/abs/other.md">x</a>', FILE);
    expect(out).toContain('href="#"');
    expect(out).toContain('data-mdr-local-md="/abs/other.md"');
  });

  it('handles uppercase .MD case-insensitively', () => {
    const out = runPlugin('<a href="./OTHER.MD">x</a>', FILE);
    expect(out).toContain('data-mdr-local-md="/Users/me/notes/OTHER.MD"');
  });

  it('marks a non-.md local anchor so a click cannot navigate the app', () => {
    const out = runPlugin('<a href="./script.sh">x</a>', FILE);
    expect(out).toContain('href="#"');
    expect(out).toContain('data-mdr-local-other="/Users/me/notes/script.sh"');
    expect(out).not.toContain('data-mdr-local-md');
  });

  it('marks a local folder link as one md-redline cannot open', () => {
    const out = runPlugin('<a href="/abs/docs/">x</a>', FILE);
    expect(out).toContain('href="#"');
    expect(out).toContain('data-mdr-local-other="/abs/docs/"');
  });

  it('gives a local link its destination as written, for screen readers', () => {
    expect(runPlugin('<a href="./other.md:12">x</a>', FILE)).toContain(
      'aria-description="./other.md:12"',
    );
    expect(runPlugin('<a href="./script.sh">x</a>', FILE)).toContain(
      'aria-description="./script.sh"',
    );
    expect(runPlugin('<a href="https://example.com">x</a>', FILE)).not.toContain(
      'aria-description',
    );
  });

  it('drops an aria-description the document wrote, which could name another destination', () => {
    const local = runPlugin('<a href="./run.sh" aria-description="./readme.md">x</a>', FILE);
    expect(local).toContain('aria-description="./run.sh"');
    expect(local).not.toContain('readme.md');
    const web = runPlugin(
      '<a href="https://example.com" aria-description="https://bank.example">x</a>',
      FILE,
    );
    expect(web).not.toContain('aria-description');
  });

  it('drops rewriter attributes that raw HTML wrote itself', () => {
    const out = runPlugin(
      '<a href="https://example.com" data-mdr-local-other="/etc/x" data-mdr-local-md="/a.md" data-mdr-line="3">x</a>',
      FILE,
    );
    expect(out).toContain('target="_blank"');
    expect(out).not.toContain('data-mdr-');
  });

  it('classifies an href the way the browser trims it', () => {
    const out = runPlugin('<a href=" //example.com/file.txt">x</a>', FILE);
    expect(out).toContain('target="_blank"');
    expect(out).not.toContain('data-mdr-local-other');
  });

  it('leaves a query-only link and an app-root link as written', () => {
    expect(runPlugin('<a href="?tab=2">x</a>', FILE)).toContain('href="?tab=2"');
    const appRoot = runPlugin('<a href="/?file=/abs/a.md">x</a>', FILE);
    expect(appRoot).toContain('href="/?file=/abs/a.md"');
    expect(appRoot).not.toContain('data-mdr-local');
  });

  it('carries the line of an editor-style .md:N link', () => {
    const out = runPlugin('<a href="/abs/bank.md:1700">x</a>', FILE);
    expect(out).toContain('href="#"');
    expect(out).toContain('data-mdr-local-md="/abs/bank.md"');
    expect(out).toContain('data-mdr-line="1700"');
  });

  it('carries the line of a relative .md:N link', () => {
    const out = runPlugin('<a href="other.md:12">x</a>', FILE);
    expect(out).toContain('data-mdr-local-md="/Users/me/notes/other.md"');
    expect(out).toContain('data-mdr-line="12"');
  });

  it.each(['./spec.markdown', './SPEC.MARKDOWN', 'spec.markdown:12', 'spec.markdown:12:3'])(
    'treats %s as a local markdown link',
    (href) => {
      const out = runPlugin(`<a href="${href}">x</a>`, FILE);
      expect(out).toContain('href="#"');
      expect(out).toContain('data-mdr-local-md="/Users/me/notes/');
      expect(out).not.toContain('data-mdr-local-other');
      if (href.includes(':12')) expect(out).toContain('data-mdr-line="12"');
    },
  );

  it('carries the fragment of a .markdown link', () => {
    const out = runPlugin('<a href="spec.markdown#goal">x</a>', FILE);
    expect(out).toContain('data-mdr-local-md="/Users/me/notes/spec.markdown"');
    expect(out).toContain('data-mdr-fragment="goal"');
  });

  it('classifies by URL path: an encoded backslash is part of the name', () => {
    const out = runPlugin('<a href="./report%5C.md">x</a>', FILE);
    expect(out).toContain('data-mdr-local-md="/Users/me/notes/report\\.md"');
    expect(out).not.toContain('data-mdr-local-other');
  });

  it('reads a line suffix off an encoded .markdown name', () => {
    const out = runPlugin('<a href="./spec%2Emarkdown:12">x</a>', FILE);
    expect(out).toContain('data-mdr-local-md="/Users/me/notes/spec.markdown"');
    expect(out).toContain('data-mdr-line="12"');
  });

  it('treats .mdx and a trailing-slash .markdown folder link as other', () => {
    for (const href of ['./a.mdx', './notes.markdown/']) {
      const out = runPlugin(`<a href="${href}">x</a>`, FILE);
      expect(out).toContain('data-mdr-local-other');
      expect(out).not.toContain('data-mdr-local-md');
    }
  });

  it('carries the line of a #L12 link and drops it as a fragment', () => {
    const out = runPlugin('<a href="./other.md#L12">x</a>', FILE);
    expect(out).toContain('data-mdr-line="12"');
    expect(out).not.toContain('data-mdr-fragment');
  });

  it('opens an https anchor in a new tab with safe rel', () => {
    const out = runPlugin('<a href="https://example.com">x</a>', FILE);
    expect(out).toContain('href="https://example.com"');
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noopener noreferrer"');
  });

  it('opens an http anchor in a new tab', () => {
    const out = runPlugin('<a href="http://example.com">x</a>', FILE);
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noopener noreferrer"');
  });

  it('opens a protocol-relative anchor in a new tab', () => {
    const out = runPlugin('<a href="//cdn.example.com/page">x</a>', FILE);
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noopener noreferrer"');
  });

  it('leaves a mailto anchor in the same tab', () => {
    const out = runPlugin('<a href="mailto:foo@bar.com">x</a>', FILE);
    expect(out).toContain('href="mailto:foo@bar.com"');
    expect(out).not.toContain('target="_blank"');
  });

  it('leaves a tel anchor in the same tab', () => {
    const out = runPlugin('<a href="tel:555-1234">x</a>', FILE);
    expect(out).toContain('href="tel:555-1234"');
    expect(out).not.toContain('target="_blank"');
  });

  it('does not add target=_blank to local .md links', () => {
    const out = runPlugin('<a href="./other.md">x</a>', FILE);
    expect(out).not.toContain('target="_blank"');
  });

  it('leaves a fragment-only anchor unchanged', () => {
    const out = runPlugin('<a href="#section">x</a>', FILE);
    expect(out).toContain('href="#section"');
  });

  it('handles percent-encoded paths', () => {
    const out = runPlugin('<a href="./my%20file.md">x</a>', FILE);
    expect(out).toContain(`data-mdr-local-md="${'/Users/me/notes/my file.md'}"`);
  });

  it('no-ops relative paths when filePath is undefined', () => {
    const out = runPlugin('<img src="./img.png" alt="">');
    expect(out).toContain('src="./img.png"');
  });

  it('still rewrites absolute paths when filePath is undefined', () => {
    const out = runPlugin('<img src="/abs/img.png" alt="">');
    expect(out).toContain(`src="/api/asset?path=${encodeURIComponent('/abs/img.png')}"`);
  });

  it('leaves an anchor without href alone', () => {
    const out = runPlugin('<a>just text</a>', FILE);
    expect(out).toContain('<a>just text</a>');
  });

  it('leaves an image without src alone', () => {
    const out = runPlugin('<img alt="">', FILE);
    expect(out).toContain('<img alt="">');
  });
});

describe('rewriteLocalUrls plugin — Windows base paths', () => {
  // On Windows the server hands the client a backslash path
  // (e.g. C:\Users\me\notes\index.md). The base directory for resolving
  // relative image/link targets must be derived from it correctly, so a
  // relative image resolves against the document's directory rather than
  // collapsing to the launch cwd.
  const WIN_FILE = 'C:\\Users\\me\\notes\\index.md';

  it('resolves a relative image against the document directory', () => {
    const out = runPlugin('<img src="./diagram.png" alt="d">', WIN_FILE);
    expect(out).toContain(
      `src="/api/asset?path=${encodeURIComponent('C:/Users/me/notes/diagram.png')}"`,
    );
  });

  it('resolves a bare relative image (no leading dot)', () => {
    const out = runPlugin('<img src="assets/logo.svg" alt="l">', WIN_FILE);
    expect(out).toContain(
      `src="/api/asset?path=${encodeURIComponent('C:/Users/me/notes/assets/logo.svg')}"`,
    );
  });

  it('resolves a parent-directory relative image', () => {
    const out = runPlugin('<img src="../assets/logo.svg" alt="l">', WIN_FILE);
    expect(out).toContain(
      `src="/api/asset?path=${encodeURIComponent('C:/Users/me/assets/logo.svg')}"`,
    );
  });

  it('resolves a relative .md anchor against the document directory', () => {
    const out = runPlugin('<a href="./other.md">x</a>', WIN_FILE);
    expect(out).toContain('href="#"');
    expect(out).toContain('data-mdr-local-md="C:/Users/me/notes/other.md"');
  });

  it('does not climb above the drive root', () => {
    const out = runPlugin('<img src="../../diagram.png" alt="d">', 'C:\\notes\\index.md');
    expect(out).toContain(`src="/api/asset?path=${encodeURIComponent('C:/diagram.png')}"`);
  });

  it('preserves UNC share roots', () => {
    const out = runPlugin(
      '<img src="../diagram.png" alt="d">',
      '\\\\server\\share\\notes\\index.md',
    );
    expect(out).toContain(
      `src="/api/asset?path=${encodeURIComponent('//server/share/diagram.png')}"`,
    );
  });
});

describe('rewriteLocalUrls plugin — POSIX paths with backslashes', () => {
  it('preserves a backslash that is part of a POSIX directory name', () => {
    const out = runPlugin('<img src="./diagram.png" alt="d">', '/tmp/team\\docs/index.md');
    expect(out).toContain(
      `src="/api/asset?path=${encodeURIComponent('/tmp/team\\docs/diagram.png')}"`,
    );
  });
});
