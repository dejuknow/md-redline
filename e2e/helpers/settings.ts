import { expect, type Locator, type Page } from '@playwright/test';
import { waitForOverlayToSettle } from './overlay';

/** The Settings page each setting the tests change is on. */
const PAGE_OF = {
  'Enable resolve workflow': 'Comments',
  'Quick comment': 'Comments',
  'Keep line breaks': 'Reading',
  'Render HTML comments': 'Reading',
} as const;

/** Opens Settings on one of its pages, at rest, and answers with the dialog. */
export async function openSettings(
  page: Page,
  section: 'General' | 'Reading' | 'Comments',
): Promise<Locator> {
  await page.locator('button[title*="Settings"]').click();
  const panel = page.getByRole('dialog', { name: 'Settings' });
  await waitForOverlayToSettle(panel);
  await panel.getByRole('button', { name: section, exact: true }).click();
  return panel;
}

/**
 * Flips one switch in the Settings dialog and closes it. The dialog has come to
 * rest first, or a click on a busy machine can land where the switch was, and
 * the switch is seen to move, so a miss fails here and not ten steps later.
 */
export async function toggleSetting(page: Page, settingName: keyof typeof PAGE_OF) {
  const panel = await openSettings(page, PAGE_OF[settingName]);
  const toggle = panel.locator('label', { hasText: settingName }).locator('button[role="switch"]');
  const was = await toggle.getAttribute('aria-checked');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', was === 'true' ? 'false' : 'true');
  await page.keyboard.press('Escape');
  await expect(panel).not.toBeVisible();
}
