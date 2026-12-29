import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { DecisionSpec, MdComment } from '../types';
import { decisionVerdict, verdictLabel } from '../types';
import { STAKES_LABEL } from '../lib/decisions';

export interface DecisionCardProps {
  decision: MdComment & { decision: DecisionSpec };
  index: number;
  total: number;
  sectionLabel?: string;
  skippedEarlier?: boolean;
  anchorMissing?: boolean;
  draftNote: string;
  onPick: (option: number, label: string, note: string) => void;
  onDiscuss: (note: string) => void;
  /** A final answer in the reader's own words, carried by the note. */
  onOwn: (note: string) => void;
  /** Take back the answer; the card is unanswered again. */
  onClear: () => void;
  onDraftNote: (note: string) => void;
  onNext: () => void;
  /** While a send is in flight: no picks, no note edits, no navigation. */
  frozen?: boolean;
  /**
   * Set to this card's note commit while it is shown: the same write as
   * leaving the note field, so a send can take a note still being typed.
   */
  noteCommitRef?: MutableRefObject<(() => void) | null>;
}

const STAKES_CLASS: Record<DecisionSpec['stakes'], string> = {
  blocks: 'text-danger-text bg-danger-bg',
  shapes: 'text-warning-text bg-warning-bg',
  minor: 'text-content-secondary bg-surface-inset',
};

// Sentence case and no rules: the card sits on the page itself, so spacing
// and type separate its parts, not boxes and lines.
const SECTION_LABEL = 'text-sm font-medium text-content-muted';

const CLEAR_HINT = 'Click again to clear your answer';

/** One of the agent's options in "Your call". */
function ChoiceRow({
  keyLabel,
  checked,
  suggested,
  unless,
  label,
  detail,
  onClick,
  dataAttrs,
  disabled,
}: {
  keyLabel: string;
  checked: boolean;
  suggested?: boolean;
  unless?: string;
  label: string;
  detail?: string;
  onClick: () => void;
  dataAttrs: Record<string, string | number>;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      title={checked && !disabled ? CLEAR_HINT : undefined}
      onClick={onClick}
      disabled={disabled}
      {...dataAttrs}
      className={`flex items-start gap-4 rounded-xl border px-4 py-3.5 text-left transition-all duration-200 ${
        checked
          ? 'border-primary-border bg-primary-bg shadow-sm ring-1 ring-primary-ring'
          : 'border-border bg-surface hover:border-content-faint hover:shadow-sm'
      }`}
    >
      <span
        className={`mt-px flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-sm font-medium ${
          checked ? 'bg-primary text-on-primary' : 'bg-surface-inset text-content-secondary'
        }`}
      >
        {keyLabel}
      </span>
      <span className="flex-1">
        <span className="text-base font-medium text-content">{label}</span>
        {suggested && (
          <span
            data-decision-suggested
            className="ml-2 inline-block rounded-full bg-primary-bg px-2 py-px align-[2px] text-xs font-medium text-primary-text"
          >
            Suggested
          </span>
        )}
        {detail && (
          <span className="mt-0.5 block text-sm leading-snug text-content-secondary">{detail}</span>
        )}
        {suggested && unless && (
          <span data-decision-unless className="mt-1 block text-sm leading-snug text-content-muted">
            Unless {unless}
          </span>
        )}
      </span>
    </button>
  );
}

/**
 * A way out of the agent's options: the reader's own answer or Ask before
 * deciding. Quieter than an option row so the agent's options read first.
 */
