import { HandOffButton } from './HandOffButton';
import { Tooltip } from './Tooltip';
import { getPrimaryModifierLabel } from '../lib/platform';
import type { FormatCommand, FormatState } from '../editor/blockCommands';
import { BLOCK_LABEL, BlockPickerMenu } from './BlockPickerMenu';
import { useState } from 'react';
import type { ViewMode } from './Toolbar';

interface Props {
  // View mode
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;

  // Search
  searchActive: boolean;
  onSearch: () => void;

  // Handoff
  commentCounts: Map<string, number>;
  activeFilePath: string | null;
  onCopyAgentPrompt?: (filePaths: string[]) => void;

  // Diff
  hasDiffSnapshot: boolean;
  diffEnabled: boolean;
  diffPending?: boolean;
  diffChunkCount: number;
  referenceLabel?: string;
  onDiffToggle: () => void;
  onDiffPrev: () => void;
  onDiffNext: () => void;
  onMarkReviewed: () => void;

  // Copy document (clean markdown, no comment markers — works in both views)
  onCopyDocument: () => void;
  copyFeedback: boolean;

  /** Middle slot: the section breadcrumb (rendered view only). */
  breadcrumb?: React.ReactNode;
  /** Rail controls (density toggle + open count), shown while the rail is. */
  railControls?: React.ReactNode;
  /** Live-edit mode toggle. Only meaningful (and pressed) in the rendered view. */
  liveEdit?: boolean;
  /** Present when the pencil should render at all. It stays mounted in both
   *  views and is disabled (with a reason) in the raw view so the toolbar
   *  never reflows on a view switch. */
  onLiveEditToggle?: () => void;
  /** Reason the pencil is disabled, or undefined when it is enabled. */
  liveEditDisabledReason?: string;
  /** While editing: what is on at the caret, for the toolbar's edit cluster
   *  (block dropdown and inline buttons). Null hides the cluster. */
  editFormat?: FormatState | null;
  onEditFormat?: (cmd: FormatCommand) => void;
}

const toggleClass = (active: boolean) =>
  `p-1 rounded transition-colors ${
    active
      ? 'text-primary-text bg-primary-bg'
      : 'text-content-muted hover:text-content-secondary hover:bg-tint'
  }`;

// The Read | Edit control. The Edit segment fills in the pen's red when it
// is on, so the mode reads at a glance; Read fills neutral.
const segmentClass = (active: boolean, isEdit: boolean) =>
  `text-xs font-medium px-2.5 py-1 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
    active
      ? isEdit
        ? 'bg-primary text-on-primary'
        : 'bg-tint text-content'
      : 'text-content-muted hover:text-content-secondary hover:bg-tint'
  }`;

const actionClass =
  'text-[11px] rounded px-2 py-0.5 transition-colors text-content-secondary hover:text-content hover:bg-tint';

/**
 * Single panel toolbar shared by raw and rendered views. Hosts every
 * cross-view document action — view mode, diff overlay (+ navigation /
 * mark reviewed), search, copy, and handoff. Lifting these up here
 * eliminates the previous "two levels of toolbar icons" (TabBar right side
 * + per-view secondary toolbar).
 *
 * Layout:
 *   LEFT  — display state ("how am I looking at this document"):
 *           view mode → diff toggle → prev/next → mark reviewed
 *   RIGHT — actions ("what do I do with this document"):
 *           search → copy → handoff (primary CTA, far right)
 */
