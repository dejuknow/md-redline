import { useEffect, useState } from 'react';
import { getPathBasename } from '../lib/path-utils';
import { agentName, type ReviewTurn } from '../lib/review-turn';
import { timeAgoInWords } from '../lib/time-ago';
import type { ReviewSession } from '../hooks/useReviewSession';
import type { ReviewFile } from '../lib/elsewhere-in-review';
import { MoreReviewActions, type RowAction } from './ReviewHeaderMenus';
import { ReviewFiles } from './ReviewFiles';

const actionBase =
  'h-7 shrink-0 whitespace-nowrap rounded-md text-[13px] font-medium transition-colors disabled:opacity-40';
const QUIET_ACTION = `${actionBase} px-2 text-content-secondary hover:text-content hover:bg-tint`;
export const SECONDARY_ACTION = `${actionBase} px-[11px] border border-border bg-surface text-content hover:bg-tint`;
export const PRIMARY_ACTION = `${actionBase} px-3 bg-primary text-on-primary hover:bg-primary-hover`;

function ActionButton({
  action,
  className,
  inert,
}: {
  action: RowAction;
  className: string;
  inert: boolean;
}) {
  return (
    <button
      type="button"
      className={className}
      onClick={action.onClick}
      disabled={action.disabled}
      aria-disabled={inert || undefined}
      title={action.title}
      aria-label={action.ariaLabel}
    >
      {action.label}
    </button>
  );
}

// Swallows a click (a press, or Enter or Space on a focused button) before it
// reaches an inert row's actions.
const swallowClick = (e: React.MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
};
// Keeps a press from focusing an inert action.
const preventFocus = (e: React.MouseEvent) => e.preventDefault();

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

const AGO_TICK_MS = 15_000;

/** "4 minutes ago", kept current by a timer of its own so the row need not be. */
function Ago({ at }: { at: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), AGO_TICK_MS);
    return () => clearInterval(id);
  }, []);
  // A send since the last tick is newer than `now`, which reads as just now.
  return <>{timeAgoInWords(at, now)}</>;
}

/** The review's files: the first by name, the rest as a count. */
function Files({ paths }: { paths: readonly string[] }) {
  const [first, ...rest] = paths;
  if (first === undefined) return null;
  return (
    <>
      <code className="rounded bg-current/10 px-1">{getPathBasename(first)}</code>
      {rest.length > 0 && ` and ${rest.length} more`}
    </>
  );
}

/** "4 comments on `plan.md`", or "in 3 files": after a count, "and 2 more" would read as comments. */
function OnFiles({ paths, preposition }: { paths: readonly string[]; preposition: 'on' | 'in' }) {
  if (paths.length > 1) return <>in {paths.length} files</>;
  return (
    <>
      {preposition} <Files paths={paths} />
    </>
  );
}

/** `agentName` to open a sentence with. */
const agentNameFirst = (s: ReviewSession) => s.author ?? 'The agent';

/** The reasons that say which files they are about. */
const NAMES_FILES: ReadonlySet<ReviewTurn['why']> = new Set(['review', 'posted', 'starting']);

/**
 * What follows "Your turn." or "Claude's turn.": why, and since when. With the
 * files listed beside it (`filesListed`), a reason that is only their names
 * leaves them to the list.
 */
