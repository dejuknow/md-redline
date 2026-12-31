import { useEffect } from 'react';
import { isDesktopApp } from '../lib/desktop';
import { isApplePlatform } from '../lib/platform';
import { StyledShortcut } from '../lib/shortcut-label';

interface Props {
  open: boolean;
  onClose: () => void;
  resolveEnabled: boolean;
}

const mod = isApplePlatform() ? '\u2318' : 'Ctrl+';
const shift = isApplePlatform() ? '\u21e7' : 'Shift+';
// Ctrl+Alt+Shift off the Mac, in the order the command palette shows it.
const modAltShift = isApplePlatform() ? '\u2325\u2318\u21e7' : 'Ctrl+Alt+Shift+';
const goBack = isApplePlatform() ? '\u2318[' : 'Alt+\u2190';
const goForward = isApplePlatform() ? '\u2318]' : 'Alt+\u2192';
const ctrl = isApplePlatform() ? '\u2303' : 'Ctrl+';
const ctrlTab = isApplePlatform() ? '\u2303\u21e5' : 'Ctrl+Tab';
const ctrlShiftTab = isApplePlatform() ? '\u2303\u21e7\u21e5' : 'Ctrl+Shift+Tab';

interface Shortcut {
  keys: string;
  label: string;
  condition?: string;
}

interface Section {
  title: string;
  shortcuts: Shortcut[];
  /** One-line clarification shown under the section's rows, no key chip. */
  note?: string;
  /** Listed only inside the desktop app, which binds keys browsers keep for their own tabs. */
  desktopOnly?: boolean;
  /** Listed only inside the macOS desktop app, whose menus carry these keys. */
  macDesktopOnly?: boolean;
}

const sections: Section[] = [
  {
    title: 'Navigation',
    shortcuts: [
      { keys: 'N / J', label: 'Next comment' },
      { keys: 'P / K', label: 'Previous comment' },
      { keys: goBack, label: 'Go back (or the mouse Back button)' },
      { keys: goForward, label: 'Go forward (or the mouse Forward button)' },
      { keys: `${mod}F`, label: 'Find in document' },
      { keys: `${ctrl}G`, label: 'Go to line' },
      { keys: `${mod}K`, label: 'Command palette' },
      { keys: `${mod}${shift}[`, label: 'Previous tab' },
      { keys: `${mod}${shift}]`, label: 'Next tab' },
      { keys: `${modAltShift}[`, label: 'Move tab left' },
      { keys: `${modAltShift}]`, label: 'Move tab right' },
    ],
  },
  {
    title: 'Tabs',
    desktopOnly: true,
    shortcuts: [
      { keys: `${mod}T`, label: 'New tab' },
      { keys: `${mod}W`, label: 'Close tab' },
      { keys: `${mod}${shift}T`, label: 'Reopen closed tab' },
      { keys: ctrlTab, label: 'Show next tab' },
      { keys: ctrlShiftTab, label: 'Show previous tab' },
      { keys: `${mod}1-8`, label: 'Go to tab by position' },
      { keys: `${mod}9`, label: 'Go to last tab' },
    ],
  },
  {
    title: 'Zoom',
    macDesktopOnly: true,
    shortcuts: [
      { keys: `${mod}=`, label: 'Zoom in' },
      { keys: `${mod}-`, label: 'Zoom out' },
      { keys: `${mod}0`, label: 'Actual size' },
    ],
  },
  {
    title: 'Comments',
    shortcuts: [
      { keys: `${mod}Enter`, label: 'Start commenting on selection' },
      { keys: `${mod}${shift}M`, label: 'Lock selection for commenting' },
      { keys: `${mod}${shift}Enter`, label: 'Send just this comment (in a review)' },
      { keys: 'D', label: 'Delete active comment' },
      { keys: `${mod}Z`, label: 'Undo delete, draft discard or diff reset' },
      { keys: 'A / X', label: 'Resolve active comment', condition: 'resolve' },
      { keys: 'U', label: 'Reopen active comment' },
    ],
    note: 'While a deck is open, D, A, X act on the card, not the comment.',
  },
  {
    title: 'Critique',
    shortcuts: [
      { keys: '1 to 4', label: 'Pick an option' },
      { keys: 'W', label: 'Write my own answer' },
      { keys: 'A', label: 'Ask before deciding' },
      { keys: 'S', label: 'Decide later' },
      { keys: 'N / J', label: 'Next decision' },
      { keys: 'P / K', label: 'Previous decision' },
      { keys: 'O', label: 'Full document' },
      { keys: 'Esc', label: 'Close full document' },
      { keys: `${mod}Enter`, label: 'Save and advance (in the note)' },
      { keys: `${mod}.`, label: 'Open or leave the critique' },
    ],
    note: 'Press the key of the chosen answer again to clear it.',
  },
  {
    title: 'View',
    shortcuts: [
      { keys: `${mod}\\`, label: 'Toggle comments rail' },
      { keys: `${mod}B`, label: 'Toggle file explorer sidebar' },
      { keys: `${mod}${shift}O`, label: 'Toggle document outline sidebar' },
      { keys: `${mod}.`, label: 'Toggle focus mode' },
    ],
  },
  {
    title: 'Editing',
    shortcuts: [
      { keys: `${mod}${shift}E`, label: 'Edit or read the document' },
      { keys: `${mod}${shift}0`, label: 'Text (in the editor)' },
      { keys: `${mod}${shift}1-6`, label: 'Heading 1 to 6' },
      { keys: `${mod}${shift}7`, label: 'Numbered list' },
      { keys: `${mod}${shift}8`, label: 'Bulleted list' },
      { keys: `${mod}${shift}9`, label: 'Task list' },
      { keys: `${mod}${shift}'`, label: 'Quote' },
      { keys: isApplePlatform() ? '\u2325\u2318C' : 'Ctrl+Alt+C', label: 'Code block' },
      { keys: `${mod}B`, label: 'Bold (editor focused)' },
      { keys: `${mod}I`, label: 'Italic' },
      { keys: `${mod}${shift}X`, label: 'Strikethrough' },
      { keys: `${mod}E`, label: 'Code' },
      { keys: `${mod}${shift}K`, label: 'Link' },
      { keys: `${mod}${shift}M`, label: 'Comment on the selection or sentence' },
      { keys: 'Tab / Enter', label: 'Next cell / row below (in a table)' },
      { keys: '/', label: 'Block picker (on an empty line)' },
    ],
  },
  {
    title: 'File',
    shortcuts: [
      { keys: `${mod}O`, label: 'Open file' },
      {
        keys: isApplePlatform() ? '\u21e7\u232b' : 'Shift+Delete',
        label: 'Remove a recent file (in Open file)',
      },
      { keys: `${mod},`, label: 'Open settings' },
      { keys: '?', label: 'This help panel' },
    ],
  },
];

