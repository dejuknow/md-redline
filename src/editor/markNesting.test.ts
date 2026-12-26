// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { blockWidgets } from './blockWidgets';
import { commentLayer } from './comments';
import { openLineField, richMarkdown } from './richMarkdown';
import { ON_LINK } from './markNesting';

const on = (anchor: string, id = 'c1') =>
  `<!-- @comment{"id":"${id}","anchor":"${anchor}","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->`;

/** The first line's chips and highlights, as `(chip)` and `[highlight]`. */
function drawn(doc: string, change?: (view: EditorView) => void): string {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: `${doc}\n\nend`,
      selection: EditorSelection.cursor(doc.length + 2),
      extensions: [
        openLineField,
        markdown({ base: markdownLanguage }),
        richMarkdown(),
        blockWidgets(),
        commentLayer(),
      ],
    }),
  });
  try {
    change?.(view);
    const say = (node: Node): string => {
      const text = node.hasChildNodes()
        ? [...node.childNodes].map(say).join('')
        : (node.textContent ?? '');
      if (!(node instanceof HTMLElement)) return text;
      if (node.matches('mark')) return `[${text}]${node.matches(`.${ON_LINK}`) ? 'L' : ''}`;
      if (node.matches('kbd')) return `{${text}}`;
      return node.matches('.cm-md-inline-code') ? `(${text})` : text;
    };
    return say(view.contentDOM.querySelector('.cm-line')!);
  } finally {
    view.destroy();
  }
}

describe('a highlight on inline code', () => {
  it.each([
    ['is inside a chip it is alone on', `A ${on('b c')}\`b c\` d`, 'A ([b c]) d'],
    ['is around a chip and words beside it', `A ${on('b c d')}b \`c\` d e`, 'A [b (c) d] e'],
    ['is around a chip it starts with', `A ${on('b c')}\`b\` c d`, 'A [(b) c] d'],
    ['is in two where it ends in a chip', `A ${on('b c')}b \`c d\` e`, 'A [b ]([c] d) e'],
    ['is in two where it starts in a chip', `A \`b ${on('c d')}c\` d e`, 'A (b [c])[ d] e'],
    ['is inside a chip it is on part of', `A \`b ${on('c')}c d\` e`, 'A (b [c] d) e'],
    ['is inside a chip in a link', `A ${on('b')}[\`b\`](https://x.example) c`, 'A ([b]) c'],
    ['is inside each of two chips it ends in', `\`a ${on('b c')}b\` \`c d\``, '(a [b])[ ]([c] d)'],
    ['is around a chip and a star beside it', `A ${on('b*')}\`b\`* c`, 'A [(b)*] c'],
    ['is around a chip in brackets', `A ${on('[b]')}[\`b\`] c`, 'A [[(b)]] c'],
    [
      'takes no comment left as code for hidden',
      `A \`<!-- @comment{"id":"x"} -->${on('b c')}b\` c d`,
      'A (<!-- @comment{"id":"x"} -->[b])[ c] d',
    ],
    ['is inside a chip that ends a paragraph', `A ${on('b\\n\\nc')}\`b\`\n\nc d`, 'A ([b])'],
    ['is inside a chip written as HTML', `A <kbd>b ${on('c')}c</kbd> d`, 'A {b [c]} d'],
    ['is around a chip its marker is in', `A \`${on('b c')}b\` c d`, 'A [(b) c] d'],
    [
      'is inside a chip in a link to an address in brackets',
      `A [${on('b')}\`b\`](https://x.example/a_(c)) d`,
      'A ([b]) d',
    ],
  ])('%s', (_, doc, want) => {
    expect(drawn(doc)).toBe(want);
  });

  it('goes inside once the text it is on becomes code', () => {
    const doc = `A ${on('b c')}b c d`;
    const at = doc.indexOf('b c d');
    expect(drawn(doc)).toBe('A [b c] d');
    expect(
      drawn(doc, (view) =>
        view.dispatch({
          changes: [
            { from: at, insert: '`' },
            { from: at + 3, insert: '`' },
          ],
        }),
      ),
    ).toBe('A ([b c]) d');
  });
});

describe('a highlight on a link', () => {
  it.each([
    ['on all of it', `A ${on('b c')}[b c](https://x.example) d`, 'A [b c]L d'],
    ['on part of it', `A [b ${on('c')}c d](https://x.example) e`, 'A b [c]L d e'],
    ['and words beside it', `A ${on('b c')}[b](https://x.example) c d`, 'A [b c] d'],
  ])('says whether it is on the link alone: %s', (_, doc, want) => {
    expect(drawn(doc)).toBe(want);
  });
});
