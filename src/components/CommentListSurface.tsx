import { useState, useRef, useEffect, type ReactNode } from 'react';
import type { CommentStatus, MdComment } from '../types';
import type { DraftView } from '../hooks/useDraftSession';
import type { CommentFocusOrigin } from '../hooks/useComments';
import { anchorSearchText, getEffectiveStatus } from '../types';
import type { SidebarCommentEditorState } from '../lib/comment-editor-state';
import { ThreadOrDecisionCard } from './ThreadCard';
import { useSurfaceCardEditor } from '../contexts/CardDraftsContext';
import { useSettings } from '../contexts/SettingsContext';
import { ConfirmDialog } from './ConfirmDialog';
import { DraftCard } from './DraftCard';
import { deleteAllMessage } from '../lib/delete-all-copy';
import type { GivenMark } from '../lib/handed-off';

export interface SidebarContextMenuInfo {
  commentId: string;
  x: number;
  y: number;
}

export interface SidebarCommentFocusRequest {
  commentId: string;
  token: number;
  origin?: CommentFocusOrigin;
}

interface Props {
  comments: MdComment[];
  activeCommentId: string | null;
  missingAnchors: Set<string>;
  /** Open comments an authoritative highlight pass tried to paint and could not
   * find in the render: anchored to text the file has but the render dropped.
   * Kept OUT of "Needs re-anchoring": that section means the anchor is
   * genuinely wrong and needs a human to fix it, and there is nothing to fix
   * here. Instead these render the quiet "Not shown" badge alongside the
   * ordinary anchored comments (see ThreadCard's anchorHidden). Optional so a
   * caller with nothing to report can omit it. */
  unpaintedAnchors?: ReadonlySet<string>;
  onActivate: (id: string) => void;
  onResolve?: (id: string) => void;
  onUnresolve?: (id: string) => void;
  onDelete: (id: string) => void;
  onEdit: (id: string, newText: string) => void;
  onReply: (id: string, text: string) => void;
  onEditReply: (commentId: string, replyId: string, newText: string) => void;
  onDeleteReply: (commentId: string, replyId: string) => void;
  onBulkDelete: () => void;
  onBulkResolve?: () => void;
  onBulkDeleteResolved?: () => void;
  onContextMenu?: (info: SidebarContextMenuInfo) => void;
  requestedEditor?: SidebarCommentEditorState;
  requestedFocus?: SidebarCommentFocusRequest | null;
  onFocusHandled?: () => void;
  /** How each comment that went to an agent got there. */
  givenMarks?: ReadonlyMap<string, GivenMark>;
  answeredCommentIds?: ReadonlySet<string>;
  selectionText?: string | null;
  selectionOffset?: number | null;
  onReanchorToSelection?: (commentId: string, newAnchor: string, hintOffset?: number) => void;
  /** Decision markers only: open Focus on the card's decision. */
  onOpenFocus?: (commentId: string) => void;
  /**
   * The file's unsent drafts, for the Drafts section above the comments. One
   * waiting on its save is not listed: its comment already is.
   */
  draftViews?: DraftView[];
  draftMaxLength?: number;
  /** Resuming a draft switches to the rendered view first (raw view or diff). */
  draftResumeInRendered?: boolean;
  onDraftResume?: (id: string) => void;
  onDraftPost?: (id: string) => void;
  onDraftDiscard?: (id: string) => void;
  onDraftSelectNewText?: (id: string) => void;
  onDraftCancelRetarget?: () => void;
  /**
   * The file's unsent drafts that Delete all takes with it, the one typed in
   * the open comment box included. Defaults to the listed drafts.
   */
  fileDraftCount?: number;
  /** More saved drafts may still arrive: see deleteAllMessage. */
  draftsLoading?: boolean;
  /** The open file: a confirm opened for one file never deletes another's. */
  filePath?: string | null;
  /** Comes after the comments whatever the filter and search show (ElsewhereInReview). */
  after?: ReactNode;
}

const NO_DRAFTS: DraftView[] = [];
const noop = () => {};

type FilterMode = 'all' | 'open' | 'resolved';

/**
 * Whether a comment survives the list's search box. One definition for the
 * three places that ask: the rendered list, the activation widen, and the
 * focus-request widen. They disagreed before, which is how a focus request
 * came to throw away a search that was not hiding anything.
 */
