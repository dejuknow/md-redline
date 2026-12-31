import { describe, expect, it } from 'vitest';
import { history, historyField, redo, undo } from '@codemirror/commands';
import { EditorState, Transaction, type ChangeSpec } from '@codemirror/state';
import { insertComment, parseComments } from '../lib/comment-parser';
import { commentGuards } from './comments';
import { homesField, markersOutOfCode } from './markersInCode';
import { externalSync } from './sync';

/** `raw` with a comment on each of `words`, named after them. */
const commented = (raw: string, ...words: string[]) =>
  words.reduce(
    (text, w) => insertComment(text, w, `on ${w}`, 'Sam', undefined, undefined, undefined, w),
    raw,
  );
/** The text, with `[id]` for each comment's marker. */
const shown = (text: string) => text.replace(/<!-- @comment\{.*?"id":"([^"]*)".*?\} -->/g, '[$1]');

function editor(doc: string) {
  const extensions = [history({ newGroupDelay: 0 }), commentGuards(), markersOutOfCode];
  let state = EditorState.create({ doc, extensions });
  const dispatch = (tr: Transaction) => void (state = tr.state);
  const text = () => state.doc.toString();
  const edit = (changes: ChangeSpec) =>
    dispatch(state.update({ changes, userEvent: 'input.type' }));
  return {
    text,
    edit,
    /** Types `keys` at the caret, which `at` puts somewhere first. */
    typeAt(keys: string, at?: number) {
      if (at !== undefined) dispatch(state.update({ selection: { anchor: at } }));
      for (const key of keys) dispatch(state.update(state.replaceSelection(key)));
    },
    /** Types `keys` one at a time in front of `where`. */
    type(keys: string, where: string) {
      for (const key of keys) edit({ from: text().indexOf(where), insert: key });
    },
    /** Types `keys` one at a time behind `what`. */
    typeAfter(keys: string, what: string) {
      for (const key of keys) {
        edit({ from: text().indexOf(what) + what.length, insert: key });
        what += key;
      }
    },
    cut(what: string, from = 0) {
      const at = text().indexOf(what, from);
      edit({ from: at, to: at + what.length });
    },
    fromHost(changes: ChangeSpec) {
      const annotations = [externalSync.of(true), Transaction.addToHistory.of(false)];
      dispatch(state.update({ changes, annotations }));
    },
    /** As when the reader is done, or opens another file, and comes back. */
    reopen: () => void (state = EditorState.create({ doc: state.doc, extensions })),
    /** As handoff.ts carries it over, by way of JSON. */
    switchView() {
      const fields = { history: historyField, homes: homesField };
      const json = JSON.parse(JSON.stringify(state.toJSON(fields)));
      state = EditorState.fromJSON(json, { extensions }, fields);
    },
    undo: () => undo({ state, dispatch }),
    redo: () => redo({ state, dispatch }),
    shown: () => shown(text()),
    ids: () => parseComments(text()).comments.map((c) => c.id),
  };
}

