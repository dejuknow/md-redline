import { readJsonResponse } from './http';
import type { StoredDraft } from './comment-drafts';

/** A draft write is a local-file write on the server; anything slower is lost. */
const DRAFTS_FETCH_TIMEOUT_MS = 10_000;

export interface DraftWriteResult {
  applied: boolean;
  /** The record the server now holds, or null when a tombstone blocked the write. */
  draft: StoredDraft | null;
}

/** The server refused the request for good (400, 403, 409); retrying cannot help. */
export const REJECTED = 'rejected' as const;
export type Rejected = typeof REJECTED;

function isRejection(status: number): boolean {
  return status === 400 || status === 403 || status === 409;
}

interface RequestOpts {
  keepalive?: boolean;
}

/**
 * Drafts stored for the given files, or null when the request failed. Paths
 * the server refused (untrusted or missing) are listed in `skipped`.
 */
export async function fetchDrafts(
  paths: string[],
): Promise<{ drafts: StoredDraft[]; skipped: string[] } | null> {
  if (paths.length === 0) return { drafts: [], skipped: [] };
  try {
    const query = paths.map((p) => `path=${encodeURIComponent(p)}`).join('&');
    const res = await fetch(`/api/comment-drafts?${query}`, {
      signal: AbortSignal.timeout(DRAFTS_FETCH_TIMEOUT_MS),
    });
    const data = await readJsonResponse<{ drafts?: StoredDraft[]; skipped?: string[] }>(res);
    if (!res.ok || !data || !Array.isArray(data.drafts)) return null;
    return { drafts: data.drafts, skipped: Array.isArray(data.skipped) ? data.skipped : [] };
  } catch {
    return null;
  }
}

/** Writes one draft. Null means a transient failure to retry; REJECTED means do not retry. */
export async function putDraft(
  d: StoredDraft,
  opts: RequestOpts = {},
): Promise<DraftWriteResult | Rejected | null> {
  try {
    const res = await fetch(`/api/comment-drafts/${encodeURIComponent(d.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(d),
      keepalive: opts.keepalive === true,
      signal: AbortSignal.timeout(DRAFTS_FETCH_TIMEOUT_MS),
    });
    if (isRejection(res.status)) return REJECTED;
    const data = await readJsonResponse<{ applied?: boolean; draft?: StoredDraft | null }>(res);
    if (!res.ok || !data || typeof data.applied !== 'boolean') return null;
    return { applied: data.applied, draft: data.draft ?? null };
  } catch {
    return null;
  }
}

/** Deletes one draft. Resolves to the tombstone rev the server wrote, null on a transient failure, REJECTED on a refusal. */
export async function deleteDraftRequest(
  id: string,
  file: string,
  rev: number,
  opts: RequestOpts = {},
): Promise<number | Rejected | null> {
  try {
    const res = await fetch(`/api/comment-drafts/${encodeURIComponent(id)}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file, rev }),
      keepalive: opts.keepalive === true,
      signal: AbortSignal.timeout(DRAFTS_FETCH_TIMEOUT_MS),
    });
    if (isRejection(res.status)) return REJECTED;
    const data = await readJsonResponse<{ ok?: boolean; rev?: number }>(res);
    if (!res.ok || !data?.ok) return null;
    return typeof data.rev === 'number' ? data.rev : rev;
  } catch {
    return null;
  }
}
