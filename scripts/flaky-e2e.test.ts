import { describe, it, expect } from 'vitest';
// @ts-expect-error - plain .mjs helper without type declarations
import { flakyTests } from './flaky-e2e.mjs';

const test = (status: string, projectName = 'chromium') => ({ status, projectName });

describe('flakyTests', () => {
  it('lists only the tests that passed on a retry, with their describe titles', () => {
    const report = {
      suites: [
        {
          title: 'edit-mode.spec.ts',
          file: 'edit-mode.spec.ts',
          specs: [
            { title: 'steady', file: 'edit-mode.spec.ts', line: 10, tests: [test('expected')] },
            { title: 'wobbly', file: 'edit-mode.spec.ts', line: 20, tests: [test('flaky')] },
          ],
          suites: [
            {
              title: 'a file deleted on disk',
              file: 'edit-mode.spec.ts',
              specs: [
                {
                  title: 'restores',
                  file: 'edit-mode.spec.ts',
                  line: 30,
                  tests: [test('flaky', 'webkit'), test('unexpected')],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(flakyTests(report)).toEqual([
      { file: 'edit-mode.spec.ts', line: 20, title: 'wobbly', project: 'chromium' },
      {
        file: 'edit-mode.spec.ts',
        line: 30,
        title: 'a file deleted on disk › restores',
        project: 'webkit',
      },
    ]);
  });

  it('copes with an empty or missing report', () => {
    expect(flakyTests({})).toEqual([]);
    expect(flakyTests(null)).toEqual([]);
  });
});
