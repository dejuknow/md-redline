// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  measureAnchorTops,
  measureAnchorPositionsWithin,
  measureComposerAnchorWithin,
} from './anchor-measure';

/** A stub box: a top and a left are all the measurement reads. */
const box = (top: number, left = 0) => ({ top, left }) as DOMRect;

/** Topmost-mark tops only, as the old map read them. */
const topsOf = (scope: HTMLElement) =>
  new Map([...measureAnchorPositionsWithin(scope)].map(([id, p]) => [id, p.top]));

describe('measureAnchorPositionsWithin', () => {
  it('measures marks relative to the scope element without scrollTop', () => {
    const scope = document.createElement('div');
    const mark = document.createElement('span');
    mark.dataset.commentIds = 'c1';
    scope.appendChild(mark);
    document.body.appendChild(scope);
    scope.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    mark.getBoundingClientRect = () => ({ top: 340 }) as DOMRect;
    expect(topsOf(scope).get('c1')).toBe(240);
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
    const tops = topsOf(scope);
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
    expect(measureComposerAnchorWithin(scope)?.top).toBe(150);
    expect(measureAnchorPositionsWithin(scope).size).toBe(0);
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
    expect(topsOf(scope).get('composer')).toBe(80);
    expect(measureAnchorTops(scope).get('composer')).toBe(80);
    expect(measureComposerAnchorWithin(scope)?.top).toBe(300);
    scope.remove();
  });

  it('reports no composer anchor when nothing is painted', () => {
    const scope = document.createElement('div');
    expect(measureComposerAnchorWithin(scope)).toBeUndefined();
  });

  it("measures the left of the topmost mark's line, relative to the scope", () => {
    const scope = document.createElement('div');
    // One comment painted as three marks: two on its first line, one wrapped below.
    const a = document.createElement('mark');
    const b = document.createElement('mark');
    const c = document.createElement('mark');
    for (const m of [a, b, c]) m.dataset.commentIds = 'c1';
    scope.append(a, b, c);
    document.body.appendChild(scope);
    scope.getBoundingClientRect = () => box(100, 20);
    a.getBoundingClientRect = () => box(300.25, 260);
    b.getBoundingClientRect = () => box(300.125, 180);
    c.getBoundingClientRect = () => box(324, 40);
    expect(measureAnchorPositionsWithin(scope).get('c1')).toEqual({ top: 200.125, left: 160 });
    scope.remove();
  });

  it('takes the left of where a wrapped mark starts, not its union box', () => {
    const scope = document.createElement('div');
    const mark = document.createElement('mark');
    mark.dataset.commentIds = 'c1';
    scope.appendChild(mark);
    document.body.appendChild(scope);
    scope.getBoundingClientRect = () => box(0, 0);
    // Starts mid-line at 300 and wraps to the column's edge at 40.
    mark.getBoundingClientRect = () => box(200, 40);
    mark.getClientRects = () => [box(200, 300), box(224, 40)] as unknown as DOMRectList;
    expect(measureAnchorPositionsWithin(scope).get('c1')).toEqual({ top: 200, left: 300 });
    scope.remove();
  });

  it("measures the selection's left beside its top", () => {
    const scope = document.createElement('div');
    const first = document.createElement('mark');
    const wrapped = document.createElement('mark');
    first.dataset.composerAnchor = '';
    wrapped.dataset.composerAnchor = '';
    scope.append(first, wrapped);
    document.body.appendChild(scope);
    scope.getBoundingClientRect = () => box(50, 10);
    first.getBoundingClientRect = () => box(250, 410);
    wrapped.getBoundingClientRect = () => box(274, 30);
    expect(measureComposerAnchorWithin(scope)).toEqual({ top: 200, left: 400 });
    scope.remove();
  });
});
