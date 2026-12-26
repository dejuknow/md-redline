import type { Page } from '@playwright/test';

/**
 * Measures where every block of the document sits, in the reading view and
 * in the editor, so a spec can assert that the two share one geometry. The
 * editor promises that switching modes moves nothing on the page: every
 * heading, paragraph, list item, quote, code block, table and diagram keeps
 * its top edge, and the page keeps its height. A regression of a fraction of
 * a pixel is visible as a flicker on the switch, so the tolerance is tight.
 *
 * Blocks are keyed by kind plus their first 40 characters of text; a widget
 * (table, diagram, rule) is keyed by kind plus its order in the document.
 * Positions are the top of the text, relative to the page: for the reading
 * view the element's box, for the editor the line box plus its top padding
 * (the editor carries headings' margins as padding on the line).
 */
export interface BlockPosition {
  key: string;
  top: number;
  height: number;
}

function dedupe(list: BlockPosition[]): BlockPosition[] {
  const seen = new Map<string, number>();
  for (const o of list) {
    const n = (seen.get(o.key) ?? 0) + 1;
    seen.set(o.key, n);
    if (n > 1) o.key += '#' + n;
  }
  return list;
}

export async function measureReadingBlocks(page: Page): Promise<BlockPosition[]> {
  const list = await page.evaluate(() => {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 40);
    const root = document.querySelector('.prose');
    const page = document.querySelector('[data-doc-page]');
    if (!root || !page) return [];
    const top0 = page.getBoundingClientRect().top;
    const out: { key: string; top: number; height: number }[] = [];
    let mermaid = 0;
    let hr = 0;
    let image = 0;
    const sel = 'h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,.table-scroll,.mermaid-block,hr';
    for (const el of root.querySelectorAll<HTMLElement>(sel)) {
      if (el.closest('.mermaid-block') && !el.classList.contains('mermaid-block')) continue;
      if (el.closest('table')) continue;
      const parent = el.parentElement?.tagName;
      if (el.tagName === 'P' && (parent === 'LI' || parent === 'BLOCKQUOTE')) continue;
      const r = el.getBoundingClientRect();
      let key: string;
      const onlyImage =
        el.tagName === 'P' &&
        el.childElementCount === 1 &&
        el.firstElementChild?.tagName === 'IMG' &&
        (el.textContent ?? '').trim() === '';
      if (el.classList.contains('mermaid-block')) key = 'MERMAID' + mermaid++;
      else if (onlyImage) key = 'IMAGE' + image++;
      else if (el.classList.contains('table-scroll'))
        key = 'TABLE:' + norm(el.querySelector('th,td')?.textContent ?? '');
      else if (el.tagName === 'HR') key = 'HR' + hr++;
      else if (el.tagName === 'PRE') key = 'PRE:' + norm(el.textContent?.split('\n')[0] ?? '');
      else if (el.tagName === 'BLOCKQUOTE') key = 'blockquote:' + norm(el.textContent ?? '');
      else if (el.tagName === 'LI')
        key =
          'li:' +
          norm(
            [...el.childNodes]
              .filter((n) => !/^(UL|OL)$/.test(n.nodeName))
              .map((n) => n.textContent)
              .join(''),
          );
      else key = el.tagName.toLowerCase() + ':' + norm(el.textContent ?? '');
      // A heading's text starts below the margin the editor carries as
      // padding, and a code block's below its own padding.
      const pt = el.tagName === 'PRE' ? parseFloat(getComputedStyle(el).paddingTop) : 0;
      out.push({ key, top: r.top - top0 + pt, height: r.height });
    }
    return out;
  });
  return dedupe(list);
}

