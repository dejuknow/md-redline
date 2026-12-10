import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

// No side effects on purpose: playwright.config.ts and the file-actions spec
// both import this, and the config itself wipes the e2e home when it loads, so
// the spec must never import the config to learn this path.
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Where the e2e server moves a file instead of using the OS Trash
 * (MD_REDLINE_INTERNAL_TEST_TRASH_DIR). It lives in the e2e home, which the
 * config wipes at the start of every run.
 */
export const TEST_TRASH_DIR = resolve(__dirname, '..', '..', '.playwright-home', 'test-trash');
