import type { Page } from '@playwright/test';

/**
 * Makes `openTabs` the tabs the next load of the app restores. Set from a page of the
 * same origin that is not the app, which saves its own tabs on the way out.
 */
export async function setSavedTabs(
  page: Page,
  openTabs: string[],
  activeFilePath: string,
): Promise<void> {
  await page.goto('/api/version');
  await page.evaluate(
    (session) => localStorage.setItem('md-redline-session', session),
    JSON.stringify({ openTabs, activeFilePath }),
  );
}
