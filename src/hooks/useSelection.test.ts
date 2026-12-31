// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

import { useSelection } from './useSelection';
import type { SelectionInfo } from '../types';

vi.mock('../lib/selection-resolver', () => ({
  resolveSelection: vi.fn(),
}));

import { resolveSelection } from '../lib/selection-resolver';

const mockResolve = vi.mocked(resolveSelection);

const INFO: SelectionInfo = {
  text: 'selected text',
  rect: new DOMRect(0, 0, 10, 10),
  contextBefore: '',
  contextAfter: '',
  offset: 0,
};

let result: { current: ReturnType<typeof useSelection> };
const hook = () => result.current;

/** MouseEvent.buttons bits, indexed by MouseEvent.button. */
const BUTTON_BITS = [1, 4, 2, 8, 16];

/** A press as the browser delivers it: pointerdown, then mousedown. */
function pointerDown(pointerType: string, button = 0) {
  const e = new Event('pointerdown');
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  Object.defineProperty(e, 'button', { value: button });
  act(() => {
    document.dispatchEvent(e);
    document.dispatchEvent(
      new MouseEvent('mousedown', { button, buttons: BUTTON_BITS[button], bubbles: true }),
    );
  });
}

/** A second button pressed while `held` is down: mousedown only. */
function chordDown(button: number, held = 0) {
  act(() => {
    document.dispatchEvent(
      new MouseEvent('mousedown', {
        button,
        buttons: BUTTON_BITS[button] | BUTTON_BITS[held],
        bubbles: true,
      }),
    );
  });
}

/**
 * A real mouseup always carries a button, and the hook now reads it: only the
 * primary button commits or clears a selection. Dispatching a bare Event here
 * left `button` undefined, which is not a state the browser can produce.
 */
function mouseUp(button = 0, target: EventTarget = document) {
  act(() => {
    target.dispatchEvent(new MouseEvent('mouseup', { button, bubbles: true }));
  });
}

