import type { MdComment } from '../types';

/**
 * How many author colors there are: `--author-0` to `--author-7` in index.css,
 * one set for light themes and one for dark. Eight on purpose. At the size of
 * a byline's mark, a longer list buys fewer repeats with colors nobody can
 * tell apart.
 */
export const AUTHOR_COLOR_COUNT = 8;

export function hashString(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

/**
 * The color a name gets when nobody else in the document has it.
 *
 * Author names reach this from comment markers in the file, so a hand-edited
 * or agent-written marker can hand it something that isn't a string. The
 * parser drops those, but this is a render path with no error boundary above
 * it: one bad value must not be able to blank the app.
 */
export function usualAuthorColor(author: string): number {
  return hashString(typeof author === 'string' ? author : '') % AUTHOR_COLOR_COUNT;
}

export function authorColorVar(index: number): string {
  return `var(--author-${index})`;
}

export type AuthorColors = ReadonlyMap<string, number>;

/** `author`'s usual color, or the next free one when that is taken. */
function pickColor(author: string, taken: ReadonlySet<number>): number {
  let index = usualAuthorColor(author);
  if (taken.size < AUTHOR_COLOR_COUNT) {
    while (taken.has(index)) index = (index + 1) % AUTHOR_COLOR_COUNT;
  }
  return index;
}

/**
 * One color per author in a document. Each name takes its usual color, or the
 * next free one when an author who wrote earlier has it. Past eight authors
 * there is nothing free, and the rest repeat their usual colors.
 *
 * `known` is what this returned for the document before. Those colors stay,
 * whatever has been added, deleted or dated since, so a color never changes
 * under the reader. With nobody new, `known` itself comes back.
 */
export function assignAuthorColors(
  comments: readonly MdComment[],
  known: AuthorColors = new Map(),
): AuthorColors {
  const firstWrote = new Map<string, number>();
  const note = (author: string, timestamp: string) => {
    if (known.has(author)) return;
    const parsed = Date.parse(timestamp);
    const at = Number.isNaN(parsed) ? Infinity : parsed;
    const earlier = firstWrote.get(author);
    if (earlier === undefined || at < earlier) firstWrote.set(author, at);
  };
  for (const comment of comments) {
    note(comment.author, comment.timestamp);
    for (const reply of comment.replies ?? []) note(reply.author, reply.timestamp);
  }
  if (firstWrote.size === 0) return known;
  // Same moment, or no usable time: by name, so where a comment sits in the
  // document doesn't matter.
  const authors = [...firstWrote]
    .sort(([a, atA], [b, atB]) => (atA === atB ? (a < b ? -1 : 1) : atA < atB ? -1 : 1))
    .map(([author]) => author);
  return addAuthors(known, authors);
}

/** `colors` with a color for each of `authors` it doesn't have, in turn. */
export function addAuthors(colors: AuthorColors, authors: readonly string[]): AuthorColors {
  const next = new Map(colors);
  const taken = new Set(colors.values());
  for (const author of authors) {
    if (next.has(author)) continue;
    const index = pickColor(author, taken);
    taken.add(index);
    next.set(author, index);
  }
  return next;
}
