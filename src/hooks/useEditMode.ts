import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { TabState } from './useTabs';

const SAVE_DEBOUNCE_MS = 300;

export type LineEnding = '\r\n' | '\n' | '\r';

/**
 * The line ending `text` mostly uses, or null when it has no line break.
 * CodeMirror keeps every line break as \n, so without giving an edit back
 * its file's endings, one edit to a file written with \r\n (a Windows
 * editor, git's autocrlf) or a lone \r rewrites every line ending in it.
 * Mixed files go with the majority.
 */
export function lineEndingOf(text: string): LineEnding | null {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const cr = text.match(/\r(?!\n)/g)?.length ?? 0;
  const lf = (text.match(/\n/g)?.length ?? 0) - crlf;
  if (crlf + cr + lf === 0) return null;
  if (crlf >= lf && crlf >= cr) return '\r\n';
  return cr > lf ? '\r' : '\n';
}

/** An editor buffer (\n breaks only) with `eol` line endings. */
export function withLineEnding(text: string, eol: LineEnding): string {
  return eol === '\n' ? text : text.replace(/\n/g, eol);
}

interface Args {
  activeFilePath: string | null;
  updateTab: (path: string, updates: Partial<TabState>) => void;
  /** Hands the file's text to its writer; `delay` debounces the write. */
  saveFileAt: (path: string, content: string, options?: { delay?: number }) => void;
  /** Sends a debounced write now. */
  flushSave?: (path: string) => void;
  /** Mirrors the active document; comment insertion and the handoff prompt read it. */
  rawMarkdownRef: MutableRefObject<string>;
}

/**
 * The live editor's buffer is the source of truth while typing. Every change
 * lands in `rawMarkdownRef` and in the file's writer synchronously (the
 * writer debounces the write itself), so anything that reads the document in
 * the same tick (inserting a comment, building the handoff prompt) sees the
 * live text, and a change on disk that lands mid-typing finds the typing
 * already counted. React state trails by a short debounce so the whole app
 * does not re-render and re-parse per keystroke.
 *
 * The pending tab update remembers the path it belongs to, so a flush after a
 * tab switch still updates the right tab.
 */
export function useEditMode({
  activeFilePath,
  updateTab,
  saveFileAt,
  flushSave,
  rawMarkdownRef,
}: Args) {
  const flushSaveRef = useRef(flushSave);
  flushSaveRef.current = flushSave;
  // The file keystrokes belong to. Read through a ref, not the render's
  // prop: a rename re-keys the tab at once (movePath), and a keystroke
  // before React renders again still runs the last render's handler.
  const activePathRef = useRef(activeFilePath);
  activePathRef.current = activeFilePath;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<{ path: string; content: string } | null>(null);
  // True from a keystroke until the tab holds it, for the editor's
  // docPending and the toolbar's Saving / Saved note.
  const [saving, setSaving] = useState(false);
  // The file's line ending, kept while an edit leaves it without a line
  // break, so the next break it gets is written the file's way.
  const eolRef = useRef(new Map<string, LineEnding>());

  /** Puts pending typing into its tab and sends its write now. */
  const flush = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    updateTab(p.path, { rawMarkdown: p.content });
    flushSaveRef.current?.(p.path);
    setSaving(false);
  }, [updateTab]);

  // Drops the pending tab update instead of applying it. For a caller that
  // just replaced the text through its own path (a comment mutation, text
  // from disk): the pending copy is older and would land after it. The
  // writer already has the newer text.
  const discardPending = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    pending.current = null;
    setSaving(false);
  }, []);

  const handleEditorChange = useCallback(
    (edited: string) => {
      const path = activePathRef.current;
      if (!path) return;
      const seen = lineEndingOf(rawMarkdownRef.current);
      if (seen) eolRef.current.set(path, seen);
      const eol = eolRef.current.get(path) ?? '\n';
      const next = withLineEnding(edited, eol);
      rawMarkdownRef.current = next;
      saveFileAt(path, next, { delay: SAVE_DEBOUNCE_MS });
      // A pending update for another tab (a switch mid-debounce) goes to
      // that tab first.
      if (pending.current && pending.current.path !== path) flush();
      pending.current = { path, content: next };
      setSaving(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, SAVE_DEBOUNCE_MS);
    },
    [flush, rawMarkdownRef, saveFileAt],
  );

  // Unmount and page unload both flush; a reload mid-sentence must not lose
  // the last 300ms of typing.
  useEffect(() => {
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('beforeunload', flush);
      flush();
    };
  }, [flush]);

  /** Whether a keystroke in `path` is still waiting to reach its tab. */
  const hasPending = useCallback((path: string) => pending.current?.path === path, []);

  /** The file was renamed: its line ending, typing waiting for its tab, and new keystrokes follow it. */
  const movePath = useCallback((from: string, to: string) => {
    if (from === to) return;
    const eol = eolRef.current.get(from);
    eolRef.current.delete(from);
    if (eol) eolRef.current.set(to, eol);
    if (pending.current?.path === from) pending.current = { ...pending.current, path: to };
    if (activePathRef.current === from) activePathRef.current = to;
  }, []);

  /** The file was moved to the Trash: its tab is gone, so nothing is kept for it. */
  const forgetPath = useCallback(
    (path: string) => {
      eolRef.current.delete(path);
      if (pending.current?.path === path) discardPending();
    },
    [discardPending],
  );

  return {
    handleEditorChange,
    flush,
    discardPending,
    hasPending,
    movePath,
    forgetPath,
    saving,
  };
}
