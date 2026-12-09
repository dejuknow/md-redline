import { describe, it, expect } from 'vitest';
import { cellEdit, cellEditableInPlace, cellText, parseTableSource } from './tableCells';
import { markerText } from './comments';

const MARKER = '<!-- @comment{"id":"c1","anchor":"hashed password","text":"t"} -->';
const RAW = `Core records and ${MARKER}hashed password`;

function apply(raw: string, edit: { from: number; to: number; insert: string } | null) {
  if (!edit) return raw;
  return raw.slice(0, edit.from) + edit.insert + raw.slice(edit.to);
}

describe('cellText', () => {
  it('leaves comment markers out and unescapes pipes', () => {
    expect(cellText(RAW).text).toBe('Core records and hashed password');
    expect(cellText('a \\| b').text).toBe('a | b');
  });

  it('maps a position at a marker to both of its sides', () => {
    const ct = cellText(RAW);
    const at = 'Core records and '.length;
    expect(ct.before[at]).toBe(at);
    expect(ct.after[at]).toBe(at + MARKER.length);
  });
});

describe('cellEdit', () => {
  it('returns null when the text is unchanged, padding aside', () => {
    expect(cellEdit(RAW, 'Core records and hashed password ')).toBeNull();
  });

  it('writes only the changed stretch, keeping the marker', () => {
    const typed = 'Core records and hashed password (bcrypt)';
    expect(apply(RAW, cellEdit(RAW, typed))).toBe(`${RAW} (bcrypt)`);
  });

  it('puts text typed where a marker sits before the marker', () => {
    const typed = 'Core records and the hashed password';
    expect(apply(RAW, cellEdit(RAW, typed))).toBe(`Core records and the ${MARKER}hashed password`);
  });

  it('edits inside the anchored words after the marker', () => {
    const typed = 'Core records and hashedX password';
    expect(apply(RAW, cellEdit(RAW, typed))).toBe(`Core records and ${MARKER}hashedX password`);
  });

  it('keeps a marker at the edge of a deletion', () => {
    const typed = 'Core records andhashed password';
    expect(apply(RAW, cellEdit(RAW, typed))).toBe(`Core records and${MARKER}hashed password`);
  });

  it('escapes a typed pipe and turns a line break into a space', () => {
    expect(apply('a', cellEdit('a', 'a | b'))).toBe('a \\| b');
    expect(apply('a', cellEdit('a', 'a\nb'))).toBe('a b');
  });

  it('keeps a backslash from escaping the pipe that closes a compact cell', () => {
    expect(apply('A', cellEdit('A', 'A\\'))).toBe('A\\ ');
  });

  it('never turns an escaped pipe into a cell separator', () => {
    // The field shows `a|b` for `a\|b`; a backslash typed before the pipe
    // cannot be written without splitting the cell, so nothing is.
    expect(cellEdit('a\\|b', 'a\\|b')).toBeNull();
    const out = apply('a\\|b', cellEdit('a\\|b', 'ax|b'));
    expect(out).toBe('ax\\|b');
  });

  it('writes into an empty cell', () => {
    expect(apply('', cellEdit('', 'new'))).toBe('new');
  });
});

describe('cellEditableInPlace', () => {
  it('takes a cell with a comment marker but not one with other HTML', () => {
    expect(cellEditableInPlace(RAW)).toBe(true);
    expect(cellEditableInPlace('a <br> b')).toBe(false);
  });
});

describe('parseTableSource', () => {
  it('splits rows on unescaped pipes and skips the delimiter row', () => {
    expect(parseTableSource('| a | b \\| c |\n|---|---|\n| 1 | 2 |')).toEqual([
      ['a', 'b \\| c'],
      ['1', '2'],
    ]);
  });
});

describe('parseTableSource with a comment', () => {
  it('keeps a marker whole when its text holds a pipe', () => {
    const marker = '<!-- @comment{"id":"x","text":"a | b"} -->';
    expect(parseTableSource(`| A | B |\n|---|---|\n| a | ${marker}b |`)[1]).toEqual([
      'a',
      `${marker}b`,
    ]);
  });
});

describe('markerText', () => {
  it('escapes pipes, so a marker in a table row cannot split its cell', () => {
    const text = markerText({ id: 'c1', contextBefore: '| a | b' });
    expect(text).not.toContain('|');
    expect(JSON.parse(text.slice('<!-- @comment'.length, -' -->'.length)).contextBefore).toBe(
      '| a | b',
    );
  });
});
