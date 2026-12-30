import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { once } from 'events';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AddressInfo } from 'net';
import { serve } from '@hono/node-server';
import { parseComments } from '../src/lib/comment-parser';
import { createAppFull } from './index';
import { createSessionSaver, sessionsFilePath } from './session-persistence';

// Two mdr servers of one user with the same document open, an agent on each.
// The first one's agent has a question waiting on a thread (#540).

let dir: string;
let ended: Array<() => unknown>;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-other-')));
  ended = [];
});
afterEach(async () => {
  for (const end of ended) await end();
  await rm(dir, { recursive: true, force: true });
});

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** A running server, with a review of the document an agent opened. */
async function startServer(filePath: string) {
  const { app, reviewSessions } = createAppFull({
    cwd: dir,
    homeDir: dir,
    platformName: 'linux',
  });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const stop = () => new Promise((stopped) => server.close(stopped));
  ended.push(stop);
  const path = sessionsFilePath(dir, (server.address() as AddressInfo).port);
  const saver = createSessionSaver({ path, getState: () => reviewSessions.exportState() });
  reviewSessions.setPersistNow(() => saver.flushDurable());
  ended.push(() => reviewSessions.dispose());
  const created = await app.request(
    '/api/review-sessions',
    json({ filePaths: [filePath], origin: 'agent' }),
  );
  const { sessionId } = (await created.json()) as { sessionId: string };
  const post = (body: unknown) =>
    app.request(`/api/review-sessions/${sessionId}/agent-comments`, json(body));
  return { app, sessionId, post, save: () => saver.flushDurable(), stop };
}

const FIRST = 'Still waiting?';

async function twoServers(mode: 'ask' | 'review') {
  const filePath = join(dir, 'spec.md');
  await writeFile(filePath, '# Title\n\nAn anchor sentence.\n', 'utf8');
  const first = await startServer(filePath);
  const question = { filePath, anchor: 'An anchor', text: FIRST, author: 'Claude' };
  const posted = await first.post(
    mode === 'ask' ? { mode, questions: [question] } : { mode, comments: [question] },
  );
  expect(posted.status).toBe(201);
  await first.save();
  const second = await startServer(filePath);
  const marker = async () => parseComments(await readFile(filePath, 'utf8')).comments[0];
  return { filePath, first, second, marker };
}

describe('a thread another running server has an agent on', () => {
  it('refuses a question on one whose question is still waiting', async () => {
    const { filePath, first, second, marker } = await twoServers('ask');
    const { id } = await marker();
    const res = await second.post({
      mode: 'ask',
      questions: [{ filePath, commentId: id, text: 'And this?', author: 'Codex' }],
    });
    expect(res.status).toBe(409);
    const after = await marker();
    expect(after).toMatchObject({ sessionId: first.sessionId, expectsReply: true });
    expect(after.replies ?? []).toEqual([]);
  });

  it('refuses a question on one its open review owns, and allows it once that has ended', async () => {
    const { filePath, first, second, marker } = await twoServers('review');
    const { id } = await marker();
    const ask = () =>
      second.post({
        mode: 'ask',
        questions: [{ filePath, commentId: id, text: 'And this?', author: 'Codex' }],
      });
    expect((await ask()).status).toBe(400);
    expect((await marker()).sessionId).toBe(first.sessionId);

    await first.app.request(`/api/review-sessions/${first.sessionId}/abort`, json({}));
    await first.save();
    expect((await ask()).status).toBe(201);
    expect(await marker()).toMatchObject({ sessionId: second.sessionId, expectsReply: true });
  });

  it('allows one at once when the server crashed, with its file still fresh', async () => {
    const { filePath, first, second, marker } = await twoServers('ask');
    const { id } = await marker();
    await first.stop();
    const res = await second.post({
      mode: 'ask',
      questions: [{ filePath, commentId: id, text: 'And this?', author: 'Codex' }],
    });
    expect(res.status).toBe(201);
    expect(await marker()).toMatchObject({ sessionId: second.sessionId, expectsReply: true });
  });

  it("keeps the question waiting when this server's agent only replies", async () => {
    const { filePath, first, second, marker } = await twoServers('ask');
    const { id } = await marker();
    const res = await second.post({
      mode: 'review',
      comments: [],
      replies: [{ filePath, commentId: id, text: 'I wonder too.', author: 'Codex' }],
    });
    expect(res.status).toBe(201);
    const after = await marker();
    expect(after.replies!.map((r) => r.text)).toEqual(['I wonder too.']);
    expect(after).toMatchObject({ sessionId: first.sessionId, expectsReply: true });
  });
});
