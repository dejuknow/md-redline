// scripts/flaky-e2e.mjs
//
// Lists the e2e tests that passed only on a retry. CI keeps one Playwright
// retry, so a flaky test still turns the run green; this makes each one show
// as a warning on the PR instead of passing unseen.
//
// Usage: node scripts/flaky-e2e.mjs <playwright json report>
// Writes a ::warning annotation per flaky test and a list to the job summary.

import { appendFileSync, existsSync, readFileSync } from 'fs';
import { pathToFileURL } from 'url';

/**
 * @param {any} report - Playwright's JSON reporter output.
 * @returns {Array<{file: string, line: number, title: string, project: string}>}
 */
export function flakyTests(report) {
  const found = [];
  // Top-level suites are the spec files; only describe blocks name a test.
  const walk = (suite, titles, isFile) => {
    const here = !isFile && suite.title ? [...titles, suite.title] : titles;
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        if (test.status !== 'flaky') continue;
        found.push({
          file: spec.file,
          line: spec.line,
          title: [...here, spec.title].join(' › '),
          project: test.projectName,
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child, here, false);
  };
  for (const suite of report?.suites ?? []) walk(suite, [], true);
  return found;
}

// GitHub's workflow-command escaping: data, and properties on top of it.
export const escapeData = (text) =>
  text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (text) => escapeData(text).replace(/:/g, '%3A').replace(/,/g, '%2C');

function main(path) {
  if (!path || !existsSync(path)) {
    console.log(`No Playwright report at ${path}; nothing to check.`);
    return;
  }
  const flaky = flakyTests(JSON.parse(readFileSync(path, 'utf8')));
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (flaky.length === 0) {
    console.log('No e2e test needed a retry.');
    return;
  }
  for (const t of flaky) {
    const file = escapeProperty(`e2e/${t.file}`);
    const message = escapeData(`[${t.project}] ${t.title} passed only on retry`);
    console.log(`::warning file=${file},line=${t.line},title=Flaky e2e test::${message}`);
  }
  if (summary) {
    const lines = flaky.map((t) => `- \`e2e/${t.file}:${t.line}\` [${t.project}] ${t.title}`);
    appendFileSync(
      summary,
      `### ${flaky.length} e2e test(s) passed only on retry\n\n${lines.join('\n')}\n\n` +
        'Fix any of these the PR added or touched before merging.\n',
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv[2]);
