import type { FocusDecisionInput } from '../../server/mcp-stdio/types.js';
import { runClaudeCommand } from './claude.js';
import type { CritiqueExpected, JudgeCard, JudgeResult } from './types.js';

const RATINGS = ['answerableAlone', 'optionsDistinct', 'whySelfContained', 'stakesHonest'] as const;

export function buildJudgePrompt(
  doc: string,
  expected: CritiqueExpected,
  cards: readonly FocusDecisionInput[],
): string {
  const planted = expected.planted.length
    ? expected.planted
        .map(
          (p) =>
            `- ${p.id} (${p.weight}${p.minStakes ? `, honest stakes at least "${p.minStakes}"` : ''}): ${p.summary}`,
        )
        .join('\n')
    : '(none: this document is meant to be settled)';
  const traps = expected.traps.length
    ? expected.traps.map((t) => `- ${t.id}: ${t.summary}`).join('\n')
    : '(none)';
  const cardText = cards
    .map((c, i) => {
      const lines = [
        `### Card ${i}`,
        `- anchor: ${JSON.stringify(c.anchor)}`,
        `- question: ${c.question}`,
        `- why: ${c.why}`,
        `- stakes: ${c.stakes}`,
        '- options:',
        ...c.options.map(
          (o, j) =>
            `  ${j}. ${o.label}${o.detail ? ` (${o.detail})` : ''}${c.suggested === j ? ' [suggested]' : ''}`,
        ),
      ];
      if (c.unless) lines.push(`- unless: ${c.unless}`);
      for (const cite of c.cites ?? []) {
        lines.push(`- cites: ${JSON.stringify(cite.anchor)}${cite.note ? ` (${cite.note})` : ''}`);
      }
      return lines.join('\n');
    })
    .join('\n\n');

  return `You are grading an AI agent's critique of a document. The agent read the document and produced decision cards: each card asks the document's owner to settle one decision by picking an option.

Grade each card on its own. Do not use any tools. Reply with a single JSON object and nothing else: no prose, no code fence.

## The document

<document>
${doc}
</document>

## Decisions planted in the document (the ones a good critique should find)

${planted}

## Traps (things that look like issues but are settled or trivial; a card about one is noise)

${traps}

## The agent's cards

${cardText}

## What to return

{"cards": [{"index": 0, "matches": "<planted id | trap id | other>", "otherIsRealDecision": false, "answerableAlone": 0, "optionsDistinct": 0, "whySelfContained": 0, "stakesHonest": 0}, ...]}

One entry per card, in card order, with "index" equal to the card number. For each card:
- "matches": the id of the planted decision or trap the card is about, or "other" if it is about neither. A card matches a planted decision when it asks the owner to settle that decision, even in different words or from a different angle. Use exactly one id.
- "otherIsRealDecision": only meaningful for "other" (use false otherwise). true when the card raises a genuine, unsettled decision that would change what gets built; false when it is settled in the document, trivial, a summary, or a nitpick.
- "answerableAlone" (0-2): can the owner answer the question from the card alone, without reading the document? 2 yes, 1 mostly, 0 no.
- "optionsDistinct" (0-2): are the options genuinely different choices (not restatements, not one real option plus straw men)? 2 yes, 1 partly, 0 no.
- "whySelfContained" (0-2): does the "why" explain what is at stake and what it conflicts with for someone who has not read the section? 2 yes, 1 partly, 0 no.
- "stakesHonest" (0-2): does the stakes level fit? "blocks" means it must be settled before shipping; most decisions are not blocks. 2 fits, 1 off by one level, 0 badly wrong.`;
}

/** Strip a surrounding code fence and any prose around the outermost JSON object. */
function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('judge output has no JSON object');
  return body.slice(start, end + 1);
}

/**
 * Parse and check the judge's reply. Throws with a specific message on
 * anything off: one entry per card, known ids, booleans, integer ratings 0-2.
 */
export function parseJudgeOutput(
  text: string,
  cardCount: number,
  expected: CritiqueExpected,
): JudgeResult {
  const json = extractJson(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`judge output is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  const cards = (parsed as { cards?: unknown })?.cards;
  if (!Array.isArray(cards)) throw new Error('judge output has no "cards" array');
  if (cards.length !== cardCount) {
    throw new Error(`judge returned ${cards.length} card(s), expected ${cardCount}`);
  }
  const ids = new Set([
    ...expected.planted.map((p) => p.id),
    ...expected.traps.map((t) => t.id),
    'other',
  ]);
  const seen = new Set<number>();
  const out: JudgeCard[] = [];
  for (const raw of cards) {
    const c = raw as Record<string, unknown>;
    const index = c.index;
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= cardCount) {
      throw new Error(`judge card has bad index ${JSON.stringify(index)}`);
    }
    if (seen.has(index as number)) throw new Error(`judge repeated card index ${index}`);
    seen.add(index as number);
    if (typeof c.matches !== 'string' || !ids.has(c.matches)) {
      throw new Error(`judge card ${index} has unknown matches ${JSON.stringify(c.matches)}`);
    }
    if (typeof c.otherIsRealDecision !== 'boolean') {
      throw new Error(`judge card ${index} otherIsRealDecision is not a boolean`);
    }
    for (const r of RATINGS) {
      const v = c[r];
      if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 2) {
        throw new Error(
          `judge card ${index} ${r} must be an integer 0-2, got ${JSON.stringify(v)}`,
        );
      }
    }
    out.push({
      index: index as number,
      matches: c.matches,
      otherIsRealDecision: c.otherIsRealDecision,
      answerableAlone: c.answerableAlone as number,
      optionsDistinct: c.optionsDistinct as number,
      whySelfContained: c.whySelfContained as number,
      stakesHonest: c.stakesHonest as number,
    });
  }
  out.sort((a, b) => a.index - b.index);
  return { cards: out };
}

export function buildJudgeArgs(prompt: string, model: string): string[] {
  return [
    '-p',
    prompt,
    '--model',
    model,
    '--output-format',
    'text',
    '--strict-mcp-config',
    '--allowedTools',
    '',
  ];
}

export interface JudgeRun {
  result: JudgeResult;
  /** Raw replies, one per attempt, for the results dir. */
  raw: string[];
}

/** Ask the judge, retrying once on a malformed reply. Throws after the second failure. */
export async function runJudge(opts: {
  doc: string;
  expected: CritiqueExpected;
  cards: readonly FocusDecisionInput[];
  model: string;
  cwd: string;
  call?: (args: string[], cwd: string) => Promise<string>;
}): Promise<JudgeRun> {
  const call = opts.call ?? ((args, cwd) => runClaudeCommand(args, cwd));
  const args = buildJudgeArgs(buildJudgePrompt(opts.doc, opts.expected, opts.cards), opts.model);
  const raw: string[] = [];
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = await call(args, opts.cwd);
    raw.push(text);
    try {
      return { result: parseJudgeOutput(text, opts.cards.length, opts.expected), raw };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  const error = new Error(`judge failed twice: ${lastError}`) as Error & { raw?: string[] };
  error.raw = raw;
  throw error;
}
