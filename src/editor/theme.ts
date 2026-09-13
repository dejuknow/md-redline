import { EditorView } from '@codemirror/view';

/**
 * Minimal CM6 theme: the editor inherits the surrounding rendered-prose
 * typography and colors so an open block reads like the rest of the document.
 * Detailed per-construct styling (heading sizes, bold weight) is layered via the
 * app stylesheet targeting `.mdr-block-editor`.
 */
export const blockEditorTheme = EditorView.theme({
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
    caretColor: 'currentColor',
  },
  '.cm-line': { padding: '0' },
});
