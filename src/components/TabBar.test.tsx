// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act, fireEvent, within } from '@testing-library/react';
import { TabBar, tabDropIndex } from './TabBar';

// jsdom has no ResizeObserver. TabBar watches the tab strip's scrollport and
// its content row, so every test here needs a stub. The stub models the two
// behaviours the component depends on: observe() delivers an initial
// observation, and disconnect() stops delivery. Without the initial delivery a
// test cannot tell "the observer was rebuilt" from "someone fired it by hand",
// which is exactly the distinction the cold-boot retry rests on.
let observers: ResizeObserverStub[] = [];
class ResizeObserverStub {
  callback: () => void;
  connected = true;
  constructor(callback: () => void) {
    this.callback = callback;
    observers.push(this);
  }
  observe() {
    if (this.connected) this.callback();
  }
  unobserve() {}
  disconnect() {
    this.connected = false;
  }
}

/** Let the alignment effect's requestAnimationFrame run. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

/** A resize of an already-observed element, as opposed to a fresh observe(). */
function fireResize() {
  act(() => {
    for (const observer of observers) {
      if (observer.connected) observer.callback();
    }
  });
}

// jsdom reports every rect as zero, so the width the component reads has to be
// driven directly. It is set before the first render so a test can hold the
// width CONSTANT across an observer rebuild.
let viewportWidth = 600;

const TABS = ['/docs/one.md', '/docs/two.md', '/docs/three.md'].map((filePath) => ({
  filePath,
  error: null,
}));

function renderTabBar(activeFilePath: string, tabs = TABS) {
  const props = {
    tabs,
    activeFilePath,
    commentCounts: new Map<string, number>(),
    onSwitchTab: () => {},
    onCloseTab: () => {},
    onOpenFile: () => {},
  };
  const { rerender } = render(<TabBar {...props} />);
  return {
    setTabs: (next: typeof TABS) => act(() => rerender(<TabBar {...props} tabs={next} />)),
  };
}

beforeEach(() => {
  observers = [];
  viewportWidth = 600;
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        width: viewportWidth,
        height: 0,
        top: 0,
        left: 0,
        right: viewportWidth,
        bottom: 0,
        x: 0,
        y: 0,
      }) as DOMRect,
  );
  // jsdom does not implement scrollIntoView; the component calls it to bring
  // the active tab into view.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // @ts-expect-error - test-only cleanup of the jsdom stub
  delete Element.prototype.scrollIntoView;
});

