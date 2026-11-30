/** The slot's screen box from page geometry alone, so it exists before the rail's layer mounts. */
export function composerSlotRect(args: {
  /** The page element rect. */
  pageRect: DOMRect;
  /** Rail column x inside the page, from the page-geometry constants. */
  railLeftInPage: number;
  railWidth: number;
  /** layout.composerTop: the slot's top, page-relative. */
  slotTopInPage: number;
}): { left: number; top: number; width: number } {
  return {
    left: args.pageRect.left + args.railLeftInPage,
    top: args.pageRect.top + args.slotTopInPage,
    width: args.railWidth,
  };
}

/** Page-relative top of a viewport rect, given the page's current rect. */
export function toPageTop(viewportTop: number, pageRect: DOMRect): number {
  return viewportTop - pageRect.top;
}
