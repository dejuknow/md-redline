export interface CommentReply {
  id: string;
  text: string;
  author: string;
  timestamp: string;
  /**
   * Whether an agent wrote this reply (#102). Set when mdr writes or first
   * sees a reply: false from the reader's own UI, true from the agent API and
   * for a reply that arrived by an edit to the file (an agent following the
   * review prompt). Absent on replies written before it existed, which fall
   * back to comparing author names.
   */
  agent?: boolean;
  verdict?: Verdict;
}

export type CommentStatus = 'open' | 'resolved';

export interface MdComment {
  id: string;
  anchor: string;
  text: string;
  author: string;
  timestamp: string;
  resolved?: boolean;
  status?: CommentStatus;
  replies?: CommentReply[];
  /** Surrounding context stored at comment creation time for fuzzy re-matching when anchor text is edited. */
  contextBefore?: string;
  contextAfter?: string;
  /** Character offset of the anchor's start position in the clean markdown. Computed at parse time, not stored in the file. */
  cleanOffset?: number;
  /**
   * Where the comment's words start in the clean markdown, whichever copy of
   * them that is and however far from the marker. Computed at parse time, not
   * stored in the file. Missing when the parser can't tell, as for words that
   * are gone.
   */
  wordsAt?: number;
  /**
   * True when `anchor` no longer resolves against the document. Computed at
   * parse time, not stored in the file. Set regardless of status, so a
   * resolved comment detached by a later rewrite is still visible as such.
   */
  anchorStale?: boolean;
  /**
   * True with `anchorStale` when the document still has the anchor's words, but
   * only in a copy the comment was never on (#350). Computed at parse time, not
   * stored in the file.
   */
  anchorElsewhere?: boolean;
  /**
   * Replacement anchor derived from the marker's own position when `anchor`
   * went stale — a marker sits immediately before the text it anchors to, so
   * the text now following it is the best available candidate. Computed at
   * parse time, not stored in the file: the reviewer makes it permanent by
   * re-anchoring to a selection.
   *
   * Its PRESENCE is load-bearing, not just its value: a comment carrying one
   * is excluded from `detectMissingAnchors` (it is attached, just not where it
   * was written) and so never reaches the "Needs re-anchoring" section. It is
   * therefore only ever set to a string that resolves against the document —
   * setting an unlocatable one would suppress the orphan badge while the
   * viewer highlighted nothing.
   */
  recoveredAnchor?: string;
  /**
   * True when this marker was inserted by ANY agent tool (mdr_ask or
   * fire-and-forget mdr_comment). Drives sidebar section + card styling.
   * Use `expectsReply` to distinguish "agent question I need to answer"
   * from "agent comment posted for context".
   */
  agentInitiated?: boolean;
  /**
   * True when the agent is actively blocking on a reply from the user
   * (mdr_ask). False/absent for fire-and-forget mdr_comment comments. The
   * UI uses this to gate the "agent has a question" toast / palette entry
   * — without the field, fire-and-forget reviews would falsely surface as
   * pending questions.
   *
   * Lifecycle: set to true by /agent-comments when mode='ask'. Removed by
   * `addReply` (user reply via sidebar) and `appendReply` (any reply land —
   * agent-self-reply included). Also removed by the partial-reply cleanup
   * path on /asks/:askId/reply for questions the user explicitly left
   * unanswered (closed without reply). A marker without expectsReply that
   * still has agentInitiated:true is "asked, closed" — a record of the
   * question, no longer pending.
   */
  expectsReply?: boolean;
  /** Review session that owns this agent comment. Used for reply routing. */
  sessionId?: string;
  decision?: DecisionSpec;
  /**
   * What a sent decision leaves behind once its `decision` object is dropped:
   * the thread is an ordinary comment, and this records that it began as a
   * decision, when it was sent, and how it was answered.
   */
  decided?: DecidedRecord;
}

