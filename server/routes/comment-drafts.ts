import type { Hono } from 'hono';
import {
  DraftFileMismatchError,
  deleteDraft,
  listDrafts,
  parseStoredDraft,
  upsertDraft,
} from '../comment-drafts';

const DRAFT_ID_PREFIX = 'draft:';

export interface CommentDraftRoutesDeps {
  homeDir: string;
  /** Same closure the other routes use; enforces allowed roots. */
  resolveAndValidate: (path: string) => Promise<string>;
}

type Resolved = { ok: true; path: string } | { ok: false; status: 400 | 403; error: string };

/**
 * `/api/comment-drafts`: unposted comment drafts, kept in `~/.md-redline/drafts.json`
 * so they survive a reload or a restart. Mutations are PUT and POST only, so the
 * application/json guard covers them; there is deliberately no DELETE route.
 */
export function registerCommentDraftRoutes(app: Hono, deps: CommentDraftRoutesDeps): void {
  const { homeDir, resolveAndValidate } = deps;

  async function resolvePath(input: string): Promise<Resolved> {
    try {
      return { ok: true, path: await resolveAndValidate(input) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'invalid path';
      return { ok: false, status: msg.startsWith('Access denied') ? 403 : 400, error: msg };
    }
  }

  app.get('/api/comment-drafts', async (c) => {
    const paths = c.req.queries('path') ?? [];
    const resolved: string[] = [];
    // One untrusted or missing path must not hide the other files' drafts.
    const skipped: string[] = [];
    for (const p of paths) {
      const r = await resolvePath(p);
      if (r.ok) resolved.push(r.path);
      else skipped.push(p);
    }
    return c.json({ drafts: await listDrafts(homeDir, resolved), skipped });
  });

  app.put('/api/comment-drafts/:id', async (c) => {
    if (!c.req.param('id').startsWith(DRAFT_ID_PREFIX)) {
      return c.json({ error: 'Invalid draft id' }, 400);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    const draft = parseStoredDraft(body);
    if (!draft) return c.json({ error: 'Malformed draft' }, 400);
    if (draft.id !== c.req.param('id')) {
      return c.json({ error: 'Draft id does not match the URL' }, 400);
    }
    const r = await resolvePath(draft.file);
    if (!r.ok) return c.json({ error: r.error }, r.status);
    try {
      const result = await upsertDraft(homeDir, { ...draft, file: r.path });
      return c.json({ applied: result.applied, draft: result.current });
    } catch (err) {
      if (err instanceof DraftFileMismatchError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  app.post('/api/comment-drafts/:id/delete', async (c) => {
    if (!c.req.param('id').startsWith(DRAFT_ID_PREFIX)) {
      return c.json({ error: 'Invalid draft id' }, 400);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    const b = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    if (typeof b.file !== 'string' || typeof b.rev !== 'number' || !Number.isFinite(b.rev)) {
      return c.json({ error: 'Expected { file, rev }' }, 400);
    }
    const r = await resolvePath(b.file);
    if (!r.ok) return c.json({ error: r.error }, r.status);
    try {
      const rev = await deleteDraft(homeDir, c.req.param('id'), r.path, b.rev);
      return c.json({ ok: true, rev });
    } catch (err) {
      if (err instanceof DraftFileMismatchError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });
}
