import type { DelimiterType, InlineContext, MarkdownConfig } from '@lezer/markdown';

/**
 * Inline syntax the reading view's parser takes and @lezer/markdown does not:
 * one tilde around struck text (and no more than two), an address whose host
 * has no dot (`http://localhost:3000`) or whose query comes straight after its
 * host, a comment with nothing in it or with `--` in it, and a link with
 * brackets in its text (`[[1]](url)`). Each gives the node lezer already has
 * for the construct, so everything that reads the parse (decorations,
 * commands, links) sees nothing new.
 */
export const readingSyntax: MarkdownConfig = {
  parseInline: [
    { name: 'Tildes', parse: tildes, before: 'Strikethrough' },
    { name: 'PlainAddress', parse: plainAddress, before: 'Autolink' },
    { name: 'AnyComment', parse: anyComment, before: 'HTMLTag' },
    { name: 'BracketedLink', parse: bracketedLink, before: 'Link' },
  ],
};

const TILDE = '~'.charCodeAt(0);
const SPACE = /\s|^$/;
const PUNCTUATION = /[\p{P}\p{S}]/u;

/** Pairs with another single tilde only, as a double one with a double. */
const singleTildeDelim: DelimiterType = { resolve: 'Strikethrough', mark: 'StrikethroughMark' };

function tildes(cx: InlineContext, next: number, pos: number): number {
  if (next !== TILDE) return -1;
  let end = pos + 1;
  while (cx.char(end) === TILDE) end++;
  // Two are lezer's; three or more are text, which it would take two of.
  if (end - pos > 1) return end - pos === 2 ? -1 : end;
  const before = cx.slice(pos - 1, pos);
  const after = cx.slice(pos + 1, pos + 2);
  const [spaceBefore, spaceAfter] = [SPACE.test(before), SPACE.test(after)];
  const [markBefore, markAfter] = [PUNCTUATION.test(before), PUNCTUATION.test(after)];
  return cx.addDelimiter(
    singleTildeDelim,
    pos,
    pos + 1,
    !spaceAfter && (!markAfter || spaceBefore || markBefore),
    !spaceBefore && (!markBefore || spaceAfter || markAfter),
  );
}

const PROTOCOL = /https?:\/\//iy;
/** What ends an address rather than belonging to it: punctuation, and a
 *  character reference, up to a space, a `<` or the end of the text. */
