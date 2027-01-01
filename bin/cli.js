/**
 * The `mdr` command: everything it does, on import.
 *
 * The published entry point is `bin/md-redline`, which exists only to import
 * this file. That name is what `package.json` maps both commands to, and it
 * cannot carry an extension; without one, `tsconfig.bin.json` could not include
 * the largest file in the package and nothing type-checked it. Splitting the
 * name from the body was the cheapest way to have both.
 *
 * Plain JS with JSDoc types, shipped as is, for the same reason the modules it
 * imports are: there is no build step between a publish and the user running
 * this. `npm run build` never touches it.
 */

import { connect } from 'net';
import { spawn } from 'child_process';
import { readdirSync, statSync } from 'fs';
import { mkdir, readFile, stat, unlink } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { dirname, extname, join, resolve } from 'path';
import process from 'process';
import { fileURLToPath, pathToFileURL } from 'url';

import { createRequire } from 'module';
import { shouldPreferApp } from './app-handoff.js';
import { parseCliArgs } from './cli-args.js';
import { acquireFileLock, LOCK_MAX_WAIT_MS, LockContentionError } from './file-lock.js';
import { atomicWriteFile, errorCode, retryTransient } from './fs-atomic.js';
import { resolveHomeDir } from './home-dir.js';
import {
  FALLBACK_PORT,
  isValidPort,
  resolveNamedApiPort,
  resolveStrictApiPort,
  resolveVitePort,
} from './ports.js';

import { checkServer, killPort, serverProbeOrder, stopServerOnPort } from './server-control.js';
import { formatSessions } from './sessions.js';
import { buildWindowsCommand } from './spawn-command.js';
import { isNewerVersion, readInstalledVersion } from './version-compare.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const APP_DIR = resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const { version: CLI_VERSION } = require(join(APP_DIR, 'package.json'));
const DIST_SERVER = join(APP_DIR, 'dist', 'server.js');
// Asked for once, not once per reader: `resolvePort` warns on a value it cannot
// use, and calling it twice would say so twice for a single typo.
const NAMED_SERVER_PORT = resolveNamedApiPort();
// Only MD_REDLINE_PORT makes a named port strict; see resolveStrictApiPort.
const STRICT_SERVER_PORT = resolveStrictApiPort();
const DEFAULT_SERVER_PORT = NAMED_SERVER_PORT ?? FALLBACK_PORT;
// Pre-0.7 servers bound 3001+. 0.7.0 (2026-07-18) moved the default to 6373, and
// 0.6.0 shipped four days before it, so a machine that has not rebooted since can
// still have one running. Scanning the old range lets the stale-server upgrade path
// find that server and stop it, and keeps `mdr --stop` working across the
// migration. Drop this at 0.8.0 or after 2026-11-01, whichever is later: these are
// local servers, so one reboot cycle clears every one of them.
const LEGACY_SERVER_PORT = 3001;
const MAX_PORT_SCAN = 10;
const PORT_FILE = join(tmpdir(), 'md-redline.port');
const START_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 500;
/** How long requireAppPort keeps looking before it gives up on the server. */
const APP_PORT_RETRY_MS = 3_000;
const UPDATE_CHECK_WAIT_MS = 6_000;
const UPDATE_CHECK_POLL_MS = 100;
const SESSIONS_REQUEST_TIMEOUT_MS = 5_000;

function printHelp() {
  console.log('Usage: mdr [file | directory]');
  console.log('       mdr --stop');
  console.log('       mdr --restrict');
  console.log('');
  console.log('Opens a markdown file or folder in md-redline for inline commenting.');
  console.log('Starts the app automatically if it is not already running.');
  console.log('Supported platforms: macOS, Linux, and Windows.');
  console.log('');
  console.log('Options:');
  console.log('  --stop          Stop the running md-redline server');
  console.log('  --restrict      Disable the default home-directory trust');
  console.log(
    '  --browser       Open in the browser even if the md-redline desktop app is installed',
  );
  console.log(
    '  --no-open       Start the server without opening anything (used by the desktop app)',
  );
  console.log('  -v, --version   Show version number');
  console.log('  -h, --help      Show this help message');
  console.log('');
  console.log('Subcommands:');
  console.log('  mcp             Run the MCP server (called by the MCP client)');
  console.log('  mcp install     Register md-redline with Claude Code and Claude Desktop');
  console.log('                    --claude-code     just Claude Code (via `claude mcp add`)');
  console.log('                    --claude-desktop  just Claude Desktop (JSON config file)');
  console.log('  baseline [--hook] [--agent NAME] [--no-start] [paths...]');
  console.log('                    Save a before copy of markdown files so a later review');
  console.log('                    can show a diff (for a PreToolUse hook).');
  console.log('  sessions [--json] [--kill ID]');
  console.log('                    List the review sessions the running server has open,');
  console.log('                    or end one by ID.');
  console.log('');
  console.log('Alias: md-redline');
}

/**
 * What the server will do about trust on this launch, which is what decides
 * whether to disclose it and in what words.
 *
 * 'seeded'     no trustedRoots on record, so the server seeds the home
 *              directory. The genuine first launch, and the case a corrupt
 *              file lands in too, since the server quarantines it and starts
 *              fresh.
 * 'unreadable' a prefs file exists and could not be read. The server ALSO
 *              seeds home here (createApp's first-launch branch fires on
 *              `trustedRoots === undefined`, and it applies in memory even
 *              though it refuses to persist), so a user who ran `--restrict`
 *              silently gets home trust back for this session. That has to be
 *              said, and it is not a welcome.
 * 'configured' trustedRoots is on record. Nothing to disclose.
 */
async function trustDisclosureState() {
  const prefsPath = join(resolveHomeDir(), '.md-redline.json');
  let raw;
  try {
    raw = await retryTransient(() => readFile(prefsPath, 'utf8'));
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? 'seeded' : 'unreadable';
  }
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'seeded';
    return parsed.trustedRoots === undefined ? 'seeded' : 'configured';
  } catch {
    return 'seeded';
  }
}

/**
 * A caught value's message, for error text the CLI is about to print.
 *
 * `catch` binds `unknown` and these strings go straight to the user, so a
 * throw that is not an Error has to degrade to something readable instead of
 * failing inside the handler that was reporting the first failure.
 *
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

// Keep in step with MARKDOWN_EXTENSIONS in src/lib/markdown-path.ts
const MARKDOWN_EXTENSIONS = ['.md', '.markdown'];

/**
 * @param {string} p
 * @returns {boolean}
 */
function isMarkdownPath(p) {
  return MARKDOWN_EXTENSIONS.includes(extname(p).toLowerCase());
}

/**
 * @param {string} inputPath
 * @returns {string}
 */
