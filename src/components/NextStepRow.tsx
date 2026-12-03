import { useLayoutEffect } from 'react';

/** The row's height (its h-11), which toasts clear while it shows. Same as ReviewBand. */
const NEXT_STEP_HEIGHT = 44;

export interface NextStepRowProps {
  /** Comments in this file that a handoff would send. */
  commentCount: number;
  /** The Critique action, or undefined while the beta is off. */
  onCritique?: () => void;
  /** Its label: "Critique", or what a waiting or resumable deck offers. */
  critiqueLabel: string;
  critiqueTitle?: string;
  /** The Hand off button, already set to open its picker upward. */
  handOff: React.ReactNode;
}

/**
 * Prototype: the document's next step, docked along the page's bottom edge
 * where an agent's review row docks (ReviewBand), so the bottom of the page is
 * always where the work goes back to the agent. Critique and Hand off live
 * here instead of in the tab strip, which leaves the strip to the tabs.
 */
export function NextStepRow({
  commentCount,
  onCritique,
  critiqueLabel,
  critiqueTitle,
  handOff,
}: NextStepRowProps) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--review-dock-offset', `${NEXT_STEP_HEIGHT}px`);
    return () => {
      root.style.removeProperty('--review-dock-offset');
    };
  }, []);

  const status =
    commentCount > 0
      ? `${commentCount} comment${commentCount === 1 ? '' : 's'} ready for your agent`
      : onCritique
        ? 'No comments yet. Comment as you read, or have your agent critique it first.'
        : 'No comments yet';

  return (
    <footer
      data-next-step-row
      className="h-11 shrink-0 min-w-0 flex items-center gap-2 pl-4 pr-2 rounded-b-[9px] border-t border-border bg-surface"
    >
      <span className="min-w-0 flex-1 truncate text-[13px] text-content-muted">{status}</span>
      {onCritique && (
        <button
          type="button"
          data-next-step-critique
          onClick={onCritique}
          title={critiqueTitle ?? 'Copies a prompt that has your agent critique this doc'}
          className="h-6 shrink-0 flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 text-[13px] text-content-secondary transition-colors hover:border-content-faint hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          {critiqueLabel}
        </button>
      )}
      <div className="flex shrink-0 items-center">{handOff}</div>
    </footer>
  );
}
