import { useState, useRef, useEffect, useCallback } from 'react';
import { useThemePersistence } from '../hooks/useThemePersistence';
import { useSettings } from '../contexts/SettingsContext';
import type { CommentTemplate } from '../lib/settings';
import { DEFAULT_TEMPLATES, DEFAULT_HIDDEN_COMMENT_TOOLS } from '../lib/settings';
import { LIGHT_THEMES, DARK_THEMES } from '../lib/themes';
import { ThemePreview } from './ThemePreview';
import { TrustedFolders } from './TrustedFolders';
import { desktopAppVersion } from '../lib/desktop';
import { readJsonResponse } from '../lib/http';
import appIcon from '../../src-tauri/icons/128x128@2x.png';

export type SettingsSection = 'general' | 'reading' | 'comments' | 'templates' | 'theme' | 'about';
type Section = SettingsSection;

interface TemplateDrag {
  /** The dragged template, as its index in the saved order. */
  from: number;
  /** The pointer that pressed: another one leaves the drag alone. */
  pointerId: number;
  startY: number;
  lastY: number;
  /** False until the pointer moves past the threshold: until then it is a click. */
  active: boolean;
}

const TEMPLATE_DRAG_THRESHOLD = 4;
const TEMPLATE_AUTOSCROLL_EDGE = 32;
const TEMPLATE_AUTOSCROLL_STEP = 8;

interface Props {
  open: boolean;
  onClose: () => void;
  author: string;
  onAuthorChange: (name: string) => void;
  /** Swaps this dialog for the keyboard shortcuts panel. */
  onOpenShortcuts?: () => void;
  /** Section to show when the dialog opens; without it the dialog keeps the last section shown. */
  initialSection?: SettingsSection;
  /** The reader's home folder, for showing trusted folders as `~/...`. */
  homeDir?: string;
  /** A trusted folder was removed (#412): open files may not be readable any more. */
  onTrustedFolderRemoved?: () => void;
  /** The desktop shell can deliver agent notifications (#244); the setting shows only then. */
  canNotify?: boolean;
  /** What the shell last learned from the system (null before it has said): 'denied' or an
   *  unanswered prompt ('unknown') shows how to turn them on. */
  notificationPermission?: 'unknown' | 'granted' | 'denied' | null;
}

/**
 * A tool's words, each kept on one line, with a stem they all share written
 * once: `markdownlint-disable, -enable, -capture`.
 */
function PrefixWords({ words }: { words: string[] }) {
  // Longest prefix every word shares, cut back to its last hyphen.
  let common = words[0];
  for (const w of words) while (!w.startsWith(common)) common = common.slice(0, -1);
  const lastDash = words.length > 1 ? common.lastIndexOf('-') : -1;
  const stem = lastDash > 0 ? common.slice(0, lastDash) : '';
  return (
    <code className="min-w-0 flex-1 text-[11px] leading-snug text-content-muted [font-variant-ligatures:none]">
      {words.map((w, i) => {
        const shown = i > 0 && stem && w.startsWith(stem + '-') ? w.slice(stem.length) : w;
        // Separator outside the nowrap span, so the row can wrap between words.
        return (
          <span key={w}>
            <span className="whitespace-nowrap">{shown}</span>
            {i < words.length - 1 ? ', ' : ''}
          </span>
        );
      })}
    </code>
  );
}

