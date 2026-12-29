import { useEffect, useRef } from 'react';
import { getPathBasename } from '../lib/path-utils';
import type { Leftover } from '../lib/review-turn';
import { AlertDialog } from './ConfirmDialog';
import { PRIMARY_ACTION, SECONDARY_ACTION } from './ReviewRow';

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';

/** What the agent hears when the review ends with something it asked still open. */
function toldMessage(agent: string, missing: 'answer' | 'decisions'): string {
  const who = agent === 'the agent' ? 'The agent' : agent;
  return missing === 'answer'
    ? `${who} will be told you didn't answer.`
    : `${who} will be told you didn't send your decisions.`;
}

/** "b.md isn't open here", for files whose comments this page cannot see. */
const notOpen = (files: readonly string[]) =>
  files.length === 1
    ? `${getPathBasename(files[0])} isn't open here`
    : `${files.length} files aren't open here`;

/**
 * What End review asks when the review would leave something behind. Whatever
 * would be lost has a button of its own that says so, and Enter never loses
 * anything: the focus starts on the button that sends it, or that stays.
 */
export function EndReviewDialog({
  leftover,
  agent,
  busy,
  onSendAndEnd,
  onEnd,
  onGoToSummary,
  onCancel,
}: {
  leftover: Leftover;
  /** The agent's name, as it reads within a sentence. */
  agent: string;
  /** A send of this review is posting, so it cannot be ended for a moment. */
  busy: boolean;
  onSendAndEnd: () => void;
  onEnd: () => void;
  onGoToSummary: () => void;
  onCancel: () => void;
}) {
  const focusRef = useRef<HTMLButtonElement>(null);
  // Again when it comes to ask something else, whose buttons are others.
  useEffect(() => focusRef.current?.focus(), [leftover.kind]);
  const them = (n: number, noun: string) => (n === 1 ? noun : `${n} ${noun}s`);
  const { unopened } = leftover;
  const alsoUnopened =
    unopened.length > 0 &&
    `${notOpen(unopened)}, so comments ${unopened.length === 1 ? 'in it' : 'in them'} won't be sent.`;
  const sentences = (...parts: (string | false | null)[]) => parts.filter(Boolean).join(' ');

  if (leftover.kind === 'unanswered' || leftover.kind === 'unopened') {
    const [title, message] =
      leftover.kind === 'unanswered'
        ? [
            `End without answering ${agent}'s ${them(leftover.count, leftover.what)}?`,
            sentences(toldMessage(agent, 'answer'), alsoUnopened),
          ]
        : [
            notOpen(unopened),
            unopened.length === 1
              ? "If you left comments in it, they won't be sent. They stay in the file either way."
              : "If you left comments in them, they won't be sent. They stay in the files either way.",
          ];
    return (
      <AlertDialog title={title} message={message} onCancel={onCancel}>
        <button
          ref={focusRef}
          type="button"
          className={`${SECONDARY_ACTION} ${FOCUS}`}
          onClick={onCancel}
        >
          Keep reviewing
        </button>
        <button
          type="button"
          className={`${PRIMARY_ACTION} ${FOCUS}`}
          disabled={busy}
          onClick={onEnd}
        >
          End review
        </button>
      </AlertDialog>
    );
  }

  const stays =
    leftover.count === 1 ? 'It stays in the file either way.' : 'They stay in the file either way.';
  const endWithout = (
    <button
      type="button"
      className={`${SECONDARY_ACTION} ${FOCUS}`}
      disabled={busy}
      onClick={onEnd}
    >
      End without sending
    </button>
  );

  if (leftover.kind === 'decisions') {
    return (
      <AlertDialog
        title={`Send your ${them(leftover.count, 'decision')} before ending?`}
        message={sentences(stays, alsoUnopened)}
        onCancel={onCancel}
      >
        {endWithout}
        <button
          ref={focusRef}
          type="button"
          className={`${PRIMARY_ACTION} ${FOCUS}`}
          onClick={onGoToSummary}
        >
          Go to summary
        </button>
      </AlertDialog>
    );
  }

  return (
    <AlertDialog
      wide
      title={`Send your ${them(leftover.count, 'comment')} before ending?`}
      message={sentences(stays, leftover.also && toldMessage(agent, leftover.also), alsoUnopened)}
      onCancel={onCancel}
    >
      <button type="button" className={`${SECONDARY_ACTION} ${FOCUS}`} onClick={onCancel}>
        Keep reviewing
      </button>
      {endWithout}
      <button
        ref={focusRef}
        type="button"
        className={`${PRIMARY_ACTION} ${FOCUS}`}
        disabled={busy}
        onClick={onSendAndEnd}
      >
        Send and end
      </button>
    </AlertDialog>
  );
}
