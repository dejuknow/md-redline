import { expect, type Page } from '@playwright/test';

/**
 * The document strip keeps the view switch and diff in a menu (the current view's icon, or
 * "View" when the strip is narrow), and the comment layout, prev/next and
 * bulk actions in the comments button's chevron menu. These open them.
 */

export async function openViewMenu(page: Page) {
  const button = page.locator('[data-doc-strip]').getByRole('button', { name: 'View options' });
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  const menu = page.getByRole('menu', { name: 'View options' });
  await expect(menu).toBeVisible();
  return menu;
}

/** Clicks the strip's diff item ("Show diff" or "Hide diff"). */
export async function toggleDiffFromMenu(page: Page) {
  const menu = await openViewMenu(page);
  await menu.getByRole('menuitemcheckbox').click();
}

/** The strip's own Copy document button, beside Find. */
export function copyButton(page: Page) {
  return page.locator('[data-doc-strip]').getByTestId('copy-button');
}

export async function copyDocument(page: Page) {
  await copyButton(page).click();
}

export async function openCommentOptions(page: Page) {
  const button = page.locator('[data-rail-actions]');
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  const menu = page.getByRole('menu', { name: 'Comment options' });
  await expect(menu).toBeVisible();
  return menu;
}

export async function setRailDensity(page: Page, density: 'anchored' | 'list') {
  const menu = await openCommentOptions(page);
  await menu.locator(`[data-rail-density="${density}"]`).click();
}

/** Picks Raw markdown or Rendered in the View menu, which holds the view switch at every width. */
export async function switchView(page: Page, view: 'raw' | 'rendered') {
  const menu = await openViewMenu(page);
  await menu
    .getByRole('menuitemradio', { name: view === 'raw' ? /raw markdown/i : /rendered view/i })
    .click();
}
