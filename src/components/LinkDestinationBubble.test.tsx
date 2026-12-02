// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { useRef } from 'react';
import { LinkDestinationBubble } from './LinkDestinationBubble';

function Harness({ html }: { html: string }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div>
      <div ref={ref} data-testid="prose" dangerouslySetInnerHTML={{ __html: html }} />
      <LinkDestinationBubble containerRef={ref} homeDir="/Users/me" />
    </div>
  );
}

const LOCAL =
  '<p>See <a id="local" href="#" data-mdr-local-md="/Users/me/notes/plan.md" data-mdr-line="4"><mark id="mark">the plan</mark></a> and <a id="web" href="https://example.com">the site</a>.</p>';

const bubble = () => screen.queryByTestId('link-destination');

function hover(el: Element) {
  fireEvent.mouseOver(el, { buttons: 0 });
  act(() => {
    vi.advanceTimersByTime(150);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.__mdrDesktop;
});

describe('LinkDestinationBubble', () => {
  it('shows a local link’s destination after a short hover', () => {
    render(<Harness html={LOCAL} />);
    fireEvent.mouseOver(document.getElementById('mark')!, { buttons: 0 });
    expect(bubble()).toBeNull();
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(bubble()?.textContent).toBe('~/notes/plan.md:4');
  });

  it('stays while the pointer moves inside the link and hides when it leaves', () => {
    render(<Harness html={LOCAL} />);
    const link = document.getElementById('local')!;
    const mark = document.getElementById('mark')!;
    hover(mark);
    fireEvent.mouseOut(mark, { relatedTarget: link });
    expect(bubble()).not.toBeNull();
    fireEvent.mouseOut(link, { relatedTarget: document.body });
    expect(bubble()).toBeNull();
  });

  it('never shows for a link the pointer only passes over', () => {
    render(<Harness html={LOCAL} />);
    const link = document.getElementById('local')!;
    fireEvent.mouseOver(link, { buttons: 0 });
    fireEvent.mouseOut(link, { relatedTarget: document.body });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(bubble()).toBeNull();
  });

  it('leaves web links to the browser, but names them in the desktop app', () => {
    render(<Harness html={LOCAL} />);
    hover(document.getElementById('web')!);
    expect(bubble()).toBeNull();
    cleanup();

    window.__mdrDesktop = true;
    render(<Harness html={LOCAL} />);
    hover(document.getElementById('web')!);
    expect(bubble()?.textContent).toBe('https://example.com');
  });

  it('ignores links crossed while dragging a selection, and hides on mouse down', () => {
    render(<Harness html={LOCAL} />);
    const link = document.getElementById('local')!;
    fireEvent.mouseOver(link, { buttons: 1 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(bubble()).toBeNull();

    hover(link);
    expect(bubble()).not.toBeNull();
    fireEvent.mouseDown(link);
    expect(bubble()).toBeNull();
  });

  it('hides on Escape', () => {
    render(<Harness html={LOCAL} />);
    hover(document.getElementById('local')!);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(bubble()).toBeNull();
  });

  it('hides when the viewer replaces the link under it', async () => {
    render(<Harness html={LOCAL} />);
    hover(document.getElementById('local')!);
    expect(bubble()).not.toBeNull();
    await act(async () => {
      screen.getByTestId('prose').innerHTML = '<p>Rebuilt.</p>';
      await Promise.resolve();
    });
    expect(bubble()).toBeNull();
  });

  it('does not show a link the viewer replaced during the hover delay', () => {
    render(<Harness html={LOCAL} />);
    fireEvent.mouseOver(document.getElementById('local')!, { buttons: 0 });
    screen.getByTestId('prose').innerHTML = '<p>Rebuilt.</p>';
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(bubble()).toBeNull();
  });

  it('hands the label back to the focused link when the pointer leaves another', () => {
    window.__mdrDesktop = true;
    render(<Harness html={LOCAL} />);
    const local = document.getElementById('local')!;
    const web = document.getElementById('web')!;
    local.matches = (sel: string) => sel === ':focus-visible';
    fireEvent.focusIn(local);
    hover(web);
    expect(bubble()?.textContent).toBe('https://example.com');
    fireEvent.mouseOut(web, { relatedTarget: document.body });
    expect(bubble()?.textContent).toBe('~/notes/plan.md:4');
  });

  it('keeps the focused link’s label while the pointer is on a link with none', () => {
    render(<Harness html={LOCAL} />);
    const local = document.getElementById('local')!;
    local.matches = (sel: string) => sel === ':focus-visible';
    fireEvent.focusIn(local);
    hover(document.getElementById('web')!);
    expect(bubble()?.textContent).toBe('~/notes/plan.md:4');
  });

  it('shows at once for keyboard focus and hides on blur', () => {
    render(<Harness html={LOCAL} />);
    const link = document.getElementById('local')!;
    // jsdom has no notion of keyboard focus, so stand in for :focus-visible.
    const matches = link.matches.bind(link);
    link.matches = (sel: string) => sel === ':focus-visible' || matches(sel);
    fireEvent.focusIn(link);
    expect(bubble()?.textContent).toBe('~/notes/plan.md:4');
    fireEvent.focusOut(link);
    expect(bubble()).toBeNull();
  });

  it('does not show for focus that came from a click', () => {
    render(<Harness html={LOCAL} />);
    const link = document.getElementById('local')!;
    link.matches = () => false;
    fireEvent.focusIn(link);
    expect(bubble()).toBeNull();
  });
});
