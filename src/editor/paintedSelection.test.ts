// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { pendingSelectionRanges, SELECTION_HIGHLIGHT_NAME } from '../lib/selection-mark';
import { blockWidgets } from './blockWidgets';
import { commentLayer } from './comments';
import { paintedSelection, paintSelection } from './paintedSelection';
import { openLineField, richMarkdown } from './richMarkdown';

const CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
const SAFARI =
  'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

/** A stand-in for CSS.highlights, which jsdom lacks. */
let painted: Map<string, Range[]>;
beforeEach(() => {
  painted = new Map();
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(CHROME);
  vi.stubGlobal(
    'Highlight',
    class {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    },
  );
  vi.stubGlobal('CSS', {
    highlights: {
      set: (name: string, h: { ranges: Range[] }) => painted.set(name, h.ranges),
      delete: (name: string) => painted.delete(name),
    },
  });
});
let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function open(text: string, words: string) {
  const doc = `${text}\n\nend`;
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      // (Syntax the caret is on would show.)
      selection: { anchor: doc.length },
      extensions: [
        openLineField,
        markdown({ base: markdownLanguage }),
        richMarkdown(),
        blockWidgets(),
        commentLayer(),
        paintedSelection(),
      ],
    }),
  });
  const from = doc.indexOf(words);
  view.dispatch({ effects: paintSelection.of({ from, to: from + words.length }) });
  return view;
}
const highlighted = () => (painted.get(SELECTION_HIGHLIGHT_NAME) ?? []).map(String);
const marks = () =>
  [...view!.contentDOM.querySelectorAll('mark.selection-highlight')].map((m) => m.textContent);

describe('the selection a comment is written on, in the editor', () => {
  it('is painted without an element of its own in the text', () => {
    const { contentDOM } = open('one two three\n\nfour five', 'two');
    expect(highlighted()).toEqual(['two']);
    expect(marks()).toEqual([]);
    // The comment box is placed by the selection it was opened on.
    expect(pendingSelectionRanges(contentDOM)).toEqual([]);
  });

  it('has a mark around a code chip it takes in whole, and none in one it does not', () => {
    open('a `whole chip` and **bold** `cut chip` b', 'a `whole chip` and **bold** `cut');
    expect(marks()).toEqual(['whole chip']);
    expect(highlighted()).toEqual(['a whole chip and bold cut']);
  });

  it('is one range per line, and follows an edit', () => {
    const v = open('one two\n\nthree four', 'two\n\nthree');
    expect(highlighted().filter(Boolean)).toEqual(['two', 'three']);
    v.dispatch({ changes: { from: 0, insert: 'zero ' } });
    expect(highlighted().filter(Boolean)).toEqual(['two', 'three']);
  });

  it('goes when it is cleared, when its text is deleted and with the editor', () => {
    const v = open('one two three', 'two');
    v.dispatch({ effects: paintSelection.of(null) });
    expect(highlighted()).toEqual([]);
    v.dispatch({ effects: paintSelection.of({ from: 4, to: 7 }) });
    v.dispatch({ changes: { from: 3, to: 8 } });
    expect(highlighted()).toEqual([]);
    v.dispatch({ effects: paintSelection.of({ from: 0, to: 3 }) });
    expect(highlighted()).toEqual(['one']);
    v.destroy();
    view = undefined;
    expect(highlighted()).toEqual([]);
  });

  it('is marked where the browser has no highlights, and in WebKit', () => {
    vi.stubGlobal('CSS', {});
    open('a `chip` b', 'a `chip` b');
    expect(marks().join('')).toBe('a chip b');
    view!.destroy();
    vi.stubGlobal('CSS', { highlights: { set: () => {}, delete: () => {} } });
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(SAFARI);
    open('one two three', 'two');
    expect(marks()).toEqual(['two']);
  });
});
