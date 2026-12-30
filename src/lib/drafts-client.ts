import { readJsonResponse } from './http';
import type { StoredDraft } from './comment-drafts';

/** A draft write is a local-file write on the server; anything slower is lost. */
const DRAFTS_FETCH_TIMEOUT_MS = 10_000;

export interface DraftWriteResult {
  /** The text is stored now. */
  applied: boolean;
  /**
   * The record holding the text. Not applied: the one that took its place in
   * another window, or null when the draft was posted or discarded there.
   */
  draft: StoredDraft | null;
  /** Another window's text of the same draft is stored beside this one. */
  other: boolean;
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

/**
 * Writes one draft. `basedOn` names the texts it was made from, by comment id:
 * the server matches on those, not on the draft id. Null means a transient
 * failure to retry; REJECTED means do not retry.
 */
export async function putDraft(
  d: StoredDraft,
  basedOn: readonly string[],
  opts: RequestOpts = {},
): Promise<DraftWriteResult | Rejected | null> {
  try {
    const res = await fetch(`/api/comment-drafts/${encodeURIComponent(d.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...d, basedOn }),
      keepalive: opts.keepalive === true,
      signal: AbortSignal.timeout(DRAFTS_FETCH_TIMEOUT_MS),
    });
    if (isRejection(res.status)) return REJECTED;
    const data = await readJsonResponse<Partial<DraftWriteResult>>(res);
    if (!res.ok || !data || typeof data.applied !== 'boolean') return null;
    return { applied: data.applied, draft: data.draft ?? null, other: data.other === true };
  } catch {
    return null;
  }
}

/**
 * Deletes one draft by the texts this page knew it by. `other`: another window
 * has put its own text in its place, which stays. Null on a transient failure,
 * REJECTED on a refusal.
 */
export async function deleteDraftRequest(
  id: string,
  file: string,
  rev: number,
  basedOn: readonly string[],
  opts: RequestOpts = {},
): Promise<{ other: boolean } | Rejected | null> {
  try {
    const res = await fetch(`/api/comment-drafts/${encodeURIComponent(id)}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file, rev, basedOn }),
      keepalive: opts.keepalive === true,
      signal: AbortSignal.timeout(DRAFTS_FETCH_TIMEOUT_MS),
    });
    if (isRejection(res.status)) return REJECTED;
    const data = await readJsonResponse<{ ok?: boolean; other?: boolean }>(res);
    if (!res.ok || !data?.ok) return null;
    return { other: data.other === true };
  } catch {
    return null;
  }
}
