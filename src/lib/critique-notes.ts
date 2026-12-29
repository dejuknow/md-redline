/**
 * Notes typed on critique cards that have no answer yet, by comment id, in
 * localStorage. An answer carries its note into the file; until there is one
 * the note has no other home, and it has to outlast the critique it was typed
 * in: the reader closing it, the review ending, a reload.
 */
const STORAGE_KEY = 'md-redline-critique-notes';

/** Notes kept; the ones untouched longest go first. */
const MAX_NOTES = 200;

export function readCritiqueNotes(): Map<string, string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return new Map();
    return new Map(Object.entries(stored).filter(([, note]) => typeof note === 'string'));
  } catch {
    return new Map();
  }
}

/** Keeps `notes`; one with nothing in it is forgotten. */
export function keepCritiqueNotes(notes: ReadonlyMap<string, string>): void {
  // Read afresh: another window may have written since.
  const kept = readCritiqueNotes();
  let changed = false;
  for (const [id, note] of notes) {
    const next = note.trim() === '' ? undefined : note;
    if (kept.get(id) === next) continue;
    changed = true;
    kept.delete(id);
    if (next !== undefined) kept.set(id, next);
  }
  if (!changed) return;
  try {
    const newest = [...kept].slice(-MAX_NOTES);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(newest)));
  } catch {
    /* storage is full or off: the note lasts as long as the critique is open */
  }
}
