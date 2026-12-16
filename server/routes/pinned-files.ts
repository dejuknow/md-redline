import type { Hono } from 'hono';
import { stat } from 'fs/promises';
import { extname } from 'path';
import { isMarkdownExtension } from '../../src/lib/markdown-path';
import {
  PinTargetGoneError,
  PinsFullError,
  isStorablePinPath,
  listPinnedFiles,
  pinFile,
  unpinFirstOf,
} from '../pinned-files';

export interface PinnedFileRoutesDeps {
  homeDir: string;
  /** Same closure the other routes use; enforces allowed roots. */
  resolveAndValidate: (path: string) => Promise<string>;
}

/**
 * `/api/pinned-files`: the reader's pinned files, newest first.
 *
 * - `GET` answers `{ paths }`.
 * - `POST` with `{ op: 'pin', path }` pins a markdown file the reader may open
 *   (resolved as a read is: inside the allowed roots, an existing file whose
 *   resolved path is markdown), stored under its canonical path;
 *   `{ op: 'unpin', path }` drops the path as given and its canonical form
 *   when it still resolves, with no access check, so a pin to a file that is
 *   gone or outside the roots can always be removed. Both answer
 *   `{ paths, path }`: the list after the change and the canonical path.
 *
 * Renames and trashes made in the app update the list from the file-action
 * routes. Pinning reads nothing and grants nothing: opening a pinned file goes
 * through the usual checks.
 */
export function registerPinnedFileRoutes(app: Hono, deps: PinnedFileRoutesDeps): void {
  const { homeDir, resolveAndValidate } = deps;

  app.get('/api/pinned-files', async (c) => {
    try {
      return c.json({ paths: await listPinnedFiles(homeDir) });
    } catch (err) {
      console.error('GET /api/pinned-files failed:', err);
      return c.json({ error: 'Failed to read pinned files' }, 500);
    }
  });

  app.post('/api/pinned-files', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'Body must be a JSON object' }, 400);
    }
    const { op, path } = body as Record<string, unknown>;
    if (op !== 'pin' && op !== 'unpin') {
      return c.json({ error: "op must be 'pin' or 'unpin'" }, 400);
    }
    if (!isStorablePinPath(path)) return c.json({ error: 'Invalid path' }, 400);

    try {
      if (op === 'unpin') {
        // The path as stored, else its canonical form when it still
        // resolves, so an unpin sent with another spelling of the path (a
        // symlinked folder, `~/`) still finds the pin. A path that no longer
        // resolves is dropped as given.
        const canonical = await resolveAndValidate(path).catch(() => null);
        const paths = await unpinFirstOf(
          homeDir,
          canonical !== null && canonical !== path ? [path, canonical] : [path],
        );
        return c.json({ paths, path: canonical ?? path });
      }

      // Resolved as a read is (`~` expanded, relative to the server's folder,
      // symlinks followed), and judged by where it leads.
      let canonical: string;
      try {
        canonical = await resolveAndValidate(path);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'invalid path';
        return c.json({ error: msg }, msg.startsWith('Access denied') ? 403 : 404);
      }
      if (!isMarkdownExtension(extname(canonical))) {
        return c.json({ error: 'Only markdown files (.md, .markdown) can be pinned' }, 400);
      }
      const isFile = async () => (await stat(canonical).catch(() => null))?.isFile() === true;
      if (!(await isFile())) return c.json({ error: 'File not found' }, 404);
      try {
        return c.json({ paths: await pinFile(homeDir, canonical, isFile), path: canonical });
      } catch (err) {
        if (err instanceof PinTargetGoneError) return c.json({ error: err.message }, 404);
        if (err instanceof PinsFullError) return c.json({ error: err.message }, 409);
        throw err;
      }
    } catch (err) {
      console.error('POST /api/pinned-files failed:', err);
      return c.json({ error: 'Failed to save pinned files' }, 500);
    }
  });
}
