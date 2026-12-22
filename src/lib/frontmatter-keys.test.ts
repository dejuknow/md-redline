import { describe, expect, it } from 'vitest';
import { frontmatterKeys } from './frontmatter-keys';

const keys = (text: string) => {
  const lines = text.split('\n');
  return frontmatterKeys(lines).map((k, i) => k && lines[i].slice(k.from, k.to));
};

describe('frontmatterKeys', () => {
  it('finds YAML and TOML keys, nested ones too', () => {
    expect(keys('title: A\nmeta:\n  owner: B\ndraft = true')).toEqual([
      'title',
      'meta',
      'owner',
      'draft',
    ]);
  });
  it('leaves list items, blank lines and folded values alone', () => {
    expect(keys('tags:\n  - one\n\nnote: see\n  http://example.com\nlast: x')).toEqual([
      'tags',
      null,
      null,
      'note',
      null,
      'last',
    ]);
  });
});
