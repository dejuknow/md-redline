import { describe, expect, it } from 'vitest';
import { addReply, insertComment, resolveComment } from '../src/lib/comment-parser';
import { textRevOf } from './reader-edits';

const DOC = '# Plan\n\nShip in Q2.\n\n- one\n- two\n';

describe('textRevOf', () => {
  it('is the same with and without comments, replies and a resolved thread', () => {
    const commented = insertComment(DOC, 'Q2', 'Too soon?', 'Dana');
    const id = /"id":"([^"]+)"/.exec(commented)![1];
    const replied = addReply(commented, id, 'Agreed', 'Dana');
    const resolved = resolveComment(replied, id);
    expect(commented).not.toBe(DOC);
    for (const raw of [commented, replied, resolved]) expect(textRevOf(raw)).toBe(textRevOf(DOC));
  });

  it('is the same for a marker on a line of its own', () => {
    const marker = '<!-- @comment{"id":"c1","anchor":"Ship","text":"t","author":"a"} -->';
    expect(textRevOf(DOC.replace('Ship', `${marker}\nShip`))).toBe(textRevOf(DOC));
  });

  it('is the same when a comment had to end the last line to get one of its own', () => {
    const stub = '---\nname: stub\n---';
    const commented = insertComment(stub, 'stub', 'Flesh this out', 'Dana');
    expect(commented.startsWith(`${stub}\n`)).toBe(true);
    expect(textRevOf(commented)).toBe(textRevOf(stub));
    expect(textRevOf(`${stub}\nMore\n`)).not.toBe(textRevOf(stub));
  });

  it('ignores line endings but not words', () => {
    expect(textRevOf(DOC.replace(/\n/g, '\r\n'))).toBe(textRevOf(DOC));
    expect(textRevOf(DOC.replace('Q2', 'Q3'))).not.toBe(textRevOf(DOC));
  });

  it('counts a marker quoted in a code block as text', () => {
    const fence = (m: string) => `${DOC}\n\`\`\`\n${m}\n\`\`\`\n`;
    const marker = '<!-- @comment{"id":"c1","anchor":"x","text":"t","author":"a"} -->';
    expect(textRevOf(fence(marker))).not.toBe(textRevOf(fence('')));
  });
});
