/**
 * Hand-rolled POSIX path helpers. The rewriter runs in the browser and must
 * not depend on Node's `path` module. Markdown URLs are POSIX-style by
 * convention; we don't try to interpret Windows backslash paths.
 */
export function posixDirname(p: string): string {
  if (p === '/' || p === '') return '/';
  // Strip a single trailing slash so '/foo/bar/' → '/foo'
  const stripped = p.endsWith('/') ? p.slice(0, -1) : p;
  const idx = stripped.lastIndexOf('/');
  if (idx < 0) return '.';
  if (idx === 0) return '/';
  return stripped.slice(0, idx);
}

/**
 * Resolve `target` against `base` using POSIX semantics. If `target` is
 * absolute, it's returned as-is. Otherwise we join with `base`, split into
 * segments, and collapse `.` and `..` (without climbing above root).
 */
export function posixResolve(base: string, target: string): string {
  if (target.startsWith('/')) {
    return collapseSegments(target);
  }
  if (base === '') {
    return collapseSegments(target);
  }
  const joined = base.endsWith('/') ? `${base}${target}` : `${base}/${target}`;
  return collapseSegments(joined);
}

function collapseSegments(p: string): string {
  const driveMatch = p.match(/^([a-zA-Z]:)(?:\/|$)/);
  const uncMatch = p.match(/^\/\/([^/]+)\/([^/]+)(?:\/|$)/);
  let prefix = '';
  let rest = p;
  if (driveMatch) {
    prefix = `${driveMatch[1]}/`;
    rest = p.slice(driveMatch[0].length);
  } else if (uncMatch) {
    prefix = `//${uncMatch[1]}/${uncMatch[2]}`;
    rest = p.slice(uncMatch[0].length);
  } else if (p.startsWith('/')) {
    prefix = '/';
    rest = p.slice(1);
  }
  const out: string[] = [];
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  if (prefix === '/') return `/${out.join('/')}`;
  if (prefix.endsWith('/')) return `${prefix}${out.join('/')}`;
  if (prefix) return out.length > 0 ? `${prefix}/${out.join('/')}` : prefix;
  return out.join('/');
}

export type ClassifiedUrl = { kind: 'external' } | { kind: 'fragment' } | LocalUrl;

type LocalUrl = {
  kind: 'absolute' | 'relative';
  path: string;
  fragment: string | undefined;
  /** 1-based source line the link points at, from `file.md:12` or `#L12`. */
  line?: number;
};

/**
 * An editor-style line suffix on a markdown path: `notes.md:12`, or
 * `notes.markdown:12:5` with a column (ignored). Agents write file links this
 * way. Only digits count, so a filename that merely contains a colon is
 * untouched. The path is lazy so a column is not swallowed into it; the
 * caller accepts it only when `isMarkdownUrlPath` says it names a markdown file.
 */
const LINE_SUFFIX = /^([^?#]*?):(\d+)(?::\d+)?(?=[?#]|$)/;

/** A GitHub-style line fragment: `#L12`, `#L12C5`, or a range `#L12-L20`. */
const LINE_FRAGMENT = /^L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/;

/**
 * The URL a browser actually follows for an href: it drops leading and
 * trailing C0 controls and spaces, and every tab and line break. Classifying
 * the written string instead would read ` //host/a.txt` as a local path.
 */
export function browserTrimUrl(url: string): string {
  // eslint-disable-next-line no-control-regex
  return url.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]/g, '');
}