describe('TabBar: keeping the active tab in view', () => {
  it('re-aligns the active tab when the scrollport narrows', () => {
    renderTabBar('/docs/two.md');
    vi.mocked(Element.prototype.scrollIntoView).mockClear();

    // The overflow arrows mount, or the explorer opens, and the strip loses
    // width after the tab was already scrolled into place.
    viewportWidth = 400;
    fireResize();

    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('leaves the scroll position alone when only the content grows', () => {
    renderTabBar('/docs/two.md');
    vi.mocked(Element.prototype.scrollIntoView).mockClear();

    // The observer also watches the content row, so it fires when a comment
    // badge appears on a tab. Re-aligning here would yank the strip back to
    // the active tab while the user is reading another one.
    fireResize();

    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it('re-aligns once the active tab mounts, at an unchanged width', () => {
    // Cold boot: the strip renders before the restored tabs arrive, so the
    // first observation finds nothing to align. Two things have to hold for
    // the tab to end up aligned anyway, and the width never changes across
    // them, so nothing else can account for the alignment: the width must not
    // be recorded when no alignment ran, and the observer must be rebuilt when
    // the tabs arrive so it delivers a fresh observation.
    const { setTabs } = renderTabBar('/docs/two.md', []);
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();

    setTabs(TABS);

    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('leaves the strip alone when a tab opens in the background', async () => {
    // The retry above deliberately lives in the resize effect rather than the
    // alignment effect. Moving it to the alignment effect reads as simpler and
    // states its trigger more directly, but that effect re-aligns
    // unconditionally, so every background open (an agent opening a file, a
    // review session restoring tabs) would pull the strip off whatever the
    // user is reading.
    const { setTabs } = renderTabBar('/docs/two.md');
    await settle();
    vi.mocked(Element.prototype.scrollIntoView).mockClear();

    setTabs([...TABS, { filePath: '/docs/four.md', error: null }]);
    await settle();

    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });
});

describe('TabBar: an active tab that grows', () => {
  it('is brought back whole though a tab opens in the background with it', async () => {
    // The open rebuilds both observers, and the strip's hears first.
    let right = 600;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      const isTab = this.getAttribute('title') === '/docs/two.md';
      return new DOMRect(0, 0, isTab ? right : 600, 30);
    });
    const { setTabs } = renderTabBar('/docs/two.md');
    await settle();
    vi.mocked(Element.prototype.scrollIntoView).mockClear();

    right = 630;
    setTabs([...TABS, { filePath: '/docs/four.md', error: null }]);

    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });
});

describe('TabBar: the tab list from the keyboard', () => {
  it('takes the focus to the active tab, moves with the arrows, and gives it back', () => {
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(900);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(200);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 44, 30));
    const onSwitchTab = vi.fn();
    const { getByTestId, getAllByRole, queryByRole } = render(
      <TabBar
        tabs={TABS}
        activeFilePath="/docs/two.md"
        commentCounts={new Map()}
        onSwitchTab={onSwitchTab}
        onCloseTab={() => {}}
        onOpenFile={() => {}}
      />,
    );
    const button = getByTestId('tab-list-button');
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });

    fireEvent.click(button, { detail: 0 });
    const items = getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[1]);
    expect(items[1].getAttribute('aria-current')).toBe('true');
    press('ArrowDown');
    expect(document.activeElement).toBe(items[2]);
    press('Escape');
    expect(queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button, { detail: 0 });
    press('Home');
    fireEvent.click(document.activeElement!, { detail: 0 });
    expect(onSwitchTab).toHaveBeenCalledWith('/docs/one.md');
    expect(queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});

describe('TabBar: comment count badges', () => {
  // one.md has open comments, two.md has only resolved ones, three.md has both,
  // and four.md has neither.
  const BADGE_TABS = ['one', 'two', 'three', 'four'].map((name) => ({
    filePath: `/docs/${name}.md`,
    error: null,
  }));
  const counts = new Map([
    ['/docs/one.md', 3],
    ['/docs/three.md', 1],
  ]);
  const resolvedCounts = new Map([
    ['/docs/two.md', 2],
    ['/docs/three.md', 4],
  ]);

  function renderBadges(resolved?: Map<string, number>) {
    return render(
      <TabBar
        tabs={BADGE_TABS}
        activeFilePath="/docs/one.md"
        commentCounts={counts}
        resolvedCommentCounts={resolved}
        onSwitchTab={() => {}}
        onCloseTab={() => {}}
        onOpenFile={() => {}}
      />,
    );
  }

  /** The count badges inside one tab's button, found by the file name it shows. */
  function badgesIn(scope: HTMLElement, fileName: string) {
    const button = within(scope).getByText(fileName).closest('button') as HTMLElement;
    return {
      open: Array.from(button.querySelectorAll('span.rounded-full')).filter(
        (el) => !el.hasAttribute('title') && /^\d+$/.test(el.textContent ?? ''),
      ),
      resolved: Array.from(button.querySelectorAll('[data-resolved-mark]')),
    };
  }

  function expectBadges(scope: HTMLElement) {
    // Open comments draw the plain count badge.
    const one = badgesIn(scope, 'one.md');
    expect(one.open.map((el) => el.textContent)).toEqual(['3']);
    expect(one.resolved).toHaveLength(0);

    // Resolved comments draw the check, never a number (#160): the count is in
    // the tooltip and in hidden text for the tab's accessible name.
    const two = badgesIn(scope, 'two.md');
    expect(two.open).toHaveLength(0);
    expect(two.resolved.map((el) => [el.textContent, el.getAttribute('title')])).toEqual([
      ['2 resolved', '2 resolved'],
    ]);
    expect(two.resolved[0].querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(two.resolved[0].querySelector('.sr-only')?.textContent).toBe('2 resolved');

    // Both: the open count, and the check beside it, so a file with open
    // comments still turns up when scanning for resolved ones.
    const three = badgesIn(scope, 'three.md');
    expect(three.open.map((el) => el.textContent)).toEqual(['1']);
    expect(three.resolved.map((el) => el.getAttribute('title'))).toEqual(['4 resolved']);

    // Neither: no badge at all.
    const four = badgesIn(scope, 'four.md');
    expect(four.open).toHaveLength(0);
    expect(four.resolved).toHaveLength(0);
  }

  it('draws the open count and the resolved check in the tab strip', () => {
    const { container } = renderBadges(resolvedCounts);

    expectBadges(container);
  });

  it('draws the same badges in the overflow tab list', () => {
    // The tab list button only mounts once the strip overflows, and jsdom
    // reports zero scroll and client widths.
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(1000);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(200);
    const { getByTestId } = renderBadges(resolvedCounts);

    fireEvent.click(getByTestId('tab-list-button'));

    expectBadges(getByTestId('tab-list-menu'));
  });

  it('says how many tabs are open on the button that lists them, and only past the strip', () => {
    const fits = renderBadges(resolvedCounts);
    expect(fits.queryByTestId('tab-list-button')).toBeNull();
    fits.unmount();

    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(1000);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(200);
    const { container, getByTestId } = renderBadges(resolvedCounts);
    const count = container.querySelectorAll('[title$=".md"]').length;
    expect(count).toBeGreaterThan(1);
    const button = getByTestId('tab-list-button');
    expect(button.textContent).toBe(String(count));
    expect(button.getAttribute('aria-label')).toBe(`Show all ${count} open tabs`);
  });

  it('draws no resolved check when the resolved counts are empty or omitted', () => {
    // The prop is optional, so a missing map has to read the same as one with
    // no resolved comments in it.
    for (const resolved of [new Map<string, number>(), undefined]) {
      const { container, unmount } = renderBadges(resolved);

      expect(container.querySelectorAll('[data-resolved-mark]')).toHaveLength(0);
      expect(badgesIn(container, 'two.md').open).toHaveLength(0);
      unmount();
    }
  });
});

describe('TabBar: the strip look', () => {
  function renderStrip() {
    const onSwitchTab = vi.fn();
    const onCloseTab = vi.fn();
    const onOpenFile = vi.fn();
    const result = render(
      <TabBar
        tabs={TABS}
        activeFilePath="/docs/two.md"
        commentCounts={new Map([['/docs/two.md', 2]])}
        onSwitchTab={onSwitchTab}
        onCloseTab={onCloseTab}
        onOpenFile={onOpenFile}
      />,
    );
    const tab = (name: string) => result.getByTitle(`/docs/${name}`);
    return { ...result, tab, onSwitchTab, onCloseTab, onOpenFile };
  }

  it('draws the active tab as a folder tab joined to the page, with no underline', () => {
    const { container, tab } = renderStrip();
    // The row overlaps the strip's bottom rule so the active tab can cover it.
    expect((container.firstElementChild as HTMLElement).className).toContain('-mb-px');

    const active = tab('two.md');
    for (const cls of ['bg-surface', 'border-b-0', 'rounded-t-lg', 'h-[35px]']) {
      expect(active.className).toContain(cls);
    }
    expect(active.className).not.toContain('border-b-primary');

    const inactive = tab('one.md');
    expect(inactive.className).toContain('h-[34px]');
    expect(inactive.className).not.toContain('bg-surface');
    expect(inactive.className).not.toContain('border-b-primary');
  });

  it('keeps the tab controls: switching, closing, opening a file and the count badge', () => {
    const { getByLabelText, getByTitle, tab, onSwitchTab, onCloseTab, onOpenFile } = renderStrip();

    fireEvent.click(tab('three.md'));
    expect(onSwitchTab).toHaveBeenCalledWith('/docs/three.md');

    fireEvent.click(getByLabelText('Close one.md'));
    expect(onCloseTab).toHaveBeenCalledWith('/docs/one.md');
    expect(onSwitchTab).toHaveBeenCalledTimes(1);

    fireEvent.click(getByTitle('Open file'));
    expect(onOpenFile).toHaveBeenCalledTimes(1);

    expect(within(tab('two.md')).getByText('2')).toBeTruthy();
  });
});

describe('TabBar: the tab on the page corner', () => {
  // Tabs 100px wide, 2px apart, which jsdom does not lay out itself.
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return [...(this.parentElement?.children ?? [])].indexOf(this) * 102;
    });
  });
  afterEach(() => vi.restoreAllMocks());

  function renderInStrip(paddingLeft: string, wrapped = false, active = '/docs/one.md') {
    return render(
      <div data-doc-strip data-wrapped={wrapped || undefined} style={{ paddingLeft }}>
        <TabBar
          tabs={TABS}
          activeFilePath={active}
          commentCounts={new Map()}
          onSwitchTab={() => {}}
          onCloseTab={() => {}}
          onOpenFile={() => {}}
        />
      </div>,
    );
  }

  it('marks the active first tab flush when it sits on the page edge', () => {
    const { getByTitle } = renderInStrip('0px');
    expect(getByTitle('/docs/one.md').hasAttribute('data-tab-flush')).toBe(true);
  });

  it('marks whichever active tab is scrolled over the corner, and only then', () => {
    const { container, getByTitle } = renderInStrip('0px', false, '/docs/two.md');
    const flush = () => getByTitle('/docs/two.md').hasAttribute('data-tab-flush');
    const port = container.querySelector('.overflow-x-auto')!;
    const scrollTo = (left: number) => {
      port.scrollLeft = left;
      fireEvent.scroll(port);
      return flush();
    };
    expect(flush()).toBe(false);
    expect(scrollTo(90)).toBe(false); // starts 12px in, clear of the corner
    expect(scrollTo(98)).toBe(true); // starts on the curve
    expect(scrollTo(150)).toBe(true); // cut by the edge
    expect(scrollTo(202)).toBe(false); // scrolled out
  });

  it('does not mark it flush when a window inset pushes the strip off the page edge', () => {
    // A desktop shell pads the strip to clear its window controls (focus
    // mode, or the collapsed rail at most zooms), so the first tab no longer
    // stands on the page's corner.
    const { getByTitle } = renderInStrip('22px');
    expect(getByTitle('/docs/one.md').hasAttribute('data-tab-flush')).toBe(false);
  });

  it('marks it flush again when a wrapped strip puts its controls above the tabs', () => {
    // The inset clears the window controls on the top row. Wrapped, that row
    // is the strip's controls, and the tab bar below reaches back to the edge.
    const { getByTitle } = renderInStrip('22px', true);
    expect(getByTitle('/docs/one.md').hasAttribute('data-tab-flush')).toBe(true);
  });
});

