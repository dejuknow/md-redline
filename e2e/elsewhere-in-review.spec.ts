import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  commentsDrawer,
  getCard,
  openCommentsDrawer,
  switchToListDensity,
} from './helpers/comments';
import { removeDir } from './helpers/remove-dir';
import { switchView, toggleDiffFromMenu } from './helpers/strip';
import { resetTestAppState } from './helpers/test-state';

// The comments of one file, and what is left in the other files of its review (#504).

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
let n = 0;
const marker = (anchor: string, text: string, more = '') =>
  `<!-- @comment{"id":"c${++n}","anchor":"${anchor}","text":"${text}","author":"Dana","timestamp":"2026-01-01T00:00:00.000Z"${more}} -->${anchor}`;
const RESOLVED = ',"status":"resolved"';
const SPEC = () => `# The spec\n\nInvites last ${marker('seven days', 'Is a week enough?')}.\n`;
const PLAN = () => `# The plan

The beta opens in ${marker('week one', 'Settled long ago', RESOLVED)}.

${'It goes on for a while.\n\n'.repeat(60)}Then come ${marker('the reminders', 'Can people turn these off?')}.

And ${marker('the end', 'Who decides?')}.
`;
const DESIGN = () =>
  `# The design\n\nA ${marker('blue button', 'Why blue?', ',"agentInitiated":true')}.\n`;
const NOTES = `# The notes\n\nNothing to say here.\n`;
let dir: string;
let files: Record<'spec' | 'plan' | 'design' | 'notes', string>;

test.beforeEach(async ({ page }) => {
  dir = mkdtempSync(join(fixtures, '.elsewhere-'));
  const write = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  files = {
    spec: write('spec.md', SPEC()),
    plan: write('plan.md', PLAN()),
    design: write('design.md', DESIGN()),
    notes: write('notes.md', NOTES),
  };
  await resetTestAppState(page);
});

test.afterEach(async ({ page }) => {
  await page.goto('about:blank');
  const { sessions } = (await (await page.request.get('/api/review-sessions')).json()) as {
    sessions: { id: string }[];
  };
  for (const { id } of sessions) {
    await page.request.post(`/api/review-sessions/${id}/abort`, {
      headers: { 'content-type': 'application/json' },
    });
  }
  await removeDir(dir);
});

async function startReview(page: Page, filePaths: string[]) {
  const made = await page.request.post('/api/review-sessions', {
    data: { filePaths, enableResolve: true, origin: 'user' },
  });
  expect(made.status()).toBe(201);
  return ((await made.json()) as { sessionId: string }).sessionId;
}

/** Opens a review of the files, on its first one, with the workflow that keeps resolved comments. */
async function review(page: Page, filePaths: string[]) {
  const sessionId = await startReview(page, filePaths);
  await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
  await expect(page.getByTestId('review-banner')).toBeVisible({ timeout: 12_000 });
  await tab(page, filePaths[0]).click();
}

const tab = (page: Page, file: string) =>
  page.getByRole('button', { name: new RegExp(`Close ${basename(file)}$`) }).first();
/** A comment's place in the list, which is what a jump to it gives the focus. */
const card = (page: Page, text: string) =>
  page.locator('[data-comment-card-id]', { hasText: text });
const mark = (page: Page, text: string) => page.locator('mark', { hasText: text });
const heading = (page: Page, name: string) => page.getByRole('heading', { name });
const elsewhere = (page: Page) => page.getByRole('region', { name: 'Elsewhere in this review' });
const rows = (page: Page) => elsewhere(page).getByRole('button');

test('the list ends with the files that still have open comments', async ({ page }) => {
  await review(page, [files.spec, files.plan, files.design, files.notes]);
  await switchToListDensity(page);

  await expect(rows(page)).toHaveCount(2);
  await expect(elsewhere(page)).toContainText('3 open');
  await expect(rows(page).nth(0)).toHaveAccessibleName('plan.md, 2 open comments');
  await expect(rows(page).nth(1)).toHaveAccessibleName('design.md, 1 open comment');

  // A click goes to the first open comment there, not the first one.
  await rows(page).nth(0).click();
  await expect(heading(page, 'The plan')).toBeAttached();
  await expect(card(page, 'Can people turn these off?')).toBeFocused();
  await expect(mark(page, 'the reminders')).toBeInViewport();
  // It is the current one there, so the next is the one after it.
  await expect(mark(page, 'the reminders')).toHaveClass(/active/);
  await page.keyboard.press('n');
  await expect(mark(page, 'the end')).toHaveClass(/active/);
  // The file it came from is listed there in turn.
  await expect(rows(page).nth(0)).toHaveAccessibleName('spec.md, 1 open comment');
  await rows(page).nth(1).click();
  await expect(card(page, 'Why blue?')).toBeFocused();
});

