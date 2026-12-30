import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { createServer, type Server } from 'http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

import { createBrowserStub } from './cli-browser-stub.js';

// Which running server a command acts on. Every command that needs one picks it
// through findServerPort, and picking the wrong one is not a failure the user
// sees: `--stop` reports success for an instance it never touched, and a plain
// `mdr` attaches to it.
//
// Driven through the `__find-server` seam rather than `--stop`, because --stop
// kills what it finds and also sweeps 5188-5197 for a Vite client, which on a
// developer's machine is their own dev server.

const BIN = join(__dirname, 'md-redline');
const CLI_VERSION = (
  JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }
).version;

/** The home every fake server reports and every findServer run uses, unless a test says otherwise. */
const FAKE_HOME = '/tmp/fake-home';

const servers: Server[] = [];
const children: ChildProcess[] = [];
let scratch: string | null = null;

/**
 * A server that answers the way mdr does. `checkServer` requires `/api/config`
 * to return an object with a `homeDir` string, so anything less is not
 * something the CLI would ever select.
 */
function startFakeServer(homeDir = FAKE_HOME): Promise<{ port: number }> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      if (req.url === '/api/config') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ homeDir }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port assigned'));
        return;
      }
      resolvePromise({ port: address.port });
    });
  });
}

/**
 * A named port that is held but is not mdr: every path 404s, `/api/config`
 * included, which `checkServer` rejects the same way it rejects a closed port.
 * Held until afterEach on purpose. A port bound, read back and released is free
 * for any other test file's fake server (they bind port 0 in parallel) until
 * the CLI gets around to probing it, and one that lands there answers as mdr.
 */
function holdDeadPort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port assigned'));
        return;
      }
      resolvePromise(address.port);
    });
  });
}

/** The scratch temp dir for this test, created on first use. */
function scratchDir(): string {
  scratch ??= mkdtempSync(join(tmpdir(), 'mdr-find-'));
  return scratch;
}

/** Run the seam with the port file redirected into a scratch temp dir. */
function findServer(
  env: NodeJS.ProcessEnv = {},
  args: string[] = ['__find-server'],
): Promise<string> {
  const dir = scratchDir();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: {
        ...process.env,
        // os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows, and it is
        // what decides where the port file lives. Redirected so the test never
        // reads or writes the one a real mdr on this machine is using.
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
        MD_REDLINE_PORT: '',
        PORT: '',
        MD_REDLINE_HOME: FAKE_HOME,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.once('error', reject);
    // 'close', not 'exit': exit can fire before stdio has drained, and the
    // port this reads IS the assertion. Every other subprocess test in bin/
    // uses 'exit', but none of them races the child's last write.
    child.once('close', () => resolvePromise(stdout.trim()));
  });
}

function writePortFile(port: number): void {
  writeFileSync(join(scratchDir(), 'md-redline.port'), String(port));
}

afterEach(async () => {
  // A child that never exits would otherwise outlive the test that spawned it:
  // vitest abandons the awaiting promise on timeout, but nothing reaps the
  // process. The servers get the same treatment, which they already had.
  for (const child of children.splice(0)) child.kill();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = null;
});