describe('TabBar folder labels', () => {
  it('labels same-named tabs with the folder that tells them apart', () => {
    const tabs = [
      { filePath: '/p/docs/README.md', error: null },
      { filePath: '/p/README.md', error: null },
      { filePath: '/p/plan.md', error: null },
    ];
    const { container } = render(
      <TabBar
        tabs={tabs}
        activeFilePath="/p/plan.md"
        commentCounts={new Map()}
        onSwitchTab={() => {}}
        onCloseTab={() => {}}
        onOpenFile={() => {}}
      />,
    );
    const labels = [...container.querySelectorAll('[data-tab-folder]')].map((el) => el.textContent);
    expect(labels).toEqual(['docs', 'p']);
  });
});

describe('TabBar: tabs left in edit mode', () => {
  const tabs = [
    { filePath: '/p/spec.md', error: null, editMode: true },
    { filePath: '/p/notes.md', error: null },
  ];
  const renderWith = () =>
    render(
      <TabBar
        tabs={tabs}
        activeFilePath="/p/notes.md"
        commentCounts={new Map()}
        onSwitchTab={() => {}}
        onCloseTab={() => {}}
        onOpenFile={() => {}}
      />,
    );
  // The overflow list is closed, so the only element titled with the path is
  // the tab in the strip.
  const stripTab = (container: HTMLElement, name: string) =>
    container.querySelector<HTMLElement>(`[title^="/p/${name}"]`)!;

  it('marks only the edit tab, and says so in its tooltip and after its name', () => {
    const { container } = renderWith();
    const spec = stripTab(container, 'spec.md');
    expect(spec.title).toBe('/p/spec.md\nEdit mode');
    expect(spec.querySelector('[data-tab-editing]')?.getAttribute('data-tab-editing')).toBe('');
    expect(spec.textContent).toContain('spec.md, Edit mode');
    const notes = stripTab(container, 'notes.md');
    expect(notes.title).toBe('/p/notes.md');
    expect(notes.querySelector('[data-tab-editing]')).toBeNull();
  });

  it('has no paused state: the mark and its words are the same in every view', () => {
    const { container } = renderWith();
    const spec = stripTab(container, 'spec.md');
    expect(spec.title).not.toContain('paused');
    expect(spec.textContent).not.toContain('paused');
  });
});

