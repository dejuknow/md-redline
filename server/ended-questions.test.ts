// What is left in the file of a question whose agent is gone. The question goes,
// but never what the reader wrote on it (#572).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createAppFull } from './index';
import { revOf } from './file-version';
import { addReply, parseComments } from '../src/lib/comment-parser';

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** An agent that asked two questions in one go, the first answered in the page. */
async function setup() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ended-')));
  const file = join(dir, 'plan.md');
  await writeFile(file, '# Plan\n\nWe launch on Monday, with a party.\n');
  const { app, reviewSessions } = createAppFull({ cwd: dir, homeDir: dir });
  cleanups.push(async () => {
    reviewSessions.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const send = async (method: string, path: string, body: unknown = {}) => {
    const headers = { 'content-type': 'application/json' };
    const res = await app.request(path, { method, headers, body: JSON.stringify(body) });
    expect(res.ok, `${path} ${await res.clone().text()}`).toBe(true);
    return (await res.json()) as Record<string, string>;
  };
  const { sessionId } = await send('POST', '/api/review-sessions', {
    filePaths: [file],
    origin: 'agent',
  });
  const review = `/api/review-sessions/${sessionId}`;
  const { askId } = await send('POST', `${review}/agent-comments`, {
    questions: ['Monday', 'party'].map((anchor) => ({
      filePath: file,
      anchor,
      text: `Which ${anchor}?`,
      author: 'Claude',
    })),
  });
  const comments = async () => parseComments(await readFile(file, 'utf8')).comments;
  const asked = await readFile(file, 'utf8');
  const [first, second] = (await comments()).map((c) => c.id);
  const save = (content: string) =>
    send('PUT', '/api/file', { path: file, content, expectedRev: revOf(asked) });
  return { reviewSessions, review, askId, file, asked, first, second, send, save, comments };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** The questions still in the file, each with its replies. */
const left = async ({ comments }: Setup) =>
  (await comments()).map((c) => ({
    text: c.text,
    replies: c.replies?.map((r) => r.text) ?? [],
    asks: c.expectsReply === true,
  }));

describe('a question whose agent is gone', () => {
  it.each<[string, (s: Setup) => Promise<unknown> | void]>([
    ['is stopped', (s) => s.send('POST', `${s.review}/abort`)],
    [
      'expires with the page closed',
      (s) => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60_000 });
        s.reviewSessions.startSweep(5);
      },
    ],
  ])('stays with the answer on it when the review %s', async (_, end) => {
    const s = await setup();
    await s.save(addReply(s.asked, s.first, 'The third one.', 'Reader'));
    expect(await left(s)).toHaveLength(2);
    await end(s);
    await vi.waitFor(async () =>
      expect(await left(s)).toEqual([
        { text: 'Which Monday?', replies: ['The third one.'], asks: false },
      ]),
    );
  });

  it('goes when only the agent has written on it', async () => {
    const s = await setup();
    const note = JSON.stringify([
      { id: 'r', text: 'Take your time.', author: 'Claude', agent: true, timestamp: '2026-01-01' },
    ]);
    await s.save(
      s.asked.replace('"text":"Which Monday?"', `"text":"Which Monday?","replies":${note}`),
    );
    expect((await left(s))[0].replies).toEqual(['Take your time.']);
    await s.send('POST', `${s.review}/abort`);
    await vi.waitFor(async () => expect(await left(s)).toEqual([]));
  });

  it('stays with the answer on it when a program answers it', async () => {
    const s = await setup();
    await s.save(addReply(s.asked, s.first, 'The third one.', 'Reader'));
    await s.send('POST', `${s.review}/asks/${s.askId}/reply`, {
      replies: [s.first, s.second].map((commentId) => ({ commentId, text: 'Never mind.' })),
    });
    await vi.waitFor(async () =>
      expect(await left(s)).toEqual([
        { text: 'Which Monday?', replies: ['The third one.'], asks: false },
      ]),
    );
  });

  it('stays with the answer on it when the agent takes it back in a comment', async () => {
    const s = await setup();
    await s.save(addReply(s.asked, s.first, 'The third one.', 'Reader'));
    await s.send('POST', `${s.review}/agent-comments`, {
      mode: 'review',
      replies: [s.first, s.second].map((commentId) => ({
        filePath: s.file,
        commentId,
        text: 'Never mind.',
        author: 'Claude',
      })),
    });
    await vi.waitFor(async () =>
      expect(await left(s)).toEqual([
        { text: 'Which Monday?', replies: ['The third one.', 'Never mind.'], asks: false },
      ]),
    );
  });
});