function expandHomePath(inputPath) {
  if (inputPath === '~') return homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return resolve(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

/**
 * @param {string} arg
 * @returns {Promise<{ file: string; dir: string }>}
 */
async function resolveTarget(arg) {
  if (!arg) return { file: '', dir: '' };

  const target = resolve(expandHomePath(arg));
  let targetStat;
  try {
    targetStat = await stat(target);
  } catch {
    // Echo the resolved path too: `mdr ~/Desktop` on a OneDrive-redirected
    // Windows profile fails because C:\Users\<u>\Desktop does not exist,
    // which the raw argument alone cannot reveal.
    throw new Error(
      target === arg ? `not found: ${arg}` : `not found: ${arg} (resolved to ${target})`,
    );
  }

  if (targetStat.isDirectory()) return { file: '', dir: target };
  if (targetStat.isFile()) return { file: target, dir: '' };
  throw new Error(`not a file or directory: ${arg}`);
}

/**
 * Port recorded by the server that started most recently, or null.
 *
 * @returns {Promise<number | null>}
 */
async function readPortFile() {
  try {
    const port = Number((await readFile(PORT_FILE, 'utf8')).trim());
    return isValidPort(port) ? port : null;
  } catch {
    // No port file or an unreadable one. Both mean nothing is recorded.
    return null;
  }
}

/**
 * @returns {Promise<number | null>} The first port answering as mdr, or null.
 */
async function findServerPort() {
  // Only a server serving this CLI's home is ours. Another home is another
  // instance, with its own trusted roots, sessions and lifetime.
  const probe = { homeDir: resolveHomeDir() };
  // A named port means that instance and no other (#58). Falling back to the
  // recorded or scanned server opened files inside a different instance, and
  // could shut that one down to "upgrade" a server the user never named. With
  // nothing on the named port, callers start one there instead.
  if (STRICT_SERVER_PORT !== null) {
    return (await checkServer(STRICT_SERVER_PORT, probe)) ? STRICT_SERVER_PORT : null;
  }
  // No guard against the two being equal: serverProbeOrder dedupes, so a
  // repeated base contributes nothing and shifts nothing.
  const order = serverProbeOrder({
    namedPort: NAMED_SERVER_PORT,
    portFilePort: await readPortFile(),
    scanBases: [DEFAULT_SERVER_PORT, LEGACY_SERVER_PORT],
    scanCount: MAX_PORT_SCAN,
  });
  for (const port of order) {
    if (await checkServer(port, probe)) return port;
  }
  return null;
}

/**
 * The Vite dev client that proxies to `apiPort`, or null. A client says which
 * API it proxies to in the `x-mdr-api-port` header of its `/__mdr__` answer,
 * and only a match counts, so another instance's client is never opened or
 * stopped (#58); one without the header (an older dev server) never matches.
 * Not gated on production mode: a checkout with dist/ built still runs
 * `npm run dev`, and its API server has no page of its own to open.
 *
 * @param {number} apiPort
 * @returns {Promise<number | null>}
 */
async function findClientPort(apiPort) {
  const base = resolveVitePort();
  for (let p = base; p < base + MAX_PORT_SCAN; p++) {
    try {
      const response = await fetch(`http://127.0.0.1:${p}/__mdr__`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (
        response.ok &&
        response.headers.get('x-mdr-api-port') === String(apiPort) &&
        (await response.text()) === 'mdr'
      ) {
        return p;
      }
    } catch {
      // Nothing listening, something that is not us, or a timeout. This is a
      // scan: every failure just means try the next port.
    }
  }
  return null;
}

/**
 * Whether anything accepts a TCP connection on `port`. Used only to tell
 * "nothing there" from "something that is not mdr" before starting a server.
 *
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function portAcceptsConnections(port) {
  return new Promise((resolveProbe) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.setTimeout(1_000);
    const done = (/** @type {boolean} */ open) => {
      socket.destroy();
      resolveProbe(open);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string; detached?: boolean; env?: Record<string, string> }} [options]
 *   `env` is added to this process's own.
 * @returns {Promise<import('child_process').ChildProcess>}
 */
function spawnDetached(command, args, options = {}) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    const isWin = process.platform === 'win32';
    const spawnCwd = options.cwd ?? APP_DIR;
    const env = { ...process.env, ...options.env };
    const child = isWin
      ? spawn(buildWindowsCommand(command, args), {
          cwd: spawnCwd,
          env,
          // Opt-in only. On Windows `detached` gives the child its own console
          // window that windowsHide can't reliably suppress under shell:true,
          // so a long-lived child (the server) would leave a visible console.
          // The browser launcher needs it: without detached, `cmd /c start` is
          // torn down before ShellExecute fires because the CLI unrefs and
          // exits within milliseconds. Its cmd exits instantly, so no window
          // ever shows.
          detached: options.detached === true,
          stdio: 'ignore',
          shell: true,
          windowsHide: true,
        })
      : spawn(command, args, {
          cwd: spawnCwd,
          env,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });

    child.once('error', rejectSpawn);
    child.once('spawn', () => {
      child.unref();
      resolveSpawn(child);
    });
  });
}

// Named once each, then referenced through these constants everywhere below.
// Each name appears in two unrelated syntaxes: an env key Node sets, and a %VAR%
// placeholder inside a string cmd.exe expands. A rename that updates one syntax
// but not the other spawns `start "" ""`, which silently opens Explorer instead
// of the browser. Sourcing both spellings from one identifier makes that
// mismatch unreachable, which matters because no test can catch it: a faithful
// ComSpec stub is impossible (Node refuses to spawn .cmd/.bat without a shell,
// and only real cmd.exe expands %VAR%), so the only check is a human on Windows.
const BROWSER_COMMAND_VAR = 'MD_REDLINE_INTERNAL_BROWSER_COMMAND';
const BROWSER_URL_VAR = 'MD_REDLINE_INTERNAL_BROWSER_URL';

/**
 * @param {string} command
 * @param {string} url
 * @param {{ shellCommand?: boolean }} [options]
 * @returns {Promise<import('child_process').ChildProcess>}
 */
function spawnWindowsBrowser(command, url, { shellCommand = false } = {}) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    const env = {
      ...process.env,
      [BROWSER_COMMAND_VAR]: command,
      [BROWSER_URL_VAR]: url,
    };
    const child = shellCommand
      ? spawn(
          process.env.ComSpec ?? 'cmd.exe',
          [
            '/d',
            '/s',
            '/c',
            // Outer quote pair is required: with /s, cmd strips only the first and
            // last quote of the /c string, leaving `"cmd" "url"` intact. Pair it
            // with windowsVerbatimArguments so Node does not backslash-escape the
            // inner quotes (\") — cmd reads those literally and the command name
            // becomes unrecognized.
            `""%${BROWSER_COMMAND_VAR}%" "%${BROWSER_URL_VAR}%""`,
          ],
          {
            cwd: APP_DIR,
            detached: true,
            stdio: 'ignore',
            env,
            windowsHide: true,
            windowsVerbatimArguments: true,
          },
        )
      : spawn(command, [url], {
          cwd: APP_DIR,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });

    child.once('error', rejectSpawn);
    child.once('spawn', () => {
      child.unref();
      resolveSpawn(child);
    });
  });
}

/**
 * @param {string} url
 * @returns {Promise<import('child_process').ChildProcess>}
 */
