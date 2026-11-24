import type { DecisionSpec, MdComment } from '../types';
import { decisionVerdict, getEffectiveStatus, verdictLabel } from '../types';
import { STAKES_LABEL } from '../lib/decisions';
import { timeAgo } from '../lib/time-ago';

type DeliveryState = 'pending' | 'sent' | 'ended';

/** Where the deck this decision belongs to stands, read off the marker. */
function deliveryState(comment: MdComment & { decision: DecisionSpec }): DeliveryState {
  if (comment.expectsReply === true) return 'pending';
  return comment.decision.sentAt ? 'sent' : 'ended';
}

const ACTION =
  'rounded px-1.5 py-0.5 text-xs text-content-secondary hover:bg-surface-raised hover:text-content';

/**
 * A decision marker outside Focus: in the rail, the popover, and the mermaid
 * thread panel. Answering happens in Focus, so while the deck is pending the
 * card offers a way in. Afterwards it is a record: the question, the answer
 * and note, whether the agent received it, the agent's replies, and the
 * usual Resolve and Delete for tidying up. A record whose review ended
 * unsent, and is still open, also offers Resume critique, which reopens it
 * in a deck of the file's ended decisions.
 */
export function DecisionRailCard({
  comment,
  active,
  onActivate,
  onOpenFocus,
  onResolve,
  onUnresolve,
  onDelete,
  divRef,
}: {
  comment: MdComment & { decision: DecisionSpec };
  active: boolean;
  onActivate: (id: string) => void;
  onOpenFocus?: (id: string) => void;
  onResolve?: (id: string) => void;
  onUnresolve?: (id: string) => void;
  onDelete?: (id: string) => void;
  divRef?: (node: HTMLDivElement | null) => void;
}) {
  const v = decisionVerdict(comment);
  const state = deliveryState(comment);
  const resolved = getEffectiveStatus(comment) === 'resolved';
  const answer = v
    ? 'option' in v.verdict
      ? (verdictLabel(v.verdict, comment.decision) ?? 'Option')
      : 'own' in v.verdict
        ? 'Own answer'
        : 'Ask before deciding'
    : null;
  const thread = (comment.replies ?? []).filter((r) => !r.verdict);
  const sentAgo = state === 'sent' ? timeAgo(comment.decision.sentAt) : null;

  const stop = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };

  return (
    <div
      ref={divRef}
      role="article"
      aria-label={comment.text}
      tabIndex={0}
      data-comment-card-id={comment.id}
      data-decision-rail-card
      data-decision-state={state}
      onClick={() => onActivate(comment.id)}
      className={`outline-none flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-sm text-content cursor-pointer focus-visible:ring-2 focus-visible:ring-primary-ring ${
        active ? 'border-primary bg-primary-bg' : 'border-border bg-surface'
      } ${resolved ? 'opacity-70' : ''}`}
    >
      <div className="flex items-center justify-between text-[11px] uppercase tracking-wide text-content-muted">
        <span>{comment.author}</span>
        <span>{STAKES_LABEL[comment.decision.stakes]}</span>
      </div>

      <p className="font-medium leading-snug text-content">{comment.text}</p>

      <div className="flex flex-col gap-1">
        <span className="text-[11px] uppercase tracking-wide text-content-muted">Your answer</span>
        <span
          className={`self-start rounded px-2 py-0.5 text-xs ${
            answer ? 'bg-primary-bg text-primary-text' : 'bg-surface-inset text-content-muted'
          }`}
        >
          {answer ?? 'Not answered'}
        </span>
        {v?.note ? (
          <p className="text-xs leading-snug text-content-secondary">{v.note}</p>
        ) : (
          v &&
          !('option' in v.verdict) && (
            <p className="text-xs text-content-muted">
              {'own' in v.verdict
                ? 'No words yet: open it in focus to write your answer.'
                : 'No question yet: open it in focus to write what the agent should answer.'}
            </p>
          )
        )}
      </div>

      {thread.length > 0 && (
        <ul className="flex flex-col gap-1 border-t border-border-subtle pt-2 text-xs">
          {thread.map((r) => (
            <li key={r.id} className="leading-snug">
              <span className="font-medium">{r.author}</span> {r.text}
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-center justify-between gap-2 border-t border-border-subtle pt-2">
        {state === 'pending' ? (
          <span className="text-xs text-content-secondary">Waiting for you to send</span>
        ) : state === 'sent' ? (
          <span className="text-xs text-content-secondary">
            Sent to {comment.author}
            {sentAgo ? ` · ${sentAgo}` : ''}
          </span>
        ) : (
          <span className="text-xs text-content-muted">Not sent, review ended</span>
        )}
        <span className="flex items-center gap-1">
          {state === 'pending' && onOpenFocus && (
            <button
              type="button"
              onClick={stop(() => onOpenFocus(comment.id))}
              className="rounded px-1.5 py-0.5 text-xs font-medium text-primary-text hover:bg-primary-bg"
            >
              Open decision
            </button>
          )}
          {state === 'ended' && !resolved && onOpenFocus && (
            <button
              type="button"
              data-decision-resume
              onClick={stop(() => onOpenFocus(comment.id))}
              className="rounded px-1.5 py-0.5 text-xs font-medium text-primary-text hover:bg-primary-bg"
            >
              Resume critique
            </button>
          )}
          {state !== 'pending' && !resolved && onResolve && (
            <button type="button" onClick={stop(() => onResolve(comment.id))} className={ACTION}>
              Resolve
            </button>
          )}
          {state !== 'pending' && resolved && onUnresolve && (
            <button type="button" onClick={stop(() => onUnresolve(comment.id))} className={ACTION}>
              Reopen
            </button>
          )}
          {state !== 'pending' && onDelete && (
            <button
              type="button"
              onClick={stop(() => onDelete(comment.id))}
              className={ACTION}
              aria-label="Delete this decision"
            >
              Delete
            </button>
          )}
        </span>
      </div>
    </div>
  );
}