describe('TabBar: a tab whose folder is refused', () => {
  it('says whether the folder was never allowed or no longer is', () => {
    const denied = { error: 'Access denied', errorKind: 'access-denied' as const };
    const { container } = render(
      <TabBar
        tabs={[
          { filePath: '/p/new.md', ...denied },
          { filePath: '/p/open.md', ...denied, lastSaved: new Date() },
        ]}
        activeFilePath="/p/open.md"
        commentCounts={new Map()}
        onSwitchTab={() => {}}
        onCloseTab={() => {}}
        onOpenFile={() => {}}
      />,
    );
    const title = (name: string) =>
      container.querySelector<HTMLElement>(`[title^="/p/${name}"]`)!.title;
    expect(title('new.md')).toBe('/p/new.md\nFolder not allowed yet');
    expect(title('open.md')).toBe('/p/open.md\nFolder no longer allowed');
  });
});

describe('tabDropIndex', () => {
  const others = [
    { left: 0, width: 100 },
    { left: 100, width: 100 },
    { left: 200, width: 100 },
  ];

  it("counts the tabs whose middle is left of the dragged tab's middle", () => {
    expect(tabDropIndex(others, 10)).toBe(0);
    expect(tabDropIndex(others, 60)).toBe(1);
    expect(tabDropIndex(others, 160)).toBe(2);
    expect(tabDropIndex(others, 400)).toBe(3);
  });

  it('lands first with nothing else in the strip', () => {
    expect(tabDropIndex([], 500)).toBe(0);
  });
});

