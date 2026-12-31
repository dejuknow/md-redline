import type { Page } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const e2eHomeDir = resolve(repoRoot, '.playwright-home');
const prefsFile = resolve(e2eHomeDir, '.md-redline.json');
// Unposted comment drafts persist across reloads and restarts, so one test's
// drafts would otherwise come back as cards in the next.
const draftsFile = resolve(e2eHomeDir, '.md-redline', 'drafts.json');
// Favorites persist the same way and would show in every later spec.
const favoritesFile = resolve(e2eHomeDir, '.md-redline', 'favorite-files.json');

/**
 * `enableResolve` is pinned rather than left to the shipped default. Specs
 * across this suite were written against remove mode: they click a toggle
 * expecting it to turn resolve ON, or reach for "Delete All", which only
 * renders when resolve is off. Inheriting the product default made a change to
 * that default silently invert a dozen of them. A spec that wants the default
 * should assert it explicitly (see settings-features.spec.ts).
 */
const E2E_BASELINE_PREFS = { settings: { enableResolve: false } };

export async function resetTestAppState(page: Page, settings: Record<string, unknown> = {}) {
  mkdirSync(e2eHomeDir, { recursive: true });
  const prefs = { settings: { ...E2E_BASELINE_PREFS.settings, ...settings } };
  writeFileSync(prefsFile, JSON.stringify(prefs), 'utf8');
  clearPersistedDrafts();
  clearPersistedFavorites();
  await page.goto('/');
}

/**
 * Drop persisted preferences without needing a page. Specs that change a
 * persisted setting (theme, prose font) should call this in `afterAll`: the
 * prefs file is shared and workers is 1, so whatever they leave behind is what
 * later specs boot into, and not every spec resets in `beforeEach`.
 */
export function clearPersistedPreferences() {
  rmSync(prefsFile, { force: true });
}

/**
 * Write the persisted settings for a spec that needs a non-baseline value,
 * such as the Focus beta gate. Call before `page.goto` so the app boots into
 * it, and restore with `resetTestAppState` or `clearPersistedPreferences`.
 */
export function setPersistedSettings(settings: Record<string, unknown>) {
  mkdirSync(e2eHomeDir, { recursive: true });
  writeFileSync(
    prefsFile,
    JSON.stringify({ settings: { ...E2E_BASELINE_PREFS.settings, ...settings } }),
    'utf8',
  );
}

/**
 * Makes `folders` the ones the reader allowed. The server reads the list from the
 * preferences whenever a page asks for it, so it goes by them from then on.
 */
export async function setTrustedFolders(page: Page, folders: string[]) {
  mkdirSync(e2eHomeDir, { recursive: true });
  const prefs = existsSync(prefsFile) ? JSON.parse(readFileSync(prefsFile, 'utf8')) : {};
  writeFileSync(prefsFile, JSON.stringify({ ...prefs, trustedRoots: folders }), 'utf8');
  await page.request.get('/api/trusted-folders');
}

/** The home folder of the test server, trusted unless a test says otherwise. */
export const e2eHome = e2eHomeDir;

/** Drop every stored comment draft (and a lock left behind by a killed write). */
export function clearPersistedDrafts() {
  rmSync(draftsFile, { force: true });
  rmSync(`${draftsFile}.lock`, { force: true });
}

export function clearPersistedFavorites() {
  rmSync(favoritesFile, { force: true });
  rmSync(`${favoritesFile}.lock`, { force: true });
}

/** The path of the stored drafts file, for specs that check what was kept. */
export const persistedDraftsFile = draftsFile;
