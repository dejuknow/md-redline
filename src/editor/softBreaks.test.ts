// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import {
  keepMarkerLinesInParagraphs,
  softBreakRanges,
  insertParagraphBreak,
  deleteSoftBreak,
  softBreaks,
} from './softBreaks';
import { blockGaps } from './blockGaps';
import { markOpenLine, openLine } from './richMarkdown';
import { richContext } from './blockWidgets';
import { commentLayer } from './comments';
import { diffConfig } from './diffOverlay';

const support = markdown({ base: markdownLanguage });
keepMarkerLinesInParagraphs(support.language);

const MARKER =
  '<!-- @comment{"id":"a","text":"t","author":"U","timestamp":"2026-01-01T00:00:00.000Z","anchor":"x"} -->';

function state(doc: string, keepLineBreaks = false, extra: Extension[] = []) {
  const s = EditorState.create({
    doc,
    extensions: [support, richContext.of({ keepLineBreaks }), softBreaks(), ...extra],
  });
  ensureSyntaxTree(s, s.doc.length, 1000);
  return s;
}

/** The text each joined range covers. */
function joined(doc: string, keep = false) {
  const s = state(doc, keep);
  return softBreakRanges(s).map(({ from, to }) => s.sliceDoc(from, to));
}

function paragraphs(doc: string) {
  const s = state(doc);
  const out: string[] = [];
  syntaxTree(s).iterate({
    enter: (n) => {
      if (n.name === 'Paragraph') out.push(s.sliceDoc(n.from, n.to));
    },
  });
  return out;
}

describe('softBreakRanges', () => {
  it('joins the lines of a wrapped paragraph', () => {
    expect(joined('One line\nand the next\nand a third.\n')).toEqual(['\n', '\n']);
  });
  it('takes trailing spaces before the break with it', () => {
    expect(joined('One line \nnext\n')).toEqual([' \n']);
  });
  it('leaves hard breaks and separate paragraphs alone', () => {
    expect(joined('Two spaces  \nnext\n\nBackslash\\\nnext\n\nNew paragraph\n')).toEqual([]);
  });
  it('takes the indent of a list item continuation', () => {
    expect(joined('- item one\n  wraps here\n- item two\n')).toEqual(['\n  ']);
  });
  it('takes the quote marks of a quote continuation', () => {
    expect(joined('> quoted line\n> more quote\n')).toEqual(['\n> ']);
  });
  it('joins nothing with Keep line breaks on', () => {
    expect(joined('One line\nand the next\n', true)).toEqual([]);
  });
  it('never joins a heading, a list or a fence', () => {
    expect(joined('# Head\ntext\n\n- a\n- b\n\n```\ncode\nmore\n```\n')).toEqual([]);
  });
  it('never joins frontmatter keys', () => {
    expect(joined('---\ntitle: Example\nowner: Docs\n\n---\n\nBody\n')).toEqual([]);
  });
  it('keeps a literal > in quoted text', () => {
    expect(joined('> first\n>     > literal\n')).toEqual(['\n>     ']);
  });
  it('joins a wrapped task item', () => {
    expect(joined('- [ ] first\n  second\n')).toEqual(['\n  ']);
  });
  it('keeps a hard break inside emphasis', () => {
    expect(joined('**first  \nsecond**\n')).toEqual([]);
  });
  it('keeps a line the diff marks or draws removed text before', () => {
    const doc = '- First\n  Updated\n';
    const cfg = {
      lines: [
        { type: 'same' as const, text: '- First', oldLineNo: 1, newLineNo: 1 },
        { type: 'removed' as const, text: '  Last', oldLineNo: 2 },
        { type: 'added' as const, text: '  Updated', newLineNo: 2 },
      ],
      newCleanToRawLine: [0, 1],
    };
    const s = state(doc, false, [diffConfig.of(cfg)]);
    expect(softBreakRanges(s)).toEqual([]);
    expect(joined(doc)).toEqual(['\n  ']);
  });
});

