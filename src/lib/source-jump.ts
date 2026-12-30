/**
 * Links to local files in rendered markdown, and landing one that names a
 * source line (`notes.md:120`, `#L120`) or a heading on the text it means.
 */

import { getFrontmatterRange, rawToCleanOffset } from './comment-parser';
import { slugify } from './heading-slugs';
import { isBackgroundOpenClick } from './platform';
import { smoothScrollIntoView, smoothScrollTo } from './smooth-scroll';

/** Where in a linked Markdown file a link points: a 1-based source line
 *  (`notes.md:12`, `#L12`) or a heading id (`#setup`). */
export interface LocalLinkTarget {
  line?: number;
  fragment?: string;
}

export interface LocalLinkHandlers {
  /** A link to a Markdown file, with the place in it the link names, if any. */
  onLocalLinkClick?: (path: string, target: LocalLinkTarget) => void;
  /** The same link opened in a tab behind the one on screen: a middle click
   *  (the view's auxclick) or Cmd/Ctrl-click (isBackgroundOpenClick). Without
   *  it, Cmd/Ctrl-click opens the link as a plain click does, and a middle
   *  click opens nothing (the views pass only this to their auxclick). */
  onLocalLinkOpenInBackground?: (path: string, target: LocalLinkTarget) => void;
  /** A plain click or Enter on a link to a local path no tab can open (a
   *  script, an image, a folder), with where to anchor a menu (the pointer, or
   *  the link's bottom left for the keyboard) and whether the keyboard did it. */
  onLocalOtherLink?: (path: string, at: { x: number; y: number }, viaKeyboard: boolean) => void;
  /** A link to a place in the document itself (`#setup`), with its fragment.
   *  Returns whether it took the link; one it does not take (or every such
   *  link, without the handler) is scrolled to as the browser would, by id or
   *  name (findFragmentTarget), without the browser's history entry. */
  onFragmentLinkClick?: (fragment: string) => boolean;
  /** A middle click or Cmd/Ctrl-click (isBackgroundOpenClick) on a link to a
   *  place in the document itself: there is no tab to open it in behind this
   *  one, so the reader stays where they are and the view says why. Without
   *  it, the browser's own handling stands (a new browser tab of the app). */
  onSameDocumentLinkInBackground?: (fragment: string) => void;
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
    currentTarget?: EventTarget | null;
    preventDefault: () => void;
    defaultPrevented?: boolean;
    button?: number;
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    clientX?: number;
    clientY?: number;
    detail?: number;
  },
  {
    onLocalLinkClick,
    onLocalLinkOpenInBackground,
    onLocalOtherLink,
    onFragmentLinkClick,
    onSameDocumentLinkInBackground,
  }: LocalLinkHandlers,
): boolean {
  if (!(e.target instanceof Element)) return false;
  const inPage = e.target.closest<HTMLAnchorElement>('a[href^="#"]');
  const sameDocument =
    !!inPage &&
    (!inPage.target || inPage.target === '_self') &&
    !inPage.dataset.mdrLocalMd &&
    !inPage.dataset.mdrLocalOther;
  // A same-window link to a place in this document, asked to open behind:
  // there is no tab for it, so the reader stays put and is told why.
  if (
    sameDocument &&
    onSameDocumentLinkInBackground &&
    !e.defaultPrevented &&
    isBackgroundOpenClick({ button: e.button ?? 0, metaKey: !!e.metaKey, ctrlKey: !!e.ctrlKey })
  ) {
    e.preventDefault();
    onSameDocumentLinkInBackground(inPage.getAttribute('href')!.slice(1));
    return true;
  }
  // Otherwise only a plain click: another modified click (Shift, Alt) and an
  // explicit target keep what the browser does.
  const plainClick =
    !e.defaultPrevented &&
    (e.button ?? 0) === 0 &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey;
  if (plainClick) {
    const fragment = inPage?.getAttribute('href')?.slice(1) ?? '';
    if (inPage && sameDocument) {
      // Never the browser's: its own fragment navigation adds a history entry
      // Back and Forward did not make (useNavHistory). What the handler does
      // not take, the page scrolls to itself, as the browser would: to the
      // element the fragment names in the document shown (opening a closed
      // <details> around it), or for an empty fragment or `#top` that names
      // nothing, to the top.
      e.preventDefault();
      if (onFragmentLinkClick?.(fragment)) return true;
      const root = e.currentTarget instanceof Element ? e.currentTarget : e.target.ownerDocument;
      const target = fragment ? findFragmentTarget(root, fragment) : null;
      if (target) {
        for (
          let d = target.closest('details');
          d;
          d = d.parentElement?.closest('details') ?? null
        ) {
          d.open = true;
        }
        // Smooth (the scroller's own behavior), saying where it is headed:
        // a jump Back can be pressed during (lib/smooth-scroll.ts).
        // The view's scroller, found from the view: the document itself can
        // hold a scrolling block.
        const scroller =
          root instanceof Element ? root.closest<HTMLElement>('.overflow-y-auto') : null;
        if (scroller) smoothScrollIntoView(scroller, target, 'start');
        else target.scrollIntoView({ block: 'start' });
      } else if (isTopFragment(fragment)) {
        const scroller = e.target.closest<HTMLElement>('.overflow-y-auto');
        if (scroller) smoothScrollTo(scroller, 0);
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
    const target = {
      line: Number.isSafeInteger(line) && line >= 1 ? line : undefined,
      fragment: link.dataset.mdrFragment,
    };
    const background =
      onLocalLinkOpenInBackground &&
      isBackgroundOpenClick({
        button: e.button ?? 0,
        metaKey: !!e.metaKey,
        ctrlKey: !!e.ctrlKey,
      });
    if (background) onLocalLinkOpenInBackground(path, target);
    else onLocalLinkClick?.(path, target);
  } else if (link.dataset.mdrLocalOther) {
    // Only a plain activation acts; a middle click or Cmd/Ctrl-click has no
    // tab to open behind this one and just must not navigate the app.
    if (
      plainClick &&
      !isBackgroundOpenClick({ button: e.button ?? 0, metaKey: !!e.metaKey, ctrlKey: !!e.ctrlKey })
    ) {
      // A click with detail 0 is Enter on the focused link, not a pointer.
      const viaKeyboard = e.detail === 0;
      const rect = link.getBoundingClientRect();
      onLocalOtherLink?.(
        link.dataset.mdrLocalOther,
        viaKeyboard ? { x: rect.left, y: rect.bottom } : { x: e.clientX ?? 0, y: e.clientY ?? 0 },
        viaKeyboard,
      );
    }
  }
  return true;
}

/**
 * The element a same-document fragment names inside `root` (the document
 * shown, not the app around it), as the browser finds it: by id, else an
 * `<a name>` anchor. Decoded first; a malformed escape is matched as written.
 */
export function findFragmentTarget(root: ParentNode, fragment: string): Element | null {
  let decoded = fragment;
  try {
    decoded = decodeURIComponent(fragment);
  } catch {
    /* matched as written */
  }
  // Compared as strings, never built into a selector.
  const byId = Array.from(root.querySelectorAll('[id]')).find((el) => el.id === decoded);
  if (byId) return byId;
  return (
    Array.from(root.querySelectorAll('a[name]')).find(
      (el) => el.getAttribute('name') === decoded,
    ) ?? null
  );
}

/** A fragment that, naming no element, means the top of the document. */
export function isTopFragment(fragment: string): boolean {
  return fragment === '' || fragment.toLowerCase() === 'top';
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
