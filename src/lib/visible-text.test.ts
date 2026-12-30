// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../markdown/pipeline';
import {
  collectVisibleTextNodes,
  getVisibleTextContent,
  getVisibleTextOffset,
} from './visible-text';

describe('visible-text helpers', () => {
  it('ignores hidden text containers such as svg defs and style tags', () => {
    document.body.innerHTML = `
      <div id="root">
        Intro
        <style>.x { color: red; }</style>
        <svg>
          <defs>marker text</defs>
          <desc>diagram description</desc>
          <text>Visible label</text>
        </svg>
        <script>console.log('ignore me')</script>
        <span>Outro</span>
      </div>
    `;

    const root = document.getElementById('root')!;
    expect(getVisibleTextContent(root).replace(/\s+/g, ' ').trim()).toBe(
      'Intro Visible label Outro',
    );
  });

  it("skips the editor's margin marks, as the rendered view never shows them", () => {
    document.body.innerHTML = `<div id="root"><div class="cm-line"><span class="cm-md-mark-margin">#</span>Title</div><div class="cm-line"><span class="cm-md-bullet-source">- </span>Item</div></div>`;
    const root = document.getElementById('root')!;
    expect(getVisibleTextContent(root)).toBe('TitleItem');
    const item = root.querySelectorAll('.cm-line')[1].lastChild!;
    expect(getVisibleTextOffset(root, item, 0)).toBe(5);
  });

  it("skips the strut that spaces the editor's loose list items", () => {
    document.body.innerHTML = `<div id="root"><div class="cm-line"><span class="cm-md-loose-strut"><span>\u200b</span></span>One</div><div class="cm-line"><span class="cm-md-loose-strut"><span>\u200b</span></span>Two</div></div>`;
    const root = document.getElementById('root')!;
    expect(getVisibleTextContent(root)).toBe('OneTwo');
    const two = root.querySelectorAll('.cm-line')[1].lastChild!;
    expect(getVisibleTextOffset(root, two, 0)).toBe(3);
  });

  it('collects only visible text nodes', () => {
    document.body.innerHTML = `
      <div id="root">
        <span>Alpha</span>
        <svg><metadata>hidden</metadata><text>Beta</text></svg>
        <template>Gamma</template>
        <span>Delta</span>
      </div>
    `;

    const root = document.getElementById('root')!;
    expect(
      collectVisibleTextNodes(root)
        .map((node) => node.textContent?.trim())
        .filter(Boolean),
    ).toEqual(['Alpha', 'Beta', 'Delta']);
  });

  it('computes offsets without counting hidden svg text', () => {
    document.body.innerHTML =
      '<div id="root"><span id="before">Alpha </span><svg><defs>hidden marker</defs><text>Beta</text></svg><span id="after"> Gamma</span></div>';

    const root = document.getElementById('root')!;
    const betaNode = root.querySelector('svg text')!.firstChild!;
    const gammaNode = document.getElementById('after')!.firstChild!;

    expect(getVisibleTextOffset(root, betaNode, 2)).toBe('Alpha '.length + 2);
    expect(getVisibleTextOffset(root, gammaNode, 1)).toBe('Alpha Beta'.length + 1);
  });

  it('resolves Element targetNode with offset pointing to a child index', () => {
    document.body.innerHTML =
      '<div id="root"><span id="parent"><em>Hello</em><strong> World</strong></span></div>';

    const root = document.getElementById('root')!;
    const parent = document.getElementById('parent')!;

    // offset=1 means the 2nd child node (<strong> World</strong>)
    // Should resolve to the text node inside <strong> at offset 0
    expect(getVisibleTextOffset(root, parent, 1)).toBe('Hello'.length);
  });

  it('resolves Element targetNode when offset === childNodes.length (after last child)', () => {
    // Use a parent whose children are bare text nodes so the "after last child"
    // path resolves without needing to descend through wrapper elements.
    document.body.innerHTML = '<div id="root"><span id="parent">Hello World</span></div>';

    const root = document.getElementById('root')!;
    const parent = document.getElementById('parent')!;

    // parent has 1 child text node "Hello World"; offset 1 === childNodes.length
    // means "after last child" — should return end of the text node (length 11)
    expect(getVisibleTextOffset(root, parent, parent.childNodes.length)).toBe('Hello World'.length);
  });
});

describe('a footnote', () => {
  it('has no number, arrows or hidden heading in the text, only its words', () => {
    document.body.innerHTML = `<div id="root">${renderMarkdown(
      'One[^a] and two[^a].\n\n[^a]: The note.',
    )}</div>`;
    const root = document.getElementById('root')!;
    expect(root.textContent).toContain('One1 and two1.');
    expect(getVisibleTextContent(root).replace(/\s+/g, ' ').trim()).toBe('One and two. The note.');
    // A place in a number is the one of the words after it.
    const number = root.querySelector('[data-footnote-ref]')!.firstChild!;
    expect(getVisibleTextOffset(root, number, 1)).toBe('One'.length);
  });
});

describe('getVisibleTextOffset with a textless target', () => {
  it('reports the position of the next text, not the end of the container', () => {
    // A rule or an image holds no text, so the walker never yields it. Falling
    // through returned the container's total length, which put a selection that
    // starts at the top of the document at its very end.
    document.body.innerHTML = '<div id="root"><hr><p>Alpha beta gamma.</p></div>';
    const root = document.getElementById('root')!;
    expect(getVisibleTextOffset(root, root, 0)).toBe(0);
  });

  it('still reports the end when the target follows all of the text', () => {
    document.body.innerHTML = '<div id="root"><p>Alpha beta gamma.</p><hr></div>';
    const root = document.getElementById('root')!;
    expect(getVisibleTextOffset(root, root, 1)).toBe('Alpha beta gamma.'.length);
  });
});
