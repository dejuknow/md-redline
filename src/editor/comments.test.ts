// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, Text } from '@codemirror/state';
import { history, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  commentGuards,
  commentLayer,
  markersIn,
  markerRanges,
  commentAnchorRanges,
  anchorRange,
  gluedMarkerMoves,
  moveGluedMarkers,
} from './comments';
import { externalSync } from './sync';
import {
  findAnchorSpans,
  findRenderedAnchor,
  getCommentMarkerRanges,
  parseComments,
} from '../lib/comment-parser';

const MARKER =
  '<!-- @comment{"id":"c1","anchor":"used once","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
const DOC = `- Clicking the link\n${MARKER}\n- Each link can only be used once\n\n## Next`;

function state(doc = DOC) {
  return EditorState.create({ doc, extensions: [commentLayer()] });
}

describe('markerRanges', () => {
  it('finds every marker span', () => {
    const r = markerRanges(DOC);
    expect(r).toHaveLength(1);
    expect(DOC.slice(r[0].from, r[0].to)).toBe(MARKER);
  });
});

describe('markers in code', () => {
  const fenced = '```md\nSome ' + MARKER + 'highlighted text.\n```\n';
  const indentedNote = 'A note.\n';
  const incomplete = '<!-- @comment{"id":"x","anchor":"y"} -->';
  const inline = `Write \`${incomplete}\` in a doc.\n`;

  it('markerRanges finds only the markers the parser reads', () => {
    const doc = `${fenced}\n${inline}\nLive ${MARKER}used once\n`;
    const live = doc.lastIndexOf(MARKER);
    expect(markerRanges(doc)).toEqual([{ from: live, to: live + MARKER.length }]);
    expect(markerRanges(doc)).toEqual(
      getCommentMarkerRanges(doc).map((r) => ({ from: r.start, to: r.end })),
    );
  });
  it('shows a marker in a code block or a code span as the text it is', () => {
    const view = new EditorView({
      parent: document.body,
      state: state(`${fenced}\n${inline}\n${indentedNote}`),
    });
    try {
      expect(view.contentDOM.textContent).toContain('Some ' + MARKER + 'highlighted');
      expect(view.contentDOM.textContent).toContain(incomplete);
    } finally {
      view.destroy();
    }
  });
  it('lets a marker in a code block be edited like the rest of the code', () => {
    const at = fenced.indexOf('"id"');
    const s = state(fenced).update({ changes: { from: at, to: at + 1 } }).state;
    expect(s.doc.toString()).toBe(fenced.slice(0, at) + fenced.slice(at + 1));
    const end = fenced.indexOf(' -->') + 4;
    const back = state(fenced).update({
      changes: { from: end - 1, to: end },
      userEvent: 'delete.backward',
    }).state;
    expect(back.doc.toString()).toBe(fenced.slice(0, end - 1) + fenced.slice(end));
  });
  it('keeps the live marker of a comment whose words sit after a code example', () => {
    const doc = `${fenced}\nEach link can ${MARKER}be used once`;
    const at = doc.lastIndexOf(MARKER);
    const s = state(doc).update({ changes: { from: at - 1, to: at + 1 } });
    // A change nibbling the live marker's edge is refused, as before.
    expect(s.state.doc.toString()).toBe(doc);
  });
});

describe('commentAnchorRanges', () => {
  it('locates the anchor text nearest the marker, not the marker position', () => {
    const r = commentAnchorRanges(DOC).get('c1')!;
    expect(DOC.slice(r.from, r.to)).toBe('used once');
  });
  it('prefers the occurrence after the marker on a tie', () => {
    const doc = `used once\n${MARKER}\nused once`;
    const r = commentAnchorRanges(doc).get('c1')!;
    expect(r.from).toBeGreaterThan(doc.indexOf(MARKER));
  });
  it('anchorRange returns null for an unknown id', () => {
    expect(anchorRange(DOC, 'nope')).toBeNull();
  });
});

describe('marker change filter', () => {
  const m = markerRanges(DOC)[0];

  function apply(s: EditorState, from: number, to: number, insert = '', external = false) {
    const tr = s.update({
      changes: { from, to, insert },
      ...(external ? { annotations: externalSync.of(true) } : {}),
    });
    return tr.state.doc.toString();
  }

  it('refuses a Backspace at the marker end', () => {
    expect(apply(state(), m.to - 1, m.to)).toBe(DOC);
  });
  it('refuses a Delete at the marker start', () => {
    expect(apply(state(), m.from, m.from + 1)).toBe(DOC);
  });
  it('refuses typing inside a marker', () => {
    expect(apply(state(), m.from + 5, m.from + 5, 'x')).toBe(DOC);
  });
  it('refuses deleting exactly the marker', () => {
    expect(apply(state(), m.from, m.to)).toBe(DOC);
  });
  it('takes the text of a deletion that extends past the marker, but keeps the comment', () => {
    expect(apply(state(), m.from - 1, m.to)).toBe(DOC.slice(0, m.from - 1) + DOC.slice(m.from));
  });
  it('allows typing right after the marker', () => {
    const out = apply(state(), m.to, m.to, 'X');
    expect(out).toContain(MARKER + 'X');
  });
  it('allows typing right before the marker', () => {
    const out = apply(state(), m.from, m.from, 'X');
    expect(out).toContain('X' + MARKER);
  });
  it('lets an externalSync transaction touch a marker', () => {
    const out = apply(state(), m.from, m.to, '', true);
    expect(out).not.toContain('@comment');
  });
  it('refuses a partial overlap that starts before the marker and ends inside it', () => {
    expect(apply(state(), m.from - 10, m.from + 15)).toBe(DOC);
  });
  it('keeps the comment through a deletion that extends past it on both sides', () => {
    expect(apply(state(), m.from - 1, m.to + 1)).toBe(
      DOC.slice(0, m.from - 1) + MARKER + DOC.slice(m.to + 1),
    );
  });
});

