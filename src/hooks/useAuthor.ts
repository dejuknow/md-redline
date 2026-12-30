import { useState, useCallback, useEffect, useRef } from 'react';
import { fetchPreferences, savePreferencesToDisk } from '../lib/preferences-client';

const DEFAULT_AUTHOR = 'User';

export function useAuthor() {
  const [author, setAuthorState] = useState(DEFAULT_AUTHOR);
  const hasLocalMutationRef = useRef(false);

  // Hydrate from disk on mount. Disk is the source of truth.
  useEffect(() => {
    let cancelled = false;
    fetchPreferences().then((prefs) => {
      if (cancelled || hasLocalMutationRef.current) return;
      if (typeof prefs.author === 'string' && prefs.author.trim()) {
        setAuthorState(prefs.author);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const setAuthor = useCallback((name: string) => {
    const trimmed = name.trim() || DEFAULT_AUTHOR;
    hasLocalMutationRef.current = true;
    setAuthorState(trimmed);
    void savePreferencesToDisk({ author: trimmed });
  }, []);

  return { author, setAuthor };
}
