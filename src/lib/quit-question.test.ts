import { describe, expect, it } from 'vitest';
import { quitQuestionMessage } from './quit-question';

describe('quitQuestionMessage', () => {
  it('names one, two or three files', () => {
    expect(quitQuestionMessage(['/a/plan.md'])).toMatch(/^Edits to plan\.md aren't saved/);
    expect(quitQuestionMessage(['/a/plan.md', 'C:\\b\\spec.md'])).toMatch(
      /^Edits to plan\.md and spec\.md aren't/,
    );
    expect(quitQuestionMessage(['/a.md', '/b.md', '/c.md'])).toMatch(
      /^Edits to a\.md, b\.md and c\.md aren't/,
    );
  });

  it('tells apart two files of the same name by their folder', () => {
    expect(quitQuestionMessage(['/a/spec.md', '/b/spec.md'])).toMatch(
      /^Edits to a\/spec\.md and b\/spec\.md aren't/,
    );
  });

  it('counts the rest past three', () => {
    expect(quitQuestionMessage(['/a.md', '/b.md', '/c.md', '/d.md'])).toMatch(
      /^Edits to a\.md, b\.md and 2 more files aren't/,
    );
  });
});
