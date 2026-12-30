import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { setRailDensity, switchView } from './helpers/strip';
import { withMod } from './helpers/shortcuts';
import { resetTestAppState } from './helpers/test-state';
import {
  expectNoPendingSelection,
  expectPendingSelection,
  pendingSelectionRect,
  pendingSelectionText,
} from './helpers/pending-selection';

/**
 * The comment box opens in the comments margin, beside its passage, whenever
 * the margin can show in Anchored density, and floats as before everywhere
 * else. One box: leaving the margin while it is open moves the same textarea
 * to the floating place, text, caret and focus intact, and it stays floating
 * until it closes.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_DIR = resolve(__dirname, '..', 'node_modules', '.md-redline-e2e');

/** The layout's estimate of a card's height; "beside" means within one. */
const CARD_HEIGHT = 120;
/** The rail's width (RAIL in page-geometry) and the floating box's (w-80). */
const RAIL_WIDTH = 280;
const FLOAT_WIDTH = 320;

const TARGET = 'Failed login attempts are tracked';

function marker(id: string, anchor: string, text: string) {
  return `<!-- @comment${JSON.stringify({
    id,
    anchor,
    text,
    author: 'Reviewer',
    timestamp: '2026-11-01T00:00:00.000Z',
    replies: [],
  })} -->`;
}

/** One comment, far from the target, so the rail has content and a toggle hides it. */
const ONE_COMMENT_DOC = TEST_DOC_BASELINE.replace(
  'All passwords are hashed',
  `${marker('c-far', 'All passwords', 'Which bcrypt cost?')}All passwords are hashed`,
);

/** Cards all around the target, and an orphan at the top of the rail. */
const CROWDED_DOC =
  TEST_DOC_BASELINE.replace(
    'Users must provide valid credentials',
    `${marker('c-1', 'Users must provide', 'Above one')}Users must provide valid credentials`,
  )
    .replace(
      'The system validates all inputs',
      `${marker('c-2', 'The system validates', 'Above two')}The system validates all inputs`,
    )
    .replace(
      'Rate limiting prevents',
      `${marker('c-3', 'Rate limiting', 'Same line')}Rate limiting prevents`,
    )
    .replace('per IP address', `${marker('c-4', 'per IP address', 'Right after')}per IP address`)
    .replace(
      'temporarily locked',
      `${marker('c-5', 'temporarily locked', 'Below one')}temporarily locked`,
    ) + `\n${marker('c-orphan', 'a phrase this file never had', 'Lost its anchor')}\n`;

/**
 * Long enough to scroll, with the target well below the first screen. It has a
 * comment, so its gutter is open before the box opens and nothing reflows.
 */
const LONG_DOC = (() => {
  const filler = (n: number) =>
    `Filler paragraph ${n} keeps the page long enough to scroll, so a jump would show.`;
  const before = Array.from({ length: 14 }, (_, i) => filler(i + 1)).join('\n\n');
  const after = Array.from({ length: 14 }, (_, i) => filler(i + 15)).join('\n\n');
  return ONE_COMMENT_DOC.replace('## Section Two', `${before}\n\n## Section Two`) + `\n${after}\n`;
})();

let fixtureDir = '';

test.beforeEach(async ({ page }, testInfo) => {
  mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  fixtureDir = resolve(
    TEMP_FIXTURE_DIR,
    `margin-composer-${process.pid}-${testInfo.retry}-${Date.now()}`,
  );
  mkdirSync(fixtureDir, { recursive: true });
  // Wide enough for the margin rail.
  await page.setViewportSize({ width: 1500, height: 950 });
  await resetTestAppState(page);
});

test.afterEach(() => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

const form = (page: Page) => page.locator('[data-comment-form]');
const field = (page: Page) => page.getByPlaceholder('Add your comment...');
const rail = (page: Page) => page.locator('[data-comments-rail]');

function writeFixture(name: string, content: string) {
  const path = resolve(fixtureDir, name);
  writeFileSync(path, content);
  return path;
}

async function openDoc(
  page: Page,
  content = TEST_DOC_BASELINE,
  name = 'margin-doc.md',
  { withBaseline = false } = {},
) {
  const path = writeFixture(name, content);
  if (withBaseline) {
    // Saved before the file opens, so the app knows a diff is there to show.
    const captured = await page.request.post('/api/baselines', {
      headers: { 'content-type': 'application/json' },
      data: { filePaths: [path], agentName: 'Claude' },
    });
    expect(captured.status()).toBe(201);
    // And a change after it, away from the passage, so the diff has a document to show.
    writeFileSync(path, content.replace('cookie pattern.', 'cookie pattern. Tokens rotate daily.'));
  }
  await page.goto(`/?file=${path}`);
  await expect(page.getByRole('heading', { name: 'Test Document', exact: true })).toBeVisible({
    timeout: 10_000,
  });
  return path;
}

/** Viewport points at the start and end of the first rendered `text`, scrolled into view. */
async function textEnds(page: Page, text: string) {
  return page.evaluate((target) => {
    const walker = document.createTreeWalker(
      document.querySelector('[data-prose-column]')!,
      NodeFilter.SHOW_TEXT,
    );
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const idx = node.textContent!.indexOf(target);
      if (idx < 0) continue;
      const whole = document.createRange();
      whole.setStart(node, idx);
      whole.setEnd(node, idx + target.length);
      const r = whole.getBoundingClientRect();
      const scroller = document.querySelector('[data-doc-page]')!.parentElement!;
      const s = scroller.getBoundingClientRect();
      const scrolled = r.top < s.top + 40 || r.bottom > s.bottom - 40;
      if (scrolled) scroller.scrollTop += r.top - (s.top + s.height / 3);
      const first = document.createRange();
      first.setStart(node, idx);
      first.setEnd(node, idx + 1);
      const last = document.createRange();
      last.setStart(node, idx + target.length - 1);
      last.setEnd(node, idx + target.length);
      const a = first.getBoundingClientRect();
      const b = last.getBoundingClientRect();
      return {
        start: { x: a.left + 1, y: a.top + a.height / 2 },
        end: { x: b.right - 1, y: b.top + b.height / 2 },
        scrolled,
      };
    }
    throw new Error(`Text "${target}" not found`);
  }, text);
}

/**
 * `textEnds`, read until two reads agree: a width transition (the rail coming
 * or going) moves the text for a few frames.
 */
async function settledTextEnds(page: Page, text: string) {
  let ends = await textEnds(page, text);
  for (let i = 0; i < 20; i++) {
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
    const again = await textEnds(page, text);
    if (!again.scrolled && JSON.stringify(again) === JSON.stringify(ends)) break;
    ends = again;
  }
  return ends;
}

/** A real drag across `text`, so the selection arrives the way a reader makes it. */
async function dragSelect(page: Page, text: string) {
  const ends = await settledTextEnds(page, text);
  await page.mouse.move(ends.start.x, ends.start.y);
  await page.mouse.down();
  await page.mouse.move(ends.end.x, ends.end.y, { steps: 6 });
  await page.mouse.up();
  await expect(form(page)).toBeVisible({ timeout: 5000 });
}

const pillComment = (page: Page) => form(page).getByRole('button', { name: 'Comment' });

/** Select by mouse and open the box from the pill. */
async function openBox(page: Page, text = TARGET) {
  await dragSelect(page, text);
  await pillComment(page).click();
  await expect(field(page)).toBeFocused();
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

async function rectOf(page: Page, selector: string): Promise<Rect | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  }, selector);
}

