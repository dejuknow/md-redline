/**
 * Keeps each open file's text in step with the file on disk, where agents
 * write too. One record per file holds the whole picture: the disk version
 * the tab's text was built on, the tab's text, which of its edits are the
 * reader's own and which of those are on disk, the one write in flight, and a
 * disk version held apart when both sides changed. Every sighting of the file
 * (a watcher frame, a read, a refused save) goes through `observe`, and every
 * write goes through the record's one writer, so the rules live in one place.
 *
 * Versions are named by content (`rev`, from the server) and ordered by the
 * server's stamps, never by mtime: `seq` within one server process, which
 * `boot` names. Which of two processes came later is worked out from what the
 * page asked and when (see `mark`), not from their boots: a clock set back
 * between two starts puts those in the wrong order (#425).
 */

export interface DiskVersion {
  content: string;
  rev: string;
  seq: number;
  boot: string;
  mtime?: number;
}

/** The file is gone (deleted or moved) as of this stamp. */
export interface GoneVersion {
  gone: true;
  seq: number;
  boot: string;
}

export type Observation = DiskVersion | GoneVersion;

export const isGone = (v: Observation): v is GoneVersion => 'gone' in v;

/** When the server was asked for something: see `FileSync.mark`. */
export type Mark = number & { readonly __mark: true };

/** What the shown conflict is about: a version's rev, or 'gone'. */
export const heldKey = (v: Observation): string => (isGone(v) ? 'gone' : v.rev);

export type PutResult =
  | { ok: true; rev: string; seq: number; boot: string; mtime?: number }
  | { ok: false; conflict: Observation }
  | { ok: false; error: string };

export interface FileSyncHooks {
  /**
   * Text from disk replaces the tab's: the tab had nothing of the reader's
   * off disk. `prior` is the text it replaces, as the store held it (a
   * render may not have caught up with it yet). Runs synchronously inside the decision, so nothing can type into
   * the old text in between. The caller may derive text from it (reply
   * timestamps) and hand that back with `edit(..., { user: false })`. `base`
   * is the last version that was on disk, as far as the page knew; left out
   * when work of the reader's goes back on this one right after (`takeDisk`).
   */
  install(path: string, version: DiskVersion, prior: string, base?: string): void;
  /** Both sides changed: the tab keeps its text, `version` waits for the reader. */
  hold(path: string, version: Observation): void;
  /** Anything about the record changed (save state, hold, failure). */
  changed(path: string): void;
  /** A write landed. */
  saved?(path: string): void;
  /**
   * The reader's text is about to be sent, to take the place of `before`. What
   * this answers is called if it does not get there.
   */
  sending?(path: string, before: string, after: string): (() => void) | undefined;
  /**
   * The reader's text took the place of `before` on disk (null: the file was
   * gone). Told for a tab closed or reloaded since too: the file changed
   * either way.
   */
  wrote?(path: string, before: string | null, after: string): void;
  /** A write failed for a reason other than a conflict. */
  failed?(path: string, message: string): void;
  /**
   * Something came from a server process new to the page, asked for too early to
   * tell whether that is the one serving (see `FileSync.mark`). Whoever can asks
   * for every file again: what comes of that can be told.
   */
  unplaced?(): void;
}

export interface FileSyncOptions {
  /**
   * Writes `content` if the file still holds `expectedRev`; null means the
   * file must not exist (Keep my edits over a deletion recreates it, and must
   * not go over a file someone else created meanwhile).
   */
  put(path: string, content: string, expectedRev: string | null): Promise<PutResult>;
  hooks: FileSyncHooks;
}

export type SaveState = 'saving' | 'saved' | 'failed';

/** A text the disk's takes the place of, and what it was built on (see `takeDisk`). */
export interface ReplacedText {
  base: string;
  /** See `unheardOf`. */
  unheard: readonly string[];
  local: string;
}

export type TakeDiskResult =
  | 'installed'
  | 'held'
  | 'gone'
  | 'stale-choice'
  | 'typing'
  | 'superseded'
  | 'read-failed'
  | 'save-failed';

interface InFlight {
  text: string;
  gen: number;
  /** Another version was taken in (adopted or installed) after it went out. */
  superseded?: boolean;
}

