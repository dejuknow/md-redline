import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';

// A build folds a division in a line height to five digits (2 / 1.5 becomes
// 1.33333), which leaves an editor heading a hair short of the rendered one.
// The dev server the browser tests run on keeps the division, so only the
// source can say.
describe('the editor in index.css', () => {
  it('takes no line height from a division a build would round', () => {
    const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
    const editor = css.slice(css.indexOf('Live editor'));
    expect(editor).toContain('line-height: var(--text-2xl--line-height)');
    expect(editor.match(/(?:line-height|leading): calc\([\d.]+ \/ [\d.]+\)/g)).toBeNull();
  });
});
