import { expect, type Locator, type Page } from '@playwright/test';
import { setRailDensity } from './strip';

export async function selectText(page: Page, text: string) {
  await page.evaluate((targetText) => {
    const walker = document.createTreeWalker(
      document.querySelector('.prose') || document.body,
      NodeFilter.SHOW_TEXT,
    );
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const idx = node.textContent?.indexOf(targetText) ?? -1;
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + targetText.length);
        // The pill hides itself when its anchor is off-screen (CommentForm's
        // anchorOffscreen guard). Bring the target into view first so bottom
        // anchors in a scrolled doc don't land below the fold.
        node.parentElement?.scrollIntoView({ block: 'nearest' });
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        const rect = range.getBoundingClientRect();
        node.parentElement?.dispatchEvent(
          new MouseEvent('mouseup', {
            bubbles: true,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          }),
        );
        return;
      }
    }
    throw new Error(`Text "${targetText}" not found in rendered markdown`);
  }, text);
}

/**
 * Select the n-th (1-based) rendered occurrence of `text`, counting matches
 * inside each text node in document order. `selectText` picks the first.
 */
export async function selectTextOccurrence(page: Page, text: string, n: number) {
  await page.evaluate(
    ({ text, n }) => {
      const walker = document.createTreeWalker(
        document.querySelector('.prose') || document.body,
        NodeFilter.SHOW_TEXT,
      );
      let seen = 0;
      let node: Text | null;
      while ((node = walker.nextNode() as Text | null)) {
        const content = node.textContent ?? '';
        let idx = content.indexOf(text);
        while (idx >= 0) {
          seen += 1;
          if (seen === n) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + text.length);
            node.parentElement?.scrollIntoView({ block: 'nearest' });
            const sel = window.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);
            const rect = range.getBoundingClientRect();
            node.parentElement?.dispatchEvent(
              new MouseEvent('mouseup', {
                bubbles: true,
                clientX: rect.left + rect.width / 2,
                clientY: rect.top + rect.height / 2,
              }),
            );
            return;
          }
          idx = content.indexOf(text, idx + 1);
        }
      }
      throw new Error(`Occurrence ${n} of "${text}" not found (only ${seen} found)`);
    },
    { text, n },
  );
}

export async function addComment(page: Page, anchorText: string, commentText: string) {
  await selectText(page, anchorText);
  const commentBtn = page.locator('[data-comment-form] button', { hasText: 'Comment' });
  await expect(commentBtn).toBeVisible({ timeout: 5000 });
  await commentBtn.click();
  await page.getByPlaceholder('Add your comment...').fill(commentText);
  await page
    .locator('[data-comment-form]')
    .getByRole('button', { name: 'Comment', exact: true })
    .click();
  // Wait for the comment form to close (confirms save completed)
  await expect(page.getByPlaceholder('Add your comment...')).not.toBeVisible({ timeout: 5000 });
}

/**
 * Comments access when the rail can't show (raw view, diff mode, or a
 * rendered view too narrow to fit it): the toolbar comments button (and
 * Cmd+\) opens a right-side drawer hosting the same comment list surface.
 * See CommentsDrawer.tsx / `toggleCommentsSurface` in App.tsx.
 */
export function commentsToggle(page: Page) {
  return page.locator('button[title^="Toggle comments rail"]');
}

export function commentsDrawer(page: Page) {
  return page.locator('[data-comments-drawer]');
}

export async function openCommentsDrawer(page: Page) {
  await commentsToggle(page).click();
  await expect(commentsDrawer(page)).toBeVisible();
}

/**
 * The default Anchored density renders inactive cards compact (anchor text,
 * comment preview, reply count only); full reply text and bulk/search chrome
 * live on the List density's CommentListSurface instead. Switch density for
 * assertions that need to see reply bodies or that surface's controls.
 */
export async function switchToListDensity(page: Page) {
  await setRailDensity(page, 'list');
}

/**
 * The comment card container that holds a comment with the given text. Matches
 * on the card root's `group` and `rounded-lg` classes, so it is the same element
 * whichever surface (margin rail, List, drawer, popover) draws it.
 */
export function getCard(page: Page, commentText: string) {
  return page.locator('.group.rounded-lg', { hasText: commentText });
}

/**
 * Select a card, then click one of its action buttons. An unselected card
 * renders no actions at all, so clicking the comment text comes first. Edit is
 * the first comment's own and sits on its byline row; Resolve, Reopen and
 * Delete act on the whole thread and live in the thread bar, where Delete
 * reads "Delete thread" once the comment has replies. The click is not forced:
 * selecting the card re-lays it out, and Playwright's wait for the button to
 * settle is what keeps the click from landing where it used to be. (opacity-0
 * counts as visible to Playwright, so the hover-revealed Edit needs no force.)
 */
export async function clickCardAction(page: Page, commentText: string, actionName: string) {
  const card = getCard(page, commentText);
  await card.getByText(commentText).first().click();
  const scope =
    actionName === 'Edit' ? card.locator('.group\\/root') : card.locator('[data-thread-bar]');
  const button =
    actionName === 'Delete'
      ? scope.getByRole('button', { name: /^Delete( thread)?$/ })
      : scope.getByRole('button', { name: actionName, exact: true });
  await button.click();
}

/**
 * Click Edit or Delete on one reply row of a selected card. The row's actions
 * are opacity-0 until it is hovered or focused, so the click is forced.
 */
export async function clickReplyAction(reply: Locator, actionName: string) {
  await expect(reply).toBeVisible();
  await reply.hover();
  await reply.getByRole('button', { name: actionName, exact: true }).click({ force: true });
}
