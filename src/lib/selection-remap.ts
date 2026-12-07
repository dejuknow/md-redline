import { MAX_EDIT_DISTANCE, myersLineDiff } from './diff';
import { SELECTION_CONTEXT_LENGTH as CONTEXT_LENGTH } from './selection-resolver';
import type { SelectionInfo } from '../types';

type Located = Pick<SelectionInfo, 'text' | 'offset' | 'contextBefore' | 'contextAfter'>;

/**
 * Where a selection made on one version of the page sits on the next one, with
 * the context read around it there, or null when the edit between them may
 * have touched it.
 *
 * `oldPage` and `newPage` are the page's visible text (what the selection's
 * offset and context are read from) before and after the edit. The selection
 * moves only when its words lie in text the edit left alone, with no edit
 * pressed against either end, which the diff between the two pages proves by
 * position. It is never looked for by its words, which would find another copy
 * of them (#196): the result is the same characters, carried across the edit,
 * and they are checked against the new page before they are trusted. The
 * context is read again from the new page, as a fresh selection of the same
 * characters would read it.
 *
 * Where the words appear more than once, on either page, the diff alone does
 * not settle which copy survived: deleting one of two identical lines can be
 * read as deleting either. There the words with the context they were read
 * with must have come through unchanged, and appear just once on each page,
 * so another copy, under another heading or with the same surroundings, is
 * never taken for the one the reader chose.
 *
 * Gives up (null) whenever it cannot be sure: the offset does not line up
 * with the context on the old page (the page was not read the way the
 * selection was), an edit reached into the words or touches them, or the diff
 * is too large to compute.
 */
export function remapSelection(sel: Located, oldPage: string, newPage: string): Located | null {
  const start = sel.offset;
  const end = sel.offset + sel.text.length;
  if (start - sel.contextBefore.length < 0 || end + sel.contextAfter.length > oldPage.length) {
    return null;
  }
  if (end <= start) return null;
  // The selection resolver reads the context from the page with the same
  // formula: the offset must land between the two on this page, or the page
  // was not read the way the selection was.
  if (
    oldPage.slice(start - sel.contextBefore.length, start) !== sel.contextBefore ||
    oldPage.slice(end, end + sel.contextAfter.length) !== sel.contextAfter
  ) {
    return null;
  }

  const shift = spanShift(start, end, oldPage, newPage);
  if (shift === null) return null;
  // The characters the diff says carried over must be exactly those.
  const offset = start + shift;
  if (newPage.slice(offset, end + shift) !== oldPage.slice(start, end)) return null;
  if (occursMoreThanOnce(oldPage, sel.text) || occursMoreThanOnce(newPage, sel.text)) {
    // The words with the context they were read with, as the old page has them.
    const window = oldPage.slice(start - sel.contextBefore.length, end + sel.contextAfter.length);
    const windowAt = offset - sel.contextBefore.length;
    if (
      newPage.slice(windowAt, windowAt + window.length) !== window ||
      occursMoreThanOnce(oldPage, window) ||
      occursMoreThanOnce(newPage, window)
    ) {
      return null;
    }
  }
  return {
    text: sel.text,
    offset,
    contextBefore: newPage.slice(Math.max(0, offset - CONTEXT_LENGTH), offset),
    contextAfter: newPage.slice(end + shift, end + shift + CONTEXT_LENGTH),
  };
}

function occursMoreThanOnce(page: string, text: string): boolean {
  const first = page.indexOf(text);
  return first >= 0 && page.indexOf(text, first + 1) >= 0;
}

/**
 * How far the span [start, end) of `oldPage` moved on `newPage`, when no edit
 * reached into it or touches either end; null otherwise.
 */
function spanShift(start: number, end: number, oldPage: string, newPage: string): number | null {
  if (oldPage === newPage) return 0;

  // One edit, which is how an agent's write usually lands: everything before
  // it and everything after it is the same on both pages.
  const limit = Math.min(oldPage.length, newPage.length);
  let prefix = 0;
  while (prefix < limit && oldPage.charCodeAt(prefix) === newPage.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    oldPage.charCodeAt(oldPage.length - 1 - suffix) ===
      newPage.charCodeAt(newPage.length - 1 - suffix)
  ) {
    suffix++;
  }
  if (end < prefix) return 0;
  if (start > oldPage.length - suffix) return newPage.length - oldPage.length;

  // Edits on both sides of the span: found line by line, then each narrowed to
  // the characters it changed. The span moves by what the edits before it
  // added or removed, and no edit may reach into it or touch it.
  const edits = pageEdits(oldPage, newPage);
  if (edits === null) return null;
  let shift = 0;
  for (const edit of edits) {
    if (edit.oldTo < start || (edit.oldFrom === edit.oldTo && edit.oldFrom < start)) {
      shift += edit.delta;
    } else if (edit.oldFrom <= end) {
      return null;
    }
  }
  return shift;
}

interface PageEdit {
  /** The changed characters on the old page: [oldFrom, oldTo). Empty for an insertion. */
  oldFrom: number;
  oldTo: number;
  /** How many characters the edit added (positive) or removed (negative). */
  delta: number;
}

/**
 * The edits that turn `oldPage` into `newPage`, in page order, each narrowed to
 * the characters it changed. Null when the diff is too large to compute.
 */
function pageEdits(oldPage: string, newPage: string): PageEdit[] | null {
  // Every line keeps its '\n', so the lines tile the page exactly; the added
  // '\n' at the end only gives the last line one too.
  const oldLines = (oldPage + '\n').split('\n').slice(0, -1);
  const newLines = (newPage + '\n').split('\n').slice(0, -1);
  const diff = myersLineDiff(oldLines, newLines, MAX_EDIT_DISTANCE);
  if (diff === null) return null;
  const oldStarts = lineStarts(oldLines);
  const newStarts = lineStarts(newLines);
  const oldText = oldPage + '\n';
  const newText = newPage + '\n';

  const edits: PageEdit[] = [];
  let oldLine = 0;
  let newLine = 0;
  let i = 0;
  while (i < diff.length) {
    if (diff[i].type === 'same') {
      oldLine++;
      newLine++;
      i++;
      continue;
    }
    // A run of changed lines: lines [oldLine, oldEnd) became [newLine, newEnd).
    let oldEnd = oldLine;
    let newEnd = newLine;
    while (i < diff.length && diff[i].type !== 'same') {
      if (diff[i].type === 'removed') oldEnd++;
      else newEnd++;
      i++;
    }
    const oldA = oldStarts[oldLine];
    const oldB = oldStarts[oldEnd];
    const newA = newStarts[newLine];
    const newB = newStarts[newEnd];
    // Narrowed to the characters that differ.
    let head = 0;
    const most = Math.min(oldB - oldA, newB - newA);
    while (head < most && oldText.charCodeAt(oldA + head) === newText.charCodeAt(newA + head)) {
      head++;
    }
    let tail = 0;
    while (
      tail < most - head &&
      oldText.charCodeAt(oldB - 1 - tail) === newText.charCodeAt(newB - 1 - tail)
    ) {
      tail++;
    }
    edits.push({
      oldFrom: oldA + head,
      oldTo: oldB - tail,
      delta: newB - newA - (oldB - oldA),
    });
    oldLine = oldEnd;
    newLine = newEnd;
  }
  return edits;
}

/** The offset each line starts at, with the page's length after the last. */
function lineStarts(lines: readonly string[]): number[] {
  const starts: number[] = [];
  let pos = 0;
  for (const line of lines) {
    starts.push(pos);
    pos += line.length + 1;
  }
  starts.push(pos);
  return starts;
}