function toLine(digits: string): number | undefined {
  const n = Number(digits);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

/**
 * Classify a URL string from a markdown link or image. Returns the kind
 * plus the decoded filesystem path and fragment for local kinds, and the line
 * a markdown link points at when it names one.
 */
export function classifyUrl(rawUrl: string): ClassifiedUrl {
  const url = browserTrimUrl(rawUrl);
  // Strip a `:12` line suffix before anything else: left on, `notes.md:12`
  // reads as a URL with the scheme `notes.md:`. A real URL keeps its scheme
  // after the strip (`https://x/a.md`) and still classifies as external.
  const candidate = url.match(LINE_SUFFIX);
  const suffix = candidate && isMarkdownUrlPath(safeDecode(candidate[1])) ? candidate : null;
  const base = classifyBareUrl(suffix ? suffix[1] + url.slice(suffix[0].length) : url);
  if (base.kind !== 'absolute' && base.kind !== 'relative') return base;
  const fromFragment = base.fragment?.match(LINE_FRAGMENT);
  const line = suffix ? toLine(suffix[2]) : fromFragment ? toLine(fromFragment[1]) : undefined;
  if (line === undefined) return base;
  // A line fragment is a position, not a heading id; it travels as the line.
  return { ...base, fragment: fromFragment ? undefined : base.fragment, line };
}

function classifyBareUrl(url: string): ClassifiedUrl {
  if (url === '') return { kind: 'external' };
  if (url.startsWith('#')) return { kind: 'fragment' };
  if (url.startsWith('//')) return { kind: 'external' };

  // file:// URLs become absolute filesystem paths.
  // file:///abs/path → path starts with '/' (valid absolute).
  // file://host/path → UNC-style; path does not start with '/'; treat as external.
  if (url.startsWith('file://')) {
    const stripped = url.slice('file://'.length);
    const { path, fragment } = splitFragment(stripped);
    const { path: noQuery } = splitQuery(path);
    const decoded = safeDecode(noQuery);
    if (!decoded.startsWith('/')) return { kind: 'external' };
    return { kind: 'absolute', path: decoded, fragment };
  }

  // Any other scheme (https:, mailto:, data:, tel:, etc.) is external.
  // Match a leading "scheme:" before the first slash.
  const schemeMatch = url.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:/);
  if (schemeMatch) return { kind: 'external' };

  // Windows backslash paths fall through here. Left alone.
  if (url.includes('\\')) return { kind: 'external' };

  const { path, fragment } = splitFragment(url);
  const { path: noQuery } = splitQuery(path);
  const decoded = safeDecode(noQuery);

  // Re-check for a scheme on the decoded path. A markdown link like
  // `[x](javascript%3aalert%281%29)` is not detected as having a scheme by
  // the pre-decode regex above (because `:` is encoded as `%3a`), but the
  // browser will decode it on click. Treat anything that decodes to a
  // scheme-prefixed string as external so the rewriter does not stamp our
  // own data attrs onto it. The HTML sanitizer's URL allowlist will then
  // strip the dangerous href on its way out.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) {
    return { kind: 'external' };
  }

  if (decoded.startsWith('/')) {
    return { kind: 'absolute', path: decoded, fragment };
  }
  return { kind: 'relative', path: decoded, fragment };
}

function splitFragment(s: string): { path: string; fragment: string | undefined } {
  const idx = s.indexOf('#');
  if (idx < 0) return { path: s, fragment: undefined };
  return { path: s.slice(0, idx), fragment: s.slice(idx + 1) || undefined };
}

function splitQuery(s: string): { path: string; query: string | undefined } {
  const idx = s.indexOf('?');
  if (idx < 0) return { path: s, query: undefined };
  return { path: s.slice(0, idx), query: s.slice(idx + 1) || undefined };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

import type { Plugin } from 'unified';
import type { Root, Element } from 'hast';
import { visit } from 'unist-util-visit';
import { isMarkdownUrlPath } from '../lib/markdown-path';

interface Options {
  filePath?: string;
}

const IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.avif',
  '.ico',
  '.bmp',
]);

export function getExt(p: string): string {
  const idx = p.lastIndexOf('.');
  // Reject "no extension" (idx < 0) and pure dotfiles like ".hidden" (idx === 0)
  if (idx <= 0) return '';
  // Guard against a dot in a directory segment
  if (p.lastIndexOf('/') > idx) return '';
  return p.slice(idx).toLowerCase();
}

function buildAssetUrl(absPath: string): string {
  return `/api/asset?path=${encodeURIComponent(absPath)}`;
}

function resolveAgainstBase(classified: LocalUrl, baseDir: string | null): string | null {
  if (classified.kind === 'absolute') return classified.path;
  if (baseDir == null) return null;
  return posixResolve(baseDir, classified.path);
}

