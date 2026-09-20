import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MdComment } from '../types';
import type { MarginLayout } from '../hooks/useMarginLayout';
import type { RailDensity } from '../hooks/usePaneLayout';
import type { SidebarCommentEditorState } from '../lib/comment-editor-state';
import { GAP, RAIL, PAD_R } from '../lib/page-geometry';
import { ThreadOrDecisionCard } from './ThreadCard';
import { ConfirmDialog } from './ConfirmDialog';
import { ContextMenu, type ContextMenuEntry } from './ContextMenu';
import { Tooltip } from './Tooltip';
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
  sentCommentIds: string[];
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
}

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
  const anchoredEmpty = density === 'anchored' && props.anchoredComments.length === 0;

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
      style={{ right: PAD_R, width: RAIL }}
    >
      {density === 'list' ? (
        <div ref={listPanelRef} className="sticky top-0 flex flex-col py-2">
          <div className="flex-1 min-h-0 bg-surface-raised border border-border rounded-lg overflow-hidden">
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
              sentCommentIds={props.sentCommentIds}
              answeredCommentIds={props.answeredCommentIds}
              selectionText={props.selectionText}
              selectionOffset={props.selectionOffset}
              onReanchorToSelection={props.onReanchorToSelection}
              onOpenFocus={props.onOpenFocus}
            />
          </div>
        </div>
      ) : (
        <AnchoredCards {...props} />
      )}
    </div>
  );
}

const navButtonClass =
  'p-1 rounded transition-colors text-content-muted enabled:hover:text-content-secondary ' +
  'enabled:hover:bg-tint disabled:opacity-40 disabled:cursor-default ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-ring';

/**
 * Comment cluster for the rail, rendered in the panel toolbar's right group
 * (not inside the rail: a header floating over the anchored cards occluded
 * them). Holds prev/next navigation, the density toggle, the open count, and
 * an overflow menu with the bulk actions.
 *
 * The bulk actions also live in CommentListSurface's footer, but that footer
 * only exists in List density and the drawer. Putting them here too is the
 * one place they are reachable regardless of density.
 */
