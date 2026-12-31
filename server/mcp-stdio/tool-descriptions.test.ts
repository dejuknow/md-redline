import { describe, expect, it } from 'vitest';
import { MDR_TOOLS } from './server';

/**
 * The tool descriptions are the only thing that decides which tool an agent
 * reaches for, and the two review tools are named from opposite points of
 * view: mdr_comment is the agent reviewing, mdr_request_review is the human
 * reviewing. "I want to review analytics.md in mdr" therefore points at the
 * wrong one, and the failure is not quiet: mdr_comment writes comment markers
 * into a file the user only wanted to read.
 */
function describeOf(name: string): string {
  const tool = MDR_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`${name} is not advertised`);
  return tool.description;
}

describe('review tool disambiguation', () => {
  it('does not open mdr_comment on a phrase that matches "review X in mdr"', () => {
    // The original opening was "Review markdown files in md-redline (mdr) and
    // leave inline feedback", a near-verbatim match for what a user types when
    // they mean the opposite tool.
    const first = describeOf('mdr_comment').split('\n')[0];
    expect(first).not.toMatch(/^Review markdown files in md-redline/);
  });

  it('says whose comments mdr_comment posts, in its first sentence', () => {
    const first = describeOf('mdr_comment').split('.')[0];
    expect(first).toMatch(/YOUR OWN/);
  });

  it('routes the user-is-reviewer phrasings from mdr_comment to mdr_request_review', () => {
    const d = describeOf('mdr_comment');
    expect(d).toContain('mdr_request_review');
    expect(d).toMatch(/I want to review/);
  });

  it('has mdr_request_review claim those phrasings itself', () => {
    const d = describeOf('mdr_request_review');
    expect(d).toMatch(/I want to review/);
    expect(d).toMatch(/USER/);
  });

  it('advertises all seven tools', () => {
    expect(MDR_TOOLS.map((t) => t.name).sort()).toEqual([
      'mdr_add_files',
      'mdr_ask',
      'mdr_baseline',
      'mdr_comment',
      'mdr_critique',
      'mdr_request_review',
      'mdr_wait',
    ]);
  });
});

describe('the old tool name', () => {
  it('is not advertised, so it cannot compete for "review X in mdr"', () => {
    expect(MDR_TOOLS.map((t) => t.name)).not.toContain('mdr_review');
  });
});

describe('mdr_baseline', () => {
  it('tells the agent to call it BEFORE editing', () => {
    expect(describeOf('mdr_baseline')).toMatch(/BEFORE/);
  });

  it('is pointed at from mdr_request_review, since that is where an agent decides its workflow', () => {
    expect(describeOf('mdr_request_review')).toContain('mdr_baseline');
  });

  it('warns against calling it after editing', () => {
    expect(describeOf('mdr_baseline')).toMatch(/Do not call it after you have already edited/);
    expect(describeOf('mdr_request_review')).toMatch(
      /Calling it after you have edited does not help/,
    );
  });
});

describe('mdr_critique', () => {
  it('names every input field and the one-decision-per-card rule', () => {
    const d = describeOf('mdr_critique');
    for (const word of ['anchor', 'question', 'why', 'stakes', 'options', 'suggested', 'cites'])
      expect(d).toContain(word);
    expect(d).toMatch(/one decision per card/);
    expect(d).toMatch(/30 decisions per deck is the hard limit, not a target/);
    expect(d).toMatch(/already answers/);
    expect(d).toMatch(/do not call this tool/);
  });
  it('claims the triage phrasing', () => {
    expect(describeOf('mdr_critique')).toMatch(/triage/);
  });
  it('takes no enableResolve, which nothing in a deck would read', () => {
    const tool = MDR_TOOLS.find((t) => t.name === 'mdr_critique')!;
    expect(Object.keys(tool.inputSchema.properties)).toEqual([
      'filePath',
      'sessionId',
      'author',
      'decisions',
    ]);
  });
  it('triggers on triage only, never on a plain review request', () => {
    const d = describeOf('mdr_critique');
    expect(d).toContain(
      'when the user asks you to triage a long document or find the decisions they need to make',
    );
    expect(d.replace(/md-redline/g, '')).not.toMatch(/\breview\b/i);
  });
  it('documents unless and the five-cite cap in the schema', () => {
    const tool = MDR_TOOLS.find((t) => t.name === 'mdr_critique')!;
    const props = tool.inputSchema.properties as unknown as {
      decisions: {
        items: { properties: Record<string, { description: string; maxItems: number }> };
      };
    };
    const items = props.decisions.items.properties;
    expect(items.unless.description).toContain('Required with suggested');
    expect(items.cites.maxItems).toBe(5);
  });
  it('answers Discuss with mdr_ask on the commentId, not mdr_comment', () => {
    const d = describeOf('mdr_critique');
    expect(d).toContain('mdr_ask');
    expect(d).toContain('commentId');
    expect(d).not.toContain('mdr_comment');
  });
  it('says a deck can join a session that is open already (#503)', () => {
    expect(describeOf('mdr_critique')).toMatch(/already open with the user, pass its `sessionId`/);
    const tool = MDR_TOOLS.find((t) => t.name === 'mdr_critique')!;
    expect(tool.inputSchema.required).toEqual(['filePath', 'decisions']);
  });
  it('says the mdr_critique Session ID works for mdr_ask', () => {
    const tool = MDR_TOOLS.find((t) => t.name === 'mdr_ask')!;
    const props = tool.inputSchema.properties as unknown as Record<string, { description: string }>;
    expect(props.sessionId.description).toContain('mdr_critique');
  });
});