function selectionChange() {
  act(() => {
    document.dispatchEvent(new Event('selectionchange'));
    vi.advanceTimersByTime(200);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mockResolve.mockReturnValue(INFO);
  // Stable ref object, like the useRef the app passes — a fresh object per
  // render would re-run the hook's listener effect and reset gesture state.
  const containerRef = { current: document.body };
  ({ result } = renderHook(() => useSelection(containerRef)));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('useSelection modality routing', () => {
  it('opens the selection immediately on mouseup for mouse gestures', () => {
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);
    expect(hook().pendingSelection).toBeNull();
  });

  it('leaves a committed selection alone when the secondary press lands on it', () => {
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);

    // Right-clicking the selection opens the viewer's context menu, whose items
    // act on it. Resolving again here would find the collapsed native range,
    // return null, and clear the selection out from under the menu.
    mockResolve.mockReturnValue(null);
    const painted = document.createElement('mark');
    painted.className = 'selection-highlight';
    document.body.appendChild(painted);
    pointerDown('mouse');
    mouseUp(2, painted);
    expect(hook().selection).toEqual(INFO);
    painted.remove();
  });

  it('clears a committed selection on a middle-click, which opens no menu', () => {
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);

    // Only the secondary click is spared. The middle button opens no context
    // menu, so it should end a selection the way any other press does.
    mockResolve.mockReturnValue(null);
    const painted = document.createElement('mark');
    painted.className = 'selection-highlight';
    document.body.appendChild(painted);
    pointerDown('mouse');
    mouseUp(1, painted);
    expect(hook().selection).toBeNull();
    painted.remove();
  });

  it('clears a committed selection when a secondary press lands elsewhere', () => {
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);

    // Sparing every secondary press would leave this selection committed while
    // its pill floats over unrelated text, and the next context menu would
    // build on it rather than on what the reader pointed at.
    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp(2);
    expect(hook().selection).toBeNull();
  });

  it('does not open on mouseup when the gesture was touch', () => {
    pointerDown('touch');
    mouseUp();
    expect(hook().selection).toBeNull();
  });

  it('captures touch selections as pending instead of opening', () => {
    pointerDown('touch');
    selectionChange();
    expect(hook().selection).toBeNull();
    expect(hook().pendingSelection).toEqual(INFO);
  });

  it('captures pen selections as pending', () => {
    pointerDown('pen');
    selectionChange();
    expect(hook().pendingSelection).toEqual(INFO);
  });

  it('ignores selectionchange for mouse gestures', () => {
    pointerDown('mouse');
    selectionChange();
    expect(hook().pendingSelection).toBeNull();
  });

  it('promotes pending to selection on commit', () => {
    pointerDown('touch');
    selectionChange();
    act(() => hook().commitPendingSelection());
    expect(hook().selection).toEqual(INFO);
    expect(hook().pendingSelection).toBeNull();
  });

  it('commit is a no-op without a pending selection', () => {
    act(() => hook().commitPendingSelection());
    expect(hook().selection).toBeNull();
  });

  // Originally asserted on commitPendingSelection alone. The app only reaches
  // that through lockSelection, which also locks, and an unlocked committed
  // selection deliberately no longer blocks capture (see the supersede test
  // below), so this now drives the path the app actually takes.
  it('stops capturing pending while a selection is locked', () => {
    pointerDown('touch');
    selectionChange();
    act(() => hook().lockSelection());
    mockResolve.mockReturnValue({ ...INFO, text: 'other' });
    selectionChange();
    expect(hook().pendingSelection).toBeNull();
    expect(hook().selection).toEqual(INFO);
  });

  // A pill showing for an unlocked mouse selection must not swallow a touch
  // selection made elsewhere. Gating capture on "anything committed" dropped
  // those silently and left the stale pill over the old text, while the mouse
  // path always overrode, so the two modalities disagreed.
  it('a touch selection supersedes an unlocked mouse selection', () => {
    mockResolve.mockReturnValue({ ...INFO, text: 'MOUSE-A' });
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection?.text).toBe('MOUSE-A');

    mockResolve.mockReturnValue({ ...INFO, text: 'TOUCH-B' });
    pointerDown('touch');
    selectionChange();

    expect(hook().pendingSelection?.text).toBe('TOUCH-B');
    expect(hook().selection).toBeNull();
  });

  it('re-arms the pending flow after clearSelection', () => {
    pointerDown('touch');
    selectionChange();
    act(() => hook().commitPendingSelection());
    act(() => hook().clearSelection());
    selectionChange();
    expect(hook().pendingSelection).toEqual(INFO);
  });

  it('clears pending when the selection collapses', () => {
    pointerDown('touch');
    selectionChange();
    expect(hook().pendingSelection).toEqual(INFO);
    mockResolve.mockReturnValue(null);
    selectionChange();
    expect(hook().pendingSelection).toBeNull();
  });

  it('Escape clears both pending and committed selections', () => {
    pointerDown('touch');
    selectionChange();
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape' }));
    });
    expect(hook().pendingSelection).toBeNull();
    expect(hook().selection).toBeNull();
  });

  // A mouse gesture supersedes any pending touch selection. Without that,
  // onLock (which fires on every pill interaction) would resurrect the stale
  // touch selection and anchor the comment to the wrong text.
  it('a mouse selection clears a pending touch selection', () => {
    mockResolve.mockReturnValue({ ...INFO, text: 'TOUCH-A' });
    pointerDown('touch');
    selectionChange();
    expect(hook().pendingSelection?.text).toBe('TOUCH-A');

    mockResolve.mockReturnValue({ ...INFO, text: 'MOUSE-B' });
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection?.text).toBe('MOUSE-B');
    expect(hook().pendingSelection).toBeNull();
  });

  it('committing after a mouse selection does not resurrect the touch one', () => {
    mockResolve.mockReturnValue({ ...INFO, text: 'TOUCH-A' });
    pointerDown('touch');
    selectionChange();

    mockResolve.mockReturnValue({ ...INFO, text: 'MOUSE-B' });
    pointerDown('mouse');
    mouseUp();

    act(() => hook().commitPendingSelection());
    expect(hook().selection?.text).toBe('MOUSE-B');
  });

  it('a mouse selection that collapses also drops the pending pill', () => {
    mockResolve.mockReturnValue({ ...INFO, text: 'TOUCH-A' });
    pointerDown('touch');
    selectionChange();
    expect(hook().pendingSelection?.text).toBe('TOUCH-A');

    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toBeNull();
    expect(hook().pendingSelection).toBeNull();
  });

  // Tapping the pill collapses the native selection. If the debounce then
  // resolves null it drops the pending selection and the commit that follows
  // finds nothing, so the tap silently does nothing. Guarded on where the
  // gesture started rather than on winning a race against the timer.
  it('a gesture starting inside the pill does not clear the pending selection', () => {
    mockResolve.mockReturnValue(INFO);
    pointerDown('touch');
    selectionChange();
    expect(hook().pendingSelection).toEqual(INFO);

    // The pill carries data-preserve-selection.
    const pillEl = document.createElement('div');
    pillEl.setAttribute('data-preserve-selection', '');
    document.body.appendChild(pillEl);
    const e = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(e, 'pointerType', { value: 'touch' });
    Object.defineProperty(e, 'target', { value: pillEl });
    act(() => {
      document.dispatchEvent(e);
    });

    // The tap collapsed the selection.
    mockResolve.mockReturnValue(null);
    selectionChange();

    expect(hook().pendingSelection).toEqual(INFO);
    act(() => hook().commitPendingSelection());
    expect(hook().selection).toEqual(INFO);
    pillEl.remove();
  });

  it('a commit landing inside the debounce window does not resurrect pending', () => {
    mockResolve.mockReturnValue(INFO);
    pointerDown('touch');
    selectionChange();
    expect(hook().pendingSelection).toEqual(INFO);

    // The tap collapses the selection, which schedules a second timer while
    // nothing is committed yet, so the pre-check does not bail.
    act(() => {
      document.dispatchEvent(new Event('selectionchange'));
    });
    // Then the click lands and commits.
    act(() => {
      hook().commitPendingSelection();
    });
    expect(hook().selection).toEqual(INFO);

    // That in-flight timer must not write pendingSelection back.
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(hook().pendingSelection).toBeNull();
    expect(hook().selection).toEqual(INFO);
  });

  // A debounce timer must only ever apply to the gesture that armed it. Without
  // that, a touch selectionchange could arm a timer, a mouse drag could commit
  // inside the 150ms window, and the stale timer would then destroy the fresh
  // mouse selection.
  it('a stale timer cannot destroy a selection committed after it was armed', () => {
    mockResolve.mockReturnValue({ ...INFO, text: 'MOUSE-A' });
    pointerDown('mouse');
    mouseUp();

    mockResolve.mockReturnValue({ ...INFO, text: 'TOUCH-B' });
    pointerDown('touch');
    act(() => {
      document.dispatchEvent(new Event('selectionchange'));
    });

    mockResolve.mockReturnValue({ ...INFO, text: 'MOUSE-C' });
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection?.text).toBe('MOUSE-C');

    mockResolve.mockReturnValue(null);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(hook().selection?.text).toBe('MOUSE-C');
    expect(hook().pendingSelection).toBeNull();
  });

  // The preserved-target guard exists to stop the tap that engages the pill from
  // erasing pending when it collapses the selection. It must not veto a real
  // adjustment: native handle drags emit no pointerdown, so the flag survives
  // that tap indefinitely.
  it('handle adjustments still land after a tap on a preserved element', () => {
    mockResolve.mockReturnValue({ ...INFO, text: 'TOUCH-A' });
    pointerDown('touch');
    selectionChange();
    expect(hook().pendingSelection?.text).toBe('TOUCH-A');

    const el = document.createElement('span');
    el.setAttribute('data-preserve-selection', '');
    document.body.appendChild(el);
    const e = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(e, 'pointerType', { value: 'touch' });
    Object.defineProperty(e, 'target', { value: el });
    act(() => {
      document.dispatchEvent(e);
    });

    mockResolve.mockReturnValue({ ...INFO, text: 'TOUCH-A-WIDER' });
    selectionChange();
    expect(hook().pendingSelection?.text).toBe('TOUCH-A-WIDER');

    // But a collapse right after that tap still leaves pending intact.
    mockResolve.mockReturnValue(null);
    const e2 = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(e2, 'pointerType', { value: 'touch' });
    Object.defineProperty(e2, 'target', { value: el });
    act(() => {
      document.dispatchEvent(e2);
    });
    selectionChange();
    expect(hook().pendingSelection?.text).toBe('TOUCH-A-WIDER');
    el.remove();
  });

  it('does not capture pending while locked', () => {
    act(() => hook().lockSelection());
    pointerDown('touch');
    selectionChange();
    expect(hook().pendingSelection).toBeNull();
  });

  it('debounces the selectionchange stream during handle drags', () => {
    pointerDown('touch');
    act(() => {
      for (let i = 0; i < 5; i++) {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(50);
      }
    });
    expect(mockResolve).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(mockResolve).toHaveBeenCalledTimes(1);
  });
});

