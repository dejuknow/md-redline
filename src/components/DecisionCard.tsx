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

const SECTION_LABEL = 'text-xs font-medium uppercase tracking-wider text-content-muted';

/** One row in "Your call": an agent option, or Discuss. */
function ChoiceRow({
  keyLabel,
  checked,
  pending,
  suggested,
  label,
  detail,
  ariaLabel,
  onClick,
  dataAttrs,
}: {
  keyLabel: string;
  checked: boolean;
  pending?: boolean;
  suggested?: boolean;
  label: string;
  detail?: string;
  ariaLabel?: string;
  onClick: () => void;
  dataAttrs: Record<string, string | number>;
}) {
  const selected = checked || pending;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={onClick}
      {...dataAttrs}
      className={`flex items-start gap-4 rounded-xl border px-4 py-3.5 text-left transition-colors ${
        checked
          ? 'border-primary bg-primary-bg'
          : pending
            ? 'border-primary border-dashed bg-surface'
            : 'border-border hover:border-content-faint hover:bg-surface-raised'
      }`}
    >
      <span
        className={`mt-px flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-sm font-medium ${
          selected ? 'bg-primary text-on-primary' : 'border border-border-subtle text-content-muted'
        }`}
      >
        {keyLabel}
      </span>
      <span className="flex-1">
        <span className="text-base font-medium text-content">{label}</span>
        {suggested && (
          <span className="ml-2 align-middle text-[11px] font-semibold uppercase tracking-wide text-primary-text">
            Suggested
          </span>
        )}
        {detail && (
          <span className="mt-0.5 block text-sm leading-snug text-content-secondary">{detail}</span>
        )}
      </span>
    </button>
  );
}

