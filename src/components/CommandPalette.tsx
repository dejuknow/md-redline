import { useState, useEffect, useRef, useCallback } from 'react';
import { StyledShortcut } from '../lib/shortcut-label';

export interface Command {
  id: string;
  label: string;
  shortcut?: string;
  section: string;
  onExecute: () => void;
  /** Choosing the command puts this in the input, keeping the palette open,
   *  instead of running onExecute ("Go to line…" fills `:`). */
  fillQuery?: string;
}

/** A `:N` query: the line it names, or null for `:` with no usable number. */
function parseLineQuery(query: string): number | null {
  const match = /^:\s*(\d+)\s*$/.exec(query);
  if (!match) return null;
  const line = Number(match[1]);
  return Number.isSafeInteger(line) && line >= 1 ? line : null;
}

/** Focuses the input with the caret after its text: WebKit otherwise puts it
 *  before a prefilled `:`, so typing 80 gives `80:`. */
function focusAtEnd(input: HTMLInputElement | null) {
  if (!input) return;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

interface Props {
  commands: Command[];
  open: boolean;
  onClose: () => void;
  /** Turns a query starting with `:` into a jump to that line of the
   *  document, `total` lines long. Without it, `:` is ordinary text. */
  goToLine?: { total: number; onGo: (line: number) => void } | null;
  /** What the input holds on open, and again whenever `token` changes while
   *  open (Ctrl+G with the palette already up). */
  queryRequest?: { text: string; token: number };
}

export function CommandPalette({ commands, open, onClose, goToLine, queryRequest }: Props) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isKeyboardNav, setIsKeyboardNav] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const lineMode = !!goToLine && query.startsWith(':');
  const requestedLine = lineMode ? parseLineQuery(query) : null;
  const lineReachable =
    goToLine != null && requestedLine !== null && requestedLine <= goToLine.total;
  let lineRowText = '';
  if (goToLine && lineMode) {
    if (requestedLine === null) lineRowText = `Type a line number (1–${goToLine.total})`;
    else if (!lineReachable)
      lineRowText = `Line ${requestedLine} is past the end (${goToLine.total} lines)`;
    else lineRowText = `Go to line ${requestedLine} of ${goToLine.total}`;
  }

  // Filter commands by fuzzy match
  const filtered = lineMode
    ? []
    : query
      ? commands.filter((c) => {
          const q = query.toLowerCase();
          return c.label.toLowerCase().includes(q) || c.section.toLowerCase().includes(q);
        })
      : commands;

  // Group by section
  const sections = new Map<string, Command[]>();
  for (const cmd of filtered) {
    const list = sections.get(cmd.section) || [];
    list.push(cmd);
    sections.set(cmd.section, list);
  }

  // Flat list for keyboard navigation — must match visual (grouped) render order
  const flatList = Array.from(sections.values()).flat();

  // Reset on open, to the requested query if there is one. A new request
  // while open replaces whatever was typed.
  const requestedText = queryRequest?.text ?? '';
  const requestToken = queryRequest?.token;
  useEffect(() => {
    if (open) {
      setQuery(requestedText);
      setSelectedIndex(0);
      requestAnimationFrame(() => focusAtEnd(inputRef.current));
    }
    // The text is read when the token changes, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, requestToken]);

  // Close on Escape even if focus has not settled on the input yet.
  useEffect(() => {
    if (!open) return;

    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };

    document.addEventListener('keydown', handleDocumentKeyDown);
    return () => document.removeEventListener('keydown', handleDocumentKeyDown);
  }, [open, onClose]);

  // Clamp selected index
  useEffect(() => {
    if (selectedIndex >= flatList.length) {
      setSelectedIndex(Math.max(0, flatList.length - 1));
    }
  }, [flatList.length, selectedIndex]);

  // Scroll selected item into view
  useEffect(() => {
    if (!listRef.current) return;
    const selected = listRef.current.querySelector('[data-selected="true"]');
    selected?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  const execute = useCallback(
    (cmd: Command) => {
      if (cmd.fillQuery !== undefined) {
        setQuery(cmd.fillQuery);
        setSelectedIndex(0);
        requestAnimationFrame(() => focusAtEnd(inputRef.current));
        return;
      }
      onClose();
      // Defer execution so the palette closes first
      requestAnimationFrame(() => cmd.onExecute());
    },
    [onClose],
  );

  const goToRequestedLine = () => {
    if (!goToLine || !lineReachable || requestedLine === null) return;
    const { onGo } = goToLine;
    onClose();
    requestAnimationFrame(() => onGo(requestedLine));
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (lineMode) {
      if (e.key === 'Enter') {
        e.preventDefault();
        goToRequestedLine();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        return;
      }
    }
    if (e.key === 'ArrowDown' || (e.key === 'j' && e.ctrlKey)) {
      e.preventDefault();
      setIsKeyboardNav(true);
      setSelectedIndex((i) => (i + 1) % flatList.length);
    } else if (e.key === 'ArrowUp' || (e.key === 'k' && e.ctrlKey)) {
      e.preventDefault();
      setIsKeyboardNav(true);
      setSelectedIndex((i) => (i - 1 + flatList.length) % flatList.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (flatList[selectedIndex]) {
        execute(flatList[selectedIndex]);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  if (!open) return null;

  return (
    <div
      // Tells an open menu (useDismiss) that Escape is the palette's.
      data-overlay
      className="fixed inset-0 z-[100] flex items-start justify-center pt-[15vh]"
      onClick={onClose}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/40 overlay-backdrop-enter" />

      {/* Palette */}
      <div
        className="relative w-full max-w-lg bg-surface-raised rounded-xl shadow-2xl border border-border overflow-hidden overlay-panel-enter"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Search input */}
        <div className="flex items-center px-4 border-b border-border">
          <svg
            className="w-4 h-4 text-content-muted shrink-0"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"
            />
          </svg>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder="Type a command..."
            className="flex-1 px-3 py-3 text-sm bg-transparent text-content focus:outline-none placeholder:text-content-muted"
          />
          <kbd className="text-[10px] px-1.5 py-0.5 rounded border border-border-subtle text-content-muted bg-surface">
            esc
          </kbd>
        </div>

        {/* Command list */}
        <div ref={listRef} className="max-h-72 overflow-y-auto py-1">
          {lineMode && (
            <button
              data-go-to-line
              data-selected={lineReachable}
              disabled={!lineReachable}
              onClick={goToRequestedLine}
              className={`w-full text-left px-4 py-2 flex items-center justify-between text-sm transition-colors ${
                lineReachable ? 'bg-primary-bg text-primary-text' : 'text-content-muted'
              }`}
            >
              <span>{lineRowText}</span>
            </button>
          )}
          {!lineMode && flatList.length === 0 && (
            <div className="px-4 py-6 text-center text-sm text-content-muted">
              No matching commands
            </div>
          )}
          {Array.from(sections.entries()).map(([section, cmds]) => (
            <div key={section}>
              <div className="px-4 pt-2 pb-1 text-[10px] font-semibold text-content-muted uppercase tracking-wider">
                {section}
              </div>
              {cmds.map((cmd) => {
                const globalIdx = flatList.indexOf(cmd);
                const isSelected = globalIdx === selectedIndex;
                return (
                  <button
                    key={cmd.id}
                    data-selected={isSelected}
                    onClick={() => execute(cmd)}
                    onMouseMove={() => {
                      if (isKeyboardNav) setIsKeyboardNav(false);
                      else setSelectedIndex(globalIdx);
                    }}
                    className={`w-full text-left px-4 py-2 flex items-center justify-between text-sm transition-colors ${
                      isSelected ? 'bg-primary-bg text-primary-text' : 'text-content hover:bg-tint'
                    }`}
                  >
                    <span>{cmd.label}</span>
                    {cmd.shortcut && (
                      <kbd
                        className={`text-[10px] px-1.5 py-0.5 rounded border font-mono ${
                          isSelected
                            ? 'border-primary-border text-primary-text'
                            : 'border-border-subtle text-content-muted bg-surface'
                        }`}
                      >
                        <StyledShortcut text={cmd.shortcut} />
                      </kbd>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
