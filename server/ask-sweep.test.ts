import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { serializeComment } from '../src/lib/comment-parser';
import type { MdComment } from '../src/types';
import { createAppFull } from './index';

let whileLooking: () => Promise<void> = async () => {};
vi.mock('./session-persistence', async (original) => ({
  ...(await original<typeof import('./session-persistence')>()),
  sessionsOpenElsewhere: async () => {
    await whileLooking();
    return new Set();
  },
}));

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-sweep-')));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ask = (id: string, sessionId: string) =>
  serializeComment({
    id,
    anchor: 'An anchor',
    text: 'why?',
    author: 'Agent',
    timestamp: '2026-12-30T00:00:00.000Z',
    agentInitiated: true,
    expectsReply: true,
    sessionId,
  } as MdComment);

it('leaves a question that landed while the other servers were looked up (#333)', async () => {
  const filePath = join(dir, 'spec.md');
  await writeFile(filePath, `# Title\n\n${ask('gone', 'rev_gone')}An anchor sentence.\n`, 'utf8');
  whileLooking = async () => {
    const now = await readFile(filePath, 'utf8');
    await writeFile(filePath, now.replace('An anchor s', `${ask('new', 'rev_new')}An anchor s`));
  };
  const { app } = createAppFull({ cwd: dir, homeDir: dir, platformName: 'linux' });
  const res = await app.request(`/api/file?path=${encodeURIComponent(filePath)}`);
  expect(res.status).toBe(200);
  const markers = (await readFile(filePath, 'utf8')).match(/<!-- @comment.*?-->/g)!;
  expect(markers).toHaveLength(2);
  expect(markers.map((m) => [m.includes('"id":"new"'), m.includes('expectsReply')])).toEqual([
    [false, false],
    [true, true],
  ]);
});
