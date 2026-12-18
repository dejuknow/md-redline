// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette, type Command } from './CommandPalette';

const input = () => screen.getByPlaceholderText('Type a command...') as HTMLInputElement;

function type(text: string) {
  fireEvent.change(input(), { target: { value: text } });
}

function pressEnter() {
  fireEvent.keyDown(input(), { key: 'Enter' });
}

describe('CommandPalette go-to-line mode', () => {
  let onGo: ReturnType<typeof vi.fn<(line: number) => void>>;
  let onClose: ReturnType<typeof vi.fn<() => void>>;
  let other: ReturnType<typeof vi.fn<() => void>>;
  let commands: Command[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });
    Element.prototype.scrollIntoView = vi.fn();
    onGo = vi.fn<(line: number) => void>();
    onClose = vi.fn<() => void>();
    other = vi.fn<() => void>();
    commands = [
      {
        id: 'go-to-line',
        label: 'Go to line…',
        section: 'Navigation',
        fillQuery: ':',
        onExecute: other,
      },
      { id: 'find', label: 'Find in document', section: 'Navigation', onExecute: other },
    ];
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function renderPalette(queryRequest?: { text: string; token: number }) {
    return render(
      <CommandPalette
        commands={commands}
        open
        onClose={onClose}
        goToLine={{ total: 412, onGo }}
        queryRequest={queryRequest}
      />,
    );
  }

  it('offers the line a :N query names and jumps on Enter', () => {
    renderPalette();
    type(':120');
    expect(screen.getByText('Go to line 120 of 412')).toBeTruthy();
    expect(screen.queryByText('Find in document')).toBeNull();
    pressEnter();
    act(() => vi.runAllTimers());
    expect(onClose).toHaveBeenCalled();
    expect(onGo).toHaveBeenCalledWith(120);
  });

  for (const query of [':', ':abc', ':0']) {
    it(`asks for a number on "${query}" and Enter does nothing`, () => {
      renderPalette();
      type(query);
      expect(screen.getByText('Type a line number (1–412)')).toBeTruthy();
      pressEnter();
      act(() => vi.runAllTimers());
      expect(onGo).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });
  }

  it('says a line past the end is past the end, and Enter does nothing', () => {
    renderPalette();
    type(':900');
    expect(screen.getByText('Line 900 is past the end (412 lines)')).toBeTruthy();
    pressEnter();
    act(() => vi.runAllTimers());
    expect(onGo).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a command with fillQuery fills the input instead of running', () => {
    renderPalette();
    fireEvent.click(screen.getByText('Go to line…'));
    act(() => vi.runAllTimers());
    expect(input().value).toBe(':');
    expect(other).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('opens with the requested query and takes a new request while open', () => {
    const { rerender } = renderPalette({ text: ':', token: 1 });
    expect(input().value).toBe(':');
    type('find');
    rerender(
      <CommandPalette
        commands={commands}
        open
        onClose={onClose}
        goToLine={{ total: 412, onGo }}
        queryRequest={{ text: ':', token: 2 }}
      />,
    );
    expect(input().value).toBe(':');
  });

  it('without goToLine, a : query filters commands as text', () => {
    render(<CommandPalette commands={commands} open onClose={onClose} />);
    type(':12');
    expect(screen.queryByText(/Go to line 12/)).toBeNull();
    expect(screen.getByText('No matching commands')).toBeTruthy();
  });

  it('Ctrl+J and Ctrl+K in line mode leave the selection usable', () => {
    renderPalette();
    type(':12');
    fireEvent.keyDown(input(), { key: 'j', ctrlKey: true });
    fireEvent.keyDown(input(), { key: 'k', ctrlKey: true });
    type('find');
    pressEnter();
    act(() => vi.runAllTimers());
    expect(other).toHaveBeenCalledTimes(1);
  });
});
