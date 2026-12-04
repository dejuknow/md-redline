import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import type { HmrContext, Plugin, ViteDevServer } from 'vite';

import { isMarkdownPath } from './src/lib/markdown-path';
import { resolveApiPort, resolveVitePort } from './server/env';

// Shared with the server and the CLI on purpose. While each side computed the port
// from its own inline copy, a documented `PORT=7100` bound the server and aimed
// this proxy at 7100 while the CLI scanned from 6373. server/env.test.ts asserts
// this proxy target against the port the server resolves.
const serverPort = resolveVitePort();
const apiPort = resolveApiPort();

// Markdown extensions live in src/lib/markdown-path.ts (MARKDOWN_EXTENSIONS).
export function ignoreMarkdownHotUpdatePlugin(): Plugin {
  return {
    name: 'ignore-markdown-hot-updates',
    handleHotUpdate(ctx: HmrContext) {
      if (isMarkdownPath(ctx.file)) {
        return [];
      }
      return undefined;
    },
  };
}

export function mdrIdentityPlugin(): Plugin {
  return {
    name: 'mdr-identity',
    configureServer(server: ViteDevServer) {
      server.middlewares.use(
        (
          req: { url?: string },
          res: { setHeader: (name: string, value: string) => void; end: (body: string) => void },
          next: () => void,
        ) => {
          if (req.url === '/__mdr__') {
            // The header says which API server this client proxies to, so the
            // CLI can tell its own dev client from another instance's (#58).
            res.setHeader('x-mdr-api-port', String(apiPort));
            res.end('mdr');
            return;
          }
          next();
        },
      );
    },
  };
}

/**
 * Fonts always ship as files. Vite inlines any asset under 4 KB as a data:
 * URI, which caught a small JetBrains Mono subset, and the server's
 * Content-Security-Policy (`font-src 'self'`) blocks data: fonts, logging an
 * error on every page load. Undefined leaves every other asset to the default.
 */
export function keepFontsAsFiles(filePath: string): false | undefined {
  return /\.(woff2?|ttf|otf|eot)$/i.test(filePath) ? false : undefined;
}

export default defineConfig({
  plugins: [react(), tailwindcss(), ignoreMarkdownHotUpdatePlugin(), mdrIdentityPlugin()],
  build: {
    assetsInlineLimit: keepFontsAsFiles,
  },
  test: {
    // Exclude nested checkouts so vitest doesn't pick up their e2e specs
    // (e.g. <worktree>/e2e/foo.spec.ts) and try to run them as unit tests.
    // Two locations in practice: .worktrees/ for hand-made worktrees, and
    // .claude/worktrees/ for the ones Claude Code creates. Without the second,
    // a worktree left behind by another session adds ~70 failing "test files"
    // to every local run. demo/ contains a Playwright spec too.
    exclude: ['e2e/**', 'demo/**', 'node_modules/**', '.worktrees/**', '.claude/**'],
  },
  server: {
    // Bind IPv4 loopback explicitly so the CLI's 127.0.0.1 probe of
    // /__mdr__ always reaches us regardless of how localhost resolves.
    host: '127.0.0.1',
    port: serverPort,
    proxy: {
      '/api': `http://127.0.0.1:${apiPort}`,
    },
    watch: {
      // A function, not a glob, so it is case-insensitive. Same extensions as
      // src/lib/markdown-path.ts (MARKDOWN_EXTENSIONS).
      ignored: (path: string) => isMarkdownPath(path),
    },
  },
});
