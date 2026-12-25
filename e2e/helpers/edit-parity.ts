import type { Page } from '@playwright/test';

/**
 * Every word and image of the document as one of its two views draws it, so a
 * spec can say that the reading view and edit mode draw the same page. Wider
 * than layout-parity.ts, which follows blocks: this also catches a word drawn
 * in only one of the views (syntax that shows, an entity left as its source),
 * and text of another weight, size, colour or underline in the same place.
 */
export interface DrawnWord {
  text: string;
  top: number;
  left: number;
  /** The styles of its first and last letters, which can differ in a word
   *  that is partly bold. */
  style: string;
}

export interface DrawnPage {
  words: DrawnWord[];
  /** Images, rules and check boxes: kind, top, left, width, height. */
  boxes: [string, number, number, number, number][];
  height: number;
}

/** What the view under `root` draws, measured from the page's own corner. */
export async function drawnPage(page: Page, root: string): Promise<DrawnPage> {
  return page.evaluate((sel) => {
    const sheet = document.querySelector('[data-doc-page]')!;
    const base = sheet.getBoundingClientRect();
    const host = document.querySelector<HTMLElement>(sel)!;
    const display = new Map<Element, string>();
    const displayOf = (el: Element) => {
      let d = display.get(el);
      if (d === undefined) display.set(el, (d = getComputedStyle(el).display));
      return d;
    };
    // The block a text node's words belong to: one never runs into the next.
    const blockOf = (el: Element | null) => {
      while (el && el !== host && /^(inline|contents)/.test(displayOf(el))) el = el.parentElement;
      return el;
    };
    const styles = new Map<Element, string>();
    const styleOf = (el: Element) => {
      let out = styles.get(el);
      if (out !== undefined) return out;
      const cs = getComputedStyle(el);
      const lines: string[] = [];
      let behind = '';
      for (let e: Element | null = el; e && e !== host; e = e.parentElement) {
        const own = getComputedStyle(e);
        if (own.textDecorationLine !== 'none')
          lines.push(`${own.textDecorationLine} ${own.textDecorationColor}`);
        if (
          !behind &&
          /^inline/.test(own.display) &&
          !/(, 0\)|transparent)$/.test(own.backgroundColor)
        )
          behind = own.backgroundColor;
      }
      out = [
        cs.color,
        cs.fontWeight,
        cs.fontStyle,
        cs.fontFamily.split(',')[0],
        cs.fontSize,
        cs.letterSpacing,
        cs.fontVariantLigatures,
        lines.join('+'),
        behind,
      ].join(' | ');
      styles.set(el, out);
      return out;
    };
    // Drawn by the editor beside the text, with a counterpart the reading
    // view draws as a list marker, which is no text there.
    const beside = (el: Element | null) =>
      !!el?.closest('.cm-md-num, .cm-md-bullet, [aria-hidden="true"], button, svg, style');

    const words: DrawnWord[] = [];
    let word: (DrawnWord & { block: Element | null; last: Element }) | null = null;
    const end = () => {
      if (word) {
        const { text, top, left, style, last } = word;
        const closes = styleOf(last);
        words.push({ text, top, left, style: closes === style ? style : `${style} >> ${closes}` });
      }
      word = null;
    };
    const range = document.createRange();
    const walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n instanceof Element) {
        if (n.nodeName === 'BR') end();
        continue;
      }
      const el = n.parentElement!;
      const { visibility, color } = getComputedStyle(el);
      // Edit mode draws the fences of the frontmatter box in no ink.
      if (beside(el) || visibility === 'hidden' || /, 0\)$/.test(color)) continue;
      const block = blockOf(el);
      if (word && word.block !== block) end();
      const data = (n as Text).data;
      for (let i = 0; i < data.length; i++) {
        if (/\s/.test(data[i])) {
          end();
          continue;
        }
        if (!word) {
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          // The last box: WebKit gives a word that opens a wrapped row an
          // empty one at the end of the row above too.
          const r = [...range.getClientRects()].filter((b) => b.width && b.height).at(-1);
          if (!r) continue;
          word = {
            text: '',
            top: r.top - base.top,
            left: r.left - base.left,
            style: styleOf(el),
            block,
            last: el,
          };
        }
        word.text += data[i];
        word.last = el;
      }
    }
    end();
    const boxes = [
      ...host.querySelectorAll('img:not(.cm-widgetBuffer), hr, .cm-md-hr, input[type="checkbox"]'),
    ].map((el): DrawnPage['boxes'][number] => {
      const r = el.getBoundingClientRect();
      const kind = el.matches('img') ? 'image' : el.matches('input') ? 'check box' : 'rule';
      return [kind, r.top - base.top, r.left - base.left, r.width, r.height];
    });
    return { words, boxes, height: base.height };
  }, root);
}

/** Every difference between the two views, in words, or none. */
export function drawnDifferences(
  reading: DrawnPage,
  editing: DrawnPage,
  { left = 0.5 }: { left?: number } = {},
): string[] {
  const out: string[] = [];
  const far = (a: number, b: number, by: number) => Math.abs(a - b) > by;
  const spot = (o: { top: number; left: number }) => `${o.top.toFixed(2)}, ${o.left.toFixed(2)}`;
  const texts = (p: DrawnPage) => p.words.map((w) => w.text);
  const [r, e] = [texts(reading), texts(editing)];
  const at = r.findIndex((t, i) => t !== e[i]);
  const first = at < 0 && e.length > r.length ? r.length : at;
  if (first >= 0)
    out.push(
      `the words part at: reading "${r.slice(first, first + 6).join(' ')}", editing "${e.slice(first, first + 6).join(' ')}"`,
    );
  const same = first < 0 ? r.length : first;
  for (let i = 0; i < same; i++) {
    const [a, b] = [reading.words[i], editing.words[i]];
    if (far(a.top, b.top, 0.5) || far(a.left, b.left, left))
      out.push(`"${a.text}" moves: reading ${spot(a)}, editing ${spot(b)}`);
    if (a.style !== b.style) out.push(`"${a.text}" is styled ${a.style}, editing ${b.style}`);
  }
  if (reading.boxes.length !== editing.boxes.length)
    out.push(`${reading.boxes.length} images, rules and boxes, editing ${editing.boxes.length}`);
  else
    reading.boxes.forEach((a, i) => {
      const b = editing.boxes[i];
      if (a[0] !== b[0] || a.slice(1).some((n, k) => far(n as number, b[k + 1] as number, 1)))
        out.push(`${a[0]} ${i} is ${a.slice(1).join(', ')}, editing ${b.join(', ')}`);
    });
  if (far(reading.height, editing.height, 0.5))
    out.push(`the page is ${reading.height} tall, editing ${editing.height}`);
  return out;
}
