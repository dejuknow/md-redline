import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CritiqueCase, CritiqueExpected } from './types.js';

export async function discoverCritiqueCases(
  fixturesDir: string,
  filter?: string,
): Promise<CritiqueCase[]> {
  const entries = await readdir(fixturesDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && (!filter || e.name.includes(filter)))
    .map((e) => e.name)
    .sort()
    .map((name) => {
      const dir = join(fixturesDir, name);
      return {
        name,
        dir,
        inputPath: join(dir, 'input.md'),
        expectedPath: join(dir, 'expected.json'),
      };
    });
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/**
 * Every problem with an `expected.json`, checked against its `input.md`.
 * Empty when the fixture is usable.
 */
export function expectedProblems(raw: unknown, doc: string): string[] {
  const errors: string[] = [];
  if (!isObj(raw)) return ['expected.json is not an object'];
  const ids = new Set<string>();
  const claim = (id: unknown, where: string) => {
    if (!nonEmpty(id)) {
      errors.push(`${where}.id must be a non-empty string`);
      return;
    }
    if (ids.has(id)) errors.push(`duplicate id ${id}`);
    ids.add(id);
  };

  if (!Array.isArray(raw.planted)) errors.push('planted must be an array');
  else {
    raw.planted.forEach((p, i) => {
      const where = `planted[${i}]`;
      if (!isObj(p)) {
        errors.push(`${where} must be an object`);
        return;
      }
      claim(p.id, where);
      if (!nonEmpty(p.summary)) errors.push(`${where}.summary must be a non-empty string`);
      if (p.weight !== 'must' && p.weight !== 'should') {
        errors.push(`${where}.weight must be "must" or "should"`);
      }
      if (p.minStakes !== undefined && p.minStakes !== 'shapes' && p.minStakes !== 'blocks') {
        errors.push(`${where}.minStakes must be "shapes" or "blocks" if present`);
      }
      if (!Array.isArray(p.anchorHints) || p.anchorHints.length === 0) {
        errors.push(`${where}.anchorHints must be a non-empty array`);
      } else {
        for (const h of p.anchorHints) {
          if (!nonEmpty(h)) errors.push(`${where}.anchorHints has an empty entry`);
          else if (!doc.includes(h)) {
            errors.push(`${where}.anchorHints not verbatim in input.md: ${JSON.stringify(h)}`);
          }
        }
      }
    });
  }

  if (!Array.isArray(raw.traps)) errors.push('traps must be an array');
  else {
    raw.traps.forEach((t, i) => {
      const where = `traps[${i}]`;
      if (!isObj(t)) {
        errors.push(`${where} must be an object`);
        return;
      }
      claim(t.id, where);
      if (!nonEmpty(t.summary)) errors.push(`${where}.summary must be a non-empty string`);
    });
  }
  if (ids.has('other')) errors.push('"other" is reserved and cannot be an id');

  const cc = raw.cardCount;
  if (!isObj(cc) || !Number.isInteger(cc.min) || !Number.isInteger(cc.max)) {
    errors.push('cardCount must be { min, max } integers');
  } else if ((cc.min as number) < 0 || (cc.min as number) > (cc.max as number)) {
    errors.push(`cardCount must satisfy 0 <= min <= max (got ${cc.min}-${cc.max})`);
  } else if (cc.min === 0 && Array.isArray(raw.planted) && raw.planted.length > 0) {
    errors.push('cardCount.min can be 0 only when nothing is planted');
  } else if ((cc.max as number) > 30) {
    errors.push('cardCount.max cannot exceed 30, the tool limit');
  }
  return errors;
}

export async function loadCase(
  c: CritiqueCase,
): Promise<{ doc: string; expected: CritiqueExpected }> {
  const doc = await readFile(c.inputPath, 'utf-8');
  const raw: unknown = JSON.parse(await readFile(c.expectedPath, 'utf-8'));
  const problems = expectedProblems(raw, doc);
  if (problems.length) throw new Error(`${c.name}: ${problems.join('; ')}`);
  return { doc, expected: raw as CritiqueExpected };
}

/** Check every case; returns the error lines per case name (empty map means all valid). */
export async function validateCases(cases: CritiqueCase[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const c of cases) {
    const errors: string[] = [];
    let doc: string | null = null;
    try {
      doc = await readFile(c.inputPath, 'utf-8');
    } catch {
      errors.push('missing input.md');
    }
    let raw: unknown = null;
    try {
      raw = JSON.parse(await readFile(c.expectedPath, 'utf-8'));
    } catch {
      errors.push('missing or invalid expected.json');
    }
    if (doc !== null && raw !== null) errors.push(...expectedProblems(raw, doc));
    if (errors.length) out.set(c.name, errors);
  }
  return out;
}
