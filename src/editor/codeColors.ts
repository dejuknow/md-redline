import { syntaxTree } from '@codemirror/language';
import type { EditorState, Extension } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { addBlock, CODE_BLOCKS, textNodes } from '../lib/code-blocks';
import { addRanges, canPaintCode, clearCode, noRanges, paintCode } from '../lib/code-paint';
import { codeLanguage, codeTokens, isTooLong } from '../lib/code-tokens';

/** Longer code in the file's own HTML stays plain here: it is drawn, and would be
 *  coloured, all at once, where the document's own code is as it comes near. */
const LONGEST_IN_HTML = 10_000;

/** Colours the document's code as the reading view does (see lib/code-paint.ts),
 *  from the editor's own parse of it, on the lines it has drawn. */
export function codeColors(): Extension {
  if (!canPaintCode()) return [];
  let painted: EditorState | null = null;
  const repaint = (view: EditorView) => {
    painted = view.state;
    paint(view);
  };
  return [
    ViewPlugin.define((view) => {
      again.set(view, () => view.contentDOM.isConnected && repaint(view));
      return { docViewUpdate: repaint, destroy: () => clearCode(view.contentDOM) };
    }),
    // After the plugin's hook, which has painted any lines drawn anew: for a parse
    // that comes in with none to draw, once a grammar has loaded say.
    EditorView.updateListener.of(({ view, startState, state }) => {
      if (painted !== state && syntaxTree(startState) !== syntaxTree(state)) repaint(view);
    }),
  ];
}

const again = new WeakMap<EditorView, () => void>();

/** For what changes the text of a widget with no update of the editor's own. */
export const recolorCode = (view: EditorView) => again.get(view)?.();

function paint(view: EditorView): void {
  const ranges = noRanges();
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (n) => {
        if (n.name !== 'FencedCode') return;
        paintFence(view, n.node, Math.max(from, n.from), Math.min(to, n.to), ranges);
        return false;
      },
    });
  }
  for (const code of view.contentDOM.querySelectorAll<HTMLElement>(CODE_BLOCKS)) {
    // Once more when the grammar it waits for is there.
    if (code.textContent!.length <= LONGEST_IN_HTML) addBlock(ranges, code, again.get(view)!);
  }
  paintCode(view.contentDOM, ranges);
}

function paintFence(
  view: EditorView,
  fence: SyntaxNode,
  from: number,
  to: number,
  into: ReturnType<typeof noRanges>,
): void {
  const { state } = view;
  const read = (a: number, b: number) => state.sliceDoc(a, b);
  const info = fence.getChild('CodeInfo');
  const language = info && codeLanguage(read(info.from, info.to));
  if (!language) return;
  // One node, or one a line, with its line end, in a list item or a quote.
  const code = fence.getChildren('CodeText');
  if (isTooLong(code.map((part) => read(part.from, part.to)).join(''))) return;
  // Not the fence's own lines: in a list or a quote those have a kind too, theirs.
  const tokens = code.flatMap((part) => {
    const [start, end] = [Math.max(from, part.from), Math.min(to, part.to)];
    return start < end ? codeTokens(syntaxTree(state), language, read, start, end) : [];
  });
  if (tokens.length === 0) return;
  for (let line = state.doc.lineAt(from); ; line = state.doc.line(line.number + 1)) {
    const at = view.domAtPos(line.from).node;
    const el = (at instanceof Element ? at : at.parentElement)?.closest('.cm-line');
    if (el) {
      for (const node of textNodes(el)) {
        const start = view.posAtDOM(node);
        // What a widget draws in the line is not the document's text.
        if (read(start, start + node.data.length) === node.data)
          addRanges(into, node, start, tokens);
      }
    }
    if (line.to >= to) return;
  }
}
