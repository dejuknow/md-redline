import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { CommentDraft, SelectionInfo } from '../types';
import type { DraftStore } from './useDraftStore';
import type { SaveState } from './useTabs';
import {
  draftPostBlocker,
  draftStaleReason,
  hashDocKey,
  isMeaningfulDraftText,
  liveDrafts,
  newDraftIds,
  samePassage,
  type DraftSelection,
  type DraftStaleReason,
  type StoredDraft,
} from '../lib/comment-drafts';

export interface DraftView {
  draft: StoredDraft;
  /** Why it cannot be posted on the file as it reads now, or null. */
  stale: DraftStaleReason | null;
  /** Open in the composer; its card stays hidden meanwhile. */
  editing: boolean;
  /** The reader is selecting the text it should move to. */
  retargeting: boolean;
  /**
   * Its comment is already in the tab's content and has not reached the file:
   * a post whose save failed, or one in a tab closed and reopened mid-post.
   * Resume and Post stay off until a save of the tab lands, which removes it.
   */
  waitingForSave: boolean;
}

export interface DraftSession {
  /**
   * The active file's drafts. Posted ones are left out, and so is one whose
   * post is still being saved; one whose save failed stays, flagged
   * `waitingForSave`. The one open in the composer is in it, flagged `editing`.
   */
  views: DraftView[];
  /**
   * The active file's unsent drafts, as the comments button counts them:
   * every view except one waiting on its save (its comment is already in the
   * content and counts as a comment), the one open in the composer included
   * while the composer holds text. The `Drafts (N)` heading counts its own
   * rows instead.
   */
  draftCount: number;
  /** The active file's saved drafts are not in yet: Delete all takes those too. */
  draftsLoading: boolean;
  editingId: string | null;
  /** The draft waiting for the reader's next selection, or null. */
  retargetId: string | null;
  /**
   * The composer holds text worth keeping. False once it is emptied, so its
   * way out reads Cancel again, though the record keeps the last text until
   * it closes.
   */
  composerHasText: boolean;
  /** The composer's key: a change mounts it afresh. */
  formKey: number;
  /** What the composer opens on, for a draft resumed into it. */
  initialDraft: { text: string; prefillPristine: boolean; failed: boolean } | null;
  /**
   * The composer's onDraftChange, tagged with the formKey it was rendered
   * under. Reports from an older form are ignored.
   */
  onComposerChange(formKey: number, d: CommentDraft): void;
  /** For useSelection: keeps the composer's draft and lets the new selection in. */
  replaceLocked(next: SelectionInfo): boolean;
  /**
   * An edit elsewhere moved the committed selection `from` to `to`, on the
   * markdown `doc` (useCommentDrafts). Call once `to` is committed, before
   * the render that shows it.
   */
  selectionMoved(from: SelectionInfo, to: SelectionInfo, doc: string): void;
  /** The composer's onSetAside (Escape with typed text). */
  setAside(): void;
  /** The composer's onCancel: keeps a draft with text, deletes one emptied. */
  cancelEmpty(): void;
  /** Opens a draft in the composer; a stale one starts retargeting instead. */
  resume(id: string): void;
  startRetarget(id: string): void;
  cancelRetarget(): void;
  /** Posts a draft as a comment. False when it cannot be posted now. */
  post(id: string): boolean;
  /**
   * The composer's Comment, with what it shows at that moment. Posts through
   * the composer's draft record, made now if the composer has not reported
   * its text yet (or held only an untouched template), so a post the file
   * refuses still has a draft to come back as. The one way the composer
   * posts: the comment's id, or false when it cannot post now, a form already
   * replaced included.
   */
  submitComposer(key: number, d: CommentDraft): string | false;
  discard(id: string): void;
  /**
   * Delete all: every draft on the open file goes, with no undo, and the
   * comment box closes.
   */
  discardAll(): void;
  /**
   * The file was renamed (the store moved its drafts already): a draft
   * remembered for it is now remembered for `to`, and an open composer stays
   * open, since the reader has not left the file.
   */
  renameFile(from: string, to: string): void;
  /**
   * The file was renamed but its drafts stayed with the old name (the
   * server could not move them). Call before the surface switches to the new
   * name: an open composer is set aside under `file`, as leaving the file
   * does, and nothing follows the rename.
   */
  setAsideFile(file: string): void;
  /** The file was moved to the Trash: nothing is remembered for it any more. */
  forgetFile(path: string): void;
}