// A triple-click reaches the page as three presses. The second selects a word,
// which is committed and, with Quick comment on, locked by the composer on
// mount, all before the third press widens the native selection to the line.
describe('useSelection multi-click', () => {
  const WORD: SelectionInfo = { ...INFO, text: 'gets' };
  const LINE: SelectionInfo = { ...INFO, text: 'F4. A member asks and gets a cited answer' };

  /**
   * One press of a multi-click. The browser fires a pointerdown for each press
   * and numbers them in the mouseup's `detail`: 1, then 2, then 3.
   */
  function click(detail: number, target: EventTarget = document) {
    pointerDown('mouse');
    act(() => {
      target.dispatchEvent(new MouseEvent('mouseup', { button: 0, detail, bubbles: true }));
    });
  }

  function doubleClickAndLock() {
    mockResolve.mockReturnValue(null);
    click(1);
    mockResolve.mockReturnValue(WORD);
    click(2);
    act(() => hook().lockSelection());
  }

  it('the third press of a triple-click replaces the word its double-click locked', () => {
    doubleClickAndLock();
    mockResolve.mockReturnValue(LINE);
    click(3);
    expect(hook().selection).toEqual(LINE);
  });

  it('reports the word a triple-click widened to its line', () => {
    // A draft bound to the word follows the line only when it can tell the
    // line widened that very word.
    doubleClickAndLock();
    const word = hook().selection!;
    mockResolve.mockReturnValue(LINE);
    click(3);
    expect(hook().widenedFrom(hook().selection!)).toBe(word);
  });

  it('a selection a new gesture commits widened nothing', () => {
    doubleClickAndLock();
    act(() => hook().clearSelection());
    mockResolve.mockReturnValue(LINE);
    click(1);
    expect(hook().selection).toEqual(LINE);
    expect(hook().widenedFrom(hook().selection!)).toBeNull();
  });

  it('the line a triple-click selects stays locked', () => {
    doubleClickAndLock();
    mockResolve.mockReturnValue(LINE);
    click(3);

    // Unlocking here would let the next stray click clear the composer and
    // whatever the reader had typed into it.
    mockResolve.mockReturnValue(null);
    click(1);
    expect(hook().selection).toEqual(LINE);
  });

  it('a triple-click made after the lock does not replace the locked selection', () => {
    // The composer is open on a drag selection, possibly with a comment typed,
    // and the reader triple-clicks somewhere else. None of those presses
    // committed what is locked, so none of them may replace it.
    click(1);
    act(() => hook().lockSelection());
    mockResolve.mockReturnValue(LINE);
    click(1);
    click(2);
    click(3);
    expect(hook().selection).toEqual(INFO);
  });

  it('unlocking keeps the widened line but lets the next drag replace it', () => {
    // The composer gives way when the line cannot take a comment, and must
    // not leave behind a lock that ignores every later selection.
    doubleClickAndLock();
    mockResolve.mockReturnValue(LINE);
    click(3);
    act(() => hook().unlockSelection());
    expect(hook().selection).toEqual(LINE);

    const NEXT: SelectionInfo = { ...INFO, text: 'a cited answer' };
    mockResolve.mockReturnValue(NEXT);
    click(1);
    expect(hook().selection).toEqual(NEXT);
  });

  it('a third press that resolves to nothing keeps the locked word', () => {
    doubleClickAndLock();
    mockResolve.mockReturnValue(null);
    click(3);
    expect(hook().selection).toEqual(WORD);
  });

  it('a third press inside the composer does not replace the locked word', () => {
    doubleClickAndLock();
    const form = document.createElement('div');
    form.setAttribute('data-comment-form', '');
    document.body.appendChild(form);
    mockResolve.mockReturnValue(LINE);
    click(3, form);
    expect(hook().selection).toEqual(WORD);
    form.remove();
  });
});

