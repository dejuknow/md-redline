import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'fs/promises';
import { platform, tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseComments } from '../src/lib/comment-parser';
import { createDocumentLock, documentLocksPath } from './document-lock';
import { fileLockKey } from './file-lock-key';
import { createAppFull } from './index';
import { writePreferences } from './preferences';

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-document-lock-')));
  for (const level of ['log', 'warn'] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const json = (body: unknown, method = 'POST') => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('two servers of one user (#332)', () => {
  it('keep every comment made on one file at the same moment', { timeout: 30_000 }, async () => {
    const file = join(dir, 'plan.md');
    const text = Array.from({ length: 6 }, (_, i) => `Sentence number ${i} here.`).join('\n\n');
    const servers = await Promise.all(
      [0, 1].map(async () => {
        const { app, reviewSessions } = createAppFull({ cwd: dir, homeDir: join(dir, 'home') });
        const res = await (async () => {
          await writeFile(file, text);
          return app.request('/api/review-sessions', json({ filePaths: [file], origin: 'agent' }));
        })();
        return { app, reviewSessions, id: ((await res.json()) as { sessionId: string }).sessionId };
      }),
    );
    try {
      for (let round = 0; round < 6; round++) {
        await writeFile(file, text);
        const answers = await Promise.all(
          Array.from({ length: 6 }, async (_, i) => {
            const { app, id } = servers[i % 2];
            const comments = [
              { filePath: file, anchor: `number ${i}`, text: `Note ${i}`, author: 'Agent' },
            ];
            return (
              await app.request(
                `/api/review-sessions/${id}/agent-comments`,
                json({ mode: 'comment', comments }),
              )
            ).status;
          }),
        );
        expect(answers).toEqual(Array(6).fill(201));
        const { comments } = parseComments(await readFile(file, 'utf8'));
        expect(comments.map((c) => c.text).sort()).toEqual(
          Array.from({ length: 6 }, (_, i) => `Note ${i}`),
        );
      }
      expect(await readdir(documentLocksPath(join(dir, 'home')))).toEqual([]);
      expect(console.warn).not.toHaveBeenCalled();
    } finally {
      for (const s of servers) s.reviewSessions.dispose();
    }
  });
});

describe('a server', () => {
  it('waits for the change another one is making before a save or a rename', async () => {
    const home = join(dir, 'home');
    const file = join(dir, 'plan.md');
    await writeFile(file, 'one');
    await mkdir(home);
    await writePreferences(home, { settings: { enableEditMode: true } });
    const { app, reviewSessions } = createAppFull({ cwd: dir, homeDir: home });
    const elsewhere = createDocumentLock(home);
    try {
      for (const [path, body, method] of [
        ['/api/file', { path: file, content: 'two' }, 'PUT'],
        ['/api/files/rename', { path: file, name: 'renamed.md' }, 'POST'],
      ] as const) {
        const done: string[] = [];
        let answer!: Promise<Response>;
        await elsewhere(fileLockKey(file, platform()), async () => {
          answer = Promise.resolve(app.request(path, json(body, method)));
          void answer.then(() => done.push('answered'));
          await new Promise((r) => setTimeout(r, 120));
          done.push('changed elsewhere');
        });
        expect((await answer).status).toBe(200);
        expect(done).toEqual(['changed elsewhere', 'answered']);
      }
      expect(await readFile(join(dir, 'renamed.md'), 'utf8')).toBe('two');
    } finally {
      reviewSessions.dispose();
    }
  });
});

describe('createDocumentLock', () => {
  it('runs one change to a document at a time, and others beside it', async () => {
    const [one, two] = [createDocumentLock(dir), createDocumentLock(dir)];
    const order: string[] = [];
    let finish!: () => void;
    const first = one('a', async () => {
      order.push('first in');
      await new Promise<void>((r) => (finish = r));
      order.push('first out');
    });
    await vi.waitFor(() => expect(order).toEqual(['first in']));
    const second = two('a', async () => void order.push('second'));
    await two('b', async () => void order.push('another document'));
    finish();
    await Promise.all([first, second]);
    expect(order).toEqual(['first in', 'another document', 'first out', 'second']);
  });

  it('lets go after a change that failed', async () => {
    const lock = createDocumentLock(dir);
    await expect(lock('a', () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(await readdir(documentLocksPath(dir))).toEqual([]);
  });

  it('takes over what a killed server left behind', async () => {
    const names: string[] = [];
    const lock = createDocumentLock(dir);
    await lock('a', async () => void names.push(...(await readdir(documentLocksPath(dir)))));
    expect(names).toHaveLength(1);
    await writeFile(join(documentLocksPath(dir), names[0]), '1 of a server that is gone');
    expect(await lock('a', async () => 'done')).toBe('done');
    expect(await readdir(documentLocksPath(dir))).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('makes the change anyway when there can be no lock', async () => {
    await writeFile(join(dir, '.md-redline'), 'a file where the folder should be');
    expect(await createDocumentLock(dir)('a', async () => 'done')).toBe('done');
    expect(console.warn).toHaveBeenCalled();
  });
});
