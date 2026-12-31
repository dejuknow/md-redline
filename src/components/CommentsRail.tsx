import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MdComment } from '../types';
import type { MarginLayout } from '../hooks/useMarginLayout';
import type { RailDensity } from '../hooks/usePaneLayout';
import type { SidebarCommentEditorState } from '../lib/comment-editor-state';
import type { GivenMark } from '../lib/handed-off';
import { GAP, RAIL, PAD_R } from '../lib/page-geometry';
import type { DraftView } from '../hooks/useDraftSession';
import { ThreadOrDecisionCard } from './ThreadCard';
import { DraftCard } from './DraftCard';
import { useSurfaceCardEditor } from '../contexts/CardDraftsContext';
import {
  CommentListSurface,
  type SidebarContextMenuInfo,
  type SidebarCommentFocusRequest,
} from './CommentListSurface';

interface CommentsRailProps {
  density: RailDensity;
  scrollRef: React.RefObject<HTMLElement | null>;
  layout: MarginLayout;
  anchoredComments: MdComment[];
  allComments: MdComment[];
  activeCommentId: string | null;
  missingAnchors: Set<string>;
  /** Open comments an authoritative highlight pass tried to paint and could
   * not find in the render: anchored to text the file has but the render
   * dropped (see the `placed` gate in AnchoredCards below). Distinct from
   * `missingAnchors`, which reads the file's own text rather than the DOM. */
  unpaintedAnchors: ReadonlySet<string>;
  /** How each comment that went to an agent got there. */
  givenMarks: ReadonlyMap<string, GivenMark>;
  answeredCommentIds?: ReadonlySet<string>;
  onActivate: (id: string) => void;
  onReply: (commentId: string, text: string) => void;
  onResolve?: (id: string) => void;
  onUnresolve?: (id: string) => void;
  onDelete: (id: string) => void;
  onEdit: (id: string, newText: string) => void;
  onEditReply: (commentId: string, replyId: string, newText: string) => void;
  onDeleteReply: (commentId: string, replyId: string) => void;
  onBulkDelete: () => void;
  onBulkResolve?: () => void;
  onBulkDeleteResolved?: () => void;
  onContextMenu?: (info: SidebarContextMenuInfo) => void;
  requestedEditor?: SidebarCommentEditorState;
  requestedFocus?: SidebarCommentFocusRequest | null;
  onFocusHandled?: () => void;
  selectionText?: string | null;
  selectionOffset?: number | null;
  onReanchorToSelection?: (commentId: string, newAnchor: string, hintOffset?: number) => void;
  /** Replies that arrived externally and have not been opened yet. Only the
   * anchored density can show one without showing its text, so only its cards
   * need it. */
  unreadReplyIds?: ReadonlySet<string>;
  /** Decision markers only: open Focus on the card's decision. */
  onOpenFocus?: (commentId: string) => void;
  /** Anchored density with no cards: show a note in the gutter instead of
   * nothing. App reserves the gutter for it only when the reader asked for
   * the rail (see toggleCommentsSurface), not on every comment-free file. */
  showEmptyState?: boolean;
  /** The file's unsent drafts, without the one open in its box. */
  draftViews?: DraftView[];
  /** For the List footer's Delete all: see CommentListSurface. */
  fileDraftCount?: number;
  draftsLoading?: boolean;
  filePath?: string | null;
  /** For the List's end: see CommentListSurface. */
  afterList?: ReactNode;
  /** Drafts the viewer tried to paint and could not place. */
  unpaintedDraftIds?: ReadonlySet<string>;
  draftMaxLength?: number;
  onDraftResume?: (id: string) => void;
  onDraftPost?: (id: string) => void;
  onDraftDiscard?: (id: string) => void;
  onDraftSelectNewText?: (id: string) => void;
  onDraftCancelRetarget?: () => void;
  /**
   * Page-relative top of the comment box's slot while the box sits in this
   * margin. The box itself is not drawn here (it keeps its own host); the rail
   * draws its connector, and keeps the card layer up even with no cards.
   */
  composerSlotTop?: number | null;
  /**
   * Cards jump to their tops instead of sliding, for the frame the box's slot
   * is inserted, removed or resized: the box moves at once, and a neighbour
   * sliding out of its way would pass under it.
   */
  suppressCardTransitions?: boolean;
  /**
   * Cards jump to new tops instead of sliding for as long as this holds (the
   * comment box is open in the margin): a card whose passage moves from one
   * side of the box to the other would otherwise slide through it.
   */
  holdCardPositions?: boolean;
}