const TRAIL = /(?:[!"'),*.:;?_~]|&[a-z]+;|\])*?(?:\](?=[([])|(?=[\s<]|$))/iy;

/** The end of the address whose host starts at `from`, or -1: the rules of
 *  micromark-extension-gfm-autolink-literal, which the reading view uses. */
export function addressEnd(text: string, from: number): number {
  const trailAt = (at: number) => {
    TRAIL.lastIndex = at;
    return TRAIL.test(text);
  };
  if (from >= text.length || SPACE.test(text[from]) || PUNCTUATION.test(text[from])) return -1;
  let at = from;
  for (; at < text.length; at++) {
    const ch = text[at];
    if (ch === '.' || ch === '_') {
      if (trailAt(at)) break;
    } else if (ch !== '-' && (SPACE.test(ch) || PUNCTUATION.test(ch))) break;
  }
  if (text.slice(from, at).split('.').slice(-2).join('').includes('_')) return -1;
  let open = 0;
  let closed = 0;
  for (; at < text.length; at++) {
    const ch = text[at];
    if (SPACE.test(ch)) break;
    if (ch === '(') open++;
    else if (ch === ')' && closed < open) closed++;
    else if (/[!"&'),*.:;<?\]_~]/.test(ch)) {
      if (trailAt(at)) break;
      if (ch === ')') closed++;
    }
  }
  return at;
}

/** An address past an open bracket, which the reading view finds in the text
 *  itself, by a rule of its own (mdast-util-gfm-autolink-literal): its host
 *  needs a dot, and it runs on to a space, less what trails it. The bracket
 *  may yet close as a link, so it ends the address too. */
function bracketedAddressEnd(text: string, from: number): number {
  const m = /^([-.\w]+)[^ \t\r\n\]]*/.exec(text.slice(from));
  if (!m || !/\.[^._]*[a-z\d][^._]*$/i.test(m[1]) || /_[^.]*\.[^.]*$/.test(m[1])) return -1;
  let end = m[0].replace(/[!"&'),.:;<>?\]}]+$/, '').length;
  const closers = (part: string, ch: string) => part.split(ch).length - 1;
  let trail = m[0].slice(end);
  for (let at = trail.indexOf(')'); at >= 0; at = trail.indexOf(')')) {
    const url = m[0].slice(0, end);
    if (closers(url, '(') <= closers(url, ')')) break;
    end += at + 1;
    trail = trail.slice(at + 1);
  }
  return from + end;
}

function plainAddress(cx: InlineContext, next: number, pos: number): number {
  if ((next | 32) !== 104 /* h */) return -1;
  const at = pos - cx.offset;
  if (at && /[a-z]/i.test(cx.text[at - 1])) return -1;
  PROTOCOL.lastIndex = at;
  const protocol = PROTOCOL.exec(cx.text);
  if (!protocol) return -1;
  const host = at + protocol[0].length;
  const end = cx.hasOpenLink ? bracketedAddressEnd(cx.text, host) : addressEnd(cx.text, host);
  return end < 0 ? -1 : cx.addElement(cx.elt('URL', pos, end + cx.offset));
}

function anyComment(cx: InlineContext, next: number, pos: number): number {
  if (next !== 60 /* < */ || cx.slice(pos, pos + 4) !== '<!--') return -1;
  // One can end within its own opening: `<!-->` and `<!--->`.
  const opening = /^-?>/.exec(cx.slice(pos + 4, pos + 6))?.[0].length;
  if (opening) return cx.addElement(cx.elt('Comment', pos, pos + 4 + opening));
  const end = cx.text.indexOf('-->', pos + 4 - cx.offset);
  return end < 0 ? -1 : cx.addElement(cx.elt('Comment', pos, end + 3 + cx.offset));
}

/** An inline link's address and title, from its `(`; either may be left out. */
const RESOURCE =
  /\(\s*(<[^<>\n]*>|(?!<)(?:[^\s()\\]|\\.|\\|\([^\s()]*\))+)?(?:\s*(?<=[\s(])("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?\s*\)/sy;

/**
 * A link whose text holds brackets of its own. Lezer makes a link of the
 * inner pair, which rules out one around it; to the reading view the inner
 * pair is a link only where the document defines its label. That is not known
 * here, so both are made links, and isUndefinedReference (linkRefs.ts) settles
 * which one is. Left to lezer when the inner pair is a full link, or the text
 * holds code, whose brackets do not count.
 */
function bracketedLink(cx: InlineContext, next: number, pos: number): number {
  if (next !== 91 /* [ */) return -1;
  const { text, offset } = cx;
  const from = pos - offset;
  let depth = 0;
  let nested = false;
  let close = -1;
  for (let at = from; at < text.length; at++) {
    const ch = text[at];
    if (ch === '`' || ch === '<') return -1;
    if (ch === '\\') at++;
    else if (ch === '[') {
      if (++depth > 1) nested = true;
    } else if (ch === ']') {
      if (--depth === 0) {
        close = at;
        break;
      }
      if (/[([]/.test(text[at + 1] ?? '')) return -1;
    }
  }
  if (close < 0 || !nested) return -1;
  RESOURCE.lastIndex = close + 1;
  const m = RESOURCE.exec(text);
  if (!m) return -1;
  const mark = (at: number) => cx.elt('LinkMark', offset + at, offset + at + 1);
  const end = close + 1 + m[0].length;
  // A part of the resource, found from its end: the title is the last of it.
  const part = (name: string, source: string | undefined, before: number) => {
    if (!source) return [];
    const at = offset + text.lastIndexOf(source, before - source.length);
    return [cx.elt(name, at, at + source.length)];
  };
  const title = part('LinkTitle', m[2], end - 1);
  return cx.addElement(
    cx.elt('Link', pos, offset + end, [
      mark(from),
      ...cx.parser.parseInline(text.slice(from + 1, close), pos + 1),
      mark(close),
      mark(close + 1),
      ...part('URL', m[1], m[2] ? title[0].from - offset : end - 1),
      ...title,
      mark(end - 1),
    ]),
  );
}