function openWithWindowsShell(url) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    // Keep the encoded URL out of cmd.exe's command string. cmd expands the
    // placeholder once and does not recursively expand percent signs in its
    // value, so URL escapes such as %3A and %5C reach the browser intact.
    // The outer quote pair plus windowsVerbatimArguments keeps cmd's /s quote
    // stripping and Node's argv escaping from mangling `start "" "url"` (without
    // them Node emits \" and the browser receives a corrupted \"url\").
    const child = spawn(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', `"start "" "%${BROWSER_URL_VAR}%""`],
      {
        cwd: APP_DIR,
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, [BROWSER_URL_VAR]: url },
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    );

    child.once('error', rejectSpawn);
    child.once('spawn', () => {
      child.unref();
      resolveSpawn(child);
    });
  });
}

/**
 * What to add to the environment of `npm run dev`, which starts the server and
 * its Vite client as two processes. Each works out the API port on its own, so
 * when the default is taken the server moved to the next free one while the
 * client went on proxying to whatever holds the default, and the page came up
 * empty (#219). Naming the port gives both the same one.
 *
 * Nothing to add when the port is free, or already named by MD_REDLINE_PORT.
 *
 * @returns {Promise<Record<string, string>>}
 */
async function devPortEnv() {
  if (STRICT_SERVER_PORT !== null) return {};
  const last = DEFAULT_SERVER_PORT + MAX_PORT_SCAN - 1;
  for (let port = DEFAULT_SERVER_PORT; port <= last; port++) {
    if (await portAcceptsConnections(port)) continue;
    return port === DEFAULT_SERVER_PORT ? {} : { MD_REDLINE_PORT: String(port) };
  }
  throw new Error(
    `ports ${DEFAULT_SERVER_PORT} to ${last} are all in use. ` +
      'Free one, or set MD_REDLINE_PORT to another port.',
  );
}

/**
 * `mdr --stop`.
 *
 * @returns {Promise<boolean>} false when the server it found is still running
 */
async function stopServer() {
  const serverPort = await findServerPort();
  if (!serverPort) {
    console.log(
      STRICT_SERVER_PORT !== null
        ? `mdr is not running on port ${STRICT_SERVER_PORT}.`
        : 'mdr is not running.',
    );
    return true;
  }

  console.log(`Stopping mdr on port ${serverPort}...`);
  // Found before the kill, while it can still say which server it proxies to,
  // so the sweep only ever takes this server's own dev client (#58).
  const clientPort = await findClientPort(serverPort);
  const stopped = await stopServerOnPort(serverPort);
  if (!stopped) {
    // Its port file and its dev client stay: the server still needs both.
    console.error(
      `Could not stop mdr on port ${serverPort}. It is still running, so end its process yourself.`,
    );
    return false;
  }
  if (clientPort) {
    killPort(clientPort);
  }

  // Only when it records the server we just killed. Now that a named port can
  // win over the recorded one, the two are no longer the same server, and
  // deleting the record of one that is still running costs the next `mdr` its
  // fast-path lookup: if that server sits outside the scan windows, the CLI
  // starts a second one and orphans it. `removePortFileIfOwned` in
  // server/index.ts is the same guard, for the same reason, on the way out.
  if ((await readPortFile()) === serverPort) {
    try {
      await unlink(PORT_FILE);
    } catch {
      // Already gone is the ordinary case: the server removes it on the way out.
    }
  }

  console.log(`mdr stopped (port ${serverPort}).`);
  return true;
}

async function enableRestrictedMode() {
  // resolveHomeDir, not homedir(): with MD_REDLINE_HOME set, a bare homedir()
  // writes and locks a file the server never reads, so this would report
  // success while trust stayed exactly as it was.
  const prefsPath = join(resolveHomeDir(), '.md-redline.json');

  // The server takes this same lock around its own read-modify-write of the
  // prefs file. Without it, `mdr --restrict` racing a booting server either
  // clobbers the trust settings it promises not to touch, or has its own write
  // swallowed by the server's rename and silently fails to restrict anything.
  let release;
  try {
    release = await acquireFileLock(prefsPath);
  } catch (err) {
    // Contention and a filesystem failure need different advice, and telling
    // someone with an unwritable home directory to wait for another process is
    // a dead end. Discriminating on `err.code` alone got this backwards: on
    // Windows an EACCES on the lock file IS retried, so a permanent condition
    // arrives here as an exhausted budget with no errno of its own.
    if (err instanceof LockContentionError) {
      console.error(`Could not lock ${prefsPath} after ${LOCK_MAX_WAIT_MS}ms.`);
      // `cause` is declared unknown, because Error.cause is. Everything the
      // lock puts there is a filesystem error, and reading `.code` off it is
      // the entire point of carrying it.
      const cause = /** @type {NodeJS.ErrnoException | undefined} */ (err.cause);
      if (cause?.code) {
        console.error(`Last error: ${cause.code}. Check permissions on ${dirname(prefsPath)}.`);
      } else {
        console.error('Another mdr process is writing it. Try again in a moment.');
      }
    } else {
      console.error(`Could not lock ${prefsPath} (${errorCode(err)}): ${errorMessage(err)}`);
      console.error('Refusing to write over a file that may hold your trust settings.');
    }
    process.exitCode = 1;
    return;
  }

  try {
    // Checked under the lock, and only ENOENT counts as absent. A stat that
    // bounces off a scanner cannot prove the file is missing, and guessing
    // wrong here overwrites the trust settings this branch exists to protect.
    try {
      await retryTransient(() => stat(prefsPath));
      console.error(`Refusing to overwrite existing ${prefsPath}.`);
      console.error('Restricted mode would clobber your trust settings.');
      console.error('Remove the folders in Settings > General > Trusted folders instead.');
      process.exitCode = 1;
      return;
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') {
        console.error(`Could not check ${prefsPath} (${errorCode(err)}).`);
        console.error('Refusing to write over a file that may hold your trust settings.');
        process.exitCode = 1;
        return;
      }
    }

    try {
      await atomicWriteFile(prefsPath, JSON.stringify({ trustedRoots: [] }, null, 2) + '\n');
    } catch (err) {
      // Every other branch here exits 1 with an explanation. Letting this one
      // escape to main() printed a raw stack instead, with nothing to say
      // whether restricted mode had been applied.
      console.error(
        `Could not write ${prefsPath} (${errorCode(err) ?? 'unknown'}): ${errorMessage(err)}`,
      );
      console.error('Restricted mode was NOT enabled.');
      process.exitCode = 1;
      return;
    }
  } finally {
    await release();
  }

  console.log('Restricted mode enabled. Each folder will require explicit consent.');
  console.log(`Wrote ${prefsPath}`);
}

/**
 * What the running server reports about itself, once it has been checked.
 * @typedef {{ version: string; latest: string | null; updateCheckPending: boolean }} ServerVersionInfo
 */

/**
 * @param {number} port
 * @returns {Promise<ServerVersionInfo | null>} null when the server cannot be
 *   asked, or answers with something that is not a version
 */
