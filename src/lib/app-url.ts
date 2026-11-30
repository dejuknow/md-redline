/**
 * The address the app shows, kept the same on every browser history entry
 * Back and Forward add (useNavHistory). Those entries are positions in the
 * reading, not addresses: an entry left before the app tidied the address
 * (the `?review=` of a review since finished) must not bring the old address
 * back when Back lands on it, or a reload there would act on it again.
 *
 * Every change the app makes to its address goes through `replaceAppUrl`,
 * which keeps the entry's state (Back and Forward mark it) and remembers the
 * address, and Back and Forward put that address back on each entry they
 * land on (`restoreAppUrl`). A reload forgets the address, so a finished
 * review is also remembered by id for the browser tab (`retireReview`): its
 * `?review=` comes off any entry Back lands on, and off the address a page
 * loads with, before the app reads it.
 */

const RETIRED_KEY = 'md-redline-retired-reviews';
const RETIRED_KEPT = 20;

let latest: string | null = null;

function retiredReviews(): string[] {
  try {
    const raw = sessionStorage.getItem(RETIRED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function replaceAppUrl(url: string): void {
  window.history.replaceState(window.history.state, '', url);
  latest = window.location.href;
}

/** Remembers a finished review, so its `?review=` never comes back. */
export function retireReview(reviewId: string): void {
  try {
    const kept = [...retiredReviews().filter((id) => id !== reviewId), reviewId];
    sessionStorage.setItem(RETIRED_KEY, JSON.stringify(kept.slice(-RETIRED_KEPT)));
  } catch {
    /* without the store, a reload can bring a finished review's address back */
  }
}

/** Takes a finished review's `?review=` off the address the page is on. */
export function scrubRetiredReview(): void {
  try {
    const url = new URL(window.location.href);
    const reviewId = url.searchParams.get('review');
    if (!reviewId || !retiredReviews().includes(reviewId)) return;
    url.searchParams.delete('review');
    window.history.replaceState(window.history.state, '', url.toString());
  } catch {
    /* an address that will not parse is left as it is */
  }
}

/** Puts the app's address back on the entry the browser just moved to. */
export function restoreAppUrl(): void {
  if (latest !== null && window.location.href !== latest) {
    window.history.replaceState(window.history.state, '', latest);
  }
  scrubRetiredReview();
}

// Before anything reads the address: this module loads with App.
if (typeof window !== 'undefined') scrubRetiredReview();
