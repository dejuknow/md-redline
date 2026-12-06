import { replaceAppUrl, retireReview } from './app-url';

/**
 * Remove the `review` query param from the address bar via
 * history.replaceState. Safe to call when the param isn't present
 * (no-op). Used after a review session resolves so a page reload
 * doesn't re-open the tabs of a completed review, nor Back onto an entry
 * made during it.
 */
export function stripReviewParamFromUrl(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    const reviewId = url.searchParams.get('review');
    if (!reviewId) return;
    // Back onto an entry made during the review, or a reload there, must not
    // bring it back (app-url.ts).
    retireReview(reviewId);
    url.searchParams.delete('review');
    replaceAppUrl(url.toString());
  } catch {
    /* URL parsing failed — no-op. */
  }
}
