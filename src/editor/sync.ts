import { Annotation } from '@codemirror/state';
import { getCommentMarkerRanges } from '../lib/comment-parser';
import { myersLineDiff } from '../lib/diff';

/**
 * Marks a transaction the host dispatched to mirror a `rawMarkdown` prop
 * change (a comment inserted, an agent rewrite). The change filter lets it
 * touch markers, and it is kept out of the undo history.
 */
export const externalSync = Annotation.define<boolean>();

/**
 * Marks the editor's own repair of markers glued in front of block syntax
 * (moveGluedMarkers in comments.ts). Saved like an edit, but no one typed
 * it, so nothing that reacts to typing (aligning the table the caret is in)
 * takes it for a user edit.
 */
export const markerRepair = Annotation.define<boolean>();

/** Collapses CRLF and lone CR to LF, the same normalisation CodeMirror
 *  applies to a doc string at creation time. */
function normalizeLineBreaks(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

interface Replace {
  from: number;
  to: number;
  insert: string;
}

/** The most lines, or words of one changed stretch, the diff will search
 *  through before it takes the whole stretch as one replace. */
const MAX_EDITS = 400;
const LINES = /[^\n]*\n|[^\n]+$/g;
/** A marker, one character by then (see foldMarkers), is a word of its own. */
const WORDS = /[\uE000-\uF8FF]|[^\s\uE000-\uF8FF]+\s*|\s+/g;

/** What turns the units (lines, words, fields) of one text into another's, one
 *  replace per stretch that changed, or null when too much did. */
function replacesOf(cur: readonly string[], next: readonly string[]): Replace[] | null {
  const diff = myersLineDiff(cur, next, MAX_EDITS);
  if (!diff) return null;
  const out: Replace[] = [];
  let pos = 0;
  let open: Replace | null = null;
  for (const { type, text } of diff) {
    if (type === 'same') {
      open = null;
      pos += text.length;
      continue;
    }
    if (!open) out.push((open = { from: pos, to: pos, insert: '' }));
    if (type === 'added') open.insert += text;
    else open.to = pos += text.length;
  }
  return out;
}

/** The part of a replace that changes anything, its shared ends cut off. */
function trimmed({ from, to, insert }: Replace, cur: string): Replace {
  let start = 0;
  const max = Math.min(to - from, insert.length);
  while (start < max && cur[from + start] === insert[start]) start++;
  let end = 0;
  while (end < max - start && cur[to - 1 - end] === insert[insert.length - 1 - end]) end++;
  return { from: from + start, to: to - end, insert: insert.slice(start, insert.length - end) };
}

/**
 * One insertion or one deletion, which no diff can better: by words, a space
 * put into "foobar bar" reads as a "bar" taken out of the first word and
 * another put in further on.
 */
const isPlain = ({ from, to, insert }: Replace) => from === to || insert === '';

/** `outer` as one replace per stretch of `unit`s in it that changed. */
function replacesWithin(outer: Replace, unit: RegExp, cur: string): Replace[] {
  const least = trimmed(outer, cur);
  if (isPlain(least)) return [least];
  const units = (s: string) => s.match(unit) ?? [];
  const parts = replacesOf(units(cur.slice(outer.from, outer.to)), units(outer.insert));
  return parts?.map((p) => ({ ...p, from: outer.from + p.from, to: outer.from + p.to })) ?? [outer];
}

/** The replaces that turn `a` into `b`, two texts with no line break but \n. */
function textReplaces(a: string, b: string): Replace[] {
  if (a === b) return [];
  const whole = trimmed({ from: 0, to: a.length, insert: b }, a);
  if (isPlain(whole)) return [whole];
  // Whole lines from here, so neither diff sees half a word.
  const head = a.slice(0, whole.from).lastIndexOf('\n') + 1;
  const nl = a.indexOf('\n', whole.to);
  const tail = nl < 0 ? a.length : nl + 1;
  const lines = { from: head, to: tail, insert: b.slice(head, b.length - (a.length - tail)) };
  return replacesWithin(lines, LINES, a)
    .flatMap((part) => replacesWithin(part, WORDS, a))
    .map((part) => trimmed(part, a));
}

/** A marker in a folded text: where its one character stands, and its text. */
interface Mark {
  at: number;
  raw: string;
}
interface Folded {
  text: string;
  marks: Mark[];
}

const MARKER_HEAD = '<!-- @comment{';
const MARKER_TAIL = '} -->';

function markerId(raw: string): unknown {
  try {
    const data = JSON.parse(raw.slice(MARKER_HEAD.length - 1, 1 - MARKER_TAIL.length));
    return data?.id;
  } catch {
    return undefined;
  }
}

/**
 * Both texts with one character in place of each marker: the same one for a
 * comment's marker in either, whatever became of its fields, and another for
 * every other comment. So no diff can cut a marker in two, or take the start of
 * one and the end of the next for a third. A comment with two markers has the
 * ones that did not change told apart by their text. Null with more comments
 * than there are characters no text uses.
 */
function foldMarkers(texts: readonly [string, string]): [Folded, Folded] | null {
  const raws = texts.map((t) =>
    getCommentMarkerRanges(t).map(({ start, end }) => ({ start, raw: t.slice(start, end) })),
  );
  const [inA, inB] = raws.map((marks) => new Set(marks.map((m) => m.raw)));
  const used = new Set(texts.flatMap((t) => t.match(/[\uE000-\uF8FF]/g) ?? []));
  const chars = new Map<unknown, string>();
  let code = 0xdfff;
  const charFor = (key: unknown) => {
    let char = chars.get(key);
    if (char === undefined) {
      do char = String.fromCharCode(++code);
      while (used.has(char));
      chars.set(key, char);
    }
    return char;
  };
  const folded = texts.map((text, i) => {
    const marks: Mark[] = [];
    let out = '';
    let last = 0;
    for (const { start, raw } of raws[i]) {
      out += text.slice(last, start);
      marks.push({ at: out.length, raw });
      out += charFor(inA.has(raw) && inB.has(raw) ? raw : (markerId(raw) ?? raw));
      last = start + raw.length;
    }
    return { text: out + text.slice(last), marks };
  });
  return code > 0xf8ff ? null : [folded[0], folded[1]];
}

/** A marker's fields, each after the first with its comma, opening and end apart. */
function fieldsOf(raw: string): string[] {
  const body = raw.slice(MARKER_HEAD.length, -MARKER_TAIL.length);
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (const { 0: token, index } of body.matchAll(/"(?:[^"\\]|\\.)*"|[[\]{},]/g)) {
    if (token === '[' || token === '{') depth++;
    else if (token === ']' || token === '}') depth--;
    else if (token === ',' && depth === 0) {
      out.push(body.slice(from, index));
      from = index;
    }
  }
  return [MARKER_HEAD, ...out, body.slice(from), MARKER_TAIL];
}

