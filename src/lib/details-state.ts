/**
 * Which `<details>` the reader has opened or closed, kept across a switch
 * between reading and editing (each draws the page anew) and across the
 * editor redrawing one. Known by its text, so the same one is found again
 * wherever it is drawn; a summary alone stands for one whose text was edited
 * since.
 */
const states = new Map<string, boolean>();
const MOST = 5000;

/** What is drawn around the text, or on it, in one view and not the other. */
const NOT_TEXT = 'button, svg, style';

function textOf(el: Element): string {
  if (!el.querySelector(NOT_TEXT)) return (el.textContent ?? '').replace(/\s+/g, '');
  const copy = el.cloneNode(true) as Element;
  for (const e of copy.querySelectorAll(NOT_TEXT)) e.remove();
  return (copy.textContent ?? '').replace(/\s+/g, '');
}

export interface DetailsKey {
  text: string;
  summary: string;
}

/** What `details` is known by. */
export function detailsKey(details: Element): DetailsKey {
  const summary = details.querySelector(':scope > summary');
  return { text: `t:${textOf(details)}`, summary: `s:${summary ? textOf(summary) : ''}` };
}

/** Whether the reader left it open, or undefined for one never seen. */
export function detailsOpen({ text, summary }: DetailsKey): boolean | undefined {
  return states.get(text) ?? states.get(summary);
}

export function rememberDetails(key: DetailsKey, open: boolean): void {
  if (states.size > MOST) states.clear();
  states.set(key.text, open);
  states.set(key.summary, open);
}

/** Keeps how each `<details>` under `root` stands. */
export function captureDetails(root: ParentNode): void {
  const all = [...root.querySelectorAll('details')].map((d) => ({ d, key: detailsKey(d) }));
  for (const { d, key } of all) rememberDetails(key, d.open);
  // Of several with one summary, an open one speaks for it.
  for (const { d, key } of all) if (d.open) states.set(key.summary, true);
}

/** Puts each `<details>` under `root` as it was left. */
export function restoreDetails(root: ParentNode): void {
  for (const d of root.querySelectorAll('details')) {
    const open = detailsOpen(detailsKey(d));
    if (open !== undefined && open !== d.open) d.open = open;
  }
}