interface FileRecord {
  /** The disk version `local` was built on. Null: nothing to save against. */
  base: (DiskVersion & { recreate?: boolean }) | null;
  /** The newest stamp taken in. */
  head: { seq: number; boot: string } | null;
  /** The newest sighting taken in, kept so a late write answer can be placed against it. */
  latest: Observation | null;
  /** The text the tab wants on disk. */
  local: string;
  /** Bumped by every edit of the reader's; `savedGen` is the newest on disk. */
  userGen: number;
  savedGen: number;
  inFlight: InFlight | null;
  timer: ReturnType<typeof setTimeout> | null;
  held: Observation | null;
  /** The file went while nothing of the reader's was off disk; the next edit holds it. */
  goneSeen: GoneVersion | null;
  failed: string | null;
  /** The texts of failed writes over `over` (a base): one can have landed all the same. */
  unheard: { over: FileRecord['base']; texts: string[] };
  /** Counts failed writes, so a reload can tell one failed while it waited. */
  failures: number;
  /** The edit (`userGen`) already sent again once after a refusal that was older news. */
  resentGen: number | null;
  /** Writes wait while the reader's "take the disk" read is out. */
  paused: number;
  /** A write came due while the path was held (see `hold`); sent on release. */
  due: boolean;
  /** False once the tab closed: the record lives until its write settles. */
  open: boolean;
  /** Settles waiters when the record stops being busy. */
  waiters: Array<() => void>;
  /** Settles waiters when the write in flight comes back. */
  flightWaiters: Array<() => void>;
  /** What `changed` last reported, so a keystroke that changes nothing visible is quiet. */
  summary: string;
}

const GONE_KEY = 'gone';

const EARLY_LIMIT = 64;
const UNHEARD_LIMIT = 10;

/**
 * The failure of a write refused twice by older news (see `pump`): it is not
 * sent a third time on its own, since the file is changing under every
 * attempt. Retry, or the next edit, sends it again.
 */
export const SAVE_KEPT_CHANGING = 'The file kept changing on disk while this was saving.';

export class FileSync {
  private records = new Map<string, FileRecord>();
  /**
   * Sightings of a path with no record yet: a watcher's read can answer
   * before the first load does, and must not be lost to it.
   */
  private early = new Map<string, Observation>();
  /**
   * Paths held by `hold`: their edits are kept but nothing is sent, so no
   * write names a path that a rename or a trash is moving. Kept apart from
   * the records so a hold outlives a record replaced by a reload.
   */
  private fenced = new Set<string>();
  /**
   * The server processes trusted so far, by `boot`, in the order they took
   * over. One server serves every file, so this is the store's, not a file's: a
   * tab closed and reopened across a restart still drops a late answer from the
   * old process.
   */
  private boots: string[] = [];
  /** Those heard from that could not be placed in that order (see `mark`). */
  private unplaced = new Set<string>();
  /** The process taken to be the one serving; null until one shows it is (see `mark`). */
  private trusted: string | null = null;
  /** Counts the times `trusted` changed: see `mark`. */
  private turns = 0;
  private readonly put: FileSyncOptions['put'];
  private readonly hooks: FileSyncHooks;

  constructor(options: FileSyncOptions) {
    this.put = options.put;
    this.hooks = options.hooks;
  }

  /**
   * Taken when the server is asked for something (a read, a write, the watch
   * stream opening), and handed back as `asked` with whatever comes of it.
   *
   * One process holds the port at a time. So when another process than the
   * trusted one answers something asked after the trusted one was first heard
   * from, it took over since, and is trusted from then on. An answer to
   * something asked before that proves nothing when its process is new to the
   * page: it can be one that has come and gone, or one that took over since. So
   * none is trusted from then on, whatever is still on its way is dropped, and
   * `unplaced` has every file asked for again: who answers that is serving.
   */
  mark(): Mark {
    return this.turns as Mark;
  }

  // ---- reading the state ----------------------------------------------

  has(path: string): boolean {
    return this.records.get(path)?.open === true;
  }

  textOf(path: string): string | undefined {
    return this.records.get(path)?.local;
  }

  /** The disk text the tab's text was built on, or undefined with none (or a deleted file). */
  baseTextOf(path: string): string | undefined {
    const base = this.records.get(path)?.base;
    return base && !base.recreate ? base.content : undefined;
  }

  /**
   * The texts of writes over the current base that failed, oldest first. The
   * failure can be in the answer alone, with the text on disk.
   */
  unheardOf(path: string): readonly string[] {
    const r = this.records.get(path);
    return r?.base && r.unheard.over === r.base ? r.unheard.texts : [];
  }

  /** The newest text known to be on disk, whatever the tab holds; undefined for a deleted file. */
  diskTextOf(path: string): string | undefined {
    const held = this.records.get(path)?.held;
    if (held) return isGone(held) ? undefined : held.content;
    return this.baseTextOf(path);
  }

  heldOf(path: string): Observation | null {
    return this.records.get(path)?.held ?? null;
  }

  /**
   * The newest sighting says the file is deleted or moved: held beside the
   * reader's edits, or noted with nothing of theirs to keep. Only the held
   * case counts as unsaved; a tab with nothing to lose still says so.
   */
  isGoneOnDisk(path: string): boolean {
    const r = this.records.get(path);
    if (!r) return false;
    if (r.held) return isGone(r.held);
    return this.goneNoted(r) != null;
  }

