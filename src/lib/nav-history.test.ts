import { describe, it, expect } from 'vitest';
import {
  EMPTY_NAV_HISTORY,
  NAV_HISTORY_SAVED_LIMIT,
  arriveAtNavEntry,
  endNavRun,
  forgetNavPath,
  goesNowhereWithin,
  leaveNavEntry,
  nextNavEntry,
  renameNavPath,
  recordNavJump,
  restoreNavHistory,
  saveNavHistory,
  type NavHistory,
  type NavLocation,
} from './nav-history';

function at(path: string, top = 0, view: NavLocation['view'] = 'rendered'): NavLocation {
  return { path, view, top };
}

const exact = goesNowhereWithin(2);

function jump(h: NavHistory, from: NavLocation, step?: 'search' | 'comment-step') {
  return recordNavJump(h, from, step).history;
}

/** Back or Forward as the hook makes it: leave, find, arrive. */
function move(h: NavHistory, here: NavLocation | null, dir: -1 | 1, near = exact) {
  const left = leaveNavEntry(h, here);
  const target = nextNavEntry(left, left.index, dir, here, near);
  if (target === null) return null;
  return { history: arriveAtNavEntry(left, target), place: left.entries[target]!, target };
}

describe('nav history', () => {
  it('has nowhere to go at first', () => {
    expect(move(EMPTY_NAV_HISTORY, at('a.md'), -1)).toBeNull();
    expect(move(EMPTY_NAV_HISTORY, at('a.md'), 1)).toBeNull();
  });

  it('adds an entry per jump, and goes back and forward through them', () => {
    const r = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 100));
    expect(r.push).toBe(true);
    expect(r.history.index).toBe(1);
    const back = move(r.history, at('b.md', 40), -1)!;
    expect(back.place).toEqual(at('a.md', 100));
    // Forward returns to where Back was pressed.
    const forward = move(back.history, at('a.md', 120), 1)!;
    expect(forward.place).toEqual(at('b.md', 40));
    expect(move(forward.history, at('b.md', 40), 1)).toBeNull();
    // Back again finds where the reader had scrolled to in a.md.
    expect(move(forward.history, at('b.md', 40), -1)!.place).toEqual(at('a.md', 120));
  });

  it('drops the entries past the current one on a new jump', () => {
    let h = jump(EMPTY_NAV_HISTORY, at('a.md'));
    h = jump(h, at('b.md'));
    h = move(h, at('c.md'), -1)!.history;
    expect(h.index).toBe(1);
    h = jump(h, at('b.md', 50));
    expect(h.entries).toHaveLength(3);
    expect(move(h, at('d.md'), 1)).toBeNull();
  });

  it('keeps one entry for a run of steps of the same kind in one file', () => {
    let r = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 0), 'search');
    expect(r.push).toBe(true);
    r = recordNavJump(r.history, at('a.md', 300), 'search');
    expect(r.push).toBe(false);
    r = recordNavJump(r.history, at('a.md', 600), 'search');
    const back = move(r.history, at('a.md', 900), -1)!;
    expect(back.place).toEqual(at('a.md', 0));
    expect(back.target).toBe(0);
  });

  it('starts a new run after another jump, in another file, after a move, or once ended', () => {
    let h = jump(EMPTY_NAV_HISTORY, at('a.md', 0), 'comment-step');
    h = jump(h, at('a.md', 300));
    expect(recordNavJump(h, at('a.md', 600), 'comment-step').push).toBe(true);

    h = jump(EMPTY_NAV_HISTORY, at('a.md', 0), 'search');
    expect(recordNavJump(h, at('b.md', 50), 'search').push).toBe(true);

    h = jump(EMPTY_NAV_HISTORY, at('a.md', 0), 'search');
    h = move(h, at('a.md', 400), -1)!.history;
    expect(recordNavJump(h, at('a.md', 0), 'search').push).toBe(true);

    h = endNavRun(jump(EMPTY_NAV_HISTORY, at('a.md', 0), 'search'));
    expect(recordNavJump(h, at('a.md', 300), 'search').push).toBe(true);
  });

  it('passes over near places, and in the same document ones the view cannot show', () => {
    let h = jump(EMPTY_NAV_HISTORY, at('b.md', 10, 'raw'));
    h = jump(h, at('a.md', 100, 'raw'));
    h = jump(h, at('a.md', 300, null));
    h = jump(h, at('a.md', 880));
    // Reading a.md rendered at 900: 880 is near, raw and diff places show
    // nothing; b.md's raw place is another file, so it counts.
    const back = move(h, at('a.md', 900), -1, goesNowhereWithin(200))!;
    expect(back.place).toEqual(at('b.md', 10, 'raw'));
    expect(back.target).toBe(0);
  });

  it('measures closeness where the place would land now', () => {
    const h = jump(EMPTY_NAV_HISTORY, at('a.md', 3000));
    const landing = (t: NavLocation) => Math.min(t.top, 1200);
    expect(move(h, at('a.md', 1200), -1, goesNowhereWithin(2, landing))).toBeNull();
  });

  it('goes back with no document open, writing nothing for the entry it leaves', () => {
    const h = jump(EMPTY_NAV_HISTORY, at('a.md', 100));
    const back = move(h, null, -1)!;
    expect(back.place).toEqual(at('a.md', 100));
    expect(back.history.entries[1]).toBeNull();
  });

  it('tells views apart', () => {
    let h = jump(EMPTY_NAV_HISTORY, at('a.md', 100, 'raw'));
    h = jump(h, at('a.md', 100, 'rendered'));
    const one = move(h, at('b.md'), -1)!;
    expect(one.place.view).toBe('rendered');
    // From another file, a raw place in a.md counts.
    expect(move(one.history, at('c.md'), -1)!.place.view).toBe('raw');
  });

  it('arrives past the known entries with no place for those between', () => {
    const h = arriveAtNavEntry(EMPTY_NAV_HISTORY, 3);
    expect(h.index).toBe(3);
    expect(h.entries).toEqual([null, null, null, null]);
  });

  describe('saving for a reload', () => {
    it('comes back with the page on the browser entry it reloads into', () => {
      let h = jump(EMPTY_NAV_HISTORY, at('a.md', 100));
      h = jump(h, at('b.md', 200));
      const saved = JSON.parse(JSON.stringify(saveNavHistory('s1', h)));
      const back = restoreNavHistory(saved, 's1', 1)!;
      expect(back.index).toBe(1);
      expect(back.entries).toEqual(h.entries);
    });

    it('refuses another session, a malformed save, or an index it does not reach', () => {
      const saved = saveNavHistory('s1', jump(EMPTY_NAV_HISTORY, at('a.md')));
      expect(restoreNavHistory(saved, 's2', 0)).toBeNull();
      expect(restoreNavHistory({ session: 's1' }, 's1', 0)).toBeNull();
      expect(restoreNavHistory(null, 's1', 0)).toBeNull();
      expect(restoreNavHistory(saved, 's1', 5)).toBeNull();
    });

    it('drops a malformed entry rather than the whole history', () => {
      const saved = { session: 's1', offset: 0, entries: [{ path: 3 }, at('b.md'), null] };
      expect(restoreNavHistory(saved, 's1', 2)!.entries).toEqual([null, at('b.md'), null]);
    });

    it('keeps only the most recent entries, at their own positions', () => {
      let h: NavHistory = EMPTY_NAV_HISTORY;
      for (let i = 0; i < NAV_HISTORY_SAVED_LIMIT + 10; i++) h = jump(h, at('a.md', i * 10));
      const saved = saveNavHistory('s1', h);
      expect(saved.entries).toHaveLength(NAV_HISTORY_SAVED_LIMIT);
      const back = restoreNavHistory(saved, 's1', h.index)!;
      expect(back.entries).toHaveLength(h.entries.length);
      expect(back.entries[h.index - 1]).toEqual(h.entries[h.index - 1]);
      expect(back.entries[0]).toBeNull();
    });
  });
});