/** The whole box is inside the document's scrollport; returns both rects. */
async function expectBoxInView(page: Page) {
  let out: { box: { y: number; bottom: number }; port: { top: number; bottom: number } } | null =
    null;
  await expect(async () => {
    const box = (await rectOf(page, '[data-comment-form]'))!;
    const port = await page.evaluate(() => {
      const r = document.querySelector('[data-doc-page]')!.parentElement!.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom };
    });
    expect(box.y).toBeGreaterThanOrEqual(port.top - 1);
    expect(box.bottom).toBeLessThanOrEqual(port.bottom + 1);
    out = { box, port };
  }).toPass({ timeout: 3000 });
  return out!;
}

const scrollTopOf = (page: Page) =>
  page.evaluate(() => document.querySelector('[data-doc-page]')!.parentElement!.scrollTop);

/** The box sits in the rail's column, beside the selection's first mark. */
async function expectInMargin(page: Page) {
  await expect(async () => {
    const box = (await rectOf(page, '[data-comment-form]'))!;
    const railBox = (await rectOf(page, '[data-comments-rail]'))!;
    const mark = (await pendingSelectionRect(page))!;
    expect(railBox).not.toBeNull();
    expect(Math.abs(box.x - railBox.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.width - RAIL_WIDTH)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.y - mark.y)).toBeLessThanOrEqual(CARD_HEIGHT);
  }).toPass({ timeout: 3000 });
}

/** Today's floating place: the floating width, just under the selection. */
async function expectFloating(page: Page) {
  await expect(async () => {
    const box = (await rectOf(page, '[data-comment-form]'))!;
    expect(Math.abs(box.width - FLOAT_WIDTH)).toBeLessThanOrEqual(1);
    const mark = await pendingSelectionRect(page);
    if (mark) {
      // Below the selection, or above it when there is no room below.
      const below = Math.abs(box.y - (mark.bottom + 8)) <= 4;
      const above = Math.abs(box.bottom - (mark.y - 8)) <= 4;
      expect(below || above, JSON.stringify({ box, mark })).toBe(true);
    }
  }).toPass({ timeout: 3000 });
}

/**
 * Floating after leaving the margin: the floating width, inside the window.
 * Where exactly is the floating box's own rule, from the selection's snapshot,
 * which a reflow (a narrower window) leaves behind; that is unchanged here.
 */
