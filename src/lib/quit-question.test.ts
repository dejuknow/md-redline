import { describe, expect, it } from 'vitest';
import { quitQuestionMessage, reloadQuestionMessage } from './quit-question';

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

  it('asks about quitting', () => {
    expect(quitQuestionMessage(['/a/plan.md'])).toBe(
      "Edits to plan.md aren't saved to disk yet. Quit anyway and lose them?",
    );
  });
});

describe('reloadQuestionMessage', () => {
  it('names the files the same way and asks about reloading', () => {
    expect(reloadQuestionMessage(['/a/plan.md', '/b/plan.md'])).toBe(
      "Edits to a/plan.md and b/plan.md aren't saved to disk yet. Reload anyway and lose them?",
    );
  });
});
