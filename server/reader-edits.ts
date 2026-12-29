import { textWithoutMarkers } from '../src/lib/reader-edits';
import { revOf } from './file-version';

/** Names a file's text without its comment markers (see textWithoutMarkers). */
export function textRevOf(raw: string): string {
  return revOf(textWithoutMarkers(raw));
}
