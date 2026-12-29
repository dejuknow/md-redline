import { useState } from 'react';
import type { MdComment } from '../types';
import { isDecision } from '../types';
import type { GivenMark } from '../lib/handed-off';
import type { SidebarCommentEditorState } from '../lib/comment-editor-state';
import { CommentCard } from './CommentCard';
import { DecisionRailCard } from './DecisionRailCard';
import { CardDraftsContext, useCardDraftsApi } from '../contexts/CardDraftsContext';

export interface ThreadCardProps {
  thread: MdComment;
  active: boolean;
  /** Ref callback for the wrapper div — used by parent to scroll this card into view. */
  divRef?: (node: HTMLDivElement | null) => void;
  /** If the anchor text is missing from the document (orphan state). */
  anchorMissing?: boolean;
  /** If the anchor text is present in the document but not shown in the
   * current view (a dropped HTML comment, for instance). Distinct from
   * `anchorMissing`: there is nothing wrong with the anchor, just nothing to
   * point at on screen right now. Mutually exclusive with `anchorMissing` in
   * every caller: a comment that is genuinely missing or stale gets that
   * treatment instead, since it is the more actionable of the two. */
  anchorHidden?: boolean;
  /** How it went to an agent as it stands, if it did. See CommentCard's `given`. */
  given?: GivenMark;
  /** Whether an agent has replied to it. See CommentCard's `answered`. */
  answered?: boolean;
  /** Optional externally-managed editor state. When omitted, ThreadCard manages editor state internally. */
  editor?: SidebarCommentEditorState;
  onRequestCommentEdit?: (commentId: string) => void;
  onRequestReplyCompose?: (commentId: string) => void;
  onRequestReplyEdit?: (commentId: string, replyId: string) => void;
  onCloseEditor?: () => void;
  onSelect: (id: string) => void;
  onReply: (commentId: string, text: string) => void;
  onResolve?: (commentId: string) => void;
  onUnresolve?: (commentId: string) => void;
  onDelete: (commentId: string) => void;
  onEdit: (commentId: string, newText: string) => void;
  onEditReply: (commentId: string, replyId: string, newText: string) => void;
  onDeleteReply: (commentId: string, replyId: string) => void;
  onContextMenu?: (id: string, x: number, y: number) => void;
  showAnchorContext?: boolean;
  selectionText?: string | null;
  selectionOffset?: number | null;
  onReanchorToSelection?: (commentId: string, newAnchor: string, hintOffset?: number) => void;
  /** Compact rendering for margin notes; forwarded to CommentCard. */
  compact?: boolean;
  /** Externally-arrived replies not yet opened; forwarded to CommentCard. */
  unreadReplyIds?: ReadonlySet<string>;
  /** Decision markers only: open Focus on this card. Ignored by ThreadCard
   * itself (see ThreadOrDecisionCard), carried in the shared props type so
   * every call site can pass it uniformly. */
  onOpenFocus?: (commentId: string) => void;
}

/** How much of the anchor a card's accessible name quotes. */
const ANCHOR_LABEL_MAX = 60;

/**
 * Renders a single comment thread (anchor, body, replies, reply composer) using CommentCard.
 *
 * When `editor` is undefined, ThreadCard manages its own editor state internally.
 * This is the case for MermaidThreadPanel and CommentPopover (each renders a
 * single card with no cross-card editor conflict to arbitrate). CommentListSurface
 * and CommentsRail (Anchored density's margin cards) each pass an external editor
 * to maintain their own shared-editor-state behaviour across all cards.
 */
