import { useEffect, useLayoutEffect, useRef } from 'react';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, keymap, drawSelection } from '@codemirror/view';
import { history, historyKeymap, defaultKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { richMarkdown, richContext, setFocus, type RichContext } from './richMarkdown';
import { markerChipField } from './markerChips';
import { commentAnchors, activeCommentFacet, anchorRange } from './commentAnchors';
import { blockEditorTheme } from './theme';
import type { MermaidResult } from '../hooks/useMermaidRenderer';

interface Props {
  /** Full raw markdown, markers included. The editor buffer IS this text. */
  rawMarkdown: string;
  filePath?: string;
  /** Fired on every buffer change with the full new text. */
  onChange: (next: string) => void;
  activeCommentId: string | null;
  onHighlightClick?: (id: string) => void;
  mermaidSvgMap?: Map<string, MermaidResult>;
  /** Bumped after decorations land so the comments rail can re-measure. */
  onHighlightsPainted?: () => void;
}

// Code inside fences: a handful of token classes mapped onto theme tokens.
const codeHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword], class: 'cm-tok-keyword' },
  { tag: [t.string, t.special(t.string)], class: 'cm-tok-string' },
  { tag: [t.comment, t.lineComment, t.blockComment], class: 'cm-tok-comment' },
  { tag: [t.number, t.bool, t.null], class: 'cm-tok-number' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], class: 'cm-tok-function' },
  { tag: [t.typeName, t.className], class: 'cm-tok-type' },
  { tag: [t.propertyName, t.attributeName], class: 'cm-tok-property' },
]);

/**
 * The whole document as one CodeMirror 6 editor drawn as rendered prose. The
 * buffer is the raw markdown; syntax shows on the cursor's line and hides
 * elsewhere, comment markers are hidden atomic ranges, and their anchors are
 * painted like the rendered view's highlights.
 */
export function LiveEditor({
  rawMarkdown,
  filePath,
  onChange,
  activeCommentId,
  onHighlightClick,
  mermaidSvgMap,
  onHighlightsPainted,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const contextCompartment = useRef(new Compartment());
  const activeCompartment = useRef(new Compartment());

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const paintedRef = useRef(onHighlightsPainted);
  paintedRef.current = onHighlightsPainted;
  const clickRef = useRef(onHighlightClick);
  clickRef.current = onHighlightClick;

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const ctx: RichContext = { filePath, mermaidSvgMap };
    let paintRaf = 0;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: rawMarkdown,
        extensions: [
          history(),
          drawSelection(),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          markdown({ base: markdownLanguage, codeLanguages: languages }),
          syntaxHighlighting(codeHighlight),
          contextCompartment.current.of(richContext.of(ctx)),
          activeCompartment.current.of(activeCommentFacet.of(activeCommentId)),
          richMarkdown(),
          markerChipField,
          EditorView.atomicRanges.of((v) => v.state.field(markerChipField)),
          commentAnchors(),
          blockEditorTheme,
          EditorView.lineWrapping,
          EditorView.updateListener.of((u) => {
            if (u.focusChanged) {
              // Deferred: dispatching inside an update is not allowed.
              const focused = u.view.hasFocus;
              queueMicrotask(() => u.view.dispatch({ effects: setFocus.of(focused) }));
            }
            if (u.docChanged) onChangeRef.current(u.state.doc.toString());
            cancelAnimationFrame(paintRaf);
            paintRaf = requestAnimationFrame(() => paintedRef.current?.());
          }),
          EditorView.domEventHandlers({
            click: (e) => {
              const el = (e.target as HTMLElement).closest<HTMLElement>('[data-comment-ids]');
              const id = el?.dataset.commentIds?.split(',')[0];
              if (id) clickRef.current?.(id);
              return false;
            },
          }),
        ],
      }),
    });
    viewRef.current = view;
    // Spike-only debug handle so browser automation can reach the view.
    (host as HTMLDivElement & { cmView?: EditorView }).cmView = view;
    return () => {
      cancelAnimationFrame(paintRaf);
      view.destroy();
      viewRef.current = null;
    };
    // The view is created once; props are pushed in through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // External text changes (a comment inserted, a reload) land as the smallest
  // replace that turns the buffer into the new text, so the cursor stays put.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur === rawMarkdown) return;
    let start = 0;
    const max = Math.min(cur.length, rawMarkdown.length);
    while (start < max && cur[start] === rawMarkdown[start]) start++;
    let endCur = cur.length;
    let endNew = rawMarkdown.length;
    while (endCur > start && endNew > start && cur[endCur - 1] === rawMarkdown[endNew - 1]) {
      endCur--;
      endNew--;
    }
    view.dispatch({
      changes: { from: start, to: endCur, insert: rawMarkdown.slice(start, endNew) },
    });
  }, [rawMarkdown]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: contextCompartment.current.reconfigure(richContext.of({ filePath, mermaidSvgMap })),
    });
  }, [filePath, mermaidSvgMap]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const effects = [activeCompartment.current.reconfigure(activeCommentFacet.of(activeCommentId))];
    const range = activeCommentId ? anchorRange(view.state.doc.toString(), activeCommentId) : null;
    view.dispatch({
      effects: range ? [...effects, EditorView.scrollIntoView(range.from, { y: 'center' })] : effects,
    });
  }, [activeCommentId]);

  return <div ref={hostRef} className="mdr-live-editor" data-live-editor />;
}