describe('TabBar: dragging a tab', () => {
  const TAB_WIDTH = 100;
  // jsdom lays nothing out, so each tab is TAB_WIDTH wide and sits at its
  // place in the row, read from the DOM order a drag re-renders.
  beforeEach(() => {
    const isTab = (el: HTMLElement) =>
      el.tagName === 'BUTTON' && el.parentElement?.classList.contains('items-end');
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (!isTab(this)) return 0;
      return Array.from(this.parentElement!.children).indexOf(this) * TAB_WIDTH;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return isTab(this) ? TAB_WIDTH : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('items-end') ? this.children.length * TAB_WIDTH : 0;
    });
  });

  function renderDraggable() {
    const onSwitchTab = vi.fn();
    const onMoveTab = vi.fn();
    const utils = render(
      <TabBar
        tabs={TABS}
        activeFilePath="/docs/two.md"
        commentCounts={new Map()}
        onSwitchTab={onSwitchTab}
        onCloseTab={() => {}}
        onMoveTab={onMoveTab}
        onOpenFile={() => {}}
      />,
    );
    const tab = (name: string) => utils.getByTitle(`/docs/${name}`);
    const names = () =>
      Array.from(utils.container.querySelectorAll('button[title^="/docs/"]')).map((b) =>
        b.getAttribute('title'),
      );
    return { ...utils, tab, names, onSwitchTab, onMoveTab };
  }

  function press(el: HTMLElement, clientX: number) {
    fireEvent.pointerDown(el, { button: 0, buttons: 1, pointerType: 'mouse', clientX });
  }
  function move(clientX: number) {
    fireEvent.pointerMove(window, { buttons: 1, pointerType: 'mouse', clientX });
  }

  it('moves a tab to where it is dropped, without switching to it', () => {
    const { tab, names, onMoveTab, onSwitchTab } = renderDraggable();
    press(tab('one.md'), 50);
    move(60);
    move(260);
    expect(names()).toEqual(['/docs/two.md', '/docs/three.md', '/docs/one.md']);
    expect(tab('one.md').hasAttribute('data-tab-dragging')).toBe(true);

    fireEvent.pointerUp(window, { button: 0, clientX: 260 });
    fireEvent.click(tab('one.md'));
    expect(onMoveTab).toHaveBeenCalledWith('/docs/one.md', 2);
    expect(onSwitchTab).not.toHaveBeenCalled();
    // The parent owns the order: until it answers, the strip shows its own.
    expect(names()).toEqual(['/docs/one.md', '/docs/two.md', '/docs/three.md']);
    expect(tab('one.md').style.transform).toBe('');
  });

  it('puts the tab back on Escape', () => {
    const { tab, names, onMoveTab } = renderDraggable();
    press(tab('three.md'), 250);
    move(240);
    move(30);
    expect(names()).toEqual(['/docs/three.md', '/docs/one.md', '/docs/two.md']);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(names()).toEqual(['/docs/one.md', '/docs/two.md', '/docs/three.md']);
    fireEvent.pointerUp(window, { button: 0, clientX: 30 });
    expect(onMoveTab).not.toHaveBeenCalled();
  });

  it('treats a press that barely moves as a click', () => {
    const { tab, onMoveTab, onSwitchTab } = renderDraggable();
    press(tab('three.md'), 250);
    move(252);
    fireEvent.pointerUp(window, { button: 0, clientX: 252 });
    fireEvent.click(tab('three.md'));
    expect(onSwitchTab).toHaveBeenCalledWith('/docs/three.md');
    expect(onMoveTab).not.toHaveBeenCalled();
  });

  it('reports nothing when a tab is dropped back in its own place', () => {
    const { tab, onMoveTab } = renderDraggable();
    press(tab('two.md'), 150);
    move(170);
    move(140);
    fireEvent.pointerUp(window, { button: 0, clientX: 140 });
    expect(onMoveTab).not.toHaveBeenCalled();
  });

  it('starts no drag from a touch, which scrolls the strip instead', () => {
    const { tab, names } = renderDraggable();
    fireEvent.pointerDown(tab('one.md'), {
      button: 0,
      buttons: 1,
      pointerType: 'touch',
      clientX: 50,
    });
    move(260);
    expect(names()).toEqual(['/docs/one.md', '/docs/two.md', '/docs/three.md']);
  });

  it('starts no drag from the close button, so a release there cannot close a moved tab', () => {
    const { tab, names, getByLabelText } = renderDraggable();
    press(getByLabelText('Close one.md'), 50);
    move(260);
    expect(names()).toEqual(['/docs/one.md', '/docs/two.md', '/docs/three.md']);
    expect(tab('one.md').hasAttribute('data-tab-dragging')).toBe(false);
  });

  it('ignores another pointer letting go mid-drag', () => {
    const { tab, names, onMoveTab } = renderDraggable();
    fireEvent.pointerDown(tab('one.md'), {
      button: 0,
      buttons: 1,
      pointerType: 'mouse',
      pointerId: 1,
      clientX: 50,
    });
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 60 });
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 160 });
    expect(names()).toEqual(['/docs/two.md', '/docs/one.md', '/docs/three.md']);

    fireEvent.pointerUp(window, { button: 0, pointerId: 2, clientX: 400 });
    expect(onMoveTab).not.toHaveBeenCalled();
    expect(tab('one.md').hasAttribute('data-tab-dragging')).toBe(true);

    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 260 });
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 260 });
    expect(onMoveTab).toHaveBeenCalledWith('/docs/one.md', 2);
  });

  it('starts nothing on a later move once a quick click has let go', () => {
    const { tab, names } = renderDraggable();
    press(tab('one.md'), 50);
    // Released before the drag's listeners heard it: the next move has no
    // button held.
    fireEvent.pointerMove(window, { buttons: 0, pointerType: 'mouse', clientX: 260 });
    expect(names()).toEqual(['/docs/one.md', '/docs/two.md', '/docs/three.md']);
  });
});