describe('useSelection Escape', () => {
  function escapeDown(target: EventTarget = document.body) {
    act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
  }
  function escapeUp(target: EventTarget = document.body) {
    act(() => {
      target.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    });
  }

  it('clears the selection on a press and release', () => {
    pointerDown('mouse');
    mouseUp();
    escapeDown();
    escapeUp();
    expect(hook().selection).toBeNull();
  });

  it('leaves a selection committed while the key was down', () => {
    // A held Escape that closed one file's form, released after a tab switch
    // handed another file's draft back: the release is not for that draft.
    escapeDown();
    act(() => hook().adoptSelection({ ...INFO, text: 'restored draft' }));
    escapeUp();
    expect(hook().selection?.text).toBe('restored draft');
  });

  it('still clears a touch selection that settles while the key is down', () => {
    pointerDown('touch');
    escapeDown();
    // The handles' debounce captures the selection between down and up.
    selectionChange();
    expect(hook().pendingSelection).toEqual(INFO);
    escapeUp();
    expect(hook().pendingSelection).toBeNull();
    expect(hook().selection).toBeNull();
  });

  it('leaves the selection to a comment field the key went down in', () => {
    // The form acts on Escape itself, on keydown: it clears an untouched
    // template, or it cancels. Clearing here as well closed the form the
    // template was cleared from.
    pointerDown('mouse');
    mouseUp();
    const form = document.createElement('div');
    form.setAttribute('data-comment-form', '');
    const field = document.createElement('textarea');
    form.appendChild(field);
    document.body.appendChild(form);
    try {
      escapeDown(field);
      escapeUp(field);
      expect(hook().selection).toEqual(INFO);
    } finally {
      form.remove();
    }
  });

  it('still clears from the pill, which has no Escape of its own', () => {
    pointerDown('mouse');
    mouseUp();
    const form = document.createElement('div');
    form.setAttribute('data-comment-form', '');
    const button = document.createElement('button');
    form.appendChild(button);
    document.body.appendChild(form);
    try {
      escapeDown(button);
      escapeUp(button);
      expect(hook().selection).toBeNull();
    } finally {
      form.remove();
    }
  });
});

describe('useSelection Escape with a release that never came', () => {
  it('clears on the next full press', () => {
    // The window lost focus with the key down, so its keyup went elsewhere.
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      window.dispatchEvent(new Event('blur'));
    });
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);

    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    });
    expect(hook().selection).toBeNull();
  });
});