describe('nav history after a file action', () => {
  const history: NavHistory = {
    entries: [at('a.md', 10), at('b.md', 20), at('a.md', 30), null],
    index: 3,
    run: { kind: 'search', path: 'a.md' },
  };

  it('rewrites every entry and the run when a file is renamed', () => {
    const next = renameNavPath(history, 'a.md', 'c.md');
    expect(next.entries).toEqual([at('c.md', 10), at('b.md', 20), at('c.md', 30), null]);
    expect(next.run).toEqual({ kind: 'search', path: 'c.md' });
    expect(next.index).toBe(3);
  });

  it('returns the same history when the path is absent', () => {
    expect(renameNavPath(history, 'zzz.md', 'c.md')).toBe(history);
  });

  it('nulls the entries of a deleted file, and Back skips them', () => {
    const next = forgetNavPath(history, 'a.md');
    expect(next.entries).toEqual([null, at('b.md', 20), null, null]);
    expect(next.run).toBeNull();
    expect(nextNavEntry(next, 3, -1, at('c.md'), exact)).toBe(1);
    expect(nextNavEntry(next, 1, -1, at('c.md'), exact)).toBeNull();
  });

  it('keeps a run that belongs to another file', () => {
    const next = forgetNavPath(history, 'b.md');
    expect(next.run).toEqual({ kind: 'search', path: 'a.md' });
  });
});