export function RailDensityControl({
  density,
  onDensityChange,
  openCount,
  resolvedCount,
  totalCount,
  resolveEnabled,
  onJumpPrev,
  onJumpNext,
  onBulkResolve,
  onBulkDeleteResolved,
  onBulkDelete,
}: {
  density: RailDensity;
  onDensityChange: (d: RailDensity) => void;
  openCount: number;
  resolvedCount: number;
  totalCount: number;
  resolveEnabled: boolean;
  onJumpPrev: () => void;
  onJumpNext: () => void;
  onBulkResolve?: () => void;
  onBulkDeleteResolved?: () => void;
  onBulkDelete: () => void;
}) {
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);

  // The comments can go away without any click of ours: a file-watcher reload
  // or an agent rewriting the document both drop the count to zero. The kebab
  // unmounts with them, but the menu and dialog are fixed-position siblings
  // that would otherwise keep floating with nothing left to act on (and
  // ContextMenu only self-closes on an outside mousedown or window blur).
  useEffect(() => {
    if (totalCount === 0) {
      setMenuPos(null);
      setConfirmDeleteAll(false);
    }
  }, [totalCount]);

  const menuItems: ContextMenuEntry[] = [];
  if (resolveEnabled && openCount > 0 && onBulkResolve) {
    menuItems.push({ label: 'Resolve all open', onClick: onBulkResolve });
  }
  // Either mode: a file can carry resolved markers with the workflow off (#159).
  if (resolvedCount > 0 && onBulkDeleteResolved) {
    menuItems.push({ label: 'Clear resolved', onClick: onBulkDeleteResolved });
  }
  if (menuItems.length > 0) menuItems.push({ type: 'divider' });
  menuItems.push({
    label: 'Delete all comments…',
    danger: true,
    onClick: () => setConfirmDeleteAll(true),
  });

  return (
    <div data-rail-header className="flex items-center gap-2 mr-1">
      <div className="flex items-center">
        <Tooltip text="Previous comment (P)">
          <button
            type="button"
            data-rail-prev
            className={navButtonClass}
            onClick={onJumpPrev}
            disabled={totalCount === 0}
            aria-label="Previous comment"
          >
            <svg
              className="w-3.5 h-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 15.75l7.5-7.5 7.5 7.5" />
            </svg>
          </button>
        </Tooltip>
        <Tooltip text="Next comment (N)">
          <button
            type="button"
            data-rail-next
            className={navButtonClass}
            onClick={onJumpNext}
            disabled={totalCount === 0}
            aria-label="Next comment"
          >
            <svg
              className="w-3.5 h-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
            </svg>
          </button>
        </Tooltip>
      </div>

      <div
        role="group"
        aria-label="Comment layout density"
        className="flex rounded-md border border-border-subtle overflow-hidden"
      >
        {(['anchored', 'list'] as const).map((d) => (
          <button
            key={d}
            onClick={() => onDensityChange(d)}
            aria-pressed={density === d}
            className={`text-[10px] px-2 py-1 font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-ring ${
              density === d
                ? 'bg-primary-bg-strong text-primary-text'
                : 'text-content-secondary hover:bg-tint'
            }`}
          >
            {d === 'anchored' ? 'Anchored' : 'List'}
          </button>
        ))}
      </div>
      <span className="text-[10px] text-content-muted tabular-nums whitespace-nowrap">
        {openCount} open
      </span>

      {/* Overflow menu: hidden with no comments, since every item needs one.
          The tooltip is suppressed while the menu is open — the pointer is
          still over the trigger, so it would sit behind the menu it just
          spawned. */}
      {totalCount > 0 && (
        <Tooltip text={menuPos ? null : 'Comment actions'}>
          <button
            type="button"
            data-rail-actions
            className={navButtonClass}
            aria-label="Comment actions"
            aria-haspopup="menu"
            aria-expanded={menuPos !== null}
            onClick={(e) => {
              if (menuPos) {
                setMenuPos(null);
                return;
              }
              const rect = e.currentTarget.getBoundingClientRect();
              setMenuPos({ x: rect.right - 180, y: rect.bottom + 4 });
            }}
          >
            <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 24 24">
              <circle cx="5" cy="12" r="1.75" />
              <circle cx="12" cy="12" r="1.75" />
              <circle cx="19" cy="12" r="1.75" />
            </svg>
          </button>
        </Tooltip>
      )}

      {menuPos && (
        <ContextMenu items={menuItems} position={menuPos} onClose={() => setMenuPos(null)} />
      )}

      <ConfirmDialog
        open={confirmDeleteAll}
        title="Delete all comments"
        message="This will permanently delete all comments. This cannot be undone."
        confirmLabel="Delete All"
        onConfirm={() => {
          setConfirmDeleteAll(false);
          onBulkDelete();
        }}
        onCancel={() => setConfirmDeleteAll(false)}
      />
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
  sentCommentIds,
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
}: CommentsRailProps) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  // Anchored cards share one active editor at a time, mirroring the List
  // surface: this is what lets an externally requested edit (context menu,
  // agent-ask flow) land on the right card, and what keeps opening one
  // card's editor from leaving another card's editor open underneath it.
  const [activeEditor, setActiveEditor] = useState<SidebarCommentEditorState>(null);

  useEffect(() => {
    if (requestedEditor) setActiveEditor(requestedEditor);
  }, [requestedEditor]);

  useEffect(() => {
    if (!activeEditor) return;
    const comment = anchoredComments.find((candidate) => candidate.id === activeEditor.commentId);
    if (!comment) {
      setActiveEditor(null);
      return;
    }
    if (
      activeEditor.mode === 'reply-edit' &&
      !comment.replies?.some((reply) => reply.id === activeEditor.replyId)
    ) {
      setActiveEditor(null);
    }
  }, [anchoredComments, activeEditor]);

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
    const live = new Set(anchoredComments.map((c) => c.id));
    for (const id of refCallbacks.current.keys()) {
      if (!live.has(id)) refCallbacks.current.delete(id);
    }
  }, [anchoredComments]);

  if (!layout.active) return null;

  // One connector at a time: the active card wins over the hovered card.
  const connectorId = activeCommentId ?? hoveredId;
  const connectorAnchorTop = connectorId !== null ? layout.anchorTops.get(connectorId) : undefined;
  const connectorCardTop = connectorId !== null ? layout.tops.get(connectorId) : undefined;
  const connectorIsActive = connectorId !== null && connectorId === activeCommentId;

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
      className="absolute inset-x-0 top-0"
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
              sent={sentCommentIds.includes(comment.id)}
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
    </div>
  );
}
