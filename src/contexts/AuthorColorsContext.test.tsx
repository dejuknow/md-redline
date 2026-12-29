// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { MdComment } from '../types';
import { AuthorColorsProvider, useAuthorColor } from './AuthorColorsContext';

afterEach(cleanup);

function Swatch({ name }: { name: string }) {
  return <i data-testid={name}>{useAuthorColor(name)}</i>;
}

const by = (author: string, minute: number): MdComment => ({
  id: author,
  anchor: 'a',
  text: 't',
  author,
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
});

const page = (filePath: string, comments: MdComment[], unposted: string[] = []) => (
  <AuthorColorsProvider filePath={filePath} comments={comments} unposted={unposted}>
    <Swatch name="Dennis" />
    <Swatch name="Codex" />
  </AuthorColorsProvider>
);
const colors = () => ['Dennis', 'Codex'].map((name) => screen.getByTestId(name).textContent);

describe('AuthorColorsProvider', () => {
  // Dennis and Codex share a usual color, so whoever wrote first has it.
  it("holds a document's colors through a deletion and a visit to another file", () => {
    const { rerender } = render(page('/a.md', [by('Dennis', 1), by('Codex', 2)]));
    const first = colors();
    expect(first[0]).not.toBe(first[1]);

    rerender(page('/a.md', [by('Codex', 2)], ['Dennis']));
    expect(colors()).toEqual(first);

    rerender(page('/b.md', [by('Codex', 1), by('Dennis', 2)]));
    expect(colors()[1]).toBe(first[0]);

    rerender(page('/a.md', [by('Codex', 2)], ['Dennis']));
    expect(colors()).toEqual(first);
  });

  it('does not let the reader take a color before the file has loaded', () => {
    const { rerender } = render(page('/a.md', [], ['Dennis']));
    const usual = colors()[0];
    rerender(page('/a.md', [by('Codex', 1)], ['Dennis']));
    expect(colors()[1]).toBe(usual);
    expect(colors()[0]).not.toBe(usual);
  });
});
