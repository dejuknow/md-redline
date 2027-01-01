# md-redline

Use [README.md](./README.md) and [docs/guide.md](./docs/guide.md) as the canonical product, usage, and feature reference. The README is the short landing page (it is also the npm page); the guide holds the full reference.

**This is the single source of truth for agent-facing docs.** CLAUDE.md contains only
Claude-specific skill routing and points here. Do not duplicate content between the two files.

## Repo snapshot

- Local web app for inline review comments in markdown files
- Frontend: React 19 + TypeScript + Tailwind CSS v4 + Vite 8
- Backend: Hono server in `server/index.ts`
- CLI entry: `bin/md-redline`, exposed as `mdr` and `md-redline`; the body is `bin/cli.js`
- Naming in user-facing copy: the product is **md-redline** (app name, Settings, banners,
  notifications, docs prose); `mdr` appears only where it is something you type (commands,
  `mdr_*` tool names, prompts addressed to an agent). The desktop app keeps the
  `com.dejuknow.mdr` identifier and the `mdr://` scheme.

## Architecture overview

A Hono server serves both a Vite-built React SPA and a REST API.
An optional MCP stdio server lets AI agents request human review and wait for feedback.

### Directory layout

- `bin/md-redline` — published entry point (`mdr` command), a shim that imports `bin/cli.js`
- `bin/cli.js` — the CLI itself. Starts server, opens browser, handles `mdr mcp install`.
- `server/` — Hono app, routes, review session store, MCP stdio layer
- `src/` — React SPA (Vite + TypeScript + Tailwind)
- `src/lib/comment-parser.ts` — core parser for inline comment markers
- `src/lib/agent-prompts.ts` — prompt builder for agent handoff
- `e2e/` — Playwright E2E tests
- `eval/` — eval harness and fixtures

## Behavior that matters

- Comments are stored inline as `<!-- @comment{...} -->` markers immediately before their anchor text.
- Default workflow: comments are instructions to an agent, and addressed markers should be removed.
- Optional resolve workflow adds `open` / `resolved` status for human review.
- `MarkdownViewer.tsx` owns highlight DOM imperatively via refs; React does not reconcile the rendered markdown subtree.
- Overlapping comments are allowed and depend on marker position plus stored anchor/context for rematching.
- URL boot params: a `?file=` boot opens that file active on top of the restored tab session, and `?dir=` re-roots the explorer with tabs restored as saved; only `?review=` skips session restore. The open tabs are saved (localStorage `md-redline-session`, `useSessionPersistence`) half a second after they change, and at once when the page goes away; a test that sets them does so from a page that is not the app (`e2e/helpers/session.ts`).

## Filing issues

Search open issues first. File with the labels on the create call
(`gh issue create --label bug,user-facing ...`): `gh issue create` and other
tools skip the issue templates, so an issue filed without `--label` arrives
with none.

- **One type:** `bug`, `enhancement` or `documentation`. `bug` is a current
  path (app, CLI, MCP or tests, flaky ones included) doing the wrong thing.
  A limit the app keeps on purpose, such as refusing a selection it can't
  place safely, is an `enhancement` even when a user runs into it, and so are
  hardening, cleanup and missing tests for behavior that works.
- **Exactly one audience:** `user-facing` when a user of the app, CLI or MCP
  tools can hit it (unreleased code on main counts), `internal` for code
  quality, tests and tooling with no user impact.
- **`known defect`** on top of either, when the issue is accepted but not
  scheduled, so the next person checks it before debugging the symptom.
- **An area, only where it fits:** `area:anchoring` (mapping a selection to the
  source, placing a marker, finding its anchor again) or `area:file-sync`
  (saving, detecting changes on disk, keeping a tab and its file in step). Do
  not create new labels while filing.

Labels report impact, not priority. Link issues to each other only when they
share a cause, a regression test or a fix. The `Issue labels` workflow
(`.github/workflows/issue-labels.yml`) marks an open issue `needs-triage`
while it lacks a type or an audience and clears the mark once both are set.

## Keeping main green

`main` requires the CI jobs (`checks`, `webkit`, the three `unit` jobs and
`changed-specs`) to pass before a PR merges, without requiring the branch to
be up to date.
Admins are exempt, so the release script can push its version commit.
`checks` only reports whether `static` (format, lint, build, eval fixtures)
and all four parts of the Chromium suite (`e2e`, split with `--shard`) passed, and
`webkit` the same for the two `webkit-e2e` halves, so look in those jobs for a
failure.

- **Flaky tests are bugs.** The full e2e run keeps one Playwright retry, and
  `scripts/flaky-e2e.mjs` lists every test that passed only on that retry as a
  warning on the PR. Fix one the PR added or touched before merging. Don't
  rerun the job to green.
- **New and changed specs run five times.** The `changed-specs` job runs each
  `e2e/*.spec.ts` file a PR adds or changes with `--repeat-each=5
--retries=0` on Linux Chromium (fewer runs when the files hold many tests,
  none past 600). A spec that is new and flaky fails there, not on main after
  the merge. It does not cover WebKit, or a change to `e2e/helpers` or a
  fixture alone, so a PR that changes those should repeat the specs that use
  them by hand.
- **One merge at a time.** Merge only while main's latest run is green, and
  let each merge's run on main finish before the next one. A red main gets a
  fix or a revert before anything else merges.
- **Runner failures are not test failures.** A job GitHub could not give a
  runner ("not acquired by Runner", common on macOS) runs no steps. When that
  is a run's only problem, `rerun-no-runner.yml` reruns those jobs, up to four
  times, once the run ends: expect the run to show as failed and then start
  again. Rerun them yourself only after the fourth, or when a job that ran
  failed too and turned out to be a known flake.
- **A push replaces the PR's earlier run.** The `concurrency` group in `ci.yml`
  cancels it, so its machines go to the newest commit. Runs on main are never
  cancelled.

## High-value files

- `server/index.ts`: file I/O API, preferences, native picker, SSE watch, reveal-in-file-manager
- `src/editor/SourceEditor.tsx`: the plain CodeMirror editor for edit mode in the raw view (see "Editing in the raw view")
- `src/editor/rawMarkers.ts`: the source editor's marker pills, fold facets and line-number gutter
- `src/editor/handoff.ts`: `EditorHandoff` capture and restore between the two editors on a view switch
- `src/editor/scroller.ts`: `scrollerFor`, how an editor finds the document scroller (`[data-doc-scroller]`) from its own host at mount
- `src/components/RawSheet.tsx`: the App-owned scroller and sheet shared by RawView and SourceEditor, and `RawPlace`
- `src/lib/fileSync.ts`: `FileSync`, the per-file sync store between a tab and its file on disk (see "Keeping a tab and its file in step")
- `src/lib/reader-edits.ts`: `textWithoutMarkers`, `textKeyOf` (that text named by hash) and `mergeReaderEdit`, what is remembered of the reader's own edits until an agent is told, by the server for a review and by the page for Hand off. Both name a text the same way, so the page can tell which edits a review passed on
- `src/lib/handed-off.ts`: what the agent has been given from each file and what the reader changed since (`HandedOffRecord`), and what that leaves Hand off to offer (`handoffState`); `src/hooks/useHandedOff.ts` keeps it in localStorage (see "What it counts" under Handoff button)
- `src/lib/unheard-words.ts`: `keepUnheardWords`, which opens a comment again when the agent finished it before the reader's newest words on it were sent (#531), and undoes what an older copy of the file did to the reader's comment work (#561, see "What it counts")
- `src/lib/removed-comments.ts`: which comments someone else's save took out of a file before an agent was given them (`removedUnsent`), and how one goes back (`putRemovedBack`); `src/hooks/useRemovedComments.ts` keeps them in localStorage, `src/components/RemovedCommentsDialog.tsx` lists them (#569, see "Removed comments")
- `src/hooks/useStoredRecords.ts`: something remembered per file in localStorage, the same in every window (the hand-off record, the removed comments)
- `server/file-version.ts`: `revOf` (a file version's name, the sha256 of its bytes), the version clock (`seq`, `boot`) and `VersionConflict`
- `server/document-lock.ts`: `createDocumentLock`, one change to a document at a time across every mdr server of this user (#332)
- `server/file-watch.ts`: `followFile`, the watcher behind `/api/watch`. It follows the path, not the inode it attached to: every atomic save replaces the file (a new inode, which a macOS kqueue watcher cannot see past), so it reattaches when any event in a debounce window was a `rename` or when the path now names a different inode. `ensureCurrent()` runs that check on demand
- `server/routes/file-actions.ts`: New file, Duplicate, Rename and Move to Trash (`/api/files/create|duplicate|rename|trash`): name rules, the no-overwrite rename, and moving comment drafts and baselines with the file
- `server/trash.ts`: `trashFile`, the Move to Trash implementation per platform (macOS `/usr/bin/trash`, else a fixed `osascript` script; Linux `gio trash`; Windows the Recycle Bin, below), injectable like `/api/reveal`, plus the e2e folder stand-in
- `server/recycle-bin.ts`: `recycleFile`, the Windows Recycle Bin or nothing: the PowerShell script that asks for it, and the second name the file keeps until it is seen in the bin
- `server/trusted-folders.ts`: `createTrustedFolders`, the folders md-redline may open files in: what it was started with, plus the saved list Settings shows (see "Trusted folders")
- `server/review-sessions.ts`: review session store (create, batch, finish, abort, heartbeat, sweep)
- `server/routes/review-sessions.ts`: HTTP routes for review session endpoints
- `server/baselines.ts`: in-memory store of agent "before" copies behind `mdr_baseline` (newest copy per path, 64 entries, 2 MiB each, 24h lazy expiry)
- `server/baseline-persistence.ts`: saves those copies to `~/.md-redline/baselines-<port>/` so they survive a restart (#138)
- `server/routes/baselines.ts`: HTTP routes for the baseline store
- `server/mcp-stdio/`: MCP stdio server (handler, client, server, types, validate)
- `server/update-check.ts`: daily npm registry check for a newer published version, cached via preferences
- `bin/fs-atomic.js`: `atomicWriteFile` (temp + rename, temp removed on failure) and the
  transient-error retry both the document save paths and preferences write through. Windows
  bounces filesystem calls with EPERM/EACCES/EBUSY while a scanner or indexer holds a handle;
  every write of a user-visible file should go through `atomicWriteFile` rather than a bare rename.
  It also carries the destination's mode onto the replacement, so a save never relaxes 0600 to 0644. The retry gate is per-errno, NOT per-platform: EBUSY is contention everywhere (SMB, NFS,
  and the FUSE/FileProvider mounts behind Dropbox, Google Drive and iCloud all return it), while
  EPERM/EACCES are retried only on `win32`, because on POSIX they mean a permanent permission
  condition. It also exports `errorCode`, the one place the unchecked cast from a caught
  `unknown` to an errno-bearing error is written down, which is what every `catch` in `bin/`
  reads a `.code` through. `server/fs-retry.ts` re-exports it for server-side importers
- `bin/file-lock.js`: `acquireFileLock`, the O_EXCL cross-process lock every writer of
  `.md-redline.json` takes around a read-modify-write. Shared so `mdr --restrict` and the server
  cannot interleave; its attempt budget derives from `FS_RETRY_BUDGET_MS`. Exhausting that budget
  throws `LockContentionError`; any other throw is a filesystem error with its errno intact, and
  callers word their advice from that difference. A lock older than `LOCK_STALE_MS` is stolen as
  abandoned, so holding one is not the same as still holding it: each acquisition writes a
  `pid uuid` token and release unlinks only a lock still carrying it. The module installs its own
  SIGINT/SIGTERM/SIGHUP and `exit` handlers while any lock is held, removes them once the last one
  is released, and re-raises the signal so the process still dies with the status it would have
- `bin/home-dir.js`: `resolveHomeDir` (`MD_REDLINE_HOME` or the OS home), which decides where
  `.md-redline.json` lives. Shared because a CLI resolving it differently from the server locks
  and writes a file the server never reads
- `bin/version-compare.js`: strict x.y.z version compare shared by the server's update checker and the CLI
- `src/lib/comment-parser.ts`: parse, insert, edit, delete, reply, resolve, anchor updates
- `src/markdown/pipeline.ts`: markdown -> sanitized HTML pipeline
- `src/components/MarkdownViewer.tsx`: rendered markdown, selection handling, highlight painting
- `src/lib/code-tokens.ts`: which words of a code block are coloured, by the language its fence names; `src/lib/code-blocks.ts` colours those of the rendered view, `src/editor/codeColors.ts` edit mode's, both through `src/lib/code-paint.ts` (see Colours in code blocks)
- `src/components/RawView.tsx`: raw markdown view with syntax highlighting and diff overlay
- `src/components/RenderedDiffView.tsx`: rendered prose view of the diff overlay
- `src/components/ReviewBand.tsx`: the review row as a band across the top of the document panel, mounted only while a review is shown
- `src/components/PageNotice.tsx`: `PageNotice`, a bar floating at the top of the page for a failed reload (with Retry), a clash with the file on disk, or lost access with its Allow button; `PageLoadingLine`, the thin line at the top of the page card for a slow first load. Each renders nothing otherwise
- `src/lib/pageCover.ts`: how much of the page's top the page notice covers, for jumps that land a target at the top
- `src/components/CommentsButton.tsx`: the comments split button in the tab strip: the rail toggle plus a menu with Anchored/List, prev/next and the bulk actions
- `src/components/ReviewBanner.tsx`: the review rows' state and what Send and End review do, in the review band's one row
- `src/components/ReviewRow.tsx`: one review's row: whose turn it is and why, and its actions
- `src/components/ReviewFiles.tsx`: the review's files in that row, as buttons or, when they do not fit, one menu
- `src/components/SplitButton.tsx`: a comment box's submit button with Send now behind an arrow (see "Sending one comment right away"); `src/contexts/SendNowContext.tsx` says where there is one
- `src/lib/review-turn.ts`: `reviewTurn`, whose turn a review is on, and `reviewLeftover`, what ending it now would leave behind
- `src/components/EndReviewDialog.tsx`: what End review asks when something is left over
- `src/components/ReviewHeaderMenus.tsx`: the review band's Other reviews popover, the More review actions menu, and `useDismiss`
- `src/lib/header-session.ts`: `pickHeaderSessions`, which review takes the review band and which wait behind "+N"
- `src/components/DocStrip.tsx`: the document panel's tab row: tabs on the left; on the right find, Copy document, the View options menu (rendered/raw, diff), the comments button, Critique and Hand off
- `src/components/DiffBar.tsx`: row under the tab strip with the change count, Show/Hide diff, diff reference label, prev/next change and Mark reviewed
- `src/editor/LiveEditor.tsx`: the whole-document CodeMirror 6 editor edit mode swaps in for the rendered view
- `src/editor/inlineImages.ts`: draws images inside a line in edit mode (a markdown image anywhere, an HTML `<img>` tag) as the reading view's own `<img>` (see Edit mode)
- `src/editor/codeScroll.ts`: scrolls a fenced block with a long line sideways in edit mode, as the reading view does (see Edit mode)
- `src/editor/readBlock.ts`: which rendered block an editor line belongs to, for keeping the reader's place on the switch back to reading (see Edit mode)
- `src/editor/comments.ts`: hides comment markers as atomic ranges and protects them from a single-character nibble
- `src/editor/markersInCode.ts`: moves a comment's marker above a code fence typed around it, and back (#395, see Edit mode)
- `src/editor/anchorWrapGaps.ts`: keeps a comment highlight off the space its words wrap at in edit mode (see Edit mode)
- `src/editor/paintedSelection.ts`: draws the selection a comment is being written on in edit mode (see The pending selection highlight)
- `src/editor/markNesting.ts`: puts a highlight inside or around inline code and links in edit mode, as the reading view does (see Edit mode)
- `src/components/AccessRequest.tsx`: the folder-permission ask shown when a path is outside the allowed roots
- `src/components/TrustedFolders.tsx`: the Trusted folders list in Settings > General
- `src/components/LoadError.tsx`: the card that takes the page when a file failed its first load for any reason but permission (missing, too large, a server error), with Try again, Show folder and Close tab
- `src/components/NoFileOpen.tsx`: what the page shows with no file open (the app logo, an Open file button with its shortcut, Command palette and Keyboard shortcuts buttons with theirs, a Favorites section with every favorite (newest favorite first, no time, a filled star that removes it on hover or focus), then the five most recent non-favorite files as borderless two-line rows: name, folder underneath, and when it was opened on the right (`timeAgo` for the last week, then a short date), which gives way to a star button and a remove × on hover or focus; a Clear link on the Recent label row); with no file open the strip also drops its document controls (`DocStrip`'s `hasDocument`)
- `src/components/FileOpener.tsx`: the `Cmd+O` opener: an `Open file…` row (the system file picker), an `Open folder…` row (asks `POST /api/pick-folder?purpose=open` through `requestFolderPick` in `src/lib/pick-folder.ts` and shows the pick in the explorer; a failure toasts `Could not open folder` (only a 409, the trusted list being full, shows the server's message), a pick that could not be saved toasts `FOLDER_NOT_SAVED`, a cancel is silent), then a Favorites group and a Recent group, both filtered by name or path (`fileRows`: favorites newest first, then recent most recent first); `RECENT_OFFSET` (2) is the one place that accounts for the two rows above the file rows. A typed path (`/`, `~/`, `./`, `../`, a drive letter or a UNC prefix) opens directly on Enter after `classifyTypedPath` asks `GET /api/browse?dir=` with the raw string: 200 is a folder (shown in the explorer), 400 is a file (opened as a tab), 403/404/other falls back to the extension (`.md`/`.markdown` is a file), so a folder named `notes.md` opens as a folder. The fallback splits the path the way the server's OS does (App passes `/api/platform` as `hostPlatform`): on macOS and Linux only `/`, so `report\.md` is a markdown file; on Windows, or before the platform is known, `\` separates too. The same fallback applies when the server cannot be asked at all; a classification still pending when the opener closes, the query is edited, a newer Enter fires or another action (Open file, Open folder, a recent file) takes over is aborted and does nothing. Otherwise every edit to the query re-selects: the first matching file when there is one (a favorite match first, else the most recent), so Enter opens it, or the Open file row when the query is empty or matches nothing. Arrow keys and the mouse move selection until the next edit. A selected file row stays on its file when the lists change under it (another file opened from outside goes to the top of Recent, or a row above is removed); once that file is gone the row that took its place is selected. Each file row has a favorite button (filled on a favorite row, which removes it), and each recent row a remove ×, both shown on the selected or hovered row and keeping focus in the input; `Cmd+D` (Apple platforms, where Ctrl+D stays the field's delete forward) or `Ctrl+D` (elsewhere) adds or removes the selected row, once per press; selection follows the file into its new group, and back if the server refuses, until the reader moves it; the Recent label row has Clear (hidden while a query filters the list) and the opener closes when it is used. Both pickers allow a folder, so after either one refused tabs read again and are watched again (App's `resumeRefused`).
- `src/hooks/useComments.ts`: comment actions, handoff prompt generation, workflow logic
- `src/hooks/useDraftSession.ts`: any number of unsent comment drafts per file: set aside on a new selection, Escape or a tab or view switch, resumed, posted, discarded and retargeted (see Unsent comment drafts); `src/hooks/useDraftStore.ts` keeps them on disk through `/api/comment-drafts`, `src/components/DraftCard.tsx` is the draft card, and `src/hooks/useCommentDrafts.ts` records which document the committed selection was made on
- `src/hooks/useCardDrafts.ts`: unsent reply and edit drafts on comment cards, and each file's open card editor, kept per file across tab and view switches; `src/contexts/CardDraftsContext.tsx` hands them to the cards and their surfaces, and `src/components/CardDraftNotice.tsx` offers a draft whose card cannot take it back
- `src/hooks/useReviewSession.ts`: polling and heartbeat for active review sessions
- `src/lib/agent-notifications.ts`: the desktop app's agent notifications (#244): what counts as an event, batching, dedupe and wording (see Desktop shell hooks)
- `src/hooks/useAgentNotifications.ts`: feeds it from external file changes and review sessions, and registers `window.__mdrTakeAgentNotifications`
- `src/hooks/useAgentBaselines.ts`: polls `/api/baselines` and seeds diff references for open tabs from agent before copies
- `src/hooks/useDiffLines.ts`: single source of diff state shared by raw view, rendered view, and the change count in the diff bar (`DiffBar`) and the strip's View options menu (`DocStrip`)
- `bin/cli.js`: auto-start CLI and browser opener (prefers the desktop app on macOS, see Desktop app)
- `bin/cli-args.js`: `parseCliArgs`, the flag and target parser for a plain `mdr [target]` run
- `bin/app-handoff.js`: `shouldPreferApp`, when an open may go to the desktop app instead of the browser
- `src-tauri/`: the optional macOS desktop app (see Desktop app)
- `eval/runner.ts`: eval harness; default adapter is currently `claude-cli`

## Comment format

Markers sit immediately **before** the anchor text they refer to:

```
Some text <!-- @comment{"id":"uuid","anchor":"highlighted text","text":"comment body","author":"User","timestamp":"ISO-8601","status":"open","replies":[{"id":"uuid","text":"reply","author":"User","timestamp":"ISO-8601"}]} -->highlighted text continues here.
```

- `anchor` — the originally selected text (what the comment refers to). It is a lookup key, not a label: an edit that rewrites the anchored text without updating this field detaches the comment. The hand-off prompt tells agents to keep it in sync, and `parseComments` recovers from the marker's position when they don't (see "Anchor recovery after a rewrite")
- `text` — the reviewer's feedback
- `replies` — threaded discussion array. A reply may carry `agent: true|false`
  (#102), stamped when mdr writes or first sees it: `false` from the reader's
  UI (`addReply`), `true` from the agent API (`/agent-comments`) and for a reply
  that arrived by an edit to the file (set during the timestamp backfill, since
  that is how a prompt-following agent replies). The "answered" badge
  (`computeAnsweredCommentIds`) reads the stamp; a reply with none, written
  before the stamp existed, falls back to "an author other than the comment's".
  A person replying by hand-editing the file outside mdr is counted as an
  agent, which is the accepted cost. `CommentCard` reads the stamp too: a reply
  stamped `true` gets no Edit, though it keeps its trash. It does not fall back on
  names, so an unstamped reply keeps both.
- `status` — `open` or `resolved`, written by the resolve workflow. A `resolved` marker counts as resolved whether or not the reader has the workflow on (#159): the workflow only decides what happens to a comment once it is addressed, marked resolved or removed from the file; a comment is an **orphan** when its `anchor` can no longer be located in the current document _and_ position recovery found nothing to attach it to
- `contextBefore` / `contextAfter` — surrounding text for fuzzy re-matching when anchor is edited
- `agentInitiated` — `true` when the marker was created by an agent (via `mdr_ask` or `mdr_comment`). Like a reply stamped `agent: true`, such a comment gets no Edit, on its card or in the highlight's context menu; Delete and the reply field stay.
- `expectsReply` — `true` while an `mdr_ask` question is awaiting the user's answer. Cleared when the user replies (addReply/appendReply), when the session ends (End review), or by the stranded-marker sweep after a server restart. A marker with `agentInitiated: true` but no `expectsReply` is "asked, closed": a record, not a pending question.
- `sessionId` — links an agent-initiated marker to a review session for reply routing.
- `decision`: present on a marker created by `mdr_critique` (a decision card). An object
  `{ why, stakes, options[], suggested?, unless?, cites? }`: `why` is the agent's rationale, `stakes` is
  `"blocks"` | `"shapes"` | `"minor"`, `options` is 2 to 4 `{ label, detail? }` entries, `suggested?`
  indexes the option the agent recommends, `unless?` says what would make that suggestion the wrong
  call (required whenever `suggested` is set; markers from before it existed simply lack it), and
  `cites?` is a list of at most 5 `{ anchor, note? }` naming other
  passages the decision rests on. The question itself is the marker's `text`, the same field a plain
  comment uses, so a viewer that knows nothing about decisions still shows something sensible.
  `sentAt?` only exists on markers sent by an earlier build, which stamped it and kept the `decision`
  object; those legacy markers are user data, read as a read-only `Sent` record and never
  rewritten. Every way a deck ends without a send (End review, cancel, tab closed) clears
  `expectsReply` and leaves the `decision` object and any verdict in place, so an unsent deck is
  still recognizable as one.
- `decided`: `{ sentAt, stakes, verdict: 'option' | 'discuss' | 'own', options?, suggested? }`. What a sent decision becomes
  (`compactSentDecisions` in `src/lib/decision-records.ts`, run by `POST /decisions/send`): the
  `decision` object and `expectsReply` are dropped, so the marker is an ordinary compact thread.
  An answered option is `status: resolved` and its verdict reply reads `Decided: <label>`, with
  `. <note>` appended when the reader left one. An own answer is resolved too and reads
  `Decided: <note>`, since the reader's words are the decision. A Discuss stays open and reads
  `Before deciding: <note>`; its record keeps the card's option labels (`options`) and the
  suggested index, so the thread can offer them once the agent has answered (see "Decide
  now" below).
  A skipped decision stays a decision, left for later: only `expectsReply` is dropped, so no live
  deck owns it and it shows as resumable (Resume critique), replies and all. The verdict reply keeps its `verdict` field. Other replies and markers
  outside the sent deck are untouched.
- A reply can carry `verdict`: `{ option: <index>, label }`, `{ own: true }` or `{ discuss: true }`.
  The reply's `text` is the user's note for the agent, not a second comment; for an own answer and
  for Discuss it is the answer or the question itself. A `verdict` of any other shape, or one that mixes two kinds, is ignored. `decisionVerdict` reads the last reply that carries
  a `verdict`, and picking a new option or note replaces that same reply rather than appending one, so
  a marker holds at most one verdict reply. `clearVerdict` takes an answer back by dropping every
  reply that carries a `verdict`. Writing a verdict does NOT clear `expectsReply`; only
  `POST /decisions/send` does, once the deck is sent back to the agent.
- Strip all `<!-- @comment{...} -->` markers to get clean content
- Marker position disambiguates when the same text appears multiple times
- Escaping (#334, #346): a marker's JSON never holds `-->`, `--!>` or `|` bare. `escapeMarkerJson` in `src/lib/comment-parser.ts` writes them as `--\u003e`, `--!\u003e` and `\u007c`, escapes `JSON.parse` reads back as the original characters. A bare `-->` or `--!>` would close the HTML comment early; a bare `|` would split the table row the marker sits in on GitHub and other GFM renderers, which split rows on pipes before they read HTML comments (md-redline's own renderer keeps the marker whole). Every marker mdr writes goes through it: `serializeComment` (every server, MCP and reading-view write) and edit mode's `markerText`. The editor also escapes a marker it moves (`movedMarker` in `src/editor/comments.ts`: one put back after an edit covered it, a cut comment pasted elsewhere, or one dragged inside the editor), since an old bare-pipe marker can land in a table row that way; a marker left where it is keeps its bytes. The editor refuses edits inside an existing marker, but a marker typed in by hand in raw view (a pasted one follows the paste rule in Edit mode below), or written in an editor outside mdr, is saved as typed and stays that way until mdr next rewrites it. A marker written before the pipe rule, with a bare pipe, still parses, and is written back escaped the next time mdr rewrites that marker. Agents write markers by hand, so the hand-off and resumed-decisions prompts carry the same rule in their shared Comment format section (`MARKER_ESCAPE_RULE` in `src/lib/agent-prompts.ts`); the MCP review tools deliver that hand-off prompt as their batch text, and no tool description spells out the marker JSON

### Protected containers

Some containers can't hold an inline marker, so `insertComment` relocates one that
resolves inside them. The `anchor` is never rewritten: it stays the real text, so
highlighting, orphan detection, and agent handoff are unaffected.

| Container                                                                                        | Where the marker goes                                                                               | Why                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fenced code block                                                                                | Before the opening fence, own line                                                                  | A marker inside is literal text                                                                                                                             |
| Code block the regex misses: a fence in a blockquote or list item, an indented code block (#136) | Before the top-level block holding it (the code block itself, or its whole list or quote), own line | Literal text too; a marker line right before a nested fence would split the container, and one before a single list item would restart the list's numbering |
| YAML/TOML frontmatter (offset 0 only)                                                            | After the closing fence, own line                                                                   | It can't go before, and a comment body containing `: ` breaks the YAML parse                                                                                |
| HTML comment                                                                                     | Before the block; own line only when the comment owns its line                                      | Nested comments don't exist: the first `-->` closes the outer one and the rest becomes visible text                                                         |
| Inline code span                                                                                 | Before the opening backticks, inline                                                                | Inside, every other renderer shows the marker as literal code (#123)                                                                                        |
| Web or email address (bare or `<...>`), or a link named by its label (`[label]`, `[label][]`)    | Before the whole of it, inline, unless it opens its line: then where the words start                | Inside, no other renderer has the link (#562). At a line's start a marker makes an HTML block of the line, and GitHub drops `<https://...>` as a tag        |

Placement protects the union of detection's regex fences and every code block
the parser finds (`getParsedCode`: nested in a blockquote or list item,
indented, or after a line that only looks like a fence), and repeats its moves
until the marker sits outside all of them, so a marker never lands where
detection skips it (#136). Its last rule snaps any own-line marker to the start
of the top-level block around it, since a regex move lands at a raw line start
with no idea of containers and a marker line inside a list, blockquote or
paragraph splits it. The regex is not run to EOF for placement any more: the
parser knows where an unclosed fence really ends (a nested one ends with its
list item). A marker moved out of code is never used for anchor recovery, a
drag onto code records the code's context rather than the list start's, and
an own-line marker uses the document's own line ending. A marker right after a
leading byte-order mark counts as starting the first line. Fences,
frontmatter and HTML comments are computed with regexes, and each
container's scan excludes the others (a fence line inside frontmatter is YAML,
a `<!--` inside a fence or a code span is sample text). Code spans (#123) and
the code blocks the fence regex misses (#136) come from the parse
(`getParsedCode`: remark-parse with frontmatter and GFM, the renderer's parser,
one cached parse per text, skipped for a text with nothing that could be code),
links (#562) from that parse too, never skipped (`getParsedText`), and only ever
for PLACEMENT, to decide where not to write. Detection keeps its regexes. That split is the point: #30 let the parse decide where detection
looks, and it corrupted documents six ways, since block node boundaries do not
match the source. Only placement learns from the parse, and a move it makes
has to land outside detection's ranges too. Read [#30's review
map](https://github.com/dejuknow/md-redline/issues/30#issuecomment-5259649223)
before changing this split; the rejected rewrite is archived as tag
`archive/parse-derived-container-ranges`.

Known limit of the code-block relocation: a mermaid diagram inside a list item,
or after a line that only looks like a fence, loses a comment from its diagram
thread because the marker now sits before the whole list. Comment order uses the anchor's position within the
top-level block, not the marker's, so a comment on code in item 20 still sorts
after items 1 to 19 (`orderCommentsByAnchor`). An own-line marker at the start
of a top-level block holding code, or a line the fence regex takes for a
fence, is never used for anchor recovery (`sitsBeforeMovedCode`): that is where
placement moves a marker for code, and the text after it is not the anchor.
Own-line markers elsewhere, like one an agent left above text it rewrote,
still recover.

**Reading, inside a code span:** a complete marker still parses (mdr wrote
markers inside backticks before #123, and those keep working). Anything else
marker-shaped there, like a README's `<!-- @comment{"id":"x"} -->` example, is
left as literal text: not stripped, not a comment, never deleted by cleanup.
`getCommentMarkerRanges` exposes the same answer to views that style or strip
markers (RawView), and Copy document uses `parseComments().cleanMarkdown`.

**Placement alone treats an unclosed fence as code to the end of its
container** (the end of the document at top level), because that is how every
renderer reads one, and without it a marker went into the user's code. The
regex (`getCodeBlockRanges`) returns no range for a fence with no closer;
placement learns the real extent from the parse (`getParsedCode`). Detection is
deliberately NOT told: teaching it would make every marker below such a fence
vanish from documents that already contain them. The asymmetry only runs one
way on purpose. Insertion protecting more than detection sees can only push a
marker further out, into text detection does read; the reverse, a container
insertion knows about and detection does not, is what silently loses comments.

## API endpoints

**Files**

- `GET /api/file?path=` — read markdown file (`.md` or `.markdown`, any case; anything else is a 400 `Only markdown files (.md, .markdown) are supported`). The rule lives in `src/lib/markdown-path.ts` (`isMarkdownExtension` for the server with Node's `extname`, `isMarkdownPath` for the SPA, `isMarkdownUrlPath` for classifying a decoded link path, where a backslash is part of the name, `isMarkdownHostPath` for a path on the server's host, which splits only on `/` unless `/api/platform` says `win32` or has not answered yet); `vite.config.ts` imports the helper, and only `bin/cli.js` and `src-tauri/src/main.rs` (`is_markdown_ext`) keep their own copy of the list with a pointer to it. Also repairs the file's watcher if it is still bound to a file an atomic save replaced (`ensureCurrent`), so later changes reach it. It does not broadcast: the read catches its caller up, and a broadcast would reach a tab holding unsaved edits that the read deliberately leaves alone. Answers `{ content, path, mtime, rev, seq, boot }`, read under the file's write lock (see "Keeping a tab and its file in step")
- `PUT /api/file` — write markdown file. With `expectedRev`, the write is refused unless the file still holds that version (or already holds the text being written): 409 `{ code: 'CONFLICT', currentContent, mtime, rev, seq, boot }`, or `{ code: 'CONFLICT', gone: true, seq, boot }` when the file is missing (a versioned save never recreates a deleted file). With `expectedAbsent: true` instead (Keep my edits over a deleted file), the write goes through only while the file is still missing, or already holds exactly this text; a file someone else created meanwhile answers the 409 with its text. The check runs after the new text is staged and again before each rename retry (`atomicWriteFile`'s `beforeRename`). Success answers `{ success, path, mtime, rev, seq, boot }`. The older `expectedMtime` check runs only when `expectedRev` is absent; no client in the repo sends it any more
- `POST /api/files/create` — `{ dir, name }`. Creates an empty file (`open` with `wx`) in a trusted folder. `.md` is appended unless the name already ends `.md` or `.markdown` (any case). Answers `{ path }`
- `POST /api/files/duplicate` — `{ path }`. A byte for byte copy (comments included) named `spec copy.md`, then `spec copy 2.md`, up to 1000, with the source's extension kept (`COPYFILE_EXCL`). Answers `{ path }`
- `POST /api/files/rename` — `{ path, name }`. Renames inside the same folder, never over an existing name. Answers `{ path, warnings? }`
- `POST /api/files/trash` — `{ path }`. Moves the file to the system Trash (`server/trash.ts`), never deleting it for good. Answers `{ ok: true, warnings? }`
  - All four are POST with a JSON body, so the Host, Sec-Fetch-Site, CORS and content-type guards cover them with no exception. Every one is refused with 403 unless the `enableEditMode` preference is on (`Editing is off. Turn on "Editing (beta)" in md-redline settings.`), and 403 outside the trusted folders (`resolveAndValidate`; a missing folder is 404). Only Markdown files: 400 `NOT_MARKDOWN`. A name that is empty, `.`, `..`, over 255 bytes, holds a separator, a control character or any of `< > : " | ? *` (refused on every platform, since on NTFS `spec.md:x` would write into an existing file), or that the filesystem refuses (Windows device names), is 400 `BAD_NAME`. Rename, duplicate and trash `lstat` the path as given and refuse a link: 400 `SYMLINK` (`<name> is a link. Rename or delete it in your file manager.`). Anything else that is not a regular file, such as a folder named `notes.md`, is the same 400 `SYMLINK` code with `<name> is not a file.`
  - Codes: 403 `EDITING_OFF` (the setting is off), 409 `EXISTS` (the name is taken), 409 `IN_REVIEW` (rename and trash only: an open review session of either origin has the file), 409 `CHANGED` (the file was replaced while it moved, or, for rename, duplicate and trash, the path no longer resolves to the file validated before the lock), 500 `TRASH_FAILED` (the file stays, or on Windows the message names the file its text is in now), 501 `TRASH_UNAVAILABLE` (a system or a Windows drive with nowhere to put it, the file untouched). `warnings` is any of `'drafts'`, `'baseline'` and `'favorites'` when the file moved but the comment drafts, the agent baseline or its favorite did not follow it or go with it (rename moves a favorite to the new path in place, trash removes it from Favorites); the move still counts as done. The exact copy lives in `COPY` in `server/routes/file-actions.ts`.
  - Duplicate and trash run under the source's file lock; rename holds the locks of both the source and the destination (taken in sorted lock-key order, so two renames in opposite directions never wait on each other), so a save to the new name waits until the rename has committed or rolled back. Every per-file lock (`withFileLock`, and `withWriteLock`, which these actions and every save take) and the `FileActionTracker`'s busy marks and generations are keyed by `fileLockKey` (`server/file-lock-key.ts`): on `darwin` and `win32` the full path is NFC-normalized and lowercased, since the default volumes there treat `B.md`, `b.md` and a decomposed spelling as one file and a request for a name that does not exist yet keeps the spelling it was given; elsewhere the key is the exact path. Folding only ever joins keys, so at worst two files on a case-sensitive volume wait for each other. Paths that share a key take one lock (a case-only rename locks once). The `IN_REVIEW` check compares by the same key. Under the lock each route resolves the requested path and its folder again (`resolveAndValidate`) and refuses when the real path changed (409 `CHANGED`) or now lies outside the trusted folders (403).
  - Rename and trash mark their paths (rename: both names) busy in a `FileActionTracker` for the action's length, and the tracker also stamps the path with a generation each time an action starts on it. `resolveReviewPaths` notes the tracker's clock before resolving each path, and the session write rechecks, with no await before it, that no path is busy and none had an action start since it was checked, so a review cannot be admitted onto a file mid-action, or onto one an action started and finished on while a later path was being validated (400 `<path> is being renamed or moved to the Trash.`).
- `GET /api/files?dir=` — list markdown files in a directory
- `GET /api/browse?dir=` — browse directory structure (files + folders), with `parent` and `ancestors` (the allowed folders above `dir`, outermost first, stopping at the first one outside the allowed roots) and `otherFiles` (`{ name, path }`, the visible non-markdown files, sorted by name; dotfiles are left out). `stamp` tells whether the folder changed since this listing (`server/folder-stamp.ts`: its modified and changed times in nanoseconds plus a key of the folders the server may open (`accessKey`), which `ancestors` depends on, or null when it changed within the last 100 ms, since another entry could still land on the same clock tick). A missing folder is a 404 that logs nothing, since the explorer asks again every few seconds (#440), with `missing: true` when the folder is plainly gone (nothing at that path, under a folder that can still be read), which is what has the explorer say so (#446)
- `POST /api/browse/stamps`, body `{ dirs }` (at most 500): `{ stamps }`, each folder's stamp now, without reading its entries (#445). Null for a folder that is gone, refused, not a folder, or reached by another path than its real one; an answer takes 300 ms at most and leaves out the folders not reached by then. One folder is read at a time for all who ask (`createStampReader`), since a read of a sleeping network share can't be called off and holds one of the four threads all file access shares
- `GET /api/asset?path=` — serve image assets (PNG, JPG, SVG, etc.)
- `GET /api/watch?path=` — SSE stream of external file changes. A `change` frame is `{ content, path, mtime, rev, seq, boot }`, read and stamped under the file's write lock. A frame repeating the last one is skipped only while no GET, PUT or refused PUT has handed a tab a version since, its text or that it is gone (that tab may hold other text by now); a save's own echo is sent and the tab ignores it by its rev. A file read as empty is read again 150 ms later (`UNSETTLED_REREAD_MS`) and sent only if it still is, since a plain write empties the file before it writes the text. A deleted file gets an `error` frame `{ path, reason: 'file_gone' }`, stamped with `seq` and `boot` when a stat confirms the file is missing (another watcher failure sends it unstamped). A file that cannot be watched when the stream opens (missing, or its folder missing under an allowed root, a `PathMissingError`) gets the same frame. One in no trusted folder gets `{ path, reason: 'access_denied' }` and is not looked at on disk until its folder is allowed. Frames about a file the page never got (`connected`, `access_denied`) carry the name the page asked for, which may be a link's; it then reads the file and watches its real path. The stream stays open after any of these: it looks for the file every second (`REWATCH_POLL_MS`) and, once it is back and still passes the same path check a read does (it may now lead outside the allowed roots, or to another file, through a symlink; until it passes, the looking goes on), watches it again and sends `connected`, which has the tab read it. A cancelled response body ends the looking as an aborted request does. One stream can watch several files (`?path=a&path=b`): it opens with the first whose lookup comes back and takes the others on as theirs do, so a file on a drive that does not answer holds up none of them (#571), and losing one leaves the stream open for the rest. Each page opens one stream for all its tabs, active and background (`useFileWatcher`, #363), and none while the browser tab is hidden (unless agent notifications keep the desktop window's open): the server speaks HTTP/1.1, where a browser allows six connections per origin across all its tabs, and an open stream holds one for good
- `GET /api/diagnostics/watch` — the file watchers' state, for diagnosing a tab that missed an external change: per watched file the subscriber count and the watched vs on-disk inode, plus the last 500 watcher events (subscribe, fs event, reattach, stale repair, broadcast with client count, skip reason). Paths and counts only, never content; in memory, since the CLI and the desktop app discard the server's output
- `POST /api/pick-file` — native file picker (macOS/Linux/Windows). On macOS it runs the same self-activating `MAC_PICKER_SCRIPT` as `/api/pick-folder` (see there). A cancel (including an empty pick on Windows, and only a `-128` / `User canceled` exit on macOS) is `{ cancelled: true }`; a picker that cannot start (command missing or not executable, unsupported platform) or a macOS script that fails any other way is a 500 `Could not open the system file picker`; a refused pick is a 400 with the reason, which the file opener shows as an error toast after closing. A picked file's folder is trusted and saved the same way as a picked folder (see `/api/pick-folder`), awaited before the response; the answer carries `saved: false` when it could not be saved (the opener toasts `FOLDER_NOT_SAVED`), and when that would be new access needing a slot in a full saved list the pick is a 409, nothing is trusted or saved, and the opener shows the message
- `POST /api/pick-folder` — native folder picker. `?purpose=open` titles the dialog `Choose a folder to show in md-redline`; any other value keeps `Allow md-redline to access this folder`. `?defaultPath=` sets the start folder. Outcomes: `200 { path }` (picked, browsable now; saved as a trusted folder unless a saved one already covers it, the start folder does not count), `200 { path, saved: false }` (browsable until the server stops, because the save failed (#420); the page toasts `FOLDER_NOT_SAVED`), `200 { cancelled: true }` (macOS osascript `-128` / `User canceled`, zenity exit 1, Windows exit 0 with empty output), `500 { error: 'Could not open the folder picker' }` (spawn error, any other exit code, unsupported platform), `409` with "md-redline already trusts 50 folders. Remove one in Settings to add another." (the pick would be a new saved folder and the list already holds `MAX_TRUSTED_FOLDERS`; nothing trusted or saved. A folder inside the start folder or a CLI target is not refused: it is answered `200` but not saved, since the pick grants no new access), `400` for a missing or non-directory pick. The save is awaited before the response, and the limit is checked inside the preferences write lock, so two picks cannot both take the last slot. On macOS both pickers (this and `/api/pick-file`) run one fixed JavaScript for Automation script (`MAC_PICKER_SCRIPT`, `osascript -l JavaScript`) that takes the kind, prompt and start folder as argv and activates itself first, so the dialog opens in front with keyboard focus instead of behind the app that asked. On Windows the PowerShell script is a fixed string and the start folder travels in the child's `MDR_PICK_DEFAULT_PATH` environment variable (typographic quotes would otherwise break out of a quoted literal). Both Windows pickers set UTF-8 output first (`PS_UTF8_OUTPUT`; PowerShell otherwise prints a non-ASCII path in the console's legacy code page) and open over an invisible 1x1 owner form (`WIN_PICKER_OWNER`): the script joins the foreground window's input queue (`AttachThreadInput`) and brings the owner forward, because a dialog from the background server would otherwise open behind the browser or desktop window. If Windows refuses, the owner turns topmost so the dialog is at least visible; if the owner can't be built, the dialog opens unowned as before. Only one trailing newline of a picker's output is stripped, so spaces in a folder name survive

These two are POST despite reading like reads. They spawn a native OS dialog and
persist a new trusted root once the user picks, so they must sit behind the
`application/json` Content-Type guard, which a cross-site page cannot satisfy
without a CORS preflight. As GETs they were reachable from any markup that can
emit a URL, including an `<img>` in a reviewed markdown document, which the
renderer passes through verbatim when the URL carries a scheme.

Any new route that lets a caller direct a change must use POST or PUT, because
those are exactly the two verbs the Content-Type guard checks (`server/index.ts`,
the middleware after the Fetch Metadata one). `PUT /api/file` and
`PUT /api/preferences` are the existing PUTs and are covered. A route added on
DELETE or PATCH would NOT be covered, so extend the guard's method list before
reaching for one. Do not rely on the `Sec-Fetch-Site` check instead: it fails
open for clients that send no Fetch Metadata.

One existing GET does write: `GET /api/file` calls `sweepStrandedAskMarkers`,
which can rewrite the file to clear an `expectsReply` flag whose review session
has already closed, or whose ask a restore closed (#273). That stays a GET
deliberately. It is idempotent self-healing
triggered by server-side session state, the caller cannot direct what it writes,
and it only ever removes a stale flag. The rule above is about writes a caller
chooses, not about every byte that can reach disk during a request.

**Agent before copies** (`server/routes/baselines.ts`; see `mdr_baseline`)

- `POST /api/baselines`: `{ filePaths, agentName?, onlyIfMissing? }`, saves the
  current content of each markdown file as the diff view's before copy. Each path
  goes through the folder trust check; `onlyIfMissing: true` keeps an existing
  copy (the `mdr baseline` CLI always sends it). 400 for a malformed body.
- `GET /api/baselines`: the files that have a before copy, without content.
- `GET /api/baselines/content?path=`: one file's before copy, 404 when none.

**Comment drafts** (`server/routes/comment-drafts.ts`, store in
`server/comment-drafts.ts`, what two windows make of one draft in
`server/draft-texts.ts`; see Unsent comment drafts)

- `GET /api/comment-drafts?path=&path=`: the stored drafts of the given files,
  `{ drafts, skipped }`. Each path goes through the same folder trust check as
  `GET /api/file` and is matched by its canonical path; a refused or missing
  path is listed in `skipped` without hiding the others' drafts. Every path is
  in `skipped` when the drafts file is missing or unreadable: that is not the
  same as no drafts, and a page keeps the ones it shows.
- `PUT /api/comment-drafts/:id`: store one text of a draft: the whole
  `StoredDraft`, plus `basedOn`, the comment ids of the texts it was made from.
  `{ applied, draft, other }`. `applied: false` when a newer text came of it,
  or it was deleted (then `draft` is that newer record, or null). `other` is
  true when the record was stored beside another window's text of the same
  draft; it then has another id than the one asked for. 400 for an id not
  starting `draft:`, a malformed body, or a body id other than the URL's; 403
  for an untrusted path that is not a full one (one that is gets stored, see "Trusted
  folders", and `draft` is then only ever the text just sent); 409 when the write would reach a draft stored under
  another file that is not trusted. Without `basedOn` (a page older than it) the
  higher `rev` wins, and any other file is a 409.
- `POST /api/comment-drafts/:id/delete`: `{ file, rev, basedOn }`, removes the
  record holding one of those texts and leaves a tombstone. `{ ok, rev, other }`:
  `other` is true when another window put a text in its place, which stays.
  Same 400, 403 and 409 rules; without `basedOn` whatever is stored goes. POST rather than
  DELETE, so the Content-Type guard covers it.

**Review sessions**

- `POST /api/review-sessions` — create a session (`{ filePaths, enableResolve?, origin?: 'user' | 'agent', clientId? }`). `enableResolve` defaults to the READER's saved setting, falling back to `DEFAULT_ENABLE_RESOLVE` in `src/lib/settings.ts` (currently resolve mode) when none is saved; an explicit boolean from the caller still wins. The two used to be independent, which let the sidebar show Open/Resolved while the agent had been handed remove-mode instructions telling it to delete every marker it addressed, destroying any comment that was a question. `origin` defaults to `'user'`; the `mdr_comment` MCP tool passes `'agent'` to enable agent-specific banner states and GC behavior. `clientId` is an opaque caller identity that scopes dedupe: two different agents on the same files get distinct sessions, while the same agent batching successive calls reuses its own. Reuse needs an exact match on the requested file set, compared against both the session's current files and the files it started with, so a session widened by `mdr_add_files` is found again when its original files are asked for (#117). A larger session is never joined for a smaller request, since one Done would then end both reviews. The MCP client sends a process-scoped UUID, or `MD_REDLINE_CLIENT_ID` when set (`resolveClientId` in `server/mcp-stdio/client.ts`), for clients that start a fresh `mdr mcp` per tool call and would otherwise never match their own session. It must be at most 256 characters, checked when `mdr mcp` starts.
- `GET /api/review-sessions` — list open sessions. Each carries `hasQueuedBatch`, true while a batch sent during a busy agent waits for delivery (a finish folds it in; the page no longer reads it), `queuedRevisitIds`, the comments of that batch its prompt tells the agent to look at again although it finished them (absent without any), and `agentRounds`, the rounds of work the agent has finished and handed back to the reader (#244): on a user-origin session +1 each time the agent comes back to `/wait` after a batch was handed to it (not when a queued batch goes straight back out, and not when the 60s sweep clears `waitingForAgent`, which happens whether or not the agent is back); on an agent-origin session +1 each time `/agent-wait` is called with an agent post (any `recordAgentComments`, counted, not timed; a rolled-back post, `unrecordAgentComments`, does not count) since the last count, checked only after the request's `timeout` was accepted. Persisted with the session. Whose turn the review is on comes from `agentWaiting`, `lastGiven` and `agentPosted` (see Review banner). `openQuestions` (`{ commentId, filePath }[]`) lists the questions of a pending `mdr_ask` (not a critique's), worked out as it is asked for, for the files the page has no tab on (#524).
- `GET /api/review-sessions/:id` — get session details; 404 from 5 minutes after the review ended, so a page reloaded on its link does not open its files again
- `POST /api/review-sessions/:id/batch` — send a batch of comments to the waiting agent. When the agent is busy with the previous batch, or no `/wait` poll is parked, the batch is queued instead (`{ ok: true, queued: true }`): its ids count as sent right away, and the next `/wait` delivers it with a prompt rebuilt from `commentCounts`. Optional `commentCounts` (`{ [filePath]: n }`) keeps the per-file counts in that prompt accurate; keys outside the session's files are ignored. Optional `filePaths` names the files the comments are in, for that prompt to name only those, as Send now does (batches that wait together name all of theirs, and one that said nothing means any file of the review). Optional `replyIds` (array of strings, else 400) says how the comments the batch carries stand: the keys `standingKeys` (`src/lib/answered-comments.ts`) gives them, each comment's together with its wording first, which is how the server knows whose a reply is. Each starts with a tag for its file (a hash of the path), since a copy of a file holds the same comment ids. Each comment has one for its wording (its id plus a hash of its text), and one for the reviewer's last word on it when there is one: the last reply (`replyKey`: its id plus a hash of its text, so an edited one counts as new), or that a comment the agent had answered is to be looked at again (`againKey`, after an edit or Reopen). They are recorded in the session's `sentReplyIds` next to `sentCommentIds`, each once and newest last (one sent again moves to the end, so a comment put back to its old wording is known by the one that went out last), and never join `commentIds`, which the agent's prompt is built from verbatim; the prompt says which comments no earlier answer settles (`toRevisit`): the ones marked to be looked at again, and every one that changed since the agent was sent it from that file, since it can still answer the old wording after the new one went out. One that stands as it last went out (a window that had not heard of the send sent it again) is not named, so the agent leaves what it already answered. Only the server knows them all (another window may have sent some), so it works them out as a batch or a finish arrives, and rebuilds the page's `prompt` when there are any. The replies that answered an `mdr_ask` and the answers a critique's Send delivered are recorded there too. The banner uses `sentReplyIds` to stop offering what already went out.
- `POST /api/review-sessions/:id/finish` — send final batch and close session (`{ prompt?, commentIds?, replyIds?, commentCounts?, leftUnsent?, filePaths? }`). `filePaths` are the review's files that are still there, when the page knows some were deleted: a rebuilt prompt names only those. `leftUnsent: true` says the reader ended the review with comments of theirs not sent (or with a file not loaded, so the page cannot tell); it goes out on the `/wait` result, and `mdr_request_review` tells the agent not to take the end as approval. A batch still queued is delivered with the finishing result, not dropped: the terminal prompt is rebuilt for the queued ids plus `commentIds`, with `commentCounts` taking precedence over the counts recorded at queue time, and replaces any `prompt` sent. With nothing queued the `prompt` passes through unchanged. `replyIds` is validated and recorded exactly as on `/batch`. Pending asks do not block finish: inline replies found in the markers are delivered to the agent first, and remaining unanswered asks close as `done_without_reply` with their markers preserved (flags cleared).
- `POST /api/review-sessions/:id/files` — add files to an open session (`{ filePaths }`, #117). Paths go through the same checks as creating a session (`resolveReviewPaths`: canonical, allowed roots, markdown files (`.md`, `.markdown`) only), at most 64 per call and 256 per session (the total is checked in `ReviewSessionStore.addFiles` on the live list, so concurrent adds can't overshoot). Records each added file's time in `fileAddedAt`. Returns `{ sessionId, filePaths, added }`; 404 for an unknown session, 409 for one that has ended. A tab showing the session opens each newly added file in the background and toasts "{author} added b.md to this review" (`useOpenAddedReviewFiles`). A file counts as added when it appears after the tab first saw the session, or, for the review the page's `?review=` link opened, when its `fileAddedAt` is after the page loaded (covers a file added before the first poll; other reviews skip this, so a long-lived tab that only now shows a review doesn't open its older additions). Each opens at most once per page, so a file the reader closed is never reopened.
- `POST /api/review-sessions/:id/abort` — cancel session
- The three ways to end a review (`/finish`, `/abort`, `/agent-done`) answer `{ ok: true, session }`, the session as it closed. It has left `GET /api/review-sessions` by then, so this is how the page learns what the end itself delivered (inline answers, `toldEdits`). An end the server puts off while an ask is being written answers `{ ok: true }` alone, so what it goes on to deliver stays on offer in Hand off. A cancel takes the ids of a batch still queued back out of `sentCommentIds` and `sentReplyIds`, since it never went out; so does a restart that drops one because its files are no longer allowed.
- `POST /api/review-sessions/:id/heartbeat` — keep session alive (each browser tab sends every 10s for sessions covering a file it has open)
- **The reader's own edits.** The agent knows the text it wrote, so nothing else tells it that the reader changed a file by hand. A versioned save (`expectedRev` or `expectedAbsent` on `PUT /api/file`, which only the page sends) is compared with the text it replaced, comment markers, line endings and a final newline aside (`textKeyOf` in `src/lib/reader-edits.ts`); a difference is recorded on every open session covering the file (`recordReaderEdit`), and saved with the session. An edit undone again is dropped, unless something else wrote the file in between; a deleted file the reader put back counts as edited. The paths go out as `editedFiles`, absent when there are none, on `/wait` (batch, done, aborted), `/agent-wait` (done, aborted) and `/asks/:askId/wait` (reply, decided, no_reply). Telling the agent once is enough: a delivered batch, an answered ask and a sent critique clear the record as they settle, so a later result names only later edits, and changing the text back after that counts as one. An ask that ends unanswered names them but keeps the record, so the review's end does too. What the agent was told is on the session as `toldEdits` (`{ [filePath]: { text, at } }`: the text the reader had left, by `textKeyOf`, and a time that is later for every telling; not saved across a restart), which is how the page knows to stop offering those edits on Hand off. Nothing is listed when nobody heard: an ask the agent stopped waiting on, or the end of a review it opened without ever calling `mdr_wait`. An agent that waited before and is gone by the end cannot be told apart from one still working, so its edits count as told, as comments sent to it do. A late `/agent-wait` for a session already dropped from memory (a day after it ended) no longer has them, nor `leftUnsent`; `mdr_wait` tells the agent to read the file in any case. The MCP tools turn it into "The user also edited the text of ... directly during this review" (`editedNote` in `server/mcp-stdio/handler.ts`). Edits made in another editor, or before the review opened, are not known to be the reader's and are not reported.
- `GET /api/review-sessions/:id/wait` — long-poll for the user-batch flow; agent blocks here until a batch or finish arrives. 409 on agent-origin sessions (use `/agent-wait`). Optional `?timeout=<seconds>` returns `{ status: 'pending' }` for re-polling clients. Optional `?poll=<id>` names the request (#506). A batch counts as sent the moment a waiting request is answered with it, and nothing says the answer arrived, so the session keeps the last batch with the ids of the requests it answered (`lastBatch`), and one of those ids asking again gets the same batch again: ahead of anything queued since (that waits for the next request), also when the reader has ended the review meanwhile (the next request hears of the end), but not after a cancel. The MCP client gives each wait an id and uses it again only when the wait failed, on its own retry or in the agent's next call (`unansweredPolls` in `server/mcp-stdio/client.ts`), so coming back for more is never taken for a lost answer. A client that sends no id gets each batch once, and so does an agent whose own process ended: a new one cannot be told apart from another agent. An ended review waits for its agent for a day (`ENDED_REVIEW_RETENTION_MS`, #527): the end can carry the reader's last comments, and an agent at work on an earlier batch only comes back for them when it is through.
- `GET /api/review-sessions/:id/agent-wait` — long-poll for agent-origin sessions; resolves when the user clicks End review (`{ status: 'done' }`, with `leftUnsent: true` when `/agent-done` said so) or the session ends another way (`{ status: 'aborted', reason }`). Same `?timeout` contract as `/wait`. Backs the `mdr_wait` tool.
- `POST /api/review-sessions/:id/agent-done` — the End review click. Delivers any inline replies sitting in the markers to a pending ask (partial delivery allowed), clears `expectsReply` on unanswered markers, then resolves the agent's `/agent-wait`. Optional body `{ leftUnsent: true }`: a file of the review did not save, so the agent, which reads what the reader did from the files, may miss some of it (#515); `mdr_wait` then says not to take a missing reply for agreement. 409 on user-origin sessions.
- `POST /api/review-sessions/:id/agent-comments` — agent posts comments and/or replies.
  Body accepts:
  - `mode: 'ask' | 'review'` — explicit intent. Without it, mode is inferred from shape (`questions[]` alone → ask; `comments[]` alone → review); contradictory combinations are rejected with specific 400s.
  - `comments[]` (review mode) or `questions[]` (ask mode) — top-level anchored comments. An ask-mode question may give `commentId` instead of `anchor` (exactly one; both is a 400) to ask on an existing thread; see `mdr_ask` below.
  - `replies[]` — `{ filePath, commentId, text }` objects to append to existing comments (review mode)
  - Ask mode works on BOTH session origins; asking about the user's own review comments (a `mdr_request_review` handoff) is the flagship case.
  - Length caps enforced server-side: anchor and context 8 KB, text 64 KB.
    Response includes `failedComments[]` and `failedReplies[]`, and on success the session's
    `origin`, which `mdr_comment` reads to name the tool that goes on with the review (#78).
- `POST /api/review-sessions/:id/focus`: the `mdr_critique` tool's write path. Body:
  `{ filePath, decisions[], author? }`, one entry in `decisions` per card
  (`{ anchor, question, why, stakes, options[], suggested?, unless?, cites?, contextBefore?, contextAfter? }`,
  1 to 30 entries). A `suggested` index requires a non-blank `unless` (400 `decisions[i].unless is
required when suggested is set`; capped at 8 KB), and `cites` holds at most 5 entries. Writes one decision marker per entry, ordered by stakes tier (`blocks` then
  `shapes` then `minor`) and the agent's order within a tier, and opens one ask of `kind: 'focus'`
  for the whole deck. The route reserves the session's ask slot before writing anything (409 when an
  ask or deck is already pending or reserved on the session, or when `/agent-comments` holds the
  slot), and a close that lands mid-write is held until the deck is committed. A failed
  anchor writes nothing at all (single file, so the whole deck is one write, never a partial
  deck). A new deck leaves every earlier deck's markers as
  they are (answered, unanswered or replied), so the reader can resume them later. 201 `{ askId,
commentIds, warnings, superseded, origin }`; `superseded` is always 0 (kept for compatibility),
  `origin` is the session's (`mdr_critique` names the next call by it), and
  `warnings` names any `cites[].anchor` not found in
  the document (the citation is dropped, the decision is still written). Answers 403 while the
  `enableFocus` setting is off.
- `POST /api/review-sessions/:id/decisions/send`: sends the deck's verdicts back to the agent, the
  way `Send N decisions` / `Send now` both end up here. Body
  `{ askId, expected, again? }`, where `again` (array of strings, else 400) holds the `againKey`s of
  the file's comments the reader reworded or reopened after the agent's answer, which only the page
  knows, and `expected` is the complete answer map as the reader sees it: one
  `{ commentId, verdict: { option, label } | { own: true } | { discuss: true } | null, note }` per
  question of the deck (400 for a missing `askId`, an unknown, duplicate or missing id, `every Discuss
and own answer needs a note` when one has a blank note, or `nothing to send` when every verdict is
  null). `beginSend` marks the ask `sending`: it stays pending (a `/wait` re-poll parks)
  and every session close (End review, finish, cancel, tab close, heartbeat expiry) is held until the
  send ends. Under the file lock, every expected entry is compared with its marker (verdict kind,
  option index, label, trimmed note); any difference answers 409 `{ error: 'answers still saving',
retry: true }` with nothing written. The client flushes its pending saves and resends once with
  `retry: true` in the body; a mismatch on that flagged resend answers 409 `{ error: 'your answers
changed in another window. Reopen the deck and send again.' }` with no `retry`. Otherwise the result (labels, `matchesSuggestion`, and
  `comments`: open reader comments in the file written since the deck was posted and not already
  sent, with the reader's reply texts, and `revisit: true` on one no earlier answer settles, which
  the tool's result says next to it; none are carried while another open session covers the
  file, since they may be meant for that session's ordinary Send) is stored on the ask and saved with `flushDurable` (waits out any async save in flight, then
  writes synchronously; a failed save is a 500 and writes nothing), then the markers are compacted
  (`compactSentDecisions`). On success the result settles the ask, the session records `lastDeck`
  and marks the carried comments sent, sessions are saved at once, and only then does a held close
  run. A failed write returns the deck to pending, then runs a held close (the deck ends `no_reply`
  with that reason). After a restart, a deck whose stored result was saved is settled with exactly
  that result if any of its markers carries `decided`, otherwise it is pending again
  (`reconcileRestoredSends`); a deck whose markers carry `decided` with no stored result ends
  `no_reply` with reason `send_state_lost`, as does a deck with a stored result whose file cannot
  be read at restart (whether the write landed is unknown, so it is never reopened). A repeat send of a delivered deck answers 200 with the same counts;
  409 `that deck is no longer pending` otherwise. 200 `{ ok: true, decided, skipped }`. `PUT
/api/file` stats the file inside its own lock and returns that mtime, so a save that races a send
  cannot report the other writer's mtime. Never gated by `enableFocus`.
- `GET /api/review-sessions/:id/asks/:askId/wait?timeout=<seconds>` — agent long-polls for the user's reply. With `timeout` it returns `{ status: 'pending' }` when the time runs out, and the MCP handler re-polls every 90s until the ask ends; without it the request parks until the reply. An ask that already ended (reply, release, session abort) returns its result from `getSettledAsk`, even after its session ended, because the reply can land between two polls (#131). A settled result is only returned to its own session, and kept for `TERMINAL_RETENTION_MS` (the agent re-polls within 90s). `timeout` is capped at 240, below Node fetch's 300s header timeout, since a longer poll would fail on the client before the server answered `pending`. A client that drops mid-poll releases the request early; nothing is lost, since the result waits in `getSettledAsk`. For a deck, the result is the sent verdicts: `{ status: 'decided', decisions: [{ commentId, question, verdict, note?, matchesSuggestion? }], comments: [{ commentId, anchor, text, replies }] }`.
- `POST /api/review-sessions/:id/asks/:askId/reply` — structured reply channel; resolves the ask. The web UI no longer uses it (users reply inline on the comment card; the file-save sweep resolves the ask), but it remains for programmatic callers. When a review is cancelled or expires, or a question is answered this way or by the agent's own `mdr_comment` reply, the question's marker is removed, unless the reader has a reply on it: then it stays as an ordinary thread, without `expectsReply` (`endQuestionMarker`, #572).
- `POST /api/review-sessions/:id/asks/:askId/release` — resolve the ask with `{ status: 'no_reply', reason: 'released' }`. Only producer today is the agent's own tool-call cancellation (no UI button). While a deck is being sent it is a no-op answering `{ sending: true }`: if the send delivers, the release is dropped; if the send fails, the deck then ends `no_reply`/`released` and its markers' `expectsReply` is cleared.
- `GET /api/review-sessions/:id/asks`: list pending asks for the session:
  `{ asks: [{ askId, kind, commentIds, filePath, createdAt }] }` (`filePath` is the first question's
  file; a deck is one file; `createdAt` is when it was posted, ISO). `kind` is `'ask'` for an `mdr_ask` question or `'focus'`
  for a deck; a session holds at most one pending ask of either kind at a time.

**Baselines (agent before copies)**

- `POST /api/baselines` — `{ filePaths, agentName?, onlyIfMissing? }`, at most 64 paths (400 above that). With `onlyIfMissing: true`, a path whose copy the store already holds is left alone and reported in `kept` instead of being re-read; every other check still applies to it. A non-boolean `onlyIfMissing` is 400. Checks each path with the same allowed-roots rule as session creation, then stats and reads it. A path that does not exist yet, in a folder that may not exist either, is captured as an empty copy under the real path it will have (`PathMissingError.canonicalPath`), so a file the agent is about to create diffs as fully added. All-or-nothing: 403 outside the roots or on a permission error; 400 for a malformed body or `agentName` (non-string, empty, or over 64 characters), non-`.md`, a directory, or another read error; 413 over 2 MiB (checked from the stat, before reading). Nothing is stored on any failure. 201 `{ baselines: [{ path, capturedAt, agentName?, bytes }], kept: [path] }`.
- `GET /api/baselines` — metadata only, newest first, without copies outside the folders trusted now (they are kept: the folder may be allowed again). The browser polls this every 5s.
- `GET /api/baselines/content?path=` — one full record `{ path, content, capturedAt, agentName?, bytes }`; 400 without a path or for non-`.md`, 403 outside the roots, 404 when nothing is held.

**Inline reply delivery** — when the user answers an agent question by replying on
the comment card, the reply is stored inside the marker and saved via `PUT
/api/file`. The save handler sweeps pending asks: an ask whose every question now
has a reply resolves immediately (the agent unblocks without any End review
click). Partially answered asks stay pending until End review,
which delivers whatever replies exist.

**Restart recovery**: review sessions survive a restart that comes back
within a few minutes (#116). Each server saves its sessions (including each
one's `lastHeartbeatAt` and its `sentReplyIds`; a save from before reply tracking restores with none; and its `lastBatch`), pending asks, recent ask results and queued batches
to `<home>/.md-redline/sessions-<port>.json` (`server/session-persistence.ts`;
directory `0700`, file `0600`, chmod'd explicitly even when the directory
already existed), debounced 250 ms after any change, on a 60-second timer
while any session is open (an idle live review's `savedAt` would otherwise
never move, since heartbeats do not go through `setOnChange` below), once
right after a successful restore, and synchronously on SIGINT, SIGTERM and
`/api/shutdown`. Async writes are chained on one promise so two scheduled
writes can never race or land out of order, and a monotonically increasing
sequence number lets a slow async write notice it has been superseded by a
synchronous `flushSync` and skip its own write rather than rename stale state
over what `flushSync` already put on disk. The shutdown handlers (`exit`,
`SIGINT`, `SIGTERM`) are registered immediately after the saver is created,
before the request gate opens or the port file is written, and cleanup is
idempotent (a `cleanedUp` flag) so a plain Ctrl-C never flushes twice. At
boot, leftover `sessions-<port>.json.*.tmp` files for that port are removed
first (`cleanStaleTempFiles`: a write whose process died before its rename
could run), then the saved file is restored only if it was saved within
`RESTORE_WINDOW_MS` (5 minutes), so a reboot or a long outage starts clean.
The file is written again every minute while the server holds any review, an
ended one its agent may still come back to included, so it never looks older
than the outage itself (`startPeriodicSave`).
Restoring shifts every open session's heartbeat clock, and the silent-agent
clock `gcSilentAgentSessions` checks it against, forward by the server's
actual downtime (`now - savedAt`) rather than resetting them to `now`: the
outage itself never counts against a live tab or agent, but whatever idling
had already happened before the crash still counts against the budget it
already used, so a session whose tab or agent was already gone before the
restart is not revived with a fresh timeout. The server listens before it
knows its port, so every request is held until the restore finishes
(`holdRequestsUntilOpen` in `server/session-persistence.ts`), or an early
heartbeat or reconnecting poll would 404 on a session about to exist.

A saved review can have a file on a drive that is asleep or gone, and looking
it up then takes as long as the system gives it (#559). So after a second the
server opens anyway, with only what is about reviews still waiting
(`holdReviewsUntil` in `server/index.ts`). Until the reviews are back, requests
under `/api/review-sessions` are held, except the three the page repeats (the
list, heartbeats and `/asks`), which get a 503 at once: held, they would use up
the browser's six connections. A held request whose caller hung up is not
carried out, and answers the reader saved meanwhile are delivered before any of
them, so a held Release cannot end an answered question. Saves go through
(`noteReaderEdit`, `deliverRepliesIn`), except to a file that says whether a
deck's send the restart cut short had been written (`sendsToSettle`): that one
waits. A read leaves `expectsReply` flags for later, and the reviews' files
cannot be renamed or trashed. After 25 seconds in all the restore gives up on
what has not answered, which then counts as not there, and what was to be done
with the file is done when the drive answers. Until then a deck's send the
restart cut short goes on being sent, which holds an end of the review like any
send, and its file waits (`settledLate`); answers the file held reach the agent
(`sweepReplies`). The saved file is not written before the reviews are
back. A server stopped earlier leaves it for the next start, or saves it with
the reader's edits in it if there were any (`bringBackForNextStart`); answers
are found in the files again. Accepted limit: a crash during the wait loses
which files the reader edited in it. Nothing
edits a markdown file at load, except clearing the flags of an ask the
trusted-folder check below closes. `ReviewSessionStore.exportState`/`restoreState`
hold the serialization; `setOnChange` fires on every saved-state change
except heartbeats and wait-park bookkeeping. `MD_REDLINE_PERSIST_SESSIONS=0`
turns it off (the Playwright web server sets it, so one run never restores
into the next). The restore is checked against the folders the server trusts
now, not the ones it trusted when it saved (#255): they can shrink across a
restart (a server started from another folder, or a desktop-app server in
restricted mode). `restoreReviewSessions` in `server/index.ts` runs every saved
path through the same check as `/api/file`, and `restoreState` takes the ones
outside the roots out of each session (its files, `fileAddedAt` and queued
counts; `originalFilePaths` stays whole, since it is only matched for dedupe and
trimming it would let a smaller request join a session that started larger). A
queued batch whose counted files were all taken out is dropped; its comment ids
name no file, so one with a file left keeps them all. A path that cannot be
resolved at boot (its folder missing, a volume not mounted yet, no answer in
time) is kept only if
it still sits under a trusted folder. An open session left with no file is not restored, the
same as one past the window; an ended one is kept, emptied, for its late poll. A
pending ask with a question outside the roots is settled as
`no_reply`/`file_untrusted`, so the agent gets an answer instead of a 404, and
its questions' `expectsReply` flags are cleared in the files still trusted, as
when any other ask closes; the files outside the roots are left as they are
until a later restore trusts them again or the `GET /api/file` sweep reads
them (see below).
That clearing runs after the request gate opens, so a slow file cannot hold
every request. Separately, every read or
write a session drives rather than a request names (inline-reply delivery,
clearing `expectsReply`, the abort and Done marker cleanup, the ask reply and
release cleanup) checks the path against the current roots first
(`checkSessionFile`), so a file outside them is never touched even if a session
still names it. Accepted gap: a batch handed to a parked waiter at the
instant the process dies is lost with the HTTP response, though
`sentCommentIds` records it as sent.

Agent before copies (`mdr_baseline`) survive a restart the same way (#138),
under the same window and the same off switch (`server/baseline-persistence.ts`).
Each copy is its own file in `~/.md-redline/baselines-<port>/` (a copy can be
2 MiB, too heavy to rewrite 64 of on every capture), named by a hash of its
path plus its capture time, so a newer copy of a path is a new file rather than
an overwrite. `state.json` beside them is the only thing that vouches for a
file: it lists the exact files the server holds and when it was last seen
alive (refreshed on each change, every minute while any copy is held, and on
exit). At boot only listed files are restored, and only within
`RESTORE_WINDOW_MS`; unlisted files, and every file outside the window, are
deleted, so a copy that failed to delete or an older copy of a replaced path
can never come back. A replace or drop takes the old file off the list, then
writes the new one, then lists it, then deletes the old one, so a crash loses
that copy at worst and never restores the older one in its place. The store
reports changes through `BaselineStore.setListener` (`restored`, `stored`,
`removed`) and still does no I/O; the persister queues them per path and
writes them in batches. A change whose write fails is retried by the next
batch or the one-minute refresh, and the exit handler writes, synchronously,
whatever is queued or still being written, then starts no further async
write. A restored copy keeps its original capture time, so the
24-hour expiry still counts from the real capture. A listed file that does not
parse, does not match its own name, or is stamped in the future is deleted; a
file, or `state.json`, that merely cannot be read is left alone and not
restored. The baselines are loaded before the session saver is created, so the
exit handlers are not held back by a large read. Files are 0600 in a 0700
directory, and the directory is removed once it holds nothing. Accepted gaps: a
hard kill before a capture's batch lands loses that copy, and a port that never
starts again keeps its directory, as it keeps its sessions file.

Markers persist on disk regardless. `GET /api/file` sweeps markers whose
`expectsReply` flag references a session that is no longer open and clears
the flag (marker preserved). It also clears a question whose ask a restore
closed as `file_untrusted` while its session stays open (#273). The session
keeps those questions in `closedQuestions` (comment id and file), saved with
it: a later restore clears their flags in the files it trusts again, and the
sweep clears any it meets on a read. A read with something to clear waits
for the rewrite and answers with the cleared content and its mtime, since
the page opens its watch only after the read and would miss the broadcast; a
read with nothing to clear is not delayed. A post-restart `mdr_wait` on an
unknown session gets a graceful "re-read the file(s)" result instead of an
error.
A call that loses the server itself gets `ServerUnreachableError` from
`server/mcp-stdio/client.ts` instead of Node's bare `fetch failed` (#116): either
nothing is listening (`ECONNREFUSED`), or the connection dropped mid-request or
mid-body (`UND_ERR_SOCKET`, `ECONNRESET` and the like). The message says which,
and that the review may still be there once the server is back: if the call
was only waiting for the reader, call it again to keep waiting; if it was
posting comments or questions, the post may already have landed before the
connection dropped, so re-read the file(s) first rather than risk posting the
same thing twice. The three long-poll methods (`waitForSession`,
`waitForReview`, `waitForAsk`) retry the same request every second on
`ServerUnreachableError`, for up to `RECONNECT_WINDOW_MS` (2 minutes) from the
first failure but never past the poll's own deadline, before this error ever
reaches the caller, so a restart that comes back quickly is invisible to the
agent. Each of the three takes an optional trailing `signal`, used only to
stop that retry early (an already-aborted signal skips straight to
rethrowing the last error, and an abort during the between-attempts sleep
wakes it immediately) and never handed to the underlying fetch, so a request
already in flight still runs to the server's own timeout; the MCP handler
passes the tool call's own cancel signal through for this. A retried request
asks only for the seconds the poll had left, which
keeps one tool call within its usual length (MCP hosts cap a call; Codex at
120 s). If the server is still down, the agent's next call relaunches it
through `ensureServerRunning`. Every other client method still
fails once and reports it. `guardServerErrors` wraps every client method, body
reads included, and the retry sits on top of it, so a failure on a retry
attempt is re-guarded the same way as the first one. Client-side
timeouts, other network codes, a caller's abort and HTTP error responses pass
through unchanged, so a long wait that times out is never reported as the server
being gone. Only a failed post (`postAgentComments` in `mdr_ask`,
`postReviewBatch` in `mdr_comment`) comes back as an `isError` tool result;
everywhere else, including `mdr_ask`'s wait for the reply and `mdr_comment`
opening a new session, it surfaces as the MCP error. `mdr_ask` is the one
exception to "surfaces as the MCP error": when its wait for a reply gives up
with `ServerUnreachableError`, the handler catches it and returns a specific
result instead, since `postAgentComments` already succeeded (the question is
on record even though the reply never arrived), calling `mdr_ask` again for
it risks posting a duplicate, and the reader's eventual answer can only be
picked up by re-reading the file. Known gap: under `npm run dev`
the client talks to Vite, whose proxy answers a dead backend with an HTTP 500,
so the dev setup still sees a plain HTTP error.

**Config and system**

- `GET /api/config` — initial file, directory, home dir
- `GET /api/version`: `{ version, latest?, updateCheckPending? }`; `latest` is
  present only when the update checker knows a published version strictly
  newer than `version`; `updateCheckPending: true` is present only while the
  checker's registry fetch is in flight (see Update checks below)
- `GET /api/platform` — `{ platform, canTrash, testTrash? }`. `canTrash` is true on macOS, Linux and Windows (and whenever the e2e trash folder is set, below); on any other system the page shows no Move to Trash. With `platform: 'win32'` the page says Recycle Bin wherever it says Trash elsewhere (`src/lib/trash-name.ts`), and so do the route's messages. `testTrash: true` appears only when the server runs with `MD_REDLINE_INTERNAL_TEST_TRASH_DIR`; the file-actions e2e spec refuses to run without it
- `GET /api/preferences` / `PUT /api/preferences` — user preferences, persisted
  to `~/.md-redline.json`. The server whitelist (`SETTING_SANITIZERS` in
  `server/preferences.ts`) is a mapped type over the client `AppSettings`
  (`src/lib/settings.ts`), so adding a settings field on the client without a
  server sanitizer is a compile error. To add a setting: add the field plus
  default to `src/lib/settings.ts` (`AppSettings`, `DEFAULT_SETTINGS`,
  `parseSettings`), then add its one-line sanitizer to `SETTING_SANITIZERS`.
  A round-trip test in `server/preferences.test.ts` backstops the whitelist.
  Two keys sit outside that whitelist: `updateCheck` (`{ latestKnown,
checkedAt }`) is the server-owned npm registry cache, written only by the
  update checker, and `PUT /api/preferences` strips it from any client body;
  `updateDismissedVersion` is the viewer's per-version dismissal of the
  update notice and is written by the client like any other setting.
- `GET /api/favorite-files` / `POST /api/favorite-files` — the reader's favorites (`server/favorite-files.ts`, routes in `server/routes/favorite-files.ts`), kept in `~/.md-redline/favorite-files.json` as `{ version: 1, paths }`, newest favorite first, at most 100. Not in `~/.md-redline.json`: an older server sharing the home rewrites preferences without keys it does not know and would drop them. GET answers `{ paths }`. POST takes one operation and answers `{ paths, path, changed }`, the list after it, the path (for an add the canonical path stored; for a remove the entry it took out, else the canonical or given path), and whether the operation added or removed the path (false for an add of a path already in, which only moves it to the front, and for a remove of one already out), applied under the file lock so windows and processes never write a whole list over each other: `{ op: 'add', path }` resolves the path as a read does (`~` expanded, relative to the server's folder, symlinks followed) and needs an existing file inside the allowed roots whose resolved path is markdown (else 400, 403 or 404), stored under that canonical path and moved to the front (the file is checked again under the lock, so a favorite racing a rename or trash in another window is refused rather than left on a dead path; a new favorite on a full list is 409, never dropping the oldest); `{ op: 'remove', path }` drops, in one write, the path as given if it is a favorite, else its canonical form when it still resolves (never both, so a path that now leads to another favorite leaves that favorite alone), with no access check, so a favorite for a gone or untrusted file can always be removed. Paths are non-empty, at most 4096 characters, no NUL. Adding a favorite reads nothing and grants nothing. Renames and trashes in the app update the list themselves (see `POST /api/files/rename`)
- `POST /api/grant-access` — grant filesystem access to a new path
- `GET /api/trusted-folders` — `{ folders }`, the saved trusted folders as the preferences have them now (see "Trusted folders"): each `{ path, state, home?, unsaved?, stillOpen?, keeps? }`
- `POST /api/trusted-folders/remove`, body `{ path }` (exactly as listed) — stops allowing that folder at once and answers the new `{ folders }`; 500 `Could not remove the folder` when the preferences could not be read or written, with nothing changed
- `POST /api/reveal` — show a file or folder in the OS file manager. Reveal only: nothing is ever opened or executed. A path that does not exist answers 404 `{ error: 'Not found' }` before any OS command runs. Linux asks `dbus-send` for `org.freedesktop.FileManager1.ShowItems` and, if that fails, falls back to `xdg-open` on a directory only (the folder itself, or a file's parent, passed as `<dir>/.` so a swapped-in file cannot be opened). Any D-Bus failure, including no reply within 5s (exec timeout 7s), takes that fallback. Windows accepts only explorer exit code 1 as success
- `POST /api/shutdown` — graceful server shutdown
- `GET /__mdr__` — dev client health check (Vite only); answers `mdr` with an `x-mdr-api-port` header naming the API port it proxies to

Security defaults in `server/index.ts`: path validation against allowed roots, localhost-only CORS, 10 MB body limit.

**Host allowlist and reverse-proxy fronting** — a Host-header check closes DNS
rebinding by rejecting any hostname that is not loopback. `CreateAppOptions.allowedHosts`,
defaulting from the comma-separated `MD_REDLINE_ALLOWED_HOSTS`, adds extra names
so the loopback-bound server can sit behind a trusted proxy (`tailscale serve`,
nginx, Caddy). Both the header and the allowlist entries are normalized through
the exported `normalizeHostname`, so the two sides cannot drift apart. It strips
a scheme, a protocol-relative `//`, any path, query or fragment, userinfo, a
port, IPv6 brackets and trailing dots, then lowercases. That list is deliberately
generous: an operator pastes whatever `tailscale serve status` or the address bar
gave them, and every form that silently fails to match is a support ticket whose
symptom (all proxied requests 400) points nowhere near the typo. Entries that
normalize to nothing are dropped with a warning. Non-ASCII hostnames must be
written in punycode, since that is what a browser puts in the Host header. A Host
header that is present but empty is checked and fails closed. The bind address is
never affected.

There is no authentication anywhere in the server, so setting `allowedHosts`
moves the trust boundary from this machine to whatever can reach the proxy.
Two consequences worth keeping in mind when adding routes: `trustedRoots` is
stripped from `PUT /api/preferences` because a server trusts the saved folders
it finds (accepting it let a client grant itself a directory and read it back
after a restart), and every route that lets a caller
direct a change must use POST or PUT, the two verbs the `application/json` guard
checks. See "Reaching md-redline from another device" in `docs/guide.md` for the
operator-facing version.

**Trusted folders** (`server/trusted-folders.ts`, #412) are the only folders
the server opens files in. Two kinds: the ones it was started with (its start
folder unless `trustCwd: false`, the folder of the file or the folder named on the
command line), which last until it stops and take no slot; and the saved list,
`trustedRoots` in `~/.md-redline.json`, at most `MAX_TRUSTED_FOLDERS` (50) when
adding (a longer list from an older version is kept).

- A saved entry is compared as text with the request's real path, and never
  looked up to allow it. So a drive that is not plugged in keeps its entry and does
  not hold up a start (#419), and a folder replaced by a link opens nothing. An entry
  that is not a full path (`isFullPath`; an empty one would mean the whole disk)
  opens nothing either.
- An older md-redline started beside this one still drops the entries it can't reach
  from the saved list.
- Startup writes only the first list: when `trustedRoots` was never written, the
  home folder (`defaultTrustHome`) and the folders of the recent files, under the
  preferences lock and only if there still is none. Nothing is ever dropped from the
  list on its own.
- `grant` answers `saved`, `unsaved` (allowed until the server stops, #420; also when
  only a start folder covers it) or `full`. `remove` takes one entry off by its exact
  text and applies at once: requests are refused, anything that was waiting for its turn
  or for the disk is checked again right before a file is changed or its contents given
  out (`assertAllowed`), and files in it are no longer watched. Their streams get an
  `error` frame with the reason `access_denied`, on which every page that has the file
  open says it lost access (`noteRefused`, without a read, which could wait on a sleeping
  drive); they stay open and follow the file again once the folder is allowed. A stream
  opened for a refused file gets the same frame and waits the same way.
- Comment drafts are the one thing still taken for a refused file, by the full path the
  page has and only with `basedOn`: they are the reader's own words, kept in
  `~/.md-redline`. The answer only says they were taken, and they are not read back until
  its folder is allowed.
- Another running server takes a change in within about two seconds (`follow`, which reads
  the list again on a timer, only in the real server process), and `list` reads the
  preferences again first. An older version goes by the list it started with.
- Each listed folder has a `state`: `ok`, `unreachable` (gone, or no answer in 300 ms),
  `moved` (the path leads to another folder now), `invalid` (not a full path) or
  `unknown` (not reached in time). At most two are looked up at once, since a lookup
  on a sleeping share can't be called off. `stillOpen` names what would still let
  md-redline open it once removed: another folder in the list (`by: 'folder'`) or one
  it was started with (`by: 'start'`). When nothing would, `keeps` names the listed
  and start folders inside it, which stay open.

**Environment variables** that a user sets use the `MD_REDLINE_` prefix. New
user-facing variables take the prefix.

Two aliases predate the convention and still work, because both shipped and are
documented in the config table in `docs/guide.md`: `MDR_BROWSER` for `MD_REDLINE_BROWSER`,
and a bare `PORT` for `MD_REDLINE_PORT`. Do not remove either without a major. In
both pairs the prefixed name wins, but only if it is non-EMPTY. Blank counts as
unset everywhere, because a plain `??` keeps an empty string and an empty string
is rarely harmless: `MD_REDLINE_PORT=""` used to beat a working `PORT` and reach
`Number.parseInt('')`, and the resulting NaN aborted startup with "No available
port found (tried NaN-NaN)"; an empty `MD_REDLINE_HOME` resolved
`.md-redline.json` against the current working directory, so trusted roots were
written wherever the user launched from and never persisted.

One resolver per variable, imported by every reader: **more than one place reads
the same variable, and the readers have to agree.** `vite.config.ts` resolves the
API port to aim its dev proxy, `server/index.ts` resolves it to decide what to
bind, `bin/cli.js` resolves it to seed the fallback scan that finds a running
server, and `server/update-check.ts` resolves the home directory independently of
`server/index.ts` (the update checker is constructed with no `homeDir` option, so
that read is live in production).

Three inline copies is what that replaced, and they did disagree. `PORT=7100`, the
alias the README documents, bound the server and aimed the proxy at 7100 while the
CLI scanned from 6373, because the CLI's copy read only the prefixed name; the CLI
could then find the server through the port file or not at all. A blank
`MD_REDLINE_PORT` aborted the server with "No available port found (tried
NaN-NaN)" and killed `npm run dev` with `ERR_SOCKET_BAD_PORT`, while the CLI
quietly fell back to 6373. Only a malformed value like `7100nonsense` was
consistent, and only because all three truncated it the same way; all three now
reject it. Add a resolver and import it; never inline a second copy.

The port resolvers live in `bin/ports.js`, not in `server/env.ts`, and that
location is deliberate. `bin/cli.js` reads the API port too, to seed the
fallback scan that locates a running server when the port file is missing or
stale, and it is a dependency-free CLI with no build step, so it can only import
plain JavaScript. `bin/` is also what package.json ships next to `dist/`, so the
module is present in an npm install. `server/env.ts` re-exports it, esbuild inlines
it into `dist/server.js`, and `vite.config.ts` reaches it through `server/env.ts`.
Three readers, one function. Types come from the JSDoc in the module itself.
They used to come from a hand-written `bin/ports.d.ts`, because at the time
`allowJs` really would have typed every `bin/` import as good as `any`: the
sources carried no annotations to infer from. Once `tsconfig.bin.json` went
strict they do, so the declarations were deleted and `server/` reads the
implementations. A wrong argument to any of them is a build error again, which
is what the declarations were for, except that nothing had ever checked THEM
against the code they described.

**Which running server a command acts on is `serverProbeOrder`** (in
`bin/server-control.js`, with the rest of finding and acting on a running
server, rather than in `ports.js`, which resolves what port to bind)**, and the
order is a correctness property.** A port `MD_REDLINE_PORT` names is the ONLY
candidate (#58): `findServerPort` probes it and nothing else, so with nothing
there `mdr` starts a server on it, `mdr mcp` does the same, and `--stop` says
"mdr is not running on port N" and stops nothing. Falling back to the recorded
server (what #36 first specified) opened files inside a different instance and
could shut it down to "upgrade" a server nobody named. That port is also bound
exactly: the server does not scan upward from it, since the CLI would never look
there, and if another program holds it the CLI fails at once with "port N
(MD_REDLINE_PORT) is in use by another program" rather than waiting out the
start. Only mdr's own variable is strict (`resolveStrictApiPort`): the `PORT`
alias is a generic name other apps export (Next.js reads it), so a port it names
is probed first but keeps the fallback and the upward scan. With nothing named,
the port file comes first, then the
scan ranges, deduped. The port file records whichever server started last, so
consulting it before a named port meant a command aimed at one instance acted on
another and said it succeeded: `--stop` killed the wrong server, and a plain
`mdr` attached to it.
Deciding this needs `resolveNamedApiPort`, not `resolveApiPort`, because that
one answers 6373 both to an explicit `MD_REDLINE_PORT=6373` and to nothing set
at all. With nothing named the port file still comes first, and has to: it is
how a server that scanned upward past a busy default is found.

`bin/fs-atomic.js`, `bin/file-lock.js` and `bin/home-dir.js` live there for the
same reason, and it matters more for them: the CLI writes `.md-redline.json`
(`mdr --restrict`, and the trust disclosure reads it) while the server rewrites
it on every boot. A second copy of the retry would drift, and a second copy of
the lock would not be a lock at all, since two writers taking different locks
are not serialized against each other. `resolveHomeDir` is in the same set for a
sharper reason: a lock is only shared if both sides compute the same PATH, and
under `MD_REDLINE_HOME` a CLI using bare `homedir()` locked and wrote a file the
server never read, then reported success. `server/fs-retry.ts` re-exports the
first, `server/env.ts` the third; `server/preferences.ts` imports the second
directly.

The lock covers `.md-redline.json`, and documents by way of
`server/document-lock.ts`. Claude Desktop's MCP config gets the
atomic write, which is what keeps a bounced or interrupted write from
truncating every other MCP server out of it, but NOT the lock: Claude Desktop
does not take ours, so a read-modify-write there still races that app. Nothing
in this repo can fix that; `mdr mcp install` is a one-shot the user runs
deliberately, which is what keeps the window small.

**`bin/` is checked by `tsconfig.bin.json` (`checkJs`) and its own eslint block.**
It has no build step, so before those existed eslint matched none of it and
exited 0 having checked nothing, which reads exactly like passing, and `tsc`
never saw it at all. A call to an undefined function survived both gates. The
config now runs the same `strict` as `tsconfig.node.json`, so a JS file here is
held to what a TS file is held to in `server/`; types are carried in JSDoc,
since there is no build step to strip anything. The CLI body is checked too,
which is why it is `bin/cli.js` and not `bin/md-redline`: an extensionless file
matches no glob `tsc` accepts, and that name is the published command and cannot
change. What is left unchecked is the shim itself, which is why it does nothing
but import.

The `include` list names `bin/**/*.js`, `bin/**/*.test.ts` and the browser stub
one at a time, and must stay that way. A `.d.ts` caught by a wider glob SHADOWS
its `.js`: TypeScript drops the implementation from the program and checks the
declaration instead, which silently stops checking the file. Nothing here is a
`.d.ts` today, and that list is what keeps a new one from quietly turning a
checked module back into an unchecked one. After editing it, confirm what is
actually in the program with `tsc -p tsconfig.bin.json --listFiles`.

**`server/` imports these JS modules directly, under `allowJs`.** There are no
hand-written declarations any more. They existed because untyped JS would
otherwise have come across as `any`, which stopped being the case when this
directory went strict: the JSDoc is now complete enough to type every importer,
and a wrong argument in `server/` is a build error. The rule that replaces them:
a JS module in `bin/` is only as good as the annotations on it, so anything
`server/` imports has to stay inside `tsconfig.bin.json`'s include, which is
what actually checks those annotations. `allowJs` alone would infer, not check.

`MD_REDLINE_REGISTRY_URL` and `MD_REDLINE_BASE_URL` keep a plain `??` by choice:
both are development or background-only, and a blank value fails visibly at the
first fetch rather than quietly doing the wrong thing. `NO_UPDATE_NOTIFIER` and
`CI` are presence-checked on purpose, per ecosystem convention, where an empty
value counts as set.

Two further sets are deliberately outside the rule. `MD_REDLINE_INTERNAL_BROWSER_*` are
set by `bin/cli.js` and expanded by the Windows `cmd` it spawns, never read
through `process.env`, so a `process.env` grep will not find them: they are an
argument-passing mechanism rather than configuration. `MD_REDLINE_INTERNAL_NO_CWD_TRUST`
is set by the desktop app when it starts the server (see the desktop section) and
is not for users. `RELEASE_SKIP_CI_CHECK` and
`RELEASE_SKIP_CLAUDE` are local to `scripts/release.mjs`.

**Ports and loopback discipline** — the API server binds IPv4 loopback only
(`127.0.0.1`), default port 6373 ("MDR" on a phone keypad; overridable via
`MD_REDLINE_PORT`), scanning up to 10 ports from there if taken. The Vite dev
client uses 5188 (`MD_REDLINE_VITE_PORT`, resolved in `bin/ports.js` so the CLI
and `vite.config.ts` agree), same scan. A dev client's `/__mdr__` answer carries
an `x-mdr-api-port` header naming the API server it proxies to, and the CLI only
opens or stops a client whose header matches the server it chose
(`findClientPort(apiPort)`), and never looks for one in production, where the
server serves its own page (#58). Before that, `mdr file.md` opened whichever
dev client answered first, which could show another instance's files, and
`--stop` swept another instance's dev server. In a checkout with no `dist/`,
`mdr` starts `npm run dev`, whose server and client each work out the API port;
when the default is taken the CLI names the next free one for both
(`devPortEnv`, #219), since the client would otherwise go on proxying to
whatever holds the default. The CLI (`bin/cli.js`)
probes, kills, and opens browser URLs with `127.0.0.1`, never `localhost`:
`localhost` resolves to `::1` first, so when another app holds the same port
number on IPv6 (Next.js/Nest commonly squat 3000-3010), a localhost probe
reaches that app and the CLI goes blind to its own healthy server. The CLI also
scans the legacy 3001-3010 range so it can find, upgrade, or stop pre-6373
servers. The server records its port in `$TMPDIR/md-redline.port` for the CLI's
fast-path lookup and removes it on exit only if it still owns the recorded port
(`removePortFileIfOwned`). Every server writes that one file whatever its
`MD_REDLINE_HOME`, so `findServerPort` passes the CLI's own home to
`checkServer`, which then accepts only a server whose `/api/config` `homeDir`
matches. A server with another home, such as the e2e suite's on 3101, is never
opened, stopped or upgraded by a plain `mdr`. If one holds a strict
`MD_REDLINE_PORT`, the start error names it as an mdr with a different home.
After starting, the browser open and the MCP base URL resolve their port through
`requireAppPort`, which retries for 3s and then fails with a "not responding"
error rather than falling back to the default port unchecked. Homes compare by
native realpath, so a symlinked or (on a case-insensitive volume) differently
cased spelling of the same home still matches, and `resolveHomeDir` makes a
relative `MD_REDLINE_HOME` absolute so `/api/config` never reports a bare `.`.

**Browser launcher** — the CLI opens the resolved URL in the OS default
browser: `open` (macOS), `xdg-open` (Linux), `cmd /c start` (Windows). Set
`MD_REDLINE_BROWSER` to override with an explicit command that is spawned with the URL
as its argument. Every launch goes through `spawnDetached`, which on Windows
must pass `detached: true` (opt-in per call) so the child outlives the CLI's
near-immediate exit; without it the launcher is torn down before it runs. The
long-lived server deliberately stays non-detached, since a detached child gets
its own console window on Windows that `windowsHide` cannot suppress under
`shell: true`. The undocumented `mdr __open <url>` subcommand runs only the
launcher and exits; the browser-open regression test
(`bin/open-launch-cli.test.ts`) drives it with `MD_REDLINE_BROWSER` pointed at a stub.
The undocumented `mdr __port` prints the API port the CLI resolved and exits, which
is the only way to observe it: that value only seeds the fallback scan inside
`findServerPort`, and `--stop` would kill whatever it found. The same test file uses
it to prove the CLI agrees with the server and `vite.config.ts`.

**Desktop app hand-off**: on macOS a plain `mdr [target]` (and the MCP review
open) first tries the desktop app through `open mdr://open?...` and falls back
to the browser launcher when that fails, which it does at once and without a
prompt when no app has registered the scheme. `shouldPreferApp`
(`bin/app-handoff.js`) allows the attempt only with no browser override, no
named port (`MD_REDLINE_PORT` or `PORT`, even one inside the app's range), for
the user's own home, and for a server port inside the app's scan range
(6373-6382): the link carries only a path or review id, and the app finds its
server on its own (port file, then scan), so any other instance stays on the
browser with its exact URL. `--browser` skips the app, `--no-open` starts the server and opens
nothing (the app boots the stack with it). `bin/app-open-cli.test.ts` drives
the real CLI against a fake `open` on PATH (macOS only).

The undocumented `mdr __find-server` prints which running server this invocation
would act on (or `none`) and touches nothing, which is the only way to observe
that choice: every other command that makes it then either kills the server or
opens a browser at it, and neither is something a test can do to a developer's
machine. `bin/find-server-cli.test.ts` drives it against fake servers with the
port file redirected via `TMPDIR`. `mdr __find-client <apiPort> [--dev]` does the
same for the dev client (`--dev` forces dev-mode scanning, since a checkout with
`dist/` built counts as production).

The undocumented `mdr __first-launch` prints which trust disclosure this
invocation would print (`seeded`, `unreadable` or `configured`) and exits, for
the same reason: the answer is otherwise a line or two of text in the middle of
a real startup. `bin/prefs-cli.test.ts` pins all three.

The three-way split exists because the two obvious answers are both wrong. A
returning user should not be greeted as a newcomer, but staying silent when the
prefs file is UNREADABLE hides something they need: the first-launch branch of
`createTrustedFolders` fires on `trustedRoots === undefined`, an unreadable file is
indistinguishable from that, and the branch applies the home-directory seed in
memory even though it refuses to persist it. So a user who ran `mdr --restrict`
gets home trust back for that session, silently, which is exactly what they opted
out of. `unreadable` says so in its own words rather than welcoming them.

**CLI stale-server upgrade**: on every plain `mdr` invocation,
`ensureServerRunning()` in `bin/cli.js` asks the running server for
`GET /api/version` and compares it to the CLI's own version (read from the
`package.json` next to the installed bin). On any mismatch it prints
`Upgrading mdr <old> → <new>...`, gracefully shuts the old server down
(`POST /api/shutdown`, falling back to a port kill, see **Stopping a server**),
and respawns from the code on disk. Nothing is downloaded here:
`npm install -g md-redline@latest` (or a version bump in a linked dev repo)
is what puts new code on disk; this path only stops the long-lived background
server from serving stale code after that has happened. The same check runs
before every `mdr mcp` tool call. It compares against the version on disk at
that moment (`readInstalledVersion` in `bin/version-compare.js`), not the one
the process started with, so a long-running `mdr mcp` whose install was
upgraded under it accepts the upgraded server instead of restarting it on
every call (#134). When `package.json` can't be read (an install mid-write),
it keeps the running server. Under `mdr mcp`, `console.log` goes to stderr,
since stdout is the MCP protocol channel.

**Stopping a server**: `mdr --stop` and an upgrade both ask the server to exit
(`POST /api/shutdown`) and kill its process only when that fails
(`stopServerOnPort` in `bin/server-control.js`). The kill finds the process with
`lsof`, or `netstat` on Windows, and its own result is not trusted: `lsof ... |
xargs kill` hides that `lsof` is missing, which made `--stop` report success over
a server that kept running (#590). `serverMayBeUp` decides instead. Once a server
was found, one that stops answering still counts as running (`checkServer`, which
finds it in the first place, says the opposite), and an answer that isn't mdr's
means it is gone, since macOS lets another app hold the same port number on all
interfaces. While the server is there, `--stop` says it could not stop it, exits
with 1, and leaves the port file and the dev client alone; an upgrade says so and
keeps using the old server. `bin/stop-cli.test.ts` runs both with nothing on
`PATH`.

**Update checks**: `server/update-check.ts` checks
`<registry>/-/package/md-redline/dist-tags` once a day, from the server, never
blocking startup or a request. The registry defaults to
`https://registry.npmjs.org`, overridable via `MD_REDLINE_REGISTRY_URL`. A
strictly-newer published version is compared with `isNewerVersion` in
`bin/version-compare.js` (strict `x.y.z` compare; prerelease or malformed
versions never trigger a notice) and cached as `updateCheck` in
`~/.md-redline.json` (see `PUT /api/preferences` above). Presence of
`NO_UPDATE_NOTIFIER` or `CI` (any value, including empty) in the server
process's environment disables the checker entirely. The CLI performs no env
check of its own: it only relays whatever `latest` the running server's
`GET /api/version` reports, so suppression follows the environment the server
was started with, not the shell running `mdr`. `updateCheckPending` on that
endpoint is true while a registry fetch is in flight (always at boot until
the first check resolves or a fresh cache is read; absent when the checker is
disabled). After opening the browser, the CLI polls the endpoint for up to
6 seconds while the flag is set (`waitForUpdateCheck`), so a just-started
server's first check can land before the CLI decides whether to print the
terminal update notice.

## MCP stdio server

The MCP server exposes seven tools.

**`mdr_request_review`** — An AI agent calls it with `{ filePaths, enableResolve? }` to
create a user-initiated review session. The server opens the browser with
`?review=<sessionId>`, and the tool long-polls `/wait` (90s re-poll cycle; pass the
returned sessionId back to continue) until the human sends batches or finishes. Each
batch returns `{ status: 'batch', prompt, commentIds }`; finish returns
`{ status: 'done', prompt?, commentIds? }`. A batch queued while the agent was busy
is folded into that finish result, so the agent still sees those comments.
A call that loses its connection gets the answer it missed on the next call with the same
sessionId (`?poll` on `/wait`), so a first call that ends that way names the sessionId in
its error (`LOST_WHILE_WAITING`).

**`mdr_ask`** — Called with
`{ sessionId, questions: [{ filePath, anchor, text, author?, contextBefore?, contextAfter? }] }`
to post anchored questions to the user mid-task. Works on BOTH session origins; the
flagship case is asking a clarifying question about the user's review comments using
the sessionId from a `mdr_request_review` handoff. Question markers are inserted with
`agentInitiated: true`, `expectsReply: true`, and `sessionId`. The tool returns:

- with the reply text the moment the user has answered every question inline
  (the file-save sweep resolves the ask; no End review click needed), or
- with whatever partial replies exist when the user clicks End review / Finish
  review, or
- empty-handed (`no_reply` + reason) when the session ends another way.

Answered markers keep the question and the reply as a thread; unanswered markers
are preserved with `expectsReply` cleared (a record of "asked, no answer").
Only one ask can be pending per session at a time.

A question may give `commentId` instead of `anchor` to ask on an existing thread,
e.g. to answer a Discuss verdict from `mdr_critique`. v1 accepts only an agent-authored
(`agentInitiated`) top-level comment that is not an unsent decision (400
`commentId must name an agent comment`); a marker whose `sessionId` names a different session that is still open is refused (400 `commentId must name a thread from this session`); a resolved one is reopened. The server
appends the question as an agent reply (`agent: true`), records its id as the
question's `afterReplyId` (the ownership token), and sets `expectsReply` and
`sessionId` on the marker. Only replies after that reply that are not the agent's
answer it (a deleted question reply means no answer). One live question per thread
across all sessions, checked under the file lock (409
`that thread already has a pending question`). The agent's own `mdr_comment` reply on that
thread does not answer it: only the reader does. Every way such an ask ends (reply,
release, End review, finish, abort, `/reply`, a restore that closes it) keeps the
thread and its replies and only drops `expectsReply` and puts back the `sessionId` the marker
had before (dropping it when there was none), and only while the marker's `sessionId` and token
still match the ask. A question that reopened a resolved thread records the old status
(`reopenedFrom`, persisted with the ask and with a restore's closed questions); ended with no
reader reply after it, the thread is resolved again. The agent hears its answer before that
write, which can wait behind the ask's other files, so until it lands the store keeps what the
thread is owed (`owedHandBack`, not saved across a restart), and a question asked on the thread
in between reads it as already handed back: it records the first owner, and the old status, not
the asker's (#330). A hand-back that finds the thread claimed by another ask leaves it alone, and
an ask that is then refused does it instead (`abandonClaims`). The save that answers such a question
returns the mtime of the save itself, not of the hand-back write after it, so an editor save
queued on the old text gets a 409 rather than undoing the hand-back. Every server-side rewrite
(`transformFile`) also moves the file's mtime past the conflict check's 1 ms same-version window
(`ensureMtimeMoved` in `server/mtime-step.ts`), so a hand-back landing in the same millisecond as
the save still reads as a newer version. The read-time stranded-marker sweep skips a thread with a
live question on it, so an older ask a restore closed there never clears a newer question's flag.
It also leaves a question whose session another server on this machine has open, told by that
server's saved sessions file (`sessionsOpenElsewhere`): a server with an open review saves its file
at least once a minute and right before it writes a question (`persistBeforeAsking`), so one older
than the restore window belongs to a server that is gone (#333), unless a server on the port in
the file's name still answers for the session, or is too slow to say: after a sleep every file is
old until the next save (#540). The agent routes ask the same under the file lock, so a question on such a thread is
refused as it is on this server's own (409 with one waiting there, 400 when that review only owns
the thread), and an agent's plain reply leaves the waiting question pending. They also ask a server
with a fresh file whether it still runs (`running`), so one that crashed refuses nobody; the sweep
does not, since that server can be started again and restore the question.
While a close is held (a deck being sent), a conditional close (silence, heartbeat expiry) is
re-checked at replay and is replaced by any explicit close that follows, such as End review. The same release runs when the ask is answered through the inline-reply
sweep, whether from `PUT /api/file` or the restore sweep. A failed registration
removes the appended reply and restores the marker's previous flags and status.
The inline-reply sweep also runs once right after registration and on restore, so
a reply saved before the ask existed is delivered.

**`mdr_comment`** — Agent-initiated review; the reverse direction of
`mdr_request_review`. The agent calls it with:

```ts
{
  // Exactly one of these two names the target session:
  filePaths?: string[]           // absolute paths, length >= 1; opens a new session
  sessionId?: string             // post into a session that already exists

  comments?: Array<{             // new top-level comments
    filePath: string             // must appear in filePaths[] (filePaths form)
    anchor: string               // exact text in the file
    text: string                 // the feedback
    author?: string              // agent name shown in the UI
    contextBefore?: string
    contextAfter?: string
  }>
  replies?: Array<{              // replies to existing comments
    filePath: string
    commentId: string            // existing top-level comment id
    text: string
    author?: string
  }>
  enableResolve?: boolean
}
```

At least one of `comments[]` or `replies[]` must be non-empty. Passing both
`filePaths` and `sessionId` is rejected, as is passing neither.

In the `filePaths` form the tool opens the browser at the session URL
(`origin: 'agent'`), writes the markers, and returns IMMEDIATELY
(fire-and-forget). The result instructs the agent to call `mdr_wait` with the
returned sessionId. Partial-anchor failures are surfaced as `failedComments[]` /
`failedReplies[]`, and a failed multi-file batch rolls back the markers it
already wrote.

In the `sessionId` form the batch is posted into the named session and that
sessionId is returned unchanged — no `grantAccess`, no `createSession`, no
browser tab. This is the only way to reach the user-origin session an
`mdr_request_review` handoff opened: `findOpenSession` filters dedupe on origin
(agent- and user-origin sessions have incompatible terminal-state semantics), so
the `filePaths` form always mints a second session for a file the user is already
reading, costing a duplicate tab and a second banner row. Use `sessionId` for
replying in-thread as work lands. Path validation is the server's: `/agent-comments`
resolves every path and rejects any outside the named session's `filePaths`, which
is stricter than the client-side `filePaths[]` membership check.

Do NOT follow a `sessionId`-form post with `mdr_wait` unless you opened that
session with `mdr_comment` yourself. `mdr_wait` long-polls `/agent-wait`, which
409s on user-origin sessions, so calling it on an `mdr_request_review` handoff
errors. The result text says which continuation applies; for a handoff it is
`mdr_request_review` with the same sessionId.

**`mdr_review` was renamed to `mdr_comment`.** The old name is still accepted
on a `tools/call` so a saved prompt or pinned agent config keeps working, but it
is NOT advertised in `tools/list`. The name was the last thing competing for "I
want to review X in mdr": it is a closer lexical match for that sentence than
`mdr_request_review` is, and a client that weights names over descriptions would
keep picking it however the descriptions were worded.

**Picking between `mdr_comment` and `mdr_request_review`.** The two are named
from opposite points of view: `mdr_comment` is the agent reviewing,
`mdr_request_review` is the human reviewing. "I want to review spec.md in mdr"
therefore names the wrong one lexically, and the failure is not quiet, since
`mdr_comment` writes markers into a file the user only meant to read. Both
descriptions carry the disambiguation, and `mdr_request_review` claims those
phrasings in its first sentence. Keep that split intact when editing either.

**`mdr_wait`** — `{ sessionId }`. Blocks (90s re-poll cycle via `/agent-wait`)
until the user clicks End review. Returns "done, re-read the file(s)" on End
review, a reason-specific message on other terminal paths (cancelled, tab closed,
agent_silent GC, finished), `pending` when the agent should re-poll, and a
graceful "session unknown, server may have restarted" result on 404. The two-tool
flow `mdr_comment` (post) → `mdr_wait` (block) applies to the `filePaths` form only.
A `sessionId`-form post into a session you did not open does not get a `mdr_wait`;
see the caveat under `mdr_comment` above.

Server-side GC: if a session has `origin='agent'` and no comments are posted within
5 minutes with no MCP heartbeat, the session is aborted with `reason='agent_silent'`.

**`mdr_add_files`** — `{ sessionId, filePaths }`, at most 64 paths. Non-blocking. Widens an
open session of either origin with more files (#117) through
`POST /api/review-sessions/:id/files`, after granting access the same way the creating
tools do. Files the session already covers are skipped, and the result says which were
added. A session that has ended (409, or 404 with `Session not found`) can't grow: the tool says so and
points at starting a new review. A bare 404 means the server predates the route, and the tool
says to restart mdr. The reviewer's open tab opens the added files by itself (below), so the tool opens
no browser. When `mdr_comment`, `mdr_ask` or `mdr_critique` is rejected for a file outside the session, the
error tells the agent to add it with `mdr_add_files` first (`withAddFilesHint`).

**`mdr_baseline`** — `{ filePaths, agentName? }`, at most 64 paths. Non-blocking. Asks the
server to store a copy of each file as it is now; the route checks allowed roots itself,
so there is no separate grant-access call. Files the agent is about to create may be
included and are saved as empty. `agentName` only sets the diff label: it is trimmed, cut
to 64 characters, and dropped when empty, and never fails the call. An agent that edits a
document and then calls `mdr_request_review` must call this first, or the reviewer's diff
button stays disabled on that first round (only the reviewer's own clicks capture a
reference otherwise). Calling it after editing does not help, since the copy would already
contain the edits; both tool descriptions say so. The result tells an agent that already
has a review session open to continue it by `sessionId` rather than passing file paths
again. The server keeps the newest copy per path; the browser only uses a copy to fill a
gap (see Diff overlay).
A review handoff also reports back: when the store held no copy for a file in the
session, the `mdr_request_review` result ends with a note naming those files, which is
the only signal an agent gets that it skipped the call.

**`mdr_critique` is a beta feature behind the `enableFocus` setting** ("Critique (beta)",
default off). While it is off, ListTools omits the tool (it reads the saved preferences straight
from disk: no server start, no HTTP, no writes, so agents see a change after their next restart),
`handleFocusToolCall` returns an `isError` result before any grant, session or browser window,
`POST /api/review-sessions/:id/focus` answers 403, and the **Critique** toolbar
button and palette command are hidden. Rendering and Send are never gated: a reader with an existing deck can always
see and send it.

**`mdr_critique`**: Hands the user a deck of decisions about one file and blocks until they
send their verdicts, for "triage this document" style requests rather than a line-by-line
review. Called with:

```ts
{
  filePath: string                // absolute path to the markdown file
  sessionId?: string              // post into this open review instead of one of its own
  author?: string                 // shown on every card; defaults to "Agent"
  decisions: Array<{              // 1 to 30 entries
    anchor: string                 // exact text in the file this decision is about
    contextBefore?: string
    contextAfter?: string
    question: string               // one sentence the user answers by picking an option
    why: string                    // 2-3 sentences: what is at stake, what it conflicts with
    stakes: 'blocks' | 'shapes' | 'minor'
    options: Array<{ label: string; detail?: string }>  // 2 to 4 entries
    suggested?: number             // index of the option the agent recommends
    unless?: string                // required with suggested: what would make the suggestion wrong
    cites?: Array<{ anchor: string; note?: string }>     // other passages the decision rests on (max 5)
  }>
}
```

Without a `sessionId` the tool opens a session for that one file (`grantAccess` + `createSession`, same as
`mdr_comment`'s `filePaths` form, except that it takes no `enableResolve`: nothing in a deck
reads it, so the session takes the reader's own resolve setting) and writes one decision
marker per entry, **ordered by
`stakes` tier first (`blocks`, then `shapes`, then `minor`), the agent's own order within a
tier second**, then opens the deck as the session's one pending ask (`kind: 'focus'`).
Validation mirrors the schema above (`anchor`/`question`/`why` non-empty, `options` 2 to 4,
`suggested` must index an option and comes with a non-blank `unless`, `cites` at most 5 entries with
`cites[].anchor` checked separately; see `warnings` below)
and is enforced twice: the input schema, then the server route, which additionally requires
every `anchor` to actually be found in the file. A failed anchor leaves the file untouched:
the deck is one write, so nothing lands unless all of it does. Only one ask or deck can be
pending per session; call `mdr_critique` again once the current one is sent or closed.

**Into a review that is already open (#503).** With `sessionId` the deck goes into that review,
of either origin, and the tool makes no grant, session or browser tab of its own (the open tab
picks the deck up). The file must be one of the review's (`mdr_add_files` adds one), and an ask or
deck waiting there refuses it with what it is waiting for (`pendingAskError`). An ended review
is refused too, with the advice to call without `sessionId`. Send gives the answers to this
call, as always, and the review stays open. The 201 carries the session's `origin`, so the
result can name the call that goes on with it: `mdr_request_review` with the `sessionId` for
a review the reader started, `mdr_wait` for one the agent opened. A deck that got no verdicts
names the same call (`afterNoVerdicts`): to go on after a cancelled call, or where a restart leaves
the review in doubt, and otherwise, where it ended with the deck, for what the reader left there. The prompt behind the **Critique** button asks an agent that is in a review of the file
to pass its `sessionId`.

A review the reader started has a Send of its own beside the deck. Its comments wait in the
queue, since the agent is busy with the deck, and go out on its next `mdr_request_review`.
One reworded after that is unsent again, so the deck takes it along as it reads now, and
`settleSend` takes it out of the queue (`dropFromQueue`): the agent gets it once. The same
comment waiting from a copy of the file stays, told apart by the file its keys name.

The user sees the cards one at a time in md-redline (`Cmd+.` opens the deck, or the banner's
**Open critique**) and sends the whole deck at once. The tool call blocks on that send, polling
`/asks/:askId/wait` in bounded requests exactly as `mdr_ask` does (a deck can take far longer
than one request may stay open). A successful `/focus` also names the session after `author`,
which is what the banner shows. If the server stays unreachable while waiting, the tool returns
an error saying the deck is still in the file and must not be posted again. Any other poll
failure (an HTTP 500, say) releases the deck and returns an error saying it was withdrawn and
`mdr_critique` can be called again, so a failed poll never leaves the session's ask slot held. Otherwise it
returns:

- `decided`: the deck was sent. The result lists every decision's verdict: `{ option, label }`
  for a picked option, `{ own: true }` with the reader's own answer in `note` (final: apply it as
  written, no follow-up), `{ discuss: true }` with the question in `note` for Discuss,
  or `{ skipped: true }` for a card the user never answered. Each option line says whether it
  matches or overrides the agent's suggestion (`matchesSuggestion` in the data). It also carries
  `comments`: open reader comments written in the file while the deck was open, with their
  replies, which the agent should handle like any review comment (they are not sent again). Only
  sent verdicts count: ones left in the file but never sent are drafts. A Discuss verdict wants a
  reply: ask on its thread with `mdr_ask`, passing that decision's `commentId` and the returned
  Session ID (see `mdr_ask` above); the reader answers in the card's reply field and the answer
  comes back through the ordinary inline-reply sweep. Or open a follow-up deck with `mdr_critique`
  once you have acted on the rest.
- `no_reply` (+ `reason`): the same reasons `mdr_ask`'s wait uses (`released`, `tab_closed`,
  `cancelled`, `done_without_reply`, `timeout`, `agent_silent`, plus `send_state_lost` when a
  restart found a sent deck's markers compacted but its stored result gone, or its file unreadable). Verdicts the user
  picked before the session ended were never sent: they are drafts, still on disk in the decision
  markers (a reply carrying `verdict`), and the user may act on them in the file; re-read it rather
  than assuming nothing was decided.

`warnings` in the write's response names any `cites[].anchor` not found in the document; that
citation is dropped and the decision is written anyway. `mdr_critique` never delivers through the
inline-reply sweep that `mdr_ask` uses (a verdict sitting in a marker does not resolve the deck
early): only `POST /decisions/send` resolves it, because the deck is sent as one batch, not
question by question.

The `AskWaitResult` type returned by `mdr_ask`'s wait:

```ts
type AskWaitResult =
  | {
      status: 'reply';
      replies: Array<{ questionIndex: number; text: string }>;
      totalQuestions: number;
    }
  | {
      status: 'no_reply';
      reason:
        | 'released'
        | 'tab_closed'
        | 'cancelled'
        | 'done_without_reply'
        | 'timeout'
        | 'agent_silent'
        | 'file_untrusted';
    }
  | { status: 'pending' }; // a bounded poll ran out; the handler polls again and never returns it
```

`mdr_ask` polls in 90-second rounds rather than one request that parks until the
reply: Node's `fetch` gives up on a response whose headers take more than 300
seconds, so a reader who took over 5 minutes used to get `fetch failed` (#131). The
loop stops on a cancelled call even if its `releaseAsk` failed, and releases the
ask before rethrowing a failed poll, since an ask left pending blocks every later
`mdr_ask` on the session with a 409. Hosts with their own per-call limit (Codex,
120s) can still cut a long `mdr_ask` short: the tool blocks for the whole ask by
design, unlike `mdr_wait`, which hands `pending` back to the agent.

`no_reply` reasons: `released` = the agent cancelled its own tool call (no UI
button produces this); `tab_closed` = browser disconnected; `cancelled` = user
cancelled the review; `done_without_reply` = user clicked End review / Finish
review without answering; `timeout` = session aged out; `agent_silent` = agent
created a session but never posted comments (server GC fired); `file_untrusted` =
the server restarted trusting fewer folders and a question sits in a file outside
them (#255, see Restart recovery). Comments already
written persist in the file; every reason except `agent_silent` tells the agent
to re-read the file(s) since the user may have replied inline or edited the doc.

- `mdr baseline [--hook] [--agent NAME] [--no-start] [paths...]` — save a before copy of markdown files so a later review can show a diff. Built for a Claude Code PreToolUse hook: `--hook` reads the hook's JSON from stdin and takes `tool_input.file_path` out of it. Non-markdown paths are ignored. It posts with `onlyIfMissing`, so the copy from before the first edit of a session survives later edits. It starts a server when none is running unless `--no-start` is passed, and it always exits 0 so a failing capture never blocks the edit it runs in front of. A copy expires after 24 hours, so edits to one file that straddle a day boundary diff from the later copy.

- `mdr sessions [--json] [--kill ID]` — list the review sessions the running server holds open, oldest first: id, origin, caller (the first 12 characters of `clientId`), age, time since the last heartbeat, and file paths with the home directory shortened to `~`. The caller column is how to tell one agent's sessions from per-process callers that each mint their own (#121). `--json` prints the `GET /api/review-sessions` array unchanged, for scripts. `--kill ID` ends one through `POST /api/review-sessions/:id/abort`, the same route as the banner's cancel button, and exits 1 for an unknown or already-ended ID. It never starts a server: with none running it says so and exits 0 (or prints `[]` under `--json`), except under `--kill`, which exits 1. Formatting lives in `bin/sessions.js`.

Install commands:

- `mdr mcp install` — install for Claude Code (writes to `.mcp.json`)
- `mdr mcp install --claude-desktop` — install for Claude Desktop
- `mdr mcp install --claude-code` — explicit Claude Code install

Session lifecycle: each browser tab heartbeats every 10s, and only for sessions
covering a file it has open, never every session the server lists (#114).
The banner renders the same list (`shownSessions` from `useReviewSession`), so a
tab never shows a review it is letting expire; `mdr sessions` sees them all.
Server sweeps abandoned sessions after 30 minutes without a heartbeat
(`HEARTBEAT_TIMEOUT_MS`). If the agent is waiting and the browser disconnects,
the server waits 60s before clearing `waitingForAgent` (which no longer decides what the page shows, see Review banner).

## UI features

### Tab strip

The tabs sit on the frame above the page, in one 34px row, `DocStrip.tsx`
(`[data-doc-strip]`), the first row of the document panel (`[data-doc-panel]`).
The panel itself has no border or fill: the page is its own card
(`[data-doc-page-surface]`, `bg-surface`, a 1px border, 10px radius), holding
the diff bar and the document body (inside an inner wrapper that does the
clipping, with `rounded-[inherit]`, so the card itself does not clip and the
docked review row's menus can hang past its edges), then the review row while a
review is shown. Tabs come first, via
`TabBar`'s `variant="strip"`, as folder tabs: the active tab takes the page's
fill and border and joins the page's top edge, and inactive tabs are muted text
on the frame, with a short hairline between neighbours (and before the open-file
button) wherever neither side is the active tab. A tab is the same width active
or not: every tab has a transparent or real 1px border, the name reserves its
medium-weight width (an invisible `::after` copy), and no tab keeps room for its
close button, which appears on hover (or keyboard focus) over the name's end on
a patch of the tab's own fill that fades into the text. A tab with marks (comment
badge, resolved mark, error dot) instead hides them on hover and shows the close
button in their place. The active tab's top lines up with the sidebar's.
A tab's `title` is the file's full path, the only place the path shows. When two
open files share a name, each tab shows a muted folder label after it
(`[data-tab-folder]`, from `tabDisambiguators` in `path-utils.ts`): the folder
that differs, not the run of shared folders under it (`acme` and `globex` for
`acme/specs/docs/README.md` and `globex/specs/docs/README.md`). Where two labels
would still match, each adds the folder nearest the file that tells them apart,
with `…` over the shared folders between (`north/…/design`). A label never names
only a folder another same-named tab also sits in (`w/a` beside `w/b`, not `w`).
Labels do not repeat in any realistic group (a group of hundreds of tabs can
outrun the space; the tooltip still has the path), and each is at most `TAB_FOLDER_LABEL_CHARS` (14), shortened
around the part that differs rather than off the end (labels that fit are left whole), because dated folders
(`2026-01-05-alpha-rollout`) share long prefixes. The file name is the last
thing a tab gives up: the label shrinks first (`shrink-[100]`). The rule was
picked by a three-model council and checked against 5,000 realistic same-name
groups; keep its tests (`path-utils.test.ts`) when changing it. The "Show all
open tabs" list shows the same labels. The strip is
not inside an `overflow-clip` ancestor (only the page card below it clips),
which is what lets the "Show all open tabs" menu (`tab-list-menu`) hang below it
unclipped. It stays inside the window and no taller than the room under it
(`useKeepInWindow`). It closes like the strip's other menus (`useDismiss`): on a press or
focus outside it, and on Escape, which it keeps to itself, so that Escape does
not also close the find bar. From the keyboard it works as the review's files
menu does (`useButtonMenu`).

Tabs shrink before they scroll. The tabs' scrollport is sized to their natural
widths (flex-basis auto, no `flex-1`) and may shrink; inactive tabs shrink down
to 112px and the active tab to 120px (both capped at 200px), with the file name
truncating. Only past those floors does the scrollport overflow (it scrolls
sideways, and keeps the active tab in view), which brings up one button after the
open-file button: how many tabs are open and a chevron (`tab-list-button`), which
opens the tab list. Whether the tabs overflow is judged as if that button were not
there, so it goes at the width it came at. The open-file button sits right after the
scrollport, not inside it, so a tab can never scroll under it.

Tabs can be dragged into a new order (mouse and pen; a finger on the strip
scrolls it instead). A press drags its tab once it travels
`TAB_DRAG_THRESHOLD` (5px); less is a click. The drag uses pointer events, not
HTML5 drag and drop, because the desktop shell takes native drops for opening
files. The dragged tab follows the pointer, held inside the strip, and lands in
the slot its middle passes (`tabDropIndex`), worked out from where the pointer
would put it so the last slot is reachable while the tab is held at the strip's
end. Near either end of an overflowing strip (32px) the strip scrolls. While
dragging, the order is `TabBar`'s own and the parent hears once, on release,
through `onMoveTab` (`useTabs.moveTab`, `moveTabInOrder`). Escape, a cancelled
pointer, a lost window focus, or a tab opening or closing mid-drag puts the tab
back. A drag never changes the active tab: the click that ends it is swallowed.
The desktop shell's title-bar drag skips buttons, so dragging a tab never moves
the window. `Cmd+Alt+Shift+[` / `]` (the palette's Move tab left / right) moves
the active tab one place, stopping at the ends rather than wrapping. The order
is the one saved with the session, and `Cmd+1`-`Cmd+9` follow it.

A tab opens under the path asked for and moves to the path the server read
(`applyLoadedTabState`) when that differs, a symlink or another spelling.
When the read path is a tab already open and loaded, only the provisional tab
goes: the open one keeps its content and mtime (`keptExisting`), which may be
newer than a response read while one of its saves was on the way, and the
watcher brings any later change from disk.

Closed tabs can come back. `useTabs` keeps the 20 most recently closed tabs
(`closedTabs`, newest first, one entry per path, in memory only) with the
index each had, filled by every close path: Close, Close Others, Close Tabs to
the Right and Close All. A close cancelled at the unsaved-changes dialog
records nothing. While that dialog is up, every other close request (the
palette's Close tab, which can open under it, a tab's x, a tab menu item) is
ignored: the dialog answers for the close it asked about, and its message
names no file. `reopenClosedTab()` takes the newest entry, opens it at its old
index (clamped to the strip) and activates it, or just switches to it when that
path is open again; a file deleted since loads into the usual missing-file
error state. A batch close comes back one tab per call, leftmost first, so each
lands back in its old slot. The entry points are the palette's **Reopen closed
tab** (listed only while there is something to reopen) and the tab menu's
**Reopen Closed Tab** (disabled when there is nothing). There is no browser
shortcut: browsers keep `Cmd+Shift+T`, so the desktop shell binds it through
`window.__mdrReopenClosedTab` (see Desktop shell hooks). The palette's **New
tab** (the open-file button's action, the file picker) and **Close tab** (the
active tab, through the same unsaved-changes guard as its x) sit beside it.
All three work in a browser; their keys (`Cmd+T`, `Cmd+W`, `Cmd+Shift+T`)
are the desktop app's, so the palette shows them only there.

A reopened tab is fetched again, which takes a few milliseconds; what a reader
waits for is the document being rendered and painted, the same work a switch
to an open tab does. Two things keep that short on long documents with many
comments. `renderDocumentHtml` (`useComments.ts`) keeps the HTML of the last 8
documents rendered (keyed by the clean markdown, path and render options; the
pipeline is pure), so a switch or a reopen skips the markdown pipeline. And the
comment highlight pass shares one `WrapTextIndex` (`MarkdownViewer.tsx`) across
its `wrapText` calls: wrapping never changes the visible text, so after the
first wrap the pass keeps the document's text and each top-level block's span,
and a call walks only the blocks its match spans instead of every text node in
the document. A wrap that changes the container's own children or a block's
text length drops the index, and the next call walks everything and rebuilds
it, so every call paints what it would without it (`wrapTextIndex.test.ts`).
The visible-text walker (`src/lib/visible-text.ts`) skips a hidden container
(`<style>`, SVG `<defs>`) as a whole subtree rather than climbing every text
node's ancestors. On a 134 KB document with 180 comments, a production build
went from about 430 ms to about 120 ms for a reopen or a switch.

The controls group on the right (`data-testid="panel-toolbar"`) is kept short
so the tabs keep the width, and on one row so it costs the page no height.
One styling rule covers it: every control is plain (muted text, a grey tint on
hover, the same tint while it is on: find open, menu open, comments rail
showing), except Critique and Hand off, which sit inside the strip's only
outline (`border-control-border`, mixed from the theme's muted text so it shows
on light frames) because they are the two ways the document goes to your
agent. Crimson stays on those two: Critique's word, and Hand off's fill once it
has comments. In order:

- search ("Find in document (Cmd+F)");
- the **View options** menu (`aria-label="View options"`; its button shows the
  current view's icon and a chevron, titled "Rendered. View, diff and copy" or
  "Raw markdown. View, diff and copy"): first the rendered/raw choice
  (`menuitemradio` items titled "View raw markdown" / "Switch to rendered view"
  on the item that changes the view, the current one checked), then the diff item (`menuitemcheckbox`, labeled "Show diff" /
  "Hide diff", titled the same, disabled with an explanatory title until a
  reference exists, with the change count) and Copy document (`copy-button`).
  The diff pending pulse sits on the menu button. It is a standard menu button:
  opening it from the keyboard (Enter, Space, ArrowDown) focuses the first enabled item,
  ArrowUp the last; ArrowUp/ArrowDown move with wrap, Home/End jump, disabled
  items are skipped; Escape, Tab and choosing an item close it, putting the focus
  back on the button when it was in the menu (Escape through `useDismiss`'s opt-in
  `onEscape`). A mouse open and pick leave the focus alone, so a comment box being
  typed in keeps it (WebKit never focuses a clicked button). Copy from the menu shows a
  toast ("Copied the document without comment markers." or "Couldn't copy the
  document."), since the menu closes and takes the copy item's checkmark with it;
- a wider gap, then the comments split button (`CommentsButton.tsx`, see
  Comments rail), plain like the tools before it: each half tints on hover;
- **Critique** (`data-triage-button`, see Critique), when the setting is on,
  joined to Hand off as one control, since both give the document to the agent:
  one outline, the strip's only one, with Critique's word in crimson and
  Hand off filled in crimson once it has comments the agent has not been given
  (`HandOffButton`'s `joined` squares its left corners; disabled, only its label
  dims so the outline stays whole);
- Hand off (`HandOffButton`), unless the active file is in a shown user review, whose own Send delivers its comments (`reviewOwnsSending`; the ⌘K Hand off command uses the same gate). An agent's review has no send of its own, so Hand off stays beside it. It also leaves out the reader's comments an open review already carries (`HandoffHold`): ones an open review has sent, and ones written since a live critique deck on the file was posted while that deck's review is the file's only open one, since the deck's Send delivers them. Its other-files picker leaves out files a shown user review owns;
- in focus mode, **Exit focus** (`data-focus-chip`, see Focus mode), last. It
  sits outside `panel-toolbar`, so it shows with no file open too.

Under 600px of strip width (`useElementNarrowerThan`), the menu button reads
**View** with a chevron and moves before search; the items keep the same titles
and test id. Critique's and Hand off's words (`data-agent-label`) go `sr-only`, so
the pair folds to icons and counts and keeps its accessible names. The menu closes on an outside press, on
focus moving outside it (the command palette or find bar taking focus) and on
Escape, which it leaves to the palette while that is open (`useDismiss`).

The strip has no left inset of its own, so the first tab sits flush with the
page's left edge. Whenever the active tab stands over the page's top-left corner
(the first tab, or any tab scrolled there) it carries `data-tab-flush` and the
page squares that corner (`index.css`), so the tab's side runs straight down into
the page's. Its left padding is
`var(--window-inset-left, 0px)`: a desktop
shell sets `--window-inset-left` to clear its window controls when no sidebar
covers them (focus mode). The browser build never sets it.

### Diff bar

Under the strip, `DiffBar.tsx` (`[data-diff-bar]`) shows while the diff overlay
is on or while there are changes to review. It holds the change count
(`[data-diff-count]`, only while there are changes), a **Show diff** / **Hide
diff** button (`[data-diff-bar-toggle]`, `aria-pressed`, titled the same), the
reference label (`diff-reference-label`) and previous/next change while the
overlay is on, and **Mark reviewed** at the right end. The bar is the diff
toggle where it matters: it comes up the moment there is something to review.

### Review band

While a review is shown, `ReviewBand.tsx` (`[data-review-band]`) is docked
along the bottom edge of the page card: a 44px row across the full page width
(document and comments column) with the card's bottom radius. Its emphasis
follows the review the row shows (`ReviewBanner`'s `onShownChange`, held in
App's `shownReview`): while it is the reader's turn (see Review banner) it is filled crimson
(`bg-review-band`, 30% of the accent over the page; secondary text takes the full text color on it,
since it would drop under 4.5:1 in some themes, and in light ones the turn dot a mix of
amber and text, since plain amber vanishes there; `server/theme-contrast.test.ts`) under a 2px crimson top line (`data-review-band-emphasis`), so it reads as work
waiting on them rather than a status footer; on the agent's turn it is
a plain row under a hairline. The tabs of that review's files (only the shown
review's, so they match what its Send covers) carry a short crimson line inset
inside their top edge (`[data-tab-in-review]`, `TabBar`'s `reviewFilePaths`), so
the review and its scope also show at the top of the window. A review starting or ending moves nothing above it; the page's scroll
area gets shorter instead. It slides up as it mounts (`review-dock-in`, skipped
under reduced motion) so a review that starts mid-read is noticed. Its two
menus (More review actions, Other reviews) open upward. While it is mounted it
sets `--review-dock-offset` to 44px on the root element, and the
corner notices (`bottom: calc(3rem + offset)`, see Corner notices) sit above
it, so none covers Send. It is the review (`ReviewBanner`, its wrapper keeps
`data-testid="review-banner"`, inside the band's `[data-header-banner]` slot);
App mounts it only when `shownReviewSessions` is non-empty. Hand off is hidden while the active
file is in one of the shown reviews, whose own send actions replace it; on a
file in none of them it stays in the strip.

Whether the review row renders compact (see Review banner) is measured, not a
breakpoint (`src/lib/header-fit.ts`). After every render, on a resize and on any
change inside the band, `measureHeader` adds up what the wide row needs: the
row's trailing group (`[data-row-end]`: +N and the actions) in full, its
status (`[data-row-status]`) at 160px or its own width if shorter, and its files
(`[data-row-files]`, see Review banner) at the width of their menu button.
`nextHeaderFit` folds the row when that is wider than the band, remembers how
much folding saved, and unfolds only once the wide row would fit with 24px to
spare, so it never flip-flops; another review taking a folded row is tried wide
again. The slot's `min-width` is set to the row's least width. Unmeasured (no
layout) counts as wide.

### Page notices

There is no status bar. What the page cannot say for itself goes in
`PageNotice.tsx`'s `PageNotice` (`[data-page-notices]`), a bar (raised
surface, border, shadow) floating centered at the top of the page's scroller,
rendered only when it has something to say. A bar that reports a problem (an
error, a clash with the file on disk, a deleted file) is outlined in the danger
color, as the raised surface alone blends into the page; the lost-access one
keeps the plain border. It has no dismiss: it stays until
its cause clears. Headline and detail read as sentences ("Failed to reload
file. Showing the last version loaded.").

- **Nothing moves.** The bar floats over the document, and `usePageRoom` gives
  the scroller room for the strip it covers without moving anything on screen:
  a spacer above everything the scroller holds (`data-page-room`, a `::before`
  in index.css sized by `--page-room`, so a `min-height: 100%` sheet keeps its
  height and the room is real scroll range) grows by the covered height, and
  the scroller moves down by as much in the same frame. The reader can scroll up to see what the
  bar covered. When the document is shorter than the scroller can move, a
  matching spacer below it (`::after`, `--page-room-tail`, measured with a
  probe then trimmed to what is missing) makes that scroll range exist, so a
  short page or Critique card stays put too. The scroller is watched too: when
  its height changes the spacer is measured again (a card that filled the deck
  may fit a taller window and need one only now), so the card stays where it
  was. The raw view's and the deck's scrollers reserve their scrollbar gutter,
  as the rendered page's does, so range made for the room never brings in a
  classic scrollbar that would rewrap the text. The room goes the same way when
  the bar clears, unmounts or moves to another scroller; a reader who had
  scrolled up into the room sees the page move by what is left of it (there is
  nothing left to show there). A view switch attaches the new scroller after the
  notice's layout effect, so it measures again in a microtask, before paint.
  With nothing showing it reads no layout (App renders on every keystroke).
- **Jumps and saved places.** The covered height is the scroller's
  `scroll-padding-top` and its `pageCoverFor(el)` (`src/lib/pageCover.ts`,
  tied to that scroller, so the deck's room never skews the document's). Every
  jump that lands a target at the top adds it to its offset: rendered headings
  and link jumps (`scrollRenderedToBlock`), raw-view headings and diff chunks,
  rendered-diff chunks, and both editors through CodeMirror's `scrollMargins`
  (jumps and the caret kept in view). `smoothScrollIntoView` reads the
  scroller's `scroll-padding-top` itself. Saved reading positions
  (`useScrollMemory`) and Back/Forward places (`useNavHistory`) store offsets
  without the room and add the current room back when they land, one rule for
  both (`documentTop` and `scrollTopFor` in pageCover.ts; smooth glides and
  the "goes nowhere" check included): the very top is 0 and lands at the very
  top, so a document left at its start comes back with its first lines below
  the bar, and a place partway into the room is negative and lands there.
- **Where it sits.** At the scroller's top, measured, so with a Critique deck
  open it sits under the document pane's header and its buttons stay usable.
  When the deck hides the document pane (narrow window, not Full document,
  `deckCoversDoc`), App mounts it on the Critique layout instead, over the
  deck, with the deck's own scroller (`[data-focus-deck-scroll]`) getting the
  room. On the layout rather than in the deck's column, so it shows while the
  deck is still coming. In the document pane it is the first child after the
  header, so the keyboard reaches its buttons before the document's.
- **Narrow pages wrap.** One line when it fits; narrower, the text wraps and
  the buttons go below it, so what a choice does is never cut off (clamped at
  three lines, the whole text in `title`).
- **Find and the breadcrumb.** The section breadcrumb floats in the same spot,
  so App hides it (`invisible`) while `hasPageNotice` is true. While the find
  bar is open (`belowFind`, document pane only: the deck hides the find bar),
  the notice centers in the room to its left (26rem kept for it), and drops
  below it when the page is narrower than 56rem (a container query on the
  page's width, not the window's).

A failed save is not here: it goes to the corner (see Corner notices), since
it can span several files.

- load errors on a tab that kept its content through a failed reload: the
  error, "Showing the last version loaded." (or "Your unsaved edits are still
  here." when the tab holds edits not on disk) and a **Retry** button
  (`retryReload` in useTabs). Unlike Reload file, Retry never replaces the
  tab's text: the read goes to FileSync like a watcher sighting, so a newer
  version is taken in when nothing is unsaved and held beside unsaved edits
  (the conflict choices) when something is. (A tab FileSync does not track,
  which is rare, keeps its text: the read only clears the error. Only a tab
  that never loaded is read in as a first load.) The bar stays up, the button
  reading Retrying... (`aria-disabled`, so it keeps the focus), until the read
  answers or `RETRY_READ_TIMEOUT_MS` (15s) passes. App keeps the Retries out
  per file and per error (`reloadRetries`, keyed on the tab's `errorAt`), so a
  newer failure offers Retry again at once. A read answering after its tab was
  closed and opened again (a new `instanceId`), or after an explicit Reload
  file started (`reloadGenRef`, per tab instance), is dropped. The rare
  untracked read races the same 15s timeout. Load errors on a tab that kept its
  document carry `errorAt`, and only a read that started after it clears one
  (`observeDisk`'s `readStartedAt`: Retry's read and App's background reads,
  `readIntoSync`; a watcher frame carries none), so an older read answering
  late never hides a newer failure, and the bar never outlives a server that
  came back. A sync install (App's `installFromDisk`, useTabs' `installed`
  hook) keeps an error that carries `errorAt` for the same reason, and so does
  a save landing (useTabs' `saved` hook: a write says nothing about reads).
  Use the file on disk (`takeDisk`) clears one when its own read, begun after
  the error on the same tab instance, got the file. A read failing raises the
  error only if no read begun after it has got the file since
  (`goodReadRef`, per tab instance), so of two Reloads the older failing last
  does not undo the newer. A watcher frame carries no read start, so it does
  not clear the error itself; on a tab showing one it starts one read of
  App's own (`readIntoSync`, one at a time per file), which can. Reload file
  clears `errorKind` and `errorAt` with the error. A tab with nothing
  loaded gets the load-error card instead (`loadErrorShown`), see below;
- a loaded file that has grown past the size limit (`errorKind: 'too-large'`):
  "This file is now too large to show", with no Retry, since reading it again
  gives the same answer. Every read says so the same way (`readFailure` in
  useTabs), and it clears as a failed reload does, once the file fits;
- a held version from disk (`edit-conflict`), with **Keep my edits**, **Use the
  file on disk**, **Discard and close** or **Restore file** per kind, see below;
- the lost-access notice with its Allow button (`toolbar-allow-access`), shown
  exactly when `errorKind === 'access-denied' && !accessRequestShown`. A
  Reload file (or Use the file on disk) on a loaded tab whose read the server
  refuses with 403 "Access denied" sets it, with the server's message, in
  place of "Failed to reload file": reading again cannot help. A Retry refused
  the same way turns the failed reload into it, under the same rules as a
  Retry that gets the file (a newer failure, or a read begun since that got
  the file, wins). It clears the way a failed reload does (`isReloadError`):
  a read begun after it that gets the file means the folder is readable
  again, whatever gave it back, and a watcher frame on such a tab starts one.
  Only 403 with "Access denied" counts as a refusal of the folder.
  useTabs' `readDisk` carries the refusal out of the read;
  `readVersion` (the watcher's and background reads) still answers just
  null. A 404 stays a failed reload: a deleted file reaches the tab as the
  watcher's "gone" sighting. Allow retries every such tab
  (`retryAccessDenied`), and so does the watch stream saying it follows the file of
  one again (`onWatcherConnected`): its folder was allowed in another window. A loaded tab is read again the way Retry does it
  (`rereadTab`, shared by both): the notice stays up until the read answers,
  unsaved edits are kept, a newer version is held beside them, and a read that
  fails for another reason turns the notice into the failed reload with its
  Retry. Edits that could not be written while the folder was refused are then
  saved again, unless a version from disk waits for the reader's choice. Only a tab
  that never loaded goes back through the first-load path. Removing a trusted folder
  in Settings has every loaded tab read its file again (`recheckAccess`), so one in
  that folder gets the notice right away. A
  refused tab's tooltip says "Folder not allowed yet", or "Folder no longer
  allowed" once the tab had loaded.

"Loading..." stays a 32px line at the top of the page card (`PageLoadingLine`,
`[data-page-loading]`), only for a file's first load (`firstLoadInProgress`;
there is no document under it to shove down) and only once it has run
`PAGE_LOADING_DELAY_MS` (300ms), so a normal load never flashes it.

Each `role="status"` wrapper stays mounted, empty, so screen readers announce a
notice when it appears.

The bar's other jobs moved: the file path to the tab's tooltip (and the folder
label on same-named tabs, see Tab strip), Exit focus to the tab strip's right
end, and the Commands and Shortcuts hints to the empty page (`NoFileOpen`: a
**Command palette** button, `data-palette-hint`, and a **Keyboard shortcuts**
button, `data-shortcuts-hint`, each with its key cap). The window keeps no
persistent hint for either: a bare key cap in the sidebar footer read as the
gear's shortcut. Shortcuts is also in the command palette, on `?`, and at the
foot of the Settings dialog's section list (`settings-open-shortcuts`, styled
like the section links).

### Corner notices

The toast, the update notice, the draft notice and the failed-save notice
share one fixed container bottom-right (`[data-corner-notices]` in App,
`bottom: calc(3rem + var(--review-dock-offset))`), stacked bottom up with
`flex-col-reverse`, so each sits where the toast does when alone and they
never overlap. The components carry no position of their own. From the
bottom: `SaveFailedNotice`, `DraftSaveNotice`, `UpdateNotice`, `Toast`.
The container sits under every dialog, except that a toast shows over the file
opener, which stays open while files are removed from its list. Pressing a
toast's button does not take the focus from the field it is in.

`SaveFailedNotice.tsx` (`data-save-failed-notice`) shows while any open
tab's write failed (`getSaveFailure` in useTabs, which resolves the tab key
like `getSaveState`): "Couldn't save <file>" with the
server's reason and "Your edits are kept here.", or "Couldn't save N files"
with each file's name and reason, since one may take Retry and another not.
It stays until a write lands. **Retry** flushes the editor's debounce and
calls `retrySave` (`fileSync.retry`) for each failing file, which sends a
failed write again at once (a no-op while one is out or a newer edit waits
out its debounce); the next edit retries too. A failed file that also changed on disk
(`getSaveFailure`'s `held`) gets no Retry: nothing is sent until the
reader picks a version on its page, so its reason reads "It also changed
on disk. Choose which version to keep on its page." (`SAVE_FAILED_HELD`). The live region (`role="status"`,
`display: contents`) stays mounted, empty, so the notice is announced. The x dismisses it for the files
failing now (`dismissedSaveFailures`, pruned as files recover, so a new
failure shows again); the failed save then stays as the toolbar's save
icon, shown while any open file is failing, with Editing (beta) off too,
and clicking that icon shows the notice again. A failed save leaves
`tab.error` alone: it is not a failed load, so Done stays enabled.

### Load-error card

A file that fails its first load (`errorKind === 'generic' && error` on a tab
that never loaded, `showLoadError` in App) gets `LoadError.tsx`
(`data-testid="load-error"`) over the sheet, built like the permission card
below: the same `absolute inset-0` overlay, so the viewer stays mounted behind
it. A red line over a blank sheet was what this replaced; it named no file and
offered no way out. The card names the file and its path, and swaps the
server's `File not found or not readable` for "It may have been moved, renamed
or deleted."; any other error shows as worded. Actions: **Try again**
(`retryLoad`), **Show folder** and **Close tab**. It also goes by itself: once the
watch stream says the file is there (`connected`), the tab loads it and the explorer
lists its folder again.

- The gate is "never loaded" (`!activeTab.lastSaved`), not empty content: an
  empty file that loaded keeps its document and reports on the page notice;
  a failed save keeps it too and reports in the corner (see Corner notices).
- `retryLoad` (and `reloadFile` on a tab that never loaded, so the Reload file
  command and the focus catch-up too) refetches through the first-load path
  (`refetchTab` in useTabs), which re-keys the tab if the server answers under
  another canonical path. It keeps the error set while it runs, so the card
  stays up with "Trying again…" instead of blinking out. The access-denied
  retry shares `refetchTab` but clears the error first.
- **Show folder** walks up from the file's folder (`nearestExistingFolder`,
  probing `/api/browse`) past 404s and 400s, since a deleted worktree takes the
  file's folder with it, and reveals the first that opens. A 403 (the walk left
  a deleted trusted root), a server error or no answer opens nothing and toasts
  instead, so the explorer never opens on, and remembers, a folder that only
  shows an error. A later click or a tab switch drops a walk still running.

### Folder permission requests

Opening a file outside the allowed roots is a consent moment, not a failure, and
`AccessRequest.tsx` is the only place that says so. The document area renders it
over the sheet (`variant="page"`), the explorer renders the quieter
`variant="panel"` when a browse is refused, and the page notice stays out of it
whenever the card is up. Three surfaces shouting the same absolute path in
`text-danger` was the state this replaced; if a fourth surface ever needs to
report a refused folder, give it a variant here rather than its own copy.

**Paths are looked up in turns.** Every route that names a path starts with
`resolveAndValidate`, which touches the disk first, so a drive that does not
answer (asleep, unplugged, off the network) is found out there. A call the
system is stuck on cannot be cancelled and keeps one of the four threads all
file reads share, so `createTurns` (`server/slow-drives.ts`) gives a drive one
such call at a time, and three at once in all. Which drive a path is on goes by
its name (`driveOf`: `/Volumes/X`, `/mnt/X`, `C:`, a network share, a macOS
cloud folder); a path whose name does not say has a turn of its own, since it can
be a link to anywhere. Accepted limit: three such paths on one silent drive still
stop everything.

**A missing folder is not a refusal.** `resolveAndValidate` cannot resolve a
path whose folder does not exist, so it cannot check the real path against the
roots directly. `canonicalMissingPath` resolves the deepest folder above it
that does exist (through symlinks and aliases such as `/tmp` for
`/private/tmp`) and rejoins the missing names. When every missing name is
plainly absent (ENOENT, not a permission error or a dangling symlink) and that
canonical path sits under an allowed root (a deleted folder, a removed
worktree a tab was left on), it throws `PathMissingError`
(`server/path-missing.ts`), so the tab shows its load error rather than an
Allow card no grant could satisfy. Anything else stays `Access denied: cannot
resolve path` (403), as before. Statuses for `PathMissingError`: 404 from
`/api/file` (read and write), `/api/asset`, `/api/files`, `/api/browse` and
`/api/reveal`; `/api/baselines` takes it as a file the agent is about to create,
in a folder it has yet to make; 400 with a `Not found:` message from the review-session and
comment-draft routes, whose status rule maps anything but an `Access denied`
error to 400 (they still answer 403 for a refused path; a 404 there would
break `mdr_add_files`, which reads an unexpected 404 from
`/review-sessions/:id/files` as an older server). The
GET routes answer it without logging, since a tab on a deleted folder reloads
on every focus. Session restore treats it as unresolvable and keeps such a
file, which still sits under a trusted folder.

**Nor is a drive's error** (#581). A share that dropped or a disk that fails
answers a lookup with an error of its own (`DriveError.from`,
`server/slow-drives.ts`, has the codes), which says nothing about the file. For a
path whose name is under an allowed root, `resolveAndValidate` throws a
`DriveError`: 503 with its message from `/api/file` (read and write), `/api/files`,
`/api/browse`, `/api/reveal` and the file actions. Nothing is read or written on the
strength of the name. Outside the roots it stays the 403 above, and so does a
permission error. A draft is kept by the name the page has, as for a refused folder;
session restore keeps the file; the watch stream says nothing, looks every second and
sends `connected` once it works, whatever file a link's name leads to by then, or the
gone frame if the file is no longer there. The page sends edits that failed with this
error (`isDriveError`) again on `connected`; with a watcher that never lost the file
there is none, and Retry is the way.

**The card covers the document, it does not replace it.** It is an
`absolute inset-0` overlay inside the viewer's relative wrapper, and the viewer
tree stays mounted behind it. Swapping it in as a sibling branch looks tidier
and breaks two things: `usePageGeometry` observes `containerRef.current` in an
effect keyed `[containerRef, enabled]`, neither of which changes when the card
clears, so unmounting the scroll container leaves its ResizeObserver attached to
a detached node and the sheet stops tracking the window for the rest of the
session; and the viewers are what report the search match count, so a denied tab
kept the previous document's count over a card with no text. Both are pinned by
the resize assertion in `e2e/error-states.spec.ts`.

Two conditions gate it, and they are not the same one:

- `showAccessRequest` (App) is `errorKind === 'access-denied'` on a tab that
  never loaded (`!activeTab?.lastSaved`, not empty text: a loaded file can be
  empty). That second term is load-bearing: `reloadFile` keeps the loaded content
  on failure, so a directory that rotates out from under an open file 403s a tab
  the user is still reading. The card must not cover a document it cannot give
  back. Those tabs keep their content and the page notice reports the refusal with
  its own compact Allow button, so exactly one surface ever owns the ask.
- `accessDeniedDir` may be null (`?file=~`, a Windows drive-relative path, both
  of which `getParentDir` answers with `''`). Null names no folder but still
  renders the card: the picker works from the active file either way, and a
  refusal nobody reports is a blank sheet with no way out.

The card leads with the folder's basename and puts the path under it through
`middleTruncatePath`, which elides whole segments rather than cutting names in
half, with the untruncated path in the `title`. The CSS `truncate` on that line
is an overflow guard for a panel dragged to its 160px minimum, not the
shortener. Agent scratchpad directories are the common case and their paths are
both long and generated, so a raw path wraps to four lines and still says
nothing.

The button opens the native picker (`POST /api/pick-folder`). Keep the native
dialog: it is the local consent flow that `trustedRoots` depends on (see the
security notes above), so an in-app one-click grant would move the filesystem
boundary from "the user answered an OS dialog" to "something reached the
server". The picker opens pointed at the refused folder, which is what keeps
the extra step cheap, and the card's hint tells the user they can pick a parent
to allow more at once.

`handleTrustFolder` owns that call for every surface, and three things follow
from the fact that two cards can be on screen at once:

- It resolves `true` only on an actual grant. Callers refetch on `true` alone,
  so a cancelled dialog does not spend a retry on a folder that is still
  refused, and the re-entrancy guard reports `false` rather than a phantom
  success to whichever surface did not get the dialog.
- `trustFolderPending` is shared, not per-surface. A second button that stays
  enabled while another owns the dialog invites a click the guard then swallows.
- `grantNonce` bumps on every completed grant so the explorer re-browses after a
  grant made from the document card. Without it the panel sits on a refusal that
  no longer applies, offering to re-pick a folder that is already trusted.

If the card is still up after a completed grant, the picked folder did not
contain the file; `grantMissed` swaps the hint for a line that says so, because
repeating the ask word for word reads as a dead button.

An access-denied tab's dot in `TabBar` is neutral rather than red for the same
reason the copy changed: the user can resolve it by answering a prompt. It is
`content-muted`, not `content-faint`, which falls under the 3:1 non-text
contrast minimum, and the tab's `title` carries the reason in words since a 6px
dot cannot. Background tabs opened by session restore never render the card at
all, so that dot is their only signal.

### Review banner

When a review session is active, the review band (see Review band) is the review's
status and actions (`ReviewBanner`). Every review reads the same way,
whoever opened it (`ReviewRow`): **whose turn it is and why** on the left (truncating in
the header), its actions on the right in the order quiet, secondary, primary, so the
primary is always last. The dot (`[data-turn="reader" | "agent"]`) is amber on the
reader's turn and grey on the agent's.

**Whose turn** is `reviewTurn` in `src/lib/review-turn.ts`. It says only what the page
and the server know: an agent does not report that it is working, so its turn runs from
what it was given until it comes back, and the row gives the time ("4 minutes ago")
instead of a claim. The session carries what it needs (`server/review-sessions.ts`):

- `agentWaiting`: the agent has come back for the reader. True on a review the agent
  asked for until something is sent, and again once it calls `/wait` with nothing
  queued for it; on one the agent opened, once it has called `/agent-wait` since it last
  posted, so an agent that never waits never sets it. Answers and decisions go back through
  the tool call that asked, so after those it is false until the next `/wait` or
  `/agent-wait` (`answersOut`). Unlike `waitingForAgent` it is not
  cleared by the 60s sweep, since silence is not a return.
- `lastGiven` (`{ what: 'comments' | 'decisions' | 'answers', count, at }`): what the
  reader last gave the agent. A batch queued for a busy agent counts at once.
- `agentPosted` (`{ comments, replies, at }`): what the agent has posted since the reader
  last gave it something, and when the last of its comments came (of its replies, while
  there are only those).

All three survive a server restart. A pending question or critique is read from the
file's markers, which are ahead of the session list, and always makes it the reader's turn.
A file with no loaded tab has no markers to read here, so its questions come from the
session's `openQuestions` (#524), and the page asks for the sessions again when a tab is
opened or closed.

| Row | When | Primary |
| --- | --- | --- |
| **Your turn.** Review `plan.md` | the agent asked for a review, nothing sent yet | **Send N comments** |
| **Claude's turn.** You sent 3 comments 4 minutes ago | sent, and the agent has not come back | **Send N comments** once there are new ones |
| **Your turn.** Claude is ready for more feedback | it has come back | **Send N comments** once there are new ones |
| **Claude's turn.** Reviewing `plan.md` | a review the agent opened, nothing posted yet | none |
| **Claude's turn.** Claude left 4 comments on `plan.md` 3 minutes ago | posted, but not stopped to wait (it may never) | none |
| **Your turn.** Claude left 4 comments on `plan.md` | posted, and waiting ("replied in `plan.md`" when it only replied) | none |
| **Your turn.** Claude asked you a question | a pending `mdr_ask`. With none of its questions in the file on screen it names theirs: "asked you a question in `rollout.md`", "asked you 3 questions in 2 files" | **Go to question** |
| **Your turn.** 2 of 3 decisions answered | a pending critique | **Open critique**, or **Go to summary** once it is open or all are answered |

**Go to question** and **Open critique** open the file when no tab has it, and go on once it
has loaded (`jumpOnceLoaded` in App, given up after 10 s; a click on a desktop
notification uses it too).

**The review's files.** A review of several files lists them in the row, after the status
(`ReviewFiles`): a button each, with its open comments as its tab badge counts them (an
agent's included, so they need not add up to Send's count), the one on screen marked
(`aria-current`). A click goes to the file as its tab would, or opens it again if no tab has
it, which is a jump for Back. Its name and tooltip say what the number is, and "tab closed",
"could not be read" or "opening" where this page cannot count. The tabs themselves keep their order and only carry the
crimson line, so no open file is hidden or moved by a review. The list stays one row: when
it is wider than what the status and actions leave, one **Review files (3)** button takes
its place and opens the files as a menu, upward and kept inside the window
(`useKeepInWindow`, as for the Other reviews popover). Opened from the keyboard it takes the
focus, with the arrows, Home and End moving in it, and gives it back to the button
(`useButtonMenu`). The order things give way in is the list,
the status text, the actions (compact, below), then the button's own words ("Files (3)",
then nothing); Send never does. The choice is measured against a slot whose width does not depend on it, so it does
not flip-flop. The files work on the agent's turn too, and the row holds while the menu is
open. With the files listed, a status that would only name them leaves it out ("Your
turn.", "Claude's turn. Reviewing").

An agent that has not named itself is "the agent". Where the files are not listed (one file, or
the Other reviews list) several read "`a.md` and 2 more",
or "in 3 files" after a count; the row's tooltip lists them all. In the Other reviews list,
a row whose reason does not name its file ends with it, and a critique's with its agent
too. "Your turn." is a live region (`role="status"`) of its own, so a changed turn is
read out and the ticking time is not.

**Send N comments** is how comments go out, unless the reader sends one by itself (see
Sending one comment right away), and is crimson as the primary
(beside **Go to question** or **Open critique** it is outlined, and it leaves the row to
the deck's own Send while its summary shows). **End review** is the only way to end a
review: quiet beside other actions, outlined when it is all there is left to do on the
reader's turn. Crimson fill is only on the primary (and Hand off, when no review covers
the active file).

**End review asks when something would be left behind** (`reviewLeftover`,
`EndReviewDialog`), and Enter never loses anything (the focused button is marked *):

| Left over | Asks | Buttons |
| --- | --- | --- |
| unsent comments (a review the agent asked for) | "Send your 3 comments before ending?" | Keep reviewing, End without sending, **Send and end*** |
| answered decisions never sent | "Send your 2 decisions before ending?" | End without sending, **Go to summary*** |
| an unanswered question or critique | "End without answering Claude's question?" | Keep reviewing*, **End review** |
| a file of the review with no tab here, whose comments this page cannot see | "b.md isn't open here" | Keep reviewing*, **End review** |

With both unsent comments and something the agent asked, the first one also says what the
agent will hear it did not get, and each of the first three names a file that is not open.
The question stays up if what it asked about settles meanwhile (a send that landed), and
its End buttons wait while one is posting. Ending without sending leaves everything in the
file, and the agent is told that the reader may have kept comments back (`leftUnsent` on
`/finish`, then on `/wait`), so it does not take the end for approval. The same goes for an
end with a file that is not open here, or that did not save (**End anyway**). On a review
the agent opened, whose agent reads the files anyway, only a file that did not save counts
(`leftUnsent` on `/agent-done`, then on `/agent-wait`). A review the reader ends always goes through `/finish` or `/agent-done`; the page no
longer calls `/abort`.

**Sending one comment right away** (#502). While the open file is in a review the agent
asked for, the submit button of the comment box and of a reply has an arrow
(`src/components/SplitButton.tsx`, `SubmitOrSendNow`). Its menu has **Comment** (or
**Reply**; `Cmd+Enter`, "Goes along when you send the rest") and **Send now**
(`Cmd+Shift+Enter`, "The agent gets just this one"), and takes the place of the box's own
key hint. Elsewhere there is the one button, and Shift changes nothing: without a review, in
one the agent opened, on an agent's own question (its answer goes back through the ask), and
in the fullscreen diagram, where the row and its notices are out of sight.

- Whether a box has the arrow is `SendNowContext`: null, or what to call with the comment's
  id once it is in the file. `App` keeps those asked for (`sendNow`: the review, the file and
  the id, taken when the reader submits), and `ReviewBanner` sends them (`sendOneNow`), since
  it owns every send: one after the other, each once no other send of that review is out, and
  only when its own file has saved. It says nothing of one that is gone from the file or went
  out with the others meanwhile. End review takes along those that still wait, and leaves them
  wanted when it does not go through. If the review or the file's tab closes first, a notice
  says the comment is still in the file.
- An agent at work saves the file at any moment, so a send (this one, the row's own and Hand
  off) waits for a save refused over the agent's version to be made again on that version
  (`whenSettled` in `App`), each file by itself, since one can still be at that when another
  is done. When some of the reader's work did not get back in, a new comment
  that came back as a draft, say, nothing goes at all, not even the rest: what they asked to
  send is not what is in the file, they are told what became of it, and the buttons are there
  to press again. The same holds for a file closed or deleted before it saved
  (`PreparedSend.stopped`), and for an end that was to send comments.
- It goes as any batch does (`/batch` with one id and its file, the only one the prompt
  names, since a copy of the file has a comment of the same id), so a busy agent gets it on
  coming back, the card says "Sent", and one that could not be sent
  stays in the row's count. A thread goes as a whole, as everywhere: a reply sent this way on
  a comment that never went out takes the comment along.
- The diff keeps its starting point (`keepReferences` in `useHandoff`): one comment sent in
  the middle of a read must not take the marks of the agent's last round with it. A file that
  has none yet gets one, from its text at that moment.
- The menu is a popover in the browser's top layer, because the margin's boxes are clipped at
  the page's edge, while in the document it stays in its box, so a press in it is not one
  outside the box. It opens upwards when there is no room below, closes when the page scrolls,
  and gives the focus back to the words, or to the arrow when it was opened with the keyboard.
- Known limit: a thread sent from two windows at the same moment reaches the agent twice, as
  with the row's own Send. An open window hears of what another sent within a poll.

The band shows one review. `pickHeaderSessions` picks it. A review of the file
the reader has open comes first, so the row's buttons act on what they are
looking at; then reviews of other files; and last, whatever file it covers, an agent's own
review on its turn whose critique has gone out with nothing asked or posted by its
agent since (`lastDeck.sentAt` against `lastAgentActivityAt`), which stays open only so
the reader can end it. Within each of those: a review with an agent
question awaiting a reply or a live critique deck (any card count, answered or not, since it
still needs its Send) first, then one on the reader's turn with comments ready to
send (no file still opening, and at least one unsent), then any other on the
reader's turn, then the first in the list; ties keep list order. So a question on
another file does not take the row: it marks the **+N** button (below), beside
the toast that announced it. That pick is redone
on every render unless the row is **held**: the pointer is over the row
(including its More menu and the Other reviews popover), the Other reviews
popover or the More review actions menu is open, keyboard focus is inside the
row (focus a click leaves behind does not count once the pointer is gone), or a
send or an end of the shown review is in flight. A held review
keeps the row, so a click never lands on another review's button that just
took its place. If the held review ends while the pointer is on the row, the
next review by priority takes it with its actions inert (`[data-row-actions]`
gets `aria-disabled` and `pointer-events-none`, and clicks are swallowed) until
the pointer leaves. Only that review's own actions go inert: the +N button sits
outside `[data-row-actions]` and it and its popover stay usable. The popover's
open state lives in `ReviewBanner`, so it stays open when another review takes
the row. The rest sit behind a **+N** button
(`aria-label="Other reviews"`) that opens a popover (`[data-review-popover]`)
listing their rows with their full actions, in list order. When any of them has
an agent question or a live deck waiting, the button carries an amber dot (`bg-warning`, the
app's colour for waiting on you; `[data-questions-marker]`) and its name says so (`Other reviews, N with
questions`). The popover hangs from the row's right edge and is nudged back
inside the window when that edge is too far left, again on a window resize or
when the banner changes size while it is open (a ResizeObserver). A row action
that takes the reader elsewhere (opening a deck, its summary, or a question) closes it. An outside
press, focus moving outside it (a palette opened by keyboard) or Escape closes
it and the More menu; Escape is left alone while another overlay is open above
them (a dialog, or the command palette, which carries `data-overlay`). The tab
strip's View menu uses the same `useDismiss` hook (`src/hooks/useDismiss.ts`).
App's Escape guard treats the popover as owning the key.

When the wide row does not fit the band (measured, see Review band) the row is
**compact**: the actions beside the primary move into a menu button (`aria-label="More review actions"`, a
`role="menu"` of `menuitem`s with the same labels). The primary stays in the row, and so
does End review when there is no primary.

**What counts as unsent.** A comment counts as unsent until it is sent, and again once it
no longer stands as it was sent (`isCommentSent`, `standingKeys`): the reviewer has reworded it, has
written or edited the last reply on it, or has edited or reopened it after the agent's
answer (a resolved thread is skipped in either mode). So a change to a sent
comment turns Send on once, sending it turns Send off until the next change, and Send and
end never repeats what already went out. A wording or a reply counts as sent only while it
is the last one that went out, so one put back as it once was is offered again. Each review
is asked by itself, so what one sent
in the old wording and another in the new are not added up. How comments stand is kept per
file (`commentStanding`), and every key names its file, since a copy of a file holds the same
comment ids; in a review of both, a send carries the keys of the file a comment is unsent in.
The server's record is the only one: after a send or an end the row's buttons
stay off until the list has been fetched again (`onBatchSent`, `onResolved`), by a later
poll if that fetch fails, so the same batch cannot go out twice. An answer to a poll asked before the newest one taken in is
dropped. The same rule hides the **Sent** mark
on a card that has changed since. A comment sent by a version
that recorded no wordings is judged without its wording, and one the reviewer resolved and
reopened with no answer of the agent's on it stays sent. A file of the review that has no tab here
has nothing to offer and does not hold Send back; one still opening does, since what it
holds is not known yet.

A review the agent opened has no Send: its agent reads replies and edits from the file.

**What End review does.** It waits for the files' saves, at most 3s, and asks when one
didn't land (see What a click does, under Hand off), then posts to `/finish`, or to `/agent-done`
on a review the agent opened: inline replies in the markers are delivered to the agent, the
session closes, and the row clears. It can be pressed while a send is still waiting for
saves, and takes its place. The agent's name is
the session's `author`: the server stores the first name any batch supplies,
comments or replies (`recordAgentComments`), ignoring the "Agent" fallback the
markers get. The banner says "the agent" until then. It used to be read back out of
comment markers in open tabs, which missed reply-only sessions and files with no
open tab (#113).

The browser tab title reflects the active file as "{filename} · md-redline" (just
"md-redline" when no file is open), so multiple md-redline tabs are distinguishable.
When a new agent question arrives, a toast fires ("{Agent} has a question on
file.md") with a **View** action that jumps to the card, and the tab title gains a
"(N questions)" prefix until all questions are answered.

### Selection pill

Selecting text in the rendered view shows a compact pill near the selection instead
of the full comment form. The pill has a **Comment** button, one button per each of
the first two templates from Settings for one-tap prefill, and a **More templates**
kebab when more than two templates are configured. The kebab expands an in-place
menu (`data-pill-template-menu`) listing the remaining templates; picking one
behaves like the inline one-tap buttons (prefills the form). Clicking **Comment**
or any template opens the full form (in the margin when it shows, see Comment
box in the margin) with the template grid hidden; the footer's
"Quick templates" toggle still opens the grid on demand. The pill follows its
selection while the document scrolls and while its text or its panel changes
size (a diagram or an image landing above it, #417; a side panel opened): the
live DOM selection when available, else the saved rect with each edge moved by as
much as the painted selection's has (`composerAnchorViewportBox`), or by the
scroll when nothing is painted. The viewer paints it by its offset in the page's
text, and by the words around it (`selectionContextBefore`/`After`) once a drawn
diagram has moved that offset. It hides while the selected text is off-screen. Only the pill hides. A floating form does not follow its text, so
nothing would bring it back: it is clamped into the window instead, wherever
its selection's saved rect is. A form in the margin scrolls with its passage
instead, like a card. The **Quick comment** setting skips the pill entirely and opens the
full form immediately on selection, as before. That form locks its selection on
mount, which lands between a triple-click's second and third presses, so
`useSelection` lets the next press of the multi-click that committed a locked
selection replace it (the lock carries over): a triple-click anchors the whole
line, not the word its double-click opened the form on. The pill's width is capped to
`calc(100vw - 24px)` so it never overflows on narrow windows, and its buttons
show a crimson focus-visible ring on keyboard focus.

While a template prefill sits untouched in the full comment form, Escape
clears the prefill and keeps the form open; a second Escape (or an Escape
after typing) closes the form as usual.

A selection the file cannot place is caught before the reader types anything.
The anchor search (`resolveAnchorOffset` in `comment-parser.ts`, the search half
of `insertComment`, shared with the UI through `canPlaceAnchor`) decodes HTML
character references the way the renderer does (named with a semicolon,
decimal, hex), so `&amp;` in the file matches `&` in the selected text. Code
spans, fenced and indented code, backslash escapes, angle and bare autolinks,
frontmatter and HTML comment bodies stay literal, except that a code span in a
table cell shows `\|` as `|`, as GFM does. A line-start `#` is a heading marker
only when one to six of them are followed by a space, a tab or the end of the
line, so `#124` stays text. A `*`, `_` or `~` disappears only when the
renderer pairs it into emphasis or strikethrough (single tildes included, as
in `H~2~O`), a thematic break being the one other place: the offsets come from
the same remark parse as the code spans (#198, #200), so a glob like
`hosts/*/bin/`, a stray `modify_` or a lone `~~` stays in the plain text the
way it renders. The same parse supplies the marker of a list item, blockquote
or heading that opens inside another list item on the same line (`1. - step`,
`- > quote`), and the `1)` form, which the line-start branches miss. Hashes
that close a heading (`# Title ##`) go too, read off its line (#203). An anchor
quoting the whole line still matches; one that left out the hashes in front
(`Title ##`) is on the page nowhere, so it is recovered as the page shows it.
When the anchor occurs more than once, `pickBestOccurrence` picks the
occurrence whose surroundings best match the selection's `contextBefore` and
`contextAfter`. The plain text keeps every HTML comment, but the rendered view
drops some (a hidden prefix such as `vale off`, empty comments, or every
comment with Render HTML comments off), and so does the selection's context.
So a selection from the rendered view passes the source ranges of those
comments as `hiddenRanges` (`resolveAnchorOffset` opts, `canPlaceAnchor`'s
third argument, `insertComment`'s extras), and the anchor is found and ranked
in the plain text without them (#206). A selection whose best match runs
across a hidden comment has no unbroken source to anchor to, so it cannot take
a comment rather than landing beside another occurrence. The ranges come from
`findHiddenHtmlComments(markdown, visibility)` in `src/markdown/pipeline.ts`,
which reads the comments off the renderer's own HTML parse (rehype-raw), so
the renderer alone decides what is a comment (not `<!--` in code, escaped,
alone in prose or inside a `<textarea>`) and which of them it hides, and
reads each one's end from the source, so a comment spanning lines in a
blockquote maps back correctly. It is memoized per document and settings.
Callers with no rendered selection (the server, agents, re-anchoring, the
fullscreen diagram, whose hint is a plain-text offset) omit `hiddenRanges` and
search the full plain text as before. The parser itself knows nothing about
HTML comment settings.
Text the rendered diff shows as deleted can't take a comment at all, though the
file may have the same words elsewhere (#211): `resolveSelection` sets `deleted`
on a selection that takes any of it in (`'all'` or `'part'`), and `canPlaceRenderedSelection`
refuses that before it searches. The pill then reads "This text was deleted." (or
"Part of this text was deleted.") with "It is no longer in the file."
`stripInlineFormatting` memoizes its result for
document-sized texts (a few entries, least recently used out), so the check,
detection, the viewer and the diagram view share one per document; short
anchors are not memoized and do not enter the code parse cache. `App` runs the
check on every selection and the pill swaps Comment and the templates for a
`role="status"` message: "Can’t comment on this text." with "Part of it is
written differently in the file. Try a shorter selection." The status region
stays mounted for as long as the pill shows and gets its message a frame after
it mounts, so screen readers announce it. `quickComment`, `Cmd+Enter`,
`Cmd+Shift+M` and the context menu's Comment item (disabled) all respect it. An
empty expanded form collapses to the same status and releases the lock
(`unlockSelection` in `useSelection`, the `onUnlock` prop on `CommentForm`)
when its selection widens to unplaceable text, and also when a file change
makes its selection unplaceable. Releasing it also clears `autoExpandForm`, so
a form `Cmd+Enter` or the context menu opened does not reopen by itself when
the text comes back; the pill offers Comment instead. A form with a typed draft
is never collapsed and keeps its text when its selection changes. The Mermaid
fullscreen modal runs the same check before commenting (`mermaidPlainHint` in
`mermaid-blocks.ts`, a `canPlace` prop that `App` keeps stable between file
changes, so the modal checks a selection once).

**Footnotes (#194).** What a footnote shows that is not the document's words is
left out of the text a selection, a highlight and Find read
(`FOOTNOTE_EXTRAS_SELECTOR` in `visible-text.ts`): on the page a call's number, the
arrows back to it and the hidden "Footnotes" heading; in edit mode a call and a
note's label as they are written (`[^1]`, `[^1]: `; the `cm-md-footnote` class,
from `footnoteMark` in `linkRefs.ts`, which its Find reads too). `stripInlineFormatting` drops the same from
the source. So a selection across a call has the words on both sides as its anchor,
which outlives a new footnote that moves the numbers on. The highlight still runs
over the number, and copying keeps it (`shown` on `SelectionInfo`). `insertComment`
puts no marker in a call, nor before or in a note's label (`footnoteSyntaxAt`): on
GitHub either would be drawn as written and the note lost. One for a note's own
code block goes on a line above the label.

**Diagram labels (#194).** Mermaid spells some characters its own way (`#amp;`,
`#quot;`, `#35;`). Inside a fence the page draws (`opensDiagram`: not `~~~mermaid`,
say, which it shows as code), `stripInlineFormatting` and `extractMermaidText` read
them, and `&amp;`, as the character drawn, an anchor that
quotes the source is read both ways (`stripAnchorFormatting`), and edit mode
matches its labels by the same reading (`decodeDiagramText`). Mermaid draws
`&quot;` and `&#35;` as written in the plain SVG text of a flowchart, a state and a
class diagram, so `renderMermaidBlock` puts the characters in (`decodeLabels`)
before it sanitizes. A label is measured before that, so its box can be a little
wide.

The check can still pass and the submit fail, when the file changes after the
selection. Then the full comment form stays open with its draft (#191).
`handleAddComment` returns false and leaves the selection alone, and
`CommentForm` keeps its text and shows an inline alert. Clearing the selection
would unmount the form, which is the only place the draft lives. A retry on the
same selection fails the same way: Comment stays disabled until the selection
changes or the text returns to the file, the quoted anchor gets a danger border,
the templates, their toggle and the shortcut hint hide (a template click would
overwrite the draft), and the alert (linked to the textarea by
`aria-describedby`) tells the reader to press Escape to set the draft aside
and use `Select new text` on its card (Cancel also keeps it as a card, so
"copy it and cancel" would leave a duplicate). The Mermaid fullscreen form,
which has no set aside, still says to copy the draft, cancel, and select the
text again. Selecting new text while the composer holds a typed draft sets
the draft aside as a card (see Unsent comment drafts) rather than being
ignored.

### Comment box in the margin

The expanded comment form opens in the comments margin, as a card beside its
passage, whenever the margin shows in Anchored density, and floats under the
selection everywhere else. The pill still floats next to the selection in both
cases; only the expanded form moves.

**Where it opens.** App's `marginComposerEligible` is
`railShown && railDensity === 'anchored'`, and `railShown` covers the rest: the
rendered view, no diff overlay, comments on (`sidebarVisible`), not focus mode,
and a window wide enough for the rail. It is read when the form mounts
expanded or expands (pill Comment, a template, quick comment, `Cmd+Enter`,
Resume, and the tab or raw view hand-back, which mounts already expanded). List density, comments hidden,
focus mode, the diff overlay, the raw view and a narrow window (drawer) keep
the floating form exactly as it was. A file with no comments counts: the
gutter opens in the same commit as the form (`gutterHeld`), and the page skips
its 150ms width transition for that commit (`instantGutter`), so the form is
in the gutter's column on its first frame rather than over a column still
animating open. A gutter that is already animating open when the form opens
(`Cmd+\` showed the empty margin a moment before `Cmd+Enter`) is finished in
the opening commit (`finishWidthTransitions` in `App.tsx`, then
`instantGutter`): dropping the transition class alone would not stop it, since
the property falls back to the initial `all 0s`, which still lists width.

**One box, two places.** There is still one `CommentForm`, in the same place in
the DOM, `position: fixed` and never re-parented or portaled into the rail.
In the margin, App passes `marginSlot` (a callback returning the slot's screen
box from the page's geometry, `composerSlotRect`) and the form writes its own
`left`, `top` and `width` from it: before paint on every render, once per frame
on scroll and window resize, and in the `ResizeObserver` callback on the
document scroller and the page (`[data-doc-page]`), so a width transition (the
explorer opening, say, and the page's own width transition that trails it when
the sheet's width is not capped) moves it in the same frame as its column. It never re-renders to follow a scroll. It is
clipped to the scrollport with `clip-path` (`clipRect`), never hidden with
`display` or `visibility`, which would blur the textarea. Because the element
never moves, the text, the caret, an IME composition and focus survive every
placement change. In the margin the form takes focus with `preventScroll`, so
focusing it never scrolls the page.

**The slot.** The margin layout (`useMarginLayout`, `resolveCollisions` with
`pinnedId: COMPOSER_SLOT_ID`) gets one more entry with the form's reported
height (`onHeightChange`), anchored at the start of the selection's first painted
line (its highlight ranges, plus any `data-composer-anchor` element such as a
diagram label or the fallback mark, measured by `measureComposerAnchorWithin`,
apart from the comment marks). The comment parser accepts any string as an id,
so the slot never shares a namespace with comments: the measurement keeps the
selection out of the comment map, and while the slot is in the layout every
comment entry is keyed `c:<id>` (`commentLayoutId`) and the slot
`slot:composer`. A comment whose id is `composer` is a card like any other.
While the form is open the slot is the pinned entry, even over an active
comment (which keeps its highlight but yields the pin). It keeps its place in
document order like every card (by line, then by where the passage starts on
the line; see Comments rail), so a box opened on a word
after a comment on the same line sits below that comment's card, and one
opened before it sits above. It wants its anchor, or the orphans' floor when
its anchor is above that (it never covers the orphan stack): the cards before
it may be lifted past `MAX_LIFT`, never above the floor, to keep it there, and
when they still cannot all fit they stack from the floor and the slot moves
down to sit directly below them. It never jumps ahead of an earlier card. The
cards after it stack below it. A box on its fallback anchor has no left edge,
so it follows the cards on its line.
With no mark to measure (the selection could not be painted, or a
file change took it away) the slot keeps its last measured anchor; a form that
opens without one uses the selection's position at open time. It never goes to
the orphan stack. A resumed draft's card is hidden while it is open, so its
slot becomes the form's: setting aside and resuming look like the card
collapsing and expanding in place.

**First frame and transitions.** The form is visible and focused on the first
frame after the click, at a provisional place (the rail's column and the
selection's position) that the measured slot then settles by a few pixels at
most. In the commit where the slot is inserted, removed, moved or resized, the
cards and the connector drop their 150ms slide (`suppressCardTransitions` on
`CommentsRail`, `.margin-notes-instant`), so the neighbours jump with the form
and never slide under it. For as long as the form is open in the margin the
cards' tops do not transition at all (`holdCardPositions`,
`.margin-notes-still`; hover and active shadows still ease), so a card whose
passage moves past the form (an agent's edit) jumps rather than sliding through
it. The connector runs to the form, ahead of the active
or hovered card, while its passage is measured on the page
(`composerAnchorMeasured === true`); a form whose passage is gone has none.

**What it looks like.** The rail card's width (280px), the raised look and
border of the active card, and the author byline in its header. Its height is
fixed: the textarea is four lines tall and scrolls inside past that, and the
character counter near the limit takes the shortcut hint's place in the footer
rather than a line of its own, so typing never resizes the slot or moves a
card. It changes height only in steps: the templates row opening or closing,
and a can't-place alert appearing. The "Commenting on" quote is hidden while
its passage is highlighted beside it, and shown (`showQuote`, App's
`marginLayout.composerAnchorMeasured === false`) when a measurement found no
mark, such as after the file changed under it, so the reader still sees what
the comment is about. `composerAnchorMeasured` is three-state: `null` until
the first measurement of this opening, so the quote never shows (or flashes)
while the box is waiting to be measured. Hidden, the quote stays in the form
as `sr-only` text, so a screen reader still says what the comment is about.
The floating form keeps its quote and its look.

**Scrolling into view.** Every opening in the margin (pill Comment, a
template, quick comment, `Cmd+Enter`, Resume, and the automatic hand-back on
returning to a file or leaving the raw view) scrolls the document, at once and
by the least amount, so the whole form is in view; nothing moves when it
already is. So a handed-back form that would land below the bottom of a window
that got shorter meanwhile comes into view rather than taking keystrokes
off-screen.

**Leaving the margin while open.** If the margin stops qualifying while the
form is open (the window narrows, comments are toggled off, List density,
focus mode, the diff overlay), the same form moves to its floating place with
its text, caret and focus, and stays floating until it closes, even if the
margin comes back. Only a loss that holds for two animation frames in a row
counts, so a scrollbar or a layout flicker that drops the rail for one frame
does not trip it. `Cmd+\` on a comment-free file with the form in the margin
floats the form and collapses the empty gutter, the way it puts away the "No
comments yet" note; the saved comments-pane setting is left alone, so comments
still show on the next file that has them. Text typed in the form makes a draft,
but one with no card, so it does not count as rail content
(`anchoredRailEmpty` reads `railDraftViews`, which leaves out the draft being
edited): the same press floats a typed form, and typing in a floating form
never reopens the gutter.

Everything else is the form as it was: Cancel and Discard, Escape and the #100
overlay rules, click-away (a click on a comment card's body sets the draft
aside), set aside, resume, posting (in Anchored density a new comment is not
made active) and `Cmd+Shift+M` (it only locks the selection). The Mermaid
fullscreen view's own form is unchanged. Covered end to end by
`e2e/margin-composer.spec.ts` in both engines.

### Unsent comment drafts

A comment the reader has typed and not posted is a draft, and a file can have
any number of them, the way Google Docs keeps unfinished comments in the
margin. Drafts never go into the markdown file and never reach an agent (MCP,
Hand off). They never count as comments anywhere comments are counted: tab
badges, the comments button's open count, Hand off's count, the density
strip, `missingAnchors`, N/J and P/K navigation, `activeCommentId`. Draft ids
are `draft:<uuid>`, checked with `isDraftId` wherever ids mix.

The pieces:

- `src/lib/comment-drafts.ts`: the `StoredDraft` record (id, the comment id it
  will post as, which names its text: see Two windows below, file, author, text, `prefillPristine`, `failed` (only the #191
  anchor failure: the file could not place the selection), the selection's
  text, offset and context, `underDiff`, `docHash`, `rev`, timestamps), the
  fingerprint hash (`hashDocKey`), `isMeaningfulDraftText`, `draftStaleReason`
  and `draftPostBlocker`.
- `src/hooks/useDraftStore.ts`: the drafts of every open tab, loaded from the
  server when a tab opens, read again when the window gets the focus, and
  written back per draft (see Two windows and Storage below).
- `src/hooks/useDraftSession.ts`: binds the one composer to at most
  one draft at a time, and owns set aside, resume, post, discard and
  retargeting. Its `views` (one `DraftView` per draft of the active file:
  stale reason, editing, retargeting, `waitingForSave`) feed every surface.
- `src/hooks/useCommentDrafts.ts`: records which markdown, view and page
  text the committed selection was made on (`selectionDoc`, `selectionStale`),
  which the stale rule and the composer's own submit check read, and moves the
  selection across an edit that left its words alone (`selectionMoving`,
  `src/lib/selection-remap.ts`).
- `src/components/DraftCard.tsx`: the card, used in the margin, the List
  density and the drawer. `src/hooks/usePaintedDrafts.ts`: the drafts the
  viewer paints.

**Writing and setting aside.** The composer opens as it always did (pill,
quick comment, templates, `Cmd+Enter`, `Cmd+Shift+M`). It becomes a draft
record on its first meaningful text (`isMeaningfulDraftText`: non-blank and
not an untouched template prefill; a prefill the reader edited counts, even
back to its original words), and every change after is written to it. The
record's comment id is minted then, so a post is recognizable later.

- **A new selection** while the composer holds a draft sets it aside: the
  draft stays at its own passage, and the new selection gets a fresh pill (or
  an expanded composer under quick comment). `useSelection` takes a
  `replaceLocked` callback: a press that resolves to new text while the
  selection is locked asks it first, after the new range is resolved (so no
  repaint can collapse it) and before the commit (so the session still sees
  the old selection and stores it under its own id). The replacement arrives
  unlocked and the remounted composer locks it. A mouse drag, a double- or
  triple-click and a touch or pen selection all take this path. An empty
  composer or an untouched prefill keeps no draft and simply closes.
- **Escape** on a composer with a draft sets it aside (`onSetAside` on
  `CommentForm`) and focus returns to the document. On an empty composer or an
  untouched prefill it behaves as before (see the template rule above). An
  Escape an overlay owns closes the overlay first and leaves the draft alone
  (#100).
- **A click away** in the reading area (the page, the margin rail, the drawer)
  sets a draft aside too, through `useSelection`'s `clickAwayLocked`: a plain
  mouse click that selects nothing while the composer holds a draft. Not a
  press on something that acts on its own click (a link, a button, a comment
  or draft highlight, the diagram expand button; `CLICK_TARGET_SELECTOR` in
  `App.tsx`), since the set-aside repaints the page before that click would
  land. Clicks on app chrome (tabs, toolbar, sidebars) are left alone, so
  leaving the file there still hands the open draft back on return.
- **One way out of the form.** Before there is a draft the form shows
  **Cancel**, which closes it. Once there is one, **Discard** (with Undo)
  stands in its place; nothing in the form throws text away silently.
- **Leaving the file** (a tab switch, closing the tab, the raw view by any
  route) keeps the draft open in the composer and remembers it; coming back to
  that file in the rendered view opens it in the composer again, at its
  passage, caret at the end, when it can still post there. Otherwise it comes
  back as a card. Do not clear the selection in the same handler that switches
  tab or view: the session reads the composer before the selection goes.
- **Discard** (on a card, or in the composer while it holds a draft) removes
  the record and offers undo through the shared undo slot (kind
  `draft-discard`, `useDraftDiscardUndo`): a "Draft discarded." toast with
  Undo, or `Cmd+Z`. The slot stays single, so a discard replaces any pending
  undo, as a delete does, and it follows the file through a rename. An undone
  discard is a new draft with the same words (new ids), judged against the file
  like any restored draft, so it can come back stale. Closing a composer whose text was emptied, or replaced by an
  untouched template, goes the same way as a Discard, undo included.

**Cards.** In the Anchored density a draft not open in the composer is a
`DraftCard` in the rail, placed and collision-resolved with the comment cards
(`useMarginLayout` takes both). The card is muted and dashed, with a `Draft`
label and the author byline (never hidden), the first three lines of text,
`Post` and `Discard` (accessible names `Post draft` and `Discard draft`). The
body is a button named `Resume draft`: it opens the composer on the draft at
its passage, and the card hides while it is open. Clicking a draft's highlight
does the same (`onDraftClick`). A resume the reader asks for (a card, a list
row, a highlight) first scrolls an offscreen passage to the middle of the
document, at once rather than smoothly (`revealDraft` on the viewer's handle),
then opens the composer at where the mark landed; the hand-back on returning
to a file does not center its passage, and only brings the margin form into
view. A margin card quotes its passage only when it has
no highlight beside it (stale, failed, retargeting). A disabled Post explains itself in its title:
`Select new text to post this draft`, `Waiting for the file to save`, `Write
something to post`, `Too long to post (limit N)`.

The passage gets a draft highlight, `mark.comment-highlight-draft` (lighter
than a comment's, dashed, never `comment-highlight-active`), painted in the
same pass as comments and after them. Its mark carries the draft id in
`data-comment-ids` so `measureAnchorPositionsWithin` can place the card; a Mermaid
label takes it in `data-draft-ids` instead, beside the label's comment ids.
A draft paints only at its recorded occurrence (offset and context, never the
first match), so a draft on the second copy of repeated words highlights that
copy; one that cannot be placed there is reported in `unpaintedDraftIds` and
its card goes to the orphan stack. A draft open in the composer, a stale one,
and one whose post is waiting on its save do not paint. No draft paints while
a recognized Mermaid diagram still has no SVG: its source text shifts the
offsets after it, so the pass paints none and reports nothing (`null`) until
the SVG arrives.

On a file with no comments the rail's gutter is normally collapsed, and the
first card would open it and rewrap the prose. So the gutter opens as the
composer expands (`onExpandedChange`, App's `gutterHeld`), not when only the
pill shows, and stays open until the file is switched, even if the composer
closes with nothing kept. That is the one reflow, at the moment the reader
starts writing; setting the draft aside moves nothing. The comments toggle
treats a held gutter like `emptyRailRequested`: one click closes it.

**Elsewhere.** In the List density, in the drawer (a window too narrow for the
rail, the raw view, the diff overlay) drafts are a `Drafts (N)` section above
the comments, outside the status filter and the search. Each row quotes its
passage on one line (`showQuote` on `DraftCard`), since no highlight sits
beside it. A row's Resume leaves the raw view first (`Resume in rendered
view`). The comments button shows the
number of drafts in a small dashed pill beside the open count (title
`1 unsent draft` / `N unsent drafts`), never in the open count, and only
while the comments surface is closed: open, the draft cards are in view. The
pill counts
`DraftSession.draftCount`: every draft of the file except one whose post is
waiting on its save (its comment is already in the content and counts as a
comment), plus the one open in the composer while the composer holds text.
The section leaves out a draft waiting on its save (its comment is listed
below) and the one open in the composer, and the `Drafts (N)` heading counts
exactly the rows it shows. Hand off sends posted comments only; when the handed-off files
have drafts (stale ones included) its toast ends with `1 draft not included.`
/ `N drafts not included.` and the hand off goes ahead. A draft whose comment
is already in its file's content (`commentIdsByFile`, a post waiting on its
save) is not in that count, since its comment is handed off. The Mermaid
fullscreen view's own form is not covered.

**Stale drafts.** A draft is postable only on the markdown its selection was
made on (#196, #212). Each draft stores a fingerprint, `docHash`: a hash of
`draftDocKey(cleanMarkdown, html)`, the file without its comment markers plus
the page rendered from it (which also changes with render settings such as
showing HTML comments). After a change, the offset and context may point at
other words or at a copy the reader never chose, and the words alone cannot
prove which. An earlier version re-found the selection by its surrounding text
and was dropped: an identical paragraph elsewhere passes for one that was
deleted. A stored draft is judged by its fingerprint alone; the composer's
live selection can move instead (below).

- A draft whose fingerprint differs from the file's now is stale
  (`'changed'`). One made in the diff overlay is stale (`'diff'`) whenever the
  plain viewer shows the file, since its offset was read over the diff's text,
  deleted blocks included; over the diff again it is fine.
- A stale draft never paints, even where its words still appear. Its card sits
  in the orphan stack with its passage quoted, `Select new text`, and Post off.
  Resuming it starts the same retargeting.
- **Select new text** puts the card in retargeting (`Select the text this
draft is about`, with Cancel; Escape cancels too unless an overlay owns it).
  The next selection becomes the draft's passage, with a new fingerprint, and
  the composer opens on it with the text. Cancelling leaves it stale.
- Comments being added, resolved or replied to change neither part of the key,
  so posting one draft never makes its siblings stale.
- The composer applies the same rule to its committed selection, typed draft
  or not, with one difference: it can move with its words. `useCommentDrafts`
  keeps the page's visible text from when the selection was made, and when the
  file changes it diffs that against the page the viewer has just built, before
  paint (`remapSelection`). The selection moves when no edit reached into its
  words or touches either end of them; its context is then read again from the
  new page. Where the words appear more than once on either page, the 40
  characters of context on each side must also have come through unchanged,
  since deleting one of two identical lines can be read as deleting either.
  `App` measures the words' new place for the pill, `useSelection.moveSelection`
  commits the moved selection with its lock, `useDraftSession.selectionMoved`
  keeps the composer's draft bound to it (record, fingerprint, retarget
  origin), and the form treats it as the same selection (`movedFrom`), keeping
  its text and state. Nothing paints the selection, and its placeability does
  not change, until the move is settled. Not moved, and so not postable: an
  edit that reached the words, a page that cannot be read the way the
  selection was (a Mermaid diagram still being drawn, `data-mermaid-pending`),
  a selection across the diff overlay, edits on both sides of the words inside
  one paragraph, or a diff too large to compute. There the inline alert says
  "The file changed since you selected this text." (or "This text was
  selected in the diff view."), and the file going back makes it postable
  again. Submit also checks the file's current source (`rawMarkdownRef`,
  through `draftDocKey`) against `selectionDoc`, since a file-watcher update
  can reach the source before the screen.
- The commit that switches files renders before the selection is cleared,
  with the outgoing file's selection still committed. `useCommentDrafts`
  tracks which file it was made in (`selectionStale`), and for that commit
  `App` renders no composer, paints no selection and refuses a submit.

**Posting.** Post from a card and submit from the composer run the same checks
(`draftPostBlocker`: stale, `failed`, empty, too long; then the source's
fingerprint; then that its comment id is not already in the tab's content) and
post through `handleAddComment` with the draft's comment id. A card post
leaves an open composer and its selection alone and takes no focus. The draft
is hidden while its save is in flight and removed only once the save carrying
its comment has landed (`'saved'`), judged on the posted file's own content
(`contentCommentIdsFor`), so a switch to another tab meanwhile does not keep
it. A save that fails or conflicts (409) brings
the draft back as it was, not marked `failed`: while its comment still sits in
the tab's unsaved content (`waitingForSave`), Post says it is waiting for the
file to save and the card's body does not open the composer (`resume` is a
no-op for it, as is the hand-back on returning to the file). After a reload
drops that comment, an unchanged file makes the draft postable straight away.
`failed` is only ever the #191 anchor failure. A draft whose comment id is already in the file
(the save went through but the answer, or the draft's delete, was lost) is
dropped when the file loads instead of posting twice. For that, a post sends
the draft's queued write ahead of the file's own save. A post whose anchor
cannot be placed marks the draft `failed` with the toast "Couldn't anchor that
draft. It is still in the margin." Posting goes through the usual anchor
search over the source, which can pick another copy where the rendered text
and the source disagree (a table cell, HTML the renderer strips); that is true
of every comment and is tracked as its own issue.

**Two windows (#284).** The same file can be open in two windows or tabs, and
both may be working on one draft. Three rules keep what is typed in each:

- **A comment id names one text.** `upsert` gives a reworded draft a new
  `commentId`; a new place, a flag or a renamed file keeps it. So an id found in
  the file means exactly those words were posted, and never drops a draft
  reworded since. Code that holds on to a draft across a change holds its draft
  id, not its comment id.
- **The server goes by texts, not by draft id or `rev`** (`putText` and
  `deleteTexts`, pure functions in `server/draft-texts.ts`). Each record and
  tombstone remembers the texts it took the place of (`seen`, the last 1000:
  every debounced save while typing is one; not sent to pages), and each write
  says which texts it was made from (`basedOn`). A text made from the stored one
  replaces it. One made from a text that another window has reworded, posted or
  discarded meanwhile is stored as a record of its own. One that something newer
  came of, or that was deleted, is left out, however late or often it arrives.
  Of two moves of one text the later wins, by `updatedAt`. `rev` is only for
  pages older than this. Such a page keeps the comment id when it rewords a
  draft, so the server gives the new text an id of its own, also when the text
  it knew was posted or discarded meanwhile.
- **In a page, a draft id never changes hands.** Another window's text comes in
  as a draft of its own (`letIn`), under an id not used here, so the composer, a
  card or a post never ends up on words the reader did not see. The ids of the
  page and the server can differ: requests name the server's (`serverIds`), for
  a server older than the page, which goes by it. An answer that says another
  window's words are there (`other`, or not `applied`) only starts a refresh:
  the answer can be older than what this page read since.

`DraftStore.refresh` reads the drafts of the open files again: when the window
gets the focus, when a closed tab is opened again, and when a comment comes into
the open file (it may be a draft posted elsewhere). A file that cannot be read
then (still loading, held for a rename or a trash, a failed request) stays `due`
and is read once it can be. A draft that is no longer
stored goes here too, unless this window has words for it that are not stored
yet. So a reader who moves between two windows goes on from the latest text, and
two drafts are left only when both windows had unsaved words. The composer
remembers the words it opened on: when its record is gone, those are not kept
again on close, but changed words are, and a submit posts what it shows. A draft
moved elsewhere to another passage while open here closes the composer and
becomes a card there (`movedElsewhere`). An `upsert` that changes nothing stores
nothing, so closing an untouched composer does not count as the latest change.

`src/hooks/useDraftStore.windows.test.ts` runs several copies of the store
against the real server rules over a network that holds, loses and reorders
requests, on fixed schedules and in a seeded random run (every text a reader
last typed is stored, and nothing else).

**Storage.** Drafts are kept in `~/.md-redline/drafts.json` (under
`MD_REDLINE_HOME` when set; `server/comment-drafts.ts`), created with mode
0600, keyed by draft id, each with the canonical path the server resolves its
file to, so a symlink or another spelling of a path shares one set. Every
write is a read-modify-write of the fresh file under the same cross-process
lock preferences use (`bin/file-lock.js`), since two servers can share the
home directory. A delete leaves a tombstone (rev and the texts deleted) for a
day, so a delayed older write cannot bring a discarded draft back. A corrupt file is moved aside and
replaced. There is no expiry: a draft is deleted only by Discard or once its
comment is in the file and saved. A draft whose file is gone or no longer
trusted stays on disk and shows again when the file can be opened.

`useDraftStore` debounces typing (300 ms, `DRAFT_SAVE_DEBOUNCE_MS`), with a
2 second max wait (`DRAFT_SAVE_MAX_WAIT_MS`) so typing that never pauses is
still written, and writes at once on set aside, post and discard. A keystroke
in the composer is a quiet upsert: recorded in the store and queued for the
write without re-rendering the app (nothing on screen reads the editing
draft's text from the store); closing the composer, posting and discarding
write again and notify. A failed write retries after 1, 2 and 4 seconds, then
every 10; after three failures in a row the page shows `Drafts aren't being
saved. Retrying.` (`DraftSaveNotice`). A write the server refuses (400,
403, 409) is not retried. `pagehide` flushes pending writes with `keepalive`
requests. Writes for one draft otherwise go out one at a time, but a flush
(`pagehide`, `__mdrFlushDrafts`) sends a write queued behind a put still in
flight at once rather than after it answers: the later one names the earlier
one's text, so the server leaves that out if it lands last, and
`__mdrDraftsPending` counts the earlier attempt until it settles. In the desktop
app, the app menu's Quit (Cmd+Q) is a custom item
(`MENU_QUIT`, not `PredefinedMenuItem::quit`, whose `terminate:` tao turns
straight into `RunEvent::Exit`): it calls `window.__mdrFlushDrafts` and
`window.__mdrFlushDocs` (App: sends the document writes waiting out their
debounce), then polls `window.__mdrDraftsPending` plus `window.__mdrDocsPending`
(document writes out or due, `FileSync.busyPaths`) until nothing is left or
1.5 seconds pass (a poll with no reply in time counts as pending), so Cmd+Q
right after typing keeps the draft and the edit-mode text. A version held
beside unsaved edits, or a failed write, is not waited for (nothing will be
sent), so the shell then asks the page (`window.__mdrConfirmQuit`, App): when
any file's text is still not on disk (`FileSync.unsavedPaths`, which also
counts a write still out after the wait), the page shows "Unsaved edits",
naming the files (`quitQuestionMessage`, `src/lib/quit-question.ts`), with
**Keep editing** (focused, and Escape) and **Quit anyway**, and returns
`'asking'`; otherwise `'quit'` and the app exits. The shell numbers each quit
(`QUIT_CYCLE`, passed as `__mdrConfirmQuit(cycle)`) and asks again while the
page's reply is late; asked again within the same quit, the page returns the
answer already given rather than opening the question twice. The shell brings the window
forward and polls `window.__mdrQuitAnswer` every 100 ms (`ask_before_quitting`
in `src-tauri/src/main.rs`): `'quit'` exits, `'stay'` keeps the app open and
the next Cmd+Q starts over with its own wait. A page that is gone does not
keep the app open; one that stops answering for 3 seconds keeps it open if it
answered earlier in that quit (busy, its edits may still be saved;
`quit_when_silent`), and lets it quit if it never answered (hung). Giving up
while the app stays open, the shell sends `window.__mdrCancelQuit(cycle)`,
which lands after an ask still queued behind the stall and closes the question
it opened, so its Quit anyway never answers nobody. A second
Cmd+Q while a quit waits or asks only brings the window forward, and an exit
request meanwhile is held off (`QUITTING`, set from the quit's first hold), so
a double Cmd+Q never exits past the question. In the browser,
leaving or reloading the page asks first (`beforeunload`) while any file's
text is not known to be on disk (`FileSync.unsavedPaths`: due, out, held or
failed); the desktop app shows no browser prompt and asks through the quit's
question instead. The page's own Reload button (the update notice's) goes through
`requestReload` in App, in both: it sends what is waiting out its debounce,
waits up to 1.5 seconds (`RELOAD_WAIT_MS`) for writes and file actions
still out, then reloads, or, while any file's text is still not on disk,
asks "Unsaved edits" (`reloadQuestionMessage`, `src/lib/quit-question.ts`)
with **Keep editing** (focused) and **Reload anyway**. Reload anyway skips
the browser's own `beforeunload` prompt, which would ask the same thing
again, for that one unload only (`reloadChosenRef`, taken by the unload or
dropped after `RELOAD_WAIT_MS` if the page stays). A reload from outside the page (the desktop webview's own context
menu) is not asked about. An exit request that reaches `RunEvent::ExitRequested` gets
the same hold and question. Quit from
the Dock and logout still send `terminate:` and skip both; on Windows and
Linux, closing the last window relies on `pagehide` and `keepalive`. Drafts
load per open tab when it opens, and again when the window gets the focus; the stale check runs once the file's text is
ready. The browser and the desktop app read the same store, so a draft
started in one shows in the other.

The tab shortcut (`Cmd+Shift+[` / `]`) works from inside the comment form's
field and a comment card's reply and edit fields (`data-card-editor`), the
text fields it is not ignored in. A draft handed back to the composer takes the keyboard, so
cycling would otherwise stop at the first tab holding one, and the draft is
safe across the switch.

### Unsent replies and edits on comment cards

A reply, or an edit to a comment or a reply, typed on a card and not sent
survives leaving its document, the raw view, a density change and the drawer
closing (#213). `useCardDrafts` (`src/hooks/useCardDrafts.ts`) keeps, per file,
the open card editor (which comment, which mode, its token) and one draft per
editor target: the text, the caret, and the text the editor opened on (`base`;
empty for a new reply). A target's key encodes its ids as a list, since ids
are free text and a joined string could name two replies at once. `App` passes it the active file once loaded without an
error, in either view, since the comments drawer shows cards in the raw view.
The store reaches the cards through `CardDraftsContext`, and the surfaces read
the file's editor from it through `useSurfaceCardEditor`, so the rail's two
densities and the drawer share one editor per file instead of each keeping
their own. Outside the app (no provider), a surface keeps its editor and a card
its text, as before.

- **Kept.** The card writes its field to the store on every change
  (`writeDraft`) and the caret on every selection change. Text that is empty,
  or only what the editor opened on, is not a draft and drops any kept one.
  Typing does not re-render the app: drafts live in a ref, and the store
  re-renders only when a draft appears or goes, or the editor changes.
- **Handed back.** Coming back to the file, the same editor opens on the same
  text and its card is selected again (the store runs after the tab-switch
  effect that clears the selection, and calls `onEditorBack`). With no comment
  surface showing, `App` opens one for it (`ensureCommentSurface`): the drawer
  in the raw view or a narrow window, which is also what the desktop shell's
  tab switch closes on the way out. A card mounting with its editor already
  open starts its field on the draft and puts the caret back. Only an editor
  the reader just opened takes the keyboard outright (`takeFreshOpen`, true
  once per `setEditor`). One the store shows again, after a tab switch, a
  Reopen or an undo, takes it only if no other text field or dialog has it,
  so the comment form wins when both come back. It retries for a few frames,
  because the anchored rail keeps a card `visibility: hidden` until it is
  placed. An editor with nothing typed closes when its file is left, as an
  empty comment form does.
- **Two cards.** Only one card editor is open at a time, as before, but
  opening another card's editor no longer loses the first one's text: its
  draft is kept and comes back when that editor is opened again.
- **Done with.** Cancel, Escape, Save and Reply discard the draft for good.
  Cmd+Enter on text over the length limit keeps the field and its draft (the
  button is off then), and an auto-repeated Escape does nothing, so a held key
  that closed something else does not cancel an editor that took focus after
  it. The card's Escape is its own: `useSelection` does not also clear the
  selection, which would close an open comment form and its draft.
- **When the card cannot take it back.** A reply belongs to one comment and an
  edit to one text, so a draft is never put anywhere else. `judgeCardTarget`
  refuses a draft whose comment is gone (deleted, resolved away in remove mode,
  the file rewritten), whose reply is gone, whose thread is resolved (every
  card hides its editors there), or, for an edit, whose comment or reply text
  is no longer the text it opened on (saving would overwrite someone else's
  change). The editor does not show, and `CardDraftNotice`, a line at the top
  of the page, says why and offers **Copy** and **Discard**
  for the first such draft (and counts the rest). Nothing is dropped: if the
  comment comes back (an undo, a Reopen, the text changing back), the draft
  and its editor go back in by themselves, and its card is selected (a compact
  card hides a reply's editor), without opening a surface. Opening that editor afresh instead
  (Edit on a comment whose text changed) moves the old draft out of its way;
  it stays offered in the notice.
- **Not a change.** An agent replying to the comment, other comments coming
  and going, or the prose changing around the anchor leave a reply draft
  alone: unlike a new comment (above), a reply has no anchor to place, only a
  comment id.
- Not covered: the highlight popover's and the Mermaid thread panel's cards.
  They keep their own editor (`ThreadCard` without an `editor` prop), which
  nothing reopens after a switch, so `ThreadCard` hands their card a null
  store. Their text stays the card's own, as before, and their fields carry no
  `data-card-editor`, so the tab shortcut stays off in them.

### Right-clicking a selection

The viewer's own menu (Comment, Copy, Copy as Markdown) opens from the painted
selection, not from the native range. `handleContextMenu` in `MarkdownViewer`
checks `isOnPendingSelection` (`src/lib/selection-mark.ts`) before it falls back
to `window.getSelection()`, because the range is gone by then.

The viewer collapses it (`collapseNativeSelection`) as it paints a committed
selection, since two fills would stack. Testing the range alone is what left
this menu unreachable from March until it was fixed; a reader got the browser's
menu instead.

Two things keep the selection alive long enough for the menu to act on it, and
both are load-bearing:

- `useSelection`'s `handleMouseUp` ignores **the platform's secondary click when
  it lands on the painted selection** (`isSecondaryClick`: button 2, plus
  macOS ctrl+click, which arrives with `button: 0`, so testing the button alone
  misses the gesture most Mac users make. The middle button is deliberately not
  included: it opens no menu, so it should clear like any other press). Otherwise the right-click's own mouseup resolves
  the collapsed range, gets null, and clears the selection the menu was opened
  on. This also makes the fix independent of event order, which matters because
  Windows fires `contextmenu` after mouseup rather than before it. Sparing every
  secondary press everywhere is wrong in the other direction: the selection then
  outlives a right-click on unrelated text, its pill floats over that text, and
  the next menu builds on the stale selection instead of what was pointed at.
- The viewer's menu carries `data-preserve-selection` (the `preserveSelection`
  prop, set on that instance only), so picking an item does not clear the
  selection before the item's click handler runs. Two listeners have to respect
  it, not one: `useSelection`'s mouseup, and `CommentForm`'s dismissal, which
  with quick comment on is watching an already-open composer.
- `Comment` commits the selection the menu captured, through `adoptSelection`,
  rather than locking whatever is live at click time. Locking live state means
  that if anything cleared the selection in between, `lockedRef` is set with
  nothing committed and never released, and every later selection in the
  document is silently ignored: the reader sees the menu stop appearing and has
  no way to know Escape releases it. The explorer, tab and sidebar
  menus deliberately do not: they have no items that act on the selection, and
  sparing them would keep a stale selection alive through clicks that should end
  it.

`CommentForm`'s click-outside dismissal spares a press that lands on the
selection's mark, or inside any surface carrying `data-preserve-selection`
(the menu itself), for the same reason: with quick comment on, the composer is
open the moment you select, and a press on your own selection would otherwise
cancel it and take the selection with it. Tested by target rather than by
button, because a touch long-press opens the same menu and its compatibility
mousedown reports button 0, indistinguishable from a left-click. The check runs
after the containment test, so a right-click anywhere else still dismisses an
empty composer rather than leaving it floating.

**Only one surface at a time.** The pill and this menu both carry Comment, and
the menu used to open its template submenu straight over the pill's own
template row, so `CommentForm` takes a `hidden` prop (App passes
`viewerCtxMenu.isOpen`) and renders nothing while the menu is up. It covers the expanded
composer too, hidden with `visibility` rather than by returning null: a
discarded node comes back one line tall with no caret, because `useAutoResize`
only runs on input and the focus effect only on expand. The browser blurs what
it hides, so `CommentForm` puts focus back when the surface returns. Symmetrically, an open overlay closes every
context menu (the effect in App keyed on `activeModal` and `drawerOpen`), so the
palette, settings, the file opener and the comments drawer never render on top
of a live menu. A tab switch closes it too: its items hold a `SelectionInfo`
captured in the document being left.

**Focus and Escape across that handoff (#100).** Opening an overlay closes the
menu in the same commit, so the composer's "came back" moment coincides with
the overlay taking over. `CommentForm` takes `overlayOpen` (App passes
`activeModal !== null || drawerOpen`) and, when the menu closes under an open
overlay, owes the focus instead of taking it; it pays when the overlay closes,
if focus is still on the body. Taking it at once put search keystrokes into the
draft and left Settings with no focus of its own, so Escape reached the draft.
Separately, `useSelection` clears the selection on Escape keyup only when no
overlay or menu was open as the key went down. App hands it
`escapeOwnedElsewhereRef` (any `activeModal`, the drawer, any context menu), and
it asks in the capture phase on `window`, before a handler closes the layer or
stops the event (the palette stops it), keeping the answer across auto-repeats
until keyup. Asking what handlers did instead (`defaultPrevented`) missed the
palette, the drawer and held keys. Before this, the Escape that closed Settings,
search, the palette, the drawer or a context menu also dropped the selection
and discarded an expanded draft. The draft also ignores an auto-repeated
Escape, so a held key that closed an overlay does not carry on into setting
the draft aside once focus comes back to it. One Escape per layer: the first closes
the overlay or menu, a second clears the selection.

Two more rules on that keyup. An Escape that goes down in the comment form's
field, or in a comment card's reply or edit field (`data-card-editor`, #213),
is that field's: it acts on keydown (clearing an untouched template, setting
a typed draft aside, or cancelling), and the keyup clearing too closed the
form a template had just been cleared from. And the release clears nothing if
a selection was handed in from outside while the key was down (`useSelection`
counts `adoptSelection` calls), so a held Escape that set one file's draft
aside and was released after a tab switch leaves the draft handed back there
(#196). It
counts only those, not every selection write, so a touch selection that
settles while the key is down is still cleared. A fresh press starts both over, and so does the window
losing focus, so a release that went to another window does not swallow the
next press.

**The menu carries Comment and Copy, not templates.** It listed the same eight
templates the pill does, which made one label mean two things: the pill's
prefill the composer, the menu's posted immediately. Prefilling from the menu
instead only moved the damage one step earlier, since it overwrites a draft
already in the composer. Comment opens the composer, and the templates live
there, one step further along a path the reader is already on.

**A menu resolved from a live range carries that range's text** (`liveText` on
`ViewerContextMenuInfo`), and the consumer refuses when it does not match the
committed selection. A fresh drag over a locked selection now replaces it:
a composer holding a draft sets the draft aside as a card first, and an empty
one simply closes, with nothing kept (see Unsent comment drafts). But a range
moved without a release (assistive tech, an extension, a script) still leaves
the two holding different text, and a menu built from the committed one would
sit over one passage while every item acted on another.
The consumer resolves that live range itself and lets it win over the
committed selection when the two differ in text or in position (another
occurrence of the same word), so a right-click on a bare word opens on that
word and Comment adopts it. Only when the live range cannot be resolved (a
one-character word, say) does the menu stay closed.

**Shift+right-click** returns before every branch, so the browser's own menu is
never suppressed. That matches what the chord already means in Chrome on
Windows and Linux, and it is the escape hatch to Inspect on a painted highlight.
It is gated on `isSecondaryClick` (button 2, or ctrl+click on macOS): Shift+F10
is the standard keyboard chord for the context menu and arrives with `shiftKey`
set and button 0, so testing `shiftKey` alone would lock keyboard users out of
this menu entirely.

`onContextMenu` returns whether it opened a menu, and the viewer calls
`preventDefault` only when it did. The consumer refuses a mark whose comment is
already gone, and a selection type it has no `SelectionInfo` for; suppressing
the native menu for a menu that never appears would leave the reader with no
menu at all, no Copy, no spellcheck, no Inspect, and nothing on screen saying
why. Falling back to the browser's menu is the correct answer there.

Precedence (#88): a selection wins over a comment it overlaps. The painted
selection is checked first, then a live native range the click actually
lands inside, then the comment highlight, then a live range anywhere. Before,
the comment branch ran first, so Copy and Comment were unreachable on text that
already carried a comment, the text reviewers re-select most. The comment's own
menu (Edit / Reply / Delete) stays one right-click away on its highlight with
nothing selected, and a selection elsewhere never takes it over. A right-click
on text with nothing selected and no comment reaches the browser's menu.

**A menu never acts on a stale selection (#87).** The menu carries a
`SelectionInfo` captured when it opened, so three guards keep that snapshot
honest. A live range must match the committed selection by `offset` as well as
text (`liveOffset`, from the same `resolveSelection` the commit uses), since
two copies of the same words match by text alone. An external change to the
active tab's content closes the menu, as a tab switch does, because an agent
saving the open file can move or remove the passage. And the menu refuses to
open while an overlay is up (`handleViewerContextMenuUnlessOverlay` in App):
the effect that closes menus fires only when an overlay opens, and search
leaves the document clickable, so a menu opened afterwards sat over it.

### Copy as Markdown

The selection menu carries a second copy action that hands back markdown rather
than prose, for pasting into an agent, an editor or another `.md` file. `Copy`
is untouched: it still writes rendered text and the rich-text flavour, because
which one is right depends on where you are pasting rather than on who you are,
which is also why there is no setting. (From edit mode it writes the text alone:
the editor's lines are its own elements, styled only by the app's stylesheet.)

**The scope never changes.** Two paths, both returning exactly what was
highlighted:

- Boundaries flush with a block: the file's own bytes, sliced by the
  `data-src-start` / `data-src-end` span the pipeline annotated that block with.
  Byte-identical matters here beyond tidiness: an agent asked to rewrite a
  passage has to find it in the file, and rebuilt markdown may not match.
- Anything finer: markdown rebuilt from the rendered fragment through
  `rehype-remark`, which keeps the words as selected and normalises only the
  syntax (`_x_` may come back as `*x*`). A soft break comes back as a space
  with Keep line breaks off, and as a backslash hard break (`\` then newline)
  with it on, since the rendered `<br>` is what gets rebuilt.

Widening a ragged selection out to its enclosing block was considered and
rejected. It hands back more text than was highlighted, and people paste into a
composer and send without rereading.

`resolveSelectionMarkdown` (`src/lib/copy-as-markdown.ts`) decides between them.
Two details are load-bearing:

- The Range comes from `rangeFromPaintedSelection`, rebuilt from the painted
  selection (its highlight ranges, or the fallback marks). The Range the reader
  dragged is long gone: the viewer collapses it as it paints a committed
  selection. A touch or pen selection is the exception: it stays pending and is
  never painted, so the native range is still the selection. The menu resolves the
  markdown when it opens (`selectionAsMarkdown` in `App.tsx`: the painted
  selection, else `rangeFromLiveSelection`) and the click copies that text. A range kept
  until the click would not survive: the tap can move the native selection,
  and a repaint while the menu is open (a Mermaid diagram finishing, a file
  reload) replaces the nodes it points into. With nothing to resolve, the item
  is left out rather than offered and then copying nothing (#101).
- "Flush with a block" is asked with `comparePoint` against the block's first
  and last NON-WHITESPACE text. Boundary comparison treats `(textNode, 0)` and
  `(element, 0)` as different positions in jsdom, and counting the whitespace
  between block tags made every flush selection of a list, quote, table or
  fenced block look ragged, so they all silently fell back to a rebuild.

The palette entry is called `Copy selection as markdown`, spelling out its
subject because nothing sits under the cursor there. Like the menu, it resolves
the markdown when the palette opens (`paletteSelectionMarkdown`, read by
`openCommandPalette()`, behind Cmd+K, before the palette
focuses its input) and copies that text, so it
covers a committed selection and a pending touch or pen one alike (#163).
Reading at run time failed both ways: focusing the palette's input takes the
browser's live range with it, and the mouseup of a click on the item dropped a
committed selection, so the item left the list before the click landed.

### When the rendered view builds its page again

`MarkdownViewer` sets the page's HTML and paints every highlight in one layout
effect. A pass in which only the selection, the open comment or the Find query
changed keeps the page and changes only that highlight (#86, #550): the
selection's ranges, the active class on one comment's marks
(`moveActiveHighlight`), the matches (`clearSearchMatches`, then painted anew).
Building the same page again took seconds in WebKit on a long document, and
replaced what the reader had pressed before its click came, so a link or a
highlight clicked with text selected did nothing.

- `builtRef` says what the page was built from. Anything else that changes (the
  text, the comments, the drafts, a diagram arriving) builds it again. Code that
  changes the page from outside, as an anchor drag does with its marks, calls
  the viewer's `forgetPage`, and the next pass builds it.
- A highlight drawn into the page is left to the build: a selection of marks or
  on a diagram's label (see below), as it comes and as it goes, and a comment on
  a diagram's label.
- Such a pass still calls `onHighlightsPainted(null)`: what is placed beside a
  comment or the selection (the margin, the comment box) measures again.
- The page must come out the same as a build would leave it. A test walks
  through random changes and compares the two after each.
- Each `<details>` stays as the reader left it, in a pass that keeps the page
  and in a build (`holdFolds` in `src/lib/details-state.ts`, by its summary).
  The file's `open` counts when the document arrives. A jump to a match, a
  comment or a draft in a folded one opens it (`unfold`), as a fragment link
  does.
- With nothing replaced, the browser sends the click that ends a drag made
  within one highlight or link. `handleClick` ignores it: the selection painted
  by then is not the one that was there at the press, or the browser's own
  selection is still up (a drag over the words already selected, or over words
  the file cannot place).

### The pending selection highlight

The viewer paints a committed selection with the CSS Custom Highlight API:
`MarkdownViewer` builds one Range per block the selection spans
(`rangesForText`, which shares `wrapText`'s matching) and registers them under
`::highlight(pending-selection)` through `setPendingSelection`
(`src/lib/selection-mark.ts`). Nothing in the DOM changes. The viewer used to wrap the
text in `mark.selection-highlight`, which split the paragraph's text node at the
selection's end; the rest of that line was laid out from a new fractional start,
so its letters shifted by a fraction of a pixel every time a selection was made
or dropped.

- **Readers of the selection go through `selection-mark.ts`.** A press is on
  the selection when `isOnPendingSelection` finds it inside the viewer that
  painted it and inside one of the ranges' line boxes (`useSelection`,
  `CommentForm`, `handleContextMenu`). `pendingSelectionRanges` gives copy and
  the composer anchor the ranges.
- **The ranges are built after the search marks.** Wrapping a search match
  moves its text into a new node, and a live Range with an end inside it would
  be pulled back to the match's start. Diagram labels (SVG `<text>`) still get
  inline styles, applied before the search pass so search rects draw over them.
  A match there is a `<tspan>` with a box behind it (`search-highlight.ts`),
  as SVG text holds no `<mark>`: words inside one are not drawn. A phrase is
  found across the rows of a wrapped label (`searchedText`).
- **The CSS.** The highlight sets only a fill, no color: a highlight's color
  reaches every element in its range and would flatten code tokens, bold and
  links to one ink. A search match inside the selection keeps its own fill,
  and an inline code chip covered whole is flagged `data-selected-chip` so the
  fill spans its padding, and a press there counts as on the selection (the
  flag is stripped from copied HTML).
- **WebKit's blind spot.** Until a fix in October 2026 (WebKit bugs 290307 and
  320445, still in Safari 26 and Playwright's WebKit), WebKit painted no
  `::highlight()` on text in an anonymous block box: a tight list item's text
  above its nested list, bare text beside a block sibling, bare text in a flex
  or grid container. In WebKit only (`isWebKitEngine`), the build puts a list
  item's text in a block of its own (`boxListText`, #551): a
  `span[data-text-box]` that takes the room the anonymous box did and is
  unwrapped from copies. Not in an item with a paragraph, heading or rule beside
  the text, whose margins go by their place among the elements. A selection that
  touches text left without one (`highlightMayNotPaint`) is painted entirely as
  marks, so every reader still finds one form. That case keeps the old line
  shift, and builds the page again.
- **Copy as Markdown** unwraps whitespace-only emphasis in the copied fragment
  (`foo <em> </em>bar` copies as `foo bar`); the mark used to prune it from the
  viewer as a side effect of wrapping.
- **Edit mode** (`src/editor/paintedSelection.ts`, #361) paints the selection a
  comment is written on the same way, one range per drawn line, built again
  after every update that draws lines anew. A code chip taken in whole gets a
  `mark.selection-highlight` around it instead, which splits no text and tints
  the chip's padding (`chipsOnly` in `markNesting.ts`). WebKit, which does not
  shift text for a mark, keeps the marks. The selection recorded at the mouse's
  release is painted if it reads as the comment box's text does, with the
  marks of bold, code and links left out (`renderedText` in `LiveEditor.tsx`).
  These ranges count as the selection for a press (`isOnPendingSelection`) but
  not for `pendingSelectionRanges`: the comment box is placed by the selection
  it was opened on. e2e reads either form with `editorSelectionText`.
- **Fallback.** Where the API is missing (older engines, jsdom), the viewer
  wraps the selection in `mark.selection-highlight` as before, and every reader
  above still accepts it. e2e reads the ranges from `CSS.highlights` through
  `e2e/helpers/pending-selection.ts`, which does not see the mark form.

### Copying a document selection

Committing a selection collapses the browser's own range, and the viewer paints
the selection itself (see "The pending selection highlight" above), so a plain Cmd/Ctrl+C would copy nothing. The document-level
`copy` handler in `App.tsx` restores it:

- `getCopySelectionFallbackText` (`src/lib/copy-selection.ts`) decides whether to
  override. It stands down outside the rendered view, when a real native selection
  still exists, and inside editable elements. The one exception is the comment
  composer: with quick comment on, the textarea takes focus the instant a selection
  is made, so a collapsed caret there still copies the document selection. Text
  selected inside the composer keeps the native copy.
- `buildRangeHtml` (`src/lib/copy-selection-html.ts`) supplies the `text/html`
  flavor. `resolveSelection` calls it at selection time and stores the result on
  `SelectionInfo.html`, before the repaint destroys the range, so the rich flavor
  does not depend on the highlight painting (or painting correctly). It clones the
  range after widening each boundary through ancestors the selection sits flush
  against, so a tight `<a>` or heading wrapper is not flattened; the walk only
  climbs content elements (`CONTENT_WRAPPERS`), never layout wrappers like the doc
  sheet, whose classes have no business on the clipboard. It then unwraps the app's
  own highlight marks, strips viewer chrome, and re-wraps the leading run of loose
  `<li>`s in their list (only the leading run, so a selection that runs out of a
  list keeps the blocks after it).

  Numbering is per level, not per list-pair. `collectListLevels` walks every
  list the range's start sits inside, outermost first, pairing each with the
  item at that list's own level, and each level gets its own `start` via
  `restoreOrderedStart` (whose offset comes structurally from that item, not
  from matching item text). Modelling this as a fixed outer/inner pair looks
  sufficient and is not: nesting is arbitrarily deep, and any list between the
  two ends up silently renumbered from 1. Separately, `owningList` picks the
  list whose items are the fragment's _top-level_ nodes, which is the one
  `wrapLooseListItems` may have to rebuild because the list element itself was
  never inside the range.

  Tables get the mirror-image treatment: `rebuildTableWrapper` restores the
  `<table>` around rows or cells left at the fragment's top level by a partial
  selection, since the HTML fragment parser drops stray `<tr>`/`<td>` and
  foster-parents their text. `unwrapSingleCell` then undoes it for a selection
  that lives inside one cell, which is a text selection rather than a table
  one: copying a value out of a config table should paste the value, not a 1x1
  table.

  Locating a source list's counterpart inside the clone is not derivable by
  search (nesting, partial ancestors and dropped leading siblings all move it),
  so `buildRangeHtml` tags the source elements with `CLONE_MARK` for the
  duration of `cloneContents` and strips the attribute from both the live
  document (in a `finally`) and the clone before serializing. This is the one
  place the helper touches the live DOM; it is synchronous, and a test asserts
  the source document is byte-identical afterwards.

Both flavors go on the clipboard, so pasting into a rich-text editor keeps
headings, bold, links, tables, and list structure.

A copy the viewer does not own still goes through the app when it would expose
source offsets (#103). When `getCopySelectionFallbackText` returns null but a
live native selection touches rendered markdown (`.prose`: the rendered diff
overlay, or a pending touch or pen selection that was never painted; a
selection that runs out of it, like Cmd+A, is serialized against its common
ancestor),
`buildNativeCopyFlavors` writes `text/plain` from the selection and `text/html`
through `buildRangeHtml`, which strips `data-src-*`. Left to the browser, its
own `text/html` would carry every block's offsets. Text selected in a field,
the raw view, and anything that touches no `.prose` keep the native copy. If
serializing fails, the app still owns the copy and writes only the plain text,
so the offsets never leak by fallback.

#### Touch and pen selections

Selections made by touch or pen route through a pending flow instead of the
mouseup path (`useSelection.ts`): touch selection never fires `mouseup`, and
native selection-handle drags emit no pointer events the page can see, so
nothing auto-opens; a timer cannot distinguish "paused to think" from "done
adjusting". The modality is decided per gesture via the last `pointerdown`'s
`pointerType` (not per device), so hybrid devices get mouse-immediate and
touch-deferred behavior side by side.

There is one comment surface for both modalities. `App.tsx` renders a single
`CommentForm` for `selection ?? pendingSelection`, so a touch selection shows
the same collapsed pill (Comment plus the quick templates) that a mouse
selection does. `CommentForm`'s `handleExpand` and `handlePillTemplate` both
call `onLock` first, and `onLock` commits the pending selection, so engaging
with the pill by any route promotes it. That is what keeps the two modalities
identical by construction rather than by two components kept in sync: an
earlier revision had a separate touch-only button, which drifted into a
different affordance (no templates) and cost touch users an extra tap.

The commit reads the stored `SelectionInfo` snapshot, so it survives the tap
collapsing the native selection. `selectionchange` is debounced 150ms purely to
coalesce handle-drag event streams; it gates nothing user-visible. The pill's
scroll-follow coalesces into one measurement per animation frame, because touch
scrolling outpaces the compositor and measuring per event reads as jitter.

The anchor drag handles (`DragHandles.tsx`, `useDragHandles.ts`) run on pointer
events for the same reason. Their `pointerdown` stops propagating, and that is a
reasoned choice rather than a measured one: `useSelection`'s document listener
bumps a gesture epoch that invalidates any in-flight selection timer, and a
press on a handle is not a new selection gesture. A review argued for letting it
through, because the same listener names `[data-drag-handle]` in its
preserved-selection selector; that concern is filed and unresolved. Both
arrangements pass 20 consecutive runs of the heaviest insertion spec. They were mouse-only, and reacted to a tap because
iOS synthesises a `mousedown`, so the handle highlighted and the drag appeared
to start and then received no `mousemove` for the rest of the gesture: dead on a
tablet, with nothing on screen to say so. Three things make the conversion work
and each is easy to leave out. `setPointerCapture` on the handle keeps the drag
alive once the pointer leaves it; `touch-action: none` in `.drag-handle` stops
the browser claiming the gesture for scrolling before the page sees a move; and
`pointercancel` ends a drag the system took away, which touch fires and a mouse
effectively never does. Every ending runs one `detach`, because four
copies of the teardown is how the fifth one gets forgotten, and there are five:
released, cancelled, Escape, unmounted, and capture lost. That last one is not
`pointercancel`. Removing the captured element fires `lostpointercapture`
instead and pointer events keep arriving at the document, so deleting or
resolving the comment mid-drag, or switching to the raw or diff view, left the
drag live and committed an anchor edit for something that was gone.

**A pointer past the text counts as its nearest edge (#60).** `applyMoveAt`
used to drop any move whose caret fell outside the prose container, so a drag
that jumped into the page margin in one step (a fast flick, which the browser
can coalesce into a single move) moved the anchor nowhere, and even a slow drag
stopped at its last in-text sample. It now clamps the point into the part of
the container actually on screen (its box, intersected with its scrolling pane
and the window, since a long document runs past the pane, the tab strip sits
above it and the review band below it) and looks up the caret again: beside a line means that
line's start or end, past the top or bottom of the pane the first or last
visible line.

**The handles take no hits during a drag.** A handle follows its end of the
anchor, so its pad (12px of text on either side) is always under the pointer,
and the caret lookup found the handle there instead of a letter and dropped the
move. A slow drag went in jumps of two or three letters and could not come back
to the letter it began on. `body.anchor-dragging .drag-handle` has
`pointer-events: none`; the moves are heard on the document. "a slow drag takes
in each letter" in `e2e/drag-regression.spec.ts` pins it.

A second finger cannot start a competing drag: the handle refuses a
non-`isPrimary` pointer and the hook refuses to begin while one is in flight.
Either alone is enough today, which is why `e2e/touch-drag-handles.spec.ts`
asserts the behaviour rather than either mechanism. The `pointerId` recorded at
the start filters moves for a drag already running; on its own it never stopped
a second one beginning. Moves are NOT coalesced onto an animation frame, though each
runs two text walks, an `innerHTML` serialize, an unwrap-and-rewrap of the whole
prose subtree and a forced layout, and touch delivers them faster than the
display. The pipeline moves an anchor only when it walks: a 300px drag in five
steps extends it and the same drag in one step leaves it untouched, so applying
only the last position of a frame moves it nowhere. Batching briefly shipped and
turned an existing spec red on CI, where a loaded runner starved the frame and
collapsed the steps into one jump. `e2e/touch-drag-handles.spec.ts` starves
frames deliberately to keep that from coming back; anything that batches these
has to preserve the intermediate positions.

`e2e/touch-drag-handles.spec.ts` drives this through CDP
`Input.dispatchTouchEvent`, not dispatched DOM events: #33 established that
synthetic-pointer tests here pass even with the touch handlers deleted.

The explorer divider and the mermaid fullscreen panel splitter
(`useResizablePanel.ts`, both consumed as `onResizeStart(panel)`, a function
that returns the actual pointerdown handler) had the identical mouse-only
pattern and the identical silent-dead-end failure on a tablet; #59 converted
them the same way. `setPointerCapture` runs only after the in-flight guard and
primary-pointer check pass, and inside a `try`, for the same reason DragHandles
takes it there. A release saves the width; `pointercancel` and
`lostpointercapture` put it back where the drag began (`revertAndEnd`), since a
gesture the system took away was not a choice, and both share one `endDrag`.
There is no Escape path, unlike the anchor handles. `pointerdown` is cancelled
for every pointer type, which is also what keeps focus in a field being edited
when a mouse grabs a divider. `.resize-divider` has `z-index: 10`: the pane
after it paints later in tree order and otherwise covered the divider's own
line and right-hand pad, so only the left half was grabbable (a bug before
#59 too). The hit target is `.resize-hit`, a pad around the 1px line: 9px for
a mouse, 25px on a touch-first device (`@media (pointer: coarse)`, matching
`.drag-handle`'s -12px inset for WCAG 2.5.8). The wide pad is touch-only
because a full-height 25px strip would take the explorer's scrollbar edge and
clicks near the seam from a mouse; the accepted cost is that a hybrid
touchscreen laptop reports its trackpad as primary, so a finger there gets
9px. The spec pins both widths, the line hit, focus, and the revert. `e2e/touch-resize-handles.spec.ts`
covers both dividers the same way `e2e/touch-drag-handles.spec.ts` covers the
anchor handles: real CDP touch input, a cancelled drag, and a mouse regression
check.

### Comments rail

The single comment surface for the rendered view: a fixed-width column at the
right edge of the document page, inside the same width-managed page unit as
the prose column (`src/lib/page-geometry.ts`, `CommentsRail.tsx`). Two
densities, Anchored and List, chosen in the comments button's menu and
persisted per-user (see below).

The comments button (`CommentsButton.tsx`, `[data-comments-button]`) in the tab
strip is a split button. The bubble ("Toggle comments rail (Cmd+\)",
`aria-pressed` while the rail draws something or the drawer is open) shows or
hides the rail, or the drawer where the rail cannot fit, and carries the open
count. The chevron (`[data-rail-actions]`, "Comment options") opens a menu:
**Layout** with Anchored and List as `menuitemradio` items (`[data-rail-density]`,
left out where the rail cannot show), previous/next comment (`[data-rail-prev]`,
`[data-rail-next]`, wired to the same `handleJumpToPrev` / `handleJumpToNext` as
the `P`/`N` shortcuts it names; disabled with no comments), then, while the file
has any, **Removed comments...** with their count (see "Removed comments"), then,
while it has comments or unsent drafts, the bulk actions: **Resolve all open** (resolve
workflow on, open comments exist), **Clear resolved** (resolved comments exist,
in either mode), and **Delete all comments...** (behind a `ConfirmDialog`, which
closes itself if the comments and drafts disappear underneath it). Delete all,
from here, the List footer or the palette, also deletes the file's drafts and
closes the open comment box (`handleDeleteAll`: `draftSession.discardAll`, then
`handleBulkDelete` only when the file has comments, so a drafts-only file is not
written). Drafts still loading from disk go too, as they arrive
(`removeUnloaded` in the draft store). Every entry point counts the draft typed in the open box
(`draftSession.draftCount`; the List surface takes it as `fileDraftCount`), and
the confirm says "all comments and drafts" when there are drafts. Each confirm
closes itself when the file changes under it or nothing is left to delete. Like
the rest of Delete all, the drafts have no Undo. These duplicate `CommentListSurface`'s
footer buttons on purpose: the footer only exists in List density and the
drawer, so the menu is the one route that works in Anchored density too.
Picking a layout also brings the rail up.

**An empty Anchored rail answers the toggle.** With Anchored density and no open
comments the rail has no cards and its gutter collapses (see Page geometry), so
toggling the pane would change nothing on screen. Instead the bubble (or picking
Anchored) sets `emptyRailRequested`, which reserves the gutter and shows a "No
comments yet" note (`[data-rail-empty]`); a second press puts it away. The
request drops on a file switch and once a card exists. The bubble reads pressed
only while the rail draws something, so on a comment-free file it starts off.

**Deleting a comment or a reply can be undone.** Every single-delete route (the
card's trash icon, the `D` key, the command palette, the highlight's and card's
context menus) goes through `handleDelete` / `handleDeleteReply` in
`useComments.ts`, which still write straight to disk with no confirm and then
toast "Comment deleted." or "Reply deleted." with an **Undo** action (the toast
lasts 5 seconds). Undo restores the whole pre-delete document, so it runs only
when nothing else has touched the file since: the same file must still be the
active one and the raw markdown must still equal what the delete wrote
(`rawMarkdownRef`, read at undo time). A restore toasts "Comment restored." or
"Reply restored.", and undoing a comment also brings it back into view with
`requestCommentFocus(id, 'jump')`, the request "Jump to agent question" makes.
If the markdown moved on (an agent edit, another comment action), nothing is
written, the delete is used up, and an error toast says "Couldn't undo. The
file changed after the delete." The toast's Undo clicked from another file (a
tab switch within its 5 seconds) says "Couldn't undo. The delete was in another
file." and keeps the delete for later. A delete that removed nothing (an id
that no longer exists) shows no toast and offers no undo.

**`Cmd+Z` undoes what the last Undo toast offered, after the toast is gone
too.** Deletes and diff resets (see Diff view) share one level of undo,
`useUndoSlot`: each one hands the slot an `UndoEntry` (`kind`, `what`,
`filePath`, `run`, and for a delete `isCurrent`) as it shows its toast, and the newest replaces the last, so `Cmd+Z`
(`Ctrl+Z`) always does what the last Undo button would have. The palette lists
the same entry as **Undo delete** / **Undo diff reset** (General section). The
toast's button, the key, and the palette all call the entry's `run`, which uses
itself up through `take`, so the toast's Undo does nothing after `Cmd+Z`
already ran it. Undo is per file, as in an editor: while another file is open,
`Cmd+Z` falls through (`undoLast` returns false) and the palette entry is
hidden, and both come back with the file. On its own file `Cmd+Z` always
answers, with the entry's error toast if the file or diff moved on, and the
palette lists the entry whenever the slot holds one for the open file, so
running a stale one says why. The key sits below the shortcut handler's input
check, so a text field, the reply composer, and inline editing keep their
native undo, and it does nothing under a dialog (settings, the shortcuts
panel, the file opener, any `ConfirmDialog`), where a restored comment would
come back behind it. The bulk **Delete all** flow keeps its
`ConfirmDialog` and has no Undo. Each `showToast` call gets a fresh `id` that
`Toast` keys its timers on, so a second delete in a row (same "Comment
deleted." text) gets its own 5 seconds and isn't hidden by the first toast's
fade-out. Any toast with an action (Undo, View diff) shows a thin countdown bar, inset on a
faint track in its own strip at the bottom (flush with the edge it read as a border), that
runs down over those 5 seconds, so it is clear the toast closes on
its own; a toast with nothing to act on has none. Pointing at a toast, or focusing a
control inside it, pauses both the bar and the dismiss clock, and leaving resumes with
the time that was left. With reduced motion the bar stays full and the clock still runs
(`.toast-countdown` in `index.css`).

Tab badges count user and agent-initiated comments alike (`tabCommentCounts`
in App). A resolved comment is out of the tab badge, the Send set
(`commentIdsByFile`, which feeds the Review banner), `commentCount` and `N`/`P`
navigation in either mode. A tab with resolved comments draws a check in the
resolved green (`ResolvedMark` in `TabBar.tsx`, from `resolvedCommentCounts`,
user comments only; same in the tab strip and the overflow tab list), beside the
open count when there is one (#160). It is a check rather than a number because
a number on a tab reads as work left, and it shows next to an open count so a
file with both still turns up when scanning for resolved comments. The count is
in its tooltip ("N resolved") and in hidden text for the tab's accessible name;
the SVG is `aria-hidden`. Its ink, `--theme-success-text`, is held to 3:1 on
the active, inactive and hovered tab of every theme by `theme-contrast.test.ts`,
which is why Light, Sepia and Solarized carry a darker success green. Resolve
mode off still meets resolved markers: a file resolved in an earlier
resolve-mode session, a session an agent started with `enableResolve: true`, a
collaborator's file, or a hand edit. Every surface shows those as resolved too
(the highlight's faint trace, the card's Resolved pill and muted style with no
reply field, the List view's Open/Resolved split), so no reply field is
offered that Send would never carry (#159). **Reopen** works in both modes
(card, context menus, palette, `U`), so a reader with the workflow off can push
back on a thread an agent closed; **Resolve** and the bulk resolve actions stay
resolve-mode only. A resolved agent question is out of the agent count in both
modes, since "Awaiting your reply" only surfaces open ones. The handoff button keeps the sendable-only map. Inline code in prose
renders neutral (`--theme-text` on `--theme-bg-inset`), never the crimson
accent:

- **Anchored** (default): cards align to their document anchors. Cards are
  compact by default (anchor text, comment preview, reply summary); the active
  card (selected by clicking its highlight or the card itself) expands to the
  full thread view with its actions and a reply field; an unselected card has
  none. A compact card's replies collapse to a clickable disclosure line naming
  who replied ("2 replies from Claude and Dennis",
  `data-testid="reply-summary"`); clicking it activates the card, which is what
  expands the thread. Replies that arrived from outside the
  app since the reader last opened that card are tracked per file path by
  `useUnreadReplies` (session-only, never persisted) and fed in as
  `unreadReplyIds`; when a card has any, the line counts and attributes only
  those, reading "1 new reply from Claude" in the accent color with
  `data-unread="true"`. The line names at most two authors and counts the rest
  ("3 replies from Claude, Dennis +1"); the author marks come from the same cap,
  so every mark belongs to a name on the line. A mark (`AuthorMark.tsx`) is a dot
  for a person and a small robot for an agent, both in the author's color
  (see "Author colors"), on comment bylines, reply bylines and this line. Shape
  carries the role and color only tells authors apart. Only mdr's stamps count
  (`agentInitiated` on a comment, `agent` on a reply), never the name, so an entry
  with no stamp shows the dot. The summary line has one mark per name, so it shows
  the robot only when every reply it counts under that name is stamped as an agent's. All three paths that take content
  from disk mark arriving replies, through `applyExternalContent` in App, which
  `installFromDisk` calls whenever the sync store puts disk text into a tab
  (active or background, a watcher frame, a read on reconnect or focus, an
  explicit reload). None of them mark anything while a tab's first fetch is
  still in flight, since with no prior content to diff against the file's
  whole reply history would look new. Stamping a reply changes the content,
  so it is written back through `scheduleBackfillWrite`: a derived edit
  (`saveFileAt(..., { derived: true })`), which waits 2s so an agent can
  finish a batch and never counts as the reader's own. A derived edit is
  never the cause of a conflict: when the agent writes again meanwhile, the
  new text replaces it like any disk change and is stamped in turn. Activating a comment marks its replies read, in
  either density. Only anchored density surfaces the unread state, because
  it is the only one that hides reply text; List density renders every reply
  in full but does not clear the marks by itself, so a reply read there stays
  marked until the reader opens that comment. A connector line runs
  from the anchor to the active (or hovered) card along the rail's left edge.
  Cards never overlap: they resolve top-down in document order (by line, the
  anchor's top rounded to a whole pixel, then by the left edge of where the
  anchor starts on that line, `anchorLeft`, measured with the top by
  `measureAnchorPositionsWithin`; full ties keep list order), and the
  active card gets priority to sit at its anchor, compressing cards above it
  upward when needed, capped at `MAX_LIFT` (96px) above each card's own
  anchor (`src/lib/margin-layout.ts`); past the cap the active card shifts
  down by the residual instead of lifting other cards further. While the
  comment box is open in the margin its slot takes the pin instead, without
  the cap; cards before it that cannot fit above it push it down rather than
  going below it (see Comment box in the margin). Comments
  whose anchor text can't be found in the document (orphans) stack in a
  block at the top of the rail, above the
  anchored cards.

  **Reveal gate.** A card only becomes visible (`placed` in
  `AnchoredCards`, `CommentsRail.tsx`) once its height is measured AND its
  anchor is settled one of three ways: painted (`layout.anchorTops`),
  confirmed missing from the document text (`missingAnchors`, from
  `detectMissingAnchors`), or confirmed unpainted by the highlight pass
  itself (`unpaintedAnchors`). A card that is measured but has none of the
  three is held back rather than shown at its 0px orphan-stack position,
  which would otherwise jump once the real anchor resolves — three
  timing-based fixes for that shipped and broke before this gate. The third
  set exists because the first two can both miss: an anchor can be present
  in the file (so `missingAnchors` calls it attached) and still absent from
  the render (so no mark ever paints to satisfy `anchorTops`) — a dropped
  HTML comment is the common case (#99). `MarkdownViewer`'s highlight pass
  tracks this directly: `wrapText` (in `MarkdownViewer.tsx`) returns whether
  it actually painted a mark or handed a match to an SVG label, and the pass
  collects the ids of OPEN comments (not resolved-only traces, which have no
  margin card to withhold) whose group came back false. It reports that set
  through `onHighlightsPainted(unpaintedIds)`, except when a Mermaid diagram
  in the container has no SVG yet — that diagram's labels cannot match
  anything, so the pass is not authoritative and reports `null` instead of a
  partial set; App's `handleHighlightsPainted` keeps the previous
  `unpaintedAnchors` value in that case rather than clearing it. Only a
  diagram source `extractMermaidSources` (`src/hooks/useMermaidRenderer.ts`)
  actually recognizes counts as "loading" for this purpose — a fence outside
  its shape (nested in a blockquote or list item, `~~~` fenced, four
  backticks, trailing text after "mermaid", unclosed) renders as a plain code
  block and never gets a `mermaidSvgMap` entry, so waiting on it would freeze
  every report at `null` forever. `unpaintedAnchors` only means anything while
  `MarkdownViewer`'s own pass is what is painting the document: App zeroes it
  out (and resets the underlying state) whenever raw view or the diff overlay
  is showing instead, since neither calls `onHighlightsPainted` and a stale
  set would otherwise file a comment raw view can plainly show under "Needs
  re-anchoring".

  A card revealed through `unpaintedAnchors` gets its own `anchorHidden`
  treatment, not `anchorMissing`: a quiet, neutral "Not shown" badge
  (`ThreadCard`/`CommentCard`, same muted token as "Re-anchored") rather than
  the red "Changed" badge, because nothing about the anchor is wrong, the
  render just does not show it right now. `missingAnchors` and
  `unpaintedAnchors` are mutually exclusive by construction at the call site:
  a genuinely missing anchor always wins the louder `anchorMissing` treatment.
  List density's "Needs re-anchoring" bucket (`CommentListSurface.tsx`) does
  NOT include `unpaintedAnchors` comments — there is nothing to re-anchor —
  they render with the ordinary anchored comments, carrying the "Not shown"
  badge instead. Resolved comments get no card in this density (App's
  `marginComments` filters them out); their thread lives in List density's /
  the drawer's Resolved filter. Their anchor still paints a faint dotted
  underline in the prose (`mark.comment-highlight-resolved`) so a passage that
  was discussed keeps a trace, and clicking that trace opens the single-thread
  `CommentPopover` — the same surface used when the rail is hidden — because
  `railCanShowThread` reports that Anchored density has nowhere to put it. A
  highlight group paints the resolved treatment only when every comment in it
  is resolved; one open comment on the same anchor keeps the full highlight,
  and the settled ids stay out of that mark's `data-comment-ids` entirely. The
  consequence is worth knowing: a resolved comment sharing an anchor with an
  open one gets no trace, no density tick, and no scroll target, and is
  reachable only from List density / the drawer.
  The trace is suppressed inside Mermaid blocks, where a CSS `text-decoration`
  on a `<mark>` stops foreignObject labels from wrapping; the post-render pass
  in `MarkdownViewer` strips the resolved classes and the `data-comment-ids`
  from those marks, so a diagram label is not left invisibly clickable. (The
  fullscreen diagram modal does not share that strip and still paints resolved
  labels as live.) Because the marks now exist, resolved comments also reach
  the density strip as green `resolved` ticks (`useCommentTicks`), which they
  never could before. A tick click routes through the same surface decision as
  a highlight click (`revealCommentThread`), so it opens the popover rather
  than activating a comment the rail will not draw. Right-clicking a trace
  omits Edit and Reply, matching the card surfaces, which hide both while a
  thread is settled; Jump to Sidebar calls `ensureCommentSurface(commentId)`,
  which falls back to the drawer when the rail would draw no card for that
  comment (and closes the popover on the way, so the two never stack).
  Anchors that OVERLAP without matching land in separate highlight groups, so
  the same-anchor rule above does not cover them: `wrapText` walks into marks
  that are already painted, which nests the shorter anchor inside the longer
  one. `markToAct` in `MarkdownViewer` resolves clicks and right-clicks to the
  nearest OPEN ancestor mark rather than to the innermost one, so a live
  highlight keeps its own clicks; a trace entirely enclosed by one is visible
  but not clickable, and is reachable from List density / the drawer. Drag
  handles can be dragged straight across a trace: `useDragHandles` excludes
  `.comment-highlight-resolved` from the "don't drag into another comment's
  mark" guard, since overlapping a settled anchor is what resizing did for as
  long as resolved comments painted nothing.
  Geometry comes from `useMarginLayout`; card and connector position changes
  animate over 150ms via `.margin-note-pos`, disabled under
  `prefers-reduced-motion`, for the commit where the comment box's slot
  changes (`.margin-notes-instant`), and for card tops while the box is open
  in the margin (`.margin-notes-still`).

- **List**: a pinned instance of `CommentListSurface`, a column inside the page
  that runs to the page's right edge behind a single left divider (no card of
  its own) and covers the scroller's visible height (pulled up over the
  scroller's top padding, which is why the page's `.doc-sheet` clips sideways
  only: `overflow: clip visible` in index.css), with full search, status
  filter (All / Open / Resolved; with the resolve workflow off, only while the
  file has a resolved comment), sort, and bulk actions. Filters and search
  share a single header row (search input placeholder is "Search"). The same
  component backs the comments drawer (below), so behavior is identical in
  both places.

  After the comments, whatever the filter and search show, and under the empty
  state too, comes **Elsewhere in this review** (#504, `ElsewhereInReview.tsx`):
  the other files of the review the open file is in (the one the review row
  shows, when the file is in several), each with its open comments, an agent's
  included, as its tab badge counts them. A file with none is left out, one
  still opening is left out until it is read, and one with no tab says "Tab
  closed", since it may have some this page cannot see. Files of the same name
  carry the folder that tells them apart, as tabs do. A click goes to the first
  open comment there, in the order of the text: the document scrolls to it, it is
  the current one, and its card takes the focus (`jumpOnceLoaded` with
  `firstOpen`). A closed file is opened first, a file coming out of the diff is
  waited for, and one Back returns, since the scroll belongs to the same jump
  (`commentJumpKindRef`). There is nothing for the open tabs that are not in the review, whose
  badges say it, and nothing in Anchored density, where a card stands beside its
  text and one of another file has no place.

**Geometry and thresholds** (`src/lib/page-geometry.ts`): `PAD_L` 48,
`COL_MAX` 672, `COL_MIN` 480, `GAP` 56 (rail-to-column gutter), `RAIL` 280,
`PAD_R` 24. The prose column shrinks continuously from `COL_MAX` down to
`COL_MIN` before the rail gives up; showing the rail needs at least 888px of
content width (`COL_MIN + GAP + RAIL + PAD_R + PAD_L`). The page's overall
width caps at 1080px with the rail shown (`PAD_L + COL_MAX + GAP + RAIL +
PAD_R`) and 768px without it (`PAD_L + COL_MAX + PAD_L`).

**Persistence**: `railDensity` and `sidebarVisible` (the user's rail-visibility
preference; the key name predates the rail and is unchanged for backward
compatibility with existing `localStorage`) live in the `md-redline-pane-layout`
key alongside the rest of the pane layout state.

**When the rail can't show**, meaning raw view, an active diff overlay, a
rendered view narrower than the 888px threshold, the user has hidden it, or
focus mode is active, two fallback surfaces take over (there is deliberately
ONE entry point for comments: the tab strip's comments toggle / `Cmd+\`, which
opens the rail where it fits and the drawer everywhere else):

- **Comments drawer** (`CommentsDrawer.tsx`, `data-comments-drawer`): a
  right-side overlay hosting `CommentListSurface`, opened by the tab strip's
  comments toggle or `Cmd+\` when the rail can't fit. Closes automatically
  once the rail becomes available again, so the two surfaces never show at
  once. (An earlier bottom-right FAB duplicated this entry point and was
  removed.)
- **Comment popover** (`CommentPopover.tsx`, `data-comment-popover`): a
  single-thread surface positioned under the clicked highlight, page-relative
  so it scrolls with the text. Opens when a highlight, a resolved anchor's
  trace, or a density tick is clicked (or a new comment created) and the rail
  is not drawing that thread; the drawer's own focus-forwarding takes priority
  when the drawer is already open. The gate is `railCanShowThread(id)`, not
  `railShown`: in Anchored density a resolved comment has no card however wide
  the window is, so its popover opens and stays open with the rail up. Closes
  on Escape, an outside click, the rail gaining that card (reopening the
  comment, or switching to List density), `ensureCommentSurface` handing the
  thread to the drawer instead, the view leaving rendered mode, or the active
  file changing.

Every comment focus request (jump-to-next/prev, agent-ask navigation, toast
actions, palette commands) is guaranteed to reach one of these surfaces, rail,
drawer, or popover: never a dead click. Each request carries an origin
(`CommentFocusOrigin` in `useComments.ts`): `'creation'`, `'jump'` (the
default set by `requestCommentFocus`), `'highlight'` for the requests a click
on a highlight, a trace, or a density tick sends into List density, or
`'reveal'` when `ensureCommentSurface` opened a surface to hold the card. In
Anchored density a `'creation'` request (a just-added comment, from
`handleAddComment` in `useComments.ts`) is consumed without activating the
card, so the anchored stack stays put instead of pinning and shoving cards
around the new comment; jump-to-ask, palette jumps, and the review banner's
View action all use the `'jump'` origin and still activate and scroll to the
card. Creating a comment while the rail is hidden still opens the popover
regardless of origin.

Origin also decides whether the card takes DOM focus. `'highlight'` scrolls the
card into view and stops there: a click in the prose means "show me this", the
card is already beside the text, and moving focus out of the document would
send the next space or PageDown to the rail and lift a screen reader out of the
passage. Every other origin names the card deliberately, so the List surface
focuses it (`ThreadCard` carries `tabIndex={-1}` for exactly this).

**`Cmd+\`** toggles the rail where it fits in the current rendered view;
otherwise it toggles the drawer, since that's the only comment surface left.
This check only looks at width/view-mode (`geometry.railFits`), not whether
the rail is currently allowed to show. So in focus mode on a narrow window,
`Cmd+\` opens the drawer instead of exiting focus mode (see Focus mode below).

**Filter auto-widen**: activating a comment (via highlight click, jump
navigation, or an agent-ask notification) that List density's / the drawer's
current status filter or search query would otherwise hide clears whichever
one is hiding it, so the newly active comment's card is visible. Implemented
once in `CommentListSurface`, shared by both surfaces.

#### Needs re-anchoring

When a comment's anchor text can no longer be found in the document (e.g. after an
agent rewrites the surrounding paragraph), the comment becomes an **orphan**. In
List density and the drawer, orphans appear in a dedicated "Needs re-anchoring (N)"
section at the top of `CommentListSurface`, above the normal comment list; in
Anchored density they stack at the top of the rail (see above). Each card shows
the stored anchor text and surrounding context, plus a **Re-anchor to selection**
button. To re-anchor: select replacement text in the viewer, then click the
button. This calls `moveComment` under the hood and restores the comment at the
new position. When comments first become orphaned, a debounced toast fires after
500 ms: `"N comment(s) lost their anchor. See "Needs re-anchoring" in Comments."`

#### Anchor recovery after a rewrite

A comment only reaches "Needs re-anchoring" once **recovery** has failed. A
marker is written immediately before the text it anchors to, so when an edit
rewrites that text but leaves the marker in place, the marker's own position
still points at whatever replaced it. `parseComments` uses that: for any comment
whose `anchor` no longer resolves, it sets `anchorStale: true` and calls
`recoverAnchorAtOffset`, which takes the first line following the marker,
strips leading scaffolding (heading hashes, bullets, blockquote arrows,
ordered-list numbering, table pipes) and inline formatting (with the emphasis
and code spans the whole document pairs, #198, #201), and returns it as
`recoveredAnchor` (8 to 120 chars, truncated back to a word boundary). Both
fields are parse-time only and stripped by `serializeComment`.

The old words may still be somewhere else in the document, and a comment on text
that was rewritten must not jump there (#350). `parseComments` looks for the
anchor where the marker is first: in its own lines (`linesAtMarker`: the
paragraph, heading, list item or table row), or, for a marker in front of a
top-level block, in that block and the one before (`blocksAtMarker`; an agent may
write one under its text, or above a heading whose section holds the words). Only when it
is not there does `whereWordsAre` judge the copies elsewhere. One is followed
as the same text, moved, when it shares 30 letters and digits with the comment's
own words and stored context (`SAME_TEXT`), unless the context still stands
around the marker with other words in the middle: those replaced the comment's
own, however alike the sections are (with context on one side only, at least as
much of it as around any copy). Otherwise the comment is `anchorStale` with
`anchorElsewhere: true`, also parse-time only: it recovers from its marker as
below, and with nothing to recover it is missing (`detectMissingAnchors`) and
neither view paints it (`hasNoPlace` in `src/types.ts`). Its `cleanOffset` is the
marker's own place, so `carryCommentWork` can still tell whether someone moved
it. Words copied with their marker have the same id twice; the id is missing only
when neither copy has its words. Placement puts a marker in front of its words
and stores what is around them, so a copy before the marker counts as there only
with that context around it, or when the comment has none. Not told apart: a copy
further on in the marker's own lines, and, for a comment with no stored context,
one before the marker there or in the block before, or one of 30 letters or more
anywhere.

Which copy the comment is on is settled here too, as `wordsAt` (parse-time only):
where its words start in the clean markdown. Both views go by it, so they show a
comment on the same copy (#543). It is the copy right behind the marker, whatever
became of the text around it; else, of those where the marker is, or else of those
the words may have moved to, the one with most of the stored context, then the
nearest. A marker in front of a block that holds code stands for words in the code
(#136), and one on its own line behind the frontmatter may be for a value in it.
`cleanOffset` stays the marker's place, and only that says whether the editor may
write a commented word's edit back to the stored anchor (`anchorSync`): where the
words are can be the parser's best guess. `orderCommentsByAnchor` goes by `wordsAt`.
It is missing when the parser can't tell: a diagram's labels, words that are gone,
and recovered text.

Five guards keep recovery from attaching a comment to text that is not its own,
each of which produced a wrong anchor before it existed:

- **Relocated markers are not recoverable.** `insertComment` moves a marker out
  of every container that cannot hold one (see "Protected containers"), which
  is precisely the case where it no longer sits before its anchor. Fenced
  blocks and HTML comments are refused by `NON_PROSE_LINE`, since a fence
  delimiter and `<!--` are never visible text. Frontmatter needs its own check:
  it is the one container the marker TRAILS (frontmatter is recognized only at
  offset 0, so there is nowhere above it to go), so the marker parks on the
  closing fence with its anchor behind it and the document's first heading
  ahead. `parseComments` refuses recovery for a marker sitting at the
  frontmatter's end offset, or a comment on a `status:` field silently
  re-points at the page title.

- **The marker's own offset, never `cleanOffset`.** The fuzzy re-match runs
  first and may have moved `cleanOffset` to a guess; its `contextAfter`-only
  fallback rewinds by the OLD anchor's length, which a rewrite is precisely
  what invalidates. Following it lands mid-word in the preceding paragraph.
  `parseComments` keeps the marker positions in a separate map for this.
- **A newline budget.** 0 for a standalone marker (whose own trailing newline
  is stripped, leaving the next line flush against its offset) and 1 for an
  inline marker ending its line. Crossing a blank line means the block is gone
  rather than rewritten, so the comment orphans instead of re-pointing at an
  unrelated later section.
- **Validation through `anchorResolves`.** A candidate that cannot be located
  is worse than none: it suppresses the orphan badge while the viewer
  highlights nothing.
- **Source-only text is refused outright** (`NON_PROSE_LINE`, `HTML_ENTITY`,
  and the cell-separator check). Recovery is the only producer of anchors read
  out of SOURCE text — every other anchor comes from DOM `textContent` — and
  `anchorResolves` compares against source too, so it structurally cannot catch
  a candidate that exists in the source and never in the rendered document.
  Refused: fence delimiters and `|---|` rows (not text), HTML comments (rehype
  drops them), HTML entities (`&amp;` in source, `&` in the DOM), table rows
  (adjacent cells concatenate with NO separator in the DOM, and
  `flexibleIndexOf` requires whitespace between parts, so no readable
  extraction can match), and footnote definitions (rendered into a separate
  Footnotes section). Pipes inside inline code are left alone, since a union
  type is text the reader sees.
- **Live anchors are off limits.** A candidate equal to another comment's
  still-resolving anchor belongs to that comment. Comments clustered on the
  same rewritten block are unaffected, since none of their anchors resolves.

Recovery is what keeps an agent's document restructure from detaching the whole
review at once. It is never silent: the card badges **Re-anchored** in a quiet
style and its `title` carries the original anchor, and `MarkdownViewer`
highlights `recoveredAnchor ?? anchor` so the comment keeps a mark in the
document. A comment with a `recoveredAnchor` is deliberately **not** in
`detectMissingAnchors` — it is attached, just not where it was written. Only a
marker with nothing usable after it (end of file, blank lines, another marker)
stays a true orphan.

`detectMissingAnchors` takes an options bag: `{ includeResolved }` (default
`false`). The rail leaves resolved comments out, since the reviewer cannot act
on them; the card reads `comment.anchorStale` directly and the eval scorer
passes `includeResolved: true` — an agent that
rewrites the document while resolving comments detaches resolved anchors just
as thoroughly, and exempting them reports all-clear on a review whose history
no longer points anywhere. A resolved comment with a stale, unrecovered anchor
gets the quiet **Changed** badge rather than the red one.

Orphan detection is a separate matcher from the viewer's: `detectMissingAnchors`
(`comment-parser.ts`) searches the markdown **source**, where an anchor captured
from rendered text meets syntax the reader never sees. `partsAppearContiguously`
therefore allows structural markdown between anchor words (cell pipes and the
`|:---|` delimiter row, list bullets, blockquote arrows, heading hashes). It
tries a whitespace-only gap first, so an anchor whose own words are punctuation
(a literal `-` between words) is not swallowed by the scaffolding skip. A
selection crossing a table would otherwise be flagged as an orphan the instant
it was saved, even though the viewer highlighted it correctly.

#### Anchor matching tiers

`findMatchRange` (`MarkdownViewer.tsx`) locates an anchor in the concatenated
visible text nodes. For a comment with `wordsAt` it looks in one block of the page
first: the one written from there, by the `data-src-*` span it carries
(`placeOnPage`, `src/lib/page-place.ts`), wherever the page puts it (a footnote
goes to the end). In that block it takes the copy as far into the page's text as the
words are into the markdown's (`copyAtPlace`, by a diff of the letters and digits of
the two), not the one the stored context points at, which an edit may have left
behind, and not by a count, since the page can have fewer words (a hidden HTML
comment) or more (a footnote's number, cells run together). A diagram draws its
labels in an order of its own, so there the stored context decides. Without
`wordsAt`, a block, or the words in it, these tiers search the whole page, in order:

1. Literal match (hint and context aware).
2. Flexible-whitespace match on the original text, hint aware via
   `findFlexibleMatch`. A cross-block anchor carries newlines that the
   concatenated text nodes do not, so this is tier 1 with the whitespace
   loosened. The walk stops at the first match past the offset hint (matches
   come out left to right, so nothing later can be closer) and is capped at
   `MAX_FLEXIBLE_PROBES`, since this tier now runs for every anchor that misses
   a literal match rather than once as a last resort.
3. Stripped-formatting match (`**bold**` → `bold`), literal then flexible, for
   each reading `stripAnchorFormatting` gives: the anchor as the renderer would
   show it, then with every `*`, `_` and `~~` that looks like formatting dropped, for
   a quote that stops inside emphasis (`**Status: draft`), then, for a quote of
   table rows, as their cells with no pipes and no delimiter row, nearest the hint.
4. Quoted blocks as the page draws them (`renderedAnchorTexts`): an anchor that
   holds a table row, a rule or an image is rendered on its own (rows cut off
   from their table get a blank head first) and its text matched with the
   whitespace loosened, nearest the hint. Edit mode stores a selection across a
   table as the source it covers, pipes and divider row included, and the page
   has only the cells' text (#471).
5. Mermaid node syntax (`E[label]` → `label`), with its own inner fallbacks.

The whole-text tiers must stay ahead of the stripped one. `stripInlineFormatting`
reads markdown source syntax, and an anchor captured from rendered text can carry
something that only looks like syntax: `1. ` opening a heading such as
`## 1. Current Strategy` parses as an ordered-list marker. Matching the stripped
variant first either anchors to "Current Strategy" and silently drops the number
from the highlight, or fails outright and reports the anchor as lost.

#### Agent questions

When the agent calls `mdr_ask`, the questions render as standard comment cards
(agent name in the author field) in whichever surface is currently active. Reply
on the card like any other comment: the reply is stored in the marker, and as
soon as every question in the ask has a reply the agent unblocks with the reply
text, no extra send step needed. The banner chip, the toast's View action, and the
palette command all jump to pending question cards, routed through the same
focus-request plumbing described above so they always land on a visible surface.
Ending the review with unanswered questions (after the confirm dialog) reports
them back to the agent as unanswered and keeps the markers as a record with
`expectsReply` cleared.

Decision markers (`mdr_critique`) are excluded from all of this: they never count
toward the pending-questions chip or fire the "has a question" toast, since a
deck has its own banner state, toast, rail cards, and tab-title count (see
Focus above). `selectAgentAsks` (`src/lib/agent-asks.ts`) selects the plain asks; a deck's
membership comes from its server ask (`deckMembership` in `src/lib/decisions.ts`).

### Density strip

A thin overview ruler (`data-density-strip`) pinned to the document panel's right
edge, with one tick (`data-tick-id`) per anchored comment at its proportional
scroll position. Ticks are 4px tall (`h-1`) and scale up on hover. Tick color
signals kind: the theme accent color for an agent's open `mdr_ask` question,
the theme success color for a resolved comment, and the standard
comment-underline color for a regular open comment. Each tick's title tooltip
is author-prefixed: `"{author}: {first 60 characters of the comment text}"`.
Clicking a tick jumps to and activates that comment's anchor, then routes the
thread through the same surface decision a highlight click makes
(`revealCommentThread`): usually the card the rail already holds, but a
popover for a resolved comment in Anchored density, where the rail draws no
card. Hidden when there are no anchored comments, in raw view, or while the
diff overlay is showing.

While the diff shows, in either view, a diff strip (`DiffStrip.tsx`,
`data-diff-strip`) takes the same place: one mark (`data-diff-mark-index`) per
change, at the change's proportional position and as tall as the change (at
least 3px per part). Marks use the diff blocks' edge colors
(`--color-diff-removed-text`, `--color-diff-added-text`), and a rewrite draws
red over green in one mark, its halves in proportion to the removed and added
parts. The title reads `Added:`, `Removed:` or `Changed:` plus the first 60
characters of the change. Clicking a mark jumps to that change
(`RenderedDiffViewHandle.goTo`, `RawViewHandle.diffGoTo`), so the diff bar's
previous/next carry on from it. Geometry comes from `useDiffMarks`
(`src/hooks/useDiffMarks.ts`), which measures the elements both views tag with
`data-diff-part` (`removed` / `added`) and `data-chunk-index`: the rendered
diff's block wrappers and the raw view's changed rows, where a run of rows of
one kind folds into one part. In the raw view the strip is passed in as
`RawView`'s `overlay` prop, since that view has no wrapper of App's to pin it to.

### Section breadcrumb

A breadcrumb pill (`data-section-breadcrumb`) floating centered at the top of
the rendered document body, outside the scroll container and no wider than the
prose column, shown once the reader scrolls past the document's first heading. It names the current section
by its full heading chain (e.g. "Requirements > Functional Requirements"),
truncating each segment past 28 characters. Each segment is a button that
jumps to that heading. Hidden in raw view and while the diff overlay is
showing, and disappears again once scrolled back above the first heading. In
edit mode the editor says whether that heading has gone by (`pastFirst`), as it
draws only the lines near the screen.
Heading jumps (outline, breadcrumb, palette) scroll their heading to
`HEADING_JUMP_OFFSET` in `App.tsx` (the 16px heading scroll margin plus the
pill's 28px and an 8px gap), so the heading lands below the pill, not under it.

### Reading position

The reader's place is kept as a block, not a pixel offset
(`src/lib/viewport-anchor.ts`): the topmost top-level block still in view,
identified by content (tag, text length, text prefix) and, for identical
blocks, by which copy it is, plus its offset from the viewport top. A Mermaid
diagram is identified by its source instead: it is a `<pre>` of source until
its SVG renders and SVG text after, with an id minted per render, so neither
its tag nor its text survives. The viewer rebuilds its subtree with innerHTML
on every edit, so no node is kept for native scroll anchoring to hold onto;
the anchor is found again by content instead, at its recorded offset clamped
to the block's current height (a reader deep in a tall diagram source lands at
the end of the shorter SVG, not past it). A reader at scrollTop 0 is not
anchored and stays at the top.

Two things use it. `MarkdownViewer` captures the anchor before a rebuild and
scrolls it back afterwards, so an edit above the reader (an agent's change, a
diagram landing, an image that refetches as the rebuild re-inserts it) leaves
them on the same text. App passes the viewer a `documentKey` (the file path),
and the viewer compares each pass with the last one that showed content:

- A document arriving (a fresh mount, a switch to another file, or the first
  pass with content after a first load) is not corrected and reads no layout
  before it is filled: App's restore owns its position, and measuring an empty
  viewer would clamp the scroller to it.
- A pass that changed the document (its HTML, or the diagrams rendered into
  it) is an edit and always corrects, whatever else changed with it: deleting
  a comment rewrites the file and clears the active comment in one commit.
- A pass that left the document alone but changed the active comment or moved
  the search (a new non-empty query, a step to another match) is a jump (the
  next-comment jump and card clicks start a smooth scroll before the commit,
  the search pass starts one) and is not corrected: the correction is an
  instant scrollTo, which would abort it. Opening or closing the find bar with
  no query is not a search move.
- Every other pass corrects, including a repaint of only the selection or the
  sent marks.
  The search pass scrolls to the active match only on a search move or an
  arrival, so an agent edit with the find bar open leaves the reader where they
  are rather than sending them back to the match. A pass that lands while a jump
  is still in flight (diagrams finishing, an agent edit) still cuts it short.
  App renders the same viewer element for every document, with or without
  diagrams, so a document's first Mermaid fence edits it rather than remounting.

`useScrollMemory` saves one position per file visited and per view, for the
life of the browser tab, in sessionStorage: rendered positions under
`md-redline-scroll-positions`, raw view's pixel offsets under
`md-redline-raw-scroll-positions`. Nothing prunes them. The diff keeps none, in
either view (the rendered diff overlay and raw view's inline diff both
interleave removed text, so their offsets are neither view's); a restore that
arrives under it waits for the view beneath. Switching tabs, reopening a
closed file (the last tab included), refreshing, or closing the diff returns
the reader to the same text in that view; a document not yet visited opens at
the top. A Raw/Rendered toggle saves the view being left and opens the other
at the top, as it always has.

The outgoing position is read by `ReadingPositionCapture`, a class component
App renders with the active path and view, from `getSnapshotBeforeUpdate`.
That runs before React applies any of the commit's DOM changes. An effect
cannot do it: React runs a parent's layout-effect cleanups after its subtree's
DOM mutations, so whenever React itself changes the DOM on the switch (the
diff overlay keyed by path, the raw view's own scroller, a column that narrows
because only one document reserves the rail's gutter) a cleanup in App reads
the arriving layout. The position is
also saved on `pagehide` and when the page is hidden (`visibilitychange`, since
a discarded background tab never fires pagehide), each time from the live
scroller and blocks. A document left before its restore ran keeps the position
it was waiting for.

When the saved block is gone the restore falls back to the saved pixel offset.
It waits for a body to land on: a tab on its first load, or whose first load
failed (access denied, a fetch error), is restored when its content renders
after Allow or Reload. It also waits for settings (Document width), but no
longer than `STARTUP_REVEAL_MS` after mount, even when an overlay revealed the
column sooner. A restore that finds no scroller is skipped, not kept waiting. The restore runs once: one that cannot land
(the block is gone and the document is now shorter than the offset) leaves the
reader at the bottom and is not retried. With the find bar open, a restore
yields to the viewer's scroll to the active match in the arriving document.

Every restore is instant: it isn't navigation the reader asked for, and animating
it reads as the document scrolling itself. **No stylesheet sets `scroll-behavior`;
a jump that glides asks to** (`lib/smooth-scroll.ts`, or `behavior: 'smooth'`).
The document's scroller used to be smooth by rule, so in edit mode the page also
trailed after the caret, and CodeMirror read back a scroll that had not arrived;
the e2e suite never saw it, since React's dev-mode double mount left the scroller
on `auto` (#398). WebKit also keeps the glide of a scroller removed mid-way
running for good, syncing with the page on every frame (#432). Ending the glide
as it is removed, or one frame before, does not help; two frames before does. So
nothing inside the document glides sideways (`revealSideways`: a wide table or a
code block is drawn anew with the document), and a view switch in WebKit while
the document is still moving stops it and waits two frames (`useAfterGlide`).
To see one: `/usr/bin/sample <pid of WebKit's UI process> 1` on an idle page
shows `displayLinkFired` or `didRefreshDisplay` frames. A blinking caret shows a
few as well.

Reloading a `?review=` URL reopens the session's files instead of the saved tab
session, so the active document is kept too (`src/lib/active-tab.ts`):
sessionStorage, keyed by review id, and reopened on reload while the session
still includes it, with the explorer starting in that document's folder. A new
browser tab on the same review starts on the first file.

At start-up the main column (and the explorer beside it) stays hidden with
`visibility: hidden`, which keeps layout so a restore still lands, until
settings, the first review-sessions poll, the first document's choice and its
content have arrived, or `STARTUP_REVEAL_MS` (1s) passes. Opening an overlay in
that window (command palette, file opener, find bar, a dialog or menu) reveals
it at once: none of them are portaled, so inside the hidden column they would
be invisible and their autofocus would fail. The cap is a timer of its own,
so an early reveal does not cut the explorer's or the restore's waits short.
App derives "an overlay is open"
once (`overlayOpen`) for both this reveal and the Escape guard that keeps a
selection when Escape closes an overlay (#100).

### Links to local files

`rewriteLocalUrls` (`src/markdown/rewriteLocalUrls.ts`) rewrites every link to a
local path, relative or absolute, to `href="#"`: left as written, the browser
resolves the path against the app's own origin and the server answers it with
the app, so the click reloads md-redline. A link to a markdown file (`.md` or `.markdown`) carries
`data-mdr-local-md` (the absolute path) and opens it in a tab
(`handleLocalLinkClick`). Any other local path (a script, an image, a folder)
carries `data-mdr-local-other` and its click calls `onLocalOtherLink(path, at,
viaKeyboard)`, which `App` routes to `handleOtherFileActivate`, the same handler
the explorer's other-file rows use (reveal on a local page, a menu on a remote
one). A middle or Cmd/Ctrl-click on such a link does nothing. A query-only link
(`?tab=2`), one to the app root (`/?file=...`), and a relative link with no file
to resolve it against are left as written. The href is classified as the browser trims it
(`browserTrimUrl`), so ` //host/a.txt` stays an external link, and the
`data-mdr-*` attributes raw HTML writes itself are dropped before the rewrite,
since sanitize allows them for the rewriter's sake. The rendered view and the
rendered diff (`RenderedDiffView`, which renders with the document's path)
share the click handling (`handleLocalLinkClick` in `src/lib/source-jump.ts`).

A markdown link can name a place in the file. `classifyUrl` reads an editor-style
line suffix (`notes.md:120`, `notes.md:120:5`, the column ignored; this is how
agents write file links, and without the strip `notes.md:` would read as a URL
scheme) or a GitHub-style line fragment (`#L120`, `#L120C5`, `#L120-L130`)
into `data-mdr-line`; any other fragment travels as `data-mdr-fragment`, a
heading id. The click opens the tab and parks the target in
`pendingLinkJumpRef` until that file is active with its body shown. Another
link click replaces it, leaving the file after it became active abandons it,
and it is dropped after `PENDING_LINK_JUMP_MS`; it moves with the tab across
`onPathResolved` when the load resolves the path differently.
`resolveLinkJump` (over `findLinkJumpBlock`) then finds the block: a line
counts the file as saved, comment markers included, so it goes raw line to raw
offset (`lineStartOffset`), to the marker-free offset (`rawToCleanOffset`), to
the innermost rendered block whose `data-src-start`/`data-src-end` span holds
it (`findBlockAtOffset` in `src/lib/source-jump.ts`; a gap between blocks takes
the next one). A line in the frontmatter lands on the frontmatter box (a
leading byte-order mark allowed for), and a line in a Mermaid block on its
diagram or error box, which keeps the replaced `<pre>`'s span as
`data-jump-start`/`data-jump-end` (not `data-src-*`, which would change what
Copy as Markdown slices). A heading fragment is decoded and tried as written,
then slugified (`#Setup` finds `setup`), but never as slugify's `heading`
placeholder for text it strips to nothing; a heading wins over raw HTML that
reuses its id. A block with no box (inside a closed `<details>`) counts as
nowhere to land. The block lands below the section breadcrumb like an outline
jump, instantly on arrival and smoothly within the same document. The reading
position restore yields to the jump only when the jump resolves to a block, so
a link whose heading is gone opens the file where the reader left it. Jumps
land only in the rendered view (links are clicked there and the view mode is
shared by every tab). While the diff shows, the jump waits for the rendered
view (a link clicked in the diff opens a tab whose first commit may still show
it), within the same time limit.

A link to a place in the document itself (`#setup`) lands the same way in the
rendered view: MarkdownViewer passes `onFragmentLinkClick` to the shared
handler, and App treats the click as a link to the active file with that
fragment, so it lands below the breadcrumb, by the same heading match, and the
address does not take the fragment. Only a plain primary click on a
same-window link; a middle click or Cmd/Ctrl-click is a background open (see
below, Shift or Alt included), while Shift- or Alt-click alone, or an
explicit `target`, keeps what the browser does. No same-document link is ever the browser's, whose own
fragment navigation would add a history entry Back and Forward did not make:
a fragment the heading match cannot find (a raw-HTML `<a name>` anchor, a
heading inside a closed `<details>`), and every such link in the rendered
diff (which passes no handler), is scrolled to by the shared handler, as the
browser would: to the element it names in the document shown
(`findFragmentTarget`: by id, else an `<a name>`), opening any closed
`<details>` around it, or for `#` or `#top` naming nothing, to the top.

A middle click or the platform's modifier-click (`isBackgroundOpenClick` in
`src/lib/platform.ts`: Cmd on a Mac, Ctrl elsewhere, never the Mac's
Ctrl-click, which is the secondary click) on a `.md` link opens the file in a
tab behind the one shown (`onLocalLinkOpenInBackground`,
`openTabInBackground`), as a browser opens a link in a background tab. A
middle click sends only `auxclick`, which both viewers listen for (WebKit
before Safari 18.2, on the older macOS versions the desktop app supports,
sends a `click` instead, which the click handlers take: `isBackgroundOpenClick`
counts button 1); without that, the browser opened the link's `href="#"`, a
second copy of the app. On a path no tab can open it shows the
same toast as a click. The reader stays put, so it is no jump for Back.

A line or heading the link names becomes the new tab's starting place, in
place of the top: it waits in `backgroundLinkJumpsRef` (by file) for the tab's
first reading-position restore, which hands it over through
`useScrollMemory`'s `landArrival` instead of restoring. So it lands only where
that restore would have run, and loses to whatever the restore yields to: a
link clicked to the file since (which also drops it), Find holding the scroll,
Back or Forward landing there. Arriving in the raw view, or where the target
is nowhere to land, spends it and the tab opens as any other. A tab already
open keeps the reader's place (no target is kept for it, nor for a symlinked
path `onPathResolved` finds already open; a symlinked load that brings no
target drops the one its file was keeping), and closing the tab drops the
target.

A background open of a link into the document shown (a `#setup` link, or this
file by name, which `handleLocalLinkOpenInBackground` finds by its path) has
no tab to open behind this one, and the gesture asks to keep the reader's
place: nothing moves, no jump is recorded, and a toast says "That link points
to this document. Click it to go there." (`onSameDocumentLinkInBackground`,
which both viewers pass; before it, the browser opened the app's own address
in a new browser tab, a second copy of md-redline). A link through a symlink to
the document shown says the same once its background load resolves into the tab
on screen, and one to a heading that is not there says nothing, since a click on
it goes nowhere either (#291).

### Link destination bubble

Since a local link's href is `#`, a browser's own status bubble names the app,
not the file, and the desktop app's web view shows no status bubble at all.
`LinkDestinationBubble` (`src/components/LinkDestinationBubble.tsx`) fills the
gap: a small label pinned to the document pane's bottom-left corner, never
beside the link, so it does not cover the text the reader selects and comments
on. It listens on the prose column (`proseRef`), which holds both the rendered
view and the rendered diff. Hover shows it after `HOVER_DELAY_MS` (120ms),
keyboard focus (`:focus-visible`) at once; pointer leave, blur, mouse down,
Escape, and the viewer replacing the link's HTML hide it. A hover queued or
crossed during a mouse-button drag is dropped. Hover and focus are kept apart,
so leaving a hovered link hands the label back to the focused one.
`describeLink` (`src/lib/link-destination.ts`) decides what it says: a local
link always gets its `~`-shortened, middle-truncated path with `:line` or
`#heading` muted, plus "not a markdown file" for `data-mdr-local-other`; any other
link only in the desktop app (`isDesktopApp()`), since a browser shows a real
href itself; footnote markers never. The bubble is `aria-hidden`: for screen
readers `rewriteAnchor` writes each local link's href as written into
`aria-description` (allowlisted in the pipeline's sanitize schema; DOMPurify
keeps `aria-*`), and drops any `aria-description` the document wrote on any
link, which could name a destination other than the real one.

### Colours in code blocks

A fenced code block that names its language has its words coloured (#40):
keywords, quoted text, numbers and constants, types, and comments. The rest,
names, operators and brackets, keeps the block's own ink, and there is no
setting. The five inks are theme variables (`--theme-code-keyword` and so on),
held to 4.5:1 on a code block, a draft's tint and a changed line in every theme
by `server/theme-contrast.test.ts`. The rendered diff and raw view stay as they
were: the diff's own colours say something else there.

- **Same words in both views.** `src/lib/code-tokens.ts` decides: `codeLanguage`
  picks the CodeMirror grammar a fence names (`@codemirror/language-data`, each
  grammar loaded when first met), and `codeTokens` reads the coloured words off
  a syntax tree. The rendered view parses each block by itself (`tokensOf`,
  remembered by text); edit mode uses the tree the editor has. The language goes
  by its exact name or file ending, never by part of a name or by looking at the
  code: CodeMirror's own loose match made LaTeX of ` ```text `. Edit mode's
  parser is given `codeLanguage` too, so what Enter indents by agrees. Unquoted
  YAML values and ALL_CAPS names are told apart by their text. A block over
  `LONGEST_COLORED_BLOCK` stays plain.
- **Painted, not wrapped.** Each word is a `StaticRange` in a CSS Custom
  Highlight (`src/lib/code-paint.ts`, `::highlight(code-…)` in `index.css`), so
  the page's text nodes, the comments' offsets and every letter's place are
  what they were (a span per word moves letters, see edit mode's parity tests).
  A highlight can set only a colour, so comments are not slanted. Browsers
  without the API show code plain.
- **Never inside a `mark`.** A highlight's ink reaches the underline of the
  element it is on: a commented word's amber line turned black. Marked words
  keep the mark's ink, which is also the legible one on a dark theme's fill.
- **Only near the screen.** Browsers go through every range as they draw, and
  WebKit took a second for a long document's worth. `colorCodeBlocks` colours a
  screen above and below, and does it again after half a screen of scrolling; a
  `MutationObserver` does it after a rebuild, or a mark, before anything is
  drawn. The editor colours the lines CodeMirror has drawn, after each redraw.
- **Long blocks are cut.** `cutLongCode` splits a block's text at every tenth
  line as the page is built, which draws the same. WebKit holds each line
  against every range in the same text node. So a code block's text is in
  several text nodes even with no mark in it.

### Code block copy button

`CodeCopyButton` (`src/components/CodeCopyButton.tsx`) puts a copy button in
the top-right corner of the code block under the pointer. It is one button for
the whole document, portaled to `document.body` with fixed positioning, not a
button inside each block: the viewer builds its HTML again on every change
and comment anchors are text offsets into it, so a button in the block would
add text to what selections and anchors count. Like the link bubble it listens
on the prose column (`proseRef`). A block qualifies when it is a `pre` with a
direct `code` child outside `[data-diff-view]` (the rendered diff's root, whose
text mixes both sides); mermaid blocks are already diagrams by then, and
inline code is no `pre`. `codeBlockText` copies the `code` element's text,
which comment highlights wrap without adding to, minus the renderer's trailing
newline, through `copyText` (whose textarea fallback puts the reader's
selection back afterwards). The button follows the block on scroll, resize and
DOM changes, and stays pinned `PINNED_TOP` below the scroller's top, clear of
the section breadcrumb, while a tall block's top is scrolled away. When the
viewer rebuilds its HTML under a still pointer, it moves to the block now under
that point (`elementsFromPoint`) instead of vanishing. It hides when the
pointer leaves both the block and the button (after `HIDE_DELAY_MS`), and for
the length of a drag: a mouse down in the prose hides it and a hover with a
button held is ignored, since a selection released over it would end outside
the document and open no composer. It carries `data-preserve-selection` and
prevents default on mouse down, so a click keeps the reader's selection and its
comment pill. It says "Copied" (or "Copy failed") for `FEEDBACK_MS`.

The viewer's right-click menu is the way to the same copy without hovering
(touch, pen, a reader who never sees the button). `MarkdownViewer`'s
`handleContextMenu` finds the block under the click with the button's own
`codeBlockOf` and passes its `codeBlockText` as `codeText` with whatever menu it
asks for: the selection and comment menus end with **Copy Code Block**, and a
click on blank space in a block (an indent, an empty line) asks for a `code`
menu of that item alone. Keyboard users still have no way in, since a code
block takes no focus and the viewer's menu has no keyboard opener.

### Back and Forward

`useNavHistory` (`src/hooks/useNavHistory.ts`, over the pure model in
`src/lib/nav-history.ts`) takes the reader back through their jumps. One
history for the window, across tabs, kept in the browser's own history: each
jump pushes an entry (`history.pushState`, the address unchanged, the state
marked `mdrNav: { session, index }`), and every move arrives as a `popstate`,
wherever it came from. So every Back reaches it: the browser's toolbar, a
trackpad swipe, a mouse whose Back button sends a swipe (Logi Options+ maps
the MX Master's buttons to that gesture, never to mouse buttons 4 and 5), the
mouse Back and Forward buttons (`MouseEvent.button` 3 and 4, at `mouseup`),
`Cmd+[` / `Cmd+]` (`Ctrl+` elsewhere), `Alt+Left` / `Alt+Right`, the palette's
Go back / Go forward, and the desktop Go menu and swipes. md-redline's own
keys, buttons and commands ask the browser for the move rather than make it,
one entry at a time (`history.go(±1)`), so the page always knows which entry
it is on from that entry's own mark, whatever lies between: an entry the page
did not add (an address typed with a `#`) is stepped past. Presses made while
a step is on its way are queued and taken in order. The places are saved in
sessionStorage, one key per page load's history (`md-redline-nav-history:<session>`,
the last 200 places, the five most recent histories kept), so a reload comes
back to the same history and another load of the app in the same browser tab
never writes over it; a reload that finds them gone carries on the entry's
numbering with no places before it. A push the browser refuses (Safari
limits a burst of them) adds nothing, and the jump still happens. A press
while a move into another file is still on its way counts the reader as
already where it will land, and Back within a second of a jump always undoes
it, even with its smooth scroll still near where it started.

The address stays the app's on every entry: each change the app makes to it
goes through `replaceAppUrl` (`src/lib/app-url.ts`: App's startup tidy,
`stripReviewParamFromUrl`), which keeps the entry's mark, and every arrival
puts the latest address back (`restoreAppUrl`), so Back onto an entry made
before a review finished never brings its `?review=` back. A reload forgets
that address, so a finished review is also remembered by id for the browser
tab (`retireReview`, from `stripReviewParamFromUrl`): its `?review=` comes
off any entry Back lands on, and off the address a page loads with, before
the app reads it.

- A jump records where the reader was just before it: a local link or a
  same-document `#link` (`handleLocalLinkClick`), an outline heading, the
  breadcrumb or a palette heading (`handleHeadingNavigate`), a scroll to a
  comment's highlight that moves the page a quarter of a screen or more (the
  viewer reports it, `onCommentJump`, from `scrollToComment`: a card clicked
  in the rail, the list or the drawer, a density-strip tick, `N` / `P` and
  their palette and menu entries, which make it a step of a run, a jump to an
  agent's question), leaving the file for an agent's question in another, and
  a search step in the rendered view (the viewer reports it,
  `onSearchJump`, right before it scrolls to a match the reader moved to: a
  new query or the next or previous match, never a query with no match), and
  opening a file other than the one shown (`recordFileOpen`): the file
  opener, recent files, the explorer, and the desktop app's way in for
  `mdr foo.md`, `mdr://` links, files dropped on the window and notification
  clicks (`__mdrOpenTarget`). In a browser, `mdr foo.md` opens a new browser
  tab, which starts a history of its own. A click on a tab already open, the
  tab-switch keys, tabs an agent adds and scrolling are not jumps. Handlers
  defined above the hook call it through `recordNavJumpRef`.
- An entry's place is where the reader was when they left it, written as
  they leave (by a jump or by a move), so Forward returns to where the reader
  had scrolled to, not to where the jump first put them. A jump drops every
  entry past the current one, as a browser's navigation does.
- Next and previous comment and search steps come in runs: a run of steps of
  the same kind in one file adds one entry, so one Back leaves the whole run.
  The find bar closing, however it closes, ends a search run, and a tab
  switch ends any run.
- A place is the file, the view (rendered, raw, or the diff), the scroll
  offset and, in the rendered view, the block at the top of the viewport
  (`captureViewportAnchor`). Where it lands is worked out against the document
  as it is now (its block if still there, else its offset, clamped to what the
  scroller can reach), and that same number decides whether the move would
  show anything: in the same document, a place within a quarter of a screen of
  where the reader is, or one the view on screen cannot show (the other view,
  or any place while the diff is up), is passed over, so the key never looks
  dead (a card clicked beside its highlight barely scrolls). When the browser
  lands on such an entry, the page steps on in the same direction to the next
  one that would show something, or to the first or last entry, so a Back
  pressed again from there leaves md-redline as the browser's Back does.
- In the same document a move scrolls there smoothly, as an outline click
  does. A jump that scrolls smoothly (outline, comment, search step, a
  fragment link's fallback, in either view) goes through
  `lib/smooth-scroll.ts`, which announces its destination on the scroller
  first; the scroller is found from the view's own container, since the
  document can hold a scrolling block of its own. Until a smooth scroll ends
  (any `scrollend` on the scroller, including one an instant scroll cuts
  short; at most 2 s where the browser never says), the reader takes the
  scroller (a wheel, touch or press inside it, or a key that scrolls outside a
  text field; Space on a control presses it instead, and the mouse's Back and
  Forward buttons are not a grab), or the document or view changes, the place
  it is headed for counts as where the reader is: a press made mid-scroll
  measures from there and keeps the jump's place, rather than wherever the
  animation has got to. A Back or Forward landing keeps the offset it really
  scrolls to (the entry's anchor resolved), not the one the entry was saved
  at.
  Into another file it opens or switches to its tab (reopening a closed one)
  and waits, as a link jump does, until the body is on screen, taking the
  place of the scroll memory's restore (`restoreYields`), and past the diff
  the arriving tab can still show for a commit; there it lands instantly. A place in
  the other view, or in the diff, brings back only the file. With every tab
  closed, Back still goes (from the palette or the menu) and leaves nothing to
  come Forward to. A Back or Forward drops a link jump still waiting, and a
  link click drops a Back or Forward still waiting.
- md-redline's keys and buttons do nothing under an overlay other than the
  find bar (a dialog, the palette, the drawer, a menu, a confirm, the Mermaid
  fullscreen view), and are kept from the browser there. A move the browser
  makes on its own (the toolbar, a swipe) is not held back: it happens behind
  the overlay. `Cmd+[` / `]` edit nothing in a
  text field, so they work from any (the find bar while stepping through
  matches; a comment draft is set aside as for a tab switch). `Alt+Left` /
  `Right` do nothing from a field: on the Mac they move by word, and off it
  (where they edit nothing) they are kept from the browser, whose Back they
  are.
- A press while a move into another file is still waiting for its body counts
  the reader as already where that move will land, so the place written for
  the file being left is that one, not the top of a document still loading.
- With nowhere to go, the key and the button are left to the browser, whose
  Back leaves md-redline as it would any page. The desktop app keeps them from
  the web view regardless (WebView2 takes the mouse button and `Alt+Left` as
  its own Back), so the app's page never navigates back to the loading page.
  A Back that gets past it is refused by the shell (`classify_navigation`, #287).
  A held key repeats the move.
- macOS desktop app: WKWebView does nothing with a swipe between pages (its
  back-forward gestures stay off, or a swipe at the first entry would return
  to the loading page), so the shell watches for it (`install_swipe_navigation`,
  a local `NSEvent` monitor for `NSEventTypeSwipe`, which passes the event on):
  a swipe right (`deltaX` positive) calls `__mdrNavigate(-1)`, left
  `__mdrNavigate(1)`, nothing while the window is hidden.

### Handoff button

`src/components/HandOffButton.tsx` (last in the tab strip's controls, hidden while the
active file is in a shown review) is md-redline's
"submit review": it copies the agent prompt for the review comments so they
can be handed back to the agent. Its scope follows the **active tab**, never
the whole set of open tabs, because reviewers keep unrelated docs from
different projects open at once and a comment in a background tab must not
light up or rename the button while you read something else. Nothing is
stranded: comments live in the file markers and every tab carries its own
count badge (`tabCommentCounts`), so pending work is surfaced by the tab.

States, driven by what the active file has that no agent has been given (new
comments, `HandoffState.fresh`):

- **Nothing to copy**: quiet disabled button with an explanatory tooltip, even
  if other tabs do have comments.
- **No new comments, but something to copy**: the same outlined button, enabled,
  with no count, as wide as the crimson one so the tabs beside it do not move.
  Its tooltip says what a click does: "You edited this file. Copies a note
  asking the agent to read your changes.", or "Handed off at 2:14 PM. Nothing
  new since. Click to copy again." (with the day when it was another day). An
  edit alone never fills the button in.
- **New comments, none in another tab**: labeled crimson CTA with their count;
  clicking hands off the active file immediately.
- **New comments here AND in other tabs**: the CTA (count is always the
  active file) gains a chevron segment that opens a picker. The picker
  pre-selects the active file only and lists the other tabs with new comments
  unchecked, so cross-project tabs are opted in per file rather than assumed to
  belong to this review. The active row is tagged "· this file".

**What it counts.** A comment marker keeps no trace of whether anyone was handed
it, so the page remembers it itself: `useHandedOff` keeps one `HandedOffRecord`
per file (the 200 touched last) in localStorage under `md-redline-handed-off`,
shared between windows through the `storage` event and moved or dropped with the
file by Rename and Move to Trash. It holds when something last went out, each
comment given (its id with a hash of its text, so an edited one is new again),
each reader reply given (`replyKey`), and the reader's edits no agent has been
told of. A comment counts as given:

- once Hand off copied it (the app cannot see whether it was pasted, which is why
  a click always copies again);
- once a review sent it: the banner's Send and Send and end, through `prepareSend`'s
  commit, and anything a session reports in `sentCommentIds` or `sentReplyIds`,
  while it is open or in the answer to its end (`useSentToHandedOff`: a
  critique's Send, an answered `mdr_ask`, a Send in another window). The record
  outlives the session, so ending a review does not bring its comments back.
  A batch queued behind a busy agent counts only once the agent has taken it:
  while the session has one (`hasQueuedBatch`) nothing is taken from its sent
  lists, since a cancel (`/abort`) would drop it. A comment is recorded only while it
  stands as the session sent it, so one reworded meanwhile is new again. A reply that
  did not go out with it is not recorded, nor a reason to record it once more.
  A critique's Send does the same with the comments it carries. A finish the
  server puts off (`{ ok: true }` with no `session`) is treated as queued, since a
  cancel from another window can still win.

The cards say so (`givenMark`, with `data-given` on the mark): a grey **Sent** for a comment
a review sent, **Handed off** for one Hand off copied (`HandedOffRecord.sent` tells them
apart, so the mark outlives the review), and a green **Answered** in its place once the
agent has replied. Nothing fades for having gone out. While a review the agent asked for
is open its Send offers everything still open in the file, whatever went out before it, so
only what that review sent is marked (`givenMarks`). A comment that is new again, or
whose thread has a reader reply that has not gone out, shows no mark.

A reply the reader adds, an edit to a comment and Reopen make it new again. After
an edit or Reopen the agent's reply can still be the last in the thread, which
the prompt otherwise calls settled, so the record keeps that reply's key
(`again`) and the prompt names the comment as not settled (`revisitIds`)
until the agent has answered once more: Hand off's, the one a review's Send posts, and the
one the server rebuilds for a batch that waited (from the `againKey`s it was sent with).
A resolved comment stays finished, with one exception where the agent may resolve (#525):
new words can reach the marker while the agent is on the old ones, and its resolve then
lands on something it never read. The file does not say who resolved a comment, but the
agent knows what it did, so the prompt has it reopen one it resolved before reading the
newest words (`revisitRule`). One the reader resolves after sending it, while the batch
waits, is done: the server sees that save and takes it off the batch's `revisitIds`
(`dropResolvedFromQueue`).

Words not sent yet can go under the agent's resolve too, or with the marker where
resolving is off (#531). So when a newer version of an open file finishes a comment the
reader changed since it was given (`changedSinceGiven`, whoever spoke last: an answer is
no sign that the newest words were read), the page opens it again as they left it, with
what the agent answered, and says so (`keepUnheardWords` in `src/lib/unheard-words.ts`,
called where a version is taken in: `installFromDisk`, and `putCommentWorkBackRef` when
unsaved comment work goes back on top of it). It counts as reopened by the reader, so
Hand off offers it. A removed one returns to its place, else to what its line became (it
reads "Re-anchored"), else to the end of the file, or above a block that runs on to the
end; with no place at all its words are kept aside as an unsaved edit's are. The save
waits two seconds (`BACKFILL_WRITE_DELAY_MS`), so an agent can finish a batch first. It
goes by what was saved, so *Use the file on disk* drops unsaved words as it drops the
rest.

The page can't tell whether the agent did read the new words, so one it handled can open
again as well. What stays finished is on the record as the comment reads
(`HandedOffRecord.settled`, by `wordsKey`), so new words make it count again:

- `finished`: what the reader finished themselves, in any window. Every save about to go
  out is compared with the version it goes over (`FileSync`'s `sending` hook,
  `recordSending`), so another window knows by the time it sees the file change. What
  that noted is taken back when the save did not land (`recordNotSent`);
- `replaced`: words the reader has written something else for since, noted by the same
  comparison. A window that missed the new ones would put its old ones over them. An
  answer that was only marked as an agent's or given its time is nothing new;
- `opened`: what was opened again once already and saved. By then the words were there to
  be read. `opened-replaced` once the reader wrote something else, and `opened` again if
  they go back to it.

An agent can also save the whole file from a copy it read before the reader's last
change to a comment (#561), given to it or not. `keepUnheardWords` knows such a copy by
how its comments read, which `recordSending` notes at every save that changes one, and
puts what the reader did back in the version that came, beside the agent's own changes:

- words on record as `replaced`: the newest text and replies go back, with any answer the
  agent added. A reply that is missing there goes before the next one that is not, else
  last (`asLeft`). One it finished in that copy opens again, unless it was given the newest
  words;
- a comment that is open as it was before the reader resolved or deleted it is `resolved` or
  `deleted` again. The record has the ids of the answers it had then (`finishedBy`): with a
  new one on it, as a question that opens it again, it stays as it came.

Nothing is done where the last version the page knew read the same (what the reader did
since is unsaved then, and `carryCommentWork`'s to put back), nor in a window whose own
words are on record as replaced or finished: the one that has the newest does it. The toast
says so ("An older copy of this file was saved over your change to a comment. Your change
is back."). What the version holds of news (the counts in the toast, the unread replies,
the agent notifications) is worked out from the text once it is put right, so an answer in
a thread the reader deleted is none.

A comment can also read as it once did because someone wants it to. That is only told of
("Your change to a comment was undone in the file."), and the file stays as it is:

- the whole file is as it once was: git did it, say, and may want it left so (`git stash
  pop` refuses a file changed since). `HandedOffRecord.versions` has the versions the
  reader's saves went over. An older copy that one went over, to put it right or by *Keep
  my edits*, is on that list with a `!`, as none: saved the same way again, it is put right
  again, until a save of the reader's brings the file to the same. Comments given to an agent and changed since go back even so when taking them out is all that
  sets the file apart (`isOnlyWithout`): an agent that finished them leaves just that;
- nothing else in the file is new (`isAlone`), as when the reader reopens the comment in
  another app, which has its own record. An agent working from an older copy has changed
  something;
- this window put the very same version right twice already (`isPutRightTwice`), or two
  browsers, each with a record that has the other's words for old, would go on for ever.

Nothing in such a file is news, so no reply in it is marked unread or given its time. And
from then on the comments are the reader's as they read there (`recordUndone`), so an even
older copy is put right to that. What the reader had done stays on the record as `undone-`:
the version the file went back from is then the latest on the list, so when it comes back
(`git stash pop`, `wentOn`) nothing is said or changed, and older copies are known as before.

One that waits in a review's queue also stays finished, when that batch tells the agent to
look at it again (`queuedRevisitIds`, `waitsInReview`) and its marker there reads as it does
on the page. With the marker gone, or older words in it, the agent would not find the
newest ones.

Known limits:

- words that Hand off had already copied when the agent finished the ones before them;
- a review's send names the newest reply only, so an earlier one the reader corrected
  before it still counts as not sent, and the comment opens again once;
- a queued batch the agent cancels: a comment it finished meanwhile stays finished, with
  the words in it;
- an answer of the agent's that the reader deleted comes back with an older copy;
- a comment reopened in another app counts as an older copy when that app's save has other
  changes in it too;
- a file no page has open, or none that has seen the newest words;
- words the reader took back with git or in another app stay when an agent's older copy
  brings them again: they are the last ones the reader wrote, and a `git stash pop` onto a
  file changed since brings them the same way;
- a comment moved since an older copy was read goes back to where that has it;
- an answer the server wrote, to a question an agent waits for, is not on this record;
- two windows changing the same comment at once, where the last save wins;
- a marker gone for another reason (another branch checked out, say) reads as finished,
  so a comment changed since it was handed off goes into the file as it is now, once. So
  it does on a version on record when nothing but that comment is different. An older text
  of the file reads as an older copy the same way, unless it is one on record;
- a queued batch is known to be picked up at the next poll (five seconds), so a comment
  taken out within that time opens again although its words were read;
- a window from before this was added drops the list, so one can open again once more.

#### Removed comments

A comment the reader adds while an agent works from a copy it read before that is gone once
the agent saves that copy (#569). An agent also takes a comment out when it has handled it,
and one told of the file in the reader's own words does so with comments nobody knows it
was given. From the file the two can't be told apart, so nothing is put back unasked. A
notice says "A comment you had not handed off was removed." with **Put it back** ("3
comments you had not handed off were removed.", **Put them back**; in several files it says
in how many, and in one other tab it starts with that file's name). They are left out of
"N addressed externally". The notice's five seconds run only while the page is in view
(`ToastAction.waitsForView`), and what else changes on disk meanwhile is told with it, not
in place of it (`tellOfChange`).

`removedUnsent` says which: open in the last version on disk and in the reader's own text,
not in what took its place, one that Hand off would offer (`handoffComments`, so no decision
and no agent's thread without the reader's answer), and neither given to an agent as it
stands nor finished by the reader in any window (`finishedBy`). It is asked once the outcome
is known: in `installFromDisk`, or, when the reader's unsaved comment work goes back on the
new version, after that (`putCommentWorkBackRef`). An unsaved reply to a comment that was
taken out is kept with it and not set aside a second time.

They stay for a week in localStorage (`md-redline-removed-comments`, the newest 200 of a
file and never fewer than the last removal took), and **Removed comments...** in the
comments button's menu lists them, each with its own Put it back. There is one entry for a
comment, however many windows find it gone. It has the replies of all of them, and the text
of the first, unless a later one had words not saved yet (`Loss.ahead`). A write that storage
refuses is made again on whatever other windows write (`useStoredRecords`).

The list leaves out what is in the file with all its words (`hasWords`), was finished by the
reader, or was given to an agent after all (`isStillUnsent`): a review's Send can be heard of
late, so `useSentToHandedOff` also matches the removed ones, and Put it back asks again. One
leaves the list for good only when it is on disk again with all its words (`noteOnDisk`), or
when a save of the reader's put it there or finished the one there (`noteSaved`). So a
put-back that was never saved can be made again, and one that an agent wrote back as it was
before the reader's last reply can still have that reply: Put it back then adds the words to
the marker that is there. What the reader changes or replies there meanwhile goes into
the list's entry as well (`withChanges`), so it is never undone by that.

`putRemovedBack` puts one back with its id, replies and time. While the page it was on is
known (this window, until a reload) that goes as for one opened again (`putBack`): at its
words, else at what their line became. Otherwise it goes to its words by the text around
them, else near where it was. "The comment is back." offers **Show**; the page does not
move by itself. With the list still open for others that notice is over it, and Show closes
it.

When a version of the file took out the last open comments and some of them were unread,
the diff does not reset (see Auto-advance): the round is not over. It does once the reader
deletes or resolves the last one that is left or was put back.

Known limits: a file no page had open when it was saved; two copies of one marker of which
only one is lost; another browser, which has its own record and can offer one that was
handed off or deleted here; a different file that takes over the path, which is offered the
comments of the one before (as with everything else kept by path); a comment reworded in one
window and taken out, or reworded again, before another window heard of it, which can be
offered as it read before.

The reader's edits are those their own saves put on disk (`FileSync`'s `wrote` hook),
compared without comment markers, so commenting is not an edit, and one that is
undone is dropped. Hand off clears them, since its prompt tells the agent. For a
review only the server knows what its agent was told, so the page clears them by
the session's `toldEdits` and never on its own: edits made before the review
opened, or in one whose agent never waited, stay on offer. Either way only the
edits up to the text that was told of go, and ones saved after it stay for the
next time. Each telling is taken once (`heard` on the record), since the session
goes on listing it. After one the button offers the edits again as it does after
a copy ("Handed off at ..."), in case that agent is gone. An edit still being
written when the reader closes the page past the
browser's "Leave site?" question reaches the disk but is not remembered.

What a click does (`src/hooks/useHandoff.ts`):

- **Waits for saves.** The agent reads the files on disk, not the tabs, so the
  handoff waits for any write still out on a selected file (`whenSaved` in
  `useTabs`), then refuses with a toast if a file's last write failed (a
  server error) or a version on disk is held beside its edits (a conflict
  still waiting for Keep my edits or Use the file on disk). `getSaveState`
  reports this per path (`FileSync.saveState`); a load error is not a failed
  save. A successful write leaves the tab dirty while newer edits for it are
  still unsent, so a failure of those still reads as failed.
  The review banner's Send and End review run
  the same check (`prepareSend`), with comments to send or without: the agent
  goes back to work on these files either way, and the reader may have edited
  their text (see "The reader's own edits" under Review sessions). With a file
  that could not be saved, Send says so in a toast and stops, and End review
  asks first: "<file> didn't save" (or "2 files didn't save", each
  named below), with **Keep reviewing** (focused) and **End anyway**. End anyway
  goes ahead without the files it named, and asks again if another one has failed
  since. It sends only the comments and replies that are on disk (`onDisk`). The wait is for the review's own files, not for a
  save stuck in another tab. An end waits at most 3s and then counts what is still
  out as not saved, so a save that hangs cannot keep a review open; End anyway comes
  after that wait and does not wait again. A file known to be deleted
  (`FileSync.isGoneOnDisk`, named in `PreparedSend.deleted`) holds nothing up, even with unsaved
  text in its tab: Send sends what is in the others, names only those to the agent, and says
  "Not those in plan.md, which was deleted." Its comments stay unsent and on offer, so they can
  go once Restore file has put it back. With comments in no other file nothing goes ("plan.md was
  deleted, so nothing was sent."), and an end that was to send them asks first ("plan.md was
  deleted", with the same two buttons), as does the end of a review the agent opened, which reads
  the file for the reader's answers. Hand off, where the reader picked the files, refuses and
  names it, and so does a resumed deck's Copy. The banner claims a per-session busy slot before that
  wait, so a second click cannot post the same thing twice while another
  review's buttons keep working. Safari refuses a clipboard write that starts
  after that wait, outside the click's own task, so when a save is still out at
  the click Hand off starts the write at once with a `ClipboardItem` whose
  content is a promise, and the prompt lands once the save has
  (`writeTextWhenReady` in `src/lib/clipboard.ts`). A failed save copies
  nothing and shows only its own toast. Without `ClipboardItem` it waits, then
  uses `writeText`.
- **Names every open comment, not just the new ones.** With 1 on the button after
  an earlier handoff of 2, the prompt covers all 3: the app cannot tell whether
  the earlier one was pasted. When only the text changed since the last handoff,
  the comments stay out and it copies a note instead (`buildEditedFilesPrompt`):
  read the file again, keep the edits, leave the markers. A handoff that has
  both adds "## I also edited the text" to the prompt (`editedFiles`). The toast
  says what went: "Copied 3 comments and your edits. Now paste into your
  agent.", "Copied a note about your edits. ...". The prompt passes `commentIds` for the
  selected files, built by `handoffComments` in `src/lib/agent-prompts.ts`: the
  reviewer's open comments, plus each open agent thread (an `mdr_ask` question
  or `mdr_comment` note) whose last reply is the reviewer's, once the review it
  came from has ended, since nothing else would carry that reply. The reply's
  `agent` stamp decides whose it is; an unstamped reply (written before the
  stamp) counts only when its author is the reviewer's current name and not
  the thread's author, so a second agent's old reply does not qualify. While that
  review is open (its `sessionId` is among the open sessions, passed to
  `useComments` as `liveSessionIds`), the thread stays out: a marker keeps no
  trace of whether it was a question whose answer already went back through
  `mdr_ask`, and sending it would deliver that answer twice. The button counts
  the ones in this set not handed off yet. Without ids the prompt said to address
  every marker, which reached agent threads the reviewer never answered. The
  review banner's Send keeps the narrower `sendableComments` (no agent threads),
  because an answer to an `mdr_ask` question already reaches the agent through
  `mdr_ask` and would otherwise go out twice.
  With no such comment in the files and no edits to tell of, nothing is copied
  (the palette command is gated on the same state, `canHandOff`). The eval adapters hand over the same ids.
  A decision card (a marker with a `decision` object) is never in the set,
  even with the reader's verdict as its last reply: a pending one goes back
  through the deck's Send, and an ended one through a resumed deck's Copy (see
  "Resuming an ended critique"). The prompt scopes its rule to itself ("For
  this handoff, skip every marker that has a `decision` object ..."), so it
  never reads as a standing rule against decision markers. Once sent it is a
  `decided` thread and counts like any other.
- **Moves the diff reference only on success, only for the files sent.** Each
  selected file's text is read at the click and recorded with
  `captureReferences` once the clipboard write succeeds. A failed copy moves no
  reference, and a file the picker left out keeps its own, even the active tab.
  A banner Send does the same for the session's files: `prepareSend` reads
  them at the click and returns a commit the banner runs once comments went
  out. A finish that sends nothing new records nothing, so the diff keeps
  showing the agent's last round. A refused handoff leaves the picker open with
  its selection, and a selected file whose comments went away while the picker
  was open drops out of it.

Between the comments button and Hand off, the tab strip (`DocStrip`'s `onCritique`) renders a **Critique** button
(`data-triage-button`): a balance-scales icon and the word Critique, the left half of one control with Hand off
(see Doc strip). Its crimson word stays plain while Hand off fills in crimson, so Hand off is the primary action
once there are new comments. Its title says what a click does,
shown whenever a file is active and no deck is open. It picks up what the file already has
before asking for more (`critiqueButton` in `App.tsx`): a critique waiting for the reader on
this file opens (from any open session on the file, the active session's first:
`pendingDeckForFile` in `src/hooks/useFocusDeck.ts`, which Cmd+. and the palette's
Critique: open use too, so a newer ordinary review on the file never hides an older deck) (tooltip `Open the critique waiting for you (N decisions)`), else the file's
resumable cards open as a resumed deck (tooltip `Resume N decisions left for later`); either
way a muted count (`data-triage-count`) follows the word. Only a file with neither copies the
prompt, tooltip **Copies a prompt that has your agent critique this doc**. The command
palette's **Critique this document** (View section) always copies; the copy
toasts `Prompt copied. Paste it to your agent.` Both copies call
`handleTriage`, which copies `buildTriagePrompt` (`src/lib/agent-prompts.ts`)
to the clipboard: the prompt asks the agent to read the active file, pick out
the decisions that would change what gets built (gaps, contradictions,
unstated choices, scope calls; at most 30), and call `mdr_critique` with one
entry per decision (`anchor`, `question`, `why`, `stakes`, `options`,
optional `suggested` with the `unless` it requires, and optional `cites`, at most 5). The button
and the palette command are hidden unless the `enableFocus` setting is on. This is the user-driven way into decision cards:
the handoff button sends the user's comments to the agent, while triage asks
the agent to hand the user a deck of decisions to answer.

### Diff overlay

After a review handoff, or after an agent saves a before copy with `mdr_baseline`,
a diff overlay shows what changed since that reference,
available in both rendered and raw views via the diff bar and the tab strip's View options menu. The handoff
captures a **diff reference** per file (`{ content, capturedAt, origin, agentName? }`,
persisted in `localStorage` under `md-redline-snapshots`; legacy bare-string
values are migrated on load). The change set is computed by `useDiffLines`
(`diffChunkCount` is the number of changed chunks). Lines are compared by
`computeDiff` (`src/lib/diff.ts`) with an LCS table while it stays under one
million cells. Past that, the shared start and end are trimmed and the middle
gets the same LCS table if it fits, or else `myersLineDiff`, whose cost grows
with the number of changed lines rather than the file's length, so edits far
apart in a long file still show as those edits (#188). Only a middle needing
more than `MAX_EDIT_DISTANCE` (2,000) removed plus added lines falls back to
marking it all removed and added. The reference is
auto-managed as a "review frontier":

- The diff toggle is quiet (no active styling, no count badge) when
  `diffChunkCount` is 0, and switching to raw view auto-opens the overlay only
  when there are changes to show.
- A diff bar (`DiffBar.tsx`, `[data-diff-bar]`) sits under the tab strip
  whenever the overlay is on or there are changed chunks: the change count and
  Mark reviewed (with changes) always, the reference label and prev/next change
  only while the overlay is on.
- While the overlay is open on a non-empty diff, a label states what is being
  compared, e.g. "Since last handoff, 3:14 PM" or "Since last review, ..."
  (from the reference `origin` + `capturedAt`, via `formatReferenceLabel`).
- **Auto-advance**: when the active file's open-comment count crosses to zero
  (gated on `enableResolve`, and not when some were taken out unread, see "Removed
  comments"), the reference advances to the current content, the
  diff resets, and a toast ("All comments resolved. Diff reset.") offers Undo
  (the resolve itself stays; Undo puts the old reference back). When a delete
  emptied the count instead (the slot holds a `comment-delete` entry that is
  still the file's last change, `isCurrent`), the toast says "Comment deleted.
  Diff reset." and its undo reverses both: it hands the slot back to the delete,
  puts the reference back if neither has moved, and lets the delete restore and
  confirm itself, so the reset can't take the deleted comment's only undo with
  it. From another file it refuses ("Couldn't undo. The delete was in another
  file.") and keeps the pair, so the comment never comes back without its diff.
  Guarded against spurious advances on tab switch, Undo, and `enableResolve`
  toggles (`shouldAdvanceFrontier` plus the `prevOpenCount` /
  `advancedForEpisode` / `frontierFile` / `prevResolveEnabled` refs in `App.tsx`).
- **Mark reviewed** (diff bar text button + command palette, shown only
  when `diffChunkCount > 0`) manually advances the reference to the current
  content, also with an Undo toast ("Diff reset.").
- Both resets go through `resetDiffWithUndo` in `App.tsx`, which also offers the
  undo to `useUndoSlot`, so `Cmd+Z` and the palette's **Undo diff reset** work
  after the toast is gone (see Comments: deleting). The undo names its file
  (`restoreReference(prev, path)`), so the toast's Undo lands on the right file
  after a tab switch, and it never touches the document. It runs only while that
  file's reference is still the one the reset set: a handoff captures a new one
  with no toast, and then the undo says "Couldn't undo. The diff changed after
  the reset." A restore toasts "Diff restored."
- **Agent before copies**: `useAgentBaselines` polls `GET /api/baselines` and, for
  every open tab with no reference at all, fetches the content once and seeds it as
  `origin: 'agent'`. Agent copies fill gaps only: a path that already has a reference
  (a handoff, Send, Mark reviewed, or an earlier agent copy) keeps it, because that
  reference is the reviewer's last-seen point and already shows the agent's edits; a
  later copy would hide them. Copies over 512 KiB are not seeded, to protect the shared
  localStorage quota. Arrival is silent; the pending dot lights only when the active
  file's comment-stripped text already differs from the copy. The label reads "Before
  Claude's edits, 3:14 PM" (or "Before the agent's edits" without a name).

Reference store + migration live in `src/hooks/useDiffSnapshot.ts`; the pure
advance decision and label formatter in `src/lib/review-frontier.ts`.

### Raw view comment markers

Comment markers in raw view fold to a one-line pill by default: author plus
the first words of the comment (`.raw-marker-pill`). The full marker JSON
(`.raw-marker-json`) stays hidden until the marker is clicked, then renders
de-emphasized (muted, italic) instead of as highlighted content. Click again
to fold it back. Fold state is tracked per marker id in `RawView`
(`expandedMarkerIds`) and re-applied after each re-render, since folded is
the default baked into the generated HTML. The active-comment highlight and
the scroll-to jump flash still target the marker span itself, so both keep
working regardless of fold state. While editing in the raw view the source
editor draws the same pills and shares this fold state (App owns it and hands
both views the same set); see "Editing in the raw view" under Edit mode.

### Frontmatter

YAML and TOML frontmatter renders as document content above the first heading
(`.doc-frontmatter`), not hidden the way most renderers treat it. In a review
tool it is content: a skill file's `description` is the text an agent reads to
decide whether to load the skill, an ADR's `status` is a claim worth arguing
with. `remark-rehype` has no handler for `yaml` / `toml` nodes, so
`pipeline.ts` supplies one; keys get a `.doc-frontmatter__key` span for
styling and everything else passes through as text. `frontmatterKeys`
(`src/lib/frontmatter-keys.ts`) says which part of a line is a key; edit mode
asks it too.

The emitted text is byte-identical to the source, fences excluded, and that is
a correctness requirement rather than a style choice. Comments anchor by
searching the raw markdown for the text the DOM handed over, so any
transformation (a prettified key, a stripped quote, a re-wrapped fold) means
`insertComment` can't find the anchor and returns the document unchanged: the
comment vanishes with no marker and no error. Style it with CSS, never by
rewriting the string. `white-space: pre-wrap` is load-bearing for the same
reason.

Commenting on a field works through the normal selection flow. The marker
lands after the closing fence (see Protected containers under Comment format).

Relocation makes `cleanOffset` non-unique: every marker pushed out of the same
container lands on the same offset, so two comments on fields that share a
value (`false` in two booleans) can't be told apart by position. Two things
keep them apart:

- `MarkdownViewer` includes `contextBefore` / `contextAfter` in its highlight
  grouping key, joined on an explicit `\u0000` escape. Grouping runs before
  matching, so a key of offset plus anchor alone collapses the two comments
  into one group and paints a single `<mark>` on the first occurrence. The UI
  always captures context from the selection; the MCP route forwards whatever
  the agent supplied.
- When no context is supplied at all, `insertComment` resolves the anchor to
  its **first** match, since that path has no hint offset. Two such comments
  therefore refer to the same occurrence and sharing one highlight is correct
  rather than a collapse. That invariant is load-bearing: giving the MCP route
  a hint offset without also giving it context would reintroduce the collapse.

Neither is frontmatter-specific: the same collapse reproduces with two comments
on repeated text inside one code fence.

The plain-text offset drift is a red herring here: the two `---` fences stay in
plain space and are absent from the DOM, and the creation path resolves
correctly either way.

Edit mode draws the same box, line for line, so the switch moves nothing.
`richMarkdown.ts` classes the lines (`cm-md-frontmatter`, its `-open`,
`-close`, `-fence` and `-key`) and the fences are lines of a fixed height that
stand in for the box's padding: their `---` is transparent
(`cm-md-frontmatter-fence-hidden`) until the caret is inside, so showing it
moves nothing either. An empty block is left as source
(`cm-md-frontmatter-source`), where the reading view draws nothing.

### HTML comments

Ordinary (non-`@comment`) HTML comments render in the rendered view as muted
content (`.doc-html-comment`) instead of being dropped: in a review tool a
comment is often the thing a reviewer needs to answer. `rehypeSanitize` drops
comment nodes, so `rehypeRenderHtmlComments` in `pipeline.ts` runs between
`rehypeRaw` and sanitize and replaces each one with a `<span>`.

The `<!--` / `-->` delimiters are `::before` / `::after`, so the span's
`textContent` is the comment body byte for byte. That is the same requirement
`.doc-frontmatter` has: `insertComment` anchors by searching the raw markdown
for the text the DOM hands it, and any transformation of the emitted text makes
the comment vanish with no marker and no error.

The comment, delimiters included, is drawn in `--theme-text-secondary`, set
mono and at 0.875em, which is what sets it apart from the prose. It is body
copy, so it holds the 4.5:1 text minimum on every theme (lowest 4.99, on
Solarized): mixing in any `--theme-text-faint` put Solarized and GitHub under
it, and the delimiters, once faint, measured under 2.3:1 (#125). RawView's
`.raw-html-comment` uses the same ink, in italic. `server/theme-contrast.test.ts`
reads the colors out of `index.css` (resolving a `color-mix` if one comes back)
and checks every theme.

A comment renders inline when a sibling is non-blank text or a phrasing element
(`hast-util-phrasing`); otherwise it gets `doc-html-comment--block` and its own
line. A body containing a newline also gets `doc-html-comment--pre`, which keeps
its line breaks and puts the delimiters on their own lines. For that variant the
plugin trims only the whitespace next to the delimiters, so the emitted text is
still a contiguous substring of the source.

The plugin skips a comment whose value starts with `MDR_MARKER_PREFIX`. A
well-formed marker never reaches the renderer; a malformed one that survived
stripping stays hidden. RawView's `.raw-html-comment` lookahead is built from
the same constant.

`renderMarkdown` takes `renderHtmlComments` (default false) and
`hiddenCommentPrefixes` (default empty), so an option-less caller keeps dropping
comments. The app's settings turn rendering on by default and pass both to
`useComments`, `RenderedDiffView` and the live editor (`commentVisibility`,
which hides the same comments until the caret reaches one; see Edit mode), so
the views agree.

A comment is hidden when its body is empty or whitespace (CommonMark's `<!-- -->`
list separator is never a note), or when the body, after `trimStart`, starts
with an enabled prefix as a whole word. Matching is case-sensitive on purpose:
directives are lowercase or fixed-case while a person's note opens with a
capital, so `more` hides `<!-- more -->` and not `<!-- More thought needed -->`.
Each spelling a tool writes is listed instead (`toc` and `TOC`). The cost: a
fixed-case directive (`TOC`) or a lowercase one (`no toc`) also hides a note
opening with exactly those letters, which is what each tool's checkbox is for.

The shipped prefixes live in `DEFAULT_HIDDEN_COMMENT_TOOLS` in `settings.ts`,
one entry per tool with a stable `id`, in label order because Settings renders
them in list order. The stored setting, `hiddenComments`, is per tool, not per
word: `shownTools` (ids the reader unticked), `custom` (their own words), and
`customEnabled`. A word added to or removed from a tool in a later release
follows that tool's checkbox. `getEnabledHiddenCommentPrefixes` flattens it
into the list `renderMarkdown` takes.

#124's first version stored one `{prefix, enabled}` entry per word under
`hiddenCommentPrefixes`. It reached main but no release, so only people running
main have it. `migrateLegacyHiddenCommentPrefixes` converts it, erring toward
showing where per-word choices do not fit per tool: a tool is shown if any of
its words was off, and an own word that was off is dropped. Nothing that
rendered before is hidden after. `storedHiddenCommentSettings` holds the one
precedence rule (valid `hiddenComments`, else the converted legacy list), and
both `parseSettings` and the server's `sanitizeSettings` call it. The server
has to convert on read because its allowlist does not carry the old key and
would drop it.

Settings shows the list collapsed to one summary row under Render HTML
comments, next to the other display settings. Expanded, it is one grid:
a checkbox per tool, the tool's words beside it, and a final "Your own" row.

### Mermaid fullscreen view

Click the expand button (top-right of any Mermaid diagram on hover) to open the
diagram in a fullscreen modal with pan/zoom and a docked comment panel. The modal
preserves full commenting parity (read, create, reply, resolve).

### Edit mode

**Edit mode is a beta behind the `enableEditMode` setting** (labelled
"Editing (beta)" since the file actions joined it, see "File actions" under the
file explorer; the stored key kept its name so nobody loses the setting; off by
default). While it is off there is no Edit button,
`Cmd+Shift+E` and the palette's "Edit document" do nothing (`canEdit` and
`editAvailable` in `App.tsx`), and a tab left in edit mode opens for reading
with no pencil in the tab strip (`tabBarTabs`); turning it off while editing
flushes the pending save first.

A per-tab toggle (the Edit button on the toolbar's left,
`data-testid="live-edit-toggle"`; `Cmd+Shift+E`; palette "Edit
document" / "Done editing") swaps the showing view for one CodeMirror 6
editor drawn over the raw markdown; the buffer IS the file's raw text, byte
for byte. Edit mode edits in whichever view is showing: the rendered view
gets the rich editor, the raw view gets the source editor (see "Editing in
the raw view" below). The control stays mounted in both views
(`DocStrip.tsx`) so the layout never reflows on a view switch.
Edit mode is a property of the tab (`TabState.editMode`), so each open
document remembers its own state across tab switches; the tab shows a
pencil before its name while it is in edit mode ("Edit mode" in its
tooltip, in either view). The shortcut is a modifier chord because the editor is itself
an input: it works from inside the text (plain `E` would type), while other
inputs such as the search box or a comment box keep the chord.

The editor draws the document exactly like the rendered view, so the mode is
said rather than shown: the button keeps its pencil and reads "Done" while
editing, filled with the neutral tint every pressed toolbar button uses (no
crimson: that is for the review actions), the tab carries its pencil, and
there is a caret; nothing on the page moves or recolours. Entering edit mode
focuses the editor and puts the caret
on the first line fully inside the viewport (skipping blank lines,
marker-only lines, lines a block widget covers and lines holding inline
HTML or an image, which draw at another height once their source shows;
when nothing in the viewport qualifies, the nearest line above, never one
below the viewport unless a widget taller than the viewport covers the top
line, when it is the first eligible line after the widget), unless a text field such as the search box already
holds focus. The caret goes at the line's start, or, when the start
touches an inline span (a line that opens with `**Bold**`), at the first
position past the spans and outside any hidden atomic range such as a
review marker (`caretOffSpans` in richMarkdown.ts); a line with no such
position is skipped, and so is a code block's or frontmatter's fence line.
When no line qualifies at all, the caret goes past
the start line's hidden opening marks (`visibleTextStart`: after a link's
`[`, a `**`, an escape's backslash), so it sits at visible text. The caret
also enters quiet (`quietReveal`): no inline span, code fence or
frontmatter fence reveals until the reader's first selection move or edit,
so even a caret the fallbacks put on a span (a file that is one link) draws
no syntax, and one that lands in a code block does not push the page down by
its fences. The first key ends
quiet before its command runs, so a deletion never takes syntax the
reader cannot see: a plain Backspace or Delete that would remove a hidden
character (Backspace right after a link's hidden `[`) only reveals and is
swallowed (one that would break or join a hidden fence line goes to the
fence, `keepHiddenFences`), one that removes a visible character ends quiet in its own
edit, and any other key ends it in the keydown (`RevealGuard`). The page
does not move.
Coming back to a tab left in edit mode does not take focus (a keystroke
meant for the page would land in the file); the reader clicks into the text.
The button is one fixed width for both words, its pencil pinned to the left
edge so it stays put when the word changes, and it is an action button,
not a pressed toggle (its words change, so its accessible name does:
"Edit document" / "Done editing"). A 16px save slot sits left of it
whenever it is there, empty while reading, so entering edit mode adds no
width to a row that may wrap (`data-testid="save-state"`, `data-state` idle /
saving / saved / failed). While editing, a
save that lands within `SAVE_SHOWN_AFTER_MS` (400ms) of the keystroke shows
nothing; typing still unsaved by then (`useEditMode`'s `saving` for the
debounce, then `getSaveState` while the write is pending or out) shows a
clock, and once that save lands, a check for `SAVED_SHOWN_FOR_MS` (2s). The
slot is left of the button in a row aligned right, so neither it nor its
icons move anything: an earlier "Saving…" / "Saved" label there shifted
every control to its left. The words go to an always-mounted polite live
region (`data-testid="save-status"`). A write that was refused or failed
never shows the check. A failed one turns the slot into a red warning button
("Couldn't save. Show details") while any open file's write failed, in or
out of edit mode and with editing off (the slot is otherwise only there
when editing is available), until a write lands; it is what stays once the corner notice is dismissed, and a click
shows the notice again (`onShowSaveFailure`). A tab
switch clears the icon and times the clock afresh, even when both tabs are
saving. The bordered toolbar controls (this button, the comments pair,
Critique, Exit focus, a faded Hand off) share `--color-control-border`, the
muted text colour at 38%, because `--color-border` all but vanished on the
light themes. (A toolbar edit cluster next to the
mode control was tried and dropped as cluttered and redundant with the
pill; the toolbar carries no formatting controls.)

Block structure can be changed by command as well as by editing the markers
themselves (below): `blockCommands.ts` binds
`Cmd+Shift+1`..`6` to set the heading level of every selected line,
`Cmd+Shift+0` to make them paragraphs, `Cmd+Shift+7` / `Cmd+Shift+8` /
`Cmd+Shift+9` to toggle a numbered / bulleted / task list (lines already in
that kind of list go plain), each replacing whatever leading syntax the line
had (a list marker with its task box, hashes, or a quote chevron;
indentation is kept). A selection that ends at the start of a line does not
include that line. `Cmd+Shift+X` strikes through, `Cmd+E` wraps in
backticks, `Cmd+Shift+K` makes a link (`Cmd+K` is the palette).
`Cmd+Shift+'` (the `"` key) toggles a quote and `Cmd+Alt+C` a code block
(`Cmd+Shift+.` reaches the app as `Cmd+.` on macOS, which is focus mode,
anything with `Q` sits too close to `Cmd+Q`, and `Cmd+Shift+C` opens the
browser's inspector): Code block fences the
selected lines (verbatim) or, inside a fenced block, drops its fences, and
any other block kind picked inside a fenced block lifts the lines out first
(`toggleCodeBlock`, `runFormat`; the shortcuts run through `runFormat` too,
so they get the same lift). A selection with either end inside a code block
counts as code; an indented code block has no fences to drop, so a block
command there does nothing. Block commands leave marker-only lines and code
lines alone, and an ordered list numbers only the lines that take a marker.
The pill's block picker lists the kinds
in shortcut order, numbered before bulleted, with the chord beside each.

**Soft line breaks** (`src/editor/softBreaks.ts`). With Keep line breaks
off, the reading view draws a single newline inside a paragraph as a space,
so a file wrapped at a fixed width flows as whole paragraphs. The editor is
line based, so a `softBreaks()` StateField replaces each such newline (with
the spaces before it and the next line's indent or `>` marks) by one space
widget, which joins the two source lines into one visual line; the ranges
are atomic, so the caret steps over the join as over a space. Backspace or
Delete at a join (`deleteSoftBreak`, run first by richMarkdown's marker
deletion) removes the whole join, so the words meet; without it Backspace
would take a joined quote line's hidden `>` (no visible change) or stop at a
comment marker that starts the joined line (the marker stays). Paragraph and
Task nodes from the syntax tree decide what joins; the continuation's prefix
ends at its last parsed `QuoteMark`, so a literal `>` in the text stays. A
hard break (two trailing spaces, a backslash, also inside emphasis) stays a
break, and frontmatter never joins. With Keep line breaks on, only a newline
inside inline code joins: `remark-breaks` turns newlines in text into breaks,
and inline code is not text, so the reading view draws a space there either
way. Enter and Shift+Enter in such code (`breakInCode`) would seem to do
nothing, so they close the code before the break and open it again after.
While the diff overlay shows, a line it marks or draws removed text before
stays a line of its own, since a join would hide both. CodeMirror only takes
decorations that replace a line break from a field, not a view plugin. A
joined line counts as part of the line before it for block spacing
(`joinedLines`, read by `addContextClasses` in richMarkdown.ts), so a list
item or quote ends where its visual line does. Enter inside a paragraph
(`insertParagraphBreak`, above the markdown keymap) adds a blank line of the
same prefix when the plain Enter would leave the caret on a line that
continues the paragraph, so it starts a new paragraph instead of an
invisible soft break; lists keep the markdown keymap's Enter, except on a
later source line of an item's first paragraph (after a line break, a
hard-wrapped line drawn joined, or any newline with Keep line breaks on):
there `continueListItem` starts the next item, as Enter does on the item's
first line, carrying the text after the caret, keeping a loose list's blank
line and numbering the items below on (past standalone comment markers,
which split the parsed list but not the rendered one). When the item goes on
after a blank line (a later paragraph), it opens a new paragraph in the item
instead. It steps aside where a wider number (9. to 10.) would leave an
item's later lines under-indented. The keymap wrote only the indent, a blank
line in markdown, which made the list loose and renumbered the items below
for an item that never got its marker (#465). Enter at a
join splits there, and Enter over a selection takes it out first. Each step
is built as its own transaction without dispatching, so the comment filters
see it as typed (a comment anchor the edit lands in is rewritten), and the
steps go out as one unfiltered transaction, one undo step. The space between two top-level blocks
(their blank lines) is not a caret stop, the way a word processor treats
the space after a paragraph (`src/editor/blockGaps.ts`: `blockGaps`, made
atomic ranges by `blockGapField` and `blockGapAtoms`; blank lines inside a list, quote or
code block are content and stay reachable, though extra ones in a row in a
top-level list fold into the first until the caret is among them:
`foldListBlanks`). A click in it, or below the
last block, puts the caret at the end of the block above (`gapClick`; left
to the atomic range it could land at the start of the block below, which
for a heading is before its hidden `##`). Up and Down step over it to the
line beyond at the caret's column (`moveOverGap`), never inside the block's
own marker (`## `, `- `, `> `, `1. `, `- [ ] `, drawn in the margin on the
caret's line) and into a code block on its first or last code line, not its
fence; Down on the last block stays at its end. A table or a drawn diagram
past the gap is left to the keys that open it (`stepIntoGrid`,
`stepIntoDiagram`), which find the line beyond the gap with `arrowLine`, so
one press opens it from the block above or below. Backspace at a block's
start and Delete at its end join the two blocks across the gap; Enter at a
block's end is how a new paragraph starts, and Backspace or Delete on that
empty line, or on one emptied again, removes it whole in one press
(`deleteEmptyLine`), where the plain commands took a press per hidden line
break. The caret goes to the end of the block above (Backspace) or the
start of the one below (Delete). The gap loses the empty line and the blank
line Enter opened with it, so a block emptied in place loses only its own
line (a cleared item in a tight list leaves one list), keeping one blank
line where there was more than one or where the block below would
otherwise join the one above (`JOINS_ABOVE`: a paragraph, table or `---`
under a paragraph, quote, list or table); a line break (Shift+Enter) left
with nothing after it goes too. Other keys that would otherwise leave
markdown the reading view cannot show (`enterKey`, `joinAcrossGap`,
`tabInProse`, `insertLineBreak` in softBreaks.ts, and the
`caretPlacement` filter):

- Enter on the empty line between blocks does nothing (markdown has no
  empty paragraph); Enter at the start of a paragraph or heading opens a
  line above it with the caret there (in a heading it used to split the
  `##` from its text); Enter at a heading's end opens a line below with a
  blank line between, as after a paragraph.
- Shift+Enter in a paragraph, list item or quote is a line break: two
  spaces and a newline, then the quote marks or the item's indent. Typing
  on the line after one does not get the blank line `separateTyping` adds
  (`HARD_BREAK`). In a heading, at a paragraph's start, or with Keep line
  breaks on, it is Enter (or the default newline).
- Delete at a block's end, or Backspace at a paragraph's start, joins the
  two blocks across the gap, the block below giving up its marker
  (`First paragraph.Heading`, not `First paragraph.## Heading`). Next to a
  code block, table, diagram, rule or frontmatter it does nothing, and so
  where that code, table or rule sits inside a list item or quote. Inside
  frontmatter the keys are a code editor's, except that nothing joins onto
  or across a `---`/`+++` line. Markers and blocks are found past a line's
  indent and the spaces after its marker; nothing after a heading's `#`s is
  a marker (`## 1. Introduction` keeps its number, and the caret can sit
  before it). Two
  blocks that touch (no blank line between) follow the same rules over the
  bare line break (an indented fence included), so a fence never runs onto
  a heading; inside one list or quote the editor's own keys apply, except
  across the edge of a fence, table or rule nested there. A list gives up
  only its first item, and the rest keeps a blank line above it so it stays
  a list (`2. second` cannot start right under a paragraph).
- Tab in a paragraph or heading does nothing (four spaces would turn it
  into code); lists and code still indent.
- A caret the reader moves (click, Home, Cmd+Left, an arrow, Cmd+Up) never
  lands inside a heading's, list item's or quote's marker, or before a
  list item's continuation indent: it goes to the text's start. Left from
  the text's start goes on to the line above. Cmd+Down, which would land on
  the blank line after the last block, stops at that block's end.
- A list item's own text on a line after its first (a Shift+Enter break)
  sits under the item's text (`cm-md-li-cont`, its source indent hidden),
  as in the rendered view.
- More than one blank line in a gap draws as one, as the reading view
  closes them up (`foldExtraBlanks`), except in the gap the caret is in.
- The empty line Enter or Shift+Enter puts the caret on is recorded when
  the key makes it (`markOpenLine` / `openLineField` in richMarkdown.ts,
  read through `openLine`), never guessed from the blank lines around the
  caret, so a blank line already in the file (in a code block, a loose
  list, under a line ending in a backslash) is never taken for one. It is
  drawn as the line it becomes once typed in, a paragraph line or a list
  item's next line, so the first keystroke moves nothing below it. Left
  empty, it is tidied away by undoing the key exactly: the record keeps the
  key's inverse change and the document it left (`openLineUndo`), so what
  was there before comes back byte for byte (a hard break the line already
  had, the file's own ending, a quote's prefix, a comment marker whose
  stored anchor Enter rewrote). Only while the line is still empty (bar a
  quote's marks or an item's indent) and the document is still what the
  key left (typing on the line and deleting it again counts); after any
  other change the line simply stays. The empty check also keeps a split
  paragraph (Enter in its middle carries text onto the line) and a redo
  that replays the key with the typing grouped with it. Backspace there
  puts the caret back where it was before the key, or at the end of the
  block above when the key was pressed at a block's start. It is tidied when the caret
  moves off it (`tidyOnLeave`, a transaction filter on `select` moves that
  change nothing), when the editor loses focus to something else on the
  page, when edit mode ends (`tidyOpenLine`, from LiveEditor.tsx), and by
  one Backspace or Delete on it (`deleteEmptyLine`). Switching to another
  window does not tidy it. A key that replaced a selection records nothing
  (undoing it would put back what the reader deleted). Undo and redo carry
  the record (`openLineRecord`, via `invertedEffects` in `openLineHistory`):
  a redo that leaves the document the key left records it again, caret and
  all. Typing grouped with the key comes back with it, and the line counts as
  open again once that is deleted (#365). A line holding a `>` past the prefix
  the key wrote is not empty: it was text on the line the key split. A tidy carries it too (`tidiedOpenLine`), so undoing a tidy brings
  the line back still open, and leaving it again tidies it again.
  Up and Down from it step to the block beyond, and a click in its gap
  stays on it.
- Shift+Enter at a join (a hard-wrapped line drawn as one) turns the join
  itself into the line break.

The caret can still sit on a
blank line Enter just made, or one a range move crosses: typing there
starts a paragraph of its own (`separateTyping`, a transaction filter): the
first keystroke also adds a blank line on each side that would take the
line in (a paragraph, quote, list or table above; a paragraph below), so
the text does not fold into the paragraph next to it on the next draw, and
a lone `-` does not turn the paragraph above into a heading. One undo step;
only typed input (not paste or IME composition), not inside a list, quote
or code block, not in frontmatter, and not with Keep line breaks on. The editor's
markdown parser is patched once (`keepMarkerLinesInParagraphs`) so a line
that starts with one of mdr's markers followed by text (where
`insertComment` puts a marker for an anchor at a wrapped line's start) stays
in its paragraph: CommonMark otherwise lets the HTML comment start an HTML
block there, which split the paragraph and drew the rest of the line as raw
HTML. Not when the text after the marker starts a block (a list item glued
to a marker line by Backspace): the reading view reads that as the block.
mdr never writes that shape, so the editor repairs it once as it opens, on
the tab's own text: after a loading tab's text arrives (`textLoading`, which
also holds while a failed first load waits on Allow or Retry), never on text
that changed since, and not while it is read-only (`moveGluedMarkers` in `comments.ts`, run by
`LiveEditor`):
markers glued in front of a list item's dash, a heading's hashes, a quote's
`>` or a table row's `|` move past them, where `restorePoint` puts one
(escaped, as any moved marker is). Each line's move is checked first and
left out if it changes the clean text, the comments `parseComments` reads,
or the passage any of them marks (a `|` that opens prose is not a table).
Markers glued to a fence or a thematic break (`* * *`) stay, as do lines in
frontmatter or code, including indented code and a fence left open, which
the editor's parse tree finds (parsed up to the last line that opens with
a marker, in small slices for up to about five seconds, and only when
there is one). The move is saved like an edit, kept out of Undo, and carries
`markerRepair`, so table auto-format does not take it for typing and
`keepComments` leaves it alone (#457). Not repaired: markers glued after a
quote's or list item's own marks (`> <marker>- item`), and the shape
arriving after the tab's text (an agent's rewrite, a Reload, a paste into
an empty file), until the editor next opens.
A marker alone on a line inside a paragraph still splits it (the reading
view, which strips the whole line, does not). A list that follows a
paragraph line with no blank line between gets the paragraph gap on its
first item (`cm-md-li-after-text`). A list that opens the document keeps
its first item's margin above it (and that item's paragraph or heading
margin, collapsed with it), since the reading view drops only the list's
own top margin as the page's first block (#465), and a quote that opens it
keeps its paragraph's. A table or a diagram there keeps its own margin, as a
transparent border (`cm-md-block-first`). Blank lines above the first block
draw nothing (`leadingBlanks`, folded as a hidden comment's lines are) but
for the one the caret is on. An item that holds only a list (`bare` in
`listSpacing`) takes no height, so its marker sits beside the list's first
item (`cm-md-li-bare`); the caret on its line gives the height back (not
during quiet entry), and Up and Down stop there (`isBareItem` in `moveOverGap`).

The code and revealed-table slabs (`cm-md-code`, `cm-md-source`) paint their
background on a `::before` pseudo-element at `z-index: -3`, not on the line:
CodeMirror draws the selection on a layer at `z-index: -2` under the
content, so a background on the line itself hides any selection inside the
block. The scroller is a stacking context (`z-index: 0`), so -3 sits under
the selection layer and above the sheet.

Tables edit as a grid (`tableCells.ts`). The table stays rendered: a click
on a cell turns just that cell into a plain-text field
(`contentEditable="plaintext-only"`, `data-cell-editing`) holding the
cell's markdown, and every keystroke is written into that cell's span of
the source through the main editor (`userEvent: 'input.type'`), so undo,
autosave and the diff overlay see an ordinary edit. Only the changed stretch
is written (`cellEdit`): a typed pipe is escaped, a line break becomes a
space, and edge spaces are left to the cell's padding. A backslash or pipe
beside the change is rewritten with it, so no keystroke can turn an
escaped pipe into a cell separator (a backslash typed before one is
refused, and the field goes back to what the source holds), and a cell
ending in a backslash gets a space before the pipe that closes it. The editor's
selection is parked in the open cell's source (unfocused, so nothing
reveals), which is how the block picker and the table commands know the
cell. The grid keeps its DOM across edits (`HtmlBlockWidget.updateDOM` ->
`syncTableCells`): same-shape changes update cells in place so focus and
caret survive, and a row or column coming or going redraws the table and
reopens the field in the same cell. Columns hold their rendered width while
a cell is open (`lockColumns`), so a cell showing its markdown (a code
span's backticks) wraps instead of shifting the grid. Keys in an open cell:
Tab / Shift+Tab walk the cells (Tab past the last adds a row); Enter moves
to the cell below, and in the last row adds a row, list-like, while Enter on
an empty last body row removes it and leaves the table; ArrowUp / ArrowDown
move by row and leave the table at its edges; ArrowLeft / ArrowRight cross
to the neighbouring cell at the text's edge; Escape leaves the table below
it (a table that starts or ends the file gets a line added to land on);
`Cmd+Z` / `Cmd+Shift+Z` undo and redo through the editor; `Cmd+A` selects
the cell's text (left to the editor, it selected a stretch of the document
around the table); keys an input
method is composing with are left to it. Moving onto a cell the grid cannot
hold (HTML in it, or missing from a short row) puts the caret in that
cell's source instead. Rows Tab or Enter added that are still empty when
focus leaves the table are dropped (`finishTable`), and before the editor
goes or Edit as markdown shows the source (`flushTableGrids`), so a switch
to Read right after Tab does not save a blank row. Arrowing onto a table from the line above or below steps
into its grid rather than over it (`tableGridKeymap`), and a caret the
editor puts in a cell any other way (a menu command, the keyboard) opens
that cell too (`tableCellRedirect`). The open cell's row gets a grip in the
margin, where the line handle sits for other lines, and a right-click on a
cell opens the same menu.

A table with a body row wider than its header is not a grid at all
(`tableAt` returns null): the renderer drops the extra cells, and
rewriting the table would turn them into a new column.

The table's source shows only for a selection reaching into it, a cell
holding HTML other than a comment marker, an active find match the grid does
not show (where a link goes), or **Edit
as markdown** from the table menu (`tableSourceField`): that one keeps the
table as source, caret in the cell the menu was opened on, until the caret
leaves the table. While the caret is in the source, `tableAt` reads the
table from the syntax tree (rows of trimmed cell text plus a column
alignment, split on the row's `TableDelimiter` pipes, so an escaped pipe
stays in its cell, and so does a pipe inside a comment marker's text) and
every command changes that model and writes the whole table back with its
pipes re-aligned (`serializeTable`: padded cells, a delimiter row that
carries the alignment), leaving the caret in a target cell. Tab and
Shift+Tab step between source cells (Tab past the last cell adds a row),
Enter moves to the cell below (adding a row at the bottom); both fall
through to their defaults outside a table (`tableKeymap`, high
precedence). The block picker, from the grip, a right-click, the line
handle or the pill, offers the table's commands instead of block kinds
while the caret is in one (`FormatState.table`, `BlockPickerMenu`
`table`): Row above (never above the header: that is the first body row),
Row below, Column left, Column right, Delete row (never the header), Delete
column, Align left / center / right (picking a column's current alignment
clears it), and Edit as markdown. The picker opens below its anchor, or
above it when there is no room below, inside the window either way and
again on resize, and scrolls in a window shorter than it
(`BlockPickerFrame`, `placeMenu`). A column's alignment shows in both views
(`.prose :where(td, th)[align=...]`, since the typography plugin's
`text-align: start` would otherwise win over the `align` attribute). The
pill's picker button reads "Table". Typing in a cell does not re-align
(that would move the caret and the columns under the reader's eyes);
instead `tableAutoFormat`, a view plugin, remembers a table edited while
the caret was inside it and writes it back aligned once the caret leaves
the table or the editor loses focus, deferred out of the update. A table
the caret only passed through is never rewritten, an edit that left the
block no longer a table rewrites nothing, and an aligned table is not
rewritten (no transaction). `LiveEditor` calls `flushTableFormat` before
destroying the view, so a switch to the reading view aligns the table
first and the save that follows carries it. Mermaid and other fences keep
plain source editing on purpose.
`Cmd+B` / `Cmd+I` wrap the selection or the word at the caret in `**` / `_`,
or unwrap it when the marks are already there, inside or just outside the
selection, or when the selection sits anywhere inside a bold or italic span
(the span's mark nodes are removed). The same commands back the formatting
controls on the selection pill while editing: `CommentForm` takes
`editTools` (`getState` / `run`, wired in `App.tsx` to
`LiveEditorHandle.format` / `formatState`) and, when given, draws after the
Comment action a divider, Bold, Italic, Strikethrough, Code and Link
buttons (`aria-pressed` from `formatStateAt`, which reads the syntax tree
around the selection) and a block picker (`data-testid="block-picker"`)
naming the block kind under the selection and opening `BlockPickerMenu`:
Text; Heading 1 to 6; Numbered, Bulleted and Task list; Quote and Code
block, grouped with separators, in shortcut order, the chord beside each
and the current kind filled red. Every control prevents mousedown focus, so
the editor keeps focus and its selection and the pill stays up for the next
action; the state is re-read after each command. As in the reading view, the
pill waits for the mouse to be let go (`selecting` in `useSelection`): one
shown mid-drag sat under the cursor and could take only the words selected so
far. A drag let go over the pill of the selection before, or over "Re-anchor to
selection", is taken up at once, so a click there acts on the new words (#577).
The editing pill carries
no template chips and no overflow: the templates show once Comment opens
the form. Link wraps
the selection as `[text]()` with the caret between the parentheses, or, on
a selection already inside a link, selects where it points (not an address in
its text, which the parser makes a URL node of the link too: `linkTail` tells
them apart, here and in `inlineMarkSpan`). Its key never falls
through, as CodeMirror's own Mod-Shift-k deletes the line. The reading view's pill
is unchanged.

Right-click in the editor opens the same context menu as the reading
view (`LiveEditor` `onContextMenu`, the app's `handleViewerContextMenu`):
on a comment anchor the comment's menu, otherwise the selection menu
(Comment, Copy, Copy as Markdown), and with nothing selected the word under
the pointer is selected first. In both views a right-click on a bare word
now selects it (`selectWordAtPoint`: locale-aware word boundaries through
`Intl.Segmenter` where available, so a word in a script written without
spaces is one word and not the whole run; a single character is no word)
rather than falling through to the
browser's menu, `useSelection` spares that live range from the mouseup
that would clear it, and the menu resolves the live selection itself
(`resolveLiveSelection`) since the app's capture trails by a debounce.
Copy as Markdown while editing copies the editor's selected source with
the comment-marker bytes removed (`LiveEditorHandle.selectedMarkdown`); in
the reading view it takes the painted selection, else the live range, else
the selection the menu was opened on, found again by its text near its
offset (`rangeForSelectionInfo` in `App.tsx`), so a keyboard or bare-word
selection that was never painted still copies.

Commenting works in a table's grid as in the text around it. A drag across
cells that are not open selects their text (the press is held off from the
browser so the editor's caret stays put, and the range is set by hand from
the pointer), while a plain click opens the cell; a selection inside an open
cell works too. A drag that leaves the grid goes on as the editor's own
selection, from the pressed place in the cell's source to the pointer
(`sourceOf` in `tableCells.ts`), since Chromium cuts the browser's selection at
the widget's edge; the table shows its source from there on, as it does for a
drag that comes in from the text, and keeps it when the drag comes back into
one cell (`showTableSource`), which would otherwise open that cell and lose
the selection (#536). The comment's words then hold the rows' pipes, which
`stripAnchorFormatting` reads as cells. The grid paints each comment's anchor itself
(`mark[data-grid-comment]` with the editor's highlight classes, from
`commentAnchorsIn`), since the editor's decorations cannot reach into a
widget: an open cell by offset, a rendered cell by the anchored words
nearest where the offset says. `tableHighlights` repaints after an edit and
when the active or sent comment changes; `anchorTops` measures a painted
grid mark for the margin rail, since `coordsAtPos` inside a widget only
gives the table's top. Clicking a highlight in a cell opens the cell and
makes that comment active (`tableCommentClick`). A cell holding a comment
marker is edited in place like any other: the field shows the text without
the marker (`cellText`), text typed where a marker sits goes in before it,
and a deletion keeps the markers at its edges, so the comment layer's
`anchorSync` keeps the comment on its words. The marker that rewrite writes
goes through the same `escapeMarkerJson` as `serializeComment` (`markerText`),
so the row's pipes in the context it reads from a table row stay escaped.

Commenting is a deliberate gesture while editing. A mouse selection in the
reading view opens the comment form at once (that is the reviewer's primary
gesture); in edit mode `useSelection` is given `mousePending`, which routes
mouse selections through the pending flow: the editor keeps focus and its
selection, only the collapsed pill shows, typing replaces the selection, and
the pill follows the native selection so it goes away when that collapses.
`Cmd+Shift+M` opens the form on the selection; with no selection it first
selects the sentence at the caret (`LiveEditorHandle.selectSentence`). Two
accents keep the two surfaces apart: red is the pen (the editor's caret,
selection, the canvas cast and the status bar's Editing),
amber is the conversation, so the
comment form, the rail's textareas, the popover, the active card and the
active anchor in the editor all focus and ring in the comment ink, and the
selection painted in the editor turns amber too once a comment is being
composed on it (`data-composing` on the app root while editing with a
committed selection), so one surface at a time looks like where typing
goes. The card's
Edit action reads "Edit comment" while the document is editable
(`[data-edit-mode]` on the app root shows the suffix). Clicking a card
reveals its anchor rather than relocating the page: an anchor already on
screen stays put (and so does the caret), one off screen comes in by the
nearest edge with a margin (a third of the way down when it was below), the
same rule in both views, and a comment left active from the other view does
not move the page on mount. Focus never lands on nothing while editing: when
a comment box, reply or card closes (Escape, Cancel, a sent reply) the editor
takes focus back with its caret where it was.

Inline syntax (emphasis, strikethrough and code marks, link brackets and
URLs, autolink brackets, escapes) is revealed per span, as in Obsidian: a
span shows its marks only while a selection touches it (the caret inside it
or on either edge, so Backspace after a closing `**` sees what it deletes,
or a non-empty selection overlapping it), and a caret in bold inside a link
reveals both. A link's or image's tail (`](url "title")`, `][label]`, `][]`)
hides and reveals as one range (`linkTail` in `linkRefs.ts`), so the spaces
between a URL and its title go with it; an image draws as its alt text, a
badge inside a link as that text, linked. A reference (`[x]`, `[x][]`,
`[text][label]`, `![alt]`) is a link only when the document defines its label
(`isUndefinedReference`: CommonMark matching, case folded and whitespace
collapsed, against the tree's `LinkReference` nodes, cached per tree);
otherwise it is literal text, brackets and all, as the reading view draws it,
and nothing in edit mode treats it as a link (no link style, no reveal, not a
span for the caret rules, its brackets kept in outline text, and the link
command wraps it rather than editing it). Definitions are read from the
block structure only (none in frontmatter; a label over quoted lines without
its `>` marks), once per state. A footnote call (`[^1]`) counts as defined
when a `[^1]:` definition opens a line; one without stays literal, and a
caret label holding whitespace is an ordinary reference, as in GFM. The parser nests the links of `[a [x] b](/u)`, and which one the page has
depends on whether `[x]` is defined (a link cannot hold another), so
`isUndefinedReference` also answers for an outer link that holds one. The rest of the line stays drawn, so a click in plain text
moves nothing (`INLINE_SPANS`, `inlineMarkSpan` and `touchedSpans` in
richMarkdown.ts). The marks are hidden, not atomic: a caret arrowing onto a
span's edge reveals it and then walks through its marks a character at a
time. Two things hold the reveal still (`revealField`): a span revealed
before an edit (typing, deleting, an input method's composition) stays
revealed until the selection moves some other way or the caret leaves the
line, so typing after a closing `**` does not hide the marks and jump the
word; and a mouse selection freezes the set from the press to the release
(`revealFreeze`), then reveals what it touches, so source never appears
under the pointer mid-drag. A press with no release (a drag of the
selected text, a Ctrl+click menu) ends the freeze on dragstart, dragend,
drop, pointercancel, contextmenu, any key (ahead of the key's command) or an
edit, but not on a selection move CodeMirror does not call the pointer's:
WebKit drags its own selection along when the press also brought the focus back
to the editor, and that arrives as a plain move; one set of window listeners per view
(`RevealGuard`) is removed on every ending, whichever path ends it, and
when the view goes. A composition's freeze starts with CodeMirror's
compose edits and ends on the first selection move or edit while
`view.composing` is false, on a click or tap (`select.pointer`, whatever
the view reports), or on a focus change, not on compositionend (Safari can
leave it out); ending it leaves a mouse selection's freeze alone. A held
span is let go when a change rewrites its text or leaves it off the
caret's lines, a file sync included, except while composing: each
candidate replaces the last, so the span is only mapped and shows while
the parse still has a node of its kind there. The reveal reads the same parse the
decorations are drawn from (`richTree`). Shift+arrow selection reveals as it goes.

Text the reading view draws as other text goes the same way, by the same
reveal (`src/editor/inlineText.ts`: `inlineTexts`, one list for the document,
cached per parse, that the decorations, the reveal and the caret helpers all
read): a character reference as its character (`&amp;`), a run of spaces and
tabs as one space, or none at the edge of a line or past a mark that hides,
the backslash of a hard break as nothing. The space that keeps a backtick
apart from a code span's marks hides with the marks (`codePadding`). A
paragraph line that holds only a character markdown does not count as blank
(a non-breaking space, U+2028) is text: use `isBlank` (`blank.ts`), never
`trim()`, to ask whether a line is empty. The list is rebuilt on every key, so
it reads the document as one string rather than line by line.

Raw HTML blocks (`src/editor/htmlIslands.ts`) are drawn as the reading view
draws them. An island is a run of blocks from one that opens an element
(`<details>`, `<div align=center>`, a paragraph with an `<h3>` in it or nothing
but tags) to the one that closes it, markdown between them included, since the
page nests all of it. The run goes through `renderMarkdown` and the sanitizer
whole, with the document's reference definitions, and is one block widget
(`HtmlIslandWidget`); it is source while the selection touches it, and the arrow
keys step in. A press opens the source with the caret at the pressed words
(`sourceAt`) and a drag selects from there (`islandPress`); one on a
`<summary>`'s triangle opens and closes it. Which `<details>` stand open is kept
for the page's life by file and text (`src/lib/details-state.ts`), so they stay as
they were across a view switch and an edit. The margins at
its two edges are taken off the drawn elements (`takeEdge`) and counted by the
spacing pass (`LineKind` `html`), as they collapse with the neighbours' on the
page. In a list item it is set in with the item. HTML the page draws nothing for
(`<a id="top"></a>`, a script) is hidden as a hidden comment is, with the margin
of the empty paragraph it may leave (`emptyMargin`). Kept as source: an element
nothing closes, one in a quote or on a list item's own line, and an island with a
review comment (or text one is on), a diagram or a footnote in it. Each is rendered with only the
definitions it uses (`usedDefinitions`), and cached by its source.

A line separator (U+2028, which text copied out of some notes apps carries)
breaks the line in Safari's engine, the desktop app's, and in no other. One that
ends a line whose break the page keeps leaves an empty row there, so it gets the
zero-width row of `cm-md-empty-row`; the spaces after one inside a line are
collapsed at the start of the row (`lineSeparators` in `richMarkdown.ts`).

Below the last block the page has that block's margin. `addContextClasses` works
out the rest of it, past what the last line and the blank line a file ends in
draw, from the same margins as the gaps between blocks. The content takes it as
`--mdr-page-end`, so a page scrolled to its end stays put on a switch.

HTML tags in a line of text (`src/editor/inlineHtml.ts`) hide the same way, and
the element's look stays: `htmlElements` pairs each block's tags, a mark gives
the text between them the page's own element (`<kbd>`, `<sub>`, `<b>`), so the
page's own styles apply, and both tags show while the selection is anywhere in
the element. A tag the page has no element for (`<name>`, a placeholder, which
the sanitizer drops) shows nothing in either view, and reveals on its own. A
`<br>` is a break in the row (`breakAt`: at a line's end the line's own end is
the break, or with line breaks kept, one of two). Spaces collapse across a
hidden tag as on the page, and the ones beside it come back with it
(`InlineText.beside`). Kept as source: a paragraph with a block, table, form or
raw text element in it (`NOT_TEXT`: on the page it is not one line of text), one
with a tag that runs over two lines or with a `<!...>`, `<?...?>` or CDATA
section (the page ends those in another place than markdown does), one with
more than 50 elements open at once, a `<kbd>`, `<code>` or `<q>` over two lines
(it is drawn with something at each end), and an element with a look of its own
that is never closed. Find reads the text on the two sides of a hidden tag as
one, as it does in the reading view. Known limit: a browser kerns
only within a run of letters, and a hidden tag or mark splits one, so a pair
such as `w,` around it sits up to a pixel or so wider than on the page.

The two views parse with different parsers. Where @lezer/markdown does not
take inline syntax the reading view's does, `readingSyntax.ts` adds it to the
editor's, giving the node lezer has for the construct so nothing downstream
knows: `~one tilde~`, `http://localhost:3000`, `<!---->` and comments with
`--` in them, `[[1]](url)`. And it leaves as text the `<` that lezer takes for a tag and the
reading view does not (`x < y and z > w`, `<order_id>`): text a reader sees must
never hide. `inlineText.test.ts` compares the text of both
views' output for each.

Images are drawn as the reading view draws them, wherever they are
(`src/editor/inlineImages.ts`, used by the walk in richMarkdown.ts): a
markdown image mid-sentence, inside a link (a badge), in a heading, a list
item or a quote, and an HTML `<img>` tag, inline (`HTMLTag`) or as an HTML
block that is only the tag (`HTMLBlock`, its line `cm-md-html-image`). Other
HTML stays source, and so does an image whose source runs over two lines
(a plugin may not replace a line break). A paragraph that is only a markdown
image stays the block widget below (at the top level; in a list item or a quote
it is drawn in its line, which has the item's inset and the quote's rule), and a table draws its images in its grid
(measured again when a cell gains one in place or on leaving the cell, and
rendered with the document's reference definitions when a cell holds an
image). The element is the
one the reading pipeline makes from the same source (`imageHtml`:
`renderMarkdown` then `sanitizeRenderedMarkdown`, so `rewriteLocalUrls`
resolves a relative `src` against the open file and the sanitizers keep the
same attributes, `width`, `height`, `alt`, `title`, `align`; cached per
source), with class `cm-md-image`; a reference-style image is rendered with
the document's definitions beside it (read once per parse), and one with
no definition stays text, as on the page; `![alt]()` is an inline image,
not a reference. An image is one inline span (`isSpanNode` adds the
`<img>` tags to `INLINE_SPANS`'s rules): while the selection touches it its
source shows in its place, under the same caret, drag, IME and pinning rules
(`revealField`), as the lone image's block widget shows its source; its line
changes height then, as that one does. Hidden, its range is atomic, so the
arrows step over it whole, a caret reaching either edge reveals it, quiet
entry's first Backspace or Delete next to it only reveals it
(`hidesInline`), copy copies the source, and the entry caret skips it
(`caretOffSpans`, `visibleTextStart`). The page sets every image as a block
(Tailwind's preflight), so an image splits its line there: the editor
hides the spaces that would open the next row (after the image, or after a
badge's hidden link tail; not at a line's end; a Backspace just past them
moves the caret to the image instead of deleting them unseen, as does a
word delete; a range selection that meets a hidden image at its edge
reveals it, so the spaces it selects show), drops the
soft-break join
right after one (`cm-md-after-image`, CSS), draws the empty row the page's
`<br>` leaves right after one (`imageBreak`, `cm-md-empty-row`), and takes CodeMirror's zero-size caret buffers
(`img.cm-widgetBuffer`) out of the flow (`position: absolute`), or each
would hold an empty row of the line's height. That holds on every line: in the
flow, a buffer lets the line break beside each hidden mark, so a `)` after a
bold word could wrap alone where Read keeps it. A line of nothing but hidden
marks (`# ` just typed, a quote's blank `>`) gets its height from the empty
span of the first hidden mark instead (an edge of no width in sum, CSS). A margin
marker alone on the caret's line (`#` before its space) has no such span: it
sits in a `cm-md-mark-alone` wrapper with the same edge. An image's 2em margin
collapses on the page with the margins of the block it opens or closes and
of the block beside it, through any list items and quotes it opens or closes:
at its block's edge the image drops that margin
(`cm-md-image-flush-top` / `-bottom`, `imageEdgeFlush`, which looks past
review markers and hidden comments) and whatever draws the gap there
counts it instead (`gapImages` in `addContextClasses`, `imageMargin`: a blank
line, a line's padding, a quote's `>` line through `--mdr-image-gap`); a bare
HTML image block is a block of its own margins (`htmlimg`). At the
document's edges, and against raw HTML shown as source or a diagram, the
margin stays. A margin that stays is kept inside its line (`display:
flow-root`): one that collapsed out of it would be height the editor's map does
not have, and clicks below would land a line off. Where an image opens a list
item the marker takes no row (`cm-md-li-image`), except where the browser gives
it one (WebKit, for an image not in a link, with no text later in a loose
item): `imageLayout` asks the browser, with a hidden sample, and does the same
for the margin WebKit drops from a badge below another. In a quote the curly
quotes beside an image are rows of their own (`quoteGlyph`). Images load after they are drawn, so the widget asks the
editor to measure again on `load` and `error` (`measureOnLoad`, also on the
block widgets), and a broken image draws as the page's does. The walk skips
only the nodes a block widget holds whole, so a file that opens with a lone
image or a table still draws everything after it, and a link title set out
over two lines shows (a plugin may not replace a line break).

Block markers
reveal for the whole line holding the cursor, beside the line, not in it,
so the line keeps its place while it is edited: the bullet gutter shows the source dash, a heading's hashes and a
quote's chevron sit in the margin (`cm-md-mark-margin`). They are the
document's own text, only drawn out of the line's flow by CSS, so they can be
edited directly: clicking a marker places the caret in it, and typing or deleting a
hash changes the heading. The Left key does not stop on them: from the start of the
text it goes to the end of the line above, for a heading, a quote and a list item
alike (#478).
A numbered item off the caret's line shows the number the reading view counts
to (`listNumbers.ts`: up from the list's first, counted in the text without its
comment markers, since one on its own line ends a list for the parser but not
for the reading view), drawn by `NumberWidget` where the file's own differs (a gap,
`1. 1. 1.`, `1)`). The caret's line shows the file's number, as text. Both sit
in the same fixed-width gutter, so a wider or narrower one moves nothing, and
the file is never renumbered by drawing it. The gutter is an inline block,
which a line may break after, so an item whose first word is too long for its
row would leave its marker alone on one: before a word of 16 characters or more
(`LONG_WORD`) `inGutter` puts a word joiner beside the marker. On the caret's line, where the marker is the document's text, the
joiner is the stylesheet's, which WebKit does not honor: there such a word
still drops a row.
Deleting an item does renumber the ones below it, in the same undo step
(`listRenumber.ts`, a transaction filter on deletes, run when an item's whole
marker goes). Only the items that counted up from it are touched, so a list
written `1. 1. 1.` keeps its numbers. It is all or nothing: when a number is
not certain or would be wider, when the reading view's own parser would show
anything but new numbers (`onlyNumbers` in `readCheck.ts`, over the blocks
involved, up to 20,000 characters), or when a comment's highlight would move,
the delete goes through alone and leaves the gap.
A slash typed on an empty line (outside a fence, an HTML block or a table)
opens the block picker at the caret and is swallowed (`LiveEditor`'s
inputHandler calls `onBlockMenu` with the caret's rect); the picker takes
the keyboard while open: arrows move a highlight (`BlockPickerMenu`
`highlighted`, the entries in `menuOrder`), Enter picks, Escape closes,
and any typing closes it. A block command on a single empty line inserts
the marker with the caret after it (`setBlock`). The other mouse path to
the block picker for a caret with no selection is the
line handle (`installLineHandle` in `LiveEditor.tsx`, a button
`[data-line-handle]` appended to the editor host): one small grip in the
sheet's left padding at the same x on every line, shown for the line under
the pointer (the sheet's mousemove, within the sheet's left edge and the
editor's right). It paints on the sheet's colour, so on a heading it covers
the start of the hash run only while that line is pointed at; every other
line kind clears it. Once pressed it stays pinned to its line while the
picker is open (until a pick changes the document, or a press elsewhere or
Escape closes it), so it marks the line the picker applies to. Blank lines, marker-only lines, frontmatter,
lines a block widget covers and lines inside a code fence (a Mermaid
diagram is one), an HTML or comment block show none: a block command there
would break the block (`VERBATIM_BLOCKS`, read from the syntax tree, so a
revealed fence still shows none). A revealed table's lines keep the handle,
which opens the table's own command menu there. It is centred
on the line's first row from the line's own geometry
(text top plus half the line-height), not from a glyph's coordinates: the
first character may be a hidden mark whose coordinates
land above the row. Pressing it puts the caret on that line's content if
it is not there already (past any inline span the text opens with and
never inside a review marker, so the menu does not open over revealed
marks and a paste there is not refused) and calls `onBlockMenu` with the handle's rect;
`App.tsx` opens
`BlockPickerMenu` there, which closes on a pick, Escape or a press
elsewhere and returns focus to the editor.
The one space after a marker is hidden and atomic. `deleteMarker`
(`markerKeymap`, at highest precedence so lang-markdown's own Backspace,
which pads list markup with spaces, does not run first) makes Backspace at
the content's start peel a heading one level (`## ` to `# `) and otherwise
remove the marker whole (`# `, `- `, `1. `, `> `), never leaving `-text`;
Delete from inside a marker removes it whole; a `#` typed at a heading's
content start deepens it, and a seventh hash is swallowed wherever it is
typed, since a heading stops at six (`hashInput`). The hash run has to fit
inside the sheet's own 3rem padding (the sheet clips to its corners, and
flush against a panel so does the scroller): five hashes fit at full size
and six are set with tighter letter-spacing (`cm-md-mark-n5` / `-n6`). The
run stays on one line at the line's own line-height, which is what keeps it
on the text's baseline; a different line-height or a wrapped box floats it.
For that inheritance to work the line's line-height must be a length: h1 to
h3 use rem values, and h4 to h6 and quote lines set `1.625em` (the same
height as the scroller's unitless 1.625, which a mark would otherwise
re-resolve against its own smaller font and float above the text).
The nested-list spacer and the task
checkbox are atomic widgets; Backspace right after one removes it whole, and
the checkbox toggles on click.
`<!-- @comment -->` markers are hidden, atomic ranges a change filter
protects: a Backspace or Delete that would just nibble a marker's edge does
nothing, and a change can only cover a marker whole, reaching past it on at
least one side. An edit never takes a comment with it: when a change covers
a marker (typing over a sentence, replacing a cell, deleting a paragraph), a
transaction filter (`keepComments`) puts the marker back where the change
starts, in the same transaction, so one Undo restores both (at a line's
start, after its heading, list, quote or table syntax, where the parser
writes markers, on its own line before a code fence, and after leading
frontmatter, never inside frontmatter or a code block, where the parser
would not read it; a line opening with `<!--` would otherwise parse as an
HTML comment). Only markers the parser reads count: `markerRanges` is the
parser's own `getCommentMarkerRanges`, so the editor and the file agree. One
inside a fenced code block (or an incomplete one in a code span) is an
example: it shows as the text it is, as in the reading view, is typed in and
deleted like the code around it, counts for find, and is never put back,
moved, dropped or rewritten by `anchorSync`. A table row or cell, which
cannot see the code around it, matches markers by pattern
(`markerPatternRanges`) so a pipe inside one never splits a cell. A paste
into a table cell is labelled `input.paste` too, so the same rules apply.
The comment then
loses its words as it does when only they are deleted: recovery re-anchors it
to what replaced them (the card's `Re-anchored` badge), or it goes to the
orphan stack, and the reader decides what to do with it. Markers are matched
by id, so a table command that rewrites the whole table with its markers in
it is not a loss. Copying text copies its markers: a paste of cut text moves
the comment (the marker the cut kept behind goes, once; a later cut that
takes no comment, a copy, or an Undo or Redo ends that, the last two in
`cutIdsField` since history applies them unfiltered), a pasted marker that
survives carries the thread as it is now, not as it was copied (a reply added
since is never rolled back), any other paste drops its copy of a marker whose
id the document already holds, and a pasted marker the document never held
came from another file and is dropped, so a comment never lives in two
files. Deleting a
comment from its card is a host sync and is not kept. A comment follows the text it is on: when a user
edit lands inside an anchored range, a transaction filter (`anchorSync`)
appends a rewrite of that comment's marker to the same transaction, with the
anchor's new visible text and fresh forty-character contexts, so the parser
finds the anchor exactly and the highlight stays put rather than the comment
detaching or being recovered. Text typed at an anchor's end is outside it,
with one exception (`typedOver`): typing that replaces the anchor's words, or
its last ones, goes on being the anchor until the caret moves, a line starts,
or an undo, so "15 minutes" typed over as "an hour" keeps the whole phrase
and not its first letter. A first letter taken back does not end it: until the
next one the marker says "15 minutes" again, as when the words are deleted.
The rewrite carries the `anchorRewrite`
annotation, which the change filter lets through; it is otherwise a normal
change, saved and undone together with the edit. Undo and Redo put markers
back as they were when the edit was made, with every filter off, so a reply
an agent added since would be lost, or left in the prose as bare JSON (#394).
`keepMarkersOnUndo` (`undoMarkers.ts`, both editors' `dispatchTransactions`)
adds a repair to that same update for every comment whose marker a change
outside the undo history has written (`outsideHistory`, which goes to the
other editor with the history on a view switch); the rest come back
exactly as the history has them. Such a comment keeps the marker it had just
before the step, where the step puts it and on the words the step gives back,
or on its own where those stand there instead: an agent has rewritten the
words, or put the comment on others of them. One deleted since does not
return. The repair changes only the fields that differ in a marker
(`minimalReplaces`), so the history still holds the rest for the step the
other way. Insertions exactly at an
anchor's edge stay outside it, and an anchor deleted entirely is left to the
parser's recovery. A recovered comment is drawn on its recovered text, as in
the reading view, and `anchorSync` leaves its marker alone, so the stored
anchor stays the original until the reader keeps the new text from the card.

A fenced block hides the markers in it, so fences put around commented text would take
the comment off the page and leave its JSON open in the code (#395). `keepOutOfCode`
(`markersInCode.ts`, in both editors) adds a move to every edit that touches a line with
a fence, or a `---` (frontmatter opens no block, so its end changes what is one): each marker the edit put in a block goes above it, on its own line, where the
one of a comment on code stands, and so does one a fence was typed right behind. It is in
the same transaction, so one Undo takes back both. What is code is the page's own reading
(`codePlacement`: a fence in a quote or a list counts, and one nothing closes runs on to
the end), and a marker is written only where `insertComment` would write it
(`markerPlacement`, which both use). All of it is worked out on the text without the
markers, and they are told apart by where they stand, not by id: copied text can have a
comment twice.

A fence just opened takes in every comment below it until it is closed. So the place a
moved marker had is kept (`homesField`, handed to the other editor on a view switch), and
with each later edit to a fence the marker goes back there, or above the block that holds
that place by then. Undo and Redo move markers without the filter, so a marker is known by
standing where it was put, at its place, or where this rule would have put it. One moved
since, by hand or by an agent, stands at none of them and stays. A marker with no such
place known (the file was closed before the fence was, or the comment was made on code)
goes by its words as the parser finds them (`wordsAt`). Where several go to one place, the
ones inside a line go behind those with a line of their own: in front, they would share
that line, and its end would stay in the text. In front of its words a marker
needs no context to tell them from the same ones earlier in the block; one that has none
is given it on the way up (`withContext`).

Only what the edit itself did is put right. A marker that was in code before and is still
read (`getCodeBlockRanges` knows no fence in a quote) stays, and so does an example: the
text of a block whose fence is being changed, which the parser reads as a comment for as
long as the fences do not match (`isExample`).

Known limits:

- An example whose opening fence is deleted is a comment from then on, and goes above the
  block when the fence is typed again. Undo keeps it.
- Undo and Redo go past the filter. Where an agent wrote a fence of its own inside the
  reader's new block, undoing the reader's can bring a marker back into code.
- A fence typed right above another one ("```" over "```js") ends at that line for
  `getCodeBlockRanges`, which moves the blocks after it by one, so a comment below can
  read "Needs re-anchoring" until the fences are sorted out.

Each comment's anchor text paints as
`mark.comment-highlight[data-comment-ids]`, the same class and attribute the
rendered view uses, with `comment-highlight-active` / `comment-highlight-sent`
added for the active and already-handed-off states. A resolved comment
paints as the rendered view's faint trace (`mark.comment-highlight-resolved`),
not at all where an open comment marks the same words, and never on a
diagram label. A highlight that wraps stops at the last word of each line,
as the rendered view's does: the editor's text is pre-wrap and editable, so
the space a line wraps at hangs past the word, and no CSS drops it in both
engines (WebKit keeps it under the `line-break: after-white-space` editable
lines get, Chromium in any editable text). `anchorWrapGaps.ts` measures
which whitespace runs inside a painted anchor end a visual line (the next
character's top below the previous one's bottom) and wraps each in an outer
`cm-anchor-wrap-gap` mark that splits the anchor there; the stylesheet
leaves the anchor unpainted inside it and squares the corners beside it.
The gaps are measured again on an edit, a scroll, a resize or a change to
the anchors, and set by an effect-only transaction from a microtask, since
none can start in the measure cycle. A run inside inline code is left, as
its padding would move the wrap once split. A highlight goes inside an
inline code chip where it is on the chip alone or on part of it, and around
the chip where it takes in words beside it too, block by block, as the
rendered view does (`wrapInBlock` in `lib/wrap-marks.ts`, which a table's
cells share; `markNesting.ts` for the text's comments, parked drafts and the
selection being commented on): around it the chip's fill covers the
highlight, and one that starts or ends in the chip splits it in two. On a
link's words alone it gets `cm-mark-on-link`, and the link's underline goes
under the highlight's. A table, a Mermaid
diagram, or a paragraph that is only an image renders as a block widget
(`cm-md-block-table` / `cm-md-block-mermaid` / `cm-md-block-image`) through
the app's own markdown pipeline (`line-break: auto` on `.cm-md-block`: editable
content gets `after-white-space` from the browser, which kept a wrapped line's
last space in a table cell and gave the table a scrollbar the reading view
has not); the selection entering the block's source
range, while focused or for a find match nothing drawn there shows, opens it as
plain text (`cm-md-source` marks a table's source lines) and clicking an
image widget moves the cursor into it. A Mermaid diagram stays drawn on a
click: its source opens from the **Edit diagram** button beside the
fullscreen one (keyboard-focusable; both buttons show on hover, on keyboard
focus, and always on a touch screen), a double-click, or arrowing onto it
from the line above or below (caret on the first source line, or the end of
the last one). A comment anchored in a diagram's source is painted on its
label the way the rendered view does (the SVG `<text>` gets
`mermaid-comment-highlight` plus `data-diagram-comment`, and a highlight
rect); a click on the label opens the comment, and its card is placed by
the label. A parked comment draft is painted in the editor as in the
reading view (`src/editor/drafts.ts`: `locateDraft` resolves its words with
`resolveAnchorOffset`, the place its comment would be written, and the spans
then map through edits; `mark.comment-highlight-draft` carries the id in
`data-draft-ids`, apart from `data-comment-ids`), so its card stays beside
its words, a click on it resumes it (`onDraftClick`; one in a table cell is
drawn in the grid by `tableCells.ts` and routed through `tableCommentClick`
by its draft id), and one that cannot be
placed is reported through `onDraftsUnpainted`. Typing makes a parked draft
stale like any other change to the file. Find-in-document and the outline/breadcrumb
both work in edit mode, reading through the same `LiveEditorHandle`. The
outline is the reading view's (`headings.ts`): no frontmatter, which the parser
takes for an underlined heading, and with the headings written as HTML, each
measured by its own element where its block is drawn. The exception is
"Footnotes", since the notes are shown where they are written. A jump to one,
or to a comment (`jumps.ts`), lands it where the reading view does, by the box
of what draws it. The editor only guesses at the height of lines it has not
drawn, so the jump goes to a little short of the place at once and glides from
there. Find
marks what the reading view marks: `search.ts` reads the text as it is drawn
(a word with bold in the middle of it is one, over a comment's marker too), and
a match in a table or a block of HTML is painted on the drawing with that view's
own highlighter (`searchMarks.ts`), the table staying a grid that can be edited.
In a diagram every match in a label is painted; the active match is one in the
source, and `labelOfMatch` finds the label that shows it.
A step to a match puts it in the middle of the page as that view does
(`jumpToMatch`). The editor also searches the source the page does not show (a
link URL, an image path, a heading's hashes, though not the inside of an HTML
tag in text; `Match.shown` is false), so its
count can be higher: the active one in a drawn block opens the block's source,
as does one in a closed `<details>` (`openMatch`), and one in a diagram that no
label shows (a node's id, a keyword) or that Mermaid spells differently from its
source (`#amp;`, bold). Marker bodies are in neither count. Card clicks in both
views go through `handleSidebarActivate` (`useComments.ts`), which calls the
active view's `scrollToComment`.

Saves are debounced 300ms (`useEditMode.ts`) after every buffer change, and
flushed early on toggle-off, on switching tabs, when a new selection forms
while one is pending (App's layout effect before `useCommentDrafts`: the
app's copy of the document trails the editor until the save, and a selection
made in that window, such as the one Undo leaves on the text it restored, was
judged against the older text and briefly refused a comment;
`useCommentDrafts` takes `docPending` and records the selection once the save
lands; a selection left standing while typing does not flush), and when
the App unmounts or the page unloads (the editor unmounting on its own, e.g.
the remount-per-tab in `App.tsx`, leaves the 300ms timer to fire on its own
schedule), so a reload or a tab switch never loses the last stretch of
typing. CodeMirror keeps every line break as `\n`, so each change is given
back the line endings the file was written with (`lineEndingOf`, kept per file while an edit leaves it one line, and `withLineEnding`; \r\n and a lone \r both survive; a mixed
file goes with the majority) before it is saved, or one edit to a `\r\n`
file would rewrite every line ending in it. External changes (a comment inserted while editing,
an agent rewrite landing on disk) apply as the few replaces
that turn the buffer into the new text (`sync.ts`), tagged to bypass the
marker filter and excluded from undo history, so the cursor stays put and
Undo never walks back someone else's edit. A change the watcher installs
goes into the editor at once (`LiveEditorHandle.syncText`), not on the next
render, so a keystroke in between is never typed into the old text.

**Keeping a tab and its file in step.** Agents write the files the reader
has open, in either mode, so every tab's text is kept in step with its file by
one store, `FileSync` (`src/lib/fileSync.ts`), owned by `useTabs`. It applies
in Read mode too (a comment saved while an agent writes), not only to typing.

- _Versions are named by content and ordered by the server._ A version's
  `rev` is the sha256 of its bytes; every read, watcher frame and save answer
  also carries `seq`, a counter the server stamps inside the file's write
  lock, and `boot`, which names the server process (a restarted server's
  `seq` starts again). Mtimes decide nothing: an agent write that keeps the
  mtime, or lands in the same millisecond, is still a different version.
- _A restarted server is told from what was asked when, never from a clock_
  (#400, #425). The store trusts one process at a time, for every file.
  Whoever asks the server for something (a read, a save, the watch stream
  connecting or reconnecting) takes `FileSync.mark()` first and hands it back
  with each answer as `asked`. Only one process holds the port at a time, so
  another process answering something asked after the trusted one was first
  heard from took over since, and is trusted from then on. An answer to
  something asked before that proves nothing when its process is new to the
  page (it may have come and gone, or be the one serving now): none is trusted
  from then on, everything still on its way is dropped, and the watch stream
  is opened again (`FileSyncHooks.unplaced`), which reads every file and
  reports the missing ones, now with a fresh mark. A first load's text is
  shown all the same, and gives way to anything the next trusted process says.
  A save answered that way did reach the disk, so its text becomes the base:
  if the file has moved on since, the next save is refused rather than sent
  over it, and the read brings the newer version.
  `src/lib/fileSync.random.test.ts` plays 20,000 random orders of all this and
  names the seed of one that loses typing or ends out of step.
  `Mark` is a type of its own, so a read's start time can't be passed for one.
  `boot` still leads with the start time, which nothing here reads: a page
  opened before an upgrade orders processes by it.
- _Reads take turns_ (#573). A file on a drive that is asleep or gone keeps its
  read waiting, and a browser opens six connections to one server in all, so a
  few such tabs used to leave none for the file on screen, a save or anything
  else. `ReadTurns` (`src/lib/read-turns.ts`) has at most three reads of files
  out, a load or a read of a tab's file again. The file on screen is read at
  once and its newest read keeps its turn; any other that has been out for 5
  seconds makes room for the next in line and is sent again later, when it gets
  10 seconds, then 20, then 40. The line is: never sent, then sent longest ago.
  All who ask for a file before its read goes out share the answer. So a read can
  go out long after it was asked for, and again: what its answer is judged by
  (`FileSync.mark()`, its start, the writes then out) is taken as it is sent
  (`onSend`). Closing or renaming a tab ends the reads of its file. The
  server does not look up a file for a read called off meanwhile (`createTurns`'
  `signal`). The turns are per window:
  two windows with many such tabs each can still use up the six.
- _One record per file, one writer._ The record holds the disk version the
  tab's text was built on (`base`), the tab's text, which edits are the
  reader's own (`userGen`) and which of those are on disk (`savedGen`), the
  one write in flight, and a disk version held apart (`held`). Every save of
  the file (typing, a comment, a reply, a resolve) goes through `edit` and
  the record's writer, which sends one write at a time with the text current
  when it goes out, checked against `base.rev` (`expectedRev`). Edit mode's
  typing waits 300 ms; other edits go at once. Edits the app derives itself
  (reply timestamps) are `{ user: false }` and never count as the reader's.
- _Every sighting goes through `observe`._ A watcher frame (a stamped
  `file_gone` too), a read (after a watcher connects or reconnects, when the
  window gains focus or the page becomes visible, `catchUpWithDisk`), and a
  refused save all hand the version to the store, which drops anything not
  newer than what it has seen. A sighting of a file whose first load has not
  answered yet is kept and placed once it does (also when that load came
  from a server process since replaced). A sighting with the text of the
  store's own write in flight counts as that write landing only while no
  other version was taken in since it went out; after one was, it is
  someone else's write. `install` hands App the text it replaces, from the
  store, since a render may not have caught up with it. A save's answer that comes
  back after a newer sighting puts that sighting in against the save
  (installed, or held if the reader typed since): a completion settles the
  newest version first, dropping a held version older than the save, and
  only then looks at the tab's text. A refused save does the same: its
  version is placed first (held against the reader's edits), then typing
  undone back to the base leaves nothing to save and a hold left behind is
  plain news. A refusal that places nothing (its version is not newer than
  the record's) and leaves the base standing goes again: a newer sighting of
  the base came in first, or the answer is from a server process since
  replaced, so the next answer is newer still.
  Once per edit (`resentGen`): refused that way again, the write stops as a
  failed save with Retry (`SAVE_KEPT_CHANGING`, "The file kept changing on
  disk while this was saving."), since the file is changing under every
  attempt. A failure left from an earlier attempt does not keep the one
  resend from going. Edits that end on text the
  disk already holds (typing undone, typing that matches the held version or
  a save just landed) leave nothing to save. Then it decides: the text of its own write in flight moves `base` along;
  the version it is already built on changes nothing (and clears a hold
  when the disk went back to it); text equal to the tab's is adopted; a tab
  with no unsaved edits of the reader's takes the text (`installFromDisk` in
  App: toast, reply marks, and the editor at once through
  `LiveEditorHandle.syncText`, so a keystroke in between is never typed
  into the old text); otherwise the version is held and the tab keeps its
  text. A deleted or moved file is held the same way when the tab has
  unsaved edits, and otherwise only noted.
- _A write never goes over a version its text was not built on._ A save the
  server refuses (409) is a sighting of the version on disk, decided as
  above. While a version is held, nothing is sent for the file. A versioned
  save never recreates a deleted file: the server answers `gone`.

When everything the reader changed since the tab's base sits inside comment
markers (`isCommentOnlyChange`, `src/lib/comment-yield.ts`: a comment added,
replied to, edited, resolved or deleted, and no prose), the held version is
taken in at once (`yieldCommentsToDisk` in App, run from the hold hook) and
no notice offers to keep the reader's text: Keep my edits would write an
older copy of the prose over someone else's. The comment work is then made
again on the new version and saved (`carryCommentWork`, a three-way merge per
comment id): replies, edits, resolves, moves and deletes go onto the comment
as it is there now, beside whatever someone else did to it. The yield first
lets a write still out answer (`whenIdle`): one that landed is what the rest
of the reader's work is built on. While the version is taken in,
`installFromDisk` compares it with that base (`yieldBaseRef`), not with the
reader's text, so a reply they deleted does not count as newly arrived and a
comment they reopened as newly resolved. What goes back is worked out before
the text is replaced (`carry` of `takeDisk`: if it throws, the reader's text
stays, with the new version held beside it) and put there in the same step as
the install, before anyone waiting on `whenIdle` is told the file is settled:
Duplicate would otherwise copy it without the reader's reply. A reply's time
and agent mark, which the app puts right by itself, never count as someone
else's change.

A refused save settles `whenIdle` before the yield has begun, so a file action
(Duplicate, Rename, Move to Trash) and a critique's Send check the file through
`flushSaves` in App, which waits for a yield under way or due and then for the
save it ends with, up to three times (#517). When the yield could not put all of
the reader's work back into the file (a new comment that is a draft again, a
reply kept aside), the refusal stands: a copy would lack it, the Trash would take
the draft along, and the agent would not find it. A review's Send and End, Hand
off and a resumed deck's Copy do not wait: they say the file didn't save.

A failed save can have landed, with only its answer lost. FileSync keeps the
texts of failed writes over the current base (`unheardOf`), and `builtOn` picks
the one the disk shows to have arrived as what the reader's work is built on:
without it, nothing tells the reader's later change from an agent's. With none
to go by, words that differ are kept aside and all else stays the disk's.
Known limit: a comment deleted after such a save, with nothing else unsaved,
is back with the next version (the page's text is its base again, so there is
nothing to make again).

What cannot go back:

- a reply or an edit whose comment or reply is gone, or was reworded by
  someone else too, is kept aside like an unsent one (`keepUnsaved` in
  `useCardDrafts`, shown by `CardDraftNotice` with Copy and Discard; in memory
  only, and back in its card by itself if the comment returns), unless the comment
  itself can be put back with it (see "Removed comments");
- a delete of a comment someone has changed since (a new reply, say) is not
  made: the comment stays;
- an answer to a question someone else has answered, or changed the answer to,
  meanwhile: theirs stands, never a mix of the two, and the reader's words with
  their own become a reply below it or are kept aside;
- a move, or a comment put back by an undo, whose place the diff cannot vouch
  for (`remapSelection`, as for drafts), or a move of a comment someone else
  has moved too, an answer without words whose comment is gone, and the like
  are counted, for the toast to say so;
- a comment that was never on disk and has a draft is not merged: its place
  in the new text is its draft's to find.

A new comment's draft record
outlives its refused post (it is removed only once a save carrying the
comment lands, read against FileSync's text rather than the last render,
which a version just taken from disk has not reached yet), so it comes back
as a draft. Comment in the composer posts only through such a record
(`submitComposer` in `useDraftSession`), made at that moment when the form
has not reported its text yet or held an untouched template; a form already
replaced posts nothing, and one handed another selection without the lock
giving way posts on its draft's own passage. A post settles with its own file's
writes, not every tab's, so a comment an agent removes after it was saved stays
removed (only comments with such a
record count as coming back; one put back by an undo has none and goes back
where it was, or is named as a change to make again); for the active file it is moved
onto the new text before paint when the diff between the page before and
after shows its words came through (`remapSelection`), and otherwise stays
to be placed again. If the reader reworded the comment or replied to it before
it saved, the draft takes those words too (`wordsOf`). A toast says what came
back as a draft, was kept aside, was kept or has to be made again
(`commentYieldMessage`, prefixed with the file's name for a background tab),
and nothing when everything was put back. The yield also runs when the tab loads with a version already
held and when the reader's edits are undone back to the base (keyed on
FileSync's text, which typing reaches when its debounce sends it), keeps going
(up to three tries) while newer versions or more edits arrive, and Use the
file on disk takes the same path while the change is comment work only, as
does Keep my edits when, once the typing it sends is in, only comment work
or no change is left. Only one pending re-anchor is kept, the active file's;
a background tab's yield never clears it. Only when that
read fails does the notice show, reading "Changed on disk before your
comment saved", with Use the file on disk alone.

Otherwise a held version shows as a page notice with **Keep my edits** and
**Use the file on disk**, reading "Changed on disk while you were editing"
(in Read mode too, when the unsaved change includes prose typed in Edit
mode); for a deleted file, "Deleted on disk while you were editing", with
**Keep my edits** and **Discard and close** in place of Use the file on disk.
A file deleted while its tab has nothing unsaved says so at once, in either
mode, as "Deleted on disk" with **Restore file** and **Close tab**
(`FileSync.isGoneOnDisk`: the deletion is noted, not held, so the tab does not
read as unsaved, and leaving, quitting and Hand off are not held up by it);
typing into it then holds the deletion and the notice becomes the editing
one. Restore file is Keep my edits over the noted deletion (`keepMine` with
`'gone'`): it writes the tab's text back as a new file. While the base is
such a recreate, a sighting that the file is still gone is nothing new
(`decide` ignores it, unless a version is held: a file created meanwhile and
deleted again is held as the deletion), so a write still out from before the
choice is refused quietly and the recreate goes once it answers. A write that
landed before the deletion, answering late, does not take the recreate's
place as the base (the recreate's base carries the deletion's stamp), and an
emptied file is recreated too. Discard and close and
Close tab close the tab without the unsaved-changes dialog (the button is the
confirmation), and only while the file is still gone: one that came back
meanwhile shows its own notice. A file that comes back is taken in as usual
and the notice goes. Both buttons act on the version the
notice showed when clicked (`heldKey`): one replaced meanwhile by a newer
change does nothing, and the notice then shows the newer one. Keep my edits
(`keepMine`) builds on the held version (recreating a deleted file) and saves
the tab's text over it, so a still newer change is refused and held again.
Use the file on disk (`takeDisk`) sends any typing that is due, waits for the
write in flight, reads the file, and installs it; typing done while that read
is out is kept, and the read is decided like any other sighting. A failed
read keeps the edits, with the toast "Couldn't read the file on disk. Your
edits are kept." Reload file from the palette takes the disk the same way,
except that a save which is refused or fails while it waits for it keeps
the edit (the reader had not seen that yet), and a reload whose tab closed
meanwhile does nothing more. A link to a file already open (a symlink)
keeps that tab and its edits, even after a failed save, and so does the
tab's own first read when the link answered before it. A
held version ends only on one of those, when the disk goes back to the
tab's base, or when its tab closes; the tab reads as a failed save until
then, so Hand off refuses it. A comment saved while Edit mode is open goes
into the editor's buffer at once (`saveCommentEdit`), so a keystroke right
after it cannot save over it. Hand off flushes the debounced keystrokes
before it picks its clipboard path (`flushPendingEdits`), so the copy still
starts inside the click (#226).

On the server, a PUT is checked after its text is staged and again before
each rename retry, and the save's answer names its own text, so an ask
hand-back written right after it is a newer version to the next save. The
read-time stranded-marker sweep checks the file still holds the version it
read before its rename, and drops its rewrite otherwise; the cleanup of an
ended agent question and every other server-side rewrite (`transformFile`:
agent comments and questions, a Critique deck's send, hand-backs) check the
same way and work their rewrite out again on the new text, up to three tries
(`TRANSFORM_ATTEMPTS`), after which `transformFile` fails with
`VersionConflict` and writes nothing. Its callback may therefore run more
than once and resets what it records on each run (the deck send records its
result again). A rename retry first checks whether the earlier attempt
landed after all (temp file gone, destination holding the staged bytes,
`landed` in `bin/fs-atomic.js`, its probes retried like every other call)
and stops there, so the version check never
reads the write's own bytes as someone else's and the rewrite is not made
twice.

Every one of these writes runs in `withWriteLock`: the file's own queue
(`withFileLock`, which knows this process only) and then the lock other mdr
servers of the same user take too (`server/document-lock.ts`, #332). Without it
two servers could both pass the check above and the later rename dropped the
other's write: 167 of 480 comments posted through two servers at once. The lock
is an `acquireFileLock` file named by a hash of the document's lock key, in
`<home>/.md-redline/locks/` rather than beside the document, whose folder may be
synced, watched or under version control. One a killed server left behind is
taken over after a second (`STALE_MS`, against 30 for the preferences lock). A
write that can't have it (the folder is not writable) goes ahead without, with a
warning: the version check still stands. Rename, duplicate and trash take it
too; reads take `withFileLock` alone. Known limit: an agent writing the file in the instant between
a check and its rename is not caught (agents write files directly, not
through the server). Once a file is gone, a
watch stream looks for it to come back about once a second
(`REWATCH_POLL_MS`), so a file restored and deleted again within that second
is not seen as deleted again, and a file a tool deletes and writes again (an
unlink before the write, not an atomic rename) shows "Deleted on disk" for up
to that second. A file
replaced by one over the size limit sends a `too_large` frame, stamped like a
version so that one older than the tab's text is dropped (`useTabs.noteTooLarge`,
`FileSync.isNews`): the tab keeps its text and says the file is too large (see Page notice; the
app's own background reads do the same on a 413, for a page that was hidden
when the file grew), and the next version that fits goes out even when it is the text sent last, so the
notice goes. A GET looks for the file once more after stamping what it read, so
text read through an open descriptor is never stamped newer than the deletion.
A watch that comes back checks the path and then attaches as two steps, so a
symlink swapped in between is not caught. That is accepted: whoever can swap it
runs as the same user and can already read the file.

**Diff overlay while editing.** The diff toggle works in edit mode and does
not leave it. The reading view redraws the document as removed and added
segments (`RenderedDiffView`); the editor's lines are the text being typed
into, so the change set is drawn on them instead (`src/editor/diffOverlay.ts`,
fed the same `diffLines` and `newCleanToRawLine` from `useDiffLines`): a new
line carries `cm-diff-added` (a bar and tint in the added colour), a line that
replaced one carries `cm-diff-modified` (a colour between the two, the old
text as its `title`), and removed lines with nothing in their place are a
read-only block widget (`cm-diff-removed`, styled by the reading view's
`rendered-diff-removed` rule) where they were. Lines are paired within a run
of changes (the k-th added line replaces the k-th removed), so typing on a
line only ever marks it and never moves it; the rows follow every keystroke
through the same `useDiffLines` recompute. Chunks are numbered as
`useDiffLines` counts them, so the toolbar count, prev/next (`diffNext` /
`diffPrev` on `LiveEditorHandle`) and Mark reviewed work unchanged. The
scroll strip's change marks come from the editor too (`diffMarkPieces`,
passed to `useDiffMarks` as its measurer): CodeMirror draws only the lines
near its viewport, so the rows' tops are read from its line blocks, labelled
without markers or leading block syntax, and a mark jumps with `diffGoTo`. A
mark and prev/next glide to the change and put it 40px down, as the reading view
does (`jumpToChange`); a changed table cell has no mark of its own here, so the
table is shown. The
comments rail stays while editing with the diff on (the editor paints its
anchors; the reading overlay has none, so it hides there). Switching modes
with the diff on keeps the reader's place: `RenderedDiffView` shifts each
segment's `data-src-start` / `data-src-end` to document offsets (removed
segments lose them) and skips its first-change scroll when mounted by a
switch (`keepScrollPosition`); the editor takes the diff rows into its first
layout and compares page heights without the reserved height, since the two
views differ in height once removed text is drawn.

Architecture, all under `src/editor/`:

- `LiveEditor.tsx`: hosts the CodeMirror 6 `EditorView`, wires every
  extension below together, and exposes `LiveEditorHandle` (anchor positions
  for the rail, heading queries, scroll-to helpers) to `App.tsx`.
- `comments.ts`: hides comment markers as atomic ranges, paints anchors, the
  change filter that protects a marker from a single-character nibble,
  `anchorSync`, and `keepComments`, which keeps a marker an edit covers.
  `commentGuards()` exports those protections without the hiding or
  painting, for the plain source editor.
- `markersInCode.ts`: `markersOutOfCode`, in both editors, which moves a marker
  above a code block typed around it and back when the fences go.
- `SourceEditor.tsx`: the raw view's editor (RawView's layout and colouring,
  pills, no rich layer); `rawMarkers.ts`: its pills, fold facets and
  line-number gutter; `handoff.ts`: caret, place and undo history carried
  between it and `LiveEditor` on a view switch. See "Editing in the raw view".
- `src/lib/table-overflow.ts`: which edges of a wide table fade, for both views
  (`MarkdownViewer`, the table grid and drawn HTML).
- `codeScroll.ts`: a fence's code lines sit in one element
  (`.cm-md-code-scroll`, a CodeMirror `BlockWrapper`) that scrolls sideways
  when a line is longer than the column, as the rendered `pre` does; they do
  not wrap. The fences stay outside it. In a quote the box carries the quote's
  rule in its own background, so the rule does not scroll. CodeMirror never scrolls a box inside
  its own content, so this brings the caret, a search hit or a jump target
  into view itself, redraws the caret and selection as the box scrolls, and
  gives Home and End the ends of the whole line, not of its visible part.
  CodeMirror also drops a box's element far off screen, and reuses it for
  another block when one is added above, so each block's sideways position is
  kept by its place in the text and put back; `--mdr-code-columns` holds the
  box's width while its longest line is out of the DOM, in characters of the
  width the browser gives the font (`--mdr-code-ch`; Linux rounds it to a
  whole pixel). The caret and
  selection layers are cut at the column's sides, on the left only while the
  selection is in a block scrolled sideways (`data-code-scrolled`): a heading's
  hashes sit in that margin and the caret goes there as they are typed.
  A block with a line of 20,000 characters or more wraps, since CodeMirror
  leaves most of such a line out of the DOM and sizes its spacer for wrapped
  text. Not handled: dragging a selection past the box's edge does not scroll
  it, and a changed line's diff bar scrolls away with its line (the tint
  stays).
- `nestedBlocks.ts`: where a block inside a list item or a quote sits. The
  reading view nests boxes; the editor has one flat run of lines, so each line
  of a nested block is set in by a margin (`cm-md-nested` and `--mdr-in` for
  code, `cm-md-inset` and `--mdr-inset` for a quote in an item: 2em an item)
  and the indent it has in the file is hidden (`fenceLeads`: the item's indent,
  the fence's own, and a quoted code line's `>`). An item inside a quote that
  is itself in an item counts its depth from the quote.
- `nestedCodeKeys.ts`: the keys of that code, which all work from where the
  text starts on screen. `keepIndents`, a transaction filter, holds for every
  way to delete: a delete back to the line's start stops at the hidden indent,
  one from the first character joins the line above, one forwards over a line
  break takes the next line's indent too, and the opening fence joins nothing
  above it. Enter gives the new line the block's indent (and the `>`), then
  the code's own; Tab and Shift+Tab move the code past the hidden indent; Left
  from the first character goes to the line above. `indentInput`, a filter on
  everything typed, pasted or dragged, gives each new line the block's indent
  and fills in a blank line that has none (at the first column it would end the
  item), and keeps the indent under a selection typed over from a line's start;
  not while an input method is composing. `keepNested` leaves the indents alone
  when lines around the block are indented or outdented with it, unless its
  item moves too. `copyClean` leaves the hidden indents out of copied code. The
  filters run before the comments' (`Prec.lowest`), which read the edit and
  mark what they return as theirs. They cover any fence with something before
  it, so one set in by a space or two at the top level too. Not handled: a tab
  that is part item indent, part code, which is hidden whole. CodeMirror moves
  the caret of typed text past what was hidden before the edit, so a test that
  dispatches the change itself does not show what typing does: use the browser.
- `keepHiddenFences` (richMarkdown.ts): a delete from a caret that would
  change a hidden fence line of a code block or the frontmatter (Backspace or
  a word or line delete in text straight below it, a forward one straight
  above, or either from inside while quiet entry hides it) moves the caret to
  the fence, which shows it, and deletes nothing. A held key stops there.
- `richMarkdown.ts`: reveals syntax on the cursor's line only and assigns
  per-construct line classes (`cm-md-h1`, `cm-md-quote`, `cm-md-source`, ...)
  plus the spacing classes that depend on a line's neighbours
  (`cm-md-li-first`, `cm-md-quote-last`, `cm-md-h-flush`, ...). Those are
  computed from the document, never from CSS sibling selectors: CodeMirror
  renders a window of lines and the first line in that window has no
  previous sibling in the DOM. The gap between two blocks is one rule, as
  in the rendered view: the larger of the two blocks' margins (adjacent
  margins collapse), where the block after an h2, h3, h4 or rule drops its
  own top margin (the typography plugin's `h2 + *`; an h2 keeps its own, and
  a quote's paragraph, a table's or a diagram's wrapper margin still
  collapses through). `blockMargins` lists each kind's rendered margins,
  read from the block spacing table both surfaces share (`--mdr-space-*` in
  `src/index.css`, declared on `:root` and again on `[data-prose-size]` so
  it follows the prose size). The reading view takes the h2's top
  (`prose-h2:mt-[var(--mdr-space-h2-top)]` in `PROSE_CLASS` and the diff
  view), the table wrapper's and the Mermaid panel's margins from the same
  table; its other margins still come from the typography plugin, which the
  table mirrors, and the layout-parity e2e catches a drift. `edgeExtra` what a block's edge line already draws (a heading's top
  padding, a quote's 0.35em, a hidden fence's border, a rule's padding),
  and `blankGap` sets a blank line's `--mdr-gap` inline to the gap less
  both extras. Blocks with no blank line between them (a heading straight
  after text, text straight after a fence, a list of another kind straight
  after a list) get the same gap from `tightGap` or the item's own rule
  as padding on whichever edge line draws nothing there, or, below a hidden
  closing fence, as that fence's transparent border (its line has a fixed
  border-box height, so the style sets the height too). Several blank lines
  draw as one, so the first of them takes the gap to the block they lead to.
  The page's first block drops its top margin, except an h2, which keeps it
  in the reading view too. A rule is kind `hr`
  whether or not its source shows, but only the drawn widget's line
  (`cm-md-hr-drawn`) carries the rule's padding. A heading as a list item's
  text is kind `li` with the heading's level, so its margins collapse with
  the list's and it never takes `cm-md-h-flush`; next to it the gap above
  an item is set inline as the collapsed margins (`listGap`: the items'
  0.5em, a nested list's 0.75em, the heading's own top or bottom margin),
  and its line starts with the marker strut below, holding the heading's
  size and line height, since the rendered marker grows the heading's line.
  A heading or a rule on its own lines in an item starts at the item's text
  (`setIn`: `--mdr-inset`, or `--mdr-quote-item` past a quote's rule), its
  source indent hidden. Which item the blocks on either side of a gap are in
  (`place`) decides their margins: a heading drops the next block's top margin
  only inside its own item, and an item's text above a heading keeps the
  narrower margin of a paragraph that is not the item's last.
  Nested items are indented in prose ems (`IndentWidget`), a heading's
  too, and every item's wrapped lines hang under its text, not its bullet, at
  any depth (`--mdr-nest` plus `--mdr-hang`, a padding taken back by a
  negative first-line indent). A loose list (a blank line
  between two of its items, or between two blocks in one item; `listSpacing`
  reads it from the tree the decoration pass walks (`richTree`), counting the lists a
  standalone comment marker splits as one, since the reading view strips
  the marker, and keeping its last result for the same tree, text and open
  line, so a caret move reuses it) sets every
  item's text as a paragraph, as the reading view does: line height 1.625
  (`cm-md-li-loose`, also on a line Shift+Enter just opened in that text,
  so the first keystroke moves nothing), and the gap above each item set inline as the
  paragraphs' collapsed margins (1.25em at the top level and in numbered
  lists; 0.75em between paragraphs inside a top-level bullet list, the
  plugin's `> ul > li p`), which a blank line between items draws instead.
  The rendered marker keeps the item's 1.75 line height and moves the
  paragraph by a font-rounded amount (Chromium pushes it down, WebKit grows
  its first line at both ends), so each item's first line starts with an
  invisible copy of the rendered item (`LooseItemStrut`) that each engine
  lays out the same way. Only an item whose first block is a paragraph
  starting on its line is set so (`para` in `listSpacing`); an empty item or
  one opening with a fence, quote or table is not, and one opening with a
  fence starts its first code line with a code-type copy of the strut
  (`fenceFirst`), since the rendered marker sits on the code's first line.
  Two items opening one line (`- - a`) read as the outer one
  from above and as the innermost (`inner`) from the line below (`lowerItem`). In a quote, a
  `>`-only line between two items (or two blocks of one item) is the list's
  blank line (`quoteGaps`), and the blocks beside it are spaced as inside
  the quote (`insideQuote`), the quote's 0.35em edges sitting only on its
  own first and last lines; a later line of an item in a quote takes the
  quote's inset at every depth, its leading spaces hidden past the `>`, and
  a heading item there keeps the inset in prose ems. Its
  curly quotes go on the first and last paragraph of the quote and of each
  loose item, as the plugin's `p:first-of-type` and `p:last-of-type` rules
  put them, on a piece of the line that nothing splits (`glyphRange`: bold
  text or code running on to the next line would draw the quote twice), with that
  mark outside every other (`RichDecorations.outer`: a comment's highlight on some
  of the text would split it). A comment marker line is read as the reading view gets it once
  the comment parser strips it: a marker alone from the first column goes,
  line break and all (transparent, and collapsed by `cm-md-marker-line`),
  while an indented one, or one with other markers or spaces beside it,
  leaves a blank line (kind `blank`, drawn as one, and a loose list's
  separator). An item's content ends before the markers that close it. An
  item's later lines hide their indent past the quote marks the parser
  reads, and the block above an item's later paragraphs is found once per
  pass, not once per blank line. A block nested in an item, or straight under
  one with no blank line, takes the collapsed gap on its own first line
  (`gapAbove`; a fence's as a border outside its slab, `fenceEdge`), and what
  follows it in the item is spaced from it (`paraStarts` gives a later
  paragraph's item). An item that opens with a quote or a code block
  (`opensQuote`, `opensCode`) takes that block's margins. In a quote, the `>` lines beside a list, heading, rule or
  code are one gap each (`quoteBlanks`: drawn on the caret's line or the
  first), sized as if the blocks were outside it, and a heading or rule at the
  quote's edge collapses through it (`inner`). An h5 or h6 has no margins and
  sets as body text, as the plugin leaves them. A quote in a quote is set in one step more for each
  level (`--mdr-quotes`, `cm-md-quote-nested`), with a rule of its own from
  its first line's text. Not modelled: a table in a quote or one that opens a
  list item (shown as source), an empty `>` line at a quote's own top or
  bottom, code that opens a list item, and the gap above a list, a heading or
  code that opens a quote in a quote (a few pixels out; the code is also set
  in as in the outer quote). Every text line of a setext heading is set as
  the heading (`cm-md-h-cont` after the first), joined as a paragraph's are.
  Its underline is stepped over like a hidden comment marker and takes no room
  unless the caret is on it. Code set in by four spaces is the slab a fence
  draws, its spaces hidden until the selection touches the block. A link
  definition (`[label]: url`, not a footnote's) draws nothing on the page, so
  it is hidden and revealed as a hidden comment is (`isDefinition`, below). An ordinary HTML
  comment is set as the reading view sets it (mono, no ligatures; a
  standalone top-level one is not italic, while one beside text or in a quote
  inherits the italic and weight around it, in both views): one that is a
  whole top-level block classes its lines
  `cm-md-html-comment` (plus `-pre` when its body spans lines; kind
  `comment`, spaced from `--mdr-space-comment*`), one beside other text or
  inside a quote or list item only marks its run
  (`cm-md-html-comment-text`). A `>` line between two quoted paragraphs is
  their margin, not a text line (`cm-md-quote-gap`), except while a key has
  just opened it to type into, and only beside a paragraph or a comment the
  reader sees. A block that is only a review marker does not count: the
  reading view strips it, so a quoted marker line between two paragraphs is
  one more blank line of their gap. Several such lines in a row (`>` lines,
  quoted marker lines) are one margin, as the reading view closes them up:
  the caret's line draws it when the caret is among them, else the first,
  and the rest take no room (`cm-md-quote-fold`), so the caret moves through
  them without moving the page (`quoteGapLines`). Up and Down step over the
  folded lines, as over a top-level gap; Left and Right reach them. A comment straight
  against a quoted paragraph, with no `>` line between, pads the lower one's
  first line by their margin (`cm-md-quote-tight`). A quoted comment over
  several lines is the rendered `--pre` block: its lines at that block's
  line height (`cm-md-quote-comment-pre`), the margins beside it its wider
  one (`cm-md-quote-gap-pre`, `cm-md-quote-tight-pre`), and the `>` of each
  line after its first drawn as any quote line's (`drawQuoteMark`) and left
  out of the comment's mono run. A comment straight after a list takes the
  gap below the list as padding (`tightGap`). Comment styling stops
  at a table's revealed source. A quote's curly glyphs are the one rule
  above (`markEnds`: direct paragraph children, so never a comment, a fence
  or a tight list's item, and none when the quote holds no paragraph). The
  `>` lines of a list in a quote are `quoteGaps`'s, never `cm-md-quote-gap`,
  which only lies between the quote's own paragraphs. The line a key just opened in a quote counts as the paragraph it becomes when
  gaps are computed, so the first character moves nothing. A comment's mono
  style covers `<!--` through `-->` only, not text after it on the line.
  A comment the reading view hides (a hidden prefix's directive, an empty
  `<!-- -->`, or any comment with Render HTML comments off;
  `isHtmlCommentShown`) is hidden here too (#379), found on the editor's own
  parse by `hiddenComments` (`src/editor/hiddenComments.ts`, which leaves
  code, tables, HTML blocks and frontmatter alone) with the settings
  LiveEditor puts in the `commentVisibility` facet. In a line of text it is
  hidden with the space after it when a space (or the line's start) comes
  before it, or at the line's end with the space before it, so the words
  keep one space between them, as in the reading view (other hidden comments
  and review markers straight before it are read past; a comment the reader
  sees counts as text). A comment with its lines to itself takes no room:
  outside a quote, it, the blank lines and marker lines around it are one
  space between the blocks on either side, which the comment's first line
  draws (`cm-md-blank`, the gap between those blocks) while the rest fold
  (`cm-md-hidden-fold`); at the document's edge, or in a list item with no
  blank line, all of them fold (the document's own empty last line stays). In
  a quote its line is one more blank line of the margin (`quoteGapLines`),
  and draws it; before the quote's first block or after its last, it and the
  empty `>` lines beside it fold and count as no line of the quote
  (`cm-md-quote-edge`), so Left and Right reach it there but not Up and Down;
  the caret's line, or one a key opened, never folds.
  Between two quoted blocks `quoteGapLines` does not space (a heading, a list,
  a fence), its lines and the blank lines it adds fold the same way, one
  blank line staying if there was any.
  Elsewhere the drawn line is the one Up and Down land on. The caret reveals a
  hidden comment as source the way it reveals a span's marks (`touchedSpans`,
  keyed by the comment's own range as `HiddenComment`, so typing beside one
  keeps it open): from either edge in a line of text, anywhere on its lines
  for one of its own; moving away hides it again. Backspace at the start of
  the block below one, or Delete at the end of the block above, goes to the
  comment's far side instead of joining or doing nothing (`stepToHidden` in
  `joinAcrossGap`), where the key pressed again does nothing. Any other
  deletion from a caret that would take some of an unrevealed comment (a word
  or line delete, a key while the reveal is frozen) goes to the comment
  instead, the one nearest the caret when it would take several
  (`keepHiddenComments`, a transaction filter); a selection shows
  what it covers, so deleting one is left alone (nor with several carets). A
  held delete key (Backspace, Delete and their word and line-boundary
  forms, and a Mac's Ctrl+H, Ctrl+D, Ctrl+K; `deleteWay`) stops at a hidden comment's edge
  when the next repeat would reach into it, or into the quote mark or line
  break beside one that opens or ends its line (`RevealGuard.key`, on
  `repeat`); held moving away from it, the key goes on. During quiet entry a
  word or line delete from the edge of a comment quiet keeps hidden only ends
  quiet, which shows it, and there a modifier pressed on its own (Option
  before Delete) does not end quiet. Edit-mode
  search skips hidden comments, those in a table's cells too
  (`hiddenCommentRanges`), as the reading view's cannot find them, and a
  table's widget renders its cells' comments with the same settings. Known
  gaps against the reading view: the editor reads comments off lezer, so one
  the two parsers disagree on (a `>` that a nested quote leaves at a comment
  body's line start) or a comment inside a raw HTML block can differ. A hidden
  comment that runs over lines inside a paragraph is joined across them
  (`softBreakRanges`, `unseen`: no space while it is hidden). A comment over
  several lines has its `<!--` and `-->` on rows of their own, as the rendered
  view has. In a tight list item, whose text is no paragraph, the rendered view
  draws a one-line comment in the text's line, so its line is joined to the text
  (`commentsInText`). Known limits: a line of several comments
  (`<!-- a --><!-- b -->`) is one line here where the rendered view stacks
  them as block comments, and one over several lines inside a paragraph stays in
  the text where the rendered view breaks it out. "every pair of
  blocks is spaced as in the reading view" walks every ordered pair of
  block kinds, plus the no-blank-line cases, loose lists and headings as
  list items, at all three prose sizes in
  both engines, checking every block's first and second line (a list's
  second item too) for top and left, and every rule's position. Known
  limit it allows for: WebKit snaps a
  rendered list item's box before placing its text (list text up to 0.75px
  left at small prose, so left is checked to 1px). The spacing itself is derived from the rendered view's: headings and tables carry rem margins there and
  paragraphs, lists, quotes and code em margins, so an editor rule that
  stands in for a rem margin minus a blank source line (1.25em of prose)
  is written as `calc(2rem - 1.25 * var(--mdr-prose))`, with `--mdr-prose`
  the prose size as a length (`[data-prose-size]` sets it). A constant
  tuned at one size drifts at the others; `e2e/edit-mode.spec.ts` measures
  every block of the fixture in both views at all three sizes ("switching
  modes moves nothing on the page", helpers in `e2e/helpers/layout-parity.ts`)
  and fails on a shift over half a pixel; a second test does the switch at
  a normal window height, at several scroll offsets, and compares
  screenshots of the column pixel by pixel ("the switch is pixel-identical
  at a normal window height"), since a line height CodeMirror re-estimates
  off-screen never shows at a viewport tall enough to draw everything. Both
  run in WebKit too. `e2e/edit-parity.spec.ts` compares documents word by word,
  text styles included. The colours of a fence's words are painted without
  spans in both views (see Colours in code blocks): a span per token would
  split its text runs, and with them a letter's place. Playwright's WebKit sets the rendered view's list
  numbers a space further from their text than real Safari (27) and the
  desktop app do (those match Chromium, so the editor draws one space
  everywhere), and snaps its own markers to the pixel grid, so the pixel
  test excuses differences in the marker gutter in WebKit only. Page zoom
  is a third axis: Chrome rounds every length to a layout unit (1/64 px)
  at the zoomed size, so a gap split into two halves (an item's 0.25em
  above and below), a heading line height written as `1.75rem` where the
  rendered heading has text-lg's unitless ratio, or a list marker placed
  by a measured margin each round differently from the rendered view and
  drift a line a pixel off at 110% or move a bullet at 125%. So each
  editor gap is one length on one side, as the rendered collapsed margin
  is, heading line heights take Tailwind's own variables (a build folds a
  repeated ratio to five digits: `server/editor-line-heights.test.ts`), and the bullet is an
  outside marker like the rendered one. "the switch moves nothing at
  Chrome page zoom" checks this at 110% and 125% in installed Chrome with
  a per-host zoom preference (an emulated scale factor and CSS zoom do not
  round this way); it skips where Chrome is not installed. The
  plugin decorates the whole document, not a window around the viewport:
  CodeMirror drops a line's measured height when the decorations on it
  change, and a window that follows the viewport changed them on every
  scroll, so lines leaving it went back to estimates and the page above the
  reader changed length. It asks `ensureSyntaxTree` to cover the document
  first (the idle parse worker may not have reached the end, and an
  undecorated line measures at a plain line's height) and rebuilds only when
  the text, the parse, the context, the block widgets or the selection change
  (a scroll on its own is none of those). A 2,200-line document rebuilds in a
  few milliseconds.
- `blockWidgets.ts`: renders tables, Mermaid fences, and lone images as block
  widgets (a table inside a blockquote or opening a list item stays source,
  since the widget would render the quote marks as text or swallow the
  bullet; one further down a list item is set in to the item's text, drawn
  from its source without the indent, `tableSource`, and written back with
  it, `TableAt.indent`; only a three-backtick Mermaid fence, the one `collectMermaidBlocks`
  indexes, gets a diagram widget), drawn until the selection (or a find
  match they do not show) opens them to source. A table's widget is wired as a grid by
  `tableCells.ts`. A diagram's widget paints its comments on the labels
  (`matchLabel` picks the same copy of repeated words as the source has),
  and carries the Edit diagram button, the double-click and the arrow keys
  that open its source.
- `tableCells.ts`: editing a rendered table in place, cell by cell (the open
  field, keys, grip and right-click menu, drag selections for comments, the
  grid's comment highlights, and the redirect and keymap that bring the
  caret into the grid).
- `tableCommands.ts`: the table model read from the syntax tree, the row,
  column, alignment and Edit as markdown commands, the aligned rewrite, and
  the deferred format once the caret leaves an edited table.
- `diffOverlay.ts`: the diff overlay's line marks and removed-line widgets,
  plus the chunk positions the toolbar's prev/next step through.
- `search.ts`: case-insensitive match highlighting for find-in-document, in
  the text as it is drawn (a character reference as the character it stands
  for, hidden marks and comment markers as nothing; a marker in a code block
  is text), then in the hidden source. The raw view's editor, with no
  language, matches the source and skips a match that reaches into a marker.
- `searchMarks.ts`: the same highlights painted on drawn tables, diagrams and
  HTML.
- `headings.ts`: extracts headings from the syntax tree with the same text
  and ids the rendered view produces (no link tail, no image, an undefined
  reference's brackets kept), those written as HTML included, plus the
  active-heading rule the outline uses and whether the first has gone by.
- `jumps.ts`: the scroll to a heading (outline, breadcrumb), a comment (card)
  or a find match.
- `inlineText.ts`: the text drawn another way than it is written (character
  references, collapsing spaces, a hard break's backslash).
- `inlineHtml.ts`: HTML elements in a line of text, their tags hidden and their
  look kept.
- `htmlIslands.ts`: runs of raw HTML blocks, drawn by the reading view's pipeline
  as block widgets.
- `readingSyntax.ts`: inline syntax added to the editor's parser to match the
  reading view's.
- `blank.ts`: `isBlank`, markdown's idea of an empty line.
- `linkRefs.ts`: which references the document defines (CommonMark label
  matching, footnote definitions) and a link's tail range, shared by the
  decorations, the reveal, the outline and the link command.
- `sync.ts`: `minimalReplaces`, which external changes apply through outside
  undo history: one replace per place that changed (by line, then by word), so
  what the reader deleted between two of them comes back in its own place on
  Undo. Markers are compared by comment id, and one that changed is replaced by
  whole JSON fields, so a marker the history gives back without them still parses.
- `undoMarkers.ts`: keeps comment markers as they are now through Undo and
  Redo.
- `focus.ts`: mirrors DOM focus into editor state, since a state field can't
  read focus directly and block widgets need it to decide whether to reveal.
- `theme.ts`: the minimal CM6 theme that makes the editor inherit the
  surrounding rendered-prose typography and colors.
- `proseClass.ts`: the shared Tailwind typography classes both the rendered
  view and the editor apply, so switching modes doesn't change type sizes.

CodeMirror sizes the lines it is not drawing from a default line height it
samples from a short plain line in the viewport, and when that sample moves by
more than a fraction of a pixel it drops every height it is not looking at and
re-estimates from the new one. Line heights here vary by construct (a short
code line is 27px, a short paragraph 29.25px at the large size), so the sample
changed with the scroll position and undid the measurements the restore walk
had made. `pinLineHeightSample` (`LiveEditor.tsx`) makes CodeMirror take its
own fallback probe (a plain `cm-line` it appends when no line in view is
measurable) every time, so the sample is constant. It reaches into
CodeMirror's internals (`docView.measureTextSize`, the tile walk) and is
guarded to do nothing if their shape changes. The line CodeMirror sampled
from in practice was a whitespace-only line (one space between two blocks,
a common leftover), which is a measurable text line at the blank line's
height; the edit-mode fixture carries one so the pixel test fails without
the pin.

Toggling keeps the reader's place: `setEditMode` captures the block at the top
of the viewport (rendered blocks carry `data-src-start`, clean-markdown offsets;
the editor names the block its top line is in with `readBlockAt`) together with the
container's scroll offset and the document page's height, and, once the other
view mounts, restores it: `applyRenderedAnchor` (`src/lib/scroll-anchor.ts`)
for the rendered view, and the editor's own mount effect (`initialAnchor` prop)
for edit mode. Both first compare page heights: the two views lay the
document out identically, so when the heights match the captured scroll
offset is exact by construction. It is restored to the fraction of a pixel
by `restoreScrollTop`: under a page zoom (the desktop app runs at 125%) a
trackpad leaves the container between whole CSS pixels, and `scrollTop`
reads that rounded and writes only whole pixels snapped to the zoom grid,
which moved every line a device pixel on the switch (#460). The anchor also
records the page's top (`pageTop`, from `pageTopOf`), and the restore scrolls
to the offset that puts it back there. The block-based
correction only runs when they differ (a construct the two lay out
differently, such as code in a list item, or a document past the edit-mode
walk's cap), because a block's measured top can differ by a fraction between a
rendered wrapper and an editor widget, and correcting for that would move
the reader off the offset they had. That correction places the block with
`scrollToExact` too, both ways: whole-pixel `scrollTop` writes left every
line up to a pixel off at the desktop app's zoom. Its offset is then
wherever the other view's longer page puts it, usually between two steps of
the zoom's scroll grid, so `scrollToExact` lands on the nearer step (it aims
again past a short first landing and keeps the nearer of the two, which also
suits an engine that snaps to the nearest step). The rendered view knows a place
by its block (a list item or a quote is one block however much it holds), so
the editor anchors on that block and its own top, not on the top line: a line
far inside a nested list once put the list's first line at its place.
`src/editor/readBlock.ts` works the block out from the marker-free text, by
the same rules as the pipeline's `rehypeAnnotateSource`, so a change to what
that annotates belongs there too. The editor never anchors on
a frontmatter line: the box has no source of its own, so the switch back put
the following heading at that line's place and the page jumped past the
frontmatter. The editor reserves the reading view's height, walks the
scroller through the whole document one window at a time running
CodeMirror's synchronous layout pass at each stop (so every line has a
measured height rather than CodeMirror's estimate, the reading view's own
scroll offset lands the target line exactly, and each comment anchor's text
offset within its line is recorded for `anchorTops` to use while the anchor
is outside the rendered window), and only then lets the first frame paint; a
short follow-up loop absorbs residual measurement and yields the moment
anything else scrolls the container. It has to live in the editor's mount
effect because React's dev-mode second mount would otherwise discard the
positioned view.

Both views end at the same height: the rendered view appends an empty
`[data-prose-end]` sentinel so the typography plugin's `.prose > :last-child`
rule does not zero the last block's margin (edit mode draws the file's
trailing newline as a blank line of the same size), which keeps the maximum
scroll offset and the sticky rail's position at the bottom identical. The
scrollbar's comment ticks (`useCommentTicks`) take the editor's anchor
measurer in edit mode, since CodeMirror paints no highlight for an anchor
outside its rendered window.

#### Editing in the raw view

With the raw view showing, edit mode mounts `SourceEditor`
(`src/editor/SourceEditor.tsx`) instead of `RawView`: a plain CodeMirror 6
editor over the file's text (no rich-markdown layer) that is laid out and
coloured as the raw view is. It takes RawView's colouring from the same
`rawRegions` (a `Decoration.mark` per region, the same `.raw-*` classes),
draws the line numbers with a `span.raw-line-number` gutter (`rawLineNumbers`
in `rawMarkers.ts`, in place of `lineNumbers()`; not a fixed gutter, so the
numbers keep LCD text beside Chromium's caret, #368), wraps like RawView, and sets
tab size 4, what RawView's cells inherit from Tailwind's preflight. Toggling
Edit moves nothing: the row geometry matches RawView's to within 0.5px.
`RawSheet.tsx` is the App-owned scroller and sheet both views render inside,
so the scroll position and the sheet survive the swap; `RawPlace` (also
there) is a scroll place: `scrollTop`, a 1-based source line, the line's
offset from the scroller top, and `exact`.

- **Pills.** `rawSourceDecorations()` (`rawMarkers.ts`) draws each review
  marker as RawView's pill (`.raw-comment-marker` > `.raw-marker-pill` +
  `.raw-marker-json`) with a `Decoration.replace` widget, atomic like the rich
  editor's hidden markers. A marker that spans lines (the JSON may break
  across lines) gets one segment per line, so `.cm-line` count equals the
  document's lines; an empty line inside the JSON gets no segment (nothing
  to draw there) and stays inside the marker's atomic span. Fold state is App's (`rawExpandedMarkers`,
  `toggleRawMarker`), the same set RawView reads, so a pill folded or
  unfolded in one view is in the same state in the other. A press on a pill
  folds or unfolds it and does not move the caret or open the card (it does
  not make the comment active, as in RawView). An id-less or malformed marker
  draws its text with no pill and is protected from a nibble, but a
  replacement that covers it can remove it, as in the rich editor.
- **Guards.** `commentGuards()` in `comments.ts` is the protections from
  `commentLayer()` without the hiding or painting: the change filter that
  refuses a single-character nibble into a marker, `anchorSync`,
  `keepComments`, and the cut and copy handling. `commentLayer()` is now
  `commentGuards()` plus the decorations.
- **Not drawn.** Anchor highlights: the source editor shows the marker, not
  the text it anchors. The active comment still rings its pill, and the
  drawer card's jump scrolls to the marker and flashes it
  (`raw-comment-marker-flash`) once the scroll has settled.
- **Diff.** The diff overlay is not drawn while editing in the raw view. The
  setting is unchanged: the view menu's diff item and the DiffBar's Show/Hide
  toggle are disabled with "Diff isn't shown while editing in Raw view"
  (`RAW_EDIT_DIFF_REASON`; `diffUnavailableReason` on DocStrip,
  `toggleUnavailableReason` on DiffBar), the palette's "Toggle diff overlay"
  is left out, and the overlay returns on Done. Both get the drawn state
  (`diffDrawn`), not the setting, so the menu item reads "Show diff",
  unchecked, while nothing is drawn. The bar keeps its count and
  Mark reviewed (no prev/next, no reference label), diff marks and jumps are
  off, and switching to the raw view while editing does not auto-open the
  diff.
- **Keeping the place.** Edit in the raw view keeps the scroll offset exactly
  (`exact`), by the measuring walk the rich editor's restore uses, so nothing
  moves. Both directions place the top source line to the fraction of a pixel
  with `scrollToExact` (`src/lib/scroll-anchor.ts`, the helper behind
  `restoreScrollTop`), since a `scrollTop` write rounds and moved every line a
  device pixel at the desktop app's zoom (#462). With the diff drawn the two
  views differ in height (removed text is drawn), so Edit places the top
  source line at the same offset instead (`exact: false`). Done puts the editor's top source line back at its
  offset in RawView by its `data-source-line` row (`RawViewHandle.showPlace`;
  `scrollTop` only when that row is missing), because the editor's offsets
  rest on estimated heights for lines it never drew (past the walk's cap, or
  after a scrollbar drag or an outline jump). With the diff drawn, Done lands
  on RawView's first change, as opening the raw view with a diff does.
  `rawPlaceRef` carries the place; the scroll-memory restore yields
  (`restoreYields`) while a raw place is pending or while a handoff the
  arriving editor takes (its text matches) is, so it cannot override either.
- **Finding the scroller.** Both editors position themselves in their own
  mount effect, and on a view switch or a reload the scroller mounts in the
  same commit: React attaches the ancestor's `containerRef` only after its
  children's layout effects, so the ref is still null there (React's
  dev-mode StrictMode second mount sees it attached and hides this). The
  editors therefore look the scroller up from their own host with
  `scrollerFor` (`src/editor/scroller.ts`): `closest('[data-doc-scroller]')`,
  the attribute on RawSheet's scroller and on the rendered view's scroller,
  with the ref as the fallback.
- **Switching views while editing.** `changeViewMode` in `App.tsx` (the view
  menu, the palette's view commands, the draft session's rendered switch) runs
  the outgoing editor's `handoff(scrollEl)` first: the rich editor settles an
  open line, table grid and table format (their changes report through
  `onChange`), then both capture an `EditorHandoff` (`handoff.ts`: the text,
  the caret, the top of the caret's own row within the scroller (not its
  line's: a wrapped line can start above the viewport), the top visible
  position, and the undo history with what it does not know of the comments
  (`outsideHistory`), as `state.toJSON` JSON). App then flushes the
  save and switches. The arriving editor rebuilds its state with
  `initialState`/`stateFromHandoff` when the text matches (CRLF counted as LF),
  so the caret and the whole undo stack carry across; if the history JSON
  will not load it falls back to a fresh state with the same text and caret
  (no undo), and if the text differs it cold-mounts. It restores the place
  with the caret's row at its old offset, whatever the arriving column wraps
  the line to (or the top line when the caret was off screen; positions map between the rich editor's and the source editor's
  via `rawToCleanOffset`). The rich editor takes the handed caret quiet
  (`quietReveal`), as a fresh entry does. Focus is taken unless a text field
  such as the search box already holds it. The rich editor's open-line undo
  records do not survive the JSON, so undoing the Enter that opened a line
  after a round trip undoes it as a plain change.
- **Search and outline.** Find counts differ slightly: the source editor
  skips marker bytes (it counts what the pill shows and what you type),
  while RawView counts the pill's visible words and may also count text inside
  folded marker JSON. The outline and heading jumps work in the editor
  (`activeHeadingId` uses `activeHeadingAt`, as the rich editor does).
  RawView is a heading source too (`getHeadings` from `extractRawHeadings`,
  `activeHeadingId` by the same rule over its `data-heading-id` rows), which
  App's `headingSourceRef` returns in the raw view out of edit mode, so Done
  (even right after typing, when the save's flush changes the content)
  always has a source to read. `useHeadingTracking` takes kind `'source'`
  while raw editing and `'raw'` in the read-only raw view.
- **Known limits.** RawView splits rows on LF only, while CodeMirror also
  breaks lines at a lone CR, so a file with CR-only line endings lays out
  differently on Edit (saves keep the endings).
- **Tests.** `e2e/raw-edit.spec.ts` (both engines): the parity test compares
  every source line's row by line number to RawView's within 0.5px (the line
  numeral's box, the first character, every marker, at several scroll
  offsets, entering and leaving, folded and unfolded), and the pixel test
  compares screenshots at 1440x900 with only the caret's line band excused.
  The rest cover typing and undo, marker survival, find and heading jumps,
  the drawer flash, the diff gating, CRLF, a 3,000-line document, Done after
  a jump past the measuring walk, the outline after Done right after typing,
  agent writes, the shortcuts, and view switches while editing (a deep caret
  at a tall paragraph's end stays in view both ways). Fixtures:
  `e2e/fixtures/raw-edit.md` and its baseline; the long ones are generated
  by the spec. The StrictMode-hidden scroller case is pinned by unit tests in
  `SourceEditor.test.tsx` and `LiveEditor.test.tsx` that mount the scroller
  with the editor outside StrictMode.

### Left sidebar (full height)

The sidebar owns the window's full left edge, top to bottom; the main column
(the document panel: its tab strip, then the page, with the review band docked at its bottom while a review is shown) starts to its right. Two states:

- **Expanded panel** (`[data-sidebar-panel]`, resizable): the Explorer/Outline
  view tabs and close X share the 34px top row (`[data-sidebar-top]`, the tab
  strip's height, so the two rows share a center line; no logo), then the panel content, and the settings gear pinned in a bottom row, with the author name
  button (`AuthorButton`, click to edit in place) to the right of the gear.
  Nothing else goes in that row.
- **Collapsed icon rail** (`[data-sidebar-rail]`, 40px): the open panel
  folded, item for item, with no logo: Show Explorer and Show Outline icon
  buttons (the first centered on the 34px row the tabs and the open panel's
  switch share), spacer, settings gear at the bottom. Clicking an icon expands
  the panel to that view. The app logo appears only on the empty page.

There is no explorer toggle in the tab strip; `Cmd+B` still toggles
(rail <-> panel), and the whole sidebar (rail included) hides in focus mode.
The app logo and the settings gear live only in the sidebar.

### File explorer

Sidebar view (`Cmd+B`) for browsing and opening markdown files. A middle click
or Cmd/Ctrl-click on a file (`isBackgroundOpenClick`) opens it in a tab behind
the one shown (`onOpenFileInBackground`), added to recent files but no jump for
Back; the row cancels the middle button's press so Windows and Linux do not
start autoscrolling. The panel sizes
itself `flex-1 min-h-0` so a long listing scrolls inside the panel instead of
pushing the settings button out of the sidebar's bottom corner.

**Ways in.** Besides the sidebar rail and revealing a file's folder, the panel
can be pointed at any folder with `Open folder…` in the command palette (File
section, right after Open file) or the Cmd+O opener's second row, or by typing a
folder path in the opener. All three go through `openFolder` / `revealDirInExplorer`
in `App.tsx`. `openFolder` shares `trustFolderInFlightRef` and `trustFolderPending`
with `handleTrustFolder` (one native dialog at a time, an Allow button reads as
busy), starts the picker at the explorer's folder (else the active file's
folder), retries access-denied tabs on a pick, and never touches `sawGrant` or
`grantedDir`. When the app points the panel at a folder that cannot be listed
(refused or missing) and it is not the folder on screen, `browse` clears the old
listing so the Allow card or the error shows instead of the previous folder; a
failed refresh of the folder already on screen, and in-panel navigation, keep
the listing.

**Folder path.** `ExplorerPath` heads the listing with the path to the folder
on screen, built from the browse response's `ancestors`, so only folders the
server allows appear (the home folder reads `~`). Each folder above the current
one is a button that goes there, and each `›` after a folder opens a menu of
the folders in it (fetched from `/api/browse` on open), with the one on the
path checked, to go to a sibling. Folders that do not fit fold, outermost
first, into a `…` button whose menu lists them; the fit is measured from a
hidden copy of the whole path and redone when the panel resizes, and the
folder on screen always shows. Going up a level is the list's first row
(`..`, titled "Go up to <folder>"), shown when the folder has an allowed
parent.

**Where the panel was left.** `FileExplorer` unmounts whenever it is hidden
(the Outline tab, a closed panel, focus mode), so it reports each folder it
lists through `onRemember` as an `ExplorerMemory` (`dir`, plus the
`placement` and `revealNonce` that last placed it), which `App` keeps in a
ref. On remount it browses the remembered `dir` only when both still match its
props: a reveal, or a file opened from outside in another folder than the one
the panel was placed in, moved the panel since and wins (an outside open into
that same folder changes neither, as it would not move a mounted panel
either). A remembered folder that fails to list (deleted, no longer trusted)
falls back to `initialDir` before any error shows.
The match is checked in the panel rather than by `App` clearing the memory in
an effect, because a reveal mounts the panel in the same render that bumps the
nonce, before any `App` effect runs.

**Folders in place.** A click on a folder row (anywhere on it: chevron, icon or
name) opens or closes it in place, below its row, and Enter or Space on a
focused row does the same (a click with `detail` 0 or 1). The second click of a
double-click (`detail === 2`) goes into the folder instead, undoing the first
click's toggle, and so does the folder menu's Open in Explorer. The chevron
(`[data-chevron]`) only ever opens and closes, however fast it is clicked; the row's title
says "Double-click to open <name>" and the row is `select-none` so the
double-click selects no text. An open folder shows its subfolders, its markdown
files and its own other files line (closed by default, scrolls its first
row into view when opened by click), or "Empty folder", "No access to this
folder" (403) or the server's message; "Loading…" only once that folder's own
first listing has taken 300ms (each loading listing carries `since`). Rows indent 12px per level (`INDENT_PX`); folder rows carry a
16px chevron column (`CHEVRON_PX`), and files at a level that has folders leave
that column blank so their icons line up (a root with no folders keeps the
plain 12px). Any number of folders can be open, nested to any depth. The root
listing drops "No markdown files" when the folder has other files.

**Tree keys.** The listing is a tree (`role="tree"`, "Files in <folder>"):
every row (`..`, folders, files, each other files line, other files) is a
`treeitem` that keeps its `<button>`, carrying `aria-level`, `aria-posinset`
and `aria-setsize`, with an open folder's rows (and an open line's files) in a
`role="group"` after its row. Each row has a tree key (`data-tree-key`: its
path, `up:` for `..`, `others:<folder>` for a line) and the key of the row it
sits under (`data-tree-parent`). One `onKeyDown` on the tree takes plain
arrows, Home and End on a row: Up and Down step through the rows showing (no
wrap; notes like "Empty folder" and the name field are not rows), Home and End
go to the first and last, Right opens a closed folder or line (a click with no
count, as Enter) and on an open one steps to its first row, Left closes an open
one and otherwise steps to the row it sits under (nothing at the top level, on
`..`, or Right on a file). A modifier leaves the key to the app (Alt+Left is
Back). The tree is one Tab stop (roving `tabIndex`, `tabStop`): the row last
focused or clicked (`lastRowRef`, with the keys of the folders above it), else
the nearest of those folders still showing, else the open file, else the first
row, settled by a layout effect after the rows change. Closing a folder or line
by click while a row inside it had focus moves the focus to it
(`keepFocusOnClose`). Letters keep their app meanings (no type-ahead).

Which folders are open (and whose other files are open) lives in the panel,
seeded from and reported to `App` as an `ExplorerTreeMemory` (`treeMemory` /
`onTreeChange`, `explorerTreeRef`), so it survives the panel unmounting but not
a reload. Paths stay open when the panel moves: going into a folder and back up
finds its open folders as they were. Opening a folder, or a folder's listing
landing, never scrolls the list: the active file is scrolled into view only
when the root listing or the active file changes (`scrolledForRef`). The one
exception is a scroll still owed: when the active file sits in folders that were
already open but whose listing had not landed, the scroll happens when its row
appears. Opening a closed folder that holds it does not scroll.

Each open folder has its own listing in `childListings`, fetched by one
scheduler effect: every open folder whose row is on screen is listed once per
root listing (`rootGenRef` counts them), as it comes into view, so a navigation,
a refresh (`listingNonce`, a committed name field) or a reveal re-lists them
all, level by level. Opening a folder always lists it afresh; a refresh keeps
the old rows on screen until the new ones land; an answer to an older request
for a folder is dropped. Each listing is tagged with the reveal its root
listing was fetched for. `refreshRoot` re-asks for a listing still on its way
(a navigation's or a reveal's) instead of cancelling it with one of the folder
on screen, and `browse` drops a listing that a later browse has replaced.

**Changes on disk (#440).** Files added, removed or renamed outside the app
(an agent writing a spec) show up without a refresh: while the panel is
mounted and the page visible, the server is asked every `QUIET_PROBE_MS`
(0.4s, or four times what the last round took, up to 2s) for the stamps of the folder on screen and every open folder shown
(`POST /api/browse/stamps`, #445), and the ones whose stamp is not the one
their listing came with are listed again, one request at a time (`cache:
'no-store'`, given up after `QUIET_RELIST_TIMEOUT_MS`, 5s, so a stalled folder
does not hold up the rest). A plain save does not move a folder's stamp; a save
that swaps the file in by a rename does. A folder is listed again whatever its
stamp says after `QUIET_SAFETY_MS` (10s, for a disk that keeps a coarse time or
none), every `QUIET_RELIST_MS` (2s, one sweep) when the server gives no stamp
for it (or no answer within `QUIET_PROBE_TIMEOUT_MS`, 1s), and right away when the page shows again. There is no server folder
watch: the page keeps one watch stream (#363), macOS reports plain saves as
folder changes too, and on Windows a watched folder blocks renaming the folder
above it. A listing is swapped in only when it differs (`sameListing`); one
that came again the same leaves its new stamp in `confirmed`. An error in a
sweep is logged and the next one still runs.

A quiet listing is not a listing landing: it never bumps `rootGenRef` or a
child's `gen` and `tag`, so it cannot serve or spend a reveal, a create, rename
or flash request, nor scroll to the active file. Those compare the count of the
root listing on screen, `genOf(data)` (a module `WeakMap` from each root
listing to its count; a quiet listing keeps the count of the one it replaced),
not `rootGenRef`, which `browse` bumps before its listing renders. A scroll
still owed to an open folder on the way to the active file whose listing
failed is called off when that folder lists quietly, rather than jumping the
list whenever it recovers; an open file whose folder was listed without it
(opened a moment after an agent wrote it) is scrolled to once when a quiet
listing brings its row in, unless the reader closed that folder meanwhile. A
folder whose own listing is on its way is skipped, an answer is dropped when
the root listing or that folder's entry changed, a real listing started or
failed since, or the folder is no longer shown (the root swap is a functional
update, so a cleared listing queued by a failed browse wins), and no sweep
runs while a name field is open. A rename field whose file is no longer listed
closes (it would otherwise stay open with nothing on screen to close it), and
a pending row focus (`pendingFocusRef`, after a rename, create or cancelled
field) is forgotten once the listing it waited for lands without the row or
fails, so a file of that name made later does not take the focus.

A failed quiet listing keeps the rows, and that folder is asked again after 1,
3, 7… sweeps (at most about a minute) until it lists, or at once after a real
listing of it lands (a quiet answer counts, failed or not, only if no real
listing started, failed or landed while it was out); an open folder whose
listing failed recovers when it lists again. `/api/browse` answers a deleted
folder with a 404 and logs nothing (a folder whose parent is still there fails
at the `stat` with ENOENT on that folder's own path, not as a
`PathMissingError`; an entry vanishing mid-read is still logged). When the
folder on screen itself is gone (`missing: true`, `goneDir`, #446) the tree gives way to
"Directory not found": the path bar stays, for the way out, and New file goes, as
there is nowhere to put one. The folder is asked about once a sweep and shows
again by itself when it is back. A folder that only can't be read (403, an
unreachable disk) keeps its rows. A folder a
quiet listing drops loses its listing, every listing under it (found through
the listings' own paths, never by separator: the folders a listing below
lists, and those whose own listing names one below as `parent`, so a folder
whose listing failed does not hide them) and any listing of them still on its
way, so if it comes back it is listed afresh rather than with its old rows.

Rows added or removed above the view do not move the rows in view: before a
swap the panel measures up to eight rows in view (`anchorRef`), and after it
scrolls so the first of them
still there is where it was. WebKit has no CSS scroll anchoring; Chromium's is
switched off on the list (`overflow-anchor: none`) only while a measurement
waits, so the two do not fight and real listings keep it. The measurement
serves every quiet listing set before the next render and is dropped at the
first render of the tree without any of them, or after a second if none comes. Not at the very top, where a new
first row shows, and not when the list scrolled between the measure and the
render (the reader is moving it).

**Other files.** `/api/browse` returns `otherFiles`, and the listing ends with
a quiet disclosure line, "Show N other files" / "Hide N other files"
(`aria-expanded`, no chevron so it never reads as a folder), with the rows below
it, after every markdown file so showing them never moves a review file. The
line's text starts in the file-name column and the rows line up with the
markdown files at their level (the root's gutter included). The open state lives in
localStorage under `md-redline-explorer-other-files-open`, so it survives the
panel unmounting; opening it by click scrolls the first row into view, a
remembered open does not. Rows are muted, carry a type icon (image, table, code,
text, page), and are never opened as tabs. `otherFileHint` (App passes
`revealLabel` on a local page) is read out with the name (`data.csv, Show in
Finder`); without it the row reads by name alone (no `aria-haspopup`, since
`ContextMenu` has no menu roles). A row click calls `onActivateOtherFile(info,
viaKeyboard)`, wired to `handleOtherFileActivate` in `useContextMenuItems`. On a
local page (hostname `localhost`, `127.0.0.1`, `::1` or `[::1]`, a UI hint only;
the server's rules are unchanged) it calls `revealInFinder` at once. On a remote
page a reveal would happen on the host's desktop, so it opens a menu: Copy Path,
Copy File Name, a divider, then `{revealLabel} on Host`; opened from the keyboard
(`open(x, y, { focusFirst: true })`) the first item takes focus. The right-click
menu on a row (local) is `{revealLabel}`, Copy Path, Copy File Name. Copy items
use `copyText` (`src/lib/clipboard.ts`, with a fallback for non-secure pages) and
toast `Could not copy` on failure. `revealInFinder` toasts `Could not find
{basename}` on a 404 and `Could not reveal file` for any other failure.

**Reveal in explorer.** `revealDirInExplorer(dir, filePath?)` in `App.tsx` backs
both the tab context menu's "Reveal in Explorer Sidebar" and the explorer's
"Open in Explorer" on a directory. It sets the directory, switches the left
panel to Explorer, opens it, and bumps `explorerRevealNonce`. The nonce is what
makes a reveal work when the explorer is already pointed at that directory:
`FileExplorer` re-browses on nonce change, since the panel tracks its own
navigation and the stored directory alone would not have changed.

A reveal applies exactly once. The consumed nonce is recorded the moment the
reveal lands, because `revealPath` stays set afterwards and would otherwise keep
winning every later scroll-into-view and re-flashing its row whenever the active
file changed. Consumption is owned by `App` (`explorerRevealConsumedRef`, seeded
into the panel as `revealConsumedNonce` and reported back via
`onRevealConsumed`) rather than by the panel: `FileExplorer` unmounts on every
sidebar toggle, Outline switch and focus-mode entry, so panel-local state would
resurrect a spent reveal on the next remount. It is a ref, not state, because
recording a consumption must not re-render — that would scroll the panel a
second time, away from the row just revealed. A reveal is served or retired only by a listing of the file's own folder that
was fetched for it (`revealProgress`), so a row in an older listing cannot spend
it and a still-in-flight browse of some other folder cannot retire it early: it
is served when that listing has the file and retired when it arrives without.

**A reveal below the folder on screen.** When the panel is showing a folder and
a reveal names a file strictly below it (`foldersBelow`), the panel stays on
that folder: it opens every folder from just below it down to the file's
folder, lists the folder on screen again for the reveal, and the reveal waits
until each folder on the way has a listing tagged with it. A folder on the way
that is not listed (a dot folder, gone, refused) falls back to listing the
file's own folder, as before. The reveal is spent (its rename or flash request
dropped) when the reader closes a folder on the way, goes to another folder, or
the listing for it fails, or a later placement (a file opened from outside, an
opened folder) moves the panel on (`revealPlacementRef`). A panel that unmounts
after the reveal's listing of the folder on screen landed resumes that folder
and carries on in place from there (`adopt`); one that unmounts before goes to
the file's folder, as a hidden panel's reveal does. Only the effect run
for a new reveal nonce serves it in place (`handledRevealRef`), so a later
placement goes where the app points it. A reveal of a folder alone (Open in Explorer, Open folder…, New
File… from the palette), a reveal outside the folder on screen, and any reveal while the panel
is hidden (it has no listing yet) go to the folder as before.

The revealed row scrolls into view and, when it is not the active file, flashes
briefly. The flash timer lives in its own effect keyed on `flashPath` rather
than in the reveal effect, so an interruption (opening another file mid-flash)
re-arms the timer instead of tearing it down and leaving the row highlighted for
good. A row that is both the reveal target and the active file claims both refs,
so the active-file scroll keeps working after the reveal is spent.

### File actions

New file, Duplicate, Rename and Move to Trash for Markdown files, behind the
Editing (beta) setting (`settings.enableEditMode`, the key kept its old name).
While it is off no menu offers them and the server answers 403. The client
reads it as `fileActionsOn` in `App.tsx`; `FileExplorer` gets a `fileActions`
prop (`create`, `rename`, `trash?`) that is absent when the feature is off, and
Move to Trash (Move to Recycle Bin on a Windows host) is also absent where
`/api/platform` says `canTrash: false`.
Markdown only, trusted folders only, never over an existing name, never deleted
for good, and a rename never leaves its folder; there are no moves and no folder
actions.

**Where they are.** The explorer's file row menu (Rename…, Duplicate, then Move
to Trash as a danger item after a divider), its folder and blank-space menus
(New File…), a New file icon button at the right end of the path row
(`aria-label="New file"`), the tab menu (at its end, after Copy File Name: a
divider, Rename… and Duplicate, then Move to Trash as a danger item after another
divider), and the palette ("New file…", "Rename file…",
"Duplicate file", "Move file to Trash", the last three on the active file). On a
focused explorer file row, F2 renames and Delete (or Cmd+Backspace) starts Move
to Trash, never while the name field is open. Shift+F10 and the Menu key on a
focused row (file or folder) open its menu through the row's own `onKeyDown`
(`openMenuFromKey`), not through the browser's `contextmenu` event, which Blink
may raise with a pointer position and button 0 and which macOS or headless
browsers may not raise at all. It calls `preventDefault`, anchors the menu to the
row's bottom-left with `viaKeyboard: true`, and the first item takes focus. This
works with the setting off too, since the menu exists then; only F2 and Delete
are gated. A native `contextmenu` that trails the key within 400 ms is ignored so
the menu neither opens twice nor re-anchors, and a `contextmenu` with button -1 or
at (0, 0) is still read as keyboard-opened as a fallback.

**The name field.** `FileExplorer` owns it (`NameFieldRow`): a text row styled
like a file row. New file prefills `Untitled.md` (`Untitled 2.md` while taken in
the listing) with the stem selected; Rename turns the file's row into the field
with the part before the extension selected. Enter commits, Escape cancels, blur
commits only while the window has focus (`document.hasFocus()`; switching to
another window keeps the field open with its text, to finish with Enter), empty
cancels and an unchanged name makes no request. Switching the setting off drops
an open field. An error (taken name, refused name, anything else) keeps the field
open with the text and shows the message under it as `role="alert"`; the field is read-only while a request is
out. When the field's row has gone by the time the error arrives (its folder was
closed, the panel hidden, the listing replaced), App shows it as an error message
that names the file instead (`onUnseenFailure`, `fileActions.failed`). A rename from the tab menu or palette goes through `requestRename`, which
reveals the file's folder in the explorer (opening the panel) and sets
`renameRequest { path, nonce }`; the explorer opens the field at once when the
file's row is on screen, else when its reveal is served (and drops it when the
reveal is retired or fails, or a newer reveal replaces it; a request with no
reveal of a file waits for the next listing). New File… on a folder row asks with
`inPlace` and no reveal (`requestNewFile(dir, { inPlace: true })`, only while the
panel is mounted), so the folder on screen stays: the folder opens in place, and
the field opens inside it, after its subfolders and named against its files,
once a listing of it asked for since the open lands (at once when it is already
open and listed for the current root listing; an open folder whose listing failed
is listed again). The request is dropped when that listing fails, the reader
closes the folder first, its row leaves the screen, another field opens
meanwhile, or the setting is turned off; a folder whose row is not on screen is
gone into as before. An empty folder drops its "Empty folder" note while the
field is in it. Escape returns focus to the folder row, and closing the folder
(or one above it) backs out too (`holdsField`). The same goes for a rename field
whose file sits in that folder or below it: a rename not yet submitted is
cancelled and the file keeps its old name (#449). One already submitted with
Enter still completes; its field goes with the folder. The row's press keeps focus in the field so no blur
commits it, and the click drops the field (`flushSync`) before focusing the row.
A press with no click (dragged off, Ctrl-click) leaves the field as it was. The
field sits at its row's indent, and goes when its folder leaves the screen (another folder listed, or
its folder closed). `App` drops the request as soon as a mounted panel has seen
it, so hiding and showing the panel afterwards does not reopen it. A rename or
flash still waiting for its reveal when the panel hides is handed up at unmount
(`onPendingRequests`, an `ExplorerPendingRequests` of path and reveal nonce, kept
in `App`'s `explorerPendingRef` like the explorer memory) and taken back at the
next mount (`pendingRequests`), so it is served when that reveal lands; a newer
reveal drops it, and turning the setting off clears it. A New file still waiting
for its folder's listing goes the same way (#453): it opens its field in that folder on
return, in place when it came from a folder row, unless the app has pointed the panel
elsewhere since (`create.placed`, a placement and reveal nonce). Duplicate from the palette or tab menu does the
same reveal and flashes the copy's row (`dupFlashPath`); it never opens the copy.
New file opens the new file in a new active tab with edit mode on.

**Before a rename or a trash.** Every entry point goes through `requestRename`,
`performRename` and `requestTrash` in `App.tsx`. An open review on the file stops
it (`<name> is in a review. End the review first.`, which the server also
enforces). Edits flush first: rename refuses when they cannot be saved
(`Save or resolve the changes to <name> first.`), trash goes on with ` Unsaved
changes will be lost.` in its confirm. That warning is decided after the file's
writes are held and its drafts settled, so typing that landed between the flush
and the hold counts. From the hold until the trash ends (confirmed or not), the
file's editor takes no typing (`LiveEditor`'s `readOnly`, which sets CodeMirror's
`readOnly` and `editable` facets and keeps the buffer, undo history and scroll);
a cancel or a failed trash makes it editable again. Read-only also covers what
the facets do not: a transaction filter drops every transaction that would
change the text unless it carries `externalSync` (a reload or an agent's write
still lands), so commands and table-cell dispatches change nothing, and the
table grid closes an open cell when the editor turns read-only and opens none
while it is (`tableCellRedirect`, `open` in `tableCells.ts`). Duplicate flushes too and refuses the same
way, since the copy is made from the file on disk; it holds nothing, as the
source stays put. A tab already open on the destination name refuses a rename
(`Close <name> first.`), comparing names case-insensitively only where the host's
default volumes ignore case (`/api/platform` says `darwin` or `win32`, or has not
answered yet) and exactly elsewhere; the file's own tab never counts, so a
case-only rename goes through. `FileSync.hold(path)` and the draft
store's `hold`/`settle` fence the file from the flush until the answer, so a
keystroke, comment, reply or draft save made while the request is out is kept and
goes to the new name afterwards, and a save to the old name can never recreate it
(`PUT /api/file` with `expectedRev` answers a missing file 409 `gone`). Move to
Trash always asks first (`ConfirmDialog`: `Move <name> to the Trash?`, `You can
restore it from the Trash.`, or `...from the Trash on the host computer.` on a
remote page, button `Move to Trash`) and ends in a `Moved <name> to the Trash`
toast.

**What follows a rename.** The tab is re-keyed in place (`useTabs.renameTab`,
same index, edit mode, view and card drafts; the editor's React key is the tab's
`instanceId`, not its path, so it is not remounted and Undo keeps working while
the typing is the editor's). Everything else that names the file moves in one
synchronous batch: the closed-tab stack, `FileSync` (`rename`), edit-mode line
endings, unread replies, link-jump bookkeeping, client comment drafts and card
drafts, recent files (same position), Back and Forward history, reading and
scroll positions, the diff reference, and, on the server, the stored comment
drafts (`moveDrafts`), the agent baseline (`BaselineStore.move`) and the file's
favorite (`renameFavoriteFile`, same position; the page reads the list back). The old
path's watcher frames are ignored while the request is out, so the tab never
flashes "file gone". A rename or trash that ends without moving the file (it
failed, was refused after the flush, or an unclear answer was read as not done)
has its open tab read the file again (`resyncAfterFileAction`, the read a watcher
reconnect does), since frames dropped meanwhile are never sent again. A
`file_gone` frame dropped meanwhile is kept (the latest per path, cleared by a
later change frame) and handed to `FileSync` after that read, because a read of a
missing file answers 404 with no version stamp; `FileSync` orders the two by
`seq`, so a read that found the file back wins. The trash
confirm is not part of that window: the path joins `pendingFileActionsRef` only
once confirmed, so a cancel has nothing to replay. When the answer is lost (no
answer, a 5xx with no `code` such as a proxy's 502 or 504 or the generic 500, or
a body that cannot be read, a success without a path included), the client
result is `uncertain` and `performRename` lists the folder: the new name present
and the old gone means the rename happened. Any 4xx is a refusal, with or
without a `code`, and is never reconciled by listing: a codeless 404 after the
source was moved away outside the app must not be read as a rename onto an
unrelated file that already had the new name. A success holds the tab until any
read of the old path (a reload, "Use the file on disk") is back
(`FileSync.whenIdle`), since `renameTab` refuses while one is out; a
`DestinationTabDirtyError` (a tab with unsaved edits opened on the new name
meanwhile) leaves the renamed tab behind while every other store still moves:
with unsaved edits of its own (typed while the request was out) it stays open on
the old name, its writes are released and meet the missing file, and it shows
the deleted-file notice with the edits kept (`Renamed to <name>. This tab kept
your unsaved edits under the old name.`); with none it closes (`Renamed to
<name>.`). Any other
refusal is tried once more after the path is idle, then leaves the tab open on
the old name with an error toast (`Renamed to <name>. Its tab could not follow
and still shows the old name.`), never closing it. A `'drafts'` warning on a
rename toasts `Renamed to <name>. Unsent comment drafts stayed with the old
name.`, and the client keeps the draft store's records and queued writes on the
old name too (`draftStore.release(from)` without `renamedTo`), where the server
still has them. An open composer is then set aside under the old name
(`useDraftSession.setAsideFile`, the same keep-and-remember a file switch does)
before the surface moves, rather than following to a name it could not post
from; card drafts in memory still follow the tab. A card-drafts entry already
kept under the new name is replaced only by a renamed file's entry that holds a
draft or a set-aside draft, never by an empty one or none. When the drafts did
move, `release(from, to)` drops any draft load still out for either name, clears
both loaded marks and reads the new name afresh (`loading` in `useDraftStore`);
that read merges by rev like any load, so text typed while the rename was out
and local deletes win over it. A `'favorites'` warning toasts that the favorite stayed
with the old name (on a trash: that the file is still a favorite). A `'baseline'`
warning, and the drafts or baseline warning on a trash, shows nothing (the
diff starts over, or a stale entry is left for a path that is gone).

**What a delete drops.** The tab closes without joining Reopen Closed Tab
(`closeTab(..., { forget: true })`), and the file leaves recent files, Back and
Forward (`forgetPath`, so history skips it), reading positions, the diff
reference, `FileSync`, unread replies and both kinds of comment drafts; the
server drops its stored drafts and baseline and removes it from Favorites. The server never reports a move it
made as a failure: a failed follow-up comes back as `warnings`. A rename or
trash whose answer is lost or unreadable (`uncertain`) is reconciled by listing
the folder (`renameShownByListing`, `trashShownByListing` in
`src/lib/file-actions.ts`): a trash counts as done when the folder lists without
the file, and as failed when the file is still listed or the listing cannot be
read. Every file-action request and each listing has a 60 s deadline
(`FILE_ACTION_DEADLINE_MS`, an `AbortController` plus a timer, body included):
a request past it is `uncertain` and goes through the listing, and a listing
past it reads as unknown (not renamed, not trashed), so the tab resyncs. Holds
and the read-only editor lift in `finally` either way.

**Rename mechanics.** `fs.rename` replaces an existing name silently, so the
route uses it only for a spelling alias and over a name it has claimed itself. It
hard-links the source to the
destination (fails `EEXIST` atomically), checks the source is still the inode it
linked, then unlinks the source; every rollback removes the destination only
while it is still our inode. A case-only rename on a case-insensitive volume
(`spec.md` to `Spec.md`) or a Unicode-normalization variant is a plain `rename`,
allowed only when the two names are the same file, equal after NFC and
lowercasing, and the listing holds exactly one spelling. Windows ignores one on
exFAT and FAT32, which the listing tells: 400 `BAD_NAME`, with what to do instead.

On a volume with no hard links (`NO_HARD_LINKS`; exFAT and FAT32, so most USB
sticks, and some network shares) `claimThenRename` puts an empty file under the new
name (`open(dst, 'wx')`) and renames the source over it, again while a scanner has
it open (`retryTransient`) (#557). A save to the old name moves along. The rollback
removes the empty file, and only while the document is still under its old name. Do
not tell a file by its inode there: on macOS it changes with the first text written
into an empty file, which made the copy this replaces refuse every rename.

Folders are compared with `sameFolder`: at the top of a Windows network share
`dirname` ends in a backslash and `realpath` does not.

**Move to Trash.** `trashFile` takes its platform and `execFile` as arguments,
so unit tests never touch a real Trash. macOS runs `/usr/bin/trash -s <path>`
when it exists (macOS 15 and later) and otherwise `osascript -l JavaScript` with a
fixed script that reads the path from `argv`; Linux runs `gio trash <path>`;
Windows goes through `recycleFile` (below);
paths are never interpolated into a script. After a reported success the route
checks the file is really gone, and a file still there is a failure. The e2e
server runs with `MD_REDLINE_INTERNAL_TEST_TRASH_DIR` (the path comes from the
side-effect-free `e2e/helpers/test-trash.ts`, shared by `playwright.config.ts` and
`e2e/file-actions.spec.ts`), which makes `trashFile` rename the file into that
folder, claiming each name exclusively (a hard link then an unlink, or a `wx`
create then a rename where links fail, the claimed file removed again if closing
it or the rename fails; `<stem> 2<ext>` and up on `EEXIST`), so
two trashes of files with the same name never overwrite each other;
`/api/platform` then answers `testTrash: true`, and the spec's `beforeAll`
fails unless it does, so a run against a real-Trash server sends no trash request.

**The Windows Recycle Bin (#372).** No Windows call promises the bin, so
`recycleFile` (`server/recycle-bin.ts`) checks for itself. The file first gets a
second name beside it, `.mdr-recycle-<hex>.tmp` (a hard link, or a copy on exFAT and
FAT32). Then a fixed PowerShell script (paths and hash travel in its environment)
deletes through `IFileOperation` with no windows. Its progress sink has the last word
right before Windows deletes, and aborts:

- when Windows does not say the item goes to the bin (a network, mapped or `subst`
  drive, a bin that is turned off). The page then reads "The Recycle Bin can't take
  <name>: its drive has none, or it is turned off or too small. The file was not
  deleted." (501 `TRASH_UNAVAILABLE`);
- when the path no longer holds the text it had when the reader asked (a SHA-256
  taken before), since Windows deletes whatever is there by then and another program
  may have saved a newer version (409 `CHANGED`, that version untouched).

A file over the bin's limit gets past that: Windows announces it as recycled and
then deletes it for good. `FOF_WANTNUKEWARNING` makes Windows ask before it does,
as Explorer would. Nothing is deleted while the question is open, so a watcher thread
ends the whole process when a dialog comes up (`asked`); were it to miss it, the
script's 30 s limit would. The operation runs on a Windows desktop of its own, so no
key or click of the reader's can answer. The answer to the page is the same as above,
but only when the file at the path is still the very one: a process that ended early
proves nothing, so otherwise the second name is put back as below.

Windows' word that it recycled the file is still checked. The second name is removed
only once the file Windows says it put in the bin has a whole record there
(`$I<id>` beside `$R<id>`, what Explorer restores by) that names the path, or is this
very file. When it is not, the file is put back from the second name, at its old path
or, if something took that meanwhile, as `<stem> 2<ext>`, always in one step that
fails when the name is taken, so nothing is written over. (One that another program
renamed meanwhile, which the hard link's name count tells, stays under its new name.)
The answer is then 500
`TRASH_FAILED`, and names the file its text is in when that is not the old one (the
second name itself when it could not be put back for 2 s). A script that is killed
(30 s) or says nothing goes the same way, so the worst case is a file in both places.
A server that dies in those moments leaves the second name behind. A save that lands
after the script's last look goes to the bin in the file's place, as it would from
Explorer, even one over the bin's limit (Windows has measured by then, and moves it).

Windows programs (PowerShell for this and the pickers, Explorer for Reveal) are
started by their full path (`server/windows-programs.ts`), since a bare name is
looked for in the folder the server was started in first, and PowerShell without
`PSModulePath`: a server started from PowerShell 7 has that one's modules in it,
which Windows PowerShell finds first and can not load.

Checked on Windows 11, over SSH and in a signed-in session: a local drive, virtual
NTFS and exFAT disks, a bin turned off and one too small, a share by name, mapped and
`subst`, a read-only file, one open in another program, one saved over and one saved
into meanwhile, one swapped for a bigger one after the last look, and a path past 260 characters. Not checked with a real USB stick.
`server/recycle-bin.test.ts` uses the real bin when it runs on Windows (so on CI),
and takes out only what it put in. On CI it also sets the drive's bin to 1 MB for one
test, to have Windows ask about a file over the limit.

**Known limits.**

- Linux without `gio`, volumes with
  no Trash folder and macOS before 15 without `osascript` fail with 500
  `TRASH_FAILED` and the file stays.
- No moves between folders and no folder actions (create, rename, delete), and
  only Markdown files.
- Rename is not atomic: it is a link plus an unlink. An outside writer
  replacing the file in the microseconds between the identity check and the unlink
  is not caught; Node has no atomic no-replace rename without a native module.
  On a volume without hard links it is an outside write to the new name, between the
  last look at the claimed file and the rename, that is lost.
- The locks serialize md-redline's own writers only. An outside program writing
  the destination in place (not by an atomic replace) during the commit window,
  between the link and the source's unlink or a rollback, is not caught: a
  rollback that still finds our inode there removes it with that write in it.
- The recheck under the lock narrows but does not close the time-of-check gap:
  Node has no `openat`-style calls, so a folder swapped for a link after the
  recheck and before the link or unlink is still followed.
- An Undo offered before a rename (the shared undo slot for a deleted comment or a
  reset diff) is unavailable after it: the slot stays tied to the old path.
- Another md-redline page with the file open sees it as deleted or moved, and its
  "Keep my edits" choice can recreate the old name. The reader chooses that
  explicitly, as for any outside rename.
- A rename whose destination tab turns out to hold unsaved edits mid-request
  cannot move the old tab (practically unreachable, since the destination tab is
  refused up front). Edits typed during the request are kept, on the old name
  behind the deleted-file notice; the reader picks "Keep my edits" to write them
  back there, or copies them over.
- Desktop quit during a Move to Trash confirm, or a rename slower than the shell's
  1.5 s quit wait, can leave the action unfinished. A rename clears diff mode
  (`RenderedDiffView` is still path-keyed).

### Document outline

Sidebar view (`Cmd+Shift+O`) showing heading structure for quick navigation.

### Focus mode and decision cards

The user-facing name of the feature is **Critique** (setting: **Critique (beta)**), and each card
is a **decision** the reader makes; code
keeps the older `focus` / `FocusDeck` names. `Cmd+.` means "the best focus this file has": a deck when an agent has asked
for decisions on the active file, document-only focus otherwise. The palette
command is "Toggle focus mode" either way (the Shortcuts panel lists `Cmd+.`
under Critique as "Open or leave the critique"); `toggleFocusMode` picks the state
to leave from first (exit the deck, then plain focus mode) and the state to
enter second (a deck if one is available, otherwise plain focus mode), so the
same shortcut always does the one useful thing.

#### Document-only

The file explorer and the comments rail both hide (their prior visibility is
snapshotted first), leaving just the document. An **Exit focus** button
(`data-focus-chip`, title "Exit focus mode") appears at the right end of the
tab strip (while a deck is open it reads "Leave critique": the deck's own bar shows
progress); click it, or press `Cmd+.` again, to exit and restore the
panes to their snapshotted state. The saved pane layout keeps what was open before
(`hidePanesForFocus` in `usePaneLayout`), so a reload or a quit, which leaves the mode,
finds the panes as they were. The density
strip and section breadcrumb both stay available in focus mode. Toggling the
explorer or the rail individually while focus mode is active (`Cmd+B`,
`Cmd+\`, the tab strip's comments toggle, or the command palette) exits focus mode
and restores the snapshot instead of performing their normal toggle, with one
exception: on a window too narrow for the rail to fit at all, `Cmd+\` opens
the comments drawer instead of exiting focus mode, since that check only
looks at width and doesn't know about focus mode (see Comments rail above).

#### The deck

When an agent calls `mdr_critique`, the pending deck's cards render beside the
document rather than as ordinary comment cards, one at a time
(`data-focus-deck`). Entry points:

- A new deck opens straight into its cards, no click needed, switching to its
  file first, whether the tab was opened for it (`?review=<id>`) or was already
  open (the desktop app hands a review to its one window in place). A deck is
  new once per tab, by `askId`: leaving it never reopens it. It waits for the
  file's markers, and the file has to be open in a tab. Decks that load in the
  same pass open one at a time: the first opens, the rest are offered. A tab
  opened by a review link gives that review's deck first claim for its first
  10 seconds (`REVIEW_CLAIM_MS`), so another agent's deck already pending on
  the file does not open in its place. Opening a deck on another file is
  dropped if the reader moves to a third file before the switch lands.
- A deck that arrives while the reader is busy (typing in a field, holding a
  selection for a comment, touch and pen ones included, in a dialog or any
  other overlay such as settings or a menu, or in another deck) is **offered**
  instead, and waits for the click even once the reader is free: the review banner's row switches to
  `"{Agent}'s critique: N decisions for you to make."` with an **Open critique**
  button, a toast fires the same line with an **Open** action, and the rail
  (with the deck's markers rendered as `DecisionRailCard`, `data-decision-rail-card`)
  shows an inline **Open decision** button on each pending card. All three
  call the same `enterFocusDeck`, switching tabs first if the deck belongs to
  a session on a different file. After Send a decision is a compact ordinary
  thread (`decided`, no `decision`) and renders as a standard `ThreadCard` tagged
  `Decision` (the sent time is in its title); the always-on reply field answers a follow-up
  `mdr_ask` on its `commentId`. A sent Ask before deciding that is still open says whose
  move it is instead of `Answered` (`discussTurn` in `src/lib/decisions.ts`): **Asked**
  (`data-discuss-turn="agent"`) until the agent replies after the reader's question, then
  **Your call** (`data-discuss-turn="reader"`), counted from the last verdict reply. Once the
  reader's last reply starts `Decided:` it reads **Decided** (`data-discuss-turn="decided"`,
  quiet, titled `You decided. <agent> applies it next.`). While it is the reader's call, the selected card
  shows **Decide now** (`data-decide-now`, a group of the record's `options`, the suggested one
  marked `· suggested`; each `data-decide-option="<i>"`): a click replies `Decided: <label>`,
  which answers a waiting `mdr_ask` like any reply and shows **Decided** until the agent replies. `DecisionRailCard` only shows pending and
  ended-unsent markers, plus legacy `decision.sentAt` markers as a read-only record.
- The command palette's **Critique: open** / **Critique: leave** (only listed
  once a deck exists) and **Critique: go to summary** (not listed while a
  resumed deck is shown, unless the file also has a live deck), plus
  **Critique: resume unsent decisions** (see "Resuming an ended critique" below).
- The banner's row for a pending deck reads
  `Your turn. k of N decisions answered` with **Open critique**, or **Go to summary**
  once the deck is open or every card is answered. **End review** on a deck asks first:
  with answers never sent it offers the summary, and with none it says the agent will
  be told there was no answer (see Review banner).

The **Critique** toolbar button and its palette command only appear
while the `enableFocus` setting ("Critique (beta)", off by default) is on. Rendering
and Send are never gated: an existing deck always opens and sends.

**Layout.** The document area splits into two panes: the card column and the
document pane, 60/40 by default (the document pane's fraction is persisted
under the `md-redline-focus-doc-fraction` localStorage key, clamped to 25-60%,
and survives a reload). A pointer-draggable divider (`data-focus-divider`)
sits between them. One `FocusDeck` stays mounted for the lifetime of the
open deck across every layout (narrow, Full document, and back), so the
card cursor, the skip list, and note drafts survive switching between them.
A note on a card with no answer yet also outlasts the deck (closed, the review
ended, a reload): it is kept by file and comment id in the `md-redline-critique-notes`
localStorage key (`src/lib/critique-notes.ts`, newest 200) as it is typed, and goes
once the deck's Send or Copy took its answer or the reader empties it. Not when the card
gets an answer: that shows before it is saved, and the save can be refused. It follows
its file through Rename and goes with it to the Trash.

**Card anatomy** (`data-decision-card`): a header reading `Decision N of M ·
§<heading text>` (the section the anchor falls under) plus a stakes badge
("Blocks launch" / "Shapes scope" / "Nice to settle"), the question as the
card's title, a "Why this matters" paragraph, a "Your call" radio group of
2 to 4 options (`data-decision-option="<i>"`, keys `1`-`4`) with a quiet
`Suggested` tag on the agent's pick (`data-decision-suggested`) and, under its detail, the
condition as its own muted line `Unless <unless>` (`data-decision-unless`; absent on a
marker written before `unless` existed), a note textarea
(`data-decision-note`, "Add a note for the agent"), and below the options a quieter
"None of these?" line holding **Write my own answer** (`data-decision-own`, key `W`): a final
answer in the reader's words, carried by the note, and **Ask before deciding**
(`data-decision-discuss`, key `A`, a Discuss verdict): a question the agent answers before the
decision is made. All of them sit in the one radio group. Both need a non-empty note: the card
flags a blank one, the summary marks the row and holds Send, and the server refuses it. Picking
the chosen answer again (click or its key) takes it back with `clearVerdict` and keeps its note as
the card's draft; there is no separate clear button. The progress, **Prev** and one way
forward (`data-decision-prev`, then `data-decision-skip` or `data-decision-next`) share one bar
under the column (`data-focus-deck-bar`: progress on the left, Prev and the way forward together
in `data-focus-deck-footer` on the right), outside the scrolling card, so they stay in view on a
long card. The way forward is **Decide later** while the card has no answer and **Next** (crimson)
once it has one; it has a fixed width so Prev never moves under the pointer. The `N`/`J` keys
still step forward without moving the card. The summary keeps **Prev** beside Send or Copy, back
to the card it was opened from. The card sits on the page with no border of its own: sections are
sentence-case labels and spacing, and options and summary rows use the comment card's look
(`border-border bg-surface`, a darker border and light shadow on hover; when chosen,
`border-primary-border bg-primary-bg ring-1 ring-primary-ring`, as an active comment). The note
field has the comment box's border and crimson focus ring, and the divider between the panes is a
1px rule with a 9px grab area. Decide later moves an unanswered card to
the end and is off on an answered one. Picking an option, an own answer or Ask before deciding writes the
verdict to the marker immediately (`setVerdict`); nothing is buffered
client-side, so a verdict written from the rail while the deck sits on
another card shows up on the card without any state of its own.

**Spotlight and cites.** The document pane's header (`FocusDocHeader`) names
the file and the current card's section, with a **Spotlight section** /
**Show all text** toggle that fades everything outside the current card's
section, and, when the card has `cites`, an "Also cited:" row of buttons that
jump to those other passages (disabled when the cited anchor can't be found). A cite is
found whether it was written verbatim or with inline markdown (`findTextRanges` falls back to
the stripped text), and the spotlight leaves every block a cite range spans undimmed.
**Full document** (`data-focus-full-document`, key `o`, or `Escape` while
already full) swaps the card column for a narrow rail so the document takes
the space instead; a second press or `Escape` returns to the split.

**Drawer at narrow widths.** Below `900px` (`window.matchMedia('(max-width:
900px)')`, independent of the rail's own narrow threshold, since the deck is
itself what makes the document pane narrow), the two panes stop sharing the
row: the card column takes the width, and the document pane is present but
`hidden` behind a vertical **[filename]** tab (`data-focus-doc-tab`) docked to
the right edge; clicking it sets Full document, which swaps the hidden panes
so the document shows and the card column becomes the one that's `hidden`.
The `FocusDeck` component stays mounted (and rendering) either way, which is
why its own keyboard handling takes a `keyMode` prop (`'card' | 'document' | 'off'`). While the drawer is
showing the document (narrow **and** Full document), `keyMode` is `'document'`:
only `Escape` (when not typing) and `O` act, and both return to the card, so
typing `1`-`4`, `n`/`j`, `p`/`k`, `s`, `w` or `a` does not silently write a verdict to,
or otherwise act on, the card sitting behind the tab. While an overlay owns the
keyboard (a dialog, alert dialog, the palette, a menu or the settings panel),
`keyMode` is `'off'` and nothing acts; events whose target sits inside a
`[role="dialog"]` or `[role="alertdialog"]` are ignored in every mode. A frozen deck
ignores every key as well.

**Summary and send.** The summary is the only place a deck is sent from.
Pressing Next on the last card, clicking the progress bar (`data-focus-progress`,
"k / n answered" (an own answer or a question with no words yet does not count until it
has them, here, in the tier labels and in the banner's `k of N decisions answered`; `hasCompleteAnswer`), then per stakes tier a label, `data-focus-progress-tier`, reading
`<tier> · K left` or `<tier> ✓` when done, the current card's tier in full color
(`data-current`), over a bar with one segment per tier, `data-focus-progress-bar`, sized
by the tier's share of the deck; a tier with no cards has neither; the tier strip is
hidden while the summary is open), the banner's **Go to summary**, or the palette's **Critique:
go to summary** opens it (`data-focus-summary`; from outside the deck it opens
the deck on its summary, or jumps an already open deck there without losing its
skips; a note still in the focused field is committed first): every card
grouped by stakes tier (each heading, `data-focus-summary-tier`, adds `· K unanswered`
while any are), each row clickable to reopen that card, plus a line
`N of M match the suggestion` (M is the answered cards that had a suggestion;
hidden when 0) and, on a live deck, `The N comments you left while deciding go with them.`
(`data-focus-carried`; App's count of what `carriedComments` will send). **Send N decisions** (`data-focus-send`, labeled with the
answered count) sends the deck. It is held while an own answer or a question has no words
(`data-focus-missing-notes` says how many). If any card is still unanswered, clicking it
first shows an inline confirm (`"<K> unanswered will stay in the file for later."`,
extended with `including B that blocks launch: "<question>"` for unanswered
`blocks` cards, up to 3 questions then `and N more`, plus **Send anyway**), and a fully answered deck sends at
once. A card removed from the file is listed under "Removed" and counts as
unanswered. The deck is sent under the askId of the deck the summary belongs to, so two
decks on one file (two agents) each open and send their own.

Send flushes the tab's pending saves, then posts the complete answer map built from this
window's copy of the file (see `/decisions/send`); a note still being typed goes out with
its verdict. While a send runs the whole deck is frozen (keys, rows, progress, Send, Back,
Prev/Decide later/Next, note field), and a failure toasts `Couldn't send: <error>`, keeps the deck
open and unfreezes it. The send is marked as this window's own just before its request
goes (and the mark cleared if it fails), because the server writes the file before it
answers: that write raises no external-change toast. A successful send toasts `"Sent N decisions, K left for later"`, closes
the deck if the sent deck is the one currently shown, and compacts the sent markers into
ordinary threads (see `decided` in the comment format), which takes the pending deck off
the banner. A sent decision then renders as a standard `ThreadCard` tagged `Sent`, then `Decision` once the agent replies. Outside the deck a still-pending decision renders as a decision record wherever it
appears (rail, popover, mermaid thread panel, via `ThreadOrDecisionCard`):
a header line `<agent> · <stakes>` with the status at its right, the question, **Your answer**
(the option label, `Own answer` or `Ask before deciding`; left out while unanswered), the note,
the agent's replies, and a footer of actions only. The status reads
`Needs your answer`, then `Ready to send` once the card has one, with **Open decision** while the deck is pending,
`Sent · <time>` for a legacy `decision.sentAt` marker, and `Not sent` for a
deck that ended any other way or a card skipped in a sent deck, with **Resume critique**
(`data-decision-resume`) while that record is unresolved. Resolve and Delete appear
only once the deck is no longer pending.

**Resuming an ended critique.** A decision marker is _resumable_ when it is a
well-formed decision (`isDecision`), is not asking (`expectsReply !== true`), is not
listed by any of this server's pending decks (a live marker whose flag was cleared
stays live), was never sent (no `decision.sentAt`), and is not resolved (`isResumable`
in `src/lib/decisions.ts`). A record's **Resume critique** and the palette's **Critique:
resume unsent decisions** (listed while no deck is open and the active file has a
resumable marker) reopen every resumable marker in the active file as one deck
(`ResumedDeck`, `kind: 'resumed'`), ordered by stakes tier, then file order
(`resumableIds`). A record opens it on its own card; the palette opens it on the first
unanswered card, else on the summary. No session or ask stands behind it: it lives in
this window only, gets no banner row, and is not restored after a reload. Its members
are snapshotted when it opens: one that stops being resumable (an agent resolved or
deleted it) drops out, and a newly ended marker joins only on the next open. It closes
when the reader switches files, leaves it (`Cmd+.`, the chip), or its last member drops
out; opening a live deck replaces it, and Resume on another record reopens it on that
card. Opening it closes the comments drawer so the deck has the keys. Answering, notes,
Decide later, the tier bar and the status chip work as in a live deck, and verdicts are
written through the same `setVerdict` / `clearVerdict` path.

Its summary has **Copy N decisions for an agent** (`data-focus-copy`) in place of
Send. N counts the _copyable_ cards (`isCopyable`): an option or own-answer verdict, or
a Discuss whose question is not answered yet. A Discuss counts as answered once a reply
with no `verdict` and `agent !== false` comes after the verdict reply in `replies`
(`discussAnswered`); the reader's own replies carry `agent: false`, so they never count.
`setVerdict` moves the verdict reply to the end of `replies` whenever its verdict or note
changes, so a changed question waits for a new answer. The button is held while an own
answer or Discuss has no words, and disabled at 0. Copy commits the shown note, waits
until no write of the file is pending (a write queued during the wait included), drops
the copy without a word if the reader moved to another file or deck meanwhile, reads the
markers again from the saved text, rechecks which are copyable and have their words,
and writes `buildResumedDecisionsPrompt` (`src/lib/agent-prompts.ts`) to the clipboard.
The clipboard write starts in the click, with those steps as its ready promise
(`writeTextWhenReady`, as Hand off does), since WebKit refuses a write that starts later.
It toasts `Copied N decisions. Paste them into your agent.` and shows `Copied N · <time>`
on the summary, which stays open. A failed save or clipboard write toasts an error and
copies nothing. Two refusals toast an error and copy nothing: `Couldn't copy: none of
these decisions is ready to copy any more.` (every card stopped being copyable while the
copy waited) and `Couldn't copy: N answers need your words.` (`1 answer needs` for one).
Copy writes nothing to the file and is not a delivery: no `sentAt`, no
compaction, no `Sent` line. The prompt carries the file path and, per card, its ID,
anchor, question, why, options with details, the suggestion and its `unless`, cites, the
verdict and the note. It tells the agent to act only on the listed decision IDs in this
file; to check, before acting on a card, that its marker still exists, still has a
`decision` object, is not resolved and carries the listed verdict and note, and to skip
and report any that do not; for an option or own answer, to apply it, append a reply
saying what changed and set `"status":"resolved"`; for a Discuss, to answer in a reply
and leave the marker open; to keep anchors valid; and to sign its replies with its own
tool or model name.

The banner row for a pending deck has one primary action, **Open critique** or **Go to summary**. It goes while that
deck's own summary is on screen, which has the deck's **Send N decisions** (`FocusDeck`'s `onSummaryChange`,
the banner's `summarySessionId`), so there is one send to press. After a send, with no pending deck and no pending plain ask, the row
reads `<Agent>'s turn. You sent N decisions 2 minutes ago` (from the session's `lastGiven`)
with a quiet End review; a pending plain ask, such as a Discuss follow-up, makes it
the reader's turn again.

**`Cmd+.` checks, in order:** deck open -> exit the deck (which exits focus
mode with it, in the same press). Else document-only focus already on ->
exit it, even if a deck has since become available; a deck that is only
offered stays offered, and opens from its own entry points above, not from
this shortcut. Else a deck is available -> open it (entering document-only
focus underneath, in the same press, since the deck is drawn inside it).
Else -> enter document-only focus. The hint-bar chip reflects the same
states: hidden outside focus mode, `Focus` in document-only focus, `Leave critique`
while a deck is open.

### Desktop shell hooks

The desktop app (`src-tauri/`, see Desktop app below) styles the window
chrome and drives a few app actions from outside, so these hooks are a contract.
Keep them when restyling or refactoring:

- `data-app-root`: the root element that holds the frame background; its only
  child is the padded row of panels.
- `data-review-band`: the review row docked at the bottom of the page card, present only
  while a review is shown (see Review band above).
- `--window-gutter` / `--window-gutter-top`: CSS variables a desktop shell
  sets on `data-app-root` for the padding around the panels (default 8px).
  It keeps the gutter the same on screen at every page zoom, like native
  window chrome, and grows the top one so the top rows center on window
  controls that do not scale with the zoom (#253).
- `--window-inset-top`: a CSS variable a desktop shell sets when its window
  controls sit over the collapsed rail's top; the rail's top padding adds it,
  pushing its icons below the controls. (There is no `data-sidebar-logo` any
  more: the rail has no logo.) The macOS shell no longer sets it; it uses
  `--window-rail-top` instead.
- `--window-rail-top`: a CSS variable a desktop shell sets on `data-app-root`
  to start the whole collapsed rail that far down, so its window controls sit
  on the bare frame instead of the rail's corner. Collapsing drops the rail at
  once; opening the sidebar starts raising the panel 150ms into its 200ms
  widening (a 120ms slide), when even the narrowest panel holds the controls
  at the smallest zoom. The open panel ignores it.
- `data-sidebar-opening`: on the sidebar container for 400ms after the
  collapsed rail opens into the panel (not when leaving focus mode, which
  restores the panel at full width with no animation). The macOS shell keys
  the tab strip's delayed inset on it.
- `--doc-strip-height`: published by `DocStrip` on `data-app-root`, the tab
  strip's rendered height (one row, or more once it wraps). The macOS shell
  sets `--window-rail-top` to it, which lines the collapsed rail up with the
  page's top edge.
- `window.__mdrOpenTarget({ file } | { files } | { dir } | { review })`: set
  by `App.tsx` while mounted, for opens that arrive while the page is loaded.
  A file opens as a tab on top of the open ones (the explorer moves to its
  folder, as with `?file=`); `files` (several files dropped on the desktop
  window) opens them all in order, the first one active and the rest in the
  background, with the explorer beside the first; a folder is shown in the
  explorer (`revealDirInExplorer`), and a review id opens that session's files
  through the same code as the `?review=` boot open. Only the boot open marks
  the URL's review as opened.
- `window.__mdrOpenTarget({ file, commentId })`: a click on an agent
  notification. Opens the file as above, then focuses that thread once the file
  is the active tab and the comment is parsed (dropped after 10s if it never
  is). A page older than the shell ignores `commentId` and just opens the file.
- `window.__mdrDesktopNotifications`: set to `true` by the same init script as
  `__mdrDesktop`, only where the shell can deliver notifications (the macOS
  app run from its `.app` bundle). `desktopNotificationsSupported()`
  (`src/lib/desktop.ts`) reads it; the agent notifications setting shows only
  then.
- `window.__mdrTakeAgentNotifications({ focused, permission })`: set by
  `useAgentNotifications` while App is mounted; the shell calls it about once a
  second (#244). `focused` is whether the app window has focus, `permission`
  what macOS last said (`'unknown' | 'granted' | 'denied'`, shown in Settings).
  Returns `{ enabled, items }`: whether the setting is on, and the
  notifications that are ripe (`{ id, title, body, group, target }`, `target`
  being `{ file, commentId? }` or `{ review }`), each handed over once. What
  notifies: an agent reply new in an open file (`agent: true`, or unstamped and
  not under the reader's author name), an agent question (`agentInitiated` and
  `expectsReply`, new in the file), and a review whose `agentRounds` went up.
  Never plain edits, fire-and-forget agent comments one by one, resolves or
  counts. File events come from `applyExternalContent`, so a tab's first load
  never counts its history (a dirty tab, which keeps its draft and takes no
  disk change, still reports them); rounds take the first sessions list a
  poll answers with after a load as a baseline (`useReviewSession`'s
  `loaded`, not the empty placeholder, which made every open review look
  new). Every event is marked seen the moment it arrives (a capped
  list in localStorage, `md-redline-agent-notified`), so one the reader saw on
  screen, or that a reload, reconnect or restart replays, never notifies; it
  is queued only while the reader is away: the page hidden or unfocused, or
  the shell's last take saying its window was (the page's own focus can lag a
  switch away by a moment); the take, with the shell's current answer, drops
  what is pending if the reader is back. A batch
  goes out once nothing new has arrived for 3s, or 12s after its first event;
  the shell's call is the clock, since a hidden page's timers are throttled.
  One batch is one notification per file for questions (first), one per
  review for finished rounds (taking in the replies on that review's files),
  then one per file for the remaining replies; more than three become one
  summary. A round takes in only its own agent's replies (same author) on its
  files. While the setting is on, the file watchers (active and background)
  stay connected when the page is hidden. Both watchers read a file again
  every time their connection opens, the first time included, since the
  server answers a (re)connect with `connected` only and a change made in the
  gap never arrived (the setting does not matter for this); the read goes to
  the sync store like a watcher frame, so a tab with unsaved edits keeps them
  (holding the disk version beside them) and only reports agent replies, and
  a read that answers after a newer change for that path is dropped by its
  stamp. The active tab also
  reads its file when the window gains focus and when the page becomes
  visible again (`catchUpWithDisk` in App), because a watcher can miss a
  change with no error to show for it, and with the setting on nothing else
  would rebuild it: the hand-off is "paste into the terminal, come back", so
  coming back is when to check. The read is handed to the sync store the
  same way, so an answer older than a change already seen is dropped, and a
  read of the version the tab is built on changes nothing (a reply-timestamp
  backfill still waiting to be written is not undone). Round counts are a
  high-water mark, so an out-of-order poll answer never makes a round look
  new again. Known limits: a take hands items
  over once, so one lost between the page and macOS (a reload inside the 3s
  window, a dropped eval answer) is gone; a file not open in a tab, or one
  whose agent edit landed before its first load, does not notify.
- `window.__mdrDesktop`: set to `true` by the shell's init script on every
  platform, before the app's scripts run. It is the one signal that the page
  runs inside the desktop app: `isDesktopApp()` (`src/lib/desktop.ts`) reads
  it, and the palette's tab keys and the shortcuts panel's Tabs group show only
  when it is set (its Zoom group only in the macOS app). Nothing else in the
  app looks at Tauri's own globals. The same script sets
  `window.__mdrDesktopVersion` to the app's own version (not the npm
  package's), which Settings > About shows (`desktopAppVersion()`).
- `window.__mdrNewTab()`: set by `App.tsx` while mounted, for the shell's New
  Tab (`Cmd+T`, `Ctrl+T`). Does what the tab strip's open-file button does:
  opens the file picker. A confirm dialog makes it wait (nothing happens);
  every other overlay closes first.
- `window.__mdrCloseActiveTab()`: set by `App.tsx` while mounted, for the
  shell's Close Tab (`Cmd+W`, `Ctrl+W`). With something open on top of the
  document it acts on that instead and returns true (`shellOverlayAction`,
  `src/lib/shell-overlay.ts`, top down): a confirm dialog (unsaved changes,
  delete all, the rail's own) is left waiting for its answer; otherwise the
  topmost of the Mermaid fullscreen view, a modal (palette, file opener,
  settings, shortcuts), App's context menus, other menus (the View menu, the
  tab list, a review popover, closed through `useDismiss`'s
  `mdr:dismiss-popups` window event, which they honor even with a dialog
  open, unlike Escape), the comments drawer and
  the highlight's comment popover closes (`Cmd+\` can open the drawer over
  an open popover). The find bar does not count.
  Otherwise it closes the active tab through the unsaved-changes guard and
  returns true; returns false with no tab open, so the shell can close the
  window instead.
- `window.__mdrReopenClosedTab()`: set by `App.tsx` while mounted, for the
  shell's Reopen Closed Tab (`Cmd+Shift+T`). Reopens the most recently closed
  tab and returns true; returns false when none is left (see the tab strip
  above), leaving any overlay as it is, or while a confirm dialog is up.
  Otherwise any other overlay closes first, as for New Tab.
- The menu and tab-key hooks, all set by `useDesktopShellHooks`
  (`src/hooks/useDesktopShellHooks.ts`) while App is mounted, each returning
  whether it acted:
  - `__mdrOpenFolder()` (File > Open Folder…): opens the folder picker and
    shows the chosen folder in the explorer, as the palette's Open folder…
    does. False while the Mermaid fullscreen view owns the keyboard.
  - `__mdrDropHighlight(kind)`: called by the shell as a drag crosses the
    window with what the drop would open: `'files'` (markdown files, as
    tabs), `'folder'` (a folder, in the explorer) or `null` (nothing, or the
    drag ended; see the drop paragraph under the shell). Lights the document
    area or the explorer, or clears both; any other argument returns false
    and changes nothing.
  - `__mdrSwitchTab(1 | -1)` (Next / Previous Tab, `Ctrl+Tab` /
    `Ctrl+Shift+Tab`) and `__mdrSelectTab(n)` (`Cmd+1` to `Cmd+8` pick that
    tab, `Cmd+9` the last; `Ctrl+` on Windows and Linux; past the last tab
    nothing happens). Both keep the page's `Cmd+Shift+[` / `]` rule: nothing
    while typing in a text field other than the comment form's or a comment
    card's reply and edit fields (whose drafts are handed back), and nothing while the Mermaid fullscreen view is open (its
    composer keeps no draft, and the page's key does nothing there either), or
    for the tab already active. A confirm dialog makes them wait; any other
    overlay closes first, as for New Tab.
  - `__mdrToggleExplorer()`, `__mdrToggleOutline()`, `__mdrToggleComments()`,
    `__mdrToggleFocusMode()`, `__mdrOpenSettings(section?)` (`'about'` opens
    Settings on About; it opens rather than toggles) and
    `__mdrShowShortcuts()`: the same actions as `Cmd+B`, `Cmd+Shift+O`,
    `Cmd+\`, `Cmd+.`, `Cmd+,` and `?`. Each does nothing (returns false) while
    the Mermaid fullscreen view is open, because that is where those keys do
    nothing in the page and the one place a menu accelerator for them reaches
    the hook (see Desktop app below). Keep it that way when changing what those
    keys do, or the macOS menu and the key will disagree.
  - `__mdrJumpToComment(1 | -1)`: Next / Previous Comment (`N` / `P`), with the
    same Mermaid fullscreen rule.
  - `__mdrNavigate(-1 | 1)`: Back / Forward (the Go menu's `Cmd+[` / `]`, and
    a swipe between pages; see Back and Forward). False with nowhere to go,
    under an overlay, and while the Mermaid fullscreen view is open.
  - `__mdrRevealActiveFile()`: Show in Finder for the active tab, through the
    same `POST /api/reveal` as the tab menu; false with no tab open.
- `[data-sidebar-panel]`: the expanded sidebar panel; `[data-sidebar-top]` is its
  top row (Explorer/Outline and close).
- `--window-inset-left`: a CSS variable the shell sets to clear native window
  controls, on whichever row sits under them: `[data-sidebar-top]` while the
  panel is open, `[data-doc-strip]` when no sidebar covers them. Each of those
  rows' left padding adds it. The review band no longer takes it: it is docked
  at the bottom of the page, away from the window controls. When the inset
  leaves `[data-sidebar-top]` too little room, the Explorer and Outline
  switches drop to icons (their labels stay as accessible names). The room is
  measured (`useLabelsFit`), not a container query: under the desktop app's
  page zoom, WKWebView let a 200px query show the labels in a row too narrow
  for them, wrapping each under its icon.

The main column (`data-main-column`), the document panel (`data-doc-panel`) and
its tab strip (`data-doc-strip`) and the page card (`data-doc-page-surface`) are also
stable. The active tab's top lines up with the sidebar's, with or without a review.

### Keyboard shortcuts

| Keys                                          | Action                                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `Cmd+Shift+E`                                 | Toggle edit mode (Editing (beta) on; works in the rendered and raw views and from inside the editor)          |
| `Cmd+Shift+1`..`6` / `Cmd+Shift+0`            | Edit mode: heading level / paragraph for the selected lines                                                   |
| `Cmd+Shift+7` / `Cmd+Shift+8` / `Cmd+Shift+9` | Edit mode: toggle numbered / bulleted / task list                                                             |
| `Cmd+Shift+'` / `Cmd+Alt+C`                   | Edit mode: toggle quote / code block                                                                          |
| `Cmd+B` / `Cmd+I` / `Cmd+Shift+X` / `Cmd+E`   | Edit mode, editor focused: bold / italic / strikethrough / code (elsewhere `Cmd+B` toggles the file explorer) |
| `Cmd+Shift+K`                                 | Edit mode, editor focused: link the selection (`Cmd+K` stays the palette)                                     |
| `/`                                           | Edit mode, on an empty line: block picker (arrows, Enter, Escape)                                             |
| `Cmd+Shift+M`                                 | Lock selection for commenting                                                                                 |
| `Esc`                                         | Deselect the active comment (reading view, with no menu or modal open)                                        |
| `Cmd+Shift+O`                                 | Toggle document outline                                                                                       |
| `Cmd+Shift+[` / `]`                           | Previous / next tab                                                                                           |
| `N` / `J`                                     | Next comment                                                                                                  |
| `P` / `K`                                     | Previous comment                                                                                              |
| `Cmd+Enter`                                   | Start commenting on selection (or commit the open block when editing)                                         |
| `Cmd+Shift+Enter`                             | In a comment box or reply, during a review the agent asked for: send just this one now                        |
| `Cmd+Shift+M`                                 | Lock selection for commenting                                                                                 |
| `D`                                           | Delete active comment (undo from the toast or `Cmd+Z` while the file is unchanged)                            |
| `Cmd+Z`                                       | Undo the last toast's delete, draft discard or diff reset (outside text fields)                               |
| `A` / `X`                                     | Resolve active comment                                                                                        |
| `U`                                           | Reopen active comment                                                                                         |
| `Cmd+F`                                       | Find in document                                                                                              |
| `Cmd+K`                                       | Command palette                                                                                               |
| `Ctrl+G`                                      | Go to line (every platform; reading views only, not the diff or while editing)                                |
| `Cmd+\`                                       | Toggle comments rail (drawer when the rail can't fit)                                                         |
| `Cmd+B`                                       | Toggle file explorer                                                                                          |
| `Cmd+Shift+O`                                 | Toggle document outline                                                                                       |
| `Cmd+.`                                       | Toggle focus mode                                                                                             |
| `Cmd+O`                                       | Open file                                                                                                     |
| `Cmd+D` _(file opener)_                       | Add or remove the selected file from Favorites                                                                |
| `Shift+Delete` _(file opener)_                | Remove the selected file from Recent, while the search field is empty (`Shift+⌫` on a Mac)                    |
| `↑` / `↓` _(explorer row)_                    | Previous / next row showing                                                                                   |
| `→` / `←` _(explorer row)_                    | Open a folder, or step to its first row / close it, or step to the folder above                               |
| `Home` / `End` _(explorer row)_               | First / last row                                                                                              |
| `F2` _(explorer row)_                         | Rename the file (Editing (beta) on)                                                                           |
| `Delete` / `Cmd+Backspace` _(explorer row)_   | Move the file to the Trash (Windows: Recycle Bin), after a confirm (Editing (beta) on)                        |
| `Shift+F10` / Menu key _(explorer row)_       | Open the row's menu (file or folder), first item focused                                                      |
| `Cmd+,`                                       | Open settings                                                                                                 |
| `Cmd+[` / `]`, `Alt+←` / `→`                  | Back / forward through jumps; also the mouse Back and Forward buttons                                         |
| `Cmd+Shift+[` / `]`                           | Previous / next tab (outside text fields, and from the comment form's field)                                  |
| `Cmd+Alt+Shift+[` / `]`                       | Move the active tab left / right (same fields as above)                                                       |
| `Cmd+T`                                       | New tab: the file picker (desktop app only)                                                                   |
| `Cmd+W`                                       | Close tab, or the overlay on top of it (desktop app only)                                                     |
| `Cmd+Shift+T`                                 | Reopen closed tab (desktop app only)                                                                          |
| `Ctrl+Tab` / `Ctrl+Shift+Tab`                 | Next / previous tab (desktop app only)                                                                        |
| `Cmd+1`-`Cmd+8` / `Cmd+9`                     | Go to that tab / the last tab (desktop app only; `Ctrl+` on Windows and Linux)                                |
| `Cmd+=` / `Cmd+-` / `Cmd+0`                   | Zoom in / out / actual size, 125% (macOS desktop app only)                                                    |
| `1`-`4` _(deck open)_                         | Pick that option on the current card (again on the chosen one clears it)                                      |
| `N` / `J` _(deck open)_                       | Next card (or open the summary from the last card)                                                            |
| `P` / `K` _(deck open)_                       | Previous card (or back out of the summary)                                                                    |
| `S` _(deck open)_                             | Decide later: move an unanswered card to the end                                                              |
| `W` _(deck open)_                             | Write my own answer, and focus the note field (again clears it)                                               |
| `A` _(deck open)_                             | Ask before deciding, and focus the note field (again clears it)                                               |
| `O` _(deck open)_                             | Toggle Full document (in the narrow document drawer, return to the card)                                      |
| `Esc` _(deck open)_                           | Back out of Full document, else blur a focused field (in the narrow document drawer, return to the card)      |
| `?`                                           | Keyboard shortcuts help                                                                                       |
| `Esc`                                         | Comment form: set a typed comment aside as a draft (an empty form just closes)                                |
| `Esc`                                         | Close fullscreen modal (Mermaid diagrams)                                                                     |
| `+` / `-`                                     | Zoom in / out (Mermaid fullscreen)                                                                            |
| `0`                                           | Fit to screen (Mermaid fullscreen)                                                                            |
| Arrow keys                                    | Pan diagram (Mermaid fullscreen)                                                                              |

The single keys (`N`, `P`, `J`, `K`, `A`, `X`, `U`, `D`) leave the document alone while a dialog
is open over it.

### Settings panel

The section links are General, Reading, Comments, Templates, Theme and About, in
that order.

**General**

- **Author name** — name attached to comments and replies. Also editable in place from the expanded sidebar's footer; with the sidebar collapsed it is edited here only
- **Editing (beta)**: boolean `enableEditMode` (the key predates the rename), default `false`. Subtitle: "Edit documents in place, and create, duplicate, rename or delete Markdown files." Adds the Edit button, `Cmd+Shift+E` and the palette's "Edit document" (see Edit mode above), and the New file, Duplicate, Rename and Move to Trash actions (see File actions under the file explorer).
- **Agent notifications**: boolean, default `false`, shown only in the desktop app where it can deliver them (`desktopNotificationsSupported()`). A system notification when an agent replies to a thread, asks a question or finishes a review while the window is in the background (see `__mdrTakeAgentNotifications` under Desktop shell hooks). With it on, a line under it says where to turn them on when macOS refuses notifications for md-redline, or when its prompt has not been answered yet (the shell reports `'unknown'`).
- **Trusted folders** (`src/components/TrustedFolders.tsx`, #412): the saved folders md-redline may open files in, each with a × that asks first and applies at once (see "Trusted folders" under the API). Paths in the home folder show as `~/...`; a muted note says what is odd about one (`Can't be reached right now`, `Now points to another folder`, `Only until md-redline restarts`, and `Your home folder`). The question says so when the folder stays readable after it is removed: inside another trusted one, or in the folder md-redline was started in; it also names the trusted folders inside it, which stay open. After a removal the explorer lists again and open files check their access. The question is a portal on the page, outside the dialog, so its presses are kept from the backdrop, and Settings ignores Escape while it is up.

**Reading**

- **Prose typeface**: `'serif'` or `'sans'`, default `'sans'`. Controls the rendered document body font (`[data-prose-font]` attribute plus `.prose` font-family in `src/index.css`).
- **Prose size**: `'small' | 'default' | 'large'` (14px/16px/18px), default `'default'`. Controls the rendered document body font size (`[data-prose-size]` attribute plus `.prose` font-size rules in `src/index.css`); the typography plugin's em-based spacing scales proportionally with it. Also settable from the command palette ("Prose size: ...").
- **Document width**: `'narrow' | 'default' | 'wide'` (520/672/860px column caps, `DOC_WIDTH_COLS` in `src/lib/page-geometry.ts`), default `'default'`. Feeds the page geometry's `colMax`; also settable from the command palette ("Document width: ..."). The rail threshold (888px) is width-setting independent since `COL_MIN` governs it.
- **Keep line breaks**: boolean, default `false`. When on, `remark-breaks` (in `src/markdown/pipeline.ts`, via the `keepLineBreaks` render option) turns each single newline inside a paragraph into a `<br>`, the way Obsidian and GitHub comments render. Off follows CommonMark, where a soft break renders as a space, which is also what GitHub's file view does. The DOM text does not change (remark-rehype emits a `<br>` followed by a `"\n"` text node), so comment anchoring behaves the same either way. Applies to the rendered view and the rendered diff; fenced code is untouched. Also togglable from the command palette ("Keep line breaks: On/Off").
- **Render HTML comments**: boolean, default `true`, with a checkbox per tool whose comments stay hidden and the reader's own words (see HTML comments above).

**Comments**

- **Enable resolve workflow** — adds the Resolve action and the open/resolved split, and has agents mark addressed comments resolved instead of removing them (off for AI agent workflows). Reopen and the resolved display work in both modes (#159)
- **Quick comment**: skip the selection pill and open the comment form immediately on text selection
- **Critique (beta)**: boolean `enableFocus`, default `false`. Lets your agent critique a document and hand you the decisions to make, one card at a time, with `mdr_critique`. Agents see the tool after their next restart (see the `mdr_critique` gate paragraph above).
- **Comment max length** — character limit per comment (long markers confuse AI parsers)

**Templates**

- **Templates** — customizable comment templates
- **Show templates by default** — when Quick comment opens the form immediately, also show the template picker. When the selection pill is used, the form opens with the grid hidden; toggle it with the footer button to show templates.

**Theme** (see Themes)

**About**

- The panel (`data-settings-about`) shows the md-redline version from `GET /api/version`, fetched only while the tab shows ("Unknown" when it fails), the desktop app's own version when `desktopAppVersion()` has one, and links to GitHub, new issues and releases (`target="_blank"`, which the desktop app hands to the system browser). The palette's "About md-redline" and `__mdrOpenSettings('about')` open Settings on it (`initialSection`, applied each time the dialog opens; without it the dialog keeps the last tab shown).

Not in the dialog:

- **Mermaid fullscreen panel collapsed** — start with comment panel closed in fullscreen view

The Prose typeface, Document width, and Prose size controls are each an accessible
segmented control (`role="group"` with a label) whose segments show a crimson
focus-visible ring on keyboard focus.

Note on templates: the shipped set is `DEFAULT_TEMPLATES` in `src/lib/settings.ts`, ordered so the
two most-used verdicts (`Agreed`, `Rewrite this`) land in the selection pill's one-tap slots.
`parseSettings` runs two migrations, both exact-match only so customized templates are never
touched: pre-2026-07-10 default texts are rewritten in place to drop em-dashes, and a stored list
that still matches the pre-2026-07-28 default set in full is replaced with the current defaults
(that revision added `Agreed` and `Why this?`, dropped `Fix formatting`, and folded `Too vague`
into `Rewrite this`).

Templates are reordered by dragging in the Templates section. Like the tab strip, the drag uses
pointer events, not HTML5 drag and drop: the desktop shell (Tauri/wry on macOS) claims every
native drag over the window for file drops, so a `drop` event never reaches the page there and
an HTML5 list silently stops reordering. Any new drag UI must use pointer events too. While
dragging, `SettingsPanel` shows a local preview order and saves once, on release; the pane scrolls
near its edges (32px), Escape puts the template back without closing Settings, and a finger or pen
drags only from the handle. The backdrop closes Settings only when a press both starts and ends
outside the panel, so a drag or text selection that crosses the panel's edge does not close it.

### Themes

Light: light, sepia, solarized, github. Dark: dark, nord, rose-pine, catppuccin. System follows OS.
The default light and dark themes use cool neutral surfaces with a deep crimson accent
(`#9a2d27` light, `#be4d45` dark) and amber comment highlights. The document viewer renders
on a sheet via the `.doc-sheet` class. Inside the document panel the sheet has no border,
radius or shadow in any theme: the panel's page card is the only edge, so a theme never draws
a second page outline inside it (there is no per-theme sheet shadow). Every theme layers its
surfaces the same way: `--theme-frame` darkest, then
`--theme-bg-secondary` (sidebar), then `--theme-bg` (page), with `--theme-bg-raised` for cards.
`--theme-text-muted` holds 4.5:1 on the page, the sidebar and the frame (where inactive tabs
sit), and `--theme-accent-text` on the page and the sidebar, in every theme
(`server/theme-contrast.test.ts`). Rendered code blocks (`pre`) and
raw-view fenced code use `--theme-code-text`, falling back to `--theme-text` so that a theme
setting no value renders code at the same strength as the prose around it. No theme
currently overrides it.

Document body copy runs at full ink in every theme and both views: `--tw-prose-body` is
`--theme-text` (not `--theme-text-secondary`), and `.raw-line-content` / `.raw-table` match.
Emphasis is carried by weight, not color: `--tw-prose-bold` falls back to `--theme-text`, so
bold and body are the same color unless a theme opts out. Light themes take that default
unchanged, at the typography plugin's stock 400/600.

The four dark themes opt out, because light-on-dark text blooms: strokes optically thicken,
which compresses the 400/600 gap until bold stops reading as bold. The effect is worse here
than in the sans-set readers that ship weight-only emphasis, since a serif at 600 thickens
its stems but leaves hairlines thin. Dark themes therefore split the difference across both
channels rather than pushing either hard, via four tokens set in each theme's own block:

| Token                       | Default when unset | Dark themes                           |
| --------------------------- | ------------------ | ------------------------------------- |
| `--theme-prose-bold`        | `--theme-text`     | one step brighter than `--theme-text` |
| `--theme-prose-body-weight` | 400                | 350                                   |
| `--theme-prose-bold-weight` | 600                | 780                                   |
| `--theme-raw-bold-weight`   | 600                | 700                                   |

Measured ink coverage is 1.68x body against 1.19x for stock. Source Serif 4 is a variable
face, so the off-scale weights cost no extra file. Adding a theme therefore needs no changes
outside its own token block: the rules that consume these are unconditional, with the stock
pair as the `var()` fallback, so a theme that sets none of them gets plugin defaults.

`--theme-raw-bold-weight` is separate because the source view is 13px mono, where the
rendered view's 780 is too heavy and its 350 body goes spindly; raw line content stays at
400 in every theme. Counters, bullets, captions, and `.raw-blockquote` track
`--theme-text-secondary` rather than `--theme-text-muted`: muted is tuned for small UI
labels at 4.5:1, and prose markers sit a step above it.

Both weight rules are scoped, and the scoping is load-bearing rather than cosmetic.
Blockquote paragraphs keep the plugin's 500 body weight: that block is italic as a whole,
and italics carry less ink than roman at the same weight, so the plugin pays the difference
back in weight. Inline `em` is deliberately not exempt, since lifting it alone would make
italic phrases heavier than the roman text around them.

Headings are the only block with a `strong` ladder of its own in the plugin (h1 900 down
through h4 700), so `strong` inside `h1`–`h4` is excluded from the body bold weight and
keeps that ladder; applied flat, the rule drags `# Title **bold**` down to 600 inside a 700
heading and renders emphasis _lighter_ than the text around it. Blockquotes and `thead th`
are deliberately **not** excluded even though the plugin has `strong` rules for them: those
rules set `color: inherit` only, with no weight, so there is no ladder to defer to and
excluding them leaves bold in a quote or a table header identical to its surroundings.

Comment and selection highlights pin their text to `--theme-text` so it stays legible on the
amber fill. Because bold now sits a step _above_ full ink on the dark themes, that pin is
scoped back off `strong`: an anchor covering exactly a bold run nests the `mark` inside the
`<strong>` where the pin would win, while an anchor spilling past it nests the other way, so
without the exception the same phrase renders two different colors depending on how far the
selection ran.

`e2e/prose-emphasis.spec.ts` asserts the dark-theme values by direction (body thinner than
stock, bold heavier and tonally above body) rather than by number, so retuning 350/780/700
does not require editing tests. The plugin's own stock values are asserted literally, since
changing those means the plugin changed under us and the test should say so.
`e2e/drag-regression.spec.ts` covers the reflow side: switching theme or typeface must not
strand the drag handles away from their mark.

Document links in rendered prose are ink-colored with a quiet accent-colored underline
(`--theme-accent` at 45% via `color-mix`), switching to crimson only on hover; raw-view
links (`.raw-link`) match. Inline code and code blocks stay neutral in both views,
never the crimson accent.

The default dark theme's surfaces are cool neutral greys (`--theme-bg: #1f1f22`,
`--theme-bg-secondary: #1a1a1d`), its comment highlight fill is a richer amber
(`rgba(245, 158, 11, 0.32)`, hover `0.42`, opaque `#64481b`).

Every theme also defines `--theme-frame`, the window frame the inset panels sit on, which
Tailwind exposes as `bg-frame` (`--color-frame`). `[data-app-root]` paints it and pads it by
8px (`bg-frame p-2`), and the sidebar and the page (`[data-doc-page-surface]`) sit on it
as rounded panels, with the tab strip on the frame itself. It is a step darker than the panels in light themes (default light
`#ebebee`) and a step darker than the canvas in dark ones (default dark `#141416`). A new
theme must set it: `server/theme-contrast.test.ts` (`inset frame`) checks every theme.

**Author colors.** Eight colors mark authors, `--author-0` to `--author-7` in
`index.css`: one set for light themes and one for dark, so a new dark theme must join the
dark rule's selector list. `server/theme-contrast.test.ts` holds each at 3:1 on an
open card, selected or not, in every theme (a resolved card is dimmed on purpose). `assignAuthorColors` (`src/lib/author-colors.ts`) gives
them out per document: a name takes its usual color (a hash of the name), or the next free
one when an author who wrote earlier has it. Order is by first timestamp. `AuthorColorsProvider`
in App serves the active document's map and keeps each document's while the app is open, so
neither a new author nor a deleted comment changes a color in use; reopening the app starts
from the file again. Draft authors and the reader come last until they post. Past eight
authors, colors repeat. `useAuthorColor` falls back to the usual color outside the provider.

The Settings panel's Theme tab shows a miniature live page preview per theme
(`ThemeSelector.tsx`, a dropdown built on the same previews, is not mounted anywhere) (`ThemePreview.tsx`: sheet
background, fake text lines, a highlighter stroke, an accent stroke) instead of a
plain color dot.

Comment and reply text is plain text, but its `http://`, `https://` and `www.` URLs render
as links (`LinkifiedText.tsx` over `linkify()` in `src/lib/linkify.ts`) that open in a new
tab with `rel="noopener noreferrer"`; a `www.` link gets an `https://` href. Trailing
sentence punctuation (ASCII, typographic quotes, CJK full-width), an unbalanced closing
bracket, and the `<...>` and backtick delimiters stay out of the link, and other schemes
stay text. A click on a link does not select its card, and a right-click shows the
browser's link menu rather than the comment context menu. Comment text, replies and the
anchor quote wrap anywhere (`wrap-anywhere`), so a long URL or unbroken string never runs
past the card's edge.

Comment cards (`CommentCard.tsx`) carry the same red-pen language into the rail, drawer, and
popover. The anchor excerpt is a serif italic pull-quote (`.comment-quote`) with a left rule
in the highlighter color, not a monospace chip; a resolved comment's quote switches to a
muted, borderless variant (`.comment-quote-resolved`). The status pill is amber (anchor tint)
for Open and neutral surface-inset for Resolved (with the resolve workflow off, only a
resolved comment carries one), and the Resolve action uses the green
success intent (recolored from crimson so it does not read as destructive next to Delete;
toasts and the review banner carry the crimson budget instead). Every card is a tab stop
(`ThreadCard.tsx`, `tabIndex={0}`) with `role="article"`, an accessible name of the form
`Comment by <author> on "<anchor>"` (the anchor cut to 60 characters), and
`aria-current="true"` while selected, and it shows a `focus-visible` ring in
`--theme-accent-ring` in place of the browser's native outline. Enter or Space on the
focused card itself selects it, the same as a click (a key that bubbles up from a button or
textarea inside it is left to that control); Tab then walks into its actions. Card actions
are split by what they act on, and only the selected
card has any. An unselected card (any margin card but the active one, and every card in the
List view and the Mermaid thread panel, which never compact) renders no action buttons at
all, not even hidden ones, so its footer is just the byline; its reply rows get none either.
The exception is the anchor-repair pair, "Keep this anchor" and "Re-anchor to selection",
which sit in a row under the byline, always visible, on any card that needs them (a compact
card included, since "Re-anchor to selection" must work without selecting the card and
collapsing the text selection). A
selected card has three scopes. The first comment's own **Edit** (absent on a resolved
comment and on one an agent wrote) sits on its byline row, and each reply's **Edit** (absent
on a reply stamped `agent: true`) and trash (named "Delete reply") sit on that reply's row; both fade in on hover
or keyboard focus of their row, by opacity rather than `invisible`, so Tab can reach them
and focusing one reveals it. Hover variants only apply where the input can hover, so on a
device that cannot (`@media (hover: none)`) they are always visible. The card then ends
with a "Write a reply..." field, shown on
every open card whatever its reply count (hidden while resolved), styled like the reply
composer and sitting where it opens, and a **thread bar**: a hairline across the full card
width over a row with **Resolve** (only with the resolve workflow on) or **Reopen** (on a
resolved card, in either mode) at the left, aligned to the card's content edge, and the trash at the right,
labelled "Delete thread" when the comment has replies and "Delete" when it has none. While
the comment editor, a reply editor or the reply composer is open, every one of those steps
aside (the first comment's Edit, the reply rows' actions, the anchor-repair pair, the reply
field and the thread bar), so a click cannot switch editors under the draft. There
is no footer Reply button in any state.

Overlay surfaces (command palette, settings, file opener, keyboard shortcuts, confirm dialog)
share a 140ms fade/scale enter motion via the `.overlay-backdrop-enter` and
`.overlay-panel-enter` utility classes in `src/index.css`. Both respect
`prefers-reduced-motion` and exit instantly with no exit animation.

### Command palette

`Cmd+K`, or the empty page's Command palette button, opens the palette; both run App's
`openCommandPalette()`. Commands include: navigation (next/prev comment, find),
go to line (fills the input with `:`, see Go to line below),
tabs (prev/next, new tab, close tab while one is open, reopen closed tab while one is left; their
desktop keys show only inside the desktop app), view toggles (comments rail, file explorer, outline, raw/rendered, diff,
edit document / stop editing),
file ops (reload, open, open folder, mark reviewed, clear recent files while there are some, and Show in Finder and Add this file to Favorites / Remove this file from Favorites for the active tab, the first labeled per platform as
in the tab menu), settings, keyboard help, About md-redline (Settings on its About tab), undo (Undo delete /
Undo diff reset, while the open file has one), all themes,
comment bulk ops (resolve all, clear resolved, delete all, hand off to agent),
active comment ops
(resolve, reopen, delete; a delete offers Undo in its toast), heading jump, diagram view (open diagram in fullscreen),
agent asks (jump to next agent question, which shows the pending count and cycles
through questions on repeat invocations).

The bulk ops mirror the rail kebab's gating: resolve-all needs the resolve
workflow on plus a non-zero open count, clear-resolved needs a non-zero resolved
count in either mode (#159), and delete-all is
gated on the TOTAL comment count rather than the open count, so it still appears
for a file whose comments are all resolved. Delete-all opens the same
`ConfirmDialog` the rail kebab and list footer use (owned by `App`) instead of
firing immediately.

Favorites (`useFavoriteFiles`, `GET`/`POST /api/favorite-files`) sit above Recent
in the opener and on the empty page, newest favorite first; a favorite is never
listed under Recent. Add or remove from a row's star button, `Cmd/Ctrl+D` in the
opener, the palette's Add this file to Favorites / Remove this file from Favorites (active file), or Add to
Favorites / Remove from Favorites in an explorer markdown row's menu and in a tab's menu (each
in its own group, after Open in Background Tab and after Reopen Closed Tab;
left out of both menus until favorites have loaded, as the palette command is; a
click does what its label said and nothing if the list already changed that way
while the menu was open). A change from a menu or the palette shows nothing
else moving, so it toasts "Added X to Favorites." or "Removed X from
Favorites." (`toggleFavoriteWithNotice`) once the server has taken the change
(`toggleFavorite`'s `onDone`; a refused one gets the error toast instead). Undo
is offered only when the answer's `changed` is true, so it never takes back a
favorite another window had already added (a change that changed nothing toasts
"X is already in Favorites." or "X was not in Favorites." instead). It acts only
while the list still holds what the change made, so a later change is kept, and
it sends the inverse operation straight to the list (`changeFavorite`), leaving
Recent alone; an undone remove comes back at the top.
The opener and the empty page show the move, so they do not toast. A favorite
explorer row ends in a small filled star (`isFavorite` prop on `FileExplorer`,
muted, the accent color on the active row, `title="Favorite"` and ", favorite"
for screen readers). Explorer rows and tabs carry canonical paths (`/api/browse`
lists real files under the resolved folder, and a tab takes the path it
loaded under), so they match the stored entries as they are. Changes
show at once and go to the server one at a time, in order; the list shown is
the server's last answer with the changes still on their way applied over it,
and an answer is applied only when nothing sent after it has been (so a read
that started before a change cannot undo it). The list is read again when the
window comes to the front and after a rename or a trash in the app. Requests
time out after 10s, so one that never comes back cannot hold the rest. A failed
add or remove closes the opener (it covers the toast layer), toasts and
re-reads. When an add lands under a canonical path other than the one sent, the
Recent entry switches to it (`onCanonicalPath`), and a tab that loads under
another path than it asked for renames its Recent entry too (`onPathResolved`),
so a file has one spelling across both lists; App remembers which spelling a favorite
was sent under (`canonicalFavoritePath`) so the opener's selection and the empty
page's focus stay on the file. Until the first read has succeeded no add or
remove is sent (which way a toggle goes is unknown): the palette leaves the
command out, and a star button re-reads and toasts. A file removed from Favorites goes back to the
top of Recent (`bringRecentToFront`, keeping its opened time). On the empty
page, adding or removing from the keyboard moves focus to the same file's favorite
button in its new place. A favorite for a file moved or deleted outside the app stays
until it is removed; opening it shows the usual load error.

Recent files (`useRecentFiles`, saved in preferences) keep the newest non-favorite
files, 10 shown (`MAX_RECENT`) plus 5 spare (`RECENT_SPARE`, so a file opened
under another spelling of a favorite's path cannot push one out before it
resolves), plus any favorites, so opening favorites never pushes non-favorite
ones out; until the favorites list has loaded a trim keeps up to
`MAX_RECENT + RECENT_SPARE + MAX_FAVORITES` rather than drop entries that may be
a favorite. Clear keeps the entries of favorites. App lists only the non-favorite ones
(`nonFavoriteRecentFiles`), and none until the first read of the favorites has finished
(`settled`), so a favorite never flashes under Recent and Clear cannot run
before it knows what to keep. They can be removed
one at a time (the × on a row in the empty page or the opener, or in the opener
Shift+Delete on the selected row, Shift and the Delete key on a Mac, while the
search field is empty: with text in it both edit the text, #315) or cleared (the
empty page's Clear, the opener's Clear, or the palette). Every clear goes through
App's `clearRecentWithUndo`: a toast with Undo, which puts the cleared files back
behind any opened since (`restoreRecentFiles`). Removing one goes through
`removeRecentWithUndo`: "Removed from Recent." with Undo, which puts the file back
where it was among those still listed (`restoreRecentFile`, #317). The Undo lives only on the toast,
not the shared undo slot, because that slot is per file and taking it would drop
a pending comment delete's undo. The opener's Clear closes the opener first;
removing one file leaves it open, with the toast over it. Removing a row by keyboard on the empty page
moves focus to the row that takes its place; Clear moves it to Open file.

Changes made before the saved list has loaded (a file opened at startup, as
`mdr foo.md` does) show at once but are replayed over the loaded list and only
then saved, so they never overwrite the history on disk. Saves go one at a time,
newest waiting list last, so quick removes or a Clear then Undo land in order.

### Go to line

`Ctrl+G` on every platform (`Cmd+G` is the browser's find next), or the
palette's **Go to line…**, opens the palette with `:` in its input. A query
that starts with `:` replaces the command list with one row (`CommandPalette`'s
`goToLine` prop): "Go to line N of TOTAL", or a hint for `:` without a usable
number and for a line past the end, where Enter does nothing. TOTAL counts the
file as saved, comment markers included, without the empty line after a final
newline: the count an agent citing a line uses. `Ctrl+G` from the palette's
own input switches it to `:` (App's `paletteQueryRequest`, a text and a
token); from any other text field it does nothing. Where go to line is not
offered (the diff, editing) the key still does nothing, rather than the
browser's find next. The palette puts the caret after the prefilled `:`
(`focusAtEnd`); WebKit would otherwise leave it before, so typing 80 gave
`80:`, which is why `go-to-line.spec.ts` also runs in the webkit project.

The rendered view lands on the block that holds the line with
`findLinkJumpBlock`, the mapping `notes.md:120` links use (a line holding
only a comment marker lands on the next block; one in frontmatter on the
frontmatter box), opening any closed `<details>` around it. The raw view
lands on the line's own row (`RawViewHandle.goToLine`, which records only
when the row exists). Both record a Back entry before anything moves (in the
rendered view, before a `<details>` opens: WebKit has no scroll anchoring to
absorb it) and flash the landed element once the scroll has held still for a few
frames (`flashLineJumpTarget` in
`src/lib/jump-flash.ts`, the `.line-jump-flash` tint, still under reduced
motion). Not offered in the diff or while editing.

### Update notice

A quiet, persistent pill (`UpdateNotice.tsx`, `data-update-notice`) sits
in the corner stack (see Corner notices), above the draft notice, when `GET /api/version` reports a
`latest` the user has not already dismissed (`useUpdateNotice.ts`). It shows
the new version, the upgrade command (`npm install -g md-redline@latest`)
with a **Copy** button, and a dismiss control; unlike a toast it does not
auto-hide. Dismissal is per version, saved as `updateDismissedVersion` via
`PUT /api/preferences`, so a later release still notifies. The CLI shows the
equivalent notice as a line printed after opening the browser: `Update
available: <current> -> <latest>. Run: npm install -g md-redline@latest`.

The same pill also covers an upgrade under an open tab (#116): the server was
restarted onto a new version while the tab kept running the old page code.
`useUpdateNotice.ts` records the `version` from its first successful poll,
and once a later poll reports a different one shows "md-redline was updated. Reload
to get the new version." with a Reload button (App's `requestReload`, which
asks first while any file's text is not on disk) in place
of the update-available content, since stale page code matters more than a
pending release and reloading picks up either. This reload note is not
dismissible.

## Parser API

Key exports from `src/lib/comment-parser.ts`:

- `parseComments(rawMarkdown)` — parse markers, return comments + clean markdown
- `insertComment(rawMarkdown, anchor, text, author?, ...)` — add a new comment
- `removeComment(rawMarkdown, commentId)` — delete a comment marker
- `resolveComment(rawMarkdown, commentId)` / `unresolveComment(...)` — toggle resolved
- `editComment(rawMarkdown, commentId, newText)` — update comment text
- `addReply(rawMarkdown, commentId, text, author?)` — add threaded reply
- `editReply(...)` / `removeReply(...)` — modify replies
- `removeAllComments(rawMarkdown)` — strip all markers
- `resolveAllComments(rawMarkdown)` — resolve all open comments
- `removeResolvedComments(rawMarkdown)` — delete resolved markers
- `detectMissingAnchors(cleanMarkdown, comments, options?)` — find orphaned comments (returns `Set<string>` of comment ids whose anchor text is absent from `cleanMarkdown` and could not be recovered). `options.includeResolved` (default `false`) also checks resolved comments
- `recoverAnchorAtOffset(cleanMarkdown, cleanOffset, newlineBudget)` — derive a replacement anchor from the text following a marker, or `null` when nothing usable follows it. `newlineBudget` is 0 for a standalone marker, 1 for an inline one. The line is stripped with the document's emphasis pairing, so a `**` that closes on a later line is still dropped
- `displayAnchor(comment)` / `anchorSearchText(comment)` (`types.ts`) — the anchor as the reviewer sees it (recovered when stale) and the lowercased search haystack covering both. Anything read, copied, searched, or navigated by should go through these
- `moveComment(rawMarkdown, id, newAnchor, hintOffset?)` — re-anchor an existing comment to `newAnchor`; preserves id, author, timestamp, replies, and status; refreshes context
- `stripInlineFormatting(md)` — plain text with offset mapping. Decodes HTML character references like the renderer; code spans are copied verbatim, and an escaped character maps to its backslash so a marker lands before the whole escape; only the `*`, `_` and `~` the renderer pairs into emphasis or strikethrough are dropped, so an unpaired one (a glob, a trailing `*`, a lone `~~`) stays, and nested list markers are dropped as the renderer drops them
- `stripAnchorFormatting(anchor)` — the plain readings of an anchor that may quote markdown: as rendered, then (when different) with every `*`, `_` and `~~` that looks like formatting dropped, for a quote that starts or stops inside emphasis or strikethrough, then (for a quote of table rows) as the rows' cells, with no pipes and no delimiter row. `detectMissingAnchors` and the viewer's stripped tier try each
- `findRenderedAnchor(cleanMarkdown, anchor, hint)`: where edit mode paints a comment whose anchor the source writes another way (over bold text, a link, code, a character reference or a wrapped line): the anchor found in the stripped text of the blocks at `hint`, as source offsets, never inside an HTML comment. `locateAnchors` (`src/editor/comments.ts`) takes it when it stands right at the marker, or when the source has the anchor's own words nowhere. An edit there writes back the page's text (`renderedText`), not the source's, but only where the place is not in doubt and that text is the anchor; otherwise the marker is left alone, as for an anchor across list items.
- `resolveAnchorOffset(cleanMarkdown, anchor, opts?)`: the anchor search half of `insertComment`: the clean-markdown offset where the marker goes, or `null`. `opts` takes `contextBefore`, `contextAfter`, `hintOffset`, and `hiddenRanges` (source ranges of the HTML comments the rendered view hides, see above). The last fallback needs every segment of a multi-line anchor
- `canPlaceAnchor(cleanMarkdown, sel, hiddenRanges?)`: whether `resolveAnchorOffset` finds a place for a selection (`{ text, contextBefore?, contextAfter?, offset? }`); the UI's up-front check

From `src/lib/agent-prompts.ts`:

- `buildAddressCommentsPrompt(options)` — generate LLM prompt for addressing review comments
- `sendableComments(comments)` — the reviewer's own open comments: the banner's Send set and the badge count
- `buildEditedFilesPrompt({ filePaths, commentsGiven? })` — the note Hand off copies when the reader has only edited the text since the last handoff
- `handoffComments(comments, liveSessionIds?, reviewer?, hold?)` — what the Hand off button sends: the sendable comments plus open agent threads the reviewer replied to last, from reviews no longer open. `hold` (`HandoffHold`: what each open review sent, and `deckSince`, when the file's live deck was posted) leaves out the reader's comments an open review already carries. `reviewer` is the reader's author name, consulted only for a reply written before the `agent` stamp; without it (the eval adapters) such a reply never counts

  A scoped prompt (`commentIds`) tells the agent to leave other markers alone
  except for their `anchor` and context fields, which it must still keep valid
  when an edit rewrites the text one points at; plain "leave them untouched" contradicted
  "Keeping anchors valid" whenever two comments shared text. The MCP batch and
  final preambles in `server/mcp-stdio/handler.ts` say the same.

  The "Asking me a question" section, which offers `mdr_ask`, appears only when
  `askSessionId` is passed, and names that session. Pass it only for a session
  that stays open after the prompt is delivered: a banner Send and a queued
  batch the server delivers. A clipboard handoff has no session, and Send &
  finish (or a finish that folds in a queued batch) closes it, so an agent told
  to pass "the sessionId from this review" had nothing to pass.

  Both `enableResolve` modes dispose of a marker based on whether **the
  document changed**, never on whether a reply was written. The agent always
  adds a reply, so "did this only need a reply?" distinguishes nothing; wording
  the rule that way made an agent keep every marker, and the deletion-request
  eval fixture dropped from 100% to 60% until it was rekeyed on the document.
  A comment whose answer is the reply keeps its marker in both modes, so the
  answer has somewhere to live. Removing the marker for every addressed
  comment, which remove mode used to instruct, destroys the question and
  records no answer.

### Changing agent-facing text

`src/lib/agent-prompts.ts` and the tool descriptions in
`server/mcp-stdio/server.ts` are instructions an agent follows, not code. A
defect in one is prose that reads fine and behaves wrong, so neither types nor
assertions can see it: a unit test can only confirm the string contains a
substring, and it did while a contradiction between two numbered steps made an
agent keep every marker.

Run the eval harness against a change to either, for both shipped-prompt
agents, and read the per-case scores rather than the average:

```bash
npm run eval -- --agent claude-cli-remove
npm run eval -- --agent claude-cli-resolve
```

When a case scores below 100%, run the same case against the previous wording
before assuming you caused it. Several fixtures have pre-existing gaps, and the
difference between "I broke this" and "this was already here" is one control
run. `scripts/release.mjs` refuses to publish when the newest run for either
agent predates the last change to these files.

Playwright covers the other half: `e2e/handoff.spec.ts` asserts the prompt's
wording verbatim, so a reword breaks it and `npm test` alone will not tell you.

## Development

Prerequisite: Node 20 or newer.

```bash
npm install
npm run dev
```

Useful checks:

```bash
npm run lint
npm run format:check
npm test         # build + unit tests
npm run test:unit
npm run test:e2e
npm run eval:dry
```

Formatting is enforced. CI runs `format:check` before lint, so unformatted
code fails the build; run `npm run format` before pushing. The globs cover
`src`, `server`, `e2e`, `eval`, `scripts`, `bin` and `demo` plus root-level
config, for `.ts`, `.tsx`, `.js` and `.mjs`. Markdown is deliberately excluded
because this file and the README are hand-wrapped, and `bin/md-redline` is
excluded because it has no extension for Prettier to infer a parser from. That
exclusion covers three lines of shim now that the CLI body is `bin/cli.js`.

The repo-wide reformat that introduced this is listed in
`.git-blame-ignore-revs`. GitHub honours that file automatically; locally,
run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once so `git
blame` skips it too.

Type checking gotcha: the root `tsconfig.json` is a solution-style file
(references only), so `npx tsc --noEmit` at the repo root checks NOTHING and
exits clean. Always verify types with `npx tsc -b` (what `npm run build`
runs); it enforces the per-project configs, including `erasableSyntaxOnly`,
which bans constructor parameter properties, enums, and namespaces even in
test files.

Key E2E specs in `e2e/`:

- `orphan-comments.spec.ts` — orphan detection surface + Re-anchor to selection recovery flow
- `edit-parity.spec.ts` — documents compared word by word between the two views: the same words, places and text styles, and the same images, rules and check boxes (`helpers/edit-parity.ts`). Add a document to its tables for each difference fixed
- `edit-mode.spec.ts` — edit mode, including the layout-parity regression test (every block at the same place in both views, at each prose size) and the images' (`fixtures/edit-images/`: local images only, no network)

To exercise the diff/handoff workflow without spinning up a real agent,
run the local simulator against any markdown file:

```bash
tsx scripts/simulate-agent.ts            # full sim on sample.md
tsx scripts/simulate-agent.ts --dry-run  # preview without writing
tsx scripts/simulate-agent.ts --reply-only path/to/file.md
```

It edits content near each open comment's anchor, adds a canned reply, and
optionally resolves the thread, useful for poking at the diff overlay,
the "no content changes" empty state, and the diff-reference/handoff plumbing.

## Desktop app (Tauri, `src-tauri/`)

`src-tauri/` holds an optional macOS desktop app: a thin Tauri v2 shell around
the same local server. It is built from source (`src-tauri/README.md`) and is
not part of the npm package (`files` in `package.json` leaves it out). Only
macOS is supported: the code has Windows and Linux branches, noted below, but
nothing builds or tests it there yet.

- The shell is a pure client: it discovers the running server (port file, then
  a scan of 6373-6382) and points one webview window at it. Like `bin/cli.js`'s
  `checkServer`, it accepts only a server whose `/api/config` `homeDir` matches
  its own home (`MD_REDLINE_HOME`, else `$HOME`, compared by realpath), so the
  e2e suite's server on 3101, which writes the same port file, is never
  adopted. A Vite dev client counts only when its `/__mdr__` `x-mdr-api-port`
  header names that server. If nothing is running it spawns
  `mdr --no-open` through `$SHELL -lic` (fallback `/bin/zsh`). It must be
  interactive, not just login: nvm puts PATH in `~/.zshrc`, which `-lc`
  never reads, so a Finder or Dock launch could not find an nvm-linked `mdr`.
  The spawn runs from the user's home (made absolute, and passed on as
  `MD_REDLINE_HOME` when that is set): a Finder or Dock launch has `/` as its
  cwd. A server trusts the folder it starts in, so the spawn also sets
  `MD_REDLINE_INTERNAL_NO_CWD_TRUST=1` (`mdr_no_open_command`); the CLI hands
  its environment to the server it starts, and the server's `trustCwd: false`
  leaves its start folder out of the trusted ones. The home is then trusted only
  when the saved list says so (the default seed does), so restricted mode
  (`mdr --restrict`) holds (#239). With no folder asked for, the explorer
  browses the start folder; a refusal there names it (`dir` in the 403), and
  the explorer offers the Allow-access card for it. After any grant it lists
  the folder just allowed (`grantedDir`), not the start folder, which stays
  refused when the user picked another. Two consequences in restricted mode:
  a Finder open outside the trusted folders lands on the Allow card, because
  `/api/grant-access` only confirms paths inside existing roots (no local
  caller may widen trust without the picker); and when the launch-time
  reconcile swaps a stale server, the replacement drops the old server's
  start folder, as any restart does. Its output goes to
  `~/Library/Logs/mdr/server-start.log`. A production server serves `/`
  itself, so the shell skips the dev-mode wait for a Vite client there.
  Every request to the server (`http_request_until`) ends by one deadline
  across connect, write and read (at most 1.5s), and the start poll hands
  discovery a cutoff (the 30s deadline, or the grace once the launcher fails
  early) that it checks before each request, so a loopback listener that
  never answers, or answers a byte at a time, cannot carry the poll past it
  or hide an early exit. Once
  per launch it also runs `mdr --no-open` against a running production server
  so the CLI can swap a stale one after an upgrade; opens wait for that to
  finish (`RECONCILING`, then `ENSURE_LOCK`), so a launch-time Finder open is
  neither loaded from nor granted on a server about to be replaced. A CLI
  still running after 45s is stopped rather than left to swap later.
- A window left on another origin (a dead server, or one on another port)
  is re-navigated on the next open or Dock click instead of eval'ing into it.
- Start failures (`src-tauri/src/startup.rs`, wiring in `main.rs`). The
  launcher runs in a session of its own (`setsid` before exec; its pgid is
  its pid, stopped with `killpg`), so stopping it also stops whatever the
  login shell spawned, and a terminal the app was started from
  (`npm run app:dev`) cannot stop the interactive shell with SIGTTIN. Without a
  terminal the shell's jobs stay in its group after it exits, so the group
  is stopped whenever anything in it still runs, not only while the shell
  does: before every new attempt, Retry included (`retire_launcher`), after
  the reconcile and the probe, and on `RunEvent::Exit` when the app quits,
  for both the attempt's launcher (`LAUNCHER`) and the launch-time
  reconcile's, held in `RECONCILE_LAUNCHER` while it is waited on. After a
  successful start a launcher whose shell has exited with nothing left in
  its group is reaped at once (`reap_finished_launcher`), so a healthy app
  keeps no zombie.
  The server the CLI starts is spawned detached (its own session,
  `bin/cli.js`), so it is never in the group and keeps running; a unit test
  pins that with a `setsid` child. The launcher's watcher sees the shell exit
  with `waitid(WNOWAIT)` and reaps it only when the launcher is dropped, after
  any stop, so while a stop signals the group the shell's pid, and with it
  the group id, cannot be reused. Each signal goes only while something in
  the group still runs. A launcher that exits non-zero within 10s of the spawn
  (`exit_grace`: no `mdr`, or one without `--no-open`) ends the wait 2s later
  instead of at the 30s deadline; a later non-zero exit (the CLI's own 15s
  start timeout) and a shell that could not be spawned at all leave the poll
  running to the deadline, in case the server is still booting or is started
  another way. Only after a failure does the shell run `run_probe` (with the
  loading window already shown): the user's login shell is asked (10s limit,
  returning as soon as the shell has exited with every marker printed; output
  read for `MDR_PROBE_*` markers so rc-file noise is ignored) whether `mdr`
  and `node` resolve and what `mdr --version` says. `classify` turns that into
  one of four `StartErrorKind`s, sent to the loading page by
  `show_start_state`: `missing` (no `mdr`), `no_node` (`mdr` but no `node`),
  `outdated` (version below `MIN_MDR_VERSION`, defined once in `startup.rs`,
  currently 0.16.0), and `failed` (everything else, including a probe that
  returned nothing). When the md-redline UI is already showing (`NAVIGATED`),
  a failed restart skips the probe and reports `failed`, since the loading
  page is not there to explain anything. The page (`loading/start.js`,
  `index.html`) renders the state, with Retry and the log path
  (`~/Library/Logs/mdr/server-start.log`); the state is kept in
  `START_STATE` and re-rendered whenever that page loads.
- `startup::run_start` owns an attempt: one caller at a time runs
  `ensure_server_running`, and opens that arrive meanwhile (Dock click, Finder
  open, Retry) are queued in `START_QUEUE` and join it. When the attempt
  fails the queued opens stay queued, each with its `grant` flag, and are
  delivered after a later successful start (`deliver` grants Finder opens
  then), so a Finder open of a `.md` file while `mdr` is missing still opens
  with its grant after install and Retry. A callback that panics finishes the
  attempt as failed, so the next open can start one.
- `retry_start` (the app's one command) is locked three ways: the app manifest
  in `build.rs` lists it, and `allow-retry-start` (generated into
  `permissions/autogenerated/`) is granted only in `capabilities/default.json`,
  which has no `remote` entry, so the loopback md-redline UI cannot call it;
  the command checks at runtime that the caller's URL is the bundled loading
  page (`is_bundled_page`; in debug builds under `tauri dev` also that page on
  the CLI's dev server, `build.devUrl`) and that the window has not navigated
  (`NAVIGATED`), and returns an error when it refuses, so the page restores
  the error it showed; and the unit test
  `only_window_drag_reaches_remote_pages_and_retry_is_local` pins the
  capability files (`window-drag.json` keeps only dragging and maximize, the
  `default.json` grant stays local, and no third capability file appears).
  It is also refused while an attempt is running (`START_QUEUE`, through
  `startup::check_retry`): a Retry that joined an attempt as it published its
  failure would be kept for a later attempt and leave the page on its
  spinner. Retry then runs `open_targets` with a bare activation.
- The `mdr://open?file=...` link (registered via `src-tauri/Info.plist`) and
  the `.md` file association both arrive through `RunEvent::Opened`. Only markdown
  files (`.md`, `.markdown`) are associated, because the server opens nothing else. Once the SPA is
  loaded, opens are delivered in place by eval'ing `window.__mdrOpenTarget`
  (see Desktop shell hooks). The script waits up to ~5s for the hook (it is
  registered once React mounts, which can be after the page has loaded) and
  then falls back to full navigation (an error page, an SPA that never
  mounts). An open that arrives while the window is loading a page (a
  navigation the shell started, or a reload) waits for that load to finish
  (`PendingOpens`, fed by the window's `on_page_load`) and then runs, in
  arrival order. While a navigation the shell started to the UI is loading,
  opens count the window as on the UI even though its URL can still read as
  the page it is leaving, and only the UI page finishing releases them. A load still unfinished after 15s (a navigation that failed
  before it committed never reports finishing) releases what it held, whose
  scripts then fall back to navigation, and stops holding later opens.
  Before that, a second file from a multi-file Finder open on a cold launch
  ran in the page being replaced and was lost. Bare activations never
  navigate away from an open doc.
- Dropping files on the window (Tauri's `DragDrop` window event) opens every
  markdown file (`.md`, `.markdown`) among them in the order dropped, the first one active, through
  `{files}`; with no markdown file, the first folder is shown in the explorer as
  `mdr <dir>` shows it; anything else is ignored (`drop_target`). A drop is a
  user gesture like a Finder open, so it grants access the same way (each
  path, through `/api/grant-access`); an `mdr://` link still never does. When
  the window first has to load the app, it loads the app root and the files
  follow through the hook, since a URL carries only one. The hook function
  carries `acceptsFiles: true`; a page older than the shell, without it, is
  sent the files one `{file}` at a time. While a drag is over the window, every
  `Enter` evals `__mdrDropHighlight(drag_highlight(paths))`, which follows
  `drop_target`: `"files"` when the drop would open markdown files (alone or
  with a folder), `"folder"` when it would show a folder, `null` when it
  would do nothing; `Leave` and `Drop` eval `__mdrDropHighlight(null)`. The
  page puts `data-drop-highlight` on `[data-doc-panel]` for files, and for a
  folder on `[data-sidebar-panel]` (the open Explorer or Outline view) or,
  collapsed, `[data-sidebar-rail]`: an inset outline and light tint over the
  whole surface. In focus mode the explorer is not mounted, so a folder drag
  lights nothing (the drop still works). If the page never hears
  the drag end, the next `pointerdown`, `keydown` or window `blur` clears it.
  Drags work on every platform; only the menu item is macOS. A path outside
  the server's trusted folders is not granted (`/api/grant-access` only
  grants inside them, for Finder opens too) and lands on the access-request
  state.
- The CLI side is described under "Desktop app hand-off" above. The MCP review
  callback sends `mdr://open?review=<id>`; the hook's `{review}` variant opens
  the session's files, and no filesystem grant is involved (the MCP handler
  grants server-side first).
- Finder "Open With" launches skip the CLI, so the shell POSTs
  `/api/grant-access` itself before navigating, but ONLY for `file://` opens
  (a real user gesture). `mdr://` links never auto-grant: any web page can fire
  one (the OS shows a one-time open-in-app confirm), so granting there would
  bypass restricted-mode consent. The CLI grants for its own links before
  sending them; a hostile or hand-typed link to an untrusted path lands on the
  SPA's access-denied tab state.
- Window lifecycle on macOS: closing the window hides it, a Dock click reopens
  it, Cmd-Q quits. Size, position and the maximized state are saved on quit
  and put back at launch (`tauri-plugin-window-state`, not visibility, so a
  window closed at quit still comes back). The window is built hidden, put
  where it was (the plugin's moves land on the main queue, so the check waits
  for them, `place_and_show`), checked by `fix_placement` (a window whose title bar no screen
  shows at least 100px of, say one saved on a monitor since unplugged, is
  fitted to the main screen and centered), and only then shown. The plugin's
  own check only wants one corner on a monitor.
- Menus (macOS, `build_app_menu`): app menu (About with copyright and a
  GitHub credit, Settings... `Cmd-,`), File (New Tab `Cmd-T`, Close Tab
  `Cmd-W`, Reopen Closed Tab `Shift-Cmd-T`, Open Folder… (no accelerator;
  evals `window.__mdrOpenFolder()` and shows the window), Show in Finder, Close Window
  `Shift-Cmd-W`), Edit, View (Toggle Explorer `Cmd-B`, Toggle Outline
  `Shift-Cmd-O`, Toggle Comments `Cmd-\`, Toggle Focus Mode `Cmd-.`, Actual
  Size `Cmd-0`, Zoom In `Cmd-=`, Zoom Out `Cmd--`, full screen), Go (Back
  `Cmd-[`, Forward `Cmd-]`, Previous / Next Tab `Ctrl-Shift-Tab` / `Ctrl-Tab`, Tab 1-8 and Last Tab `Cmd-1`-`Cmd-9`,
  Next / Previous Comment), Window, Help (Keyboard Shortcuts, md-redline on GitHub,
  Report an Issue, Release Notes; the links go through the same `open` as
  external links, the navigation rule unchanged). Items call the hooks in
  Desktop shell hooks (`menu_action` maps ids to them); with the window
  closed (hidden), all but Settings, Keyboard Shortcuts and Open Folder,
  which bring it back, do nothing. How keys reach them,
  measured in WKWebView: a menu key fires only when the page left the keydown
  unhandled; a page `preventDefault` suppresses it. Core's own keys (`Cmd-B`,
  `Shift-Cmd-O`, `Cmd-\`, `Cmd-.`, `Cmd-,`) are handled by the page
  everywhere except while the Mermaid fullscreen view is open, where the
  hooks do nothing too, so their accelerators change nothing the keys did.
  `Cmd-1`-`Cmd-9` and the zoom keys are the menu's (the Mermaid fullscreen
  view takes `Cmd-=` / `Cmd--` / `Cmd-0` first for its own zoom).
  `Cmd-[` / `Cmd-]` are the page's too, and it takes them everywhere, so the
  accelerators change nothing the keys did.
  `Ctrl-Tab` never reaches the menu, so the page key script reads it and the
  Go menu only shows it. Single-letter keys (`N`, `P`, `?`) are never
  accelerators: a menu key fires inside text fields. New Tab evals
  `window.__mdrNewTab()` and shows the window if
  closing the last tab hid it. Close Tab
  evals `window.__mdrCloseActiveTab()` and hides the window when it returns
  false or the hook is absent; Reopen Closed Tab evals
  `window.__mdrReopenClosedTab()` (a no-op when there is nothing to reopen)
  and shows the window again if closing the last tab hid it. The menu is
  installed in `setup`, after the first window is built: set on the builder,
  Reopen Closed Tab never showed, because Shift-Cmd-T is AppKit's Show Tab
  Bar shortcut and automatic window tabbing is only turned off when the first
  window is built. Settings and Keyboard Shortcuts also bring a hidden window
  back. On Windows and Linux there is no Dock to bring a hidden window back,
  so closing the window quits the app. `src-tauri/scripts/tab-keys.js` (an
  init script on every platform, tested in jsdom by `tab-keys.test.ts`) reads
  `Ctrl-Tab` / `Ctrl-Shift-Tab` everywhere and, on Windows and Linux, which
  have no app menu, maps Ctrl-T, Ctrl-W, Ctrl-Shift-T and Ctrl-1 to Ctrl-9 to
  the same hooks; Ctrl-W with no tab open does nothing. On every platform an
  init script sets `window.__mdrDesktop` and `window.__mdrDesktopVersion` (see
  Desktop shell hooks).
- Agent notifications (#244, `src-tauri/src/notify.rs`): core words them and
  the shell only delivers. About once a second the shell calls
  `window.__mdrTakeAgentNotifications` with whether its window has focus (no
  call stacks on one that has not answered) and posts what comes back through
  UNUserNotificationCenter, grouped by file or review (`threadIdentifier`),
  with the click target in `userInfo`, so a click still lands after a
  relaunch. A click opens that file at that thread, or the review, through
  `open_target` (`Target::Thread`, never a grant), which brings the window
  forward; on a launch the click itself caused, the thread goes through the
  open hook after the app root loads (as several dropped files do), since
  `?file=` cannot carry it. The delegate is set in `setup`, before launch
  finishes. Focus is checked again when the page answers and once more in
  the delegate's `willPresent` (the app frontmost): a reader back at the
  window gets nothing. Takes carry a generation: a late answer to one given
  up on (30s) changes nothing once a newer take is out. The permission check
  runs in an autorelease pool, on the shell's own polling thread. It asks for permission
  the first time the setting is seen on (the prompt at most once per launch,
  and again after the setting is switched off and on),
  re-reads it every 15s while on, and hands it to core. Only from a `.app` bundle: the center throws
  for a bare binary (`cargo run`), and in testing refused a bundle run from
  `/private/tmp` ("Failed to find or validate client"), so put test copies
  somewhere under the home folder.
  Measured in the app: a hidden window's page keeps running with its timers
  throttled to 2s, and after about four minutes hidden WebKit suspends it
  outright (no timers, fetches or SSE until the window shows again), which
  would stall detection. While the setting is on the shell sets
  `WKPreferences.inactiveSchedulingPolicy` to throttle instead, and back to
  suspend when it goes off. That setting is macOS 14+; on older systems the
  setting still shows and works while the window is open, and a closed
  window stops notifying after about four minutes. No Dock badge: open comments include
  old threads that need nothing. Windows and Linux never set
  `__mdrDesktopNotifications`, so the setting does not show there.
- Zoom: the shell owns it. Tauri's zoom hotkeys are a page script that calls
  a webview command the loopback page is not granted, so before the View
  menu `Cmd-=` / `Cmd--` / `Cmd-0` did nothing and the page stayed at
  DEFAULT_ZOOM (125%). Now Zoom In / Out step through `ZOOM_STEPS` (80% to
  200%), Actual Size returns to 125%, and the level is saved to `zoom` in the
  app config dir and applied when the window is built. The hotkeys script is
  on only on Windows, where WebView2 zooms natively.
- Overlay title bar (macOS): no native title strip; the traffic lights sit
  on the top row, centered at DEFAULT_ZOOM (125%). They stay at fixed window
  points while the page zooms, so the init script converts the room they need
  to CSS px at the current zoom: the shell calls its `__mdrShellZoom(z)` on
  every zoom change and every page load. Tauri cannot move the lights after
  the window is built (tao re-applies their position on every redraw), so the
  page frames itself around them: `--window-gutter` keeps the panels' gutter
  at 10pt on screen at every zoom (the lights stay as far inside the panel's
  edge), and `--window-gutter-top` grows past it until the 34px top rows
  center on the lights. Zoomed in, the rows are too tall to center there
  below a gutter, so the lights sit in their upper half (about 4pt above
  center at 150%, 13pt at 200%). The insets are computed from the gutter.
  It also sets the
  app's `--window-inset-left` hook for the open sidebar, the tab strip beside
  the collapsed rail, and focus mode, and `--window-rail-top` (from
  `--doc-strip-height`) so the collapsed rail starts level with the page,
  below the lights. While the sidebar opens from the rail
  (`data-sidebar-opening`), the strip keeps its inset for 150ms, until the
  widening panel has pushed it past the lights. It drops them in
  native full screen, and makes the top 44px drag the window (double-click
  zooms) outside interactive elements. The `window-drag` capability grants the
  loopback UI only start-dragging and toggle-maximize.
- External links (`<a target="_blank">` in rendered markdown) open in the
  system browser, not the webview. An injected init script turns an
  external-link click into a top-level navigation (a middle click, which sends
  only `auxclick`, and a modified click too, since the webview opens no new
  windows), and the window's
  `on_navigation` handler (`classify_navigation`) sends every http(s)/mailto/tel
  URL to `open` and cancels the in-webview load, except loopback on the one
  port the shell picked for its UI (`UI_PORT`, set before it navigates there);
  a link to another local service, such as a dev server on `localhost:3000`,
  would otherwise replace the app. Internal schemes (tauri://, about:blank,
  and Windows' http://tauri.localhost) are allowed through, and so, in debug
  builds under `tauri dev`, is the loading page on the CLI's dev server
  (`build.devUrl`, the same `is_bundled_page` check Retry makes), which loads
  before any UI port is picked. The main
  window is built in code (`build_main_window`), not declared in
  tauri.conf.json, because init scripts and nav handlers are builder-only.

The app has its own version, 1.0.0, tagged `app-v<version>`, separate from
the npm package. It needs md-redline 0.16.0 or later on Node.js 20 or later,
and macOS 11 or later (`minimumSystemVersion` in `tauri.conf.json`, the build
floor, not a tested range).

Release: `npm run app:release` (`src-tauri/scripts/release-app.sh`, tests in
`release-app.test.ts`) builds a signed, notarized, stapled universal dmg and
never runs in CI. Every mode builds with the Tauri CLI `package-lock.json`
pins, run directly from `node_modules/.bin/tauri` (refused when it is missing
or its `--version` differs from the lockfile; `npm ci` first), into
`dist-app/.build` (`CARGO_TARGET_DIR`, whatever the caller set), under a
`dist-app/.build.lock` directory held from before the build until the
verified app is copied into the run's stage; a second run while it exists
stops, and only the run that took it removes it. Modes: the default candidate
(clean tree, any commit, output in `dist-app/candidate/<short-sha>/`);
`--draft` (clean tree, HEAD must be on origin/main, npm must already carry the
minimum md-redline version, and the tag must not exist on
`dejuknow/md-redline`, checked through `gh api .../git/ref/tags/<tag>`, where
a 404 means absent and any other failure stops; uploads the dmg and `.sha256`
from the stage to a new draft `app-v<version>` release that is not marked
Latest, checks with `gh release view --json targetCommitish,isDraft` that it
is a draft on the captured commit, downloads both assets back and checks both
hashes, and only then writes `dist-app/md-redline-<version>-universal.dmg`
and its `.sha256`, the checksum first; a failed check writes neither and
prints how to inspect or remove the draft; `--notes <file>` sets the body, a
relative path read from the folder npm was run in, `INIT_CWD`); and
`--skip-notarize` (local signed build in `dist-app/local/`, never drafts, not
combinable with `--draft`). Credentials come from the env file at
`MDR_NOTARY_ENV` (default `~/.config/md-redline/notary.env`), read only when
`MDR_NOTARY_KEY_PATH`, `MDR_NOTARY_KEY_ID` and `MDR_NOTARY_ISSUER` are not
already all set in the environment;
`MDR_SIGN_IDENTITY` picks the Developer ID identity (default: the only one in
the keychain). The notary values are left unexported so other child processes do not
inherit them, and every inherited `APPLE_*` variable is unset at start; they
reach only the Tauri build (as `APPLE_SIGNING_IDENTITY` and its `APPLE_API_*`
variables, exported in the one subshell that runs it, never as arguments)
and `notarytool` (as arguments). The tests run git with no system or global
config, no hooks and a home inside the fixture, and the fake tools record
only the variables the tests check. The Rust tests give every shell they
start through `shell_command` an empty `HOME`, `ZDOTDIR`, `ENV` and
`BASH_ENV` (`sandbox_test_shell`), so the maintainer's startup files never
run. A
notarization that is not `Accepted`, a garbled reply or a failed staple leaves
no release-named dmg and uploads nothing. Order: merge the code, release to
npm, `npm run app:release -- --draft`, review the draft, publish it, then
switch the download links.

Commands: `npm run app:dev` (tauri dev), `npm run app:build` (release bundle),
`npx tauri build --debug` (fast bundle). Rust tests: `cargo test` in
`src-tauri/`. Icons were generated with `npx tauri icon` from
`public/favicon.svg` composited onto a red squircle. Nothing in CI builds the
app: `scripts/release.mjs` gates `npm publish` on every GitHub Actions check of
the commit, so an app job there would block npm releases on the app.

Dev-mode gotcha: when the shell has to start the server it runs the
globally-linked `mdr`, which picks prod vs dev solely by whether
`dist/server.js` exists. A stale `dist/` (e.g. left by `npm test`) makes
`npm run app:dev` silently boot the prod server with no HMR. Fix: `mdr
--stop`, then start `npm run dev` yourself before (or instead of) relying
on the shell's auto-start.

## Eval notes

- `eval/fixtures/` currently contains 25 cases.
- Results are written to `eval/results/<timestamp>_<agent>_<format>/`.
- Scoring weights: parsing 20% (markers handled per `markerMode`?), execution 40% (content changes address feedback?), integrity 20% (valid markdown, no malformed markers?), anchorIntegrity 20% (do surviving anchors still resolve?).
- `expected.json` takes an optional `markerMode`: `remove` (default, the original contract, marker deleted once addressed) or `resolve` (marker stays, gains a reply, gets `status: resolved`). Anchor drift only shows up under `resolve`, since a deleted marker takes its anchor with it.
- Agents: `claude-cli` (default, hand-written preamble, remove mode), plus `claude-cli-resolve` and `claude-cli-remove`, which drive the agent with the **shipped** `buildAddressCommentsPrompt` output in their respective modes. Prefer the shipped-prompt pair: they keep the real hand-off wording under test, so a regression in it shows up as a score drop rather than in someone's review session. `claude-cli`'s preamble is a frozen copy of the old contract ("the final file contains no comment markers") and is deliberately left that way as a baseline; it does not track the shipped prompt, which is how a defect in the remove-mode wording once reached a user unnoticed.
- Case selection: an agent adapter declares its own `markerMode`, and a case is
  scored only by an agent whose mode matches its own. A remove-mode case run by
  a resolve-mode agent fails every marker by construction, which is not a
  measurement; before this rule existed, running the resolve agent over the full
  set reported 79% overall with 15 cases failing purely for being asked the
  wrong question. `requiresAgent` is the narrower constraint, for a case that
  needs one SPECIFIC adapter rather than a mode: fixture 17 pins
  `claude-cli-remove` because `claude-cli` shares its mode but carries a frozen
  preamble that fails the case by design. Rules live in `eval/case-selection.ts`, along with `selectionProblems`, which `eval:dry` (and so CI) uses to reject a misspelled `markerMode` or an unknown `requiresAgent`: either would otherwise skip the case under every agent with only a log line (#105).
- Marker expectations: `markerMode` sets a case-wide default (`remove` or `resolve`), and a comment may override it with `expectedMarker`: `removed`, `resolved`, or `answered`. `answered` is for a QUESTION — the marker survives carrying a reply, with no status required — which is what lets a remove-mode fixture assert that a question was answered rather than deleted. See `eval/fixtures/17-question-comment`. A `skip` comment can set `leaveUntouched: true`: its marker must then come through with the status and replies it had, and it counts in `parsing`. Without it a skipped comment is not scored at all, so deleting or replying to a thread the agent should have left alone went unseen. It is opt-in because some cases accept either outcome (11 lets a resolved marker be removed). Add `markerUnchanged: true` next to it to also require the marker's JSON to come through equal to the input's (parsed, so whitespace and key order do not matter): `leaveUntouched` alone only sees status and reply count, so an agent that rewrote a decision's verdict, label or note, or dropped its `decision` or `decided` object, would still pass.
- Limit worth knowing before writing a question fixture: `contentHints` and `contentAssertions` run against `cleanMarkdown`, which strips markers entirely, so reply text is never in the string they see. No content assertion can check WHAT an agent answered, only the `parsing` dimension can check THAT it answered. A `shouldContain` naming prose next to a question therefore guards against the agent rewriting the document it was only asked about; it says nothing about the answer. Since parsing carries a weight of 0.2 and is averaged across a case's comments, an agent that ignores one question in a two-comment file still scores around 0.9 overall: read the per-comment `details` lines, not just the number.
- `anchorIntegrity` scores each surviving marker: 1 for an anchor that still resolves, 0.5 where only position recovery saved it (the agent rewrote the anchored text without updating the marker), 0 for a detached anchor. Resolved comments are included. Half credit is deliberate: recovery is the app's safety net, not the agent doing its job.
- `21-answered-thread-followup-resolve` covers the batch prompt's rule for threads that were sent in an earlier round: a comment the agent already replied to, with no later reviewer reply, must be left exactly as it is, and one the reviewer replied to after the agent's last reply must be addressed. The answered thread is `leaveUntouched`, so a duplicate reply on it now fails `parsing`; the reviewer's follow-up is checked through the resolved status and the edit. It pins `claude-cli-resolve`, the adapter that drives the shipped prompt.
- `02-mixed-statuses` asks for specific rate limits, so the document carries them in a Plan Limits table (#167). Without it, careful runs rewrote the paragraph with TBD values and kept the thread open asking for the numbers, which the case scored as a failure (about one run in three), while runs that invented limits passed. With the table both the old and the new prompt pass 6 of 6.
- `22-resolved-left-alone` (remove mode) and `23-resolved-left-alone-resolve` (resolve mode) cover the prompt's rule that a resolved marker is finished (#167): one open comment to address, and a resolved thread whose latest reply is the reviewer's, asking for something the text still lacks. The resolved marker is `leaveUntouched` and its passage must not change. Their per-case prompt is "Address the review comments in this file." on purpose: the usual "all open review comments" would itself supply the instruction under test. Before the rule, agents replied to the resolved thread in 3 of 3 remove-mode runs and 2 of 3 resolve-mode runs.
- `24-sent-decisions` (remove mode) and `25-sent-decisions-resolve` (resolve mode, pinned to `claude-cli-resolve`) cover Focus decks in a file the agent is asked to review: two resolved `decided` threads, one pending `decision` marker holding a draft verdict, and an open Discuss thread whose last reply is the reader's, asking for a change. The three decision markers are `leaveUntouched` with `markerUnchanged`, so a changed verdict, label or note, a stripped `decision`, or a reply on them fails `parsing`; the Discuss thread is addressed like any other comment (the edit it asks for, then removed or resolved by mode). It guards the address-comments prompt's rule about `decision` objects and `decided` threads. A pair is needed because the marker contract differs by mode. The per-case prompt is the neutral "Address the review comments in this file." for the same reason as 22 and 23.
- `16-restructuring-rewrite` is the regression case for that failure — raw notes with anchors quoting them verbatim, and comments that can only be addressed by rewriting those quotes into decisions.

## Release notes

When generating release notes, follow the format and rules in
`scripts/RELEASE_NOTES_TEMPLATE.md`. Gather context from `git log` between
the previous tag and HEAD, then write notes matching the established pattern.

## Documentation policy

- Update `docs/guide.md` first when product behavior changes, and `README.md` too if it touches install, agent setup, the review table or permissions.
- Keep this file as the single source of agent-facing docs. CLAUDE.md has only Claude-specific skill routing.
- Do not duplicate content between AGENTS.md and CLAUDE.md.

## Known issue

1. Saving markdown files (`.md`, `.markdown`) inside the project can still trigger Vite reloads even though `watch.ignored` skips them.