async function expectFloatingAfterFallback(page: Page) {
  await expect(async () => {
    const box = (await rectOf(page, '[data-comment-form]'))!;
    const viewport = page.viewportSize()!;
    expect(Math.abs(box.width - FLOAT_WIDTH)).toBeLessThanOrEqual(1);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(viewport.width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(viewport.height);
  }).toPass({ timeout: 3000 });
}

/** Marks the textarea node, so a test can tell it is the same element later. */
async function tagField(page: Page) {
  await field(page).evaluate((el) => {
    (el as HTMLTextAreaElement & { __marginTag?: boolean }).__marginTag = true;
  });
}

async function expectSameFieldWithCaret(page: Page, text: string, caret: number) {
  await expect(field(page)).toHaveValue(text);
  const state = await field(page).evaluate((el) => ({
    tagged: (el as HTMLTextAreaElement & { __marginTag?: boolean }).__marginTag === true,
    start: (el as HTMLTextAreaElement).selectionStart,
    end: (el as HTMLTextAreaElement).selectionEnd,
  }));
  expect(state.tagged).toBe(true);
  expect(state.start).toBe(caret);
  expect(state.end).toBe(caret);
}

/**
 * Watches for the "Commenting on" quote in the comment box from now for `ms`:
 * on every animation frame, and on every DOM change (so a quote inserted and
 * taken out again between two frames still counts). The quote belongs to a
 * box whose passage is missing; a box opening beside its highlighted passage
 * must never show it, not even for a frame.
 */
async function startQuoteWatcher(page: Page, ms = 600) {
  await page.evaluate((ms) => {
    const w = window as unknown as { __quote?: { seen: string[]; frames: number; done: boolean } };
    const state = { seen: [] as string[], frames: 0, done: false };
    w.__quote = state;
    const QUOTE = '[data-comment-form] [data-composer-quote]';
    const isQuote = (n: Node) =>
      n instanceof Element &&
      (n.matches('[data-composer-quote]') || n.querySelector('[data-composer-quote]') !== null);
    const mo = new MutationObserver((records) => {
      if (document.querySelector(QUOTE)) state.seen.push('mutation');
      for (const r of records) {
        // Only changes inside the box (or the box itself coming or going).
        const inForm =
          r.target instanceof Element &&
          (r.target.closest('[data-comment-form]') !== null ||
            [...r.addedNodes, ...r.removedNodes].some(
              (n) => n instanceof Element && n.matches('[data-comment-form]'),
            ));
        if (!inForm) continue;
        // Added, or added and taken out again before this callback: the
        // removal record still holds the quote.
        if ([...r.addedNodes].some(isQuote)) state.seen.push('added');
        if ([...r.removedNodes].some(isQuote)) state.seen.push('removed');
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    const start = performance.now();
    const sample = () => {
      state.frames += 1;
      if (document.querySelector(QUOTE)) state.seen.push(`frame ${state.frames}`);
      if (performance.now() - start < ms) requestAnimationFrame(sample);
      else {
        mo.disconnect();
        state.done = true;
      }
    };
    requestAnimationFrame(sample);
  }, ms);
}

/** What the quote watcher saw: the frames sampled and any sighting of the quote. */
async function quoteSightings(page: Page) {
  const handle = await page.waitForFunction(() => {
    const q = (window as unknown as { __quote?: { done: boolean } }).__quote;
    return q?.done ? q : null;
  });
  return (await handle.jsonValue()) as { seen: string[]; frames: number };
}

test.describe('in the margin', () => {
  test('opens the box in the margin beside its passage', async ({ page }) => {
    await openDoc(page);
    await openBox(page);
    await expectInMargin(page);

    // Nothing of the passage or the paragraph after it is under the box.
    const box = (await rectOf(page, '[data-comment-form]'))!;
    const prose = (await rectOf(page, '[data-prose-column]'))!;
    expect(box.x).toBeGreaterThanOrEqual(prose.right);
    const next = await page.evaluate(() => {
      const p = [...document.querySelectorAll('.prose p')].find((el) =>
        el.textContent?.includes('All passwords are hashed'),
      )!;
      const r = p.getBoundingClientRect();
      return { x: r.x, right: r.right, y: r.y, bottom: r.bottom };
    });
    const overlaps = box.x < next.right && box.right > next.x && box.y < next.bottom;
    expect(overlaps).toBe(false);
  });

  test('a triple click moves the box from the word to the start of its paragraph', async ({
    page,
  }) => {
    await page.request.put('/api/preferences', { data: { settings: { quickComment: true } } });
    const words = Array.from({ length: 70 }, (_, i) => (i === 50 ? 'zebra' : `word${i}`)).join(' ');
    await openDoc(page, ONE_COMMENT_DOC.replace('## Section Two', `${words}\n\n## Section Two`));
    const word = (await settledTextEnds(page, 'zebra')).start;
    const line = (await settledTextEnds(page, 'word0')).start;
    expect(word.y).toBeGreaterThan(line.y + 40);

    await page.mouse.dblclick(word.x + 4, word.y);
    await expect(field(page)).toBeVisible();
    const boxTop = async () => (await rectOf(page, '[data-comment-form]'))!.y;
    await expect.poll(boxTop).toBeGreaterThan(line.y);
    const besideWord = await boxTop();
    // The press that makes it a triple click takes in the whole paragraph.
    await page.mouse.down({ clickCount: 3 });
    await page.mouse.up({ clickCount: 3 });
    await expect.poll(() => pendingSelectionText(page)).toContain('word0');
    await expect
      .poll(async () => Math.round(besideWord - (await boxTop())))
      .toBe(Math.round(word.y - line.y));
  });

  for (const scenario of ['comment-free', 'no comments yet', 'crowded'] as const) {
    test(`first frame: ${scenario}`, async ({ page }) => {
      await openDoc(page, scenario === 'crowded' ? CROWDED_DOC : TEST_DOC_BASELINE);
      if (scenario === 'no comments yet') {
        await page.keyboard.press(withMod('\\'));
        await expect(page.locator('[data-rail-empty]')).toBeVisible();
      }
      if (scenario === 'crowded') {
        await expect(page.locator('[data-margin-card-id="c-orphan"]')).toBeVisible();
      }
      await dragSelect(page, TARGET);

      // Read on the first animation frame after the click: what paints first.
      await page.evaluate(() => {
        const w = window as unknown as { __firstFrame?: unknown };
        w.__firstFrame = null;
        window.addEventListener(
          'click',
          () => {
            requestAnimationFrame(() => {
              const rect = (el: Element | Range | null | undefined) => {
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width };
              };
              const formEl = document.querySelector('[data-comment-form]');
              w.__firstFrame = {
                form: rect(formEl),
                visible: formEl ? getComputedStyle(formEl).visibility !== 'hidden' : false,
                focused: document.activeElement?.tagName === 'TEXTAREA',
                prose: rect(document.querySelector('[data-prose-column]')),
                mark: rect(
                  Array.from(
                    (CSS.highlights.get('pending-selection') ?? []) as unknown as Iterable<Range>,
                  )[0],
                ),
                orphan: rect(document.querySelector('[data-margin-card-id="c-orphan"]')),
              };
            });
          },
          { capture: true, once: true },
        );
      });
      await startQuoteWatcher(page);
      await pillComment(page).click();
      const frame = await page.waitForFunction(
        () => (window as unknown as { __firstFrame?: unknown }).__firstFrame,
      );
      const f = (await frame.jsonValue()) as {
        form: Rect | null;
        visible: boolean;
        focused: boolean;
        prose: Rect;
        mark: Rect | null;
        orphan: Rect | null;
      };
      expect(f.form).not.toBeNull();
      expect(f.visible).toBe(true);
      expect(f.focused).toBe(true);
      // Not over the prose column.
      expect(f.form!.x).toBeGreaterThanOrEqual(f.prose.right);
      // At its passage, not in the orphan stack at the top of the rail.
      expect(f.mark).not.toBeNull();
      expect(Math.abs(f.form!.y - f.mark!.y)).toBeLessThanOrEqual(CARD_HEIGHT);
      if (f.orphan) {
        const overlaps = f.form!.y < f.orphan.bottom && f.form!.bottom > f.orphan.y;
        expect(overlaps).toBe(false);
      }
      // The passage is highlighted beside the box: no quote, in any frame.
      const quote = await quoteSightings(page);
      expect(quote.frames).toBeGreaterThan(5);
      expect(quote.seen).toEqual([]);
      await expectInMargin(page);
      // In a crowded rail the neighbours move out of the way: nothing overlaps the box.
      const overlapping = await page.evaluate(() => {
        const box = document.querySelector('[data-comment-form]')!.getBoundingClientRect();
        return [...document.querySelectorAll<HTMLElement>('[data-margin-card-id]')]
          .filter((card) => {
            const r = card.getBoundingClientRect();
            return r.height > 0 && r.top < box.bottom && r.bottom > box.top;
          })
          .map((card) => card.dataset.marginCardId);
      });
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const box = document.querySelector('[data-comment-form]')!.getBoundingClientRect();
              return [...document.querySelectorAll<HTMLElement>('[data-margin-card-id]')].filter(
                (card) => {
                  const r = card.getBoundingClientRect();
                  return r.height > 0 && r.top < box.bottom && r.bottom > box.top;
                },
              ).length;
            }),
          { message: `cards under the box: ${overlapping.join(', ')}` },
        )
        .toBe(0);
    });
  }

  test('opening while the empty margin is still expanding keeps the box off the prose', async ({
    page,
    browserName,
  }) => {
    // Playwright's WebKit matches the sheet's motion-safe width transition
    // nowhere (its computed transition stays `all 0s`), so the empty margin
    // appears at its full width at once and there is no expansion to open in.
    test.skip(browserName === 'webkit', 'no sheet width transition in WebKit here');
    await openDoc(page);
    await dragSelect(page, TARGET);
    // In script, so the box opens inside the gutter's width transition, which
    // a round trip per key press might miss: Cmd+\ shows the empty margin,
    // and Cmd+Enter comes once its width is seen animating.
    const result = await page.evaluate(
      () =>
        new Promise<{ runningAtOpen: boolean; frames: number; overProse: string[] }>((done) => {
          const docPage = document.querySelector<HTMLElement>('[data-doc-page]')!;
          const prose = document.querySelector<HTMLElement>('[data-prose-column]')!;
          const press = (key: string) =>
            document.body.dispatchEvent(
              new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true }),
            );
          const widening = () =>
            [docPage, prose].some((el) =>
              el
                .getAnimations()
                .some(
                  (a) =>
                    a.playState === 'running' &&
                    'transitionProperty' in a &&
                    (a as CSSTransition).transitionProperty === 'width',
                ),
            );
          let runningAtOpen = false;
          let frames = 0;
          const overProse: string[] = [];
          // Every frame after the open, where it paints: a ResizeObserver on
          // the page reports after layout, and a frame is sampled in
          // requestAnimationFrame too, in case nothing resizes.
          let opened = 0;
          const sample = () => {
            if (!opened) return;
            const formEl = document.querySelector<HTMLElement>('[data-comment-form] textarea')
              ? document.querySelector<HTMLElement>('[data-comment-form]')
              : null;
            if (!formEl || getComputedStyle(formEl).visibility === 'hidden') return;
            frames++;
            const box = formEl.getBoundingClientRect();
            const col = prose.getBoundingClientRect();
            if (box.x < col.right - 1) {
              overProse.push(`box.x ${Math.round(box.x)} < prose.right ${Math.round(col.right)}`);
            }
          };
          const observer = new ResizeObserver(sample);
          observer.observe(docPage);
          observer.observe(prose);
          press('\\');
          const start = performance.now();
          const tick = () => {
            if (!opened && widening()) {
              runningAtOpen = true;
              opened = performance.now();
              press('Enter');
            } else if (!opened && performance.now() - start > 1000) {
              opened = performance.now();
              press('Enter');
            }
            if (opened) sample();
            if (opened && performance.now() - opened > 400) {
              observer.disconnect();
              done({ runningAtOpen, frames, overProse });
            } else {
              requestAnimationFrame(tick);
            }
          };
          requestAnimationFrame(tick);
        }),
    );
    expect(result.runningAtOpen).toBe(true);
    expect(result.frames).toBeGreaterThan(5);
    expect(result.overProse).toEqual([]);
    await expect(page.locator('[data-rail-empty]')).toHaveCount(0);
    await expect(field(page)).toBeFocused();
    await expectInMargin(page);
  });

  test('types immediately after opening: pill Comment', async ({ page }) => {
    await openDoc(page);
    await dragSelect(page, TARGET);
    await pillComment(page).click();
    await page.keyboard.type('first keystroke lands');
    await expect(field(page)).toHaveValue('first keystroke lands');
    await expectInMargin(page);
  });

  test('types immediately after opening: Cmd+Enter', async ({ page }) => {
    await openDoc(page);
    await dragSelect(page, TARGET);
    await page.keyboard.press(withMod('Enter'));
    await page.keyboard.type('first keystroke lands');
    await expect(field(page)).toHaveValue('first keystroke lands');
    await expectInMargin(page);
  });

  test('types immediately after opening: quick comment', async ({ page }) => {
    await page.request.put('/api/preferences', { data: { settings: { quickComment: true } } });
    await openDoc(page);
    await dragSelect(page, TARGET);
    await page.keyboard.type('first keystroke lands');
    await expect(field(page)).toHaveValue('first keystroke lands');
    await expectInMargin(page);
    await page.request.put('/api/preferences', { data: { settings: { quickComment: false } } });
  });

  test('set aside and resume stay at the passage', async ({ page }) => {
    await openDoc(page);
    await openBox(page);
    await expectInMargin(page);
    const boxBefore = (await rectOf(page, '[data-comment-form]'))!;
    await field(page).fill('Kept for later');
    await page.keyboard.press('Escape');
    await expect(field(page)).toHaveCount(0);

    const card = page.locator('[data-margin-card-id]', { hasText: 'Kept for later' });
    await expect(card).toBeVisible();
    const cardBox = (await card.boundingBox())!;
    const railBox = (await rail(page).boundingBox())!;
    expect(Math.abs(cardBox.x - railBox.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(cardBox.y - boxBefore.y)).toBeLessThanOrEqual(CARD_HEIGHT);

    await card.getByRole('button', { name: 'Resume draft' }).click();
    await expect(field(page)).toHaveValue('Kept for later');
    await expectInMargin(page);
    const boxAfter = (await rectOf(page, '[data-comment-form]'))!;
    expect(Math.abs(boxAfter.y - cardBox.y)).toBeLessThanOrEqual(CARD_HEIGHT);
  });

  test('posting leaves the new card at the passage, not active', async ({ page }) => {
    await openDoc(page);
    await openBox(page);
    const boxBefore = (await rectOf(page, '[data-comment-form]'))!;
    await field(page).fill('Posted from the margin');
    await page.keyboard.press(withMod('Enter'));
    await expect(field(page)).toHaveCount(0);

    const card = page.locator('[data-margin-card-id]', { hasText: 'Posted from the margin' });
    await expect(card).toBeVisible();
    await expect(card).not.toHaveClass(/border-primary-border/);
    const cardBox = (await card.boundingBox())!;
    expect(Math.abs(cardBox.y - boxBefore.y)).toBeLessThanOrEqual(CARD_HEIGHT);
  });

  test('opening near the bottom scrolls the box into view', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openDoc(page);
    // The last paragraph, low in the window: the box beside it would run past
    // the bottom.
    await dragSelect(page, 'double-submit cookie pattern');
    const markBefore = (await pendingSelectionRect(page))!;
    const scrollBefore = await scrollTopOf(page);
    expect(markBefore.y + 150).toBeGreaterThan(720);
    await pillComment(page).click();
    await expect(field(page)).toBeFocused();
    await expectInMargin(page);

    const commentButton = form(page).getByRole('button', { name: 'Comment' });
    await expect(commentButton).toBeInViewport({ ratio: 1 });
    const box = (await rectOf(page, '[data-comment-form]'))!;
    expect(box.bottom).toBeLessThanOrEqual(720);
    expect(box.y).toBeGreaterThanOrEqual(0);
    const scrolled = (await scrollTopOf(page)) - scrollBefore;
    expect(scrolled).toBeGreaterThan(0);
    expect(scrolled).toBeLessThan(box.height + 24);
  });

  test('opening where the box fits does not scroll', async ({ page }) => {
    await openDoc(page);
    await dragSelect(page, TARGET);
    const scrollBefore = await scrollTopOf(page);
    await pillComment(page).click();
    await expect(field(page)).toBeFocused();
    await expectInMargin(page);
    expect(await scrollTopOf(page)).toBe(scrollBefore);
  });

  test('Cmd+Shift+M only locks the selection', async ({ page }) => {
    await openDoc(page);
    await dragSelect(page, TARGET);
    await page.keyboard.press(withMod('Shift+M'));
    await expectPendingSelection(page);
    await expect(pillComment(page)).toBeVisible();
    await expect(field(page)).toHaveCount(0);
  });

  test('raw view round trip hands the box back at its passage, in view', async ({ page }) => {
    await openDoc(page, LONG_DOC);
    const roundTrip = async () => {
      await switchView(page, 'raw');
      await expect(page.locator('.raw-view')).toBeVisible({ timeout: 5000 });
      await switchView(page, 'rendered');
      await expect(page.locator('.raw-view')).toHaveCount(0);
    };
    const settledScroll = async () => {
      await page.evaluate(
        () => new Promise((r) => setTimeout(() => requestAnimationFrame(() => r(null)), 300)),
      );
      return scrollTopOf(page);
    };

    // Where the round trip leaves the page with no box open: the raw view
    // keeps a scroll of its own, and the page comes back to it.
    await settledTextEnds(page, TARGET);
    const scrollBefore = await scrollTopOf(page);
    expect(scrollBefore).toBeGreaterThan(100);
    await roundTrip();
    const landing = await settledScroll();

    await page.evaluate((top) => {
      document.querySelector('[data-doc-page]')!.parentElement!.scrollTop = top;
    }, scrollBefore);
    await dragSelect(page, TARGET);
    // Opening the box in the margin does not move the page either.
    const scrollAtOpen = await scrollTopOf(page);
    await pillComment(page).click();
    await expect(field(page)).toBeFocused();
    expect(await settledScroll()).toBe(scrollAtOpen);
    await expectInMargin(page);
    await field(page).fill('Across the raw view');
    await switchView(page, 'raw');
    await expect(page.locator('.raw-view')).toBeVisible({ timeout: 5000 });
    await startQuoteWatcher(page, 800);
    await switchView(page, 'rendered');
    await expect(page.locator('.raw-view')).toHaveCount(0);
    // Handed back beside its highlighted passage: no quote, in any frame.
    const quote = await quoteSightings(page);
    expect(quote.frames).toBeGreaterThan(5);
    expect(quote.seen).toEqual([]);

    // The box comes back with its text, at its passage. The page lands where
    // it would have without it, then moves only as far as shows the whole box.
    await expect(field(page)).toHaveValue('Across the raw view');
    await expectInMargin(page);
    const end = await settledScroll();
    const { box, port } = await expectBoxInView(page);
    if (Math.abs(end - landing) > 1) {
      const atEdge = Math.min(Math.abs(box.y - port.top), Math.abs(box.bottom - port.bottom));
      expect(atEdge).toBeLessThanOrEqual(2);
    }
  });

  test('a tab switch hands the box back without scrolling', async ({ page }) => {
    const other = writeFixture('other-doc.md', '# Other Document\n\nNothing to see here.\n');
    await openDoc(page, LONG_DOC);
    await page.locator('button[title="Open file"]').click();
    await page.getByPlaceholder('File path or name...').fill(other);
    await page.getByPlaceholder('File path or name...').press('Enter');
    await expect(page.getByRole('heading', { name: 'Other Document' })).toBeVisible();
    await page.keyboard.press(withMod('Shift+BracketLeft'));
    await expect(page.getByRole('heading', { name: 'Test Document', exact: true })).toBeVisible();

    await openBox(page);
    await expectInMargin(page);
    await field(page).fill('Across a tab switch');
    const scrollBefore = await scrollTopOf(page);
    expect(scrollBefore).toBeGreaterThan(100);

    await page.keyboard.press(withMod('Shift+BracketRight'));
    await expect(page.getByRole('heading', { name: 'Other Document' })).toBeVisible();
    await startQuoteWatcher(page, 800);
    await page.keyboard.press(withMod('Shift+BracketLeft'));
    await expect(page.getByRole('heading', { name: 'Test Document', exact: true })).toBeVisible();

    await expect(field(page)).toHaveValue('Across a tab switch');
    // Handed back beside its highlighted passage: no quote, in any frame.
    const quote = await quoteSightings(page);
    expect(quote.frames).toBeGreaterThan(5);
    expect(quote.seen).toEqual([]);
    await expectInMargin(page);
    expect(Math.abs((await scrollTopOf(page)) - scrollBefore)).toBeLessThanOrEqual(1);
  });

  test('a box handed back below a shorter window scrolls into view', async ({ page }) => {
    // The hand-back focuses its box, so a box that comes back below the bottom
    // of a window that got shorter meanwhile is scrolled into view rather than
    // taking keystrokes off-screen.
    await page.setViewportSize({ width: 1280, height: 900 });
    const other = writeFixture('other-doc.md', '# Other Document\n\nNothing to see here.\n');
    await openDoc(page, ONE_COMMENT_DOC);
    await page.locator('button[title="Open file"]').click();
    await page.getByPlaceholder('File path or name...').fill(other);
    await page.getByPlaceholder('File path or name...').press('Enter');
    await expect(page.getByRole('heading', { name: 'Other Document' })).toBeVisible();
    await page.keyboard.press(withMod('Shift+BracketLeft'));
    await expect(page.getByRole('heading', { name: 'Test Document', exact: true })).toBeVisible();

    // The last line of the document, low in the tall window.
    await openBox(page, 'double-submit cookie pattern');
    await expectInMargin(page);
    await field(page).fill('Written low in a tall window');
    const scrollBefore = await scrollTopOf(page);

    await page.keyboard.press(withMod('Shift+BracketRight'));
    await expect(page.getByRole('heading', { name: 'Other Document' })).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.keyboard.press(withMod('Shift+BracketLeft'));
    await expect(page.getByRole('heading', { name: 'Test Document', exact: true })).toBeVisible();

    await expect(field(page)).toHaveValue('Written low in a tall window');
    await expect(field(page)).toBeFocused();
    await expectInMargin(page);
    // Scrolled by the least that shows it: its bottom sits at the window's.
    const { box, port } = await expectBoxInView(page);
    expect(Math.abs(box.bottom - port.bottom)).toBeLessThanOrEqual(2);
    expect(await scrollTopOf(page)).toBeGreaterThan(scrollBefore);
  });
});

