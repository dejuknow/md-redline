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
  tags: ReadonlyArray<Span>;
  /** The text that takes its look, or null for a tag on its own. */
  text: Span | null;
}

type Span = { from: number; to: number };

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

/** Whether an element can be in a line of text on the page. */
export const isTextTag = (tag: string): boolean => !NOT_TEXT.has(tag);

/** Elements with a look of their own on the page. */
const STYLED = new Set(
  'a b code del em i ins kbd mark q s samp strike strong sub sup tt var'.split(' '),
);

/** Elements that outlive the one they are in, and the paragraph, when nothing
 *  closes them (the HTML standard's formatting elements). */
const FORMATTING = new Set('a b big code em font i nobr s small strike strong tt u'.split(' '));

/** Elements drawn with something at each end (a box, quote marks), which the
 *  editor would draw at the ends of every line. */
const ENDED = new Set(['code', 'kbd', 'q']);

const VOID = new Set(['br', 'wbr']);

/** How deep elements may nest. CodeMirror draws one inside the other by
 *  recursion, and each closing tag looks for its own among the open ones. */
const MOST = 50;

const TAG = /^<(\/?)([a-z][a-z\d-]*)/i;

/**
 * The elements the tags of one block of text make, in order, or null when the
 * block is not one of text (NOT_TEXT), a tag in it runs over two lines, or
 * MOST of its elements are open at once.
 * `tags` are its HTML tags in order, an `<img>` left out: that one is drawn as
 * an image (inlineImages.ts). `doc` is the document they are in.
 */
export function elementsOf(doc: string, tags: ReadonlyArray<Span>): HtmlElement[] | null {
  const out: HtmlElement[] = [];
  const open: Array<Span & { tag: string }> = [];
  const alone = ({ from, to }: Span, tag: string) =>
    out.push({ name: 'Element', from, to, tag, tags: [{ from, to }], text: null });
  /** Ends `start` at `end`: at its own closing tag, or where another's ends it. */
  const close = (start: Span & { tag: string }, end: Span) => {
    const { from, tag } = start;
    if (ENDED.has(tag) && doc.slice(from, end.to).includes('\n')) return;
    out.push({
      name: 'Element',
      from,
      to: end.to,
      tag,
      tags: end.to > end.from ? [{ from, to: start.to }, end] : [{ from, to: start.to }],
      text: { from, to: end.to },
    });
  };
  for (const { from, to } of tags) {
    const source = doc.slice(from, to);
    // A plugin's decorations may not replace a line break.
    if (source.includes('\n')) return null;
    const m = TAG.exec(source);
    // A declaration or a processing instruction, which the page ends in
    // another place than markdown does.
    if (!m) return null;
    const tag = m[2].toLowerCase();
    if (NOT_TEXT.has(tag)) return null;
    if (VOID.has(tag)) alone({ from, to }, tag);
    else if (!m[1]) {
      if (open.push({ from, to, tag }) > MOST) return null;
    } else {
      const at = open.findLastIndex((o) => o.tag === tag);
      if (at < 0) {
        alone({ from, to }, '');
        continue;
      }
      // It ends the elements still open inside it, too.
      const [start, ...inner] = open.splice(at);
      close(start, { from, to });
      for (const o of inner)
        if (FORMATTING.has(o.tag)) open.push(o);
        else close(o, { from, to: from });
    }
  }
  // Never closed: one with a style is unfinished, and stays source.
  for (const o of open) if (!FORMATTING.has(o.tag) && !STYLED.has(o.tag)) alone(o, o.tag);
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
