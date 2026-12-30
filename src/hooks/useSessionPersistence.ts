import { useCallback, useRef, useEffect } from 'react';

export interface SessionState {
  openTabs: string[];
  activeFilePath: string | null;
}

const STORAGE_KEY = 'md-redline-session';
const DEBOUNCE_MS = 500;

export function loadSession(): SessionState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // Basic shape validation
    if (!Array.isArray(parsed.openTabs)) return null;
    return parsed as SessionState;
  } catch {
    return null;
  }
}

export function useSessionPersistence() {
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const waitingRef = useRef<SessionState | null>(null);

  const save = useCallback(() => {
    clearTimeout(timerRef.current);
    const state = waitingRef.current;
    waitingRef.current = null;
    if (!state) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage full or unavailable — ignore
    }
  }, []);

  const persist = useCallback(
    (state: SessionState) => {
      waitingRef.current = state;
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(save, DEBOUNCE_MS);
    },
    [save],
  );

  // A page that goes away inside the debounce saves on its way out, or a reload
  // right after closing a tab would open it again.
  useEffect(() => {
    window.addEventListener('pagehide', save);
    return () => {
      window.removeEventListener('pagehide', save);
      clearTimeout(timerRef.current);
    };
  }, [save]);

  return { persist };
}