describe('TabBar: a reordered active tab stays in view', () => {
  function renderOrdered(order: string[], activeFilePath = '/docs/two.md') {
    const tabsFor = (paths: string[]) => paths.map((filePath) => ({ filePath, error: null }));
    const props = {
      activeFilePath,
      commentCounts: new Map<string, number>(),
      onSwitchTab: () => {},
      onCloseTab: () => {},
      onMoveTab: () => {},
      onOpenFile: () => {},
    };
    const { rerender } = render(<TabBar {...props} tabs={tabsFor(order)} />);
    return (next: string[]) => act(() => rerender(<TabBar {...props} tabs={tabsFor(next)} />));
  }

  it('scrolls to the active tab when the keyboard moves it', async () => {
    const reorder = renderOrdered(['/docs/one.md', '/docs/two.md', '/docs/three.md']);
    await settle();
    const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView);
    scrollIntoView.mockClear();

    reorder(['/docs/two.md', '/docs/one.md', '/docs/three.md']);
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('leaves the strip alone when another tab moves around the active one in place', async () => {
    const reorder = renderOrdered(['/docs/one.md', '/docs/two.md', '/docs/three.md']);
    await settle();
    const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView);
    scrollIntoView.mockClear();

    // one and three swap; two keeps its place.
    reorder(['/docs/three.md', '/docs/two.md', '/docs/one.md']);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
