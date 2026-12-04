import { describe, expect, it } from 'vitest';
import config, { ignoreMarkdownHotUpdatePlugin, keepFontsAsFiles } from './vite.config';

describe('ignoreMarkdownHotUpdatePlugin', () => {
  it('suppresses hot updates for markdown files', () => {
    const plugin = ignoreMarkdownHotUpdatePlugin();
    expect(plugin.handleHotUpdate({ file: '/tmp/spec.md' })).toEqual([]);
    expect(plugin.handleHotUpdate({ file: '/tmp/spec.MD' })).toEqual([]);
    expect(plugin.handleHotUpdate({ file: '/tmp/x.markdown' })).toEqual([]);
    expect(plugin.handleHotUpdate({ file: '/tmp/X.MARKDOWN' })).toEqual([]);
  });

  it('leaves non-markdown files alone', () => {
    const plugin = ignoreMarkdownHotUpdatePlugin();
    expect(plugin.handleHotUpdate({ file: '/tmp/spec.ts' })).toBeUndefined();
  });
});

describe('watch.ignored', () => {
  it('ignores markdown files of either extension in any case, and nothing else', () => {
    const ignored = config.server?.watch?.ignored as (path: string) => boolean;
    for (const f of ['/a/x.md', '/a/X.MD', '/a/x.markdown', '/a/X.MARKDOWN']) {
      expect(ignored(f)).toBe(true);
    }
    for (const f of ['/a/x.ts', '/a/x.mdx', '/a/markdown']) {
      expect(ignored(f)).toBe(false);
    }
  });
});

describe('build.assetsInlineLimit', () => {
  it('never inlines a font, which the server CSP would block, and leaves other assets alone', () => {
    expect(config.build?.assetsInlineLimit).toBe(keepFontsAsFiles);
    for (const f of ['/a/x.woff2', '/a/x.WOFF', '/a/x.ttf', '/a/x.otf', '/a/x.eot']) {
      expect(keepFontsAsFiles(f)).toBe(false);
    }
    for (const f of ['/a/x.svg', '/a/x.png', '/a/woff2.css']) {
      expect(keepFontsAsFiles(f)).toBeUndefined();
    }
  });
});
