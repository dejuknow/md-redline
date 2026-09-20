import { useEffect, useRef, useState } from 'react';
import type { DecisionSpec, MdComment } from '../types';
import { decisionVerdict } from '../types';
import { STAKES_LABEL } from '../lib/decisions';

export interface DecisionCardProps {
  decision: MdComment & { decision: DecisionSpec };
  index: number;
  total: number;
  sectionLabel?: string;
  skippedEarlier?: boolean;
  anchorMissing?: boolean;
  draftNote: string;
  onPick: (option: number, note: string) => void;
  onDiscuss: (note: string) => void;
  onDraftNote: (note: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onSkip: () => void;
  canPrev: boolean;
  canNext: boolean;
}

const STAKES_CLASS: Record<DecisionSpec['stakes'], string> = {
  blocks: 'text-danger-text bg-danger-bg',
  shapes: 'text-warning-text bg-warning-bg',
  minor: 'text-content-secondary bg-surface-inset',
};

/**
 * One decision. The verdict shown is whatever the marker holds; picking an
 * option or Discuss reports upward and the parent writes the marker, so the
 * card never keeps a verdict of its own. The note is the one piece of local
 * state: it mirrors the stored note when a verdict exists and the parent's
 * draft otherwise, and it is sent along with the next verdict.
 */
export function DecisionCard({
  decision,
  index,
  total,
  sectionLabel,
  skippedEarlier,
  anchorMissing,
  draftNote,
  onPick,
  onDiscuss,
  onDraftNote,
  onPrev,
  onNext,
  onSkip,
  canPrev,
  canNext,
}: DecisionCardProps) {
  const spec = decision.decision;
  const stored = decisionVerdict(decision);
  const [note, setNote] = useState(stored?.note ?? draftNote);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [needsNote, setNeedsNote] = useState(false);

  // A different card, or a verdict written elsewhere (the rail), resets the field.
  useEffect(() => {
    setNote(stored?.note ?? draftNote);
    setNeedsNote(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decision.id, stored?.replyId]);

  const chosen = stored && 'option' in stored.verdict ? stored.verdict.option : null;
  const discussing = stored !== null && 'discuss' in stored.verdict;

  const handleDiscuss = () => {
    if (note.trim().length === 0) {
      setNeedsNote(true);
      noteRef.current?.focus();
      return;
    }
    onDiscuss(note);
  };

  return (
    <div
      data-decision-card
      data-decision-id={decision.id}
      className="rounded-xl border border-border bg-surface shadow-sm p-5 flex flex-col gap-3 text-sm"
    >
      <div className="flex items-center justify-between text-[11px] uppercase tracking-wide text-content-muted">
        <span>
          Decision {index + 1} of {total}
          {sectionLabel ? ` · ${sectionLabel}` : ''}
        </span>
        <span className="flex items-center gap-2">
          {skippedEarlier && (
            <span className="text-content-secondary normal-case">Skipped earlier</span>
          )}
          <span className={`rounded px-2 py-0.5 font-semibold ${STAKES_CLASS[spec.stakes]}`}>
            {STAKES_LABEL[spec.stakes]}
          </span>
        </span>
      </div>

      <h2 className="text-lg font-semibold leading-snug text-content">{decision.text}</h2>

      {anchorMissing && (
        <p className="text-xs text-warning-text">
          The passage changed since this was written; the document will not scroll to it.
        </p>
      )}

      <div>
        <div className="text-[10px] uppercase tracking-wider text-content-muted mb-1">
          Why this matters
        </div>
        <p className="text-content-secondary whitespace-pre-line">{spec.why}</p>
      </div>

      <div role="radiogroup" aria-label="Your call" className="flex flex-col gap-1.5">
        <div className="text-[10px] uppercase tracking-wider text-content-muted">Your call</div>
        {spec.options.map((o, i) => {
          const checked = chosen === i;
          const suggested = spec.suggested === i;
          return (
            <button
              key={i}
              type="button"
              role="radio"
              aria-checked={checked}
              data-decision-option={i}
              onClick={() => onPick(i, note)}
              className={`flex items-start gap-3 rounded-lg border px-3 py-2 text-left transition-colors ${
                checked
                  ? 'border-primary bg-primary-bg'
                  : suggested
                    ? 'border-border-subtle bg-surface-raised hover:border-border'
                    : 'border-border hover:bg-surface-raised'
              }`}
            >
              <span className="mt-0.5 h-5 w-5 shrink-0 rounded border border-border-subtle text-[11px] leading-5 text-center text-content-muted">
                {i + 1}
              </span>
              <span className="flex-1">
                <span className="font-medium">{o.label}</span>
                {suggested && (
                  <span className="ml-2 text-[10px] font-semibold uppercase tracking-wide text-primary-text">
                    Suggested
                  </span>
                )}
                {o.detail && <span className="block text-xs text-content-muted">{o.detail}</span>}
              </span>
            </button>
          );
        })}
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-[10px] uppercase tracking-wider text-content-muted">
          Add a note for the agent
        </span>
        <textarea
          ref={noteRef}
          data-decision-note
          rows={2}
          value={note}
          placeholder={needsNote || discussing ? 'What should the agent know?' : 'Optional'}
          aria-invalid={needsNote || undefined}
          onChange={(e) => {
            setNote(e.target.value);
            setNeedsNote(false);
            onDraftNote(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              if (stored && note !== stored.note) {
                if ('option' in stored.verdict) onPick(stored.verdict.option, note);
                else onDiscuss(note);
              }
              onNext();
            }
          }}
          className={`rounded border bg-surface px-2 py-1.5 text-sm ${needsNote ? 'border-warning' : 'border-border'}`}
        />
      </label>

      <div className="flex items-center justify-between pt-1 text-xs">
        <button
          type="button"
          data-decision-discuss
          aria-pressed={discussing}
          onClick={handleDiscuss}
          className={`rounded px-2 py-1 underline underline-offset-2 ${discussing ? 'bg-primary-bg text-primary-text' : 'text-content'}`}
        >
          Discuss
        </button>
        <span className="flex items-center gap-3 text-content-secondary">
          <button
            type="button"
            data-decision-prev
            onClick={onPrev}
            disabled={!canPrev}
            className="disabled:opacity-40"
          >
            Prev
          </button>
          <button type="button" data-decision-skip onClick={onSkip} className="hover:text-content">
            Skip
          </button>
          <button
            type="button"
            data-decision-next
            onClick={onNext}
            disabled={!canNext}
            className="rounded bg-primary px-3 py-1 font-medium text-on-primary disabled:opacity-40"
          >
            Next
          </button>
        </span>
      </div>
    </div>
  );
}
