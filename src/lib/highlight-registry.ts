type HighlightRegistry = { set(name: string, h: unknown): void; delete(name: string): void };
type HighlightCtor = new (...ranges: AbstractRange[]) => { add(range: AbstractRange): void };

/**
 * The CSS Custom Highlight API, when the browser has it: the registry that
 * `::highlight(name)` rules paint from, and the constructor for an entry.
 * Null where it is missing (older engines, jsdom).
 */
export function highlightRegistry(): {
  highlights: HighlightRegistry;
  Highlight: HighlightCtor;
} | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Highlight = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  return css?.highlights && Highlight ? { highlights: css.highlights, Highlight } : null;
}