async function getServerVersionInfo(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/version`, {
      signal: AbortSignal.timeout(1_000),
    });
    if (response.ok) {
      // Parsed JSON off the wire is unknown by construction, and the checks
      // below are what turn it into the shape this returns. Naming that shape
      // as optional-unknown keeps those checks load-bearing rather than
      // decorative: drop one and the compiler asks for it back.
      const data = /** @type {Record<string, unknown> | null} */ (await response.json());
      if (data && typeof data.version === 'string') {
        return {
          version: data.version,
          latest: typeof data.latest === 'string' ? data.latest : null,
          updateCheckPending: data.updateCheckPending === true,
        };
      }
    }
  } catch {
    // Unreachable, too slow, or answering with something other than a version.
    // The caller reads null as "could not ask" and carries on either way.
  }
  return null;
}

/**
 * @param {number} port
 * @param {ServerVersionInfo | null} initialInfo
 * @returns {Promise<ServerVersionInfo | null>}
 */
async function waitForUpdateCheck(port, initialInfo) {
  let info = initialInfo;
  const deadline = Date.now() + UPDATE_CHECK_WAIT_MS;
  while (info?.updateCheckPending && Date.now() < deadline) {
    await delay(UPDATE_CHECK_POLL_MS);
    info = (await getServerVersionInfo(port)) ?? info;
  }
  return info;
}

function isProductionMode() {
  try {
    statSync(DIST_SERVER);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} [initialTarget]
 */
async function ensureServerRunning(initialTarget = '') {
  const existing = await findServerPort();
  if (existing) {
    const info = await getServerVersionInfo(existing);
    // The installed version, not CLI_VERSION: see readInstalledVersion. When
    // it can't be read (an install is rewriting the package), keep the
    // running server rather than restart from half-replaced files.
    const installed = readInstalledVersion(APP_DIR);
    if (info && installed !== null && info.version !== installed) {
      console.log(`Upgrading mdr ${info.version} → ${installed}...`);
      if (!(await stopServerOnPort(existing))) {
        // Starting another one would only look like an upgrade: every lookup
        // still finds the old server first.
        console.error(
          `Could not stop mdr ${info.version} on port ${existing}, so it is still the one in use.`,
        );
        return info;
      }
    } else {
      return info;
    }
  }

  // Detect first ever launch (no prefs file yet) so we can disclose the
  // default trust behavior. The server itself will write the prefs file on
  // boot; we check BEFORE spawning so the message corresponds to the very
  // first invocation only.
  const disclosure = await trustDisclosureState();
  if (disclosure === 'seeded') {
    console.log('Welcome to md-redline! Trusting your home directory by default.');
    console.log(
      'Run `mdr --restrict` to opt out. See https://github.com/dejuknow/md-redline#permissions for details.',
    );
  } else if (disclosure === 'unreadable') {
    // Not a welcome. This user has run mdr before and may well have opted out
    // of home trust, and the point is that their opt-out is not in effect.
    console.log(`Could not read ${join(resolveHomeDir(), '.md-redline.json')}.`);
    console.log('Trusting your home directory for this session until it can be read again.');
  }

  // A port MD_REDLINE_PORT names is bound exactly (#58), so if another
  // program holds it the server can only fail to start. Say so now instead of
  // waiting out the start timeout, which in dev mode also orphaned Vite.
  if (
    !existing &&
    STRICT_SERVER_PORT !== null &&
    (await portAcceptsConnections(STRICT_SERVER_PORT))
  ) {
    // findServerPort skips an mdr serving another home, so the holder can be
    // mdr itself. Say which, or the message sends the user hunting for some
    // other program.
    const holder = (await checkServer(STRICT_SERVER_PORT))
      ? `an mdr serving a different home than ${resolveHomeDir()}`
      : 'another program';
    throw new Error(
      `port ${STRICT_SERVER_PORT} (MD_REDLINE_PORT) is in use by ${holder}. ` +
        'Free it, or set MD_REDLINE_PORT to another port.',
    );
  }

  if (!existing) console.log('Starting mdr...');
  let childExited = false;
  let child;
  if (isProductionMode()) {
    const serverArgs = [DIST_SERVER];
    // initialTarget is the already-parsed, already-resolved target path
    // from the caller (empty for the mcp flow). The server seeds its
    // allowed roots from it, so it must reflect the real target even when
    // flags precede the filename on the command line.
    if (initialTarget) {
      serverArgs.push(initialTarget);
    }
    child = await spawnDetached(process.execPath, serverArgs, { cwd: process.cwd() });
  } else {
    const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    child = await spawnDetached(npmCommand, ['run', 'dev'], { env: await devPortEnv() });
  }
  child.once('exit', () => {
    childExited = true;
  });

  const deadline = Date.now() + START_TIMEOUT_MS;
  // Wait for the API server
  while (Date.now() < deadline) {
    if (await findServerPort()) break;
    if (childExited) {
      // Point at the command that actually failed: a global npm install has
      // no repo to run `npm run dev` in, only the bundled server.
      const hint = isProductionMode()
        ? `Run 'node "${DIST_SERVER}"' manually for details.`
        : "Run 'npm run dev' manually for details.";
      throw new Error(`app failed to start. ${hint}`);
    }
    await delay(POLL_INTERVAL_MS);
  }
  if (!(await findServerPort())) {
    throw new Error('server did not start within 15 seconds.');
  }
  if (isProductionMode()) {
    // In production, server serves everything — no Vite client to wait for
    console.log('mdr is ready.');
    return null;
  }
  // Also wait for Vite client to be ready
  const startedPort = await findServerPort();
  while (Date.now() < deadline) {
    if (startedPort && (await findClientPort(startedPort))) {
      console.log('mdr is ready.');
      return null;
    }
    await delay(POLL_INTERVAL_MS);
  }
  // Server is up but client may still be starting — proceed anyway
  console.log('mdr is ready.');
  return null;
}

/**
 * @param {string} file
 * @param {string} dir
 * @returns {Promise<string>}
 */
async function buildUrl(file, dir) {
  const port = await requireAppPort();
  // 127.0.0.1 rather than localhost: browsers prefer ::1 too, so a
  // localhost URL can land on whatever app squats the port on IPv6.
  const baseUrl = `http://127.0.0.1:${port}`;
  if (file) return `${baseUrl}?file=${encodeURIComponent(file)}`;
  if (dir) return `${baseUrl}?dir=${encodeURIComponent(dir)}`;
  return baseUrl;
}

/**
 * The port to open the app on, right after ensureServerRunning: this server's
 * own dev client when there is one, else the server itself. A client found by
 * scanning alone can belong to another instance and show that instance's files
 * (#58).
 *
 * Throws rather than guessing when no server for this home answers. The old
 * fallback was DEFAULT_SERVER_PORT, unchecked, which could be a server with
 * another home or nothing at all, the same wrong-instance open findServerPort
 * refuses everywhere else.
 *
 * @returns {Promise<number>}
 */
async function requireAppPort() {
  // Retried, because checkServer gives up after 1s and a healthy server can
  // miss one probe while busy (a dev-mode compile, a Windows cold start).
  // Failing on a single miss would turn that into an error the old fallback
  // never showed.
  const deadline = Date.now() + APP_PORT_RETRY_MS;
  let serverPort = await findServerPort();
  while (!serverPort && Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    serverPort = await findServerPort();
  }
  if (!serverPort) {
    throw new Error('mdr is not responding. Run the command again.');
  }
  return (await findClientPort(serverPort)) ?? serverPort;
}

