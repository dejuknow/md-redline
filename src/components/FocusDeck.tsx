import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { MdComment, DecisionSpec, DecisionStakes } from '../types';
import { decisionVerdict, isDecision, verdictLabel, verdictNeedsNote } from '../types';
import { STAKES_LABEL, discussAnswered, isCopyable } from '../lib/decisions';
import { timeAgo } from '../lib/time-ago';
import { critiqueNote, keepCritiqueNotes } from '../lib/critique-notes';
import type { AnyDeck as Deck, SendResult } from '../hooks/useFocusDeck';
import type { ShowToast } from '../hooks/useToast';
import { DecisionCard } from './DecisionCard';

export interface FocusDeckProps {
  deck: Deck;
  missingAnchors: ReadonlySet<string>;
  sectionLabelFor: (commentId: string) => string;
  onShowDecision: (commentId: string | null) => void;
  onPick: (commentId: string, option: number, label: string, note: string) => void;
  onDiscuss: (commentId: string, note: string) => void;
  onOwn: (commentId: string, note: string) => void;
  onClear: (commentId: string) => void;
  /** Commits the shown note, builds the answer map and sends it. */
  onSend: () => Promise<SendResult>;
  /** A send of this deck went out; `askId` names the deck it was for. */
  onSent: (decided: number, skipped: number, askId: string) => void;
  onExit: () => void;
  fullDocument: boolean;
  onToggleFullDocument: () => void;
  showToast: ShowToast;
  /**
   * Which surface owns the keys. 'card' is the deck itself. 'document' is the
   * narrow window with the document showing: the deck column stays mounted
   * (its cursor and drafts survive) but hidden, so only Escape and O act, to
   * go back to the card. 'off' is an overlay of App's being open. Defaults to
   * 'card'.
   */
  keyMode?: 'card' | 'document' | 'off';
  /** Frozen from outside: a send of this deck started elsewhere (the banner). */
  frozen?: boolean;
  /** Open on the summary rather than the first unanswered card. */
  initialSummary?: boolean;
  /** Bumped by the parent to jump to the summary of a deck that is already open. */
  summaryRequest?: number;
  /** Told whether the summary is showing, and so the deck's own Send. */
  onSummaryChange?: (showing: boolean) => void;
  /** Handed to the shown card, which sets it to the commit of its note. */
  noteCommitRef?: MutableRefObject<(() => void) | null>;
  /** Resumed deck: copies the answers for an agent; how many, or null on failure. */
  onCopy?: () => Promise<number | null>;
  /** Start on this card when it is in the deck. */
  initialCardId?: string;
  /** The reader's comments that go to the agent with this deck's Send. */
  carriedCount?: number;
}

const SEND_BUTTON =
  'shrink-0 rounded-lg border border-transparent bg-primary px-4 py-2 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-40';

// Prev and the way forward share one box (border included, so Next in
// crimson is the same height). The way forward has a fixed width: its label
// changes with the card, and Prev beside it must not move.
const NAV_BUTTON =
  'shrink-0 rounded-lg border border-border bg-surface px-4 py-2 text-sm font-medium text-content transition-all duration-200 hover:border-content-faint hover:shadow-sm disabled:opacity-40 disabled:hover:border-border disabled:hover:shadow-none';
const FORWARD_WIDTH = 'w-32 text-center';

/** "1 that blocks launch: "Q"", at most 3 questions, then "and N more". */
function blocksNote(unansweredBlocks: string[]): string {
  const n = unansweredBlocks.length;
  const shown = unansweredBlocks.slice(0, 3).map((q) => `"${q}"`);
  if (n > shown.length) shown.push(`and ${n - shown.length} more`);
  return `, including ${n} that ${n === 1 ? 'blocks' : 'block'} launch: ${shown.join(', ')}`;
}

