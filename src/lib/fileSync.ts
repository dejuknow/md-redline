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
 * server's stamps (`seq` within one server `boot`), never by mtime.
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

/** What the shown conflict is about: a version's rev, or 'gone'. */
export const heldKey = (v: Observation): string => (isGone(v) ? 'gone' : v.rev);

export type PutResult =
  | { ok: true; rev: string; seq: number; boot: string; mtime?: number }
  | { ok: false; conflict: Observation }
  | { ok: false; error: string };

export interface FileSyncHooks {
  /**
   * Text from disk replaces the tab's: the tab had nothing of the reader's
   * off disk. Runs synchronously inside the decision, so nothing can type into
   * the old text in between. The caller may derive text from it (reply
   * timestamps) and hand that back with `edit(..., { user: false })`.
   */
  install(path: string, version: DiskVersion): void;
  /** Both sides changed: the tab keeps its text, `version` waits for the reader. */
  hold(path: string, version: Observation): void;
  /** Anything about the record changed (save state, hold, failure). */
  changed(path: string): void;
  /** A write landed. */
  saved?(path: string): void;
  /** A write failed for a reason other than a conflict. */
  failed?(path: string, message: string): void;
}

export interface FileSyncOptions {
  put(path: string, content: string, expectedRev: string | null): Promise<PutResult>;
  hooks: FileSyncHooks;
}

export type SaveState = 'saving' | 'saved' | 'failed';

export type TakeDiskResult =
  | 'installed'
  | 'held'
  | 'gone'
  | 'stale-choice'
  | 'typing'
  | 'superseded'
  | 'read-failed';

interface InFlight {
  text: string;
  gen: number;
}

interface FileRecord {
  /** The disk version `local` was built on. Null: nothing to save against. */
  base: (DiskVersion & { recreate?: boolean }) | null;
  /** The newest stamp taken in, and boots seen before the current one. */
  head: { seq: number; boot: string } | null;
  retiredBoots: Set<string>;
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
  /** Writes wait while the reader's "take the disk" read is out. */
  paused: number;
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

export class FileSync {
  private records = new Map<string, FileRecord>();
  private readonly put: FileSyncOptions['put'];
  private readonly hooks: FileSyncHooks;

  constructor(options: FileSyncOptions) {
    this.put = options.put;
    this.hooks = options.hooks;
  }

  // ---- reading the state ----------------------------------------------

  has(path: string): boolean {
    return this.records.get(path)?.open === true;
  }

  textOf(path: string): string | undefined {
    return this.records.get(path)?.local;
  }

