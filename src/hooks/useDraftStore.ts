import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StoredDraft } from '../lib/comment-drafts';
import { REJECTED, deleteDraftRequest, fetchDrafts, putDraft } from '../lib/drafts-client';

export const DRAFT_SAVE_DEBOUNCE_MS = 300;
/** Typing that never pauses for the debounce is still written this often. */
export const DRAFT_SAVE_MAX_WAIT_MS = 2000;
/** Failed writes retry after 1s, 2s, 4s, then every 10s. */
const RETRY_DELAYS_MS = [1000, 2000, 4000];
const RETRY_STEADY_MS = 10_000;
/** Failures in a row before the user is told drafts are not being saved. */
const SAVE_ERROR_AFTER_FAILURES = 3;
const LOAD_RETRY_MS = 5000;
const FLUSH_ROUNDS = 3;

declare global {
  interface Window {
    /** Set while the draft store is mounted; the desktop shell calls it before
     *  quitting. Starts every pending draft write now and resolves when they settle. */
    __mdrFlushDrafts?: () => Promise<void>;
    /** Number of draft writes in flight or queued, a flush's superseded ones
     *  included until they settle. Read synchronously by the shell. */
    __mdrDraftsPending?: () => number;
    /** Set by App: sends every document write waiting out its debounce. The
     *  desktop shell calls it before quitting, beside __mdrFlushDrafts. */
    __mdrFlushDocs?: () => void;
    /** Number of document writes in flight or due. Read synchronously by the shell. */
    __mdrDocsPending?: () => number;
    /** Set by App: the desktop shell calls it once a quit's wait for writes is
     *  over. 'quit' when every file's text is on disk; otherwise it asks the
     *  reader (Keep editing / Quit anyway) and returns 'asking'. `cycle`
     *  numbers the quit: asked again within one, it returns the answer given. */
    __mdrConfirmQuit?: (cycle?: number) => import('../lib/quit-question').QuitAnswer;
    /** The reader's answer to that question, polled by the shell while 'asking'. */
    __mdrQuitAnswer?: () => import('../lib/quit-question').QuitAnswer;
    /** The shell gave up on quit `cycle` (the page went silent, the app stays
     *  open): closes the question it opened, if still up. */
    __mdrCancelQuit?: (cycle?: number) => void;
  }
}

export interface DraftStore {
  draftsFor(file: string): StoredDraft[];
  countFor(file: string): number;
  /** The drafts of `file` have not been read from disk yet: more may turn up. */
  isLoading(file: string): boolean;
  get(id: string): StoredDraft | undefined;
  /**
   * Records a draft and schedules its write. `quiet` skips the re-render:
   * for the composer's keystrokes, whose text nothing on screen reads from
   * the store (the composer shows its own). `get`, the writes, a flush and
   * pagehide still see it at once.
   */
  upsert(
    d: Omit<StoredDraft, 'rev' | 'updatedAt'>,
    opts?: { immediate?: boolean; quiet?: boolean },
  ): StoredDraft;
  remove(id: string): void;
  /**
   * For Delete all, after `remove` took what is here: the drafts of `file`
   * still on their way from disk go too when they arrive. Nothing to do once
   * the file's drafts have loaded.
   */
  removeUnloaded(file: string): void;
  restore(d: StoredDraft): void;
  flush(): void;
  /**
   * Holds the writes for `file`'s drafts while a rename or a trash of it is
   * out: changes are recorded and queued, not sent.
   */
  hold(file: string): void;
  /** Resolves once no write for `file`'s drafts is on the wire. */
  settle(file: string): Promise<void>;
  /**
   * Lifts `hold` and sends what queued meanwhile. With `renamedTo`, the
   * server already moved the drafts there: the drafts in memory and the
   * queued writes follow first. Loads still out for either name are dropped,
   * both loaded marks are cleared, and `renamedTo` is read afresh, merged
   * with what is here by rev.
   */
  release(file: string, renamedTo?: string): void;
  /** The file was moved to the Trash: its drafts go from memory, with no server write. */
  forgetFile(file: string): void;
  saveError: boolean;
}

