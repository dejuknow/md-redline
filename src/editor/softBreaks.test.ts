// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import {
  keepMarkerLinesInParagraphs,
  softBreakRanges,
  insertParagraphBreak,
  softBreaks,
} from './softBreaks';
import { richContext } from './blockWidgets';

const support = markdown({ base: markdownLanguage });
keepMarkerLinesInParagraphs(support.language);

const MARKER =
  '<!-- @comment{"id":"a","text":"t","author":"U","timestamp":"2026-01-01T00:00:00.000Z","anchor":"x"} -->';

function state(doc: string, keepLineBreaks = false) {
  const s = EditorState.create({
    doc,
    extensions: [support, richContext.of({ keepLineBreaks }), softBreaks()],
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
  it('still reads a marker on its own line, and other HTML, as blocks', () => {
    expect(paragraphs(`Text\n${MARKER}\n- item\n`)).toEqual(['Text', 'item']);
    expect(paragraphs('Text\n<div>\nraw\n</div>\n')).toEqual(['Text']);
  });
});

describe('Enter in a paragraph', () => {
  function enter(doc: string, at: number, keep = false) {
    const view = new EditorView({ state: state(doc, keep), parent: document.body });
    view.dispatch({ selection: { anchor: at } });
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
});