  heldOf(path: string): Observation | null {
    return this.records.get(path)?.held ?? null;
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
    if (this.busy(r)) return 'saving';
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

  failureOf(path: string): string | null {
    return this.records.get(path)?.failed ?? null;
  }

  // ---- lifecycle ----------------------------------------------------------

  /**
   * A first load (or a reload of a tab with nothing to keep) read `version`.
   * Starts the record over: anything an older record of the path still had
   * out is fenced off by identity.
   */
  load(path: string, version: DiskVersion): void {
    const prior = this.records.get(path);
    if (prior?.timer) clearTimeout(prior.timer);
    if (prior) this.release(prior);
    this.records.set(path, {
      base: version,
      head: { seq: version.seq, boot: version.boot },
      retiredBoots: new Set(prior?.retiredBoots),
      local: version.content,
      userGen: 0,
      savedGen: 0,
      inFlight: null,
      timer: null,
      held: null,
      goneSeen: null,
      failed: null,
      paused: 0,
      open: true,
      waiters: [],
      flightWaiters: [],
      summary: '',
    });
    this.notify(path);
  }

  /** A tab under `from` turned out to be `to` (a symlink, a case variant). */
  rename(from: string, to: string): void {
    const r = this.records.get(from);
    if (!r || from === to) return;
    this.records.delete(from);
    this.records.set(to, r);
  }

  /**
   * The tab closed. A write still out finishes (the reader saw it saving);
   * nothing new is sent. `discard` drops unsent edits: the reader confirmed
   * closing without them.
   */
  close(path: string, { discard = false }: { discard?: boolean } = {}): void {
    const r = this.records.get(path);
    if (!r) return;
    r.open = false;
    if (r.timer) clearTimeout(r.timer);
    r.timer = null;
    if (discard || !r.inFlight) {
      this.records.delete(path);
      this.release(r);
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
    if (r.timer) clearTimeout(r.timer);
    r.timer = setTimeout(() => {
      r.timer = null;
      void this.pump(path, r);
    }, delay);
    this.notify(path);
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
    r.inFlight = flight;
    this.notify(path);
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
    if ('rev' in result) {
      r.savedGen = Math.max(r.savedGen, flight.gen);
      r.failed = null;
      const v: DiskVersion = {
        content: flight.text,
        rev: result.rev,
        seq: result.seq,
        boot: result.boot,
        mtime: result.mtime,
      };
      // The base moves to this write unless a newer version already came in.
      const fresh = this.take(r, v);
      if (fresh || !r.base || r.base.recreate || this.after(r, v, r.base)) r.base = v;
      r.goneSeen = null;
      if (live && r.open) this.hooks.saved?.(path);
      // A version held while this write was out may now be plain news: no
      // edit of the reader's is off disk any more.
      if (live && r.held && r.userGen === r.savedGen) this.decide(path, r, r.held);
    } else if ('conflict' in result) {
      if (live) this.observe(path, result.conflict);
    } else {
      r.failed = result.error;
      if (live && r.open) this.hooks.failed?.(path, result.error);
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
    if (!r.failed && !r.held && r.base && r.local !== r.base.content && !r.timer) {
      void this.pump(path, r);
      return;
    }
    this.settle(r);
  }

  // ---- disk sightings -----------------------------------------------------

  /**
   * The only way disk text reaches a tab. Returns what was done with it.
   */
  observe(path: string, v: Observation): 'ignore' | 'adopt' | 'install' | 'hold' {
    const r = this.records.get(path);
    if (!r || !r.open) return 'ignore';
    if (!this.take(r, v)) return 'ignore';
    return this.decide(path, r, v);
  }

  /** Keep my edits: write the tab's text over the held version it was shown. */
  keepMine(path: string, shownKey: string): boolean {
    const r = this.records.get(path);
    if (!r?.held || heldKey(r.held) !== shownKey) return false;
    const held = r.held;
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
   */
  async takeDisk(
    path: string,
    read: () => Promise<Observation | null>,
    shownKey?: string,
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
    r.paused++;
    this.notify(path);
    let v: Observation | null = null;
    try {
      while (r.inFlight) await new Promise<void>((resolve) => r.flightWaiters.push(resolve));
      v = await read().catch(() => null);
    } finally {
      r.paused--;
    }
    if (this.records.get(path) !== r) return 'stale-choice';
    const finish = (result: TakeDiskResult) => {
      this.notify(path);
      // Writes resume if nothing is held.
      if (!r.held && r.base && r.local !== r.base.content) void this.pump(path, r);
      else this.settle(r);
      return result;
    };
    // A plain reload asked for before a write still out was refused: the
    // reader did not know about that conflict, so it is shown, not resolved.
    if (shownKey === undefined && r.held && r.held !== heldBefore) return finish('held');
    if (!v) return finish('read-failed');
    if (!this.take(r, v)) return finish('superseded');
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
    r.base = v;
    r.goneSeen = null;
    r.local = v.content;
    r.savedGen = r.userGen;
    r.held = null;
    r.failed = null;
    this.hooks.install(path, v);
    return finish('installed');
  }

  // ---- internals ----------------------------------------------------------

  /** Takes `v`'s stamp if it is newer than any seen; false when it is older. */
  private take(r: FileRecord, v: Observation): boolean {
    if (r.retiredBoots.has(v.boot)) return false;
    const head = r.head;
    if (head && head.boot === v.boot && v.seq <= head.seq) return false;
    if (head && head.boot !== v.boot) r.retiredBoots.add(head.boot);
    r.head = { seq: v.seq, boot: v.boot };
    return true;
  }

  /** Whether `a` was stamped after `b`: a later seq, or a boot that replaced b's. */
  private after(r: FileRecord, a: Observation, b: Observation): boolean {
    if (a.boot === b.boot) return a.seq > b.seq;
    return r.retiredBoots.has(b.boot) && !r.retiredBoots.has(a.boot);
  }

  private decide(
    path: string,
    r: FileRecord,
    v: Observation,
  ): 'ignore' | 'adopt' | 'install' | 'hold' {
    const userDirty = r.userGen > r.savedGen;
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
    // Our own write, seen landing before its answer came back.
    if (r.inFlight && v.content === r.inFlight.text) {
      r.base = v;
      r.savedGen = Math.max(r.savedGen, r.inFlight.gen);
      if (r.held && r.userGen === r.savedGen) return this.decide(path, r, r.held);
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
      r.base = v;
      r.savedGen = r.userGen;
      r.held = null;
      r.failed = null;
      this.notify(path);
      this.settle(r);
      return 'adopt';
    }
    if (!userDirty) {
      r.base = v;
      r.local = v.content;
      r.held = null;
      r.failed = null;
      this.hooks.install(path, v);
      this.notify(path);
      return 'install';
    }
    r.held = v;
    this.hooks.hold(path, v);
    this.notify(path);
    this.settle(r);
    return 'hold';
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
    ].join('|');
    if (summary === r.summary) return;
    r.summary = summary;
    this.hooks.changed(path);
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

  private release(r: FileRecord): void {
    r.open = false;
    if (r.timer) clearTimeout(r.timer);
    r.timer = null;
    for (const w of r.waiters.splice(0)) w();
  }
}
