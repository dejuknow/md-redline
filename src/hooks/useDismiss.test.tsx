// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DISMISS_POPUPS_EVENT, useDismiss } from './useDismiss';

function Menu({
  open,
  close,
  onEscape,
}: {
  open: boolean;
  close: () => void;
  onEscape?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, ref, close, onEscape ? { onEscape } : undefined);
  return <div ref={ref}>menu</div>;
}

function pressEscape() {
  document.body.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
}

describe('useDismiss', () => {
  afterEach(cleanup);

  it('closes on Escape, or calls onEscape instead when one is given', () => {
    const close = vi.fn();
    const { unmount } = render(<Menu open close={close} />);
    pressEscape();
    expect(close).toHaveBeenCalledTimes(1);
    unmount();

    const close2 = vi.fn();
    const onEscape = vi.fn();
    render(<Menu open close={close2} onEscape={onEscape} />);
    pressEscape();
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(close2).not.toHaveBeenCalled();
  });

  it('keeps Escape from the listeners behind it, unlike one it leaves alone', () => {
    const close = vi.fn();
    const behind = vi.fn();
    const { rerender } = render(<Menu open close={close} />);
    document.addEventListener('keydown', behind);
    window.addEventListener('keydown', behind);
    try {
      pressEscape();
      expect(close).toHaveBeenCalledTimes(1);
      expect(behind).not.toHaveBeenCalled();
      rerender(<Menu open={false} close={close} />);
      pressEscape();
      expect(behind).toHaveBeenCalledTimes(2);
    } finally {
      document.removeEventListener('keydown', behind);
      window.removeEventListener('keydown', behind);
    }
  });

  it('has Escape before the dialog it is in', () => {
    const close = vi.fn();
    const behind = vi.fn();
    render(
      <div role="dialog">
        <Menu open close={close} />
      </div>,
    );
    document.addEventListener('keydown', behind);
    try {
      pressEscape();
      expect(close).toHaveBeenCalledTimes(1);
      expect(behind).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', behind);
    }
  });

  it('leaves Escape to a dialog open elsewhere', () => {
    const close = vi.fn();
    render(
      <>
        <Menu open close={close} />
        <div role="dialog">drawer</div>
      </>,
    );
    pressEscape();
    expect(close).not.toHaveBeenCalled();
  });

  it('closes on the dismiss event even with a dialog open', () => {
    const close = vi.fn();
    render(
      <>
        <Menu open close={close} />
        <div role="dialog">drawer</div>
      </>,
    );
    window.dispatchEvent(new Event(DISMISS_POPUPS_EVENT));
    expect(close).toHaveBeenCalledOnce();
  });

  it('ignores the dismiss event while closed', () => {
    const close = vi.fn();
    render(<Menu open={false} close={close} />);
    window.dispatchEvent(new Event(DISMISS_POPUPS_EVENT));
    expect(close).not.toHaveBeenCalled();
  });
});
