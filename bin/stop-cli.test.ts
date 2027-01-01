import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { connect } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

// Stopping a server, by `mdr --stop` or to upgrade it, against a stand-in. The stand-in is a process of its own
// and never this one: the command kills whatever holds the port.
//
// MD_REDLINE_PORT names its port, so nothing but that port is ever stopped, and
// MD_REDLINE_VITE_PORT moves the search for a dev client off a developer's own.

const BIN = join(__dirname, 'md-redline');
const FAKE_HOME = '/tmp/fake-home';

const SERVER = `
const exits = process.argv[2] === 'exits';
const server = require('http').createServer((req, res) => {
  const shutdown = req.url === '/api/shutdown' && req.method === 'POST' && exits;
  const known = req.url === '/api/config' || req.url === '/api/version' || shutdown;
  res.writeHead(known ? 200 : 404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ homeDir: ${JSON.stringify(FAKE_HOME)}, version: '0.0.1' }));
  if (shutdown) setImmediate(() => process.exit(0));
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`;

let scratch: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'mdr-stop-'));
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  rmSync(scratch, { recursive: true, force: true });
});

/** `exits` answers /api/shutdown by exiting, `stays` refuses it with a 404. */
async function startServer(mode: 'exits' | 'stays'): Promise<number> {
  const script = join(scratch, 'server.cjs');
  writeFileSync(script, SERVER);
  const child = spawn(process.execPath, [script, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  const port = await new Promise<number>((resolvePort, reject) => {
    child.once('error', reject);
    child.stdout.once('data', (chunk) => resolvePort(Number(String(chunk).trim())));
  });
  writeFileSync(portFile(), String(port));
  return port;
}

function portFile(): string {
  return join(scratch, 'md-redline.port');
}

function mdr(
  port: number,
  arg: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // A PATH with nothing on it is a machine without lsof.
  const empty = join(scratch, 'no-tools');
  mkdirSync(empty);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() !== 'PATH') env[key] = value;
  }
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [BIN, arg], {
      env: {
        ...env,
        PATH: empty,
        TMPDIR: scratch,
        TEMP: scratch,
        TMP: scratch,
        PORT: '',
        MD_REDLINE_PORT: String(port),
        MD_REDLINE_VITE_PORT: '5390',
        MD_REDLINE_HOME: FAKE_HOME,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.once('error', reject);
    child.once('close', (code) => resolveRun({ code, stdout, stderr }));
  });
}

function answers(port: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolveProbe(true);
    });
    socket.once('error', () => resolveProbe(false));
  });
}

describe('on a machine without lsof', () => {
  it('--stop stops the server by asking it', async () => {
    const port = await startServer('exits');
    const result = await mdr(port, '--stop');
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain(`mdr stopped (port ${port}).`);
    expect(await answers(port)).toBe(false);
    expect(existsSync(portFile())).toBe(false);
  }, 20_000);

  it('--stop says it could not when the server is still there, and exits with an error', async () => {
    const port = await startServer('stays');
    const result = await mdr(port, '--stop');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Could not stop mdr on port ${port}. It is still running`);
    expect(result.stdout).not.toContain('mdr stopped');
    expect(await answers(port)).toBe(true);
    // The next `mdr` still has to find it.
    expect(existsSync(portFile())).toBe(true);
    // Waits out the whole deadline, after a scan for a dev client.
  }, 20_000);

  it('an upgrade that cannot stop the old server says so and goes on using it', async () => {
    const port = await startServer('stays');
    const result = await mdr(port, '--no-open');
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(`Could not stop mdr 0.0.1 on port ${port}`);
    expect(result.stdout).toContain(`http://127.0.0.1:${port}`);
    expect(result.stdout).not.toContain('mdr is ready');
  }, 20_000);
});
