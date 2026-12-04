# Eval Harness

This directory contains the regression harness for the core `md-redline` workflow:

1. an agent reads a markdown file with inline `<!-- @comment{...} -->` markers
2. it edits the document content to address open feedback
3. it removes addressed markers
4. the harness scores the result against deterministic expectations

This is not a UI test suite and not a general model benchmark. It is a task-specific check for how well an agent handles inline markdown review comments.

## Commands

```bash
npm run eval
npm run eval:dry
```

- `npm run eval:dry`
  Validates fixture structure only. It checks that each case has a readable `input.md`, `prompt.txt`, and valid `expected.json`, and that its `markerMode` and `requiresAgent`, when set, name a real mode and agent (a typo in either would skip the case under every agent). It does not call the agent and does not write scored results.
- `npm run eval`
  Runs the full harness, invokes the configured agent adapter on each case, scores the output, and writes results under `eval/results/<timestamp>_<agent>_<format>/`.

## Case Structure

Each case lives in its own directory under `eval/fixtures/`:

```text
eval/fixtures/<case-name>/
  input.md
  prompt.txt
  expected.json
```

- `input.md`
  The markdown document given to the agent. It may contain inline comment markers, threaded replies, resolved comments, frontmatter, tables, code blocks, or overlapping anchors.
- `prompt.txt`
  The per-case instruction layered on top of the adapter's system prompt.
- `expected.json`
  The deterministic scoring contract for the case.

The expectation schema is defined in [types.ts](./types.ts).

## What It Tests

The current fixtures cover the main document-editing scenarios this app cares about:

- direct rewrites of vague or underspecified text
- overlapping comment anchors
- comment markers attached to code blocks
- deletion requests
- threaded comments and reply context
- larger documents with multiple comments
- files with no comments
- YAML frontmatter preservation
- mixed open and resolved comments
- resolved threads left alone even when the reviewer's reply is the latest
- threads answered in an earlier round left alone
- clustered comments inside a single paragraph
- markdown table edits

The harness evaluates document-level behavior, not UI behavior. It does not test selection UX, rendering, keyboard shortcuts, or browser interactions.

## Run Flow

For each case, [runner.ts](./runner.ts) does the following:

1. discover fixture directories under `eval/fixtures/`
2. load `input.md`, `prompt.txt`, and `expected.json`
3. transform the input to the selected format variant
4. write that transformed input to a temp file
5. invoke the configured agent adapter on that temp file
6. read the edited file back from disk
7. transform the output back to the current format
8. score the result
9. write per-case scores and a run summary to `eval/results/`

## Scoring

Scoring is implemented in [scorer.ts](./scorer.ts). The overall score is weighted across three dimensions:

- `parsing` 25%
  Checks whether actionable comment markers were removed after the agent addressed them, and that any skipped comment marked `leaveUntouched` came through with the status and replies it had (with `markerUnchanged: true`, also with the same marker JSON).
- `execution` 50%
  Checks whether the edited document content satisfies the case assertions in `expected.json`.
- `integrity` 25%
  Checks whether any remaining markers are still valid JSON with required fields.

The scoring is deterministic. It does not ask another model to judge quality. It uses marker presence plus substring assertions such as:

- content that should contain specific text
- content that should not contain specific text
- whether the clean markdown should change at all

## Agent And Model

The runner supports pluggable agent adapters, but the current registry only includes the adapter id `claude-cli` in [runner.ts](./runner.ts).

That adapter is implemented in [agents/claude-cli.ts](./agents/claude-cli.ts). It shells out to the local `claude` CLI and:

- creates a temp working directory
- copies the case input into `input.md`
- prepends a system prompt that explains the inline comment format and required behavior
- shells out to the local `claude` CLI with `Read`, `Edit`, and `Write` tool access
- reads the edited file back from disk

The model is pinned (default `claude-opus-5-5`, set in [agents/run-claude.ts](./agents/run-claude.ts)) so scores stay comparable across runs. Override it with `--model`. Each run records the model in `summary.json`. Runs before 2026-09-25 used the CLI's default model and did not record it.

