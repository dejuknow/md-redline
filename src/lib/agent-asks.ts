import { getEffectiveStatus, type MdComment } from '../types';

/**
 * Whether a reply on an agent's thread is the agent's own. Only the `agent`
 * stamp counts: the server stamps every reply posted through the agent API,
 * and an unstamped reply (a hand edit, or one written before the stamp)
 * reads as a person's, like any other reply that answers a question.
 */
export function isAgentThreadReply(reply: NonNullable<MdComment['replies']>[number]): boolean {
  return reply.agent === true;
}

/**
 * Return the agent comments that represent a PENDING question (mdr_ask) the
 * user has not yet replied to. Fire-and-forget mdr_comment comments are
 * excluded — they're not questions to answer, just informational markers.
 *
 * The discriminators are:
 *   - `expectsReply === true` distinguishes mdr_ask from mdr_comment.
 *   - An empty/absent `replies` array distinguishes "still waiting on user"
 *     from "user already replied." Once the user types a reply via the
 *     sidebar, that reply lands in the marker's replies array on disk; the
 *     marker is no longer pending and should drop out of the toast / palette
 *     entry so the user isn't pestered to re-answer an already-answered Q.
 *     A question asked on an existing thread (mdr_ask with a commentId) is
 *     the agent's own reply at the end of the thread, so a thread whose last
 *     reply is the agent's is still waiting too.
 *   - `getEffectiveStatus(c) === 'open'` excludes resolved markers. A user
 *     who resolves an agent ask via the sidebar (without typing a reply) has
 *     deliberately closed the question; surfacing it as "pending" would be
 *     wrong.
 *   - `decision` absent: mdr_request_decisions decisions have their own surface and
 *     their own send action.
 *
 * Comments authored by older code that did not stamp `expectsReply` are not
 * surfaced as asks (safe default — no spurious toasts).
 */
export function selectAgentAsks(
  comments: MdComment[],
  activeSessionId: string | null,
): MdComment[] {
  if (!activeSessionId) return [];
  return comments.filter(
    (c) =>
      c.agentInitiated === true &&
      c.expectsReply === true &&
      c.sessionId === activeSessionId &&
      (!c.replies || c.replies.length === 0 || isAgentThreadReply(c.replies.at(-1)!)) &&
      c.decision === undefined &&
      getEffectiveStatus(c) === 'open',
  );
}