export function ThreadCard({
  thread,
  active,
  divRef,
  anchorMissing,
  anchorHidden,
  given,
  answered,
  editor: externalEditor,
  onRequestCommentEdit: externalRequestCommentEdit,
  onRequestReplyCompose: externalRequestReplyCompose,
  onRequestReplyEdit: externalRequestReplyEdit,
  onCloseEditor: externalCloseEditor,
  onSelect,
  onReply,
  onResolve,
  onUnresolve,
  onDelete,
  onEdit,
  onEditReply,
  onDeleteReply,
  onContextMenu,
  showAnchorContext,
  selectionText,
  selectionOffset,
  onReanchorToSelection,
  compact,
  unreadReplyIds,
}: ThreadCardProps) {
  // Internal editor state used when no external editor management is provided.
  const [internalEditor, setInternalEditor] = useState<SidebarCommentEditorState>(null);

  const externalEditorMode = externalEditor !== undefined;
  const outerDrafts = useCardDraftsApi();

  const editor = externalEditorMode ? (externalEditor ?? null) : internalEditor;

  const openCommentEdit = externalEditorMode
    ? (externalRequestCommentEdit ?? (() => {}))
    : (commentId: string) =>
        setInternalEditor({ mode: 'comment-edit', commentId, token: Date.now() });

  const openReplyCompose = externalEditorMode
    ? (externalRequestReplyCompose ?? (() => {}))
    : (commentId: string) =>
        setInternalEditor({ mode: 'reply-compose', commentId, token: Date.now() });

  const openReplyEdit = externalEditorMode
    ? (externalRequestReplyEdit ?? (() => {}))
    : (commentId: string, replyId: string) =>
        setInternalEditor({ mode: 'reply-edit', commentId, replyId, token: Date.now() });

  const closeEditor = externalEditorMode
    ? (externalCloseEditor ?? (() => {}))
    : () => setInternalEditor(null);

  // A focusable element needs a role and a name, or a screen reader lands on
  // unnamed text. The anchor is cut short so the name stays a label.
  const anchorText = thread.recoveredAnchor ?? thread.anchor;
  const anchorLabel =
    anchorText.length > ANCHOR_LABEL_MAX
      ? `${anchorText.slice(0, ANCHOR_LABEL_MAX)}...`
      : anchorText;

  return (
    <div
      ref={divRef}
      role="article"
      aria-label={`Comment by ${thread.author} on "${anchorLabel}"`}
      aria-current={active ? 'true' : undefined}
      // A tab stop of its own: an unselected card holds no button, so this is
      // the only way a key reaches it, and through it the actions that appear
      // once it is selected. Programmatic focus (requestCommentFocus) works
      // the same as it did at -1.
      tabIndex={0}
      onKeyDown={(e) => {
        // Only when the card itself has focus. The same keys on a button or
        // textarea inside it bubble up here and belong to that control.
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(thread.id);
        }
      }}
      data-comment-card-id={thread.id}
      className="outline-none rounded-lg focus-visible:ring-2 focus-visible:ring-primary-ring"
    >
      {/* The app's card draft store keeps the editor of the rail and the
          drawer, which reopen it when the file comes back (#213). A card
          keeping its own editor (the popover, the Mermaid thread panel) has
          nothing to reopen it, so its text stays its own, as before. */}
      <CardDraftsContext.Provider value={externalEditorMode ? outerDrafts : null}>
        <CommentCard
          comment={thread}
          isActive={active}
          anchorMissing={anchorMissing}
          anchorHidden={anchorHidden}
          given={given}
          answered={answered}
          onActivate={onSelect}
          onResolve={onResolve}
          onUnresolve={onUnresolve}
          onDelete={onDelete}
          onEdit={onEdit}
          onReply={onReply}
          onEditReply={onEditReply}
          onDeleteReply={onDeleteReply}
          editor={editor?.commentId === thread.id ? editor : null}
          onRequestCommentEdit={openCommentEdit}
          onRequestReplyCompose={openReplyCompose}
          onRequestReplyEdit={openReplyEdit}
          onCloseEditor={closeEditor}
          onContextMenu={onContextMenu}
          showAnchorContext={showAnchorContext}
          selectionText={selectionText}
          selectionOffset={selectionOffset}
          onReanchorToSelection={onReanchorToSelection}
          compact={compact}
          unreadReplyIds={unreadReplyIds}
        />
      </CardDraftsContext.Provider>
    </div>
  );
}

/**
 * Routes a rail/list card to the right renderer: a decision marker becomes a
 * DecisionRailCard (answering happens in Focus, not in this card), anything
 * else is a ThreadCard. This is a wrapper rather than an early return inside
 * ThreadCard itself, because ThreadCard calls hooks unconditionally and an
 * early return ahead of them would break the rules of hooks.
 */
export function ThreadOrDecisionCard(props: ThreadCardProps) {
  if (isDecision(props.thread)) {
    return (
      <DecisionRailCard
        comment={props.thread}
        active={props.active}
        onActivate={props.onSelect}
        onOpenFocus={props.onOpenFocus}
        onResolve={props.onResolve}
        onUnresolve={props.onUnresolve}
        onDelete={props.onDelete}
        divRef={props.divRef}
      />
    );
  }
  return <ThreadCard {...props} />;
}
