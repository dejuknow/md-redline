import { ChangeSet, EditorState, type Transaction } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import type { Tree } from '@lezer/common';
import { commentAnchorRanges } from './comments';
import { type NumberedItem, numberedLists, readLists } from './listNumbers';
import { type NumberEdit, onlyNumbers } from './readCheck';

/** An item as it was before the delete. */
interface OldItem extends NumberedItem {
  digits: string;
  /** The width its list pads numbers to with zeros (`09.`), or 0. */
  pad: number;
  cut: boolean;
  /** The item before it in its list, and the list's first number. */
  before: OldItem | null;
  first: number;
  /** Its number after the delete, once known, and whether it is being
   *  counted on from a deleted item. */
  now: number | null;
  counting: boolean;
}

/** A number to write, and where it goes in the text without comments. */
interface Edit extends NumberEdit {
  read: number;
}

/** The items a delete leaves, by where they are after it. Null when it takes
 *  no whole marker, or when the numbers cannot be told for sure. */
function itemsLeft(
  doc: string,
  tree: Tree,
  changes: ChangeSet,
  cuts: readonly { from: number; to: number }[],
): Map<number, OldItem> | null {
  const left = new Map<number, OldItem>();
  let anyCut = false;
  for (const items of numberedLists(doc, tree)) {
    let before: OldItem | null = null;
    for (const { at, read, typed } of items) {
      const digits = /^(\d+)[.)]/.exec(doc.slice(at, at + 11))?.[1];
      // A comment inside the marker: the text here is not the whole number.
      if (!digits || Number(digits) !== typed) return null;
      const end = at + digits.length;
      const cut = cuts.some((c) => c.from <= at && c.to > end);
      // The edit changes this number itself.
      if (!cut && cuts.some((c) => c.from < end && c.to > at)) return null;
      const first = items[0].typed;
      const padded = digits.startsWith('0') || digits.length === before?.pad;
      const item: OldItem = {
        at,
        read,
        typed,
        digits,
        pad: padded ? digits.length : 0,
        cut,
        before,
        first,
        now: null,
        counting: false,
      };
      if (cut) anyCut = true;
      else left.set(changes.mapPos(at, 1), item);
      before = item;
    }
  }
  return anyCut ? left : null;
}

/** Whether `old` counted up from a deleted item, directly or through others
 *  that did. */
const countsOn = (old: OldItem): boolean =>
  !!old.before && (old.before.cut || old.before.counting) && old.typed === old.before.typed + 1;

/**
 * The edits that number the items on, in the lists the delete leaves (it can
 * join two, or lift an item into another). Null when one is not certain: when
 * it is not the number the reading view gives the item there, when the item
 * above it is no longer one, or when it would be wider, since its text would
 * move a column right and lines nested in it might no longer be indented
 * enough to stay.
 */
function countOn(lists: NumberedItem[][], left: ReadonlyMap<number, OldItem>): Edit[] | null {
  const edits: Edit[] = [];
  const placed = lists
    .flatMap((items) => items.map((item, i) => ({ item, items, i })))
    .sort((a, b) => a.item.at - b.item.at);
  const now = new Map<NumberedItem, number>();
  for (const { item, items, i } of placed) {
    const old = left.get(item.at);
    if (!old || !countsOn(old)) {
      now.set(item, item.typed);
      if (old) old.now = item.typed;
      continue;
    }
    let number: number;
    if (i) {
      number = now.get(items[i - 1])! + 1;
      if (number !== now.get(items[0])! + i) return null;
    } else {
      // The delete split the list here: on from its last item before the cut.
      let kept = old.before;
      while (kept?.cut) kept = kept.before;
      if (kept && kept.now === null) return null;
      number = (kept?.now ?? old.first - 1) + 1;
    }
    now.set(item, number);
    old.now = number;
    old.counting = true;
    const insert = String(number).padStart(old.pad, '0');
    if (insert.length > old.digits.length) return null;
    if (insert !== old.digits)
      edits.push({ from: item.at, to: item.at + old.digits.length, insert, read: item.read });
  }
  return edits;
}

