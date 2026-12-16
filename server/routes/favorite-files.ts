import type { Hono } from 'hono';
import { stat } from 'fs/promises';
import { extname } from 'path';
import { isMarkdownExtension } from '../../src/lib/markdown-path';
import {
  FavoriteTargetGoneError,
  FavoritesFullError,
  isStorableFavoritePath,
  listFavoriteFiles,
  addFavorite,
  removeFirstFavoriteOf,
} from '../favorite-files';

export interface FavoriteFileRoutesDeps {
  homeDir: string;
  /** Same closure the other routes use; enforces allowed roots. */
  resolveAndValidate: (path: string) => Promise<string>;
}

/**
 * `/api/favorite-files`: the reader's favorites, newest first.
 *
 * - `GET` answers `{ paths }`.
 * - `POST` with `{ op: 'add', path }` adds a markdown file the reader may open
 *   (resolved as a read is: inside the allowed roots, an existing file whose
 *   resolved path is markdown), stored under its canonical path;
 *   `{ op: 'remove', path }` drops the path as given and its canonical form
 *   when it still resolves, with no access check, so a favorite for a file that is
 *   gone or outside the roots can always be removed. Both answer
 *   `{ paths, path }`: the list after the change and the canonical path.
 *
 * Renames and trashes made in the app update the list from the file-action
 * routes. Adding a favorite reads nothing and grants nothing: opening a favorite goes
 * through the usual checks.
 */
export function registerFavoriteFileRoutes(app: Hono, deps: FavoriteFileRoutesDeps): void {
  const { homeDir, resolveAndValidate } = deps;

  app.get('/api/favorite-files', async (c) => {
    try {
      return c.json({ paths: await listFavoriteFiles(homeDir) });
    } catch (err) {
      console.error('GET /api/favorite-files failed:', err);
      return c.json({ error: 'Failed to read favorites' }, 500);
    }
  });

  app.post('/api/favorite-files', async (c) => {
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
    if (op !== 'add' && op !== 'remove') {
      return c.json({ error: "op must be 'add' or 'remove'" }, 400);
    }
    if (!isStorableFavoritePath(path)) return c.json({ error: 'Invalid path' }, 400);

    try {
      if (op === 'remove') {
        // The path as stored, else its canonical form when it still
        // resolves, so a remove sent with another spelling of the path (a
        // symlinked folder, `~/`) still finds the favorite. A path that no longer
        // resolves is dropped as given.
        const canonical = await resolveAndValidate(path).catch(() => null);
        const { paths, changed, removed } = await removeFirstFavoriteOf(
          homeDir,
          canonical !== null && canonical !== path ? [path, canonical] : [path],
        );
        // The entry taken out, so an Undo puts back that one and not the
        // file the path leads to now.
        return c.json({ paths, path: removed ?? canonical ?? path, changed });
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
        return c.json(
          { error: 'Only markdown files (.md, .markdown) can be added to Favorites' },
          400,
        );
      }
      const isFile = async () => (await stat(canonical).catch(() => null))?.isFile() === true;
      if (!(await isFile())) return c.json({ error: 'File not found' }, 404);
      try {
        const { paths, changed } = await addFavorite(homeDir, canonical, isFile);
        return c.json({ paths, path: canonical, changed });
      } catch (err) {
        if (err instanceof FavoriteTargetGoneError) return c.json({ error: err.message }, 404);
        if (err instanceof FavoritesFullError) return c.json({ error: err.message }, 409);
        throw err;
      }
    } catch (err) {
      console.error('POST /api/favorite-files failed:', err);
      return c.json({ error: 'Failed to save favorites' }, 500);
    }
  });
}
