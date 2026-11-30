// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useNavHistory } from './useNavHistory';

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

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  delete (window as { __mdrDesktop?: boolean }).__mdrDesktop;
});

describe('useNavHistory', () => {
  it('goes back within the document with Cmd+[ and forward with Cmd+]', () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;

    const back = key({ code: 'BracketLeft', key: '[', metaKey: true });
    expect(back.defaultPrevented).toBe(true);
    expect(scroller.scrollTop).toBe(100);

    const forward = key({ code: 'BracketRight', key: ']', ctrlKey: true });
    expect(forward.defaultPrevented).toBe(true);
    expect(scroller.scrollTop).toBe(2000);
  });

  it('goes back with Alt+Left and the mouse Back button', () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 0;
    act(() => hook.result.current.record());
    scroller.scrollTop = 1500;
    expect(key({ key: 'ArrowLeft', altKey: true }).defaultPrevented).toBe(true);
    expect(scroller.scrollTop).toBe(0);
    expect(mouseUp(4).defaultPrevented).toBe(true);
    expect(scroller.scrollTop).toBe(1500);
    expect(mouseUp(3).defaultPrevented).toBe(true);
    expect(scroller.scrollTop).toBe(0);
  });

  it('leaves the key and the button to the browser with nowhere to go', () => {
    setup();
    expect(key({ code: 'BracketLeft', key: '[', metaKey: true }).defaultPrevented).toBe(false);
    expect(mouseUp(3).defaultPrevented).toBe(false);
  });

  it('keeps them from the web view in the desktop app even with nowhere to go', () => {
    (window as { __mdrDesktop?: boolean }).__mdrDesktop = true;
    setup();
    expect(key({ code: 'BracketLeft', key: '[', metaKey: true }).defaultPrevented).toBe(true);
    expect(mouseUp(3).defaultPrevented).toBe(true);
  });

  it('does nothing from a text field or under an overlay', () => {
    let blocked = false;
    const { scroller, hook } = setup({}, () => blocked);
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;

    const input = document.createElement('input');
    document.body.appendChild(input);
    key({ key: 'ArrowLeft', altKey: true }, input);
    key({ code: 'BracketLeft', key: '[', metaKey: true }, input);
    expect(scroller.scrollTop).toBe(2000);

    blocked = true;
    key({ code: 'BracketLeft', key: '[', metaKey: true });
    // The button is still kept from the browser: the page would go back
    // behind the dialog.
    expect(mouseUp(3).defaultPrevented).toBe(true);
    expect(scroller.scrollTop).toBe(2000);
  });

  it('goes on working from a comment draft, whose draft is set aside', () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    const form = document.createElement('div');
    form.setAttribute('data-comment-form', '');
    const textarea = document.createElement('textarea');
    form.appendChild(textarea);
    document.body.appendChild(form);
    key({ code: 'BracketLeft', key: '[', metaKey: true }, textarea);
    expect(scroller.scrollTop).toBe(100);
  });

  it('opens the other file and lands once it shows, in place of the scroll memory', () => {
    const { scroller, hook, openTab, onNavigate } = setup();
    scroller.scrollTop = 700;
    act(() => hook.result.current.record());
    hook.rerender({ path: 'b.md', view: 'rendered', rendered: false });
    scroller.scrollTop = 0;

    act(() => {
      expect(hook.result.current.navigate(-1)).toBe(true);
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(openTab).toHaveBeenCalledWith('a.md');

    // a.md arrives, first without its body.
    hook.rerender({ path: 'a.md', view: 'rendered', rendered: false });
    expect(hook.result.current.restoreYields()).toBe(true);
    expect(scroller.scrollTop).toBe(0);
    hook.rerender({ path: 'a.md', view: 'rendered', rendered: true });
    expect(scroller.scrollTop).toBe(700);
    expect(hook.result.current.restoreYields()).toBe(false);
  });

  it('brings back only the file when the place was in the other view', () => {
    const { scroller, hook } = setup({ view: 'raw' });
    scroller.scrollTop = 700;
    act(() => hook.result.current.record());
    hook.rerender({ path: 'b.md', view: 'rendered', rendered: true });
    act(() => {
      hook.result.current.navigate(-1);
    });
    hook.rerender({ path: 'a.md', view: 'rendered', rendered: true });
    expect(hook.result.current.restoreYields()).toBe(false);
  });

  it('waits out the diff the arriving tab still shows for a commit', () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 700;
    act(() => hook.result.current.record());
    hook.rerender({ path: 'b.md', view: null, rendered: true });
    act(() => {
      hook.result.current.navigate(-1);
    });
    hook.rerender({ path: 'a.md', view: null, rendered: true });
    scroller.scrollTop = 0;
    hook.rerender({ path: 'a.md', view: 'rendered', rendered: true });
    expect(scroller.scrollTop).toBe(700);
  });

  it('goes back with every tab closed', () => {
    const { scroller, hook, openTab } = setup();
    scroller.scrollTop = 300;
    act(() => hook.result.current.record());
    hook.rerender({ path: null, view: 'rendered', rendered: true });
    act(() => {
      expect(hook.result.current.navigate(-1)).toBe(true);
    });
    expect(openTab).toHaveBeenCalledWith('a.md');
  });

  it('passes over a place that would land where the reader already is', () => {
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
    expect(scroller.scrollTop).toBe(0);
  });

  it('keeps blocked keys, and Alt+arrows in a field off the Mac, from the browser', () => {
    const { scroller, hook } = setup({}, () => true);
    scroller.scrollTop = 100;
    act(() => hook.result.current.record());
    scroller.scrollTop = 2000;
    expect(key({ code: 'BracketLeft', key: '[', metaKey: true }).defaultPrevented).toBe(true);
    expect(scroller.scrollTop).toBe(2000);

    // jsdom is not a Mac: Alt+Left in a field is the browser's Back there.
    const input = document.createElement('input');
    document.body.appendChild(input);
    expect(key({ key: 'ArrowLeft', altKey: true }, input).defaultPrevented).toBe(true);
    expect(scroller.scrollTop).toBe(2000);
  });

  it('keeps one entry for a run of search steps', () => {
    const { scroller, hook } = setup();
    scroller.scrollTop = 0;
    act(() => hook.result.current.record('search'));
    scroller.scrollTop = 800;
    act(() => hook.result.current.record('search'));
    scroller.scrollTop = 1600;
    act(() => {
      expect(hook.result.current.navigate(-1)).toBe(true);
    });
    expect(scroller.scrollTop).toBe(0);
    act(() => {
      expect(hook.result.current.navigate(-1)).toBe(false);
    });
  });
});
