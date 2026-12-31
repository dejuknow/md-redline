import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  memo,
  useCallback,
  type MouseEventHandler,
} from 'react';
import type { MdComment, CommentReply, CommentStatus } from '../types';
import { getEffectiveStatus } from '../types';
import { useAutoResize } from '../hooks/useAutoResize';
import { useSettings } from '../contexts/SettingsContext';
import { useCardDraftsApi } from '../contexts/CardDraftsContext';
import { useSendNow } from '../contexts/SendNowContext';
import type { CardEditorTarget } from '../hooks/useCardDrafts';
import type { CommentCardEditorState } from '../lib/comment-editor-state';
import { isTextClamped } from '../lib/text-clamp';
import { timeAgo } from '../lib/time-ago';
import { DECIDED_REPLY_PREFIX, discussTurn } from '../lib/decisions';
import { isAgentReply } from '../lib/answered-comments';
import type { GivenMark } from '../lib/handed-off';
import { ActionButton } from './ActionButton';
import { AuthorMark } from './AuthorMark';
import { LinkifiedText } from './LinkifiedText';
import { SubmitOrSendNow } from './SplitButton';

interface Props {
  comment: MdComment;
  isActive: boolean;
  anchorMissing?: boolean;
  /** The anchor text is intact in the file but not shown in this view (a
   * dropped HTML comment, for instance): a lighter-weight badge than
   * `anchorMissing`, since there is nothing to fix here. */
  anchorHidden?: boolean;
  /** An agent has it as it stands, by a review's Send or by Hand off. A reply or
   *  an edit made since is not with the agent, so it takes the mark off. */
  given?: GivenMark;
  /** Carries a reply from someone other than whoever raised it, i.e. it has
   *  been answered. Surfaced in BOTH resolve modes, on any comment that is not
   *  resolved. Resolve mode reports per-comment state for an EDIT, which ends
   *  resolved, but a question is told to stay open, so an answered question
   *  shows "Open" and reads as untouched without this. See `showAnswered`. */
  answered?: boolean;
  onActivate: (id: string) => void;
  onResolve?: (id: string) => void;
  onUnresolve?: (id: string) => void;
  onDelete: (id: string) => void;
  onEdit: (id: string, newText: string) => void;
  onReply: (id: string, text: string) => void;
  onEditReply: (commentId: string, replyId: string, newText: string) => void;
  onDeleteReply: (commentId: string, replyId: string) => void;
  editor: CommentCardEditorState | null;
  onRequestCommentEdit: (commentId: string) => void;
  onRequestReplyCompose: (commentId: string) => void;
  onRequestReplyEdit: (commentId: string, replyId: string) => void;
  onCloseEditor: () => void;
  onContextMenu?: (id: string, x: number, y: number) => void;
  showAnchorContext?: boolean;
  selectionText?: string | null;
  selectionOffset?: number | null;
  onReanchorToSelection?: (commentId: string, newAnchor: string, hintOffset?: number) => void;
  /** Margin-notes compact rendering: the replies thread collapses to a summary
   * line. Editor surfaces (the edit textarea and reply composer) still render
   * when triggered. A compact card is never selected, so it has no actions
   * apart from the anchor-repair buttons. */
  compact?: boolean;
  /** Reply IDs that arrived from outside the app since the user last opened
   * this card. Drives the "new" emphasis on the compact summary line, which is
   * the only place a reply can be present but unread. */
  unreadReplyIds?: ReadonlySet<string>;
}

const collapsedChevron = (
  <svg
    className="w-3 h-3 shrink-0"
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    strokeWidth={2.5}
    aria-hidden="true"
  >
    <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
  </svg>
);

/**
 * A margin card is narrow, so the summary line names at most this many authors
 * and counts the rest. The author marks render from the same cap, so every mark
 * belongs to a name the reader can actually see.
 */
const MAX_NAMED_AUTHORS = 2;

/** Distinct authors of a reply list, in first-appearance order. */
function replyAuthors(replies: CommentReply[]): string[] {
  return [...new Set(replies.map((reply) => reply.author))];
}

/** The authors the summary line names, and the marks that stand next to it. */
function namedReplyAuthors(replies: CommentReply[]): string[] {
  return replyAuthors(replies).slice(0, MAX_NAMED_AUTHORS);
}

/**
 * Whether the summary line marks this author as an agent. It has one mark per
 * name, so the robot shows only when every reply under the name is stamped as
 * an agent's: the line never claims more than the open thread will show.
 */
function isAgentAuthor(replies: CommentReply[], author: string): boolean {
  return replies.every((reply) => reply.author !== author || reply.agent === true);
}

function summarizeReplies(replies: CommentReply[], isNew: boolean): string {
  const authors = replyAuthors(replies);
  const named = authors.slice(0, MAX_NAMED_AUTHORS);
  const rest = authors.length - named.length;
  const who =
    named.length === 1
      ? named[0]
      : rest === 0
        ? `${named[0]} and ${named[1]}`
        : `${named.join(', ')} +${rest}`;
  const noun = replies.length === 1 ? 'reply' : 'replies';
  return `${replies.length}${isNew ? ' new' : ''} ${noun} from ${who}`;
}

/** What went to an agent: gray, since it asks nothing of the reader. */
const GIVEN_BADGE = 'bg-surface-inset text-content-secondary';
const GIVEN_LABEL: Record<GivenMark, string> = { sent: 'Sent', 'handed-off': 'Handed off' };

