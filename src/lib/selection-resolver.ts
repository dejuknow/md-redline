import type { SelectionInfo } from '../types';
import { buildRangeHtml } from './copy-selection-html';
import {
  EDITOR_MARGIN_MARK_SELECTOR,
  FOOTNOTE_EXTRAS_SELECTOR,
  collectVisibleTextNodes,
  getVisibleTextContent,
  getVisibleTextOffset,
} from './visible-text';

/**
 * The part of `range` that lies inside `containerEl`, or null if none of it
 * does.
 *
 * A drag that ends in the sheet's empty area below the text does not stop at
 * the last character: the browser carries the range's end into whatever layout
 * element the pointer was over, so its `commonAncestorContainer` is a wrapper
 * ABOVE the prose. Testing containment on that ancestor threw the entire
 * selection away, leaving the native highlight painted with no pill, no mark,
 * and a right-click that reached the browser's menu instead of the viewer's.
 * Clamping keeps what the reader actually selected inside the document and
 * drops the overshoot.
 */
export function clampToContainer(range: Range, containerEl: HTMLElement): Range | null {
  const bounds = containerEl.ownerDocument.createRange();
  bounds.selectNodeContents(containerEl);

  const clamped = range.cloneRange();
  const startsBefore = clamped.compareBoundaryPoints(Range.START_TO_START, bounds) < 0;
  const endsAfter = clamped.compareBoundaryPoints(Range.END_TO_END, bounds) > 0;
  // Clamp onto real text rather than onto the container's own boundary points.
  // getVisibleTextOffset walks text nodes and returns the container's total
  // length when it never meets the node it was handed, so a boundary resolving
  // to a childless first block (a leading rule or image) reported the END of
  // the document as this selection's offset, and anchor disambiguation then had
  // the wrong hint entirely.
  const texts = startsBefore || endsAfter ? collectVisibleTextNodes(containerEl) : [];
  if (startsBefore) {
    const first = texts[0];
    if (first) clamped.setStart(first, 0);
    else clamped.setStart(bounds.startContainer, bounds.startOffset);
  }
  if (endsAfter) {
    const last = texts[texts.length - 1];
    if (last) clamped.setEnd(last, last.textContent?.length ?? 0);
    else clamped.setEnd(bounds.endContainer, bounds.endOffset);
  }
  // A selection entirely outside the container clamps to nothing, which is the
  // case the old containment check was right about.
  return clamped.collapsed ? null : clamped;
}

/** How much of the page a selection reads on each side of its words, as context. */
export const SELECTION_CONTEXT_LENGTH = 40;

/**
 * The text of `range` without the live editor's margin marks (`shown`), and
 * without its footnotes' marks either (`text`), or null when the range holds no
 * margin mark. A whole-line selection in edit mode (a triple-click)
 * takes in the heading's hashes or the bullet's dash drawn in the margin, and
 * both the browser's strings keep them: an anchor of "#Title" is in neither
 * the rendered view nor the file. The strut that spaces a loose list item goes
 * with them: its zero-width space is not in the file. Editor lines join with a
 * single newline, the way Selection.toString reports them.
 */
function textWithoutMarginMarks(range: Range): { shown: string; text: string } | null {
  const fragment = range.cloneContents();
  const marks = fragment.querySelectorAll(EDITOR_MARGIN_MARK_SELECTOR);
  if (marks.length === 0) return null;
  marks.forEach((mark) => mark.remove());
  const read = () => {
    const lines = fragment.querySelectorAll('.cm-line');
    if (lines.length === 0) return fragment.textContent ?? '';
    return Array.from(lines, (line) => line.textContent ?? '').join('\n');
  };
  const shown = read();
  fragment.querySelectorAll(FOOTNOTE_EXTRAS_SELECTOR).forEach((extra) => extra.remove());
  return { shown, text: read() };
}

/**
 * `text`, which is what the browser reads `range` as, without what footnotes
 * show in it (FOOTNOTE_EXTRAS_SELECTOR), which is not the document's words. They are told by how
 * many letters come before them: `text` has the same letters as the range, in
 * the same order, and only its line breaks and spaces are its own.
 */