function matchesSearch(c: MdComment, search: string): boolean {
  if (!search) return true;
  const q = search.toLowerCase();
  return (
    c.text.toLowerCase().includes(q) ||
    anchorSearchText(c).includes(q) ||
    c.author.toLowerCase().includes(q) ||
    (c.replies?.some((r) => r.text.toLowerCase().includes(q)) ?? false)
  );
}

/**
 * The filter to widen to so a comment of `status` becomes visible, or null
 * when the current filter already shows it. Resolved widens to All rather
 * than Resolved: the reviewer asked to see one settled thread, not to hide
 * every open one.
 */
function widenedFilter(filter: FilterMode, status: CommentStatus): FilterMode | null {
  if (filter === 'all' || filter === status) return null;
  return status === 'open' ? 'open' : 'all';
}

const footerButtonClass =
  'h-6 px-1.5 rounded-md text-xs font-medium text-content-secondary hover:text-content hover:bg-tint transition-colors whitespace-nowrap';

export function CommentListSurface({
  comments,
  activeCommentId,
  missingAnchors,
  unpaintedAnchors,
  onActivate,
  onResolve,
  onUnresolve,
  onDelete,
  onEdit,
  onReply,
  onEditReply,
  onDeleteReply,
  onBulkDelete,
  onBulkResolve,
  onBulkDeleteResolved,
  onContextMenu: onCtxMenu,
  requestedEditor,
  requestedFocus,
  onFocusHandled,
  givenMarks,
  answeredCommentIds,
  selectionText,
  selectionOffset,
  onReanchorToSelection,
  onOpenFocus,
  draftViews = NO_DRAFTS,
  draftMaxLength,
  draftResumeInRendered = false,
  onDraftResume = noop,
  onDraftPost = noop,
  onDraftDiscard = noop,
  onDraftSelectNewText = noop,
  onDraftCancelRetarget = noop,
  fileDraftCount,
  draftsLoading,
  filePath = null,
  after,
}: Props) {
  const activeRef = useRef<HTMLDivElement>(null);
  const commentRefs = useRef(new Map<string, HTMLDivElement>());
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [activeEditor, setActiveEditor] = useSurfaceCardEditor(requestedEditor, comments);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const deletableDrafts = fileDraftCount ?? draftViews.filter((v) => !v.waitingForSave).length;
  // The delete-all confirmation closes when the file changes under it (the
  // reader switched files by keyboard with the dialog up), so it never
  // deletes another file's comments, and when nothing is left to delete.
  useEffect(() => {
    setConfirmDeleteAll(false);
  }, [filePath]);
  useEffect(() => {
    if (comments.length === 0 && deletableDrafts === 0) setConfirmDeleteAll(false);
  }, [comments.length, deletableDrafts]);
  // The comments it was opened for: once none of them is listed (another
  // file's list, or an agent rewrote them all), the confirm is out of date.
  const confirmIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const ids = confirmIdsRef.current;
    if (!confirmDeleteAll || ids.size === 0) return;
    if (!comments.some((c) => ids.has(c.id))) setConfirmDeleteAll(false);
  }, [comments, confirmDeleteAll]);
  const { settings } = useSettings();
  const resolveEnabled = settings.enableResolve;
  const resolvedCount = comments.filter((c) => getEffectiveStatus(c) === 'resolved').length;
  const openCount = comments.length - resolvedCount;
  // The Open/Resolved split. Always there in resolve mode; with the workflow
  // off, only while the file carries a resolved marker (#159), which is
  // finished there too and belongs apart from the open ones.
  const showStatus = resolveEnabled || resolvedCount > 0;

  // A filter the tabs no longer offer would hide cards with no way back, e.g.
  // Resolved left selected after reopening the last resolved comment with the
  // workflow off.
  useEffect(() => {
    if (!showStatus && filter !== 'all') setFilter('all');
  }, [showStatus, filter]);

  // Keep a card visible by scrolling ONLY the list's own overflow container.
  // scrollIntoView walks every scrollable ancestor; the rail-hosted surface
  // shares the document's scroll container, so scrollIntoView here aborted
  // the in-flight smooth scroll to the card's anchor (the card is already
  // visible in the pinned rail, making the net document scroll zero).
  // At once, not gliding: the drawer or rail can close mid-glide, which
  // leaves WebKit animating the removed list for good (#432).
  const scrollCardIntoList = (node: HTMLElement) => {
    const list = node.closest('[data-comment-list-scroll]') as HTMLElement | null;
    if (!list) return;
    const listRect = list.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();
    if (nodeRect.top < listRect.top) {
      list.scrollTo({ top: list.scrollTop + nodeRect.top - listRect.top - 8 });
    } else if (nodeRect.bottom > listRect.bottom) {
      list.scrollTo({ top: list.scrollTop + nodeRect.bottom - listRect.bottom + 8 });
    }
  };

  // Scroll to active comment
  useEffect(() => {
    if (activeCommentId && activeRef.current) {
      scrollCardIntoList(activeRef.current);
    }
  }, [activeCommentId]);

  useEffect(() => {
    if (!requestedFocus) return;

    const target = comments.find((c) => c.id === requestedFocus.commentId);

    // Clear the search only when the search is what hides the card. Every
    // highlight click and density tick routes a focus request through here
    // now, so an unconditional clear threw away a reviewer's search on a
    // click that was already showing them the card they asked for.
    if (search && !(target && matchesSearch(target, search))) {
      setSearch('');
      return;
    }

    // Widen toward the requested comment's own status, not toward a fixed
    // filter. Both halves of the filter can hide a card: Open hides a resolved
    // comment whose trace was just clicked, and Resolved hides an open one.
    // Picking a destination without reading the status gets the second case
    // right and the first case backwards. A request naming a comment that no
    // longer exists widens nothing: there is no status to widen toward, and
    // guessing "open" used to yank the reviewer off the Resolved filter for a
    // card that was never going to appear.
    if (showStatus && target) {
      const widened = widenedFilter(filter, getEffectiveStatus(target));
      if (widened) {
        setFilter(widened);
        return;
      }
    }

    const node = commentRefs.current.get(requestedFocus.commentId);
    if (!node) return;

    // Scroll always; take DOM focus only when the reviewer asked to go to the
    // card. A click on a highlight in the prose is a request to SEE it, and
    // the card is right there beside the text once scrolled; pulling focus
    // out of the document for it means the next space or PageDown scrolls
    // the rail, Tab walks the cards, and a screen reader is lifted out of the
    // sentence being read. Requests that named the card (see
    // CommentFocusOrigin) still land on it.
    const takesFocus =
      requestedFocus.origin !== 'highlight' && requestedFocus.origin !== 'card-post';

    scrollCardIntoList(node);
    requestAnimationFrame(() => {
      if (takesFocus) node.focus({ preventScroll: true });
      onFocusHandled?.();
    });
  }, [requestedFocus, showStatus, filter, search, comments, onFocusHandled]);

  // Activating a comment the current filter or search hides widens the view
  // so its card is visible. Clicking a highlight means "show me this
  // comment"; track the previous active id so this only fires on a genuine
  // activation change, not when the user changes the filter while a comment
  // happens to be active.
  const prevActiveRef = useRef<string | null>(activeCommentId);
  useEffect(() => {
    if (prevActiveRef.current === activeCommentId) return;
    prevActiveRef.current = activeCommentId;
    if (!activeCommentId) return;
    const c = comments.find((x) => x.id === activeCommentId);
    if (!c) return;
    const widened = showStatus ? widenedFilter(filter, getEffectiveStatus(c)) : null;
    if (!matchesSearch(c, search)) setSearch('');
    if (widened) setFilter(widened);
  }, [activeCommentId, comments, filter, search, showStatus]);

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

  // Remove mode has no resolved state, so a comment that survived a round
  // carrying an agent's reply is the only "this one is done" signal there is.
  // Without a count the reader has to open every card to find them.
  // Counted in both modes, and excluding resolved comments, which are already
  // finished. Resolve mode buckets an answered-but-open question under "open",
  // where it is indistinguishable from one nobody has addressed.
  // The resolved exclusion matches the card's (CommentCard's `isResolved`),
  // which holds in either mode, so the total always equals the pills on screen.
  const answeredCount = answeredCommentIds
    ? comments.filter((c) => answeredCommentIds.has(c.id) && getEffectiveStatus(c) !== 'resolved')
        .length
    : 0;

  // Filter and search
  const filtered = comments.filter((c) => {
    // Status filter (only while the tabs are offered)
    if (showStatus) {
      const status = getEffectiveStatus(c);
      if (filter === 'open' && status !== 'open') return false;
      if (filter === 'resolved' && status !== 'resolved') return false;
    }

    // Text search
    return matchesSearch(c, search);
  });

  // Sort: open first, then resolved. All comments (including agent-ask
  // comments) render in natural document order within each group.
  const activeCommentsAll = filtered.filter((c) => getEffectiveStatus(c) !== 'resolved');
  // Unpainted comments stay OUT of this bucket on purpose: the anchor itself
  // is fine, the render just does not show it, and "Needs re-anchoring" would
  // tell the reader to go fix something that isn't broken.
  const orphanActiveComments = activeCommentsAll.filter((c) => missingAnchors.has(c.id));
  const activeComments = activeCommentsAll.filter((c) => !missingAnchors.has(c.id));
  const resolvedComments = filtered.filter((c) => getEffectiveStatus(c) === 'resolved');

  // A draft waiting on its save is left out: its comment is listed below,
  // and the heading counts exactly the rows shown.
  const listedDrafts = draftViews.filter((v) => !v.waitingForSave);

  if (comments.length === 0 && listedDrafts.length === 0) {
    return (
      <div data-comment-list-scroll className="flex flex-col h-full overflow-y-auto px-3 pb-3">
        <div className="flex-1 flex flex-col items-center justify-center text-content-muted px-3 py-6">
          <svg
            className="w-12 h-12 mb-3 text-content-faint"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={1.5}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M7.5 8.25h9m-9 3H12m-9.75 1.51c0 1.6 1.123 2.994 2.707 3.227 1.129.166 2.27.293 3.423.379.35.026.67.21.865.501L12 21l2.755-4.133a1.14 1.14 0 01.865-.501 48.172 48.172 0 003.423-.379c1.584-.233 2.707-1.626 2.707-3.228V6.741c0-1.602-1.123-2.995-2.707-3.228A48.394 48.394 0 0012 3c-2.392 0-4.744.175-7.043.513C3.373 3.746 2.25 5.14 2.25 6.741v6.018z"
            />
          </svg>
          <p className="text-sm font-medium text-content-secondary mb-1">No comments yet</p>
          <p className="text-xs text-center leading-relaxed">
            Select text in the document to add your first comment
          </p>
        </div>
        {after}
      </div>
    );
  }

  // Unsent drafts: their own section, outside the status filter and the
  // search, which are about posted comments.
  const draftSection =
    listedDrafts.length > 0 ? (
      <>
        <div className="flex items-center gap-2 pb-1">
          <div className="h-px flex-1 bg-border-subtle" />
          <span className="text-xs text-content-muted font-medium">
            Drafts ({listedDrafts.length})
          </span>
          <div className="h-px flex-1 bg-border-subtle" />
        </div>
        {listedDrafts.map((view) => (
          <DraftCard
            key={view.draft.id}
            view={view}
            quote={view.draft.selection.text}
            // No highlight beside a list row to show what it is about.
            showQuote
            maxLength={draftMaxLength}
            resumeInRendered={draftResumeInRendered}
            onResume={onDraftResume}
            onPost={onDraftPost}
            onDiscard={onDraftDiscard}
            onSelectNewText={onDraftSelectNewText}
            onCancelRetarget={onDraftCancelRetarget}
          />
        ))}
        <div className="h-2" />
      </>
    ) : null;

  const FILTER_TABS: { key: FilterMode; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'open', label: 'Open' },
    { key: 'resolved', label: 'Resolved' },
  ];

  return (
    <div className="flex flex-col h-full">
      {/* Filters and search share one row (crit round 2, chrome density) */}
      <div className="px-3 pt-3 pb-2 flex items-center gap-2">
        {showStatus && (
          <div className="flex gap-1 shrink-0">
            {FILTER_TABS.map(({ key, label }) => {
              const count =
                key === 'all' ? comments.length : key === 'open' ? openCount : resolvedCount;
              return (
                <button
                  key={key}
                  onClick={() => setFilter(key)}
                  className={`text-[10px] px-2 py-1 rounded-md font-medium transition-colors ${
                    filter === key
                      ? 'bg-primary-bg-strong text-primary-text'
                      : 'text-content-secondary hover:bg-tint'
                  }`}
                >
                  {label}
                  {count > 0 && (
                    <span
                      className={`ml-1 ${filter === key ? 'text-primary-text' : 'text-content-muted'}`}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search"
          className="flex-1 min-w-0 text-xs border border-border-subtle rounded-md px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent placeholder:text-content-muted bg-surface text-content"
        />
      </div>

      {/* Comment list */}
      <div data-comment-list-scroll className="flex-1 overflow-y-auto px-3 pb-3 space-y-2">
        {draftSection}
        {orphanActiveComments.length > 0 && (
          <>
            <div className="flex items-center gap-2 pb-1">
              <div className="h-px flex-1 bg-border-subtle" />
              <span
                className="text-xs font-semibold text-danger-text"
                title="Comments whose anchor text can no longer be found in the document"
              >
                Needs re-anchoring ({orphanActiveComments.length})
              </span>
              <div className="h-px flex-1 bg-border-subtle" />
            </div>
            {orphanActiveComments.map((comment) => (
              <ThreadOrDecisionCard
                key={comment.id}
                thread={comment}
                active={comment.id === activeCommentId}
                divRef={(node) => {
                  if (node) {
                    commentRefs.current.set(comment.id, node);
                  } else {
                    commentRefs.current.delete(comment.id);
                  }
                  if (comment.id === activeCommentId) {
                    activeRef.current = node;
                  }
                }}
                anchorMissing
                showAnchorContext
                selectionText={selectionText ?? null}
                selectionOffset={selectionOffset ?? null}
                onReanchorToSelection={onReanchorToSelection}
                given={givenMarks?.get(comment.id)}
                answered={answeredCommentIds?.has(comment.id) ?? false}
                onSelect={onActivate}
                onResolve={resolveEnabled ? onResolve : undefined}
                onUnresolve={onUnresolve}
                onDelete={onDelete}
                onEdit={onEdit}
                onReply={onReply}
                onEditReply={onEditReply}
                onDeleteReply={onDeleteReply}
                editor={activeEditor}
                onRequestCommentEdit={openCommentEdit}
                onRequestReplyCompose={openReplyCompose}
                onRequestReplyEdit={openReplyEdit}
                onCloseEditor={closeEditor}
                onContextMenu={
                  onCtxMenu ? (id, x, y) => onCtxMenu({ commentId: id, x, y }) : undefined
                }
                onOpenFocus={onOpenFocus}
              />
            ))}
            <div className="h-2" />
          </>
        )}
        {activeComments.map((comment) => (
          <ThreadOrDecisionCard
            key={comment.id}
            thread={comment}
            active={comment.id === activeCommentId}
            divRef={(node) => {
              if (node) {
                commentRefs.current.set(comment.id, node);
              } else {
                commentRefs.current.delete(comment.id);
              }
              if (comment.id === activeCommentId) {
                activeRef.current = node;
              }
            }}
            anchorMissing={missingAnchors.has(comment.id)}
            anchorHidden={unpaintedAnchors?.has(comment.id) ?? false}
            onReanchorToSelection={onReanchorToSelection}
            given={givenMarks?.get(comment.id)}
            answered={answeredCommentIds?.has(comment.id) ?? false}
            onSelect={onActivate}
            onResolve={resolveEnabled ? onResolve : undefined}
            onUnresolve={onUnresolve}
            onDelete={onDelete}
            onEdit={onEdit}
            onReply={onReply}
            onEditReply={onEditReply}
            onDeleteReply={onDeleteReply}
            editor={activeEditor}
            onRequestCommentEdit={openCommentEdit}
            onRequestReplyCompose={openReplyCompose}
            onRequestReplyEdit={openReplyEdit}
            onCloseEditor={closeEditor}
            onContextMenu={onCtxMenu ? (id, x, y) => onCtxMenu({ commentId: id, x, y }) : undefined}
            onOpenFocus={onOpenFocus}
          />
        ))}

        {resolvedComments.length > 0 && filter !== 'resolved' && (
          <div className="flex items-center gap-2 pt-3 pb-1">
            <div className="h-px flex-1 bg-border-subtle" />
            <span className="text-xs text-content-muted font-medium">
              Resolved ({resolvedComments.length})
            </span>
            <div className="h-px flex-1 bg-border-subtle" />
          </div>
        )}
        {resolvedComments.map((comment) => (
          <ThreadOrDecisionCard
            key={comment.id}
            thread={comment}
            active={comment.id === activeCommentId}
            divRef={(node) => {
              if (node) {
                commentRefs.current.set(comment.id, node);
              } else {
                commentRefs.current.delete(comment.id);
              }
              if (comment.id === activeCommentId) {
                activeRef.current = node;
              }
            }}
            anchorMissing={missingAnchors.has(comment.id)}
            anchorHidden={unpaintedAnchors?.has(comment.id) ?? false}
            onReanchorToSelection={onReanchorToSelection}
            given={givenMarks?.get(comment.id)}
            answered={answeredCommentIds?.has(comment.id) ?? false}
            onSelect={onActivate}
            onResolve={resolveEnabled ? onResolve : undefined}
            onUnresolve={onUnresolve}
            onDelete={onDelete}
            onEdit={onEdit}
            onReply={onReply}
            onEditReply={onEditReply}
            onDeleteReply={onDeleteReply}
            editor={activeEditor}
            onRequestCommentEdit={openCommentEdit}
            onRequestReplyCompose={openReplyCompose}
            onRequestReplyEdit={openReplyEdit}
            onCloseEditor={closeEditor}
            onContextMenu={onCtxMenu ? (id, x, y) => onCtxMenu({ commentId: id, x, y }) : undefined}
            onOpenFocus={onOpenFocus}
          />
        ))}

        {comments.length > 0 && filtered.length === 0 && (
          <div className="text-center py-6">
            <p className="text-xs text-content-muted">
              {search ? 'No comments match your search' : 'No comments in this category'}
            </p>
          </div>
        )}
        {after}
      </div>

      {/* Footer: the summary, then the bulk actions as quiet text buttons on
          one line, so it reads as part of the panel rather than a box. */}
      <div className="mx-3 border-t border-border-subtle h-9 shrink-0 flex items-center gap-0.5 [&>button:last-child]:-mr-1.5">
        <span className="mr-auto text-xs text-content-muted whitespace-nowrap">
          {showStatus ? (
            <>
              {openCount} open
              {answeredCount > 0 && <> ({answeredCount} answered)</>}
              {' \u00b7 '}
              {resolvedCount} resolved
            </>
          ) : (
            <>
              {comments.length} comment{comments.length !== 1 ? 's' : ''}
              {answeredCount > 0 && <> ({answeredCount} answered)</>}
            </>
          )}
        </span>
        {resolveEnabled && openCount > 0 && onBulkResolve && (
          <button
            type="button"
            className={footerButtonClass}
            onClick={(e) => {
              e.stopPropagation();
              onBulkResolve();
            }}
            title="Resolve all open comments"
          >
            Resolve All
          </button>
        )}
        {/* Clear Resolved in either mode: with the workflow off it shows
            once the file carries a resolved marker (#159). */}
        {resolvedCount > 0 && onBulkDeleteResolved && (
          <button
            type="button"
            className={footerButtonClass}
            onClick={(e) => {
              e.stopPropagation();
              onBulkDeleteResolved();
            }}
            title="Delete all resolved comments"
          >
            Clear Resolved
          </button>
        )}
        {!resolveEnabled && (comments.length > 0 || deletableDrafts > 0) && (
          <button
            type="button"
            className={`${footerButtonClass} hover:text-danger`}
            onClick={(e) => {
              e.stopPropagation();
              confirmIdsRef.current = new Set(comments.map((c) => c.id));
              setConfirmDeleteAll(true);
            }}
            title="Delete all comments"
          >
            Delete All
          </button>
        )}
      </div>

      <ConfirmDialog
        open={confirmDeleteAll}
        title="Delete all comments"
        message={deleteAllMessage(deletableDrafts, draftsLoading)}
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
