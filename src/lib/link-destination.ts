import { middleTruncatePath, tildeShortenPath } from './path-utils';

/** What the link status bubble says about one link. */
export interface LinkDestination {
  /** Picks the bubble's icon. */
  kind: 'web' | 'file' | 'other';
  /** The destination, shortened for display. */
  text: string;
  /** The line or heading a local link jumps to (`:12`, `#setup`), shown muted. */
  suffix?: string;
  /** A short caveat, e.g. that the click cannot open this file. */
  note?: string;
}

/** Local paths longer than this lose middle folders, never the file name. */
const MAX_PATH_LENGTH = 64;

/**
 * What to show for a link the reader is pointing at or has focused, or null
 * when the host already shows it truthfully.
 *
 * Local links are always described: the renderer replaces their href with `#`
 * (a filesystem href would reload the app), so a browser's own status bubble
 * shows the app's URL instead of the file. Every other link keeps its real
 * href, which a browser shows by itself; only the desktop app, whose web view
 * has no status bubble, needs them described too.
 */
export function describeLink(
  anchor: Element,
  { desktop, homeDir }: { desktop: boolean; homeDir: string },
): LinkDestination | null {
  const localMd = anchor.getAttribute('data-mdr-local-md');
  if (localMd) {
    const line = Number(anchor.getAttribute('data-mdr-line'));
    const fragment = anchor.getAttribute('data-mdr-fragment');
    return {
      kind: 'file',
      text: displayPath(localMd, homeDir),
      suffix:
        Number.isSafeInteger(line) && line >= 1
          ? `:${line}`
          : fragment
            ? `#${fragment}`
            : undefined,
    };
  }
  const localOther = anchor.getAttribute('data-mdr-local-other');
  if (localOther) {
    return { kind: 'file', text: displayPath(localOther, homeDir), note: 'not a markdown file' };
  }
  if (!desktop) return null;
  // A footnote marker or its back arrow says where it goes by itself.
  if (anchor.hasAttribute('data-footnote-ref') || anchor.hasAttribute('data-footnote-backref')) {
    return null;
  }
  const href = anchor.getAttribute('href');
  if (!href) return null;
  if (/^(https?:)?\/\//i.test(href)) return { kind: 'web', text: href };
  return { kind: 'other', text: href };
}

function displayPath(path: string, homeDir: string): string {
  return middleTruncatePath(tildeShortenPath(path, homeDir), MAX_PATH_LENGTH);
}
