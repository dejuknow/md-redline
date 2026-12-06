export type DeferredCopyResult = 'copied' | 'not-ready' | 'failed';

/**
 * Write `text` to the clipboard once `ready` resolves true, starting the write
 * now. Safari refuses a clipboard write that begins after an await, outside the
 * click's own task (#226), so the write starts at the click with a
 * `ClipboardItem` whose content is a promise that settles once `ready` does.
 *
 * - `'copied'`: the text reached the clipboard.
 * - `'not-ready'`: `ready` resolved false, so nothing was copied. Whoever
 *   resolved it false has already said why.
 * - `'failed'`: the clipboard refused the write.
 *
 * Where `ClipboardItem` is missing, this waits for `ready` and falls back to
 * `writeText`, which browsers without it accept after a short wait.
 *
 * `text` may be a function, read once `ready` resolves true, for text that is
 * only known after the wait (built from the saved file, say).
 */
export async function writeTextWhenReady(
  text: string | (() => string),
  ready: Promise<boolean>,
): Promise<DeferredCopyResult> {
  const textOf = () => (typeof text === 'function' ? text() : text);
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (typeof ClipboardItem === 'undefined' || typeof clipboard?.write !== 'function') {
    let ok: boolean;
    try {
      ok = await ready;
    } catch {
      return 'failed';
    }
    if (!ok) return 'not-ready';
    try {
      await clipboard?.writeText(textOf());
      return clipboard ? 'copied' : 'failed';
    } catch {
      return 'failed';
    }
  }

  const blob = ready.then((ok) => {
    if (!ok) throw new Error('not ready');
    return new Blob([textOf()], { type: 'text/plain' });
  });
  // The clipboard may reject before it reads the blob; that rejection is
  // reported below, not left unhandled.
  blob.catch(() => {});
  let written = true;
  try {
    await clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
  } catch {
    written = false;
  }
  // The write can settle before `ready` does, so wait for it: a save that
  // failed is 'not-ready' (its toast already said why), not a copy.
  let ok: boolean;
  try {
    ok = await ready;
  } catch {
    return 'failed';
  }
  if (!ok) return 'not-ready';
  if (written) return 'copied';
  // A browser that has ClipboardItem but refuses a promise for its content
  // may still take plain text now that the wait is over.
  try {
    await clipboard.writeText(textOf());
    return 'copied';
  } catch {
    return 'failed';
  }
}

/**
 * Copy `text` to the clipboard. Pages served over plain http from another host
 * have no `navigator.clipboard`, so this falls back to a hidden textarea and
 * `execCommand('copy')`. Resolves whether either route worked.
 */
export async function copyText(text: string): Promise<boolean> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the textarea route.
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-1000px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  const active = document.activeElement as HTMLElement | null;
  // Selecting the textarea replaces the reader's selection, which a comment
  // pill or composer may still be anchored to; put it back afterwards.
  const selection = document.getSelection();
  const ranges: Range[] = [];
  for (let i = 0; i < (selection?.rangeCount ?? 0); i++) ranges.push(selection!.getRangeAt(i));
  try {
    textarea.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    active?.focus?.();
    if (selection && ranges.length > 0) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}