describe('choosing which running server to act on', () => {
  it('waits out a lookup that nothing else keeps the process open for', async () => {
    // What a request to a port that drops the connection at once came to on
    // Windows: no answer, no error, and only its time limit left to end it.
    const stub = join(scratchDir(), 'silent-fetch.mjs');
    writeFileSync(
      stub,
      `globalThis.fetch = (_url, { signal }) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));`,
    );
    const env = { MD_REDLINE_PORT: '6999', NODE_OPTIONS: `--import "${pathToFileURL(stub).href}"` };
    expect(await findServer(env)).toBe('none');
  });

  it('picks the port the user named over the one in the port file', async () => {
    // The report: two servers up, the port file naming whichever started last.
    // `MD_REDLINE_PORT=7441 mdr --stop` printed "mdr stopped." while 7441 kept
    // running and 7440, which the user never named, was the one that died.
    const named = await startFakeServer();
    const recorded = await startFakeServer();
    writePortFile(recorded.port);

    expect(await findServer({ MD_REDLINE_PORT: String(named.port) })).toBe(String(named.port));
  });

  it('accepts the PORT alias as naming a server too', async () => {
    const named = await startFakeServer();
    const recorded = await startFakeServer();
    writePortFile(recorded.port);

    expect(await findServer({ PORT: String(named.port) })).toBe(String(named.port));
  });

  it('never falls back to another server when the named one is not answering (#58)', async () => {
    // A named port means that instance and no other. Falling back to the
    // recorded server opened files inside a different instance and could stop
    // it to "upgrade" a server nobody named; with nothing found, the CLI
    // starts a server on the named port instead.
    const recorded = await startFakeServer();
    writePortFile(recorded.port);
    const deadPort = await holdDeadPort();

    expect(await findServer({ MD_REDLINE_PORT: String(deadPort) })).toBe('none');
  });

  it('keeps a bare PORT lenient, since other apps export it too', async () => {
    // Only MD_REDLINE_PORT is strict. A PORT=3000 left in a shell for a
    // Next.js app must not stop mdr finding the server that is running.
    const recorded = await startFakeServer();
    writePortFile(recorded.port);
    const deadPort = await holdDeadPort();

    expect(await findServer({ PORT: String(deadPort) })).toBe(String(recorded.port));
  });

  it('still prefers the port file when nothing was named', async () => {
    // How a server that scanned upward past a busy default gets found at all.
    const recorded = await startFakeServer();
    writePortFile(recorded.port);

    expect(await findServer()).toBe(String(recorded.port));
  });

  it('skips a recorded server serving another home', async () => {
    // The report: the e2e suite's server on 3101 (its own MD_REDLINE_HOME)
    // wrote the shared port file, and a plain `mdr file.md` opened there. That
    // server refused the file with a 403, then shut down under the open tab.
    const other = await startFakeServer('/tmp/e2e-home');
    writePortFile(other.port);

    expect(await findServer()).toBe('none');
  });

  it('skips a named server serving another home', async () => {
    const other = await startFakeServer('/tmp/e2e-home');

    expect(await findServer({ MD_REDLINE_PORT: String(other.port) })).toBe('none');
  });

  it('accepts a home spelled with a trailing separator', async () => {
    const recorded = await startFakeServer(`${FAKE_HOME}/`);
    writePortFile(recorded.port);

    expect(await findServer()).toBe(String(recorded.port));
  });

  it('reports none when the named port is not answering and nothing is recorded', async () => {
    const deadPort = await holdDeadPort();

    expect(await findServer({ MD_REDLINE_PORT: String(deadPort) })).toBe('none');
  });
});

/**
 * A port nothing is listening on: bound, read back, released.
 *
 * Deliberately not startFakeServer plus a pop() off the shared array. That
 * borrowed both its request handling, which is irrelevant here, and an
 * assumption that every caller awaits sequentially, which would silently close
 * somebody else's server the first time two of these ran concurrently.
 */
async function unusedPort(): Promise<number> {
  const server = createServer();
  const port = await new Promise<number>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port assigned'));
        return;
      }
      resolvePromise(address.port);
    });
  });
  await new Promise((r) => server.close(r));
  return port;
}

/**
 * A dev client that answers /__mdr__ like vite.config.ts does, on a given
 * port, saying which API it proxies to (or nothing, like an older one).
 */
function startFakeClient(port: number, apiPort: number | null): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      if (req.url === '/__mdr__') {
        const headers: Record<string, string> = {};
        if (apiPort !== null) headers['x-mdr-api-port'] = String(apiPort);
        res.writeHead(200, headers);
        res.end('mdr');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolvePromise());
  });
}

/** Two adjacent free ports, so a scan from the first reaches the second. */
async function adjacentPorts(): Promise<[number, number]> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const first = await unusedPort();
    try {
      await startFakeClient(first + 1, null).then(() => servers.pop()?.close());
      return [first, first + 1];
    } catch {
      // The neighbor was taken; try another pair.
    }
  }
  throw new Error('no two adjacent free ports');
}