type Op = { kind: 'put'; draft: StoredDraft } | { kind: 'delete'; file: string; rev: number };
type QueuedOp = Op & { notBefore: number; queuedAt: number };

interface Entry {
  current: Op;
  notBefore: number;
  /** When the oldest change `current` carries was queued; caps the debounce. */
  queuedAt: number;
  inflight: Promise<void> | null;
  failures: number;
  /**
   * The latest op issued while `current` was still unfinished; it runs after,
   * or at once on a flush (sendNextNow).
   */
  next: QueuedOp | null;
}

/** The file an op writes a draft of. */
function opFile(op: Op): string {
  return op.kind === 'put' ? op.draft.file : op.file;
}

/** `op` naming `to` when it names `from`, otherwise `op` itself. */
function withFile<T extends Op>(op: T, from: string, to: string): T {
  if (opFile(op) !== from) return op;
  return op.kind === 'put' ? { ...op, draft: { ...op.draft, file: to } } : { ...op, file: to };
}

function retryDelay(failures: number): number {
  return RETRY_DELAYS_MS[failures - 1] ?? RETRY_STEADY_MS;
}

export function useDraftStore(openFiles: readonly string[]): DraftStore {
  const [version, setVersion] = useState(0);
  const [saveError, setSaveError] = useState(false);
  const saveErrorRef = useRef(false);

  const drafts = useRef(new Map<string, StoredDraft>());
  /** Locally removed ids with the rev their delete carried. */
  const tombstones = useRef(new Map<string, { file: string; rev: number }>());
  const entries = useRef(new Map<string, Entry>());
  /**
   * Attempts a flush sent a newer op past while still on the wire. Their
   * entry has moved on; they are only waited for and counted.
   */
  const detached = useRef(new Map<Promise<void>, string>());
  /** Files whose draft writes are held by `hold`. */
  const heldFiles = useRef(new Set<string>());
  /** Flushes with keepalive running now: a write chained after one that
   *  answers during them goes out with keepalive too. */
  const keepaliveFlushes = useRef(0);
  const loaded = useRef(new Set<string>());
  /**
   * Files whose load is on the wire, with the token of that load. A rename
   * or a trash of the file drops the entry, and the load's answer for it is
   * then ignored: it describes the file as it was before.
   */
  const loading = useRef(new Map<string, number>());
  const loadSeq = useRef(0);
  /** Files whose drafts were all removed before they had loaded, and when. */
  const clearedUnloaded = useRef(new Map<string, number>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadRetry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  const bump = useCallback(() => {
    if (alive.current) setVersion((v) => v + 1);
  }, []);

  const refreshSaveError = useCallback(() => {
    let failing = false;
    for (const e of entries.current.values()) {
      if (e.failures >= SAVE_ERROR_AFTER_FAILURES) failing = true;
    }
    // Only on a change: a write landing while the reader types must not
    // re-render the app.
    if (alive.current && saveErrorRef.current !== failing) {
      saveErrorRef.current = failing;
      setSaveError(failing);
    }
  }, []);

  /** Applies a record from the server, unless local state says it is older or removed. */
  const mergeRemote = useCallback((d: StoredDraft): boolean => {
    const tomb = tombstones.current.get(d.id);
    if (tomb && d.rev <= tomb.rev) return false;
    const local = drafts.current.get(d.id);
    if (local && d.rev <= local.rev) return false;
    drafts.current.set(d.id, d);
    return true;
  }, []);

  const startRef = useRef<(id: string, keepalive: boolean) => void>(() => {});
  const scheduleRef = useRef<() => void>(() => {});

  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    let earliest = Infinity;
    for (const e of entries.current.values()) {
      if (!e.inflight && !heldFiles.current.has(opFile(e.current))) {
        earliest = Math.min(earliest, e.notBefore);
      }
    }
    if (earliest === Infinity) return;
    timer.current = setTimeout(
      () => {
        timer.current = null;
        const now = Date.now();
        for (const [id, e] of [...entries.current]) {
          if (!e.inflight && e.notBefore <= now) startRef.current(id, false);
        }
        scheduleRef.current();
      },
      Math.max(0, earliest - Date.now()),
    );
  }, []);
  scheduleRef.current = schedule;

  const start = useCallback(
    (id: string, keepalive: boolean) => {
      const entry = entries.current.get(id);
      if (!entry || entry.inflight) return;
      const op = entry.current;
      if (heldFiles.current.has(opFile(op))) return;
      /**
       * `op` again under its draft's file now, when a rename moved the draft
       * while `op` was on the wire; null when it did not move.
       */
      const retargeted = (): Op | null => {
        if (op.kind === 'put') {
          const local = drafts.current.get(op.draft.id);
          return local && local.file !== op.draft.file
            ? { kind: 'put', draft: { ...op.draft, file: local.file } }
            : null;
        }
        const tomb = tombstones.current.get(id);
        return tomb && tomb.file !== op.file ? { ...op, file: tomb.file } : null;
      };
      /** A refusal that only says the draft moved: send it again under its new file. */
      const resendMoved = () => {
        const again = retargeted();
        if (!again || entry.next) return;
        const now = Date.now();
        entry.next = { ...again, notBefore: now, queuedAt: now };
      };
      const run = async () => {
        let ok = false;
        if (op.kind === 'put') {
          const result = await putDraft(op.draft, { keepalive });
          if (result === REJECTED) {
            // Refused for good: keep the local copy so no text is lost, stop sending it.
            ok = true;
            resendMoved();
          } else if (result) {
            ok = true;
            if (result.draft) {
              if (!result.applied && mergeRemote(result.draft)) {
                // A newer record won. Our queued follow-up is moot if it is no newer.
                const next = entry.next;
                if (next?.kind === 'put' && next.draft.rev <= result.draft.rev) entry.next = null;
                bump();
              }
            } else if (!result.applied) {
              // Blocked by a tombstone: another client deleted it. Drop our copy
              // unless the user has typed since.
              const local = drafts.current.get(op.draft.id);
              if (local && local.rev === op.draft.rev && !entry.next) {
                drafts.current.delete(op.draft.id);
                bump();
              }
            }
          }
        } else {
          const serverRev = await deleteDraftRequest(id, op.file, op.rev, { keepalive });
          if (serverRev === REJECTED) {
            // Refused for good: the local tombstone stays, the op is dropped.
            ok = true;
            resendMoved();
          } else if (serverRev !== null) {
            ok = true;
            const tomb = tombstones.current.get(id);
            if (tomb && serverRev > tomb.rev) tomb.rev = serverRev;
            // A restore queued behind this delete chose its rev before the
            // server's was known; lift it above the tombstone.
            const next = entry.next;
            if (next?.kind === 'put' && next.draft.rev <= serverRev) {
              next.draft = { ...next.draft, rev: serverRev + 1 };
              if (drafts.current.has(id)) drafts.current.set(id, next.draft);
              bump();
            }
          }
        }
        entry.inflight = null;
        // A flush sent a newer op for this id past this one (never past a
        // delete, see sendNextNow): that op owns the id now, and the server
        // ignores the lower rev of two puts, or a put below a delete,
        // whichever lands last, so there is nothing left to do here, even on
        // a failure.
        if (entries.current.get(id) !== entry) {
          scheduleRef.current();
          return;
        }
        if (ok) {
          if (entry.next) {
            const { notBefore, queuedAt, ...rest } = entry.next;
            entries.current.set(id, {
              current: rest as Op,
              notBefore,
              queuedAt,
              inflight: null,
              failures: 0,
              next: null,
            });
          } else {
            entries.current.delete(id);
          }
        } else {
          entry.failures += 1;
          entry.notBefore = Date.now() + retryDelay(entry.failures);
          // The retry goes to the draft's file as it is by then.
          const again = retargeted();
          if (again) entry.current = again;
        }
        refreshSaveError();
        const after = entries.current.get(id);
        if (ok && after && after.notBefore <= Date.now()) {
          startRef.current(id, keepalive || keepaliveFlushes.current > 0);
        }
        scheduleRef.current();
      };
      entry.inflight = run();
    },
    [bump, mergeRemote, refreshSaveError],
  );
  startRef.current = start;

  /** Queues an op for an id behind whatever is already queued or in flight. */
  const enqueue = useCallback(
    (id: string, op: Op, delayMs: number) => {
      const now = Date.now();
      const notBefore = now + delayMs;
      // A change replacing one not yet sent keeps its queue time, so typing
      // with no pause long enough for the debounce is still written every
      // DRAFT_SAVE_MAX_WAIT_MS.
      const capped = (queuedAt: number) => Math.min(notBefore, queuedAt + DRAFT_SAVE_MAX_WAIT_MS);
      const existing = entries.current.get(id);
      if (!existing) {
        entries.current.set(id, {
          current: op,
          notBefore,
          queuedAt: now,
          inflight: null,
          failures: 0,
          next: null,
        });
      } else if (existing.inflight || existing.current.kind === 'delete') {
        // Never replace a delete or an attempt on the wire: order matters.
        const queuedAt = existing.next?.queuedAt ?? now;
        existing.next = { ...op, notBefore: capped(queuedAt), queuedAt };
      } else {
        existing.current = op;
        // A write that is failing keeps to its own retry pace.
        existing.notBefore = existing.failures === 0 ? capped(existing.queuedAt) : notBefore;
        existing.next = null;
      }
      if (delayMs <= 0) {
        const e = entries.current.get(id)!;
        if (!e.inflight && e.notBefore <= Date.now()) start(id, false);
      }
      schedule();
    },
    [schedule, start],
  );

  /**
   * Sends the op queued behind an attempt still on the wire now, rather than
   * once that attempt answers: a page going away or a quit may not wait that
   * long. The attempt is kept, waited for and counted, until it settles.
   *
   * Safe behind a put: the server ignores a put whose rev is not above the
   * stored one, and a delete wins over any put. Never behind a delete: the
   * server's delete is unconditional (it removes whatever is stored, at any
   * rev), so a restore landing first would be wiped by it. A restore waits
   * for its delete to answer, which also lifts its rev above the server's
   * tombstone; the flush waits for both.
   */
  const sendNextNow = useCallback(
    (id: string, e: Entry, keepalive: boolean) => {
      if (!e.inflight || !e.next || e.current.kind === 'delete') return;
      const sent = e.inflight;
      detached.current.set(sent, opFile(e.current));
      void sent.then(() => detached.current.delete(sent));
      const { notBefore, queuedAt, ...rest } = e.next;
      e.next = null;
      entries.current.set(id, {
        current: rest as Op,
        notBefore,
        queuedAt,
        inflight: null,
        failures: 0,
        next: null,
      });
      start(id, keepalive);
    },
    [start],
  );

  const flushNow = useCallback(
    async (keepalive: boolean) => {
      if (keepalive) keepaliveFlushes.current += 1;
      try {
        for (let round = 0; round < FLUSH_ROUNDS; round++) {
          const waits: Promise<void>[] = [];
          for (const [id, e] of [...entries.current]) {
            if (e.inflight) sendNextNow(id, e, keepalive);
            else start(id, keepalive);
            const latest = entries.current.get(id);
            if (latest?.inflight) waits.push(latest.inflight);
          }
          waits.push(...detached.current.keys());
          if (waits.length === 0) break;
          await Promise.all(waits);
        }
      } finally {
        if (keepalive) keepaliveFlushes.current -= 1;
      }
      schedule();
    },
    [schedule, start, sendNextNow],
  );

  const upsert = useCallback<DraftStore['upsert']>(
    (d, opts) => {
      const prior = drafts.current.get(d.id);
      const tomb = tombstones.current.get(d.id);
      const rev = Math.max(prior?.rev ?? 0, tomb?.rev ?? 0) + 1;
      const stored: StoredDraft = { ...d, rev, updatedAt: Date.now() };
      drafts.current.set(d.id, stored);
      enqueue(d.id, { kind: 'put', draft: stored }, opts?.immediate ? 0 : DRAFT_SAVE_DEBOUNCE_MS);
      if (!opts?.quiet) bump();
      return stored;
    },
    [bump, enqueue],
  );

  const remove = useCallback(
    (id: string) => {
      const d = drafts.current.get(id);
      if (!d) return;
      const rev = d.rev + 1;
      drafts.current.delete(id);
      tombstones.current.set(id, { file: d.file, rev });
      enqueue(id, { kind: 'delete', file: d.file, rev }, 0);
      bump();
    },
    [bump, enqueue],
  );

  // A load that failed waits for its retry with neither mark.
  const isLoading = useCallback(
    (file: string) => loading.current.has(file) || !loaded.current.has(file),
    [],
  );

  const removeUnloaded = useCallback(
    (file: string) => {
      if (isLoading(file)) clearedUnloaded.current.set(file, Date.now());
    },
    [isLoading],
  );

  const restore = useCallback(
    (d: StoredDraft) => {
      const tomb = tombstones.current.get(d.id);
      const rev = Math.max(d.rev, drafts.current.get(d.id)?.rev ?? 0, tomb?.rev ?? 0) + 1;
      const restored: StoredDraft = { ...d, rev, updatedAt: Date.now() };
      drafts.current.set(d.id, restored);
      enqueue(d.id, { kind: 'put', draft: restored }, 0);
      bump();
    },
    [bump, enqueue],
  );

  const flush = useCallback(() => {
    void flushNow(false);
  }, [flushNow]);

  const hold = useCallback(
    (file: string) => {
      heldFiles.current.add(file);
      schedule();
    },
    [schedule],
  );

  const settle = useCallback(async (file: string) => {
    for (;;) {
      const waits: Promise<void>[] = [];
      for (const e of entries.current.values()) {
        if (e.inflight && opFile(e.current) === file) waits.push(e.inflight);
      }
      for (const [sent, f] of detached.current) if (f === file) waits.push(sent);
      if (waits.length === 0) return;
      await Promise.all(waits);
    }
  }, []);

  const release = useCallback(
    (file: string, renamedTo?: string) => {
      heldFiles.current.delete(file);
      if (renamedTo !== undefined && renamedTo !== file) {
        for (const [id, d] of drafts.current) {
          if (d.file === file) drafts.current.set(id, { ...d, file: renamedTo });
        }
        for (const t of tombstones.current.values()) if (t.file === file) t.file = renamedTo;
        for (const e of entries.current.values()) {
          // An op on the wire keeps the old name. Nothing should be: the
          // caller holds the file and settles it before the rename request,
          // so the server moves every draft it has. A release while an op is
          // still out is not covered: a refusal of it is sent again under
          // the new name, but a put the server takes (a new draft landing
          // after the move) stays stored under the old one.
          if (!e.inflight) e.current = withFile(e.current, file, renamedTo);
          if (e.next) e.next = withFile(e.next, file, renamedTo);
        }
        // Neither name's loaded mark says anything now: a load of the old
        // name may have read before or after the server moved the drafts,
        // and the new name's mark (a tab on it closed earlier) is older than
        // the move. Loads still out for either are dropped, and the new name
        // is read afresh below. Its answer merges like any load: a record
        // here with the same or a newer rev (typing held during the rename)
        // and a local delete both win over it.
        for (const f of [file, renamedTo]) {
          loading.current.delete(f);
          loaded.current.delete(f);
        }
        // The mark of a file that had the new name before says nothing about
        // this one's drafts.
        const clearedAt = clearedUnloaded.current.get(file);
        clearedUnloaded.current.delete(file);
        clearedUnloaded.current.delete(renamedTo);
        if (clearedAt !== undefined) clearedUnloaded.current.set(renamedTo, clearedAt);
        bump();
      } else if (!isLoading(file)) {
        clearedUnloaded.current.delete(file);
      }
      const now = Date.now();
      for (const [id, e] of [...entries.current]) {
        if (!e.inflight && e.notBefore <= now) start(id, false);
      }
      schedule();
      if (renamedTo !== undefined && renamedTo !== file) loadFilesRef.current([renamedTo]);
    },
    [bump, isLoading, schedule, start],
  );

  const forgetFile = useCallback(
    (file: string) => {
      heldFiles.current.delete(file);
      for (const [id, d] of drafts.current) if (d.file === file) drafts.current.delete(id);
      for (const [id, t] of tombstones.current) if (t.file === file) tombstones.current.delete(id);
      for (const [id, e] of [...entries.current]) {
        // One on the wire finds its entry gone when it answers, and stops there.
        if (opFile(e.current) === file) entries.current.delete(id);
        else if (e.next && opFile(e.next) === file) e.next = null;
      }
      loaded.current.delete(file);
      loading.current.delete(file);
      clearedUnloaded.current.delete(file);
      refreshSaveError();
      schedule();
      bump();
    },
    [bump, refreshSaveError, schedule],
  );

  // Load every open file's drafts once; a newly opened file fetches only itself.
  const filesKey = openFiles.join('\0');
  const loadFilesRef = useRef<(files: string[]) => void>(() => {});
  const openFilesRef = useRef<string[]>([]);
  openFilesRef.current = filesKey === '' ? [] : filesKey.split('\0');
  const loadFiles = useCallback(
    (files: string[]) => {
      const fresh = files.filter((f) => !loaded.current.has(f));
      if (fresh.length === 0) return;
      const token = ++loadSeq.current;
      for (const f of fresh) {
        loaded.current.add(f);
        loading.current.set(f, token);
      }
      void fetchDrafts(fresh).then((result) => {
        if (!alive.current) return;
        // Files renamed or trashed while this load was out are not this
        // load's any more (see `loading`).
        const dropped = new Set(fresh.filter((f) => loading.current.get(f) !== token));
        const live = fresh.filter((f) => !dropped.has(f));
        for (const f of live) loading.current.delete(f);
        if (!result) {
          for (const f of live) loaded.current.delete(f);
          // One retry slot covers every file that is still unloaded.
          if (!loadRetry.current) {
            loadRetry.current = setTimeout(() => {
              loadRetry.current = null;
              loadFilesRef.current(openFilesRef.current);
            }, LOAD_RETRY_MS);
          }
          return;
        }
        // Files the server skipped as rejected stay marked loaded: no retry.
        for (const d of result.drafts) {
          if (dropped.has(d.file)) continue;
          const isNew = !drafts.current.has(d.id);
          if (!mergeRemote(d)) continue;
          // Delete all ran before this one arrived. One written since, in
          // another window, was not there to be deleted.
          const clearedAt = clearedUnloaded.current.get(d.file);
          if (isNew && clearedAt !== undefined && d.updatedAt <= clearedAt) remove(d.id);
        }
        // While a rename is out, this answer may have been read after the
        // server moved the drafts: release settles the mark then.
        for (const f of live) if (!heldFiles.current.has(f)) clearedUnloaded.current.delete(f);
        // Even with nothing new: isLoading has changed.
        if (live.length > 0) bump();
      });
    },
    [bump, mergeRemote, remove],
  );
  loadFilesRef.current = loadFiles;
  useEffect(() => {
    loadFiles(filesKey === '' ? [] : filesKey.split('\0'));
  }, [filesKey, loadFiles]);

  useEffect(() => {
    alive.current = true;
    schedule();
    const onPageHide = () => void flushNow(true);
    const flushAll = () => flushNow(true);
    const pending = () => entries.current.size + detached.current.size;
    window.addEventListener('pagehide', onPageHide);
    window.__mdrFlushDrafts = flushAll;
    window.__mdrDraftsPending = pending;
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      if (window.__mdrFlushDrafts === flushAll) delete window.__mdrFlushDrafts;
      if (window.__mdrDraftsPending === pending) delete window.__mdrDraftsPending;
      void flushNow(true);
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
      if (loadRetry.current) clearTimeout(loadRetry.current);
    };
  }, [flushNow, schedule]);

  return useMemo<DraftStore>(() => {
    void version;
    return {
      draftsFor: (file) =>
        [...drafts.current.values()]
          .filter((d) => d.file === file)
          .sort((a, b) => a.createdAt - b.createdAt),
      countFor: (file) => {
        let n = 0;
        for (const d of drafts.current.values()) if (d.file === file) n++;
        return n;
      },
      isLoading,
      get: (id) => drafts.current.get(id),
      upsert,
      remove,
      removeUnloaded,
      restore,
      flush,
      hold,
      settle,
      release,
      forgetFile,
      saveError,
    };
  }, [
    version,
    saveError,
    upsert,
    remove,
    removeUnloaded,
    isLoading,
    restore,
    flush,
    hold,
    settle,
    release,
    forgetFile,
  ]);
}
