import { describe, it, expect } from 'vitest';
import {
  EMPTY_NAV_HISTORY,
  endNavRun,
  goesNowhereWithin,
  NAV_HISTORY_LIMIT,
  navBack,
  navForward,
  recordNavJump,
  type NavLocation,
} from './nav-history';

function at(path: string, top = 0, view: NavLocation['view'] = 'rendered'): NavLocation {
  return { path, view, top };
}

describe('nav history', () => {
  it('has nothing to go back or forward to at first', () => {
    expect(navBack(EMPTY_NAV_HISTORY, at('a.md'))).toBeNull();
    expect(navForward(EMPTY_NAV_HISTORY, at('a.md'))).toBeNull();
  });

  it('goes back to where a jump left from, then forward to where Back was pressed', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 100));
    const back = navBack(h, at('b.md', 40));
    expect(back?.target).toEqual(at('a.md', 100));
    h = back!.history;
    const forward = navForward(h, at('a.md', 120));
    expect(forward?.target).toEqual(at('b.md', 40));
    h = forward!.history;
    expect(navForward(h, at('b.md', 40))).toBeNull();
    expect(navBack(h, at('b.md', 40))?.target).toEqual(at('a.md', 120));
  });

  it('walks back through several jumps in order', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 10));
    h = recordNavJump(h, at('b.md', 20));
    h = recordNavJump(h, at('c.md', 30));
    const one = navBack(h, at('d.md'))!;
    expect(one.target).toEqual(at('c.md', 30));
    const two = navBack(one.history, one.target)!;
    expect(two.target).toEqual(at('b.md', 20));
    const three = navBack(two.history, two.target)!;
    expect(three.target).toEqual(at('a.md', 10));
    expect(navBack(three.history, three.target)).toBeNull();
  });

  it('drops the forward entries when a new jump is made', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md'));
    h = navBack(h, at('b.md'))!.history;
    h = recordNavJump(h, at('a.md', 50));
    expect(navForward(h, at('c.md'))).toBeNull();
  });

  it('does not record the same place twice in a row', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 100));
    h = recordNavJump(h, at('a.md', 100));
    const one = navBack(h, at('a.md', 900))!;
    expect(one.target).toEqual(at('a.md', 100));
    expect(navBack(one.history, one.target)).toBeNull();
  });

  it('skips an entry the reader is already at', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 10));
    h = recordNavJump(h, at('a.md', 500));
    // The reader scrolled back up to 500 on their own after the second jump.
    const back = navBack(h, at('a.md', 500))!;
    expect(back.target).toEqual(at('a.md', 10));
  });

  it('passes over entries within the given distance of where the reader is', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 100));
    h = recordNavJump(h, at('a.md', 880));
    const back = navBack(h, at('a.md', 900), goesNowhereWithin(200))!;
    expect(back.target).toEqual(at('a.md', 100));
    // Another file is never near.
    const g = recordNavJump(EMPTY_NAV_HISTORY, at('b.md', 900));
    expect(navBack(g, at('a.md', 900), goesNowhereWithin(200))!.target).toEqual(at('b.md', 900));
  });

  it('passes over places in the same document that the view on screen cannot show', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('b.md', 10, 'raw'));
    h = recordNavJump(h, at('a.md', 100, 'raw'));
    h = recordNavJump(h, at('a.md', 300, null));
    // Reading a.md rendered: the raw place and the diff place show nothing.
    const back = navBack(h, at('a.md', 900), goesNowhereWithin(2))!;
    expect(back.target).toEqual(at('b.md', 10, 'raw'));
    // From the diff, any place in the same document shows nothing.
    const g = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 100));
    expect(navBack(g, at('a.md', 0, null), goesNowhereWithin(2))).toBeNull();
  });

  it('clears Forward on a jump from the place Back already holds', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 100));
    h = recordNavJump(h, at('b.md', 0));
    h = navBack(h, at('c.md', 0))!.history;
    // Back at b.md, a jump from the very place Back holds next still starts
    // a new path.
    h = recordNavJump(h, at('a.md', 100));
    expect(navForward(h, at('d.md', 0))).toBeNull();
  });

  it('measures closeness where the place would land now', () => {
    const h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 3000));
    // The document shrank: 3000 now clamps to 1200, where the reader is.
    const landing = (t: NavLocation) => Math.min(t.top, 1200);
    expect(navBack(h, at('a.md', 1200), goesNowhereWithin(2, landing))).toBeNull();
  });

  it('goes back with no document open, keeping nothing to come back to', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 100));
    const back = navBack(h, null)!;
    expect(back.target).toEqual(at('a.md', 100));
    h = back.history;
    expect(navForward(h, at('a.md', 100))).toBeNull();
  });

  it('keeps one entry for a run of steps of the same kind in one file', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 0), 'search');
    h = recordNavJump(h, at('a.md', 300), 'search');
    h = recordNavJump(h, at('a.md', 600), 'search');
    const back = navBack(h, at('a.md', 900))!;
    expect(back.target).toEqual(at('a.md', 0));
    expect(navBack(back.history, back.target)).toBeNull();
  });

  it('starts a new run after a different kind of jump', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 0), 'comment-step');
    h = recordNavJump(h, at('a.md', 300));
    h = recordNavJump(h, at('a.md', 600), 'comment-step');
    const one = navBack(h, at('a.md', 900))!;
    expect(one.target).toEqual(at('a.md', 600));
    expect(navBack(one.history, one.target)!.target).toEqual(at('a.md', 300));
  });

  it('starts a new run in another file, and after Back', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 0), 'search');
    h = recordNavJump(h, at('b.md', 50), 'search');
    expect(navBack(h, at('b.md', 80))!.target).toEqual(at('b.md', 50));

    let g = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 0), 'search');
    g = navBack(g, at('a.md', 400))!.history;
    g = recordNavJump(g, at('a.md', 0), 'search');
    g = recordNavJump(g, at('a.md', 200), 'search');
    expect(navBack(g, at('a.md', 300))!.target).toEqual(at('a.md', 0));
  });

  it('starts a new run once the run is ended', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 0), 'search');
    h = endNavRun(h);
    h = recordNavJump(h, at('a.md', 300), 'search');
    expect(navBack(h, at('a.md', 600))!.target).toEqual(at('a.md', 300));
  });

  it('keeps only the most recent entries', () => {
    let h = EMPTY_NAV_HISTORY;
    for (let i = 0; i < NAV_HISTORY_LIMIT + 10; i++) h = recordNavJump(h, at('a.md', i * 10));
    let current: NavLocation = at('b.md');
    let steps = 0;
    for (let r = navBack(h, current); r; r = navBack(r.history, current)) {
      current = r.target;
      steps++;
    }
    expect(steps).toBe(NAV_HISTORY_LIMIT);
    expect(current).toEqual(at('a.md', 100));
  });

  it('tells views apart', () => {
    let h = recordNavJump(EMPTY_NAV_HISTORY, at('a.md', 100, 'raw'));
    h = recordNavJump(h, at('a.md', 100, 'rendered'));
    const one = navBack(h, at('b.md'))!;
    expect(one.target.view).toBe('rendered');
    expect(navBack(one.history, one.target)!.target.view).toBe('raw');
  });
});