export interface DraftSessionParams {
  /** The active file. */
  file: string | null;
  /**
   * The active file is loaded and showing in the rendered view (the diff
   * overlay included), so the composer can show.
   */
  rendered: boolean;
  store: DraftStore;
  author: string;
  maxLength: number;
  /** The fingerprint of the file as on screen now. */
  docHash: string;
  /** The rendered view showing the file is the diff overlay. */
  underDiff: boolean;
  /**
   * The markdown the committed selection was made on (useCommentDrafts).
   * Non-null only once it has been recorded for the selection committed now.
   */
  selectionDoc: string | null;
  /** The committed selection was made in the diff overlay. */
  selectionUnderDiff?: boolean | null;
  /** The committed selection, from useSelection. */
  selection: SelectionInfo | null;
  /** Comment ids in the active file as saved on disk. */
  commentIds: ReadonlySet<string>;
  /** Comment ids in the tab's current, possibly unsaved, content. */
  inMemoryCommentIds: ReadonlySet<string>;
  /**
   * The same for any open tab, active or not: a post's save can land after
   * the reader has switched to another file.
   */
  contentCommentIdsFor(file: string): ReadonlySet<string>;
  /** Changes after every highlight pass the viewer paints. */
  highlightPaintTick: number;
  /** Commits a selection and locks it. */
  adoptSelection(info: SelectionInfo): void;
  /** The selection `info` widened, when the next press of its multi-click committed it (useSelection). */
  widenedFrom(info: SelectionInfo): SelectionInfo | null;
  clearSelection(): void;
  /** Where a draft's mark is painted, or null. */
  rectFor(draftId: string): DOMRect | null;
  /** Scrolls a draft's mark into view when it is offscreen, at once. */
  revealDraft(draftId: string): void;
  /**
   * `fromCard` is a post made from a card rather than the composer: it must
   * leave an open composer and its selection alone, and a failure is reported
   * as the draft staying in the margin.
   */
  addComment(
    sel: DraftSelection,
    text: string,
    commentId: string,
    opts: { fromCard: boolean },
  ): boolean;
  getSaveState(path: string): SaveState;
  /** Settles once none of `paths` has a write in flight or due. */
  whenSaved(paths: readonly string[]): Promise<void>;
  /** getSaveState reports 'saved' for a closed tab, so it is trusted only while the tab is open. */
  isTabOpen(path: string): boolean;
  /** The fingerprint of the source a post would be written into. */
  sourceDocHash(): string;
  /** Leaves the raw view and the diff overlay. */
  showRenderedView(): void;
  /** An overlay owns Escape (#100). */
  escapeOwnedElsewhere: RefObject<() => boolean>;
  /**
   * Told of every draft the reader deletes, with the record as it was: a
   * Discard, or a composer closed after its text was emptied or replaced by
   * an untouched template. The place to offer undo.
   */
  onDiscard?(removed: StoredDraft): void;
}

/** Waits on the save queue at most this often for one post. */
const MAX_SAVE_WAITS = 20;

function toDraftSelection(s: SelectionInfo | DraftSelection): DraftSelection {
  return {
    text: s.text,
    contextBefore: s.contextBefore,
    contextAfter: s.contextAfter,
    offset: s.offset,
  };
}

/** A stored draft as upsert takes it: the store assigns rev and updatedAt. */
function fields(d: StoredDraft): Omit<StoredDraft, 'rev' | 'updatedAt'> {
  return {
    id: d.id,
    commentId: d.commentId,
    file: d.file,
    author: d.author,
    text: d.text,
    prefillPristine: d.prefillPristine,
    failed: d.failed,
    selection: d.selection,
    underDiff: d.underDiff,
    docHash: d.docHash,
    createdAt: d.createdAt,
  };
}

/**
 * Binds the one floating composer to at most one stored draft at a time.
 *
 * A composer's text becomes a draft record on its first meaningful text, and
 * every change after is written to it. A new selection, Escape, Cancel, a
 * tab switch or the raw view keep the draft and close the composer; the
 * draft is then a card, and resuming it opens the composer on its text at its
 * passage. Posting goes through the same checks from the card and from the
 * composer, and the record is removed only once the save carrying the
 * comment has landed.
 */
