// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useNavHistory } from './useNavHistory';
import { smoothScrollTo } from '../lib/smooth-scroll';

type Props = { path: string | null; view: 'rendered' | 'raw' | null; rendered: boolean };

function setup(initial: Partial<Props> = {}, blocked = () => false) {
  const scroller = document.createElement('div');
  Object.defineProperty(scroller, 'clientHeight', { value: 400 });
  let scrollHeight = 10_000;
  Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollHeight });
  scroller.scrollTo = vi.fn(function (this: HTMLElement, opts: ScrollToOptions) {
    this.scrollTop = opts.top ?? 0;
  }) as unknown as HTMLElement['scrollTo'];
  document.body.appendChild(scroller);
  const openTab = vi.fn();
  const onNavigate = vi.fn();
  const hook = renderHook(
    (props: Props) =>
      useNavHistory({
        containerRef: { current: scroller },
        getBlocks: () => null,
        activeFilePath: props.path,
        view: props.view,
        rendered: props.rendered,
        content: null,
        openTab,
        blocked,
        onNavigate,
      }),
    { initialProps: { path: 'a.md', view: 'rendered', rendered: true, ...initial } as Props },
  );
  const setScrollHeight = (h: number) => {
    scrollHeight = h;
  };
  return { scroller, openTab, onNavigate, hook, setScrollHeight };
}

function key(init: KeyboardEventInit, target: EventTarget = document.body) {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
}

function mouseUp(button: number) {
  const e = new MouseEvent('mouseup', { button, bubbles: true, cancelable: true });
  document.body.dispatchEvent(e);
  return e;
}

/** Moves asked of the browser that have not arrived as a popstate yet. */
let unarrived = 0;
const arrive = () => {
  unarrived = Math.max(0, unarrived - 1);
};

/** Lets every history move asked for arrive, including any one chains, then
 *  a little longer for what they set off. Counting moves rather than waiting
 *  a fixed time keeps a chain of moves from outrunning a slow machine. */
async function settle() {
  await act(async () => {
    const giveUpAt = Date.now() + 2_000;
    let quiet = 0;
    while (quiet < 2 && Date.now() < giveUpAt) {
      await new Promise((r) => setTimeout(r, 10));
      quiet = unarrived === 0 ? quiet + 1 : 0;
    }
  });
}

const BACK = { code: 'BracketLeft', key: '[', metaKey: true };
const FORWARD = { code: 'BracketRight', key: ']', metaKey: true };

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, '');
  unarrived = 0;
  for (const method of ['go', 'back', 'forward'] as const) {
    const original = window.history[method].bind(window.history) as (...args: number[]) => void;
    vi.spyOn(window.history, method).mockImplementation((...args: number[]) => {
      unarrived++;
      original(...args);
    });
  }
  window.addEventListener('popstate', arrive);
});

afterEach(() => {
  window.removeEventListener('popstate', arrive);
  vi.restoreAllMocks();
  cleanup();
  document.body.innerHTML = '';
  delete (window as { __mdrDesktop?: boolean }).__mdrDesktop;
});

