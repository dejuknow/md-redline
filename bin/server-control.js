import { execSync } from 'child_process';
import { realpathSync } from 'fs';
import { resolve } from 'path';

import { isValidPort } from './ports.js';

/**
 * @param {number} port
 * @param {NodeJS.Platform} [platform]
 * @returns {string | null} null when the port is not a usable port number
 */
export function buildKillCommand(port, platform = process.platform) {
  if (!isValidPort(port)) return null;
  // Every IPv4 TCP socket: killPort picks the listener out of them.
  if (platform === 'win32') return 'netstat -ano -p TCP';
  // -sTCP:LISTEN restricts matches to listeners. Without it, lsof also
  // returns PIDs with outbound connections to the port — including this
  // CLI itself after it probes /api/version or /api/shutdown — and the
  // subsequent `kill` would SIGTERM the caller mid-upgrade.
  // @127.0.0.1 restricts matches to the IPv4 loopback socket mdr binds.
  // Another app can hold the same port number on IPv6 (e.g. a Nest server
  // on *:PORT); without the scoping, `kill` would SIGTERM that app too.
  return `lsof -iTCP@127.0.0.1:${port} -sTCP:LISTEN -t | xargs kill 2>/dev/null`;
}

/**
 * The processes listening on 127.0.0.1:`port`, from what `netstat -ano` prints.
 * The address is compared whole: port 6373 is also the start of 63730. A
 * listener is told by its empty foreign address, since Windows translates the
 * word LISTENING.
 *
 * @param {string} output
 * @param {number} port
 * @returns {Set<string>}
 */
function listenerPids(output, port) {
  const pids = new Set();
  for (const line of output.split('\n')) {
    const [protocol, local, foreign, ...rest] = line.trim().split(/\s+/);
    const pid = rest.at(-1);
    if (protocol !== 'TCP' || local !== `127.0.0.1:${port}` || foreign !== '0.0.0.0:0') continue;
    if (pid && /^[1-9]\d*$/.test(pid)) pids.add(pid);
  }
  return pids;
}

/**
 * @param {number} port
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @param {(cmd: string, opts: object) => unknown} [options.exec] seam for the
 *   tests, which must never actually kill anything
 * @returns {boolean}
 */