/**
 * The replaces that turn one state of a comment's marker into another: whole
 * fields, so what the undo history still holds of the marker, without the ones
 * something else wrote, is a marker still. By characters it need not be: with
 * the quote of `\"` an agent put where the reader's text had `\n`, Redo gave
 * back `\` and what followed it.
 */
function markerReplaces(cur: string, next: string): Replace[] {
  const [a, b] = [fieldsOf(cur), fieldsOf(next)];
  // Every field but the first can go with its comma.
  const parts = a[1] === b[1] ? replacesOf(a, b) : null;
  return parts ?? [{ from: 0, to: cur.length, insert: next }];
}

/** The replaces that turn `cur` into `next`, in order, or null when equal.
 *
 * One per place that changed, not one from the first to the last: everything
 * inside a replace is new text to the editor, so a word the reader deleted
 * between two places an agent wrote would come back, on Undo, in one of
 * those places (#394), and a caret there would be thrown to its edge.
 *
 * The text is compared with its markers folded (foldMarkers), then each marker
 * that stands in both field by field (markerReplaces).
 *
 * CodeMirror normalises \r\n and lone \r to \n when it builds the doc, so
 * `next` (an external prop such as a file read from disk) can carry line
 * endings the live doc never has; diffing them as plain strings would then
 * report a spurious edit on every line. Both sides are normalised before
 * diffing (`cur` only defensively, since it already comes from the doc) so a
 * pure line-ending difference is a no-op and any real edit is reported with
 * LF-only insert text.
 */
export function minimalReplaces(cur: string, next: string): Replace[] | null {
  const a = normalizeLineBreaks(cur);
  const b = normalizeLineBreaks(next);
  if (a === b) return null;
  const folded = foldMarkers([a, b]);
  if (!folded) return [{ from: 0, to: a.length, insert: b }];
  const [A, B] = folded;
  const out: Replace[] = [];
  // Where the text gone through so far ends in each, folded and not, and the
  // next marker of each.
  const at = [A, B].map(() => ({ pos: 0, raw: 0, mark: 0 }));
  /** Moves on to `pos`, handing over the markers on the way. */
  const goTo = (side: 0 | 1, pos: number): (Mark & { rawAt: number })[] => {
    const here = at[side];
    const { marks } = folded[side];
    const passed: (Mark & { rawAt: number })[] = [];
    for (; here.mark < marks.length && marks[here.mark].at < pos; here.mark++) {
      const m = marks[here.mark];
      const rawAt = here.raw + m.at - here.pos;
      passed.push({ ...m, rawAt });
      here.raw = rawAt + m.raw.length;
      here.pos = m.at + 1;
    }
    here.raw += pos - here.pos;
    here.pos = pos;
    return passed;
  };
  const end = { from: A.text.length, to: A.text.length, insert: '' };
  for (const { from, to, insert } of [...textReplaces(A.text, B.text), end]) {
    // What was left alone up to here is the same in both but for its markers.
    const ahead = at[1].pos + from - at[0].pos;
    const [old, now] = [goTo(0, from), goTo(1, ahead)];
    old.forEach((m, i) => {
      if (m.raw === now[i].raw) return;
      for (const r of markerReplaces(m.raw, now[i].raw)) {
        out.push({ ...r, from: m.rawAt + r.from, to: m.rawAt + r.to });
      }
    });
    if (from === to && insert === '') continue;
    const [start, startB] = [at[0].raw, at[1].raw];
    goTo(0, to);
    goTo(1, ahead + insert.length);
    out.push({ from: start, to: at[0].raw, insert: b.slice(startB, at[1].raw) });
  }
  return out;
}