function withoutFootnoteExtras(text: string, range: Range, containerEl: HTMLElement): string {
  const extras = Array.from(containerEl.querySelectorAll(FOOTNOTE_EXTRAS_SELECTOR)).filter((el) =>
    range.intersectsNode(el),
  );
  if (extras.length === 0) return text;
  const letters = (r: Range) => r.toString().replace(/\s+/g, '').length;
  const before = range.cloneRange();
  let count = 0;
  const gone = extras.map((el) => {
    const extra = range.cloneRange();
    if (!el.contains(range.startContainer)) extra.setStart(el, 0);
    if (!el.contains(range.endContainer)) extra.setEnd(el, el.childNodes.length);
    before.setEnd(extra.startContainer, extra.startOffset);
    const from = count + letters(before);
    count = from + letters(extra);
    before.setStart(extra.endContainer, extra.endOffset);
    return { from, to: count };
  });
  let seen = 0;
  let next = 0;
  return text
    .replace(/\S/g, (letter) => {
      const at = seen++;
      while (next < gone.length && at >= gone[next].to) next++;
      return next < gone.length && at >= gone[next].from ? '' : letter;
    })
    .replace(/\n{3,}/g, '\n\n');
}

/** How much of the selected text is what the diff shows as deleted: undefined for none. */
function deletedPart(range: Range, containerEl: HTMLElement): SelectionInfo['deleted'] {
  // The mark no document can carry itself. The editor's deleted lines have none:
  // they can't be selected, only passed over.
  const removed = containerEl.querySelectorAll('[data-diff-part="removed"]');
  const letters = (r: Range) => r.toString().replace(/\s+/g, '').length;
  let gone = 0;
  for (const el of removed) {
    if (!range.intersectsNode(el)) continue;
    const part = range.cloneRange();
    if (!el.contains(range.startContainer)) part.setStart(el, 0);
    if (!el.contains(range.endContainer)) part.setEnd(el, el.childNodes.length);
    gone += letters(part);
  }
  if (gone === 0) return undefined;
  return gone >= letters(range) ? 'all' : 'part';
}

export function resolveSelection(containerEl: HTMLElement): SelectionInfo | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;

  const range = clampToContainer(sel.getRangeAt(0), containerEl);
  if (!range) return null;

  // `Selection.toString()` reports block boundaries, so two paragraphs come
  // back separated by a blank line; `Range.toString()` runs them together.
  // That string is the comment's stored anchor and the text/plain clipboard
  // flavour, and in markdown a single newline is a soft break, so the blank
  // line is the difference between pasting two paragraphs and pasting one.
  //
  // Prefer the selection's own string whenever the clamp only dropped empty
  // layout space, which is the whitespace-release case it exists for. When the
  // clamp removed actual content, the drag ran into another surface and the
  // clamped text is the honest answer.
  // Compared without whitespace, since the whole difference between the two is
  // whitespace: same characters means the clamp dropped nothing that matters.
  const squash = (t: string) => t.replace(/\s+/g, '');
  const selectionText = sel.toString();
  const clampedText = range.toString();
  const inEditor = textWithoutMarginMarks(range);
  const shown =
    inEditor?.shown ??
    (squash(selectionText) === squash(clampedText) ? selectionText : clampedText);
  const rawText = inEditor?.text ?? withoutFootnoteExtras(shown, range, containerEl);
  const text = rawText.trim();
  if (!text || text.length < 2) return null;

  // Get surrounding context from the rendered text
  const fullText = getVisibleTextContent(containerEl);
  const selStart = getVisibleTextOffset(containerEl, range.startContainer, range.startOffset);

  // Adjust for leading whitespace that trim() removed so context windows
  // align with the trimmed anchor text, not the raw selection boundaries.
  const leadingTrim = rawText.length - rawText.trimStart().length;
  const adjustedStart = selStart + leadingTrim;
  const selEnd = adjustedStart + text.length;

  const contextBefore = fullText.slice(
    Math.max(0, adjustedStart - SELECTION_CONTEXT_LENGTH),
    adjustedStart,
  );
  const contextAfter = fullText.slice(selEnd, selEnd + SELECTION_CONTEXT_LENGTH);

  const rect = range.getBoundingClientRect();
  const deleted = deletedPart(range, containerEl);

  return {
    text,
    ...(rawText === shown ? {} : { shown: shown.trim() }),
    html: buildRangeHtml(range, containerEl) ?? undefined,
    rect,
    contextBefore,
    contextAfter,
    offset: adjustedStart,
    ...(deleted ? { deleted } : {}),
  };
}
