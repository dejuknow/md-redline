// @vitest-environment jsdom
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The loading page shows a spinner while the shell starts the server and one
// of four panels when it cannot. start.js is run in jsdom against the page's
// own <body>, driven the way the Rust side drives it.
const HTML = readFileSync(join(__dirname, '..', 'loading', 'index.html'), 'utf8');
const SOURCE = readFileSync(join(__dirname, '..', 'loading', 'start.js'), 'utf8');

type W = Window & {
  __mdrStartPending?: unknown;
  __mdrStartState: (s: unknown) => void;
  __TAURI_INTERNALS__?: { invoke: (cmd: string) => Promise<unknown> };
};
const w = window as unknown as W;

function boot() {
  document.body.className = '';
  document.body.innerHTML = HTML.match(/<body[^>]*>([\s\S]*)<\/body>/)![1];
  new Function(SOURCE)();
}

function err(kind: string, found: string | null = null) {
  return { state: 'error', kind, found, min: '0.16.0' };
}

function visiblePanel(): string | null {
  const shown = [...document.querySelectorAll<HTMLElement>('[data-panel]')].filter(
    (p) => !p.hidden,
  );
  expect(shown.length).toBe(1);
  return shown[0].dataset.panel ?? null;
}

function text(kind: string) {
  return document.querySelector(`[data-panel="${kind}"]`)!.textContent ?? '';
}

function click(kind: string, action: string) {
  document.querySelector<HTMLElement>(`[data-panel="${kind}"] [data-action="${action}"]`)!.click();
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  delete w.__mdrStartPending;
});
afterEach(() => {
  delete w.__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe('loading page start states', () => {
  it('starts on the spinner', () => {
    boot();
    expect(visiblePanel()).toBe('starting');
  });

  it('renders a state that arrived before the script ran', () => {
    w.__mdrStartPending = err('missing');
    boot();
    expect(visiblePanel()).toBe('missing');
  });

  it.each([
    ['missing', 'npm install -g md-redline', 'Node.js 20 or later'],
    ['outdated', 'npm install -g md-redline@latest', 'You have 0.15.0'],
    ['no_node', 'nodejs.org', 'Node.js 20 or later'],
    ['failed', 'mdr', '~/Library/Logs/mdr/server-start.log'],
  ])('%s panel', (kind, a, b) => {
    boot();
    w.__mdrStartState(err(kind, '0.15.0'));
    expect(visiblePanel()).toBe(kind);
    expect(text(kind)).toContain(a);
    expect(text(kind)).toContain(b);
    expect(text(kind)).not.toMatch(/[–—]/);
  });

  it('shows the required version in the outdated panel', () => {
    boot();
    w.__mdrStartState(err('outdated', '0.15.0'));
    expect(text('outdated')).toContain('md-redline 0.16.0 or later');
  });

  it('only missing and outdated have Copy; every panel has Retry', () => {
    boot();
    for (const kind of ['missing', 'outdated', 'no_node', 'failed']) {
      const has = (a: string) =>
        !!document.querySelector(`[data-panel="${kind}"] [data-action="${a}"]`);
      expect(has('retry')).toBe(true);
      expect(has('copy')).toBe(kind === 'missing' || kind === 'outdated');
    }
  });

  it('found version is text, not markup', () => {
    boot();
    w.__mdrStartState(err('outdated', '<img src=x onerror=alert(1)>'));
    expect(document.querySelector('[data-panel="outdated"] img')).toBeNull();
    expect(text('outdated')).toContain('<img src=x onerror=alert(1)>');
  });

  it('Retry shows the spinner and invokes retry_start', () => {
    const invoke = vi.fn(() => new Promise(() => {}));
    w.__TAURI_INTERNALS__ = { invoke };
    boot();
    w.__mdrStartState(err('missing'));
    click('missing', 'retry');
    expect(visiblePanel()).toBe('starting');
    expect(invoke).toHaveBeenCalledWith('retry_start');
  });

  it('a rejected invoke restores the error panel', async () => {
    w.__TAURI_INTERNALS__ = { invoke: vi.fn(() => Promise.reject(new Error('no'))) };
    boot();
    w.__mdrStartState(err('outdated', '0.15.0'));
    click('outdated', 'retry');
    expect(visiblePanel()).toBe('starting');
    await flush();
    expect(visiblePanel()).toBe('outdated');
    expect(text('outdated')).toContain('You have 0.15.0');
  });

  it('a rejected invoke does not undo a state that arrived meanwhile', async () => {
    let reject!: (e: unknown) => void;
    w.__TAURI_INTERNALS__ = {
      invoke: vi.fn(() => new Promise((_, r) => (reject = r))),
    };
    boot();
    w.__mdrStartState(err('missing'));
    click('missing', 'retry');
    w.__mdrStartState(err('failed'));
    reject(new Error('no'));
    await flush();
    expect(visiblePanel()).toBe('failed');
  });

  it('a later state replaces the spinner after a Retry', () => {
    w.__TAURI_INTERNALS__ = { invoke: vi.fn(() => new Promise(() => {})) };
    boot();
    w.__mdrStartState(err('missing'));
    click('missing', 'retry');
    w.__mdrStartState(err('failed'));
    expect(visiblePanel()).toBe('failed');
  });

  it('a starting state shows the spinner', () => {
    boot();
    w.__mdrStartState(err('missing'));
    w.__mdrStartState({ state: 'starting' });
    expect(visiblePanel()).toBe('starting');
  });

  it('Copy says Copied only after the clipboard write resolves', async () => {
    boot();
    w.__mdrStartState(err('missing'));
    const btn = document.querySelector<HTMLElement>('[data-panel="missing"] [data-action="copy"]')!;
    const before = btn.textContent;

    const writeText = vi.fn(() => Promise.reject(new Error('denied')));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    btn.click();
    await flush();
    expect(writeText).toHaveBeenCalledWith('npm install -g md-redline');
    expect(btn.textContent).toBe(before);
    expect(btn.textContent).not.toContain('Copied');
    expect(window.getSelection()?.toString()).toBe('npm install -g md-redline');

    writeText.mockImplementation(() => Promise.resolve() as never);
    btn.click();
    expect(btn.textContent).toBe(before);
    await flush();
    expect(btn.textContent).toBe('Copied');
  });
});
