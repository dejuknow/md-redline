import { expect, test, type Locator, type Page } from '@playwright/test';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { drawnDifferences, drawnPage } from './helpers/edit-parity';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

/**
 * Edit mode draws a document as the reading view does: the same words in the
 * same places and type, so the switch changes nothing on the page. Each case
 * is one document opened in both views. edit-mode.spec.ts holds the older,
 * block by block cases, and everything about editing.
 */

// Wiped with the test home before each run, and inside the folder the server
// may read.
const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, 'fixtures', 'edit-images');
const DIR = resolve(HERE, '..', '.playwright-home', 'parity');
const DOC = resolve(DIR, 'doc.md');

interface ParityCase {
  name: string;
  doc: string;
  /** A dark theme draws body text at a weight of its own, so it is where a
   *  wrong one shows. */
  theme?: string;
  settings?: Record<string, unknown>;
}

const pencil = (page: Page) => page.getByTestId('live-edit-toggle');
const editor = (page: Page) => page.locator('[data-live-editor] .cm-content');

test.beforeAll(() => {
  mkdirSync(DIR, { recursive: true });
  for (const name of ['photo.png', 'badge.png'])
    copyFileSync(resolve(FIXTURES, name), resolve(DIR, name));
});
test.afterAll(() => clearPersistedPreferences());

async function openForReading(page: Page, { doc, theme }: ParityCase) {
  writeFileSync(DOC, doc);
  // Tall enough that the editor draws the whole document.
  await page.setViewportSize({ width: 1280, height: 3000 });
  await page.goto(`/?file=${DOC}`);
  await expect(page.locator('[data-doc-page] .prose > *').first()).toBeAttached();
  // A link fades into its colours, which reads as one between two themes.
  await page.addStyleTag({ content: '*, ::before, ::after { transition: none !important; }' });
  if (theme)
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((i) => i.decode().catch(() => {})));
  });
}

/** Switches to edit mode with nothing revealed: the drawn page, no caret. */
async function openForEditing(page: Page) {
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(300);
}

const TEXT_STYLES: ParityCase[] = [
  {
    name: 'frontmatter, headings, list numbers and code in a dark theme',
    theme: 'catppuccin',
    doc: [
      '---',
      'title: The Agent and Today',
      'description: Use it when someone asks about anything in the notes, or what is waiting.',
      '---',
      '',
      '# A **bold** and *slanted* `chip` title',
      '',
      'Body text with **bold**, *slanted*, ~~struck~~ and `chip` text, at 20:01:42 exactly.',
      '',
      '## A **bold** heading with [a link](https://example.com)',
      '',
      '8. Eight',
      '9. Nine',
      '10. Ten, a number of two digits',
      '11. ## A heading in a list',
      '',
      '### A **bold** third heading',
      '',
      '> Quoted with [a link](https://example.com), **bold** and `chip` text.',
      '',
      '#### A **bold** fourth heading',
      '',
      'See [a **bold** link](https://example.com) here.',
      '',
      '```js',
      'const a = 1; // a note, and "text"',
      '```',
      '',
    ].join('\n'),
  },
];

