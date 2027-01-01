import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { connect, createServer, type AddressInfo } from 'net';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { serve } from '@hono/node-server';
import { createAppFull } from './index';
import { setVerdict } from '../src/lib/comment-parser';

import { createBrowserStub } from '../bin/cli-browser-stub.js';

const BIN = join(__dirname, '..', 'bin', 'md-redline');
const DIST_MCP = join(__dirname, '..', 'dist', 'mcp-stdio.js');

// A tool call starts an `mdr` server when it finds none, and that server
// outlives the MCP process that started it. So these runs get a home, a temp
// folder and a port of their own: the call can't reach the developer's own
// server, and the one it starts can be found and stopped afterwards (#499).
// The no-op browser stub keeps a review from opening a real browser or the mdr
// desktop app (which the CLI skips whenever a browser override is set).
let sandbox: { dir: string; port: number; env: NodeJS.ProcessEnv } | null = null;

async function openSandbox(): Promise<void> {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
  const dir = mkdtempSync(join(tmpdir(), 'mdr-mcp-'));
  sandbox = {
    dir,
    port,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      MD_REDLINE_HOME: dir,
      MD_REDLINE_PORT: String(port),
      PORT: '',
      MDR_BROWSER: '',
      MD_REDLINE_BROWSER: createBrowserStub(dir),
      NO_UPDATE_NOTIFIER: '1',
    },
  };
}

async function closeSandbox(): Promise<void> {
  if (!sandbox) return;
  const { dir, env, port } = sandbox;
  sandbox = null;
  const answers = () =>
    new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => (socket.destroy(), resolve(true)));
      socket.once('error', () => resolve(false));
    });
  try {
    // The port is named, so this stops the server on it or none. On a loaded
    // machine the server can take longer to exit than `--stop` waits, so the
    // port decides, not the exit code.
    spawnSync('node', [BIN, '--stop'], { env, stdio: 'ignore' });
    const stopped = await until(async () => ((await answers()) ? null : true), 10_000);
    expect(stopped, `an mdr server is still running on port ${port}`).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function mcpEnv(): NodeJS.ProcessEnv {
  if (!sandbox) throw new Error('mcpEnv() before openSandbox()');
  return sandbox.env;
}

/**
 * Whether the built MCP bundle is current enough to spawn.
 *
 * `mdr mcp` refuses to start on a stale bundle, since it would otherwise run
 * pre-edit code. Existence alone is therefore not enough to decide these tests
 * can run: editing any bundled source without rebuilding leaves a bundle that
 * exists but is rejected, and every test here then burns its 15s ceiling
 * waiting for a subprocess that already exited. Mirror the bin's own rule
 * (bin/md-redline, `mdr mcp bundle is stale`) over the same three roots so the
 * suite skips for the same reason the binary refuses.
 */
function bundleIsRunnable(): boolean {
  let bundleMtime: number;
  try {
    bundleMtime = statSync(DIST_MCP).mtimeMs;
  } catch {
    return false;
  }
  const root = join(__dirname, '..');
  const stack = [join(root, 'server'), join(root, 'src', 'lib'), join(root, 'src', 'types.ts')];
  while (stack.length) {
    const path = stack.pop();
    if (!path) continue;
    let entry;
    try {
      entry = statSync(path);
    } catch {
      continue; // vanished between readdir and stat
    }
    if (entry.isDirectory()) {
      for (const child of readdirSync(path)) stack.push(join(path, child));
    } else if (path.endsWith('.ts')) {
      // Same two filters the bin applies. Test files don't reach the bundle,
      // so editing one must not report staleness — without this, touching any
      // of the ~30 *.test.ts files under these roots silently disables this
      // suite while `mdr mcp` itself would start perfectly well. This file
      // qualifies, which made the check disable itself on its own edit.
      if (path.endsWith('.test.ts') || path.endsWith('.spec.ts')) continue;
      if (entry.mtimeMs > bundleMtime) return false;
    }
  }
  return true;
}

// The bin needs dist/server.js too: its production-mode probe stats that file
// before it will run `mcp` at all.
const HAS_DIST =
  existsSync(DIST_MCP) &&
  existsSync(join(__dirname, '..', 'dist', 'server.js')) &&
  bundleIsRunnable();

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { message: string };
}