describe('a code fence put around a comment', () => {
  const DOC = commented('Intro.\n\nThe beta opens soon.\n\nEnd.\n', 'beta');
  const FENCED = 'Intro.\n\n[beta]\n```\nThe beta opens soon.\n```\n\nEnd.\n';

  it('puts it above the block, in one step with the edit', () => {
    const e = editor(DOC);
    e.edit([
      { from: DOC.indexOf('The '), insert: '```\n' },
      { from: DOC.indexOf('\n\nEnd'), insert: '\n```' },
    ]);
    expect(e.shown()).toBe(FENCED);
    // On its words, which are in the block now.
    const { comments, cleanMarkdown } = parseComments(e.text());
    expect(comments).toMatchObject([{ id: 'beta', anchor: 'beta', text: 'on beta' }]);
    expect(comments[0].recoveredAnchor).toBeUndefined();
    expect(cleanMarkdown.slice(comments[0].cleanOffset)).toMatch(/^```\nThe beta/);
    e.undo();
    expect(e.text()).toBe(DOC);
    e.redo();
    expect(e.shown()).toBe(FENCED);
  });

  it('comes to the same typed a key at a time, either end first', () => {
    const top = editor(DOC);
    top.type('```\n', 'The ');
    // With no fence to close it the block runs on to the end.
    expect(top.shown()).toBe('Intro.\n\n[beta]\n```\nThe beta opens soon.\n\nEnd.\n');
    top.typeAfter('```\n', 'soon.\n');
    expect(top.shown()).toBe(FENCED);

    const bottom = editor(DOC);
    bottom.typeAfter('```\n', 'soon.\n');
    bottom.type('```\n', 'The ');
    expect(bottom.shown()).toBe(FENCED);
  });

  it('goes back into its line when the fence goes', () => {
    // The first comment starts the line, so above the block is right in front of it too.
    const doc = commented('Intro.\n\nThe beta opens soon.\n\nEnd.\n', 'The', 'beta');
    const e = editor(doc);
    e.edit([
      { from: doc.indexOf('<!--'), insert: '```\n' },
      { from: doc.indexOf('\n\nEnd'), insert: '\n```' },
    ]);
    expect(e.shown()).toContain('\n\n[The]\n[beta]\n```\nThe beta opens soon.\n```\n\n');
    e.cut('```\n');
    e.cut('```\n');
    expect(e.text()).toBe(doc);
  });

  it('goes above the whole list when the block is in an item', () => {
    const doc = commented('- one\n- two\n  words here\n- three\n', 'words');
    const e = editor(doc);
    e.edit([
      { from: doc.indexOf('<!--'), insert: '```\n  ' },
      { from: doc.indexOf('\n- three'), insert: '\n  ```' },
    ]);
    expect(e.shown()).toBe('[words]\n- one\n- two\n  ```\n  words here\n  ```\n- three\n');
    expect(e.ids()).toEqual(['words']);
  });
});

describe('a fence that takes in what comes after it until it is closed', () => {
  const DOC = commented(
    'First words.\n\nThe beta opens soon.\n\nSecond words.\n\n- third item\n\n```js\nrun();\n```\n\nLast words.\n',
    'First',
    'beta',
    'Second',
    'third',
    'run',
    'Last',
  );
  const DONE = shown(DOC).replace(
    'The [beta]beta opens soon.\n',
    '[beta]\n```\nThe beta opens soon.\n```\n',
  );

  it('loses no comment on the way, and puts each back in its place', () => {
    const e = editor(DOC);
    const all = ['First', 'beta', 'Second', 'third', 'run', 'Last'];
    e.type('```', 'The ');
    expect(e.shown()).toMatch(
      /^\[First\]First words\.\n\n\[beta\]\n\[Second\]\n\[third\]\n\[run\]\n```/,
    );
    expect(e.ids()).toEqual(all);
    e.type('\n', 'The ');
    e.typeAfter('```\n', 'soon.\n');
    expect(e.shown()).toBe(DONE);
    expect(e.ids()).toEqual(all);
  });

  it('does the same after an undo of the closing fence', () => {
    const e = editor(DOC);
    e.type('```\n', 'The ');
    const open = e.shown();
    e.edit({ from: e.text().indexOf('soon.\n') + 6, insert: '```\n' });
    expect(e.shown()).toBe(DONE);
    e.undo();
    expect(e.shown()).toBe(open);
    e.typeAfter('```\n', 'soon.\n');
    expect(e.shown()).toBe(DONE);
  });

  it('does the same after an undo for one whose words are gone', () => {
    const stale = (text: string) => text.replace(' -->Second', ' -->Other');
    const e = editor(stale(DOC));
    e.type('```\n', 'The ');
    e.typeAfter('```\n', 'soon.\n');
    expect(e.shown()).toBe(DONE.replace(']Second', ']Other'));
    for (let i = 0; i < 4; i++) e.undo();
    e.typeAfter('```\n', 'soon.\n');
    expect(e.shown()).toBe(DONE.replace(']Second', ']Other'));
    for (let i = 0; i < 4; i++) e.undo();
    for (let i = 0; i < 4; i++) e.redo();
    e.cut('```\n');
    e.cut('```\n');
    expect(e.text()).toBe(stale(DOC));
  });

  it('does the same when an undo, a switch of the view and an agent come in between', () => {
    const doc = DOC.replace(' -->Second', ' -->Other');
    const e = editor(doc);
    e.type('```\n', 'The ');
    e.typeAfter('```\n', 'soon.\n');
    e.switchView();
    for (let i = 0; i < 4; i++) e.undo();
    e.fromHost({ from: e.text().length, insert: 'More.\n' });
    e.typeAfter('```\n', 'soon.\n');
    expect(e.shown()).toBe(DONE.replace(']Second', ']Other') + 'More.\n');
  });

  it('takes an update from an agent after most of the text is deleted', () => {
    const doc = commented('Start.\n\n' + 'Long text. '.repeat(20) + 'word.\n', 'word');
    const e = editor(doc);
    e.type('```\n', 'Start');
    e.edit({ from: e.text().indexOf('```'), to: e.text().length });
    e.fromHost({ from: e.text().length, insert: 'More.\n' });
    expect(e.shown()).toBe('[word]More.\n');
    e.undo();
    expect(e.shown()).toMatch(/^\[word\]\n```\nStart\./);
  });

  it('takes a comment along that was in a block nothing closed until now', () => {
    // An agent's fence: the parser read the comment on, and would not in a closed one.
    const doc = commented('Intro.\n\nThe beta.\n\nEnd.\n', 'beta').replace('The', '```\nThe');
    const e = editor(doc);
    e.typeAfter('```\n', 'beta.\n');
    expect(e.shown()).toBe('Intro.\n\n[beta]\n```\nThe beta.\n```\n\nEnd.\n');
  });

  it('holds for a closing fence taken out and put back', () => {
    const doc = commented(
      '```\ncode\n```\n\nSome words.\n\n```\nmore\n```\n\nLast words.\n',
      'Some',
      'Last',
    );
    const e = editor(doc);
    const at = doc.indexOf('```\n\n');
    e.edit({ from: at, to: at + 3 });
    expect(e.ids()).toEqual(['Some', 'Last']);
    e.edit({ from: e.text().indexOf('code\n') + 5, insert: '```' });
    expect(e.text()).toBe(doc);
  });

  it('knows the first place of ones that one block after another takes in', () => {
    const doc = commented('~~~\ncode\n~~~\n\nAlpha words here.\n\nEnd.\n', 'Alpha', 'words');
    const e = editor(doc);
    const at = (what: string) => e.text().indexOf(what);
    e.edit({ from: at('End.'), insert: '~~~\n' });
    e.edit({ from: at('<!--'), insert: '~~~\n' });
    const both = e.shown();
    expect(both).toContain('\n\n[Alpha]\n[words]\n~~~\nAlpha words here.\n\n~~~\n');
    // The typed fence closes the first block now: they stood in it, and their words do not.
    const close = doc.indexOf('~~~\n\n');
    e.edit({ from: close, to: close + 4 });
    expect(e.shown()).toBe(shown(doc).replace('\n~~~\n\n', '\n\n~~~\n').replace('End', '~~~\nEnd'));
    e.edit({ from: close, insert: '~~~\n' });
    expect(e.shown()).toBe(both);
  });

  it('finds their places by their words when the file was closed before the fence', () => {
    const e = editor(DOC);
    e.type('```\n', 'The ');
    e.reopen();
    e.typeAfter('```\n', 'soon.\n');
    expect(e.shown()).toBe(DONE);
  });

  it('leaves alone one that was moved since', () => {
    const e = editor(DOC);
    e.type('```\n', 'The ');
    // An agent puts it on other words.
    const marker = /<!-- @comment\{[^\n]*?"id":"Second"[^\n]*?\} -->\n/.exec(e.text())![0];
    const from = e.text().indexOf(marker);
    e.fromHost([
      { from, to: from + marker.length },
      { from: e.text().indexOf('First words') + 6, insert: marker.trimEnd() },
    ]);
    e.typeAfter('```\n', 'soon.\n');
    expect(e.shown()).toMatch(/^\[First\]First \[Second\]words\.\n/);
    expect(e.ids()).toHaveLength(6);
  });
});

it('knows the place of a comment whose words are gone in the other view too', () => {
  const doc = commented('Top.\n\nSome old words.\n\n```js\nrun();\n```\n', 'old').replace(
    ' -->old',
    ' -->new',
  );
  const e = editor(doc);
  e.type('```', 'Top.');
  expect(e.shown()).toMatch(/^\[old\]\n```Top\./);
  // A blank line above the block, right in front of its fence.
  e.edit({ from: e.text().indexOf('```'), insert: '\n' });
  e.type('\n', 'Top.');
  e.switchView();
  e.typeAfter('\n```', 'Top.');
  expect(e.shown()).toBe('\n```\nTop.\n```\n\nSome [old]new words.\n\n```js\nrun();\n```\n');
});

it('keeps the caret on its line when a marker comes in there', () => {
  // The marker is on a line of its own, as agents write them.
  const doc = commented('Up.\nThe beta.\nWater flows.\n\n```js\nrun();\n```\n', 'Water').replace(
    ' -->Water',
    ' -->\nWater',
  );
  const e = editor(doc);
  e.typeAt('```\n', doc.indexOf('The'));
  e.typeAt('```\nNow ', e.text().indexOf('Water flows'));
  expect(e.shown()).toContain('```\nThe beta.\n```\n[Water]\nNow Water flows.\n');

  // A fence the next key makes a word again.
  const f = editor(commented('x```\nThe beta.\n```\n', 'beta'));
  f.cut('x');
  f.typeAt('y', f.text().indexOf('```'));
  expect(f.shown()).toBe('y```\nThe [beta]beta.\n```\n');
});

it('takes a marker that starts the line along when the fence is typed behind it', () => {
  const doc = commented(
    'The beta opens soon.\n\nSecond words.\n\n```js\nrun();\n```\n',
    'The',
    'Second',
  );
  const e = editor(doc);
  e.typeAt('```\n', doc.indexOf(' -->The') + 4);
  expect(e.shown()).toMatch(/^\[The\]\n\[Second\]\n```\nThe beta/);
  e.typeAfter('```\n', 'soon.\n');
  expect(e.shown()).toBe(
    '[The]\n```\nThe beta opens soon.\n```\n\n[Second]Second words.\n\n```js\nrun();\n```\n',
  );

  // With no other fence to run on to, and so in no block that is closed.
  const last = commented('The beta.\n', 'The');
  const f = editor(last);
  f.typeAt('```', last.length - 'The beta.\n'.length);
  expect(f.shown()).toBe('[The]\n```The beta.\n');
});

it('moves each of two markers with one id by itself, as copied text has them', () => {
  const twice = commented('One beta.\n\nTwo beta.\n', 'One', 'Two').replace(
    '"id":"Two"',
    '"id":"One"',
  );
  const e = editor(twice);
  e.edit([
    { from: twice.lastIndexOf('<!--'), insert: '```\n' },
    { from: twice.length, insert: '```\n' },
  ]);
  expect(e.shown()).toBe('[One]One beta.\n\n[One]\n```\nTwo beta.\n```\n');
  e.undo();
  e.edit([
    { from: 0, insert: '```\n' },
    { from: twice.length, insert: '```\n' },
  ]);
  expect(e.shown()).toBe('[One]\n[One]\n```\nOne beta.\n\nTwo beta.\n```\n');
  e.cut('```\n');
  e.cut('```\n');
  expect(e.text()).toBe(twice);

  const code = commented('```\nrun();\nstop();\n```\n', 'run', 'stop').replace(
    '"id":"stop"',
    '"id":"run"',
  );
  const f = editor(code);
  f.edit([
    { from: code.indexOf('```'), to: code.indexOf('```') + 4 },
    { from: code.lastIndexOf('```'), to: code.length },
  ]);
  expect(f.shown()).toBe('[run]run();\n[run]stop();\n');
});

it('takes many comments near the end of the file out of the way', () => {
  const items = Array.from({ length: 24 }, (_, i) => `item${i}x`);
  const doc = commented(
    `Title\n\n${items.map((w) => `- ${w}`).join('\n')}\n\n\`\`\`\n1\n\`\`\`\n`,
    ...items,
  );
  const e = editor(doc);
  e.type('```\n', 'Title');
  expect(e.ids()).toEqual(items);
  e.typeAfter('```\n', 'Title\n');
  expect(e.shown()).toBe('```\n' + shown(doc).replace('Title\n', 'Title\n```\n'));
});

it('puts the comment on a code block in its text when the fences go', () => {
  const doc = commented('Intro.\n\n```js\nfirst();\n\nrun();\n```\n\nEnd.\n', 'run');
  const e = editor(doc);
  expect(e.shown()).toContain('[run]\n```js\nfirst();');
  e.cut('```js\n');
  e.cut('```\n');
  expect(e.shown()).toBe('Intro.\n\nfirst();\n\n[run]run();\n\nEnd.\n');
  expect(parseComments(e.text()).comments[0].recoveredAnchor).toBeUndefined();
});

describe('an example of a marker in code', () => {
  const MARKER = commented('sample\n', 'sample').replace('sample\n', '');
  const EXAMPLE = `Text.\n\n\`\`\`md\n${MARKER}sample\n\`\`\`\n`;

  it('stays there', () => {
    const e = editor(EXAMPLE);
    e.type('```\n', 'Text.');
    e.type('more ', 'sample\n');
    expect(e.shown()).toBe('```\nText.\n\n```md\n[sample]more sample\n```\n');
  });

  it('stays there while its fences are made longer', () => {
    const e = editor(commented(EXAMPLE, 'Text'));
    e.type('`', '```md');
    // Nothing closes the block here, and the parser reads what is in it.
    expect(e.ids()).toEqual(['Text', 'sample']);
    e.switchView();
    e.typeAfter('`', 'sample\n```');
    expect(e.shown()).toBe('[Text]Text.\n\n````md\n[sample]sample\n````\n');
    expect(e.ids()).toEqual(['Text']);

    const f = editor(EXAMPLE);
    f.cut('```\n', EXAMPLE.indexOf('sample\n'));
    f.typeAfter('```\n', ' -->sample\n');
    expect(f.text()).toBe(EXAMPLE);
  });

  it('is a comment from the time it is out of the code', () => {
    const isMoved = (e: ReturnType<typeof editor>) => {
      expect(e.ids()).toEqual(['sample']);
      e.type('```\n', 'sample\n');
      e.typeAfter('```\n', '```\nsample\n');
      expect(e.shown()).toBe('Text.\n\n[sample]\n```\nsample\n```\n');
    };
    const e = editor(EXAMPLE);
    e.type('`', '```md');
    e.cut('````md\n');
    e.cut('```\n');
    isMoved(e);
    const f = editor(EXAMPLE);
    const [open, close] = [EXAMPLE.indexOf('```md'), EXAMPLE.lastIndexOf('```')];
    f.edit([
      { from: open, to: open + 6 },
      { from: close, to: close + 4 },
    ]);
    isMoved(f);
  });

  it('stays in the fence of a quote, where the parser reads it, when another one changes', () => {
    const doc = commented(
      `Text here.\n\n> \`\`\`md\n> ${MARKER}sample\n> \`\`\`\n\nEnd.\n`,
      'here',
    );
    const e = editor(doc);
    e.type('```\n', 'Text');
    e.typeAfter('```\n', 'here.\n');
    expect(e.shown()).toBe(
      '[here]\n```\nText here.\n```\n\n> ```md\n> [sample]sample\n> ```\n\nEnd.\n',
    );
  });
});

describe('fences the pattern for them does not find', () => {
  it('takes a comment out of one in a quote', () => {
    const doc = commented('Intro.\n\n> Some words.\n> The beta opens.\n\nEnd.\n', 'beta');
    const e = editor(doc);
    e.type('> ```\n', '> The ');
    e.typeAfter('> ```\n', 'opens.\n');
    expect(e.shown()).toBe(
      'Intro.\n\n[beta]\n> Some words.\n> ```\n> The beta opens.\n> ```\n\nEnd.\n',
    );
    e.cut('> ```\n');
    e.cut('> ```\n');
    expect(e.text()).toBe(doc);
  });

  it('puts a comment back when frontmatter that held a fence is no longer any', () => {
    const doc = commented('---\ntitle: x\n---\n\nSome\nwords here.\n', 'words');
    const e = editor(doc);
    e.edit({ from: doc.indexOf('Some') + 'Some\n'.length, insert: '```\n' });
    expect(e.shown()).toBe('---\ntitle: x\n---\n\nSome\n[words]\n```\nwords here.\n');
    e.type('```\n', 'title');
    // The first fence opens a block now, and the second one closes it.
    e.cut('\n---\n', 5);
    expect(e.shown()).toBe('---\n```\ntitle: x\nSome\n```\n[words]words here.\n');
  });

  it('counts the text after a byte-order mark as the start of its line', () => {
    const doc = commented('\uFEFFThe beta.\n', 'beta');
    const e = editor(doc);
    e.edit([
      { from: 1, insert: '```\n' },
      { from: doc.length, insert: '```\n' },
    ]);
    expect(e.shown()).toBe('\uFEFF[beta]\n```\nThe beta.\n```\n');
    e.cut('```\n');
    e.cut('```\n');
    expect(e.text()).toBe(doc);
  });
});

describe('text edited while it is in the block', () => {
  /** A fence around `text`, `change` made in it, and the fence taken out. */
  const fencedWhile = (text: string, change: (e: ReturnType<typeof editor>) => void) => {
    const e = editor(text);
    e.edit([
      { from: 0, insert: '```\n' },
      { from: text.length, insert: '```\n' },
    ]);
    change(e);
    e.cut('```\n');
    e.cut('```\n');
    return e.shown();
  };

  it('puts no line break in a line that was joined to the one above', () => {
    const own = commented('First line.\nWater flows.\n', 'Water').replace(' -->W', ' -->\nW');
    const joined = fencedWhile(own, (e) => e.cut('\n', e.text().indexOf('line.')));
    expect(joined).toBe('First line.[Water]Water flows.\n');
  });

  describe('two comments whose places became one, one of them on a line of its own', () => {
    /** `Stay`, then a line with a comment in it, then one with its comment above it. */
    const doc = commented('Stay\nDrop Old\nKeep\n', 'Old', 'Keep').replace(
      ' -->Keep',
      ' -->\nKeep',
    );

    it('puts no line break between them when both come back', () => {
      const e = editor(doc);
      e.edit({ from: 0, insert: '```\n' });
      expect(e.shown()).toBe('[Old]\n[Keep]\n```\nStay\nDrop Old\nKeep\n');
      e.cut('Drop Old\n');
      e.cut('```\n');
      expect(e.shown()).toBe('Stay\n[Keep]\n[Old]Keep\n');
    });

    it('puts none in when the other never left', () => {
      const e = editor(doc);
      e.edit([
        { from: doc.indexOf('Drop'), insert: '```\n' },
        { from: doc.indexOf('Old\n') + 'Old\n'.length, insert: '```\n' },
      ]);
      expect(e.shown()).toBe('Stay\n[Old]\n```\nDrop Old\n```\n[Keep]\nKeep\n');
      e.cut('```\nDrop Old\n```\n');
      expect(e.shown()).toBe('Stay\n[Keep]\n[Old]Keep\n');
    });
  });

  it('puts one line break behind frontmatter for all the comments that go there', () => {
    const e = editor(commented('title: one two\n---', 'one', 'two'));
    e.edit({ from: 0, insert: '```\n' });
    const fence = e.text().indexOf('```');
    e.edit({ from: fence, to: fence + 3, insert: '---' });
    expect(e.shown()).toBe('---\ntitle: one two\n---\n[one]\n[two]\n');
  });

  it('leaves a line that was emptied', () => {
    const doc = commented('Water flows.\n\nEnd.\n', 'Water');
    expect(fencedWhile(doc, (e) => e.cut('Water flows.'))).toBe('[Water]\n\n\nEnd.\n');
  });

  it('writes no marker into what cannot hold one', () => {
    const doc = commented('Some words here.\n', 'words');
    const quoted = fencedWhile(doc, (e) => {
      e.type('`', 'Some');
      e.type('`', ' here');
    });
    expect(quoted).toBe('[words]`Some words` here.\n');
  });

  it('writes a marker from before pipes were escaped so that a table can hold it', () => {
    const table = commented('| a | b |\n| - | - |\n| cell | c |\n', 'cell').replace(
      '"text":"on cell"',
      '"text":"a|b"',
    );
    const e = editor(table);
    e.edit([
      { from: 0, insert: '```\n' },
      { from: table.length, insert: '```\n' },
    ]);
    e.cut('```\n');
    e.cut('```\n');
    expect(e.shown()).toBe(shown(table));
    expect(e.text()).not.toContain('a|b');
    expect(parseComments(e.text()).comments).toMatchObject([{ text: 'a|b' }]);
  });
});

it('keeps a comment on its own words when the block has them earlier too', () => {
  const doc = commented('Run.\n\nRUN.\n', 'RUN')
    .replace('"anchor":"RUN"', '"anchor":"Run"')
    .replace('RUN.', 'Run.');
  const e = editor(doc);
  e.edit([
    { from: 0, insert: '```\n' },
    { from: doc.length, insert: '```\n' },
  ]);
  expect(e.shown()).toBe('[RUN]\n```\nRun.\n\nRun.\n```\n');
  const { comments, cleanMarkdown } = parseComments(e.text());
  expect(comments[0].wordsAt).toBe(cleanMarkdown.lastIndexOf('Run'));
  // Another one's text: this comment's stays.
  e.typeAfter('x', '```\nR');
  expect(parseComments(e.text()).comments).toMatchObject([{ anchor: 'Run' }]);
});

it('sees a comment that has an example of how one begins above it', () => {
  const doc = commented('The prefix is `<!-- @comment{`.\n\nReview this.\n', 'this');
  const e = editor(doc);
  e.edit([
    { from: doc.indexOf('Review'), insert: '```\n' },
    { from: doc.length, insert: '```\n' },
  ]);
  expect(e.ids()).toEqual(['this']);
  expect(parseComments(e.text()).cleanMarkdown).toBe(
    'The prefix is `<!-- @comment{`.\n\n```\nReview this.\n```\n',
  );
});

it('keeps the marker of one comment out of the words of another', () => {
  const doc = commented('Bravo one\nbravo two.\n\n```js\nrun();\n```\n', 'one\nbravo', 'bravo two');
  const e = editor(doc);
  expect(e.shown()).toMatch(/^Bravo \[one\\nbravo\]one\n\[bravo two\]bravo two/);
  e.edit({ from: doc.indexOf('\n<!--') + 1, insert: '```\n' });
  expect(e.text().match(/@comment/g)).toHaveLength(2);
  expect(parseComments(e.text()).comments.map((c) => c.anchor)).toEqual([
    expect.not.stringContaining('comment'),
    'bravo two',
  ]);
});

it('knows a marker right above the text a fence is typed in front of by its place', () => {
  // The same words are further on, in what the fence takes in until it is closed.
  const doc = commented('Bravo one.\n\nBravo one.\n', 'Bravo').replace(' -->Bravo', ' -->\nBravo');
  const e = editor(doc);
  e.typeAt('```\n', doc.indexOf('Bravo one.'));
  e.typeAfter('```\n', 'one.\n');
  e.cut('```\n');
  e.cut('```\n');
  expect(e.text()).toBe(doc);
});
