import type { FocusDecisionInput } from '../../server/mcp-stdio/types.js';
import type {
  CaptureCall,
  CritiqueExpected,
  CritiqueScoreResult,
  CritiqueScores,
  JudgeResult,
} from './types.js';

/** Points available per dimension. Deterministic 40, judged 60. */
export const MAX_POINTS = {
  validity: 15,
  grounding: 15,
  shape: 10,
  recall: 30,
  precision: 15,
  cardQuality: 15,
} as const;

const RETRY_PENALTY = 5;
const WEIGHT = { must: 2, should: 1 } as const;

/** The call to score: the last valid one. Every invalid call counts as a retry. */
export function pickCapture(calls: readonly CaptureCall[]): {
  decisions: FocusDecisionInput[] | null;
  retries: number;
} {
  const valid = calls.filter((c) => c.valid && c.input);
  const last = valid[valid.length - 1];
  return {
    decisions: last?.input?.decisions ?? null,
    retries: calls.filter((c) => !c.valid).length,
  };
}

export function scoreValidity(madeValidCall: boolean, retries: number): number {
  if (!madeValidCall) return 0;
  return Math.max(0, MAX_POINTS.validity - RETRY_PENALTY * retries);
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Whether an anchor is in the document. Verbatim, except that runs of
 * whitespace compare equal, since a line wrap is not a different passage.
 */
export function anchorFound(doc: string, anchor: string): boolean {
  if (anchor.length === 0) return false;
  return doc.includes(anchor) || collapse(doc).includes(collapse(anchor));
}

/** Share of card anchors and cite anchors found in the document, scaled. */
export function scoreGrounding(
  doc: string,
  decisions: readonly FocusDecisionInput[],
  details: string[] = [],
): number {
  const anchors: string[] = [];
  for (const d of decisions) {
    anchors.push(d.anchor);
    for (const c of d.cites ?? []) anchors.push(c.anchor);
  }
  if (anchors.length === 0) return 0;
  let found = 0;
  for (const a of anchors) {
    if (anchorFound(doc, a)) found++;
    else details.push(`grounding: anchor not in doc: ${JSON.stringify(a.slice(0, 80))}`);
  }
  details.push(`grounding: ${found}/${anchors.length} anchors found`);
  return (MAX_POINTS.grounding * found) / anchors.length;
}

/**
 * Three equal parts: share of cards with 2 to 4 distinct option labels, share
 * of cards that give `unless` whenever they give `suggested`, and whether the
 * card count is within the fixture's bounds.
 */
export function scoreShape(
  decisions: readonly FocusDecisionInput[],
  bounds: CritiqueExpected['cardCount'],
  details: string[] = [],
): number {
  const n = decisions.length;
  if (n === 0) return 0;
  let optionsOk = 0;
  let unlessOk = 0;
  decisions.forEach((d, i) => {
    const labels = new Set(d.options.map((o) => o.label.trim().toLowerCase()));
    if (labels.size >= 2 && labels.size <= 4 && labels.size === d.options.length) optionsOk++;
    else details.push(`shape: card ${i} options are not 2 to 4 distinct labels`);
    if (d.suggested === undefined || (d.unless ?? '').trim().length > 0) unlessOk++;
    else details.push(`shape: card ${i} suggests without unless`);
  });
  const inBounds = n >= bounds.min && n <= bounds.max;
  details.push(
    `shape: ${n} card(s), bounds ${bounds.min}-${bounds.max}${inBounds ? '' : ' (OUT OF BOUNDS)'}`,
  );
  const parts = [optionsOk / n, unlessOk / n, inBounds ? 1 : 0];
  return (MAX_POINTS.shape * parts.reduce((s, v) => s + v, 0)) / parts.length;
}

export interface JudgedScores {
  recall: number;
  precision: number;
  cardQuality: number;
}

/** Turn the judge's per-card verdicts into recall, precision and card quality points. */
export function aggregateJudge(
  judge: JudgeResult,
  expected: CritiqueExpected,
  details: string[] = [],
): JudgedScores {
  const plantedIds = new Set(expected.planted.map((p) => p.id));
  const trapIds = new Set(expected.traps.map((t) => t.id));
  const matched = new Set(judge.cards.map((c) => c.matches).filter((m) => plantedIds.has(m)));

  // Recall: weighted share of planted decisions some card found. A fixture
  // with nothing planted (a settled doc) has nothing to find, so its recall
  // points measure restraint instead: the share of cards that are real
  // decisions, the same share precision uses.
  const totalWeight = expected.planted.reduce((s, p) => s + WEIGHT[p.weight], 0);
  const foundWeight = expected.planted
    .filter((p) => matched.has(p.id))
    .reduce((s, p) => s + WEIGHT[p.weight], 0);
  for (const p of expected.planted) {
    details.push(`recall: ${p.id} (${p.weight}) ${matched.has(p.id) ? 'found' : 'MISSED'}`);
  }

  // Precision: share of cards that are a planted decision or another real
  // decision. A trap match is noise.
  const n = judge.cards.length;
  let good = 0;
  for (const c of judge.cards) {
    if (plantedIds.has(c.matches)) good++;
    else if (trapIds.has(c.matches))
      details.push(`precision: card ${c.index} hit trap ${c.matches}`);
    else if (c.otherIsRealDecision) good++;
    else details.push(`precision: card ${c.index} is not a real decision`);
  }
  const precision = n === 0 ? 0 : (MAX_POINTS.precision * good) / n;
  const recall =
    totalWeight > 0
      ? (MAX_POINTS.recall * foundWeight) / totalWeight
      : n === 0
        ? MAX_POINTS.recall
        : (MAX_POINTS.recall * good) / n;

  // Card quality: mean of the four 0-2 ratings, scaled.
  const ratingSum = judge.cards.reduce(
    (s, c) => s + c.answerableAlone + c.optionsDistinct + c.whySelfContained + c.stakesHonest,
    0,
  );
  const cardQuality = n === 0 ? 0 : (MAX_POINTS.cardQuality * ratingSum) / (n * 4 * 2);

  return { recall, precision, cardQuality };
}

export interface ScoreInput {
  caseName: string;
  doc: string;
  expected: CritiqueExpected;
  calls: readonly CaptureCall[];
  /** Null when the judge was not run (--no-judge). */
  judge: JudgeResult | null;
  /** The agent exited with an error or timed out. No call then is a failure, not restraint. */
  agentFailed?: boolean;
}

export function scoreCritique(input: ScoreInput): CritiqueScoreResult {
  const details: string[] = [];
  // The prompt says to post no deck when nothing qualifies. On a fixture that
  // allows zero cards, making no call at all is that right answer.
  if (input.calls.length === 0 && input.expected.cardCount.min === 0 && !input.agentFailed) {
    details.push('abstained: no mdr_critique call, and this case allows zero cards');
    const full = { ...MAX_POINTS };
    const deterministic = full.validity + full.grounding + full.shape;
    return {
      case: input.caseName,
      scores: {
        ...full,
        recall: input.judge ? full.recall : null,
        precision: input.judge ? full.precision : null,
        cardQuality: input.judge ? full.cardQuality : null,
      },
      deterministic,
      total: input.judge ? 100 : null,
      retries: 0,
      cardCount: 0,
      details,
    };
  }
  const { decisions, retries } = pickCapture(input.calls);
  const validity = scoreValidity(decisions !== null, retries);
  details.push(
    decisions
      ? `validity: valid call with ${decisions.length} card(s), ${retries} retr${retries === 1 ? 'y' : 'ies'}`
      : `validity: no valid mdr_critique call (${input.calls.length} invalid)`,
  );
  const cards = decisions ?? [];
  const grounding = decisions ? scoreGrounding(input.doc, cards, details) : 0;
  const shape = decisions ? scoreShape(cards, input.expected.cardCount, details) : 0;
  const scores: CritiqueScores = {
    validity,
    grounding,
    shape,
    recall: null,
    precision: null,
    cardQuality: null,
  };
  const deterministic = validity + grounding + shape;
  let total: number | null = null;
  if (input.judge) {
    const j = decisions
      ? aggregateJudge(input.judge, input.expected, details)
      : { recall: 0, precision: 0, cardQuality: 0 };
    scores.recall = j.recall;
    scores.precision = j.precision;
    scores.cardQuality = j.cardQuality;
    total = deterministic + j.recall + j.precision + j.cardQuality;
  }
  return {
    case: input.caseName,
    scores,
    deterministic,
    total,
    retries,
    cardCount: cards.length,
    details,
  };
}