/**
 * Three cards on the paragraph before the target and one earlier in the
 * target's own paragraph: the slot has to push them all up to sit at its
 * passage.
 */
const STACKED_DOC = TEST_DOC_BASELINE.replace(
  'The authentication system supports',
  `${marker('s-1', 'The authentication system', 'Before one')}The authentication system supports`,
)
  .replace(
    'Users must provide valid credentials',
    `${marker('s-2', 'Users must provide', 'Before two')}Users must provide valid credentials`,
  )
  .replace(
    'The system validates all inputs',
    `${marker('s-3', 'The system validates', 'Before three')}The system validates all inputs`,
  )
  .replace(
    'Rate limiting prevents',
    `${marker('s-4', 'Rate limiting', 'Same paragraph')}Rate limiting prevents`,
  );

/** A comment on the first words of the target's line. */
const LINE_START_DOC = TEST_DOC_BASELINE.replace(
  'Rate limiting prevents',
  `${marker('l-1', 'Rate limiting', 'Line start')}Rate limiting prevents`,
);

/** A comment later on that line than its first words. */
const LINE_LATER_DOC = TEST_DOC_BASELINE.replace(
  'brute force attacks',
  `${marker('l-2', 'brute force', 'Mid line')}brute force attacks`,
);

/**
 * The comment's mark and the selection's start on one line, and the margin in
 * document order: the card above the box (`card-first`) or below it.
 */