export function useDraftSession(p: DraftSessionParams): DraftSession {
  const pRef = useRef(p);
  pRef.current = p;

  const [formKey, setFormKey] = useState(0);
  const formKeyRef = useRef(0);
  const [editingId, setEditingIdState] = useState<string | null>(null);
  const editingIdRef = useRef<string | null>(null);
  const [initialDraft, setInitialDraft] = useState<DraftSession['initialDraft']>(null);
  const [retargetId, setRetargetIdState] = useState<string | null>(null);
  const retargetIdRef = useRef<string | null>(null);
  // The selection on screen when retargeting began, which is not the target.
  const retargetFromRef = useRef<SelectionInfo | null>(null);
  // Retargeting began outside the rendered view and switched to it: the
  // switch must not end it.
  const retargetOutsideRef = useRef(false);
  // Posts waiting on their save, in session memory only.
  const [posting, setPosting] = useState<ReadonlySet<string>>(() => new Set());
  const postingRef = useRef(new Set<string>());
  // A draft to resume once the rendered view has painted.
  const pendingResumeRef = useRef<string | null>(null);
  // What the mounted composer last reported, and the selection its draft is on.
  const composerRef = useRef<CommentDraft | null>(null);
  const boundRef = useRef<SelectionInfo | null>(null);
  // The text of the composer's draft when it was opened or last recorded. The
  // record can go while the composer is open: posted, discarded or reworded in
  // another window. These words are then not typed here, and are not kept again.
  const recordedTextRef = useRef<string | null>(null);
  // The draft open in the composer when its file left the rendered view.
  const editingByFileRef = useRef(new Map<string, string>());
  // Where each draft's composer last was, for a mark that has not painted.
  const lastRectRef = useRef(new Map<string, DOMRect>());
  // The composer holds meaningful text. State, but set only when it flips, so
  // a keystroke does not re-render.
  const [composerHasText, setComposerHasTextState] = useState(false);
  const composerHasTextRef = useRef(false);

  const actions = useMemo(() => {
    const setEditing = (id: string | null) => {
      editingIdRef.current = id;
      setEditingIdState(id);
    };
    const setRetarget = (id: string | null) => {
      if (id === null) retargetOutsideRef.current = false;
      retargetIdRef.current = id;
      setRetargetIdState(id);
    };
    const bumpFormKey = () => {
      formKeyRef.current += 1;
      setFormKey(formKeyRef.current);
    };
    const setComposerHasText = (on: boolean) => {
      if (composerHasTextRef.current === on) return;
      composerHasTextRef.current = on;
      setComposerHasTextState(on);
    };
    const setPostingFor = (id: string, on: boolean) => {
      if (on) postingRef.current.add(id);
      else postingRef.current.delete(id);
      setPosting(new Set(postingRef.current));
    };

    const createDraft = (d: CommentDraft, immediate: boolean): StoredDraft | null => {
      const {
        file,
        rendered,
        store,
        author,
        selectionDoc,
        docHash,
        selectionUnderDiff,
        underDiff,
      } = pRef.current;
      if (!file || !rendered) return null;
      const ids = newDraftIds();
      return store.upsert(
        {
          id: ids.id,
          commentId: ids.commentId,
          file,
          author,
          text: d.text,
          prefillPristine: d.prefillPristine,
          failed: !!d.failed,
          selection: toDraftSelection(d.selection),
          underDiff: selectionUnderDiff ?? underDiff,
          docHash: selectionDoc !== null ? hashDocKey(selectionDoc) : docHash,
          createdAt: Date.now(),
        },
        { immediate },
      );
    };

    /**
     * Writes what the composer holds now, before it goes: a draft with text is
     * stored at once, one emptied is deleted, and a fresh composer with text
     * not yet recorded gets its record.
     */
    const keepComposer = () => {
      const { store } = pRef.current;
      const id = editingIdRef.current;
      const d = composerRef.current;
      const rec = id ? store.get(id) : undefined;
      const sel = boundRef.current ?? d?.selection ?? null;
      if (rec) {
        if (sel) lastRectRef.current.set(rec.id, sel.rect);
        const text = d?.text ?? rec.text;
        const prefillPristine = d?.prefillPristine ?? rec.prefillPristine;
        const failed = d ? !!d.failed : rec.failed;
        // Emptied, or replaced by a template left untouched: nothing to keep in
        // the composer, but the record still holds the last typed text, so it
        // goes the way a Discard goes, undo included.
        if (!isMeaningfulDraftText(text, prefillPristine)) discardDraft(rec.id, false);
        else store.upsert({ ...fields(rec), text, prefillPristine, failed }, { immediate: true });
        return;
      }
      if (id !== null && d?.text === recordedTextRef.current) return;
      if (d && isMeaningfulDraftText(d.text, d.prefillPristine)) {
        const created = createDraft(d, true);
        if (created) lastRectRef.current.set(created.id, d.selection.rect);
      }
    };

    /** The composer is closing or remounting: nothing is bound to it. */
    const resetComposer = () => {
      composerRef.current = null;
      boundRef.current = null;
      recordedTextRef.current = null;
      setComposerHasText(false);
      setEditing(null);
      setInitialDraft(null);
      bumpFormKey();
    };

    /** Opens the composer on a draft at its passage. */
    const open = (d: StoredDraft) => {
      const { rectFor, adoptSelection } = pRef.current;
      const rect = rectFor(d.id) ?? lastRectRef.current.get(d.id) ?? new DOMRect(0, 0, 0, 0);
      const info: SelectionInfo = { ...toDraftSelection(d.selection), rect };
      adoptSelection(info);
      composerRef.current = null;
      boundRef.current = info;
      recordedTextRef.current = d.text;
      setComposerHasText(isMeaningfulDraftText(d.text, d.prefillPristine));
      setEditing(d.id);
      setInitialDraft({ text: d.text, prefillPristine: d.prefillPristine, failed: d.failed });
      bumpFormKey();
    };

    const forget = (id: string) => {
      if (pendingResumeRef.current === id) pendingResumeRef.current = null;
      for (const [file, remembered] of editingByFileRef.current) {
        if (remembered === id) editingByFileRef.current.delete(file);
      }
    };

    /** The composer's draft is kept and the composer goes. */
    const closeComposer = () => {
      keepComposer();
      resetComposer();
    };

    const startRetarget = (id: string) => {
      const cur = pRef.current;
      const d = cur.store.get(id);
      if (!d || d.file !== cur.file) return;
      if (editingIdRef.current !== null || composerRef.current !== null) closeComposer();
      pendingResumeRef.current = null;
      cur.clearSelection();
      retargetFromRef.current = cur.selection;
      setRetarget(id);
      // A selection can only be made in the rendered view.
      if (!cur.rendered) {
        retargetOutsideRef.current = true;
        cur.showRenderedView();
      }
    };

    const resume = (id: string) => {
      const cur = pRef.current;
      const d = cur.store.get(id);
      if (!d || d.file !== cur.file || postingRef.current.has(id)) return;
      if (editingIdRef.current === id) return;
      // Its comment is already in the unsaved content: the post is waiting on
      // a save, and a composer opened on it could only be refused.
      if (cur.inMemoryCommentIds.has(d.commentId)) return;
      // No mark to open at in the raw view or the diff overlay: leave them,
      // and open once the rendered view has painted.
      if (!cur.rendered || cur.underDiff) {
        pendingResumeRef.current = id;
        cur.showRenderedView();
        return;
      }
      if (draftStaleReason(d, cur)) {
        startRetarget(id);
        return;
      }
      if (retargetIdRef.current !== null) setRetarget(null);
      // The draft open now is stored before the composer switches.
      keepComposer();
      // Asked for by the reader, so the passage comes into view and the
      // composer opens at where its mark landed. The hand-back on returning
      // to a file does not scroll.
      cur.revealDraft(d.id);
      open(d);
    };

    /** `submitted`: the reader asked for these words to be posted. */
    const onComposerChange = (key: number, d: CommentDraft, submitted = false) => {
      if (key !== formKeyRef.current) return;
      const cur = pRef.current;
      if (!cur.file || !cur.rendered) return;
      const id = editingIdRef.current;
      if (id !== null && boundRef.current !== null && d.selection !== boundRef.current) {
        // The form was handed another selection without the lock giving way
        // (a context menu's Comment item). The draft stays on its own text,
        // and the form mounts afresh on the new selection.
        closeComposer();
        return;
      }
      composerRef.current = d;
      const meaningful = isMeaningfulDraftText(d.text, d.prefillPristine);
      setComposerHasText(meaningful);
      const rec = id ? cur.store.get(id) : undefined;
      if (rec) {
        // An emptied composer keeps the last text in the record until it
        // closes, so a quit meanwhile loses nothing.
        if (!meaningful) return;
        if (
          rec.text === d.text &&
          rec.prefillPristine === d.prefillPristine &&
          rec.failed === !!d.failed
        ) {
          return;
        }
        // A keystroke changes only the text, which nothing on screen reads
        // from the store while the composer shows it: recorded and written
        // without re-rendering the app. Closing the composer, posting or
        // discarding writes it again and notifies.
        const textOnly = rec.prefillPristine === d.prefillPristine && rec.failed === !!d.failed;
        recordedTextRef.current = d.text;
        cur.store.upsert(
          {
            ...fields(rec),
            text: d.text,
            prefillPristine: d.prefillPristine,
            failed: !!d.failed,
          },
          { quiet: textOnly },
        );
        return;
      }
      if (!meaningful) return;
      if (id !== null && !submitted && d.text === recordedTextRef.current) return;
      const created = createDraft(d, false);
      if (created) {
        recordedTextRef.current = d.text;
        boundRef.current = d.selection;
        setEditing(created.id);
      }
    };

    const replaceLocked = () => {
      closeComposer();
      return true;
    };

    const setAside = () => {
      closeComposer();
      pRef.current.clearSelection();
    };

    const cancelEmpty = () => {
      closeComposer();
    };

    const cancelRetarget = () => {
      setRetarget(null);
    };

    const settle = async (id: string, file: string, commentId: string) => {
      try {
        for (let i = 0; i < MAX_SAVE_WAITS; i++) {
          // This file only: waiting for the others too would leave the record
          // here while an agent takes the saved comment out again, and it would
          // come back as a draft (#360).
          await pRef.current.whenSaved([file]);
          const cur = pRef.current;
          // A closed tab reports 'saved' whatever happened to its write.
          // Opening the file again reconciles the draft against the disk.
          if (!cur.isTabOpen(file)) return;
          const state = cur.getSaveState(file);
          if (state === 'saving') continue;
          // A failed save keeps the record as it is. Its comment sits in the
          // tab's unsaved content, which holds Post off (waitingForSave); once
          // a reload drops that comment the draft is postable again. `failed`
          // is only for a selection the file cannot place (#191).
          // A tab closed and opened again meanwhile reads 'saved' too, with
          // content from the disk that the comment never reached: removed
          // only once the comment is in the content that saved. That is the
          // posted file's own content, which need not be the active tab's.
          // And only the text that was posted: a comment put back as a draft
          // (yieldCommentsToDisk) may have been reworded since.
          if (
            state === 'saved' &&
            cur.contentCommentIdsFor(file).has(commentId) &&
            cur.store.get(id)?.commentId === commentId
          ) {
            cur.store.remove(id);
          }
          return;
        }
      } finally {
        setPostingFor(id, false);
      }
    };

    const post = (id: string) => {
      const cur = pRef.current;
      const stored = cur.store.get(id);
      if (!stored || stored.file !== cur.file || postingRef.current.has(id)) return false;
      // The composer's submit posts what it shows. The record keeps the last
      // typed text, which a template the reader picked since has replaced;
      // submitting the template is the reader's choice of text.
      const shown = editingIdRef.current === id ? composerRef.current : null;
      const d: StoredDraft = shown
        ? { ...stored, text: shown.text, prefillPristine: false }
        : stored;
      if (draftPostBlocker(d, cur)) return false;
      // The source the comment is written into must still be the markdown
      // the selection was made on.
      if (cur.sourceDocHash() !== d.docHash) return false;
      // Already in the content: an earlier post still waiting to save.
      if (cur.inMemoryCommentIds.has(d.commentId)) return false;
      const fromCard = editingIdRef.current !== id;
      // Ahead of the file's own save: a page closed between the two finds the
      // posted words in the store, and knows them for posted.
      cur.store.flush();
      if (!cur.addComment(d.selection, d.text.trim(), d.commentId, { fromCard })) {
        cur.store.upsert({ ...fields(d), failed: true }, { immediate: true });
        return false;
      }
      setPostingFor(id, true);
      forget(id);
      if (editingIdRef.current === id) resetComposer();
      if (retargetIdRef.current === id) setRetarget(null);
      void settle(id, d.file, d.commentId);
      return true;
    };

    const submitComposer = (key: number, d: CommentDraft): string | false => {
      const posted = (id: string) => {
        const commentId = pRef.current.store.get(id)?.commentId;
        return commentId !== undefined && post(id) && commentId;
      };
      // A form already replaced posts nothing: its text is the draft's, kept.
      if (key !== formKeyRef.current) return false;
      const editing = editingIdRef.current;
      // Handed another selection without the lock giving way: the text was
      // written for the draft's own passage, and posts there, as it did
      // before the form reported submits itself.
      if (editing !== null && boundRef.current !== null && d.selection !== boundRef.current) {
        return posted(editing);
      }
      // Reported here rather than waiting for the form's effect, and never as
      // an untouched template: submitting it is the reader's choice of text.
      onComposerChange(key, { ...d, prefillPristine: false }, true);
      const id = editingIdRef.current;
      return id === null ? false : posted(id);
    };

    /**
     * The one place the reader deletes a draft. With `closeComposer`, an
     * editing draft's composer closes too; the composer's own close paths
     * pass false, since they close it themselves.
     */
    const discardDraft = (id: string, closeComposer: boolean) => {
      const cur = pRef.current;
      const removed = cur.store.get(id);
      forget(id);
      if (retargetIdRef.current === id) setRetarget(null);
      if (closeComposer && editingIdRef.current === id) {
        resetComposer();
        cur.clearSelection();
      }
      if (!removed) return;
      cur.store.remove(id);
      cur.onDiscard?.(removed);
    };

    const discard = (id: string) => discardDraft(id, true);

    const discardAll = () => {
      const cur = pRef.current;
      if (!cur.file) return;
      // The open box goes too, typed or not.
      if (editingIdRef.current !== null || composerRef.current !== null) resetComposer();
      cur.clearSelection();
      for (const d of cur.store.draftsFor(cur.file)) {
        forget(d.id);
        if (retargetIdRef.current === d.id) setRetarget(null);
        cur.store.remove(d.id);
      }
      cur.store.removeUnloaded(cur.file);
    };

    /** Reopens the draft left open in a file the reader comes back to. */
    const resumeRemembered = (file: string) => {
      const id = editingByFileRef.current.get(file);
      editingByFileRef.current.delete(file);
      if (!id || pendingResumeRef.current !== null) return;
      const cur = pRef.current;
      const d = cur.store.get(id);
      if (!d || d.file !== file || postingRef.current.has(id)) return;
      if (cur.commentIds.has(d.commentId) || cur.inMemoryCommentIds.has(d.commentId)) return;
      if (draftStaleReason(d, cur)) return;
      open(d);
    };

    /** The rendered view has painted: a resume asked for from elsewhere goes ahead. */
    const resumePending = () => {
      const id = pendingResumeRef.current;
      const cur = pRef.current;
      if (id === null || !cur.rendered || cur.underDiff) return;
      pendingResumeRef.current = null;
      resume(id);
    };

    /** The next selection after retargeting began is the draft's new passage. */
    const takeRetarget = (sel: SelectionInfo) => {
      const id = retargetIdRef.current;
      if (id === null) return;
      const cur = pRef.current;
      // Fingerprinted with the markdown the selection was made on, which a
      // touch selection committed later can differ from the one on screen.
      // Not recorded yet for this selection: wait for the render that is.
      if (cur.selectionDoc === null) return;
      const d = cur.store.get(id);
      setRetarget(null);
      // A selection in another file cannot be this draft's passage.
      if (!d || d.file !== cur.file) return;
      const moved = cur.store.upsert(
        {
          ...fields(d),
          selection: toDraftSelection(sel),
          docHash: hashDocKey(cur.selectionDoc),
          underDiff: cur.selectionUnderDiff ?? cur.underDiff,
          failed: false,
        },
        { immediate: true },
      );
      // Locked by the composer, which mounts on a draft and locks.
      composerRef.current = null;
      boundRef.current = sel;
      recordedTextRef.current = moved.text;
      setComposerHasText(isMeaningfulDraftText(moved.text, moved.prefillPristine));
      setEditing(id);
      setInitialDraft({ text: moved.text, prefillPristine: moved.prefillPristine, failed: false });
      bumpFormKey();
    };

    /**
     * The next press of the multi-click that bound the composer's draft widened
     * that selection: a triple-click after Select new text, whose second press
     * moved the draft to a word. The draft follows it to the line, and the
     * composer remounts there as it did on the word, since a form handed a new
     * selection otherwise closes on it or sets its draft aside.
     */
    const followWidened = (sel: SelectionInfo) => {
      const id = editingIdRef.current;
      const bound = boundRef.current;
      if (id === null || bound === null || sel === bound) return;
      const cur = pRef.current;
      if (cur.widenedFrom(sel) !== bound) return;
      const d = cur.store.get(id);
      if (!d) return;
      // An emptied composer leaves the last typed text in the record, as
      // onComposerChange does, so a quit meanwhile loses nothing.
      const held = composerRef.current;
      const keep = held && isMeaningfulDraftText(held.text, held.prefillPristine) ? held : d;
      const moved = cur.store.upsert(
        {
          ...fields(d),
          text: keep.text,
          prefillPristine: keep.prefillPristine,
          selection: toDraftSelection(sel),
          // Not waited for, unlike a retarget: the form handed the line would
          // close on it first. When the line's markdown is not recorded yet,
          // the draft keeps the word's fingerprint and is never re-hashed.
          // The line is the same gesture on the same rendered markdown, so
          // they match; if the file changed between the presses, the
          // mismatch only makes the draft ask for new text.
          docHash: cur.selectionDoc === null ? d.docHash : hashDocKey(cur.selectionDoc),
          underDiff: cur.selectionUnderDiff ?? d.underDiff,
          failed: false,
        },
        { immediate: true },
      );
      composerRef.current = null;
      boundRef.current = sel;
      recordedTextRef.current = moved.text;
      setInitialDraft({
        text: held?.text ?? moved.text,
        prefillPristine: held?.prefillPristine ?? moved.prefillPristine,
        failed: false,
      });
      bumpFormKey();
    };

    /**
     * The composer's draft was moved to another passage in another window. The
     * composer closes and the draft is a card there: what is posted from here
     * goes where the reader sees it. Nothing typed is lost, since the record has
     * it (one with words not stored yet is never moved from elsewhere).
     */
    const movedElsewhere = () => {
      const { store, clearSelection } = pRef.current;
      const id = editingIdRef.current;
      const rec = id === null ? undefined : store.get(id);
      if (!rec || !boundRef.current || samePassage(rec.selection, boundRef.current)) return;
      resetComposer();
      clearSelection();
    };

    /** The surface (the file in the rendered view) changed. */
    const surfaceChanged = (prev: string | null, next: string | null) => {
      // Retargeting started outside the rendered view goes on once it shows.
      const carried = retargetOutsideRef.current && prev === null && next !== null;
      retargetOutsideRef.current = false;
      if (retargetIdRef.current !== null && !carried) setRetarget(null);
      if (prev !== null) {
        const id = editingIdRef.current;
        if (id !== null || composerRef.current !== null) {
          closeComposer();
          if (id !== null && pRef.current.store.get(id)) editingByFileRef.current.set(prev, id);
        }
      }
      // The selection made next belongs to the draft being moved.
      if (next !== null && retargetIdRef.current === null) resumeRemembered(next);
    };

    /**
     * An edit elsewhere in the file moved the committed selection `from`: the
     * same words, now at `to`, on the markdown `doc`. The composer's draft stays
     * on it, its record taking the new place and fingerprint, and retargeting
     * does not read the move as the reader's new passage.
     */
    const selectionMoved = (from: SelectionInfo, to: SelectionInfo, doc: string) => {
      if (retargetFromRef.current === from) retargetFromRef.current = to;
      if (composerRef.current?.selection === from) {
        composerRef.current = { ...composerRef.current, selection: to };
      }
      if (boundRef.current !== from) return;
      boundRef.current = to;
      const { store } = pRef.current;
      const id = editingIdRef.current;
      const rec = id ? store.get(id) : undefined;
      if (!rec) return;
      // Not quiet: the draft list reads each draft's fingerprint for whether
      // the file still holds its passage.
      store.upsert(
        { ...fields(rec), selection: toDraftSelection(to), docHash: hashDocKey(doc) },
        { immediate: true },
      );
    };

    /** The committed selection went by some way this hook was not told of. */
    const selectionGone = () => {
      if (editingIdRef.current === null) return;
      closeComposer();
    };

    /**
     * Removes drafts whose comment is in the file: on disk, or in the tab's
     * content once that is saved. Not one still waiting on its own post.
     */
    const reconcile = () => {
      const cur = pRef.current;
      if (!cur.file) return;
      const drafts = cur.store.draftsFor(cur.file);
      if (drafts.length === 0) return;
      let savedNow: boolean | null = null;
      let content: ReadonlySet<string> | null = null;
      for (const d of drafts) {
        if (postingRef.current.has(d.id)) continue;
        let landed = cur.commentIds.has(d.commentId);
        if (!landed && cur.inMemoryCommentIds.has(d.commentId)) {
          savedNow ??= cur.isTabOpen(cur.file) && cur.getSaveState(cur.file) === 'saved';
          // Saved now, so read against the content as it is now, which a
          // version taken from disk since this render may have replaced.
          if (savedNow) content ??= cur.contentCommentIdsFor(cur.file);
          landed = savedNow && content !== null && content.has(d.commentId);
        }
        if (landed) {
          forget(d.id);
          cur.store.remove(d.id);
        }
      }
    };

    return {
      onComposerChange,
      replaceLocked,
      setAside,
      cancelEmpty,
      resume,
      startRetarget,
      cancelRetarget,
      post,
      submitComposer,
      discard,
      discardAll,
      resumePending,
      takeRetarget,
      followWidened,
      movedElsewhere,
      selectionMoved,
      surfaceChanged,
      selectionGone,
      reconcile,
    };
  }, []);

  // Leaving the file (a tab switch, the raw view) keeps the open draft and
  // remembers it; coming back opens it again. After useCommentDrafts' own
  // effect in App, which clears the selection on the way out.
  const surface = p.rendered ? p.file : null;
  const prevSurfaceRef = useRef(surface);
  useEffect(() => {
    const prev = prevSurfaceRef.current;
    if (prev === surface) return;
    prevSurfaceRef.current = surface;
    actions.surfaceChanged(prev, surface);
  }, [surface, actions]);

  const renameFile = useCallback((from: string, to: string) => {
    if (from === to) return;
    const remembered = editingByFileRef.current.get(from);
    editingByFileRef.current.delete(from);
    if (remembered !== undefined) editingByFileRef.current.set(to, remembered);
    if (prevSurfaceRef.current === from) prevSurfaceRef.current = to;
  }, []);

  const setAsideFile = useCallback(
    (file: string) => {
      if (prevSurfaceRef.current !== file) return;
      // Left now, while the props still name `file`, so the record the
      // composer is kept in names it too. The switch that follows comes
      // from no file.
      actions.surfaceChanged(file, null);
      prevSurfaceRef.current = null;
    },
    [actions],
  );

  const forgetFile = useCallback((path: string) => {
    editingByFileRef.current.delete(path);
  }, []);

  const prevSelectionRef = useRef(p.selection);
  useEffect(() => {
    const prev = prevSelectionRef.current;
    prevSelectionRef.current = p.selection;
    if (prev !== null && p.selection === null) actions.selectionGone();
  }, [p.selection, actions]);

  // Before paint, so the composer never shows fresh on the new passage.
  useLayoutEffect(() => {
    if (retargetId === null || p.selection === null) return;
    if (p.selection === retargetFromRef.current) return;
    actions.takeRetarget(p.selection);
  }, [retargetId, p.selection, p.selectionDoc, actions]);

  useLayoutEffect(() => {
    actions.movedElsewhere();
  }, [p.store, actions]);

  // Also before paint, and before the composer's own effects see the line.
  useLayoutEffect(() => {
    if (p.selection !== null) actions.followWidened(p.selection);
  }, [p.selection, p.selectionDoc, actions]);

  useEffect(() => {
    if (retargetId === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.repeat) return;
      // An open overlay closes first and retargeting goes on (#100).
      if (pRef.current.escapeOwnedElsewhere.current?.()) return;
      actions.cancelRetarget();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [retargetId, actions]);

  useEffect(() => {
    actions.resumePending();
  }, [p.highlightPaintTick, actions]);

  // A comment new to the open file may be a draft posted in another window, in
  // other words than the ones it has here.
  const seenIdsRef = useRef({ file: p.file, ids: p.commentIds });
  const { refresh, countFor } = p.store;
  useEffect(() => {
    const before = seenIdsRef.current;
    seenIdsRef.current = { file: p.file, ids: p.commentIds };
    if (p.file === null || before.file !== p.file || countFor(p.file) === 0) return;
    if ([...p.commentIds].some((id) => !before.ids.has(id))) refresh();
  }, [p.file, p.commentIds, refresh, countFor]);

  // Every render: a save landing changes no input here but the save state.
  useEffect(() => {
    actions.reconcile();
  });

  const { file, store, commentIds, inMemoryCommentIds, docHash, underDiff } = p;
  const views = useMemo<DraftView[]>(() => {
    if (!file) return [];
    return liveDrafts(store.draftsFor(file), commentIds)
      .filter((d) => !posting.has(d.id))
      .map((d) => ({
        draft: d,
        stale: draftStaleReason(d, { docHash, underDiff }),
        editing: d.id === editingId,
        retargeting: d.id === retargetId,
        waitingForSave: inMemoryCommentIds.has(d.commentId),
      }));
  }, [
    file,
    store,
    commentIds,
    inMemoryCommentIds,
    posting,
    docHash,
    underDiff,
    editingId,
    retargetId,
  ]);

  const draftCount = useMemo(
    () => views.filter((v) => !v.waitingForSave && (!v.editing || composerHasText)).length,
    [views, composerHasText],
  );

  return {
    views,
    draftCount,
    draftsLoading: file !== null && store.isLoading(file),
    editingId,
    retargetId,
    composerHasText,
    formKey,
    initialDraft,
    onComposerChange: actions.onComposerChange,
    replaceLocked: actions.replaceLocked,
    selectionMoved: actions.selectionMoved,
    setAside: actions.setAside,
    cancelEmpty: actions.cancelEmpty,
    resume: actions.resume,
    startRetarget: actions.startRetarget,
    cancelRetarget: actions.cancelRetarget,
    post: actions.post,
    submitComposer: actions.submitComposer,
    discard: actions.discard,
    discardAll: actions.discardAll,
    renameFile,
    setAsideFile,
    forgetFile,
  };
}