describe('marker change filter with multiple markers', () => {
  const MARKER2 =
    '<!-- @comment{"id":"c2","anchor":"Next","text":"t2","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
  const doc = `${DOC}\n${MARKER2}`;
  const [m1, m2] = markerRanges(doc);

  function applyChange(from: number, to: number, insert = '') {
    return state(doc).update({ changes: { from, to, insert } }).state.doc.toString();
  }

  it('refuses a partial overlap on the second marker, leaving the first alone', () => {
    expect(applyChange(m2.from - 10, m2.from + 15)).toBe(doc);
  });
  it('keeps the second comment through a full-coverage deletion, leaving the first alone', () => {
    // The second marker ends the document, so the deletion reaches past it
    // on the left only.
    expect(applyChange(m2.from - 1, m2.to)).toBe(doc.slice(0, m2.from - 1) + MARKER2);
  });
  it('allows an edit in the gap between two markers', () => {
    const out = applyChange(m1.to, m1.to, 'X');
    expect(out).toContain(MARKER + 'X');
    expect(out).toContain(MARKER2);
  });
});

describe('decorations', () => {
  it('hides the marker and paints the anchor with data-comment-ids', () => {
    const view = new EditorView({ parent: document.body, state: state() });
    try {
      expect(view.contentDOM.querySelector('mark[data-comment-ids="c1"]')?.textContent).toBe(
        'used once',
      );
      expect(view.contentDOM.textContent).not.toContain('@comment');
    } finally {
      view.destroy();
    }
  });
});

describe('resolved comments', () => {
  const resolved = (id: string, anchor: string) =>
    `<!-- @comment{"id":"${id}","anchor":"${anchor}","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z","status":"resolved"} -->`;

  it('draws a resolved comment as a trace, not a highlight', () => {
    const doc = `Some text\n${resolved('r1', 'used once')}\n- Each link can only be used once`;
    const view = new EditorView({ parent: document.body, state: state(doc) });
    try {
      const mark = view.contentDOM.querySelector('mark[data-comment-ids="r1"]');
      expect(mark?.className).toBe('comment-highlight-resolved');
      expect(mark?.textContent).toBe('used once');
    } finally {
      view.destroy();
    }
  });

  it('leaves the mark to an open comment on the same words', () => {
    const doc = `${MARKER}\n${resolved('r1', 'used once')}\n- Each link can only be used once`;
    const view = new EditorView({ parent: document.body, state: state(doc) });
    try {
      expect(view.contentDOM.querySelector('mark[data-comment-ids="r1"]')).toBeNull();
      expect(view.contentDOM.querySelector('mark[data-comment-ids="c1"]')?.className).toContain(
        'comment-highlight',
      );
    } finally {
      view.destroy();
    }
  });
});