export interface DecidedRecord {
  sentAt: string;
  stakes: DecisionStakes;
  verdict: 'option' | 'discuss' | 'own';
  /**
   * Discuss only: the card's option labels (and the suggested one), kept so
   * the reader can still pick one once the agent has answered the question.
   */
  options?: string[];
  suggested?: number;
}

/**
 * The anchor as the reviewer actually sees it: the recovered text when the
 * stored anchor went stale and recovery found what replaced it, otherwise the
 * stored anchor. Anything the reviewer reads, copies, or navigates by should
 * go through this, or the app shows one string and acts on another.
 */
export function displayAnchor(comment: MdComment): string {
  return comment.recoveredAnchor ?? comment.anchor;
}

/**
 * Whether the only text a view could paint for this comment is a copy it was
 * never on (#350): it gets no mark, like one whose words are gone.
 */
export function hasNoPlace(comment: MdComment): boolean {
  return !!comment.anchorElsewhere && !comment.recoveredAnchor;
}

/**
 * Lowercased haystack for comment search. Both anchors are included on
 * purpose: the recovered text is what is on screen to search for, and the
 * original is what the reviewer remembers writing the comment against.
 */
export function anchorSearchText(comment: MdComment): string {
  return comment.recoveredAnchor
    ? `${comment.anchor}\n${comment.recoveredAnchor}`.toLowerCase()
    : comment.anchor.toLowerCase();
}

export function getEffectiveStatus(comment: MdComment): CommentStatus {
  const status = comment.status as string | undefined;
  if (status === 'open' || status === 'resolved') return status;
  if (status === 'accepted' || comment.resolved) return 'resolved';
  return 'open';
}

export interface ParseResult {
  cleanMarkdown: string;
  comments: MdComment[];
  cleanToRawOffset: (cleanOffset: number) => number;
}

export interface SelectionInfo {
  /** The words, as the file has them. */
  text: string;
  /** What is copied, when it is not `text`: the words with the footnote numbers
   *  the page shows between them. */
  shown?: string;
  /**
   * The selection serialized as HTML, snapshotted before the viewer's highlight
   * repaint destroys the range. Feeds the clipboard's rich-text flavor.
   */
  html?: string;
  rect: DOMRect;
  contextBefore: string;
  contextAfter: string;
  /** Character offset of the selection start within the container's text content. */
  offset: number;
  /** The words, or some of them, are what the diff shows as deleted: the file no longer has them. */
  deleted?: 'all' | 'part';
}

/** A comment the reader has started writing and not posted. */
export interface CommentDraft {
  /** The selection it is written on. */
  selection: SelectionInfo;
  text: string;
  /** The text is a template prefill the reader has not touched. */
  prefillPristine: boolean;
  /**
   * A submit on this selection already failed (#191), so it comes back failed
   * however the file reads now.
   */
  failed?: boolean;
}

export type DecisionStakes = 'blocks' | 'shapes' | 'minor';

export interface DecisionOption {
  label: string;
  detail?: string;
}

export interface DecisionCite {
  anchor: string;
  note?: string;
}

/**
 * The agent-authored part of a decision marker (mdr_critique). The question
 * itself lives in `text` so a viewer that knows nothing about decisions
 * still shows a sensible comment.
 */
export interface DecisionSpec {
  why: string;
  stakes: DecisionStakes;
  options: DecisionOption[];
  suggested?: number;
  /** What would make the suggested option the wrong call. Required with `suggested`. */
  unless?: string;
  cites?: DecisionCite[];
  /**
   * When the deck was delivered to the agent (POST /decisions/send), as an
   * ISO time. Absent while pending, and absent on a deck that ended without
   * being sent (End review, cancel, tab closed): that absence is the only
   * thing that tells "sent" apart from "ended first" on disk.
   */
  sentAt?: string;
}

/**
 * The user's answer to a decision, stored on one reply of the marker. Discuss
 * asks the agent a question before deciding; `own` is a final answer in the
 * reader's words. Both carry their text in the reply's note.
 */
export type Verdict = { option: number; label: string } | { discuss: true } | { own: true };

