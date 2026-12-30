// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, runScopeHandlers } from '@codemirror/view';
import { defaultKeymap, history, redo, undo } from '@codemirror/commands';
import { markdown, markdownKeymap, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import {
  keepMarkerLinesInParagraphs,
  softBreakRanges,
  insertParagraphBreak,
  insertLineBreak,
  continueListItem,
  deleteSoftBreak,
  softBreaks,
} from './softBreaks';
import {
  blockGapNav,
  blockGaps,
  deleteEmptyLine,
  enterKey,
  joinAcrossGap,
  tidyOpenLine,
} from './blockGaps';
import { markOpenLine, openLine, openLineField } from './richMarkdown';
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

describe('a comment on a line of its own in a tight list item', () => {
  it('is one with the text beside it', () => {
    expect(joined('- alpha\n  <!-- note -->\n  bravo\n- next\n')).toEqual(['\n  ', '\n  ']);
  });
  it('stays below a line that a `<br>` ends', () => {
    for (const br of ['<br>', '<br />', '<br class="x">', '<br title="a>b">'])
      expect(joined(`- alpha${br}\n  <!-- note -->\n  bravo\n- next\n`)).toEqual(['\n  ']);
  });
});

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
  it('takes a `<br>` that ends its line for a hard break, and no other tag', () => {
    expect(joined('one<br>\ntwo<br/> \nthree<bravo>\nfour\n')).toEqual(['\n']);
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

describe('softBreakRanges with Keep line breaks on', () => {
  it('joins a line break inside inline code, which the reading view draws as a space', () => {
    expect(joined('Run `npm run\ntest` now\nand wait\n', true)).toEqual(['\n']);
    expect(joined('> Run `npm run\n> test` now\n> and wait\n', true)).toEqual(['\n> ']);
    expect(joined('- Run `npm run\n  test` now\n  and wait\n', true)).toEqual(['\n  ']);
    expect(joined('**Run `a\nb\nc`**\nd\n', true)).toEqual(['\n', '\n']);
  });
  it('joins nothing else', () => {
    expect(joined('Run `a`\n`b` now\n**bold\ntext** [a\nlink](x)\n', true)).toEqual([]);
    expect(joined('```\n`a\nb`\n```\n', true)).toEqual([]);
  });
});

describe('Enter in inline code with Keep line breaks on', () => {
  /** `|` is the caret, or each end of the selection. The whole keymap runs. */
  function press(text: string, shift = false, keep = true, extra: Extension[] = []) {
    const at = text.indexOf('|');
    const end = text.lastIndexOf('|') - (text.lastIndexOf('|') > at ? 1 : 0);
    const view = new EditorView({
      state: state(text.replaceAll('|', ''), keep, [
        history(),
        openLineField,
        keymap.of(markdownKeymap),
        keymap.of(defaultKeymap),
        ...extra,
      ]),
      parent: document.body,
    });
    view.dispatch({ selection: { anchor: at, head: end } });
    const before = view.state.doc.toString();
    const key = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: shift });
    runScopeHandlers(view, key, 'editor');
    const head = view.state.selection.main.head;
    const after = view.state.doc.toString();
    undo(view);
    expect(view.state.doc.toString()).toBe(before);
    view.destroy();
    return after.slice(0, head) + '|' + after.slice(head);
  }
  it('closes the code before the break and opens it again after', () => {
    expect(press('Run `ab|cd` now\n')).toBe('Run `ab`\n`|cd` now\n');
    expect(press('Run `ab|cd` now\n', true)).toBe('Run `ab`\n`|cd` now\n');
    expect(press('- Run `ab|cd` now\n')).toBe('- Run `ab`\n- `|cd` now\n');
    expect(press('- Run `ab|cd` now\n', true)).toBe('- Run `ab`\n`|cd` now\n');
    expect(press('> Run `ab|cd` now\n')).toBe('> Run `ab`\n> `|cd` now\n');
  });
  it('spaces each half as code: a space at both ends is not part of it', () => {
    expect(press('Run `` a`|b `` now\n')).toBe('Run `` a` ``\n`` |b `` now\n');
    expect(press('Run ` a|b ` now\n')).toBe('Run ` a `\n` |b ` now\n');
    expect(press('Run ``a`|b`` now\n')).toBe('Run `` a` ``\n``|b`` now\n');
    expect(press('Run ``a|`b`` now\n')).toBe('Run ``a``\n`` |`b `` now\n');
  });
  it('opens no code block with three backticks at the start of a line', () => {
    expect(press('Run ```a|b\nc\nd``` now\n')).toBe('Run ```a```\n```|b c d``` now\n');
    expect(press('Run ```a|b  \nc``` now\n')).toBe('Run ```a```\n```|b   c``` now\n');
    expect(press('Run ```|b\nc``` now\n')).toBe('Run \n|```b c``` now\n');
    expect(press('> Run ```a|b\n> c``` now\n')).toBe('> Run ```a```\n> ```|b c``` now\n');
  });
  it('splits where the text taken out stood between two backticks', () => {
    expect(press('Run ``alpha`|x|`bravo`` now\n')).toBe('Run `` alpha` ``\n`` |`bravo `` now\n');
    expect(press('Run ``alpha`|x|`bravo`` now\n', true)).toBe(
      'Run `` alpha` ``\n`` |`bravo `` now\n',
    );
    expect(press('Run ``|x|`bravo`` now\n')).toBe('Run \n|`` `bravo `` now\n');
    expect(press('Run ``bravo`|x|`` now\n')).toBe('Run `` bravo` ``\n|now\n');
    expect(press('Run `|all|` now\n')).toBe('Run \n|now\n');
  });
  it('sees past a review marker inside the code', () => {
    expect(press(`Run \`${MARKER}|abcd\` now\n`)).toBe(`Run \n|\`${MARKER}abcd\` now\n`);
    expect(press(`Run \`abcd|${MARKER}\` now\n`)).toBe(`Run \`abcd${MARKER}\`\n|now\n`);
    expect(press('Run ``a`' + MARKER + '|b`` now\n')).toBe(
      'Run `` a`' + MARKER + ' ``\n``|b`` now\n',
    );
    expect(press(`Run \`${MARKER}|ab|\` now\n`)).toBe(`Run \n|${MARKER} now\n`);
  });
  it('keeps a > that is part of the code', () => {
    expect(press('Run `cat a|\n      > out` now\n')).toBe('Run `cat a`\n`|> out` now\n');
    expect(press('Run ```a|b\n      > c``` now\n')).toBe('Run ```a```\n```|b > c``` now\n');
    expect(press('> Run ```a|b\n>       > c``` now\n')).toBe('> Run ```a```\n> ```|b > c``` now\n');
  });
  it('keeps the spaces at the ends of a half', () => {
    expect(press('Run ` a |b` now\n')).toBe('Run `  a  `\n`|b` now\n');
    expect(press('Run ` a |x|b ` now\n')).toBe('Run ` a  `\n` |b ` now\n');
  });
  it('leaves the key as it was where a half would not read as code', () => {
    // Splitting the run of four leaves one backtick, which closes the code.
    expect(press('Run `a ```|` b` now\n')).toBe('Run `a ```\n|` b` now\n');
  });
  it('writes the same while the diff shows, which draws no join on a changed line', () => {
    const diff = diffConfig.of({
      lines: [
        { type: 'same' as const, text: 'Run', oldLineNo: 1, newLineNo: 1 },
        { type: 'removed' as const, text: 'old', oldLineNo: 2 },
        { type: 'added' as const, text: 'new', newLineNo: 2 },
      ],
      newCleanToRawLine: [0, 1],
    });
    expect(softBreakRanges(state('Run `a\nb` now\n', true, [diff]))).toEqual([]);
    for (const text of ['Run ```a|b\nc``` now\n', 'Run `ab|\ncd` now\n'])
      expect(press(text, false, true, [diff])).toBe(press(text));
  });
  it("closes the code on a list item's later lines too", () => {
    expect(press('- Run `ab\n  c|d` now\n')).toBe('- Run `ab\n  c`\n- `|d` now\n');
    expect(press('1. a\n   `b|c`\n2. d\n')).toBe('1. a\n   `b`\n2. `|c`\n3. d\n');
  });
  it('splits at a join, and takes a selection out first', () => {
    expect(press('Run `ab|\ncd` now\n')).toBe('Run `ab`\n`|cd` now\n');
    expect(press('Run `ab\n|cd` now\n')).toBe('Run `ab`\n`|cd` now\n');
    expect(press('Run `a|b\nc|d` now\n')).toBe('Run `a`\n`|d` now\n');
  });
  it("breaks outside the marks at the code's ends", () => {
    expect(press('Run `|abcd` now\n')).toBe('Run \n|`abcd` now\n');
    expect(press('Run `abcd|` now\n')).toBe('Run `abcd`\n|now\n');
    // The start of a paragraph: Enter opens an empty line above it.
    const plain = press('Text\n\n|abc now\n');
    expect(press('Text\n\n`|abc` now\n')).toBe(plain.replace('abc', '`abc`'));
  });
  it('leaves everything else to the other commands', () => {
    expect(press('Run |`abcd` now\n')).toBe('Run \n|`abcd` now\n');
    expect(press('Plain |text\n')).toBe('Plain \n|text\n');
    expect(press('Run `ab|cd` n|ow\n')).toBe('Run `ab\n|ow\n');
    expect(press('Run `ab|cd` now\n', false, false)).toBe('Run `ab\n\n|cd` now\n');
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

describe("Enter on a list item's later line", () => {
  /** Enter with the caret at the end of the line holding `after`, or at `at`. */
  function enter(doc: string, after: string, keep = false, at?: number) {
    const view = new EditorView({ state: state(doc, keep), parent: document.body });
    view.dispatch({ selection: { anchor: at ?? doc.indexOf(after) + after.length } });
    const handled = continueListItem(view);
    const out = { handled, doc: view.state.doc.toString(), head: view.state.selection.main.head };
    view.destroy();
    return out;
  }
  const ITEMS =
    '1. What are you most proud of?  \n   What would you celebrate?\n2. What could have gone better?\n';
  it('starts the next item after a line break, numbering the rest on', () => {
    const r = enter(ITEMS, 'celebrate?');
    expect(r.handled).toBe(true);
    expect(r.doc).toBe(
      '1. What are you most proud of?  \n   What would you celebrate?\n2. \n3. What could have gone better?\n',
    );
    expect(r.head).toBe(r.doc.indexOf('2. \n') + 3);
  });
  it('does the same with Keep line breaks on, where any newline breaks the line', () => {
    const doc = ITEMS.replace('?  \n', '?\n');
    expect(enter(doc, 'celebrate?', true).doc).toBe(
      doc.replace('celebrate?\n', 'celebrate?\n2. \n').replace('2. What', '3. What'),
    );
  });
  it('carries the text after the caret into the new item', () => {
    const r = enter(ITEMS, 'What would');
    expect(r.doc).toContain('   What would\n2. you celebrate?\n3. What');
    expect(r.head).toBe(r.doc.indexOf('2. you') + 3);
  });
  it('cuts a join at the caret first, so the joined text goes with the new item', () => {
    // `b` and `c` are one row (a hard-wrapped line drawn joined).
    const doc = '1. a  \n   b\n   c\n2. d\n';
    expect(enter(doc, 'b').doc).toBe('1. a  \n   b\n2. c\n3. d\n');
    expect(enter(doc, '', false, doc.indexOf('c')).doc).toBe('1. a  \n   b\n2. c\n3. d\n');
  });
  it('starts a task item from a line indented less than its text', () => {
    expect(enter('- [ ] one  \n  two\n- b\n', 'two').doc).toBe('- [ ] one  \n  two\n- [ ] \n- b\n');
  });
  it('drops a backslash break at the caret, and keeps escaped backslashes', () => {
    expect(enter('1. one\\\n   two\\\n   three\n', 'two\\').doc).toBe(
      '1. one\\\n   two\n2. \n   three\n',
    );
    expect(enter('1. one  \n   two\\\\\n', 'two\\\\').doc).toBe('1. one  \n   two\\\\\n2. \n');
  });
  it('opens a paragraph in an item that goes on after a blank line, numbering nothing', () => {
    for (const keep of [false, true])
      expect(enter('1. a  \n   b\n\n   para\n2. c\n', 'b', keep).doc).toBe(
        '1. a  \n   b\n\n   \n\n   para\n2. c\n',
      );
  });
  it('keeps a backslash that ends the paragraph: it is text there, not a break', () => {
    expect(enter('1. Alpha\n   path\\', 'path\\', true).doc).toBe('1. Alpha\n   path\\\n2. ');
  });
  it('numbers on past a standalone comment marker, which the reading view strips', () => {
    const doc = `1. Alpha\n   Beta\n${MARKER}\n2. Tail\n3. End\n`;
    expect(enter(doc, 'Beta', true).doc).toBe(
      `1. Alpha\n   Beta\n2. \n${MARKER}\n3. Tail\n4. End\n`,
    );
  });
  it('stops numbering at an item that does not count up, or a list with another delimiter', () => {
    expect(enter('1. a  \n   b\n1. c\n1. d\n', 'b').doc).toBe('1. a  \n   b\n2. \n1. c\n1. d\n');
    expect(enter('3. a  \n   b\n7. c\n8. d\n', 'b').doc).toBe('3. a  \n   b\n4. \n7. c\n8. d\n');
    expect(enter('1) a  \n   b\n2) c\n', 'b').doc).toBe('1) a  \n   b\n2) \n3) c\n');
    const doc = `1. Alpha\n   Beta\n${MARKER}\n2) Tail\n`;
    expect(enter(doc, 'Beta', true).doc).toBe(`1. Alpha\n   Beta\n2. \n${MARKER}\n2) Tail\n`);
  });
  it('does nothing in a read-only editor', () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: ITEMS,
        extensions: [
          support,
          richContext.of({ keepLineBreaks: false }),
          EditorState.readOnly.of(true),
        ],
      }),
      parent: document.body,
    });
    view.dispatch({ selection: { anchor: ITEMS.indexOf('celebrate?') + 10 } });
    expect(continueListItem(view)).toBe(false);
    expect(view.state.doc.toString()).toBe(ITEMS);
    view.destroy();
  });
  it("opens a task item's paragraph at its text column, not past its box", () => {
    expect(enter('- [ ] one  \n  two\n\n  para\n', 'two').doc).toBe(
      '- [ ] one  \n  two\n\n  \n\n  para\n',
    );
  });
  it('leaves Enter alone where a wider number would push lines out of an item', () => {
    expect(enter('9. Alpha  \n   Beta\n   - Nested\n', 'Beta').handled).toBe(false);
    expect(enter('9. Alpha\n   Beta\n   Gamma\n', 'Beta', true).handled).toBe(false);
    expect(enter('8. a  \n   b\n9. c\n   - nested\n', 'b').handled).toBe(false);
    expect(enter('8. a  \n   b\n9. c\n', 'b').doc).toBe('8. a  \n   b\n9. \n10. c\n');
    expect(enter('9. Alpha  \n   Beta\n   Gamma\n', 'Beta').doc).toBe(
      '9. Alpha  \n   Beta\n10. Gamma\n',
    );
  });
  it('leaves a selection outside a list item to the other commands, untouched', () => {
    const view = new EditorView({ state: state('# Heading text\n'), parent: document.body });
    view.dispatch({ selection: { anchor: 2, head: 6 } });
    expect(continueListItem(view)).toBe(false);
    expect(view.state.doc.toString()).toBe('# Heading text\n');
    view.destroy();
  });
  it('leaves frontmatter to the other commands', () => {
    const fm = '---\nauthors:\n  - name: A\n    email: a@x\n---\n\nBody\n';
    expect(enter(fm, 'a@x').handled).toBe(false);
  });
  it('replaces a selection first', () => {
    expect(enter('1. a  \n   bcd\n2. e\n', 'bcd').doc).toBe('1. a  \n   bcd\n2. \n3. e\n');
    const view = new EditorView({ state: state('1. a  \n   bcd\n2. e\n'), parent: document.body });
    view.dispatch({ selection: { anchor: 11, head: 13 } });
    expect(continueListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('1. a  \n   b\n2. \n3. e\n');
    view.destroy();
  });
  it("starts an inner item that shares its first line with its parent's marker", () => {
    expect(enter('- 1. a  \n     b\n  2. c\n', 'b').doc).toBe('- 1. a  \n     b\n  2. \n  3. c\n');
  });
  it('keeps leading zeros, and stops past nine digits', () => {
    expect(enter('07. a  \n    b\n08. c\n', 'b').doc).toBe('07. a  \n    b\n08. \n09. c\n');
    expect(enter('999999999. a  \n           b\n', 'b').handled).toBe(false);
  });
  it("takes what follows in the item along, as Enter on the item's first line does", () => {
    expect(enter('1. a  \n   b\n   - nested\n2. c\n', 'b').doc).toBe(
      '1. a  \n   b\n2. \n   - nested\n3. c\n',
    );
  });
  it('keeps bullets, task boxes (unchecked) and nesting', () => {
    expect(enter('- one  \n  two\n- three\n', 'two').doc).toBe('- one  \n  two\n- \n- three\n');
    expect(enter('- [x] one  \n      two\n', 'two').doc).toBe('- [x] one  \n      two\n- [ ] \n');
    expect(enter('- a\n  - one  \n    two\n- b\n', 'two').doc).toBe(
      '- a\n  - one  \n    two\n  - \n- b\n',
    );
  });
  it('keeps the quote around a list', () => {
    expect(enter('> 1. one  \n>    two\n', 'two').doc).toBe('> 1. one  \n>    two\n> 2. \n');
  });
  it('keeps a loose list loose', () => {
    expect(enter('1. one  \n   two\n\n2. three\n', 'two').doc).toBe(
      '1. one  \n   two\n\n2. \n\n3. three\n',
    );
  });
  it("leaves the item's first line, later paragraphs and blank lines to the other commands", () => {
    expect(enter(ITEMS, 'proud of?').handled).toBe(false);
    expect(enter('1. one\n\n   two\n', 'two').handled).toBe(false);
    expect(enter('1. one  \n   \n', '', false, 12).handled).toBe(false);
    expect(enter('1. one  \n   two\n', '', false, 12).handled).toBe(false);
    expect(enter('Some text\nmore\n', 'more').handled).toBe(false);
    expect(enter('- a\n\n  ```\n  code\n  ```\n', 'code').handled).toBe(false);
  });
  it('is one undo step that restores the file, comment marker and all', () => {
    const marker =
      '<!-- @comment{"id":"c1","text":"t","author":"U","timestamp":"2026-01-01T00:00:00.000Z","anchor":"would you","contextBefore":"","contextAfter":""} -->';
    const doc = `1. Proud?  \n   What ${marker}would you celebrate?\n2. Next\n`;
    const view = new EditorView({
      state: state(doc, false, [commentLayer(), history()]),
      parent: document.body,
    });
    view.dispatch({ selection: { anchor: doc.indexOf('celebrate?') + 10 } });
    expect(continueListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc.replace('celebrate?\n2.', 'celebrate?\n2. \n3.'));
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
    view.destroy();
  });
  it('swallows Enter when the comment layer refuses to cut half a marker', () => {
    const marker =
      '<!-- @comment{"id":"c1","text":"t","author":"U","timestamp":"2026-01-01T00:00:00.000Z","anchor":"would you","contextBefore":"","contextAfter":""} -->';
    const doc = `1. Proud?  \n   What ${marker}would you celebrate?\n2. Next\n`;
    const view = new EditorView({
      state: state(doc, false, [commentLayer()]),
      parent: document.body,
    });
    const from = doc.indexOf('What') + 2;
    view.dispatch({ selection: { anchor: from, head: doc.indexOf(marker) + 10 } });
    expect(continueListItem(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    view.destroy();
  });
  it('wins over the other Enter commands in the keymap', () => {
    const view = new EditorView({ state: state(ITEMS), parent: document.body });
    view.dispatch({ selection: { anchor: ITEMS.indexOf('celebrate?') + 10 } });
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(view.state.doc.toString()).toContain('celebrate?\n2. \n3. What');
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

describe('extra blank lines in a list', () => {
  const linesOf = (doc: string, anchor = 0, opened = false) => {
    const v = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [markdown({ base: markdownLanguage }), blockGapNav()],
      }),
    });
    v.dispatch({
      selection: { anchor },
      effects: opened ? markOpenLine.of({ afterBreak: true }) : [],
    });
    const n = v.contentDOM.querySelectorAll('.cm-line').length;
    v.destroy();
    return n;
  };
  it('draw as one, until the caret is among them', () => {
    const doc = '- one\n\n\n\n- two';
    expect(linesOf(doc)).toBe(3);
    expect(linesOf(doc, 7)).toBe(5);
    expect(linesOf('- one\n\n- two')).toBe(3);
  });
  it('leave a gap below a line a key just opened', () => {
    expect(linesOf('- one  \n\n\n- two', 8, true)).toBe(4);
    expect(linesOf('- one  \n\n\n\n- two', 8, true)).toBe(4);
  });
  it('stay in code, where they are text', () => {
    expect(linesOf('- one\n\n  ```\n  a\n\n\n  b\n  ```')).toBe(8);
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
  /** The document after the caret, put on an existing blank line, leaves it. */
  function pass(doc: string, at: number, to = 0) {
    const s = state(doc).update({ selection: { anchor: at } }).state;
    return s.update({ selection: { anchor: to }, userEvent: 'select' }).state.doc.toString();
  }
  const enter = (v: EditorView) => enterKey(v) || insertParagraphBreak(v);
  const shiftEnter = (v: EditorView) => insertLineBreak(v) || enter(v);
  const moveTo = (to: number) => (v: EditorView) =>
    v.dispatch({ selection: { anchor: to }, userEvent: 'select' });
  /**
   * Presses `key` with the caret at `at`, runs `then` (what the reader does
   * next), and returns the document. The key must change it.
   */
  function press(
    doc: string,
    at: number,
    key: (v: EditorView) => boolean,
    then: (v: EditorView) => void,
    keep = false,
  ) {
    const view = new EditorView({
      state: state(doc, keep, [commentLayer(), history()]),
      parent: document.body,
    });
    view.dispatch({ selection: { anchor: at } });
    expect(key(view)).toBe(true);
    expect(view.state.doc.toString()).not.toBe(doc);
    then(view);
    const out = view.state.doc.toString();
    view.destroy();
    return out;
  }

  it('is only a line a key opened', () => {
    expect(openLine(opened('One.\n\n\n\nTwo.\n', 6))?.afterBreak).toBe(false);
    expect(openLine(opened('One.  \n\n\nTwo.\n', 7, true))?.afterBreak).toBe(true);
    // The same blank lines, already in the file.
    const s = state('One.\n\n\n\nTwo.\n').update({ selection: { anchor: 6 } }).state;
    expect(openLine(s)).toBeNull();
  });

  it('puts back exactly what was there when the caret leaves it empty', () => {
    const doc = 'One.\n\nTwo.\n';
    expect(press(doc, 4, enter, moveTo(0))).toBe(doc);
    expect(press(doc, 4, enter, (v) => moveTo(v.state.doc.length)(v))).toBe(doc);
    expect(press(doc, 4, enter, tidyOpenLine)).toBe(doc);
    // Above the first block.
    expect(press('# Title\n', 2, enter, moveTo(7))).toBe('# Title\n');
  });

  it("keeps the file's own ending", () => {
    expect(press('Alpha\n', 5, enter, moveTo(0))).toBe('Alpha\n');
    expect(press('Alpha', 5, enter, moveTo(0))).toBe('Alpha');
    expect(press('Alpha\n\n\n', 5, enter, moveTo(0))).toBe('Alpha\n\n\n');
  });

  it('takes away only the line break Shift+Enter added', () => {
    expect(press('One.\n\nTwo.\n', 4, shiftEnter, tidyOpenLine)).toBe('One.\n\nTwo.\n');
    expect(press('- one\n- two\n', 5, shiftEnter, moveTo(0))).toBe('- one\n- two\n');
    // A hard break that was already there stays.
    expect(press('Alpha  \nBeta\n', 7, shiftEnter, tidyOpenLine)).toBe('Alpha  \nBeta\n');
    // So does a quote, prefix and all.
    expect(press('> Alpha\n', 7, shiftEnter, tidyOpenLine)).toBe('> Alpha\n');
  });

  it('never touches blank lines that were already in the file', () => {
    const code = '```sh\ndocker run \\\n\n  --rm\n```\n';
    expect(pass(code, code.indexOf('\n\n') + 1)).toBe(code);
    expect(pass('- one  \n\n- two\n', 8)).toBe('- one  \n\n- two\n');
    expect(pass('One.\n\n\n\nTwo.\n', 6)).toBe('One.\n\n\n\nTwo.\n');
  });

  it('keeps a backslash ending the paragraph above, which is its text', () => {
    const doc = 'C:\\temp\\\n\nNext.\n';
    expect(press(doc, 8, enter, moveTo(0))).toBe(doc);
  });

  it('stays once typed in, and goes again once that is deleted', () => {
    const typed = press('One.\n\nTwo.\n', 4, enter, (v) => {
      v.dispatch({
        changes: { from: v.state.selection.main.head, insert: 'a' },
        userEvent: 'input.type',
      });
      moveTo(0)(v);
    });
    expect(typed).toBe('One.\n\na\n\nTwo.\n');
    const cleared = press('One.\n\nTwo.\n', 4, enter, (v) => {
      const at = v.state.selection.main.head;
      v.dispatch({ changes: { from: at, insert: 'ab' }, userEvent: 'input.type' });
      v.dispatch({ changes: { from: at, to: at + 2 }, userEvent: 'delete.backward' });
      moveTo(0)(v);
    });
    expect(cleared).toBe('One.\n\nTwo.\n');
  });

  it('stays when the document changed elsewhere since', () => {
    const out = press('One.\n\nTwo.\n', 4, enter, (v) => {
      v.dispatch({ changes: { from: 0, insert: 'X' } });
      tidyOpenLine(v);
    });
    expect(out).toBe('XOne.\n\n\n\nTwo.\n');
  });

  it('puts a comment it moved back on its passage', () => {
    const marker =
      '<!-- @comment{"id":"a","text":"t","author":"U","timestamp":"2026-01-01T00:00:00.000Z","anchor":"Alpha\\n\\nBeta"} -->';
    const doc = `${marker}Alpha\n\nBeta\n\nAlpha\n\n\n\nBeta\n`;
    const at = marker.length + 5;
    expect(press(doc, at, enter, moveTo(marker.length))).toBe(doc);
    expect(press(doc, at, enter, tidyOpenLine)).toBe(doc);
  });

  it('is tidied after a redo too', () => {
    expect(
      press('Alpha\n', 5, enter, (v) => {
        undo(v);
        redo(v);
        expect(v.state.doc.toString()).toBe('Alpha\n\n\n');
        tidyOpenLine(v);
      }),
    ).toBe('Alpha\n');
    // With a block below, where the key writes past the line it opens.
    const between = 'One.\n\nTwo.\n';
    expect(
      press(between, 4, enter, (v) => {
        undo(v);
        redo(v);
        expect(v.state.doc.toString()).not.toBe(between);
        tidyOpenLine(v);
      }),
    ).toBe(between);
  });

  it('leaves a line that holds text, even one the key carried there', () => {
    let after = '';
    const keep = (v: EditorView) => {
      after = v.state.doc.toString();
      tidyOpenLine(v);
    };
    // Enter and Shift+Enter in the middle of a paragraph.
    expect(press('Alpha beta\n', 6, enter, keep)).toBe(after);
    expect(after).toContain('\nbeta');
    expect(press('Alpha beta\n', 6, shiftEnter, keep)).toBe(after);
    expect(after).toContain('\nbeta');
    // A redo that replays the key together with the typing grouped with it.
    const redone = press('Alpha', 5, enter, (v) => {
      v.dispatch({
        changes: { from: v.state.selection.main.head, insert: 'x' },
        selection: { anchor: v.state.selection.main.head + 1 },
        userEvent: 'input.type',
      });
      undo(v);
      expect(v.state.doc.toString()).toBe('Alpha');
      redo(v);
      tidyOpenLine(v);
    });
    expect(redone).toBe('Alpha\n\nx');
  });

  it('puts the caret back where it was when nothing is above', () => {
    let caret = -1;
    const out = press('# Title\n', 2, enter, (v) => {
      expect(deleteEmptyLine(false)(v)).toBe(true);
      caret = v.state.selection.main.head;
    });
    expect(out).toBe('# Title\n');
    expect(caret).toBe(2);
  });

  it('is not recorded by a redo that replays typing too', () => {
    const out = press('> Alpha\n', 7, shiftEnter, (v) => {
      const at = v.state.selection.main.head;
      v.dispatch({
        changes: { from: at, insert: '    >' },
        selection: { anchor: at + 5 },
        userEvent: 'input.type',
      });
      undo(v);
      redo(v);
      tidyOpenLine(v);
    });
    expect(out).toBe('> Alpha  \n>     >\n');
  });

  it('is tidied once typing a redo brought back with it is deleted (#365)', () => {
    for (const [key, doc] of [
      [shiftEnter, 'Alpha'],
      [enter, 'Alpha'],
      [enter, 'Alpha\n\nBeta\n'],
      [shiftEnter, '> Alpha\n'],
    ] as const) {
      const out = press(doc, doc.indexOf('Alpha') + 5, key, (v) => {
        const at = v.state.selection.main.head;
        v.dispatch({
          changes: { from: at, insert: 'x' },
          selection: { anchor: at + 1 },
          userEvent: 'input.type',
        });
        undo(v);
        expect(v.state.doc.toString()).toBe(doc);
        redo(v);
        v.dispatch({
          changes: { from: at, to: at + 1 },
          selection: { anchor: at },
          userEvent: 'delete.backward',
        });
        moveTo(0)(v);
      });
      expect(out).toBe(doc);
    }
  });

  it('is not recorded by the undo of the key itself', () => {
    // The key was pressed at the top, so its line starts where the title does.
    press('# Title\n', 2, enter, (v) => {
      undo(v);
      expect(v.state.doc.toString()).toBe('# Title\n');
      expect(v.state.field(openLineField)).toBeNull();
    });
  });

  it("keeps a line holding a > that was text, not the quote's mark (#365)", () => {
    let after = '';
    const out = press('> Alpha    >\n', 7, shiftEnter, (v) => {
      after = v.state.doc.toString();
      moveTo(0)(v);
    });
    expect(after).toMatch(/^> Alpha {2}\n> .*>\n$/);
    expect(out).toBe(after);
  });

  it('takes the caret before the key from the key, not from the redo', () => {
    let caret = -1;
    const out = press('Alpha\n', 5, enter, (v) => {
      undo(v);
      v.dispatch({ selection: { anchor: 2 } });
      redo(v);
      expect(deleteEmptyLine(false)(v)).toBe(true);
      caret = v.state.selection.main.head;
    });
    expect(out).toBe('Alpha\n');
    expect(caret).toBe(5);
  });

  it('is not recorded when the key replaced a selection', () => {
    const view = new EditorView({
      state: state('Alpha beta\n', false, [commentLayer(), history()]),
      parent: document.body,
    });
    view.dispatch({ selection: { anchor: 6, head: 10 } });
    expect(shiftEnter(view)).toBe(true);
    const after = view.state.doc.toString();
    tidyOpenLine(view);
    expect(view.state.doc.toString()).toBe(after);
    expect(after).not.toContain('beta');
    view.destroy();
  });

  it('tidies again after an undo brings back the line it tidied', () => {
    const out = press('Alpha', 5, shiftEnter, (v) => {
      moveTo(0)(v);
      expect(v.state.doc.toString()).toBe('Alpha');
      undo(v);
      expect(v.state.doc.toString()).not.toBe('Alpha');
      moveTo(0)(v);
    });
    expect(out).toBe('Alpha');
  });

  it('goes with one Backspace the way it came', () => {
    let caret = -1;
    const out = press('Alpha\n\n\n', 5, enter, (v) => {
      expect(deleteEmptyLine(false)(v)).toBe(true);
      caret = v.state.selection.main.head;
    });
    expect(out).toBe('Alpha\n\n\n');
    expect(caret).toBe(5);
  });
});

describe('Backspace and Delete across blocks', () => {
  function join(doc: string, at: number, forward: boolean) {
    const view = new EditorView({ state: state(doc), parent: document.body });
    view.dispatch({ selection: { anchor: at } });
    const ran = joinAcrossGap(forward)(view);
    const out = view.state.doc.toString();
    view.destroy();
    return { ran, doc: out };
  }

  it('leaves frontmatter closed', () => {
    for (const doc of ['+++\ntitle = "Demo"\n+++\n\nBody\n', '---\ntitle: x\n---\n\nBody\n'])
      expect(join(doc, doc.indexOf('Body'), false)).toEqual({ ran: true, doc });
    // Inside it, the editor's own keys, but never onto a delimiter line.
    const fm = '---\na: 1\nb: 2\n---\n\nBody\n';
    expect(join(fm, 3, true)).toEqual({ ran: true, doc: fm });
    expect(join(fm, fm.indexOf('b: 2') - 1, true).ran).toBe(false);
    expect(join(fm, fm.indexOf('b: 2') + 4, true)).toEqual({ ran: true, doc: fm });
    expect(join(fm, fm.indexOf('---', 3), false)).toEqual({ ran: true, doc: fm });
    // Nor the spaces on a blank line beside one (#366).
    const spaces = '---\n  \na: 1\n  \n---\n\nBody\n';
    expect(join(spaces, spaces.indexOf('\n---', 4), true)).toEqual({ ran: true, doc: spaces });
    expect(join(spaces, 4, false)).toEqual({ ran: true, doc: spaces });
    expect(join(spaces, spaces.indexOf('\n---', 4) - 2, false).ran).toBe(false);
    const below = '---\na: 1\n---\n\n  \nBody\n';
    expect(join(below, below.indexOf('  \n'), false).ran).toBe(false);
    // An empty one goes, and leaves the delimiter where it was.
    const empty = '---\na: 1\n\n---\n\nBody\n';
    expect(join(empty, empty.indexOf('\n---', 4), true).ran).toBe(false);
  });

  it('keeps the rest of a list a list', () => {
    expect(join('Alpha\n\n1. first\n2. second\n', 5, true).doc).toBe('Alphafirst\n\n2. second\n');
    expect(join('Alpha\n\n- one\n- two\n', 5, true).doc).toBe('Alphaone\n\n- two\n');
    expect(join('Alpha\n\n- one\n\n- two\n', 5, true).doc).toBe('Alphaone\n\n- two\n');
    expect(join('Alpha\n\n- one\n', 5, true).doc).toBe('Alphaone\n');
  });

  it('leaves code inside a list or quote alone', () => {
    for (const doc of [
      'Alpha\n\n1. ~~~\n   code\n   ~~~\n2. second\n',
      'Alpha\n\n> ```\n> code\n> ```\n',
      'Alpha\n\n1.  ~~~\n    code\n    ~~~\n2. second\n',
    ])
      expect(join(doc, 5, true)).toEqual({ ran: true, doc });
    const after = '- item\n\n  ```\n  code\n  ```\n\nBody\n';
    expect(join(after, after.indexOf('Body'), false)).toEqual({ ran: true, doc: after });
  });

  it('treats blocks that touch like blocks with a blank line between', () => {
    const fence = '# Title\n```\ncode\n```\n';
    expect(join(fence, 7, true)).toEqual({ ran: true, doc: fence });
    const after = '```\ncode\n```\nBody\n';
    expect(join(after, after.indexOf('Body'), false)).toEqual({ ran: true, doc: after });
    expect(join('# Title\nBody\n', 7, true).doc).toBe('# TitleBody\n');
    // An indented fence starts past its indent.
    const indented = '# Title\n  ~~~\ncode\n  ~~~\n';
    expect(join(indented, 7, true)).toEqual({ ran: true, doc: indented });
    // Frontmatter with no blank line after it.
    for (const doc of ['+++\ntitle = "Demo"\n+++\nBody\n', '---\ntitle: x\n---\nBody\n'])
      expect(join(doc, doc.indexOf('Body'), false)).toEqual({ ran: true, doc });
    // A heading indented by up to three spaces gives up its marker too.
    expect(join('Alpha\n\n  ## Head\n', 5, true).doc).toBe('AlphaHead\n');
    // Lines of one paragraph are the editor's own business.
    expect(join('one\ntwo\n', 3, true).ran).toBe(false);
  });

  it('strips only the marker a heading has, never its text', () => {
    expect(join('Alpha\n\n## 1. Introduction\n', 5, true).doc).toBe('Alpha1. Introduction\n');
    expect(join('Alpha\n\n  ## 1. Introduction\n', 5, true).doc).toBe('Alpha1. Introduction\n');
    expect(join('Alpha\n\n- ## Head\n', 5, true).doc).toBe('AlphaHead\n');
    // A rule inside a quote is still a rule.
    const rule = 'Alpha\n\n> - - -\n';
    expect(join(rule, 5, true)).toEqual({ ran: true, doc: rule });
  });

  it('leaves a fence inside a quote whole when a line of the quote touches it', () => {
    const doc = '> Example:\n> ```\n> echo ok\n> ```\n> After\n';
    const close = doc.indexOf('> After') - 1;
    expect(join(doc, close, true)).toEqual({ ran: true, doc });
    // Inside the one code block, the editor's own keys.
    expect(join(doc, doc.indexOf('echo ok') + 7, true).ran).toBe(false);
  });

  it("lets the caret sit before a numbered heading's number", () => {
    const s = state('## 1. Intro\n').update({
      selection: { anchor: 3 },
      userEvent: 'select',
    }).state;
    expect(s.selection.main.head).toBe(3);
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
