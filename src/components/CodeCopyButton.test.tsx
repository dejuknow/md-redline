// @vitest-environment jsdom

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { useRef } from 'react';
import { CodeCopyButton, codeBlockText } from './CodeCopyButton';

function Harness({ html }: { html: string }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div>
      <div ref={ref} data-testid="prose" dangerouslySetInnerHTML={{ __html: html }} />
      <CodeCopyButton containerRef={ref} />
    </div>
  );
}

const button = () => screen.queryByTestId('code-copy-button');

// jsdom lays nothing out, so every box is empty and the button would take the
// block for one scrolled out of view.
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    DOMRect.fromRect({ x: 100, y: 100, width: 400, height: 200 }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('codeBlockText', () => {
  it('reads through comment highlights and drops the renderer’s trailing newline', () => {
    const pre = document.createElement('pre');
    pre.innerHTML = '<code>npm <mark data-comment-id="c1">install</mark>\nnpm test\n</code>';
    expect(codeBlockText(pre)).toBe('npm install\nnpm test');
  });

  it('keeps a blank last line the fence itself had', () => {
    const pre = document.createElement('pre');
    pre.innerHTML = '<code>a\n\n</code>';
    expect(codeBlockText(pre)).toBe('a\n');
  });
});

describe('CodeCopyButton', () => {
  it('shows over a code block in the document', () => {
    render(<Harness html="<pre id='p'><code>x = 1\n</code></pre>" />);
    expect(button()).toBeNull();
    fireEvent.mouseOver(document.getElementById('p')!);
    expect(button()).not.toBeNull();
  });

  it('skips a code block in the rendered diff', () => {
    render(<Harness html="<div data-diff-view><pre id='p'><code>x = 1\n</code></pre></div>" />);
    fireEvent.mouseOver(document.getElementById('p')!);
    expect(button()).toBeNull();
  });

  it('skips a pre that is not a code block', () => {
    render(<Harness html="<pre id='p'>plain</pre>" />);
    fireEvent.mouseOver(document.getElementById('p')!);
    expect(button()).toBeNull();
  });

  it('goes away when the viewer replaces the block', async () => {
    render(<Harness html="<pre id='p'><code>x = 1\n</code></pre>" />);
    fireEvent.mouseOver(document.getElementById('p')!);
    expect(button()).not.toBeNull();
    await act(async () => {
      screen.getByTestId('prose').innerHTML = '<p>new</p>';
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    });
    expect(button()).toBeNull();
  });
});
