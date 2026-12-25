import type { DelimiterType, InlineContext, MarkdownConfig } from '@lezer/markdown';

/**
 * Inline syntax the reading view's parser takes and @lezer/markdown does not:
 * one tilde around struck text (and no more than two), an address whose host
 * has no dot (`http://localhost:3000`) or whose query comes straight after its
 * host, a comment with nothing in it or with `--` in it, and a link with
 * brackets in its text (`[[1]](url)`). And one it takes for a tag that is not:
 * `x < y and z > w`, `<order_id>`. Each gives the node lezer already has
 * for the construct, so everything that reads the parse (decorations,
 * commands, links) sees nothing new.
 */
export const readingSyntax: MarkdownConfig = {
  parseInline: [
    { name: 'Tildes', parse: tildes, before: 'Strikethrough' },
    { name: 'PlainAddress', parse: plainAddress, before: 'Autolink' },
    { name: 'NoTag', parse: noTag, before: 'HTMLTag' },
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

/** What the reading view's parser takes for a tag, or may take for an address
 *  in angle brackets. (Its white space is a space, a tab and a line break, not
 *  a non-breaking space; and an unquoted value ends at a slash, so
 *  `<a href=https://a.b>` is text to it.) */
const BRACKETED = new RegExp(
  '<(?:!--' +
    '|/[a-z][a-z\\d-]*[ \\t\\n]*>' +
    '|[a-z][a-z\\d-]*(?:[ \\t\\n]+[a-z_:][\\w.:-]*' +
    `(?:[ \\t\\n]*=[ \\t\\n]*(?:[^ \\t\\n"'=<>\`][^ \\t\\n"'=<>\`/]*|'[^']*'|"[^"]*"))?)*` +
    '[ \\t\\n]*/?>' +
    '|[a-z][a-z\\d+.-]+:[^\\s<>]*>' +
    '|[^\\s<>@]+@[^\\s<>]+>)',
  'iy',
);

/** A declaration, a processing instruction and a CDATA section. */
const DECLARED = /<(?:![a-z][^>]*>|\?[^]*?\?>|!\[CDATA\[[^]*?\]\]>)/iy;

/** A `<` that opens none of those is text. Lezer also takes a tag with a space
 *  before its name (`x < y and z > w`) or an underscore in it. */
function noTag(cx: InlineContext, next: number, pos: number): number {
  if (next !== 60 /* < */) return -1;
  BRACKETED.lastIndex = DECLARED.lastIndex = pos - cx.offset;
  if (BRACKETED.test(cx.text)) return -1;
  return DECLARED.test(cx.text)
    ? cx.addElement(cx.elt('ProcessingInstruction', pos, DECLARED.lastIndex + cx.offset))
    : pos + 1;
}

function anyComment(cx: InlineContext, next: number, pos: number): number {
  if (next !== 60 /* < */ || cx.slice(pos, pos + 4) !== '<!--') return -1;
  // One can end within its own opening: `<!-->` and `<!--->`.
  const opening = /^-?>/.exec(cx.slice(pos + 4, pos + 6))?.[0].length;
  if (opening) return cx.addElement(cx.elt('Comment', pos, pos + 4 + opening));
  const end = cx.text.indexOf('-->', pos + 4 - cx.offset);
  return end < 0 ? -1 : cx.addElement(cx.elt('Comment', pos, end + 3 + cx.offset));
}

interface Resource {
  url: { from: number; to: number } | null;
  title: { from: number; to: number } | null;
  /** Past its `)`. */
  end: number;
}

/**
 * An inline link's address and title, from its `(` at `open`; either may be
 * left out. Read a character at a time: a pattern for the escapes and nested
 * parentheses can take time without end over a link that is not finished.
 */
export function resourceAt(text: string, open: number): Resource | null {
  if (text[open] !== '(') return null;
  const space = (at: number) => {
    while (at < text.length && /[ \t\r\n]/.test(text[at])) at++;
    return at;
  };
  const from = space(open + 1);
  let at = from;
  let url: Resource['url'] = null;
  if (text[at] === '<') {
    for (at++; text[at] !== '>'; at++) {
      if (at >= text.length || text[at] === '\n' || text[at] === '<') return null;
      if (text[at] === '\\') at++;
    }
    at++;
    url = { from, to: at };
  } else {
    let depth = 0;
    for (; at < text.length && !/[\s\p{Cc}]/u.test(text[at]); at++) {
      const ch = text[at];
      if (ch === '\\' && /[!-/:-@[-`{-~]/.test(text[at + 1] ?? '')) at++;
      else if (ch === '(') {
        // micromark's limit, too.
        if (++depth > 32) return null;
      } else if (ch === ')' && --depth < 0) break;
    }
    if (depth > 0) return null;
    if (at > from) url = { from, to: at };
  }
  let title: Resource['title'] = null;
  const start = space(at);
  const close = url && start > at && { '"': '"', "'": "'", '(': ')' }[text[start]];
  if (close) {
    let end = start + 1;
    for (; end < text.length && text[end] !== close; end++) {
      if (text[end] === '\\') end++;
      else if (close === ')' && text[end] === '(') return null;
    }
    if (end >= text.length) return null;
    title = { from: start, to: end + 1 };
  }
  const end = space(title ? title.to : at);
  return text[end] === ')' ? { url, title, end: end + 1 } : null;
}

/** How much text is searched for the end of a link's. */
const LINK_TEXT = 2000;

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
  const limit = Math.min(text.length, from + LINK_TEXT);
  const open: number[] = [];
  let nested = false;
  let close = -1;
  for (let at = from; at < limit && close < 0; at++) {
    const ch = text[at];
    if (ch === '`' || ch === '<') return -1;
    if (ch === '\\') at++;
    else if (ch === '[') {
      nested ||= open.length > 0;
      open.push(at);
    } else if (ch === ']') {
      const start = open.pop()!;
      if (!open.length) close = at;
      // An image is no link, and may sit in one's text.
      else if (text[start - 1] !== '!' && resourceAt(text, at + 1)) return -1;
    }
  }
  const resource = close < 0 || !nested ? null : resourceAt(text, close + 1);
  if (!resource) return -1;
  const { url, title, end } = resource;
  const part = (name: string, at: { from: number; to: number } | null) =>
    at ? [cx.elt(name, offset + at.from, offset + at.to)] : [];
  const mark = (at: number) => cx.elt('LinkMark', offset + at, offset + at + 1);
  return cx.addElement(
    cx.elt('Link', pos, offset + end, [
      mark(from),
      ...cx.parser.parseInline(text.slice(from + 1, close), pos + 1),
      mark(close),
      mark(close + 1),
      ...part('URL', url),
      ...part('LinkTitle', title),
      mark(end - 1),
    ]),
  );
}
