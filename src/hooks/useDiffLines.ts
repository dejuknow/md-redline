import { useMemo } from 'react';
import { computeDiff, type DiffLine } from '../lib/diff';
import { parseComments } from '../lib/comment-parser';

/**
 * Single source of truth for diff state, computed once at the App level so
 * the raw view, rendered view, and panel toolbar badge all see the exact
 * same change set. Returns null when there is no snapshot to diff against.
 *
 * `chunkCount` counts contiguous runs of changed lines (one paired
 * removed+added group counts as a single chunk), matching the chunk model
 * both raw and rendered navigation use.
 *
 * `oldCleanToRawLine` / `newCleanToRawLine` map a 1-indexed clean line
 * number back to a 0-indexed raw line index. The raw view needs this
 * because diffs are computed on the comment-stripped text but the raw
 * view's row HTML is indexed by raw line — without the map, an edit on
 * the line directly below a `<!-- @comment ... -->` marker would point
 * at the marker row instead of the body row.
 */
export interface DiffState {
  diffLines: DiffLine[] | null;
  chunkCount: number;
  hasSnapshot: boolean;
  oldCleanToRawLine: number[];
  newCleanToRawLine: number[];
}

/**
 * For each clean line, the index of the raw line it starts on. Read off the
 * parser's own offset map rather than matched by text: a marker inside a
 * line (the parser's placement for a comment on a phrase in a paragraph)
 * leaves that clean line different from every raw line, and a text walk
 * would run off the end and pin every later line to the last row.
 */
function buildCleanToRawLineMap(
  rawText: string,
  cleanText: string,
  cleanToRawOffset: (cleanOffset: number) => number,
): number[] {
  const map: number[] = [];
  let rawLine = 0;
  let rawScanned = 0;
  let cleanOffset = 0;
  for (const line of cleanText.split('\n')) {
    const rawOffset = Math.min(cleanToRawOffset(cleanOffset), rawText.length);
    for (; rawScanned < rawOffset; rawScanned++) {
      if (rawText.charCodeAt(rawScanned) === 10) rawLine++;
    }
    map.push(rawLine);
    cleanOffset += line.length + 1;
  }
  return map;
}

export function useDiffLines(rawMarkdown: string, diffSnapshot: string | null): DiffState {
  return useMemo<DiffState>(() => {
    if (diffSnapshot == null) {
      return {
        diffLines: null,
        chunkCount: 0,
        hasSnapshot: false,
        oldCleanToRawLine: [],
        newCleanToRawLine: [],
      };
    }
    const { cleanMarkdown: oldClean, cleanToRawOffset: oldCleanToRaw } =
      parseComments(diffSnapshot);
    const { cleanMarkdown: newClean, cleanToRawOffset: newCleanToRaw } = parseComments(rawMarkdown);
    const diffLines = computeDiff(oldClean, newClean);
    let chunks = 0;
    let inChunk = false;
    for (const line of diffLines) {
      const changed = line.type !== 'same';
      if (changed && !inChunk) {
        chunks++;
        inChunk = true;
      } else if (!changed) {
        inChunk = false;
      }
    }
    return {
      diffLines,
      chunkCount: chunks,
      hasSnapshot: true,
      oldCleanToRawLine: buildCleanToRawLineMap(diffSnapshot, oldClean, oldCleanToRaw),
      newCleanToRawLine: buildCleanToRawLineMap(rawMarkdown, newClean, newCleanToRaw),
    };
  }, [rawMarkdown, diffSnapshot]);
}
