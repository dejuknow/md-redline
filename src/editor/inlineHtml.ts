import type { Decoration as Deco } from '@codemirror/view';
import { Decoration } from '@codemirror/view';

/**
 * HTML tags in a line of text, drawn as the reading view draws them: the
 * element's style on its text and the tags hidden, until the selection
 * touches the element. A tag the page has no element for (`<name>`, a
 * placeholder) shows nothing there, and so nothing here.
 */
export interface HtmlElement {
  name: 'Element';
  /** What reveals its tags: the whole element, or the one tag of a pair that
   *  is not there. */
  from: number;
  to: number;
  /** The element's name, in lower case. */
  tag: string;
  tags: ReadonlyArray<{ from: number; to: number }>;
}

/**
 * Elements the HTML parser moves, drops or reads the insides of in ways of
 * its own: blocks, tables, forms, raw text. A paragraph with one of these in
 * it is not one line of text on the page, and keeps its source.
 */
const NOT_TEXT = new Set(
  (
    'address applet area article aside base basefont bgsound blockquote body button caption center ' +
    'col colgroup dd details dialog dir div dl dt embed fieldset figcaption figure footer form ' +
    'frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe image input keygen legend ' +
    'li link listing main marquee math menu meta nav noembed noframes noscript object ol optgroup ' +
    'option p param picture plaintext pre rb rp rt rtc ruby script search section select source ' +
    'style summary svg table tbody td template textarea tfoot th thead title tr track ul video xmp'
  ).split(' '),
);

/** Elements with a look of their own on the page. */
const STYLED = new Set(
  'a b code del em i ins kbd mark q s samp strike strong sub sup tt var'.split(' '),
);

/** Elements whose style carries on past the paragraph when nothing closes
 *  them (the HTML standard's formatting elements). */
const FORMATTING = new Set('a b big code em font i nobr s small strike strong tt u'.split(' '));

const VOID = new Set(['br', 'wbr']);

const TAG = /^<(\/?)([a-z][a-z\d-]*)/i;

/**
 * The elements the tags of one block of text make, in order, or null when the
 * block is not one of text (NOT_TEXT) or a tag in it runs over two lines. `tags` are its HTML tags in order, an
 * `<img>` left out: that one is drawn as an image (inlineImages.ts).
 */
export function elementsOf(
  tags: ReadonlyArray<{ from: number; to: number; source: string }>,
): HtmlElement[] | null {
  const out: HtmlElement[] = [];
  const open: Array<{ from: number; to: number; tag: string }> = [];
  const alone = (t: { from: number; to: number }, tag: string) =>
    out.push({ name: 'Element', from: t.from, to: t.to, tag, tags: [{ from: t.from, to: t.to }] });
  for (const { from, to, source } of tags) {
    const m = TAG.exec(source);
    // A declaration or processing instruction: nothing on the page.
    if (!m) {
      alone({ from, to }, '');
      continue;
    }
    const tag = m[2].toLowerCase();
    if (NOT_TEXT.has(tag)) return null;
    // A plugin's decorations may not replace a line break.
    if (source.includes('\n')) return null;
    if (VOID.has(tag)) alone({ from, to }, tag);
    else if (!m[1]) open.push({ from, to, tag });
    else {
      let at = open.length - 1;
      while (at >= 0 && open[at].tag !== tag) at--;
      if (at < 0) alone({ from, to }, '');
      else {
        const [start] = open.splice(at, 1);
        out.push({
          name: 'Element',
          from: start.from,
          to,
          tag,
          tags: [
            { from: start.from, to: start.to },
            { from, to },
          ],
        });
      }
    }
  }
  // Never closed: one with a style is unfinished, and stays source.
  for (const { from, to, tag } of open) if (!FORMATTING.has(tag)) alone({ from, to }, tag);
  return out.sort((a, b) => a.from - b.from);
}

const styles = new Map<string, Deco>();

/** The mark that gives an element's text its look, with the page's own
 *  element so that the page's own styles apply, or null for one without. */
export function elementStyle(tag: string): Deco | null {
  if (!STYLED.has(tag)) return null;
  let deco = styles.get(tag);
  if (!deco) styles.set(tag, (deco = Decoration.mark({ tagName: tag, class: 'cm-md-html' })));
  return deco;
}