export async function measureEditorBlocks(page: Page): Promise<BlockPosition[]> {
  const list = await page.evaluate(() => {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 40);
    const root = document.querySelector('[data-live-editor] .cm-content');
    const page = document.querySelector('[data-doc-page]');
    if (!root || !page) return [];
    const top0 = page.getBoundingClientRect().top;
    const out: { key: string; top: number; height: number; y: number }[] = [];
    let prevClass: string | null = null;
    let prevBlank = true;
    // A fence's code lines sit in the box they scroll sideways in.
    const lines = [...root.children].flatMap((el) =>
      el.classList.contains('cm-md-code-scroll') ? [...el.children] : [el],
    ) as HTMLElement[];
    for (const el of lines) {
      const r = el.getBoundingClientRect();
      const pt = el.classList.contains('cm-line') ? parseFloat(getComputedStyle(el).paddingTop) : 0;
      const rec = (key: string) =>
        out.push({ key, top: r.top - top0 + pt, height: r.height, y: r.top - top0 });
      if (!el.classList.contains('cm-line')) {
        if (el.classList.contains('cm-md-block-mermaid')) rec('MERMAID?');
        else if (el.classList.contains('cm-md-block-image')) rec('IMAGE?');
        else if (el.classList.contains('cm-md-block-table'))
          rec('TABLE:' + norm(el.querySelector('th,td')?.textContent ?? ''));
        prevBlank = true;
        prevClass = 'widget';
        continue;
      }
      // A list marker is followed by a word joiner (.cm-md-gutter).
      const text = (el.textContent ?? '')
        .replace(/\u2060/g, '')
        .replace(/^\s*•\s?/, '')
        .replace(/^\s*\d+\.\s*/, '');
      const blank = el.textContent === '';
      const cls =
        [...el.classList].find((c) =>
          /^cm-md-(h\d|li|quote|code|fence|fence-open|frontmatter|source)$/.test(c),
        ) ?? 'p';
      if (el.querySelector('.cm-md-hr')) {
        rec('HR?');
        prevBlank = true;
        continue;
      }
      if (blank || el.classList.contains('cm-md-marker-line')) {
        prevBlank = true;
        prevClass = null;
        continue;
      }
      const m = /^cm-md-h(\d)$/.exec(cls);
      // The caret's own heading shows its hashes as text; the others carry
      // them in the margin.
      if (m) rec('h' + m[1] + ':' + norm(text.replace(/^#+\s*/, '')));
      else if (cls === 'cm-md-li') rec('li:' + norm(text));
      else if (cls === 'cm-md-quote') {
        if (prevClass !== 'cm-md-quote') rec('blockquote:' + norm(text.replace(/^>\s?/, '')));
      } else if (el.classList.contains('cm-md-fence-open')) {
        /* the fence line itself has no reading-view counterpart */
      } else if (cls === 'cm-md-code') {
        if (prevClass === 'cm-md-fence-open') rec('PRE:' + norm(text));
      } else if (cls === 'p' && (prevBlank || prevClass !== 'p')) rec('p:' + norm(text));
      prevBlank = false;
      prevClass = el.classList.contains('cm-md-fence-open') ? 'cm-md-fence-open' : cls;
    }
    return out;
  });
  let mi = 0;
  let hi = 0;
  let ii = 0;
  const ordered = [...list]
    .sort((a, b) => a.y - b.y)
    .map(({ key, top, height }) => ({
      key:
        key === 'MERMAID?'
          ? 'MERMAID' + mi++
          : key === 'HR?'
            ? 'HR' + hi++
            : key === 'IMAGE?'
              ? 'IMAGE' + ii++
              : key,
      top,
      height,
    }));
  return dedupe(ordered);
}

export interface ParityReport {
  matched: number;
  missing: string[];
  /** Blocks whose top moved by more than `tolerance`, worst first. */
  shifted: { key: string; read: number; edit: number; d: number }[];
}

export function compareBlocks(
  reading: BlockPosition[],
  editing: BlockPosition[],
  tolerance: number,
): ParityReport {
  const byKey = new Map(editing.map((e) => [e.key, e]));
  const missing: string[] = [];
  const shifted: ParityReport['shifted'] = [];
  let matched = 0;
  for (const r of reading) {
    const e = byKey.get(r.key);
    if (!e) {
      missing.push(r.key);
      continue;
    }
    matched += 1;
    const d = Math.round((e.top - r.top) * 100) / 100;
    if (Math.abs(d) > tolerance) shifted.push({ key: r.key, read: r.top, edit: e.top, d });
  }
  shifted.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
  return { matched, missing, shifted };
}

/**
 * Bands of the prose column that differ between two screenshots of it, in
 * CSS pixels from the clip's top-left. A row counts when more than a few of
 * its pixels change colour by more than a small amount, so anti-aliasing
 * noise is ignored and a line of text that moved is not; the band also
 * records how far left and right the differences reach, which tells a
 * moved line (the whole width) from a changed glyph.
 */
export interface DiffBand {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export async function differingRows(
  page: Page,
  before: Buffer,
  after: Buffer,
  clipWidth: number,
): Promise<DiffBand[]> {
  const { rows, scale } = await page.evaluate(
    async ([a, b, clipWidth]) => {
      const load = (s: string) =>
        new Promise<HTMLImageElement>((res) => {
          const i = new Image();
          i.onload = () => res(i);
          i.src = 'data:image/png;base64,' + s;
        });
      const [ia, ib] = await Promise.all([load(a), load(b)]);
      // The two shots are clips of the same box; a size difference is a
      // column that changed width, which is itself a failure.
      if (ia.width !== ib.width || ia.height !== ib.height) {
        throw new Error(
          `screenshots differ in size: ${ia.width}x${ia.height} vs ${ib.width}x${ib.height}`,
        );
      }
      const w = ia.width;
      const h = ia.height;
      const pixels = (img: HTMLImageElement) => {
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const g = c.getContext('2d')!;
        g.drawImage(img, 0, 0);
        return g.getImageData(0, 0, w, h).data;
      };
      const da = pixels(ia);
      const db = pixels(ib);
      const out: { y: number; left: number; right: number }[] = [];
      for (let y = 0; y < h; y++) {
        let diff = 0;
        let left = Infinity;
        let right = -1;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const d =
            Math.abs(da[i] - db[i]) +
            Math.abs(da[i + 1] - db[i + 1]) +
            Math.abs(da[i + 2] - db[i + 2]);
          if (d > 40) {
            diff++;
            if (x < left) left = x;
            if (x > right) right = x;
          }
        }
        if (diff > 3) out.push({ y, left, right });
      }
      // Device pixels per CSS pixel, from the image itself: the screenshot
      // is taken at the device scale, which the test cannot choose.
      return { rows: out, scale: w / clipWidth };
    },
    [before.toString('base64'), after.toString('base64'), clipWidth] as const,
  );
  const bands: { top: number; bottom: number; left: number; right: number }[] = [];
  for (const r of rows) {
    const last = bands[bands.length - 1];
    if (last && r.y - last.bottom <= 2) {
      last.bottom = r.y;
      last.left = Math.min(last.left, r.left);
      last.right = Math.max(last.right, r.right);
    } else bands.push({ top: r.y, bottom: r.y, left: r.left, right: r.right });
  }
  return bands.map((b) => ({
    top: Math.floor(b.top / scale),
    bottom: Math.ceil(b.bottom / scale),
    left: Math.floor(b.left / scale),
    right: Math.ceil(b.right / scale),
  }));
}
