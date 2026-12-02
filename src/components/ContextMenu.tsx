import { useRef, useEffect, useLayoutEffect, useState } from 'react';

export interface ContextMenuItem {
  label: string;
  onClick: () => void;
  /** Optional danger styling (red text) */
  danger?: boolean;
  /** Optional disabled state */
  disabled?: boolean;
}

export interface ContextMenuDivider {
  type: 'divider';
}

export interface ContextMenuSubmenu {
  label: string;
  items: ContextMenuItem[];
}

export type ContextMenuEntry = ContextMenuItem | ContextMenuDivider | ContextMenuSubmenu;

function isDivider(entry: ContextMenuEntry): entry is ContextMenuDivider {
  return 'type' in entry && entry.type === 'divider';
}

function isSubmenu(entry: ContextMenuEntry): entry is ContextMenuSubmenu {
  return 'items' in entry;
}

interface Props {
  items: ContextMenuEntry[];
  position: { x: number; y: number };
  onClose: () => void;
  /**
   * Keep the document selection alive while this menu is used. Only the
   * viewer's menu wants it: its items act on the selection, and the mouseup
   * that picks one would otherwise resolve the collapsed range and clear it.
   * The explorer, tab and sidebar menus have no such items, and sparing them
   * would leave a stale selection alive through clicks that should end it.
   */
  preserveSelection?: boolean;
  /**
   * Opened from the keyboard: focus the first enabled item, let the arrow keys
   * move through the top-level items, and hand focus back to the opener when
   * the menu goes away. Pointer opens leave focus alone.
   */
  focusFirst?: boolean;
}

export function ContextMenu({
  items,
  position,
  onClose,
  preserveSelection = false,
  focusFirst = false,
}: Props) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [adjustedPos, setAdjustedPos] = useState(position);
  const [openSubmenuIdx, setOpenSubmenuIdx] = useState<number | null>(null);
  const [submenuPos, setSubmenuPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const submenuRef = useRef<HTMLDivElement>(null);

  // Adjust position to keep menu within viewport (useLayoutEffect to avoid flash)
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;

    const rect = menu.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let x = position.x;
    let y = position.y;

    if (x + rect.width > vw - 8) {
      x = vw - rect.width - 8;
    }
    if (y + rect.height > vh - 8) {
      y = vh - rect.height - 8;
    }
    if (x < 8) x = 8;
    if (y < 8) y = 8;

    setAdjustedPos({ x, y });
  }, [position]);

  // Keyboard open: take focus on mount and give it back on unmount.
  useEffect(() => {
    if (!focusFirst) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    menuRef.current?.querySelector<HTMLButtonElement>(':scope > button:not(:disabled)')?.focus();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, [focusFirst]);

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!focusFirst || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    const buttons = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>(':scope > button:not(:disabled)'),
    );
    if (buttons.length === 0) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const step = e.key === 'ArrowDown' ? 1 : -1;
    const next =
      at === -1
        ? step === 1
          ? 0
          : buttons.length - 1
        : (at + step + buttons.length) % buttons.length;
    buttons[next].focus();
  };

  // Close on click outside
  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(e.target as Node) &&
        (!submenuRef.current || !submenuRef.current.contains(e.target as Node))
      ) {
        onClose();
      }
    };

    // Use mousedown so the menu closes before the click is processed
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [onClose]);

  // Close on window blur
  useEffect(() => {
    const handleBlur = () => onClose();
    window.addEventListener('blur', handleBlur);
    return () => window.removeEventListener('blur', handleBlur);
  }, [onClose]);

  const handleItemClick = (item: ContextMenuItem) => {
    if (item.disabled) return;
    onClose();
    item.onClick();
  };

  const handleSubmenuHover = (idx: number, e: React.MouseEvent) => {
    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const menuRect = menuRef.current?.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Default: open to the right
    let x = rect.right;
    let y = rect.top;

    // If not enough space on the right, open to the left
    if (menuRect && x + 180 > vw - 8) {
      x = menuRect.left - 180;
    }

    // Clamp vertically so submenu doesn't overflow below viewport
    // Estimate submenu height as ~32px per item (max 10 items visible)
    const entry = items[idx];
    const estimatedHeight = isSubmenu(entry) ? Math.min(entry.items.length, 10) * 32 : 200;
    if (y + estimatedHeight > vh - 8) {
      y = vh - estimatedHeight - 8;
    }
    if (y < 8) y = 8;

    setSubmenuPos({ x, y });
    setOpenSubmenuIdx(idx);
  };

  return (
    <>
      <div
        ref={menuRef}
        className="fixed z-[200] min-w-[160px] max-w-[240px] py-1 bg-surface-raised rounded-lg shadow-xl border border-border context-menu-enter"
        style={{ left: adjustedPos.x, top: adjustedPos.y }}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={handleMenuKeyDown}
        {...(preserveSelection ? { 'data-preserve-selection': '' } : {})}
      >
        {items.map((entry, idx) => {
          if (isDivider(entry)) {
            return (
              <div
                key={`divider-${idx}`} /* dividers have no identity — index key is acceptable */
                className="my-1 mx-2 h-px bg-border"
              />
            );
          }

          if (isSubmenu(entry)) {
            return (
              <div
                key={`submenu-${entry.label}`}
                className="relative"
                onMouseEnter={(e) => handleSubmenuHover(idx, e)}
                onMouseLeave={() => setOpenSubmenuIdx(null)}
              >
                <div className="flex items-center justify-between px-3 py-1.5 text-xs text-content hover:bg-tint cursor-default transition-colors">
                  <span>{entry.label}</span>
                  <svg
                    className="w-3 h-3 text-content-muted ml-4"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M8.25 4.5l7.5 7.5-7.5 7.5"
                    />
                  </svg>
                </div>

                {openSubmenuIdx === idx && (
                  <div
                    ref={submenuRef}
                    data-context-submenu
                    className="fixed z-[201] min-w-[160px] max-w-[240px] py-1 bg-surface-raised rounded-lg shadow-xl border border-border"
                    style={{ left: submenuPos.x, top: submenuPos.y }}
                    onMouseEnter={() => setOpenSubmenuIdx(idx)}
                    onMouseLeave={() => setOpenSubmenuIdx(null)}
                  >
                    {entry.items.map((subItem) => (
                      <button
                        key={subItem.label}
                        onClick={() => handleItemClick(subItem)}
                        disabled={subItem.disabled}
                        className={`w-full text-left px-3 py-1.5 text-xs transition-colors ${
                          subItem.disabled
                            ? 'text-content-muted cursor-not-allowed'
                            : subItem.danger
                              ? 'text-danger hover:bg-tint-danger cursor-default'
                              : 'text-content hover:bg-tint cursor-default'
                        }`}
                      >
                        {subItem.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          }

          // Regular menu item
          return (
            <button
              key={entry.label}
              onClick={() => handleItemClick(entry)}
              disabled={entry.disabled}
              className={`w-full text-left px-3 py-1.5 text-xs transition-colors ${
                entry.disabled
                  ? 'text-content-muted cursor-not-allowed'
                  : entry.danger
                    ? 'text-danger hover:bg-tint-danger cursor-default'
                    : 'text-content hover:bg-tint cursor-default'
              }`}
            >
              {entry.label}
            </button>
          );
        })}
      </div>
    </>
  );
}