/**
 * The explicit browser command from MD_REDLINE_BROWSER (or the legacy
 * MDR_BROWSER), or '' when neither is set. openInBrowser documents the rules.
 *
 * @returns {string}
 */
function browserOverride() {
  return (
    [process.env.MD_REDLINE_BROWSER, process.env.MDR_BROWSER]
      .map((v) => v?.trim())
      .find((v) => v) ?? ''
  );
}

/**
 * @param {string} url
 * @returns {Promise<void>}
 */
async function openInBrowser(url) {
  // MD_REDLINE_BROWSER overrides the launcher with an explicit command that
  // receives the URL as its argument (e.g. a specific browser binary). Spawned
  // detached so it survives this process exiting, same as the platform defaults
  // below.
  //
  // MDR_BROWSER is the original name, kept as a fallback because it shipped and
  // is documented. Every other variable uses the MD_REDLINE_ prefix, so the new
  // name is the one to reach for; this one can go at a major.
  // First non-EMPTY wins, not first non-undefined: `??` alone would let
  // MD_REDLINE_BROWSER="" discard a working MDR_BROWSER and fall through to the OS
  // default. ports.js documents why blank has to count as unset everywhere.
  const override = browserOverride();
  if (override) {
    if (process.platform === 'win32') {
      const needsShell = /\.(?:cmd|bat)$/i.test(override);
      await spawnWindowsBrowser(override, url, { shellCommand: needsShell });
      return;
    }
    await spawnDetached(override, [url], { detached: true });
    return;
  }
  if (process.platform === 'darwin') {
    await spawnDetached('open', [url]);
    return;
  }
  if (process.platform === 'win32') {
    await openWithWindowsShell(url);
    return;
  }
  if (process.platform === 'linux') {
    await spawnDetached('xdg-open', [url]);
    return;
  }
  console.log(`Open in your browser: ${url}`);
}

/**
 * @param {string} file
 * @param {string} dir
 * @returns {string}
 */
function buildDeepLink(file, dir) {
  if (file) return `mdr://open?file=${encodeURIComponent(file)}`;
  if (dir) return `mdr://open?dir=${encodeURIComponent(dir)}`;
  return 'mdr://open';
}

/**
 * Try to hand the target to the mdr desktop app via its mdr:// URL scheme.
 * `open` exits non-zero at once, with no prompt, when no app has registered
 * the scheme (the app isn't installed), which is the cue to fall back to the
 * browser. shouldPreferApp decides when the app may take the open at all:
 * macOS only, no browser override, and only for the server the app itself
 * would find (no named port, the user's home, a port in the app's range).
 *
 * @param {string} deepLink
 * @param {number | null} serverPort the API server this CLI resolved
 * @returns {Promise<boolean>}
 */
function tryOpenInApp(deepLink, serverPort) {
  const preferApp = shouldPreferApp({
    platform: process.platform,
    browserOverride: browserOverride(),
    resolvedHome: resolveHomeDir(),
    userHome: homedir(),
    namedPort: NAMED_SERVER_PORT,
    serverPort,
  });
  if (!preferApp) return Promise.resolve(false);
  return new Promise((resolveOpen) => {
    const child = spawn('open', [deepLink], { stdio: 'ignore' });
    child.once('error', () => resolveOpen(false));
    child.once('exit', (code) => resolveOpen(code === 0));
  });
}

function getClaudeDesktopConfigPath() {
  const isWin = process.platform === 'win32';
  if (isWin) {
    return join(
      process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
      'Claude',
      'claude_desktop_config.json',
    );
  }
  if (process.platform === 'darwin') {
    return join(
      homedir(),
      'Library',
      'Application Support',
      'Claude',
      'claude_desktop_config.json',
    );
  }
  return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json');
}

/**
 * Write the md-redline MCP entry to Claude Desktop's JSON config file.
 * Idempotent: reports "already configured" on second run. Migrates any
 * legacy `mdr` key from an earlier version of this helper to `md-redline`.
 */
async function installForClaudeDesktop() {
  const configPath = getClaudeDesktopConfigPath();

  // Annotated rather than inferred from `{}`: in a JS file TypeScript grows an
  // object literal's type from the properties assigned to it later, so the
  // reset below (`config = {}`) would then be missing a key it just gained.
  // Every value here belongs to some other MCP server, and this command's one
  // job is to hand them all back unchanged.
  /** @type {Record<string, unknown>} */
  let config = {};
  let existing;
  try {
    existing = await retryTransient(() => readFile(configPath, 'utf8'));
  } catch (err) {
    // Only a missing file may be treated as "start fresh". Every other read
    // failure has to abort, because writing a fresh config over a file we
    // could not read would delete every other MCP server in it.
    if (errorCode(err) !== 'ENOENT') {
      throw new Error(
        `Cannot read ${configPath} (${errorCode(err)}): ${errorMessage(err)}\n` +
          'Fix the permissions and retry; refusing to overwrite a config that may hold other MCP servers.',
      );
    }
  }
  if (existing !== undefined) {
    try {
      config = JSON.parse(existing);
    } catch (err) {
      throw new Error(
        `Cannot parse ${configPath}: ${errorMessage(err)}\nPlease fix the JSON syntax and retry.`,
      );
    }
  }

  if (typeof config !== 'object' || config === null) config = {};
  /** @type {Record<string, unknown>} */
  const mcpServers =
    config.mcpServers && typeof config.mcpServers === 'object'
      ? /** @type {Record<string, unknown>} */ (config.mcpServers)
      : {};

  const hadLegacyKey = Boolean(mcpServers.mdr) && !mcpServers['md-redline'];
  if (hadLegacyKey) {
    mcpServers['md-redline'] = mcpServers.mdr;
    delete mcpServers.mdr;
  }

  if (mcpServers['md-redline'] && !hadLegacyKey) {
    console.log(`[Claude Desktop] md-redline already configured in ${configPath}`);
    return { ok: true, changed: false };
  }

  if (!mcpServers['md-redline']) {
    mcpServers['md-redline'] = { command: 'mdr', args: ['mcp'] };
  }
  config.mcpServers = mcpServers;

  await mkdir(dirname(configPath), { recursive: true });
  // Temp file + rename, never a bare write. This file is not ours: it holds
  // every OTHER MCP server the user has configured, and a truncated write
  // takes all of them down, not just md-redline's entry.
  await atomicWriteFile(configPath, JSON.stringify(config, null, 2) + '\n');
  console.log(
    hadLegacyKey
      ? `[Claude Desktop] Renamed legacy mdr entry to md-redline in ${configPath}`
      : `[Claude Desktop] Wrote md-redline MCP server entry to ${configPath}`,
  );
  return { ok: true, changed: true };
}

/**
 * Register md-redline with Claude Code by invoking `claude mcp add`.
 * Claude Code manages its MCP config via its CLI rather than a plain JSON
 * file, so spawning the CLI is the supported integration point.
 */