async function expectSameLineOrder(page: Page, id: string, order: 'card-first' | 'box-first') {
  await expect(async () => {
    const commentMark = (await rectOf(page, `[data-comment-ids="${id}"]`))!;
    const mark = (await pendingSelectionRect(page))!;
    expect(Math.abs(commentMark.y - mark.y), 'both on one line').toBeLessThanOrEqual(1);
    const box = (await rectOf(page, '[data-comment-form]'))!;
    const card = (await rectOf(page, `[data-margin-card-id="${id}"]`))!;
    if (order === 'card-first') {
      expect(box.y).toBeGreaterThanOrEqual(card.bottom);
    } else {
      expect(card.y).toBeGreaterThanOrEqual(box.bottom);
    }
  }).toPass({ timeout: 3000 });
}

/**
 * Samples every card's and the box's rectangle on each animation frame for
 * `ms` after the next `event` (capture phase, so before the app handles it),
 * or from now, and returns the pairs that overlapped in any frame. Nested
 * matches (a draft card inside its positioned wrapper) count once, as the
 * outer element. `stopOverlapSampler` ends a run early.
 */
async function startOverlapSampler(page: Page, event: 'click' | 'keydown' | 'now', ms = 300) {
  await page.evaluate(
    ({ event, ms }) => {
      const w = window as unknown as { __overlaps?: string[] | null; __stopOverlaps?: boolean };
      w.__overlaps = null;
      w.__stopOverlaps = false;
      const run = () => {
        const found = new Set<string>();
        const start = performance.now();
        const sample = () => {
          const all = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-margin-card-id], [data-draft-card], [data-comment-form]',
            ),
          ];
          const outer = all.filter((el) => !all.some((o) => o !== el && o.contains(el)));
          const rects = outer
            .map((el) => {
              const r = el.getBoundingClientRect();
              const name =
                el.dataset.marginCardId ??
                el.dataset.draftCard ??
                (el.hasAttribute('data-comment-form') ? 'box' : '?');
              return { name, r };
            })
            .filter(({ r }) => r.width > 0 && r.height > 0);
          for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
              const a = rects[i].r;
              const b = rects[j].r;
              // 1px of rounding allowed on every edge.
              if (
                a.left < b.right - 1 &&
                b.left < a.right - 1 &&
                a.top < b.bottom - 1 &&
                b.top < a.bottom - 1
              ) {
                found.add(
                  `${rects[i].name}@${Math.round(a.top)}..${Math.round(a.bottom)} x ` +
                    `${rects[j].name}@${Math.round(b.top)}..${Math.round(b.bottom)}`,
                );
              }
            }
          }
          if (performance.now() - start < ms && !w.__stopOverlaps) requestAnimationFrame(sample);
          else w.__overlaps = [...found];
        };
        requestAnimationFrame(sample);
      };
      if (event === 'now') run();
      else window.addEventListener(event, run, { capture: true, once: true });
    },
    { event, ms },
  );
}

async function stopOverlapSampler(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __stopOverlaps?: boolean }).__stopOverlaps = true;
  });
}

async function sampledOverlaps(page: Page) {
  const handle = await page.waitForFunction(
    () => (window as unknown as { __overlaps?: string[] | null }).__overlaps,
  );
  return (await handle.jsonValue()) as string[];
}

