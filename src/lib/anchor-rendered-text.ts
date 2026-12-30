import { renderMarkdown } from '../markdown/pipeline';

/**
 * What can stand in an anchor that quotes blocks as source and that the page
 * draws without it: a table's pipes and divider row, a rule, an image. Any
 * other anchor is read well enough by stripAnchorFormatting.
 */
const DRAWN_BLOCK = /\||!\[|^[ \t>]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/m;
/** A table's divider row, as GFM reads one with at least one pipe. */
const DIVIDER_ROW = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** The pipes that part cells: an escaped one is text. */
const cellPipes = (line: string) => line.replace(/\\./g, '').split('|').length - 1;

/**
 * `source` with each run of table rows made a table of its own: a blank head
 * and divider in front, wide enough for its widest row, and every line of the
 * run a row under them. A selection that starts inside a table covers rows
 * without their head, or a part of the head that no longer fits its divider,
 * and neither is a table on its own. The rows' quote markers go too, since the
 * line a selection starts in has lost its own.
 */
function withTableHeads(source: string): string {
  const out: string[] = [];
  let rows: string[] = [];
  const flush = () => {
    if (rows.length === 0) return;
    const columns = Math.max(...rows.map(cellPipes)) + 1;
    out.push('', `|${' |'.repeat(columns)}`, `|${' - |'.repeat(columns)}`);
    const divider = rows.findIndex((row) => DIVIDER_ROW.test(row));
    // Any later one is a row whose cells hold dashes.
    out.push(...rows.filter((_, i) => i !== divider || divider > 1), '');
    rows = [];
  };
  for (const line of source.split('\n')) {
    if (cellPipes(line) > 0) {
      rows.push(line.replace(/^[ \t>]+/, ''));
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join('\n');
}

function drawnText(source: string): string {
  const page = new DOMParser().parseFromString(
    renderMarkdown(source, undefined, { allowFrontmatter: false }),
    'text/html',
  );
  return page.body.textContent?.trim() ?? '';
}

// A comment whose text is gone asks again on every paint.
const memo = new Map<string, readonly string[]>();
const MEMO_SIZE = 1000;

/**
 * What the page shows for an anchor that quotes markdown blocks, best reading
 * first, or nothing when it quotes none (#471). A selection across a table made
 * in edit mode is saved as the source it covers, `| a | b |` and `| - | - |`
 * included; the page has only the cells' text. Read off the renderer, so
 * whatever it draws from that source is what comes back. Cells and blocks are
 * separated by whitespace, which the caller's flexible search matches loosely.
 */
export function renderedAnchorTexts(anchor: string): readonly string[] {
  if (!DRAWN_BLOCK.test(anchor)) return [];
  const known = memo.get(anchor);
  if (known) return known;
  const sources = new Set([anchor, withTableHeads(anchor)]);
  const texts = [...new Set([...sources].map(drawnText))].filter((t) => t !== '' && t !== anchor);
  if (memo.size >= MEMO_SIZE) memo.delete(memo.keys().next().value as string);
  memo.set(anchor, texts);
  return texts;
}
