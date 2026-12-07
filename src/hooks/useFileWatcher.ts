import { useEffect, useRef } from 'react';
import { usePageVisible } from './usePageVisible';

/** A watcher frame: a version of the file as the server read it. */
export interface WatchedChange {
  content: string;
  path: string;
  mtime?: number;
  rev?: string;
  seq?: number;
  boot?: string;
}

interface Options {
  filePath: string | null;
  /**
   * `event.path` is the file the event is about, not whichever tab is active
   * by the time it lands. The callback is re-pointed on every render while
   * the EventSource is torn down in a passive effect cleanup, so an event
   * queued before a tab switch runs against the new tab's state.
   */
  onChange: (event: WatchedChange) => void;
  /**
   * Stay connected while the page is hidden. The desktop app sets it while
   * agent notifications are on (#244): one window, so no connection limit
   * to share, and the hidden window is when replies need noticing.
   */
  keepWhileHidden?: boolean;
  /**
   * The stream is listening, first or again after a dropped connection. The
   * server answers with "connected" only, so a change made before (between
   * the tab's load and the subscription, or in the gap) has to be read.
   */
  onConnected?: (path: string) => void;
}

/**
 * Connects to the server's SSE /api/watch endpoint for the active file.
 * Calls onChange when the file is modified externally (not by our own saves).
 *
 * Closes the connection when the browser tab is hidden to avoid exhausting
 * the per-origin connection limit across multiple browser tabs, unless
 * `keepWhileHidden`.
 */
export function useFileWatcher({
  filePath,
  onChange,
  keepWhileHidden = false,
  onConnected,
}: Options) {
  const callbackRef = useRef(onChange);
  callbackRef.current = onChange;
  const connectedRef = useRef(onConnected);
  connectedRef.current = onConnected;

  const visible = usePageVisible();
  const connected = visible || keepWhileHidden;

  useEffect(() => {
    if (!filePath || !connected) return;

    const url = `/api/watch?path=${encodeURIComponent(filePath)}`;
    const es = new EventSource(url);

    es.addEventListener('change', (e) => {
      let event: Partial<WatchedChange>;
      try {
        event = JSON.parse(e.data);
      } catch {
        return; // a malformed event
      }
      if (typeof event?.content !== 'string') return;
      // Outside the parse's try: a failure applying the change used to be
      // swallowed as if the event were malformed, leaving the tab stale with
      // nothing to show why.
      try {
        callbackRef.current({
          ...event,
          content: event.content,
          path: typeof event.path === 'string' ? event.path : filePath,
        });
      } catch (err) {
        console.error('[file watcher] applying an external change failed:', err);
      }
    });

    es.addEventListener('connected', () => {
      connectedRef.current?.(filePath);
    });

    return () => {
      es.close();
    };
  }, [filePath, connected]);
}
