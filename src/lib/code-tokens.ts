import { type LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import type { Tree } from '@lezer/common';
import { highlightTree, tagHighlighter, tags as t } from '@lezer/highlight';

/**
 * What the words of a code block are, for both views to colour alike: the
 * reading view parses the block by itself, and the editor has it parsed as part
 * of the document. Few kinds on purpose (#40): names, operators and brackets
 * stay in the block's own ink.
 */
export type CodeKind = 'keyword' | 'string' | 'number' | 'type' | 'comment';
export const CODE_KINDS: readonly CodeKind[] = ['keyword', 'string', 'number', 'type', 'comment'];

export interface CodeToken {
  from: number;
  to: number;
  kind: CodeKind;
}

/** What a block may have and still be coloured: a longer one is a log or a data
 *  dump, and code with a longer line is minified, thousands of words to a line. */
const LONGEST_BLOCK = 100_000;
const LONGEST_LINE = 2_000;

export function isTooLong(code: string): boolean {
  if (code.length > LONGEST_BLOCK) return true;
  let from = 0;
  for (let to = code.indexOf('\n'); to >= 0; to = code.indexOf('\n', from)) {
    if (to - from > LONGEST_LINE) return true;
    from = to + 1;
  }
  return code.length - from > LONGEST_LINE;
}

/** Names in use that the grammars do not list. */
const ALSO_CALLED = new Map([
  ['docker', 'dockerfile'],
  ['golang', 'go'],
  ['jsonc', 'json'],
  ['jsonl', 'json'],
  ['postgres', 'postgresql'],
  ['python3', 'python'],
]);

/**
 * The language a fence names, by its exact name or its file ending. Nothing is
 * guessed, from the code or from part of a name: that made LaTeX of ```text.
 */
export function codeLanguage(info: string): LanguageDescription | null {
  // `js {1,3}`, `js{1,3}`, `rust,ignore` and `ts:app.ts` name one too.
  const written = /^[^\s{,:]+/.exec(info)?.[0].toLowerCase();
  if (!written || written === 'text') return null;
  const name = ALSO_CALLED.get(written) ?? written;
  return (
    languages.find((l) => l.alias.includes(name)) ??
    languages.find((l) => l.extensions.includes(name)) ??
    null
  );
}

const highlighter = tagHighlighter([
  { tag: [t.keyword, t.tagName, t.deleted], class: 'keyword' },
  { tag: [t.string, t.regexp, t.escape, t.inserted], class: 'string' },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.color], class: 'number' },
  { tag: [t.typeName, t.className], class: 'type' },
  { tag: t.comment, class: 'comment' },
  { tag: t.variableName, class: 'name' },
  { tag: t.content, class: 'content' },
]);

const CONSTANT = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
/** A value YAML writes without quotes that is no text: `50`, `3d`, `-1.5`, `true`. */
const PLAIN_VALUE = /^(?:[-+]?\d[\d_.,:]*(?:[a-z]{1,3}|%)?|true|false|yes|no|on|off|null|~)$/i;

/** The coloured words of `tree` between two places, in order. `read` gives its text. */
export function codeTokens(
  tree: Tree,
  language: LanguageDescription,
  read: (from: number, to: number) => string,
  from = 0,
  to = tree.length,
): CodeToken[] {
  const out: CodeToken[] = [];
  highlightTree(
    tree,
    highlighter,
    (from, to, found) => {
      let kind = found.split(' ')[0];
      if (kind === 'name') {
        // Two letters at least: `T` and `X` are as likely a type or a variable.
        if (to - from < 2 || to - from > 60 || !CONSTANT.test(read(from, to))) return;
        kind = 'number';
      } else if (kind === 'content') {
        // Text in most languages (a paragraph, an element's), a value in YAML.
        if (language.name !== 'YAML') return;
        kind = to - from <= 40 && PLAIN_VALUE.test(read(from, to)) ? 'number' : 'string';
      }
      out.push({ from, to, kind: kind as CodeKind });
    },
    from,
    to,
  );
  return out;
}

/** What `code` was read as, newest last, so a page built again is not parsed again,
 *  up to so many characters of code in all. */
const known = new Map<string, CodeToken[]>();
const KEPT = 2_000_000;
let kept = 0;

/** Who waits for a grammar: each once, however many blocks it asked for. */
const waiting = new Map<LanguageDescription, Set<() => void>>();

function load(language: LanguageDescription, loaded: () => void): void {
  const already = waiting.get(language);
  if (already) {
    already.add(loaded);
    return;
  }
  const all = new Set([loaded]);
  waiting.set(language, all);
  const done = () => waiting.delete(language);
  language.load().then(() => {
    done();
    for (const each of all) each();
  }, done);
}

/**
 * The coloured words of one block of code, or null while its grammar loads, with
 * `loaded` called once it has. A grammar that cannot be loaded leaves it plain.
 */
export function tokensOf(
  code: string,
  language: LanguageDescription,
  loaded: () => void,
): readonly CodeToken[] | null {
  if (isTooLong(code)) return [];
  if (!language.support) {
    load(language, loaded);
    return null;
  }
  const key = `${language.name}\n${code}`;
  let tokens = known.get(key);
  if (tokens) known.delete(key);
  else {
    kept += key.length;
    const tree = language.support.language.parser.parse(code);
    tokens = codeTokens(tree, language, (from, to) => code.slice(from, to));
  }
  known.set(key, tokens);
  while (kept > KEPT) {
    const oldest = known.keys().next().value!;
    known.delete(oldest);
    kept -= oldest.length;
  }
  return tokens;
}