  /** The reader's edits that are not on disk, a held version, or a failed write. */
  isDirty(path: string): boolean {
    const r = this.records.get(path);
    return !!r && (r.userGen > r.savedGen || r.held != null || r.failed != null);
  }

  hasUnsavedUserEdits(path: string): boolean {
    const r = this.records.get(path);
    return !!r && r.userGen > r.savedGen;
  }

  saveState(path: string): SaveState {
    const r = this.records.get(path);
    if (!r) return 'saved';
    if (r.held || r.failed) return 'failed';
    if (this.busy(r) || r.due) return 'saving';
    return 'saved';
  }

  /** A write for `path` is in flight or due. */
  isBusy(path: string): boolean {
    const r = this.records.get(path);
    return !!r && this.busy(r);
  }

  busyPaths(): string[] {
    return [...this.records.entries()].filter(([, r]) => this.busy(r)).map(([p]) => p);
  }

  /**
   * Files whose reader's text is not known to be on disk: waiting out its
   * debounce, out in a write (a closed tab's too), or, while open, held beside
   * a newer version or failed.
   */
  unsavedPaths(): string[] {
    return [...this.records.entries()]
      .filter(
        ([, r]) =>
          this.busy(r) ||
          r.due ||
          (r.open && (r.userGen > r.savedGen || r.held != null || r.failed != null)),
      )
      .map(([p]) => p);
  }

  /** Sends every write that is waiting out its debounce now. */
  flushAll(): void {
    for (const path of [...this.records.keys()]) this.flush(path);
  }

  failureOf(path: string): string | null {
    return this.records.get(path)?.failed ?? null;
  }

  // ---- lifecycle ----------------------------------------------------------

  /**
   * A first load (or a reload of a tab with nothing to keep) read `version`.
   * Starts the record over: anything an older record of the path still had
   * out is fenced off by identity. `asked` is the `mark` taken before the read.
   */
  load(path: string, version: DiskVersion, asked: Mark): void {
    const prior = this.records.get(path);
    if (prior?.timer) clearTimeout(prior.timer);
    if (prior) this.retire(prior);
    this.trusts(version.boot, asked);
    const early = this.early.get(path);
    this.early.delete(path);
    this.records.set(path, {
      base: version,
      head: { seq: version.seq, boot: version.boot },
      latest: version,
      local: version.content,
      userGen: 0,
      savedGen: 0,
      inFlight: null,
      timer: null,
      held: null,
      goneSeen: null,
      failed: null,
      unheard: { over: null, texts: [] },
      failures: 0,
      resentGen: null,
      paused: 0,
      due: false,
      open: true,
      waiters: [],
      flightWaiters: [],
      summary: '',
    });
    this.notify(path);
    // Seen by a read that answered before this load did: newer, so placed
    // now, unless its process has given way since.
    if (early && early.boot === this.trusted && this.after(early, version)) {
      this.observe(path, early, this.mark());
    }
  }

  /**
   * The file under `from` is now `to`: a symlink or a case variant resolved,
   * or the reader renamed it. The record keeps its base, text and edits, and
   * a hold on `from` moves with it. Refuses while a write to `from` is out or
   * a reload of it is reading: that answer is for the old path. A record
   * already under `to` is replaced, and a debounce still running is armed
   * again under `to`, since its timer would send to `from`.
   */
  rename(from: string, to: string): void {
    if (from === to) return;
    const r = this.records.get(from);
    if (r && (r.inFlight || r.paused)) {
      throw new Error(`A write to ${from} is still out; wait for it before moving the file.`);
    }
    this.moveHold(from, to);
    if (!r) return;
    const prior = this.records.get(to);
    if (prior) {
      this.records.delete(to);
      this.retire(prior);
    }
    this.early.delete(to);
    this.records.delete(from);
    this.records.set(to, r);
    if (r.timer) {
      clearTimeout(r.timer);
      this.arm(to, r, 0);
    }
    this.notify(to);
  }

  /**
   * Only a hold on `from` moves to `to` (and sightings of `from` are
   * dropped): for a renamed file with no record of its own here. Without
   * it, a hold taken before the rename would stay on `from` for good, and a
   * new file there would never save.
   */
  moveHold(from: string, to: string): void {
    if (from === to) return;
    if (this.fenced.delete(from)) this.fenced.add(to);
    this.early.delete(from);
  }

  /**
   * Holds `path`'s writes: edits still update the record (its text, what is
   * dirty) but nothing is sent and no debounce runs. A write already out
   * finishes. Held is not busy, so `whenIdle` waits only for that write.
   */
  hold(path: string): void {
    this.fenced.add(path);
    const r = this.records.get(path);
    if (!r) return;
    if (r.timer) {
      clearTimeout(r.timer);
      r.timer = null;
      r.due = true;
    }
    this.notify(path);
    this.settle(r);
  }