describe('choosing which dev client to open or stop (#58)', () => {
  it("skips another instance's client and finds the one proxying to this server", async () => {
    const [other, mine] = await adjacentPorts();
    await startFakeClient(other, 7100);
    await startFakeClient(mine, 7441);

    const found = await findServer({ MD_REDLINE_VITE_PORT: String(other) }, [
      '__find-client',
      '7441',
    ]);
    expect(found).toBe(String(mine));
  });

  it('never picks a client that does not say which server it proxies to', async () => {
    const [port] = await adjacentPorts();
    await startFakeClient(port, null);

    const found = await findServer({ MD_REDLINE_VITE_PORT: String(port) }, [
      '__find-client',
      '7441',
    ]);
    expect(found).toBe('none');
  });
});

describe('a named port held by another program (#58)', () => {
  it('fails at once with a clear message instead of waiting out the start', async () => {
    const other = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    servers.push(other);
    const port = await new Promise<number>((resolvePromise) => {
      other.listen(0, '127.0.0.1', () => {
        const address = other.address();
        resolvePromise(typeof address === 'object' && address ? address.port : 0);
      });
    });
    const started = Date.now();
    const output = await runBaselineOn(port);

    expect(output).toContain(`port ${port} (MD_REDLINE_PORT) is in use by another program`);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it('names an mdr serving another home as the holder', async () => {
    const other = await startFakeServer('/tmp/e2e-home');

    const output = await runBaselineOn(other.port);

    expect(output).toContain(
      `port ${other.port} (MD_REDLINE_PORT) is in use by an mdr serving a different home`,
    );
  }, 20_000);
});

/** `mdr baseline` against a strict port, capturing stdout and stderr together. */
async function runBaselineOn(port: number): Promise<string> {
  const doc = join(scratchDir(), 'doc.md');
  writeFileSync(doc, '# Doc\n');

  return new Promise<string>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [BIN, 'baseline', doc], {
      env: {
        ...process.env,
        TMPDIR: scratchDir(),
        TEMP: scratchDir(),
        TMP: scratchDir(),
        MD_REDLINE_HOME: scratchDir(),
        MD_REDLINE_PORT: String(port),
        PORT: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let all = '';
    child.stdout.on('data', (chunk) => (all += String(chunk)));
    child.stderr.on('data', (chunk) => (all += String(chunk)));
    child.once('error', reject);
    child.once('close', () => resolvePromise(all));
  });
}

describe('a server that stops answering right after the start check', () => {
  it('fails instead of opening the default port unchecked', async () => {
    // The server answers as mdr until the access grant arrives, then stops,
    // so only the URL builder's lookup misses. Before the fix that miss fell
    // back to DEFAULT_SERVER_PORT without any check and opened it anyway.
    let granted = false;
    const server = createServer((req, res) => {
      if (req.url === '/api/grant-access') granted = true;
      if (req.url === '/api/config') {
        if (!granted) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ homeDir: FAKE_HOME }));
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.url === '/api/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: CLI_VERSION }));
        return;
      }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    servers.push(server);
    const port = await new Promise<number>((resolvePromise) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        resolvePromise(typeof address === 'object' && address ? address.port : 0);
      });
    });
    const doc = join(scratchDir(), 'doc.md');
    writeFileSync(doc, '# Doc\n');

    const output = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [BIN, doc], {
        env: {
          ...process.env,
          TMPDIR: scratchDir(),
          TEMP: scratchDir(),
          TMP: scratchDir(),
          MD_REDLINE_HOME: FAKE_HOME,
          MD_REDLINE_PORT: String(port),
          PORT: '',
          MDR_BROWSER: '',
          // Never reached when the fix holds; a no-op if it regresses.
          MD_REDLINE_BROWSER: createBrowserStub(scratchDir()),
          NO_UPDATE_NOTIFIER: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      let all = '';
      child.stdout.on('data', (chunk) => (all += String(chunk)));
      child.stderr.on('data', (chunk) => (all += String(chunk)));
      child.once('error', reject);
      child.once('close', () => resolvePromise(all));
    });

    expect(output).toContain('mdr is not responding');
    expect(output).not.toContain('Opened in browser');
  }, 20_000);
});
