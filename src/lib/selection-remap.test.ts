import { describe, it, expect } from 'vitest';
import { remapSelection } from './selection-remap';

/** A selection on `text` in `page`, read the way the selection resolver reads one. */
function selectOn(page: string, text: string, occurrence = 0) {
  let offset = -1;
  for (let i = 0; i <= occurrence; i++) offset = page.indexOf(text, offset + 1);
  if (offset < 0) throw new Error(`no "${text}" in page`);
  return {
    text,
    offset,
    contextBefore: page.slice(Math.max(0, offset - 40), offset),
    contextAfter: page.slice(offset + text.length, offset + text.length + 40),
  };
}

const PAGE = [
  'Intro',
  'The opening paragraph sets the scene for everything that follows below.',
  'Middle',
  'Checking: customer focus and commercial orientation, probed multiple times.',
  'Answer',
  'The closing paragraph wraps up what the reader needs to remember here.',
].join('\n');

/** Where `sel` should land on `next`: the same words, the context read there. */
function expectedOn(next: string, text: string, occurrence = 0) {
  return selectOn(next, text, occurrence);
}

describe('remapSelection', () => {
  it('keeps the selection when the page did not change', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    expect(remapSelection(sel, PAGE, PAGE)).toEqual(sel);
  });

  it('keeps the offset when the edit is after the selection', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    const next = PAGE.replace('wraps up', 'sums up, briefly,');
    expect(remapSelection(sel, PAGE, next)).toEqual(expectedOn(next, 'commercial orientation'));
  });

  it('moves the offset by what an edit before the selection added', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    const next = PAGE.replace('sets the scene', 'sets the whole scene, at length,');
    expect(remapSelection(sel, PAGE, next)).toEqual(expectedOn(next, 'commercial orientation'));
  });

  it('moves the offset by what an edit before the selection removed', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    const next = PAGE.replace('Intro\n', '');
    expect(remapSelection(sel, PAGE, next)).toEqual(expectedOn(next, 'commercial orientation'));
  });

  it('reads the context again when an edit changed it', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    const next = PAGE.replace('customer focus and', 'client focus, and');
    const moved = remapSelection(sel, PAGE, next);
    expect(moved).toEqual(expectedOn(next, 'commercial orientation'));
    expect(moved?.contextBefore).toContain('client focus, and ');
  });

  it('follows edits on both sides of the selection', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    const next = PAGE.replace('Intro', 'Introduction, rewritten').replace('wraps up', 'sums up');
    expect(remapSelection(sel, PAGE, next)).toEqual(expectedOn(next, 'commercial orientation'));
  });

  it('follows one edit within its own line', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    const next = PAGE.replace('Checking:', 'Checked:');
    expect(remapSelection(sel, PAGE, next)).toEqual(expectedOn(next, 'commercial orientation'));
  });

  it('gives up on edits on both sides of the selection within its own line', () => {
    // With another edit elsewhere, the line is diffed whole: a paragraph
    // rewritten around the words is not followed into.
    const sel = selectOn(PAGE, 'commercial orientation');
    const next = PAGE.replace('Intro', 'Intro!')
      .replace('Checking:', 'Checked:')
      .replace('probed', 'asked about');
    expect(remapSelection(sel, PAGE, next)).toBeNull();
  });

  it('follows edits on both sides when lines were added and removed', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    const lines = PAGE.split('\n');
    const next = ['New heading', 'A brand new line.', ...lines.slice(2, 5), 'Tail.'].join('\n');
    expect(remapSelection(sel, PAGE, next)).toEqual(expectedOn(next, 'commercial orientation'));
  });

  it('gives up when the edit changes the selected words', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    const next = PAGE.replace('commercial orientation', 'commercial focus');
    expect(remapSelection(sel, PAGE, next)).toBeNull();
  });

  it('gives up when an edit touches the start of the selected words', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    expect(
      remapSelection(sel, PAGE, PAGE.replace('and commercial', 'and noncommercial')),
    ).toBeNull();
    expect(remapSelection(sel, PAGE, PAGE.replace('and commercial', 'andcommercial'))).toBeNull();
  });

  it('gives up when an edit touches the end of the selected words', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    expect(remapSelection(sel, PAGE, PAGE.replace('orientation,', 'orientations,'))).toBeNull();
  });

  it('gives up when edits on both sides reach into the selected words', () => {
    const sel = selectOn(PAGE, 'commercial orientation');
    const next = PAGE.replace('Intro', 'Intro!').replace('commercial', 'business');
    expect(remapSelection(sel, PAGE, next)).toBeNull();
  });

  it('gives up when a line is inserted inside a selection across lines', () => {
    const sel = selectOn(PAGE, 'below.\nMiddle\nChecking');
    const next = PAGE.replace('Intro', 'Intro!')
      .replace('below.\nMiddle', 'below.\nInserted\nMiddle')
      .replace('remember here', 'keep');
    expect(remapSelection(sel, PAGE, next)).toBeNull();
  });

  it('gives up when the offset does not line up with the context on the old page', () => {
    const sel = { ...selectOn(PAGE, 'commercial orientation') };
    sel.offset += 3;
    expect(remapSelection(sel, PAGE, PAGE + ' more')).toBeNull();
  });

  it('never takes a copy under another heading for words whose own copy was deleted', () => {
    // The line diff may keep either of two identical lines; the context the
    // selection was read with settles it.
    const page = [
      'Alpha section',
      'Same words here.',
      'Beta section',
      'Same words here.',
      'End',
    ].join('\n');
    const sel = selectOn(page, 'words', 0);
    const next = ['Beta section, renamed', 'Same words here.', 'End'].join('\n');
    expect(remapSelection(sel, page, next)).toBeNull();
  });

  it('never takes an identical paragraph for the one whose copy was deleted', () => {
    // The copies share more than the context on each side, so the context
    // alone cannot tell them apart.
    const para =
      'A paragraph long enough to fill the context, with the target phrase inside it, and more words after.';
    const page = ['Alpha', para, 'Beta', para, 'End'].join('\n');
    const sel = selectOn(page, 'target phrase', 0);
    const next = ['Beta revised', para, 'End'].join('\n');
    expect(remapSelection(sel, page, next)).toBeNull();
  });

  it('follows repeated words when the context they were read with came through', () => {
    const page = [
      'Alpha section, long enough for forty characters',
      'Same words here.',
      'Beta section, long enough for forty characters',
      'Same words here.',
      'End',
    ].join('\n');
    const sel = selectOn(page, 'words', 1);
    const next = page.replace('Alpha section', 'Alpha section, renamed');
    expect(remapSelection(sel, page, next)).toEqual(selectOn(next, 'words', 1));
  });

  it('gives up on repeated words when an edit reaches their context', () => {
    const page = ['Plan', 'First body.', 'Plan', 'Second body.'].join('\n');
    const sel = selectOn(page, 'Plan', 1);
    const next = page.replace('First body.', 'First body, edited.');
    expect(remapSelection(sel, page, next)).toBeNull();
  });

  it('never lands on a surviving copy of words whose own copy was deleted', () => {
    // Two identical paragraphs under different headings; the reader selected
    // in the first and the agent deleted it. The copy that survives is the
    // second one, which the diff keeps as itself.
    const page = ['First', 'Same words here.', 'Second', 'Same words here.'].join('\n');
    const sel = selectOn(page, 'words', 0);
    const next = ['First', 'Second', 'Same words here.'].join('\n');
    expect(remapSelection(sel, page, next)).toBeNull();
  });
});