/** Waits for a couple of frames, so a rAF-driven placement has run. */
const frames = (page: Page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

/**
 * Closes the explorer and opens it again, a width transition with no scroll
 * (it moves the sheet, and its rail, over a few frames), and expects the box
 * to keep to the rail's column in every frame of both.
 *
 * Every width transition runs four times slower for the check, and each run
 * lasts until they have all finished rather than for a fixed time: how many
 * frames a 150ms transition gets depends on how busy the machine is, and a
 * busy one (late in a full WebKit run) painted too few of them to count as a
 * transition at all. Slower, the same check samples many more frames.
 */
async function expectBoxFollowsExplorerToggles(page: Page, { railMoves = true } = {}) {
  const toggleExplorer = () =>
    page.evaluate(() => {
      // Read where each frame paints: after layout, where the scroller's or
      // the page's resize is reported, by an observer made after the box's
      // own. A read in requestAnimationFrame would come before that frame's
      // layout, and see the box a frame behind whatever it does. Both are
      // watched: the page's width transition can run on after the scroller
      // has stopped.
      const docPage = document.querySelector('[data-doc-page]')!;
      const scroller = docPage.parentElement!;
      const offsets: number[] = [];
      const pageWidths = new Set<number>();
      const observer = new ResizeObserver(() => {
        const box = document.querySelector('[data-comment-form]')!.getBoundingClientRect();
        const railBox = document.querySelector('[data-comments-rail]')!.getBoundingClientRect();
        offsets.push(Math.round((box.x - railBox.x) * 10) / 10);
        pageWidths.add(Math.round(docPage.getBoundingClientRect().width));
      });
      observer.observe(scroller);
      observer.observe(docPage);
      const widthTransitions = () =>
        document
          .getAnimations()
          .filter(
            (a) => 'transitionProperty' in a && (a as CSSTransition).transitionProperty === 'width',
          );
      // Clicked in script, so focus stays in the box.
      const toggle =
        document.querySelector<HTMLButtonElement>('button[aria-label="Close panel"]') ??
        document.querySelector<HTMLButtonElement>('button[title^="Show Explorer"]');
      toggle!.click();
      return new Promise<{ offsets: number[]; pageWidths: number }>((done) => {
        const start = performance.now();
        let idle = 0;
        const tick = () => {
          const running = widthTransitions().filter((a) => a.playState === 'running');
          // Each new transition (the page's is retargeted as the scroller
          // narrows) is slowed in the frame it first shows up.
          for (const a of running) if (a.playbackRate === 1) a.playbackRate = 0.25;
          idle = running.length === 0 ? idle + 1 : 0;
          // Settled: nothing animating for a few frames in a row (the page's
          // transition starts a frame or two after the explorer's).
          if ((idle >= 4 && performance.now() - start > 100) || performance.now() - start > 8000) {
            observer.disconnect();
            done({ offsets, pageWidths: pageWidths.size });
          } else {
            requestAnimationFrame(tick);
          }
        };
        requestAnimationFrame(tick);
      });
    });
  const runs: Array<{ offsets: number[]; pageWidths: number }> = [];
  // Both ways: the rail moves one way, then back.
  for (const direction of ['first', 'back']) {
    const railBefore = (await rectOf(page, '[data-comments-rail]'))!;
    const run = await toggleExplorer();
    runs.push(run);
    const drift = run.offsets;
    const railAfter = (await rectOf(page, '[data-comments-rail]'))!;
    if (railMoves) expect(Math.abs(railAfter.x - railBefore.x), direction).toBeGreaterThan(20);
    expect(drift.length, direction).toBeGreaterThan(5);
    expect(
      drift.filter((d) => Math.abs(d) > 1),
      `${direction}: offsets per frame ${drift.join(', ')}`,
    ).toEqual([]);
  }
  return runs;
}

test.describe('crowded margins, scrolling and a missing passage', () => {
  test('keeps document order around the box in a crowded margin', async ({ page }) => {
    await openDoc(page, STACKED_DOC);
    await expect(page.locator('[data-margin-card-id="s-4"]')).toBeVisible();
    await openBox(page);
    await expectInMargin(page);
    // All four cards come before the passage in the document (s-4 earlier on
    // its line). They lift toward the top to make room, and what still does
    // not fit pushes the box down: it sits below them, in order, never above
    // its passage and never ahead of an earlier card.
    await expect(async () => {
      const box = (await rectOf(page, '[data-comment-form]'))!;
      const mark = (await pendingSelectionRect(page))!;
      expect(box.y).toBeGreaterThanOrEqual(mark.y - 1);
      let prevBottom = -Infinity;
      for (const id of ['s-1', 's-2', 's-3', 's-4']) {
        const card = (await rectOf(page, `[data-margin-card-id="${id}"]`))!;
        expect(card.y, `${id} below the card before it`).toBeGreaterThanOrEqual(prevBottom);
        prevBottom = card.bottom;
      }
      expect(box.y, 'the box below s-4').toBeGreaterThanOrEqual(prevBottom);
      // And no lower than it has to be: at its passage, or just under s-4.
      expect(box.y, 'the box no lower than needed').toBeLessThanOrEqual(
        Math.max(mark.y, prevBottom + 8) + 2,
      );
    }).toPass({ timeout: 3000 });
    // The four cards made room: none is under the box.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const b = document.querySelector('[data-comment-form]')!.getBoundingClientRect();
          return [...document.querySelectorAll<HTMLElement>('[data-margin-card-id]')]
            .filter((card) => {
              const r = card.getBoundingClientRect();
              return r.height > 0 && r.top < b.bottom - 1 && r.bottom > b.top + 1;
            })
            .map((card) => card.dataset.marginCardId);
        }),
      )
      .toEqual([]);
  });

  test("a selection later on the same line opens below the earlier comment's card", async ({
    page,
  }) => {
    // The comment is on the line's first words; the box opens on a word after it.
    await openDoc(page, LINE_START_DOC);
    const card = page.locator('[data-margin-card-id="l-1"]');
    await expect(card).toBeVisible();
    await openBox(page, 'brute force');
    await expectSameLineOrder(page, 'l-1', 'card-first');
  });

  test('a selection earlier on the same line opens above the later comment', async ({ page }) => {
    await openDoc(page, LINE_LATER_DOC);
    await expect(page.locator('[data-margin-card-id="l-2"]')).toBeVisible();
    await openBox(page, 'Rate limiting');
    await expectSameLineOrder(page, 'l-2', 'box-first');
  });

  test('no overlap during the transition', async ({ page }) => {
    await openDoc(page, CROWDED_DOC);
    await expect(page.locator('[data-margin-card-id="c-orphan"]')).toBeVisible();
    await dragSelect(page, TARGET);

    await startOverlapSampler(page, 'click');
    await pillComment(page).click();
    expect(await sampledOverlaps(page), 'overlaps while opening').toEqual([]);
    await expect(field(page)).toBeFocused();
    await expectInMargin(page);

    // Closing with text: the box becomes a draft card in the same place.
    await field(page).fill('Set aside mid-thought');
    await startOverlapSampler(page, 'keydown');
    await page.keyboard.press('Escape');
    expect(await sampledOverlaps(page), 'overlaps while closing').toEqual([]);
    await expect(field(page)).toHaveCount(0);
    await expect(
      page.locator('[data-draft-card]', { hasText: 'Set aside mid-thought' }),
    ).toBeVisible();
  });

  test('scrolls with its passage', async ({ page }) => {
    // Room to scroll a full 300px either way from the target.
    const tail = Array.from(
      { length: 20 },
      (_, i) => `Tail paragraph ${i + 1} leaves room to scroll on past the passage.`,
    ).join('\n\n');
    await openDoc(page, `${LONG_DOC}\n${tail}\n`);
    await openBox(page);
    await expectInMargin(page);
    await page.keyboard.type('Still typing');
    const before = (await rectOf(page, '[data-comment-form]'))!;
    const scrollBefore = await scrollTopOf(page);

    // Up when there is room for it, so the box moves down into plain view.
    const wanted = scrollBefore >= 300 ? -300 : 300;
    await page.evaluate((delta) => {
      const scroller = document.querySelector('[data-doc-page]')!.parentElement!;
      scroller.scrollTo({ top: scroller.scrollTop + delta, behavior: 'instant' });
    }, wanted);
    await frames(page);
    const scrolled = (await scrollTopOf(page)) - scrollBefore;
    expect(Math.abs(scrolled)).toBeGreaterThan(250);
    const after = (await rectOf(page, '[data-comment-form]'))!;
    expect(Math.abs(after.y - before.y + scrolled)).toBeLessThanOrEqual(2);
    expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(1);
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue('Still typing');
    await expectInMargin(page);

    // A width transition with no scroll (the explorer closing or opening
    // moves the sheet, and its rail, over a few frames): the box keeps to the
    // rail's column in every frame of it.
    const scrollAtWidth = await scrollTopOf(page);
    await expectBoxFollowsExplorerToggles(page);
    await expectInMargin(page);
    expect(await scrollTopOf(page)).toBe(scrollAtWidth);
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue('Still typing');
  });

  test('follows its column through the page width transition', async ({ page }) => {
    // A window where the sheet's width is not capped with the explorer open
    // or closed (the Wide Document width raises the cap), and the rail fits
    // with it open: the page's own width changes by the explorer's whole
    // width, in a transition that starts after the scroller's and runs on
    // after the scroller has stopped. The next test's reset puts the
    // preferences back.
    writeFileSync(
      resolve(__dirname, '..', '.playwright-home', '.md-redline.json'),
      JSON.stringify({ settings: { enableResolve: false, docWidth: 'wide' } }),
    );
    await page.setViewportSize({ width: 1250, height: 900 });
    await openDoc(page, LONG_DOC);
    // The page goes on scrolling for a moment after the passage is brought
    // into view at this size; the drag waits for it to stop.
    await settledTextEnds(page, TARGET);
    await expect
      .poll(async () => {
        const before = await scrollTopOf(page);
        await page.waitForTimeout(250);
        return (await scrollTopOf(page)) - before;
      })
      .toBe(0);
    await openBox(page);
    await expectInMargin(page);
    await page.keyboard.type('Through the transition');
    const scrollAtWidth = await scrollTopOf(page);

    // The rail ends where it started (the page's right edge keeps its place
    // in the scroller), but moves while the page's transition trails the
    // scroller's.
    const runs = await expectBoxFollowsExplorerToggles(page, { railMoves: false });
    // The page itself resized over several frames: the uncapped case.
    for (const run of runs) expect(run.pageWidths).toBeGreaterThan(5);
    await expectInMargin(page);
    expect(await scrollTopOf(page)).toBe(scrollAtWidth);
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue('Through the transition');
  });

  test('a card whose passage moves past the open box jumps, never sliding through it', async ({
    page,
  }) => {
    const above = TEST_DOC_BASELINE.replace(
      'This is a test document',
      `${marker('m-1', 'This is a test document', 'Moving card')}This is a test document`,
    );
    const below = TEST_DOC_BASELINE.replace(
      'All passwords are hashed',
      `${marker('m-1', 'All passwords are hashed', 'Moving card')}All passwords are hashed`,
    );
    const path = await openDoc(page, above);
    const card = page.locator('[data-margin-card-id="m-1"]');
    await expect(card).toBeVisible();
    await openBox(page);
    await expectInMargin(page);
    await field(page).fill('Open while the agent edits');
    const box = (await rectOf(page, '[data-comment-form]'))!;
    expect((await card.boundingBox())!.y).toBeLessThan(box.y);
    // While the box is open, the cards' tops do not transition at all.
    expect(await card.evaluate((el) => getComputedStyle(el).transitionProperty)).not.toContain(
      'top',
    );

    // The agent moves the comment from above the passage to below it.
    await startOverlapSampler(page, 'now', 15_000);
    writeFileSync(path, below);
    await expect(async () => {
      const now = (await card.boundingBox())!;
      const boxNow = (await rectOf(page, '[data-comment-form]'))!;
      expect(now.y).toBeGreaterThanOrEqual(boxNow.bottom);
    }).toPass({ timeout: 15_000 });
    await frames(page);
    await stopOverlapSampler(page);
    expect(await sampledOverlaps(page), 'overlaps while the card moved').toEqual([]);
    await expect(field(page)).toHaveValue('Open while the agent edits');

    // Closed, cards slide again.
    await page.keyboard.press('Escape');
    await expect(field(page)).toHaveCount(0);
    await expect
      .poll(() => card.evaluate((el) => getComputedStyle(el).transitionProperty))
      .toContain('top');
  });

  test('a comment whose id is "composer" is a card like any other', async ({ page }) => {
    const doc = TEST_DOC_BASELINE.replace(
      'This is a test document',
      `${marker('composer', 'This is a test document', 'Named like the box')}This is a test document`,
    );
    await openDoc(page, doc);
    const card = page.locator('[data-margin-card-id="composer"]');
    const cardBesideItsMark = async () => {
      const mark = await page.evaluate(() => {
        const el = document.querySelector(
          '[data-comment-ids~="composer"], [data-comment-ids="composer"]',
        );
        return el ? el.getBoundingClientRect().y : null;
      });
      expect(mark).not.toBeNull();
      const r = (await card.boundingBox())!;
      expect(Math.abs(r.y - mark!)).toBeLessThanOrEqual(4);
    };
    await expect(card).toBeVisible();
    await expect(cardBesideItsMark).toPass({ timeout: 3000 });

    await openBox(page);
    await expectInMargin(page);
    // The box sits at the selection, not at the comment's mark.
    await expect(async () => {
      const box = (await rectOf(page, '[data-comment-form]'))!;
      const mark = (await pendingSelectionRect(page))!;
      expect(Math.abs(box.y - mark.y)).toBeLessThanOrEqual(4);
    }).toPass({ timeout: 3000 });
    await expect(card).toBeVisible();
    await expect(cardBesideItsMark).toPass({ timeout: 3000 });
    // The passage is highlighted, so the box shows no quote.
    await expect(form(page).locator('[data-composer-quote]')).toHaveCount(0);
  });

  test('shows the quote when the passage is gone', async ({ page }) => {
    const path = await openDoc(page);
    await openBox(page);
    await expectInMargin(page);
    // The passage is highlighted beside the box, so no quote on screen, but a
    // screen reader still hears what the comment is about.
    await expect(form(page).locator('[data-composer-quote]')).toHaveCount(0);
    await expect(form(page).locator('.sr-only')).toHaveText(`Commenting on: \u201c${TARGET}\u201d`);
    await field(page).fill('Typed before the agent edited');
    const before = (await rectOf(page, '[data-comment-form]'))!;

    // Same length, so nothing reflows: the box has no reason to move.
    const edited = TEST_DOC_BASELINE.replace(TARGET, 'Failed signin attempts are logged');
    expect(edited.length).toBe(TEST_DOC_BASELINE.length);
    await expect(async () => {
      writeFileSync(path, edited);
      await expect(page.locator('.prose')).toContainText('Failed signin attempts are logged', {
        timeout: 2000,
      });
    }).toPass({ timeout: 15_000 });
    await expectNoPendingSelection(page);

    await expect(form(page).locator('[data-composer-quote]')).toBeVisible();
    await expect(form(page).locator('[data-composer-quote]')).toContainText(TARGET);
    await expect(form(page).locator('.sr-only')).toHaveCount(0);
    // And no connector to the old place: there is nothing there to point at.
    await expect(rail(page).locator('.margin-connector')).toHaveCount(0);
    await expect(field(page)).toHaveValue('Typed before the agent edited');
    await expect(async () => {
      const box = (await rectOf(page, '[data-comment-form]'))!;
      const railBox = (await rectOf(page, '[data-comments-rail]'))!;
      expect(Math.abs(box.x - railBox.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(box.width - RAIL_WIDTH)).toBeLessThanOrEqual(1);
      expect(Math.abs(box.y - before.y)).toBeLessThanOrEqual(2);
    }).toPass({ timeout: 3000 });
  });

  test('the click-away on a comment card still sets the draft aside', async ({ page }) => {
    await openDoc(page, ONE_COMMENT_DOC);
    await openBox(page);
    await expectInMargin(page);
    await field(page).fill('Set aside by a card click');

    const card = page.locator('[data-margin-card-id="c-far"]');
    await card.getByText('Which bcrypt cost?').click();
    await expect(field(page)).toHaveCount(0);
    await expect(
      page.locator('[data-draft-card]', { hasText: 'Set aside by a card click' }),
    ).toBeVisible();
  });
});

