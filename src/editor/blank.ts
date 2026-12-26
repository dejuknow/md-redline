/** Whether a line is blank to markdown: spaces and tabs only. Any other space
 *  (a no-break one, a line separator) is text, and its line a paragraph's. */
export const isBlank = (text: string): boolean => !/[^ \t]/.test(text);
