import { stripInlineFormatting } from './comment-parser';
import { highlightRegistry as registry } from './highlight-registry';
import { revealSideways } from './smooth-scroll';

const HIGHLIGHT_NAME = 'focus-cite';

/**
 * First occurrence of each needle in the root's text, as a DOM Range that
 * may span inline elements. Whitespace is compared as written; the anchors
 * come from the same clean markdown the renderer used, so runs of spaces
 * survive the round trip in prose.
 */
export function findTextRanges(root: HTMLElement, needles: readonly string[]): Array<Range | null> {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let text = '';
  const starts: number[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push(n as Text);
    starts.push(text.length);
    text += (n as Text).data;
  }
  const locate = (offset: number): [Text, number] => {
    let i = starts.findIndex((s, k) => offset < s + nodes[k].data.length);
    if (i < 0) i = nodes.length - 1;
    return [nodes[i], offset - starts[i]];
  };
  return needles.map((needle) => {
    if (needle.length === 0 || nodes.length === 0) return null;
    // Cites may be written as markdown (`**bold**`) while the rendered text
    // has no markers, so fall back to the stripped form.
    let hit = needle;
    let at = text.indexOf(hit);
    if (at < 0) {
      hit = stripInlineFormatting(needle).plain;
      at = hit.length > 0 ? text.indexOf(hit) : -1;
    }
    if (at < 0) return null;
    const range = document.createRange();
    const [sn, so] = locate(at);
    const [en, eo] = locate(at + hit.length - 1);
    range.setStart(sn, so);
    range.setEnd(en, eo + 1);
    return range;
  });
}

/** Paint the cited passages (where the browser supports it) and offer jumps. */
export function paintCites(root: HTMLElement, needles: readonly string[]) {
  const ranges = findTextRanges(root, needles);
  const reg = registry();
  const found = ranges.filter((r): r is Range => r !== null);
  if (reg && found.length > 0) reg.highlights.set(HIGHLIGHT_NAME, new reg.Highlight(...found));
  return {
    ranges,
    jumpTo(i: number) {
      const r = ranges[i];
      if (!r) return;
      const start = r.startContainer;
      const el = start instanceof Element ? start : start.parentElement;
      if (!el) return;
      revealSideways(el, root.closest('.overflow-y-auto'));
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    },
    clear() {
      reg?.highlights.delete(HIGHLIGHT_NAME);
    },
  };
}
