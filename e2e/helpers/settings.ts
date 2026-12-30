import { expect, type Page } from '@playwright/test';
import { waitForOverlayToSettle } from './overlay';

/**
 * Flips one switch in the Settings dialog and closes it. The dialog has come to
 * rest first, or a click on a busy machine can land where the switch was, and
 * the switch is seen to move, so a miss fails here and not ten steps later.
 */
export async function toggleSetting(page: Page, settingName: string) {
  await page.locator('button[title*="Settings"]').click();
  const panel = page.getByRole('dialog', { name: 'Settings' });
  await waitForOverlayToSettle(panel);
  const toggle = panel.locator('label', { hasText: settingName }).locator('button[role="switch"]');
  const was = await toggle.getAttribute('aria-checked');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', was === 'true' ? 'false' : 'true');
  await page.keyboard.press('Escape');
  await expect(panel).not.toBeVisible();
}