describe('useSelection right-clicks in WebKit (#229)', () => {
  function contextMenu(target: EventTarget = document, init: MouseEventInit = {}) {
    act(() => {
      target.dispatchEvent(
        new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, ...init }),
      );
    });
  }

  it('settles a right-click from contextmenu when no mouseup follows', () => {
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);

    // WebKit on macOS swallows the mouseup of a press that opened a context
    // menu, so a right-click elsewhere has to clear the selection here.
    mockResolve.mockReturnValue(null);
    pointerDown('mouse', 2);
    contextMenu();
    expect(hook().selection).toBeNull();
  });

  it('does not settle the same right-click twice when mouseup does follow', () => {
    pointerDown('mouse');
    mouseUp();

    mockResolve.mockReturnValue(null);
    pointerDown('mouse', 2);
    contextMenu();
    expect(hook().selection).toBeNull();
    // Chromium on macOS still sends the mouseup. It is the same press, so it
    // must not resolve again and commit whatever the range says by then.
    mockResolve.mockReturnValue(INFO);
    mouseUp(2);
    expect(hook().selection).toBeNull();
  });

  it('leaves a press that was already released to its mouseup', () => {
    pointerDown('mouse');
    mouseUp();

    // Windows order: mouseup, then contextmenu. The mouseup settled it.
    mockResolve.mockReturnValue(null);
    pointerDown('mouse', 2);
    mouseUp(2);
    expect(hook().selection).toBeNull();
    mockResolve.mockReturnValue(INFO);
    contextMenu();
    expect(hook().selection).toBeNull();
  });

  describe('the word WebKit selects on a right-click', () => {
    let paragraph: HTMLParagraphElement;

    beforeEach(() => {
      paragraph = document.createElement('p');
      paragraph.textContent = 'valid credentials here';
      document.body.appendChild(paragraph);
      window.getSelection()!.removeAllRanges();
    });

    afterEach(() => {
      window.getSelection()!.removeAllRanges();
      paragraph.remove();
    });

    function browserSelectsWord() {
      const range = document.createRange();
      range.setStart(paragraph.firstChild!, 6);
      range.setEnd(paragraph.firstChild!, 17);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
    }

    /** Stands in for the viewer opening a menu of ours for this click. */
    function viewerClaimsClick(seen: { text?: string }) {
      const claim = (e: Event) => {
        seen.text = window.getSelection()!.toString();
        e.preventDefault();
      };
      paragraph.addEventListener('contextmenu', claim);
      return () => paragraph.removeEventListener('contextmenu', claim);
    }

    it('is hidden from the viewer and stays dropped when the viewer takes the menu', () => {
      const seen: { text?: string } = {};
      const release = viewerClaimsClick(seen);
      pointerDown('mouse', 2);
      browserSelectsWord();
      contextMenu(paragraph);
      expect(seen.text).toBe('');
      expect(window.getSelection()!.isCollapsed).toBe(true);
      release();
    });

    it("comes back for the browser's own menu when nothing claims the click", () => {
      // Look Up and Copy in Safari's menu act on that word.
      mockResolve.mockReturnValue(null);
      pointerDown('mouse', 2);
      browserSelectsWord();
      contextMenu(paragraph);
      expect(window.getSelection()!.toString()).toBe('credentials');
      expect(hook().selection).toBeNull();
    });

    it('is kept on Shift, which asks for the browser menu', () => {
      pointerDown('mouse', 2);
      browserSelectsWord();
      contextMenu(paragraph, { shiftKey: true });
      expect(window.getSelection()!.toString()).toBe('credentials');
    });

    it('leaves a selection the reader made before the press', () => {
      browserSelectsWord();
      pointerDown('mouse', 2);
      contextMenu(paragraph);
      expect(window.getSelection()!.toString()).toBe('credentials');
    });

    it('puts back a selection elsewhere that the word replaced', () => {
      // Text selected outside the viewer (a sidebar, a locked composer's
      // document range) when the press began. WebKit swaps it for the word.
      const other = document.createElement('p');
      other.textContent = 'sidebar text';
      document.body.appendChild(other);
      const before = document.createRange();
      before.selectNodeContents(other);
      window.getSelection()!.addRange(before);
      const seen: { text?: string } = {};
      const release = viewerClaimsClick(seen);
      pointerDown('mouse', 2);
      browserSelectsWord();
      contextMenu(paragraph);
      expect(seen.text).toBe('sidebar text');
      expect(window.getSelection()!.toString()).toBe('sidebar text');
      release();
      other.remove();
    });

    it('is left alone when no mouse press is behind the menu', () => {
      // A long press on a touch selection opens the menu with no mousedown.
      const e = new Event('pointerdown');
      Object.defineProperty(e, 'pointerType', { value: 'touch' });
      act(() => {
        document.dispatchEvent(e);
      });
      browserSelectsWord();
      contextMenu(paragraph);
      expect(window.getSelection()!.toString()).toBe('credentials');
    });

    it('keeps the drag, not a word WebKit picks, when a second button joins it', () => {
      pointerDown('mouse', 0);
      const drag = document.createRange();
      drag.setStart(paragraph.firstChild!, 0);
      drag.setEnd(paragraph.firstChild!, 5);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(drag);
      chordDown(2);
      browserSelectsWord();
      contextMenu(paragraph);
      // Nothing claimed the click, yet the word is not handed back: the drag
      // is still in progress and its release commits the drag.
      expect(window.getSelection()!.toString()).toBe('valid');
    });

    it('hands back the word itself, not a range reaching back over an image', () => {
      // "valid " | <img> | "credentials here": the word starts where the
      // first text node ends, in text-offset terms.
      paragraph.textContent = 'valid ';
      paragraph.appendChild(document.createElement('img'));
      const after = document.createTextNode('credentials here');
      paragraph.appendChild(after);
      mockResolve.mockReturnValue(null);
      pointerDown('mouse', 2);
      const word = document.createRange();
      word.setStart(after, 0);
      word.setEnd(after, 11);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(word);
      contextMenu(paragraph);
      const restored = window.getSelection()!.getRangeAt(0);
      expect(restored.toString()).toBe('credentials');
      expect(restored.startContainer).toBe(after);
    });

    it('leaves a drag in progress alone when a second button joins it', () => {
      // Left-drag, then the right button while the left is still held.
      pointerDown('mouse', 0);
      browserSelectsWord();
      chordDown(2);
      contextMenu(paragraph);
      expect(window.getSelection()!.toString()).toBe('credentials');
      // The left button's release still settles the drag.
      mouseUp(2);
      mockResolve.mockReturnValue(INFO);
      mouseUp(0);
      expect(hook().selection).toEqual(INFO);
    });
  });

  it('does not count a button as held after a release the page never saw', () => {
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);

    // A left press whose mouseup was lost (WebKit can drop one while its own
    // menu has the mouse), then a plain right-click later on.
    pointerDown('mouse', 0);
    mockResolve.mockReturnValue(null);
    pointerDown('mouse', 2);
    contextMenu();
    expect(hook().selection).toBeNull();
  });

  it('settles a right-click whose contextmenu a handler stops', () => {
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);

    // A link in a comment stops contextmenu to keep the browser's link menu.
    const link = document.createElement('a');
    link.addEventListener('contextmenu', (e) => e.stopPropagation());
    document.body.appendChild(link);
    mockResolve.mockReturnValue(null);
    pointerDown('mouse', 2);
    contextMenu(link);
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(hook().selection).toBeNull();
    link.remove();
  });

  it('does not commit the word on Shift+right-click', () => {
    mockResolve.mockReturnValue(INFO);
    pointerDown('mouse', 2);
    contextMenu(document, { shiftKey: true });
    expect(hook().selection).toBeNull();
  });

  it('skips the repeat mouseup of a ctrl+click even after Ctrl comes up', () => {
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);

    // A macOS ctrl+click is a secondary press of the primary button. If Ctrl
    // is released first, its mouseup no longer reads as secondary.
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    mockResolve.mockReturnValue(null);
    pointerDown('mouse', 0);
    contextMenu(document, { button: 0, ctrlKey: true });
    expect(hook().selection).toBeNull();
    mockResolve.mockReturnValue(INFO);
    mouseUp(0);
    expect(hook().selection).toBeNull();
    platform.mockRestore();
  });
});