describe('a comment on text the source writes another way', () => {
  const mark = (anchor: string) =>
    `<!-- @comment${JSON.stringify({ id: 'c1', anchor, text: 't', author: 'A', timestamp: '2026-01-01T00:00:00.000Z' })} -->`;
  const found = (before: string, anchor: string, after: string) => {
    const doc = before + mark(anchor) + after;
    const r = commentAnchorRanges(doc).get('c1');
    return r && doc.slice(r.from, r.to);
  };
  it('is found over bold text, a link, code, a reference and a wrapped line', () => {
    expect(found('A ', 'some bold words', 'some **bold** words.')).toBe('some **bold** words');
    expect(found('A ', 'link here', '[link](https://x.test) here.')).toBe(
      'link](https://x.test) here',
    );
    expect(found('A ', 'run code', 'run `code` now.')).toBe('run `code');
    expect(found('A ', 'R&D', 'R&amp;D team')).toBe('R&amp;D');
    expect(found('A ', 'words that wrap', 'words that\nwrap here')).toBe('words that\nwrap');
  });
  it('is the one by the marker, not a plain copy further on', () => {
    expect(found('Say it. ', 'some words', 'some **words** here. Later some words.')).toBe(
      'some **words',
    );
    expect(found('Say it. ', 'some words', 'some words here, some **words** later.')).toBe(
      'some words',
    );
  });
  it("keeps the page's text as its anchor when it is edited", () => {
    const doc = `A ${mark('some bold words')}some **bold** words.`;
    const s = state(doc);
    const at = doc.indexOf('ld**');
    const after = s.update({ changes: { from: at, insert: 'X' }, userEvent: 'input.type' }).state;
    const [c] = parseComments(after.doc.toString()).comments;
    expect(c.anchor).toBe('some boXld words');
    expect(anchorRange(after.doc.toString(), 'c1')).not.toBeNull();
  });
  it('is never the text of an HTML comment, which the page does not rewrite', () => {
    const doc = `<!-- alpha \\* -->\n${mark('alpha *')}\n\`\`\`txt\npadding\nalpha *\n\`\`\`\n`;
    const r = anchorRange(doc, 'c1')!;
    expect(doc.slice(r.from, r.to)).toBe('alpha *');
    expect(r.from).toBeGreaterThan(doc.indexOf('padding'));
  });
  it('ends at an `&` that is one, and past a reference that reads as one', () => {
    const code = `A ${mark('some bold &')}some **bold** \`&amp;\` here.`;
    const inCode = anchorRange(code, 'c1')!;
    expect(code.slice(inCode.from, inCode.to)).toBe('some **bold** `&');
    const text = `A ${mark('some bold &')}some **bold** &amp; here.`;
    const inText = anchorRange(text, 'c1')!;
    expect(text.slice(inText.from, inText.to)).toBe('some **bold** &amp;');
  });
  /** The document after an `X` is typed at `at`, and what its comment is then on. */
  const typed = (doc: string, at: number) => {
    const after = state(doc)
      .update({ changes: { from: at, insert: 'X' } })
      .state.doc.toString();
    const r = anchorRange(after, 'c1');
    return { anchor: parseComments(after).comments[0].anchor, on: r && after.slice(r.from, r.to) };
  };
  describe('typed over (#542)', () => {
    /** Presses keys as the editor does; `<` is Backspace. */
    const press = (s: EditorState, keys: string) => {
      for (const key of keys) {
        const { from, to } = s.selection.main;
        const back = key === '<';
        s = s.update({
          changes:
            back && from === to ? { from: from - 1, to } : { from, to, insert: back ? '' : key },
          selection: { anchor: back ? Math.max(0, from === to ? from - 1 : from) : from + 1 },
          userEvent: back ? 'delete.backward' : 'input.type',
        }).state;
      }
      return s;
    };
    const over = (doc: string, words: string, keys: string) => {
      const from = doc.lastIndexOf(words);
      const s = state(doc).update({ selection: { anchor: from, head: from + words.length } }).state;
      return press(s, keys);
    };
    const on = (s: EditorState) => {
      const text = s.doc.toString();
      const r = anchorRange(text, 'c1');
      return [parseComments(text).comments[0].anchor, r && text.slice(r.from, r.to)];
    };
    const doc = `Sessions last ${mark('15 minutes')}15 minutes.`;

    it('takes in all that is typed in place of the words', () => {
      const s = over(doc, '15 minutes', 'an hour');
      expect(on(s)).toEqual(['an hour', 'an hour']);
      expect(parseComments(s.doc.toString()).cleanMarkdown).toBe('Sessions last an hour.');
      expect(on(over(doc, '15 minutes', 'ax<n hour'))).toEqual(['an hour', 'an hour']);
    });
    it('goes on when the first letters are taken back', () => {
      expect(on(over(doc, '15 minutes', 's<an hour'))).toEqual(['an hour', 'an hour']);
      expect(on(over(doc, '15 minutes', 'st<<an hour'))).toEqual(['an hour', 'an hour']);
      expect(on(over(doc, 'minutes', 'd<hours'))).toEqual(['15 hours', '15 hours']);
      const other = mark('15 minutes').replace('"c1"', '"c2"');
      const both = over(
        doc.replace('15 minutes.', `${other}15 minutes.`),
        '15 minutes',
        's<an hour',
      );
      const { comments, cleanMarkdown } = parseComments(both.doc.toString());
      expect(comments.map((c) => c.anchor)).toEqual(['an hour', 'an hour']);
      expect(cleanMarkdown).toBe('Sessions last an hour.');
    });
    it('goes on for a comment on more words too', () => {
      const wide = mark('last 15 minutes').replace('"c1"', '"c2"');
      for (const keys of ['an hour', 's<an hour']) {
        const s = over(doc.replace('last ', `${wide}last `), '15 minutes', keys);
        const anchors = parseComments(s.doc.toString()).comments.map((c) => c.anchor);
        expect(anchors).toEqual(['last an hour', 'an hour']);
      }
    });
    it('has the old words again when all that was typed is taken back', () => {
      const s = over(doc, '15 minutes', 's<');
      expect(on(s)[0]).toBe('15 minutes');
      expect(s.doc.toString()).toBe(`${doc.slice(0, doc.lastIndexOf('15 minutes'))}.`);
      const moved = press(s.update({ selection: { anchor: 0 } }).state, 'x');
      expect(on(moved)[0]).toBe('15 minutes');
    });
    it('stops where the caret goes elsewhere or a new line starts', () => {
      let s = over(doc, '15 minutes', 'an hour');
      const at = s.selection.main.head;
      s = s.update({ selection: { anchor: 0 } }).state;
      s = press(s.update({ selection: { anchor: at } }).state, ' or so');
      expect(on(s)[0]).toBe('an hour');
      expect(on(over(doc, '15 minutes', 'an hour\nMore'))[0]).toBe('an hour');
    });
    it('takes in what is typed in place of the last of them', () => {
      expect(on(over(doc, 'minutes', 'hours'))).toEqual(['15 hours', '15 hours']);
      expect(on(over(doc, '15', 'fifty'))).toEqual(['fifty minutes', 'fifty minutes']);
    });
    it('is not what typing next to the words does', () => {
      const end = doc.lastIndexOf('.');
      const after = press(state(doc).update({ selection: { anchor: end } }).state, ' or so');
      expect(on(after)[0]).toBe('15 minutes');
    });
  });
  it('does not take in what is typed between its words and a marker behind them (#396)', () => {
    const next = mark('more').replace('"c1"', '"c2"');
    const doc = `Some ${mark('text')}text${next}more words.`;
    const at = doc.indexOf(next);
    expect(typed(doc, at).anchor).toBe('text');
    expect(typed(`Some text${mark('text')} more.`, 9).anchor).toBe('text');
    expect(typed(doc, at - 1).anchor).toBe('texXt');
  });
  it('leaves a comment on its own words, further off, to them', () => {
    const doc = `A some **bold** words.\n${mark('some bold words')}\n\`\`\`txt\npadding padding\nsome bold words\n\`\`\`\n`;
    const r = anchorRange(doc, 'c1')!;
    expect(doc.slice(r.from, r.to)).toBe('some bold words');
    expect(typed(doc, doc.indexOf('ld**')).anchor).toBe('some bold words');
  });
  it('follows its words when text is typed in front of them', () => {
    const doc = `A ${mark('some bold words')}then some **bold** words.`;
    expect(typed(doc, doc.indexOf('ld**'))).toEqual({
      anchor: 'some boXld words',
      on: 'some **boXld** words',
    });
  });
  it('keeps an anchor that ends inside what the source writes as one', () => {
    const doc = `A ${mark('some f')}some &fjlig; here.`;
    expect(typed(doc, doc.indexOf('me &')).anchor).toBe('some f');
  });
  it('does not pass to another pair of lines when its own change', () => {
    const doc = `- ${mark('one bold\ntwo')}one **bold**\n- two\n\n- one **bold**\n- two\n`;
    expect(anchorRange(doc, 'c1')).not.toBeNull();
    expect(typed(doc, doc.indexOf('ld**')).on).toBe('one **boXld');
  });
  it('is drawn on what replaced its words, never on a copy of them elsewhere (#350)', () => {
    const doc = (now: string) =>
      `It ends after 15 minutes.\n\nSessions last ${mark('15 minutes')}${now}.\n\nThe end.\n`;
    const on = (text: string) => {
      const r = anchorRange(text, 'c1');
      return r && text.slice(r.from, r.to);
    };
    expect(on(doc('15 minutes'))).toBe('15 minutes');
    expect(on(doc('one full hour'))).toBe('one full hour.');
    expect(on(doc('1 h'))).toBeNull();
  });
  it('keeps a comment on code in a list off the same words before it', () => {
    for (const lead of ['- ', '> ', '1. ']) {
      const pad = lead === '> ' ? '> ' : ' '.repeat(lead.length);
      const code = ['', '```', 'some bold words', '```'].map((l) => (pad + l).trimEnd());
      const doc = `${mark('some bold words')}\n${lead}some **bold** words\n${code.join('\n')}\n`;
      expect(typed(doc, doc.indexOf('ld**')), lead).toEqual({
        anchor: 'some bold words',
        on: 'some bold words',
      });
    }
  });
  it('follows an edit beside its marker, whatever another paragraph has in common with it', () => {
    const line = 'Use the staging server, then **retry** now.';
    const at = mark('retry now').replace(
      '"text"',
      '"contextBefore":"staging server, then ","text"',
    );
    const doc = `${line}\n\n${line.replace('**retry', `${at}**retry`)}`;
    expect(typed(doc, doc.lastIndexOf('try** now')).anchor).toBe('reXtry now');
  });
  it('is in doubt between two copies neither of which its marker stands at', () => {
    const doc = `${mark('retry now')}See **retry** now. Or **retry** now.`;
    expect(typed(doc, doc.indexOf('try** now')).anchor).toBe('retry now');
  });
  it('is in doubt between a copy that wraps and one that does not', () => {
    const doc = `A ${mark('words that wrap')}words that\nwrap here. Later words **that** wrap.`;
    expect(typed(doc, doc.indexOf('at** wrap')).anchor).toBe('words that wrap');
    expect(typed(doc, doc.indexOf('at\nwrap')).anchor).toBe('words thXat wrap');
  });
  it('keeps its words when an edit makes a picture of them', () => {
    const doc = `A ${mark('!xyz)')}!x**y**z).`;
    const from = doc.indexOf('x**y**z');
    const next = state(doc).update({ changes: { from, to: from + 7, insert: '[alt](url' } }).state;
    expect(next.doc.toString()).toContain('"anchor":"!xyz)"');
  });
  it('is found in a long document without blank lines, reading only what is near', () => {
    const line = 'Some text with **bold** words in it.\n';
    const clean = `${line.repeat(3000)}A some **bold** words.\n${line.repeat(3000)}`;
    const hint = clean.indexOf('some **bold**');
    const start = performance.now();
    const r = findRenderedAnchor(clean, 'some bold words', hint)!;
    expect(clean.slice(r.start, r.end)).toBe('some **bold** words');
    expect(performance.now() - start).toBeLessThan(300);
  });
  it('is painted on the text of each line, not on what opens it', () => {
    const doc = `- ${mark('one bold\ntwo')}one **bold**\n- two\n`;
    const v = new EditorView({ state: state(doc) });
    expect([...v.contentDOM.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
      'one **bold**',
      'two',
    ]);
    v.destroy();
  });
  it('is painted on a dash that is the text of an HTML comment', () => {
    const doc = `${mark('Alpha\n- Bravo')}\n<!--\nAlpha\n- Bravo\n-->\n`;
    const v = new EditorView({ state: state(doc) });
    const text = [...v.contentDOM.querySelectorAll('mark')].map((m) => m.textContent).join('|');
    expect(text).toBe('Alpha|- Bravo');
    v.destroy();
  });
});

