import { describe, expect, it } from 'vitest';
import { locateDraft } from './drafts';

const sel = (text: string, offset = 0, contextBefore = '', contextAfter = '') => ({
  text,
  offset,
  contextBefore,
  contextAfter,
});

describe('locateDraft', () => {
  it('finds plain words', () => {
    const doc = 'One two three.\n';
    const span = locateDraft(doc, sel('two', 4));
    expect(span && doc.slice(span.from, span.to)).toBe('two');
  });

  it('picks the occurrence at the selection offset', () => {
    const doc = 'alpha beta\n\nalpha gamma\n';
    const span = locateDraft(doc, sel('alpha', 11, 'beta\n\n', ' gamma'));
    expect(span?.from).toBe(12);
  });

  it('skips comment markers before the words', () => {
    const doc =
      'Hi <!-- @comment{"id":"c1","anchor":"Hi","text":"x","author":"U","timestamp":"t"} --> there you.\n';
    const span = locateDraft(doc, sel('there', 3));
    expect(span && doc.slice(span.from, span.to)).toBe('there');
  });

  it('covers inline formatting inside the words', () => {
    const doc = 'Say **bold** move now.\n';
    const span = locateDraft(doc, sel('bold move', 4));
    expect(span && doc.slice(span.from, span.to)).toBe('bold** move');
  });

  it('spans list items stored without their bullets', () => {
    const doc = '- first item\n- second item\n';
    const span = locateDraft(doc, sel('first item\nsecond item', 0));
    expect(span && doc.slice(span.from, span.to)).toBe('first item\n- second item');
  });

  it('returns null when a later line of the words is only found far away', () => {
    const doc = '- Step one\n- Changed\n\nUnrelated words.\n\nStep two again\n';
    expect(locateDraft(doc, sel('Step one\nStep two', 2))).toBeNull();
  });

  it('returns null for words the document does not have', () => {
    expect(locateDraft('Nothing here.\n', sel('absent', 0))).toBeNull();
  });
});
