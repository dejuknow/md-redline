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
  /** Changes the map in place, and says whether it did. A file set anew goes to its end. */
  update: (change: (records: Map<string, T>) => boolean) => void;
}

/** What is stored, or null when storage cannot be read. */
function load<T>(key: string, parse: (value: unknown) => T | undefined): Records<T> | null {
  try {
    const records = new Map<string, T>();
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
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

function store<T>(key: string, records: Records<T>): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(records)));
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
  const [records, setRecords] = useState<Records<T>>(() => load(key, parse) ?? new Map());
  // The newest records, for reads and writes between renders.
  const latestRef = useRef(records);
  // Files whose record here did not reach storage (it is full, say): there it is behind.
  const unstoredRef = useRef(new Set<string>());

  /** Storage, where another window may have written since, with what did not reach it. */
  const current = useCallback((): Records<T> => {
    const stored = load(key, parse);
    if (!stored || unstoredRef.current.size === 0) return stored ?? latestRef.current;
    const records = new Map(stored);
    for (const path of unstoredRef.current) {
      records.delete(path);
      const record = latestRef.current.get(path);
      if (record !== undefined) records.set(path, record);
    }
    return records;
  }, [key, parse]);

  const update = useCallback(
    (change: (records: Map<string, T>) => boolean) => {
      const before = current();
      const next = new Map(before);
      if (!change(next)) return;
      while (next.size > MAX_FILES) next.delete(next.keys().next().value!);
      if (store(key, next)) {
        unstoredRef.current.clear();
      } else {
        for (const path of [...before.keys(), ...next.keys()]) {
          if (before.get(path) !== next.get(path)) unstoredRef.current.add(path);
        }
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
      const next = current();
      latestRef.current = next;
      setRecords(next);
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
