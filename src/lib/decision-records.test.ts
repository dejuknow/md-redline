import { describe, expect, it } from 'vitest';
import { insertComment, parseComments, setVerdict, addReply } from './comment-parser';
import { compactSentDecisions } from './decision-records';
import { isResumable } from './decisions';
import { isDecision, type DecisionSpec } from '../types';

const SPEC: DecisionSpec = {
  why: 'The cap decides how much we have to build before launch and what support will field. It also sets the first number a customer sees on the pricing page, and every later plan is judged against it.',
  stakes: 'shapes',
  options: [
    {
      label: 'Keep 3',
      detail:
        'Ship as specced, revisit after launch with real usage numbers. Lowest build cost, but the early adopters we most want are the ones most likely to hit the limit in week one.',
    },
    {
      label: 'Raise to 5',
      detail:
        'More headroom for larger teams, but needs a billing change, a migration for existing workspaces, and an update to the pricing page and the in-app upgrade prompts.',
    },
    {
      label: 'No cap',
      detail:
        'Simplest rule for users and nothing to explain, but the highest abuse and cost exposure, and it removes the main lever that moves a team to a paid plan later.',
    },
  ],
  suggested: 1,
  unless: 'Billing cannot change before launch.',
  cites: [
    {
      anchor: 'seats are billed monthly',
      note: 'Billing is per seat, so a cap is a pricing lever.',
    },
    { anchor: 'trial lasts 14 days', note: 'Trial users hit the cap fastest.' },
  ],
};

function deck(): string {
  let doc = '# Spec\n\nThe cap at 3 seats applies. Also seats are billed monthly. End.\n';
  doc = insertComment(doc, 'cap at 3', 'Cap?', 'Claude', undefined, undefined, undefined, 'd1', {
    agentInitiated: true,
    expectsReply: true,
    sessionId: 's1',
    decision: SPEC,
  });
  doc = insertComment(
    doc,
    'billed monthly',
    'Billing?',
    'Claude',
    undefined,
    undefined,
    undefined,
    'd2',
    {
      agentInitiated: true,
      expectsReply: true,
      sessionId: 's1',
      decision: SPEC,
    },
  );
  return doc;
}

const SENT = '2026-11-20T10:00:00.000Z';
const byId = (raw: string, id: string) => parseComments(raw).comments.find((c) => c.id === id);

