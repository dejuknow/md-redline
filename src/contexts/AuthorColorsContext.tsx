import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import type { MdComment } from '../types';
import {
  addAuthors,
  assignAuthorColors,
  authorColorVar,
  usualAuthorColor,
  type AuthorColors,
} from '../lib/author-colors';

const NONE: AuthorColors = new Map();
const AuthorColorsContext = createContext<AuthorColors>(NONE);

/**
 * Gives every byline mark below it the active document's author colors, and
 * keeps each document's for as long as the app is open.
 */
export function AuthorColorsProvider({
  filePath,
  comments,
  unposted,
  children,
}: {
  filePath: string | null;
  comments: readonly MdComment[];
  /**
   * Names shown on text that isn't in the file yet: parked drafts' authors,
   * and the reader in the comment box. They come after everyone who has
   * written, and hold no color until they post.
   */
  unposted: readonly string[];
  children: ReactNode;
}) {
  const [byFile, setByFile] = useState<ReadonlyMap<string, AuthorColors>>(() => new Map());
  const known = (filePath !== null && byFile.get(filePath)) || NONE;
  const assigned = useMemo(() => assignAuthorColors(comments, known), [comments, known]);
  // Set while rendering, which React allows for a component's own state: an
  // effect would paint a new author once in a color that isn't settled.
  if (filePath !== null && assigned !== known) {
    setByFile(new Map(byFile).set(filePath, assigned));
  }

  // Keyed by the names, since the list itself is new on every render.
  const names = JSON.stringify(unposted);
  const colors = useMemo(
    () => addAuthors(assigned, JSON.parse(names) as string[]),
    [assigned, names],
  );
  return <AuthorColorsContext.Provider value={colors}>{children}</AuthorColorsContext.Provider>;
}

/** A name's color as a CSS value. Its usual one outside the app's provider. */
export function useAuthorColor(author: string): string {
  const colors = useContext(AuthorColorsContext);
  return authorColorVar(colors.get(author) ?? usualAuthorColor(author));
}