  /** Lifts a hold; a write that came due meanwhile is sent as an edit would send it. */
  release(path: string): void {
    this.fenced.delete(path);
    const r = this.records.get(path);
    if (!r?.due) return;
    r.due = false;
    if (r.open) this.arm(path, r, 0);
    this.notify(path);
  }

  /**
   * The tab closed. A write still out finishes (the reader saw it saving);
   * nothing new is sent. `discard` drops unsent edits: the reader confirmed
   * closing without them.
   */
  close(path: string, { discard = false }: { discard?: boolean } = {}): void {
    this.early.delete(path);
    this.fenced.delete(path);
    const r = this.records.get(path);
    if (!r) return;
    r.open = false;
    r.due = false;
    if (r.timer) clearTimeout(r.timer);
    r.timer = null;
    if (discard || !r.inFlight) {
      this.records.delete(path);
      this.retire(r);
    }
  }

  /** Settles once `path` has no write in flight or due (blocked counts as settled). */
  whenIdle(path: string): Promise<void> {
    const r = this.records.get(path);
    if (!r || !this.busy(r)) return Promise.resolve();
    return new Promise((resolve) => r.waiters.push(resolve));
  }

  whenAllIdle(): Promise<void> {
    return Promise.all([...this.records.keys()].map((p) => this.whenIdle(p))).then(() => {});
  }

  // ---- edits and the writer ---------------------------------------------

  /**
   * The tab's text is now `text`. `user` edits are the reader's (typing, a
   * comment); derived ones are the app's own (reply timestamps) and never
   * cause a conflict. `delay` debounces the write (typing).
   */
  edit(path: string, text: string, { user, delay = 0 }: { user: boolean; delay?: number }): void {
    const r = this.records.get(path);
    if (!r || !r.open) return;
    r.local = text;
    if (user) r.userGen++;
    // Typing into a file already known to be gone: show that now, since no
    // write will be sent to find it out.
    if (user && !r.base && r.goneSeen && !r.held) {
      r.held = r.goneSeen;
      this.hooks.hold(path, r.held);
    }
    this.reconcileText(r);
    if (r.timer) clearTimeout(r.timer);
    r.timer = null;
    if (this.fenced.has(path)) r.due = true;
    else this.arm(path, r, delay);
    this.notify(path);
  }

  /** Starts the write debounce for `r`, which lives under `path`. */
  private arm(path: string, r: FileRecord, delay: number): void {
    r.timer = setTimeout(() => {
      r.timer = null;
      void this.pump(path, r);
    }, delay);
  }

  /** Sends a write that failed again now, instead of at the next edit. */
  retry(path: string): void {
    const r = this.records.get(path);
    if (!r?.failed || r.inFlight || r.timer) return;
    void this.pump(path, r);
  }

  /** Sends what is due now instead of after its debounce. */
  flush(path: string): void {
    const r = this.records.get(path);
    if (!r?.timer) return;
    clearTimeout(r.timer);
    r.timer = null;
    void this.pump(path, r);
  }

  /**
   * Waits for `path`'s writes, sending any due now, and says whether the
   * reader's text is on disk: false while a conflict is held or a write
   * failed.
   */
  async flushAndCheck(path: string): Promise<{ ok: true } | { ok: false; error: string }> {
    this.flush(path);
    await this.whenIdle(path);
    const r = this.records.get(path);
    if (!r) return { ok: true };
    if (r.held) return { ok: false, error: 'Changed on disk; pick a version first.' };
    if (r.failed) return { ok: false, error: r.failed };
    if (r.userGen > r.savedGen) return { ok: false, error: 'Not saved yet.' };
    return { ok: true };
  }

