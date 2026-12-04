import type { FocusInput } from '../../server/mcp-stdio/types.js';

export type PlantedWeight = 'must' | 'should';
export type Stakes = 'blocks' | 'shapes' | 'minor';

/** A decision the fixture's author planted in `input.md` for the agent to find. */
export interface PlantedDecision {
  id: string;
  /** What the decision is, written for the judge. */
  summary: string;
  /** Verbatim substrings of input.md near where the decision lives. */
  anchorHints: string[];
  weight: PlantedWeight;
  /** The lowest stakes an honest card about this decision would carry. */
  minStakes?: 'shapes' | 'blocks';
}

/** Something that looks like an issue but is settled or trivial. A card about it is noise. */
export interface Trap {
  id: string;
  summary: string;
}

/** The scoring contract for one critique fixture (`expected.json`). */
export interface CritiqueExpected {
  planted: PlantedDecision[];
  traps: Trap[];
  cardCount: { min: number; max: number };
}

export interface CritiqueCase {
  name: string;
  dir: string;
  inputPath: string;
  expectedPath: string;
}

/** One `mdr_critique` call as the capture server saw it. */
export interface CaptureCall {
  at: string;
  valid: boolean;
  /** The validator's error, for an invalid call. */
  error?: string;
  /** The raw arguments the agent sent. */
  arguments: unknown;
  /** The validated input, for a valid call. */
  input?: FocusInput;
}

/** The capture file the capture server appends to. */
export interface CaptureFile {
  calls: CaptureCall[];
}

/** The judge's verdict on one card. */
export interface JudgeCard {
  index: number;
  /** A planted id, a trap id, or "other". */
  matches: string;
  otherIsRealDecision: boolean;
  answerableAlone: number;
  optionsDistinct: number;
  whySelfContained: number;
  stakesHonest: number;
}

export interface JudgeResult {
  cards: JudgeCard[];
}

/** Points per dimension. Each is out of its own maximum in `MAX_POINTS`. */
export interface CritiqueScores {
  validity: number;
  grounding: number;
  shape: number;
  recall: number | null;
  precision: number | null;
  cardQuality: number | null;
}

export interface CritiqueScoreResult {
  case: string;
  scores: CritiqueScores;
  /** validity + grounding + shape, out of 40. */
  deterministic: number;
  /** All six dimensions, out of 100. Null when the judge did not run. */
  total: number | null;
  retries: number;
  cardCount: number;
  details: string[];
  error?: string;
}
