import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';
import { tmpdir } from 'os';
import type { PersistedSession, PersistedStoreState } from './review-sessions';
import {
  cleanStaleTempFiles,
  createSessionSaver,
  holdRequestsUntilOpen,
  loadPersistedState,
  RESTORE_WINDOW_MS,
  sessionsOpenElsewhere,
  sessionsFilePath,
  startPeriodicSave,
} from './session-persistence';

// Fault injection for writeSyncNow's Windows-transient-error retry (#116,
// fix 5): scoped to a `.tmp` path so it only ever catches the write this
// module's own temp-file-then-rename dance makes, never an unrelated
// writeFileSync elsewhere in this file's other tests. Hoisted because
// vi.mock factories run before top-level `let`/`const` declarations exist.
const fault = vi.hoisted(() => ({
  writeFileSync: { failuresLeft: 0, code: 'EBUSY' as string },
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const [target] = args;
      if (
        typeof target === 'string' &&
        target.endsWith('.tmp') &&
        fault.writeFileSync.failuresLeft > 0
      ) {
        fault.writeFileSync.failuresLeft -= 1;
        const err: NodeJS.ErrnoException = new Error(`simulated ${fault.writeFileSync.code}`);
        err.code = fault.writeFileSync.code;
        throw err;
      }
      return actual.writeFileSync(...args);
    },
  };
});

let testDir: string;

beforeEach(async () => {
  testDir = await mkdtemp(join(tmpdir(), 'md-redline-session-persistence-'));
});

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true });
  fault.writeFileSync = { failuresLeft: 0, code: 'EBUSY' };
  vi.restoreAllMocks();
});

function emptyState(): PersistedStoreState {
  return { sessions: [], pendingAsks: [], settledAsks: [] };
}

/** A fully-populated persisted session, matching PersistedSession's on-disk
 * shape field for field, so the round-trip tests exercise every branch of
 * loadPersistedState's shape check rather than just the fields JSON happens
 * to fill in. */
function makeSession(overrides: Partial<PersistedSession> = {}): PersistedSession {
  return {
    id: 'rev_abc',
    filePaths: ['/a.md'],
    originalFilePaths: ['/a.md'],
    fileAddedAt: { '/a.md': '2026-09-24T00:00:00.000Z' },
    enableResolve: true,
    origin: 'user',
    clientId: 'client-1',
    author: 'Claude',
    createdAt: '2026-09-24T00:00:00.000Z',
    lastHeartbeatAt: '2026-09-24T00:00:02.000Z',
    lastAgentActivityAt: '2026-09-24T00:00:01.000Z',
    status: 'open',
    sentCommentIds: ['c1'],
    sentReplyIds: ['r1'],
    waitingForAgent: false,
    waitingForAgentSince: null,
    agentCommentCount: 1,
    sessionDoneAt: null,
    terminalReason: null,
    terminalAt: null,
    terminalResult: null,
    queuedBatch: { commentIds: ['c2'], commentCountsByPath: [['/a.md', 1]] },
    ...overrides,
  };
}

function makeTerminalSession(overrides: Partial<PersistedSession> = {}): PersistedSession {
  return makeSession({
    status: 'done',
    terminalReason: 'finished',
    terminalAt: '2026-09-24T00:00:02.000Z',
    terminalResult: { status: 'done', prompt: 'address these' },
    queuedBatch: null,
    ...overrides,
  });
}

async function writeRawFile(path: string, body: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(body), 'utf8');
}

describe('sessionsFilePath', () => {
  it('is one JSON file per port, under a .md-redline subdirectory of the home dir', () => {
    expect(sessionsFilePath('/Users/dennis', 6373)).toBe(
      join('/Users/dennis', '.md-redline', 'sessions-6373.json'),
    );
    // Different ports never collide, which is the whole point: two named
    // servers must not read or write each other's reviews.
    expect(sessionsFilePath('/Users/dennis', 6374)).not.toBe(
      sessionsFilePath('/Users/dennis', 6373),
    );
  });
});

