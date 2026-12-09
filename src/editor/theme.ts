import { EditorView } from '@codemirror/view';

/**
 * Minimal CM6 theme for LiveEditor, the whole-document editor: it inherits
 * the surrounding rendered-prose typography and colors so the buffer reads
 * like the rest of the document instead of a code editor. Detailed
 * per-construct styling (heading sizes, bold weight, fence backgrounds) is
 * layered via the app stylesheet targeting `.mdr-live-editor`, including the
 * caret color, which this theme leaves alone.
 */
export const liveEditorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'inherit',
    fontSize: 'inherit',
    fontFamily: 'inherit',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-content': {
    padding: '0',
    fontFamily: 'inherit',
  },
  '.cm-line': { padding: '0' },
});