/** What a card's answer reads as in the summary and the compact card. */
export function answerLabel(d: MdComment & { decision: DecisionSpec }): string | null {
  const v = decisionVerdict(d);
  if (!v) return null;
  if ('option' in v.verdict) return verdictLabel(v.verdict, d.decision) ?? 'Option';
  const blank = v.note.trim().length === 0;
  if ('own' in v.verdict) return blank ? 'Own answer · needs your words' : 'Own answer';
  return blank ? 'Ask before deciding · needs a question' : 'Ask before deciding';
}

/** An answer that is its note (own, or Ask before deciding) with no note yet. */
function needsNote(d: MdComment): boolean {
  const v = decisionVerdict(d);
  return !!v && verdictNeedsNote(v.verdict) && v.note.trim().length === 0;
}

function isTyping(): boolean {
  const el = document.activeElement;
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
}

/**
 * The card column. Deck order comes from the hook; this component owns only
 * the cursor, the skip list, note drafts, and the summary toggle. Verdicts
 * are read from the markers on every render, so a verdict written from the
 * rail shows up here without any state of its own.
 */
export function FocusDeck({
  deck,
  missingAnchors,
  sectionLabelFor,
  onShowDecision,
  onPick,
  onDiscuss,
  onOwn,
  onClear,
  onSend,
  onSent,
  fullDocument,
  onToggleFullDocument,
  showToast,
  keyMode = 'card',
  frozen: frozenOutside = false,
  initialSummary = false,
  summaryRequest = 0,
  onSummaryChange,
  noteCommitRef,
  onCopy,
  initialCardId,
  carriedCount = 0,
}: FocusDeckProps) {
  const resumed = deck.kind === 'resumed';
  // Skipped ids go to the end, in the order they were skipped.
  const [skipped, setSkipped] = useState<string[]>([]);
  const ordered = useMemo(() => {
    const skip = new Set(skipped);
    const rest = deck.decisions.filter((d) => !skip.has(d.id));
    const tail = skipped
      .map((id) => deck.decisions.find((d) => d.id === id))
      .filter((d): d is MdComment => !!d);
    return [...rest, ...tail];
  }, [deck.decisions, skipped]);

  const firstUnanswered = Math.max(
    0,
    ordered.findIndex((d) => decisionVerdict(d) === null),
  );
  // The cursor follows the card, not the index: a card before it can leave the
  // deck (an agent resolves it) and the reader must keep the card they are on.
  const [pos, setPos] = useState(() => {
    const at = initialCardId ? ordered.findIndex((d) => d.id === initialCardId) : -1;
    const index = at >= 0 ? at : firstUnanswered;
    return { id: ordered[index]?.id ?? null, index };
  });
  const [summary, setSummary] = useState(initialSummary);
  // The summary unmounts the shown card and clears its ref, so its note is
  // committed first, whichever way the reader gets there.
  const openSummary = useCallback(() => {
    noteCommitRef?.current?.();
    setSummary(true);
  }, [noteCommitRef]);
  const seenSummaryRequest = useRef(summaryRequest);
  useEffect(() => {
    if (summaryRequest === seenSummaryRequest.current) return;
    seenSummaryRequest.current = summaryRequest;
    openSummary();
  }, [summaryRequest, openSummary]);
  const [confirming, setConfirming] = useState(false);
  // The confirm belongs to the summary it was opened on: leaving the summary
  // drops it, so it is never answered against cards changed since.
  useEffect(() => {
    if (!summary) setConfirming(false);
  }, [summary]);
  // Before paint, so the review row's Go to summary never shows beside Send.
  useLayoutEffect(() => {
    onSummaryChange?.(summary);
    return () => onSummaryChange?.(false);
  }, [summary, onSummaryChange]);
  const [sending, setSending] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState<{ n: number; at: string } | null>(null);
  // Notes typed in this deck, for a browser that keeps none (critique-notes.ts).
  // The kept one comes first: another window may have typed it since.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // Picks, notes and navigation stop while a send is in flight, so what is
  // sent is what the reader saw when they pressed Send.
  const frozen = sending || copying || frozenOutside;

  const total = ordered.length;
  const found = pos.id === null ? -1 : ordered.findIndex((d) => d.id === pos.id);
  const safeCursor = found >= 0 ? found : Math.min(pos.index, Math.max(0, total - 1));
  const current = ordered[safeCursor];
  // When the shown card is gone the clamped index picks the next one; track it.
  if (current && (current.id !== pos.id || safeCursor !== pos.index)) {
    setPos({ id: current.id, index: safeCursor });
  }
  const setCursor = useCallback(
    (i: number) => setPos({ id: ordered[i]?.id ?? null, index: i }),
    [ordered],
  );

  // Keyed on the id, not the object: every re-parse of the comments makes a
  // new object, and re-showing would drag the document back to the passage
  // after each pick or note.
  const currentId = current?.id;
  useEffect(() => {
    onShowDecision(summary || !currentId ? null : currentId);
  }, [currentId, summary, onShowDecision]);

  // The column scrolls when a card is taller than the window, and the cards
  // share it: without this the next card opens at the last one's offset, with
  // its question above the fold.
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [current?.id, summary, fullDocument]);

  const goTo = useCallback(
    (i: number) => {
      if (frozen) return;
      setSummary(false);
      setCursor(i);
    },
    [frozen, setCursor],
  );
  // Every way to move through the deck stops while it is frozen, whichever
  // view (card, compact card, summary) calls it.
  const next = useCallback(() => {
    if (frozen) return;
    if (safeCursor >= total - 1) openSummary();
    else setCursor(safeCursor + 1);
  }, [frozen, safeCursor, total, openSummary, setCursor]);
  const prev = useCallback(() => {
    if (frozen) return;
    if (summary) setSummary(false);
    else if (safeCursor > 0) setCursor(safeCursor - 1);
  }, [frozen, safeCursor, summary, setCursor]);
  // Decide later moves an unanswered card to the end. An answered card has
  // nothing to come back to: picking the answer again takes it back.
  const currentAnswered = !!current && decisionVerdict(current) !== null;
  const skip = useCallback(() => {
    if (frozen || !current || currentAnswered) return;
    setSkipped((s) => [...s.filter((id) => id !== current.id), current.id]);
    // The card leaves this position; the cursor stays and now shows the next one.
    if (safeCursor >= total - 1) setSummary(true);
    else setPos({ id: ordered[safeCursor + 1].id, index: safeCursor });
  }, [frozen, current, currentAnswered, safeCursor, total, ordered]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (keyMode === 'off' || frozen) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // A dialog's own keys are the dialog's, in every mode.
      if (
        e.target instanceof Element &&
        e.target.closest('[role="dialog"], [role="alertdialog"]')
      ) {
        return;
      }
      if (keyMode === 'document') {
        if (isTyping()) return;
        if (e.key === 'Escape' || e.key.toLowerCase() === 'o') {
          e.preventDefault();
          onToggleFullDocument();
        }
        return;
      }
      if (e.key === 'Escape') {
        if (fullDocument) {
          e.preventDefault();
          onToggleFullDocument();
        } else if (isTyping()) (document.activeElement as HTMLElement).blur();
        return;
      }
      if (isTyping()) return;
      const k = e.key.toLowerCase();
      // Same path as clicking the row, so the pick carries the note the
      // card shows, saved or being typed, not only this deck's drafts.
      if (!summary && current && k >= '1' && k <= '4') {
        const row = document.querySelector<HTMLButtonElement>(
          `[data-decision-option="${Number(k) - 1}"]`,
        );
        if (row) {
          e.preventDefault();
          row.click();
        }
        return;
      }
      if (k === 'n' || k === 'j') {
        e.preventDefault();
        next();
        return;
      }
      if (k === 'p' || k === 'k') {
        e.preventDefault();
        prev();
        return;
      }
      if (k === 's' && !summary) {
        e.preventDefault();
        skip();
        return;
      }
      if (k === 'o') {
        e.preventDefault();
        onToggleFullDocument();
        return;
      }
      // Same path as clicking the row: with an empty note it records the
      // answer and moves to the note field.
      if (k === 'a' && !summary) {
        e.preventDefault();
        (document.querySelector('[data-decision-discuss]') as HTMLButtonElement | null)?.click();
        return;
      }
      if (k === 'w' && !summary) {
        e.preventDefault();
        (document.querySelector('[data-decision-own]') as HTMLButtonElement | null)?.click();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [
    current,
    summary,
    drafts,
    next,
    prev,
    skip,
    onPick,
    fullDocument,
    onToggleFullDocument,
    keyMode,
    frozen,
  ]);

  const answered = ordered.filter((d) => decisionVerdict(d) !== null).length;
  // Progress counts an answer once it is complete: an own answer or a question
  // with no words yet is still to do, though Send counts it (and holds up).
  const complete = ordered.filter((d) => decisionVerdict(d) !== null && !needsNote(d)).length;
  // Every question of the server's ask counts, a removed card included: it
  // is sent as skipped.
  const deckSize = deck.ids.length;
  const sendLabel = `Send ${answered} decision${answered === 1 ? '' : 's'}`;
  // The server refuses these too: an own answer or a question with no words.
  const missingNotes = ordered.filter(needsNote).length;

  // Of the answers given on decisions that had a suggestion, how many took it.
  let withSuggestion = 0;
  let tookSuggestion = 0;
  for (const d of ordered) {
    const v = decisionVerdict(d);
    if (!v || !isDecision(d) || d.decision.suggested === undefined) continue;
    withSuggestion++;
    if ('option' in v.verdict && v.verdict.option === d.decision.suggested) tookSuggestion++;
  }
  const suggestionMatch = withSuggestion > 0 ? { took: tookSuggestion, of: withSuggestion } : null;
  const unansweredBlocks = ordered
    .filter((d) => isDecision(d) && d.decision.stakes === 'blocks' && decisionVerdict(d) === null)
    .map((d) => d.text);
  const showFooter = !!current && !summary && !fullDocument;

  /** A send or a copy went out, so the file holds these. One left for later keeps its own. */
  const forgetAnsweredNotes = () => {
    const answers = deck.decisions.filter((d) => decisionVerdict(d) !== null);
    keepCritiqueNotes(deck.filePath, new Map(answers.map((d) => [d.id, ''])));
  };

  const copyCount = resumed ? ordered.filter((d) => isCopyable(d)).length : 0;
  // "Copied N" describes the set copied; a different set makes it stale.
  useEffect(() => {
    setCopied(null);
  }, [copyCount]);
  const copyLabel = `Copy ${copyCount} decision${copyCount === 1 ? '' : 's'} for an agent`;
  const doCopy = async () => {
    if (frozen || copyCount === 0 || missingNotes > 0 || !onCopy) return;
    setCopying(true);
    try {
      const n = await onCopy();
      if (n === null) return;
      forgetAnsweredNotes();
      setCopied({ n, at: new Date().toISOString() });
    } finally {
      setCopying(false);
    }
  };

  const doSend = async () => {
    // The Send button is held for these too, but a confirm opened before an
    // answer lost its words must not get past it.
    if (frozen || answered === 0 || missingNotes > 0) return;
    setSending(true);
    try {
      const r = await onSend();
      if (!r.ok) {
        showToast(`Couldn't send: ${r.error}`, 'error');
        return;
      }
      forgetAnsweredNotes();
      onSent(r.decided, r.skipped, deck.askId);
    } finally {
      setSending(false);
      setConfirming(false);
    }
  };

  // text-content on the root: body sets no color, so text that names none of
  // its own (the summary rows, the note field) would stay black on a dark theme.
  return (
    <div data-focus-deck className="flex h-full min-h-0 flex-col text-content">
      <div
        ref={scrollRef}
        data-focus-deck-scroll
        className={`flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable] ${fullDocument ? 'px-4 py-5' : 'px-8 py-8'}`}
      >
        {fullDocument && current && !summary ? (
          <CompactCard
            decision={current as MdComment & { decision: DecisionSpec }}
            index={safeCursor}
            total={total}
            canPrev={safeCursor > 0}
            onPrev={prev}
            onNext={next}
            onBack={onToggleFullDocument}
            frozen={frozen}
          />
        ) : summary || !current ? (
          <Summary
            ordered={ordered}
            removedIds={deck.removedIds}
            skipped={new Set(skipped)}
            suggestionMatch={suggestionMatch}
            carriedCount={resumed ? 0 : carriedCount}
            frozen={frozen}
            onOpen={(id) => goTo(ordered.findIndex((d) => d.id === id))}
          />
        ) : (
          <DecisionCard
            key={current.id}
            decision={current as MdComment & { decision: DecisionSpec }}
            index={safeCursor}
            total={total}
            sectionLabel={sectionLabelFor(current.id)}
            skippedEarlier={skipped.includes(current.id)}
            anchorMissing={missingAnchors.has(current.id)}
            draftNote={critiqueNote(deck.filePath, current.id) ?? drafts[current.id] ?? ''}
            onPick={(o, label, note) => onPick(current.id, o, label, note)}
            onDiscuss={(note) => onDiscuss(current.id, note)}
            onOwn={(note) => onOwn(current.id, note)}
            onClear={() => onClear(current.id)}
            onDraftNote={(note) => {
              setDrafts((d) => ({ ...d, [current.id]: note }));
              keepCritiqueNotes(deck.filePath, new Map([[current.id, note]]));
            }}
            onNext={next}
            frozen={frozen}
            noteCommitRef={noteCommitRef}
          />
        )}
      </div>
      {/* One bar under the column: progress on the left (it opens the
          summary), the way through on the right. Prev sits beside the way
          forward, which is Decide later until the card has an answer and
          Next after. On the summary Prev stays and the way forward is Send
          or Copy. */}
      <div
        data-focus-deck-bar
        className="flex items-center gap-4 border-t border-border-subtle px-6 py-3 text-xs text-content-secondary"
      >
        <button
          type="button"
          data-testid="focus-progress"
          data-focus-progress
          onClick={openSummary}
          disabled={frozen}
          className="flex min-w-0 flex-1 items-center gap-3 text-left hover:text-content"
          title="Open the summary"
        >
          <span className="whitespace-nowrap">
            {complete} / {deckSize} answered
          </span>
          {!summary && (
            <TierProgress
              ordered={ordered}
              currentTier={current && isDecision(current) ? current.decision.stakes : null}
            />
          )}
        </button>
        {showFooter && (
          <span data-focus-deck-footer className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-decision-prev
              onClick={prev}
              disabled={frozen || safeCursor <= 0}
              className={NAV_BUTTON}
            >
              Prev
            </button>
            {currentAnswered ? (
              <button
                type="button"
                data-decision-next
                onClick={next}
                disabled={frozen}
                className={`${FORWARD_WIDTH} shrink-0 rounded-lg border border-transparent bg-primary px-4 py-2 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-40`}
              >
                Next
              </button>
            ) : (
              <button
                type="button"
                data-decision-skip
                onClick={skip}
                disabled={frozen}
                title="Move this one to the end of the deck"
                className={`${NAV_BUTTON} ${FORWARD_WIDTH}`}
              >
                Decide later
              </button>
            )}
          </span>
        )}
        {summary && !confirming && missingNotes > 0 && (
          <span data-focus-missing-notes className="text-primary-text">
            {missingNotes === 1 ? '1 answer needs' : `${missingNotes} answers need`} your words
          </span>
        )}
        {summary && !fullDocument && !confirming && total > 0 && (
          <button
            type="button"
            data-decision-prev
            onClick={prev}
            disabled={frozen}
            className={NAV_BUTTON}
          >
            Prev
          </button>
        )}
        {summary && resumed && (
          <>
            {copied && (
              <span data-focus-copied>
                Copied {copied.n} · {timeAgo(copied.at)}
              </span>
            )}
            <button
              type="button"
              data-focus-copy
              disabled={frozen || copyCount === 0 || missingNotes > 0}
              onClick={() => void doCopy()}
              className={SEND_BUTTON}
            >
              {copyLabel}
            </button>
          </>
        )}
        {summary && !resumed && !confirming && (
          <button
            type="button"
            data-focus-send
            disabled={frozen || answered === 0 || missingNotes > 0}
            onClick={() => (answered < deckSize ? setConfirming(true) : void doSend())}
            className={SEND_BUTTON}
          >
            {sendLabel}
          </button>
        )}
        {confirming && !resumed && (
          <span className="flex items-center gap-3">
            <span>
              {deckSize - answered} unanswered will stay in the file for later
              {unansweredBlocks.length > 0 ? blocksNote(unansweredBlocks) : '.'}
            </span>
            <button
              type="button"
              disabled={frozen}
              onClick={() => setConfirming(false)}
              className="underline disabled:opacity-40"
            >
              Back
            </button>
            <button
              type="button"
              disabled={frozen}
              onClick={() => void doSend()}
              className={SEND_BUTTON}
            >
              Send anyway
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * What the card column shows while the document has the width: enough to
 * keep your place (which decision, what you answered) and to move between
 * cards, without trying to fit the full card into a strip.
 */
const TIER_FILL: Record<DecisionStakes, string> = {
  blocks: 'bg-danger',
  shapes: 'bg-warning',
  minor: 'bg-content-muted',
};

/**
 * The deck's progress by stakes tier: a row of labels saying what is left in
 * each tier, over a bar with one segment per tier. Labels keep their natural
 * width (and wrap) so a small tier's count is never cut off; only the bar
 * segments scale with the tier's share of the deck. The current card's tier
 * is the one label in full color. A tier with no cards is left out.
 */
function TierProgress({
  ordered,
  currentTier,
}: {
  ordered: MdComment[];
  currentTier: DecisionStakes | null;
}) {
  const tiers: DecisionStakes[] = ['blocks', 'shapes', 'minor'];
  const segments = tiers
    .map((tier) => {
      const rows = ordered.filter((d) => isDecision(d) && d.decision.stakes === tier);
      const done = rows.filter((d) => decisionVerdict(d) !== null && !needsNote(d)).length;
      return { tier, total: rows.length, done };
    })
    .filter((s) => s.total > 0);
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1.5">
      <span className="flex flex-wrap gap-x-4 gap-y-0.5">
        {segments.map(({ tier, total, done }) => {
          const left = total - done;
          const isCurrent = tier === currentTier;
          return (
            <span
              key={tier}
              data-focus-progress-tier={tier}
              data-current={isCurrent || undefined}
              className={`whitespace-nowrap ${isCurrent ? 'font-medium text-content' : 'text-content-secondary'}`}
            >
              {STAKES_LABEL[tier]} {left === 0 ? '✓' : `· ${left} left`}
            </span>
          );
        })}
      </span>
      <span className="flex gap-1">
        {segments.map(({ tier, total, done }) => (
          <span
            key={tier}
            data-focus-progress-bar={tier}
            className="h-1 min-w-0 overflow-hidden rounded bg-border"
            style={{ flexGrow: total, flexBasis: 0 }}
          >
            <span
              className={`block h-full ${TIER_FILL[tier]}`}
              style={{ width: `${(done / total) * 100}%` }}
            />
          </span>
        ))}
      </span>
    </span>
  );
}

function CompactCard({
  decision,
  index,
  total,
  canPrev,
  onPrev,
  onNext,
  onBack,
  frozen,
}: {
  decision: MdComment & { decision: DecisionSpec };
  index: number;
  total: number;
  canPrev: boolean;
  onPrev: () => void;
  onNext: () => void;
  onBack: () => void;
  frozen: boolean;
}) {
  const answer = answerLabel(decision);
  return (
    <div data-decision-compact className="flex flex-col gap-4">
      <div className="text-xs font-medium text-content-muted">
        Decision {index + 1} of {total}
      </div>
      <h2 className="text-base font-semibold leading-snug text-content">{decision.text}</h2>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-content-muted">Your answer</span>
        <span
          className={`self-start rounded-md px-2 py-1 text-sm ${
            answer ? 'bg-primary-bg text-primary-text' : 'bg-surface-inset text-content-muted'
          }`}
        >
          {answer ?? 'Not answered yet'}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onPrev}
          disabled={frozen || !canPrev}
          className="flex-1 rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-surface-raised disabled:opacity-40"
        >
          Prev
        </button>
        <button
          type="button"
          onClick={onNext}
          disabled={frozen}
          className="flex-1 rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-surface-raised disabled:opacity-40"
        >
          Next
        </button>
      </div>
      <button
        type="button"
        onClick={onBack}
        className="rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-on-primary hover:bg-primary-hover"
      >
        Back to the card
      </button>
    </div>
  );
}

function Summary({
  ordered,
  removedIds,
  skipped,
  suggestionMatch,
  carriedCount,
  frozen,
  onOpen,
}: {
  ordered: MdComment[];
  removedIds: readonly string[];
  skipped: ReadonlySet<string>;
  suggestionMatch: { took: number; of: number } | null;
  carriedCount: number;
  frozen: boolean;
  onOpen: (id: string) => void;
}) {
  const tiers: DecisionStakes[] = ['blocks', 'shapes', 'minor'];
  return (
    <div
      data-testid="focus-summary"
      data-focus-summary
      className="mx-auto flex w-full max-w-3xl flex-col gap-5"
    >
      <h2 className="text-[1.75rem] font-semibold leading-tight tracking-tight">Your decisions</h2>
      {suggestionMatch && (
        <p className="text-sm text-content-secondary">
          {suggestionMatch.took} of {suggestionMatch.of} match the suggestion
        </p>
      )}
      {carriedCount > 0 && (
        <p data-focus-carried className="text-sm text-content-secondary">
          {carriedCount === 1
            ? 'The comment you left while deciding goes with them.'
            : `The ${carriedCount} comments you left while deciding go with them.`}
        </p>
      )}
      {tiers.map((tier) => {
        const rows = ordered.filter((d) => isDecision(d) && d.decision.stakes === tier);
        if (rows.length === 0) return null;
        return (
          <section key={tier} className="flex flex-col gap-1.5">
            <h3 data-focus-summary-tier={tier} className="text-xs font-medium text-content-muted">
              {STAKES_LABEL[tier]}
              {(() => {
                const open = rows.filter((d) => decisionVerdict(d) === null).length;
                return open > 0 ? ` · ${open} unanswered` : '';
              })()}
            </h3>
            {rows.map((d) => {
              const v = decisionVerdict(d);
              const label =
                answerLabel(d as MdComment & { decision: DecisionSpec }) ?? 'Unanswered';
              // Only a note saved with the verdict is sent; a draft on an
              // unanswered card is not, so it is not shown here either.
              const note = v?.note ?? '';
              return (
                <button
                  key={d.id}
                  type="button"
                  data-testid={`focus-summary-row-${d.id}`}
                  data-focus-summary-row={d.id}
                  disabled={frozen}
                  onClick={() => onOpen(d.id)}
                  className="flex items-start justify-between gap-3 rounded-lg border border-border bg-surface px-3 py-2.5 text-left text-sm transition-all duration-200 hover:border-content-faint hover:shadow-sm"
                >
                  <span className="flex-1">
                    <span className="block">{d.text}</span>
                    {note && <span className="block text-xs text-content-secondary">{note}</span>}
                    {skipped.has(d.id) && (
                      <span className="block text-xs text-content-muted">Skipped earlier</span>
                    )}
                    {discussAnswered(d) && (
                      <span className="block text-xs text-content-muted">Agent replied</span>
                    )}
                  </span>
                  <span
                    className={`shrink-0 rounded px-2 py-0.5 text-xs ${v ? 'bg-primary-bg text-primary-text' : 'bg-surface-inset text-content-muted'}`}
                  >
                    {label}
                  </span>
                </button>
              );
            })}
          </section>
        );
      })}
      {removedIds.length > 0 && (
        <section className="flex flex-col gap-1">
          <h3 className="text-xs font-medium text-content-muted">Removed</h3>
          {removedIds.map((id) => (
            <div
              key={id}
              data-testid={`focus-summary-removed-${id}`}
              className="flex items-start justify-between gap-3 rounded-lg border border-border bg-surface px-3 py-2.5 text-sm text-content-secondary"
            >
              <span className="flex-1">Removed from the file</span>
              <span className="shrink-0 rounded bg-surface-inset px-2 py-0.5 text-xs text-content-muted">
                Skipped
              </span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

const FRACTION_KEY = 'md-redline-focus-doc-fraction';
const clampFraction = (f: number) => Math.min(0.6, Math.max(0.25, f));

/** Width of the document pane as a fraction of the body. Persisted per browser. */
export function useFocusDocFraction(): [number, (f: number) => void] {
  const [fraction, setFraction] = useState(() => {
    try {
      const raw = localStorage.getItem(FRACTION_KEY);
      const n = raw ? Number(JSON.parse(raw)) : NaN;
      return Number.isFinite(n) ? clampFraction(n) : 0.4;
    } catch {
      return 0.4;
    }
  });
  const set = useCallback((f: number) => {
    const c = clampFraction(f);
    setFraction(c);
    try {
      localStorage.setItem(FRACTION_KEY, JSON.stringify(c));
    } catch {
      /* private mode */
    }
  }, []);
  return [fraction, set];
}

/** Pointer-driven divider between the card column and the document pane. */
export function FocusDivider({
  onResize,
  containerRef,
}: {
  onResize: (fraction: number) => void;
  containerRef: RefObject<HTMLElement | null>;
}) {
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const move = (ev: PointerEvent) => onResize(1 - (ev.clientX - rect.left) / rect.width);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  return (
    <div
      data-focus-divider
      role="separator"
      aria-orientation="vertical"
      onPointerDown={onPointerDown}
      className="group relative w-px shrink-0 cursor-col-resize bg-border-subtle"
    >
      {/* A 9px grab area over a 1px rule; the rule turns crimson on hover. */}
      <span className="absolute inset-y-0 -left-1 -right-1 z-10" />
      <span className="absolute inset-y-0 -left-px -right-px bg-primary opacity-0 transition-opacity group-hover:opacity-100" />
    </div>
  );
}

/** Header strip above the document pane while a deck is open. */
export function FocusDocHeader({
  fileName,
  sectionLabel,
  cites,
  onJumpCite,
  fullDocument,
  onToggleFullDocument,
  spotlight,
  onToggleSpotlight,
}: {
  fileName: string;
  sectionLabel: string;
  cites: Array<{ note?: string; found: boolean }>;
  onJumpCite: (i: number) => void;
  fullDocument: boolean;
  onToggleFullDocument: () => void;
  spotlight: boolean;
  onToggleSpotlight: () => void;
}) {
  return (
    <div className="flex flex-col gap-1 border-b border-border-subtle px-4 py-2 text-[11px] text-content-secondary">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate">
          {fileName}
          {sectionLabel ? ` · ${sectionLabel}` : ''}
        </span>
        <span className="flex items-center gap-3">
          <button
            type="button"
            onClick={onToggleSpotlight}
            className="underline underline-offset-2"
            aria-pressed={spotlight}
          >
            {spotlight ? 'Show all text' : 'Spotlight section'}
          </button>
          <button
            type="button"
            data-focus-full-document
            onClick={onToggleFullDocument}
            className="underline underline-offset-2"
            aria-pressed={fullDocument}
          >
            {fullDocument ? 'Back to the card' : 'Full document'}
          </button>
        </span>
      </div>
      {cites.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-content-muted">Also cited:</span>
          {cites.map((c, i) => (
            <button
              key={i}
              type="button"
              disabled={!c.found}
              onClick={() => onJumpCite(i)}
              className="rounded bg-surface-inset px-1.5 py-0.5 underline-offset-2 hover:underline disabled:opacity-50 disabled:no-underline"
              title={c.found ? 'Jump to this passage' : 'Passage not found in the document'}
            >
              {c.note ?? `Passage ${i + 1}`}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
