import type { DecisionSpec, MdComment } from '../types';
import { decisionVerdict } from '../types';
import { STAKES_LABEL } from '../lib/decisions';

/**
 * A decision marker in the rail: the question, its stakes, the verdict if
 * any, and the thread. Answering happens in Focus, so the card offers a way
 * in rather than reply controls. Once the deck is sent (expectsReply
 * cleared) it is a record and the button goes away.
 */
export function DecisionRailCard({
  comment,
  active,
  onActivate,
  onOpenFocus,
  divRef,
}: {
  comment: MdComment & { decision: DecisionSpec };
  active: boolean;
  onActivate: (id: string) => void;
  onOpenFocus?: (id: string) => void;
  divRef?: (node: HTMLDivElement | null) => void;
}) {
  const v = decisionVerdict(comment);
  const pending = comment.expectsReply === true;
  const label = v
    ? 'option' in v.verdict
      ? (comment.decision.options[v.verdict.option]?.label ?? 'Option')
      : 'Discuss'
    : pending
      ? 'Unanswered'
      : 'Sent';
  const thread = (comment.replies ?? []).filter((r) => !r.verdict);
  return (
    <div
      ref={divRef}
      tabIndex={-1}
      data-comment-card-id={comment.id}
      data-decision-rail-card
      onClick={() => onActivate(comment.id)}
      className={`outline-none rounded-lg border px-3 py-2 text-sm cursor-pointer focus-visible:ring-2 focus-visible:ring-primary-ring ${active ? 'border-primary bg-primary-bg' : 'border-border bg-surface'}`}
    >
      <div className="flex items-center justify-between text-[10px] uppercase tracking-wide text-content-muted">
        <span>{comment.author}</span>
        <span>{STAKES_LABEL[comment.decision.stakes]}</span>
      </div>
      <p className="mt-1 font-medium">{comment.text}</p>
      <div className="mt-1 flex items-center justify-between gap-2">
        <span
          className={`rounded px-2 py-0.5 text-xs ${v ? 'bg-primary-bg text-primary-text' : 'bg-surface-inset text-content-muted'}`}
        >
          {label}
        </span>
        {pending && onOpenFocus && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenFocus(comment.id);
            }}
            className="text-xs underline underline-offset-2"
          >
            Open in focus
          </button>
        )}
      </div>
      {v?.note && <p className="mt-1 text-xs text-content-secondary">{v.note}</p>}
      {thread.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1 border-t border-border-subtle pt-2 text-xs">
          {thread.map((r) => (
            <li key={r.id}>
              <span className="font-medium">{r.author}</span> {r.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
