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
 * land on (`restoreAppUrl`).
 */

let latest: string | null = null;

export function replaceAppUrl(url: string): void {
  window.history.replaceState(window.history.state, '', url);
  latest = window.location.href;
}

/** Puts the app's address back on the entry the browser just moved to. */
export function restoreAppUrl(): void {
  if (latest !== null && window.location.href !== latest) {
    window.history.replaceState(window.history.state, '', latest);
  }
}
