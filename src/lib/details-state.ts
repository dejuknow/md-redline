/**
 * Which `<details>` stand open, kept across a switch between reading and
 * editing (each draws the page anew) and across the editor redrawing one.
 * Known by its file and its text, so the same one is found again wherever it
 * is drawn.
 */
const states = new Map<string, boolean>();
const MOST = 5000;

/** What is drawn around the text, or on it, in one view and not the other. */
const NOT_TEXT = 'button, svg, style';

/** What `details`, in the file at `path`, is known by. */
export function detailsKey(details: Element, path = ''): string {
  let el = details;
  if (details.querySelector(NOT_TEXT)) {
    el = details.cloneNode(true) as Element;
    for (const e of el.querySelectorAll(NOT_TEXT)) e.remove();
  }
  return `${path}\n${(el.textContent ?? '').replace(/\s+/g, '')}`;
}

/** Whether the reader left it open, or undefined for one never seen. */
export const detailsOpen = (key: string): boolean | undefined => states.get(key);

export function rememberDetails(key: string, open: boolean): void {
  if (states.size > MOST) states.clear();
  states.set(key, open);
}

/** Keeps how each `<details>` under `root`, the page of `path`, stands. */
export function captureDetails(root: ParentNode, path?: string): void {
  for (const d of root.querySelectorAll('details')) rememberDetails(detailsKey(d, path), d.open);
}

/** Puts each `<details>` under `root` as it was left. */
export function restoreDetails(root: ParentNode, path?: string): void {
  for (const d of root.querySelectorAll('details')) {
    const open = detailsOpen(detailsKey(d, path));
    if (open !== undefined && open !== d.open) d.open = open;
  }
}

/** Each `<details>` under `root`, by its summary and which of those alike it is. */
function byTitle(root: ParentNode): Map<string, HTMLDetailsElement> {
  const found = new Map<string, HTMLDetailsElement>();
  const alike = new Map<string, number>();
  for (const d of root.querySelectorAll('details')) {
    const title = d.querySelector('summary')?.textContent?.trim() ?? '';
    const nth = alike.get(title) ?? 0;
    alike.set(title, nth + 1);
    found.set(`${nth} ${title}`, d);
  }
  return found;
}

/**
 * Notes how each `<details>` under `root` stands, and returns what puts them
 * back so once the page is built again. Found by title, not by text as above:
 * the reader can be in one whose text an agent has just changed.
 */
export function holdFolds(root: ParentNode): () => void {
  const stood = new Map([...byTitle(root)].map(([title, d]) => [title, d.open]));
  return () => {
    if (stood.size === 0) return;
    for (const [title, d] of byTitle(root)) {
      const open = stood.get(title);
      if (open !== undefined && open !== d.open) d.open = open;
    }
  };
}

/** The closed `<details>` that hide `el`: not one whose summary it is in. */
function foldsOver(el: Element): HTMLDetailsElement[] {
  const folds: HTMLDetailsElement[] = [];
  for (let d = el.closest('details'); d; d = d.parentElement?.closest('details') ?? null)
    if (!d.open && el.closest('summary')?.parentElement !== d) folds.push(d);
  return folds;
}

/** Whether `el` is in a closed `<details>`: it has a box there all the same. */
export const foldedAway = (el: Element): boolean => foldsOver(el).length > 0;

/** Opens what hides `el`, so that it can be gone to. */
export function unfold(el: Element): void {
  for (const d of foldsOver(el)) d.open = true;
}
