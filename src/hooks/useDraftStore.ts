import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { newDraftIds, samePassage, type StoredDraft } from '../lib/comment-drafts';
import { REJECTED, deleteDraftRequest, fetchDrafts, putDraft } from '../lib/drafts-client';
import { randomId } from '../lib/random-id';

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

/**
 * The drafts of the open files. The same file can be open in another window,
 * so two rules hold here. A comment id names one text: rewording a draft gives
 * it a new one. And a draft id never changes hands: what another window made of
 * a draft comes in as a draft of its own, so a card, the composer or a post
 * holding an id never ends up on words the reader did not see. The ids here and
 * on the server can differ for that reason; the server goes by the texts
 * (`basedOn`, server/comment-drafts.ts).
 */
export interface DraftStore {
  draftsFor(file: string): StoredDraft[];
  countFor(file: string): number;
  /** The drafts of `file` have not been read from disk yet: more may turn up. */
  isLoading(file: string): boolean;
  get(id: string): StoredDraft | undefined;
  /**
   * Records a draft and schedules its write. A changed text gets a new comment
   * id, whatever `d` carries: read it off the returned record. `quiet` skips
   * the re-render: for the composer's keystrokes, whose text nothing on screen
   * reads from the store (the composer shows its own). `get`, the writes, a
   * flush and pagehide still see it at once.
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
  /** Undoes a `remove`: a new draft with the same words, on the same passage. */
  restore(d: StoredDraft): void;
  /**
   * Reads the drafts of the open files again: what another window posted,
   * discarded or reworded goes here too, unless it has unsaved words here.
   */
  refresh(): void;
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
   * both loaded marks are cleared, and `renamedTo` is read afresh, for what is
   * not here yet.
   */
  release(file: string, renamedTo?: string): void;
  /** The file was moved to the Trash: its drafts go from memory, with no server write. */
  forgetFile(file: string): void;
  saveError: boolean;
}

type Op =
  | { kind: 'put'; draft: StoredDraft }
  | { kind: 'delete'; file: string; rev: number; basedOn: readonly string[] };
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