// Selecting new text while a comment is open and locked normally does nothing.
// With replaceLocked, the caller gets the new selection first and may keep the
// old one's comment as a draft, in which case the new selection takes over.
describe('useSelection replacing a locked selection', () => {
  const NEXT: SelectionInfo = { ...INFO, text: 'next text' };
  let replaceLocked: { current: ((next: SelectionInfo) => boolean) | null };

  function mountWith(callback: ((next: SelectionInfo) => boolean) | null) {
    cleanup();
    replaceLocked = { current: callback };
    const containerRef = { current: document.body };
    ({ result } = renderHook(() => useSelection(containerRef, undefined, { replaceLocked })));
  }

  function lockInfo() {
    mockResolve.mockReturnValue(INFO);
    pointerDown('mouse');
    mouseUp();
    act(() => hook().lockSelection());
    expect(hook().selection).toEqual(INFO);
  }

  it('a locked selection is replaced when replaceLocked agrees', () => {
    const cb = vi.fn(() => true);
    mountWith(cb);
    lockInfo();
    mockResolve.mockReturnValue(NEXT);
    pointerDown('mouse');
    mouseUp();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(NEXT);
    expect(hook().selection).toEqual(NEXT);

    // The lock is released: a later click that resolves to nothing clears it.
    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toBeNull();
  });

  // State writes batch inside act(), so reading `selection` from the callback
  // cannot tell the order. A commit of the callback's own can: whichever write
  // lands last wins.
  const OTHER: SelectionInfo = { ...INFO, text: 'other text' };

  it('the callback runs before the commit', () => {
    mountWith(() => {
      hook().adoptSelection(OTHER);
      return true;
    });
    lockInfo();
    mockResolve.mockReturnValue(NEXT);
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(NEXT);
  });

  it('the new range is resolved before the callback runs', () => {
    let resolvesSeen = -1;
    mountWith(() => {
      if (resolvesSeen === -1) resolvesSeen = mockResolve.mock.calls.length;
      return true;
    });
    lockInfo();
    mockResolve.mockClear();
    mockResolve.mockReturnValue(NEXT);
    pointerDown('mouse');
    mouseUp();
    expect(resolvesSeen).toBe(1);
  });

  it('the touch callback runs before the pending capture', () => {
    mountWith(() => {
      hook().adoptSelection(OTHER);
      return true;
    });
    lockInfo();
    mockResolve.mockReturnValue(NEXT);
    pointerDown('touch');
    selectionChange();
    expect(hook().pendingSelection).toEqual(NEXT);
    expect(hook().selection).toBeNull();
  });

  it('the touch range is resolved before the callback runs', () => {
    let resolvesSeen = -1;
    mountWith(() => {
      if (resolvesSeen === -1) resolvesSeen = mockResolve.mock.calls.length;
      return true;
    });
    lockInfo();
    mockResolve.mockClear();
    mockResolve.mockReturnValue(NEXT);
    pointerDown('touch');
    selectionChange();
    expect(resolvesSeen).toBe(1);
  });

  it('a locked selection stays when replaceLocked refuses', () => {
    const cb = vi.fn(() => false);
    mountWith(cb);
    lockInfo();
    mockResolve.mockReturnValue(NEXT);
    pointerDown('mouse');
    mouseUp();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(hook().selection).toEqual(INFO);

    // Still locked: a click that resolves to nothing leaves it alone.
    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);
  });

  it('does not call replaceLocked when the new press resolves to nothing', () => {
    const cb = vi.fn(() => true);
    mountWith(cb);
    lockInfo();
    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp();
    expect(cb).not.toHaveBeenCalled();
    expect(hook().selection).toEqual(INFO);
  });

  it('the multi-click continuation still widens without calling replaceLocked', () => {
    const WORD: SelectionInfo = { ...INFO, text: 'gets' };
    const LINE: SelectionInfo = { ...INFO, text: 'a whole line' };
    const cb = vi.fn(() => true);
    mountWith(cb);
    const click = (detail: number) => {
      pointerDown('mouse');
      act(() => {
        document.dispatchEvent(new MouseEvent('mouseup', { button: 0, detail, bubbles: true }));
      });
    };
    mockResolve.mockReturnValue(null);
    click(1);
    mockResolve.mockReturnValue(WORD);
    click(2);
    act(() => hook().lockSelection());
    mockResolve.mockReturnValue(LINE);
    click(3);
    expect(hook().selection).toEqual(LINE);
    expect(cb).not.toHaveBeenCalled();
  });

  it('a touch selection replaces a locked one through capturePending', () => {
    const cb = vi.fn(() => true);
    mountWith(cb);
    lockInfo();
    mockResolve.mockReturnValue(NEXT);
    pointerDown('touch');
    selectionChange();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(NEXT);
    expect(hook().pendingSelection).toEqual(NEXT);
    expect(hook().selection).toBeNull();
  });

  it('a touch selection stays out when replaceLocked refuses', () => {
    mountWith(() => false);
    lockInfo();
    mockResolve.mockReturnValue(NEXT);
    pointerDown('touch');
    selectionChange();
    expect(hook().pendingSelection).toBeNull();
    expect(hook().selection).toEqual(INFO);
  });

  it('a press inside the comment form never calls replaceLocked', () => {
    const cb = vi.fn(() => true);
    mountWith(cb);
    lockInfo();
    const form = document.createElement('div');
    form.setAttribute('data-comment-form', '');
    document.body.appendChild(form);
    mockResolve.mockReturnValue(NEXT);
    pointerDown('mouse');
    mouseUp(0, form);
    expect(cb).not.toHaveBeenCalled();
    expect(hook().selection).toEqual(INFO);
    form.remove();
  });

  it('a null callback ref keeps the locked selection', () => {
    mountWith(null);
    lockInfo();
    mockResolve.mockReturnValue(NEXT);
    pointerDown('mouse');
    mouseUp();
    expect(hook().selection).toEqual(INFO);
  });
});