export function KeyboardShortcutsPanel({ open, onClose, resolveEnabled }: Props) {
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, onClose]);

  if (!open) return null;
  const desktopApp = isDesktopApp();

  return (
    <div
      // Tells an open menu (useDismiss) that Escape is this panel's.
      data-overlay
      className="fixed inset-0 z-[100] flex items-center justify-center"
      onClick={onClose}
    >
      <div className="absolute inset-0 bg-black/40 overlay-backdrop-enter" />
      <div
        className="relative w-full max-w-lg bg-surface-raised rounded-xl shadow-2xl border border-border overflow-hidden overlay-panel-enter"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-border">
          <h2 className="text-sm font-semibold text-content">Keyboard Shortcuts</h2>
          <button
            onClick={onClose}
            className="text-content-muted hover:text-content transition-colors"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 max-h-[70vh] overflow-y-auto space-y-5">
          {sections.map((section) => {
            if (section.desktopOnly && !desktopApp) return null;
            if (section.macDesktopOnly && !(desktopApp && isApplePlatform())) return null;
            const visibleShortcuts = section.shortcuts.filter(
              (s) => !s.condition || (s.condition === 'resolve' && resolveEnabled),
            );
            if (visibleShortcuts.length === 0) return null;

            return (
              <div key={section.title}>
                <h3 className="text-[10px] font-semibold text-content-muted uppercase tracking-wider mb-2">
                  {section.title}
                </h3>
                <div className="space-y-1">
                  {visibleShortcuts.map((shortcut) => (
                    <div key={shortcut.keys} className="flex items-center justify-between py-1.5">
                      <span className="text-sm text-content">{shortcut.label}</span>
                      <kbd className="text-[11px] px-2 py-0.5 rounded border border-border-subtle text-content-muted bg-surface font-mono min-w-[2rem] text-center">
                        <StyledShortcut text={shortcut.keys} />
                      </kbd>
                    </div>
                  ))}
                </div>
                {section.note && (
                  <p className="mt-1.5 text-[11px] text-content-muted">{section.note}</p>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