/** What this page knows of the server's copy of a draft. Texts by comment id. */
interface Known {
  /** The text it is known to hold, or null before the first write is answered. */
  saved: string | null;
  /** `saved` and every text sent since: the ones the next write may replace. */
  basedOn: readonly string[];
  /** When the record or this last changed, on the page's own count (`tick`). */
  at: number;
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

/** Whether `d` says nothing `prior` does not already. */
function sameDraft(prior: StoredDraft, d: Omit<StoredDraft, 'rev' | 'updatedAt'>): boolean {
  return (
    prior.commentId === d.commentId &&
    prior.text === d.text &&
    prior.file === d.file &&
    prior.author === d.author &&
    prior.prefillPristine === d.prefillPristine &&
    prior.failed === d.failed &&
    prior.underDiff === d.underDiff &&
    prior.docHash === d.docHash &&
    samePassage(prior.selection, d.selection)
  );
}

/** Whether another window has moved the text of `local` since: `d` is its record. */
function movedSince(d: StoredDraft, local: StoredDraft): boolean {
  // Two windows can move it in one millisecond: the one stored counts then.
  return d.updatedAt === local.updatedAt
    ? !samePassage(d.selection, local.selection)
    : d.updatedAt > local.updatedAt;
}

function retryDelay(failures: number): number {
  return RETRY_DELAYS_MS[failures - 1] ?? RETRY_STEADY_MS;
}

export function useDraftStore(openFiles: readonly string[]): DraftStore {
  const [version, setVersion] = useState(0);
  const [saveError, setSaveError] = useState(false);
  const saveErrorRef = useRef(false);

  const drafts = useRef(new Map<string, StoredDraft>());
  const known = useRef(new Map<string, Known>());
  /** Texts this page has or had, by comment id: a late answer cannot bring one back. */
  const texts = useRef(new Set<string>());
  /** Every draft id this page has used, for `letIn`: none is used for another draft. */
  const usedIds = useRef(new Set<string>());
  /** The id a draft has on the server, where it is not its id here. */
  const serverIds = useRef(new Map<string, string>());
  const tick = useRef(0);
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
  /** The newest `refresh` read of each file: an older one's answer is out of date. */
  const refreshing = useRef(new Map<string, number>());
  /** Files to read again as soon as they can be: loaded, and not held. */
  const due = useRef(new Set<string>());
  /** The files open at the last change of them, to tell a tab opened again. */
  const wereOpen = useRef<readonly string[]>([]);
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

  /** Notes that the server holds `text` for a draft here, and nothing newer of it. */
  const setSaved = useCallback((id: string, text: string) => {
    known.current.set(id, { saved: text, basedOn: [text], at: ++tick.current });
  }, []);

  /** Takes a draft off this page only: it is not in the store any more. */
  const drop = useCallback((id: string) => {
    drafts.current.delete(id);
    known.current.delete(id);
  }, []);

  /**
   * Takes in a record from the server. Returns the id it has here when its text
   * is new to this page, true when a draft here changed, and false otherwise.
   * `asked`: it came with the drafts of a file this page has open, so that is
   * its file, whatever name it is known by here.
   */
  const letIn = useCallback(
    (d: StoredDraft, asked = false): string | boolean => {
      for (const [id, local] of drafts.current) {
        if (local.commentId !== d.commentId) continue;
        // The same words: at most its place or a flag is news.
        if (entries.current.has(id) || heldFiles.current.has(local.file)) return false;
        setSaved(id, d.commentId);
        serverIds.current.set(id, d.id);
        const file = asked ? d.file : local.file;
        const moved = movedSince(d, local);
        if (!moved && file === local.file) return false;
        drafts.current.set(id, { ...(moved ? d : local), id, file });
        return true;
      }
      if (texts.current.has(d.commentId)) return false;
      const id = usedIds.current.has(d.id) ? newDraftIds().id : d.id;
      usedIds.current.add(id);
      serverIds.current.set(id, d.id);
      texts.current.add(d.commentId);
      drafts.current.set(id, { ...d, id });
      setSaved(id, d.commentId);
      return id;
    },
    [setSaved],
  );

  const refreshRef = useRef(() => {});
  const readDueRef = useRef(() => {});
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
      // The texts this write may replace, as they are now: the ones sent from
      // here on are not its business.
      const text = op.kind === 'put' ? op.draft.commentId : null;
      const mine = known.current.get(id);
      const basedOn = op.kind === 'delete' ? op.basedOn : (mine?.basedOn ?? []);
      if (text !== null && drafts.current.has(id)) {
        texts.current.add(text);
        known.current.set(id, {
          saved: mine?.saved ?? null,
          basedOn: [...basedOn.filter((t) => t !== text), text],
          at: ++tick.current,
        });
      }
      const run = async () => {
        const words = op.kind === 'put' ? op.draft.text : null;
        const there = serverIds.current.get(id) ?? id;
        const put =
          op.kind === 'put'
            ? await putDraft({ ...op.draft, id: there }, basedOn, { keepalive })
            : null;
        const del =
          op.kind === 'delete'
            ? await deleteDraftRequest(there, op.file, op.rev, basedOn, { keepalive })
            : null;
        const result = put ?? del;
        entry.inflight = null;
        // A flush sent a newer op for this id past this one: that op owns the
        // id now. The server goes by the texts, whichever lands last, so
        // there is nothing left to do here, even on a failure.
        if (entries.current.get(id) !== entry) {
          scheduleRef.current();
          return;
        }
        const ok = result !== null;
        let changed = false;
        /** Another window's words are in it: read them, as they are by now. */
        let conflict = false;
        if (result === REJECTED) {
          // Refused for good: a put keeps the local copy so no text is lost, a
          // delete its local tombstone, and neither is sent again.
          resendMoved();
        } else if (result !== null) {
          const local = drafts.current.get(id);
          if (put && put !== REJECTED && text !== null && local) {
            // A server older than this page refuses what it already has.
            const hasIt = put.draft?.commentId === text && put.draft.text === words;
            if (put.applied || hasIt) {
              setSaved(id, text);
              if (put.draft) serverIds.current.set(id, put.draft.id);
              // The same words were moved in another window meanwhile.
              if (!entry.next && put.draft && movedSince(put.draft, local)) {
                drafts.current.set(id, { ...put.draft, id, file: local.file });
                changed = true;
              }
            } else if (local.commentId === text) {
              // Posted, discarded or reworded in another window since these
              // words were stored. Words typed here since are another text,
              // which the next write stores beside whatever is there.
              drop(id);
              texts.current.delete(text);
              entry.next = null;
              changed = true;
              conflict = true;
            }
          }
          if (result.other) conflict = true;
        }
        if (changed) bump();
        // Not from this answer: it can be older than a read made since.
        if (conflict) refreshRef.current();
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
          if (entry.next?.kind === 'delete') {
            // Deleted meanwhile: only that is worth sending again. It names the
            // text of this write too, in case it did land.
            const { file, rev, basedOn: texts } = entry.next;
            entry.current = { kind: 'delete', file, rev, basedOn: texts };
            entry.next = null;
          }
          // The retry goes to the draft's file as it is by then.
          const again = entry.current === op ? retargeted() : null;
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
    [bump, drop, refreshSaveError, setSaved],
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
      } else if (existing.inflight) {
        // Never replace an attempt on the wire: order matters.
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
   * Safe whichever lands first: the later op names the text of the earlier one
   * among those it replaces or deletes, so the server leaves out an earlier
   * one that comes late. Nothing is ever queued behind a delete.
   */
  const sendNextNow = useCallback(
    (id: string, e: Entry, keepalive: boolean) => {
      if (!e.inflight || !e.next) return;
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
      if (prior && sameDraft(prior, d)) {
        // Nothing to store twice, and no claim to be the latest: another window
        // may have moved it since. Only sent sooner, or again after a refusal.
        const e = entries.current.get(d.id);
        const out = e ? e.inflight && !e.next : known.current.get(d.id)?.saved === d.commentId;
        if (!out) {
          const delay = opts?.immediate ? 0 : DRAFT_SAVE_DEBOUNCE_MS;
          enqueue(d.id, { kind: 'put', draft: prior }, delay);
        }
        if (!opts?.quiet) bump();
        return prior;
      }
      const stored: StoredDraft = {
        ...d,
        commentId: prior && prior.text !== d.text ? randomId() : d.commentId,
        rev: (prior?.rev ?? 0) + 1,
        // Always later than what it changes: two moves can share a millisecond.
        updatedAt: Math.max(Date.now(), (prior?.updatedAt ?? 0) + 1),
      };
      usedIds.current.add(d.id);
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
      const sent = known.current.get(id)?.basedOn ?? [];
      const basedOn = [...sent.filter((t) => t !== d.commentId), d.commentId];
      texts.current.add(d.commentId);
      drop(id);
      tombstones.current.set(id, { file: d.file, rev });
      enqueue(id, { kind: 'delete', file: d.file, rev, basedOn }, 0);
      bump();
    },
    [bump, drop, enqueue],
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

  // As a draft of its own: the delete may still be on its way, and naming the
  // old id or text again would send this after it.
  const restore = useCallback(
    (d: StoredDraft) => {
      const file = tombstones.current.get(d.id)?.file ?? d.file;
      upsert({ ...d, ...newDraftIds(), file }, { immediate: true });
    },
    [upsert],
  );

  const flush = useCallback(() => {
    void flushNow(false);
  }, [flushNow]);

  const hold = useCallback(
    (file: string) => {
      heldFiles.current.add(file);
      // A read answered between the rename and `release` would find none left.
      if (refreshing.current.delete(file)) due.current.add(file);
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
          refreshing.current.delete(f);
          due.current.delete(f);
        }
        // Not a tab opened again, which would read it once more.
        wereOpen.current = [...wereOpen.current, renamedTo];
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
      else readDueRef.current();
    },
    [bump, isLoading, schedule, start],
  );

  const forgetFile = useCallback(
    (file: string) => {
      heldFiles.current.delete(file);
      for (const [id, d] of drafts.current) {
        if (d.file !== file) continue;
        // One the server still has shows again if the file is put back.
        texts.current.delete(d.commentId);
        drop(id);
      }
      for (const [id, t] of tombstones.current) if (t.file === file) tombstones.current.delete(id);
      for (const [id, e] of [...entries.current]) {
        // One on the wire finds its entry gone when it answers, and stops there.
        if (opFile(e.current) === file) entries.current.delete(id);
        else if (e.next && opFile(e.next) === file) e.next = null;
      }
      loaded.current.delete(file);
      loading.current.delete(file);
      refreshing.current.delete(file);
      due.current.delete(file);
      clearedUnloaded.current.delete(file);
      refreshSaveError();
      schedule();
      bump();
    },
    [bump, drop, refreshSaveError, schedule],
  );

  // Load every open file's drafts once; a newly opened file fetches only itself.
  const filesKey = openFiles.join('\0');
  const loadFilesRef = useRef<(files: string[]) => void>(() => {});
  const openFilesRef = useRef<string[]>([]);
  openFilesRef.current = filesKey === '' ? [] : filesKey.split('\0');
  /** After a read that failed. One slot covers every file still to be read. */
  const readLater = useCallback(() => {
    if (loadRetry.current) return;
    loadRetry.current = setTimeout(() => {
      loadRetry.current = null;
      loadFilesRef.current(openFilesRef.current);
      readDueRef.current();
    }, LOAD_RETRY_MS);
  }, []);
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
          readLater();
          return;
        }
        // Files the server skipped as rejected stay marked loaded: no retry.
        for (const d of result.drafts) {
          if (dropped.has(d.file)) continue;
          const came = letIn(d, true);
          if (typeof came !== 'string') continue;
          // Delete all ran before this one arrived. One written since, in
          // another window, was not there to be deleted.
          const clearedAt = clearedUnloaded.current.get(d.file);
          if (clearedAt !== undefined && d.updatedAt <= clearedAt) remove(came);
        }
        // While a rename is out, this answer may have been read after the
        // server moved the drafts: release settles the mark then.
        for (const f of live) if (!heldFiles.current.has(f)) clearedUnloaded.current.delete(f);
        // Even with nothing new: isLoading has changed.
        if (live.length > 0) bump();
        readDueRef.current();
      });
    },
    [bump, letIn, readLater, remove],
  );
  loadFilesRef.current = loadFiles;
  useEffect(() => {
    const files = filesKey === '' ? [] : filesKey.split('\0');
    const before = new Set(wereOpen.current);
    wereOpen.current = files;
    // A tab opened again: its drafts may have changed in another window.
    const again = (f: string) => loaded.current.has(f) && !loading.current.has(f);
    if (files.some((f) => !before.has(f) && again(f))) refreshRef.current();
    loadFiles(files);
  }, [filesKey, loadFiles]);

  const readDue = useCallback(() => {
    const files = openFilesRef.current.filter(
      (f) =>
        due.current.has(f) &&
        loaded.current.has(f) &&
        !loading.current.has(f) &&
        !heldFiles.current.has(f),
    );
    if (files.length === 0 || !alive.current) return;
    const token = ++loadSeq.current;
    const since = tick.current;
    for (const f of files) {
      due.current.delete(f);
      refreshing.current.set(f, token);
    }
    void fetchDrafts(files).then((result) => {
      if (!alive.current) return;
      const live = new Set(files.filter((f) => refreshing.current.get(f) === token));
      for (const f of live) refreshing.current.delete(f);
      if (!result) {
        for (const f of live) due.current.add(f);
        if (live.size > 0) readLater();
        return;
      }
      // Not one the server could not read: that says nothing about its drafts.
      const read = new Set([...live].filter((f) => !result.skipped.includes(f)));
      const there = new Set(result.drafts.map((d) => d.commentId));
      let changed = false;
      for (const [id, d] of [...drafts.current]) {
        if (!read.has(d.file) || there.has(d.commentId)) continue;
        // Only one stored as it is here, with nothing on its way since before
        // the question was asked: the answer may be older than the rest.
        const mine = known.current.get(id);
        if (mine?.saved !== d.commentId || mine.at > since || entries.current.has(id)) continue;
        // It can come back: its file renamed there, and renamed back.
        texts.current.delete(d.commentId);
        drop(id);
        changed = true;
      }
      for (const d of result.drafts) {
        if (files.includes(d.file) && !live.has(d.file)) continue;
        if (letIn(d, true) !== false) changed = true;
      }
      if (changed) bump();
    });
  }, [bump, drop, letIn, readLater]);
  readDueRef.current = readDue;

  const refresh = useCallback(() => {
    for (const f of openFilesRef.current) due.current.add(f);
    readDue();
  }, [readDue]);
  refreshRef.current = refresh;

  // The reader comes to this window from another one that may have changed them.
  useEffect(() => {
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);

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
      refresh,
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
    refresh,
    flush,
    hold,
    settle,
    release,
    forgetFile,
  ]);
}