/** Discuss and an own answer say nothing without their note. */
export function verdictNeedsNote(v: Verdict): boolean {
  return 'discuss' in v || 'own' in v;
}

/**
 * The verdict a reply holds, as exactly one kind, or null. The reply is JSON
 * in the user's own file, so it can hold anything: a hand edit that mixes two
 * kinds (`{ "own": true, "discuss": false }`) is no verdict at all, rather
 * than one that each reader takes for a different kind. A legacy option
 * verdict without a label reads with an empty one, which `verdictLabel` fills
 * from the options.
 */
function readVerdict(v: unknown): Verdict | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const kinds = [o.option !== undefined, o.discuss !== undefined, o.own !== undefined];
  if (kinds.filter(Boolean).length !== 1) return null;
  if (o.discuss === true) return { discuss: true };
  if (o.own === true) return { own: true };
  if (Number.isInteger(o.option) && (o.option as number) >= 0) {
    if (o.label !== undefined && typeof o.label !== 'string') return null;
    return { option: o.option as number, label: (o.label as string | undefined) ?? '' };
  }
  return null;
}

/**
 * The label of the option a verdict picked. New verdicts store the label the
 * reader clicked, so a later hand edit of the options cannot change what was
 * answered. A legacy verdict has only the index, so it falls back to the
 * option's current label. Null for Discuss or an index that no longer exists.
 */
export function verdictLabel(v: Verdict, spec: DecisionSpec): string | null {
  if (!('option' in v)) return null;
  if (typeof v.label === 'string' && v.label.length > 0) return v.label;
  return spec.options[v.option]?.label ?? null;
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/**
 * True when the marker carries a decision the deck and the rail can actually
 * render. The `decision` object is JSON in the user's own file, so anyone can
 * hand-edit it into a shape the cards do not expect: every field they read is
 * checked here rather than at each reader. A marker that fails falls out of
 * the deck and renders as a plain comment thread.
 */
export function isDecision(c: MdComment): c is MdComment & { decision: DecisionSpec } {
  if (typeof c.decision !== 'object' || c.decision === null) return false;
  const spec = c.decision as unknown as Record<string, unknown>;
  if (typeof spec.why !== 'string') return false;
  if (spec.stakes !== 'blocks' && spec.stakes !== 'shapes' && spec.stakes !== 'minor') return false;
  if (spec.sentAt !== undefined && typeof spec.sentAt !== 'string') return false;
  // Two options is the least a decision can be; one is a statement.
  if (!Array.isArray(spec.options) || spec.options.length < 2) return false;
  for (const option of spec.options) {
    if (typeof option !== 'object' || option === null) return false;
    const o = option as Record<string, unknown>;
    if (!nonEmptyString(o.label)) return false;
    if (o.detail !== undefined && typeof o.detail !== 'string') return false;
  }
  if (spec.suggested !== undefined) {
    if (!Number.isInteger(spec.suggested)) return false;
    const i = spec.suggested as number;
    if (i < 0 || i >= spec.options.length) return false;
  }
  if (spec.cites !== undefined) {
    if (!Array.isArray(spec.cites)) return false;
    for (const cite of spec.cites) {
      if (typeof cite !== 'object' || cite === null) return false;
      if (!nonEmptyString((cite as Record<string, unknown>).anchor)) return false;
    }
  }
  return true;
}

/**
 * The verdict reply of a decision marker: the last reply that carries a
 * `verdict`. Agent replies (from mdr_comment) have none and are ignored, so
 * a Discuss round-trip cannot masquerade as an answer.
 */
export function decisionVerdict(
  c: MdComment,
): { verdict: Verdict; note: string; replyId: string } | null {
  const replies = c.replies ?? [];
  for (let i = replies.length - 1; i >= 0; i--) {
    const r = replies[i];
    const verdict = readVerdict(r.verdict);
    if (verdict) return { verdict, note: r.text, replyId: r.id };
  }
  return null;
}