const NO_DRAFTS: DraftView[] = [];
const noop = () => {};

/**
 * The unified comments rail. Owns the density toggle (Anchored, aligned to
 * document anchors via useMarginLayout; List, a pinned CommentListSurface)
 * and hosts whichever rendering the current density calls for. Width and
 * right offset are fixed constants (RAIL, PAD_R from page-geometry); the
 * caller only decides whether the rail can show at all.
 */
export function CommentsRail(props: CommentsRailProps) {
  const { density, scrollRef } = props;

  // When anchored density has no cards to place, the page geometry collapses
  // the gutter so the rail root now overlaps the prose. It is invisible
  // (transparent, no cards), but an in-flow-sized absolute box still eats
  // pointer events, which would block selecting the very text the reader is
  // about to comment on. Drop pointer events in exactly that state; the first
  // comment restores them (there is a card to interact with again).
  const anchoredEmpty =
    density === 'anchored' &&
    props.anchoredComments.length === 0 &&
    (props.draftViews ?? NO_DRAFTS).length === 0;

  // List density pins to the viewport, so the panel takes the scroll
  // container's height. It is written to the DOM from the ResizeObserver
  // callback rather than through state: the observer runs after layout and
  // before paint, so the new height lands in the same frame as the resize. A
  // state update renders a frame later, and the frame between paints the panel
  // at the old height -- on reload, the review banner arriving shortens the
  // container and the centred empty state visibly moves up by half of it.
  const listPanelRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (density !== 'list') return;
    const el = scrollRef.current;
    const panel = listPanelRef.current;
    if (!el || !panel) return;
    const measure = () => {
      // The container's top padding would push the panel down by as much and
      // its bottom past the page's edge. Pulling it up by that padding (in
      // flow and when stuck) makes it cover the container's visible height.
      const padTop = parseFloat(getComputedStyle(el).paddingTop) || 0;
      panel.style.marginTop = `${-padTop}px`;
      panel.style.top = `${-padTop}px`;
      panel.style.height = `${el.clientHeight}px`;
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [density, scrollRef]);

  return (
    <div
      data-comments-rail
      className={`absolute inset-y-0${anchoredEmpty ? ' pointer-events-none' : ''}`}
      // List runs to the page's right edge as a column behind one divider,
      // rather than a card inside the page.
      style={density === 'list' ? { right: 0, width: RAIL + PAD_R } : { right: PAD_R, width: RAIL }}
    >
      {density === 'list' ? (
        <div
          ref={listPanelRef}
          className="sticky top-0 flex flex-col border-l border-border-subtle"
        >
          <div className="flex-1 min-h-0 overflow-hidden">
            <CommentListSurface
              comments={props.allComments}
              activeCommentId={props.activeCommentId}
              missingAnchors={props.missingAnchors}
              unpaintedAnchors={props.unpaintedAnchors}
              onActivate={props.onActivate}
              onResolve={props.onResolve}
              onUnresolve={props.onUnresolve}
              onDelete={props.onDelete}
              onEdit={props.onEdit}
              onReply={props.onReply}
              onEditReply={props.onEditReply}
              onDeleteReply={props.onDeleteReply}
              onBulkDelete={props.onBulkDelete}
              onBulkResolve={props.onBulkResolve}
              onBulkDeleteResolved={props.onBulkDeleteResolved}
              onContextMenu={props.onContextMenu}
              requestedEditor={props.requestedEditor}
              requestedFocus={props.requestedFocus}
              onFocusHandled={props.onFocusHandled}
              givenMarks={props.givenMarks}
              answeredCommentIds={props.answeredCommentIds}
              selectionText={props.selectionText}
              selectionOffset={props.selectionOffset}
              onReanchorToSelection={props.onReanchorToSelection}
              onOpenFocus={props.onOpenFocus}
              draftViews={props.draftViews}
              fileDraftCount={props.fileDraftCount}
              draftsLoading={props.draftsLoading}
              filePath={props.filePath}
              after={props.afterList}
              draftMaxLength={props.draftMaxLength}
              onDraftResume={props.onDraftResume}
              onDraftPost={props.onDraftPost}
              onDraftDiscard={props.onDraftDiscard}
              onDraftSelectNewText={props.onDraftSelectNewText}
              onDraftCancelRetarget={props.onDraftCancelRetarget}
            />
          </div>
        </div>
      ) : anchoredEmpty && props.showEmptyState && props.composerSlotTop == null ? (
        <div
          data-rail-empty
          className="mt-11 px-4 py-4 border border-dashed border-border rounded-lg flex flex-col gap-1 text-center text-[13px]"
        >
          <span className="font-medium text-content-secondary">No comments yet</span>
          <span className="text-content-muted leading-relaxed">
            Select text in the document to add one. Comments line up next to the text they&rsquo;re
            about.
          </span>
        </div>
      ) : (
        <AnchoredCards {...props} />
      )}
    </div>
  );
}