function TurnReason({
  session,
  turn,
  askFiles,
  filesListed,
}: Pick<ReviewRowProps, 'session' | 'turn' | 'askFiles'> & { filesListed: boolean }) {
  const agent = agentNameFirst(session);
  const { filePaths } = session;
  switch (turn.why) {
    case 'question':
      return (
        <>
          {agent} asked you {turn.count === 1 ? 'a question' : `${turn.count} questions`}
          {askFiles && askFiles.length > 0 && (
            <>
              {' '}
              <OnFiles paths={askFiles} preposition="in" />
            </>
          )}
        </>
      );
    case 'critique':
      return (
        <>
          {turn.answered} of {plural(turn.total, 'decision')} answered
        </>
      );
    case 'review':
      if (filesListed) return null;
      return (
        <>
          Review <Files paths={filePaths} />
        </>
      );
    case 'back':
      return <>{agent} is ready for more feedback</>;
    case 'posted':
      return (
        <>
          {agent}{' '}
          {turn.count > 0 ? (
            <>
              left {plural(turn.count, 'comment')} <OnFiles paths={filePaths} preposition="on" />
            </>
          ) : (
            <>
              replied <OnFiles paths={filePaths} preposition="in" />
            </>
          )}
          {turn.whose === 'agent' && (
            <>
              {' '}
              <Ago at={turn.at} />
            </>
          )}
        </>
      );
    case 'given': {
      if (!turn.given) return <>You sent your comments</>;
      const { what, count, at } = turn.given;
      return (
        <>
          {what === 'answers'
            ? `You answered ${count === 1 ? `${agentName(session)}'s question` : `${count} questions`}`
            : `You sent ${plural(count, what === 'comments' ? 'comment' : 'decision')}`}{' '}
          <Ago at={at} />
        </>
      );
    }
    case 'starting':
      if (filesListed) return <>Reviewing</>;
      return (
        <>
          Reviewing <Files paths={filePaths} />
        </>
      );
  }
}

interface ReviewRowProps {
  session: ReviewSession;
  turn: ReviewTurn;
  /**
   * The review's files, to list in the header's row when there are several;
   * the other rows name them in words.
   */
  files?: readonly ReviewFile[];
  activeFilePath?: string | null;
  onOpenFile?: (path: string) => void;
  /** The files the agent's questions are in, when none is in the file on screen. */
  askFiles?: readonly string[];
  /** The reader's comments this review has not sent; null while one of its files is opening. */
  unsent: number | null;
  /** A send or an end of this review is out, so nothing else can be sent. */
  busy: boolean;
  /** End review cannot be pressed: an end is on its way, or a send is posting. */
  endBusy: boolean;
  onSend: () => void;
  onEnd: () => void;
  /** Go to the agent's first waiting question, opening its file if need be. */
  onGoToQuestion?: () => void;
  /** Open the critique on its next unanswered decision. */
  onOpenCritique?: () => void;
  /** Open the critique on its summary: the one place it is sent from. */
  onGoToSummary?: () => void;
  /** This review's critique is the one open now. */
  critiqueOpen: boolean;
  /** And it shows its summary, which has a Send of its own. */
  summaryOpen: boolean;
  /** Moves the actions beside the primary one into a More menu. */
  compact: boolean;
  /** The header's single line: the status truncates instead of wrapping. */
  inline: boolean;
  /**
   * Rendered before the actions (the header's Other reviews button). Not one
   * of this review's actions, so `actionsInert` leaves it working.
   */
  leading?: React.ReactNode;
  /**
   * The actions take no clicks and read as disabled: the header row this
   * review took over while the pointer still rests where the last one was.
   */
  actionsInert?: boolean;
  /** Told when the row's More review actions or files menu opens or closes. */
  onMenuOpenChange?: (open: boolean) => void;
}

/**
 * One review: whose turn it is and why on the left, its actions on the right.
 * The primary (crimson) is the next step while it is the reader's turn, or the
 * Send of what they have written meanwhile. End review is quiet beside it, and
 * outlined when it is all there is left to do.
 */
