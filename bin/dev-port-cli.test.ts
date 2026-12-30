import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { createServer, type Server } from 'net';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';

// #219: in a checkout with no dist/, `mdr` starts the server and the Vite
// client together through `npm run dev`. With the default port taken, the
// server moved on and the client did not. Driven with a copy of bin/ (no dist/
// beside it) and an `npm` that only writes down the port it was given.

const ROOT = join(__dirname, '..');
const servers: Server[] = [];
let scratch: string | null = null;

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  scratch = null;
});

/** Listens on `port`, or any free one. Null when that port is taken. */
function hold(port = 0): Promise<number | null> {
  return new Promise((done) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', () => done(null));
    server.listen(port, '127.0.0.1', () => {
      servers.push(server);
      done((server.address() as { port: number }).port);
    });
  });
}

/** What `npm run dev` found in MD_REDLINE_PORT, and what the CLI printed. */
async function startDev(env: NodeJS.ProcessEnv): Promise<{ given: string | null; out: string }> {
  scratch = mkdtempSync(join(tmpdir(), 'mdr-dev-port-'));
  const app = join(scratch, 'app');
  cpSync(join(ROOT, 'bin'), join(app, 'bin'), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(app, 'package.json'));
  const marker = join(scratch, 'given.txt');
  if (process.platform === 'win32') {
    writeFileSync(
      join(scratch, 'npm.cmd'),
      `@echo off\r\n>"${marker}" echo [%MD_REDLINE_PORT%]\r\nexit /b 1\r\n`,
    );
  } else {
    const npm = join(scratch, 'npm');
    writeFileSync(npm, `#!/bin/sh\nprintf '[%s]' "$MD_REDLINE_PORT" > "${marker}"\nexit 1\n`);
    chmodSync(npm, 0o755);
  }
  const child = spawn(process.execPath, [join(app, 'bin', 'md-redline'), '--no-open'], {
    env: {
      ...process.env,
      PATH: `${scratch}${delimiter}${process.env.PATH}`,
      MD_REDLINE_HOME: scratch,
      TMPDIR: scratch,
      TEMP: scratch,
      TMP: scratch,
      MD_REDLINE_BROWSER: '',
      MDR_BROWSER: '',
      MD_REDLINE_PORT: '',
      ...env,
    },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  await new Promise((done) => child.once('close', done));
  return { given: existsSync(marker) ? readFileSync(marker, 'utf8').trim() : null, out };
}

describe('mdr in a checkout with no build', () => {
  it('names the next free port for the server and its client when the default is taken', async () => {
    const taken = (await hold())!;
    const { given } = await startDev({ PORT: String(taken) });
    const port = Number(given?.slice(1, -1));
    expect(port).toBeGreaterThan(taken);
    expect(port).toBeLessThan(taken + 10);
  });

  it('names none when the default is free', async () => {
    const free = (await hold())!;
    await new Promise((done) => servers.pop()!.close(done));
    expect((await startDev({ PORT: String(free) })).given).toBe('[]');
  });
});