/**
 * `after` with the item that now opens its list numbered 1, where only that
 * makes it a list still: straight under a paragraph no other number does, so
 * deleting the first item turned the whole list into text.
 */
function reopened(after: string, lists: NumberedItem[][], left: ReadonlyMap<number, OldItem>) {
  const listed = new Set(lists.flat().map((item) => item.at));
  let text = after;
  for (const [at, old] of left) {
    if (listed.has(at) || old.first !== 1 || old.digits.length > 1 || !countsOn(old)) continue;
    let above = old.before;
    while (above?.cut) above = above.before;
    if (!above) text = `${text.slice(0, at)}1${text.slice(at + 1)}`;
  }
  return text;
}

/** Whether every comment is still on the words it was on: a new number can
 *  take away the text a comment quotes, or put a copy of it nearer. */
function commentsStay(after: string, edits: readonly Edit[]): boolean {
  if (!after.includes('<!--')) return true;
  const changes = ChangeSet.of([...edits], after.length);
  const now = commentAnchorRanges(apply(after, edits));
  return [...commentAnchorRanges(after)].every(([id, span]) => {
    const at = now.get(id);
    return at?.from === changes.mapPos(span.from, -1) && at.to === changes.mapPos(span.to, 1);
  });
}

function apply(text: string, edits: readonly NumberEdit[]): string {
  let out = '';
  let end = 0;
  for (const e of edits) {
    out += text.slice(end, e.from) + e.insert;
    end = e.to;
  }
  return out + text.slice(end);
}

/**
 * Deleting a numbered item numbers the ones below it on from the item above,
 * in the same change, so one undo brings all of it back. It left a gap in the
 * file (1, 3, 4), which the reading view hides and every other reader of the
 * file sees. An item is deleted when its whole marker goes, however that
 * happens: Backspace at the start of its text, a cut, or a selection across
 * it. Only the items that counted up from the deleted one are touched, so a
 * list written `1. 1. 1.` stays as it is, and so does whatever follows an
 * item that breaks the count. (Enter on an empty item takes its marker away
 * too; the markdown keymap numbers the rest itself.)
 *
 * A gap is harmless and a wrong number is not, so it is all or nothing: unless
 * every number is certain and the reading view, asked, shows the same page with
 * those numbers in it (`9.` for `10.` can turn what is nested in it into code),
 * the delete goes through by itself.
 */
export const renumberOnDelete = EditorState.transactionFilter.of((tr: Transaction) => {
  if (!tr.docChanged || !tr.isUserEvent('delete')) return tr;
  const start = tr.startState;
  const cuts: { from: number; to: number }[] = [];
  tr.changes.iterChanges((from, to) => {
    if (to > from) cuts.push({ from, to });
  });
  if (!cuts.some((c) => /\d[.)]/.test(start.sliceDoc(c.from, c.to)))) return tr;
  // The editor has drawn this text, so its parse is at hand; one cut short
  // could be missing items.
  const tree = ensureSyntaxTree(start, start.doc.length, 20);
  const left = tree && itemsLeft(start.doc.toString(), tree, tr.changes, cuts);
  if (!left) return tr;
  const after = tr.newDoc.toString();
  let plain = readLists(after);
  const open = reopened(after, plain.lists, left);
  if (open !== after) plain = readLists(open);
  const edits = countOn(plain.lists, left);
  if (!edits?.length) return tr;
  const inBody = edits.map((e) => ({ ...e, from: e.read, to: e.read + e.to - e.from }));
  if (!onlyNumbers(plain.body, plain.tree, inBody) || !commentsStay(after, edits)) return tr;
  return [
    tr,
    { changes: edits.map(({ from, to, insert }) => ({ from, to, insert })), sequential: true },
  ];
});