test('Back goes where the click was made, however far down it went', async ({ page }) => {
  await review(page, [files.spec, files.plan]);
  await switchToListDensity(page);
  await rows(page).click();
  await expect(mark(page, 'the reminders')).toBeInViewport();
  await page.goBack();
  await expect(heading(page, 'The spec')).toBeVisible();

  // Nor is it gone to later, when the file is slow and the reader went back meanwhile.
  await tab(page, files.plan).hover();
  await page.getByRole('button', { name: 'Close plan.md', exact: true }).click();
  let letGo!: () => void;
  const held = new Promise<void>((done) => (letGo = done));
  const slow = (url: URL) => url.pathname === '/api/file' && url.href.includes('plan.md');
  await page.route(slow, async (route) => {
    await held;
    await route.continue();
  });
  await rows(page).click();
  await expect(heading(page, 'The spec')).toHaveCount(0);
  await page.goBack();
  await expect(heading(page, 'The spec')).toBeVisible();
  letGo();
  await tab(page, files.plan).click();
  await expect(heading(page, 'The plan')).toBeVisible();
  await expect(card(page, 'Can people turn these off?')).toBeVisible();
  await expect(card(page, 'Can people turn these off?')).not.toBeFocused();
});

test('gets there from the diff too', async ({ page }) => {
  await review(page, [files.spec, files.plan]);
  // A send sets what the diff compares with, in both files.
  await page.getByTestId('review-banner').getByRole('button', { name: 'Send 3 comments' }).click();
  await expect(page.getByText(/^Sent 3 comments/)).toBeVisible();
  for (const file of [files.spec, files.plan]) {
    writeFileSync(file, `${readFileSync(file, 'utf8')}\nOne more line.\n`);
  }
  await expect(page.getByText('One more line.')).toBeVisible();
  await toggleDiffFromMenu(page);
  await expect(page.locator('[data-diff-view]')).toBeVisible();
  await openCommentsDrawer(page);
  await rows(page).click();
  await expect(mark(page, 'the reminders')).toBeInViewport();
});

test('goes to the first in the text, whatever the order they were written in', async ({ page }) => {
  // On fields of the frontmatter, whose markers wait after it in the order they were written.
  const lower = marker('status', 'Written first');
  const upper = marker('owner', 'Further up');
  const text = `---\nowner: Dana\nstatus: draft\n---\n${lower.slice(0, -'status'.length)}${upper.slice(0, -'owner'.length)}\n# The plan\n\nText.\n`;
  writeFileSync(files.plan, text);
  await review(page, [files.spec, files.plan]);
  await switchToListDensity(page);
  await expect(rows(page)).toHaveAccessibleName('plan.md, 2 open comments');
  await rows(page).click();
  await expect(card(page, 'Further up')).toBeFocused();
});

test('the drawer has it too, and stays open on the file it goes to', async ({ page }) => {
  await review(page, [files.spec, files.plan]);
  await switchView(page, 'raw');
  await openCommentsDrawer(page);
  await rows(page).click();
  await expect(card(page, 'Can people turn these off?')).toBeFocused();
  await expect(commentsDrawer(page)).toBeVisible();
  await expect(rows(page)).toHaveAccessibleName('spec.md, 1 open comment');
});

test('stays whatever the filter and search show, and under a file with no comments', async ({
  page,
}) => {
  await review(page, [files.spec, files.notes]);
  await switchToListDensity(page);
  // Nothing is left elsewhere: nothing is said.
  await expect(getCard(page, 'Is a week enough?')).toBeVisible();
  await expect(elsewhere(page)).toHaveCount(0);

  await tab(page, files.notes).click();
  await expect(page.getByText('No comments yet')).toBeVisible();
  await rows(page).click();
  await expect(card(page, 'Is a week enough?')).toBeFocused();

  await page.getByPlaceholder('Search').fill('no such words');
  await expect(page.getByText('No comments match your search')).toBeVisible();
});

