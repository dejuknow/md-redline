import type { MdComment } from '../types';
import { handoffComments } from './agent-prompts';
import {
  isCommentSent,
  sentInSession,
  standingKeys,
  wentOut,
  type Sent,
} from './answered-comments';
import {
  insertComment,
  parseComments,
  serializeComment,
  stripInlineFormatting,
} from './comment-parser';
import {
  changedSinceGiven,
  commentsIn,
  finishedBy,
  isGiven,
  isOpen,
  lastReaderReply,
  revisitKey,
  wordsKey,
  type HandedOffRecord,
} from './handed-off';
import { SELECTION_CONTEXT_LENGTH } from './selection-resolver';
import { holding, putBack } from './unheard-words';

/**
 * A comment someone else's save took out of a file before any agent was given it. An
 * agent takes one out when it has handled it, and so does one that saves a copy it read
 * before the comment was there (#569): from the file the two can't be told apart.
 */
export interface Removed {
  /** As the reader last had it, `cleanOffset` included. */
  comment: MdComment;
  /** When it was taken out, epoch ms. */
  at: number;
  /** The plain text on either side of its words, to find them again. */
  before: string;
  after: string;
}

/** How long a removed comment is kept. */
const KEPT_MS = 7 * 24 * 60 * 60 * 1000;
/** Kept per file, past which the oldest go first. Never those of the latest removal. */
const MAX_PER_FILE = 200;

type Sessions = ReadonlyArray<{
  filePaths: readonly string[];
  sentCommentIds: readonly string[];
  sentReplyIds?: readonly string[];
}>;

/** Whether `c` as it stands is with an agent, or was finished by the reader. */
function isDealtWith(record: HandedOffRecord | undefined, c: MdComment): boolean {
  if (!record) return false;
  return (
    isGiven(record, c) ||
    finishedBy(record, c, { stands: true }) !== undefined ||
    // Opened again for these words once before: they were there to be read.
    record.settled?.[wordsKey(c)] === 'opened'
  );
}

/**
 * The open comments no agent was given that were in the file as it was on disk (`base`) and
 * as the reader has it (`mine`, whose words count), and are not in `now`; with the text of
 * `mine` without comments, which they were on.
 */
export function removedUnsent(
  base: string,
  mine: string,
  now: string,
  record: HandedOffRecord | undefined,
): { comments: MdComment[]; page: string } {
  const there = new Set(commentsIn(now).map((c) => c.id));
  const wasOpen = new Set(
    commentsIn(base)
      .filter(isOpen)
      .map((c) => c.id),
  );
  if ([...wasOpen].every((id) => there.has(id))) return { comments: [], page: '' };
  const { comments, cleanMarkdown: page } = parseComments(mine);
  // By id: words pasted with their marker are the same comment there twice.
  const gone = new Map<string, MdComment>();
  for (const c of comments) {
    if (wasOpen.has(c.id) && !there.has(c.id) && !gone.has(c.id)) gone.set(c.id, c);
  }
  const unsent = handoffComments([...gone.values()]).filter((c) => !isDealtWith(record, c));
  return { comments: unsent, page };
}

/**
 * Whether a removed comment is still the reader's to put back into the file at `path`: no
 * agent has been given it since. One a review has queued is with its agent too, unless the
 * review is cancelled.
 */
export function isStillUnsent(
  c: MdComment,
  path: string,
  record: HandedOffRecord | undefined,
  sessions: Sessions,
): boolean {
  if (isDealtWith(record, c)) return false;
  const lists = sessions.filter((s) => s.filePaths.includes(path)).map(sentInSession);
  return !isOut(c, path, record, lists);
}

function isOut(
  c: MdComment,
  path: string,
  record: HandedOffRecord | undefined,
  lists: readonly Sent[],
): boolean {
  if (!c.agentInitiated) {
    const standing = standingKeys([c], path, (x) => revisitKey(record, x));
    return isCommentSent(c.id, lists, standing);
  }
  const reply = lastReaderReply(c);
  return reply !== null && lists.some((list) => wentOut(list, path, reply));
}