## Formats

The runner also supports format adapters, but the current registry only includes `current` in [formats/index.ts](./formats/index.ts). That format is a passthrough for the current inline marker format used by this app.

## CLI Flags

The runner supports these flags:

- `-c`, `--case`
  Run only cases whose directory name includes the provided substring.
- `-a`, `--agent`
  Select the agent adapter. Current default and only built-in option: `claude-cli`.
- `-m`, `--model`
  Model passed to `claude --model`. Default: `claude-opus-5-5`.
- `-f`, `--format`
  Select the format adapter. Current default and only built-in option: `current`.
- `--dry-run`
  Validate fixtures without invoking the agent.
- `-v`, `--verbose`
  Print detailed scoring output for each case.

Examples:

```bash
npm run eval
npm run eval -- --dry-run
npm run eval -- --case overlapping
npm run eval -- --verbose
```

## Results

Each full run writes a timestamped directory under `eval/results/`:

```text
eval/results/<timestamp>_<agent>_<format>/
  summary.json
  <case-name>/
    scores.json
    output.md
```

- `summary.json`
  Aggregate metadata plus all case scores for the run.
- `<case-name>/scores.json`
  Per-case scoring details.
- `<case-name>/output.md`
  The markdown the agent wrote, so a score change can be checked against the actual edit.

## Critique evals

A separate track under [critique/](./critique/) measures how good an agent's critique is when it gets the real Critique prompt (`buildTriagePrompt` in `src/lib/agent-prompts.ts`) and the real `mdr_critique` tool, so a change to either shows up as a score change.

```bash
npm run eval:critique:dry                 # validate fixtures, no agent
npm run eval:critique                     # full run, judged
npm run eval:critique -- --no-judge       # deterministic part only (out of 40)
npm run eval:critique -- --case pricing --repeat 3 --judge-model <model>
npm run eval:critique -- --repeat 3 --label about-10 --extra-guidance "Aim for about 10 decisions."
```

`--extra-guidance` adds one paragraph to the end of both the prompt and the advertised tool description, so a wording change can be compared against the shipped text without editing app code. `--label` names the results folder.

Each case copies `input.md` to a temp dir and runs `claude -p` (model pinned as above, `--model` to override) with only `Read` and `mcp__mdr__mdr_critique`. The tool is served by [critique/capture-server.ts](./critique/capture-server.ts), which advertises the real `mdr_critique` entry from `MDR_TOOLS`, validates with the real `validateFocusInput`, records every call, and answers a valid one as if the user skipped every card. It never starts md-redline or touches the home dir.

Fixtures live in `critique/fixtures/NN-name/` as `input.md` plus `expected.json` (`CritiqueExpected` in [critique/types.ts](./critique/types.ts)): planted decisions with verbatim `anchorHints`, traps, and a card count range. A settled fixture (nothing planted) may set `cardCount.min` to 0: the prompt says to post no deck when nothing qualifies, so a run that makes no call at all scores full marks there, provided the agent exited cleanly (a crash or timeout before any call scores 0).

Scoring (0 to 100, [critique/scorer.ts](./critique/scorer.ts)):

- Deterministic, 40: `validity` 15 (a valid call; 5 off per invalid retry), `grounding` 15 (card and cite anchors found in the doc), `shape` 10 (2 to 4 distinct options, `unless` with every `suggested`, card count in range).
- Judged, 60, one JSON-only `claude -p` call per case ([critique/judge.ts](./critique/judge.ts), `--judge-model`, default the agent model): `recall` 30 (planted decisions found, `must` counts double), `precision` 15 (cards that are planted or other real decisions; traps count against), `cardQuality` 15 (four 0-2 ratings per card).

A malformed judge reply is retried once; a second failure fails the case. Results go to `eval/results/<timestamp>_critique_<model>/`: `summary.json`, and per case `agent.txt`, `capture.json`, `judge.json` and `scores.json` (under `run-N/` with `--repeat`). `--repeat N` reports each case's mean and min.
