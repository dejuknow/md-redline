// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { createElement } from 'react';
import { ContextMenu, type ContextMenuEntry } from './ContextMenu';

afterEach(cleanup);

const items: ContextMenuEntry[] = [
  { label: 'Alpha', onClick: vi.fn() },
  { label: 'Beta', onClick: vi.fn(), disabled: true },
  { type: 'divider' },
  { label: 'Gamma', onClick: vi.fn() },
];

function mount(focusFirst?: boolean) {
  return render(
    createElement(ContextMenu, {
      items,
      position: { x: 10, y: 10 },
      onClose: vi.fn(),
      focusFirst,
    }),
  );
}

const label = () => document.activeElement?.textContent;

describe('ContextMenu keyboard focus', () => {
  it('focuses the first enabled item when opened from the keyboard', () => {
    mount(true);
    expect(label()).toBe('Alpha');
  });

  it('moves focus with the arrow keys, skipping disabled items and dividers', () => {
    mount(true);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(label()).toBe('Gamma');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(label()).toBe('Alpha');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(label()).toBe('Gamma');
  });

  it('returns focus to the trigger when it closes', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const view = mount(true);
    expect(document.activeElement).not.toBe(trigger);
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('leaves focus alone when opened by pointer', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const view = mount();
    expect(document.activeElement).toBe(trigger);
    const alpha = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent === 'Alpha',
    )!;
    alpha.focus();
    fireEvent.keyDown(alpha, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(alpha);
    trigger.focus();
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
