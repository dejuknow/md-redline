// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findBlockAtOffset,
  findLinkJumpBlock,
  handleLocalLinkClick,
  lineStartOffset,
} from './source-jump';
import { rawToCleanOffset } from './comment-parser';

describe('lineStartOffset', () => {
  const text = 'one\ntwo\nthree';

  it('finds the start of each line', () => {
    expect(lineStartOffset(text, 1)).toBe(0);
    expect(lineStartOffset(text, 2)).toBe(4);
    expect(lineStartOffset(text, 3)).toBe(8);
  });

  it('lands a line past the end on the last line', () => {
    expect(lineStartOffset(text, 99)).toBe(8);
  });
});

describe('rawToCleanOffset', () => {
  const marker =
    '<!-- @comment{"id":"c1","anchor":"two","text":"x","author":"a","timestamp":"2026-01-01T00:00:00.000Z"} -->';

  it('subtracts the markers before the position', () => {
    const raw = `one\n${marker}two\nthree`;
    const clean = 'one\ntwo\nthree';
    const rawThree = raw.indexOf('three');
    expect(rawToCleanOffset(raw, rawThree)).toBe(clean.indexOf('three'));
  });

  it('subtracts a standalone marker together with its own line break', () => {
    const raw = `one\n${marker}\ntwo`;
    expect(rawToCleanOffset(raw, raw.indexOf('two'))).toBe('one\n'.length);
  });

  it('puts a position inside a marker where the marker was', () => {
    const raw = `one\n${marker}two`;
    expect(rawToCleanOffset(raw, raw.indexOf('@comment'))).toBe(4);
  });

  it('leaves a document without markers as is', () => {
    expect(rawToCleanOffset('plain text', 6)).toBe(6);
  });
});

describe('findBlockAtOffset', () => {
  function container(html: string): HTMLElement {
    const div = document.createElement('div');
    div.innerHTML = html;
    return div;
  }

  const doc = container(
    '<h1 id="a" data-src-start="0" data-src-end="7">Title</h1>' +
      '<p id="b" data-src-start="9" data-src-end="20">Para</p>' +
      '<ul id="c" data-src-start="22" data-src-end="40">' +
      '<li id="d" data-src-start="22" data-src-end="30">one</li>' +
      '<li id="e" data-src-start="31" data-src-end="40">two</li>' +
      '</ul>',
  );

  it('finds the block that contains the offset', () => {
    expect(findBlockAtOffset(doc, 12)?.id).toBe('b');
  });

  it('prefers the innermost block', () => {
    expect(findBlockAtOffset(doc, 22)?.id).toBe('d');
    expect(findBlockAtOffset(doc, 35)?.id).toBe('e');
  });

  it('takes the next item for a gap between two items of one list', () => {
    expect(findBlockAtOffset(doc, 30)?.id).toBe('e');
  });

  it('takes the next block for a blank line between blocks', () => {
    expect(findBlockAtOffset(doc, 8)?.id).toBe('b');
  });

  it('takes the last block for an offset past the end', () => {
    expect(findBlockAtOffset(doc, 500)?.id).toBe('e');
  });

  it('lands on a rendered diagram through its jump-only range', () => {
    const withDiagram = container(
      '<p id="p" data-src-start="0" data-src-end="5">x</p>' +
        '<div id="m" class="mermaid-block" data-jump-start="7" data-jump-end="60"></div>' +
        '<p id="q" data-src-start="62" data-src-end="70">y</p>',
    );
    expect(findBlockAtOffset(withDiagram, 30)?.id).toBe('m');
  });

  it('returns null with no annotated blocks', () => {
    expect(findBlockAtOffset(container('<p>x</p>'), 0)).toBeNull();
  });
});