describe('compactSentDecisions', () => {
  it('turns an option verdict into a resolved thread with Decided text', () => {
    let doc = setVerdict(deck(), 'd1', { option: 0, label: 'Keep 3' }, 'ship it');
    doc = compactSentDecisions(doc, ['d1', 'd2'], SENT);
    const c = byId(doc, 'd1')!;
    expect(c.decision).toBeUndefined();
    expect(c.expectsReply).toBeUndefined();
    expect(isDecision(c)).toBe(false);
    expect(c.status).toBe('resolved');
    expect(c.decided).toEqual({ sentAt: SENT, stakes: 'shapes', verdict: 'option' });
    expect(c.replies).toHaveLength(1);
    expect(c.replies![0].text).toBe('Decided: Keep 3. ship it');
    expect(c.replies![0].verdict).toEqual({ option: 0, label: 'Keep 3' });
  });

  it('writes Decided: label without a note and uses the stored label', () => {
    let doc = setVerdict(deck(), 'd1', { option: 1, label: 'Old label' }, '');
    doc = compactSentDecisions(doc, ['d1'], SENT);
    expect(byId(doc, 'd1')!.replies![0].text).toBe('Decided: Old label');
  });

  it('keeps Discuss open with the note', () => {
    let doc = setVerdict(deck(), 'd1', { discuss: true }, 'what about teams?');
    doc = compactSentDecisions(doc, ['d1'], SENT);
    const c = byId(doc, 'd1')!;
    expect(c.status).toBe('open');
    // The options stay on the record, so the reader can still pick one there.
    expect(c.decided).toEqual({
      sentAt: SENT,
      stakes: 'shapes',
      verdict: 'discuss',
      options: SPEC.options.map((o) => o.label),
      ...(SPEC.suggested !== undefined ? { suggested: SPEC.suggested } : {}),
    });
    expect(c.replies![0].text).toBe('Before deciding: what about teams?');
    expect(c.replies![0].verdict).toEqual({ discuss: true });
    const bare = compactSentDecisions(
      setVerdict(deck(), 'd1', { discuss: true }, ''),
      ['d1'],
      SENT,
    );
    expect(byId(bare, 'd1')!.replies![0].text).toBe('Before deciding');
  });

  it('turns an own answer into a resolved thread that reads as the decision', () => {
    let doc = setVerdict(deck(), 'd1', { own: true }, 'Keep the current behavior.');
    doc = compactSentDecisions(doc, ['d1'], SENT);
    const c = byId(doc, 'd1')!;
    expect(c.status).toBe('resolved');
    expect(c.decided).toEqual({ sentAt: SENT, stakes: 'shapes', verdict: 'own' });
    expect(c.replies![0].text).toBe('Decided: Keep the current behavior.');
    expect(c.replies![0].verdict).toEqual({ own: true });
  });

  it('leaves a skipped decision in the file for later, resumable', () => {
    const original = deck();
    const doc = compactSentDecisions(original, ['d1', 'd2'], SENT);
    const c = byId(doc, 'd1')!;
    expect(parseComments(doc).comments).toHaveLength(2);
    expect(c.decision).toEqual(byId(original, 'd1')!.decision);
    expect(c.expectsReply).toBeUndefined();
    expect(c.decided).toBeUndefined();
    expect(isResumable(c)).toBe(true);
    expect(parseComments(doc).cleanMarkdown).toBe(parseComments(original).cleanMarkdown);
  });

  it('keeps the replies on a skipped decision', () => {
    const doc = compactSentDecisions(addReply(deck(), 'd1', 'hold on'), ['d1'], SENT);
    const c = byId(doc, 'd1')!;
    expect(c.decision).toBeDefined();
    expect(c.expectsReply).toBeUndefined();
    expect(c.status ?? 'open').toBe('open');
    expect(c.replies![0].text).toBe('hold on');
  });

  it('keeps agent and other replies next to the verdict reply', () => {
    let doc = addReply(deck(), 'd1', 'agent note', 'Claude');
    doc = setVerdict(doc, 'd1', { option: 2, label: 'No cap' }, '');
    doc = compactSentDecisions(doc, ['d1'], SENT);
    expect(byId(doc, 'd1')!.replies!.map((r) => r.text)).toEqual(['agent note', 'Decided: No cap']);
  });

  it('leaves markers outside the id list and non-deck comments untouched', () => {
    let doc = insertComment(
      deck(),
      'End.',
      'plain',
      'Dennis',
      undefined,
      undefined,
      undefined,
      'p1',
    );
    doc = setVerdict(doc, 'd1', { option: 0, label: 'Keep 3' }, '');
    const out = compactSentDecisions(doc, ['d1'], SENT);
    expect(byId(out, 'p1')).toEqual(byId(doc, 'p1'));
    expect(byId(out, 'd2')!.decision).toBeDefined();
    const all = compactSentDecisions(doc, ['d1', 'd2', 'p1'], SENT);
    expect(byId(all, 'p1')).toEqual(byId(doc, 'p1'));
  });

  it('leaves a legacy sentAt marker alone', () => {
    let doc = setVerdict(deck(), 'd1', { option: 0, label: 'Keep 3' }, '');
    doc = doc.replace('"decision":{', '"decision":{"sentAt":"2026-01-01T00:00:00Z",');
    expect(compactSentDecisions(doc, ['d1'], SENT)).toBe(doc);
  });

  it('keeps a deck marker with a malformed decision byte for byte', () => {
    // One option is not a decision the deck can render, so nothing reads it.
    const broken = deck().replace(
      /("id":"d1"[^\n]*?)"options":\[\{"label":"Keep 3"[^\]]*\]/,
      '$1"options":[{"label":"Keep 3"}]',
    );
    expect(isDecision(byId(broken, 'd1')!)).toBe(false);
    const withReply = setVerdict(broken, 'd1', { option: 0, label: 'Keep 3' }, '');
    for (const doc of [broken, withReply]) {
      const out = compactSentDecisions(doc, ['d1'], SENT);
      expect(byId(out, 'd1')).toEqual(byId(doc, 'd1'));
    }
  });

  it('shrinks a three-option decision with cites below 40% of its size', () => {
    const before = setVerdict(deck(), 'd1', { option: 1, label: 'Raise to 5' }, 'ok');
    const after = compactSentDecisions(before, ['d1'], SENT);
    const marker = (raw: string) => raw.match(/<!-- @comment\{"id":"d1"[^\n]*?-->/)![0];
    expect(marker(after).length).toBeLessThan(marker(before).length * 0.4);
  });
});