/**
 * Whether the notice is to say that `c` was removed. Of one an agent was given before the
 * reader's last change to it, what became of that change is told apart (`keepUnheardWords`).
 */
export const isNewLoss = (c: MdComment, record: HandedOffRecord | undefined): boolean =>
  !record || !changedSinceGiven(record, c);

/** `list` with `comments` of `page` (a text without comments) taken out at `at`. */
export function withRemoved(
  list: readonly Removed[],
  comments: readonly MdComment[],
  page: string,
  at: number,
): Removed[] {
  const { plain, toPlainOffset } = stripInlineFormatting(page);
  const added = comments.map((comment): Removed => {
    const from = toPlainOffset(comment.cleanOffset ?? 0);
    const to = from + (plain.startsWith(comment.anchor, from) ? comment.anchor.length : 0);
    return {
      comment,
      at,
      before: plain.slice(Math.max(0, from - SELECTION_CONTEXT_LENGTH), from),
      after: plain.slice(to, to + SELECTION_CONTEXT_LENGTH),
    };
  });
  const ids = new Set(comments.map((c) => c.id));
  const others = list.filter((r) => !ids.has(r.comment.id));
  return [...others.slice(Math.max(0, others.length + added.length - MAX_PER_FILE)), ...added];
}

/** Those of `list` that are not too old, for a page left open longer than they are kept. */
export function stillKept(list: readonly Removed[]): readonly Removed[] {
  const since = Date.now() - KEPT_MS;
  return list.every((r) => r.at >= since) ? list : list.filter((r) => r.at >= since);
}

/**
 * `raw` with a removed comment in it again, or null when it has no place for it. With the
 * text it was on (`page`), it goes where that text is now, or what it became. Without it,
 * to its words with the text that was around them, else to where it was.
 */
export function putRemovedBack(raw: string, removed: Removed, page?: string): string | null {
  const { comment: c, before, after } = removed;
  const { comments, cleanMarkdown } = parseComments(raw);
  if (comments.some((x) => x.id === c.id)) return raw;
  if (page !== undefined) return putBack(raw, page, c);
  const near = stripInlineFormatting(cleanMarkdown).toPlainOffset(c.cleanOffset ?? 0);
  const onWords = insertComment(raw, c.anchor, c.text, c.author, before, after, near, c.id);
  return holding(onWords, c) ?? putBack(raw, cleanMarkdown, c);
}

/** One file's entry in storage, without what is too old, or undefined for one that is none. */
export function parseRemoved(value: unknown): readonly Removed[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.flatMap((entry: unknown): Removed[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { comment, at, before, after } = entry as Record<string, unknown>;
    if (typeof at !== 'number') return [];
    if (typeof before !== 'string' || typeof after !== 'string') return [];
    if (typeof comment !== 'object' || comment === null) return [];
    // Read as a marker in a file is, so nothing else gets into one.
    const [read] = commentsIn(serializeComment(comment as MdComment));
    if (!read) return [];
    const { cleanOffset, wordsAt } = comment as MdComment;
    return [
      {
        comment: {
          ...read,
          ...(typeof cleanOffset === 'number' ? { cleanOffset } : {}),
          ...(typeof wordsAt === 'number' ? { wordsAt } : {}),
        },
        at,
        before,
        after,
      },
    ];
  });
  const kept = stillKept(list);
  return kept.length > 0 ? kept : undefined;
}

/** What the notice says of comments that were removed, and its button. */
export function removedMessage(
  removed: ReadonlyArray<{ path: string }>,
  activePath: string | null,
): { message: string; label: string } {
  const paths = [...new Set(removed.map((r) => r.path))];
  const [first] = paths;
  const n = removed.length;
  const what = n === 1 ? 'A comment' : `${n} comments`;
  const were = n === 1 ? 'was' : 'were';
  const where = paths.length > 1 ? ` in ${paths.length} files` : '';
  const file = paths.length === 1 && first !== activePath ? `${first.split(/[\\/]/).pop()}: ` : '';
  return {
    message: `${file}${what} you had not handed off ${were} removed${where}.`,
    label: n === 1 ? 'Put it back' : 'Put them back',
  };
}