// A plain click away from an open, locked composer, as opposed to a new
// selection: the caller hears about it through clickAwayLocked and decides
// what to keep. The selection itself is left for the caller to clear.
describe('useSelection clicking away from a locked selection', () => {
  let clickAway: { current: ((event: MouseEvent) => void) | null };

  function mount(callback: ((event: MouseEvent) => void) | null) {
    cleanup();
    clickAway = { current: callback };
    const replaceLocked = { current: () => true };
    const containerRef = { current: document.body };
    ({ result } = renderHook(() =>
      useSelection(containerRef, undefined, { replaceLocked, clickAwayLocked: clickAway }),
    ));
  }

  function lockInfo() {
    mockResolve.mockReturnValue(INFO);
    pointerDown('mouse');
    mouseUp();
    act(() => hook().lockSelection());
  }

  it('reports a click that selects nothing while locked', () => {
    const cb = vi.fn();
    mount(cb);
    lockInfo();
    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(hook().selection).toEqual(INFO);
  });

  it('does not report a click on the selection itself', () => {
    const cb = vi.fn();
    mount(cb);
    lockInfo();
    const mark = document.createElement('mark');
    mark.className = 'selection-highlight';
    document.body.appendChild(mark);
    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp(0, mark);
    expect(cb).not.toHaveBeenCalled();
    mark.remove();
  });

  it('does not report a click inside the comment form', () => {
    const cb = vi.fn();
    mount(cb);
    lockInfo();
    const form = document.createElement('div');
    form.setAttribute('data-comment-form', '');
    document.body.appendChild(form);
    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp(0, form);
    expect(cb).not.toHaveBeenCalled();
    form.remove();
  });

  it('does not report a right or middle click', () => {
    const cb = vi.fn();
    mount(cb);
    lockInfo();
    mockResolve.mockReturnValue(null);
    for (const button of [1, 2]) {
      pointerDown('mouse', button);
      mouseUp(button);
    }
    expect(cb).not.toHaveBeenCalled();
  });

  it('does not report a drag that began inside the comment form', () => {
    const cb = vi.fn();
    mount(cb);
    lockInfo();
    const form = document.createElement('div');
    form.setAttribute('data-comment-form', '');
    document.body.appendChild(form);
    const down = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(down, 'pointerType', { value: 'mouse' });
    Object.defineProperty(down, 'button', { value: 0 });
    act(() => {
      form.dispatchEvent(down);
      form.dispatchEvent(new MouseEvent('mousedown', { button: 0, buttons: 1, bubbles: true }));
    });
    mockResolve.mockReturnValue(null);
    mouseUp();
    expect(cb).not.toHaveBeenCalled();
    form.remove();
  });

  it('does not report a press that left text selected elsewhere', () => {
    const cb = vi.fn();
    mount(cb);
    lockInfo();
    const spy = vi
      .spyOn(window, 'getSelection')
      .mockReturnValue({ isCollapsed: false } as unknown as Selection);
    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp();
    spy.mockRestore();
    expect(cb).not.toHaveBeenCalled();
  });

  it('does not report a click while nothing is locked', () => {
    const cb = vi.fn();
    mount(cb);
    mockResolve.mockReturnValue(INFO);
    pointerDown('mouse');
    mouseUp();
    mockResolve.mockReturnValue(null);
    pointerDown('mouse');
    mouseUp();
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('useSelection with mouse selections pending (edit mode)', () => {
  const PART: SelectionInfo = { ...INFO, text: 'selected' };
  const move = (buttons: number) =>
    act(() => {
      document.dispatchEvent(new MouseEvent('mousemove', { buttons, bubbles: true }));
    });

  beforeEach(() => {
    cleanup();
    const containerRef = { current: document.body };
    ({ result } = renderHook(() => useSelection(containerRef, undefined, { mousePending: true })));
  });

  it('offers nothing until the mouse is let go, then the whole selection', () => {
    pointerDown('mouse');
    mockResolve.mockReturnValue(PART);
    selectionChange();
    expect(hook().pendingSelection).toBeNull();
    mockResolve.mockReturnValue(INFO);
    mouseUp();
    expect(hook().pendingSelection).toEqual(INFO);
    expect(hook().selection).toBeNull();
  });

  // The pill is a comment form too; "Re-anchor to selection" preserves it.
  it.each(['data-comment-form', 'data-preserve-selection', 'data-drag-handle'])(
    'takes a drag let go over %s at once, for the click that may follow',
    (attribute) => {
      const over = document.createElement('div');
      over.setAttribute(attribute, '');
      document.body.appendChild(over);
      mockResolve.mockReturnValue(PART);
      pointerDown('mouse');
      mouseUp();
      expect(hook().pendingSelection).toEqual(PART);
      mockResolve.mockReturnValue(INFO);
      pointerDown('mouse');
      mouseUp(0, over);
      expect(hook().pendingSelection).toEqual(INFO);
      over.remove();
    },
  );

  it('takes a drag let go over an open form only once it has settled', () => {
    const containerRef = { current: document.body };
    const replaceLocked = { current: vi.fn(() => true) };
    cleanup();
    ({ result } = renderHook(() =>
      useSelection(containerRef, undefined, { mousePending: true, replaceLocked }),
    ));
    const form = document.createElement('div');
    form.setAttribute('data-comment-form', '');
    document.body.appendChild(form);
    act(() => {
      hook().adoptSelection(PART);
      hook().lockSelection();
    });
    pointerDown('mouse');
    mouseUp(0, form);
    expect(replaceLocked.current).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(replaceLocked.current).toHaveBeenCalledWith(INFO);
    form.remove();
  });

  it('keeps following a selection extended from the keyboard', () => {
    selectionChange();
    expect(hook().pendingSelection).toEqual(INFO);
    mockResolve.mockReturnValue(null);
    selectionChange();
    expect(hook().pendingSelection).toBeNull();
  });

  it('is not left waiting by a press whose release never came', () => {
    // Dropping dragged text ends the press with no mouseup.
    pointerDown('mouse');
    selectionChange();
    move(1);
    selectionChange();
    expect(hook().pendingSelection).toBeNull();
    move(0);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(hook().pendingSelection).toEqual(INFO);
  });
});
