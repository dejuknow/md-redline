import type { Text } from '@codemirror/state';

/** Whether a line is blank to markdown: spaces and tabs only. Any other space
 *  (a no-break one, a line separator) is text, and its line a paragraph's. */
export const isBlank = (text: string): boolean => !/[^ \t]/.test(text);

/** How many blank lines the document opens with, or 0 when it is all blank. */
export function leadingBlanks(doc: Text): number {
  let n = 0;
  while (n < doc.lines && isBlank(doc.line(n + 1).text)) n++;
  return n < doc.lines ? n : 0;
}
