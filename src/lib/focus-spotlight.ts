const HEADING = /^H[1-6]$/;

function level(el: Element): number {
  return Number(el.tagName[1]);
}

/**
 * The section a rendered element sits in: its nearest preceding heading and
 * every top-level block up to the next heading of the same or a higher
 * level. Works on the viewer's top-level children, so nested marks are
 * resolved to the block that contains them.
 */
export function sectionOf(
  root: HTMLElement,
  target: Element | null,
): { heading: HTMLElement | null; blocks: HTMLElement[] } {
  const blocks = [...root.children] as HTMLElement[];
  if (!target) return { heading: null, blocks: [] };
  const owner = blocks.find((b) => b === target || b.contains(target));
  if (!owner) return { heading: null, blocks: [] };
  const start = blocks.indexOf(owner);
  let headIdx = -1;
  for (let i = start; i >= 0; i--) {
    if (HEADING.test(blocks[i].tagName)) {
      headIdx = i;
      break;
    }
  }
  if (headIdx < 0) {
    // Preamble: everything before the first heading.
    const end = blocks.findIndex((b) => HEADING.test(b.tagName));
    return { heading: null, blocks: blocks.slice(0, end < 0 ? blocks.length : end) };
  }
  const lvl = level(blocks[headIdx]);
  let end = blocks.length;
  for (let i = headIdx + 1; i < blocks.length; i++) {
    if (HEADING.test(blocks[i].tagName) && level(blocks[i]) <= lvl) {
      end = i;
      break;
    }
  }
  return { heading: blocks[headIdx], blocks: blocks.slice(headIdx, end) };
}

export function sectionLabel(root: HTMLElement, target: Element | null): string {
  const { heading } = sectionOf(root, target);
  const text = heading?.textContent?.trim() ?? '';
  return text ? `§${text}` : '';
}

export function clearSpotlight(root: HTMLElement): void {
  for (const el of root.querySelectorAll('.focus-dim')) el.classList.remove('focus-dim');
}

/**
 * Dim every top-level block outside the target's section, except blocks
 * holding a kept range. Null clears.
 */
export function applySpotlight(
  root: HTMLElement,
  target: Element | null,
  keep: readonly Range[] = [],
): void {
  clearSpotlight(root);
  if (!target) return;
  const lit = new Set(sectionOf(root, target).blocks);
  if (lit.size === 0) return;
  // A cited passage outside the section keeps its whole block undimmed.
  for (const range of keep) {
    for (const node of [range.startContainer, range.endContainer]) {
      const owner = [...root.children].find((b) => b === node || b.contains(node));
      if (owner) lit.add(owner as HTMLElement);
    }
  }
  for (const block of root.children) {
    if (!lit.has(block as HTMLElement)) block.classList.add('focus-dim');
  }
}
