import { defineConfig } from '@playwright/test';
import { mkdirSync, rmSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { TEST_TRASH_DIR } from './e2e/helpers/test-trash';

const __dirname = dirname(fileURLToPath(import.meta.url));
const e2eHomeDir = resolve(__dirname, '.playwright-home');
rmSync(e2eHomeDir, { recursive: true, force: true });
mkdirSync(e2eHomeDir, { recursive: true });

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 1,
  timeout: 30_000,
  use: {
    // 127.0.0.1, not localhost: vite binds IPv4 loopback only, and
    // Playwright's Node-side API client pays a ~300ms ::1-refusal fallback
    // on every localhost request (the browser doesn't). Measured 305ms vs
    // 3ms per request-context call.
    baseURL: 'http://127.0.0.1:4173',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { browserName: 'chromium' },
    },
    // Selection, copy and context menus are where WebKit (Safari) and
    // Chromium differ, and where Chromium-only runs missed two WebKit bugs
    // (#228, #229). Only those specs run here, to keep CI time down. CI runs
    // this project on macOS: the #229 behaviour is macOS WebKit's, and Linux
    // WebKit does not reproduce it.
    {
      name: 'webkit',
      use: { browserName: 'webkit' },
      testMatch: [
        'native-selection.spec.ts',
        'selection-pill.spec.ts',
        'context-menu.spec.ts',
        'copy-selection.spec.ts',
        'copy-as-markdown.spec.ts',
        'highlight-seam.spec.ts',
        'handoff-clipboard.spec.ts',
        // The code block copy button: a clipboard write beside a live selection.
        'code-copy.spec.ts',
        // Colours painted as highlights, on code cut into pieces.
        'code-colors.spec.ts',
        // Find in a diagram: boxes measured from SVG text.
        'find-in-diagrams.spec.ts',
        // Jumps and the caret kept in view: WebKit animates a scroll its own way.
        'edit-scroll.spec.ts',
        // Go to line: WebKit puts the caret before the prefilled `:`.
        'go-to-line.spec.ts',
        // Tab dragging: the desktop app draws its strip in WebKit.
        'tab-reorder.spec.ts',
        // Template reordering in Settings: pointer events, as the tab strip.
        'template-reorder.spec.ts',
        // Comment drafts: set aside on a new selection, kept across reloads.
        // The desktop app is where drafts are mostly written.
        'multi-drafts.spec.ts',
        'comment-draft.spec.ts',
        'draft-windows.spec.ts',
        // The comment box in the margin: placement, focus and the fallback.
        'margin-composer.spec.ts',
        // Send now: its menu takes the focus from the words and gives it back.
        'send-now.spec.ts',
        'elsewhere-in-review.spec.ts',
        // The catch-up on focus: the desktop app keeps its watchers open
        // while hidden, so coming back to the window is when it checks.
        'file-watcher-catch-up.spec.ts',
        // Edit mode: a contentEditable editor and editable table cells, where
        // WebKit's selection and layout differ most, and the desktop app
        // runs it in WebKit.
        'edit-mode.spec.ts',
        // The two views word for word, in both engines.
        'edit-parity.spec.ts',
        // The outline and jumps: WebKit measures the lines it scrolls past late.
        'edit-jumps.spec.ts',
        'edit-find.spec.ts',
        'edit-highlights.spec.ts',
        // Editing in the raw view: the source editor must lay lines out as
        // the raw view does, in the engine the desktop app draws with.
        'raw-edit.spec.ts',
        // File actions: the explorer's name field and the keyboard-opened
        // menu, in the engine the desktop app draws with.
        'file-actions.spec.ts',
        // The page notice: room made and taken in the scroller without
        // moving the page, measured in the engine the desktop app draws with.
        'page-notice.spec.ts',
        // The Explorer's quiet re-list: a row added above the ones in view
        // must not move them, and WebKit has no CSS scroll anchoring.
        'explorer-relist.spec.ts',
      ],
    },
  ],
  webServer: {
    command: 'npm run dev',
    port: 4173,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      ...process.env,
      MD_REDLINE_HOME: e2eHomeDir,
      MD_REDLINE_PORT: '3101',
      MD_REDLINE_VITE_PORT: '4173',
      NO_UPDATE_NOTIFIER: '1',
      // A saved session from one e2e run must never restore into the next.
      // The home dir above is already wiped per run, but this keeps the
      // server from writing or reading a sessions file at all here.
      MD_REDLINE_PERSIST_SESSIONS: '0',
      // Move to Trash goes to this folder, never the real Trash.
      MD_REDLINE_INTERNAL_TEST_TRASH_DIR: TEST_TRASH_DIR,
    },
  },
});