describe('keepMarkerLinesInParagraphs', () => {
  it('keeps a line that starts with a marker inside its paragraph', () => {
    expect(paragraphs(`First words\n${MARKER}second line.\n`)).toEqual([
      `First words\n${MARKER}second line.`,
    ]);
    expect(joined(`First words\n${MARKER}second line.\n`)).toEqual(['\n']);
  });
  it('does so in list items and quotes', () => {
    expect(joined(`- item one\n  ${MARKER}wraps here\n`)).toEqual(['\n  ']);
    expect(joined(`> quoted line\n> ${MARKER}more\n`)).toEqual(['\n> ']);
  });
  it('reads a marker glued to a list item as before', () => {
    expect(paragraphs(`Text\n${MARKER}- item\n`)).toEqual(['Text']);
  });
  it('still reads a marker on its own line, and other HTML, as blocks', () => {
    expect(paragraphs(`Text\n${MARKER}\n- item\n`)).toEqual(['Text', 'item']);
    expect(paragraphs('Text\n<div>\nraw\n</div>\n')).toEqual(['Text']);
  });
});

describe('Enter in a paragraph', () => {
  function enter(doc: string, at: number, keep = false, to = at) {
    const view = new EditorView({ state: state(doc, keep), parent: document.body });
    view.dispatch({ selection: { anchor: at, head: to } });
    const handled = insertParagraphBreak(view);
    const out = { handled, doc: view.state.doc.toString(), head: view.state.selection.main.head };
    view.destroy();
    return out;
  }
  it('starts a new paragraph at the end of one', () => {
    expect(enter('Some text', 9)).toEqual({ handled: true, doc: 'Some text\n\n', head: 11 });
  });
  it('splits a paragraph into two', () => {
    expect(enter('Some text', 5)).toEqual({ handled: true, doc: 'Some \n\ntext', head: 7 });
  });
  it('keeps the quote around both halves', () => {
    const r = enter('> Some text', 11);
    expect(r.doc).toBe('> Some text\n>\n> ');
    expect(r.head).toBe(r.doc.length);
  });
  it('leaves lists to the markdown keymap', () => {
    expect(enter('- item', 6).doc).toBe('- item\n- ');
  });
  it('steps aside with Keep line breaks on', () => {
    expect(enter('Some text', 9, true).handled).toBe(false);
  });
  it('splits at a join', () => {
    expect(enter('Alpha\nbeta', 5)).toEqual({ handled: true, doc: 'Alpha\n\nbeta', head: 7 });
    expect(enter('Alpha\nbeta', 6)).toEqual({ handled: true, doc: 'Alpha\n\nbeta', head: 7 });
  });
  it('keeps selected quote text in the quote', () => {
    const r = enter('> alpha middle omega', 8, false, 14);
    expect(r.doc.split('\n').every((l) => l.startsWith('>'))).toBe(true);
    expect(r.doc).toContain('omega');
    expect(r.doc).not.toContain('middle');
  });
  it('is one undo step, and keeps a comment on the phrase it splits', () => {
    const marker =
      '<!-- @comment{"id":"c1","text":"t","author":"U","timestamp":"2026-01-01T00:00:00.000Z","anchor":"alpha beta","contextBefore":"","contextAfter":""} -->';
    const doc = `${marker}alpha beta`;
    const view = new EditorView({
      state: state(doc, false, [commentLayer(), history()]),
      parent: document.body,
    });
    view.dispatch({ selection: { anchor: marker.length + 2 } });
    expect(insertParagraphBreak(view)).toBe(true);
    const after = view.state.doc.toString();
    expect(after).toContain('al\n\npha beta');
    expect(after).toContain('"anchor":"al\\n\\npha beta"');
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
    view.destroy();
  });
});

describe('Backspace and Delete at a join', () => {
  function del(doc: string, at: number, forward: boolean) {
    const view = new EditorView({
      state: state(doc, false, [commentLayer()]),
      parent: document.body,
    });
    view.dispatch({ selection: { anchor: at } });
    const handled = deleteSoftBreak(view, forward);
    const out = { handled, doc: view.state.doc.toString(), head: view.state.selection.main.head };
    view.destroy();
    return out;
  }
  it('removes the join, quote marks and all', () => {
    expect(del('> first\n> second', 10, false)).toEqual({
      handled: true,
      doc: '> firstsecond',
      head: 7,
    });
    expect(del('> first\n> second', 7, true)).toEqual({
      handled: true,
      doc: '> firstsecond',
      head: 7,
    });
  });
  it('removes the join from after a marker and keeps the marker', () => {
    const doc = `first\n${MARKER}second`;
    const r = del(doc, 6 + MARKER.length, false);
    expect(r.doc).toBe(`first${MARKER}second`);
    expect(r.head).toBe(5 + MARKER.length);
  });
  it('leaves Backspace elsewhere alone', () => {
    expect(del('first\nsecond', 8, false).handled).toBe(false);
  });
});