export function PanelToolbar({
  viewMode,
  onViewModeChange,
  searchActive,
  onSearch,
  commentCounts,
  activeFilePath,
  onCopyAgentPrompt,
  hasDiffSnapshot,
  diffEnabled,
  diffPending,
  diffChunkCount,
  referenceLabel,
  onDiffToggle,
  onDiffPrev,
  onDiffNext,
  onMarkReviewed,
  onCopyDocument,
  copyFeedback,
  breadcrumb,
  railControls,
  liveEdit = false,
  onLiveEditToggle,
  liveEditDisabledReason,
  editFormat = null,
  onEditFormat,
}: Props) {
  const modLabel = getPrimaryModifierLabel();
  const isRaw = viewMode === 'raw';
  const liveEditPressed = liveEdit && !isRaw;
  // The raw view always wins over an upstream disabled reason (e.g. "hand
  // off first") so the tooltip explains the one thing the user can act on:
  // switch views.
  const liveEditReason = isRaw ? 'Switch to the rendered view to edit' : liveEditDisabledReason;

  // Centralize tooltip strings so each one is declared once and shared
  // between the Tooltip wrapper, the native `title` (kept for accessibility
  // and e2e selectors), and the aria-label.
  const viewModeLabel = isRaw ? 'Switch to rendered view' : 'View raw markdown';
  const diffLabel = !hasDiffSnapshot
    ? 'Show diff. Available after a handoff, or once an agent saves a copy before editing.'
    : diffEnabled
      ? 'Hide diff'
      : 'Show diff';
  const searchLabel = `Find in document (${modLabel}+F)`;
  const copyLabel = copyFeedback ? 'Copied!' : 'Copy document (comment markers stripped)';

  return (
    <div className="raw-toolbar" data-testid="panel-toolbar">
      {/* LEFT: display state — view mode → diff toggle → prev/next → clear */}
      <div className="raw-toolbar-left">
        {onLiveEditToggle && (
          <Tooltip text={liveEditReason ?? `${liveEdit ? 'Stop editing' : 'Edit document'} (${modLabel}+Shift+E)`}>
            {/* A labelled two-state control rather than an icon: the editor
                draws the document exactly like the rendered view, so the
                control is what says which mode is on. The Edit segment is
                the toggle in both states (clicking it while editing stops). */}
            <div
              className="inline-flex rounded-md border border-border-subtle overflow-hidden"
              role="group"
              aria-label="Document mode"
            >
              <button
                type="button"
                data-testid="read-mode-segment"
                className={segmentClass(!liveEditPressed, false)}
                onClick={() => liveEditPressed && onLiveEditToggle()}
                disabled={Boolean(liveEditReason)}
                aria-pressed={!liveEditPressed}
              >
                Read
              </button>
              <button
                type="button"
                data-testid="live-edit-toggle"
                className={segmentClass(liveEditPressed, true)}
                onClick={onLiveEditToggle}
                disabled={Boolean(liveEditReason)}
                aria-pressed={liveEditPressed}
                aria-label={liveEdit ? 'Stop editing' : 'Edit document'}
                title={liveEditReason ?? (liveEdit ? 'Stop editing' : 'Edit document')}
              >
                Edit
              </button>
            </div>
          </Tooltip>
        )}
        {liveEdit && editFormat && onEditFormat && (
          <EditCluster format={editFormat} run={onEditFormat} modLabel={modLabel} />
        )}
        {/* View mode toggle */}
        <Tooltip text={viewModeLabel}>
          <button
            type="button"
            className={toggleClass(isRaw)}
            onClick={() => onViewModeChange(isRaw ? 'rendered' : 'raw')}
            aria-label={viewModeLabel}
            title={viewModeLabel}
          >
            <svg
              className="w-3.5 h-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M17.25 6.75L22.5 12l-5.25 5.25m-10.5 0L1.5 12l5.25-5.25m7.5-3l-4.5 16.5"
              />
            </svg>
          </button>
        </Tooltip>

        {/* Diff toggle — always visible. Disabled (with explanatory tooltip)
            until a snapshot exists, so users discover the diff feature even
            on a fresh file and learn the path to enable it. */}
        <Tooltip text={diffLabel}>
          <button
            type="button"
            data-testid="diff-toggle"
            disabled={!hasDiffSnapshot}
            className={`${toggleClass(diffEnabled && diffChunkCount > 0)} flex items-center gap-1 relative disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent`}
            onClick={onDiffToggle}
            aria-label={diffLabel}
            title={diffLabel}
          >
            <svg
              className="w-3.5 h-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M7.5 21L3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5"
              />
            </svg>
            {diffChunkCount > 0 && (
              <span className="text-[10px] tabular-nums">{diffChunkCount}</span>
            )}
            {diffPending && !diffEnabled && (
              <span className="absolute -top-1 -right-1 h-2 w-2 rounded-full bg-primary animate-pulse" />
            )}
          </button>
        </Tooltip>

        {referenceLabel && (
          <span
            className="text-[11px] text-content-muted ml-1 whitespace-nowrap"
            data-testid="diff-reference-label"
          >
            {referenceLabel}
          </span>
        )}

        {/* Diff prev/next chevrons */}
        {hasDiffSnapshot && diffEnabled && diffChunkCount > 0 && (
          <div className="flex items-center gap-0.5 ml-1">
            <Tooltip text="Previous change">
              <button
                type="button"
                className="p-0.5 rounded text-content-muted hover:text-content-secondary hover:bg-tint transition-colors"
                onClick={onDiffPrev}
                aria-label="Previous change"
                title="Previous change"
              >
                <svg
                  className="w-3 h-3"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2.5}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M4.5 15.75l7.5-7.5 7.5 7.5"
                  />
                </svg>
              </button>
            </Tooltip>
            <Tooltip text="Next change">
              <button
                type="button"
                className="p-0.5 rounded text-content-muted hover:text-content-secondary hover:bg-tint transition-colors"
                onClick={onDiffNext}
                aria-label="Next change"
                title="Next change"
              >
                <svg
                  className="w-3 h-3"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2.5}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M19.5 8.25l-7.5 7.5-7.5-7.5"
                  />
                </svg>
              </button>
            </Tooltip>
          </div>
        )}

        {/* Mark reviewed: advances the diff reference to the current version.
            Shown only when there are changes to review. */}
        {diffChunkCount > 0 && (
          <button
            type="button"
            className={actionClass}
            onClick={onMarkReviewed}
            title="Mark reviewed"
          >
            Mark reviewed
          </button>
        )}
      </div>

      {/* MIDDLE: section breadcrumb, centered in the otherwise dead space */}
      <div className="flex-1 min-w-0 flex justify-center px-3 overflow-hidden">{breadcrumb}</div>

      {/* RIGHT: actions — rail controls → search → copy → handoff (primary CTA, far right) */}
      <div className="raw-toolbar-right">
        {railControls}
        {/* Search */}
        <Tooltip text={searchLabel}>
          <button
            type="button"
            className={toggleClass(searchActive)}
            onClick={onSearch}
            aria-label={searchLabel}
            title={searchLabel}
          >
            <svg
              className="w-3.5 h-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <circle cx="11" cy="11" r="8" />
              <path strokeLinecap="round" d="m21 21-4.35-4.35" />
            </svg>
          </button>
        </Tooltip>

        {/* Copy clean markdown (no comment markers) — available in both views.
            Markers are agent metadata that nobody wants in the clipboard, so
            "copy" is always equivalent to the old "copy without comments". */}
        <Tooltip text={copyLabel}>
          <button
            type="button"
            data-testid="copy-button"
            className={toggleClass(false)}
            onClick={onCopyDocument}
            aria-label="Copy document without comment markers"
            title={copyLabel}
          >
            {copyFeedback ? (
              <svg
                className="w-3.5 h-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
              </svg>
            ) : (
              <svg
                className="w-3.5 h-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9.75a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184"
                />
              </svg>
            )}
          </button>
        </Tooltip>

        {/* Handoff (primary CTA — anchors the far right). Always visible
            when a file is open; disabled until the ACTIVE tab has a sendable
            comment (the button owns that logic — scope follows the active tab,
            not all open tabs), so the path to "send this to an agent" is
            always discoverable. A hairline divider separates it from the
            utility icons so it reads as the terminal action, not another
            utility. */}
        {onCopyAgentPrompt && activeFilePath && (
          <>
            <div className="w-px h-4 bg-border" aria-hidden="true" />
            <HandOffButton
              activeFilePath={activeFilePath}
              commentCounts={commentCounts}
              onCopyAgentPrompt={onCopyAgentPrompt}
            />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The toolbar's edit cluster: a block dropdown live to the caret's line and
 * the inline buttons. Same commands as the selection pill; here they are
 * always in one place and work from a caret with no selection (inline
 * commands then wrap the word at the caret). Every control prevents
 * mousedown focus so the editor keeps its caret and selection.
 */
function EditCluster({
  format,
  run,
  modLabel,
}: {
  format: FormatState;
  run: (cmd: FormatCommand) => void;
  modLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const keep = (e: React.SyntheticEvent) => e.preventDefault();
  const tool = (on: boolean) =>
    `px-1.5 py-0.5 rounded text-xs transition-colors ${
      on ? 'bg-primary-bg text-primary-text' : 'text-content-secondary hover:text-content hover:bg-tint'
    }`;
  const fire = (cmd: FormatCommand) => {
    setOpen(false);
    run(cmd);
  };
  return (
    <div className="flex items-center gap-0.5 pl-2 ml-1 border-l border-border-subtle" data-testid="edit-cluster">
      <div className="relative">
        <button
          type="button"
          data-testid="toolbar-block-picker"
          onMouseDown={keep}
          onClick={() => setOpen((v) => !v)}
          onBlur={() => setOpen(false)}
          aria-haspopup="menu"
          aria-expanded={open}
          title="Block type"
          className={`${tool(false)} font-medium whitespace-nowrap`}
        >
          {BLOCK_LABEL[format.block]} <span className="text-[9px] text-content-muted">&#9660;</span>
        </button>
        {open && (
          <BlockPickerMenu current={format.block} onPick={fire} className="absolute left-0 top-full mt-1" />
        )}
      </div>
      <button type="button" onMouseDown={keep} onClick={() => fire('bold')} aria-label="Bold" aria-pressed={format.bold} title={`Bold (${modLabel}+B)`} className={`${tool(format.bold)} font-bold`}>
        B
      </button>
      <button type="button" onMouseDown={keep} onClick={() => fire('italic')} aria-label="Italic" aria-pressed={format.italic} title={`Italic (${modLabel}+I)`} className={`${tool(format.italic)} italic font-serif`}>
        I
      </button>
      <button type="button" onMouseDown={keep} onClick={() => fire('strike')} aria-label="Strikethrough" aria-pressed={format.strike} title={`Strikethrough (${modLabel}+Shift+X)`} className={`${tool(format.strike)} line-through`}>
        S
      </button>
      <button type="button" onMouseDown={keep} onClick={() => fire('code')} aria-label="Code" aria-pressed={format.code} title={`Code (${modLabel}+E)`} className={`${tool(format.code)} font-mono text-[11px]`}>
        &lt;/&gt;
      </button>
      <button type="button" onMouseDown={keep} onClick={() => fire('link')} aria-label={format.link ? 'Edit link' : 'Link'} aria-pressed={format.link} title={`Link (${modLabel}+Shift+K)`} className={tool(format.link)}>
        <svg className="w-3.5 h-3.5" aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M10 13a5 5 0 007.5.5l3-3a5 5 0 00-7-7l-1.7 1.7M14 11a5 5 0 00-7.5-.5l-3 3a5 5 0 007 7l1.7-1.7" />
        </svg>
      </button>
    </div>
  );
}
