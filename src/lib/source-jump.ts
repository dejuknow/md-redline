/**
 * Links to local files in rendered markdown, and landing one that names a
 * source line (`notes.md:120`, `#L120`) or a heading on the text it means.
 */

import { getFrontmatterRange, rawToCleanOffset } from './comment-parser';
import { slugify } from './heading-slugs';

/** Where in a linked Markdown file a link points: a 1-based source line
 *  (`notes.md:12`, `#L12`) or a heading id (`#setup`). */
export interface LocalLinkTarget {
  line?: number;
  fragment?: string;
}

export interface LocalLinkHandlers {
  /** A link to a Markdown file, with the place in it the link names, if any. */
  onLocalLinkClick?: (path: string, target: LocalLinkTarget) => void;
  /** A link to a local path no tab can open (a script, an image, a folder). */
  onUnsupportedLocalLink?: (path: string) => void;
  /** A link to a place in the document itself (`#setup`), with its fragment.
   *  Returns whether it took the link; one it does not take (or every such
   *  link, without the handler) is scrolled to as the browser would, by id or
   *  name (findFragmentTarget), without the browser's history entry. */
  onFragmentLinkClick?: (fragment: string) => boolean;
}

/**
 * Handles a click on a link rewriteLocalUrls marked as local, for any view
 * that shows rendered markdown, and on a link to a place in the document
 * itself when the view takes those. Returns whether it was one: the caller
 * then skips its own click handling. The link's own href is suppressed.
 */
export function handleLocalLinkClick(
  e: {
    target: EventTarget | null;
    preventDefault: () => void;
    defaultPrevented?: boolean;
    button?: number;
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
  },
  { onLocalLinkClick, onUnsupportedLocalLink, onFragmentLinkClick }: LocalLinkHandlers,
): boolean {
  if (!(e.target instanceof Element)) return false;
  // Only a plain click on a same-window link: a modified click (open in a new
  // tab or window) and an explicit target keep what the browser does.
  const plainClick =
    !e.defaultPrevented &&
    (e.button ?? 0) === 0 &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey;
  if (plainClick) {
    const inPage = e.target.closest<HTMLAnchorElement>('a[href^="#"]');
    const fragment = inPage?.getAttribute('href')?.slice(1);
    const sameWindow = !inPage?.target || inPage.target === '_self';
    if (
      inPage &&
      fragment &&
      sameWindow &&
      !inPage.dataset.mdrLocalMd &&
      !inPage.dataset.mdrLocalOther
    ) {
      // Never the browser's: its own fragment navigation adds a history entry
      // Back and Forward did not make (useNavHistory). What the handler does
      // not take, the page scrolls to itself.
      e.preventDefault();
      if (!onFragmentLinkClick?.(fragment)) {
        findFragmentTarget(e.target.ownerDocument, fragment)?.scrollIntoView({ block: 'start' });
      }
      return true;
    }
  }
  const link = e.target.closest<HTMLAnchorElement>('a[data-mdr-local-md], a[data-mdr-local-other]');
  if (!link) return false;
  e.preventDefault();
  const path = link.dataset.mdrLocalMd;
  if (path) {
    const line = Number(link.dataset.mdrLine);
    onLocalLinkClick?.(path, {
      line: Number.isSafeInteger(line) && line >= 1 ? line : undefined,
      fragment: link.dataset.mdrFragment,
    });
  } else if (link.dataset.mdrLocalOther) {
    onUnsupportedLocalLink?.(link.dataset.mdrLocalOther);
  }
  return true;
}

/**
 * The element a same-document fragment names, as the browser finds it: by id,
 * else by name (a raw-HTML `<a name>` anchor). Decoded first; a malformed
 * escape is matched as written.
 */
export function findFragmentTarget(doc: Document, fragment: string): Element | null {
  let decoded = fragment;
  try {
    decoded = decodeURIComponent(fragment);
  } catch {
    /* matched as written */
  }
  return doc.getElementById(decoded) ?? doc.getElementsByName(decoded)[0] ?? null;
}

/**
 * Offset of the start of 1-based `line` in `text`. A line past the end lands
 * on the last line, so a link into a document that has since shrunk still
 * goes as far as it can.
 */
export function lineStartOffset(text: string, line: number): number {
  let offset = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf('\n', offset);
    if (next < 0) break;
    offset = next + 1;
  }
  return offset;
}

/**
 * The rendered block that holds `offset` in the marker-free text, read from
 * the `data-src-start` / `data-src-end` spans the pipeline writes (or the
 * `data-jump-*` range a rendered diagram keeps for jumps alone): the
 * innermost block that contains it, else (a blank line between blocks) the
 * next block, else the last. A gap inside a block (between two list items)
 * lands on the next block inside it. Null when the view has no annotated
 * blocks.
 */
export function findBlockAtOffset(container: ParentNode, offset: number): HTMLElement | null {
  let containing: HTMLElement | null = null;
  let containingStart = -1;
  let next: HTMLElement | null = null;
  let last: HTMLElement | null = null;
  const spans = container.querySelectorAll<HTMLElement>(
    '[data-src-start][data-src-end], [data-jump-start][data-jump-end]',
  );
  for (const el of spans) {
    const start = Number(el.dataset.srcStart ?? el.dataset.jumpStart);
    const end = Number(el.dataset.srcEnd ?? el.dataset.jumpEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    last = el;
    // `>=` so a nested block (a list item inside its list) wins over the
    // ancestor that starts at the same offset: it comes later in document order.
    if (start <= offset && offset < end && start >= containingStart) {
      containing = el;
      containingStart = start;
    } else if (start >= offset && next === null) {
      next = el;
    }
  }
  if (containing && next && containing.contains(next)) return next;
  return containing ?? next ?? last;
}

/**
 * The rendered block a link target names in the document on screen, or null.
 * `blocks` is the viewer's container; `raw` and `clean` are the document as
 * saved and with comment markers stripped.
 */
export function findLinkJumpBlock(
  blocks: Element,
  { line, fragment }: LocalLinkTarget,
  raw: string,
  clean: string,
): Element | null {
  if (line !== undefined) {
    // The line counts the file as saved, comment markers included; the
    // blocks index the text with them stripped.
    const offset = rawToCleanOffset(raw, lineStartOffset(raw, line));
    // Frontmatter renders as one box with no source span of its own. The
    // renderer skips a leading byte-order mark before looking for it.
    const bom = clean.charCodeAt(0) === 0xfeff ? 1 : 0;
    const frontmatter = getFrontmatterRange(bom ? clean.slice(1) : clean);
    if (frontmatter && offset < frontmatter.end + bom) {
      return blocks.querySelector('.doc-frontmatter');
    }
    return findBlockAtOffset(blocks, offset);
  }
  if (!fragment) return null;
  let decoded = fragment;
  try {
    decoded = decodeURIComponent(fragment);
  } catch {
    /* a malformed escape is matched as written */
  }
  // As written first, then as the viewer slugs headings (`#Setup` is
  // `setup`). Not slugs that are only slugify's placeholder: a fragment it
  // strips to nothing (`#不存在`) would otherwise find whichever heading got
  // `heading`. Headings win over raw HTML that reuses one of their ids, and
  // ids are compared as strings, never built into a selector.
  const ids = [decoded];
  const slug = slugify(decoded);
  if (slug !== 'heading' || /heading/i.test(decoded)) ids.push(slug);
  const withId = [
    ...blocks.querySelectorAll('h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]'),
    ...blocks.querySelectorAll('[id]'),
  ];
  for (const id of ids) {
    const el = withId.find((e) => e.id === id);
    if (el) return el;
  }
  return null;
}