describe('handleLocalLinkClick', () => {
  function clickOn(
    html: string,
    mods: { clientX?: number; clientY?: number; detail?: number } = {},
  ) {
    const div = document.createElement('div');
    div.innerHTML = html;
    const target = div.querySelector('span') ?? div.firstElementChild!;
    let prevented = false;
    const onLocalLinkClick = vi.fn();
    const onLocalOtherLink = vi.fn();
    const handled = handleLocalLinkClick(
      { target, preventDefault: () => (prevented = true), ...mods },
      { onLocalLinkClick, onLocalOtherLink },
    );
    return { handled, prevented, onLocalLinkClick, onLocalOtherLink };
  }

  it('opens a .md link with its line and fragment', () => {
    const r = clickOn(
      '<a href="#" data-mdr-local-md="/a/b.md" data-mdr-line="12" data-mdr-fragment="x"><span>t</span></a>',
    );
    expect(r.handled).toBe(true);
    expect(r.prevented).toBe(true);
    expect(r.onLocalLinkClick).toHaveBeenCalledWith('/a/b.md', { line: 12, fragment: 'x' });
  });

  it('reports a local path no tab can open', () => {
    const r = clickOn('<a href="#" data-mdr-local-other="/a/run.sh">t</a>', {
      clientX: 30,
      clientY: 40,
      detail: 1,
    });
    expect(r.prevented).toBe(true);
    expect(r.onLocalOtherLink).toHaveBeenCalledWith('/a/run.sh', { x: 30, y: 40 }, false);
  });

  it('passes the link position and viaKeyboard for a keyboard activation', () => {
    const div = document.createElement('div');
    div.innerHTML = '<a href="#" data-mdr-local-other="/a/run.sh">t</a>';
    const link = div.firstElementChild!;
    link.getBoundingClientRect = () => ({ left: 12, bottom: 56 }) as DOMRect;
    const onLocalOtherLink = vi.fn();
    handleLocalLinkClick(
      { target: link, preventDefault: () => {}, detail: 0, clientX: 0, clientY: 0 },
      { onLocalOtherLink },
    );
    expect(onLocalOtherLink).toHaveBeenCalledWith('/a/run.sh', { x: 12, y: 56 }, true);
  });

  describe('opening in the background', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    afterEach(() => {
      if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
      else delete (navigator as unknown as Record<string, unknown>).platform;
    });
    function backgroundClick(html: string, mods: { button?: number; metaKey?: boolean }) {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
      const div = document.createElement('div');
      div.innerHTML = html;
      let prevented = false;
      const onLocalLinkClick = vi.fn();
      const onLocalLinkOpenInBackground = vi.fn();
      const onLocalOtherLink = vi.fn();
      const handled = handleLocalLinkClick(
        { target: div.firstElementChild!, preventDefault: () => (prevented = true), ...mods },
        { onLocalLinkClick, onLocalLinkOpenInBackground, onLocalOtherLink },
      );
      return {
        handled,
        prevented,
        onLocalLinkClick,
        onLocalLinkOpenInBackground,
        onLocalOtherLink,
      };
    }
    const md = '<a href="#" data-mdr-local-md="/a/b.md" data-mdr-line="12">t</a>';

    it('opens a .md link in the background on a middle click or Cmd-click', () => {
      for (const mods of [{ button: 1 }, { metaKey: true }]) {
        const r = backgroundClick(md, mods);
        expect(r.handled).toBe(true);
        expect(r.prevented).toBe(true);
        expect(r.onLocalLinkClick).not.toHaveBeenCalled();
        expect(r.onLocalLinkOpenInBackground).toHaveBeenCalledWith('/a/b.md', {
          line: 12,
          fragment: undefined,
        });
      }
    });

    it('still opens a .md link on a plain click', () => {
      const r = backgroundClick(md, {});
      expect(r.onLocalLinkClick).toHaveBeenCalledOnce();
      expect(r.onLocalLinkOpenInBackground).not.toHaveBeenCalled();
    });

    it('does nothing but block navigation for a middle click or Cmd-click on a non-markdown link', () => {
      for (const mods of [{ button: 1 }, { metaKey: true }]) {
        const r = backgroundClick('<a href="#" data-mdr-local-other="/a/run.sh">t</a>', mods);
        expect(r.handled).toBe(true);
        expect(r.prevented).toBe(true);
        expect(r.onLocalOtherLink).not.toHaveBeenCalled();
      }
    });
  });

  it('leaves every other click to the caller', () => {
    const r = clickOn('<a href="https://example.com">t</a>');
    expect(r.handled).toBe(false);
    expect(r.prevented).toBe(false);
  });

  describe('a link to a place in the document itself', () => {
    function clickFragment(
      html: string,
      mods: {
        button?: number;
        metaKey?: boolean;
        ctrlKey?: boolean;
        shiftKey?: boolean;
        altKey?: boolean;
      } = {},
      takes = true,
    ) {
      const div = document.createElement('div');
      div.innerHTML = html;
      document.body.appendChild(div);
      let prevented = false;
      const onFragmentLinkClick = vi.fn(() => takes);
      const handled = handleLocalLinkClick(
        { target: div.firstElementChild, preventDefault: () => (prevented = true), ...mods },
        { onFragmentLinkClick },
      );
      return { handled, prevented, onFragmentLinkClick };
    }

    it('goes to the handler on a plain click', () => {
      const r = clickFragment('<a href="#setup">t</a>');
      expect(r.handled).toBe(true);
      expect(r.prevented).toBe(true);
      expect(r.onFragmentLinkClick).toHaveBeenCalledWith('setup');
    });

    it('scrolls to an id or a name itself when the handler does not take it', () => {
      document.body.innerHTML = '<a name="named"></a><h2 id="by-id"></h2>';
      const scrolled: string[] = [];
      Element.prototype.scrollIntoView = function (this: Element) {
        scrolled.push(this.getAttribute('name') ?? this.id);
      };
      const r = clickFragment('<a href="#named">t</a>', {}, false);
      expect(r.handled).toBe(true);
      expect(r.prevented).toBe(true);
      const div = document.createElement('div');
      div.innerHTML = '<a href="#by-id">t</a>';
      document.body.appendChild(div);
      let prevented = false;
      // No handler at all (the rendered diff): never the browser's either.
      handleLocalLinkClick(
        { target: div.firstElementChild, preventDefault: () => (prevented = true) },
        {},
      );
      expect(prevented).toBe(true);
      expect(scrolled).toEqual(['named', 'by-id']);
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      document.body.innerHTML = '';
    });

    it('keeps the reader in place on a middle click or Cmd-click, and says so', () => {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
      try {
        for (const mods of [{ metaKey: true }, { button: 1 }]) {
          const div = document.createElement('div');
          div.innerHTML = '<a href="#setup">t</a>';
          let prevented = false;
          const onFragmentLinkClick = vi.fn(() => true);
          const onSameDocumentLinkInBackground = vi.fn();
          const handled = handleLocalLinkClick(
            {
              target: div.firstElementChild,
              preventDefault: () => (prevented = true),
              ...mods,
            },
            { onFragmentLinkClick, onSameDocumentLinkInBackground },
          );
          expect(handled).toBe(true);
          expect(prevented).toBe(true);
          expect(onFragmentLinkClick).not.toHaveBeenCalled();
          expect(onSameDocumentLinkInBackground).toHaveBeenCalledExactlyOnceWith('setup');
        }
      } finally {
        delete (navigator as unknown as Record<string, unknown>).platform;
      }
    });

    it('takes Ctrl-click off the Mac too', () => {
      Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
      try {
        const div = document.createElement('div');
        div.innerHTML = '<a href="#setup">t</a>';
        const onSameDocumentLinkInBackground = vi.fn();
        const handled = handleLocalLinkClick(
          { target: div.firstElementChild, preventDefault: () => {}, ctrlKey: true },
          { onSameDocumentLinkInBackground },
        );
        expect(handled).toBe(true);
        expect(onSameDocumentLinkInBackground).toHaveBeenCalledOnce();
      } finally {
        delete (navigator as unknown as Record<string, unknown>).platform;
      }
    });

    it('is left to the browser on a background click when the view takes none', () => {
      for (const mods of [{ metaKey: true }, { ctrlKey: true }, { button: 1 }]) {
        const r = clickFragment('<a href="#setup">t</a>', mods);
        expect(r.handled).toBe(false);
        expect(r.prevented).toBe(false);
      }
    });

    it('is left to the browser on another modified click or another target', () => {
      for (const mods of [{ shiftKey: true }, { altKey: true }]) {
        const r = clickFragment('<a href="#setup">t</a>', mods);
        expect(r.handled).toBe(false);
        expect(r.onFragmentLinkClick).not.toHaveBeenCalled();
      }
      const blank = clickFragment('<a href="#setup" target="_blank">t</a>');
      expect(blank.handled).toBe(false);
    });

    it('takes a bare # (and #top naming nothing) as the top, never the browser', () => {
      const scroller = document.createElement('div');
      scroller.className = 'overflow-y-auto';
      let top: number | undefined;
      scroller.scrollTo = ((opts: ScrollToOptions) => {
        top = opts.top;
      }) as typeof scroller.scrollTo;
      scroller.innerHTML = '<a href="#">t</a>';
      document.body.appendChild(scroller);
      let prevented = false;
      const handled = handleLocalLinkClick(
        { target: scroller.firstElementChild, preventDefault: () => (prevented = true) },
        {},
      );
      expect(handled).toBe(true);
      expect(prevented).toBe(true);
      expect(top).toBe(0);
      scroller.remove();
    });
  });
});

