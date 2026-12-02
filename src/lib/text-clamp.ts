/**
 * Whether a line-clamped block hides any of its text.
 *
 * A bare `scrollHeight > clientHeight` is not enough: the two are rounded to
 * whole pixels separately, and WebKit under page zoom (the desktop app runs at
 * 125%) rounds them apart. A one-line comment there measures 23 against 22, so
 * every short card grew a Show more that revealed nothing. A real clamp hides
 * at least one whole line, so anything under half a line is rounding.
 */
export function isTextClamped(
  scrollHeight: number,
  clientHeight: number,
  lineHeight: number,
): boolean {
  const tolerance = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight / 2 : 1;
  return scrollHeight - clientHeight > tolerance;
}