function rewriteImg(node: Element, baseDir: string | null): void {
  const props = node.properties ?? {};
  const src = props['src'];
  if (typeof src !== 'string') return;

  const classified = classifyUrl(src);
  if (classified.kind !== 'absolute' && classified.kind !== 'relative') return;

  const ext = getExt(classified.path);
  if (!IMAGE_EXTS.has(ext)) return;

  const abs = resolveAgainstBase(classified, baseDir);
  if (abs == null) return;

  props['src'] = buildAssetUrl(abs);
  node.properties = props;
}

/** The attributes only this rewriter may set; the viewers act on them. */
const REWRITER_ATTRS = ['dataMdrLocalMd', 'dataMdrFragment', 'dataMdrLine', 'dataMdrLocalOther'];

function rewriteAnchor(node: Element, baseDir: string | null): void {
  const props = node.properties ?? {};
  // Raw HTML in the document can write these too, and sanitize lets them
  // through (they are on its allowlist for this rewriter's sake). Drop them
  // first, so a click is handled as a local link only when it is one.
  for (const attr of REWRITER_ATTRS) delete props[attr];
  // Also the rewriter's own: a screen reader would trust it over the real href.
  delete props['aria-description'];
  delete props['ariaDescription'];
  node.properties = props;
  const rawHref = props['href'];
  if (typeof rawHref !== 'string') return;
  const href = browserTrimUrl(rawHref);

  const classified = classifyUrl(href);

  // External http(s) and protocol-relative links open in a new tab.
  // mailto:, tel:, data:, etc. are left alone. A new tab makes no sense for them.
  if (classified.kind === 'external') {
    if (/^(https?:\/\/|\/\/)/i.test(href)) {
      props['target'] = '_blank';
      props['rel'] = 'noopener noreferrer';
      node.properties = props;
    }
    return;
  }

  if (classified.kind !== 'absolute' && classified.kind !== 'relative') return;

  // A query-only link (`?tab=2`) or one to the app's own root (`/?file=...`)
  // names no file. Left as written.
  if (classified.path === '' || classified.path === '/') return;

  // A relative path with no file to resolve it against (the rendered diff's
  // fragments) is left as written.
  const abs = resolveAgainstBase(classified, baseDir);
  if (abs == null) return;

  // Otherwise a local link always loses its href: left on, the browser
  // resolves a filesystem path against the app's own origin, and the server
  // answers any unknown path with the app, so the click reloads md-redline.
  props['href'] = '#';
  // The href no longer says where the link goes, so say it to screen readers
  // (the link status bubble says it on screen). As written, which is shorter
  // than the resolved path. Keyed with the dash: hast has no property for it.
  props['aria-description'] = href;
  if (!isMarkdownUrlPath(classified.path)) {
    // Not something a tab can open (a script, an image, a folder): the click
    // reveals it on a local page, or opens a menu on a remote one.
    props['dataMdrLocalOther'] = abs;
    node.properties = props;
    return;
  }

  props['dataMdrLocalMd'] = abs;
  if (classified.fragment) {
    props['dataMdrFragment'] = classified.fragment;
  }
  if (classified.line !== undefined) {
    props['dataMdrLine'] = String(classified.line);
  }
  node.properties = props;
}

export const rewriteLocalUrls: Plugin<[Options?], Root> = (options) => {
  const filePath = options?.filePath;
  // Normalize only paths that are unambiguously Windows paths. Backslashes are
  // legal filename characters on POSIX, so replacing them in every file path
  // would redirect assets from directories such as `/tmp/team\\docs`.
  const windowsPath = filePath && (/^[a-zA-Z]:[\\/]/.test(filePath) || /^\\\\/.test(filePath));
  const normalizedFilePath = windowsPath ? filePath.replace(/\\/g, '/') : filePath;
  const baseDir = normalizedFilePath ? posixDirname(normalizedFilePath) : null;

  return (tree) => {
    visit(tree, 'element', (node: Element) => {
      if (node.tagName === 'img') {
        rewriteImg(node, baseDir);
      } else if (node.tagName === 'a') {
        rewriteAnchor(node, baseDir);
      }
    });
  };
};