describe('blockGaps', () => {
  /** Each gap as the text it covers. */
  function gaps(doc: string) {
    const s = state(doc);
    return blockGaps(s).map(({ from, to }) => s.sliceDoc(from, to));
  }

  it('covers the blank lines between top-level blocks', () => {
    expect(gaps('# Title\n\nOne.\n\n\n\nTwo.\n')).toEqual(['\n\n', '\n\n\n\n', '\n']);
  });

  it('runs from the end of the block above to the start of the block below', () => {
    const doc = 'One.\n\n## Two\n';
    const s = state(doc);
    expect(blockGaps(s)[0]).toEqual({ from: doc.indexOf('.') + 1, to: doc.indexOf('#') });
  });

  it('leaves blank lines inside a block alone', () => {
    // Inside a code block, a loose list and a quote the blank line is content.
    expect(gaps('```\na\n\nb\n```\n')).toEqual(['\n']);
    expect(gaps('- a\n\n- b\n')).toEqual(['\n']);
    expect(gaps('> a\n>\n> b\n')).toEqual(['\n']);
  });

  it('has no gap between lines that touch', () => {
    expect(gaps('One.\n- item\n')).toEqual(['\n']);
    expect(gaps('One.')).toEqual([]);
  });
});

describe('an empty line opened to type into', () => {
  /** The state with the caret at `at`, on a line a key just opened. */
  function opened(doc: string, at: number, afterBreak = false) {
    return state(doc).update({
      selection: { anchor: at },
      effects: markOpenLine.of({ afterBreak }),
    }).state;
  }
  /** The document after opening the line at `at`, then moving the caret to `to`. */
  function leave(doc: string, at: number, to = 0, afterBreak = false) {
    const s = opened(doc, at, afterBreak);
    return s.update({ selection: { anchor: to }, userEvent: 'select' }).state.doc.toString();
  }
  /** The document after the caret, put on an existing blank line, leaves it. */
  function pass(doc: string, at: number, to = 0) {
    const s = state(doc).update({ selection: { anchor: at } }).state;
    return s.update({ selection: { anchor: to }, userEvent: 'select' }).state.doc.toString();
  }

  it('is only a line a key opened', () => {
    expect(openLine(opened('One.\n\n\n\nTwo.\n', 6))?.afterBreak).toBe(false);
    expect(openLine(opened('One.  \n\n\nTwo.\n', 7, true))?.afterBreak).toBe(true);
    // The same blank lines, already in the file.
    const s = state('One.\n\n\n\nTwo.\n').update({ selection: { anchor: 6 } }).state;
    expect(openLine(s)).toBeNull();
  });

  it('closes back up when the caret leaves it empty', () => {
    expect(leave('One.\n\n\n\nTwo.\n', 6)).toBe('One.\n\nTwo.\n');
    expect(leave('One.\n\n\n\nTwo.\n', 6, 13)).toBe('One.\n\nTwo.\n');
    // At the end of the document no blank line is left after the last block.
    expect(leave('One.\n\n\n', 6)).toBe('One.\n');
    // Above the first block, the blank lines before it go.
    expect(leave('\n\n# Title\n', 0, 5)).toBe('# Title\n');
  });

  it('takes the line break Shift+Enter left with it', () => {
    expect(leave('One.  \n\n\nTwo.\n', 7, 0, true)).toBe('One.\n\nTwo.\n');
    expect(leave('- one  \n  \n- two\n', 9, 0, true)).toBe('- one\n- two\n');
    expect(leave('One.  \n', 7, 0, true)).toBe('One.');
  });

  it('never touches blank lines that were already in the file', () => {
    const code = '```sh\ndocker run \\\n\n  --rm\n```\n';
    expect(pass(code, code.indexOf('\n\n') + 1)).toBe(code);
    expect(pass('- one  \n\n- two\n', 8)).toBe('- one  \n\n- two\n');
    expect(pass('One.\n\n\n\nTwo.\n', 6)).toBe('One.\n\n\n\nTwo.\n');
  });

  it('keeps a backslash ending the paragraph above, which is its text', () => {
    expect(leave('C:\\temp\\\n\n\n\nNext.\n', 10)).toBe('C:\\temp\\\n\nNext.\n');
  });

  it('stays when the move also edits it', () => {
    const tr = opened('One.\n\n\n\nTwo.\n', 6).update({
      changes: { from: 6, insert: 'a' },
      selection: { anchor: 7 },
      userEvent: 'select',
    });
    expect(tr.state.doc.toString()).toBe('One.\n\na\n\nTwo.\n');
  });
});