const STATUS_CONFIG: Record<CommentStatus, { label: string; className: string }> = {
  open: { label: 'Open', className: 'bg-comment-anchor-bg text-comment-anchor-text' },
  resolved: { label: 'Resolved', className: 'bg-surface-inset text-content-secondary' },
};

export const CommentCard = memo(function CommentCard({
  comment,
  isActive,
  anchorMissing,
  anchorHidden,
  given,
  answered,
  onActivate,
  onResolve,
  onUnresolve,
  onDelete,
  onEdit,
  onReply,
  onEditReply,
  onDeleteReply,
  editor,
  onRequestCommentEdit,
  onRequestReplyCompose,
  onRequestReplyEdit,
  onCloseEditor,
  onContextMenu: onCtxMenu,
  showAnchorContext,
  selectionText,
  selectionOffset,
  onReanchorToSelection,
  compact = false,
  unreadReplyIds,
}: Props) {
  const { settings } = useSettings();
  const COMMENT_MAX_LENGTH = settings.commentMaxLength;
  const resolveEnabled = settings.enableResolve;
  const status = getEffectiveStatus(comment);
  // Resolved in either mode (#159). Resolve mode only decides whether an
  // addressed comment is marked resolved or removed; a resolved marker in a
  // file read with the workflow off is just as finished.
  const isResolved = status === 'resolved';
  // Shown in BOTH modes, and gated on resolution rather than on the mode.
  // Resolve mode reports per-comment state for an EDIT, which ends resolved,
  // but a question is told to stay open, so an answered question shows "Open"
  // and looks exactly like one nobody has touched. That is the same gap the
  // pill exists for. A resolved comment needs no such hint: it is finished.
  // A sent "Ask before deciding" says whose move it is instead: the reader's
  // question makes the agent's thread look "Answered" while the reader waits.
  const turn = discussTurn(comment);
  // With the reader's own reply last, and gone out, it is the agent's move
  // again: the mark says so, where "Answered" would read as finished.
  const lastReply = comment.replies?.at(-1);
  const readersReplyIsLast =
    lastReply !== undefined &&
    (comment.agentInitiated ? lastReply.agent === false : !isAgentReply(lastReply, comment.author));
  const replyGiven = given !== undefined && readersReplyIsLast;
  const showAnswered = Boolean(answered) && !isResolved && turn === null && !replyGiven;
  const givenShown = isResolved || showAnswered || comment.decided ? undefined : given;
  // A thread that began as a decision card has one tag for both: that it went
  // out, until the agent replies, and then that it was a decision. A sent
  // decision is resolved from the start, so that does not end it.
  const decidedMark = comment.decided && readersReplyIsLast ? given : undefined;
  const decideOptions = turn === 'reader' ? (comment.decided?.options ?? []) : [];
  const commentTimeAgo = timeAgo(comment.timestamp);
  const decidedAgo = comment.decided ? timeAgo(comment.decided.sentAt) : null;
  const isEditing = editor?.mode === 'comment-edit';
  const isReplying = editor?.mode === 'reply-compose';
  const editingReplyId = editor?.mode === 'reply-edit' ? editor.replyId : null;
  const editorToken = editor?.token ?? 0;

  // The app's draft store (#213), so a reply or edit left unsent survives a
  // tab switch, the raw view, or another card's editor opening. Absent outside
  // the app, where the text lives in this card only.
  const drafts = useCardDraftsApi();
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const commentEditTarget: CardEditorTarget = { mode: 'comment-edit', commentId: comment.id };
  const replyComposeTarget: CardEditorTarget = { mode: 'reply-compose', commentId: comment.id };
  const replyEditTarget = (replyId: string): CardEditorTarget => ({
    mode: 'reply-edit',
    commentId: comment.id,
    replyId,
  });
  const caretOf = (el: HTMLTextAreaElement): [number, number] => [
    el.selectionStart,
    el.selectionEnd,
  ];
  // The draft a target's editor can take back, if any: an edit only while the
  // text it was made on is still there.
  const usableDraft = (target: CardEditorTarget, base: string) => {
    const kept = draftsRef.current?.readDraft(target);
    return kept && kept.base === base ? kept : null;
  };
  // A card mounting with its editor already open is coming back after a tab
  // or view switch. Its text starts as the draft, so the caret can be put
  // back where it was when the field takes focus.
  const [editText, setEditText] = useState(() =>
    isEditing ? (usableDraft(commentEditTarget, comment.text)?.text ?? comment.text) : comment.text,
  );
  const [replyText, setReplyText] = useState(() =>
    isReplying ? (usableDraft(replyComposeTarget, '')?.text ?? '') : '',
  );
  const [editReplyText, setEditReplyText] = useState(() => {
    const reply = comment.replies?.find((r) => r.id === editingReplyId);
    if (!editingReplyId || !reply) return '';
    return usableDraft(replyEditTarget(editingReplyId), reply.text)?.text ?? reply.text;
  });
  // The text each editor opened on, to tell a draft from an untouched field
  // and to keep an edit from being saved over text that changed under it.
  const editBaseRef = useRef(comment.text);
  const editReplyBaseRef = useRef('');
  const [isTextExpanded, setIsTextExpanded] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);
  const [isClamped, setIsClamped] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const editReplyRef = useRef<HTMLTextAreaElement>(null);
  const resizeEditTextarea = useAutoResize(textareaRef, editText);
  useAutoResize(replyRef, replyText);
  const resizeEditReplyTextarea = useAutoResize(editReplyRef, editReplyText);

  // Detect if comment text is long enough to need clamping. Re-check when
  // fonts finish loading and when the text element resizes (container width
  // changes with pane toggles and the page's continuous shrink); both paths
  // fired spurious Show more buttons when only checked on mount.
  const checkClamped = useCallback(() => {
    const el = textRef.current;
    if (!el) return;
    const next = isTextClamped(
      el.scrollHeight,
      el.clientHeight,
      parseFloat(getComputedStyle(el).lineHeight),
    );
    setIsClamped((prev) => (prev === next ? prev : next));
  }, []);

  useLayoutEffect(() => {
    checkClamped();
  }, [comment.text, isTextExpanded, checkClamped]);

  useEffect(() => {
    let cancelled = false;
    document.fonts?.ready.then(() => {
      if (!cancelled) checkClamped();
    });
    return () => {
      cancelled = true;
    };
  }, [checkClamped]);

  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => checkClamped());
    ro.observe(el);
    return () => ro.disconnect();
  }, [checkClamped, isEditing]);

  // Puts the caret back where it was left when the field holds the draft it
  // was left in (a card mounting with its editor open), else at the default.
  const focusEditor = useCallback(
    (
      el: HTMLTextAreaElement,
      target: CardEditorTarget,
      defaultCaret: 'end' | 'none',
    ): (() => void) | undefined => {
      // Only an editor the reader just opened takes the keyboard outright.
      // One the store shows again (the file coming back, a thread reopened,
      // a deleted comment undone) takes it only if nothing else has it.
      const restoring = drafts ? !drafts.takeFreshOpen(editorToken) : false;
      const take = () => {
        el.focus({ preventScroll: restoring });
        if (document.activeElement !== el) return false;
        const kept = draftsRef.current?.readDraft(target);
        if (kept && kept.text === el.value) {
          el.setSelectionRange(kept.caret[0], kept.caret[1]);
        } else if (defaultCaret === 'end') {
          el.selectionStart = el.value.length;
        }
        return true;
      };
      if (!restoring) {
        take();
        return undefined;
      }
      // Coming back, the editor takes the keyboard as it was left with it,
      // but not from another field or dialog that has it (the comment form's
      // own draft coming back at the same time, a palette, a search). The
      // anchored rail keeps a card hidden until it is placed, and a hidden
      // field refuses focus, so it tries again for a few frames.
      let frame = 0;
      let tries = 0;
      const attempt = () => {
        if (!el.isConnected || !canTakeFocusBack() || take()) return;
        if (++tries < 30) frame = requestAnimationFrame(attempt);
      };
      attempt();
      return () => cancelAnimationFrame(frame);
    },
    [editorToken, drafts],
  );

  useEffect(() => {
    if (isEditing && textareaRef.current) {
      resizeEditTextarea();
      return focusEditor(
        textareaRef.current,
        { mode: 'comment-edit', commentId: comment.id },
        'end',
      );
    }
  }, [isEditing, resizeEditTextarea, editorToken, focusEditor, comment.id]);

  useEffect(() => {
    if (isReplying && replyRef.current) {
      return focusEditor(
        replyRef.current,
        { mode: 'reply-compose', commentId: comment.id },
        'none',
      );
    }
  }, [isReplying, editorToken, focusEditor, comment.id]);

  useEffect(() => {
    if (editingReplyId && editReplyRef.current) {
      resizeEditReplyTextarea();
      return focusEditor(
        editReplyRef.current,
        { mode: 'reply-edit', commentId: comment.id, replyId: editingReplyId },
        'end',
      );
    }
  }, [editingReplyId, resizeEditReplyTextarea, editorToken, focusEditor, comment.id]);

  // Opening an editor puts in its kept draft when there is one it can take
  // back: an edit only while the text it was made on is still there.
  useEffect(() => {
    if (editor?.mode === 'comment-edit') {
      editBaseRef.current = comment.text;
      setEditText(
        usableDraft({ mode: 'comment-edit', commentId: comment.id }, comment.text)?.text ??
          comment.text,
      );
    }
  }, [editor?.mode, editorToken, comment.text, comment.id]);

  useEffect(() => {
    if (editor?.mode === 'reply-compose') {
      setReplyText(usableDraft({ mode: 'reply-compose', commentId: comment.id }, '')?.text ?? '');
    }
  }, [editor?.mode, editorToken, comment.id]);

  const handleSave = () => {
    const trimmed = editText.trim();
    // Too long to save (Cmd+Enter; the button is off): keep the field and its
    // draft rather than close on text that went nowhere.
    if (trimmed.length > COMMENT_MAX_LENGTH) return;
    if (trimmed && trimmed !== comment.text && trimmed.length <= COMMENT_MAX_LENGTH) {
      onEdit(comment.id, trimmed);
    }
    drafts?.discardDraft(commentEditTarget);
    onCloseEditor();
  };

  const handleCancel = () => {
    setEditText(comment.text);
    drafts?.discardDraft(commentEditTarget);
    onCloseEditor();
  };

  // The reply field opens the composer.
  const handleReplyTrigger: MouseEventHandler<HTMLButtonElement> = (e) => {
    e.stopPropagation();
    onRequestReplyCompose(comment.id);
  };

  // An answer to an agent's own question goes back through the ask it waits on.
  const sendReplyNow = useSendNow();
  const canSendNow = sendReplyNow !== null && !comment.agentInitiated;
  const handleReplySubmit = (now = false) => {
    const trimmed = replyText.trim();
    if (trimmed.length > COMMENT_MAX_LENGTH) return;
    if (trimmed && trimmed.length <= COMMENT_MAX_LENGTH) {
      onReply(comment.id, trimmed);
      if (now) sendReplyNow?.(comment.id);
      setReplyText('');
    }
    drafts?.discardDraft(replyComposeTarget);
    onCloseEditor();
  };

  const replyOff = !replyText.trim() || replyText.length > COMMENT_MAX_LENGTH;

  const handleReplyCancel = () => {
    setReplyText('');
    drafts?.discardDraft(replyComposeTarget);
    onCloseEditor();
  };

  const replies = comment.replies || [];
  // When some replies are unread, the summary line counts and attributes only
  // those: an agent's answer that just landed is the thing worth returning to,
  // and burying it in a total ("3 replies") is what made it easy to miss.
  const unreadReplies = unreadReplyIds ? replies.filter((r) => unreadReplyIds.has(r.id)) : [];
  const hasUnread = unreadReplies.length > 0;
  const summaryReplies = hasUnread ? unreadReplies : replies;
  const threadShown = !compact && replies.length > 0;
  const isEditingReply = editingReplyId !== null;
  // Actions live on the selected card only, split by what they act on. Edit is
  // the first comment's own and sits on its byline row. A reply's Edit and
  // trash sit on that reply's row. Resolve, Reopen and Delete act on the whole
  // thread, so they share the thread bar that closes the card. An unselected
  // card renders none of them, not even hidden ones, so it holds no empty row
  // for buttons nobody can see. All of them step aside while an editor or the
  // composer is open: a click would switch editors and lose the draft.
  const editorOpen = isEditing || isEditingReply || isReplying;
  const showRootEdit = isActive && !isResolved && !comment.agentInitiated && !editorOpen;
  // The two anchor-repair buttons are the exception to "selected only": a card
  // needing repair has to say so without being hovered or selected.
  const showKeepAnchor = Boolean(comment.recoveredAnchor && onReanchorToSelection);
  const showReanchor = Boolean(
    showAnchorContext && selectionText && selectionText.trim().length > 0 && onReanchorToSelection,
  );
  const showAnchorRepair = (showKeepAnchor || showReanchor) && !editorOpen;
  const editingReply = editingReplyId
    ? (replies.find((reply) => reply.id === editingReplyId) ?? null)
    : null;

  useEffect(() => {
    if (editor?.mode === 'reply-edit') {
      const text = editingReply?.text ?? '';
      const kept = editingReplyId
        ? usableDraft({ mode: 'reply-edit', commentId: comment.id, replyId: editingReplyId }, text)
        : null;
      editReplyBaseRef.current = text;
      setEditReplyText(kept?.text ?? text);
      return;
    }
    if (editingReplyId === null) {
      setEditReplyText('');
    }
  }, [editor?.mode, editorToken, editingReply?.text, editingReplyId, comment.id]);

  const handleReplyEditSave = () => {
    const trimmed = editReplyText.trim();
    if (trimmed.length > COMMENT_MAX_LENGTH) return;
    if (
      editingReplyId &&
      editingReply &&
      trimmed &&
      trimmed !== editingReply.text &&
      trimmed.length <= COMMENT_MAX_LENGTH
    ) {
      onEditReply(comment.id, editingReplyId, trimmed);
    }
    if (editingReplyId) drafts?.discardDraft(replyEditTarget(editingReplyId));
    setEditReplyText('');
    onCloseEditor();
  };

  const handleReplyEditCancel = () => {
    if (editingReplyId) drafts?.discardDraft(replyEditTarget(editingReplyId));
    setEditReplyText('');
    onCloseEditor();
  };

  // Four states, and they are not interchangeable. A recovered anchor still
  // points somewhere, so it reads quietly and only invites a check. A stale
  // anchor with no recovery on an open comment is the loud case: the reviewer
  // has to re-anchor it by hand. The same on a resolved comment is history
  // that came loose, worth showing but not worth alarming over. An anchor
  // that is merely hidden from the current view is the quiet, non-actionable
  // case: the text is fine, there is just nothing on screen to point at.
  //
  // Which of the middle two applies is read off the comment's own status,
  // never off `anchorMissing` being absent. Surfaces differ in whether they
  // wire that prop at all — MermaidThreadPanel does not — so treating "no
  // anchorMissing" as "resolved" tells an open, actionable orphan that it was
  // resolved, and only on the surfaces that forgot to pass the prop.
  const QUIET_BADGE = 'bg-surface-secondary text-content-muted border border-border-subtle';
  const anchorDetached = anchorMissing || comment.anchorStale;
  const anchorBadge = showAnchorContext
    ? null
    : comment.recoveredAnchor
      ? {
          label: 'Re-anchored',
          className: QUIET_BADGE,
          title: `Anchor text was rewritten. Following the marker to the text that replaced it.\n\nOriginally anchored to: "${comment.anchor}"`,
        }
      : anchorDetached
        ? isResolved
          ? {
              label: 'Changed',
              className: QUIET_BADGE,
              title: 'Anchor text was modified or removed after this comment was resolved',
            }
          : {
              label: 'Changed',
              className: 'bg-danger-bg text-danger-text',
              title: 'Anchor text was modified or removed',
            }
        : anchorHidden
          ? {
              label: 'Not shown',
              className: QUIET_BADGE,
              title:
                'The anchored text is in the file but not shown in this view, for example inside a hidden HTML comment.',
            }
          : null;

  return (
    <div
      className={`group rounded-lg border transition-all duration-200 cursor-pointer ${
        isActive
          ? 'border-comment-border bg-comment-tint shadow-sm ring-1 ring-comment-ring'
          : isResolved
            ? 'border-border bg-surface-secondary opacity-60'
            : 'border-border-subtle bg-surface hover:border-content-faint hover:shadow-sm'
      }`}
      onClick={() => onActivate(comment.id)}
      onContextMenu={(e) => {
        if (onCtxMenu) {
          e.preventDefault();
          onCtxMenu(comment.id, e.clientX, e.clientY);
        }
      }}
    >
      {/* Header: anchor + optional status badge */}
      <div className="px-3 pt-3 pb-1 flex items-start gap-2">
        <div
          data-anchor-quote
          title={
            comment.recoveredAnchor
              ? `${comment.recoveredAnchor}\n\nOriginally anchored to: "${comment.anchor}"`
              : comment.anchor
          }
          className={`comment-quote flex-1 min-w-0 line-clamp-2 wrap-anywhere ${isResolved ? 'comment-quote-resolved' : ''}`}
        >
          &ldquo;{comment.recoveredAnchor ?? comment.anchor}&rdquo;
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {givenShown && (
            <span
              data-given={givenShown}
              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap ${GIVEN_BADGE}`}
              title={
                givenShown === 'handed-off'
                  ? 'Copied for your agent by Hand off'
                  : comment.agentInitiated
                    ? 'Your reply has been sent to the agent'
                    : 'This comment has been sent to the agent'
              }
            >
              {GIVEN_LABEL[givenShown]}
            </span>
          )}
          {/* Stands in for that mark: a comment cannot be answered without having
              been handed over, so the pair is redundant and dropping one keeps
              the anchor quote readable on a 280px margin card. It trades one
              badge for one, though, and does not cap the row: resolve mode
              renders the Open/Resolved pill unconditionally, so Answered +
              Changed + Open still reaches three. */}
          {showAnswered && (
            <span
              className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap bg-success-bg text-success-text"
              title="An agent has replied to this comment"
            >
              Answered
            </span>
          )}
          {turn === 'reader' ? (
            <span
              data-discuss-turn="reader"
              className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap bg-primary-bg-strong text-primary-text"
              title={`${comment.author} answered your question. The decision is yours to make.`}
            >
              Your call
            </span>
          ) : turn === 'decided' ? (
            <span
              data-discuss-turn="decided"
              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap ${QUIET_BADGE}`}
              title={`You decided. ${comment.author} applies it next.`}
            >
              Decided
            </span>
          ) : turn === 'agent' ? (
            <span
              data-discuss-turn="agent"
              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap ${QUIET_BADGE}`}
              title={`You asked before deciding. Waiting for ${comment.author} to answer.`}
            >
              Asked
            </span>
          ) : (
            comment.decided && (
              // The time is in the title: on a 280px card the badge row takes
              // width from the anchor quote, and "sent 3m ago" squeezed it.
              <span
                data-given={decidedMark}
                className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap ${
                  decidedMark ? GIVEN_BADGE : QUIET_BADGE
                }`}
                title={`This thread began as a decision card and was sent to the agent${
                  decidedAgo ? ` ${decidedAgo}` : ''
                }`}
              >
                {decidedMark ? GIVEN_LABEL[decidedMark] : 'Decision'}
              </span>
            )
          )}
          {anchorBadge && (
            <span
              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap ${anchorBadge.className}`}
              title={anchorBadge.title}
            >
              {anchorBadge.label}
            </span>
          )}
          {/* With the workflow off, only a resolved comment has a status
              worth naming: there, open is simply what a comment is. */}
          {(resolveEnabled || isResolved) && (
            <span
              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap ${STATUS_CONFIG[status].className}`}
            >
              {STATUS_CONFIG[status].label}
            </span>
          )}
        </div>
      </div>

      {showAnchorContext && (comment.contextBefore || comment.contextAfter) && (
        <div className="px-3 pt-1 pb-2 text-[11px] text-content-muted leading-snug">
          <span className="block font-medium text-content-secondary mb-0.5">
            Was anchored here:
          </span>
          <span className="block font-mono whitespace-pre-wrap break-words">
            <span className="opacity-60">{comment.contextBefore ?? ''}</span>
            <span className="bg-comment-anchor-bg text-comment-anchor-text border border-comment-anchor-border rounded px-0.5">
              {comment.anchor}
            </span>
            <span className="opacity-60">{comment.contextAfter ?? ''}</span>
          </span>
        </div>
      )}

      {/* Comment text */}
      <div className="px-3 py-2">
        {isEditing ? (
          <div className="flex flex-col-reverse gap-1.5" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-end gap-1.5">
              <ActionButton size="sm" onClick={handleCancel}>
                Cancel
              </ActionButton>
              <ActionButton
                intent="submit"
                size="sm"
                onClick={handleSave}
                disabled={!editText.trim() || editText.length > COMMENT_MAX_LENGTH}
              >
                Save
              </ActionButton>
            </div>
            {editText.length > COMMENT_MAX_LENGTH * 0.8 && (
              <p
                className={`text-right text-xs ${
                  editText.length >= COMMENT_MAX_LENGTH
                    ? 'text-danger font-medium'
                    : 'text-content-muted'
                }`}
              >
                {editText.length}/{COMMENT_MAX_LENGTH}
              </p>
            )}
            <textarea
              ref={textareaRef}
              data-card-editor={drafts ? true : undefined}
              value={editText}
              onChange={(e) => {
                setEditText(e.target.value);
                drafts?.writeDraft(
                  commentEditTarget,
                  e.target.value,
                  editBaseRef.current,
                  caretOf(e.target),
                );
              }}
              onSelect={(e) => drafts?.setCaret(commentEditTarget, caretOf(e.currentTarget))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  handleSave();
                }
                if (e.key === 'Escape' && !e.repeat) {
                  handleCancel();
                }
              }}
              maxLength={COMMENT_MAX_LENGTH}
              className="w-full text-sm border border-border-subtle rounded-md px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent resize-none overflow-hidden bg-surface text-content"
              rows={1}
            />
          </div>
        ) : (
          <div>
            <p
              ref={textRef}
              className={`text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere ${
                isResolved ? 'text-content-muted line-through' : 'text-content'
              } ${!isTextExpanded ? 'line-clamp-4' : ''}`}
            >
              <LinkifiedText text={comment.text} />
            </p>
            {(isClamped || isTextExpanded) && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setIsTextExpanded(!isTextExpanded);
                }}
                className="text-xs text-primary-text hover:underline mt-1"
              >
                {isTextExpanded ? 'Show less' : 'Show more'}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Footer: the first comment's byline. Selected, it also carries that
          comment's own Edit, revealed by hovering or focusing this row. */}
      <div className="group/root px-3 pb-2 flex items-center flex-wrap gap-y-1">
        <span className="text-xs text-content-muted flex items-center gap-1.5 mr-auto">
          <AuthorMark author={comment.author} agent={comment.agentInitiated === true} size="md" />
          {comment.author}
          {commentTimeAgo && <> &middot; {commentTimeAgo}</>}
        </span>

        {/* Opacity rather than `invisible`: an invisible button leaves the tab
            order, so keyboard focus could never reach it to reveal it. Hover
            variants only apply where the input can hover, so a touch device
            gets the always-visible rule instead. A comment the agent wrote
            (mdr_ask, mdr_comment) is its text, like an agent's reply, so it
            gets no Edit. */}
        {showRootEdit && (
          <div className="opacity-0 transition-opacity group-hover/root:opacity-100 group-focus-within/root:opacity-100 [@media(hover:none)]:opacity-100">
            <ActionButton
              onClick={(e) => {
                e.stopPropagation();
                onRequestCommentEdit(comment.id);
              }}
            >
              Edit<span className="edit-comment-suffix"> comment</span>
            </ActionButton>
          </div>
        )}
      </div>

      {/* Anchor repair, always visible under the byline on any card that needs
          it. A recovered comment is attached but pointing somewhere it was
          never written against, and the marker on disk still holds the stale
          anchor. Without "Keep this anchor" it is the one detached state with
          no way out: excluded from "Needs re-anchoring", so no re-anchor
          button, no orphan toast, and nothing the reviewer can act on. One
          click writes the recovery into the file and ends it. */}
      {showAnchorRepair && (
        <div className="-mt-1 pl-1 pr-3 pb-2 flex items-center flex-wrap gap-1">
          {showKeepAnchor && (
            <ActionButton
              intent="primary"
              onClick={(e) => {
                e.stopPropagation();
                onReanchorToSelection!(
                  comment.id,
                  comment.recoveredAnchor!,
                  comment.cleanOffset ?? undefined,
                );
              }}
              title={`Write this anchor into the file, replacing "${comment.anchor}"`}
            >
              Keep this anchor
            </ActionButton>
          )}
          {showReanchor && (
            <span data-preserve-selection>
              <ActionButton
                intent="primary"
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  onReanchorToSelection!(comment.id, selectionText!, selectionOffset ?? undefined);
                }}
                title="Bind this comment to the currently selected text"
              >
                Re-anchor to selection
              </ActionButton>
            </span>
          )}
        </div>
      )}

      {/* Replies thread */}
      {threadShown && (
        <div className="mx-3 mb-2 border-l-2 border-border-subtle pl-3 space-y-2">
          {replies.map((reply) => {
            const replyTimeAgo = timeAgo(reply.timestamp);
            return (
              <div key={reply.id} className="group/reply text-xs" data-reply-id={reply.id}>
                {editingReplyId === reply.id ? (
                  <div
                    className="flex flex-col-reverse gap-1.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex justify-end gap-1.5">
                      <ActionButton size="sm" onClick={handleReplyEditCancel}>
                        Cancel
                      </ActionButton>
                      <ActionButton
                        intent="submit"
                        size="sm"
                        onClick={handleReplyEditSave}
                        disabled={
                          !editReplyText.trim() || editReplyText.length > COMMENT_MAX_LENGTH
                        }
                      >
                        Save
                      </ActionButton>
                    </div>
                    {editReplyText.length > COMMENT_MAX_LENGTH * 0.8 && (
                      <p
                        className={`text-right text-xs ${
                          editReplyText.length >= COMMENT_MAX_LENGTH
                            ? 'text-danger font-medium'
                            : 'text-content-muted'
                        }`}
                      >
                        {editReplyText.length}/{COMMENT_MAX_LENGTH}
                      </p>
                    )}
                    <textarea
                      ref={editReplyRef}
                      data-card-editor={drafts ? true : undefined}
                      value={editReplyText}
                      onChange={(e) => {
                        setEditReplyText(e.target.value);
                        drafts?.writeDraft(
                          replyEditTarget(reply.id),
                          e.target.value,
                          editReplyBaseRef.current,
                          caretOf(e.target),
                        );
                      }}
                      onSelect={(e) =>
                        drafts?.setCaret(replyEditTarget(reply.id), caretOf(e.currentTarget))
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                          e.preventDefault();
                          handleReplyEditSave();
                        }
                        if (e.key === 'Escape' && !e.repeat) {
                          handleReplyEditCancel();
                        }
                      }}
                      maxLength={COMMENT_MAX_LENGTH}
                      className="w-full text-sm border border-border-subtle rounded-md px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent resize-none overflow-hidden bg-surface text-content"
                      rows={1}
                    />
                  </div>
                ) : (
                  <>
                    <p className="text-content-secondary leading-relaxed whitespace-pre-wrap wrap-anywhere">
                      <LinkifiedText text={reply.text} />
                    </p>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="min-w-0 flex flex-1 items-center gap-1 text-content-muted">
                        <AuthorMark author={reply.author} agent={reply.agent === true} size="sm" />
                        {reply.author}
                        {replyTimeAgo && <> &middot; {replyTimeAgo}</>}
                      </span>
                      {isActive && !isResolved && !editorOpen && (
                        // Opacity, not `invisible`, so Tab can reach the
                        // buttons and focusing one reveals the row's actions;
                        // always visible where there is no hover.
                        <div
                          className="flex shrink-0 items-center gap-1 pl-2 opacity-0 transition-opacity group-hover/reply:opacity-100 group-focus-within/reply:opacity-100 [@media(hover:none)]:opacity-100"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {/* An agent's words aren't the reader's to rewrite,
                              so a reply stamped agent (#102) loses Edit. It
                              keeps Delete, for dropping a stray answer such
                              as a duplicate. Only the stamp decides: the name
                              comparison that stands in for a missing stamp
                              can mistake a colleague for an agent. */}
                          {reply.agent !== true && (
                            <ActionButton
                              onClick={() => {
                                onRequestReplyEdit(comment.id, reply.id);
                              }}
                            >
                              Edit
                            </ActionButton>
                          )}
                          {/* Named for its scope, beside the thread bar's
                              "Delete thread". */}
                          <DeleteIconButton
                            label="Delete reply"
                            onClick={() => {
                              onDeleteReply(comment.id, reply.id);
                            }}
                          />
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Once the agent has answered an "Ask before deciding", the card's
          options come back: one click replies with the decision. The reply
          field below stays for anything else. */}
      {isActive && !isResolved && !editorOpen && decideOptions.length > 0 && (
        <div
          data-decide-now
          role="group"
          aria-label="Decide now"
          className="flex flex-col gap-1.5 px-3 pb-2"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="text-[11px] font-medium text-content-muted">Decide now</span>
          <div className="flex flex-wrap gap-1">
            {decideOptions.map((label, i) => (
              <button
                key={i}
                type="button"
                data-decide-option={i}
                onClick={() => onReply(comment.id, `${DECIDED_REPLY_PREFIX} ${label}`)}
                className="rounded-md bg-surface-secondary px-2 py-1 text-left text-xs text-content hover:bg-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ring"
              >
                {label}
                {comment.decided?.suggested === i && (
                  <span className="text-content-muted"> · suggested</span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Reply field, the one way to reply. It spans the card so it reads as
          adding to the whole thread, where a text button under the last reply
          read as one of that reply's actions. It sits where the composer opens
          and matches its box, so a click only focuses it. Only the selected
          card shows it, whatever its reply count: the List view never compacts
          its cards, and an always-rendered field there would hold a row on
          every card. */}
      {isActive && !isResolved && !editorOpen && (
        <div className="px-3 pb-2">
          <button
            type="button"
            onClick={handleReplyTrigger}
            className="w-full text-left text-xs border border-border-subtle rounded-md px-2 py-1.5 bg-surface/60 text-content-muted transition-colors hover:bg-surface hover:text-content-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            Write a reply...
          </button>
        </div>
      )}

      {/* Collapsed replies summary. Styled as a disclosure rather than a count
          because clicking it is what expands the thread (activating the card
          drops compact), and the old muted "1 reply" read as inert metadata
          next to the very content the reader came back for. */}
      {compact && replies.length > 0 && (
        <button
          type="button"
          data-testid="reply-summary"
          data-unread={hasUnread ? 'true' : undefined}
          // Always collapsed: this control only exists on a compact card, and
          // activating the card is what replaces it with the full thread.
          aria-expanded={false}
          title={
            summaryReplies.length === 1
              ? 'Open this comment to read the reply'
              : `Open this comment to read all ${summaryReplies.length} replies`
          }
          onClick={(e) => {
            e.stopPropagation();
            onActivate(comment.id);
          }}
          // Rounds the card's bottom edge, so only when it is the bottom edge:
          // the reply composer opens below this line on a compact card, and a
          // rounded corner (and the ring it clips) mid-card reads as a seam.
          className={`flex w-full items-center gap-1 pl-3 pr-2 pb-2 text-xs text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-ring ${
            !isResolved && isReplying ? '' : 'rounded-b-lg'
          } ${
            hasUnread
              ? 'font-medium text-primary-text'
              : 'text-content-muted hover:text-content-secondary'
          }`}
        >
          {collapsedChevron}
          <span className="flex shrink-0 items-center gap-px">
            {namedReplyAuthors(summaryReplies).map((author) => (
              <AuthorMark
                key={author}
                author={author}
                agent={isAgentAuthor(summaryReplies, author)}
                size="sm"
                bare
              />
            ))}
          </span>
          <span className="truncate">{summarizeReplies(summaryReplies, hasUnread)}</span>
        </button>
      )}

      {/* Reply input (shown when replying; the trigger is the reply field
          above). Deliberately not compact-gated, unlike the collapsed replies
          thread: the composer is an explicit editor surface, like the Edit
          textarea above, so a compose request that reaches a compact card
          still has somewhere to render. */}
      {!isResolved && isReplying && (
        <div className="px-3 pb-3" onClick={(e) => e.stopPropagation()}>
          <textarea
            ref={replyRef}
            data-card-editor={drafts ? true : undefined}
            value={replyText}
            onChange={(e) => {
              setReplyText(e.target.value);
              drafts?.writeDraft(replyComposeTarget, e.target.value, '', caretOf(e.target));
            }}
            onSelect={(e) => drafts?.setCaret(replyComposeTarget, caretOf(e.currentTarget))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                handleReplySubmit(e.shiftKey && canSendNow);
              }
              // Not an auto-repeat: a held Escape that closed something else
              // must not cancel an editor that took focus after it, as with
              // the comment form.
              if (e.key === 'Escape' && !e.repeat) {
                handleReplyCancel();
              }
            }}
            placeholder="Write a reply..."
            maxLength={COMMENT_MAX_LENGTH}
            className="w-full text-xs border border-border-subtle rounded-md px-2 py-1.5 resize-none overflow-hidden focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent placeholder:text-content-muted bg-surface text-content"
            rows={1}
          />
          {replyText.length > COMMENT_MAX_LENGTH * 0.8 && (
            <p
              className={`text-right text-xs mt-0.5 ${
                replyText.length >= COMMENT_MAX_LENGTH
                  ? 'text-danger font-medium'
                  : 'text-content-muted'
              }`}
            >
              {replyText.length}/{COMMENT_MAX_LENGTH}
            </p>
          )}
          <div className="flex justify-end gap-1.5 mt-1">
            <ActionButton onClick={handleReplyCancel}>Cancel</ActionButton>
            {canSendNow ? (
              <SubmitOrSendNow
                label="Reply"
                menuLabel="More ways to reply"
                onSubmit={handleReplySubmit}
                size="card"
                disabled={replyOff}
              />
            ) : (
              <ActionButton intent="submit" onClick={() => handleReplySubmit()} disabled={replyOff}>
                Reply
              </ActionButton>
            )}
          </div>
        </div>
      )}

      {/* Thread bar, the selected card's last element: what acts on the whole
          thread, apart from the first comment's own Edit on its byline row.
          The hairline spans the card edge to edge (the card has no padding of
          its own), and px-1 plus a button's own px-2 lands the Resolve text on
          the same 12px content edge as the rest of the card. Hidden while an
          editor or the composer is open, like the reply field. */}
      {isActive && !editorOpen && (
        <div
          data-thread-bar
          role="group"
          aria-label="Thread actions"
          className="flex items-center border-t border-border-subtle px-1 pt-1.5 pb-2"
        >
          {/* Reopen in either mode, so a reader with the workflow off can
              push back on a thread an agent closed. Resolve itself stays a
              resolve-mode action. */}
          {isResolved
            ? onUnresolve && (
                <ActionButton
                  intent="primary"
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnresolve(comment.id);
                  }}
                >
                  Reopen
                </ActionButton>
              )
            : resolveEnabled &&
              onResolve && (
                <ActionButton
                  intent="success"
                  onClick={(e) => {
                    e.stopPropagation();
                    onResolve(comment.id);
                  }}
                >
                  Resolve
                </ActionButton>
              )}
          <span className="ml-auto">
            <DeleteIconButton
              label={replies.length > 0 ? 'Delete thread' : 'Delete'}
              onClick={(e) => {
                e.stopPropagation();
                onDelete(comment.id);
              }}
            />
          </span>
        </div>
      )}
    </div>
  );
});

/**
 * Whether an editor coming back may take the keyboard: not from another text
 * field or an open dialog.
 */
function canTakeFocusBack(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return true;
  // Already its own (an effect run twice in development).
  if (active.matches('[data-card-editor]')) return true;
  if (active.closest('[role="dialog"]')) return false;
  return !(
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement ||
    active.isContentEditable
  );
}

function DeleteIconButton({
  onClick,
  label = 'Delete',
}: {
  onClick: MouseEventHandler<HTMLButtonElement>;
  label?: string;
}) {
  return (
    <button
      onClick={onClick}
      className="p-1 rounded text-content-muted hover:text-danger hover:bg-tint-danger transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      title={label}
      aria-label={label}
    >
      <svg
        className="w-3.5 h-3.5"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth={1.5}
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0"
        />
      </svg>
    </button>
  );
}
