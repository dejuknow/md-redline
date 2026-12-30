import { useEffect, useRef } from 'react';
import type { Mark } from '../lib/fileSync';
import { usePageVisible } from './usePageVisible';

/** A watcher frame: a version of the file as the server read it. */
export interface WatchedChange {
  content: string;
  path: string;
  mtime?: number;
  rev?: string;
  seq?: number;
  boot?: string;
  /** See `Options.mark`. */
  asked: Mark;
}

/** The watcher's word that the file is missing, stamped like a change. */
export interface WatchedGone {
  path: string;
  seq: number;
  boot: string;
  /** See `Options.mark`. */
  asked: Mark;
}

/**
 * Reads a watcher `error` frame as a confirmed deletion, or null: a
 * connection error (no data), another reason, or a frame without a stamp
 * (the server could not confirm the file is missing).
 */
export function goneOf(e: Event, fallbackPath?: string): Omit<WatchedGone, 'asked'> | null {
  if (!(e instanceof MessageEvent) || typeof e.data !== 'string') return null;
  try {
    const d = JSON.parse(e.data) as Partial<WatchedGone> & { reason?: string };
    if (d.reason !== 'file_gone' || typeof d.seq !== 'number' || typeof d.boot !== 'string') {
      return null;
    }
    const path = typeof d.path === 'string' ? d.path : fallbackPath;
    return path ? { path, seq: d.seq, boot: d.boot } : null;
  } catch {
    return null;
  }
}

/**
 * The path of a watcher `error` frame saying the file grew past the size the
 * server reads, or null for any other. The frame carries no version: the tab
 * keeps the text it has.
 */
export function tooLargeOf(e: Event, fallbackPath?: string): string | null {
  if (!(e instanceof MessageEvent) || typeof e.data !== 'string') return null;
  try {
    const d = JSON.parse(e.data) as { path?: unknown; reason?: unknown };
    if (d.reason !== 'too_large') return null;
    return (typeof d.path === 'string' ? d.path : fallbackPath) || null;
  } catch {
    return null;
  }
}

interface Options {
  /**
   * Every file the page shows or keeps open: the active tab and the ones
   * behind it. One stream carries them all (#363). The order does not
   * matter, so switching or reordering tabs keeps the stream.
   */
  filePaths: readonly string[];
  /**
   * `event.path` is the file the event is about, not whichever tab is active
   * by the time it lands. The callback is re-pointed on every render while
   * the EventSource is torn down in a passive effect cleanup, so an event
   * queued before a tab switch runs against the new tab's state.
   */
  onChange: (event: WatchedChange) => void;
  /**
   * FileSync.mark, taken each time the stream connects and sent on as `asked`
   * with every frame of that connection. A frame can come late, after the
   * page has heard from a restarted server.
   */
  mark: () => Mark;
  /**
   * Stay connected while the page is hidden. The desktop app sets it while
   * agent notifications are on (#244): one window, so no connection limit
   * to share, and the hidden window is when replies need noticing.
   */
  keepWhileHidden?: boolean;
  /**
   * The stream is listening to `path`, first or again after a dropped
   * connection, or again once a missing file came back. The server answers
   * with "connected" only, so a change made before (between the tab's load
   * and the subscription, or in the gap) has to be read.
   */
  onConnected?: (path: string) => void;
  /** The file was deleted or moved away. */
  onGone?: (event: WatchedGone) => void;
  /** The file changed on disk but is now too large for the server to read. */
  onTooLarge?: (path: string) => void;
  /**
   * Bumped to open the stream again for the same files: one the server left
   * out (refused) may be watchable now, or a server took over and its answers
   * have to be told from the old one's (FileSyncHooks.unplaced).
   */
  resubscribe?: number;
}

/** The watched set as one string, the same whatever order the tabs are in. */
export function watchKey(filePaths: readonly (string | null | undefined)[]): string {
  return [...new Set(filePaths.filter((p): p is string => !!p))].sort().join('\0');
}

/**
 * Connects to the server's SSE /api/watch endpoint for every file the page
 * has open, on one stream. Calls onChange when a file is modified externally
 * (not by our own saves).
 *
 * One stream per page, and none while the page is hidden (unless
 * `keepWhileHidden`): the server speaks HTTP/1.1, where a browser opens at
 * most six connections to one origin across all its tabs, and each open
 * stream holds one for good. Two streams per page let three pages take them
 * all, and every read and save after that waited forever (#363).
 */
export function useFileWatcher({
  filePaths,
  onChange,
  mark,
  keepWhileHidden = false,
  onConnected,
  onGone,
  onTooLarge,
  resubscribe = 0,
}: Options) {
  const callbackRef = useRef(onChange);
  callbackRef.current = onChange;
  const markRef = useRef(mark);
  markRef.current = mark;
  const connectedRef = useRef(onConnected);
  connectedRef.current = onConnected;
  const goneRef = useRef(onGone);
  goneRef.current = onGone;
  const tooLargeRef = useRef(onTooLarge);
  tooLargeRef.current = onTooLarge;

  const visible = usePageVisible();
  const connected = visible || keepWhileHidden;
  const key = watchKey(filePaths);

  useEffect(() => {
    if (!key || !connected) return;
    const paths = key.split('\0');
    // The server names the file in every frame; a lone path stands in for a
    // frame that does not.
    const only = paths.length === 1 ? paths[0] : undefined;

    const params = paths.map((p) => `path=${encodeURIComponent(p)}`).join('&');
    let asked = markRef.current();
    const es = new EventSource(`/api/watch?${params}`);

    es.addEventListener('change', (e) => {
      let event: Partial<WatchedChange>;
      try {
        event = JSON.parse(e.data);
      } catch {
        return; // a malformed event
      }
      const path = typeof event?.path === 'string' ? event.path : only;
      if (typeof event?.content !== 'string' || !path) return;
      // Outside the parse's try: a failure applying the change used to be
      // swallowed as if the event were malformed, leaving the tab stale with
      // nothing to show why.
      try {
        callbackRef.current({ ...event, content: event.content, path, asked });
      } catch (err) {
        console.error('[file watcher] applying an external change failed:', err);
      }
    });

    // Each path is read once the stream is listening, and again after a
    // dropped connection comes back: the server only says "connected", and a
    // change made in the gap would never arrive.
    // A lone path is read as the tab names it, which can differ from the
    // server's resolved path in the frame until the tab's load swaps it in.
    es.addEventListener('connected', (e) => {
      let path = only;
      if (!path) {
        try {
          const data = JSON.parse((e as MessageEvent).data) as { path?: unknown };
          if (typeof data?.path === 'string') path = data.path;
        } catch {
          // a malformed event
        }
      }
      if (path) connectedRef.current?.(path);
    });

    es.addEventListener('error', (e) => {
      // Not a frame: the connection dropped, and the browser asks again.
      if (!(e instanceof MessageEvent)) asked = markRef.current();
      const gone = goneOf(e, only);
      if (gone) goneRef.current?.({ ...gone, asked });
      const tooLarge = tooLargeOf(e, only);
      if (tooLarge) tooLargeRef.current?.(tooLarge);
    });

    return () => {
      es.close();
    };
  }, [key, connected, resubscribe]);
}
