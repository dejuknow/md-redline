import { readFile, rename, writeFile, chmod } from 'fs/promises';
import { randomBytes, randomUUID } from 'crypto';
import { join } from 'path';
import { atomicWriteFile, retryTransient } from './fs-retry';
import { acquireFileLock } from '../bin/file-lock.js';
import { mkdirIfNeeded } from './session-persistence';
import {
  bury,
  deleteTexts,
  putText,
  reached,
  remember,
  type DraftsFile,
  type PutResult,
  type StoredDraft,
} from './draft-texts';

/** A tombstone only has to outlive a late in-flight write, so a day is plenty. */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

const DRAFTS_DIRNAME = '.md-redline';
const DRAFTS_FILENAME = 'drafts.json';

export function draftsFilePath(homeDir: string): string {
  return join(homeDir, DRAFTS_DIRNAME, DRAFTS_FILENAME);
}

/** The write would reach a draft of another file, which the caller did not name. */
export class DraftFileMismatchError extends Error {
  constructor() {
    super('Draft belongs to a different file');
    this.name = 'DraftFileMismatchError';
  }
}

export interface DraftStoreOptions {
  /** Clock for tombstone ages. Tests inject one. */
  now?: () => number;
}

/** What a page that goes by texts sends along (draft-texts.ts). */
export interface ByTextOptions extends DraftStoreOptions {
  /** Absent from a page older than it. */
  basedOn?: string[];
  /**
   * Whether the caller may open `file`. A draft follows its file's new name,
   * so a write can reach one stored under another file than it names.
   */
  mayOpen?: (file: string) => Promise<boolean>;
}