async function installForClaudeCode() {
  // Check whether the claude CLI is on PATH.
  const claudeCheck = await new Promise((resolve) => {
    const child = spawn('claude', ['--version'], { stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
  if (!claudeCheck) {
    console.log(
      '[Claude Code] claude CLI not found on PATH — skipping. Install Claude Code or run `claude mcp add md-redline mdr mcp` manually.',
    );
    return { ok: false, changed: false };
  }

  // Check whether md-redline is already registered.
  const listOutput = await new Promise((resolve) => {
    const child = spawn('claude', ['mcp', 'list', '--scope', 'user'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    child.once('error', () => resolve(''));
    child.once('exit', () => resolve(out));
  });
  if (/^\s*md-redline\b/m.test(listOutput)) {
    console.log('[Claude Code] md-redline already registered.');
    return { ok: true, changed: false };
  }

  const addResult = await new Promise((resolve) => {
    const child = spawn(
      'claude',
      ['mcp', 'add', '--scope', 'user', 'md-redline', '--', 'mdr', 'mcp'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => resolve({ ok: false, error: err.message }));
    child.once('exit', (code) =>
      resolve({
        ok: code === 0,
        error: code === 0 ? null : stderr.trim() || `exited with code ${code}`,
      }),
    );
  });

  if (!addResult.ok) {
    console.log(`[Claude Code] failed to register md-redline: ${addResult.error}`);
    return { ok: false, changed: false };
  }
  console.log('[Claude Code] Registered md-redline via `claude mcp add`.');
  return { ok: true, changed: true };
}

/**
 * @param {string} target one of 'all', 'claude-code', 'claude-desktop'. Typed
 *   as a plain string because the caller derives it from argv and has already
 *   rejected anything else.
 * @returns {Promise<void>}
 */
async function installMcpConfig(target) {
  // `changed` and `error` are each set by only one of the two shapes pushed
  // here, and the reporting below reads both across every result.
  /** @type {Array<{ name: string; ok: boolean; changed?: boolean; error?: string }>} */
  const results = [];
  if (target === 'claude-desktop' || target === 'all') {
    try {
      results.push({ name: 'Claude Desktop', ...(await installForClaudeDesktop()) });
    } catch (err) {
      results.push({
        name: 'Claude Desktop',
        ok: false,
        error: err instanceof Error ? err.message : 'unknown error',
      });
    }
  }
  if (target === 'claude-code' || target === 'all') {
    try {
      results.push({ name: 'Claude Code', ...(await installForClaudeCode()) });
    } catch (err) {
      results.push({
        name: 'Claude Code',
        ok: false,
        error: err instanceof Error ? err.message : 'unknown error',
      });
    }
  }

  // A thrown installer error was being captured here and never printed, so a
  // failed install exited 1 with nothing on stderr to say why. installForClaudeCode
  // reports its own failures and sets no `error`, so this never doubles up.
  for (const result of results) {
    if (!result.ok && result.error) console.error(`[${result.name}] ${result.error}`);
  }

  const anyChanged = results.some((r) => r.changed);
  if (anyChanged) {
    console.log('');
    console.log('Restart the affected client(s) to pick up the change.');
  }
  if (results.every((r) => !r.ok)) {
    process.exitCode = 1;
  }
}

/**
 * The concatenated stdin as a string. Resolves with '' when stdin is a TTY
 * (nothing was piped) or when nothing arrives within 2000 ms. Also stops
 * reading and unrefs stdin once it resolves, so a pipe that stays open past
 * that point does not keep the process alive waiting for more input.
 *
 * @returns {Promise<string>}
 */
function readStdin() {
  return new Promise((resolveStdin) => {
    if (process.stdin.isTTY) {
      resolveStdin('');
      return;
    }
    let data = '';
    /** @param {string} value */
    const finish = (value) => {
      clearTimeout(timer);
      process.stdin.pause();
      // unref exists on socket- and tty-backed stdin, not on the file-backed
      // stream a shell redirect from a file or /dev/null produces, where there
      // is no handle keeping the loop alive to release.
      if (typeof process.stdin.unref === 'function') process.stdin.unref();
      resolveStdin(value);
    };
    const timer = setTimeout(() => finish(''), 2000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => finish(data));
    process.stdin.on('error', () => finish(data));
  });
}

/**
 * `mdr baseline [--hook] [--agent NAME] [--no-start] [paths...]`
 *
 * Saves a copy of each markdown file as it is right now so a later review can
 * diff against it. Built to run from a PreToolUse hook: with --hook it reads
 * the hook's JSON from stdin and takes the path out of it. It keeps whatever
 * copy the server already holds, because the hook fires on every edit and the
 * copy worth keeping is the one from before the first of them. It never fails
 * the edit it runs in front of: every failure path returns quietly.
 *
 * @param {string[]} args
 */
async function runBaselineCommand(args) {
  let agent;
  let hookMode = false;
  let allowStart = true;
  const requested = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--hook') hookMode = true;
    else if (arg === '--no-start') allowStart = false;
    else if (arg === '--agent') agent = args[++i];
    else if (arg.startsWith('--agent=')) agent = arg.slice('--agent='.length);
    else if (!arg.startsWith('-')) requested.push(arg);
  }
  // The server rejects the whole capture when agentName is over 64 characters
  // (MAX_AGENT_NAME_LEN in server/routes/baselines.ts), and under a hook that
  // rejection is invisible. Trim here to match what the MCP validator does
  // (server/mcp-stdio/validate.ts) so an overlong --agent value never quietly
  // drops the capture it was meant to make.
  if (agent) agent = agent.trim().slice(0, 64);

  if (hookMode) {
    const raw = await readStdin();
    try {
      const payload = JSON.parse(raw);
      const input = (payload && payload.tool_input) || {};
      if (typeof input.file_path === 'string' && input.file_path) requested.push(input.file_path);
    } catch {
      // Not hook JSON. Nothing to capture.
    }
  }

  const paths = [
    ...new Set(requested.map((p) => resolve(expandHomePath(p))).filter(isMarkdownPath)),
  ];
  if (paths.length === 0) return;

  let port = await findServerPort();
  if (!port) {
    if (!allowStart) return;
    try {
      await ensureServerRunning();
    } catch (err) {
      console.error(`mdr baseline: ${errorMessage(err)}`);
      return;
    }
    port = await findServerPort();
    if (!port) return;
  }

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/baselines`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filePaths: paths,
        onlyIfMissing: true,
        ...(agent ? { agentName: agent } : {}),
      }),
      // The agent's edit waits on this.
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      // json() types as unknown here (no DOM lib in this project's bin
      // tsconfig), same reason getServerVersionInfo above casts its own parse.
      const body = /** @type {{ error?: string } | null} */ (await res.json().catch(() => null));
      console.error(`mdr baseline: ${body?.error ?? `HTTP ${res.status}`}`);
    }
  } catch (err) {
    console.error(`mdr baseline: ${errorMessage(err)}`);
  }
}

/**
 * `mdr sessions [--json] [--kill ID]`
 *
 * Lists the review sessions the running server considers open, or ends one.
 * Never starts a server: the question is about the one already running, and a
 * freshly booted one would always answer "none".
 *
 * @param {string[]} args
 */
async function runSessionsCommand(args) {
  let json = false;
  let kill = false;
  /** @type {string | undefined} */
  let killId;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') json = true;
    else if (arg === '--kill') {
      kill = true;
      // A following flag is not an ID: `--kill --json` must report the
      // missing ID, not try to end a session called "--json".
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('-')) killId = args[++i];
    } else if (arg.startsWith('--kill=')) {
      kill = true;
      killId = arg.slice('--kill='.length);
    } else {
      console.error(`mdr sessions: unknown argument '${arg}'`);
      console.error('Usage: mdr sessions [--json] [--kill ID]');
      process.exitCode = 1;
      return;
    }
  }
  if (kill && !killId) {
    console.error('mdr sessions: --kill needs a session ID (see `mdr sessions`)');
    process.exitCode = 1;
    return;
  }

  const port = await findServerPort();
  if (!port) {
    if (kill) {
      console.error("mdr sessions: mdr isn't running, so there is nothing to end.");
      process.exitCode = 1;
    } else if (json) {
      console.log('[]');
    } else {
      console.log("mdr isn't running, so no review sessions are open.");
    }
    return;
  }
  const base = `http://127.0.0.1:${port}`;
  // checkServer only proves /api/config answers; a server that then stalls
  // must not hang the command.
  const signal = AbortSignal.timeout(SESSIONS_REQUEST_TIMEOUT_MS);

  try {
    if (killId) {
      // The server refuses any POST that is not application/json (its CSRF
      // guard in server/index.ts), even one with no body to speak of.
      const res = await fetch(`${base}/api/review-sessions/${encodeURIComponent(killId)}/abort`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal,
      });
      if (res.ok) {
        console.log(`Ended ${killId}.`);
        return;
      }
      const body = /** @type {{ error?: string } | null} */ (await res.json().catch(() => null));
      const reason =
        res.status === 404
          ? `no session ${killId}`
          : res.status === 409
            ? `${killId} has already ended`
            : (body?.error ?? `HTTP ${res.status}`);
      console.error(`mdr sessions: ${reason}`);
      process.exitCode = 1;
      return;
    }

    const res = await fetch(`${base}/api/review-sessions`, { signal });
    if (!res.ok) {
      const body = /** @type {{ error?: string } | null} */ (await res.json().catch(() => null));
      console.error(`mdr sessions: ${body?.error ?? `HTTP ${res.status}`}`);
      process.exitCode = 1;
      return;
    }
    const body = /** @type {{ sessions?: import('./sessions.js').SessionRow[] }} */ (
      await res.json()
    );
    const sessions = body.sessions ?? [];
    if (json) console.log(JSON.stringify(sessions, null, 2));
    else console.log(formatSessions(sessions, { now: Date.now(), homeDir: resolveHomeDir() }));
  } catch (err) {
    console.error(`mdr sessions: ${errorMessage(err)}`);
    process.exitCode = 1;
  }
}

async function runMcpStdio() {
  // stdout carries the MCP protocol, and a client reads every line of it as a
  // message. Status lines from the shared startup path ("Upgrading mdr...",
  // "mdr is ready.") go to stderr instead (#134). The SDK's transport writes
  // to process.stdout directly, so it is unaffected.
  console.log = (...args) => console.error(...args);
  const distMcp = join(APP_DIR, 'dist', 'mcp-stdio.js');
  if (!isProductionMode()) {
    throw new Error(
      'mdr mcp requires the production build. Run `npm run build` first, then re-link or reinstall mdr.',
    );
  }
  try {
    statSync(distMcp);
  } catch {
    throw new Error(`mdr mcp bundle missing at ${distMcp}. Run \`npm run build\`.`);
  }

  // Refuse to start with a stale bundle. If any source file under
  // server/mcp-stdio/ is newer than the bundle, we'd silently run pre-edit
  // code (which is exactly what bit us when iterating on this tool).
  // `npm run dev` watches and rebuilds the bundle automatically, so this
  // only triggers when developing outside the dev script.
  {
    // Inline staleness check (no broad try/catch — only specific filesystem
    // race errors are swallowed). The inner `try { statSync(p) } catch` handles
    // entries that disappear between readdir and stat. The outer block lets
    // unexpected errors surface instead of being misclassified as staleness.
    const bundleStat = (() => {
      try {
        return statSync(distMcp);
      } catch {
        return null;
      }
    })();
    if (bundleStat) {
      // The MCP bundle pulls in `server/**`, modules from `src/lib/`
      // (agent-prompts, comment-parser), and `src/types.ts` (comment-parser
      // imports getEffectiveStatus). Scan all three roots so edits to any
      // compiled dependency trip the staleness check.
      //
      // Staleness is binary — the moment we find one source file newer than
      // the bundle, we know enough to throw. Don't walk the rest of the tree
      // (this runs on every `mdr mcp` startup, so the early-exit matters).
      const bundleMtime = bundleStat.mtimeMs;
      const stack = [
        join(APP_DIR, 'server'),
        join(APP_DIR, 'src', 'lib'),
        join(APP_DIR, 'src', 'types.ts'),
      ];
      let stalePath = null;
      let staleAgeSec = 0;
      outer: while (stack.length) {
        const p = stack.pop();
        if (!p) continue;
        let entryStat;
        try {
          entryStat = statSync(p);
        } catch {
          continue;
        }
        if (entryStat.isDirectory()) {
          let entries;
          try {
            entries = readdirSync(p);
          } catch {
            continue;
          }
          for (const entry of entries) stack.push(join(p, entry));
        } else if (p.endsWith('.ts')) {
          // Skip test files — they don't contribute to the bundled output,
          // so editing only a *.test.ts must not flag staleness.
          if (p.endsWith('.test.ts') || p.endsWith('.spec.ts')) continue;
          if (entryStat.mtimeMs > bundleMtime) {
            stalePath = p;
            staleAgeSec = Math.round((entryStat.mtimeMs - bundleMtime) / 1000);
            break outer;
          }
        }
      }
      if (stalePath) {
        throw new Error(
          `mdr mcp bundle is stale (${stalePath} is ${staleAgeSec}s newer than dist/mcp-stdio.js).\n` +
            `Run \`npm run build\` (or \`npm run dev\` which rebuilds on save).`,
        );
      }
    }
  }

  // Dynamic import so the SDK is only loaded when the mcp subcommand is invoked
  const mod = await import(pathToFileURL(distMcp).href);

  // MCP review flows open a ?review=<id> URL. Prefer handing the review id
  // to the desktop app via its deep link (focus-or-open) so agent-triggered
  // reviews land in the app instead of a new browser tab. Only the opaque
  // review id crosses the deep link, never the raw URL, so the scheme
  // cannot be used to navigate the app to arbitrary addresses.
  /**
   * @param {string} url
   * @returns {Promise<void>}
   */
  async function openUrlPreferringApp(url) {
    try {
      const review = new URL(url).searchParams.get('review');
      const deepLink = review ? `mdr://open?review=${encodeURIComponent(review)}` : '';
      if (deepLink && (await tryOpenInApp(deepLink, await findServerPort()))) {
        return;
      }
    } catch {
      /* malformed URL: the browser fallback below takes it */
    }
    await openInBrowser(url);
  }

  // Bin owns the baseUrl state so there's no module-level mutable in the
  // mcp-stdio module. runMcpServer reads it via getBaseUrl() on every tool
  // call, after ensureServerRunning() has had a chance to refresh it.
  let currentBaseUrl = `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;
  await mod.runMcpServer({
    getBaseUrl: () => currentBaseUrl,
    openInBrowser: openUrlPreferringApp,
    ensureServerRunning: async () => {
      await ensureServerRunning();
      currentBaseUrl = `http://127.0.0.1:${await requireAppPort()}`;
    },
  });
}

async function main() {
  if (process.argv[2] === '-h' || process.argv[2] === '--help') {
    printHelp();
    return;
  }

  if (process.argv[2] === '-v' || process.argv[2] === '--version') {
    console.log(CLI_VERSION);
    return;
  }

  if (process.argv[2] === '--stop') {
    if (!(await stopServer())) process.exitCode = 1;
    return;
  }

  if (process.argv[2] === '--restrict') {
    await enableRestrictedMode();
    return;
  }

  if (process.argv[2] === '__open') {
    // Internal, undocumented seam: launch the browser for a URL and exit
    // immediately, without booting a server. Lets the browser-open regression
    // test drive openInBrowser() in isolation — the worst case for the Windows
    // detached-teardown race — and honors MD_REDLINE_BROWSER like every other path.
    const target = process.argv[3];
    if (target) await openInBrowser(target);
    return;
  }

  if (process.argv[2] === '__first-launch') {
    // Internal, undocumented seam, same idea as __open above: print which
    // trust disclosure this invocation would print and exit, without booting a
    // server. The answer is otherwise only observable as a line or two of text
    // in the middle of a real startup, which a test cannot reach without
    // spawning the whole app.
    console.log(await trustDisclosureState());
    return;
  }

  if (process.argv[2] === '__port') {
    // Internal, undocumented seam, same idea as __open above: print the API port
    // this CLI resolved and exit, without booting or contacting anything. The port
    // is otherwise unobservable from outside, because it only seeds the fallback
    // scan inside findServerPort, and the one command that would reveal it
    // (--stop) kills whatever it finds. Lets a test prove the CLI, the server and
    // vite.config all answer with the same port for the same environment.
    console.log(DEFAULT_SERVER_PORT);
    return;
  }

  if (process.argv[2] === '__find-server') {
    // Internal, undocumented seam, same idea as __open above: print which
    // running server this invocation would act on, and touch nothing. Every
    // command that picks a server picks it here, and the choice is otherwise
    // observable only through what the command then does to it: --stop kills
    // it, and everything else opens a browser at it. Neither is something a
    // test can do to a developer's machine.
    console.log((await findServerPort()) ?? 'none');
    return;
  }

  if (process.argv[2] === '__find-client') {
    // The same kind of seam for the dev client: which one this invocation
    // would open or stop for a given API port (#58).
    console.log((await findClientPort(Number(process.argv[3]))) ?? 'none');
    return;
  }

  if (process.argv[2] === 'baseline') {
    await runBaselineCommand(process.argv.slice(3));
    return;
  }

  if (process.argv[2] === 'sessions') {
    await runSessionsCommand(process.argv.slice(3));
    return;
  }

  if (process.argv[2] === 'mcp') {
    if (process.argv[3] === 'install') {
      // mdr mcp install              → both Claude Code and Claude Desktop
      // mdr mcp install --claude-code → just Claude Code (via `claude mcp add`)
      // mdr mcp install --claude-desktop → just Claude Desktop (JSON config)
      const flag = process.argv[4];
      let target = 'all';
      if (flag === '--claude-code') target = 'claude-code';
      else if (flag === '--claude-desktop') target = 'claude-desktop';
      else if (flag && flag.startsWith('-')) {
        console.error(`Unknown flag for 'mcp install': ${flag}`);
        console.error('Supported: --claude-code, --claude-desktop, or omit to install both.');
        process.exitCode = 1;
        return;
      }
      await installMcpConfig(target);
      return;
    }
    try {
      await runMcpStdio();
    } catch (error) {
      console.error(`mdr mcp failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      process.exitCode = 1;
    }
    return;
  }

  try {
    const { noOpen, forceBrowser, positional, unknownOption } = parseCliArgs(process.argv.slice(2));
    if (unknownOption) {
      console.error(`Unknown or misplaced option: ${unknownOption}`);
      console.error("Run 'mdr --help' for usage. Use '--' before filenames starting with '-'.");
      process.exitCode = 1;
      return;
    }
    const { file, dir } = await resolveTarget(positional);
    // Pass the parsed target down: a freshly-spawned server seeds its
    // allowed roots from this, and /api/grant-access refuses paths outside
    // existing roots, so reading raw argv here would silently drop the
    // target whenever a flag precedes it.
    let versionInfo = await ensureServerRunning(file || dir);

    // Grant the server access to the target path before opening in browser
    const targetPath = file || dir;
    if (targetPath) {
      const serverPort = await findServerPort();
      if (serverPort) {
        try {
          const grantRes = await fetch(`http://127.0.0.1:${serverPort}/api/grant-access`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: targetPath }),
            signal: AbortSignal.timeout(2_000),
          });
          if (!grantRes.ok) {
            console.error(
              `Warning: server refused access to ${targetPath} (HTTP ${grantRes.status}); it may open as access denied.`,
            );
          }
        } catch {
          /* server will enforce its own checks */
        }
      }
    }

    const url = await buildUrl(file, dir);

    if (noOpen) {
      console.log(`mdr is running: ${url}`);
      return;
    }

    // The app takes the open when it is installed; the update notice below
    // still runs either way.
    if (!forceBrowser && (await tryOpenInApp(buildDeepLink(file, dir), await findServerPort()))) {
      console.log(`Opened in mdr: ${url}`);
    } else {
      try {
        await openInBrowser(url);
        console.log(`Opened in browser: ${url}`);
      } catch {
        console.log(`Open in your browser: ${url}`);
      }
    }

    if (!versionInfo) {
      const serverPort = await findServerPort();
      if (serverPort) versionInfo = await getServerVersionInfo(serverPort);
    }
    if (versionInfo?.updateCheckPending) {
      const serverPort = await findServerPort();
      if (serverPort) versionInfo = await waitForUpdateCheck(serverPort, versionInfo);
    }
    if (versionInfo?.latest && isNewerVersion(versionInfo.latest, CLI_VERSION)) {
      console.log(
        `Update available: ${CLI_VERSION} -> ${versionInfo.latest}. Run: npm install -g md-redline@latest`,
      );
    }
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  }
}

// Holds the process open until main() is done. A request to a program that drops
// the connection at once can leave nothing else that does (seen on Windows; the
// timer behind AbortSignal.timeout does not count), and `mdr` then ended in the
// middle of its wait, having done nothing and with no word why.
const untilDone = setInterval(() => {}, 1_000);
try {
  await main();
} finally {
  clearInterval(untilDone);
}