const CHARACTERS: ParityCase[] = [
  {
    name: 'line separators, which one engine breaks the line at',
    doc: [
      '# Copied notes',
      '',
      'One\u2028\\',
      'two\u2028 with a space\u2028',
      '',
      '- three\u2028\\',
      '  four\u2028',
      '- five',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
  {
    name: 'a line separator after a word longer than the line, line breaks kept',
    doc: `Text ${'https://example.com/' + 'word'.repeat(60)}\u2028\nnext\u2028\nlast.\n\nThe end.\n`,
    settings: { keepLineBreaks: true },
  },
  {
    name: 'lists in a quote, with a quote or a list after them',
    doc: [
      '> - one',
      '> - two',
      '>',
      '> > Deeper.',
      '>',
      '> 1. three',
      '>    - four',
      '>',
      '> - five',
      '>   - six',
      '>',
      '> The end.',
      '',
    ].join('\n'),
  },
  {
    name: 'references, spaces and tabs',
    doc: [
      'Fish &amp; chips, 5&nbsp;km, &lt;tag&gt; and &#8212; a dash.',
      '',
      '## Questions &amp; **answers &copy; now**',
      '',
      'Two  spaces.  Here a\ttab,   three and \t mixed, **bold ** and more.',
      '',
      '   Set in by three spaces, with a line long enough that it has to wrap at the width',
      '\tof the page, &amp; then some more of it after a tab.  ',
      '',
      '-   A wide marker',
      '-\tA tab after it',
      '- Two  spaces',
      '',
      '>   Set in &amp; quoted  twice',
      '',
      '##   A wide mark',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
  {
    name: 'code, breaks, strikes and addresses',
    doc: [
      'Use `` `a` `` or ` x ` or `a   b` here, then ` y`.',
      '',
      'One\\',
      'two.',
      '',
      'Then ~one~ and ~~two~~, about ~5 to ~6.',
      '',
      'Open http://localhost:3000/a or https://example.com?x=1, [[1]](https://example.com).',
      '',
      '![[an embed.png]]',
      '',
      'A comment <!----> with nothing in it.',
      '',
      '\u00a0',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
  {
    // The marker's gutter is no place to break the line.
    name: 'an item that opens with a word too long for its row',
    settings: { contentWidth: 'narrow' },
    doc: [4, 5, 6, 7, 8]
      .map((n) => `- \`${'aVeryLongName:'.repeat(n)}\`; then text.\n`)
      .concat('\n1. `' + 'aVeryLongName:'.repeat(6) + '`; then text.\n', '\nThe end.\n')
      .join(''),
  },
];

/** HTML tags in a line of text. */
const HTML_IN_TEXT: ParityCase[] = [
  {
    name: 'HTML elements in text',
    doc: [
      '# Keys <sup>new</sup>',
      '',
      'Press <kbd>Ctrl</kbd> + <kbd>C</kbd> for <b>bold</b>, <i>italic</i>, <strong>strong</strong>, <em>stressed</em>, <code>code</code>, <a href="https://example.com">a link</a> and <mark>marked</mark>.',
      '',
      // No tag after a letter that kerns with what follows (`w,`): a hidden tag
      // splits a run of letters, and a browser kerns only within one.
      'H<sub>2</sub>O and x<sup>2</sup>.',
      '',
      '<del>old</del> and <ins>added</ins>, <s>struck</s>.',
      '',
      '<samp>out</samp> and <var>n</var>, <tt>tt</tt>.',
      '',
      '<q>said</q> and <u>under</u>.',
      '',
      '- An item with <kbd>Esc</kbd> and <b>**both** at once</b>.',
      '- <i>First</i> word.',
      '',
      '> A quote with <sub>low</sub> text.',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
  {
    name: 'tags the page has no element for, and breaks',
    doc: [
      'Dear <name>, your <order id> ships to <city>.',
      '',
      'One<br>two <br> three<br>',
      'four<br/>',
      '',
      '- item <name>',
      '- one<br>two',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
];

// Blocks the source writes in a way of its own, and the space around them.
const STRUCTURE: ParityCase[] = [
  {
    name: 'headings and rules in list items',
    doc: [
      '- one',
      '',
      '  ### Three',
      '',
      '  text',
      '',
      '  ***',
      '',
      '  text',
      '',
      '  Two',
      '  lines',
      '  ---',
      '',
      '  - nested',
      '',
      '    #### Four',
      '',
      '    text',
      '',
      '    - deeper',
      '  - back',
      '',
      '  # One',
      '  text',
      '- two',
      '',
      '1. a',
      '   ### Three',
      '   - x',
      '   - y',
      '2. b',
      '   ## Two',
      '   ### Three',
      '   > quoted',
      '3. c',
      '   ### Three',
      '   ```',
      '   code',
      '   ```',
      '   ***',
      '   text',
      '',
      'Text.',
      '',
      '- ## Two',
      '  text',
      '- # One',
      '  - nested',
      '- - - three on a line',
      '    - three',
      '',
      '> - a',
      '>',
      '>   ### Three',
      '>',
      '>   text',
      '>',
      '>   ***',
      '>',
      '>   - x',
      '>',
      '>     ## Two',
      '>     text',
      '> - b',
      '',
      '- a',
      '',
      '  > ## Two',
      '  >',
      '  > text',
      '',
      '- ## Two',
      '',
      '  ### Three',
      '- # One',
      '',
      '  - nested',
      '',
      '  # One',
      '- a',
      '  - ## Two',
      '',
      '  ### Three',
      '',
      '> > - a',
      '> >',
      '> >   ## Two',
      '> >',
      '> >   text',
      '',
      '- a',
      '  ### Three',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
  {
    name: 'blank lines at the top and in lists, two-line headings and link definitions',
    doc: [
      '',
      '',
      'Release plan',
      'for spring',
      '----------',
      '',
      'See the [board][b].',
      '',
      '[b]: https://example.com/board',
      '[n]: https://example.com/notes',
      '',
      '- one',
      '',
      '',
      '- two',
      '  - nested',
      '',
      '',
      '',
      '  after',
      '- three',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
  {
    name: 'code set in by spaces, and items that hold only a list',
    doc: [
      'Run:',
      '',
      '    npm run check',
      '    npm run build',
      '',
      '- item',
      '',
      '      code in it',
      '',
      '- last',
      '',
      'Then:',
      '',
      '- ',
      '  - inner',
      '  - more',
      '- - a',
      '  - b',
      '- ',
      '  - ',
      '    - deep',
      '',
      '1. ',
      '   - inner',
      '2. two',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
  {
    name: 'tables in lists and set in by spaces',
    doc: [
      '- item',
      '',
      '  | A | B |',
      '  | - | - |',
      '  | c | d |',
      '',
      '- two',
      '  - nested',
      '',
      '    | A | B |',
      '    | - | - |',
      '    | e | f |',
      '',
      '1. item',
      '   goes on',
      '   | A | B |',
      '   | - | - |',
      '   | g | h |',
      '2. two',
      '',
      'Text.',
      '',
      '  | A | B |',
      '  | - | - |',
      '  | i | j |',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
  {
    name: 'a table that opens the page',
    doc: '\n| A | B |\n| - | - |\n| c | d |\n\nThe end.\n',
  },
  {
    name: 'a table under nothing but a link definition',
    doc: '[r]: https://example.com\n\n| A | B |\n| - | - |\n| c | d |\n\nThe end.\n',
  },
  {
    name: 'a two-line heading straight above text, with line breaks kept',
    settings: { keepLineBreaks: true },
    doc: 'First\nSecond\n---\nBody.\n\nThe end.\n',
  },
  {
    name: 'quotes in quotes, and rules in them',
    doc: [
      '> One.',
      '>',
      '> > Inner,',
      '> > and on.',
      '>',
      '> Two.',
      '> > > Deep.',
      '',
      'Text.',
      '',
      '> ---',
      '',
      'Text.',
      '',
      '> Above.',
      '>',
      '> ---',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
];

const IMAGES: ParityCase[] = [false, true].flatMap((keepLineBreaks) => {
  const settings = { keepLineBreaks };
  const breaks = keepLineBreaks ? 'with line breaks kept' : 'with lines joined';
  return [
    {
      name: `images above captions and on lines of their own, ${breaks}`,
      settings,
      doc: [
        '![one](photo.png)',
        'A caption.',
        '',
        '[![one](badge.png)](https://example.com)',
        '[![two](badge.png)](https://example.com)',
        '',
        '![one](badge.png)  ',
        '![two](badge.png)',
        '*Another caption.*',
        '',
        'Text ![one](badge.png)<br>',
        'after a tag.',
        '',
        '![one](photo.png)',
        '## A heading',
        '![two](photo.png)',
        '- a list',
        '',
        'The end.',
        '',
      ].join('\n'),
    },
    {
      name: `images in lists and quotes, ${breaks}`,
      settings,
      doc: [
        '- ![one](photo.png)',
        '- two',
        '',
        'Text.',
        '',
        '1. Open it.',
        '   ![one](photo.png)',
        '2. Close it. ![one](badge.png)',
        '   - ![one](photo.png)',
        '   - nested',
        '3. Done.',
        '',
        '- Loose.',
        '',
        '  ![one](photo.png)',
        '',
        '- ![one](photo.png)',
        '',
        '  After it.',
        '',
        '> ![one](photo.png)',
        '>',
        '> Text.',
        '>',
        '> ![one](badge.png)',
        '> A caption.',
        '',
        '> ![one](photo.png)',
        '',
        'The end.',
        '',
      ].join('\n'),
    },
    {
      name: `images straight below other blocks, ${breaks}`,
      settings,
      doc: [
        '- Under a heading:',
        '',
        '  ## Two',
        '  ![one](photo.png)',
        '- ## Head',
        '  ![one](photo.png)',
        '- Under a rule:',
        '',
        '  ***',
        '  ![one](photo.png)',
        '- > quoted',
        '',
        '  ![one](photo.png)',
        '- end',
        '',
        '```',
        'code',
        '```',
        '![one](photo.png)',
        '',
        '> Text.',
        '>',
        '> ## Quoted',
        '',
        '![one](photo.png)',
        '| a | b |',
        '|---|---|',
        '| 1 | 2 |',
        '',
        'Text ![one](badge.png)',
        '| a | b |',
        '|---|---|',
        '| 1 | 2 |',
        '',
        '- - ![one](photo.png)',
        '- - - ![one](photo.png)',
        '    - three',
        '- 1. a',
        '',
        '> ![one](photo.png)',
        '>',
        '> Text.',
        '>',
        '> ![one](photo.png)',
        '',
        '> Text.',
        '>',
        '> ```',
        '> code',
        '> ```',
        '![one](photo.png)',
        '',
        'The end.',
        '',
      ].join('\n'),
    },
  ];
});

// Raw HTML, drawn by the reading view's own pipeline (htmlIslands.ts).
const RAW_HTML: ParityCase[] = [
  {
    name: 'raw HTML blocks',
    doc: [
      '<h1 align="center">Name</h1>',
      '',
      '<p align="center">',
      '  <a href="https://example.com"><img src="badge.png" alt="one"></a>',
      '  <a href="https://example.com"><img src="badge.png" alt="two"></a>',
      '</p>',
      '',
      '<div align="center">',
      '',
      '**Bold** and [a reference][r]',
      '',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '</div>',
      '',
      '---',
      '',
      '## Two',
      '',
      '<a id="here"></a>',
      '',
      '### Three',
      '',
      '<details open>',
      '<summary>Shown</summary>',
      '',
      'Text.',
      '',
      '- one',
      '- two',
      '',
      '</details>',
      '',
      '<h3>Raw three</h3>',
      '',
      '### Three',
      '',
      'Text with <h3>a heading</h3> in it.',
      '',
      '> quoted',
      '',
      '<ul><li>one</li><li><h3>two</h3></li></ul>',
      '',
      '```',
      'code',
      '```',
      '<p>tight</p>',
      '',
      '<script>',
      'gone()',
      '</script>',
      '',
      'Text.',
      '<div>tight</div>',
      '',
      '<hr>',
      '',
      'The end.',
      '',
      '[r]: https://example.com',
      '',
    ].join('\n'),
  },
  {
    name: 'raw HTML in list items',
    doc: [
      'Text.',
      '',
      '1. one',
      '',
      '   <details open>',
      '   <summary>Shown</summary>',
      '',
      '   text',
      '',
      '   ```',
      '   code',
      '     further in',
      '   ```',
      '',
      '   </details>',
      '',
      '2. two',
      '   - deep',
      '',
      '     <h3>Head</h3>',
      '',
      '     after',
      '',
      '- tight',
      '  <div>raw</div>',
      '- next',
      '',
      '  <h2>Two</h2>',
      '- last',
      '',
      '  <h3>Three</h3>',
      '',
      '### Three',
      '',
      'The end.',
      '',
    ].join('\n'),
  },
];

const comment = (id: string, anchor: string) =>
  `<!-- @comment${JSON.stringify({ id, anchor, text: 'Check', author: 'User', timestamp: '2026-01-01T00:00:00.000Z' })} -->`;

const COMMENTS: Parity[] = [
  {
    name: 'comments on part of a quote',
    doc: [
      'Text.',
      '',
      `> ${comment('a', 'Alpha and')}Alpha and the rest of the quote, whose last line`,
      `> ends ${comment('b', 'over here.')}over here.`,
      '',
      'Text.',
      '',
      `> - ${comment('c', 'one')}one **bold** item`,
      '>',
      `> - another ${comment('d', 'bold end')}**bold** end`,
      '',
      'The end.',
      '',
    ].join('\n'),
  },
  {
    name: 'a hidden comment over two lines of a paragraph',
    doc: 'Text.\n\nAlpha <!-- markdownlint-disable first\nsecond --> Bravo.\n\nThe end.\n',
  },
  {
    name: 'a hidden comment over two lines of a paragraph, line breaks kept',
    doc: 'Text.\n\nAlpha <!-- markdownlint-disable first\nsecond --> Bravo.\nCharlie.\n\nThe end.\n',
    settings: { keepLineBreaks: true },
  },
];

for (const group of [COMMENTS, TEXT_STYLES, CHARACTERS, HTML_IN_TEXT, STRUCTURE, IMAGES, RAW_HTML])
  for (const parity of group)
    test(`${parity.name}: both views draw the same page`, async ({ page, browserName }) => {
      for (const proseSize of ['small', 'default', 'large'] as const) {
        await resetTestAppState(page, { enableEditMode: true, proseSize, ...parity.settings });
        await openForReading(page, parity);
        // A busy machine can still be drawing either view, so both are read
        // until they have settled.
        let reading = await drawnPage(page, '[data-doc-page] .prose');
        await expect(async () => {
          reading = await drawnPage(page, '[data-doc-page] .prose');
          expect(reading.words.length).toBeGreaterThan(0);
        }).toPass();
        await openForEditing(page);
        // WebKit snaps a run of text to whole pixels, so a hundredth of a
        // pixel can read as one.
        const left = browserName === 'webkit' ? 1 : 0.5;
        await expect(async () => {
          const editing = await drawnPage(page, '[data-live-editor] .cm-content');
          expect(drawnDifferences(reading, editing, { left }), proseSize).toEqual([]);
        }).toPass({ timeout: 5000 });
      }
    });

// A list marker is no text on the page, so the words above leave it out.
test('a list number keeps clear of its text, whatever its length', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  await openForReading(page, {
    name: '',
    doc: 'Text.\n\n99. a\n100. b\n\nEnd.\n',
  });
  await openForEditing(page);
  const gaps = await editor(page)
    .locator('.cm-md-num')
    .evaluateAll((els) =>
      els.map((el) => {
        const range = document.createRange();
        range.selectNodeContents(el.firstChild!);
        const number = range.getBoundingClientRect();
        let text = el.nextSibling;
        while (text && !text.textContent?.trim()) text = text.nextSibling;
        range.selectNodeContents(text!);
        return Math.round(range.getBoundingClientRect().left - number.right);
      }),
    );
  expect(gaps).toHaveLength(2);
  expect(gaps[0]).toBeGreaterThan(5);
  expect(gaps[1]).toBe(gaps[0]);
});

test("an item's marker stands left of the quote it opens with", async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  await openForReading(page, {
    name: '',
    doc: 'Text.\n\n1. > One\n2. two\n\n- > Three\n- four\n',
  });
  await openForEditing(page);
  const markers = await editor(page).evaluate((root) =>
    [...root.querySelectorAll<HTMLElement>('.cm-md-num, .cm-md-bullet')].map((e) => ({
      left: e.getBoundingClientRect().left,
      style: getComputedStyle(e).fontStyle,
    })),
  );
  expect(markers).toHaveLength(4);
  // Each in line with the plain item's below it.
  for (const [quoted, plain] of [markers.slice(0, 2), markers.slice(2)]) {
    expect(Math.abs(quoted.left - plain.left)).toBeLessThan(0.5);
    expect(quoted.style).toBe('normal');
  }
});

// With the page scrolled to its end, any difference moves the text.
for (const [ending, ends] of Object.entries({
  'text or a list': [
    'The end.\n',
    'The end.',
    '- one\n- two',
    '- one\n- > quoted\n',
    '- one\n\n  ##### Small\n',
    'The end.\n\n<!-- @comment{"id":"a","anchor":"The end.","text":"t","author":"User","timestamp":"2026-01-01T00:00:00.000Z"} -->\n',
  ],
  'a heading or a picture': [
    '# Title\n',
    '### Section',
    '##### Small\n',
    '![one](photo.png)',
    '![one](photo.png)\n',
    '- one\n\n  ![two](photo.png)',
  ],
  'code, a table or a rule': [
    '```\ncode\n```',
    '| A |\n| - |\n| b |\n',
    '***\n',
    '<details><summary>More</summary>\n\ntext\n\n</details>\n',
  ],
  'an HTML comment': ['<!-- a note -->\n', '<!-- a\nnote -->\n', '<!-- markdownlint-disable -->\n'],
})) {
  test(`the page is as tall in both views where it ends in ${ending}`, async ({ page }) => {
    await resetTestAppState(page, { enableEditMode: true });
    const height = () =>
      page.evaluate(
        () => document.querySelector('[data-doc-page]')!.getBoundingClientRect().height,
      );
    for (const end of ends) {
      await openForReading(page, { name: '', doc: `Text.\n\n${end}` });
      await page.addStyleTag({ content: '[data-doc-page] { min-height: 0 !important; }' });
      const reading = await height();
      await openForEditing(page);
      await expect(async () => {
        expect(Math.abs((await height()) - reading), end).toBeLessThan(1);
      }).toPass({ timeout: 5000 });
    }
  });
}

test('markers of lists that open on one line stand a level apart beside an image', async ({
  page,
}) => {
  await resetTestAppState(page, { enableEditMode: true });
  await openForReading(page, { name: '', doc: 'Text.\n\n- - - - - ![one](photo.png)\n\nEnd.\n' });
  await openForEditing(page);
  const lefts = await editor(page)
    .locator('.cm-line:has(img.cm-md-image) .cm-md-bullet')
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().left));
  expect(lefts).toHaveLength(5);
  const steps = lefts.slice(1).map((left, i) => Math.round(left - lefts[i]));
  expect(steps[0]).toBeGreaterThan(20);
  expect(new Set(steps).size).toBe(1);
});

test('raw HTML opens to its source where it is clicked, and folds on its triangle', async ({
  page,
}) => {
  await resetTestAppState(page, { enableEditMode: true });
  const doc =
    'Above.\n\n<details>\n<summary>More</summary>\n\nSee [the docs](https://example.com) now.\n\n- beta\n\n</details>\n\nBelow.\n';
  await openForReading(page, { name: '', doc });
  await openForEditing(page);
  const drawn = editor(page).locator('.cm-md-block-html');
  const summary = drawn.locator('summary');
  await expect(drawn.locator('details')).not.toHaveAttribute('open');
  const { height } = (await summary.boundingBox())!;
  await summary.click({ position: { x: 6, y: height / 2 } });
  await expect(drawn.locator('details')).toHaveAttribute('open');
  // The page below has moved down, and a click there lands on its own line.
  await editor(page).locator('.cm-line', { hasText: 'Below.' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' x');
  await expect(editor(page).locator('.cm-line', { hasText: 'Below. x' })).toBeVisible();
  await expect(drawn.locator('details')).toHaveAttribute('open');
  // A link's text, not where it goes.
  await drawn.locator('a').click();
  await expect(drawn).toHaveCount(0);
  await page.keyboard.press('Home');
  await page.keyboard.type('So: ');
  await expect
    .poll(() => readFileSync(DOC, 'utf8'))
    .toBe(doc.replace('See', 'So: See').replace('Below.', 'Below. x'));
  // Arrowing up onto it steps in, too.
  await editor(page).locator('.cm-line', { hasText: 'Above.' }).click();
  await expect(drawn).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await expect(drawn).toHaveCount(0);
});

test('a `<details>` opened in one view is open in the other', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  const fold = (text: string) => `<details>\n<summary>More</summary>\n\n${text}\n\n</details>\n\n`;
  await openForReading(page, {
    name: '',
    doc: `Above.\n\n${fold('First.')}Between.\n\n${fold('Second.')}Below.\n`,
  });
  const top = async (text: string) =>
    (await page.getByText(text, { exact: true }).boundingBox())!.y;
  const openIn = (view: Locator) =>
    view.locator('details').evaluateAll((all) => all.map((d) => (d as HTMLDetailsElement).open));
  const reading = page.locator('.prose').first();
  await reading.locator('summary').nth(1).click();
  await expect.poll(() => openIn(reading)).toEqual([false, true]);
  const before = [await top('Second.'), await top('Below.')];
  await openForEditing(page);
  await expect.poll(() => openIn(editor(page))).toEqual([false, true]);
  const after = [await top('Second.'), await top('Below.')];
  after.forEach((y, i) => expect(Math.abs(y - before[i])).toBeLessThan(1));
  // One closed here is closed there.
  const summary = editor(page).locator('summary').nth(1);
  await summary.click({ position: { x: 6, y: (await summary.boundingBox())!.height / 2 } });
  await expect.poll(() => openIn(editor(page))).toEqual([false, false]);
  await page.getByTestId('live-edit-toggle').click();
  await expect.poll(() => openIn(page.locator('.prose').first())).toEqual([false, false]);
});

test('a drag over raw HTML selects from the words it starts on', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  const doc = 'Above.\n\n<p title="needle">some needle here</p>\n\nBelow.\n';
  await openForReading(page, { name: '', doc });
  await openForEditing(page);
  const drawn = editor(page).locator('.cm-md-block-html');
  const at = await drawn.evaluate((el) => {
    const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(text, 5);
    range.setEnd(text, 6);
    const box = range.getBoundingClientRect();
    return { x: box.left + 1, y: box.top + box.height / 2 };
  });
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  // Far to the right and below: to the end of the last line.
  await page.mouse.move(at.x + 500, at.y + 400, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.type('gone');
  await expect.poll(() => readFileSync(DOC, 'utf8')).toBe('Above.\n\n<p title="needle">some gone');
});

/** Each comment's highlight, as the boxes it paints, one for each line. */
const highlights = (page: Page, root: string) =>
  page.evaluate((selector) => {
    const out: Record<string, number[][]> = {};
    for (const mark of document.querySelectorAll<HTMLElement>(`${selector} [data-comment-ids]`))
      for (const { left, top, right, bottom } of mark.getClientRects()) {
        const rows = (out[mark.dataset.commentIds!] ??= []);
        const row = rows.find((r) => Math.abs(r[1] - top) < 1 && left <= r[2] + 1);
        if (row) row[2] = Math.max(row[2], right);
        else rows.push([left, top, right, bottom]);
      }
    return out;
  }, root);

test("a comment's highlight is on the same words in both views", async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  const doc = [
    'Text.',
    '',
    `Over ${comment('bold', 'some bold words')}some **bold** words, ${comment('link', 'a link and code')}a [link](https://example.com) and \`code\`,`,
    `${comment('entity', 'R&D here')}R&amp;D here, ${comment('wrap', 'and a line that wraps')}and a line`,
    'that wraps. Part of **some **' + `${comment('part', 'bold text')}**bold text**.`,
    '',
    `- ${comment('items', 'one bold\ntwo')}one **bold**`,
    '- two',
    '- three',
    '',
    comment('code', 'const x = 1;'),
    '```js',
    'const x = 1;',
    'let y;',
    '```',
    '',
    '| A | B |',
    '| - | - |',
    `| ${comment('cell', 'cell bold')}cell **bold** one | two |`,
    '',
  ].join('\n');
  await openForReading(page, { name: '', doc });
  await expect(page.locator('.prose [data-comment-ids]').first()).toBeVisible();
  const reading = await highlights(page, '[data-doc-page] .prose');
  expect(Object.keys(reading).sort()).toEqual(
    ['bold', 'cell', 'code', 'entity', 'items', 'link', 'part', 'wrap'].sort(),
  );
  await openForEditing(page);
  await expect(async () => {
    const editing = await highlights(page, '[data-live-editor] .cm-content');
    expect(Object.keys(editing).sort()).toEqual(Object.keys(reading).sort());
    for (const [id, rows] of Object.entries(reading)) {
      expect(editing[id].length, id).toBe(rows.length);
      rows.forEach((row, i) =>
        row.forEach((x, k) => expect(Math.abs(editing[id][i][k] - x), id).toBeLessThanOrEqual(1)),
      );
    }
  }).toPass({ timeout: 5000 });
  // Typing in it keeps the comment on the text the page shows.
  await editor(page)
    .locator('.cm-line', { hasText: 'Over some' })
    .getByText('bold')
    .first()
    .click();
  await page.keyboard.type('X');
  await expect
    .poll(() => /"id":"bold","anchor":"([^"]*)"/.exec(readFileSync(DOC, 'utf8'))?.[1])
    .toMatch(/^some (?=.*X)[boldX]+ words$/);
});

test('what is wider than the column scrolls and fades alike in both views', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  const wide = 'a_name_with_no_place_to_break_that_goes_on_and_on_for_ever';
  const row = (cell: string) => `| ${Array(5).fill(cell).join(' | ')} |`;
  const table = [row('Head'), row('-'), row(`\`${wide}\``)].join('\n');
  const island = `<div>\n<table><tr>${`<td><code>${wide}</code></td>`.repeat(5)}</tr></table>\n</div>`;
  const look = (codeBox: string) =>
    page.evaluate((codeBox) => {
      const code = [...document.querySelectorAll(codeBox)];
      const tables = [...document.querySelectorAll('[data-doc-page] .table-scroll')];
      return {
        code: code.map((e) => [e.clientWidth, e.scrollWidth]),
        fades: tables.map((t) => [
          getComputedStyle(t, '::before').opacity,
          getComputedStyle(t, '::after').opacity,
        ]),
        alt: [...document.querySelectorAll('[data-doc-page] img:not(.cm-widgetBuffer)')].map(
          (i) => getComputedStyle(i).textIndent,
        ),
      };
    }, codeBox);
  await openForReading(page, { name: '', doc: '```\nx\n```\n' });
  // The longest code that fits, by the width of one character.
  const fits = await page.evaluate(() => {
    const pre = document.querySelector('.prose pre')!;
    const { paddingLeft, paddingRight } = getComputedStyle(pre);
    const r = document.createRange();
    r.selectNodeContents(pre.querySelector('code')!.firstChild!);
    const text = pre.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
    return Math.floor(text / r.getClientRects()[0].width);
  });
  const fence = (n: number) => `\`\`\`\n${'x'.repeat(n)}\nshort\n\`\`\``;
  const doc = [
    fence(fits),
    fence(fits + 1),
    fence(fits + 40),
    table,
    island,
    '- ![A picture that is not there](missing.png)',
    '',
  ].join('\n\n');
  await openForReading(page, { name: '', doc });
  await expect
    .poll(async () => (await look('.prose pre')).fades)
    .toEqual(Array(2).fill(['0', '1']));
  const reading = await look('.prose pre');
  expect(reading.code.map(([client, scroll]) => scroll > client)).toEqual([false, true, true]);
  await openForEditing(page);
  await expect(async () => {
    const editing = await look('.cm-md-code-scroll');
    expect(editing.fades).toEqual(reading.fades);
    expect(editing.alt).toEqual(reading.alt);
    editing.code.forEach((box, i) =>
      box.forEach((w, k) => expect(Math.abs(w - reading.code[i][k]), `box ${i}`).toBeLessThan(2)),
    );
  }).toPass({ timeout: 5000 });
});

// Boxes in columns, none level with its neighbours: the reading view used to
// push them apart by rows, which bent the lines and left them short of a box.
test('a diagram is drawn as Mermaid laid it out in both views', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  const doc = [
    '```mermaid',
    'flowchart LR',
    '  A[Order placed] --> B[Pack the seeds]',
    '  A --> C[Ask the supplier]',
    '  A -->|small| D[Grow in the nursery]',
    '  B --> E[Courier]',
    '  C --> E',
    '  C --> F[Collect in person]',
    '  D --> F',
    '```',
    '',
    'After the diagram.',
    '',
  ].join('\n');
  const drawn = () =>
    page.evaluate(() => {
      const svg = document.querySelector<SVGSVGElement>('.mermaid-block .mermaid-svg svg')!;
      const box = (e: Element) => {
        const r = e.getBoundingClientRect();
        return [r.left, r.top, r.right, r.bottom];
      };
      const nodes = [...svg.querySelectorAll('.node .label-container')].map(box);
      const lines = [...svg.querySelectorAll<SVGPathElement>('path[marker-end]')];
      // How far each line ends from the nearest box.
      const short = lines.map((line) => {
        const p = line
          .getPointAtLength(line.getTotalLength())
          .matrixTransform(line.getScreenCTM()!);
        return Math.min(
          ...nodes.map(([l, t, r, b]) =>
            Math.hypot(Math.max(l - p.x, 0, p.x - r), Math.max(t - p.y, 0, p.y - b)),
          ),
        );
      });
      return { size: box(svg), nodes, lines: lines.map(box), short };
    });
  await openForReading(page, { name: '', doc });
  await expect(page.locator('.mermaid-block .mermaid-svg svg')).toBeVisible({ timeout: 15_000 });
  // The reading view used to redraw a diagram for 200ms after it came in.
  await page.waitForTimeout(300);
  const reading = await drawn();
  expect(reading.nodes).toHaveLength(6);
  expect(reading.lines, 'one line and one arrowhead for each arrow').toHaveLength(7);
  for (const gap of reading.short) expect(gap).toBeLessThan(8);

  await openForEditing(page);
  await expect(page.locator('.cm-md-block-mermaid .mermaid-svg svg')).toBeVisible();
  const editing = await drawn();
  expect(editing.lines).toHaveLength(7);
  const flat = (d: typeof reading) => [d.size, ...d.nodes, ...d.lines].flat();
  flat(editing).forEach((v, i) => expect(Math.abs(v - flat(reading)[i])).toBeLessThan(0.6));
});

// A system may round a character's width to a whole pixel (Linux does), so the
// editor can't count on the font's own: here it is 8px, not 8.4px.
test('code that fits does not scroll where its characters are narrower', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  const narrow = async () => {
    await page.addStyleTag({
      content: `@font-face {
        font-family: Narrower;
        src: local('Menlo'), local('DejaVu Sans Mono'), local('Liberation Mono'), local('Courier New');
        size-adjust: 94%;
      }
      :root { --font-mono: Narrower !important; }`,
    });
    await page.evaluate(() => document.fonts.load('14px Narrower'));
  };
  const box = (selector: string) =>
    page.evaluate((s) => {
      const e = document.querySelector(s)!;
      const r = document.createRange();
      r.selectNodeContents(e.querySelector('code, .cm-line')!);
      return {
        client: e.clientWidth,
        scroll: e.scrollWidth,
        text: r.getBoundingClientRect().width,
      };
    }, selector);
  await openForReading(page, { name: '', doc: `\`\`\`\n${'x'.repeat(80)}\n\`\`\`\n` });
  await narrow();
  const reading = await box('.prose pre');
  expect(reading.text).toBeLessThan(80 * 8.4 - 10);
  expect(reading.scroll).toBe(reading.client);
  await openForEditing(page);
  const editing = await box('.cm-md-code-scroll');
  expect(Math.abs(editing.scroll - reading.scroll)).toBeLessThan(2);
});

// The reading view draws a comment's delimiters without them being text, so
// only what is below one is compared.
test('a comment the page shows takes the same room in both views', async ({ page }) => {
  const notes = [
    '<!-- one\ntwo\nthree -->',
    '<!--one\ntwo-->',
    '> Text\n>\n> <!-- one\n> two -->',
    '- a\n  <!-- note -->\n- b\n  <!-- first -->\n  <!-- second -->\n- c',
    '> - Item\n> <!-- note -->',
    '> <!-- a -->\n> <!-- b -->',
    '> <!-- a -->\n>\n> <!-- b -->',
    '> <!-- a -->\n> ```\n> code\n> ```\n> <!-- b -->',
    '> <!-- a -->\n> > Deeper.\n>\n> <!-- b -->',
  ];
  const doc = ['Text.', ...notes.flatMap((note, i) => [note, `After ${i}.`]), ''].join('\n\n');
  // How far each paragraph after a note is from the one before it.
  const steps = async () => {
    const tops = await Promise.all(
      ['Text.', ...notes.map((_, i) => `After ${i}.`)].map(
        async (text) => (await page.getByText(text, { exact: true }).first().boundingBox())!.y,
      ),
    );
    return notes.map((_, i) => tops[i + 1] - tops[i]);
  };
  for (const proseSize of ['small', 'default', 'large'] as const) {
    await resetTestAppState(page, { enableEditMode: true, proseSize });
    await openForReading(page, { name: '', doc });
    const reading = await steps();
    await openForEditing(page);
    await expect(async () => {
      (await steps()).forEach((step, i) =>
        expect(Math.abs(step - reading[i]), `${proseSize}: ${notes[i]}`).toBeLessThan(1),
      );
    }).toPass({ timeout: 5000 });
  }
});

// It is drawn with no height, over the list it holds.
test('the arrow keys reach an item that holds only a list', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  await openForReading(page, { name: '', doc: 'Text.\n\n- one\n- \n  - inner\n- two\n' });
  await openForEditing(page);
  const lines = editor(page).locator('.cm-line');
  await lines.filter({ hasText: 'inner' }).click();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.type('up');
  await expect(lines.nth(3)).toContainText('up');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expect(lines.nth(4)).toContainText('inner!');
});

// An image's margin has to be height the editor knows of (index.css).
test('a click on a picture in a list, and below it, goes where it is', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true, keepLineBreaks: true });
  await openForReading(page, {
    name: '',
    doc: 'Text.\n\n- item\n  ![one](badge.png)\n- two\n  ![two](badge.png)\n- three\n\nThe end.\n',
  });
  await openForEditing(page);
  const lines = editor(page).locator('.cm-line');
  const box = (await editor(page).locator('img[alt="two"]').boundingBox())!;
  await page.mouse.click(box.x + box.width - 3, box.y + box.height / 2);
  await expect(lines.nth(5)).toHaveText('![two](badge.png)');
  await page.keyboard.press('End');
  await page.keyboard.type(' here');
  await expect(lines.nth(5)).toContainText('here');
  await expect
    .poll(() => readFileSync(DOC, 'utf8'))
    .toBe(
      'Text.\n\n- item\n  ![one](badge.png)\n- two\n  ![two](badge.png) here\n- three\n\nThe end.\n',
    );
});

test('a table in a list item is edited in its grid and stays in the item', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  await openForReading(page, {
    name: '',
    doc: '- item\n\n  | A | B |\n  | - | - |\n  | c | d |\n\n- two\n',
  });
  await openForEditing(page);
  await editor(page).locator('td', { hasText: 'd' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type('one');
  await page.keyboard.press('Tab');
  await page.keyboard.type('new');
  await editor(page).locator('.cm-line', { hasText: 'two' }).click();
  await expect
    .poll(() => readFileSync(DOC, 'utf8'))
    .toBe(
      '- item\n\n  | A   | B    |\n  | --- | ---- |\n  | c   | done |\n  | new |      |\n\n- two\n',
    );
});
