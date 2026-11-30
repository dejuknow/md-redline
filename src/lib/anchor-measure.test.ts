// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { measureAnchorTopsWithin } from './anchor-measure';

describe('measureAnchorTopsWithin', () => {
  it('measures marks relative to the scope element without scrollTop', () => {
    const scope = document.createElement('div');
    const mark = document.createElement('span');
    mark.dataset.commentIds = 'c1';
    scope.appendChild(mark);
    document.body.appendChild(scope);
    scope.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    mark.getBoundingClientRect = () => ({ top: 340 }) as DOMRect;
    expect(measureAnchorTopsWithin(scope).get('c1')).toBe(240);
    scope.remove();
  });

  it('measures a draft id carried beside a comment id on one element', () => {
    const scope = document.createElement('div');
    const label = document.createElement('span');
    label.dataset.commentIds = 'c1';
    label.dataset.draftIds = 'draft:a,draft:b';
    scope.appendChild(label);
    document.body.appendChild(scope);
    scope.getBoundingClientRect = () => ({ top: 10 }) as DOMRect;
    label.getBoundingClientRect = () => ({ top: 70 }) as DOMRect;
    const tops = measureAnchorTopsWithin(scope);
    expect(tops.get('c1')).toBe(60);
    expect(tops.get('draft:a')).toBe(60);
    expect(tops.get('draft:b')).toBe(60);
    scope.remove();
  });
});
