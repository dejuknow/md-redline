import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** Files kept; the ones untouched longest go first. */
const MAX_FILES = 200;

export type Records<T> = ReadonlyMap<string, T>;

export interface StoredRecords<T> {
  /** What is on record, by file path. */
  records: Records<T>;
  /** The same for one file as of now, for callers outside a render. */
  read: (path: string) => T | undefined;
  /** Straight from storage: another window's change can be there before word of it is here. */
  readStored: (path: string) => T | undefined;
  /**
   * Changes the map in place, and says whether it did. A file set anew goes to its end.
   * It is run again when storage refused it, so the time it notes is taken before.
   */
  update: (change: (records: Map<string, T>) => boolean) => void;
}

/** What `raw`, read from storage, holds, or null when it cannot be read. */
function parseAll<T>(
  raw: string | null,
  parse: (value: unknown) => T | undefined,
): Map<string, T> | null {
  try {
    const records = new Map<string, T>();
    const stored: unknown = JSON.parse(raw ?? '{}');
    if (typeof stored !== 'object' || stored === null) return records;
    for (const [path, value] of Object.entries(stored)) {
      const record = parse(value);
      if (record !== undefined) records.set(path, record);
    }
    return records;
  } catch {
    return null;
  }
}

/** The item as it is in storage, or undefined when that is out of reach. */
function readItem(key: string): string | null | undefined {
  try {
    return localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

function writeItem(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Changes one file's record, moving it to the end as the newest touched. */
export function changeRecord<T>(
  map: Map<string, T>,
  path: string,
  to: (record: T | undefined) => T | undefined,
): boolean {
  const before = map.get(path);
  const after = to(before);
  if (after === before) return false;
  map.delete(path);
  if (after !== undefined) map.set(path, after);
  return true;
}

/** Moves a file's record to its new name, over any that was there. */
export function renameRecord<T>(map: Map<string, T>, from: string, to: string): boolean {
  const moved = map.get(from);
  const replaced = map.delete(to);
  if (moved === undefined) return replaced;
  map.delete(from);
  map.set(to, moved);
  return true;
}

/**
 * Something remembered per file in localStorage, the same in every window. `parse` reads
 * one file's entry, undefined for one that is none; it has to stay the same function.
 */
export function useStoredRecords<T>(
  key: string,
  parse: (value: unknown) => T | undefined,
): StoredRecords<T> {
  const [records, setRecords] = useState<Records<T>>(
    () => parseAll(readItem(key) ?? null, parse) ?? new Map(),
  );
  // The newest records, for reads and writes between renders.
  const latestRef = useRef(records);
  // The item they go with, so it is only read again once another window wrote.
  const itemRef = useRef<string | null | undefined>(undefined);
  // Changes made here that storage did not take (it is full, say), to make again on what it has.
  const unstoredRef = useRef<((records: Map<string, T>) => boolean)[]>([]);

  /** Storage, where another window may have written since, with what did not reach it. */
  const current = useCallback((): Records<T> => {
    const item = readItem(key);
    if (item === undefined || item === itemRef.current) return latestRef.current;
    const stored = parseAll(item, parse);
    if (!stored) return latestRef.current;
    for (const change of unstoredRef.current) change(stored);
    itemRef.current = item;
    latestRef.current = stored;
    return stored;
  }, [key, parse]);

  const update = useCallback(
    (change: (records: Map<string, T>) => boolean) => {
      const next = new Map(current());
      if (!change(next)) return;
      while (next.size > MAX_FILES) next.delete(next.keys().next().value!);
      const item = JSON.stringify(Object.fromEntries(next));
      if (writeItem(key, item)) {
        itemRef.current = item;
        unstoredRef.current = [];
      } else {
        unstoredRef.current.push(change);
      }
      latestRef.current = next;
      setRecords(next);
    },
    [key, current],
  );

  useEffect(() => {
    // Fires only for other windows' writes (a null key is a clear).
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== key) return;
      setRecords(current());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key, current]);

  const read = useCallback((path: string) => latestRef.current.get(path), []);
  const readStored = useCallback((path: string) => current().get(path), [current]);
  return useMemo(
    () => ({ records, read, readStored, update }),
    [records, read, readStored, update],
  );
}