test.describe('leaving the margin while open', () => {
  const typed = 'Hello margin world';
  const caret = 5;

  async function openAndType(page: Page) {
    await openBox(page);
    await expectInMargin(page);
    await page.keyboard.type(typed);
    await field(page).evaluate((el, at) => {
      (el as HTMLTextAreaElement).setSelectionRange(at, at);
    }, caret);
    await tagField(page);
  }

  async function expectFellBack(page: Page) {
    await expectFloatingAfterFallback(page);
    await expectSameFieldWithCaret(page, typed, caret);
    await expect(field(page)).toBeFocused();
  }

  test('keeps text, caret and focus when the window narrows', async ({ page }) => {
    await openDoc(page);
    await openAndType(page);
    await page.setViewportSize({ width: 900, height: 950 });
    await expect(rail(page)).toHaveCount(0);
    await expectFellBack(page);
  });

  test('keeps text, caret and focus when comments are toggled off', async ({ page }) => {
    await openDoc(page, ONE_COMMENT_DOC);
    await openAndType(page);
    await page.keyboard.press(withMod('\\'));
    await expect(rail(page)).toHaveCount(0);
    await expectFellBack(page);
  });

  test('keeps text, caret and focus when comments are toggled off on a comment-free file', async ({
    page,
  }) => {
    await openDoc(page);
    await openAndType(page);
    await page.keyboard.press(withMod('\\'));
    await expectFellBack(page);
  });

  test('Cmd+\\ with an empty box in an empty margin keeps the comments setting', async ({
    page,
  }) => {
    const withComment = writeFixture('with-comment.md', ONE_COMMENT_DOC);
    await openDoc(page);
    // Nothing typed, so no draft: the box is all the margin holds.
    await openBox(page);
    await expectInMargin(page);
    await tagField(page);
    await page.keyboard.press(withMod('\\'));
    // The box floats and the gutter collapses, as it does for the empty note.
    await expectFloatingAfterFallback(page);
    await expectSameFieldWithCaret(page, '', 0);
    await expect(field(page)).toBeFocused();
    await expect(page.locator('[data-rail-empty]')).toHaveCount(0);
    await expect(rail(page)).toHaveCount(1);

    // Only the empty margin was put away: the comments setting is unchanged,
    // so a file with comments still shows them.
    await page.locator('button[title="Open file"]').click();
    await page.getByPlaceholder('File path or name...').fill(withComment);
    await page.getByPlaceholder('File path or name...').press('Enter');
    await expect(page.locator('[data-margin-card-id="c-far"]')).toBeVisible();
  });

  test('Cmd+\\ with a typed box in an empty margin keeps the comments setting', async ({
    page,
  }) => {
    const withComment = writeFixture('with-comment.md', ONE_COMMENT_DOC);
    await openDoc(page);
    // Typed, so the box holds a draft. It has no card, so the margin is still
    // empty and Cmd+\\ only puts that margin away.
    await openAndType(page);
    await page.keyboard.press(withMod('\\'));
    await expectFellBack(page);
    await expect(rail(page)).toHaveCount(1);
    // More typing in the floating box leaves the gutter shut.
    const pageWidth = async () => (await rectOf(page, '[data-doc-page]'))!.width;
    // The gutter collapses with a transition; sample once it has finished.
    let settled = -1;
    await expect(async () => {
      const a = await pageWidth();
      await page.waitForTimeout(250);
      settled = await pageWidth();
      expect(settled).toBe(a);
    }).toPass({ timeout: 3000 });
    await page.keyboard.type(' and more');
    await page.evaluate(
      () => new Promise((r) => setTimeout(() => requestAnimationFrame(() => r(null)), 400)),
    );
    expect(await pageWidth()).toBe(settled);
    await expectFloatingAfterFallback(page);

    await page.locator('button[title="Open file"]').click();
    await page.getByPlaceholder('File path or name...').fill(withComment);
    await page.getByPlaceholder('File path or name...').press('Enter');
    await expect(page.locator('[data-margin-card-id="c-far"]')).toBeVisible();
  });

  test('keeps text, caret and focus on a switch to List density', async ({ page }) => {
    await openDoc(page, ONE_COMMENT_DOC);
    await openAndType(page);
    // Dispatched rather than clicked: a click would put focus on the menu,
    // and what is under test is that the box keeps it.
    await page.locator('[data-rail-actions]').dispatchEvent('click');
    await page.locator('[data-rail-density="list"]').dispatchEvent('click');
    await expectFellBack(page);
  });

  test('keeps text, caret and focus when the diff overlay comes on', async ({ page }) => {
    await openDoc(page, TEST_DOC_BASELINE, 'margin-doc.md', { withBaseline: true });
    await openAndType(page);
    await page
      .locator('[data-doc-strip]')
      .getByRole('button', { name: 'View options' })
      .dispatchEvent('click');
    const menu = page.getByRole('menu', { name: 'View options' });
    await expect(menu.getByRole('menuitemcheckbox')).toBeEnabled();
    await menu.getByRole('menuitemcheckbox').dispatchEvent('click');
    await expectFellBack(page);
  });

  test('stays floating when the margin comes back', async ({ page }) => {
    await openDoc(page);
    await openAndType(page);
    await page.setViewportSize({ width: 900, height: 950 });
    await expectFellBack(page);
    await page.setViewportSize({ width: 1500, height: 950 });
    await expect(rail(page)).toHaveCount(1);
    // Give a wrongly returning box its frames to move.
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
    await expectFellBack(page);
  });

  test('a keyboard-opened menu keeps its focus', async ({ page }) => {
    await openDoc(page, ONE_COMMENT_DOC);
    await openAndType(page);
    const trigger = page.locator('[data-rail-actions]');
    await trigger.focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu', { name: 'Comment options' });
    await expect(menu).toBeVisible();
    // Focused directly: WebKit's Tab skips buttons unless the system says otherwise.
    const item = menu.locator('[data-rail-density="anchored"]');
    await item.focus();
    await expect(item).toBeFocused();

    // The margin goes away under the open menu: the box falls back, and the
    // menu keeps the keyboard.
    await page.keyboard.press(withMod('\\'));
    await expectFloatingAfterFallback(page);
    await expect(item).toBeFocused();
    await expect(field(page)).not.toBeFocused();
    await expectSameFieldWithCaret(page, typed, caret);
  });
});

