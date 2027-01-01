import { describe, expect, it } from 'vitest';
import { elsewhereInReview, filesInReview } from './elsewhere-in-review';

const tab = (filePath: string, over = {}) => ({
  filePath,
  rawMarkdown: '# Text',
  error: null as string | null,
  isLoading: false,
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
    ['is still opening', [tab('/r/plan.md', { rawMarkdown: '', isLoading: true })], 0, undefined],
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

describe('filesInReview', () => {
  it('has every file of the review, those with nothing open too', () => {
    const files = filesInReview(
      ['/r/north/plan.md', '/r/south/plan.md', '/r/spec.md', '/r/slow.md', '/r/empty.md'],
      [
        tab('/r/north/plan.md'),
        tab('/r/spec.md'),
        tab('/r/slow.md', { rawMarkdown: '', isLoading: true }),
        tab('/r/empty.md', { rawMarkdown: '' }),
      ],
      new Map([['/r/north/plan.md', 2]]),
    );
    expect(files).toEqual([
      { path: '/r/north/plan.md', name: 'plan.md', folder: 'north', open: 2 },
      { path: '/r/south/plan.md', name: 'plan.md', folder: 'south', open: 'closed' },
      { path: '/r/spec.md', name: 'spec.md', folder: undefined, open: 0 },
      { path: '/r/slow.md', name: 'slow.md', folder: undefined, open: 'opening' },
      { path: '/r/empty.md', name: 'empty.md', folder: undefined, open: 0 },
    ]);
  });

  it('lists a file the review was given twice once, with no folder to tell it apart', () => {
    const files = filesInReview(['/r/spec.md', '/r/plan.md', '/r/spec.md'], [], new Map());
    expect(files.map(({ path, folder }) => [path, folder])).toEqual([
      ['/r/spec.md', undefined],
      ['/r/plan.md', undefined],
    ]);
  });
});