describe('anchorSync', () => {
  const anchorOf = (s: EditorState) => {
    const r = commentAnchorRanges(s.doc.toString()).get('c1');
    return r ? s.sliceDoc(r.from, r.to) : null;
  };
  it('rewrites the marker so the comment follows text typed inside its anchor', () => {
    const s = state();
    const a = commentAnchorRanges(DOC).get('c1')!;
    const next = s.update({ changes: { from: a.from + 4, insert: 'ZZ' } }).state;
    expect(next.doc.toString()).toContain('"anchor":"usedZZ once"');
    expect(anchorOf(next)).toBe('usedZZ once');
  });
  it('rewrites the contexts when the marker carries them', () => {
    const marker = MARKER.replace(
      '"text"',
      '"contextBefore":"only be ","contextAfter":"\\n\\n## Next","text"',
    );
    const s = state(DOC.replace(MARKER, marker));
    const a = commentAnchorRanges(s.doc.toString()).get('c1')!;
    const next = s
      .update({ changes: { from: a.to, to: a.to, insert: '' }, selection: { anchor: a.from } })
      .state.update({ changes: { from: a.from, to: a.from + 4, insert: 'read' } }).state;
    expect(next.doc.toString()).toContain(
      '"contextBefore":"cking the link\\n\\n- Each link can only be ","contextAfter":"\\n\\n## Next"',
    );
    expect(anchorOf(next)).toBe('read once');
  });
  it('leaves an insertion at the anchor edge outside it', () => {
    const s = state();
    const a = commentAnchorRanges(DOC).get('c1')!;
    const next = s.update({ changes: { from: a.to, insert: ' more' } }).state;
    expect(next.doc.toString()).toContain('"anchor":"used once"');
    expect(anchorOf(next)).toBe('used once');
  });
  it('does not touch the marker for an external sync', () => {
    const s = state();
    const a = commentAnchorRanges(DOC).get('c1')!;
    const next = s.update({
      changes: { from: a.from + 4, insert: 'ZZ' },
      annotations: externalSync.of(true),
    }).state;
    expect(next.doc.toString()).toContain('"anchor":"used once"');
  });
});