describe('findLinkJumpBlock', () => {
  function container(html: string): HTMLElement {
    const div = document.createElement('div');
    div.innerHTML = html;
    return div;
  }

  it('lands a frontmatter line on the frontmatter box', () => {
    const raw = '---\ntitle: x\n---\n\n# Heading\n';
    const blocks = container(
      '<div class="doc-frontmatter" id="fm"></div>' +
        '<h1 id="heading" data-src-start="17" data-src-end="26">Heading</h1>',
    );
    expect(findLinkJumpBlock(blocks, { line: 2 }, raw, raw)?.id).toBe('fm');
    expect(findLinkJumpBlock(blocks, { line: 5 }, raw, raw)?.id).toBe('heading');
  });

  it('finds a heading by the fragment as written, decoded, or slugified', () => {
    const blocks = container('<h2 id="setup">Setup</h2><h2 id="café-notes">Café notes</h2>');
    expect(findLinkJumpBlock(blocks, { fragment: 'setup' }, '', '')?.id).toBe('setup');
    expect(findLinkJumpBlock(blocks, { fragment: 'Setup' }, '', '')?.id).toBe('setup');
    expect(findLinkJumpBlock(blocks, { fragment: 'caf%C3%A9-notes' }, '', '')?.id).toBe(
      'café-notes',
    );
    expect(findLinkJumpBlock(blocks, { fragment: 'missing' }, '', '')).toBeNull();
  });

  it("does not take slugify's placeholder for a fragment it strips to nothing", () => {
    const blocks = container('<h2 id="heading">不同</h2>');
    expect(
      findLinkJumpBlock(blocks, { fragment: '%E4%B8%8D%E5%AD%98%E5%9C%A8' }, '', ''),
    ).toBeNull();
    expect(findLinkJumpBlock(blocks, { fragment: 'Heading' }, '', '')?.id).toBe('heading');
  });

  it('prefers a heading over raw HTML that reuses its id', () => {
    const blocks = container('<div id="setup">raw</div><h2 id="setup">Setup</h2>');
    expect(findLinkJumpBlock(blocks, { fragment: 'setup' }, '', '')?.tagName).toBe('H2');
  });

  it('finds frontmatter behind a byte-order mark', () => {
    const raw = '\ufeff---\ntitle: x\n---\n\n# Heading\n';
    const blocks = container('<div class="doc-frontmatter" id="fm"></div>');
    expect(findLinkJumpBlock(blocks, { line: 2 }, raw, raw)?.id).toBe('fm');
  });
});