function rpcRequest(id: number, method: string, params: unknown = {}): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
}

function parseResponses(buffer: string): JsonRpcResponse[] {
  return buffer
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      try {
        return JSON.parse(l) as JsonRpcResponse;
      } catch {
        return null;
      }
    })
    .filter((r): r is JsonRpcResponse => r !== null);
}

/**
 * Wait until `predicate(stdoutRef.current)` is truthy OR the ceiling elapses.
 * Polls every 25 ms to keep the test snappy on fast machines without burning
 * CPU, and bails out after `ceilingMs` so the suite fails fast on slow ones.
 */
async function waitFor(
  stdoutRef: { current: string },
  predicate: (parsed: JsonRpcResponse[]) => boolean,
  ceilingMs: number,
): Promise<JsonRpcResponse[]> {
  const deadline = Date.now() + ceilingMs;
  while (Date.now() < deadline) {
    const parsed = parseResponses(stdoutRef.current);
    if (predicate(parsed)) return parsed;
    await new Promise((r) => setTimeout(r, 25));
  }
  return parseResponses(stdoutRef.current);
}

/**
 * The port `findClientPort` (bin/cli.js) probes first. The CLI hands the MCP
 * server whichever port in 5188-5197 answers `/__mdr__`, before it falls back
 * to the API port, so a test server that wants the spawned `mdr mcp` to talk
 * to IT has to hold this exact port. If something else already does (a dev
 * vite server, another mdr), the test skips rather than risk driving a real
 * document in somebody else's open app.
 */
const CLIENT_PORT = 5188;

/** A no-op stand-in for the browser launcher, same idea as bin/cli-browser-stub.ts. */
function writeBrowserStub(dir: string): string {
  if (process.platform === 'win32') {
    const stub = join(dir, 'browser-stub.cmd');
    writeFileSync(stub, '@echo off\r\nexit /b 0\r\n');
    return stub;
  }
  const stub = join(dir, 'browser-stub.sh');
  writeFileSync(stub, '#!/bin/sh\nexit 0\n');
  chmodSync(stub, 0o755);
  return stub;
}