export function SettingsPanel({
  open,
  onClose,
  author,
  onAuthorChange,
  onOpenShortcuts,
  initialSection,
  homeDir = '',
  onTrustedFolderRemoved,
  canNotify = false,
  notificationPermission = null,
}: Props) {
  const {
    settings,
    updateTemplates,
    updateCommentMaxLength,
    updateShowTemplatesByDefault,
    updateEnableResolve,
    updateEnableFocus,
    updateEnableEditMode,
    updateQuickComment,
    updateProseFont,
    updateDocWidth,
    updateProseSize,
    updateKeepLineBreaks,
    updateRenderHtmlComments,
    updateHiddenComments,
    updateAgentNotifications,
    resetTemplates,
  } = useSettings();
  const { theme, setTheme } = useThemePersistence();
  const [activeSection, setActiveSection] = useState<Section>('general');
  const panelRef = useRef<HTMLDivElement>(null);

  // Local draft state for templates editing
  const [draftTemplates, setDraftTemplates] = useState<CommentTemplate[]>(settings.templates);
  const [draftPrefix, setDraftPrefix] = useState('');
  // Collapsed by default: most readers never change which directives hide.
  const [showHiddenList, setShowHiddenList] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editText, setEditText] = useState('');
  const [addingNew, setAddingNew] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newText, setNewText] = useState('');
  // Dragging a template to reorder it. Pointer events rather than HTML5 drag
  // and drop: the desktop shell takes native drags for dropping files, so a
  // native drop never reached the list there. The order shown while dragging
  // is local (indices into draftTemplates) and is saved once, on release.
  const templateDragRef = useRef<TemplateDrag | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [previewOrder, setPreviewOrder] = useState<number[] | null>(null);
  const previewOrderRef = useRef<number[] | null>(null);
  previewOrderRef.current = previewOrder;
  const templateListRef = useRef<HTMLDivElement>(null);
  const pressOutsidePanelRef = useRef(false);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const autoScrollFrameRef = useRef(0);
  const draftTemplatesRef = useRef(draftTemplates);
  draftTemplatesRef.current = draftTemplates;

  // Local draft state for general settings
  const [draftAuthor, setDraftAuthor] = useState(author);
  const [draftMaxLength, setDraftMaxLength] = useState(String(settings.commentMaxLength));

  const authorInputRef = useRef<HTMLInputElement>(null);
  const newLabelRef = useRef<HTMLInputElement>(null);

  // Sync drafts when panel opens (not during editing to avoid discarding in-progress changes)
  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setDraftTemplates(settings.templates);
      setDraftAuthor(author);
      setDraftMaxLength(String(settings.commentMaxLength));
      setEditingIndex(null);
      setAddingNew(false);
      if (initialSection) setActiveSection(initialSection);
    }
    prevOpenRef.current = open;
  }, [open, settings.templates, author, settings.commentMaxLength, initialSection]);

  // The server's version, fetched only while the About section is showing.
  const [serverVersion, setServerVersion] = useState<string | null | 'failed'>(null);
  const aboutVisible = open && activeSection === 'about';
  useEffect(() => {
    if (!aboutVisible) return;
    const controller = new AbortController();
    setServerVersion(null);
    (async () => {
      try {
        const res = await fetch('/api/version', { signal: controller.signal });
        const data = res.ok ? await readJsonResponse<{ version?: string }>(res) : null;
        if (controller.signal.aborted) return;
        setServerVersion(
          typeof data?.version === 'string' && data.version ? data.version : 'failed',
        );
      } catch {
        if (!controller.signal.aborted) setServerVersion('failed');
      }
    })();
    return () => controller.abort();
  }, [aboutVisible]);

  // Focus new template label input when adding
  useEffect(() => {
    if (addingNew && newLabelRef.current) {
      newLabelRef.current.focus();
    }
  }, [addingNew]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      // A question over this dialog takes its own Escape, whichever of the two
      // hears the key first.
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="alertdialog"]')) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, onClose]);

  // --- Template operations ---
  const handleDeleteTemplate = useCallback(
    (index: number) => {
      const next = draftTemplates.filter((_, i) => i !== index);
      setDraftTemplates(next);
      updateTemplates(next);
      if (editingIndex === index) setEditingIndex(null);
    },
    [draftTemplates, editingIndex, updateTemplates],
  );

  const handleStartEdit = useCallback(
    (index: number) => {
      setEditingIndex(index);
      setEditLabel(draftTemplates[index].label);
      setEditText(draftTemplates[index].text);
      setAddingNew(false);
    },
    [draftTemplates],
  );

  const handleSaveEdit = useCallback(() => {
    if (editingIndex === null || !editLabel.trim() || !editText.trim()) return;
    const next = [...draftTemplates];
    next[editingIndex] = { label: editLabel.trim(), text: editText.trim() };
    setDraftTemplates(next);
    updateTemplates(next);
    setEditingIndex(null);
  }, [editingIndex, editLabel, editText, draftTemplates, updateTemplates]);

  const handleAddTemplate = useCallback(() => {
    if (!newLabel.trim() || !newText.trim()) return;
    const next = [...draftTemplates, { label: newLabel.trim(), text: newText.trim() }];
    setDraftTemplates(next);
    updateTemplates(next);
    setNewLabel('');
    setNewText('');
    setAddingNew(false);
  }, [newLabel, newText, draftTemplates, updateTemplates]);

  const hidden = settings.hiddenComments;
  const hiddenToolCount = DEFAULT_HIDDEN_COMMENT_TOOLS.filter(
    (tool) => !hidden.shownTools.includes(tool.id),
  ).length;
  const totalTools = DEFAULT_HIDDEN_COMMENT_TOOLS.length;
  const hiddenSummary = [
    hiddenToolCount === totalTools
      ? `${totalTools} tools`
      : `${hiddenToolCount} of ${totalTools} tools`,
    hidden.customEnabled && hidden.custom.length > 0 ? `${hidden.custom.length} of your own` : '',
  ]
    .filter(Boolean)
    .join(', ');

  const toggleHiddenTool = useCallback(
    (id: string) => {
      const shownTools = hidden.shownTools.includes(id)
        ? hidden.shownTools.filter((t) => t !== id)
        : [...hidden.shownTools, id];
      updateHiddenComments({ ...hidden, shownTools });
    },
    [hidden, updateHiddenComments],
  );

  // Trimmed, since the match runs against a trimStart'd body. Adding a word,
  // even one already in the list, turns "Your own" back on: nobody adds a word
  // they want ignored.
  const addOwnWord = useCallback(() => {
    const word = draftPrefix.trim();
    if (!word) return;
    setDraftPrefix('');
    const custom = hidden.custom.includes(word) ? hidden.custom : [...hidden.custom, word];
    updateHiddenComments({ ...hidden, custom, customEnabled: true });
  }, [draftPrefix, hidden, updateHiddenComments]);

  const removeOwnWord = useCallback(
    (word: string) =>
      updateHiddenComments({ ...hidden, custom: hidden.custom.filter((w) => w !== word) }),
    [hidden, updateHiddenComments],
  );

  const handleResetTemplates = useCallback(() => {
    resetTemplates();
    setDraftTemplates(DEFAULT_TEMPLATES);
    setEditingIndex(null);
    setAddingNew(false);
  }, [resetTemplates]);

  // Puts the dragged template where the pointer is: after every other row
  // whose middle is above the pointer. Counting only the other rows keeps the
  // answer steady as the dragged row moves, so the order cannot flicker.
  const placeTemplateDrag = useCallback(() => {
    const drag = templateDragRef.current;
    const order = previewOrderRef.current;
    const list = templateListRef.current;
    if (!drag?.active || !order || !list) return;
    // Rows are told apart by their template index, not their position: the
    // DOM may still show the order from before the last render.
    let slot = 0;
    list.querySelectorAll<HTMLElement>('[data-template-row]').forEach((row) => {
      if (Number(row.dataset.templateRow) === drag.from) return;
      const rect = row.getBoundingClientRect();
      if (rect.top + rect.height / 2 < drag.lastY) slot++;
    });
    const next = order.filter((i) => i !== drag.from);
    next.splice(slot, 0, drag.from);
    if (next.every((v, i) => v === order[i])) return;
    previewOrderRef.current = next;
    setPreviewOrder(next);
  }, []);

  // Scrolls the settings pane while the pointer is held near its top or
  // bottom edge, so a template can be carried past the rows out of view.
  const autoScrollTemplates = useCallback(() => {
    cancelAnimationFrame(autoScrollFrameRef.current);
    const step = () => {
      const drag = templateDragRef.current;
      const pane = contentScrollRef.current;
      if (!drag?.active || !pane) return;
      const rect = pane.getBoundingClientRect();
      const dy =
        drag.lastY < rect.top + TEMPLATE_AUTOSCROLL_EDGE
          ? -TEMPLATE_AUTOSCROLL_STEP
          : drag.lastY > rect.bottom - TEMPLATE_AUTOSCROLL_EDGE
            ? TEMPLATE_AUTOSCROLL_STEP
            : 0;
      if (dy === 0) return;
      const before = pane.scrollTop;
      pane.scrollTop += dy;
      if (pane.scrollTop === before) return;
      placeTemplateDrag();
      autoScrollFrameRef.current = requestAnimationFrame(step);
    };
    autoScrollFrameRef.current = requestAnimationFrame(step);
  }, [placeTemplateDrag]);

  const endTemplateDrag = useCallback(
    (commit: boolean) => {
      const drag = templateDragRef.current;
      const order = previewOrderRef.current;
      templateDragRef.current = null;
      previewOrderRef.current = null;
      cancelAnimationFrame(autoScrollFrameRef.current);
      setDragFrom(null);
      setPreviewOrder(null);
      if (!commit || !drag?.active || !order) return;
      if (order.every((v, i) => v === i)) return;
      const next = order.map((i) => draftTemplatesRef.current[i]);
      setDraftTemplates(next);
      updateTemplates(next);
      // A template open for editing keeps its edit wherever it now sits.
      setEditingIndex((cur) => (cur === null ? null : order.indexOf(cur)));
    },
    [updateTemplates],
  );

  useEffect(() => {
    if (dragFrom === null) return;
    const onMove = (e: PointerEvent) => {
      const drag = templateDragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      // Released before these listeners were in place (a quick click).
      if ((e.buttons & 1) === 0) {
        endTemplateDrag(false);
        return;
      }
      drag.lastY = e.clientY;
      if (!drag.active) {
        if (Math.abs(e.clientY - drag.startY) < TEMPLATE_DRAG_THRESHOLD) return;
        drag.active = true;
        const order = draftTemplatesRef.current.map((_, i) => i);
        previewOrderRef.current = order;
        setPreviewOrder(order);
        window.getSelection()?.removeAllRanges();
      }
      placeTemplateDrag();
      autoScrollTemplates();
    };
    const isDragPointer = (e: PointerEvent) => e.pointerId === templateDragRef.current?.pointerId;
    const onUp = (e: PointerEvent) => {
      if (isDragPointer(e)) endTemplateDrag(true);
    };
    const onPointerCancel = (e: PointerEvent) => {
      if (isDragPointer(e)) endTemplateDrag(false);
    };
    const onBlur = () => endTemplateDrag(false);
    // Escape puts the template back, and does not also close Settings.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !templateDragRef.current?.active) return;
      e.preventDefault();
      e.stopPropagation();
      endTemplateDrag(false);
    };
    const onSelectStart = (e: Event) => {
      if (templateDragRef.current?.active) e.preventDefault();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('selectstart', onSelectStart);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('selectstart', onSelectStart);
    };
  }, [dragFrom, endTemplateDrag, placeTemplateDrag, autoScrollTemplates]);

  // The templates changed under a drag (reset, or Settings closed): the order
  // being dragged is stale, so drop the drag rather than guess.
  const dragGuardRef = useRef({ draftTemplates, open });
  useEffect(() => {
    const prev = dragGuardRef.current;
    dragGuardRef.current = { draftTemplates, open };
    if (prev.draftTemplates === draftTemplates && prev.open === open) return;
    if (templateDragRef.current) endTemplateDrag(false);
  }, [draftTemplates, open, endTemplateDrag]);

  useEffect(() => () => cancelAnimationFrame(autoScrollFrameRef.current), []);

  const startTemplateDrag = (e: React.PointerEvent<HTMLDivElement>, index: number) => {
    if (e.button !== 0 || draftTemplates.length < 2) return;
    // A finger or a pen drags from the handle only; anywhere else on the row
    // it scrolls the pane.
    if (e.pointerType !== 'mouse' && !(e.target as Element).closest?.('[data-template-handle]')) {
      return;
    }
    // Not from the edit and delete buttons: the release would click them.
    if ((e.target as Element).closest?.('button, input, textarea')) return;
    templateDragRef.current = {
      from: index,
      pointerId: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      active: false,
    };
    setDragFrom(index);
  };

  // A key per template from its content, counted so duplicates stay distinct,
  // and each template with its index in draftTemplates, in the order shown.
  const seenTemplates = new Map<string, number>();
  const templateKeys = draftTemplates.map((t) => {
    const base = `${t.label}-${t.text}`;
    const n = seenTemplates.get(base) ?? 0;
    seenTemplates.set(base, n + 1);
    return `${base}-${n}`;
  });
  const shownTemplates = (previewOrder ?? draftTemplates.map((_, i) => i)).map(
    (i) => [draftTemplates[i], i] as const,
  );

  // --- General settings ---
  const handleAuthorBlur = useCallback(() => {
    const trimmed = draftAuthor.trim() || 'User';
    setDraftAuthor(trimmed);
    onAuthorChange(trimmed);
  }, [draftAuthor, onAuthorChange]);

  const handleMaxLengthBlur = useCallback(() => {
    const num = parseInt(draftMaxLength);
    const valid = !isNaN(num) && num > 0 ? num : 1000;
    setDraftMaxLength(String(valid));
    updateCommentMaxLength(valid);
  }, [draftMaxLength, updateCommentMaxLength]);

  if (!open) return null;

  const sections: { key: Section; label: string; icon: React.ReactNode }[] = [
    {
      key: 'general',
      label: 'General',
      icon: (
        <svg
          className="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 010 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 010-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28z"
          />
          <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
        </svg>
      ),
    },
    {
      key: 'reading',
      label: 'Reading',
      icon: (
        <svg
          className="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25"
          />
        </svg>
      ),
    },
    {
      key: 'comments',
      label: 'Comments',
      icon: (
        <svg
          className="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M8.625 9.75h6.75m-6.75 3h4.125M2.25 12.76c0 1.6 1.123 2.994 2.707 3.227 1.087.16 2.185.283 3.293.369V21l4.076-4.076a1.526 1.526 0 011.037-.443 48.282 48.282 0 005.68-.494c1.584-.233 2.707-1.626 2.707-3.228V6.741c0-1.602-1.123-2.995-2.707-3.228A48.394 48.394 0 0012 3c-2.392 0-4.744.175-7.043.513C3.373 3.746 2.25 5.14 2.25 6.741v6.018z"
          />
        </svg>
      ),
    },
    {
      key: 'templates',
      label: 'Templates',
      icon: (
        <svg
          className="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25H12"
          />
        </svg>
      ),
    },
    {
      key: 'theme',
      label: 'Theme',
      icon: (
        <svg
          className="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M4.098 19.902a3.75 3.75 0 005.304 0l6.401-6.402M6.75 21A3.75 3.75 0 013 17.25V4.125C3 3.504 3.504 3 4.125 3h5.25c.621 0 1.125.504 1.125 1.125v4.072M6.75 21a3.75 3.75 0 003.75-3.75V8.197M6.75 21h13.125c.621 0 1.125-.504 1.125-1.125v-5.25c0-.621-.504-1.125-1.125-1.125h-4.072M10.5 8.197l2.88-2.88c.438-.439 1.15-.439 1.59 0l3.712 3.713c.44.44.44 1.152 0 1.59l-2.879 2.88M6.75 17.25h.008v.008H6.75v-.008z"
          />
        </svg>
      ),
    },
    {
      key: 'about',
      label: 'About',
      icon: (
        <svg
          className="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z"
          />
        </svg>
      ),
    },
  ];

  const desktopVersion = desktopAppVersion();
  const outlineIcon = (d: string) => (
    <svg
      aria-hidden="true"
      className="w-4 h-4"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.75}
    >
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
  const aboutLinks = [
    {
      label: 'GitHub',
      href: 'https://github.com/dejuknow/md-redline',
      icon: (
        <svg aria-hidden="true" className="w-4 h-4" viewBox="0 0 16 16" fill="currentColor">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
        </svg>
      ),
    },
    {
      label: 'Report an issue',
      href: 'https://github.com/dejuknow/md-redline/issues/new/choose',
      icon: outlineIcon('M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z'),
    },
    {
      label: 'Release notes',
      href: 'https://github.com/dejuknow/md-redline/releases',
      icon: outlineIcon(
        'M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z',
      ),
    },
  ];

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center"
      // Closes only when the press began and ended outside the panel: a drag
      // or a text selection that crosses the panel's edge is not a click on
      // the backdrop.
      onPointerDown={(e) => {
        pressOutsidePanelRef.current = !panelRef.current?.contains(e.target as Node);
      }}
      onPointerUp={(e) => {
        if (panelRef.current?.contains(e.target as Node)) pressOutsidePanelRef.current = false;
      }}
      onClick={() => {
        const outside = pressOutsidePanelRef.current;
        pressOutsidePanelRef.current = false;
        if (outside) onClose();
      }}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/40 overlay-backdrop-enter" />

      {/* Panel */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="relative w-full max-w-3xl max-h-[85vh] bg-surface-raised rounded-xl shadow-2xl border border-border overflow-hidden flex flex-col overlay-panel-enter"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-border shrink-0">
          <h2 className="text-sm font-semibold text-content">Settings</h2>
          <button
            onClick={onClose}
            className="p-1 rounded text-content-muted hover:text-content-secondary hover:bg-tint transition-colors"
          >
            <svg
              className="w-4 h-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="flex h-[580px]">
          {/* Sidebar navigation */}
          <div className="w-40 border-r border-border bg-surface-secondary shrink-0 py-2 flex flex-col">
            {sections.map((s) => (
              <button
                key={s.key}
                onClick={() => setActiveSection(s.key)}
                className={`w-full text-left px-4 py-2 flex items-center gap-2.5 text-sm transition-colors ${
                  activeSection === s.key
                    ? 'bg-primary-bg text-primary-text font-medium'
                    : 'text-content-secondary hover:bg-tint hover:text-content'
                }`}
              >
                {s.icon}
                {s.label}
              </button>
            ))}
            {onOpenShortcuts && (
              <button
                type="button"
                onClick={onOpenShortcuts}
                data-testid="settings-open-shortcuts"
                title="Keyboard shortcuts (?)"
                className="mt-auto w-full text-left px-4 py-2 flex items-center gap-2.5 text-sm text-content-secondary hover:bg-tint hover:text-content transition-colors"
              >
                <svg
                  className="w-4 h-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M9.879 7.519c1.171-1.025 3.071-1.025 4.242 0 1.172 1.025 1.172 2.687 0 3.712-.203.179-.43.326-.67.442-.745.361-1.45.999-1.45 1.827v.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 5.25h.008v.008H12v-.008Z"
                  />
                </svg>
                Shortcuts
              </button>
            )}
          </div>

          {/* Content area */}
          <div ref={contentScrollRef} className="flex-1 overflow-y-auto p-5">
            {activeSection === 'templates' && (
              <div>
                {/* Show templates by default — standalone preference */}
                <label className="flex items-center justify-between gap-4">
                  <div>
                    <h3 className="text-sm font-semibold text-content">
                      Show templates by default
                    </h3>
                    <p className="text-xs text-content-muted mt-0.5">
                      Show the template picker when Quick comment opens the form.
                    </p>
                  </div>
                  <button
                    role="switch"
                    aria-checked={settings.showTemplatesByDefault}
                    onClick={() => updateShowTemplatesByDefault(!settings.showTemplatesByDefault)}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                      settings.showTemplatesByDefault ? 'bg-primary' : 'bg-border'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
                        settings.showTemplatesByDefault ? 'translate-x-[18px]' : 'translate-x-[3px]'
                      }`}
                    />
                  </button>
                </label>

                {/* Divider */}
                <div className="border-t border-border-subtle my-4" />

                {/* Template list header */}
                <div className="flex items-center justify-between mb-1">
                  <h3 className="text-sm font-semibold text-content">Templates</h3>
                  <button
                    onClick={handleResetTemplates}
                    className="text-xs px-2.5 py-1 rounded-md border border-border-subtle text-content-secondary hover:bg-tint transition-colors"
                  >
                    Reset to defaults
                  </button>
                </div>
                <p className="text-xs text-content-muted mb-3">
                  Drag to reorder. The order here matches the template picker, and the first two
                  become the one-tap buttons on the selection pill.
                </p>

                {/* Template list */}
                <div ref={templateListRef} className="space-y-1">
                  {shownTemplates.map(([t, i]) => (
                    <div key={templateKeys[i]} data-template-row={i}>
                      {editingIndex === i ? (
                        /* Editing inline */
                        <div className="rounded-lg border border-primary-border bg-primary-bg p-3 space-y-2">
                          <input
                            value={editLabel}
                            onChange={(e) => setEditLabel(e.target.value)}
                            placeholder="Label"
                            className="w-full text-sm px-2.5 py-1.5 rounded-md border border-border-subtle bg-surface text-content focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent"
                          />
                          <textarea
                            value={editText}
                            onChange={(e) => setEditText(e.target.value)}
                            placeholder="Template text"
                            rows={2}
                            className="w-full text-sm px-2.5 py-1.5 rounded-md border border-border-subtle bg-surface text-content resize-none focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent"
                          />
                          <div className="flex gap-2 justify-end">
                            <button
                              onClick={() => setEditingIndex(null)}
                              className="text-xs px-2.5 py-1 rounded-md text-content-secondary hover:bg-tint transition-colors"
                            >
                              Cancel
                            </button>
                            <button
                              onClick={handleSaveEdit}
                              disabled={!editLabel.trim() || !editText.trim()}
                              className="text-xs px-2.5 py-1 rounded-md bg-primary text-on-primary hover:bg-primary-hover transition-colors disabled:opacity-40"
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      ) : (
                        /* Display row */
                        <div
                          onPointerDown={(e) => startTemplateDrag(e, i)}
                          className={`group flex items-center gap-2 rounded-lg px-3 pt-2.5 pb-2 select-none transition-colors ${
                            previewOrder && dragFrom === i
                              ? 'bg-tint ring-1 ring-border-subtle cursor-grabbing'
                              : previewOrder
                                ? ''
                                : 'hover:bg-tint'
                          }`}
                        >
                          {/* Drag handle */}
                          <span
                            data-template-handle
                            className="shrink-0 cursor-grab active:cursor-grabbing touch-none text-content-faint hover:text-content-muted"
                          >
                            <svg
                              className="w-4 h-4"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              strokeWidth={2}
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M3.75 9h16.5m-16.5 6.75h16.5"
                              />
                            </svg>
                          </span>

                          {/* Label + text preview */}
                          <div className="flex-1 min-w-0">
                            <span className="text-sm text-content font-medium">{t.label}</span>
                            <p className="text-xs text-content-muted truncate">{t.text}</p>
                          </div>

                          {/* Actions */}
                          <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                            <button
                              onClick={() => handleStartEdit(i)}
                              className="p-1 rounded text-content-muted hover:text-primary-text hover:bg-tint-primary transition-colors"
                              title="Edit"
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
                                  d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487z"
                                />
                              </svg>
                            </button>
                            <button
                              onClick={() => handleDeleteTemplate(i)}
                              className="p-1 rounded text-content-muted hover:text-danger-text hover:bg-tint-danger transition-colors"
                              title="Delete"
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
                                  d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0"
                                />
                              </svg>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {/* Add new template */}
                {addingNew ? (
                  <div className="mt-3 rounded-lg border border-primary-border bg-primary-bg p-3 space-y-2">
                    <input
                      ref={newLabelRef}
                      value={newLabel}
                      onChange={(e) => setNewLabel(e.target.value)}
                      placeholder="Label (e.g. Clarify)"
                      className="w-full text-sm px-2.5 py-1.5 rounded-md border border-border-subtle bg-surface text-content focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent"
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setAddingNew(false);
                          setNewLabel('');
                          setNewText('');
                        }
                      }}
                    />
                    <textarea
                      value={newText}
                      onChange={(e) => setNewText(e.target.value)}
                      placeholder="Template text (e.g. Please clarify this section.)"
                      rows={2}
                      className="w-full text-sm px-2.5 py-1.5 rounded-md border border-border-subtle bg-surface text-content resize-none focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent"
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setAddingNew(false);
                          setNewLabel('');
                          setNewText('');
                        }
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                          e.preventDefault();
                          handleAddTemplate();
                        }
                      }}
                    />
                    <div className="flex gap-2 justify-end">
                      <button
                        onClick={() => {
                          setAddingNew(false);
                          setNewLabel('');
                          setNewText('');
                        }}
                        className="text-xs px-2.5 py-1 rounded-md text-content-secondary hover:bg-tint transition-colors"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleAddTemplate}
                        disabled={!newLabel.trim() || !newText.trim()}
                        className="text-xs px-2.5 py-1 rounded-md bg-primary text-on-primary hover:bg-primary-hover transition-colors disabled:opacity-40"
                      >
                        Add
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    onClick={() => {
                      setAddingNew(true);
                      setEditingIndex(null);
                    }}
                    className="mt-3 w-full text-left px-3 py-2 rounded-lg border border-dashed border-border-subtle text-sm text-content-muted hover:text-primary-text hover:border-primary-border hover:bg-tint-primary transition-colors flex items-center gap-2"
                  >
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M12 4.5v15m7.5-7.5h-15"
                      />
                    </svg>
                    Add template
                  </button>
                )}
              </div>
            )}

            {activeSection === 'general' && (
              <div className="space-y-6">
                {/* Author Name */}
                <div>
                  <h3 className="text-sm font-semibold text-content mb-1">Author Name</h3>
                  <p className="text-xs text-content-muted mb-2">
                    Name attached to your comments and replies.
                  </p>
                  <input
                    ref={authorInputRef}
                    value={draftAuthor}
                    onChange={(e) => setDraftAuthor(e.target.value)}
                    onBlur={handleAuthorBlur}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAuthorBlur();
                        (e.target as HTMLInputElement).blur();
                      }
                    }}
                    className="w-60 text-sm px-3 py-1.5 rounded-md border border-border-subtle bg-surface text-content focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent"
                    placeholder="Your name"
                  />
                </div>

                {/* Editing (beta) */}
                <div>
                  <label className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-content">Editing (beta)</h3>
                      <p className="text-xs text-content-muted mt-0.5">
                        Edit documents in place, and create, duplicate, rename or delete Markdown
                        files.
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-label="Editing (beta)"
                      aria-checked={settings.enableEditMode}
                      onClick={() => updateEnableEditMode(!settings.enableEditMode)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        settings.enableEditMode ? 'bg-primary' : 'bg-border'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
                          settings.enableEditMode ? 'translate-x-[18px]' : 'translate-x-[3px]'
                        }`}
                      />
                    </button>
                  </label>
                </div>

                {/* Agent notifications: desktop app only (#244) */}
                {canNotify && (
                  <div data-setting="agent-notifications">
                    <label className="flex items-center justify-between gap-4">
                      <div>
                        <h3 className="text-sm font-semibold text-content">Agent notifications</h3>
                        <p className="text-xs text-content-muted mt-0.5">
                          When md-redline is in the background, notify me when an agent replies to a
                          thread, asks a question or finishes a review.
                        </p>
                      </div>
                      <button
                        role="switch"
                        aria-checked={settings.agentNotifications}
                        onClick={() => updateAgentNotifications(!settings.agentNotifications)}
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                          settings.agentNotifications ? 'bg-primary' : 'bg-border'
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
                            settings.agentNotifications ? 'translate-x-[18px]' : 'translate-x-[3px]'
                          }`}
                        />
                      </button>
                    </label>
                    {settings.agentNotifications && notificationPermission === 'denied' && (
                      <p className="text-xs text-content-secondary mt-1.5" data-notification-denied>
                        macOS has notifications for md-redline turned off. Turn them on in System
                        Settings, under Notifications.
                      </p>
                    )}
                    {settings.agentNotifications && notificationPermission === 'unknown' && (
                      <p
                        className="text-xs text-content-secondary mt-1.5"
                        data-notification-unanswered
                      >
                        macOS is waiting for you to allow notifications from md-redline. Allow them
                        in its prompt, or in System Settings, under Notifications.
                      </p>
                    )}
                  </div>
                )}

                <TrustedFolders homeDir={homeDir} onRemoved={onTrustedFolderRemoved} />
              </div>
            )}

            {activeSection === 'comments' && (
              <div className="space-y-6">
                {/* Enable Resolve */}
                <div>
                  <label className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-content">
                        Enable resolve workflow
                      </h3>
                      <p className="text-xs text-content-muted mt-0.5">
                        Comments carry an open or resolved state, and an agent marks each one it
                        addresses instead of deleting the marker. Turn this off to have addressed
                        comments removed from the file instead.
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={settings.enableResolve}
                      onClick={() => updateEnableResolve(!settings.enableResolve)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        settings.enableResolve ? 'bg-primary' : 'bg-border'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
                          settings.enableResolve ? 'translate-x-[18px]' : 'translate-x-[3px]'
                        }`}
                      />
                    </button>
                  </label>
                </div>

                {/* Quick Comment */}
                <div>
                  <label className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-content">Quick comment</h3>
                      <p className="text-xs text-content-muted mt-0.5">
                        Open the comment form immediately when text is selected, skipping the
                        "Comment" button.
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={settings.quickComment}
                      onClick={() => updateQuickComment(!settings.quickComment)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        settings.quickComment ? 'bg-primary' : 'bg-border'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
                          settings.quickComment ? 'translate-x-[18px]' : 'translate-x-[3px]'
                        }`}
                      />
                    </button>
                  </label>
                </div>

                {/* Critique (beta) */}
                <div>
                  <label className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-content">Critique (beta)</h3>
                      <p className="text-xs text-content-muted mt-0.5">
                        Lets your agent critique a document and hand you the decisions to make, one
                        card at a time. Restart your agent after turning this on.
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-label="Critique (beta)"
                      aria-checked={settings.enableFocus}
                      onClick={() => updateEnableFocus(!settings.enableFocus)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        settings.enableFocus ? 'bg-primary' : 'bg-border'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
                          settings.enableFocus ? 'translate-x-[18px]' : 'translate-x-[3px]'
                        }`}
                      />
                    </button>
                  </label>
                </div>

                {/* Comment Max Length */}
                <div>
                  <h3 className="text-sm font-semibold text-content mb-1">Comment Max Length</h3>
                  <p className="text-xs text-content-muted mb-2">
                    Maximum characters per comment. Long inline markers can confuse AI agents
                    parsing the file.
                  </p>
                  <input
                    type="number"
                    min="50"
                    max="10000"
                    value={draftMaxLength}
                    onChange={(e) => setDraftMaxLength(e.target.value)}
                    onBlur={handleMaxLengthBlur}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleMaxLengthBlur();
                        (e.target as HTMLInputElement).blur();
                      }
                    }}
                    className="w-32 text-sm px-3 py-1.5 rounded-md border border-border-subtle bg-surface text-content focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent"
                  />
                  <span className="text-xs text-content-muted ml-2">characters</span>
                </div>
              </div>
            )}

            {activeSection === 'reading' && (
              <div className="space-y-6">
                {/* Prose Typeface */}
                <div>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-content">Prose typeface</h3>
                      <p className="text-xs text-content-muted mt-0.5">
                        Typeface for rendered document text.
                      </p>
                    </div>
                    <div
                      role="group"
                      aria-label="Prose typeface"
                      className="flex rounded-lg border border-border overflow-hidden shrink-0"
                    >
                      {(['serif', 'sans'] as const).map((font) => (
                        <button
                          key={font}
                          onClick={() => updateProseFont(font)}
                          aria-pressed={settings.proseFont === font}
                          className={`px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-ring ${
                            settings.proseFont === font
                              ? 'bg-primary text-on-primary'
                              : 'bg-surface text-content-secondary hover:bg-tint'
                          }`}
                        >
                          {font === 'serif' ? 'Serif' : 'Sans'}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Prose Size */}
                <div>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-content">Prose size</h3>
                      <p className="text-xs text-content-muted mt-0.5">
                        Font size of rendered document text.
                      </p>
                    </div>
                    <div
                      role="group"
                      aria-label="Prose size"
                      className="flex rounded-lg border border-border overflow-hidden shrink-0"
                    >
                      {(['small', 'default', 'large'] as const).map((size) => (
                        <button
                          key={size}
                          onClick={() => updateProseSize(size)}
                          aria-pressed={settings.proseSize === size}
                          className={`px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-ring ${
                            settings.proseSize === size
                              ? 'bg-primary text-on-primary'
                              : 'bg-surface text-content-secondary hover:bg-tint'
                          }`}
                        >
                          {size === 'small' ? 'Small' : size === 'default' ? 'Default' : 'Large'}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Document Width */}
                <div>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-content">Document width</h3>
                      <p className="text-xs text-content-muted mt-0.5">
                        Maximum width of the rendered text column.
                      </p>
                    </div>
                    <div
                      role="group"
                      aria-label="Document width"
                      className="flex rounded-lg border border-border overflow-hidden shrink-0"
                    >
                      {(['narrow', 'default', 'wide'] as const).map((width) => (
                        <button
                          key={width}
                          onClick={() => updateDocWidth(width)}
                          aria-pressed={settings.docWidth === width}
                          className={`px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-ring ${
                            settings.docWidth === width
                              ? 'bg-primary text-on-primary'
                              : 'bg-surface text-content-secondary hover:bg-tint'
                          }`}
                        >
                          {width === 'narrow' ? 'Narrow' : width === 'default' ? 'Default' : 'Wide'}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Keep Line Breaks */}
                <div>
                  <label className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-content">Keep line breaks</h3>
                      <p className="text-xs text-content-muted mt-0.5">
                        Show a single line break in the file as a new line. Off follows standard
                        Markdown, which joins those lines into one paragraph.
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={settings.keepLineBreaks}
                      onClick={() => updateKeepLineBreaks(!settings.keepLineBreaks)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        settings.keepLineBreaks ? 'bg-primary' : 'bg-border'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
                          settings.keepLineBreaks ? 'translate-x-[18px]' : 'translate-x-[3px]'
                        }`}
                      />
                    </button>
                  </label>
                </div>

                {/* Render HTML comments. The list of tool directives that stay
                  hidden collapses to one row, so it can sit with the other
                  display settings without pushing the rest out of reach. */}
                <div>
                  <label className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-sm font-semibold text-content">Render HTML comments</h3>
                      <p className="text-xs text-content-muted mt-0.5">
                        Show{' '}
                        {/* Ligatures off: the code face draws <!-- and --> as arrow
                          glyphs, so the sample stops showing the syntax it names. */}
                        <code className="[font-variant-ligatures:none]">&lt;!-- notes --&gt;</code>{' '}
                        in the page, muted.
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={settings.renderHtmlComments}
                      onClick={() => updateRenderHtmlComments(!settings.renderHtmlComments)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        settings.renderHtmlComments ? 'bg-primary' : 'bg-border'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
                          settings.renderHtmlComments ? 'translate-x-[18px]' : 'translate-x-[3px]'
                        }`}
                      />
                    </button>
                  </label>

                  {settings.renderHtmlComments && (
                    <div className="mt-3 rounded-lg border border-border-subtle">
                      <button
                        type="button"
                        aria-expanded={showHiddenList}
                        onClick={() => setShowHiddenList((v) => !v)}
                        className="flex w-full items-center justify-between gap-4 rounded-lg px-3 py-2 text-left hover:bg-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ring"
                      >
                        <span className="text-xs font-semibold text-content">
                          Keep hidden: instructions for tools
                        </span>
                        <span className="flex items-center gap-1 text-xs text-content-muted">
                          {hiddenSummary} ·
                          <span className="text-content-secondary">
                            {showHiddenList ? 'Done' : 'Edit'}
                          </span>
                          <svg
                            aria-hidden="true"
                            className={`w-3 h-3 shrink-0 transition-transform ${
                              showHiddenList ? 'rotate-90' : ''
                            }`}
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth={2.5}
                          >
                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                          </svg>
                        </span>
                      </button>

                      {showHiddenList && (
                        <div className="px-3 pb-3">
                          <p className="text-xs text-content-muted">
                            Comments that start with these words are instructions for a tool, not
                            notes for you, so they stay hidden.
                          </p>

                          {/* One grid for every row, own words included: checkbox, a
                            w-36 name column, then the words. */}
                          <div className="mt-2">
                            {DEFAULT_HIDDEN_COMMENT_TOOLS.map((tool) => (
                              <label
                                key={tool.id}
                                className="flex cursor-pointer items-baseline gap-3 rounded-md px-1 py-1 hover:bg-tint"
                              >
                                <input
                                  type="checkbox"
                                  aria-label={`Keep ${tool.label} comments hidden`}
                                  checked={!hidden.shownTools.includes(tool.id)}
                                  onChange={() => toggleHiddenTool(tool.id)}
                                  className="relative top-[2px] h-3.5 w-3.5 shrink-0 accent-primary"
                                />
                                <span className="w-36 shrink-0 text-xs font-medium text-content">
                                  {tool.label}
                                </span>
                                <PrefixWords words={tool.prefixes} />
                              </label>
                            ))}

                            <div className="flex items-baseline gap-3 rounded-md px-1 py-1">
                              {/* Hidden, not removed, while there are no words, so the
                                row keeps the grid. */}
                              <input
                                type="checkbox"
                                aria-label="Keep your own words hidden"
                                checked={hidden.customEnabled}
                                disabled={hidden.custom.length === 0}
                                onChange={() =>
                                  updateHiddenComments({
                                    ...hidden,
                                    customEnabled: !hidden.customEnabled,
                                  })
                                }
                                className={`relative top-[2px] h-3.5 w-3.5 shrink-0 accent-primary ${
                                  hidden.custom.length === 0 ? 'invisible' : ''
                                }`}
                              />
                              <span className="w-36 shrink-0 text-xs font-medium text-content">
                                Your own
                              </span>
                              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                                {hidden.custom.map((word) => (
                                  <span
                                    key={word}
                                    className={`inline-flex items-center gap-1 rounded-full border border-border bg-surface py-0.5 pl-2 pr-1 ${
                                      hidden.customEnabled ? '' : 'opacity-50'
                                    }`}
                                  >
                                    <code className="text-[11px] text-content-secondary">
                                      {word}
                                    </code>
                                    <button
                                      aria-label={`Remove ${word}`}
                                      onClick={() => removeOwnWord(word)}
                                      className="flex h-3.5 w-3.5 items-center justify-center rounded-full text-content-muted hover:bg-tint hover:text-content"
                                    >
                                      <svg
                                        aria-hidden="true"
                                        className="h-2 w-2"
                                        viewBox="0 0 10 10"
                                        fill="none"
                                        stroke="currentColor"
                                        strokeWidth={1.6}
                                        strokeLinecap="round"
                                      >
                                        <path d="M2 2l6 6M8 2l-6 6" />
                                      </svg>
                                    </button>
                                  </span>
                                ))}
                                <input
                                  type="text"
                                  value={draftPrefix}
                                  aria-label="Add a word to keep hidden"
                                  placeholder="+ Add a word, e.g. TODO"
                                  onChange={(e) => setDraftPrefix(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key !== 'Enter') return;
                                    e.preventDefault();
                                    addOwnWord();
                                  }}
                                  className="w-44 rounded-full border border-dashed border-border bg-transparent px-2.5 py-0.5 text-[11px] text-content placeholder:text-content-muted focus-visible:border-solid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ring"
                                />
                                {/* Only Enter or this button adds a word. Leaving the field
                                  keeps the draft instead of saving it, so a half-typed word
                                  never starts hiding comments. */}
                                {draftPrefix.trim() && (
                                  <button
                                    type="button"
                                    onClick={addOwnWord}
                                    className="rounded-full border border-border px-2.5 py-0.5 text-[11px] font-medium text-content-secondary hover:bg-tint"
                                  >
                                    Add
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {activeSection === 'theme' && (
              <div>
                <h3 className="text-sm font-semibold text-content mb-1">Theme</h3>
                <p className="text-xs text-content-muted mb-4">
                  Choose a color theme for the interface.
                </p>

                {/* System theme */}
                <button
                  onClick={() => setTheme('system')}
                  className={`w-full text-left px-4 py-3 rounded-lg border-2 transition-colors mb-5 flex items-center gap-3 ${
                    theme === 'system'
                      ? 'border-primary bg-primary-bg'
                      : 'border-border hover:border-primary-border hover:bg-tint'
                  }`}
                >
                  <svg
                    className={`w-5 h-5 ${theme === 'system' ? 'text-primary-text' : 'text-content-muted'}`}
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.5}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M9 17.25v1.007a3 3 0 01-.879 2.122L7.5 21h9l-.621-.621A3 3 0 0115 18.257V17.25m6-12V15a2.25 2.25 0 01-2.25 2.25H5.25A2.25 2.25 0 013 15V5.25A2.25 2.25 0 015.25 3h13.5A2.25 2.25 0 0121 5.25z"
                    />
                  </svg>
                  <div>
                    <span
                      className={`text-sm font-medium ${theme === 'system' ? 'text-primary-text' : 'text-content'}`}
                    >
                      System
                    </span>
                    <p className="text-xs text-content-muted">Follows your OS appearance setting</p>
                  </div>
                  {theme === 'system' && (
                    <svg
                      className="w-3.5 h-3.5 ml-auto text-primary-text"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M4.5 12.75l6 6 9-13.5"
                      />
                    </svg>
                  )}
                </button>

                {/* Light themes */}
                <p className="text-xs font-medium text-content-muted uppercase tracking-wider mb-2">
                  Light
                </p>
                <div className="grid grid-cols-2 gap-3 mb-5">
                  {LIGHT_THEMES.map((t) => (
                    <button
                      key={t.key}
                      onClick={() => setTheme(t.key)}
                      className={`text-left px-4 py-3 rounded-lg border-2 transition-colors ${
                        theme === t.key
                          ? 'border-primary bg-primary-bg'
                          : 'border-border hover:border-primary-border hover:bg-tint'
                      }`}
                    >
                      <div className="flex items-center gap-2 mb-1.5">
                        <ThemePreview t={t} />
                      </div>
                      <span
                        className={`text-sm font-medium ${
                          theme === t.key ? 'text-primary-text' : 'text-content'
                        }`}
                      >
                        {t.label}
                      </span>
                      {theme === t.key && (
                        <svg
                          className="inline-block w-3.5 h-3.5 ml-1.5 text-primary-text"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M4.5 12.75l6 6 9-13.5"
                          />
                        </svg>
                      )}
                    </button>
                  ))}
                </div>

                {/* Dark themes */}
                <p className="text-xs font-medium text-content-muted uppercase tracking-wider mb-2">
                  Dark
                </p>
                <div className="grid grid-cols-2 gap-3">
                  {DARK_THEMES.map((t) => (
                    <button
                      key={t.key}
                      onClick={() => setTheme(t.key)}
                      className={`text-left px-4 py-3 rounded-lg border-2 transition-colors ${
                        theme === t.key
                          ? 'border-primary bg-primary-bg'
                          : 'border-border hover:border-primary-border hover:bg-tint'
                      }`}
                    >
                      <div className="flex items-center gap-2 mb-1.5">
                        <ThemePreview t={t} />
                      </div>
                      <span
                        className={`text-sm font-medium ${
                          theme === t.key ? 'text-primary-text' : 'text-content'
                        }`}
                      >
                        {t.label}
                      </span>
                      {theme === t.key && (
                        <svg
                          className="inline-block w-3.5 h-3.5 ml-1.5 text-primary-text"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M4.5 12.75l6 6 9-13.5"
                          />
                        </svg>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {activeSection === 'about' && (
              <div className="flex flex-col items-center text-center pt-8" data-settings-about>
                {/* The desktop app's own icon, so both About screens open the same way. */}
                <img src={appIcon} alt="" draggable={false} className="w-24 h-24 select-none" />
                <h3 className="mt-1 text-lg font-semibold text-content">md-redline</h3>
                <p className="mt-1 text-sm text-content-muted">
                  Review markdown with comments
                  <br />
                  your AI agent can read.
                </p>

                <dl className="mt-4 flex flex-wrap items-baseline justify-center gap-x-2 text-sm">
                  <div className="flex items-baseline gap-1.5">
                    <dt className="text-content-muted">Version</dt>
                    <dd className="text-content-secondary tabular-nums">
                      {serverVersion === null
                        ? '...'
                        : serverVersion === 'failed'
                          ? 'Unknown'
                          : serverVersion}
                    </dd>
                  </div>
                  {desktopVersion && (
                    <>
                      <span aria-hidden="true" className="text-content-muted">
                        ·
                      </span>
                      <div className="flex items-baseline gap-1.5">
                        <dt className="text-content-muted">Desktop app</dt>
                        <dd className="text-content-secondary tabular-nums">{desktopVersion}</dd>
                      </div>
                    </>
                  )}
                </dl>

                <ul className="mt-6 flex flex-wrap justify-center gap-2">
                  {aboutLinks.map((l) => (
                    <li key={l.href}>
                      <a
                        href={l.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm text-content-secondary transition-colors hover:bg-tint hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ring"
                      >
                        {l.icon}
                        {l.label}
                      </a>
                    </li>
                  ))}
                </ul>

                <p className="mt-8 text-xs text-content-muted">© 2026 Dennis Ju · MIT License</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
