import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Contrast floors checked against every shipped theme: the rendered
 * frontmatter block here, ordinary HTML comments further down (#125), and the
 * resolved mark on file tabs (#160).
 *
 * The block's first version used --theme-text-muted on --theme-bg-secondary,
 * which measures 2.18:1 on Solarized and failed AA on six of the eight themes.
 * The prose counters and bullets had already been moved off muted for exactly
 * this reason (see the comment above --tw-prose-counters in index.css), so it
 * was the codebase making the same mistake twice.
 *
 * The colours are read out of the `.doc-frontmatter` rule rather than named
 * here. Asserting on --theme-text-secondary by name would pass just as happily
 * after someone set the block back to muted, which is the one regression this
 * file exists to catch. It lives under server/ because it reads a file off
 * disk, and only the node tsconfig covers that.
 */
const CSS = readFileSync(join(__dirname, '..', 'src', 'index.css'), 'utf-8');

function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h;
  const channels = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
  const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

interface Theme {
  name: string;
  vars: Record<string, string>;
  /** The block's own text, for the few values that are not hex (the rgba tint). */
  body: string;
}

function themeBlocks(): Theme[] {
  const blocks: Theme[] = [];
  const re = /(:root, \[data-theme="light"\]|\[data-theme="[a-z-]+"\])\s*\{([\s\S]*?)\n\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(CSS)) !== null) {
    const name = /"([a-z-]+)"/.exec(match[1])?.[1] ?? 'light';
    const vars: Record<string, string> = {};
    for (const v of match[2].matchAll(/--theme-([a-z-]+):\s*(#[0-9a-fA-F]{3,8})/g)) {
      vars[v[1]] = v[2];
    }
    if (vars['bg-secondary']) blocks.push({ name, vars, body: match[2] });
  }
  return blocks;
}

/** Body of a CSS rule, located by its selector. */
function ruleBody(selector: string): string {
  const start = CSS.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`no rule for ${selector}`);
  return CSS.slice(start, CSS.indexOf('\n}', start));
}

/** Which --theme-* variable a property in that rule resolves to. */
function themeVarFor(selector: string, property: string): string {
  // Anchored to line start: an unanchored `color:` also matches inside
  // `background-color:`, which silently reads the background as the ink and
  // makes every contrast ratio 1.
  const match = new RegExp(`\\n\\s*${property}:\\s*var\\(--theme-([a-z-]+)\\)`).exec(
    ruleBody(selector),
  );
  if (!match) throw new Error(`no ${property} in ${selector}`);
  return match[1];
}

describe('frontmatter block contrast', () => {
  const themes = themeBlocks();
  const background = themeVarFor('.doc-frontmatter', 'background-color');
  const valueInk = themeVarFor('.doc-frontmatter', 'color');
  const keyInk = themeVarFor('.doc-frontmatter__key', 'color');

  it('finds every shipped theme', () => {
    expect(themes.length).toBe(8);
  });

  it('reads its colours out of the rule', () => {
    expect(background).toBe('bg-secondary');
    expect(themes[0].vars[valueInk]).toBeTruthy();
    expect(themes[0].vars[keyInk]).toBeTruthy();
  });

  it.each(themes.map((t) => [t.name, t] as const))('reads legibly on %s', (_name, theme) => {
    // 4.3 is the floor Solarized sets with text-secondary, the same ink the app
    // already ships for body copy. Below that is a regression, not a trade-off.
    expect(contrast(theme.vars[valueInk], theme.vars[background])).toBeGreaterThan(4.3);
    expect(contrast(theme.vars[keyInk], theme.vars[background])).toBeGreaterThan(4.5);
  });
});

/**
 * A rule's `color`, resolved against one theme: either a single theme variable
 * or a `color-mix(in srgb, ...)` of two, mixed per channel the way the browser
 * does in srgb. Resolving the mix here keeps the test honest about what the
 * rule actually draws, rather than about which variable it names.
 */
function inkFor(selector: string, theme: Theme): string {
  const body = ruleBody(selector);
  const color = /\n\s*color:\s*([^;]+);/.exec(body)?.[1].trim();
  if (!color) throw new Error(`no color in ${selector}`);
  const single = /^var\(--theme-([a-z-]+)\)$/.exec(color);
  if (single) return theme.vars[single[1]];
  const mixed =
    /^color-mix\(in srgb,\s*var\(--theme-([a-z-]+)\)\s+(\d+)%,\s*var\(--theme-([a-z-]+)\)\)$/.exec(
      color,
    );
  if (!mixed) throw new Error(`unsupported color in ${selector}: ${color}`);
  const share = Number(mixed[2]) / 100;
  const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const a = channels(theme.vars[mixed[1]]);
  const b = channels(theme.vars[mixed[3]]);
  return `#${a
    .map((c, i) =>
      Math.round(c * share + b[i] * (1 - share))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

/**
 * Ordinary HTML comments in the rendered view (#125). Their text is body copy,
 * so it needs the 4.5:1 AA minimum on every theme. Its first colour, a mix of
 * text-secondary and text-faint, measured 3.88 on Solarized and 4.06 on GitHub.
 */
/**
 * The ink the `<!--` and `-->` delimiters draw in: the color of any rule that
 * targets the comment's ::before, else the comment's own, which generated
 * content inherits. Found by scanning selector lists, so a rule shared by
 * ::before and ::after counts as well as one for ::before alone.
 */
function delimiterInk(theme: Theme): string {
  for (const rule of CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = rule[1].split(',').map((sel) => sel.trim());
    if (!selectors.includes('.doc-html-comment::before')) continue;
    const color = /(?:^|\n|;)\s*color:\s*var\(--theme-([a-z-]+)\)/.exec(rule[2]);
    if (color) return theme.vars[color[1]];
  }
  return inkFor('.doc-html-comment', theme);
}

describe('rendered HTML comment contrast', () => {
  const themes = themeBlocks();

  it.each(themes.map((t) => [t.name, t] as const))('comment text reads on %s', (_name, theme) => {
    expect(contrast(inkFor('.doc-html-comment', theme), theme.vars.bg)).toBeGreaterThanOrEqual(4.5);
  });

  // The delimiters are readable syntax: they are what tells a comment apart
  // from the prose around it, so they get the text minimum too, not the 3:1
  // for graphics. In text-faint they measured 1.64 to 2.25.
  it.each(themes.map((t) => [t.name, t] as const))('delimiters read on %s', (_name, theme) => {
    expect(contrast(delimiterInk(theme), theme.vars.bg)).toBeGreaterThanOrEqual(4.5);
  });

  // The raw view colors the whole comment, body and delimiters, with one rule
  // on the same sheet background.
  it.each(themes.map((t) => [t.name, t] as const))(
    'raw view comment reads on %s',
    (_name, theme) => {
      expect(contrast(inkFor('.raw-html-comment', theme), theme.vars.bg)).toBeGreaterThanOrEqual(
        4.5,
      );
    },
  );
});

/**
 * The resolved mark on a file tab (#160) is a check whose meaning is its shape,
 * so it needs the 3:1 non-text minimum on every surface a tab sits on: the
 * active tab (--theme-bg), an inactive one on the tab bar (--theme-bg-secondary)
 * and an inactive one under the pointer (--theme-tint over the bar). The success
 * green first measured 2.51 on Sepia, 2.62 on Solarized and 2.70 on a hovered
 * Light tab. The ink is read off the component's class, the way the rules above
 * are read off index.css, so moving the mark to another color is checked too.
 */
function resolvedMarkInk(theme: Theme): string {
  const source = readFileSync(join(__dirname, '..', 'src', 'components', 'TabBar.tsx'), 'utf-8');
  const className = /data-resolved-mark[^>]*className="([^"]*)"/.exec(source)?.[1];
  const utility = className && /(?:^|\s)text-([a-z-]+)/.exec(className)?.[1];
  if (!utility) throw new Error('no text color on the resolved mark');
  const themeVar = new RegExp(`--color-${utility}:\\s*var\\(--theme-([a-z-]+)\\)`).exec(CSS)?.[1];
  if (!themeVar) throw new Error(`no --color-${utility} in index.css`);
  return theme.vars[themeVar];
}

/** One of the theme's rgba fills laid over a hex background, as the browser paints it. */
function fillOver(base: string, theme: Theme, name: string): string {
  const tint = new RegExp(
    `--theme-${name}:\\s*rgba\\((\\d+),\\s*(\\d+),\\s*(\\d+),\\s*([\\d.]+)\\)`,
  ).exec(theme.body);
  if (!tint) throw new Error(`no rgba ${name} in ${theme.name}`);
  const alpha = Number(tint[4]);
  return `#${[1, 3, 5]
    .map((i, c) =>
      Math.round(Number(tint[c + 1]) * alpha + parseInt(base.slice(i, i + 2), 16) * (1 - alpha))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

const tintOver = (base: string, theme: Theme) => fillOver(base, theme, 'tint');

describe('resolved tab mark contrast', () => {
  const themes = themeBlocks();

  it.each(themes.map((t) => [t.name, t] as const))(
    'reads on the active, inactive and hovered tab on %s',
    (_name, theme) => {
      const ink = resolvedMarkInk(theme);
      const surfaces = [
        theme.vars.bg,
        theme.vars['bg-secondary'],
        tintOver(theme.vars['bg-secondary'], theme),
      ];
      for (const surface of surfaces) {
        expect(contrast(ink, surface)).toBeGreaterThanOrEqual(3);
      }
    },
  );
});

/** The theme variable behind a Tailwind color name (`text-content` -> `text`). */
function varOf(utility: string): string {
  const name = new RegExp(`--color-${utility}:\\s*var\\(--theme-([a-z-]+)\\)`).exec(CSS)?.[1];
  if (!name) throw new Error(`no --color-${utility} in index.css`);
  return name;
}

// Small text on a fill that is not one of the theme's flat surfaces (#312).
// The classes are read from the components, as the resolved mark's are.
describe('counts and labels on composited fills', () => {
  const themes = themeBlocks().map((t) => [t.name, t] as const);
  const source = (file: string) =>
    readFileSync(join(__dirname, '..', 'src', 'components', file), 'utf-8');

  it.each(themes)("an active tab's comment count reads at 4.5:1 on %s", (_name, theme) => {
    const pills = [...source('TabBar.tsx').matchAll(/'bg-(primary-bg-strong) text-([a-z-]+)'/g)];
    expect(pills.length).toBeGreaterThan(0);
    for (const [, fill, ink] of pills) {
      const pill = fillOver(theme.vars.bg, theme, varOf(fill));
      expect(contrast(theme.vars[varOf(ink)], pill)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(themes)("the file opener's group labels read at 4.5:1 on %s", (_name, theme) => {
    const labels = [
      ...source('FileOpener.tsx').matchAll(
        /"text-\[10px\] font-semibold text-([a-z-]+) uppercase/g,
      ),
      ...source('FileOpener.tsx').matchAll(/"text-\[10px\] text-([a-z-]+) hover:text-danger/g),
    ];
    expect(labels).toHaveLength(3);
    for (const [, ink] of labels) {
      expect(
        contrast(theme.vars[varOf(ink)], theme.vars[varOf('surface-raised')]),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(themes)('the open file in the explorer reads at 4.5:1 on %s', (_name, theme) => {
    const row = fillOver(theme.vars['bg-secondary'], theme, varOf('primary-bg'));
    expect(contrast(theme.vars[varOf('primary-text')], row)).toBeGreaterThanOrEqual(4.5);
  });

  it('the Hand off count has the ink of its label', () => {
    expect(source('HandOffButton.tsx')).toMatch(/<span className="tabular-nums">\{activeCount\}/);
  });
});

describe('inset frame', () => {
  it.each(themeBlocks().map((t) => [t.name, t] as const))(
    '%s defines a frame distinct from its sidebar',
    (_n, t) => {
      expect(t.vars['frame']).toMatch(/^#[0-9a-f]{6}$/i);
      expect(t.vars['frame'].toLowerCase()).not.toBe(t.vars['bg-secondary'].toLowerCase());
    },
  );
});

describe('theme surfaces and secondary text', () => {
  const themes = themeBlocks();

  // Timestamps, bylines, counts and folder labels are drawn in muted, on the
  // page, in the sidebar, and on the frame where inactive tabs sit. The ported
  // palettes once used each scheme's own "muted" swatch, which sat between
  // 2.5:1 and 3.7:1 on the page while the default themes held about 5:1.
  it.each(themes.map((t) => [t.name, t] as const))(
    'muted and accent text read at 4.5:1 on %s',
    (_n, t) => {
      for (const surface of [t.vars.bg, t.vars['bg-secondary'], t.vars.frame]) {
        expect(contrast(t.vars['text-muted'], surface)).toBeGreaterThanOrEqual(4.5);
      }
      for (const surface of [t.vars.bg, t.vars['bg-secondary']]) {
        expect(contrast(t.vars['accent-text'], surface)).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  // The page is the focus, so it is the lightest of the three surfaces and the
  // frame the darkest, in light and dark themes alike. A sidebar brighter than
  // the page (Nord and Catppuccin once had one) pulls the eye off the document.
  it.each(themes.map((t) => [t.name, t] as const))(
    '%s layers frame, sidebar and page from dark to light',
    (_n, t) => {
      const frame = luminance(t.vars.frame);
      const sidebar = luminance(t.vars['bg-secondary']);
      const page = luminance(t.vars.bg);
      expect(frame).toBeLessThan(sidebar);
      expect(sidebar).toBeLessThan(page);
    },
  );
});

describe('author colors', () => {
  const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const section = CSS.slice(
    CSS.indexOf('Author colors ====='),
    CSS.indexOf('Scrollbar Styles ====='),
  );
  const [light, dark] = [...section.matchAll(/\n((?::root|\[data-theme)[^{]*)\{([^}]*)\}/g)].map(
    ([, selector, body]) => ({
      selector,
      colors: [...body.matchAll(/--author-\d: (#[0-9a-f]{6});/g)].map((m) => m[1]),
    }),
  );

  it('reads both sets of eight out of the css', () => {
    expect(light.colors).toHaveLength(8);
    expect(dark.colors).toHaveLength(8);
  });

  // 3:1 is the floor for a mark that has to be seen. Violet on Nord was 2.2:1
  // when one set served every theme. A selected card tints its background with
  // 9% of the comment color (--color-comment-tint).
  it.each(themeBlocks().map((t) => [t.name, t] as const))(
    'stand out on a card, selected or not, on %s',
    (name, t) => {
      const set = dark.selector.includes(`"${name}"`) ? dark : light;
      expect(set === dark).toBe(t.body.includes('color-scheme: dark'));
      const line = channels(t.vars['comment-underline']);
      const selected = `#${channels(t.vars.bg)
        .map((c, i) => Math.round(c * 0.91 + line[i] * 0.09))
        .map((c) => c.toString(16).padStart(2, '0'))
        .join('')}`;
      for (const color of set.colors) {
        expect(contrast(color, t.vars.bg)).toBeGreaterThanOrEqual(3);
        expect(contrast(color, selected)).toBeGreaterThanOrEqual(3);
      }
    },
  );
});

describe('code colors', () => {
  const kinds = ['keyword', 'string', 'number', 'type', 'comment'];

  it.each(themeBlocks().map((t) => [t.name, t] as const))(
    'read on a code block, a draft and a changed line on %s',
    (_name, t) => {
      const code = t.vars['bg-inset'];
      const changed = ['diff-added-bg', 'diff-removed-bg'].map(
        (name) => t.vars[name] ?? fillOver(code, t, name),
      );
      for (const kind of kinds) {
        const ink = t.vars[`code-${kind}`];
        for (const ground of [code, tintOver(code, t), ...changed]) {
          expect(contrast(ink, ground), `${kind} on ${ground}`).toBeGreaterThanOrEqual(4.5);
        }
        // Selected, for as long as the comment on it is written.
        const selected = t.vars['selection-bg'] ?? fillOver(code, t, 'selection-bg');
        expect(contrast(ink, selected), `${kind} selected`).toBeGreaterThanOrEqual(3);
      }
    },
  );
});

/**
 * The review row on the reader's turn: its text sits on a mix of the accent and
 * the page. Its turn dot is a mix of the warning amber and the text on the light
 * themes, where the plain amber measured 1.3 to 2.
 */
describe("the review row's fill", () => {
  const mixes = {
    fill: /--color-review-band: color-mix\(in srgb, var\(--theme-([a-z-]+)\) (\d+)%, var\(--theme-([a-z-]+)\)\)/,
    dot: /--review-band-dot: color-mix\(in srgb, var\(--theme-([a-z-]+)\) (\d+)%, var\(--theme-([a-z-]+)\)\)/,
    text: /\[data-review-band-emphasis\] \{[^}]*--color-content-secondary: var\(--theme-([a-z-]+)\)/,
  };
  const mixed = (which: 'fill' | 'dot', { vars }: Theme) => {
    const [, a, share, b] = mixes[which].exec(CSS)!;
    const at = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
    return `#${[1, 3, 5]
      .map((i) => at(vars[a], i) * (+share / 100) + at(vars[b], i) * (1 - +share / 100))
      .map((c) => Math.round(c).toString(16).padStart(2, '0'))
      .join('')}`;
  };

  it.each(themeBlocks().map((t) => [t.name, t] as const))('reads on %s', (_name, theme) => {
    const fill = mixed('fill', theme);
    expect(contrast(theme.vars.text, fill)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme.vars[mixes.text.exec(CSS)![1]], fill)).toBeGreaterThanOrEqual(4.5);
    // Mixed on light pages; the dark themes' rule leaves it plain amber.
    const dark = luminance(theme.vars.bg) < 0.2;
    const dot = dark ? theme.vars.warning : mixed('dot', theme);
    expect(contrast(dot, fill)).toBeGreaterThanOrEqual(3);
  });
});
