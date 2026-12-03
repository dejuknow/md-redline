function getNavigatorValue(key: 'platform' | 'userAgent'): string {
  if (typeof navigator === 'undefined') return '';
  return navigator[key] ?? '';
}

export function isApplePlatform(): boolean {
  const platform = getNavigatorValue('platform');
  const userAgent = getNavigatorValue('userAgent');
  return /Mac|iPhone|iPad|iPod/.test(platform || userAgent);
}

export function getPrimaryModifierLabel(): 'Cmd' | 'Ctrl' {
  return isApplePlatform() ? 'Cmd' : 'Ctrl';
}

/**
 * Whether a pointer event is the platform's secondary click.
 *
 * macOS sends ctrl+click as the secondary click, and it arrives with
 * `button: 0` and `ctrlKey: true`, so testing the button alone misses the
 * gesture most Mac users make to open a context menu. Elsewhere ctrl+click is
 * an ordinary primary click (multi-select, open-in-new-tab) and must stay one.
 *
 * Only buttons 2 and the macOS chord count. `button !== 0` would sweep in the
 * middle button and the side buttons, which open no menu and should go on
 * clearing a selection the way any other press does.
 */
export function isSecondaryClick(e: { button: number; ctrlKey: boolean }): boolean {
  return e.button === 2 || (e.button === 0 && e.ctrlKey && isApplePlatform());
}

/**
 * Whether a click asks to open what it hit in a tab of its own, behind the
 * one on screen: the middle button, or the platform's modifier-click (Cmd on
 * a Mac, Ctrl elsewhere), as a browser does with a link. Ctrl-click on a Mac
 * is the secondary click (isSecondaryClick), never this. A middle click
 * arrives as `auxclick` in current browsers, and as `click` in WebKit before
 * Safari 18.2 (WKWebView on older macOS), so click handlers take button 1 too.
 */
export function isBackgroundOpenClick(e: {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
}): boolean {
  if (e.button === 1) return true;
  if (e.button !== 0) return false;
  return isApplePlatform() ? e.metaKey : e.ctrlKey;
}

/**
 * Whether the page is served from this machine (localhost or a loopback
 * address). A UI hint only: the server applies its own rules either way.
 */
export function isLocalPage(
  hostname: string = typeof window === 'undefined' ? '' : window.location.hostname,
): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return (
    host === 'localhost' || host === '::1' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host)
  );
}