test.describe('where the margin does not show', () => {
  test('floats in List density', async ({ page }) => {
    await openDoc(page);
    await setRailDensity(page, 'list');
    await openBox(page);
    await expectFloating(page);
  });

  test('floats with comments hidden', async ({ page }) => {
    await openDoc(page, ONE_COMMENT_DOC);
    await page.keyboard.press(withMod('\\'));
    await expect(rail(page)).toHaveCount(0);
    await openBox(page);
    await expectFloating(page);
  });

  test('floats in focus mode', async ({ page }) => {
    await openDoc(page);
    await page.keyboard.press(withMod('.'));
    await expect(rail(page)).toHaveCount(0);
    await openBox(page);
    await expectFloating(page);
  });

  test('floats over the diff overlay', async ({ page }) => {
    await openDoc(page, TEST_DOC_BASELINE, 'margin-doc.md', { withBaseline: true });
    await page.locator('[data-doc-strip]').getByRole('button', { name: 'View options' }).click();
    const menu = page.getByRole('menu', { name: 'View options' });
    await expect(menu.getByRole('menuitemcheckbox')).toBeEnabled();
    await menu.getByRole('menuitemcheckbox').click();
    await expect(rail(page)).toHaveCount(0);
    await openBox(page);
    await expectFloating(page);
  });

  test('floats in a narrow window', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 950 });
    await openDoc(page);
    await expect(rail(page)).toHaveCount(0);
    await openBox(page);
    await expectFloating(page);
  });
});
