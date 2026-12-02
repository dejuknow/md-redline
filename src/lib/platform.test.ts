import { describe, it, expect, afterEach } from 'vitest';
import {
  isApplePlatform,
  getPrimaryModifierLabel,
  isBackgroundOpenClick,
  isLocalPage,
} from './platform';

const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');

function mockNavigator(platform?: string, userAgent?: string) {
  if (platform !== undefined) {
    Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
  }
  if (userAgent !== undefined) {
    Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true });
  }
}

afterEach(() => {
  if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
  if (originalUserAgent) Object.defineProperty(navigator, 'userAgent', originalUserAgent);
});

describe('isApplePlatform', () => {
  it('returns true for MacIntel platform', () => {
    mockNavigator('MacIntel', '');
    expect(isApplePlatform()).toBe(true);
  });

  it('returns true for iPhone userAgent', () => {
    mockNavigator('', 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X)');
    expect(isApplePlatform()).toBe(true);
  });

  it('returns true for iPad userAgent', () => {
    mockNavigator('', 'Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)');
    expect(isApplePlatform()).toBe(true);
  });

  it('returns false for Windows platform', () => {
    mockNavigator('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    expect(isApplePlatform()).toBe(false);
  });

  it('returns false for Linux platform', () => {
    mockNavigator('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64)');
    expect(isApplePlatform()).toBe(false);
  });
});

describe('getPrimaryModifierLabel', () => {
  it('returns "Cmd" on Apple platforms', () => {
    mockNavigator('MacIntel', '');
    expect(getPrimaryModifierLabel()).toBe('Cmd');
  });

  it('returns "Ctrl" on non-Apple platforms', () => {
    mockNavigator('Win32', 'Mozilla/5.0 (Windows NT 10.0)');
    expect(getPrimaryModifierLabel()).toBe('Ctrl');
  });
});

describe('isBackgroundOpenClick', () => {
  const click = (o: Partial<{ button: number; metaKey: boolean; ctrlKey: boolean }>) => ({
    button: 0,
    metaKey: false,
    ctrlKey: false,
    ...o,
  });

  it('takes a middle click on any platform', () => {
    mockNavigator('MacIntel', '');
    expect(isBackgroundOpenClick(click({ button: 1 }))).toBe(true);
    mockNavigator('Win32', 'Mozilla/5.0 (Windows NT 10.0)');
    expect(isBackgroundOpenClick(click({ button: 1 }))).toBe(true);
  });

  it('takes Cmd-click on a Mac, where Ctrl-click is the secondary click', () => {
    mockNavigator('MacIntel', '');
    expect(isBackgroundOpenClick(click({ metaKey: true }))).toBe(true);
    expect(isBackgroundOpenClick(click({ ctrlKey: true }))).toBe(false);
  });

  it('takes Ctrl-click elsewhere', () => {
    mockNavigator('Win32', 'Mozilla/5.0 (Windows NT 10.0)');
    expect(isBackgroundOpenClick(click({ ctrlKey: true }))).toBe(true);
    expect(isBackgroundOpenClick(click({ metaKey: true }))).toBe(false);
  });

  it('leaves a plain click, a secondary click and the side buttons alone', () => {
    mockNavigator('MacIntel', '');
    expect(isBackgroundOpenClick(click({}))).toBe(false);
    expect(isBackgroundOpenClick(click({ button: 2 }))).toBe(false);
    expect(isBackgroundOpenClick(click({ button: 3 }))).toBe(false);
  });
});

describe('isLocalPage', () => {
  it.each(['localhost', 'localhost.', '127.0.0.1', '127.0.1.1', '127.255.0.3', '::1', '[::1]'])(
    'is true for %s',
    (host) => {
      expect(isLocalPage(host)).toBe(true);
    },
  );

  it.each(['mac.tailnet.ts.net', '192.168.1.5', 'example.com', '127.0.0', '1127.0.0.1'])(
    'is false for %s',
    (host) => {
      expect(isLocalPage(host)).toBe(false);
    },
  );
});