/**
 * One decision. The verdict shown is whatever the marker holds; picking an
 * option or Discuss reports upward and the parent writes the marker, so the
 * card never keeps a verdict of its own. The note is local until it is saved:
 * with a verdict it saves when the field loses focus, and without one it
 * rides along with the next pick.
 *
 * Discuss needs a note, since the agent has to know what to talk through.
 * Choosing it with an empty note marks the row as pending and moves to the
 * note; the verdict is written once the note has text and the field loses
 * focus (or Discuss is chosen again).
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
  const [pendingDiscuss, setPendingDiscuss] = useState(false);

  // A different card, or a verdict written elsewhere (the rail), resets the
  // field. Keyed on the reply id rather than the note so a save made from
  // this field does not reset it mid-edit.
  useEffect(() => {
    setNote(stored?.note ?? draftNote);
    setPendingDiscuss(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decision.id, stored?.replyId]);

  const storedOption = stored && 'option' in stored.verdict ? stored.verdict.option : null;
  // While Discuss is pending the stored option is still on disk, but the card
  // shows only one answer at a time: the pending one. Abandoning Discuss
  // (moving on with an empty note) brings the stored option back.
  const chosen = pendingDiscuss ? null : storedOption;
  const discussing = stored !== null && 'discuss' in stored.verdict;
  const noteRequired = pendingDiscuss || discussing;

  const noteLabel = noteRequired
    ? 'What should the agent answer before you decide?'
    : chosen !== null
      ? 'Anything to add? The agent acts on your choice.'
      : 'Note for the agent (optional)';

  const pick = (i: number) => {
    setPendingDiscuss(false);
    onPick(i, note);
  };

  const chooseDiscuss = () => {
    if (note.trim().length === 0) {
      setPendingDiscuss(true);
      noteRef.current?.focus();
      return;
    }
    setPendingDiscuss(false);
    onDiscuss(note);
  };

  /** Save whatever the note field holds against the current (or pending) verdict. */
  const persistNote = () => {
    if (pendingDiscuss) {
      setPendingDiscuss(false);
      if (note.trim().length > 0) onDiscuss(note);
      return;
    }
    if (!stored || note === stored.note) return;
    if ('option' in stored.verdict) onPick(stored.verdict.option, note);
    else if (note.trim().length > 0) onDiscuss(note);
  };

  return (
    <div
      data-decision-card
      data-decision-id={decision.id}
      className="mx-auto flex w-full max-w-3xl flex-col gap-7 rounded-2xl border border-border bg-surface px-8 py-7 shadow-sm"
    >
      <div className="flex items-center justify-between gap-4">
        <span className={SECTION_LABEL}>
          Decision {index + 1} of {total}
          {sectionLabel ? ` · ${sectionLabel}` : ''}
        </span>
        <span className="flex shrink-0 items-center gap-3">
          {skippedEarlier && (
            <span className="text-sm text-content-secondary">Skipped earlier</span>
          )}
          <span
            className={`rounded-md px-2.5 py-1 text-xs font-semibold uppercase tracking-wide ${STAKES_CLASS[spec.stakes]}`}
          >
            {STAKES_LABEL[spec.stakes]}
          </span>
        </span>
      </div>

      <div className="flex flex-col gap-4">
        <h2 className="text-[1.75rem] font-semibold leading-tight tracking-tight text-content">
          {decision.text}
        </h2>
        {anchorMissing && (
          <p className="text-sm text-warning-text">
            The passage changed since this was written; the document will not scroll to it.
          </p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className={SECTION_LABEL}>Why this matters</div>
        <p className="whitespace-pre-line text-base leading-relaxed text-content">{spec.why}</p>
      </div>

      <div role="radiogroup" aria-label="Your call" className="flex flex-col gap-2.5">
        <div className={`${SECTION_LABEL} mb-0.5`}>Your call</div>
        {spec.options.map((o, i) => (
          <ChoiceRow
            key={i}
            keyLabel={String(i + 1)}
            checked={chosen === i}
            suggested={spec.suggested === i}
            label={o.label}
            detail={o.detail}
            onClick={() => pick(i)}
            dataAttrs={{ 'data-decision-option': i }}
          />
        ))}
        <ChoiceRow
          keyLabel="D"
          checked={discussing}
          pending={pendingDiscuss}
          label="Discuss"
          detail="None of these yet. The agent replies to your note before this is decided."
          ariaLabel="Discuss"
          onClick={chooseDiscuss}
          dataAttrs={{ 'data-decision-discuss': '' }}
        />
      </div>

      <label className="flex flex-col gap-2">
        <span className={SECTION_LABEL}>{noteLabel}</span>
        <textarea
          ref={noteRef}
          data-decision-note
          rows={3}
          value={note}
          aria-label="Add a note for the agent"
          placeholder={
            noteRequired
              ? 'What is missing, what you are unsure about, or what you would change'
              : chosen !== null
                ? 'A caveat or detail, such as "but make it 14 days"'
                : 'Anything the agent should know about your answer'
          }
          aria-invalid={pendingDiscuss && note.trim().length === 0 ? true : undefined}
          onChange={(e) => {
            setNote(e.target.value);
            onDraftNote(e.target.value);
          }}
          onBlur={persistNote}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              persistNote();
              onNext();
            }
          }}
          className={`rounded-lg border bg-surface px-3.5 py-2.5 text-base leading-relaxed placeholder:text-content-faint focus:outline-none focus:ring-2 focus:ring-primary-ring ${
            pendingDiscuss ? 'border-primary' : 'border-border'
          }`}
        />
        {pendingDiscuss && (
          <span className="text-sm text-content-secondary">
            Add a note, and Discuss is recorded when you move on.
            {storedOption !== null && ' Leave it empty to keep your earlier choice.'}
          </span>
        )}
      </label>

      <div className="flex items-center justify-between border-t border-border-subtle pt-5">
        <button
          type="button"
          data-decision-prev
          onClick={onPrev}
          disabled={!canPrev}
          className="rounded-lg px-3 py-2 text-sm font-medium text-content-secondary hover:bg-surface-raised hover:text-content disabled:opacity-40 disabled:hover:bg-transparent"
        >
          Prev
        </button>
        <span className="flex items-center gap-2">
          <button
            type="button"
            data-decision-skip
            onClick={onSkip}
            className="rounded-lg px-3 py-2 text-sm font-medium text-content-secondary hover:bg-surface-raised hover:text-content"
          >
            Skip
          </button>
          <button
            type="button"
            data-decision-next
            onClick={onNext}
            disabled={!canNext}
            className="rounded-lg bg-primary px-5 py-2 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-40"
          >
            Next
          </button>
        </span>
      </div>
    </div>
  );
}