describe('useNavHistory', () => {
  it('pushes a browser history entry per jump, marked with its index', () => {
    const { scroller, hook } = setup();
    const before = window.history.state.mdrNav;
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    expect(before.index).toBe(0);
    expect(window.history.state.mdrNav).toEqual({ session: before.session, index: 1 });
  });

  it('goes back and forward within the document with Cmd+[ and Cmd+]', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;

    expect(key(BACK).defaultPrevented).toBe(true);
    await settle();
    expect(scroller.scrollTop).toBe(100);

    expect(key(FORWARD).defaultPrevented).toBe(true);
    await settle();
    expect(scroller.scrollTop).toBe(2000);
  });

  /** Has smooth scrolls stop halfway, as one still under way would read. */
  function glideHalfway(scroller: HTMLElement) {
    vi.mocked(scroller.scrollTo).mockImplementation(function (
      this: HTMLElement,
      opts: ScrollToOptions,
    ) {
      const top = opts.top ?? 0;
      this.scrollTop = opts.behavior === 'smooth' ? (this.scrollTop + top) / 2 : top;
    } as unknown as HTMLElement['scrollTo']);
  }

  it('scrolls smoothly to a place in the document on screen', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    key(BACK);
    await settle();
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 100, behavior: 'smooth' });
  });

  it('measures a press made mid-scroll from where the scroll is headed', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    act(() => hook.result.current.record());
    scroller.scrollTop = 4000;
    await new Promise((r) => setTimeout(r, 1_100)); // past a fresh jump
    glideHalfway(scroller);

    key(BACK);
    await settle();
    expect(scroller.scrollTop).toBe(3000); // on its way to 2000
    key(BACK);
    await settle();
    // The entry left is saved at 2000, not at 3000 where the scroll had got to.
    key(FORWARD);
    await settle();
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 2000, behavior: 'smooth' });
  });

  it("keeps a jump's place when Back comes before its smooth scroll has arrived", async () => {
    const { scroller, hook } = setup();
    glideHalfway(scroller);
    scroller.scrollTop = 100;
    // An outline click: recorded, then scrolled smoothly to 5000.
    act(() => hook.result.current.record());
    smoothScrollTo(scroller, 5000);
    expect(scroller.scrollTop).toBe(2550); // on its way
    // The mouse's Back button presses inside the document: not a grab.
    scroller.dispatchEvent(new MouseEvent('pointerdown', { button: 3, bubbles: true }));
    key(BACK);
    await settle();
    key(FORWARD);
    await settle();
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 5000, behavior: 'smooth' });
  });

  it('reads the scroller again once a key scrolls it mid-jump', async () => {
    const { scroller, hook } = setup();
    glideHalfway(scroller);
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    smoothScrollTo(scroller, 5000);
    // Page Down takes the scroller: the reader is wherever it stops.
    key({ key: 'PageDown', code: 'PageDown' });
    scroller.scrollTop = 9000;
    await new Promise((r) => setTimeout(r, 1_100)); // past a fresh jump
    key(BACK);
    await settle();
    key(FORWARD);
    await settle();
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 9000, behavior: 'smooth' });
  });

  it('measures a press mid-landing from where the landing really stops', async () => {
    const { scroller, hook, setScrollHeight } = setup();
    scroller.scrollTop = 300;
    act(() => hook.result.current.record());
    scroller.scrollTop = 5000;
    act(() => hook.result.current.record());
    // The document shrank: 5000 can only reach 750 - 400 = 350.
    setScrollHeight(750);
    scroller.scrollTop = 0;
    await new Promise((r) => setTimeout(r, 1_100)); // past a fresh jump
    glideHalfway(scroller);
    key(BACK);
    await settle();
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 350, behavior: 'smooth' });
    // On its way to 350, 300 is where the reader is going anyway: nowhere to go.
    const calls = vi.mocked(scroller.scrollTo).mock.calls.length;
    key(BACK);
    await settle();
    expect(vi.mocked(scroller.scrollTo).mock.calls.length).toBe(calls);
    expect(window.history.state.mdrNav.index).toBe(1);
  });

  it('reads the scroller again once something cuts a jump short', async () => {
    const { scroller, hook } = setup();
    glideHalfway(scroller);
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    smoothScrollTo(scroller, 5000);
    // An instant correction stops it at 1500: the scroll ends there.
    scroller.scrollTop = 1500;
    scroller.dispatchEvent(new Event('scrollend'));
    await new Promise((r) => setTimeout(r, 1_100)); // past a fresh jump
    key(BACK);
    await settle();
    key(FORWARD);
    await settle();
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 1500, behavior: 'smooth' });
  });

  it("keeps a scroll's place when Space presses a button rather than scrolling", async () => {
    const { scroller, hook } = setup();
    glideHalfway(scroller);
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    smoothScrollTo(scroller, 5000);
    const button = document.createElement('button');
    document.body.appendChild(button);
    key({ key: ' ', code: 'Space' }, button);
    key(BACK);
    await settle();
    key(FORWARD);
    await settle();
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 5000, behavior: 'smooth' });
  });

  it("does not report a jump's place in the other view", () => {
    const { scroller, hook } = setup();
    glideHalfway(scroller);
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    smoothScrollTo(scroller, 5000);
    // Raw, before the scroll arrives: a jump there is recorded from raw.
    hook.rerender({ path: 'a.md', view: 'raw', rendered: true });
    scroller.scrollTop = 700;
    act(() => hook.result.current.record());
    act(() => hook.result.current.endRun());
    const saved = JSON.parse(
      sessionStorage.getItem(`md-redline-nav-history:${window.history.state.mdrNav.session}`)!,
    );
    expect(JSON.stringify(saved)).toContain('"view":"raw","top":700');
  });

  it('reads the scroller again once the reader takes it from a landing', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    act(() => hook.result.current.record());
    scroller.scrollTop = 4000;
    await new Promise((r) => setTimeout(r, 1_100)); // past a fresh jump
    glideHalfway(scroller);

    key(BACK);
    await settle();
    // A wheel stops the scroll at 3000, where the reader then is.
    scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    key(BACK);
    await settle();
    key(FORWARD);
    await settle();
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 3000, behavior: 'smooth' });
  });

  it("follows a Back the browser makes on its own (toolbar, swipe, a mouse's gesture)", async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    act(() => window.history.back());
    await settle();
    expect(scroller.scrollTop).toBe(100);
    act(() => window.history.forward());
    await settle();
    expect(scroller.scrollTop).toBe(2000);
  });

  it('goes back with Alt+Left and the mouse Back button', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 0;
    act(() => hook.result.current.record());
    scroller.scrollTop = 1500;
    expect(key({ key: 'ArrowLeft', altKey: true }).defaultPrevented).toBe(true);
    await settle();
    expect(scroller.scrollTop).toBe(0);
    expect(mouseUp(4).defaultPrevented).toBe(true);
    await settle();
    expect(scroller.scrollTop).toBe(1500);
    expect(mouseUp(3).defaultPrevented).toBe(true);
    await settle();
    expect(scroller.scrollTop).toBe(0);
  });

  it('leaves the key and the button to the browser with nowhere to go', () => {
    setup();
    expect(key(BACK).defaultPrevented).toBe(false);
    expect(mouseUp(3).defaultPrevented).toBe(false);
  });

  it('keeps them from the web view in the desktop app even with nowhere to go', () => {
    (window as { __mdrDesktop?: boolean }).__mdrDesktop = true;
    setup();
    expect(key(BACK).defaultPrevented).toBe(true);
    expect(mouseUp(3).defaultPrevented).toBe(true);
  });

  it('goes back with Cmd+[ from a text field, but leaves Alt+arrows to it', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    const input = document.createElement('input');
    document.body.appendChild(input);

    // jsdom is not a Mac: Alt+Left in a field is the browser's Back there, so
    // it is kept from it, and moves nothing.
    expect(key({ key: 'ArrowLeft', altKey: true }, input).defaultPrevented).toBe(true);
    await settle();
    expect(scroller.scrollTop).toBe(2000);

    expect(key(BACK, input).defaultPrevented).toBe(true);
    await settle();
    expect(scroller.scrollTop).toBe(100);
  });

  it('does nothing under an overlay, and keeps the key and button from the browser', async () => {
    const { scroller, hook } = setup({}, () => true);
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    expect(key(BACK).defaultPrevented).toBe(true);
    expect(mouseUp(3).defaultPrevented).toBe(true);
    await settle();
    expect(scroller.scrollTop).toBe(2000);
  });

  it('saves the place a cross-file move is still waiting to land on, when pressed again', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 700;
    act(() => hook.result.current.record());
    hook.rerender({ path: 'b.md', view: 'rendered', rendered: true });
    scroller.scrollTop = 300;
    act(() => hook.result.current.record());
    hook.rerender({ path: 'c.md', view: 'rendered', rendered: true });
    // Back to b.md, which is still loading when Back is pressed again.
    key(BACK);
    await settle();
    hook.rerender({ path: 'b.md', view: 'rendered', rendered: false });
    scroller.scrollTop = 0;
    key(BACK);
    await settle();
    hook.rerender({ path: 'a.md', view: 'rendered', rendered: true });
    expect(scroller.scrollTop).toBe(700);
    // Forward returns to b.md where the reader was, not to the top.
    key(FORWARD);
    await settle();
    hook.rerender({ path: 'b.md', view: 'rendered', rendered: true });
    expect(scroller.scrollTop).toBe(300);
  });

  it('goes on working from a comment draft, whose draft is set aside', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    const form = document.createElement('div');
    form.setAttribute('data-comment-form', '');
    const textarea = document.createElement('textarea');
    form.appendChild(textarea);
    document.body.appendChild(form);
    key(BACK, textarea);
    await settle();
    expect(scroller.scrollTop).toBe(100);
  });

  it('opens the other file and lands once it shows, in place of the scroll memory', async () => {
    const { scroller, hook, openTab, onNavigate } = setup();
    scroller.scrollTop = 700;
    act(() => hook.result.current.record());
    hook.rerender({ path: 'b.md', view: 'rendered', rendered: false });
    scroller.scrollTop = 0;

    act(() => {
      expect(hook.result.current.navigate(-1)).toBe(true);
    });
    await settle();
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(openTab).toHaveBeenCalledWith('a.md');

    // a.md arrives, first without its body, then past the diff.
    hook.rerender({ path: 'a.md', view: 'rendered', rendered: false });
    expect(hook.result.current.restoreYields()).toBe(true);
    hook.rerender({ path: 'a.md', view: null, rendered: true });
    expect(scroller.scrollTop).toBe(0);
    hook.rerender({ path: 'a.md', view: 'rendered', rendered: true });
    expect(scroller.scrollTop).toBe(700);
    // Into a file that has just appeared: no scroll from wherever it opened.
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 700, behavior: 'instant' });
    expect(hook.result.current.restoreYields()).toBe(false);
  });

  it('goes back with every tab closed', async () => {
    const { scroller, hook, openTab } = setup();
    scroller.scrollTop = 300;
    act(() => hook.result.current.record());
    hook.rerender({ path: null, view: 'rendered', rendered: true });
    act(() => {
      expect(hook.result.current.navigate(-1)).toBe(true);
    });
    await settle();
    expect(openTab).toHaveBeenCalledWith('a.md');
  });

  it('passes over a place that would land where the reader already is', async () => {
    const { scroller, hook, setScrollHeight } = setup();
    scroller.scrollTop = 3000;
    act(() => hook.result.current.record());
    scroller.scrollTop = 0;
    act(() => hook.result.current.record());
    // The document shrank: 3000 can only reach 1200 - 400 = 800, where the
    // reader has scrolled to.
    setScrollHeight(1200);
    scroller.scrollTop = 800;
    act(() => {
      expect(hook.result.current.navigate(-1)).toBe(true);
    });
    await settle();
    expect(scroller.scrollTop).toBe(0);
  });

  it('goes on past an entry that shows nothing when the browser lands on it', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 0;
    act(() => hook.result.current.record());
    scroller.scrollTop = 1990;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    // The browser's own Back lands on 1990, ten pixels away: it goes on to 0.
    act(() => window.history.back());
    await settle();
    expect(scroller.scrollTop).toBe(0);
    expect(window.history.state.mdrNav.index).toBe(0);
  });

  it('keeps one entry for a run of search steps', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 0;
    act(() => hook.result.current.record('search'));
    scroller.scrollTop = 800;
    act(() => hook.result.current.record('search'));
    expect(window.history.state.mdrNav.index).toBe(1);
    scroller.scrollTop = 1600;
    act(() => {
      expect(hook.result.current.navigate(-1)).toBe(true);
    });
    await settle();
    expect(scroller.scrollTop).toBe(0);
    act(() => {
      expect(hook.result.current.navigate(-1)).toBe(false);
    });
  });

  it('comes back to the same history after a reload', async () => {
    const first = setup();
    first.scroller.scrollTop = 500;
    act(() => first.hook.result.current.record());
    first.hook.unmount();

    // A reload: same browser entry and state, a new page.
    const { scroller } = setup();
    scroller.scrollTop = 2000;
    key(BACK);
    await settle();
    expect(scroller.scrollTop).toBe(500);
  });

  it('steps past an entry the page did not add, both ways', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    // The browser adds an entry of its own (an address typed with a #).
    window.history.pushState(null, '');
    scroller.scrollTop = 900;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;

    key(BACK);
    await settle();
    expect(scroller.scrollTop).toBe(900);
    key(BACK);
    await settle();
    expect(scroller.scrollTop).toBe(100);
    key(FORWARD);
    await settle();
    expect(scroller.scrollTop).toBe(900);
  });

  it('takes presses made before a move arrives, in order', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 900;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    key(BACK);
    key(BACK);
    await settle();
    expect(scroller.scrollTop).toBe(100);
    key(FORWARD);
    key(FORWARD);
    key(BACK);
    await settle();
    expect(scroller.scrollTop).toBe(900);
  });

  it('carries on the numbering of entries whose saved places were lost', async () => {
    const first = setup();
    first.scroller.scrollTop = 500;
    act(() => first.hook.result.current.record());
    first.hook.unmount();
    sessionStorage.clear();

    // A reload with nothing saved: the entry keeps its number, and new jumps
    // follow on from it.
    const { scroller, hook } = setup();
    expect(window.history.state.mdrNav.index).toBe(1);
    scroller.scrollTop = 700;
    act(() => hook.result.current.record());
    expect(window.history.state.mdrNav.index).toBe(2);
    scroller.scrollTop = 2000;
    key(BACK);
    await settle();
    expect(scroller.scrollTop).toBe(700);
  });

  it("keeps the app's latest address on every entry it lands on", async () => {
    const { replaceAppUrl } = await import('../lib/app-url');
    replaceAppUrl('/?review=r1');
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    // The review finishes and the app tidies its address.
    replaceAppUrl('/');
    scroller.scrollTop = 2000;
    key(BACK);
    await settle();
    expect(scroller.scrollTop).toBe(100);
    expect(window.location.search).toBe('');
  });

  it('takes a second quick Back from the file the first one is still opening', async () => {
    // a.md at 300, a link to b.md, then back into a.md at the same place.
    const { scroller, hook, openTab } = setup();
    scroller.scrollTop = 300;
    act(() => hook.result.current.record());
    hook.rerender({ path: 'b.md', view: 'rendered', rendered: true });
    scroller.scrollTop = 500;
    act(() => hook.result.current.record());
    hook.rerender({ path: 'a.md', view: 'rendered', rendered: true });
    scroller.scrollTop = 300;
    await new Promise((r) => setTimeout(r, 1_100)); // past a fresh jump

    // Two presses before React has shown b.md: the second is judged from
    // b.md, where the first is taking the reader, not from a.md at 300.
    key(BACK);
    key(BACK);
    await settle();
    expect(openTab).toHaveBeenLastCalledWith('a.md');
    expect(window.history.state.mdrNav.index).toBe(0);
  });

  it('undoes a jump made a moment ago even while its scroll is still near the start', async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    // A smooth scroll just begun: still within a quarter screen of 100.
    scroller.scrollTop = 140;
    key(BACK);
    await settle();
    expect(scroller.scrollTop).toBe(100);
    expect(window.history.state.mdrNav.index).toBe(0);
  });

  it('adds nothing when the browser refuses the push, and stays in step with it', async () => {
    const { scroller, hook } = setup();
    const push = vi.spyOn(window.history, 'pushState').mockImplementation(() => {
      throw new DOMException('too many calls', 'SecurityError');
    });
    scroller.scrollTop = 100;
    expect(() => act(() => hook.result.current.record())).not.toThrow();
    push.mockRestore();
    expect(window.history.state.mdrNav.index).toBe(0);
    expect(key(BACK).defaultPrevented).toBe(false);
  });

  it("keeps each page load's saved history apart", () => {
    const first = setup();
    first.scroller.scrollTop = 500;
    act(() => first.hook.result.current.record());
    const firstSession = window.history.state.mdrNav.session;
    first.hook.unmount();
    // Another load of the app in this browser tab, on a fresh entry.
    window.history.pushState(null, '');
    const second = setup();
    second.scroller.scrollTop = 900;
    act(() => second.hook.result.current.record());
    second.hook.unmount();
    expect(sessionStorage.getItem(`md-redline-nav-history:${firstSession}`)).toContain('500');
  });

  it("ignores another page's entries", async () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    window.dispatchEvent(
      new PopStateEvent('popstate', { state: { mdrNav: { session: 'other', index: 0 } } }),
    );
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    expect(scroller.scrollTop).toBe(2000);
  });

  describe('after a file action', () => {
    const savedPaths = () => {
      const saved = JSON.parse(
        sessionStorage.getItem(`md-redline-nav-history:${window.history.state.mdrNav.session}`)!,
      ) as { entries: ({ path: string } | null)[] };
      return saved.entries.map((e) => e?.path ?? null);
    };

    it('renamePath rewrites the saved entries', () => {
      const { scroller, hook } = setup();
      scroller.scrollTop = 100;
      act(() => hook.result.current.record());
      expect(savedPaths()).toEqual(['a.md', null]);
      act(() => hook.result.current.renamePath('a.md', 'b.md'));
      expect(savedPaths()).toEqual(['b.md', null]);
    });

    it('forgetPath clears the saved entries of the path', () => {
      const { scroller, hook } = setup();
      scroller.scrollTop = 100;
      act(() => hook.result.current.record());
      act(() => hook.result.current.forgetPath('a.md'));
      expect(savedPaths()).toEqual([null, null]);
    });
  });
});