describe('typing on a blank line between blocks', () => {
  /** Types `text` at `at` as one keystroke would, and returns the document and caret. */
  function typeAt(doc: string, at: number, text: string, keep = false, userEvent = 'input.type') {
    const s = state(doc, keep);
    const tr = s.update({
      changes: { from: at, insert: text },
      selection: { anchor: at + text.length },
      userEvent,
    });
    return { doc: tr.state.doc.toString(), caret: tr.state.selection.main.head };
  }
  const DOC = 'More text here.\n\nNext paragraph.\n';
  const GAP = DOC.indexOf('\n\n') + 1;

  it('starts a paragraph of its own between two paragraphs', () => {
    const r = typeAt(DOC, GAP, 'a');
    expect(r.doc).toBe('More text here.\n\na\n\nNext paragraph.\n');
    expect(r.doc.slice(0, r.caret)).toBe('More text here.\n\na');
  });

  it('keeps typing on that line in the new paragraph', () => {
    const first = typeAt(DOC, GAP, 'a');
    const next = typeAt(first.doc, first.caret, 'b');
    expect(next.doc).toBe('More text here.\n\nab\n\nNext paragraph.\n');
  });

  it('separates only the side that would join', () => {
    // A heading above does not take the line in; the paragraph below would.
    const doc = '## Heading\n\nNext paragraph.\n';
    const r = typeAt(doc, doc.indexOf('\n\n') + 1, 'a');
    expect(r.doc).toBe('## Heading\na\n\nNext paragraph.\n');
    // A paragraph above would; a heading below would not.
    const doc2 = 'Text above.\n\n## Heading\n';
    const r2 = typeAt(doc2, doc2.indexOf('\n\n') + 1, 'a');
    expect(r2.doc).toBe('Text above.\n\na\n## Heading\n');
  });

  it('a lone dash after a paragraph stays a dash, not a heading underline', () => {
    const r = typeAt(DOC, GAP, '-');
    expect(r.doc).toBe('More text here.\n\n-\n\nNext paragraph.\n');
  });

  it('drops the spaces of a blank line made of spaces', () => {
    const doc = 'More text here.\n    \nNext paragraph.\n';
    const r = typeAt(doc, doc.indexOf('    ') + 4, 'a');
    expect(r.doc).toBe('More text here.\n\na\n\nNext paragraph.\n');
  });

  it('leaves blank lines inside lists, quotes and code alone', () => {
    const list = '- one\n\n- two\n';
    expect(typeAt(list, list.indexOf('\n\n') + 1, 'a').doc).toBe('- one\na\n- two\n');
    const code = '```\nx\n\ny\n```\n';
    expect(typeAt(code, code.indexOf('\n\n') + 1, 'a').doc).toBe('```\nx\na\ny\n```\n');
  });

  it('leaves other edits alone: a paste, a line with text, kept line breaks', () => {
    expect(typeAt(DOC, GAP, 'a', false, 'input.paste').doc).toBe(
      'More text here.\na\nNext paragraph.\n',
    );
    expect(typeAt(DOC, GAP, 'a', true).doc).toBe('More text here.\na\nNext paragraph.\n');
    expect(typeAt(DOC, 4, 'a').doc).toBe('Morea text here.\n\nNext paragraph.\n');
  });

  it('is one undo step', () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: DOC,
        extensions: [support, richContext.of({ keepLineBreaks: false }), softBreaks(), history()],
      }),
    });
    view.dispatch({
      changes: { from: GAP, insert: 'a' },
      selection: { anchor: GAP + 1 },
      userEvent: 'input.type',
    });
    expect(view.state.doc.toString()).toBe('More text here.\n\na\n\nNext paragraph.\n');
    undo(view);
    expect(view.state.doc.toString()).toBe(DOC);
    view.destroy();
  });
});
