import type { Hono } from 'hono';
import {
  DraftFileMismatchError,
  deleteDraft,
  listDrafts,
  parseStoredDraft,
  parseTextIds,
  upsertDraft,
} from '../comment-drafts';
import type { StoredDraft } from '../draft-texts';
import { DriveError } from '../slow-drives';
import { isFullPath } from '../trusted-folders';

const DRAFT_ID_PREFIX = 'draft:';

export interface CommentDraftRoutesDeps {
  homeDir: string;
  /** Same closure the other routes use; enforces allowed roots. */
  resolveAndValidate: (path: string) => Promise<string>;
  /** Whether a real path is in a trusted folder now, without a look at the disk. */
  isAllowed: (realPath: string) => boolean;
}

/** `basedOn` of a request body: undefined when absent (an older page), null when malformed. */
function readBasedOn(body: unknown): string[] | null | undefined {
  const value = (body as { basedOn?: unknown } | null)?.basedOn;
  return value === undefined ? undefined : parseTextIds(value);
}

/** A record as the pages see it. `seen` is the server's own, and can be long. */
function forPage(d: StoredDraft): StoredDraft {
  const shown = { ...d };
  delete shown.seen;
  return shown;
}

type Resolved = { ok: true; path: string } | { ok: false; status: 400 | 403; error: string };
type Writable = { ok: true; path: string; refused?: true } | Extract<Resolved, { ok: false }>;

/**
 * `/api/comment-drafts`: unposted comment drafts, kept in `~/.md-redline/drafts.json`
 * so they survive a reload or a restart. Mutations are PUT and POST only, so the
 * application/json guard covers them; there is deliberately no DELETE route.
 */
export function registerCommentDraftRoutes(app: Hono, deps: CommentDraftRoutesDeps): void {
  const { homeDir, resolveAndValidate, isAllowed } = deps;

  async function resolvePath(input: string): Promise<Resolved> {
    try {
      return { ok: true, path: await resolveAndValidate(input) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'invalid path';
      // A drive that fails keeps the file out of reach just as well (see writablePath).
      const outOfReach = msg.startsWith('Access denied') || err instanceof DriveError;
      return { ok: false, status: outOfReach ? 403 : 400, error: msg };
    }
  }

  const mayOpen = async (file: string) => (await resolvePath(file)).ok;

  /**
   * The file a draft is written or deleted for. One whose folder is not trusted
   * goes by the name the page has: its folder was removed while the file was open
   * (#412), or its drive fails, and the words typed since are the reader's own. They
   * go in md-redline's folder, not the file's, and are not read back until that one
   * can be opened again.
   * Only by the texts they replace (`basedOn`): the rest says nothing of what is
   * stored, and would replace or delete it unseen.
   */
  async function writablePath(input: string, basedOn?: readonly string[]): Promise<Writable> {
    const r = await resolvePath(input);
    if (r.ok || r.status !== 403) return r;
    return basedOn && isFullPath(input) ? { ok: true, path: input, refused: true } : r;
  }

  app.get('/api/comment-drafts', async (c) => {
    const paths = c.req.queries('path') ?? [];
    const resolved = new Map<string, string>();
    for (const p of paths) {
      const r = await resolvePath(p);
      if (r.ok) resolved.set(p, r.path);
    }
    const drafts = await listDrafts(homeDir, [...resolved.values()]);
    // One untrusted or missing path must not hide the other files' drafts. Its folder
    // can have been removed while they were read.
    const skipped = paths.filter((p) => {
      const real = resolved.get(p);
      return !drafts || real === undefined || !isAllowed(real);
    });
    return c.json({
      drafts: (drafts ?? []).filter((d) => isAllowed(d.file)).map(forPage),
      skipped,
    });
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
    const basedOn = readBasedOn(body);
    if (basedOn === null) return c.json({ error: 'basedOn must be a list of comment ids' }, 400);
    const r = await writablePath(draft.file, basedOn);
    if (!r.ok) return c.json({ error: r.error }, r.status);
    try {
      const { applied, current, other } = await upsertDraft(
        homeDir,
        { ...draft, file: r.path },
        { basedOn, mayOpen },
      );
      return c.json({
        applied,
        // What is stored for a refused file is not for this page to read.
        draft: current && !r.refused && isAllowed(r.path) ? forPage(current) : null,
        other: other !== undefined,
      });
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
    const basedOn = readBasedOn(body);
    if (basedOn === null) return c.json({ error: 'basedOn must be a list of comment ids' }, 400);
    const r = await writablePath(b.file, basedOn);
    if (!r.ok) return c.json({ error: r.error }, r.status);
    try {
      const { rev, other } = await deleteDraft(homeDir, c.req.param('id'), r.path, b.rev, {
        basedOn,
        mayOpen,
      });
      return c.json({ ok: true, rev, other: other !== null });
    } catch (err) {
      if (err instanceof DraftFileMismatchError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });
}
