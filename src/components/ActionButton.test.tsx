// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ActionButton } from './ActionButton';

describe('ActionButton', () => {
  it("draws the app's focus ring instead of WebKit's own", () => {
    render(<ActionButton>Keep editing</ActionButton>);
    const button = screen.getByRole('button', { name: 'Keep editing' });
    expect(button.className).toContain('focus-visible:outline-none');
    expect(button.className).toContain('focus-visible:ring-2');
  });
});