  private async pump(path: string, r: FileRecord): Promise<void> {
    if (this.records.get(path) !== r || r.inFlight || r.held || r.paused || !r.base) {
      this.settle(r);
      return;
    }
    if (r.timer) return; // a newer edit is still waiting out its debounce
    if (this.fenced.has(path)) {
      // Held for a rename or a trash: sent once released.
      r.due = true;
      this.settle(r);
      return;
    }
    if (r.local === r.base.content && !r.base.recreate) {
      if (r.savedGen !== r.userGen || r.failed) {
        r.savedGen = r.userGen;
        r.failed = null;
        this.notify(path);
      }
      this.settle(r);
      return;
    }
    const flight: InFlight = { text: r.local, gen: r.userGen };
    const sentOver = r.base;
    const asked = this.mark();
    r.inFlight = flight;
    this.notify(path);
    const didNotLand = sentOver.recreate
      ? undefined
      : this.hooks.sending?.(path, sentOver.content, flight.text);
    let result: PutResult;
    try {
      result = await this.put(path, flight.text, r.base.recreate ? null : r.base.rev);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : 'Failed to save file' };
    }
    // A record closed with its edits discarded, or replaced by a new load,
    // takes nothing more from this write.
    const live = this.records.get(path) === r;
    r.inFlight = null;
    for (const w of r.flightWaiters.splice(0)) w();
    const wrote = () =>
      this.hooks.wrote?.(path, sentOver.recreate ? null : sentOver.content, flight.text);
    if ('rev' in result) {
      wrote();
      r.savedGen = Math.max(r.savedGen, flight.gen);
      r.failed = null;
      const v: DiskVersion = {
        content: flight.text,
        rev: result.rev,
        seq: result.seq,
        boot: result.boot,
        mtime: result.mtime,
      };
      const fresh = this.take(r, v, asked);
      if (!fresh && !this.boots.includes(v.boot)) {
        // From a process that cannot be placed (see `mark`). The text did
        // reach the disk, so it takes the place of the version it was written
        // over: a further write then goes out over it, and is refused if the
        // file has moved on. What else is known of the file may be older or
        // newer, so it is read again to settle that.
        if (r.base === sentOver) {
          r.base = v;
          r.held = null;
        }
        if (!r.held) this.reconcileText(r);
        this.hooks.unplaced?.();
        if (live && r.open) this.hooks.saved?.(path);
      } else {
        // The base moves to this write unless a newer version already came in.
        // A recreate's base is the deletion it was chosen over, stamped like
        // any version: a write that landed before that deletion (its answer
        // late) does not take its place, or the recreate would never go.
        if (fresh || !r.base || this.after(v, r.base)) r.base = v;
        r.goneSeen = null;
        // The newest version settles first: a version held from before this
        // write landed is no longer the disk's, so it is dropped before the
        // reader's text is compared with anything.
        if (r.held && r.base && this.after(r.base, r.held)) r.held = null;
        this.reconcileText(r);
        if (live && r.open) this.hooks.saved?.(path);
        const newest = r.latest;
        if (live && !fresh && newest && this.after(newest, v)) {
          // The file changed again after this write landed, and that sighting
          // came in before this answer (it was passed over then, since it
          // matched the old base or this write was still out). Placed now
          // against this write: a later version is news, held if the reader
          // has typed since.
          this.decide(path, r, newest);
        } else if (live && r.held && r.userGen === r.savedGen) {
          // A version held while this write was out may now be plain news: no
          // edit of the reader's is off disk any more.
          this.releaseHeld(path, r);
        }
      }
    } else if ('conflict' in result) {
      // Unless the disk has it after all: an earlier try whose answer was lost.
      if (isGone(result.conflict) || result.conflict.content !== flight.text) didNotLand?.();
      // The newest version settles first here too: the refusal's version is
      // placed (held against the reader's edits, or taken), and only then is
      // the reader's text compared with what the disk holds. Typing undone
      // back to the base while the write was out then leaves nothing to save,
      // and a hold it leaves behind is plain news.
      if (live) this.observe(path, result.conflict, asked);
      this.reconcileText(r);
      if (live && r.held && r.userGen === r.savedGen) this.releaseHeld(path, r);
      // A refusal that moved nothing on: its version was dropped as not
      // newer. A newer sighting came in first and left the base standing (the
      // disk went back to it), or the answer is from a process since replaced.
      // So the write goes again below, and its answer will be newer still;
      // once per edit, since a file changing under every attempt would keep
      // this going.
      if (
        live &&
        r.base === sentOver &&
        !r.held &&
        r.base &&
        (r.local !== r.base.content || r.base.recreate)
      ) {
        if (r.resentGen === flight.gen) {
          r.failed = SAVE_KEPT_CHANGING;
          r.failures++;
          if (r.open) this.hooks.failed?.(path, r.failed);
        } else {
          // The answer is news to this write: an earlier failure no longer
          // describes it, and must not keep it from going again.
          r.resentGen = flight.gen;
          r.failed = null;
        }
      }
    } else if (r.savedGen < flight.gen) {
      didNotLand?.();
      r.failed = result.error;
      r.failures++;
      if (r.unheard.over !== r.base) r.unheard = { over: r.base, texts: [] };
      if (r.unheard.texts.at(-1) !== flight.text) r.unheard.texts.push(flight.text);
      if (r.unheard.texts.length > UNHEARD_LIMIT) r.unheard.texts.shift();
      if (live && r.open) this.hooks.failed?.(path, result.error);
    } else {
      // The write failed only in its answer: a sighting already showed its
      // text on disk (taken as our own write landing, or adopted as text the
      // tab holds), so the edit it carried is saved, like a write that
      // answered. An earlier failure (this was its retry) no longer describes
      // anything, and a new one would leave "Couldn't save" up over nothing
      // unsaved.
      r.failed = null;
      wrote();
    }
    if (!live) {
      this.settle(r);
      if (!r.open && this.records.get(path) === r) this.records.delete(path);
      return;
    }
    if (!r.open) {
      this.records.delete(path);
      this.settle(r);
      return;
    }
    this.notify(path);
    // More to write (typing during the flight, a derived edit): send it,
    // unless that write failed, which waits for the next edit.
    if (
      !r.failed &&
      !r.held &&
      r.base &&
      (r.local !== r.base.content || r.base.recreate) &&
      !r.timer
    ) {
      void this.pump(path, r);
      return;
    }
    this.settle(r);
  }

  // ---- disk sightings -----------------------------------------------------

  /**
   * The only way disk text reaches a tab. `asked` is the `mark` taken before
   * the read, or when the watch stream that brought it opened. Returns what
   * was done with it.
   */
  observe(path: string, v: Observation, asked: Mark): 'ignore' | 'adopt' | 'install' | 'hold' {
    const r = this.records.get(path);
    if (!r) {
      // Every file shares one server process: a newer one seen here retires
      // the older one's versions for the others too.
      if (!this.trusts(v.boot, asked)) return 'ignore';
      const prior = this.early.get(path);
      if (!prior || this.after(v, prior)) {
        this.early.delete(path);
        this.early.set(path, v);
        if (this.early.size > EARLY_LIMIT) {
          this.early.delete(this.early.keys().next().value!);
        }
      }
      return 'ignore';
    }
    if (!r.open) return 'ignore';
    if (!this.take(r, v, asked)) return 'ignore';
    return this.decide(path, r, v);
  }

  /**
   * Keep my edits: write the tab's text over the held version it was shown.
   * Over a deletion noted with nothing unsaved (Restore file), the tab's text
   * recreates the file the same way.
   */
  keepMine(path: string, shownKey: string): boolean {
    const r = this.records.get(path);
    const held = r ? (r.held ?? this.goneNoted(r)) : null;
    if (!r || !held || heldKey(held) !== shownKey) return false;
    r.held = null;
    r.goneSeen = null;
    r.failed = null;
    r.base = isGone(held)
      ? { content: '', rev: GONE_KEY, seq: held.seq, boot: held.boot, recreate: true }
      : held;
    // The text now goes over that version on purpose: an edit of the reader's.
    r.userGen++;
    if (r.timer) clearTimeout(r.timer);
    r.timer = null;
    this.notify(path);
    void this.pump(path, r);
    return true;
  }

  /**
   * Use the file on disk (with a held version, `shownKey` names it) or Reload
   * (no hold needed). Pauses writes, lets a write still out land, reads the
   * file, and installs the read unless the reader typed meanwhile or a newer
   * version came in, in which case the hold stays (now on the newest).
   *
   * `carry` works out what of the text being replaced goes on the new version
   * (the reader's comment work). It runs before anything is replaced: if it
   * throws, the reader's text stays, with the read held beside it. What it
   * returns runs right after the install, before anyone waiting for the file
   * to settle hears of it: an edit made there is the reader's, not on disk yet.
   *
   * `read` calls `onSend` whenever its request goes out, if not at once.
   */
  async takeDisk(
    path: string,
    read: (onSend: () => void) => Promise<Observation | null>,
    shownKey?: string,
    carry?: (replaced: ReplacedText, disk: string) => () => void,
  ): Promise<TakeDiskResult> {
    const r = this.records.get(path);
    if (!r) return 'stale-choice';
    if (shownKey !== undefined && (!r.held || heldKey(r.held) !== shownKey)) return 'stale-choice';
    // An edit already made goes out first (a held file sends nothing): the
    // reload then reads it back rather than dropping it.
    if (r.timer) {
      clearTimeout(r.timer);
      r.timer = null;
      void this.pump(path, r);
    }
    const gen = r.userGen;
    const heldBefore = r.held;
    const failuresBefore = r.failures;
    r.paused++;
    this.notify(path);
    let v: Observation | null = null;
    let asked = this.mark();
    try {
      while (r.inFlight) await new Promise<void>((resolve) => r.flightWaiters.push(resolve));
      if (!r.open) return 'stale-choice';
      const onSend = () => {
        asked = this.mark();
      };
      onSend();
      v = await read(onSend).catch(() => null);
    } finally {
      r.paused--;
    }
    if (this.records.get(path) !== r) return 'stale-choice';
    const finish = (result: TakeDiskResult) => {
      this.notify(path);
      // Writes resume if nothing is held (a recreate too, even of empty text).
      if (!r.held && r.base && (r.local !== r.base.content || r.base.recreate)) {
        void this.pump(path, r);
      } else this.settle(r);
      return result;
    };
    // A plain reload asked for before a write still out was refused: the
    // reader did not know about that conflict, so it is shown, not resolved.
    if (shownKey === undefined && r.held && r.held !== heldBefore) return finish('held');
    // Likewise a write that failed while the reload waited for it: the
    // reader has not seen that failure, so the edit it carried is kept.
    if (shownKey === undefined && r.failures !== failuresBefore) return finish('save-failed');
    if (!v) return finish('read-failed');
    // Another reader of the file can have had this same answer, and placed it.
    const isPlaced = v.boot === this.trusted && r.head?.boot === v.boot && r.head.seq === v.seq;
    if (!isPlaced && !this.take(r, v, asked)) return finish('superseded');
    if (r.userGen !== gen) {
      // Edited during the read: those edits are kept, and the read is placed
      // like any sighting (held beside them, unless it is nothing new).
      this.decide(path, r, v);
      return finish('typing');
    }
    if (isGone(v)) {
      r.held = null;
      r.base = null;
      r.goneSeen = v;
      r.savedGen = r.userGen;
      return finish('gone');
    }
    const prior = r.local;
    const base = r.base?.content ?? prior;
    let putBack: (() => void) | undefined;
    try {
      putBack = carry?.({ base, unheard: this.unheardOf(path), local: prior }, v.content);
    } catch (err) {
      console.error('Could not carry unsaved work onto the file on disk', err);
      this.decide(path, r, v);
      return finish('read-failed');
    }
    r.base = v;
    r.goneSeen = null;
    r.local = v.content;
    r.savedGen = r.userGen;
    r.held = null;
    r.failed = null;
    try {
      this.hooks.install(path, v, prior, putBack ? undefined : base);
      putBack?.();
    } finally {
      finish('installed');
    }
    return 'installed';
  }

  /**
   * Whether the server's word on `path`, stamped but with no version to take
   * in (the file grew too large to read), is newer than all taken in so far.
   */
  isNews(path: string, stamp: { seq: number; boot: string }, asked: Mark): boolean {
    if (!this.trusts(stamp.boot, asked)) return false;
    const head = this.records.get(path)?.head;
    return !head || this.after(stamp, head);
  }

  /** The newest stamp taken in for `path`: the same object until a newer one is. */
  headOf(path: string): Readonly<{ seq: number; boot: string }> | null {
    return this.records.get(path)?.head ?? null;
  }

  // ---- internals ----------------------------------------------------------

  /** Takes `v`'s stamp if it is newer than any seen; false when it is older. */
  private take(r: FileRecord, v: Observation, asked: Mark): boolean {
    if (!this.trusts(v.boot, asked)) return false;
    if (r.head && !this.after(v, r.head)) return false;
    r.head = { seq: v.seq, boot: v.boot };
    r.latest = v;
    return true;
  }

  /**
   * Whether `a` was stamped after `b`: a later seq, or a process that took
   * over later. One that could not be placed (a first load can bring one, see
   * `mark`) comes before all that could, so their versions replace its own.
   */
  private after(a: { seq: number; boot: string }, b: { seq: number; boot: string }): boolean {
    if (a.boot === b.boot) return a.seq > b.seq;
    return this.boots.indexOf(a.boot) > this.boots.indexOf(b.boot);
  }

  /**
   * Whether `boot` is the process serving now, as far as the page can tell: the
   * one trusted already, or one shown to be by when it was asked (see `mark`).
   */
  private trusts(boot: string, asked: Mark): boolean {
    if (this.trusted === boot) return true;
    if (asked === this.turns) {
      this.unplaced.delete(boot);
      this.boots = [...this.boots.filter((b) => b !== boot), boot];
      this.trusted = boot;
      this.turns++;
      return true;
    }
    // One heard from before says nothing new: it was replaced, or every file
    // has been asked for again since it was first heard from.
    if (!this.boots.includes(boot) && !this.unplaced.has(boot)) {
      this.unplaced.add(boot);
      this.trusted = null;
      this.turns++;
      this.hooks.unplaced?.();
    }
    return false;
  }

  /**
   * A held version once no edit of the reader's is off disk: decided again as
   * news (a deletion then only noted), unless it came from a server process no
   * longer trusted, when it is dropped and the versions of the one serving
   * decide.
   */
  private releaseHeld(path: string, r: FileRecord): void {
    const held = r.held;
    if (!held) return;
    r.held = null;
    if (held.boot !== this.trusted) {
      this.notify(path);
      return;
    }
    this.decide(path, r, held);
  }

  private decide(
    path: string,
    r: FileRecord,
    v: Observation,
  ): 'ignore' | 'adopt' | 'install' | 'hold' {
    const userDirty = r.userGen > r.savedGen;
    // Still gone, which is what a write recreating the file (Keep my edits or
    // Restore file over a deletion) is built on: nothing new. A write still
    // out from before that choice is refused this way, and the recreate goes
    // once it answers. Not while a version is held: a file created meanwhile
    // and deleted again is news, the deletion then held in its place.
    if (isGone(v) && r.base?.recreate && !r.held) return 'ignore';
    if (isGone(v)) {
      if (userDirty || r.held) {
        r.held = v;
        this.hooks.hold(path, v);
        this.notify(path);
        return 'hold';
      }
      // Nothing of the reader's to keep: stop writing, and hold the
      // deletion if the reader types.
      r.base = null;
      r.goneSeen = v;
      this.notify(path);
      return 'ignore';
    }
    // The file is there again.
    r.goneSeen = null;
    // Our own write, seen landing before its answer came back. Only while no
    // other version was taken in since it went out: after one was, the same
    // text again is someone else's write, decided below like any other.
    if (r.inFlight && v.content === r.inFlight.text && !r.inFlight.superseded) {
      r.base = v;
      r.savedGen = Math.max(r.savedGen, r.inFlight.gen);
      // `v` is the newest sighting, so a version held before it is older
      // than what the file now holds: it is no longer the disk's.
      r.held = null;
      this.notify(path);
      return 'ignore';
    }
    if (r.base && !r.base.recreate && v.rev === r.base.rev) {
      if (r.held) {
        // The disk went back to the version the tab was built on.
        r.held = null;
        this.notify(path);
        if (r.local !== r.base.content) void this.pump(path, r);
      }
      return 'ignore';
    }
    if (v.content === r.local) {
      if (r.inFlight) r.inFlight.superseded = true;
      // Edits still counted as off disk are on it after all: their write
      // failed only in its answer. With one out, its own answer tells.
      else if (userDirty) {
        this.hooks.wrote?.(path, r.base && !r.base.recreate ? r.base.content : null, v.content);
      }
      r.base = v;
      r.savedGen = r.userGen;
      r.held = null;
      r.failed = null;
      this.notify(path);
      this.settle(r);
      return 'adopt';
    }
    if (!userDirty) {
      if (r.inFlight) r.inFlight.superseded = true;
      const prior = r.local;
      const base = r.base?.content ?? prior;
      r.base = v;
      r.local = v.content;
      r.held = null;
      r.failed = null;
      this.hooks.install(path, v, prior, base);
      this.notify(path);
      return 'install';
    }
    r.held = v;
    this.hooks.hold(path, v);
    this.notify(path);
    this.settle(r);
    return 'hold';
  }

  /** A deletion taken in while nothing of the reader's was off disk, still standing. */
  private goneNoted(r: FileRecord): GoneVersion | null {
    return !r.base && !r.held ? r.goneSeen : null;
  }

  /** Calls `changed` when anything a reader of the state could see moved. */
  private notify(path: string): void {
    const r = this.records.get(path);
    if (!r) {
      this.hooks.changed(path);
      return;
    }
    const summary = [
      this.isDirty(path),
      this.saveState(path),
      r.held ? heldKey(r.held) : '',
      r.failed ?? '',
      this.isGoneOnDisk(path),
    ].join('|');
    if (summary === r.summary) return;
    r.summary = summary;
    this.hooks.changed(path);
  }

  /**
   * Edits that end on text the disk already holds leave nothing of the
   * reader's off disk: typing undone back to the base, typing that ends on
   * the bytes a write just landed, or on the held version's text (which is
   * then simply the base). Only with no write out, whose text would still
   * land after this.
   */
  private reconcileText(r: FileRecord): void {
    if (r.inFlight) return;
    if (r.held && !isGone(r.held) && r.local === r.held.content) {
      r.base = r.held;
      r.held = null;
      r.goneSeen = null;
    }
    // With a version held too: the reader's text is the base's, so nothing
    // of theirs is off disk, and the held version is plain news (taken in
    // once a write answers or the reader picks).
    if (r.base && !r.base.recreate && r.local === r.base.content) {
      r.savedGen = r.userGen;
      r.failed = null;
    }
  }

  private busy(r: FileRecord): boolean {
    if (r.inFlight || r.paused) return true;
    if (r.held || r.failed || !r.base) return false;
    return r.timer != null;
  }

  private settle(r: FileRecord): void {
    if (this.busy(r)) return;
    const waiters = r.waiters.splice(0);
    for (const w of waiters) w();
  }

  /** Retires a record that is no longer the path's: nothing more is sent for it. */
  private retire(r: FileRecord): void {
    r.open = false;
    r.due = false;
    if (r.timer) clearTimeout(r.timer);
    r.timer = null;
    for (const w of r.waiters.splice(0)) w();
  }
}
