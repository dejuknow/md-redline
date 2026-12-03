import {
  decisionVerdict,
  isDecision,
  verdictLabel,
  type DecidedRecord,
  type MdComment,
  type Verdict,
} from '../types';
import { transformCommentMarkers } from './comment-parser';

function verdictText(
  comment: MdComment & { decision: NonNullable<MdComment['decision']> },
  v: Verdict,
  note: string,
): string {
  const trimmed = note.trim();
  if ('discuss' in v) return trimmed ? `Before deciding: ${trimmed}` : 'Before deciding';
  // An own answer is its note: the reader's words are the decision.
  if ('own' in v) return trimmed ? `Decided: ${trimmed}` : 'Decided';
  const label = verdictLabel(v, comment.decision) ?? `Option ${v.option + 1}`;
  return trimmed ? `Decided: ${label}. ${trimmed}` : `Decided: ${label}`;
}

/**
 * Rewrite the decision markers of a sent deck into compact ordinary threads.
 * The full `decision` JSON (options, cites, why) is only useful while the deck
 * is live, so it is dropped once the verdicts are delivered:
 * - an option verdict becomes a resolved thread whose verdict reply reads
 *   `Decided: <label>` (plus the note);
 * - an own answer (the reader's words) becomes a resolved thread whose verdict
 *   reply reads `Decided: <note>`;
 * - Discuss becomes an open thread, so the agent's answer lands on it; its
 *   record keeps the option labels, so the reader can still pick one there;
 * - a skipped decision stays a decision, left for later: only `expectsReply`
 *   goes, so no live deck owns it and it can be resumed (isResumable).
 * Markers outside `commentIds`, ordinary comments, markers whose `decision`
 * is malformed and legacy markers that already carry `decision.sentAt` are
 * left byte for byte as they were.
 */
export function compactSentDecisions(
  raw: string,
  commentIds: readonly string[],
  sentAt: string,
): string {
  const ids = new Set(commentIds);
  return transformCommentMarkers(raw, (cm) => {
    if (!cm || !ids.has(cm.id)) return { type: 'keep' };
    if (typeof cm.decision !== 'object' || cm.decision === null) return { type: 'keep' };
    if (cm.decision.sentAt) return { type: 'keep' };

    // A decision nothing can render (hand-edited JSON) was never a card the
    // reader saw, so it is not the send's to rewrite or remove.
    if (!isDecision(cm)) return { type: 'keep' };
    const found = decisionVerdict(cm);
    const next: MdComment = { ...cm };
    delete next.expectsReply;
    if (!found) return { type: 'replace', comment: next };
    delete next.decision;

    const discuss = 'discuss' in found.verdict;
    const decided: DecidedRecord = {
      sentAt,
      stakes: cm.decision.stakes,
      verdict: discuss ? 'discuss' : 'own' in found.verdict ? 'own' : 'option',
    };
    if (discuss) {
      decided.options = cm.decision.options.map((o) => o.label);
      if (cm.decision.suggested !== undefined) decided.suggested = cm.decision.suggested;
    }
    next.decided = decided;
    next.replies = (cm.replies ?? []).map((r) =>
      r.id === found.replyId ? { ...r, text: verdictText(cm, found.verdict, found.note) } : r,
    );
    if (discuss) {
      next.status = 'open';
      delete next.resolved;
    } else {
      next.status = 'resolved';
      next.resolved = true;
    }
    return { type: 'replace', comment: next };
  });
}
