// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  measureAnchorTops,
  measureAnchorTopsWithin,
  measureComposerAnchorTopWithin,
} from './anchor-measure';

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

  it('measures the selection apart from the comment map', () => {
    const scope = document.createElement('div');
    const a = document.createElement('mark');
    const b = document.createElement('mark');
    a.dataset.composerAnchor = '';
    b.dataset.composerAnchor = '';
    scope.append(a, b);
    document.body.appendChild(scope);
    scope.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    a.getBoundingClientRect = () => ({ top: 400 }) as DOMRect;
    b.getBoundingClientRect = () => ({ top: 250 }) as DOMRect;
    expect(measureComposerAnchorTopWithin(scope)).toBe(150);
    expect(measureAnchorTopsWithin(scope).size).toBe(0);
    expect(measureAnchorTops(scope).size).toBe(0);
    scope.remove();
  });

  it('keeps a comment with id "composer" apart from the selection', () => {
    const scope = document.createElement('div');
    const comment = document.createElement('mark');
    comment.dataset.commentIds = 'composer';
    const selection = document.createElement('mark');
    selection.dataset.composerAnchor = '';
    scope.append(comment, selection);
    document.body.appendChild(scope);
    scope.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    comment.getBoundingClientRect = () => ({ top: 80 }) as DOMRect;
    selection.getBoundingClientRect = () => ({ top: 300 }) as DOMRect;
    expect(measureAnchorTopsWithin(scope).get('composer')).toBe(80);
    expect(measureAnchorTops(scope).get('composer')).toBe(80);
    expect(measureComposerAnchorTopWithin(scope)).toBe(300);
    scope.remove();
  });

  it('reports no composer anchor when nothing is painted', () => {
    const scope = document.createElement('div');
    expect(measureComposerAnchorTopWithin(scope)).toBeUndefined();
  });
});
