import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { BlockKind, FormatCommand } from '../editor/blockCommands';
import type { TableCommand } from '../editor/tableCommands';
import { getPrimaryModifierLabel } from '../lib/platform';

export const BLOCK_LABEL: Record<BlockKind, string> = {
  text: 'Text',
  h1: 'Heading 1',
  h2: 'Heading 2',
  h3: 'Heading 3',
  h4: 'Heading 4',
  h5: 'Heading 5',
  h6: 'Heading 6',
  bullet: 'Bulleted list',
  ordered: 'Numbered list',
  task: 'Task list',
  quote: 'Quote',
  codeblock: 'Code block',
};

// The chord after the primary modifier.
const BLOCK_SHORTCUT: Record<BlockKind, string> = {
  text: 'Shift+0',
  h1: 'Shift+1',
  h2: 'Shift+2',
  h3: 'Shift+3',
  h4: 'Shift+4',
  h5: 'Shift+5',
  h6: 'Shift+6',
  ordered: 'Shift+7',
  bullet: 'Shift+8',
  task: 'Shift+9',
  quote: "Shift+'",
  codeblock: 'Alt+C',
};

// Grouped, in shortcut order within each group, so the menu reads 0 to 9
// and on and the headings do not swamp the lists.
const GROUPS: BlockKind[][] = [
  ['text'],
  ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
  ['ordered', 'bullet', 'task'],
  ['quote', 'codeblock'],
];

const TABLE_LABEL: Record<TableCommand, string> = {
  'table-row-above': 'Row above',
  'table-row-below': 'Row below',
  'table-col-left': 'Column left',
  'table-col-right': 'Column right',
  'table-row-delete': 'Delete row',
  'table-col-delete': 'Delete column',
  'table-align-left': 'Align left',
  'table-align-center': 'Align center',
  'table-align-right': 'Align right',
  'table-format': 'Format table',
  'table-source': 'Edit as markdown',
};
const TABLE_GROUPS: TableCommand[][] = [
  ['table-row-above', 'table-row-below', 'table-col-left', 'table-col-right'],
  ['table-row-delete', 'table-col-delete'],
  ['table-align-left', 'table-align-center', 'table-align-right'],
  ['table-source'],
];

/** The menu's entries in order, for keyboard navigation from the host. */
export function menuOrder(table: boolean): FormatCommand[] {
  return table ? TABLE_GROUPS.flat() : GROUPS.flat();
}

interface Props {
  current: BlockKind;
  onPick: (cmd: FormatCommand) => void;
  /** The entry the keyboard has moved to; drawn like a hovered row. */
  highlighted?: FormatCommand | null;
  /** The caret is in a table: offer its commands instead of block kinds. */
  table?: boolean;
  /** Extra classes for placement; the menu itself is a raised panel. */
  className?: string;
}

/**
 * The block-type menu behind the pill's picker and the margin markers'
 * chevron. Buttons prevent mousedown focus so the editor keeps its
 * selection while the menu is used.
 */
export function BlockPickerMenu({
  current,
  onPick,
  table = false,
  highlighted = null,
  className = '',
}: Props) {
  const modLabel = getPrimaryModifierLabel();
  if (table) {
    return (
      <div
        data-block-menu
        data-table-menu
        role="menu"
        className={`z-10 py-1 min-w-44 bg-surface-raised border border-border rounded-lg shadow-lg ${className}`}
      >
        {TABLE_GROUPS.map((group, gi) => (
          <div key={gi} className={gi > 0 ? 'mt-1 pt-1 border-t border-border-subtle' : ''}>
            {group.map((cmd) => (
              <button
                key={cmd}
                role="menuitem"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(cmd)}
                className={`flex w-full items-center px-3 py-1.5 text-xs text-content hover:bg-tint transition-colors ${
                  highlighted === cmd ? 'bg-tint' : ''
                }`}
              >
                {TABLE_LABEL[cmd]}
              </button>
            ))}
          </div>
        ))}
        <div className="mt-1 pt-1.5 px-3 pb-1 border-t border-border-subtle text-[10px] text-content-muted">
          Tab moves between cells, Enter to the row below
        </div>
      </div>
    );
  }
  return (
    <div
      data-block-menu
      role="menu"
      className={`z-10 py-1 min-w-48 bg-surface-raised border border-border rounded-lg shadow-lg ${className}`}
    >
      {GROUPS.map((group, gi) => (
        <div key={gi} className={gi > 0 ? 'mt-1 pt-1 border-t border-border-subtle' : ''}>
          {group.map((kind) => {
            const on = current === kind;
            return (
              <button
                key={kind}
                role="menuitemradio"
                aria-checked={on}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(kind)}
                className={`flex w-full items-center justify-between gap-4 px-3 py-1.5 text-xs transition-colors ${
                  on
                    ? 'bg-primary text-on-primary font-medium'
                    : highlighted === kind
                      ? 'bg-tint text-content'
                      : 'text-content hover:bg-tint'
                }`}
              >
                <span className={kind.startsWith('h') ? 'font-semibold' : ''}>
                  {BLOCK_LABEL[kind]}
                </span>
                <span
                  className={`text-[10px] font-mono ${on ? 'text-on-primary/80' : 'text-content-secondary'}`}
                >
                  {modLabel}+{BLOCK_SHORTCUT[kind]}
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

const EDGE = 8;

/**
 * Where the picker goes for an anchor rect: just below it, or above it when
 * it would run past the bottom of the window (a cell low on the screen, a
 * line handle near the edge), and inside the window either way.
 */
export function placeMenu(
  rect: { left: number; top: number; bottom: number },
  size: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number } {
  let top = rect.bottom + 4;
  if (top + size.height > view.height - EDGE && rect.top - 4 - size.height >= EDGE) {
    top = rect.top - 4 - size.height;
  }
  top = Math.max(EDGE, Math.min(top, view.height - size.height - EDGE));
  const left = Math.max(EDGE, Math.min(rect.left, view.width - size.width - EDGE));
  return { left, top };
}

/** The picker's fixed-position frame, kept inside the window. */
export function BlockPickerFrame({ rect, children }: { rect: DOMRect; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: rect.left, top: rect.bottom + 4 });
  useLayoutEffect(() => {
    const place = () => {
      const el = ref.current;
      if (!el) return;
      const box = el.getBoundingClientRect();
      setPos(
        placeMenu(
          rect,
          { width: box.width, height: box.height },
          { width: window.innerWidth, height: window.innerHeight },
        ),
      );
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [rect]);
  // A window shorter than the menu scrolls it rather than cutting it off.
  return (
    <div
      ref={ref}
      data-preserve-selection
      style={{
        position: 'fixed',
        left: pos.left,
        top: pos.top,
        zIndex: 50,
        maxHeight: `calc(100vh - ${2 * EDGE}px)`,
        overflowY: 'auto',
      }}
    >
      {children}
    </div>
  );
}
