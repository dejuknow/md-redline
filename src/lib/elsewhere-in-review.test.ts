import { describe, expect, it } from 'vitest';
import { elsewhereInReview } from './elsewhere-in-review';

const tab = (filePath: string, over = {}) => ({
  filePath,
  rawMarkdown: '# Text',
  error: null as string | null,
  ...over,
});
const FILES = ['/r/spec.md', '/r/plan.md', '/r/design.md'];

describe('elsewhereInReview', () => {
  it('names the other files with open comments, in the order of the review', () => {
    const files = elsewhereInReview(
      FILES,
      '/r/plan.md',
      [...FILES, '/elsewhere.md'].map((path) => tab(path)),
      new Map([
        ['/r/design.md', 2],
        ['/r/spec.md', 1],
        ['/r/plan.md', 4],
        ['/elsewhere.md', 9],
      ]),
    );
    expect(files.map(({ name, open }) => [name, open])).toEqual([
      ['spec.md', 1],
      ['design.md', 2],
    ]);
  });

  it.each([
    ['has none', [tab('/r/plan.md')], 0, undefined],
    ['is still opening', [tab('/r/plan.md', { rawMarkdown: '' })], 0, undefined],
    ['has no tab', [], 0, 'closed'],
    ['could not be read', [tab('/r/plan.md', { rawMarkdown: '', error: 'No' })], 0, 'unread'],
    ['could not be read again', [tab('/r/plan.md', { error: 'No' })], 3, 3],
  ])('a file that %s', (_what, tabs, count, shown) => {
    const [file] = elsewhereInReview(
      ['/r/spec.md', '/r/plan.md'],
      '/r/spec.md',
      tabs,
      new Map([['/r/plan.md', count]]),
    );
    expect(file?.open).toBe(shown);
  });

  it('tells files of the same name apart by their folder', () => {
    const paths = ['/r/north/plan.md', '/r/south/plan.md', '/r/design.md'];
    const files = elsewhereInReview(
      paths,
      '/r/north/plan.md',
      paths.map((path) => tab(path)),
      new Map(paths.map((path) => [path, 1])),
    );
    expect(files.map(({ name, folder }) => [name, folder])).toEqual([
      ['plan.md', 'south'],
      ['design.md', undefined],
    ]);
  });
});