export function ReviewRow({
  session,
  turn,
  files = [],
  activeFilePath = null,
  onOpenFile,
  askFiles,
  unsent,
  busy,
  endBusy,
  onSend,
  onEnd,
  onGoToQuestion,
  onOpenCritique,
  onGoToSummary,
  critiqueOpen,
  summaryOpen,
  compact,
  inline,
  leading,
  actionsInert = false,
  onMenuOpenChange,
}: ReviewRowProps) {
  const name = agentName(session);
  const yours = turn.whose === 'reader';
  const filesListed = inline && files.length > 1 && !!onOpenFile;

  const send: RowAction | undefined =
    unsent === null
      ? {
          label: 'Loading\u2026',
          onClick: onSend,
          disabled: true,
          title: 'Loading file contents\u2026',
        }
      : unsent > 0
        ? { label: `Send ${plural(unsent, 'comment')}`, onClick: onSend, disabled: busy }
        : undefined;
  const answer: RowAction | undefined =
    turn.why === 'question' && onGoToQuestion
      ? { label: 'Go to question', onClick: onGoToQuestion }
      : turn.why === 'critique' && !summaryOpen
        ? critiqueOpen || turn.answered === turn.total
          ? onGoToSummary && { label: 'Go to summary', onClick: onGoToSummary }
          : onOpenCritique && {
              label: 'Open critique',
              onClick: onOpenCritique,
              ariaLabel: `Open critique from ${name}`,
            }
        : undefined;
  // The agent is stopped on what it asked, so that comes before a send. While
  // the summary shows, its Send is the crimson one on screen.
  const primary = answer ?? (summaryOpen ? undefined : send);
  const secondary = primary !== send && unsent ? send : undefined;
  const end: RowAction = {
    label: 'End review',
    onClick: onEnd,
    disabled: endBusy,
    ariaLabel: `End review with ${name}`,
  };
  const endIsNext = yours && !primary && !secondary && !summaryOpen;
  // With nothing beside it there is no room to save by folding End review away.
  const folded = compact && primary ? [end, secondary].filter((a) => a !== undefined) : null;

  return (
    <div
      className={
        inline
          ? 'min-w-0 flex-1 flex items-center gap-2'
          : 'flex flex-wrap items-center justify-between gap-2 py-1'
      }
    >
      <div
        className={`min-w-0 flex items-center gap-2 text-[13px] ${
          // Its words give way before the files button beside it does.
          filesListed ? 'shrink-[1000]' : ''
        }`}
      >
        <span className="shrink-0 flex items-center">
          <span
            data-turn={turn.whose}
            className={`inline-block h-2 w-2 rounded-full ${yours ? 'bg-warning' : 'bg-content-muted'}`}
            aria-hidden
          />
        </span>
        <span
          data-row-status
          className={inline ? 'min-w-0 truncate' : 'min-w-0'}
          title={session.filePaths.map(getPathBasename).join(', ')}
        >
          {/* A live region of its own, so a changed turn is read out and the
              minutes ticking beside it are not. */}
          <strong role="status">
            {yours ? 'Your turn.' : `${agentNameFirst(session)}'s turn.`}
          </strong>{' '}
          <TurnReason session={session} turn={turn} askFiles={askFiles} filesListed={filesListed} />
          {/* The header's row is about the open file, but in a list of reviews
              only the file, and whose critique it is, tell one from another. */}
          {!inline && turn.why === 'critique' && session.author && ` \u00b7 ${session.author}`}
          {!inline && !NAMES_FILES.has(turn.why) && (
            <>
              {' '}
              &middot; <Files paths={session.filePaths} />
            </>
          )}
        </span>
      </div>
      {filesListed && (
        <ReviewFiles
          files={files}
          activeFilePath={activeFilePath}
          onOpen={onOpenFile}
          inert={actionsInert}
          onMenuOpenChange={onMenuOpenChange}
        />
      )}
      <div data-row-end className="ml-auto shrink-0 flex items-center gap-2">
        {leading}
        <div
          data-row-actions
          className={`flex items-center gap-2${actionsInert ? ' pointer-events-none' : ''}`}
          aria-disabled={actionsInert || undefined}
          onClickCapture={actionsInert ? swallowClick : undefined}
          onMouseDownCapture={actionsInert ? preventFocus : undefined}
        >
          {folded ? (
            <MoreReviewActions items={folded} onOpenChange={onMenuOpenChange} />
          ) : (
            <>
              <ActionButton
                action={end}
                className={endIsNext ? SECONDARY_ACTION : QUIET_ACTION}
                inert={actionsInert}
              />
              {secondary && (
                <ActionButton
                  action={secondary}
                  className={SECONDARY_ACTION}
                  inert={actionsInert}
                />
              )}
            </>
          )}
          {primary && (
            <ActionButton action={primary} className={PRIMARY_ACTION} inert={actionsInert} />
          )}
        </div>
      </div>
    </div>
  );
}
