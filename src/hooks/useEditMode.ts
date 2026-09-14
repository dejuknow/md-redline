import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { TabState } from './useTabs';

const SAVE_DEBOUNCE_MS = 300;

interface Args {
  activeFilePath: string | null;
  updateTab: (path: string, updates: Partial<TabState>) => void;
  saveFileAt: (path: string, content: string) => void;
  /** Mirrors the active document; comment insertion and the handoff prompt read it. */
  rawMarkdownRef: MutableRefObject<string>;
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
export function useEditMode({ activeFilePath, updateTab, saveFileAt, rawMarkdownRef }: Args) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<{ path: string; content: string } | null>(null);
  // True from a keystroke until its save is handed to the file layer, for
  // the toolbar's Saving / Saved note.
  const [saving, setSaving] = useState(false);

  const flush = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    updateTab(p.path, { rawMarkdown: p.content, dirty: true });
    saveFileAt(p.path, p.content);
    setSaving(false);
  }, [updateTab, saveFileAt]);

  const handleEditorChange = useCallback(
    (next: string) => {
      if (!activeFilePath) return;
      rawMarkdownRef.current = next;
      pending.current = { path: activeFilePath, content: next };
      setSaving(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, SAVE_DEBOUNCE_MS);
    },
    [activeFilePath, flush, rawMarkdownRef],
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

  return { handleEditorChange, flush, saving };
}