/** Poll `probe` until it returns a value or the ceiling elapses. */
async function until<T>(probe: () => Promise<T | null>, ceilingMs: number): Promise<T | null> {
  const deadline = Date.now() + ceilingMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

// Requires dist/mcp-stdio.js — `npm test` builds first, but local
// `vitest run` may not. Skip cleanly so local dev isn't blocked.
(HAS_DIST ? describe : describe.skip)('mdr mcp stdio (subprocess)', () => {
  beforeAll(openSandbox);
  afterAll(closeSandbox, 30_000);

  it('exposes both mdr_request_review and mdr_ask in ListTools', async () => {
    const focusHome = mkdtempSync(join(tmpdir(), 'mdr-list-home-'));
    writeFileSync(
      join(focusHome, '.md-redline.json'),
      JSON.stringify({ settings: { enableFocus: true } }),
      'utf8',
    );
    const child = spawn('node', [BIN, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...mcpEnv(), MD_REDLINE_HOME: focusHome },
    });

    const stdoutRef = { current: '' };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutRef.current += chunk.toString('utf8');
    });

    try {
      // Send initialize and wait for its response incrementally (no fixed sleep).
      child.stdin.write(
        rpcRequest(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        }),
      );

      const afterInit = await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 1), 5_000);
      const initResp = afterInit.find((r) => r.id === 1);
      expect(
        initResp,
        `initialize response missing; raw stdout:\n${stdoutRef.current}`,
      ).toBeDefined();
      expect(initResp?.result).toBeDefined();

      // Send tools/list and wait for its response.
      child.stdin.write(rpcRequest(2, 'tools/list'));

      const afterList = await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 2), 5_000);
      const toolsResp = afterList.find((r) => r.id === 2);
      expect(
        toolsResp,
        `tools/list response missing; raw stdout:\n${stdoutRef.current}`,
      ).toBeDefined();
      const tools = (toolsResp?.result as { tools: Array<{ name: string }> }).tools;
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'mdr_add_files',
        'mdr_ask',
        'mdr_baseline',
        'mdr_comment',
        'mdr_critique',
        'mdr_request_review',
        'mdr_wait',
      ]);
    } finally {
      child.kill();
      rmSync(focusHome, { recursive: true, force: true });
    }
  }, 15_000);

  it('omits mdr_critique from ListTools while the beta setting is off', async () => {
    const offHome = mkdtempSync(join(tmpdir(), 'mdr-list-off-'));
    const child = spawn('node', [BIN, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...mcpEnv(), MD_REDLINE_HOME: offHome },
    });
    const stdoutRef = { current: '' };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutRef.current += chunk.toString('utf8');
    });
    try {
      child.stdin.write(
        rpcRequest(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        }),
      );
      await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 1), 5_000);
      child.stdin.write(rpcRequest(2, 'tools/list'));
      const after = await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 2), 5_000);
      const tools = (after.find((r) => r.id === 2)?.result as { tools: Array<{ name: string }> })
        .tools;
      expect(tools.map((t) => t.name)).not.toContain('mdr_critique');
      expect(tools.map((t) => t.name)).toContain('mdr_request_review');
    } finally {
      child.kill();
      rmSync(offHome, { recursive: true, force: true });
    }
  }, 15_000);

  it('lists mdr_comment in tools list', async () => {
    const child = spawn('node', [BIN, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: mcpEnv(),
    });

    const stdoutRef = { current: '' };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutRef.current += chunk.toString('utf8');
    });

    try {
      child.stdin.write(
        rpcRequest(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        }),
      );

      await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 1), 5_000);

      child.stdin.write(rpcRequest(2, 'tools/list'));

      const afterList = await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 2), 5_000);
      const toolsResp = afterList.find((r) => r.id === 2);
      expect(
        toolsResp,
        `tools/list response missing; raw stdout:\n${stdoutRef.current}`,
      ).toBeDefined();
      const tools = (toolsResp?.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.find((t) => t.name === 'mdr_comment')).toBeDefined();
    } finally {
      child.kill();
    }
  }, 15_000);

  it('advertises mdr_comment with an optional sessionId and no required filePaths', async () => {
    // The reported symptom was read straight off this inventory: mdr_comment
    // exposed no way to name a session, so every reply batch minted one.
    const child = spawn('node', [BIN, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: mcpEnv(),
    });

    const stdoutRef = { current: '' };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutRef.current += chunk.toString('utf8');
    });

    try {
      child.stdin.write(
        rpcRequest(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        }),
      );
      await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 1), 5_000);
      child.stdin.write(rpcRequest(2, 'tools/list'));

      const afterList = await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 2), 5_000);
      const toolsResp = afterList.find((r) => r.id === 2);
      const tools = (
        toolsResp?.result as {
          tools: Array<{
            name: string;
            inputSchema: { properties: Record<string, unknown>; required?: string[] };
          }>;
        }
      ).tools;
      const review = tools.find((t) => t.name === 'mdr_comment');
      expect(review).toBeDefined();
      expect(Object.keys(review!.inputSchema.properties)).toContain('sessionId');
      expect(review!.inputSchema.required ?? []).not.toContain('filePaths');
    } finally {
      child.kill();
    }
  }, 15_000);

  it('dispatches mdr_comment to handleReviewToolCall', async () => {
    const child = spawn('node', [BIN, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: mcpEnv(),
    });

    const stdoutRef = { current: '' };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutRef.current += chunk.toString('utf8');
    });

    try {
      child.stdin.write(
        rpcRequest(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        }),
      );

      await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 1), 5_000);

      child.stdin.write(
        rpcRequest(2, 'tools/call', {
          name: 'mdr_comment',
          arguments: {
            filePaths: ['/tmp/test-fixture.md'],
            comments: [{ filePath: '/tmp/test-fixture.md', anchor: 'hello', text: 'feedback' }],
            waitForResponse: false,
          },
        }),
      );

      const afterCall = await waitFor(
        stdoutRef,
        (parsed) => parsed.some((r) => r.id === 2),
        10_000,
      );
      const callResp = afterCall.find((r) => r.id === 2);
      expect(
        callResp,
        `tools/call response missing; raw stdout:\n${stdoutRef.current}`,
      ).toBeDefined();
      // Either a result or an error is acceptable — the key thing is the tool was dispatched
      // (not "Unknown tool: mdr_comment"). If there's an error, it should not be about unknown tool.
      if (callResp?.error) {
        expect(callResp.error.message).not.toMatch(/Unknown tool/);
      } else {
        expect(callResp?.result).toBeDefined();
      }
    } finally {
      child.kill();
    }
  }, 15_000);

  it('still dispatches the old mdr_review name, which is unadvertised but accepted', async () => {
    const child = spawn('node', [BIN, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: mcpEnv(),
    });

    const stdoutRef = { current: '' };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutRef.current += chunk.toString('utf8');
    });

    try {
      child.stdin.write(
        rpcRequest(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        }),
      );

      await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 1), 5_000);

      child.stdin.write(
        rpcRequest(2, 'tools/call', {
          name: 'mdr_review',
          arguments: {
            filePaths: ['/tmp/test-fixture.md'],
            comments: [{ filePath: '/tmp/test-fixture.md', anchor: 'hello', text: 'feedback' }],
            waitForResponse: false,
          },
        }),
      );

      const afterCall = await waitFor(
        stdoutRef,
        (parsed) => parsed.some((r) => r.id === 2),
        10_000,
      );
      const callResp = afterCall.find((r) => r.id === 2);
      expect(
        callResp,
        `tools/call response missing; raw stdout:\n${stdoutRef.current}`,
      ).toBeDefined();
      // A saved prompt or a pinned agent config naming the old tool has to
      // keep working: the rename is about what tools/list offers, not about
      // breaking callers. Either a result or an error is acceptable — the key thing is the tool was dispatched
      // (not "Unknown tool: mdr_comment"). If there's an error, it should not be about unknown tool.
      if (callResp?.error) {
        expect(callResp.error.message).not.toMatch(/Unknown tool/);
      } else {
        expect(callResp?.result).toBeDefined();
      }
    } finally {
      child.kill();
    }
  }, 15_000);
  it('drives mdr_critique end to end: deck written, verdict sent, decision reported', async (ctx) => {
    // The one path nothing else covers: the real stdio server, the real
    // handler, the real HTTP client and the real /focus route, over a real
    // subprocess. Everything else about mdr_critique runs against mocks or
    // against the Hono app in-process.
    // Real paths: on Windows tmpdir() can be an 8.3 short path, which the
    // server's allowed-root check (on real paths) would refuse.
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'mdr-focus-stdio-')));
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'mdr-focus-home-')));
    const file = join(tmp, 'spec.md');
    writeFileSync(file, '# Spec\n\nThe free tier is capped at 3 seats.\n', 'utf8');

    writeFileSync(
      join(home, '.md-redline.json'),
      JSON.stringify({ settings: { enableFocus: true } }),
      'utf8',
    );
    const { app } = createAppFull({ cwd: tmp, homeDir: home });
    // What findClientPort looks for. The production server answers it next to
    // its static files; this one has no static dir, so add it by hand.
    app.get('/__mdr__', (c) => c.text('mdr'));
    const server = await new Promise<ReturnType<typeof serve> | null>((settle) => {
      let handle: ReturnType<typeof serve>;
      try {
        handle = serve({ fetch: app.fetch, port: CLIENT_PORT, hostname: '127.0.0.1' }, () =>
          settle(handle),
        );
        handle.on('error', () => settle(null));
      } catch {
        settle(null);
      }
    });
    if (!server) {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
      ctx.skip(`port ${CLIENT_PORT} is taken; another mdr or vite server is running`);
      return;
    }
    const api = (path: string, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${CLIENT_PORT}${path}`, init);

    const child = spawn('node', [BIN, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'test',
        MD_REDLINE_PORT: String(CLIENT_PORT),
        PORT: '',
        MD_REDLINE_HOME: home,
        MD_REDLINE_BROWSER: writeBrowserStub(tmp),
        NO_UPDATE_NOTIFIER: '1',
      },
    });
    const stdoutRef = { current: '' };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutRef.current += chunk.toString('utf8');
    });

    try {
      child.stdin.write(
        rpcRequest(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        }),
      );
      await waitFor(stdoutRef, (parsed) => parsed.some((r) => r.id === 1), 10_000);

      child.stdin.write(
        rpcRequest(2, 'tools/call', {
          name: 'mdr_critique',
          arguments: {
            filePath: file,
            author: 'Claude',
            decisions: [
              {
                anchor: 'capped at 3 seats',
                question: 'Cap at 3?',
                why: 'Only conversion lever.',
                stakes: 'blocks',
                options: [{ label: 'Keep' }, { label: 'Raise', detail: 'to 5' }],
                suggested: 0,
                unless: 'Seats stop mattering.',
              },
            ],
          },
        }),
      );

      // The tool call blocks on the deck, so the deck is what says the call
      // got through: wait for the pending focus ask to appear.
      const ask = await until(async () => {
        const list = (await (await api('/api/review-sessions')).json()) as {
          sessions: Array<{ id: string; status: string }>;
        };
        for (const session of list.sessions.filter((s) => s.status === 'open')) {
          const res = await api(`/api/review-sessions/${session.id}/asks`);
          if (!res.ok) continue;
          const body = (await res.json()) as {
            asks: Array<{ askId: string; kind?: string; commentIds: string[] }>;
          };
          const focus = body.asks.find((a) => a.kind === 'focus');
          if (focus)
            return {
              sessionId: session.id,
              askId: focus.askId,
              commentId: focus.commentIds[0],
            };
        }
        return null;
      }, 20_000);
      expect(ask, `no focus ask appeared; raw stdout:\n${stdoutRef.current}`).not.toBeNull();

      // The user picks an option, which lands on the marker as a verdict
      // reply, and then sends the deck.
      writeFileSync(
        file,
        setVerdict(
          readFileSync(file, 'utf8'),
          ask!.commentId,
          { option: 1, label: 'Raise' },
          'go to 5',
          'Dennis',
        ),
        'utf8',
      );
      const send = await api(`/api/review-sessions/${ask!.sessionId}/decisions/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          askId: ask!.askId,
          expected: [
            { commentId: ask!.commentId, verdict: { option: 1, label: 'Raise' }, note: 'go to 5' },
          ],
        }),
      });
      expect(send.status).toBe(200);

      const afterCall = await waitFor(
        stdoutRef,
        (parsed) => parsed.some((r) => r.id === 2),
        15_000,
      );
      const callResp = afterCall.find((r) => r.id === 2);
      expect(
        callResp,
        `tools/call response missing; raw stdout:\n${stdoutRef.current}`,
      ).toBeDefined();
      const text = (callResp?.result as { content: Array<{ text: string }> }).content
        .map((c) => c.text)
        .join('\n');
      expect(text).toContain('mdr_critique: user decided 1 of 1 decision(s)');
      expect(text).toContain('1. Cap at 3? -> Raise (overrides your suggestion) (note: go to 5)');
      expect(text).toContain('"option": 1');
      expect(text).toContain('"label": "Raise"');
      expect(text).toContain('"note": "go to 5"');
      // The marker keeps the user's verdict, compacted into a sent record.
      const onDisk = readFileSync(file, 'utf8');
      expect(onDisk).toContain('"verdict":{"option":1,"label":"Raise"}');
      expect(onDisk).toContain('"decided":{');
      expect(onDisk).not.toContain('"expectsReply":true');
    } finally {
      child.kill();
      await new Promise<void>((done) => server.close(() => done()));
      rmSync(tmp, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
