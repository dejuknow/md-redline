/**
 * Notes typed on critique cards, by file and comment id, in localStorage. An
 * answer carries its note into the file; until one is there the note has no
 * other home, and it has to outlast the critique it was typed in: the reader
 * closing it, the review ending, a reload.
 */
const STORAGE_KEY = 'md-redline-critique-notes';

/** Notes kept; the ones untouched longest go first. */
const MAX_NOTES = 200;

/** Under its file too: a copy of a file holds the same comment ids. */
const keyFor = (file: string, id: string) => `${file}\n${id}`;

function readAll(): Map<string, string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return new Map();
    return new Map(Object.entries(stored).filter(([, note]) => typeof note === 'string'));
  } catch {
    return new Map();
  }
}

function writeAll(notes: ReadonlyMap<string, string>): void {
  const newest = [...notes].slice(-MAX_NOTES);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(newest)));
}

/** The note kept for a card of `file`, or undefined. */
export const critiqueNote = (file: string, id: string): string | undefined =>
  readAll().get(keyFor(file, id));

/** Keeps `notes`, by comment id, for cards of `file`; one with nothing in it is forgotten. */
export function keepCritiqueNotes(file: string, notes: ReadonlyMap<string, string>): void {
  // Read afresh: another window may have written since.
  const kept = readAll();
  const next = new Map(kept);
  for (const [id, note] of notes) {
    const key = keyFor(file, id);
    if (kept.get(key) === note) continue;
    next.delete(key);
    if (note.trim() !== '') next.set(key, note);
  }
  if (next.size === kept.size && [...next].every(([key, note]) => kept.get(key) === note)) return;
  try {
    writeAll(next);
  } catch {
    // Storage is full or off: the note lasts as long as the critique is open.
    // What it held before must not come back in its place.
    for (const id of notes.keys()) next.delete(keyFor(file, id));
    try {
      writeAll(next);
    } catch {
      /* nothing was kept to begin with */
    }
  }
}

/** The file moved from `from` to `to`, or (null) is gone. */
export function moveCritiqueNotes(from: string, to: string | null): void {
  const kept = readAll();
  // What stood at `to` was replaced.
  const next = new Map([...kept].filter(([key]) => to === null || !key.startsWith(keyFor(to, ''))));
  for (const [key, note] of kept) {
    const prefix = keyFor(from, '');
    if (!key.startsWith(prefix)) continue;
    next.delete(key);
    if (to !== null) next.set(keyFor(to, key.slice(prefix.length)), note);
  }
  try {
    if (next.size !== kept.size || [...next.keys()].some((key) => !kept.has(key))) writeAll(next);
  } catch {
    /* it stays under the old name */
  }
}
