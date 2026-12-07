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
  saveFileAt: (path: string, content: string) => void;
  /** Mirrors the active document; comment insertion and the handoff prompt read it. */
  rawMarkdownRef: MutableRefObject<string>;
  /**
   * True while the file's text on disk and the editor's both changed and the
   * reader has not picked one. Typing then still reaches the tab, but no save
   * goes out: it would be refused, or, worse, land over the other version.
   */
  isHeld?: (path: string) => boolean;
}

/**
 * The live editor's buffer is the source of truth while typing. Every change
 * lands in `rawMarkdownRef` synchronously, so anything that reads the document
 * in the same tick (inserting a comment, building the handoff prompt) sees the
 * live text. React state and the save trail by a short debounce so the whole
 * app does not re-render and re-parse per keystroke.
 *
 * The pending save remembers the path it belongs to, so a flush after a tab
 * switch still writes the right file.
 */
export function useEditMode({
  activeFilePath,
  updateTab,
  saveFileAt,
  rawMarkdownRef,
  isHeld,
}: Args) {
  const isHeldRef = useRef(isHeld);
  isHeldRef.current = isHeld;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<{ path: string; content: string } | null>(null);
  // True from a keystroke until its save is handed to the file layer, for
  // the toolbar's Saving / Saved note.
  const [saving, setSaving] = useState(false);
  // The file's line ending, kept while an edit leaves it without a line
  // break, so the next break it gets is written the file's way.
  const eolRef = useRef(new Map<string, LineEnding>());

  const flush = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    updateTab(p.path, { rawMarkdown: p.content, dirty: true });
    if (!isHeldRef.current?.(p.path)) saveFileAt(p.path, p.content);
    setSaving(false);
  }, [updateTab, saveFileAt]);

  // Drops the pending save instead of writing it. For a caller that just
  // wrote rawMarkdownRef and saved through its own path (a comment mutation,
  // an external SSE update), the debounced flush's captured content is now
  // stale and would otherwise land after that newer write and clobber it.
  // Does not read rawMarkdownRef to recover the "latest" text instead of
  // discarding outright: a tab switch updates that ref before the old tab's
  // flush would run, so it is not a safe stand-in for the pending save.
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
      if (!activeFilePath) return;
      const seen = lineEndingOf(rawMarkdownRef.current);
      if (seen) eolRef.current.set(activeFilePath, seen);
      const eol = eolRef.current.get(activeFilePath) ?? '\n';
      const next = withLineEnding(edited, eol);
      rawMarkdownRef.current = next;
      // Only the keystroke that opens a fresh debounce window marks the tab
      // dirty here; flush() marks it again once the save lands, but that is
      // up to 300ms later, and anything reading TabState.dirty in between
      // (e.g. the close-tab guard) must already see the truth.
      if (!pending.current) {
        updateTab(activeFilePath, { dirty: true });
      }
      pending.current = { path: activeFilePath, content: next };
      setSaving(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, SAVE_DEBOUNCE_MS);
    },
    [activeFilePath, flush, rawMarkdownRef, updateTab],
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

  /** Whether a keystroke in `path` is still waiting out the save debounce. */
  const hasPending = useCallback((path: string) => pending.current?.path === path, []);

  return { handleEditorChange, flush, discardPending, hasPending, saving };
}