/** Refuses a write that reaches a draft of a file the caller may not open. */
async function checkReach(
  data: DraftsFile,
  file: string,
  id: string,
  texts: readonly string[],
  mayOpen: ByTextOptions['mayOpen'],
): Promise<void> {
  for (const d of reached(data, id, texts)) {
    if (d.file !== file && mayOpen && !(await mayOpen(d.file))) throw new DraftFileMismatchError();
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A list of comment ids, or null for anything else. */
export function parseTextIds(input: unknown): string[] | null {
  return Array.isArray(input) && input.every((id) => typeof id === 'string') ? input : null;
}

/**
 * Field-by-field validation of an untrusted body. Returns null when malformed.
 * `seen` is the server's own and never taken from one.
 */
export function parseStoredDraft(input: unknown): StoredDraft | null {
  if (!isPlainObject(input)) return null;
  const sel = input.selection;
  if (!isPlainObject(sel)) return null;
  if (
    typeof sel.text !== 'string' ||
    typeof sel.contextBefore !== 'string' ||
    typeof sel.contextAfter !== 'string' ||
    !isFiniteNumber(sel.offset)
  ) {
    return null;
  }
  if (
    typeof input.id !== 'string' ||
    typeof input.commentId !== 'string' ||
    typeof input.file !== 'string' ||
    typeof input.author !== 'string' ||
    typeof input.text !== 'string' ||
    typeof input.prefillPristine !== 'boolean' ||
    typeof input.failed !== 'boolean' ||
    typeof input.underDiff !== 'boolean' ||
    typeof input.docHash !== 'string' ||
    !isFiniteNumber(input.rev) ||
    !isFiniteNumber(input.createdAt) ||
    !isFiniteNumber(input.updatedAt)
  ) {
    return null;
  }
  return {
    id: input.id,
    commentId: input.commentId,
    file: input.file,
    author: input.author,
    text: input.text,
    prefillPristine: input.prefillPristine,
    failed: input.failed,
    selection: {
      text: sel.text,
      contextBefore: sel.contextBefore,
      contextAfter: sel.contextAfter,
      offset: sel.offset,
    },
    underDiff: input.underDiff,
    docHash: input.docHash,
    rev: input.rev,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

function emptyFile(): DraftsFile {
  return { version: 1, drafts: {}, tombstones: {} };
}

function sanitizeFile(parsed: unknown): DraftsFile | null {
  if (!isPlainObject(parsed) || parsed.version !== 1) return null;
  const out = emptyFile();
  if (isPlainObject(parsed.drafts)) {
    for (const [id, value] of Object.entries(parsed.drafts)) {
      const draft = parseStoredDraft(value);
      if (!draft || draft.id !== id) continue;
      const seen = parseTextIds((value as Record<string, unknown>).seen);
      out.drafts[id] = seen ? { ...draft, seen } : draft;
    }
  }
  if (isPlainObject(parsed.tombstones)) {
    for (const [id, value] of Object.entries(parsed.tombstones)) {
      if (isPlainObject(value) && isFiniteNumber(value.rev) && isFiniteNumber(value.at)) {
        const seen = parseTextIds(value.seen);
        out.tombstones[id] = { rev: value.rev, at: value.at, ...(seen && { seen }) };
      }
    }
  }
  return out;
}

async function quarantine(filePath: string, reason: string): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${filePath}.corrupt-${stamp}-${randomBytes(3).toString('hex')}`;
  try {
    await retryTransient(() => rename(filePath, target));
    console.error(`Drafts at ${filePath} were ${reason}. Moved the file to ${target}.`);
  } catch (err) {
    console.error(`Drafts at ${filePath} were ${reason} and could not be moved aside:`, err);
  }
}

/** Read for a write: a corrupt file is moved aside first. Caller holds the lock. */
async function readForWrite(filePath: string): Promise<DraftsFile> {
  let raw: string;
  try {
    raw = await retryTransient(() => readFile(filePath, 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyFile();
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await quarantine(filePath, 'not valid JSON');
    return emptyFile();
  }
  const file = sanitizeFile(parsed);
  if (!file) {
    await quarantine(filePath, 'not a drafts file');
    return emptyFile();
  }
  return file;
}

function pruneTombstones(file: DraftsFile, now: number): void {
  for (const [id, t] of Object.entries(file.tombstones)) {
    if (now - t.at > TOMBSTONE_TTL_MS) delete file.tombstones[id];
  }
}

async function persist(filePath: string, file: DraftsFile): Promise<void> {
  const text = JSON.stringify(file, null, 2) + '\n';
  try {
    // Create it private first: atomicWriteFile gives the replacement the mode
    // of the file it replaces, so a new file would otherwise take the umask.
    await writeFile(filePath, '', { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  await atomicWriteFile(filePath, text);
  await chmod(filePath, 0o600).catch(() => {});
}

// In-process chain, so one process does not spin on its own file lock.
// The cross-process file lock is what serializes separate processes.
let writeChain: Promise<void> = Promise.resolve();

function serialized<T>(homeDir: string, fn: (file: DraftsFile) => T | Promise<T>, now: number) {
  return new Promise<T>((resolve, reject) => {
    writeChain = writeChain.then(async () => {
      try {
        const filePath = draftsFilePath(homeDir);
        await mkdirIfNeeded(join(homeDir, DRAFTS_DIRNAME));
        const release = await acquireFileLock(filePath);
        try {
          const file = await readForWrite(filePath);
          pruneTombstones(file, now);
          const result = await fn(file);
          // Write on every mutation, including a prune-only one, so aged
          // tombstones leave the file on the next write.
          await persist(filePath, file);
          resolve(result);
        } finally {
          await release();
        }
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * The drafts of `files`, or null when there is no readable drafts file. That is
 * not the same as none: a page that has some must not take them for deleted.
 */
export async function listDrafts(homeDir: string, files: string[]): Promise<StoredDraft[] | null> {
  let raw: string;
  try {
    raw = await retryTransient(() => readFile(draftsFilePath(homeDir), 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const file = sanitizeFile(parsed);
  if (!file) return null;
  const wanted = new Set(files);
  return Object.values(file.drafts).filter((d) => wanted.has(d.file));
}

/** Without `basedOn`, from a page older than it, the higher `rev` wins. */
export async function upsertDraft(
  homeDir: string,
  draft: StoredDraft,
  opts: ByTextOptions = {},
): Promise<PutResult> {
  const now = (opts.now ?? Date.now)();
  const { basedOn, mayOpen } = opts;
  return serialized(
    homeDir,
    async (file) => {
      if (basedOn) {
        await checkReach(file, draft.file, draft.id, [draft.commentId, ...basedOn], mayOpen);
        return putText(file, draft, basedOn);
      }
      const stored = file.drafts[draft.id];
      if (stored && stored.file !== draft.file) throw new DraftFileMismatchError();
      const tombstone = file.tombstones[draft.id];
      if (tombstone && draft.rev <= tombstone.rev) return { applied: false, current: null };
      if (stored && draft.rev <= stored.rev) return { applied: false, current: stored };
      const past = remember([stored?.seen ?? tombstone?.seen, stored && [stored.commentId]]);
      let current: StoredDraft = past.length > 0 ? { ...draft, seen: past } : draft;
      if (stored?.text === draft.text) {
        current = { ...draft, commentId: stored.commentId, seen: stored.seen };
      } else if (stored || past.includes(draft.commentId)) {
        // Such a page keeps the comment id when it rewords a draft, also one
        // that another window posted or discarded meanwhile. The new text gets
        // an id of its own here, so no page of today takes it for the old one.
        const seen = remember([past, [draft.commentId]]);
        current = { ...draft, commentId: randomUUID(), seen };
      }
      file.drafts[draft.id] = current;
      delete file.tombstones[draft.id];
      return { applied: true, current };
    },
    now,
  );
}

/** Without `basedOn`, from a page older than it, whatever is stored goes. */
export async function deleteDraft(
  homeDir: string,
  id: string,
  file: string,
  rev: number,
  opts: ByTextOptions = {},
): Promise<{ rev: number; other: StoredDraft | null }> {
  const now = (opts.now ?? Date.now)();
  const { basedOn, mayOpen } = opts;
  return serialized(
    homeDir,
    async (data) => {
      if (basedOn) {
        await checkReach(data, file, id, basedOn, mayOpen);
        return deleteTexts(data, id, rev, basedOn, now);
      }
      const stored = data.drafts[id];
      if (stored && stored.file !== file) throw new DraftFileMismatchError();
      return deleteTexts(data, id, rev, stored ? [stored.commentId] : [], now);
    },
    now,
  );
}

/**
 * Re-point every draft of `from` at `to` after the file is renamed. Ids, revs
 * and text stay as they are: a rev only orders writes to one draft, and the
 * move writes none, so a client's next upsert still wins by its own rev.
 * No tombstone is needed because no id goes away. Returns how many moved.
 */
export async function moveDrafts(
  homeDir: string,
  from: string,
  to: string,
  opts: DraftStoreOptions = {},
): Promise<number> {
  const now = (opts.now ?? Date.now)();
  return serialized(
    homeDir,
    (data) => {
      let moved = 0;
      for (const stored of Object.values(data.drafts)) {
        if (stored.file !== from) continue;
        stored.file = to;
        moved += 1;
      }
      return moved;
    },
    now,
  );
}

/** Forget every draft of a file that was moved to the Trash. Returns how many. */
export async function dropDrafts(
  homeDir: string,
  file: string,
  opts: DraftStoreOptions = {},
): Promise<number> {
  const now = (opts.now ?? Date.now)();
  return serialized(
    homeDir,
    (data) => {
      let dropped = 0;
      for (const stored of Object.values(data.drafts)) {
        if (stored.file !== file) continue;
        bury(data, stored, stored.rev, now);
        dropped += 1;
      }
      return dropped;
    },
    now,
  );
}