function SecondaryChoice({
  keyLabel,
  checked,
  label,
  description,
  onClick,
  dataAttrs,
  disabled,
}: {
  keyLabel: string;
  checked: boolean;
  label: string;
  description: string;
  onClick: () => void;
  dataAttrs: Record<string, string>;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      aria-label={label}
      title={checked && !disabled ? CLEAR_HINT : description}
      onClick={onClick}
      disabled={disabled}
      {...dataAttrs}
      className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm transition-colors ${
        checked
          ? 'bg-primary-bg text-content ring-1 ring-inset ring-primary-border'
          : 'text-content-secondary hover:bg-tint hover:text-content'
      }`}
    >
      <span
        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-xs font-medium ${
          checked ? 'bg-primary text-on-primary' : 'bg-surface-inset text-content-muted'
        }`}
      >
        {keyLabel}
      </span>
      <span className="font-medium">{label}</span>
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
 * "Write my own answer" and "Ask before deciding" (a Discuss verdict) record
 * at once like any option. Both are their note: the own answer is the
 * decision in the reader's words, and Discuss is what the agent should
 * answer. An empty note is flagged on the card and holds up the send, but
 * never blocks the choice. Picking the chosen answer again takes it back
 * and keeps its note as the card's draft.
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
  onOwn,
  onClear,
  onDraftNote,
  onNext,
  frozen = false,
  noteCommitRef,
}: DecisionCardProps) {
  const spec = decision.decision;
  const stored = decisionVerdict(decision);
  const thread = (decision.replies ?? []).filter((r) => !r.verdict);
  // Words typed for an answer that has none in the file were never saved (a
  // reload, a refused save): they start the field as an edit still to write.
  const startNote = stored?.note || draftNote;
  const [note, setNote] = useState(startNote);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  // True once the reader typed in this field since it last matched the stored
  // note. Only an edited field writes: an untouched one must never push its
  // stale text over a note changed in another window.
  const editedRef = useRef(false);

  // A different card, or a verdict written elsewhere (the rail), resets the
  // field. Keyed on the reply id rather than the note so a save made from
  // this field does not reset it mid-edit.
  useEffect(() => {
    editedRef.current = stored !== null && startNote !== stored.note;
    setNote(startNote);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decision.id, stored?.replyId]);

  // The stored note changed under an untouched field (another window): follow
  // it. A field being edited here keeps its text; once a save lands and the
  // two agree, it counts as in sync again.
  useEffect(() => {
    if (!stored) return;
    if (!editedRef.current) setNote(stored.note);
    else if (stored.note === note) editedRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored?.note]);

  const chosen = stored && 'option' in stored.verdict ? stored.verdict.option : null;
  const discussing = stored !== null && 'discuss' in stored.verdict;
  const owning = stored !== null && 'own' in stored.verdict;
  const needsNote = (discussing || owning) && note.trim().length === 0;

  const noteLabel = discussing
    ? 'What should the agent answer before you decide?'
    : owning
      ? 'Your answer. The agent applies it as written.'
      : chosen !== null
        ? 'Anything to add? The agent acts on your choice.'
        : 'Note for the agent (optional)';

  const chooseDiscuss = () => {
    onDiscuss(note);
    if (note.trim().length === 0) noteRef.current?.focus();
  };
  const chooseOwn = () => {
    onOwn(note);
    if (note.trim().length === 0) noteRef.current?.focus();
  };
  const clear = () => {
    // The note stays on the card as its draft, ready for the next answer.
    onDraftNote(note);
    onClear();
  };

  /** Save an edited note against the answer already chosen. */
  const persistNote = () => {
    if (!stored || !editedRef.current || note === stored.note) return;
    // Re-save the stored answer as it was picked, never re-derived from the
    // options as they read now.
    if ('option' in stored.verdict) {
      onPick(stored.verdict.option, verdictLabel(stored.verdict, spec) ?? '', note);
    } else if ('own' in stored.verdict) onOwn(note);
    else onDiscuss(note);
  };

  // Re-registered after every render so the commit sees the latest note.
  useEffect(() => {
    if (!noteCommitRef) return;
    noteCommitRef.current = persistNote;
    return () => {
      if (noteCommitRef.current === persistNote) noteCommitRef.current = null;
    };
  });

  return (
    <div
      data-decision-card
      data-decision-id={decision.id}
      className="mx-auto flex w-full max-w-3xl flex-col gap-7"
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
            className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STAKES_CLASS[spec.stakes]}`}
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

      {thread.length > 0 && (
        <div data-decision-replies className="flex flex-col gap-2">
          <div className={SECTION_LABEL}>Replies</div>
          <ul className="flex flex-col gap-1.5 text-sm text-content-secondary">
            {thread.map((r) => (
              <li key={r.id} className="whitespace-pre-line leading-snug">
                <span className="font-medium text-content">{r.author}</span> {r.text}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div role="radiogroup" aria-label="Your call" className="flex flex-col gap-2.5">
        <span className={`mb-0.5 ${SECTION_LABEL}`}>Your call</span>
        {spec.options.map((o, i) => (
          <ChoiceRow
            key={i}
            keyLabel={String(i + 1)}
            checked={chosen === i}
            suggested={spec.suggested === i}
            unless={spec.unless}
            label={o.label}
            detail={o.detail}
            onClick={() => (chosen === i ? clear() : onPick(i, o.label, note))}
            dataAttrs={{ 'data-decision-option': i }}
            disabled={frozen}
          />
        ))}
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1.5 pl-1">
          <span className="mr-1 text-sm text-content-muted">None of these?</span>
          <SecondaryChoice
            keyLabel="W"
            checked={owning}
            label="Write my own answer"
            description="Your words are the decision, and the agent applies them as written."
            onClick={owning ? clear : chooseOwn}
            dataAttrs={{ 'data-decision-own': '' }}
            disabled={frozen}
          />
          <SecondaryChoice
            keyLabel="A"
            checked={discussing}
            label="Ask before deciding"
            description="Not ready yet. The agent answers your question before this is decided."
            onClick={discussing ? clear : chooseDiscuss}
            dataAttrs={{ 'data-decision-discuss': '' }}
            disabled={frozen}
          />
        </div>
      </div>

      <label className="flex flex-col gap-2">
        <span className={SECTION_LABEL}>{noteLabel}</span>
        <textarea
          ref={noteRef}
          data-decision-note
          rows={3}
          value={note}
          readOnly={frozen}
          aria-label="Add a note for the agent"
          placeholder={
            discussing
              ? 'What is missing, what you are unsure about, or what you would change'
              : owning
                ? 'For example: "Keep the current behavior, no change."'
                : chosen !== null
                  ? 'A caveat or detail, such as "but make it 14 days"'
                  : 'Anything the agent should know about your answer'
          }
          aria-invalid={needsNote ? true : undefined}
          onChange={(e) => {
            // Back at the stored text counts as untouched again.
            editedRef.current = stored ? e.target.value !== stored.note : true;
            setNote(e.target.value);
            onDraftNote(e.target.value);
          }}
          onBlur={persistNote}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !frozen) {
              e.preventDefault();
              persistNote();
              onNext();
            }
          }}
          className={`rounded-lg border bg-surface px-3.5 py-2.5 text-base leading-relaxed placeholder:text-content-faint focus:border-transparent focus:outline-none focus:ring-2 focus:ring-primary ${
            needsNote ? 'border-primary' : 'border-border'
          }`}
        />
        {needsNote && (
          <span className="text-sm text-primary-text">
            {owning
              ? 'Write your answer so the agent knows what to do.'
              : 'Write your question so the agent knows what to answer.'}
          </span>
        )}
      </label>
    </div>
  );
}
