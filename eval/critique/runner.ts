/**
 * Critique quality eval. Runs an agent on each fixture with md-redline's real
 * Critique prompt and the real `mdr_critique` tool (served by a capture
 * server), then scores the cards it posted. See eval/README.md.
 */
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_MODEL } from '../agents/run-claude.js';
import { buildAgentPrompt, runCritiqueAgent } from './agent.js';
import { critiqueTools, readCaptureFile } from './capture-core.js';
import { discoverCritiqueCases, loadCase, validateCases } from './fixtures.js';
import { runJudge } from './judge.js';
import { pickCapture, scoreCritique } from './scorer.js';
import type { CritiqueCase, CritiqueScoreResult, JudgeResult } from './types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(HERE, 'fixtures');
const RESULTS_DIR = join(HERE, '..', 'results');

interface RunOptions {
  model: string;
  judgeModel: string;
  noJudge: boolean;
  verbose: boolean;
  /** A paragraph added to both the prompt and the tool description, for A/B runs. */
  extraGuidance?: string;
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function runOnce(
  c: CritiqueCase,
  opts: RunOptions,
  outDir: string,
): Promise<CritiqueScoreResult> {
  const { doc, expected } = await loadCase(c);
  await mkdir(outDir, { recursive: true });
  const tempDir = await mkdtemp(join(tmpdir(), 'mdr-critique-eval-'));
  const inputPath = join(tempDir, 'input.md');
  const capturePath = join(tempDir, 'capture.json');
  let agentError: string | undefined;
  try {
    await copyFile(c.inputPath, inputPath);
    try {
      const stdout = await runCritiqueAgent({
        tempDir,
        inputPath,
        capturePath,
        model: opts.model,
        extraGuidance: opts.extraGuidance,
      });
      await writeFile(join(outDir, 'agent.txt'), stdout);
    } catch (err) {
      // A timeout or non-zero exit after a valid call still leaves a deck to score.
      agentError = errMsg(err);
      const stdout = (err as { stdout?: string }).stdout ?? '';
      await writeFile(join(outDir, 'agent.txt'), `${stdout}\n\n[agent error]\n${agentError}\n`);
    }
    const capture = readCaptureFile(capturePath);
    await writeFile(join(outDir, 'capture.json'), JSON.stringify(capture, null, 2));
    const { decisions } = pickCapture(capture.calls);

    let judge: JudgeResult | null = null;
    let judgeError: string | undefined;
    if (!opts.noJudge) {
      if (!decisions) judge = { cards: [] };
      else {
        try {
          const run = await runJudge({
            doc,
            expected,
            cards: decisions,
            model: opts.judgeModel,
            cwd: tempDir,
          });
          judge = run.result;
          await writeFile(
            join(outDir, 'judge.json'),
            JSON.stringify({ model: opts.judgeModel, ...run.result, raw: run.raw }, null, 2),
          );
        } catch (err) {
          judgeError = errMsg(err);
          const raw = (err as { raw?: string[] }).raw ?? [];
          await writeFile(
            join(outDir, 'judge.json'),
            JSON.stringify({ model: opts.judgeModel, error: judgeError, raw }, null, 2),
          );
        }
      }
    }

    const result = scoreCritique({
      caseName: c.name,
      doc,
      expected,
      calls: capture.calls,
      judge,
      agentFailed: agentError !== undefined,
    });
    if (judgeError) {
      // The judged 60% is unknown, so the case fails rather than reporting a
      // deterministic-only number as if it were the full score.
      result.error = judgeError;
      result.total = 0;
    } else if (!decisions && agentError) {
      result.error = agentError;
    }
    if (agentError && decisions) result.details.push(`agent exited with an error: ${agentError}`);
    await writeFile(join(outDir, 'scores.json'), JSON.stringify(result, null, 2));
    return result;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

const headline = (r: CritiqueScoreResult, noJudge: boolean) =>
  noJudge ? r.deterministic : (r.total ?? 0);

function fmt(n: number | null, width = 6): string {
  return (n === null ? 'n/a' : n.toFixed(1)).padStart(width);
}

async function main() {
  const { values } = parseArgs({
    options: {
      case: { type: 'string', short: 'c' },
      model: { type: 'string', short: 'm', default: DEFAULT_MODEL },
      'judge-model': { type: 'string' },
      'no-judge': { type: 'boolean', default: false },
      repeat: { type: 'string', default: '1' },
      'dry-run': { type: 'boolean', default: false },
      verbose: { type: 'boolean', short: 'v', default: false },
      'extra-guidance': { type: 'string' },
      label: { type: 'string' },
    },
    strict: true,
  });

  const cases = await discoverCritiqueCases(FIXTURES_DIR, values.case);
  if (cases.length === 0) {
    console.error('No matching critique cases found.');
    process.exit(1);
  }
  console.log(`Found ${cases.length} critique case(s)\n\nValidating fixtures...`);
  const problems = await validateCases(cases);
  for (const c of cases) {
    const errs = problems.get(c.name);
    if (errs) console.error(`  INVALID: ${c.name}\n${errs.map((e) => `    - ${e}`).join('\n')}`);
    else console.log(`  OK: ${c.name}`);
  }
  if (problems.size > 0) {
    console.error('\nFixture validation failed.');
    process.exit(1);
  }

  // The prompt and the advertised tool both come from the app; check they build.
  const samplePath = join(tmpdir(), 'sample', 'input.md');
  const prompt = buildAgentPrompt(samplePath);
  if (!prompt.includes(samplePath) || !prompt.includes('mdr_critique')) {
    console.error('\nbuildTriagePrompt did not produce a usable prompt.');
    process.exit(1);
  }
  critiqueTools();
  console.log('  OK: prompt and mdr_critique tool build');

  if (values['dry-run']) {
    console.log('\nDry run complete: all critique fixtures valid.');
    return;
  }

  const repeat = Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1) {
    console.error(`--repeat must be a positive integer, got ${values.repeat}`);
    process.exit(1);
  }
  const opts: RunOptions = {
    model: values.model!,
    judgeModel: values['judge-model'] ?? values.model!,
    noJudge: values['no-judge']!,
    verbose: values.verbose!,
    extraGuidance: values['extra-guidance'],
  };
  if (opts.extraGuidance) console.log(`\nExtra guidance: ${JSON.stringify(opts.extraGuidance)}`);
  console.log(
    `\nRunning model="${opts.model}"${opts.noJudge ? ', no judge' : `, judge="${opts.judgeModel}"`}, repeat=${repeat}\n`,
  );

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const label = values.label ? `_${values.label.replace(/[^\w.-]+/g, '-')}` : '';
  const runDir = join(RESULTS_DIR, `${timestamp}_critique_${opts.model}${label}`);
  await mkdir(runDir, { recursive: true });

  const perCase: {
    case: string;
    runs: CritiqueScoreResult[];
    mean: number;
    min: number;
  }[] = [];
  for (const c of cases) {
    const runs: CritiqueScoreResult[] = [];
    for (let i = 0; i < repeat; i++) {
      const label = repeat > 1 ? `${c.name} (run ${i + 1}/${repeat})` : c.name;
      process.stdout.write(`Running: ${label}...`);
      const outDir = repeat > 1 ? join(runDir, c.name, `run-${i + 1}`) : join(runDir, c.name);
      let r: CritiqueScoreResult;
      try {
        r = await runOnce(c, opts, outDir);
      } catch (err) {
        r = {
          case: c.name,
          scores: {
            validity: 0,
            grounding: 0,
            shape: 0,
            recall: null,
            precision: null,
            cardQuality: null,
          },
          deterministic: 0,
          total: opts.noJudge ? null : 0,
          retries: 0,
          cardCount: 0,
          details: [],
          error: errMsg(err),
        };
        await mkdir(outDir, { recursive: true });
        await writeFile(join(outDir, 'scores.json'), JSON.stringify(r, null, 2));
      }
      runs.push(r);
      const h = headline(r, opts.noJudge);
      console.log(r.error ? ` FAILED (${r.error.split('\n')[0]})` : ` done (${h.toFixed(1)})`);
      if (opts.verbose) for (const d of r.details) console.log(`    ${d}`);
    }
    const hs = runs.map((r) => headline(r, opts.noJudge));
    perCase.push({
      case: c.name,
      runs,
      mean: hs.reduce((s, v) => s + v, 0) / hs.length,
      min: Math.min(...hs),
    });
  }

  const max = opts.noJudge ? 40 : 100;
  const header = `${'Case'.padEnd(24)} | Valid | Ground | Shape | Recall |  Prec |  Qual |   Mean |    Min (of ${max})`;
  console.log(`\n${header}\n${'-'.repeat(header.length)}`);
  const meanOf = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x !== null);
    return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
  };
  for (const pc of perCase) {
    const dim = (k: keyof CritiqueScoreResult['scores']) => meanOf(pc.runs.map((r) => r.scores[k]));
    console.log(
      [
        pc.case.padEnd(24),
        fmt(dim('validity'), 5),
        fmt(dim('grounding')),
        fmt(dim('shape'), 5),
        fmt(dim('recall')),
        fmt(dim('precision'), 5),
        fmt(dim('cardQuality'), 5),
        fmt(pc.mean),
        fmt(pc.min),
      ].join(' | '),
    );
  }
  const overallMean = perCase.reduce((s, pc) => s + pc.mean, 0) / perCase.length;
  console.log(`${'-'.repeat(header.length)}\nOverall mean: ${overallMean.toFixed(1)} / ${max}`);

  const failures = perCase.flatMap((pc) =>
    pc.runs.filter((r) => r.error).map((r) => `${pc.case}: ${r.error!.split('\n')[0]}`),
  );
  if (failures.length) {
    console.log(`\n${failures.length} run(s) failed and scored 0:`);
    for (const f of failures) console.log(`  - ${f}`);
  }

  const summary = {
    timestamp,
    model: opts.model,
    judgeModel: opts.noJudge ? null : opts.judgeModel,
    judged: !opts.noJudge,
    extraGuidance: opts.extraGuidance ?? null,
    maxScore: max,
    repeat,
    cases: perCase.length,
    overallMean,
    failures,
    results: perCase,
  };
  await writeFile(join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(`\nResults saved to: ${runDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