test('keeps up with the other files', async ({ page }) => {
  await review(page, [files.spec, files.plan]);
  await switchToListDensity(page);
  await expect(rows(page)).toHaveAccessibleName('plan.md, 2 open comments');
  const plan = readFileSync(files.plan, 'utf8');
  writeFileSync(
    files.plan,
    plan.replace(/<!-- @comment\{"id":"c\d+","anchor":"the end".*?-->/, ''),
  );
  await expect(rows(page)).toHaveAccessibleName('plan.md, 1 open comment');
  writeFileSync(files.plan, plan.replace(/<!-- @comment.*?-->/g, ''));
  await expect(elsewhere(page)).toHaveCount(0);
});

test('a closed file is named, since it may have some, and a click opens it', async ({ page }) => {
  await review(page, [files.spec, files.plan]);
  await switchToListDensity(page);
  await tab(page, files.plan).hover();
  await page.getByRole('button', { name: 'Close plan.md', exact: true }).click();
  await expect(rows(page)).toHaveAccessibleName('plan.md, tab closed');
  await expect(elsewhere(page)).not.toContainText('open');
  await rows(page).click();
  await expect(heading(page, 'The plan')).toBeAttached();
  await expect(card(page, 'Can people turn these off?')).toBeFocused();
  await expect(mark(page, 'the reminders')).toBeInViewport();
});

test('two files of the same name are told apart by their folder', async ({ page }) => {
  const other = (folder: string) => {
    mkdirSync(join(dir, folder));
    writeFileSync(join(dir, folder, 'plan.md'), PLAN());
    return join(dir, folder, 'plan.md');
  };
  await review(page, [files.spec, other('north'), other('south')]);
  await switchToListDensity(page);
  await expect(rows(page).nth(0)).toHaveText('plan.mdnorth2');
  await expect(rows(page).nth(1)).toHaveText('plan.mdsouth2');
});

test('a file in two reviews goes by the one the row shows', async ({ page }) => {
  // The first is on the agent's turn, so the row goes to the other.
  const first = await startReview(page, [files.spec, files.plan]);
  const sent = await page.request.post(`/api/review-sessions/${first}/batch`, {
    data: { prompt: 'Look at this', commentIds: ['c-any'] },
  });
  expect(sent.ok()).toBe(true);
  await page.goto(`/?file=${encodeURIComponent(files.plan)}`);
  await expect(heading(page, 'The plan')).toBeVisible();
  await review(page, [files.spec, files.design]);
  await switchToListDensity(page);
  await expect(page.getByTestId('review-banner')).toContainText('Your turn');
  await expect(rows(page)).toHaveAccessibleName('design.md, 1 open comment');
});

test('a file in no review says nothing about the others open', async ({ page }) => {
  await page.goto(`/?file=${encodeURIComponent(files.spec)}`);
  await switchToListDensity(page);
  await expect(getCard(page, 'Is a week enough?')).toBeVisible();
  await page.goto(`/?file=${encodeURIComponent(files.plan)}`);
  await expect(getCard(page, 'Can people turn these off?')).toBeVisible();
  await expect(elsewhere(page)).toHaveCount(0);
});

test('the list column shows up to the top of the page, search box and all', async ({ page }) => {
  await review(page, [files.spec]);
  await switchToListDensity(page);
  const search = page.locator('[data-comments-rail]').getByPlaceholder('Search');
  await search.click();
  await expect(search).toBeFocused();
  // The column starts at the page's edge, over the scroller's padding. What is
  // clipped there takes no press either, so the point just inside its top edge
  // finds the column only when it is drawn.
  const found = () =>
    search.evaluate((el) => {
      const column = el.closest('[data-comments-rail] > .sticky')!;
      const { left, top } = column.getBoundingClientRect();
      const x = left + 20;
      const hits = (y: number) => column.contains(document.elementFromPoint(x, y));
      // And the focus ring, drawn just outside the box, has room above it.
      return { top: hits(top + 2), aboveBox: el.getBoundingClientRect().top - top >= 2 };
    });
  await expect.poll(found).toEqual({ top: true, aboveBox: true });
});

test.describe("the review row's files", () => {
  const band = (page: Page) => page.locator('[data-review-band]');
  const list = (page: Page) => band(page).getByRole('group', { name: 'Files in this review' });
  const menuButton = (page: Page) => band(page).getByRole('button', { name: /^Review files/ });
  const send = (page: Page) => band(page).getByRole('button', { name: /^Send \d+ comment/ });
  /** Everything in the row that can be seen is inside it. */
  const contained = (page: Page) =>
    band(page).evaluate((el) => {
      const { left, right } = el.getBoundingClientRect();
      return [...el.querySelectorAll('button')]
        .filter((b) => b.checkVisibility({ visibilityProperty: true }))
        .every((b) => {
          const r = b.getBoundingClientRect();
          return r.left >= left && r.right <= right;
        });
    });

  test('are named with their open comments, and a click goes to one', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 });
    await review(page, [files.spec, files.plan, files.design]);
    const buttons = list(page).getByRole('button');
    await expect(buttons).toHaveText(['spec.md1', 'plan.md2', 'design.md1']);
    await expect(buttons.nth(0)).toHaveAttribute('aria-current', 'true');
    await expect(menuButton(page)).toHaveCount(0);

    await buttons.nth(1).click();
    await expect(heading(page, 'The plan')).toBeVisible();
    await expect(buttons.nth(1)).toHaveAttribute('aria-current', 'true');
    await expect(buttons.nth(0)).not.toHaveAttribute('aria-current');

    // One whose tab was closed says so, and a click opens it again.
    await tab(page, files.design).hover();
    await page.getByRole('button', { name: 'Close design.md', exact: true }).click();
    const closed = list(page).getByRole('button', { name: 'design.md, tab closed' });
    await closed.click();
    await expect(heading(page, 'The design')).toBeVisible();
    await expect(buttons.nth(2)).toHaveAccessibleName('design.md, 1 open comment');
    // Opening it was a jump, so Back returns to where the reader was.
    await page.goBack();
    await expect(heading(page, 'The plan')).toBeVisible();
  });

  test('leave nothing behind when there is no room even for their menu', async ({ page }) => {
    await page.setViewportSize({ width: 560, height: 700 });
    await review(page, [files.spec, files.plan, files.design]);
    await expect(menuButton(page)).toBeVisible();
    /** How much wider the row is than its actions and the gap before them need,
        and how far the actions end from the band's edge, which has 8px of padding. */
    const measure = () =>
      band(page).evaluate((el) => {
        const end = el.querySelector('[data-row-end]')!;
        const { width, right } = end.getBoundingClientRect();
        return {
          spare: end.parentElement!.getBoundingClientRect().width - 8 - width,
          margin: el.getBoundingClientRect().right - right,
        };
      });
    // Down to the last width that holds the actions, Send keeps its margin.
    const cut: number[] = [];
    let hidden = 0;
    for (let width = 556; width > 320; width -= 4) {
      await page.setViewportSize({ width, height: 700 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r))));
      const { spare, margin } = await measure();
      if (spare < 0) break;
      if (!(await menuButton(page).isVisible())) hidden++;
      if (margin < 7.5) cut.push(width);
    }
    expect(hidden).toBeGreaterThan(0);
    expect(cut).toEqual([]);
  });

  test('become one menu when they do not fit, and never push Send off the page', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 760, height: 700 });
    const long = join(dir, 'a-long-name-for-the-quarterly-planning-document.md');
    writeFileSync(long, '# Long\n\nNothing here.\n');
    await review(page, [files.spec, files.plan, files.design, files.notes, long]);
    await expect(menuButton(page)).toBeVisible();
    await expect(list(page)).toBeHidden();
    await menuButton(page).click();
    const menu = page.getByRole('menu', { name: 'Files in this review' });
    await expect(menu.getByRole('menuitem')).toHaveCount(5);
    await expect(menu).toBeInViewport({ ratio: 1 });
    await menu.getByRole('menuitem', { name: 'notes.md, no open comments' }).click();
    await expect(heading(page, 'The notes')).toBeVisible();
    await expect(menu).toBeHidden();

    for (const width of [700, 600, 540]) {
      await page.setViewportSize({ width, height: 700 });
      await expect(menuButton(page)).toBeVisible();
      await expect(send(page)).toBeInViewport({ ratio: 1 });
      await expect.poll(() => contained(page)).toBe(true);
    }
    // However narrow, the menu opens inside the window, long names and all.
    await menuButton(page).click();
    await expect(menu).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    // And back to the list once there is room again.
    await page.setViewportSize({ width: 1500, height: 700 });
    await expect(list(page)).toBeVisible();
    await expect(menuButton(page)).toHaveCount(0);
  });
});