export function killPort(
  port,
  {
    platform = process.platform,
    exec = (/** @type {string} */ cmd, /** @type {object} */ opts) => execSync(cmd, opts),
  } = {},
) {
  const command = buildKillCommand(port, platform);
  if (!command) return false;
  try {
    if (platform === 'win32') {
      // A busy machine lists thousands of sockets.
      const output = exec(command, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) ?? '';
      const pids = listenerPids(String(output), port);
      if (pids.size === 0) return false;
      for (const pid of pids) {
        try {
          exec(`taskkill /PID ${pid} /F`, { stdio: 'ignore' });
        } catch {
          /* already exited */
        }
      }
    } else {
      exec(command, { stdio: 'ignore' });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The home that the mdr on `port` serves, or null when what answers there is
 * not mdr. Rejects when nothing answers.
 *
 * @param {number} port
 * @param {typeof fetch} fetchFn
 * @param {number} timeoutMs
 * @returns {Promise<string | null>}
 */
async function readServerHome(port, fetchFn, timeoutMs) {
  // 127.0.0.1, never `localhost`: the server binds IPv4 loopback only,
  // while `localhost` resolves to ::1 first. If another app holds the
  // same port on IPv6, a localhost probe reaches that app and the CLI
  // concludes its own healthy server is not running.
  const response = await fetchFn(`http://127.0.0.1:${port}/api/config`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return null;
  // Validate this is actually mdr's /api/config — other dev servers
  // (e.g. Next.js) return 200 with their SPA shell for unknown paths,
  // which would otherwise fool the port scan and hijack the browser open.
  const data = /** @type {Record<string, unknown> | null} */ (await response.json());
  return data && typeof data === 'object' && typeof data.homeDir === 'string' ? data.homeDir : null;
}

/**
 * @param {number} port
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchFn]
 * @param {number} [options.timeoutMs]
 * @param {string} [options.homeDir] Only accept a server serving this home
 *   (MD_REDLINE_HOME, else the OS home). Omitted, any mdr server counts.
 * @returns {Promise<boolean>} true only when the port answers as mdr itself
 */
export async function checkServer(port, { fetchFn = fetch, timeoutMs = 1_000, homeDir } = {}) {
  try {
    const serverHome = await readServerHome(port, fetchFn, timeoutMs);
    if (serverHome === null) return false;
    // A server with another home is someone else's instance, most often the
    // e2e suite's on 3101. It still writes the shared port file, so without
    // this check a plain `mdr` opened the user's file in the test server,
    // which refused it with a 403 and then shut down under the open tab.
    return homeDir === undefined || sameDir(serverHome, homeDir);
  } catch {
    return false;
  }
}

/**
 * Whether the mdr that was running on `port` may still be there. Unlike
 * `checkServer`, silence counts as yes: a server that is frozen or busy takes
 * the connection and doesn't answer, and it has not stopped.
 *
 * An answer that isn't mdr's counts as no. macOS lets another app hold the same
 * port number on all interfaces, and that app answers on 127.0.0.1 as soon as
 * mdr has let go of it.
 *
 * @param {number} port
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchFn]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<boolean>}
 */
export async function serverMayBeUp(port, { fetchFn = fetch, timeoutMs = 1_000 } = {}) {
  try {
    return (await readServerHome(port, fetchFn, timeoutMs)) !== null;
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError';
  }
}

/**
 * Whether two spellings name the same directory. Through the native realpath,
 * so a symlinked spelling (macOS /tmp is /private/tmp) or a case variant on a
 * case-insensitive volume (/users/x for /Users/x) is not taken for another
 * home and answered with a duplicate server. The JS realpathSync keeps the
 * input's casing; the native one returns the casing on disk. No blanket case
 * folding: on a case-sensitive volume that would merge two real directories.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameDir(a, b) {
  /** @param {string} p */
  const canon = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return resolve(p);
    }
  };
  return canon(a) === canon(b);
}

/**
 * Ask the server to exit, then wait for it to stop answering.
 *
 * @param {number} port
 * @param {object} [options] every collaborator is injectable because the tests
 *   drive this against a fake clock and a fake server
 * @param {typeof fetch} [options.fetchFn]
 * @param {(port: number) => Promise<boolean>} [options.checkServerFn]
 * @param {number} [options.requestTimeoutMs]
 * @param {number} [options.deadlineMs]
 * @param {number} [options.pollMs]
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<unknown>} [options.delay]
 * @returns {Promise<boolean>} true when the server stopped answering in time
 */
export async function gracefulShutdown(
  port,
  {
    fetchFn = fetch,
    checkServerFn = (/** @type {number} */ p) => checkServer(p, { fetchFn }),
    requestTimeoutMs = 2_000,
    deadlineMs = 3_000,
    pollMs = 250,
    now = () => Date.now(),
    delay = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)),
  } = {},
) {
  // The server handler returns JSON then calls `setImmediate(process.exit)`,
  // so the response socket can be torn down before fetch fully resolves on
  // some runtimes. Treat a dropped connection the same as a 2xx reply and
  // let the poll below decide success — otherwise we'd fall back to
  // killPort during a race where the server is moments from exiting.
  try {
    const response = await fetchFn(`http://127.0.0.1:${port}/api/shutdown`, {
      method: 'POST',
      // Server middleware rejects POSTs without this header with 415 as a
      // CSRF guard against text/plain form submits.
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) return false;
  } catch {
    // Probably ECONNRESET from the server exiting mid-response; fall through.
  }

  const deadline = now() + deadlineMs;
  while (now() < deadline) {
    if (!(await checkServerFn(port))) return true;
    await delay(pollMs);
  }
  return false;
}

/**
 * Stop the server on `port`: ask it to exit, and kill it only when that fails.
 * Asking comes first because it needs nothing but the server itself. The kill
 * finds the process through lsof, which many Linux installs and containers
 * don't have, and its pipe into xargs hides that it was missing (#590).
 *
 * @param {number} port
 * @param {object} [options]
 * @param {(port: number) => Promise<boolean>} [options.mayBeUpFn]
 * @param {typeof gracefulShutdown} [options.shutdownFn]
 * @param {(port: number) => unknown} [options.killFn]
 * @param {number} [options.deadlineMs]
 * @param {number} [options.pollMs]
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<unknown>} [options.delay]
 * @returns {Promise<boolean>} true only when the server is gone
 */
export async function stopServerOnPort(
  port,
  {
    mayBeUpFn = serverMayBeUp,
    shutdownFn = gracefulShutdown,
    killFn = killPort,
    deadlineMs = 3_000,
    pollMs = 100,
    now = () => Date.now(),
    delay = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)),
  } = {},
) {
  if (await shutdownFn(port, { checkServerFn: mayBeUpFn, pollMs })) return true;
  // The kill's own answer says nothing: see above. Only the server does.
  killFn(port);
  const deadline = now() + deadlineMs;
  while (await mayBeUpFn(port)) {
    if (now() >= deadline) return false;
    await delay(pollMs);
  }
  return true;
}

/**
 * Ports to probe, in order, when looking for a server that is already running.
 *
 * Order is the whole content of this function, and it is a correctness
 * property rather than a performance one. The port file records whichever
 * server started last, so consulting it first means a command aimed at a
 * specific server acts on a different one and reports success: `--stop` killed
 * the wrong instance, and a plain `mdr` attached to it. A port the user NAMED
 * therefore outranks the recorded one.
 *
 * With nothing named, the port file still comes first, and has to: it is how a
 * server that scanned upward past a busy default is found at all.
 *
 * @param {object} options
 * @param {number | null} options.namedPort Port the user asked for, if any.
 * @param {number | null} options.portFilePort Port recorded by a running server.
 * @param {readonly number[]} options.scanBases Range starts, in order.
 * @param {number} options.scanCount Ports to try from each base.
 * @returns {number[]} Deduped, so a port already tried is not probed twice.
 */
export function serverProbeOrder({ namedPort, portFilePort, scanBases, scanCount }) {
  const ordered = [];
  if (namedPort !== null) ordered.push(namedPort);
  if (portFilePort !== null) ordered.push(portFilePort);
  for (const base of scanBases) {
    for (let offset = 0; offset < scanCount; offset++) ordered.push(base + offset);
  }
  return [...new Set(ordered)];
}