/**
 * Absolute-free layer that renders comment threads aligned to their document
 * anchors. All geometry comes from useMarginLayout; this component only
 * renders. The rail root already owns absolute positioning and width, so
 * this wrapper is a plain flow element sized to the layout's computed height.
 */
function AnchoredCards({
  layout,
  anchoredComments,
  activeCommentId,
  missingAnchors,
  unpaintedAnchors,
  givenMarks,
  answeredCommentIds,
  onActivate,
  onReply,
  onResolve,
  onUnresolve,
  onDelete,
  onEdit,
  onEditReply,
  onDeleteReply,
  onContextMenu,
  requestedEditor,
  onReanchorToSelection,
  unreadReplyIds,
  onOpenFocus,
  draftViews = NO_DRAFTS,
  unpaintedDraftIds,
  draftMaxLength,
  onDraftResume = noop,
  onDraftPost = noop,
  onDraftDiscard = noop,
  onDraftSelectNewText = noop,
  onDraftCancelRetarget = noop,
  composerSlotTop = null,
  suppressCardTransitions = false,
  holdCardPositions = false,
}: CommentsRailProps) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  // Anchored cards share one active editor at a time, mirroring the List
  // surface: this is what lets an externally requested edit (context menu,
  // agent-ask flow) land on the right card, and what keeps opening one
  // card's editor from leaving another card's editor open underneath it.
  // In the app it is the file's own editor, kept across tab switches (#213).
  const [activeEditor, setActiveEditor] = useSurfaceCardEditor(requestedEditor, anchoredComments);

  const openCommentEdit = (commentId: string) => {
    setActiveEditor({ mode: 'comment-edit', commentId, token: Date.now() });
  };
  const openReplyCompose = (commentId: string) => {
    setActiveEditor({ mode: 'reply-compose', commentId, token: Date.now() });
  };
  const openReplyEdit = (commentId: string, replyId: string) => {
    setActiveEditor({ mode: 'reply-edit', commentId, replyId, token: Date.now() });
  };
  const closeEditor = () => {
    setActiveEditor(null);
  };

  // Stable per-card ref callbacks. An inline arrow gets a new identity every
  // render, which makes React detach (null) and reattach (node) the ref on
  // every render; registerCardRef updates state on both paths, so that would
  // loop forever. Memoizing one closure per comment id keeps ref identity
  // stable across renders. Safe because layout.registerCardRef is guaranteed
  // stable for the app's lifetime (useCallback with an empty deps array).
  const refCallbacks = useRef(new Map<string, (node: HTMLDivElement | null) => void>());
  const getCardRef = (id: string) => {
    let cb = refCallbacks.current.get(id);
    if (!cb) {
      cb = (node) => layout.registerCardRef(id, node);
      refCallbacks.current.set(id, cb);
    }
    return cb;
  };

  // Evict callbacks for comments no longer on the rail; without this the
  // map grows for the life of the file. Identity for live ids is untouched.
  useEffect(() => {
    const live = new Set<string>(anchoredComments.map((c) => c.id));
    for (const v of draftViews) live.add(v.draft.id);
    for (const id of refCallbacks.current.keys()) {
      if (!live.has(id)) refCallbacks.current.delete(id);
    }
  }, [anchoredComments, draftViews]);

  if (!layout.active) return null;

  // One connector at a time: the comment box's slot wins (it is what the
  // reader is writing), then the active card, then the hovered card.
  // Only to a passage measured on the page: a missing one (the file changed
  // under the box) leaves the slot on its last top, with nothing there to
  // point at.
  const composerConnector =
    composerSlotTop !== null &&
    layout.composerAnchorTop !== null &&
    layout.composerAnchorMeasured === true;
  const connectorId = composerConnector ? null : (activeCommentId ?? hoveredId);
  const connectorAnchorTop = composerConnector
    ? (layout.composerAnchorTop ?? undefined)
    : connectorId !== null
      ? layout.anchorTops.get(connectorId)
      : undefined;
  const connectorCardTop = composerConnector
    ? (composerSlotTop ?? undefined)
    : connectorId !== null
      ? layout.tops.get(connectorId)
      : undefined;
  const connectorIsActive =
    composerConnector || (connectorId !== null && connectorId === activeCommentId);

  return (
    // Absolutely positioned (not `relative`, in-flow) so the sticky
    // RailHeader above it doesn't push card tops down: layout.tops is
    // computed from anchor positions measured against the page, with no
    // knowledge of header height, so this layer's top must stay pinned to
    // the rail root's top edge. The header's translucent, blurred
    // background is intentional here — it floats over the card stack
    // rather than reserving flow space above it.
    <div
      data-margin-notes
      className={`absolute inset-x-0 top-0${holdCardPositions ? ' margin-notes-still' : ''}${
        suppressCardTransitions ? ' margin-notes-instant' : ''
      }`}
      style={{ height: layout.layerHeight }}
    >
      {/* Connector: vertical along the layer's left edge from the anchor
          line to the card, then horizontal into the card. No bar at the
          anchor line itself: in a displaced cluster that bar sits at the
          height of a NEIGHBORING card and reads as pointing at it. The
          vertical's endpoint at the document edge is the anchor cue. Full
          opacity when active, dimmed when merely hovered. */}
      {connectorAnchorTop !== undefined && connectorCardTop !== undefined && (
        <div style={{ opacity: connectorIsActive ? 1 : 0.5 }}>
          {Math.abs(connectorCardTop - connectorAnchorTop) > 1 && (
            <div
              className="margin-connector absolute"
              style={{
                left: -GAP,
                width: 1,
                top: Math.min(connectorAnchorTop + 10, connectorCardTop + 10),
                height: Math.abs(connectorCardTop - connectorAnchorTop),
              }}
            />
          )}
          <div
            className="margin-connector absolute"
            style={{ left: -GAP, width: GAP, top: connectorCardTop + 10, height: 1 }}
          />
        </div>
      )}

      {anchoredComments.map((comment) => {
        const top = layout.tops.get(comment.id);
        if (top === undefined) return null;
        const active = comment.id === activeCommentId;
        // Safe to show once BOTH questions are answered: the height is
        // measured, and the anchor is settled one of three ways. A comment
        // whose mark has not painted yet has none of them, and
        // resolveCollisions reads that as an orphan and stacks it from 0, so
        // showing it puts a card at the top of the rail that then jumps to its
        // anchor. `missingAnchors` comes from detectMissingAnchors over the
        // document TEXT, so a real orphan is known at once and never waits on
        // paint. Deriving this from tick ordering instead produced three wrong
        // fixes in a row.
        //
        // A third case sits between those two: the anchor is IN the file but
        // MarkdownViewer's own paint pass could not find it in the render (a
        // dropped HTML comment, for instance; see #99). `missingAnchors`
        // reads the file and calls this attached, and no mark ever paints to
        // satisfy `anchorTops`, so without `unpaintedAnchors` the card would
        // wait forever on a paint that is never coming. `unpaintedAnchors`
        // comes from that same paint pass, so it is authoritative the moment
        // it reports (see MarkdownViewer's mermaid-loading guard for the one
        // case it defers instead of reporting).
        const placed =
          layout.measuredIds.has(comment.id) &&
          (layout.anchorTops.has(comment.id) ||
            missingAnchors.has(comment.id) ||
            unpaintedAnchors.has(comment.id));
        // Genuinely missing (detectMissingAnchors, reads the file text) gets
        // the loud "Changed" treatment. Unpainted-but-present gets its own
        // quiet "Not shown" treatment instead (see ThreadCard's anchorHidden):
        // there is nothing wrong with the anchor, the render just does not
        // show it right now, and calling that "modified or removed" would be
        // false. `layout.orphanIds` (no painted mark at all) is deliberately
        // NOT part of this: it agrees with missingAnchors for every card that
        // was ever visible before unpaintedAnchors existed, and now also
        // covers this new unpainted case, which needs its own answer.
        const anchorMissingValue = missingAnchors.has(comment.id);
        const anchorHiddenValue = !anchorMissingValue && unpaintedAnchors.has(comment.id);
        return (
          <div
            key={comment.id}
            data-margin-card-id={comment.id}
            ref={getCardRef(comment.id)}
            onMouseEnter={() => setHoveredId(comment.id)}
            onMouseLeave={() => setHoveredId((prev) => (prev === comment.id ? null : prev))}
            // Hidden until measured. An unmeasured card is placed against a
            // 120px estimate, which is shorter than a real one, so it lands on
            // top of its neighbour and then slides clear. `visibility` keeps it
            // measurable while unpainted, and withholding margin-note-pos means
            // the correction is not animated: the transition and the corrected
            // top arrive in the same commit, so there is no prior value to
            // animate from. The fade then plays on reveal, in the right place.
            className={`${placed ? 'margin-note-enter margin-note-pos ' : ''}absolute left-0 right-0 bg-surface-raised border rounded-lg shadow-sm ${
              active ? 'border-primary-border shadow-md' : 'border-border'
            }`}
            style={{ top, visibility: placed ? undefined : 'hidden' }}
          >
            <ThreadOrDecisionCard
              thread={comment}
              active={active}
              compact={!active}
              unreadReplyIds={unreadReplyIds}
              anchorMissing={anchorMissingValue}
              anchorHidden={anchorHiddenValue}
              given={givenMarks.get(comment.id)}
              answered={answeredCommentIds?.has(comment.id) ?? false}
              onReanchorToSelection={onReanchorToSelection}
              onSelect={onActivate}
              onReply={onReply}
              onResolve={onResolve}
              onUnresolve={onUnresolve}
              onDelete={onDelete}
              onEdit={onEdit}
              onEditReply={onEditReply}
              onDeleteReply={onDeleteReply}
              onContextMenu={
                onContextMenu ? (id, x, y) => onContextMenu({ commentId: id, x, y }) : undefined
              }
              editor={activeEditor}
              onRequestCommentEdit={openCommentEdit}
              onRequestReplyCompose={openReplyCompose}
              onRequestReplyEdit={openReplyEdit}
              onCloseEditor={closeEditor}
              onOpenFocus={onOpenFocus}
            />
          </div>
        );
      })}

      {draftViews.map((view) => {
        const id = view.draft.id;
        // The card for a draft open in its box is hidden, so the box is the
        // only place it can be edited.
        if (view.editing) return null;
        const top = layout.tops.get(id);
        if (top === undefined) return null;
        // Same gate as a comment's, with the drafts that never paint added: a
        // stale one (no highlight by rule) and one waiting on its save sit in
        // the orphan stack, and one the viewer reports as unplaceable is known.
        const placed =
          layout.measuredIds.has(id) &&
          (layout.anchorTops.has(id) ||
            view.stale !== null ||
            view.waitingForSave ||
            (unpaintedDraftIds?.has(id) ?? false));
        return (
          <div
            key={id}
            data-margin-card-id={id}
            ref={getCardRef(id)}
            onMouseEnter={() => setHoveredId(id)}
            onMouseLeave={() => setHoveredId((prev) => (prev === id ? null : prev))}
            className={`${placed ? 'margin-note-enter margin-note-pos ' : ''}absolute left-0 right-0`}
            style={{ top, visibility: placed ? undefined : 'hidden' }}
          >
            <DraftCard
              view={view}
              quote={view.draft.selection.text}
              maxLength={draftMaxLength}
              onResume={onDraftResume}
              onPost={onDraftPost}
              onDiscard={onDraftDiscard}
              onSelectNewText={onDraftSelectNewText}
              onCancelRetarget={onDraftCancelRetarget}
            />
          </div>
        );
      })}
    </div>
  );
}