describe('loadPersistedState', () => {
  it('returns null and logs nothing for a missing file', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await loadPersistedState(join(testDir, 'sessions-1.json'), new Date());
    expect(result).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('round-trips a full state: open session, terminal session, pending ask, settled ask', async () => {
    const path = join(testDir, 'sessions-1.json');
    const state: PersistedStoreState = {
      sessions: [makeSession(), makeTerminalSession({ id: 'rev_done', origin: 'agent' })],
      pendingAsks: [
        {
          askId: 'ask_1',
          sessionId: 'rev_abc',
          kind: 'ask',
          questions: [
            {
              commentId: 'c1',
              filePath: '/a.md',
              anchor: 'context',
              text: 'why this approach?',
              contextBefore: 'before',
              contextAfter: 'after',
            },
          ],
        },
      ],
      settledAsks: [
        {
          askId: 'ask_0',
          sessionId: 'rev_abc',
          result: {
            status: 'reply',
            replies: [{ questionIndex: 0, text: 'because' }],
            totalQuestions: 1,
          },
          at: Date.now(),
        },
      ],
    };

    const now = new Date();
    await writeRawFile(path, { version: 1, savedAt: now.getTime(), ...state });

    const result = await loadPersistedState(path, now);
    expect(result).toEqual({ state, savedAt: now.getTime() });
  });

  it('round-trips a pending focus deck and a sent deck result', async () => {
    const path = join(testDir, 'sessions-focus.json');
    const state: PersistedStoreState = {
      sessions: [makeSession()],
      pendingAsks: [
        {
          askId: 'ask_deck',
          sessionId: 'rev_abc',
          kind: 'focus',
          questions: [{ commentId: 'd1', filePath: '/a.md', anchor: 'x', text: 'Cap at 3?' }],
        },
      ],
      settledAsks: [
        {
          askId: 'ask_sent',
          sessionId: 'rev_abc',
          result: {
            status: 'decided',
            decisions: [
              {
                commentId: 'd2',
                question: 'Invite?',
                verdict: { option: 1, label: 'Required' },
                note: 'day one',
              },
              { commentId: 'd3', question: 'Rename?', verdict: { skipped: true } },
            ],
          },
          at: Date.now(),
        },
      ],
    };

    const now = new Date();
    await writeRawFile(path, { version: 1, savedAt: now.getTime(), ...state });

    // A decided result used to fail validation, which discarded the whole file
    // and every open review with it.
    const result = await loadPersistedState(path, now);
    expect(result).toEqual({ state, savedAt: now.getTime() });
  });

  it('round-trips a deck being sent, its stored result, lastDeck and carried comments', async () => {
    const path = join(testDir, 'sessions-sending.json');
    const result = {
      status: 'decided' as const,
      decisions: [
        {
          commentId: 'd1',
          question: 'Cap at 3?',
          verdict: { option: 0, label: 'Keep' },
          matchesSuggestion: true,
        },
      ],
      comments: [{ commentId: 'c1', anchor: 'cap', text: 'Why 3?', replies: ['really'] }],
    };
    const state: PersistedStoreState = {
      sessions: [
        makeSession({ lastDeck: { sentAt: '2026-11-20T10:00:00.000Z', decided: 1, skipped: 0 } }),
      ],
      pendingAsks: [
        {
          askId: 'ask_deck',
          sessionId: 'rev_abc',
          kind: 'focus',
          questions: [{ commentId: 'd1', filePath: '/a.md', anchor: 'x', text: 'Cap at 3?' }],
          createdAt: '2026-11-20T09:00:00.000Z',
          sending: true,
          sendResult: {
            result,
            sentAt: '2026-11-20T10:00:00.000Z',
            sentCommentIds: ['c1'],
            sentReplyIds: ['r1~x'],
          },
        },
      ],
      settledAsks: [{ askId: 'ask_old', sessionId: 'rev_abc', result, at: Date.now() }],
    };
    const now = new Date();
    await writeRawFile(path, { version: 1, savedAt: now.getTime(), ...state });
    expect(await loadPersistedState(path, now)).toEqual({ state, savedAt: now.getTime() });
  });

  it.each([
    ['sending', { sending: 'yes' }],
    ['sendResult', { sendResult: { result: { status: 'nope' } } }],
    [
      'sendResult ids',
      {
        sendResult: {
          result: { status: 'decided', decisions: [] },
          sentAt: 'x',
          sentCommentIds: [1],
          sentReplyIds: [],
        },
      },
    ],
  ])('rejects a pending ask with a malformed %s', async (_n, extra) => {
    const path = join(testDir, 'sessions-bad-send.json');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = new Date();
    await writeRawFile(path, {
      version: 1,
      savedAt: now.getTime(),
      sessions: [makeSession()],
      pendingAsks: [
        {
          askId: 'ask_deck',
          sessionId: 'rev_abc',
          kind: 'focus',
          questions: [],
          ...extra,
        },
      ],
      settledAsks: [],
    });
    expect(await loadPersistedState(path, now)).toBeNull();
  });

  it('reads back what the reader and the agent last gave, and rejects a malformed one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = new Date();
    const load = async (session: PersistedSession) => {
      const file = join(testDir, 'given.json');
      await writeRawFile(file, {
        version: 1,
        savedAt: now.getTime(),
        sessions: [session],
        pendingAsks: [],
        settledAsks: [],
      });
      return (await loadPersistedState(file, now))?.state.sessions[0] ?? null;
    };
    const at = '2026-11-20T10:00:00.000Z';
    const whole = {
      lastGiven: { what: 'comments' as const, count: 2, at },
      agentPosted: { comments: 1, replies: 0, at },
    };
    expect(await load(makeSession(whole))).toMatchObject(whole);
    const left = { status: 'done' as const, leftUnsent: true as const };
    expect((await load(makeTerminalSession({ terminalResult: left })))?.terminalResult).toEqual(
      left,
    );

    for (const bad of [
      { lastGiven: { what: 'cake', count: 2, at } },
      { lastGiven: { what: 'comments', count: '2', at } },
      { agentPosted: 3 },
      { agentPosted: { comments: 1, replies: 0, at: 5 } },
    ])
      expect(await load(makeSession(bad as never))).toBeNull();
    const oddly = { status: 'done', leftUnsent: 'yes' } as never;
    expect(await load(makeTerminalSession({ terminalResult: oddly }))).toBeNull();
  });

  it('reads back the last batch and the polls it answered, and rejects a malformed one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = new Date();
    const load = async (lastBatch: unknown) => {
      const file = join(testDir, 'last-batch.json');
      await writeRawFile(file, {
        version: 1,
        savedAt: now.getTime(),
        sessions: [makeSession({ lastBatch } as never)],
        pendingAsks: [],
        settledAsks: [],
      });
      return (await loadPersistedState(file, now))?.state.sessions[0]?.lastBatch ?? null;
    };
    const result = { status: 'batch', prompt: 'P', commentIds: ['c1'], editedFiles: ['/a.md'] };
    expect(await load({ polls: ['p1'], result })).toEqual({ polls: ['p1'], result });
    for (const bad of [
      'p1',
      { polls: 'p1', result },
      { polls: ['p1'] },
      { polls: ['p1'], result: null },
      { polls: ['p1'], result: { status: 'batch', prompt: 'P' } },
    ])
      expect(await load(bad)).toBeNull();
  });

  it('rejects a malformed lastDeck or carried comments list', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = new Date();
    const badDeck = join(testDir, 'bad-deck.json');
    await writeRawFile(badDeck, {
      version: 1,
      savedAt: now.getTime(),
      sessions: [makeSession({ lastDeck: { sentAt: 1 } as never })],
      pendingAsks: [],
      settledAsks: [],
    });
    expect(await loadPersistedState(badDeck, now)).toBeNull();
    const badComments = join(testDir, 'bad-comments.json');
    await writeRawFile(badComments, {
      version: 1,
      savedAt: now.getTime(),
      sessions: [makeSession()],
      pendingAsks: [],
      settledAsks: [
        {
          askId: 'a',
          sessionId: 'rev_abc',
          result: { status: 'decided', decisions: [], comments: [{ commentId: 'c1' }] },
          at: now.getTime(),
        },
      ],
    });
    expect(await loadPersistedState(badComments, now)).toBeNull();
  });

  it('ignores a file whose savedAt is older than the restore window', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    const now = new Date('2026-09-24T00:10:00.000Z');
    const savedAt = now.getTime() - 6 * 60_000; // 6 minutes old
    await writeRawFile(path, { version: 1, savedAt, ...emptyState() });

    const result = await loadPersistedState(path, now);
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('ignores a file whose savedAt is in the future', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    const now = new Date('2026-09-24T00:10:00.000Z');
    const savedAt = now.getTime() + 60_000; // a minute ahead, well past clock slop
    await writeRawFile(path, { version: 1, savedAt, ...emptyState() });

    const result = await loadPersistedState(path, now);
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('tolerates a few seconds of clock skew forward', async () => {
    const path = join(testDir, 'sessions-1.json');
    const now = new Date('2026-09-24T00:10:00.000Z');
    const savedAt = now.getTime() + 2_000; // 2s ahead, within the slop budget
    await writeRawFile(path, { version: 1, savedAt, ...emptyState() });

    const result = await loadPersistedState(path, now);
    expect(result).toEqual({ state: emptyState(), savedAt });
  });

  it('ignores a file with an unknown version', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    await writeRawFile(path, { version: 2, savedAt: Date.now(), ...emptyState() });

    const result = await loadPersistedState(path, new Date());
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('ignores corrupt JSON', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    await writeFile(path, '{ not valid json', 'utf8');

    const result = await loadPersistedState(path, new Date());
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('rejects the whole file on a shape check failure, with one warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    // filePaths must be an array; restoreState spreads it, so a string here
    // would throw at restore time if this slipped through. Cast past the
    // type checker deliberately: the point of this fixture is a value the
    // real type never allows, which is exactly what a hand-edited or
    // truncated file on disk could contain.
    const badSession = { ...makeSession(), filePaths: 'not-an-array' as unknown as string[] };
    const badState = { sessions: [badSession], pendingAsks: [], settledAsks: [] };
    await writeRawFile(path, { version: 1, savedAt: Date.now(), ...badState });

    const result = await loadPersistedState(path, new Date());
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('accepts a session saved before sentReplyIds existed', async () => {
    const path = join(testDir, 'sessions-1.json');
    const oldSession: Partial<PersistedSession> = makeSession();
    delete oldSession.sentReplyIds;
    const state = { sessions: [oldSession], pendingAsks: [], settledAsks: [] };
    const now = new Date();
    await writeRawFile(path, { version: 1, savedAt: now.getTime(), ...state });

    const result = await loadPersistedState(path, now);
    expect(result).toEqual({ state, savedAt: now.getTime() });
  });

  it('rejects a file whose sentReplyIds is not an array of strings', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    const badSession = { ...makeSession(), sentReplyIds: [1, 2] as unknown as string[] };
    const badState = { sessions: [badSession], pendingAsks: [], settledAsks: [] };
    await writeRawFile(path, { version: 1, savedAt: Date.now(), ...badState });

    const result = await loadPersistedState(path, new Date());
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('accepts a session that carries closedQuestions (#273)', async () => {
    const path = join(testDir, 'sessions-1.json');
    const session = { ...makeSession(), closedQuestions: [{ commentId: 'c', filePath: '/a.md' }] };
    const state = { sessions: [session], pendingAsks: [], settledAsks: [] };
    const now = new Date();
    await writeRawFile(path, { version: 1, savedAt: now.getTime(), ...state });

    const result = await loadPersistedState(path, now);
    expect(result).toEqual({ state, savedAt: now.getTime() });
  });

  it('accepts follow-up fields on closedQuestions and on pending ask questions', async () => {
    const path = join(testDir, 'sessions-1.json');
    const followUp = {
      commentId: 'c',
      filePath: '/a.md',
      afterReplyId: 'rep_q',
      prevSessionId: 'rev_prior',
      reopenedFrom: { status: 'resolved' as const, resolved: true },
    };
    const state = {
      sessions: [{ ...makeSession(), closedQuestions: [followUp] }],
      pendingAsks: [
        {
          askId: 'ask_f',
          sessionId: 'rev_abc',
          kind: 'ask' as const,
          questions: [{ ...followUp, anchor: 'x', text: 'q' }],
          createdAt: '2026-11-20T09:00:00.000Z',
        },
      ],
      settledAsks: [],
    };
    const now = new Date();
    await writeRawFile(path, { version: 1, savedAt: now.getTime(), ...state });

    const result = await loadPersistedState(path, now);
    expect(result).toEqual({ state, savedAt: now.getTime() });
  });

  it.each([
    ['readerEdits entry', { readerEdits: [['/a.md', { before: 1, after: 'x' }]] }],
    [
      'closedQuestions afterReplyId',
      { closedQuestions: [{ commentId: 'c', filePath: '/a.md', afterReplyId: 1 }] },
    ],
    [
      'closedQuestions prevSessionId',
      { closedQuestions: [{ commentId: 'c', filePath: '/a.md', prevSessionId: 1 }] },
    ],
    [
      'closedQuestions reopenedFrom',
      {
        closedQuestions: [{ commentId: 'c', filePath: '/a.md', reopenedFrom: { status: 'nope' } }],
      },
    ],
  ])('rejects a session with a malformed %s', async (_n, extra) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    const badState = {
      sessions: [{ ...makeSession(), ...extra }],
      pendingAsks: [],
      settledAsks: [],
    };
    await writeRawFile(path, { version: 1, savedAt: Date.now(), ...badState });
    expect(await loadPersistedState(path, new Date())).toBeNull();
  });

  it('rejects a pending ask question with a malformed reopenedFrom', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    await writeRawFile(path, {
      version: 1,
      savedAt: Date.now(),
      sessions: [makeSession()],
      pendingAsks: [
        {
          askId: 'ask_f',
          sessionId: 'rev_abc',
          questions: [
            {
              commentId: 'c',
              filePath: '/a.md',
              anchor: 'x',
              text: 'q',
              reopenedFrom: { resolved: 'yes' },
            },
          ],
        },
      ],
      settledAsks: [],
    });
    expect(await loadPersistedState(path, new Date())).toBeNull();
  });

  it('rejects a file whose closedQuestions are not { commentId, filePath }', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    const badSession = { ...makeSession(), closedQuestions: [{ commentId: 'c' }] };
    const badState = { sessions: [badSession], pendingAsks: [], settledAsks: [] };
    await writeRawFile(path, { version: 1, savedAt: Date.now(), ...badState });

    const result = await loadPersistedState(path, new Date());
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('rejects a file whose queuedBatch commentCountsByPath is not [path, count] pairs', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(testDir, 'sessions-1.json');
    const badSession = {
      ...makeSession(),
      queuedBatch: {
        commentIds: ['c1'],
        commentCountsByPath: [['/a.md', 'not-a-number']] as unknown as [string, number][],
      },
    };
    const badState = { sessions: [badSession], pendingAsks: [], settledAsks: [] };
    await writeRawFile(path, { version: 1, savedAt: Date.now(), ...badState });

    const result = await loadPersistedState(path, new Date());
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();
  });
});

describe('what a queued batch was saved with', () => {
  it.each(['replyIds', 'revisitIds', 'filePaths'])(
    'rejects a file whose %s is not a list',
    async (field) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const path = join(testDir, 'sessions-1.json');
      const load = async (value: unknown) => {
        const queuedBatch = { commentIds: ['c1'], commentCountsByPath: [], [field]: value };
        const sessions = [{ ...makeSession(), queuedBatch }];
        await writeRawFile(path, {
          version: 1,
          savedAt: Date.now(),
          sessions,
          pendingAsks: [],
          settledAsks: [],
        });
        return loadPersistedState(path, new Date());
      };
      expect(await load(4)).toBeNull();
      expect(await load(['c1'])).not.toBeNull();
    },
  );
});

describe('sessionsOpenElsewhere (#333)', () => {
  const save = async (port: number, state: Partial<PersistedStoreState>, savedAt = Date.now()) => {
    const path = sessionsFilePath(testDir, port);
    await mkdir(join(testDir, '.md-redline'), { recursive: true });
    await writeRawFile(path, { version: 1, savedAt, ...emptyState(), ...state });
    return path;
  };

  const ask = (...ids: string[]) => sessionsOpenElsewhere(testDir, ids, new Date());
  const longAgo = () => Date.now() - RESTORE_WINDOW_MS - 1;

  it('finds the open sessions of every server that is still saving', async () => {
    await save(1, { sessions: [makeSession({ id: 'one' }), makeTerminalSession({ id: 'ended' })] });
    await save(2, { sessions: [makeSession({ id: 'two' }), makeSession({ id: 'not-asked' })] });
    await writeFile(sessionsFilePath(testDir, 4), '{"version":1,"one"', 'utf8');
    await mkdir(sessionsFilePath(testDir, 5));
    expect([...(await ask('one', 'two', 'ended', 'none'))].sort()).toEqual(['one', 'two']);
  });

  it('is empty where nothing was ever saved', async () => {
    expect((await sessionsOpenElsewhere(join(testDir, 'none'), ['one'], new Date())).size).toBe(0);
  });

  // #540: the computer slept, and the running server has not saved again yet.
  it('asks the server itself when its file is old', async () => {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url!);
      const id = req.url!.split('/').at(-1)!;
      if (id === 'purged') {
        res.writeHead(404).end('{}');
        return;
      }
      if (id === 'silent') return;
      const status = id === 'ended-since' ? 'done' : 'open';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, status }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const { port } = server.address() as AddressInfo;
      const sessions = ['awake', 'ended-since', 'purged', 'silent', 'not-asked'].map((id) =>
        makeSession({ id }),
      );
      await save(port, { sessions }, longAgo());
      // One too slow to say may still have its question waiting.
      expect([...(await ask('awake', 'ended-since', 'purged', 'silent'))].sort()).toEqual([
        'awake',
        'silent',
      ]);
      expect(asked.sort()).toEqual(
        ['awake', 'ended-since', 'purged', 'silent'].map((id) => `/api/review-sessions/${id}`),
      );
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
    // Nobody answers there any more.
    expect((await ask('awake')).size).toBe(0);
  });

  it('believes a fresh file until the server is known to be gone, where that holds a caller up', async () => {
    const server = createServer((req, res) => {
      const id = req.url!.split('/').at(-1)!;
      if (id === 'slow') return;
      res.writeHead(id === 'purged' ? 404 : 200).end(JSON.stringify({ id, status: 'open' }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const ids = ['here', 'slow', 'purged'];
    const running = () => sessionsOpenElsewhere(testDir, ids, new Date(), { running: true });
    try {
      const { port } = server.address() as AddressInfo;
      await save(port, { sessions: ids.map((id) => makeSession({ id })) });
      expect([...(await ask(...ids))].sort()).toEqual([...ids].sort());
      expect([...(await running())].sort()).toEqual(['here', 'slow']);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
    // It may yet restore them, so a question they asked keeps its flag.
    expect((await ask(...ids)).size).toBe(3);
    expect((await running()).size).toBe(0);
  });
});

describe('createSessionSaver', () => {
  it('debounce coalesces repeated schedule() calls into a single write', async () => {
    // Real timers rather than fake ones: schedule()'s write is real async fs
    // I/O (mkdir, atomicWriteFile, chmod), and vi.advanceTimersByTimeAsync
    // only pumps the fake clock, not an unrelated chain of real syscalls; it
    // returns before the write actually lands, racing this test's own
    // assertions and afterEach's directory cleanup.
    const path = join(testDir, 'sessions-1.json');
    const getState = vi.fn(emptyState);
    const saver = createSessionSaver({ path, getState, debounceMs: 20 });

    for (let i = 0; i < 10; i++) saver.schedule();
    expect(getState).not.toHaveBeenCalled();

    // Past the debounce window, with slack for the write itself to finish.
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(getState).toHaveBeenCalledOnce();
    const written = JSON.parse(await readFile(path, 'utf8'));
    expect(written).toMatchObject({ version: 1, ...emptyState() });
  });

  it('flushSync writes immediately, without waiting for the debounce', () => {
    const path = join(testDir, 'sessions-1.json');
    const state: PersistedStoreState = {
      sessions: [makeSession()],
      pendingAsks: [],
      settledAsks: [],
    };
    const saver = createSessionSaver({ path, getState: () => state, debounceMs: 250 });

    saver.flushSync();

    expect(existsSync(path)).toBe(true);
    const written = JSON.parse(readFileSync(path, 'utf8'));
    expect(written).toMatchObject({ version: 1, ...state });
  });

  it('flushSync cancels a pending debounced write instead of racing it', async () => {
    vi.useFakeTimers();
    try {
      const path = join(testDir, 'sessions-1.json');
      const getState = vi.fn(emptyState);
      const saver = createSessionSaver({ path, getState, debounceMs: 250 });

      saver.schedule();
      saver.flushSync();
      expect(getState).toHaveBeenCalledOnce(); // the flushSync call

      await vi.advanceTimersByTimeAsync(250);
      // The debounced timer was cancelled by flushSync, so it must not fire
      // a second write on top of it.
      expect(getState).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never throws when the write fails, so a shutdown can still exit', () => {
    // A path whose parent cannot be created (a file sitting where a
    // directory needs to go) makes mkdirSync fail; flushSync must swallow
    // that rather than propagate it.
    const blockerFile = join(testDir, 'blocker');
    writeFileSync(blockerFile, 'not a directory');
    const path = join(blockerFile, 'nested', 'sessions-1.json');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const saver = createSessionSaver({ path, getState: emptyState });

    expect(() => saver.flushSync()).not.toThrow();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('flushSyncOrThrow writes immediately and throws when the write fails', () => {
    const okPath = join(testDir, 'sessions-ok.json');
    const ok = createSessionSaver({ path: okPath, getState: emptyState });
    ok.flushSyncOrThrow();
    expect(existsSync(okPath)).toBe(true);

    const blockerFile = join(testDir, 'blocker2');
    writeFileSync(blockerFile, 'not a directory');
    const bad = createSessionSaver({
      path: join(blockerFile, 'nested', 'sessions-1.json'),
      getState: emptyState,
    });
    expect(() => bad.flushSyncOrThrow()).toThrow();
  });

  it('flushDurable waits out an async write in flight, so a stale snapshot cannot land after it', async () => {
    const path = join(testDir, 'sessions-durable.json');
    let state: PersistedStoreState = {
      sessions: [makeSession({ id: 'first' })],
      pendingAsks: [],
      settledAsks: [],
    };
    let releaseSlowWrite!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSlowWrite = resolve;
    });
    let asyncWrites = 0;
    const saver = createSessionSaver({
      path,
      getState: () => state,
      debounceMs: 5,
      writeFileAsync: async (p, content) => {
        asyncWrites += 1;
        await gate;
        await writeFile(p, content, 'utf8');
      },
    });
    saver.schedule();
    // Not a fixed wait: a busy machine can take longer than it to start.
    await vi.waitFor(() => expect(asyncWrites).toBe(1));

    // The deck's stored result lands while the async write holds the older
    // snapshot; the durable save must not finish before that write has.
    state = { sessions: [makeSession({ id: 'second' })], pendingAsks: [], settledAsks: [] };
    let done = false;
    const durable = saver.flushDurable().then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(done).toBe(false);
    releaseSlowWrite();
    await durable;
    // At the moment the deck write would start, the file has the new state
    // and nothing is left in flight to rename over it.
    expect(JSON.parse(readFileSync(path, 'utf8')).sessions[0].id).toBe('second');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(JSON.parse(readFileSync(path, 'utf8')).sessions[0].id).toBe('second');
  });

  it('flushDurable rejects when the write fails', async () => {
    const blockerFile = join(testDir, 'blocker3');
    writeFileSync(blockerFile, 'not a directory');
    const saver = createSessionSaver({
      path: join(blockerFile, 'nested', 'sessions-1.json'),
      getState: emptyState,
    });
    await expect(saver.flushDurable()).rejects.toThrow();
  });

  it('creates the directory at 0700 and the file at 0600 (POSIX only)', () => {
    if (process.platform === 'win32') return;
    const path = join(testDir, 'nested', 'sessions-1.json');
    const saver = createSessionSaver({ path, getState: emptyState });

    saver.flushSync();

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(testDir, 'nested')).mode & 0o777).toBe(0o700);
  });

  it('chmods a pre-existing, more permissive directory to 0700 too (POSIX only)', () => {
    if (process.platform === 'win32') return;
    const dir = join(testDir, 'nested');
    // mkdir's mode option only takes effect for a directory it actually
    // creates; simulate one that predates this feature (or was made by
    // something else) with a permissive mode already set.
    mkdirSync(dir, { mode: 0o755 });
    const path = join(dir, 'sessions-1.json');
    const saver = createSessionSaver({ path, getState: emptyState });

    saver.flushSync();

    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('flushSync retries a transient EBUSY writing the temp file and still succeeds (Windows-only in practice)', () => {
    // EBUSY on the temp-file write is exactly what a Windows AV scanner or
    // sync client bounces a create with; retryTransientSync is what turns
    // that into a short retry instead of an outright failure.
    fault.writeFileSync = { failuresLeft: 2, code: 'EBUSY' };
    const path = join(testDir, 'sessions-1.json');
    const state: PersistedStoreState = {
      sessions: [makeSession()],
      pendingAsks: [],
      settledAsks: [],
    };
    const saver = createSessionSaver({ path, getState: () => state });

    expect(() => saver.flushSync()).not.toThrow();

    expect(fault.writeFileSync.failuresLeft).toBe(0);
    const written = JSON.parse(readFileSync(path, 'utf8'));
    expect(written).toMatchObject({ version: 1, ...state });
  });

  it('a slow async write does not clobber a flushSync that lands first', async () => {
    const path = join(testDir, 'sessions-1.json');
    let state: PersistedStoreState = {
      sessions: [makeSession({ id: 'first' })],
      pendingAsks: [],
      settledAsks: [],
    };
    const getState = () => state;

    let releaseSlowWrite!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSlowWrite = resolve;
    });
    let asyncWriteCalls = 0;
    let asyncWritesDone = 0;
    const saver = createSessionSaver({
      path,
      getState,
      debounceMs: 5,
      writeFileAsync: async (p, content) => {
        asyncWriteCalls += 1;
        // Held open until the test releases it, so flushSync below runs
        // while this write is still in flight.
        await gate;
        await writeFile(p, content, 'utf8');
        asyncWritesDone += 1;
      },
    });

    saver.schedule();
    // Wait for the debounce to fire and the async write to begin; it is now
    // blocked on the gate, holding the "first" snapshot it captured before
    // the state changed below. Polled rather than slept: a slow Windows
    // runner can take longer than any fixed delay to get here.
    await vi.waitFor(() => expect(asyncWriteCalls).toBe(1));

    // A newer state lands and is flushed synchronously, simulating a
    // shutdown that interrupts the async write above mid-flight.
    state = { sessions: [makeSession({ id: 'second' })], pendingAsks: [], settledAsks: [] };
    saver.flushSync();
    expect(JSON.parse(readFileSync(path, 'utf8')).sessions[0].id).toBe('second');

    // Let the slow async write finish; its stale "first" snapshot must not
    // overwrite what flushSync already wrote.
    // The saver notices the stale write and writes the current state again,
    // so two writes finish. Read only after both have: this test's writer is
    // a plain writeFile, which truncates first, so a read during either one
    // can see an empty or half-written file.
    releaseSlowWrite();
    await vi.waitFor(() => expect(asyncWritesDone).toBe(2));
    const final = JSON.parse(await readFile(path, 'utf8'));
    expect(final.sessions[0].id).toBe('second');
  });
});

describe('startPeriodicSave (#116)', () => {
  it('schedules a save on the interval only while there are sessions', () => {
    vi.useFakeTimers();
    try {
      const schedule = vi.fn();
      let any = false;
      const { stop } = startPeriodicSave({
        saver: { schedule },
        hasSessions: () => any,
        intervalMs: 1_000,
      });

      vi.advanceTimersByTime(3_000);
      expect(schedule).not.toHaveBeenCalled();

      any = true;
      vi.advanceTimersByTime(3_000);
      expect(schedule).toHaveBeenCalledTimes(3);

      any = false;
      stop();
      vi.advanceTimersByTime(5_000);
      expect(schedule).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cleanStaleTempFiles (#116)', () => {
  it("removes only this port's leftover temp files, leaving other ports and unrelated files alone", async () => {
    const dir = join(testDir, '.md-redline');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'sessions-6373.json.abc123.tmp'), '{}', 'utf8');
    await writeFile(join(dir, 'sessions-6373.json.def456.tmp'), '{}', 'utf8');
    await writeFile(join(dir, 'sessions-6374.json.zzz999.tmp'), '{}', 'utf8');
    await writeFile(join(dir, 'sessions-6373.json'), '{}', 'utf8');
    await writeFile(join(dir, 'preferences.json'), '{}', 'utf8');

    await cleanStaleTempFiles(testDir, 6373);

    expect(existsSync(join(dir, 'sessions-6373.json.abc123.tmp'))).toBe(false);
    expect(existsSync(join(dir, 'sessions-6373.json.def456.tmp'))).toBe(false);
    expect(existsSync(join(dir, 'sessions-6374.json.zzz999.tmp'))).toBe(true);
    expect(existsSync(join(dir, 'sessions-6373.json'))).toBe(true);
    expect(existsSync(join(dir, 'preferences.json'))).toBe(true);
  });

  it('never throws when the directory does not exist yet', async () => {
    await expect(
      cleanStaleTempFiles(join(testDir, 'never-created'), 6373),
    ).resolves.toBeUndefined();
  });
});

describe('holdRequestsUntilOpen (#116)', () => {
  it('holds a request made before open, then answers it', async () => {
    let handled = 0;
    const gate = holdRequestsUntilOpen((n: number) => {
      handled += 1;
      return n * 2;
    });
    const pending = gate.fetch(21);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handled).toBe(0);
    gate.open();
    await expect(pending).resolves.toBe(42);
    await expect(gate.fetch(1)).resolves.toBe(2);
  });
});