describe('an edit keeps its comments', () => {
  const MARKER2 =
    '<!-- @comment{"id":"c2","anchor":"Next","text":"t2","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
  const m = markerRanges(DOC)[0];
  const ids = (text: string) =>
    markerRanges(text).map((r) => JSON.parse(text.slice(r.from + 13, r.to - 4)).id);

  it('puts the marker back before the text that replaced it', () => {
    const s = state().update({ changes: { from: m.from - 5, to: m.to + 10, insert: 'new' } }).state;
    expect(s.doc.toString()).toBe(DOC.slice(0, m.from - 5) + MARKER + 'new' + DOC.slice(m.to + 10));
  });

  it('undoes the edit and the kept marker in one step', () => {
    const s0 = EditorState.create({ doc: DOC, extensions: [commentLayer(), history()] });
    const view = new EditorView({ state: s0 });
    view.dispatch({ changes: { from: m.from - 5, to: m.to + 10, insert: 'new' } });
    undo(view);
    expect(view.state.doc.toString()).toBe(DOC);
    view.destroy();
  });

  it('keeps every comment a change covers, in document order', () => {
    const doc = `a ${MARKER}b ${MARKER2}c`;
    const out = state(doc).update({ changes: { from: 0, to: doc.length, insert: 'x' } }).state;
    expect(out.doc.toString()).toBe(MARKER + MARKER2 + 'x');
  });

  it('writes nothing back when the change carries the marker itself', () => {
    // A table command rewrites the whole table with its markers in it.
    const doc = `| a ${MARKER}b |`;
    const insert = `| a  ${MARKER}b  |`;
    const out = state(doc).update({ changes: { from: 0, to: doc.length, insert } }).state;
    expect(out.doc.toString()).toBe(insert);
  });

  it('moves a comment when its cut text is pasted', () => {
    const doc = `one ${MARKER}two three`;
    const at = doc.indexOf('two') + 3;
    const clip = doc.slice(3, at);
    let s = state(doc).update({ changes: { from: 3, to: at }, userEvent: 'delete.cut' }).state;
    expect(s.doc.toString()).toBe(`one${MARKER} three`);
    const end = s.doc.length;
    s = s.update({ changes: { from: end, insert: clip }, userEvent: 'input.paste' }).state;
    expect(s.doc.toString()).toBe(`one three ${MARKER}two`);
    // A second paste of the same text is a copy.
    const again = s.update({ changes: { from: 0, insert: clip }, userEvent: 'input.paste' }).state;
    expect(ids(again.doc.toString())).toEqual(['c1']);
    expect(again.doc.toString()).toBe(` twoone three ${MARKER}two`);
  });

  it('drops the marker from a paste of copied text, so a comment is never duplicated', () => {
    const doc = `one ${MARKER}two`;
    const s = state(doc).update({
      changes: { from: doc.length, insert: ` ${MARKER}two` },
      userEvent: 'input.paste',
    }).state;
    expect(s.doc.toString()).toBe(`${doc} two`);
  });

  describe('text with a comment dragged into a fenced code block (#426)', () => {
    const drag = (doc: string, clip: string, before: string) => {
      const from = doc.indexOf(clip);
      return state(doc)
        .update({
          changes: [
            { from, to: from + clip.length },
            { from: doc.indexOf(before), insert: clip },
          ],
          userEvent: 'move.drop',
        })
        .state.doc.toString();
    };

    it('leaves one marker, where the text was', () => {
      const doc = `one ${MARKER}two\n\n\`\`\`\ncode\n\`\`\`\n`;
      expect(drag(doc, `${MARKER}two`, 'code')).toBe(`one ${MARKER}\n\n\`\`\`\ntwocode\n\`\`\`\n`);
    });

    it('leaves one of each when the text holds two comments', () => {
      const doc = `\`\`\`\ncode\n\`\`\`\n\na ${MARKER}b ${MARKER2}c`;
      expect(drag(doc, `${MARKER}b ${MARKER2}c`, 'code')).toBe(
        `\`\`\`\nb ccode\n\`\`\`\n\na ${MARKER}${MARKER2}`,
      );
    });

    it('keeps an example marker that was never a comment', () => {
      const doc = `one\n\n\`\`\`\n${MARKER}two\ncode\n\`\`\`\n`;
      expect(drag(doc, `${MARKER}two`, 'code')).toBe(`one\n\n\`\`\`\n\n${MARKER}twocode\n\`\`\`\n`);
    });
  });

  describe('text with a comment pasted into a fenced code block (#505)', () => {
    const doc = `one ${MARKER}two\n\n\`\`\`\ncode\n\`\`\`\n`;
    const clip = `one ${MARKER}two`;
    const put = (s: EditorState, text: string, userEvent: string) =>
      s
        .update({ changes: { from: s.doc.toString().indexOf('code'), insert: text }, userEvent })
        .state.doc.toString();

    for (const userEvent of ['input.paste', 'input.drop'])
      it(`leaves the marker out of a copy (${userEvent})`, () => {
        expect(put(state(doc), clip, userEvent)).toBe(doc.replace('code', 'one twocode'));
      });

    it('leaves the marker where the cut kept it, and pastes it into text later', () => {
      let s = state(doc).update({
        changes: { from: 0, to: clip.length },
        userEvent: 'delete.cut',
      }).state;
      s = s.update({
        changes: { from: s.doc.toString().indexOf('code'), insert: clip },
        userEvent: 'input.paste',
      }).state;
      expect(s.doc.toString()).toBe(`${MARKER}\n\n\`\`\`\none twocode\n\`\`\`\n`);
      s = s.update({
        changes: { from: s.doc.length, insert: clip },
        userEvent: 'input.paste',
      }).state;
      expect(s.doc.toString()).toBe(`\n\n\`\`\`\none twocode\n\`\`\`\n${clip}`);
    });

    it('keeps an example whose id is no comment of the document', () => {
      expect(put(state(doc), `one ${MARKER2}two`, 'input.paste')).toBe(
        doc.replace('code', `one ${MARKER2}twocode`),
      );
    });

    it('keeps an example of a marker the parser reads no comment from', () => {
      const broken = '<!-- @comment{"id":"sample"} -->';
      const s = state(`Like ${broken} here.\n\n\`\`\`\ncode\n\`\`\`\n`);
      expect(put(s, `${broken}`, 'input.paste')).toContain(`\n${broken}code\n`);
    });

    it('settles each marker once when the pasted text has a code block of its own', () => {
      const text = `three ${MARKER}two\n\n\`\`\`\n${MARKER}example\n\`\`\`\n`;
      const out = state(doc).update({
        changes: { from: doc.length, insert: text },
        userEvent: 'input.paste',
      }).state;
      expect(out.doc.toString()).toBe(`${doc}three two\n\n\`\`\`\nexample\n\`\`\`\n`);
    });
  });

  it('draws a rewritten comment on the text that replaced its words, and leaves its marker alone', () => {
    const doc = `one\n\n${MARKER}fresh words here`;
    const span = commentAnchorRanges(doc).get('c1')!;
    expect(span).toBeDefined();
    expect(doc.slice(span.from, span.to)).toContain('fresh');
    const at = doc.indexOf('words');
    const out = state(doc).update({ changes: { from: at, insert: 'new ' } }).state;
    expect(out.doc.toString()).toBe(`one\n\n${MARKER}fresh new words here`);
  });

  it('draws a comment across list items over their numbers, and leaves its marker alone', () => {
    const marker =
      '<!-- @comment{"id":"c3","anchor":"one more\\nTwo items","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
    const doc = `1. Step one more\n2. ${marker}Two items here`;
    const span = commentAnchorRanges(doc).get('c3')!;
    expect(span).toBeDefined();
    expect(doc.slice(span.from, span.to)).toBe(`one more\n2. ${marker}Two items`);
    const at = doc.lastIndexOf('items');
    const out = state(doc).update({ changes: { from: at, insert: 'big ' } }).state;
    expect(out.doc.toString()).toBe(`1. Step one more\n2. ${marker}Two big items here`);
  });

  describe('a marker written before pipes were escaped (#346)', () => {
    const LEGACY =
      '<!-- @comment{"id":"c9","anchor":"a | b","text":"use a | b","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
    const ESCAPED = LEGACY.replace(/\|/g, '\\u007c');
    const text = (doc: string) => {
      const r = markerRanges(doc).find((x) => doc.slice(x.from, x.to).includes('"c9"'))!;
      return JSON.parse(doc.slice(r.from + 13, r.to - 4)) as { anchor: string; text: string };
    };

    it('is escaped when an edit puts it back in a table row', () => {
      const doc = `Pick ${LEGACY}a | b here.\n`;
      const insert = '| x | y |\n| --- | --- |\n| 1 | 2 |';
      const out = state(doc).update({ changes: { from: 0, to: doc.length - 1, insert } }).state;
      const got = out.doc.toString();
      expect(got).toBe(`| ${ESCAPED}x | y |\n| --- | --- |\n| 1 | 2 |\n`);
      expect(got.split('\n')[0].match(/\|/g)).toHaveLength(3);
      expect(text(got)).toMatchObject({ anchor: 'a | b', text: 'use a | b' });
    });

    it('is escaped when its cut text is pasted into a table cell', () => {
      const doc = `one ${LEGACY}two\n\n| x | y |\n| --- | --- |\n| 1 | 2 |`;
      const at = doc.indexOf('two') + 3;
      const clip = doc.slice(4, at);
      let s = state(doc).update({ changes: { from: 4, to: at }, userEvent: 'delete.cut' }).state;
      const cell = s.doc.toString().lastIndexOf('2 |');
      s = s.update({ changes: { from: cell, insert: clip }, userEvent: 'input.paste' }).state;
      const got = s.doc.toString();
      expect(got.split('\n').at(-1)).toBe(`| 1 | ${ESCAPED}two2 |`);
      expect(text(got).text).toBe('use a | b');
    });

    it('is escaped when its text is dragged into a table cell', () => {
      const doc = `one ${LEGACY}two\n\n| x | y |\n| --- | --- |\n| 1 | 2 |`;
      const at = doc.indexOf('two') + 3;
      const clip = doc.slice(4, at);
      const cell = doc.lastIndexOf('2 |');
      const out = state(doc).update({
        changes: [
          { from: 4, to: at },
          { from: cell, insert: clip },
        ],
        userEvent: 'move.drop',
      }).state;
      const got = out.doc.toString();
      expect(got.split('\n').at(-1)).toBe(`| 1 | ${ESCAPED}two2 |`);
      expect(text(got).text).toBe('use a | b');
    });

    it('leaves an escaped marker as it is when it is dragged', () => {
      const doc = `one ${ESCAPED}two\n\nthree`;
      const at = doc.indexOf('two') + 3;
      const clip = doc.slice(4, at);
      const tr = state(doc).update({
        changes: [
          { from: 4, to: at },
          { from: doc.length, insert: clip },
        ],
        userEvent: 'move.drop',
      });
      expect(tr.state.doc.toString()).toBe(`one \n\nthree${ESCAPED}two`);
    });

    it('escapes each dragged marker from its own bytes when two share an id', () => {
      // Two markers with one id (an outside editor's doing), dragged together:
      // neither takes the other's thread.
      const other = LEGACY.replace('use a | b', 'other thread');
      const doc = `zero ${other}one ${LEGACY}two\n\nthree`;
      const at = doc.indexOf('two') + 3;
      const clip = doc.slice(0, at);
      const out = state(doc).update({
        changes: [
          { from: 0, to: at },
          { from: doc.length, insert: clip },
        ],
        userEvent: 'move.drop',
      }).state;
      const esc = (m: string) => m.replace(/\|/g, '\\u007c');
      expect(out.doc.toString()).toBe(`\n\nthreezero ${esc(other)}one ${ESCAPED}two`);
    });

    it('escapes a bare --!> too when it puts the marker back', () => {
      const old =
        '<!-- @comment{"id":"c9","anchor":"a","text":"x --!> y","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
      const doc = `Pick ${old}a here.\n`;
      const out = state(doc).update({
        changes: { from: 0, to: doc.length - 1, insert: 'New' },
      }).state;
      const got = out.doc.toString();
      expect(got).toBe(`${old.replace('--!>', '--!\\u003e')}New\n`);
      expect(text(got).text).toBe('x --!> y');
    });

    it('keeps its bytes when an edit elsewhere leaves it in place', () => {
      const doc = `Pick ${LEGACY}a | b here.\n\nOther.`;
      const at = doc.indexOf('Other');
      const out = state(doc).update({ changes: { from: at, to: at + 5, insert: 'New' } }).state;
      expect(out.doc.toString()).toBe(`Pick ${LEGACY}a | b here.\n\nNew.`);
    });
  });

  it('puts a marker back after a heading, list or table syntax, never before it', () => {
    for (const [doc, insert, want] of [
      [`## Old ${MARKER}title\n`, '## New', `## ${MARKER}New\n`],
      [`- a\n- ${MARKER}b\n`, '- a\n- c', `- ${MARKER}a\n- c\n`],
      [`> ${MARKER}quoted\n`, '> said', `> ${MARKER}said\n`],
      [`| h |\n|---|\n| ${MARKER}c |\n`, '| h |\n|---|\n', `| ${MARKER}h |\n|---|\n\n`],
    ]) {
      const end = doc.length - 1;
      const out = state(doc).update({ changes: { from: 0, to: end, insert } }).state;
      expect(out.doc.toString()).toBe(want);
    }
  });

  it('puts a marker back on its own line before a code fence', () => {
    const doc = `${MARKER}text\n`;
    const out = state(doc).update({
      changes: { from: 0, to: doc.length - 1, insert: '```js\nx\n```' },
    }).state;
    expect(out.doc.toString()).toBe(`${MARKER}\n\`\`\`js\nx\n\`\`\`\n`);
  });

  it('forgets a cut comment once a later cut replaces the clipboard', () => {
    const doc = `one ${MARKER}two three four`;
    const at = doc.indexOf('two') + 3;
    const clip = doc.slice(3, at);
    let s = state(doc).update({ changes: { from: 3, to: at }, userEvent: 'delete.cut' }).state;
    const four = s.doc.toString().indexOf(' four');
    s = s.update({ changes: { from: four, to: four + 5 }, userEvent: 'delete.cut' }).state;
    const kept = s.doc.toString();
    s = s.update({ changes: { from: s.doc.length, insert: clip }, userEvent: 'input.paste' }).state;
    // A copy now: the pasted marker goes, the one in place stays.
    expect(s.doc.toString()).toBe(`${kept} two`);
  });

  it('drops a pasted marker from another file', () => {
    const s = state().update({
      changes: { from: DOC.length, insert: ` ${MARKER2}pasted` },
      userEvent: 'input.paste',
    }).state;
    expect(s.doc.toString()).toBe(`${DOC} pasted`);
  });

  it('keeps the thread as it is now when an older copy is pasted over its words', () => {
    const replied = MARKER.replace(
      '"text":"t"',
      '"text":"t","replies":[{"id":"r1","text":"later","author":"B","timestamp":"t"}]',
    );
    const doc = `one ${replied}two three`;
    const copied = ` ${MARKER}two`;
    const from = doc.indexOf(' ' + replied);
    const to = doc.indexOf('two') + 3;
    const s = state(doc).update({
      changes: { from, to, insert: copied },
      userEvent: 'input.paste',
    }).state;
    expect(s.doc.toString()).toBe(`one ${replied}two three`);
  });

  it('moves a cut comment with the replies added since the cut', () => {
    const doc = `one ${MARKER}two three`;
    const at = doc.indexOf('two') + 3;
    const clip = doc.slice(3, at);
    let s = state(doc).update({ changes: { from: 3, to: at }, userEvent: 'delete.cut' }).state;
    const replied = MARKER.replace('"text":"t"', '"text":"t2"');
    const m = s.doc.toString().indexOf(MARKER);
    s = s.update({
      changes: { from: m, to: m + MARKER.length, insert: replied },
      annotations: externalSync.of(true),
    }).state;
    s = s.update({ changes: { from: s.doc.length, insert: clip }, userEvent: 'input.paste' }).state;
    expect(s.doc.toString()).toBe(`one three ${replied}two`);
  });

  it('keeps a pasted comment marker inside a code block as the example it is', () => {
    const example = '\n```md\n' + MARKER2 + 'Next\n```\n';
    const s = state().update({
      changes: { from: DOC.length, insert: example },
      userEvent: 'input.paste',
    }).state;
    expect(s.doc.toString()).toBe(DOC + example);
  });

  it('puts a marker back after frontmatter, never before it', () => {
    const doc = `${MARKER}old text\n`;
    const fm = '---\ntitle: New\n---\nBody';
    const out = state(doc).update({ changes: { from: 0, to: doc.length - 1, insert: fm } }).state;
    expect(out.doc.toString()).toBe(`---\ntitle: New\n---\n${MARKER}\nBody\n`);
  });

  it('copies rather than moves once the cut is undone', () => {
    const doc = `one ${MARKER}two three`;
    const at = doc.indexOf('two') + 3;
    const clip = doc.slice(3, at);
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: [commentLayer(), history()] }),
    });
    view.dispatch({ changes: { from: 3, to: at }, userEvent: 'delete.cut' });
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
    view.dispatch({
      changes: { from: view.state.doc.length, insert: clip },
      userEvent: 'input.paste',
    });
    expect(view.state.doc.toString()).toBe(`${doc} two`);
    view.destroy();
  });

  it('rewrites the live marker, never a copy of it in a code example', () => {
    const fenced = '```md\n' + MARKER + 'used once\n```\n\n';
    const doc = `${fenced}Each link can ${MARKER}be used once`;
    const at = doc.lastIndexOf('once');
    const out = state(doc)
      .update({ changes: { from: at, insert: 'only ' } })
      .state.doc.toString();
    expect(out.startsWith(fenced)).toBe(true);
    expect(out).toContain('"anchor":"used only once"');
  });

  it('does not bring back a code example as a live comment', () => {
    const doc = '```md\n' + MARKER + 'x\n```\n';
    const out = state(doc).update({ changes: { from: 0, to: doc.length, insert: 'gone' } }).state;
    expect(out.doc.toString()).toBe('gone');
  });

  it('puts a marker back before a code block it would land inside', () => {
    const doc = '```\ncode\n```\n' + MARKER + 'text\n';
    const from = doc.indexOf('code');
    const to = doc.lastIndexOf('text') + 4;
    const out = state(doc).update({ changes: { from, to, insert: 'new\n```\nmore' } }).state;
    expect(out.doc.toString()).toBe(MARKER + '\n```\nnew\n```\nmore\n');
  });

  it('puts a marker back after frontmatter when a change starts on its closing fence', () => {
    const doc = '---\ntitle: a\n---\n' + MARKER + 'text\n';
    const from = doc.indexOf('---', 4);
    const to = doc.lastIndexOf('text') + 4;
    const out = state(doc).update({ changes: { from, to, insert: '---\nnew' } }).state;
    expect(out.doc.toString()).toBe('---\ntitle: a\n---\n' + MARKER + '\nnew\n');
  });

  it('lets a host sync remove a comment', () => {
    const s = state().update({
      changes: { from: m.from - 1, to: m.to },
      annotations: externalSync.of(true),
    }).state;
    expect(s.doc.toString()).not.toContain('@comment');
  });
});

