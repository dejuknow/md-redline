import type { BlockKind } from '../editor/blockCommands';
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

interface Props {
  current: BlockKind;
  onPick: (kind: BlockKind) => void;
  /** Extra classes for placement; the menu itself is a raised panel. */
  className?: string;
}

/**
 * The block-type menu behind the pill's picker and the margin markers'
 * chevron. Buttons prevent mousedown focus so the editor keeps its
 * selection while the menu is used.
 */
export function BlockPickerMenu({ current, onPick, className = '' }: Props) {
  const modLabel = getPrimaryModifierLabel();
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
                  on ? 'bg-primary text-on-primary font-medium' : 'text-content hover:bg-tint'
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
