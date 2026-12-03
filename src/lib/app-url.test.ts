// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { replaceAppUrl, restoreAppUrl, retireReview, scrubRetiredReview } from './app-url';
import { stripReviewParamFromUrl } from './review-url';

describe('app-url', () => {
  beforeEach(() => {
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it("keeps the entry's state when it changes the address", () => {
    window.history.replaceState({ mdrNav: { session: 's', index: 2 } }, '', '/?file=a.md');
    replaceAppUrl('/');
    expect(window.location.search).toBe('');
    expect(window.history.state).toEqual({ mdrNav: { session: 's', index: 2 } });
  });

  it('puts the latest address back on an entry Back lands on', () => {
    replaceAppUrl('/?review=r1');
    replaceAppUrl('/');
    // An entry made earlier, its address as it was then.
    window.history.replaceState({ x: 1 }, '', '/?review=r1');
    restoreAppUrl();
    expect(window.location.search).toBe('');
    expect(window.history.state).toEqual({ x: 1 });
  });

  it("takes a finished review's ?review= off after a reload has forgotten the address", () => {
    window.history.replaceState(null, '', '/?review=r1&file=a.md');
    stripReviewParamFromUrl();
    // Back lands on an entry made during the review.
    window.history.replaceState(null, '', '/?review=r1&file=a.md');
    scrubRetiredReview();
    expect(new URLSearchParams(window.location.search).get('review')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('file')).toBe('a.md');
  });

  it('leaves a review that has not finished alone', () => {
    retireReview('r1');
    window.history.replaceState(null, '', '/?review=r2');
    scrubRetiredReview();
    expect(new URLSearchParams(window.location.search).get('review')).toBe('r2');
  });
});