describe('markers glued in front of block syntax (#457)', () => {
  /** The text with the moves applied. */
  function moved(doc: string): string {
    return (
      gluedMarkerMoves(doc)
        ?.apply(Text.of(doc.split('\n')))
        .toString() ?? doc
    );
  }
  it('moves a marker past a list item, heading, quote or table row', () => {
    expect(moved(`- one\n${MARKER}- Each link can only be used once\n`)).toBe(
      `- one\n- ${MARKER}Each link can only be used once\n`,
    );
    expect(moved(`${MARKER}12. item`)).toBe(`12. ${MARKER}item`);
    expect(moved(`${MARKER}- [ ] task`)).toBe(`- [ ] ${MARKER}task`);
    expect(moved(`${MARKER}## Title`)).toBe(`## ${MARKER}Title`);
    expect(moved(`${MARKER}> quoted`)).toBe(`> ${MARKER}quoted`);
    expect(moved(`${MARKER}| a | b |\n|---|---|`)).toBe(`| ${MARKER}a | b |\n|---|---|`);
  });
  it('keeps the indent of a nested item, and a run of markers together', () => {
    expect(moved(`- one\n  ${MARKER}- two`)).toBe(`- one\n  - ${MARKER}two`);
    expect(moved(`${MARKER}${MARKER}- x`)).toBe(`- ${MARKER}${MARKER}x`);
  });
  it('moves a heading set up to three spaces in', () => {
    expect(moved(`  ${MARKER}## Title`)).toBe(`  ## ${MARKER}Title`);
  });
  it('escapes a pipe in a marker it moves into a table row', () => {
    const piped = MARKER.replace('"text":"t"', '"text":"a|b"');
    const out = moved(`${piped}| a | b |\n|---|---|`);
    expect(out).toContain('"text":"a\\u007cb"');
    expect(out.startsWith('| <!-- @comment')).toBe(true);
  });
  it('leaves a marker glued to a fence, so no code block opens that Read never saw', () => {
    const second = MARKER.replace('"id":"c1"', '"id":"c2"');
    const doc = `${MARKER}~~~md\n${second}- sample\n~~~`;
    const out = moved(doc);
    expect(out.startsWith(`${MARKER}~~~md\n`)).toBe(true);
    const ids = (t: string) => parseComments(t).comments.map((c) => c.id);
    expect(ids(out)).toEqual(ids(doc));
  });
  it('leaves a move out when the passage a comment marks would change', () => {
    const pipe = MARKER.replace('"anchor":"used once"', '"anchor":"|"');
    // No delimiter row: these pipes are prose, and past the first the
    // marker would mark the second.
    expect(gluedMarkerMoves(`${pipe}| | note`)).toBeNull();
  });
  it('keeps the same occurrence of an anchor the document repeats', () => {
    const doc = `- used once\n${MARKER}- used once\n- used once\n`;
    const move = gluedMarkerMoves(doc)!;
    const after = move.apply(Text.of(doc.split('\n'))).toString();
    const was = commentAnchorRanges(doc).get('c1')!;
    expect(commentAnchorRanges(after).get('c1')).toEqual({
      from: move.mapPos(was.from, 1),
      to: move.mapPos(was.to, -1),
    });
  });
  it('leaves a marker before text, on its own line, or in code alone', () => {
    for (const doc of [
      `${MARKER}plain words`,
      `${MARKER}\n- item`,
      `- ${MARKER}item`,
      `\`\`\`\n${MARKER}- in code\n\`\`\``,
      `${MARKER}\`\`\`js\ncode\n\`\`\``,
      `${MARKER}---`,
      `${MARKER}* * *`,
    ])
      expect(gluedMarkerMoves(doc)).toBeNull();
  });
  it('changes nothing the reading view draws, and the comment keeps its anchor', () => {
    const doc = `Intro\n\n- Clicking the link\n${MARKER}- Each link can only be used once\n`;
    const after = moved(doc);
    const strip = (t: string) => t.replace(/<!-- @comment\{.*?\} -->/g, '');
    expect(strip(after)).toBe(strip(doc));
    expect(parseComments(after).comments.map((c) => c.anchor)).toEqual(['used once']);
  });
  const editor = (doc: string) =>
    new EditorView({
      state: EditorState.create({
        doc,
        extensions: [markdown({ base: markdownLanguage }), commentLayer(), history()],
      }),
    });
  it('is one change, past the marker filter, that Undo does not take back', () => {
    const view = editor(`- one\n${MARKER}- two\n`);
    expect(moveGluedMarkers(view, 5000)).toBe(true);
    expect(view.state.doc.toString()).toBe(`- one\n- ${MARKER}two\n`);
    expect(undo(view)).toBe(false);
    view.destroy();
  });
  it('leaves code the scan for fences cannot see: indented, or a fence left open', () => {
    for (const doc of [`Intro\n\n    ${MARKER}- example\n`, `\`\`\`md\n${MARKER}- example\n`]) {
      const view = editor(doc);
      expect(moveGluedMarkers(view, 5000)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
      view.destroy();
    }
  });
  it('keeps both markers when a damaged file holds one id twice', () => {
    const other = MARKER.replace('"text":"t"', '"text":"other"');
    const view = editor(`${MARKER}first\n\n${other}- second\n`);
    expect(moveGluedMarkers(view, 5000)).toBe(true);
    expect(view.state.doc.toString()).toBe(`${MARKER}first\n\n- ${other}second\n`);
    view.destroy();
  });
});

describe('findAnchorSpans', () => {
  it('spans lines with only list, quote or table syntax between them', () => {
    const doc = '1. Step one\n2. Step two\n> a\n> b\n';
    expect(findAnchorSpans(doc, 'Step one\nStep two')).toEqual([{ start: 3, end: 23 }]);
    expect(findAnchorSpans(doc, 'a\nb')).toHaveLength(1);
  });
  it('does not stretch to a far copy of a later line', () => {
    const doc = '- Step one\n- Changed\n\nUnrelated words.\n\nStep two again';
    expect(findAnchorSpans(doc, 'Step one\nStep two')).toEqual([]);
  });
});

describe('commentGuards', () => {
  const M = '<!-- @comment{"id":"c1","anchor":"a","text":"t"} -->';
  const D = `a${M}b`;
  const guards = () => EditorState.create({ doc: D, extensions: [commentGuards()] });

  it('refuses a nibble at a marker edge', () => {
    const m = markersIn(guards(), 0, D.length)![0];
    const s = guards().update({ changes: { from: m.to - 1, to: m.to } }).state;
    expect(s.doc.toString()).toBe(D);
  });
  it('keeps a covered marker', () => {
    const s = guards().update({ changes: { from: 0, to: D.length, insert: 'x' } }).state;
    expect(s.doc.toString()).toContain('@comment');
  });
  it('provides no decorations', () => {
    const s = guards();
    expect(s.facet(EditorView.decorations)).toHaveLength(0);
    expect(markersIn(s, 0, D.length)).toHaveLength(1);
    const rich = EditorState.create({ doc: D, extensions: [commentLayer()] });
    expect(rich.facet(EditorView.decorations).length).toBeGreaterThan(0);
  });
});
