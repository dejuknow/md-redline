import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { serve } from '@hono/node-server';
import { readFile, readdir, stat, lstat, realpath, open, unlink } from 'fs/promises';
import { ensureMtimeMoved } from './mtime-step';
import { promises as fsPromises } from 'fs';
import { statSync, realpathSync, readFileSync, unlinkSync } from 'fs';
import { join, extname, resolve, dirname, basename, isAbsolute } from 'path';
import { platform, tmpdir } from 'os';
import { execFile } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { createRequire } from 'module';
import { readPreferences, writePreferences } from './preferences';
import { createTrustedFolders, MAX_TRUSTED_FOLDERS } from './trusted-folders';
import { atomicWriteFile } from './fs-retry';
import {
  createTurns,
  endless,
  DriveError,
  NoAnswerError,
  patienceOf,
  settledWithin,
  type Patience,
} from './slow-drives';
import { createVersionClock, revOf, VersionConflict } from './file-version';
import { followFile, type FollowedFile, type WatchLogEntry } from './file-watch';
import { createStampReader, folderStamp, listingStamp } from './folder-stamp';
import { injectSvgDimensions } from './svg-dimensions';
import {
  newlyResolved,
  ReviewSessionStore,
  type PendingAsk,
  type PersistedStoreState,
} from './review-sessions';
import {
  deliverInlineAskReplies,
  isFollowUp,
  registerReviewSessionRoutes,
  endedQuestionsOf,
  endQuestionMarker,
  releaseAskMarkers,
} from './routes/review-sessions';
import { reconcileRestoredSends, registerFocusRoutes } from './routes/focus';
import { BaselineStore } from './baselines';
import { registerBaselineRoutes } from './routes/baselines';
import { PathMissingError } from './path-missing';
import { registerCommentDraftRoutes } from './routes/comment-drafts';
import { registerFavoriteFileRoutes } from './routes/favorite-files';
import {
  FileActionTracker,
  registerFileActionRoutes,
  type FileActionDeps,
} from './routes/file-actions';
import { trashFile } from './trash';
import { trashNameFor } from '../src/lib/trash-name';
import { windowsExplorer, windowsPowerShell, windowsPowerShellEnv } from './windows-programs';
import { createDocumentLock } from './document-lock';
import { fileLockKey } from './file-lock-key';
import {
  baselinesDirPath,
  createBaselinePersister,
  loadPersistedBaselines,
  type BaselinePersister,
} from './baseline-persistence';
import { DEFAULT_ENABLE_RESOLVE } from '../src/lib/settings';
import { parseComments, transformCommentMarkers } from '../src/lib/comment-parser';
import { isMarkdownExtension } from '../src/lib/markdown-path';
import type { MdComment } from '../src/types';
import { resolveApiPort, resolveHomeDir, resolveStrictApiPort, resolveVitePort } from './env';
import { createUpdateChecker, isUpdateCheckDisabled } from './update-check';
import {
  cleanStaleTempFiles,
  createSessionSaver,
  holdRequestsUntilOpen,
  loadPersistedState,
  sessionsOpenElsewhere,
  sessionsFilePath,
  startPeriodicSave,
} from './session-persistence';

const require = createRequire(import.meta.url);
const { version: APP_VERSION, name: PACKAGE_NAME } = require('../package.json') as {
  version: string;
  name: string;
};

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
};
const IMAGE_EXTENSIONS = new Set(Object.keys(IMAGE_MIME_TYPES));

export interface CreateAppOptions {
  cwd?: string;
  execFileImpl?: typeof execFile;
  homeDir?: string;
  initialArg?: string;
  platformName?: NodeJS.Platform;
  staticDir?: string;
  defaultTrustHome?: boolean;
  /** Take in what another server of this user does to the trusted folders. */
  followTrustedFolders?: boolean;
  /** Whether the folder the server starts in is trusted. Default true: `mdr`
   * run from a project folder trusts that folder. The desktop app turns it
   * off (MD_REDLINE_INTERNAL_NO_CWD_TRUST=1), because it starts the server
   * from the home folder, which the user never chose; trusting it would undo
   * restricted mode (#239). The home folder is still trusted when the
   * persisted roots say so, as they do by default. */
  trustCwd?: boolean;
  /** Injected by the boot path; returns the latest published version when it
   * is strictly newer than APP_VERSION, else null. Absent in tests and when
   * the update check is disabled. */
  getLatestVersion?: () => string | null;
  /** Whether the asynchronous update check has not settled yet. */
  isUpdateCheckPending?: () => boolean;
  /** Extra hostnames accepted by the Host-header allowlist, for fronting the
   * loopback-bound server with a trusted reverse proxy (`tailscale serve`,
   * nginx, Caddy). Defaults to the comma-separated MD_REDLINE_ALLOWED_HOSTS env var.
   * Entries are normalized like the Host header itself, so a port, a bracketed
   * IPv6 literal, or a trailing dot on an entry is fine.
   *
   * Loopback names are always allowed, and the DNS-rebinding defense is
   * preserved because an attacker's rebinding domain never matches an
   * explicitly listed hostname. Setting this does NOT change the bind address.
   *
   * SECURITY: this server has no authentication of any kind. Setting this moves
   * the trust boundary from "this machine" to "anything that can reach the
   * proxy", which then has unauthenticated read/write over every markdown file
   * under the trusted roots and can trigger native dialogs on the host. Put
   * authentication in front of it yourself. See "Reaching md-redline from another
   * device" in docs/guide.md. */
  allowedHosts?: string[];
  /** Test seam: the largest file the server reads, and the largest a critique deck may leave. */
  maxFileBytes?: number;
  /** Test hook (e2e): Move to Trash renames files into this folder instead of
   * the OS Trash. Set from MD_REDLINE_INTERNAL_TEST_TRASH_DIR in the boot path
   * only. */
  testTrashDir?: string;
  /** Test seams for the file-action routes. */
  fileActionSeams?: Partial<Pick<FileActionDeps, 'trash' | 'linkImpl'>>;
}

function canonicalize(p: string): string {
  try {
    // As every request is resolved: the JS one keeps a Windows short name.
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

// OS housekeeping files that are never worth listing in the explorer.
const OS_JUNK_FILES = new Set(['desktop.ini', 'thumbs.db']);

function isMdFile(resolved: string): boolean {
  return isMarkdownExtension(extname(resolved));
}

function expandHomePath(inputPath: string, homeDir: string): string {
  if (inputPath === '~') return homeDir;
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Reduce a Host header value, or an allowlist entry, to a bare comparable
 * hostname: strip an optional port, unwrap a bracketed IPv6 literal, drop the
 * trailing dot of an absolute FQDN, and lowercase.
 *
 * Both sides of the Host allowlist check go through this, which is the point.
 * The loopback names used to be compared case-sensitively against a value that
 * kept its original case, so `Host: LOCALHOST` was rejected; and allowlist
 * entries were only trimmed and lowercased, so an entry copied verbatim out of
 * a proxy config (`mac.tail1234.ts.net:8443`) silently never matched. Running
 * both through one function is what makes the comparison actually uniform.
 */
export function normalizeHostname(value: string): string {
  // Accept a whole URL, because that is what an operator has in hand: the
  // browser address bar and `tailscale serve status` both give you
  // `https://mac.tail1234.ts.net/`. Strip the scheme, then everything from the
  // first path, query or fragment delimiter, so the trailing slash does not
  // survive into the comparison and silently never match.
  //
  // Truncating at `/` is safe on the Host-header side too. This check exists
  // only to stop browser-driven DNS rebinding, and a browser builds Host from
  // the URL authority, which cannot contain a path. A non-browser client could
  // send anything, but it could equally send `Host: localhost`, so there is
  // nothing here for it to bypass.
  let host = value
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^\/\//, '');
  // Cut the path, query and fragment before anything else, so an `@` or `:`
  // appearing later in a URL cannot be mistaken for userinfo or a port.
  host = host.split(/[/?#]/)[0];
  // Drop userinfo. `user:pass@host` is a legal authority, and without this a
  // pasted credentialed URL allowlists the username instead of the host, which
  // fails in both directions at once. Browsers already strip userinfo before
  // building the Host header, so doing the same here just matches them.
  const at = host.lastIndexOf('@');
  if (at !== -1) host = host.slice(at + 1);
  if (host.startsWith('[')) {
    // Bracketed IPv6 literal, e.g. `[::1]:3001`.
    const close = host.indexOf(']');
    host = close === -1 ? host.slice(1) : host.slice(1, close);
  } else {
    host = host.split(':')[0];
  }
  return host.replace(/\.+$/, '').toLowerCase();
}

function sseFrame(event: string, data: string): Uint8Array {
  const lines = data.split('\n');
  const frame = `event: ${event}\n${lines.map((l) => `data: ${l}`).join('\n')}\n\n`;
  return sseEncoder.encode(frame);
}

const sseEncoder = new TextEncoder();

// The client tells a refused folder by the words before the colon.
const OUTSIDE_TRUSTED = 'Access denied: path outside allowed directories';

/** A path in no trusted folder, and what it leads to on disk. */
class OutsideTrustedError extends Error {
  readonly realPath: string;
  constructor(realPath: string) {
    super(OUTSIDE_TRUSTED);
    this.realPath = realPath;
  }
}

/** Why a watch stream cannot follow a path, as the answer to a request for it alone. */
class NotFollowed extends Error {
  readonly status: 400 | 404;
  constructor(message: string, status: 400 | 404) {
    super(message);
    this.status = status;
  }
}

/** Tells a watch stream that a file of it is in no trusted folder. */
const refusedFrame = (path: string) =>
  sseFrame('error', JSON.stringify({ path, reason: 'access_denied' }));
const TRUSTED_FULL =
  `md-redline already trusts ${MAX_TRUSTED_FOLDERS} folders. ` +
  'Remove one in Settings to add another.';
const ALLOW_FOLDER_TITLE = 'Allow md-redline to access this folder';
const OPEN_FOLDER_TITLE = 'Choose a folder to show in md-redline';

// A picker prints the path plus one record terminator. Strip only that, never
// the spaces that can be part of a real folder or file name.
function stripPickerTerminator(stdout: string): string {
  return stdout.replace(/\r?\n$/, '');
}

// Windows PowerShell prints to a pipe in the console's legacy code page (437 on
// a US install), which turns a picked "café" or "日本" folder into "caf�" and
// "??" once Node reads it as UTF-8. Both Windows pickers start with this line
// so the path comes back as UTF-8. The try keeps the old output if there is no
// console to set.
const PS_UTF8_OUTPUT =
  'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; ';

// A Windows picker is a child of the background server, and Windows only lets
// the app the reader last used take the focus, so a plain ShowDialog() opens
// behind the browser or desktop window. Both pickers open over an invisible
// 1x1 owner window instead: the script joins the input queue of the window in
// front (unless that window is hung), brings the owner forward, then shows the
// dialog on it, so it comes up in front with focus. If Windows still refuses
// (an elevated app in front), the owner turns topmost so the dialog is at least
// visible; if building the owner fails at all, it is closed and the dialog
// opens unowned as before.
const WIN_PICKER_FOCUS_TYPE = `using System; using System.Runtime.InteropServices; public static class MdrPickerFocus { [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr p); [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId(); [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach); [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h); [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h); public static bool Bring(IntPtr h) { IntPtr fg = GetForegroundWindow(); uint front = GetWindowThreadProcessId(fg, IntPtr.Zero); uint me = GetCurrentThreadId(); if (front == 0 || front == me || IsHungAppWindow(fg)) return SetForegroundWindow(h); AttachThreadInput(me, front, true); try { BringWindowToTop(h); return SetForegroundWindow(h); } finally { AttachThreadInput(me, front, false); } } }`;
const WIN_PICKER_OWNER = `Add-Type -AssemblyName System.Windows.Forms; $owner = $null; try { Add-Type -TypeDefinition '${WIN_PICKER_FOCUS_TYPE}'; $owner = New-Object System.Windows.Forms.Form -Property @{ ShowInTaskbar = $false; FormBorderStyle = 'None'; Opacity = 0; StartPosition = 'CenterScreen'; Width = 1; Height = 1 }; $owner.Show(); if (-not [MdrPickerFocus]::Bring($owner.Handle)) { $owner.TopMost = $true } } catch { if ($owner) { $owner.Close() }; $owner = $null }; `;

// The macOS picker, as JavaScript for Automation. osascript is a background
// process, so a plain `choose file` opens behind the app that asked for it and
// the reader has to click it before it takes keys; it activates itself first
// so the dialog comes up in front with focus. `activateIgnoringOtherApps` is
// deprecated since macOS 14 but still the call that works from a background
// process (cooperative `activate` leaves the dialog behind). The kind, prompt
// and start folder arrive as argv, never as script source, so no path can
// change what runs. A cancel exits non-zero with -128 (see isMacPickerCancel).
const MAC_PICKER_SCRIPT = `ObjC.import('AppKit');
function run(argv) {
  const [kind, prompt, defaultPath] = argv;
  const ns = $.NSApplication.sharedApplication;
  ns.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  ns.activateIgnoringOtherApps(true);
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const opts = { withPrompt: prompt };
  if (defaultPath) opts.defaultLocation = Path(defaultPath);
  if (kind === 'folder') return app.chooseFolder(opts).toString();
  opts.ofType = ['md', 'markdown', 'public.plain-text'];
  return app.chooseFile(opts).toString();
}`;

function macPickerArgs(kind: 'file' | 'folder', prompt: string, defaultPath: string): string[] {
  return ['-l', 'JavaScript', '-e', MAC_PICKER_SCRIPT, kind, prompt, defaultPath];
}

/** Whether a failed macOS picker run was the reader pressing Cancel (-128),
 *  as opposed to the script failing, which must show as an error. */
function isMacPickerCancel(err: unknown): boolean {
  const stderr = (err as { pickerStderr?: unknown } | null)?.pickerStderr;
  return (
    typeof stderr === 'string' && (stderr.includes('-128') || stderr.includes('User canceled'))
  );
}
// Hard cap on file sizes the server is willing to load fully into memory.
// Markdown files in real review workflows are far below this; the cap
// exists to keep a runaway file (gigabyte log accidentally renamed to .md,
// adversarial trusted-root content) from OOMing the server on /api/file
// or repeated watcher reads.
const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** How many times a server rewrite (transformFile) is worked out again when the file changed under it. */
const TRANSFORM_ATTEMPTS = 3;
// How long the watcher waits to read a file again after a write landed during
// its read. The same pause as followFile's debounce.
const UNSETTLED_REREAD_MS = 150;
// How often a watch stream looks for a file it lost (deleted, or its folder
// removed) to come back.
const REWATCH_POLL_MS = 1000;
// The most folders one request asks the stamps of, and how long it waits for
// them (see /api/browse/stamps).
const MAX_STAMPED_DIRS = 500;
const STAMP_WAIT_MS = 300;
// Coming back from a restart, the saved reviews' files are looked up on disk,
// and one can be on a drive that is asleep or gone (#559). How long the server
// waits for them before it answers everything that is not about a review.
const OPEN_WITHOUT_REVIEWS_MS = 1000;
// How long the reviews go on waiting for such drives, and how much longer for all
// that is asked after that. A file with no answer counts as not there, like one on
// a volume not mounted yet. An agent's poll waits this long on top of its own 90
// seconds, and some hosts end a call at two minutes.
const DRIVE_PATIENCE_MS = 25_000;
const DRIVE_LATE_MS = 1000;
// How long a save waits for another file, which says whether the answers in this one
// complete what an agent asked.
const waitForOtherFile = patienceOf(() => 300);
// How many paths are looked up at once (see createTurns).
const LOOKUPS_AT_ONCE = 3;

export function createAppFull(options: CreateAppOptions = {}) {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const homeDir = options.homeDir ?? resolveHomeDir();
  const initialArgRaw = options.initialArg ?? process.argv[2] ?? '';
  const initialArg = initialArgRaw ? resolve(cwd, initialArgRaw) : '';
  const platformName = options.platformName ?? platform();
  const execFileImpl = options.execFileImpl ?? execFile;
  const getLatestVersion = options.getLatestVersion;
  const isUpdateCheckPending = options.isUpdateCheckPending;
  const caseInsensitivePaths = platformName === 'win32';
  // Every per-file lock and file-action mark is keyed through this. See
  // fileLockKey: on macOS and Windows two spellings of one name share a key.
  const lockKey = (p: string) => fileLockKey(p, platformName);
  const documentLock = createDocumentLock(homeDir);
  const rawAllowedHosts =
    options.allowedHosts ?? (process.env.MD_REDLINE_ALLOWED_HOSTS ?? '').split(',');
  const extraAllowedHosts = rawAllowedHosts.map(normalizeHostname).filter(Boolean);
  // An entry that normalizes to nothing would otherwise vanish in silence, and
  // the symptom (every proxied request 400s) points nowhere near the typo.
  for (const entry of rawAllowedHosts) {
    if (entry.trim() && !normalizeHostname(entry)) {
      console.warn(`[md-redline] ignoring unparseable allowed host: ${JSON.stringify(entry)}`);
    }
  }

  const app = new Hono();
  // Allow CORS only from Vite dev server ports (default 5188-5197, or custom via env)
  const viteBasePort = resolveVitePort();
  const allowedPorts = new Set<number>();
  for (let p = viteBasePort; p < viteBasePort + 10; p++) allowedPorts.add(p);
  // Also allow the default range if a custom port is configured
  if (viteBasePort !== 5188) {
    for (let p = 5188; p < 5198; p++) allowedPorts.add(p);
  }
  app.use(
    '*',
    cors({
      origin: (origin) => {
        if (!origin) return `http://localhost:${viteBasePort}`;
        try {
          const url = new URL(origin);
          if (
            (url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
            url.port !== '' &&
            allowedPorts.has(Number(url.port))
          ) {
            return origin;
          }
        } catch {
          /* invalid origin */
        }
        return null;
      },
    }),
  );
  app.use('*', bodyLimit({ maxSize: 10 * 1024 * 1024 }));
  // Host header allowlist — closes DNS rebinding. The server only binds to
  // 127.0.0.1, so any request reaching us either came from a localhost-
  // bound caller (curl, Vite proxy, the SPA itself) OR from a browser whose
  // DNS resolver returned 127.0.0.1 for an attacker-controlled hostname.
  // The CORS allowlist blocks cross-origin JS reads but does NOT prevent
  // simple GETs from triggering server side effects, and does NOT prevent
  // a rebinding attack where the attacker site IS the active origin.
  // Verifying the Host header is loopback closes that gap.
  app.use('*', async (c, next) => {
    const host = c.req.header('host');
    // A missing Host header can only come from an internal in-process
    // caller (test harness, programmatic app.fetch) — never from a real
    // browser, which always sets Host. Allow it through. The threat model
    // here is browser-driven DNS rebinding; an in-process caller already
    // has full code execution and there's nothing to defend against.
    // Note the `!== undefined`: a header that is present but EMPTY must still
    // be checked (and will fail closed), where a truthy test would skip the
    // allowlist entirely. Only a genuinely absent Host takes the exemption.
    if (host !== undefined) {
      const hostname = normalizeHostname(host);
      if (
        hostname !== 'localhost' &&
        hostname !== '127.0.0.1' &&
        hostname !== '::1' &&
        !extraAllowedHosts.includes(hostname)
      ) {
        return c.json({ error: 'Invalid Host header' }, 400);
      }
    }
    await next();
  });
  // Reject cross-site API requests using the browser's own Fetch Metadata.
  // Defence in depth only, and deliberately shallow: it rejects what a browser
  // itself labels cross-site, which costs nothing and catches casual embedding.
  //
  // It is NOT what protects the state-changing routes. This check fails open
  // when the headers are absent, and the clients that send nothing include curl,
  // the CLI, the MCP server, and Safari before 16.4. Anything that actually
  // mutates state is a POST guarded by the application/json requirement below,
  // which a cross-site page cannot satisfy without a preflight. Do not add route
  // exceptions here or push more of the security burden onto it; make the route
  // a POST instead.
  //
  // Scoped to /api/* so a cross-site link to the app itself still opens. The
  // Vite dev proxy forwards the browser's own value.
  app.use('/api/*', async (c, next) => {
    const site = c.req.header('sec-fetch-site');
    if (site && site !== 'same-origin' && site !== 'none') {
      return c.json({ error: 'Cross-site requests are not allowed' }, 403);
    }
    await next();
  });
  // Enforce application/json Content-Type on POST/PUT to block CSRF via text/plain forms
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' || c.req.method === 'PUT') {
      const ct = c.req.header('content-type') ?? '';
      if (!ct.includes('application/json')) {
        return c.json({ error: 'Content-Type must be application/json' }, 415);
      }
    }
    await next();
  });

  let initialFile = '';
  let initialDir = '';
  try {
    const argStat = initialArg ? statSync(initialArg) : null;
    if (argStat?.isDirectory()) {
      initialDir = initialArg;
    } else if (initialArg) {
      initialFile = initialArg;
    }
  } catch {
    if (initialArg) initialFile = initialArg;
  }

  const startFolders = options.trustCwd === false ? [] : [canonicalize(cwd)];
  // When opening a single file, grant access to its parent directory so
  // the user can navigate to sibling files via the explorer.
  if (initialFile) startFolders.push(canonicalize(dirname(initialFile)));
  if (initialDir) startFolders.push(canonicalize(initialDir));

  const trustedFolders = createTrustedFolders({
    homeDir,
    startFolders,
    trustHome: options.defaultTrustHome === true,
    caseInsensitive: caseInsensitivePaths,
    // A file in a folder no longer allowed is not followed any further, and the
    // pages that have it open are told so: the folder may have been removed in
    // another window. Their streams stay open, and follow the file again once it
    // is allowed (see rewatchers).
    onChange: () => {
      for (const [path, entry] of [...fileWatchers]) {
        if (trustedFolders.isAllowed(path)) continue;
        for (const client of entry.clients) client.write(refusedFrame(path)).catch(() => {});
        entry.cleanup();
      }
    },
  });
  const { isAllowed } = trustedFolders;
  if (options.followTrustedFolders) trustedFolders.follow();

  /**
   * For work already past its own check: a folder can be removed while it waits
   * for its turn or for the disk. Right before the file is replaced, and before
   * its text is given out.
   */
  function assertAllowed(realPath: string): void {
    if (!isAllowed(realPath)) throw new OutsideTrustedError(realPath);
  }

  /**
   * Where a path that does not exist would be, in canonical form: the deepest
   * folder above it that does exist, resolved through any symlink or alias
   * (`/tmp` for `/private/tmp`, another letter case), with the missing names
   * after it. Null unless every missing name is plainly absent: a permission
   * error, or a name that exists but does not resolve (a dangling symlink,
   * which points who knows where), says nothing about where the path is.
   */
  async function canonicalMissingPath(path: string): Promise<string | null> {
    const missing: string[] = [];
    let at = path;
    for (;;) {
      try {
        return join(await realpath(at), ...missing);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
      try {
        await lstat(at);
        return null; // there, but it does not resolve: a dangling link
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
      const up = dirname(at);
      if (up === at) return null;
      missing.unshift(basename(at));
      at = up;
    }
  }

  /** Every request that names a path comes through here first, so a drive that does
   *  not answer is found out one call at a time. */
  const inTurn = createTurns(LOOKUPS_AT_ONCE);

  async function resolveAndValidate(inputPath: string, signal?: AbortSignal): Promise<string> {
    const resolved = resolve(cwd, expandHomePath(inputPath, homeDir));
    return inTurn(resolved, () => validate(resolved), signal);
  }

  async function validate(resolved: string): Promise<string> {
    let real: string;
    try {
      real = await realpath(resolved);
    } catch (err) {
      // File may not exist yet — resolve via its parent
      const parent = dirname(resolved);
      try {
        const realParent = await realpath(parent);
        real = join(realParent, basename(resolved));
      } catch (parentErr) {
        // Allowed by its name, which is all there is to go by while its drive
        // fails: refused, it would ask the reader to allow a folder they have
        // allowed (#581). Nothing is read or written on the strength of it.
        const drive = DriveError.from(parentErr) ?? DriveError.from(err);
        if (drive && isAllowed(resolved)) throw Object.assign(drive, { path: resolved });
        // Parent doesn't exist either — cannot safely validate the path.
        // When the folders really are gone and the deepest one left is
        // inside an allowed root (a deleted folder, a removed worktree), the
        // path is simply missing: say so, since refusing it sent the reader
        // to an Allow card no grant could satisfy. Anything else (a folder
        // that resolves outside the roots, a permission error, a dangling
        // symlink) stays refused as before.
        const missingAt = await canonicalMissingPath(resolved);
        if (missingAt !== null && isAllowed(missingAt)) {
          throw new PathMissingError(resolved, missingAt);
        }
        throw new Error('Access denied: cannot resolve path');
      }
      // Its folder is there, but where the file itself leads is not known.
      const drive = DriveError.from(err);
      if (drive && isAllowed(real)) throw Object.assign(drive, { path: real });
    }
    if (!isAllowed(real)) {
      // The 'Access denied' prefix is part of the client contract: the
      // frontend's isAccessDeniedError helper (src/hooks/useTabs.ts) keys
      // off it to render the trust button. Don't change without updating
      // both call sites.
      throw new OutsideTrustedError(real);
    }
    return real;
  }

  /**
   * The roots check for a file a review session holds, rather than one a
   * request names. A session's files were checked when they joined it, but
   * the trusted folders can be narrower now: a session restored after a
   * restart can still name a file this server no longer trusts (#255). Every
   * read or write a session drives goes through this first, the same check
   * /api/file applies, and does its I/O on the real path that check
   * returns, as /api/file does. Throws the same 'Access denied' error.
   */
  async function checkSessionFile(path: string): Promise<string> {
    return resolveAndValidate(path);
  }

  async function readSessionFile(path: string): Promise<string> {
    const real = await checkSessionFile(path);
    const text = await fsPromises.readFile(real, 'utf8');
    assertAllowed(real);
    return text;
  }

  const writeLocks = new Map<string, Promise<void>>();
  // See createVersionClock. Stamps are taken inside the file's lock.
  const versionClock = createVersionClock();
  type WatchEntry = {
    followed: FollowedFile;
    clients: Set<WritableStreamDefaultWriter>;
    cleanup: () => void;
    /**
     * Run the broadcast pipeline (read file, push SSE frames) once.
     * Called from the real watcher event listener and from
     * `notifyFileChanged` after agent writes. The `internal` flag
     * suppresses the [EXTERNAL CHANGE] warn log when the broadcast was
     * triggered by an internal write the server initiated itself.
     */
    broadcast: (opts?: { internal?: boolean }) => Promise<void>;
    /**
     * A read or save handed a tab a version of the file (its text, or that it
     * is gone), so the next frame goes out even if it repeats the last one.
     */
    noteServed: (content?: string) => void;
  };
  const fileWatchers = new Map<string, WatchEntry>();

  // The last few hundred watcher events, for diagnosing a tab that missed an
  // external change (GET /api/diagnostics/watch). Paths and counts only,
  // never file content. In memory: the server's output is discarded when the
  // CLI or the desktop app starts it, so a log line would be lost.
  const WATCH_LOG_LIMIT = 500;
  const watchLog: WatchLogEntry[] = [];
  const logWatch = (entry: WatchLogEntry) => {
    watchLog.push(entry);
    if (watchLog.length > WATCH_LOG_LIMIT) watchLog.splice(0, watchLog.length - WATCH_LOG_LIMIT);
  };
  const noteWatch = (path: string, kind: string, detail?: string) =>
    logWatch({ t: Date.now(), path, kind, ...(detail ? { detail } : {}) });

  const reviewSessions = new ReviewSessionStore();
  const baselines = new BaselineStore();
  // Files a rename or Move to Trash is working on (a rename's old and new
  // name both). Review admission refuses them, and any path an action started
  // on while it was checking, so a review is never opened on a file
  // mid-action.
  const fileActions = new FileActionTracker(lockKey);

  // A session can end while asks are still open (heartbeat sweep, abort,
  // finish). Plain asks are throwaway questions, so their markers go, except
  // those the reader has answered (#572). A focus deck is not: its markers
  // carry the agent's decision spec and the user's verdicts, which are the
  // user's own work. Deleting those on an abort would silently eat answers
  // the user typed, so a deck gets the same treatment as the Done path: keep
  // the markers, drop the pending flag. A question asked on an existing
  // thread is not the asker's marker either: the thread stays, only its
  // flags go.
  reviewSessions.setOnSessionAborted((_sessionId, asks) => {
    const plain = asks.filter((a) => a.kind !== 'focus');
    if (plain.some((a) => a.questions.some((q) => !isFollowUp(q)))) {
      void cleanupAgentMarkers(plain).catch((err) => {
        console.warn('[review-session] agent marker cleanup failed:', err);
      });
    }
    const kept = asks
      .map((a) =>
        a.kind === 'focus' ? a : { ...a, questions: a.questions.filter((q) => isFollowUp(q)) },
      )
      .filter((a) => a.questions.length > 0);
    if (kept.length > 0) releaseMarkers(kept);
  });

  // On the Done-without-reply path, preserve the markers but clear the
  // pending flags so the on-disk JSON accurately reflects "asked, closed
  // without reply" rather than "still pending."
  reviewSessions.setOnAsksClosedOnDone((_sessionId, asks) => {
    releaseMarkers(asks);
  });

  /**
   * Take the pending flags off the markers of the given asks, leaving the
   * markers (and any replies or verdicts on them) in place. Used by both
   * ask-closing paths that preserve the record: Done-without-reply, and a
   * focus deck or a question on an existing thread whose session ended.
   */
  function releaseMarkers(asks: PendingAsk[]): void {
    void releaseAskMarkers({ reviewSessions, transformFile, notifyFileChanged }, asks);
  }

  async function cleanupAgentMarkers(asks: PendingAsk[]): Promise<void> {
    // commentId -> the session of the ask that ended.
    const byFile = new Map<string, Map<string, string>>();
    for (const ask of asks) {
      for (const q of ask.questions) {
        // Never the thread a question was asked on.
        if (isFollowUp(q)) continue;
        const ids = byFile.get(q.filePath) ?? new Map<string, string>();
        ids.set(q.commentId, ask.sessionId);
        byFile.set(q.filePath, ids);
      }
    }
    for (const [filePath, commentIds] of byFile) {
      try {
        const { original, updated } = await transformFile(filePath, (current) =>
          transformCommentMarkers(current, (cm) => {
            // This runs after the ask ended, so another session may have asked on
            // the marker since. Leave one another live question holds, or one whose
            // session is no longer the ended ask's.
            const ours = cm?.id && cm.sessionId && commentIds.get(cm.id) === cm.sessionId;
            if (!ours || reviewSessions.isThreadAsked(filePath, cm.id)) return { type: 'keep' };
            return endQuestionMarker(cm);
          }),
        );
        if (updated !== null && updated !== original) notifyFileChanged(filePath);
      } catch (err) {
        // Log the path + error code so a stale-marker bug has a trail.
        const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'unknown';
        console.warn(
          `[review-session] agent marker cleanup failed for ${filePath} (${code}):`,
          err,
        );
      }
    }
  }

  reviewSessions.startSweep(10_000);

  /**
   * Settles once the reviews saved before a restart are back; null when there
   * is nothing to wait for. Until then nobody may take the store at its word:
   * requests about reviews wait (see the middleware before their routes), and
   * what else the store is told or asked waits here.
   */
  let reviewsComingBack: Promise<void> | null = null;
  /** What the reader saved meanwhile, by file: its text as last saved. */
  const savedMeanwhile = new Map<string, string>();
  /** While the store is still empty: the files of the open reviews it will
   *  hold, by lockKey, and the reader's edits it has not been told of. */
  let beforeRestore: {
    files: ReadonlySet<string>;
    edits: { path: string; from: string | null; to: string; resolves: boolean }[];
  } | null = null;
  /** The files, by lockKey, that say whether a deck's send the restart cut
   *  short had been written, and must not be written before they are read. */
  let sendsToSettle: ReadonlySet<string> = new Set();
  /** For those of them read later than the reviews came back, when they are. */
  const settledLate = new Map<string, Promise<unknown>>();

  /** Has everything about reviews wait for `back`, and returns when it is over. */
  function holdReviewsUntil(back: Promise<void>): Promise<void> {
    const over = back
      .catch(() => {})
      .then(async () => {
        reviewsComingBack = null;
        const saves = new Map(savedMeanwhile);
        savedMeanwhile.clear();
        // Before any request that waited: a Release must not end a question
        // whose answer is in the file.
        await settledWithin(OPEN_WITHOUT_REVIEWS_MS, deliverRepliesIn(saves));
      });
    reviewsComingBack = over;
    return over;
  }

  /** Settles the decks whose send the restart cut short. A deck whose file has
   *  no answer yet is settled when it has, and its file waits until then. */
  function settleRestoredSends(waitFor = endless): Promise<void> {
    return reconcileRestoredSends(reviewSessions, readSessionFile, (path, settling) => {
      const key = lockKey(path);
      settledLate.set(key, Promise.all([settledLate.get(key), settling]));
      const settled = settling.then((released) => {
        if (released) releaseMarkers([released]);
      });
      return waitFor(settled);
    });
  }

  /** Tells the reviews of a file what the reader's save changed in it. */
  function noteReaderEdit(path: string, from: string | null, to: string): void {
    if (!beforeRestore) {
      reviewSessions.recordReaderEdit(path, from, to);
      return;
    }
    const last = beforeRestore.edits.findLast((edit) => edit.path === path);
    // A comment resolved and then opened again was resolved all the same.
    const resolves = from !== null && newlyResolved(from, to).size > 0;
    // One step for a run of saves, so typing does not pile up whole documents.
    if (last && last.to === from && !last.resolves && !resolves) last.to = to;
    else beforeRestore.edits.push({ path, from, to, resolves });
  }

  /** The store holds the reviews now: tells them of the edits made before. */
  function storeIsFilled(): void {
    const edits = beforeRestore?.edits ?? [];
    beforeRestore = null;
    for (const { path, from, to } of edits) reviewSessions.recordReaderEdit(path, from, to);
  }

  /**
   * The server is stopping before the reviews were back. True when the reader
   * saved a file meanwhile: the store then holds the reviews as they were
   * saved, with the edits in them, to be saved again for the next start. False
   * when the saved ones are still right as they are.
   */
  function bringBackForNextStart(state: PersistedStoreState, savedAt: number): boolean {
    if (savedMeanwhile.size === 0) return false;
    if (beforeRestore) {
      reviewSessions.restoreState(state, { now: new Date(), savedAt, isPathAllowed: isAllowed });
      storeIsFilled();
    }
    return true;
  }

  /**
   * If what the reader saved answered every question of a pending agent ask (via
   * the sidebar, which stores replies inside the markers), resolve the ask now so
   * the agent unblocks immediately instead of waiting for Done. Partially-answered
   * asks stay pending: the user may still be typing the remaining replies, and
   * /agent-done delivers partials when they explicitly finish.
   */
  async function deliverRepliesIn(saves: ReadonlyMap<string, string>): Promise<void> {
    for (const path of saves.keys()) readLate.delete(path);
    if (saves.size === 0) return;
    if (reviewsComingBack) {
      for (const [path, text] of saves) savedMeanwhile.set(path, text);
      return;
    }
    try {
      await sweepReplies(waitForOtherFile, saves);
    } catch (err) {
      const paths = [...saves.keys()].join(', ');
      console.warn(`[review-session] inline-reply sweep after save failed for ${paths}:`, err);
    }
  }

  /** Files a sweep below gave up on, with their reading, which goes on. */
  const stillReading = new Map<string, Promise<string>>();
  /** Those of these readings that are followed by a sweep. */
  const followed = new WeakSet<Promise<string>>();
  /** The text of those read since, until it is looked at or the reader saves the file. */
  const readLate = new Map<string, string>();

  /** Starts no second reading of a file that is stuck on one. */
  function readForReplies(path: string): Promise<string> {
    const going = stillReading.get(path);
    if (going) return going;
    const reading = readSessionFile(path).finally(() => stillReading.delete(path));
    stillReading.set(path, reading);
    return reading;
  }

  /**
   * Delivers the answers in the files, of all pending asks or only of those with a
   * question in `known`, files whose text the caller has. An ask with a question in
   * a file that `waitFor` gives up on is looked at again once that file is read.
   */
  async function sweepReplies(
    waitFor: Patience,
    known?: ReadonlyMap<string, string>,
  ): Promise<void> {
    const silent = new Map<string, Promise<string>>();
    // A plain question's marker needs no write here: the reply already cleared
    // `expectsReply`. A follow-up's thread still names the asking session, so it is
    // handed back to its prior owner.
    const delivered = await deliverInlineAskReplies({
      reviewSessions,
      // The ask can have questions in other files too, which the check of a save's
      // own path did not cover.
      readFileText: (path) => {
        const reading = readForReplies(path);
        return waitFor(reading).catch((err) => {
          if (err instanceof NoAnswerError) silent.set(path, reading);
          throw err;
        });
      },
      ...(known ? { filePaths: new Set(known.keys()), knownContent: known } : {}),
      requireComplete: true,
    });
    for (const [path, reading] of silent) {
      // However many saves there are until then.
      if (followed.has(reading)) continue;
      followed.add(reading);
      const again = reading.then(async (text) => {
        readLate.set(path, text);
        await reviewsComingBack;
        // With those read before it, or two slow files would go on taking turns.
        const trusted = [...readLate].filter(([read]) => isAllowed(read));
        await sweepReplies(waitForOtherFile, new Map(trusted));
      });
      again.catch((err) => console.warn(`[review-session] late reply sweep of ${path}:`, err));
    }
    if (silent.size === 0) for (const path of known?.keys() ?? []) readLate.delete(path);
    // The hand-back can rewrite a file just saved. The save's answer keeps its own
    // version on purpose: the editor's text lacks the hand-back, so a save queued
    // behind this one must get a conflict, not overwrite it. The change broadcast
    // brings the editor up to date. It goes on when nobody waits for it any more.
    const handedBack = releaseAskMarkers(
      { reviewSessions, transformFile, notifyFileChanged },
      delivered.map(endedQuestionsOf),
    );
    await waitFor(handedBack).catch(() => {});
  }

  // Build SSE notifier: triggers the file watcher broadcast for a given path.
  // Previously this synthesized an FSWatcher 'change' event, but that relied
  // on undocumented EventEmitter behavior on Node's FSWatcher. Call the
  // broadcast pipeline directly instead — same effect, no private-API coupling.
  //
  // We tag the broadcast as `internal: true` so the change-detection branch
  // suppresses its "[EXTERNAL CHANGE]" warn log — this write came from the
  // server's own agent-comments path, not from an out-of-band editor.
  function notifyFileChanged(resolvedPath: string): void {
    const entry = fileWatchers.get(resolvedPath);
    if (!entry) return;
    void entry.broadcast({ internal: true }).catch(() => {
      /* swallow — same as the real listener's catch */
    });
  }

  // Generic per-file serialization helper: wraps `fn` in the same writeLocks
  // chain the user-edit handler uses. Lets the agent-comments route do
  // read-modify-write atomically against concurrent user edits.
  async function withFileLock<T>(resolved: string, fn: () => Promise<T>): Promise<T> {
    const key = lockKey(resolved);
    const prevLock = writeLocks.get(key) ?? Promise.resolve();
    let result!: T;
    const currentWrite = prevLock
      // Wait for the write ahead of us to SETTLE, not to succeed. Chaining
      // with a bare .then() means a rejection ahead in the queue skips our
      // callback entirely and surfaces as our failure: our own write is never
      // attempted, and the caller is told its content did not land when
      // nothing was ever tried. The failure belongs to the request that
      // caused it, which is awaiting this same promise and reports it.
      .catch(() => {})
      .then(async () => {
        result = await fn();
      })
      .finally(() => {
        if (writeLocks.get(key) === currentWrite) {
          writeLocks.delete(key);
        }
      });
    writeLocks.set(key, currentWrite);
    await currentWrite;
    return result;
  }

  /**
   * withFileLock for whatever changes the file: other mdr servers wait for it too.
   * Its folder may have been removed from the trusted ones during the wait.
   */
  function withWriteLock<T>(resolved: string, fn: () => Promise<T>): Promise<T> {
    return withFileLock(resolved, () =>
      documentLock(lockKey(resolved), async () => {
        assertAllowed(resolved);
        return fn();
      }),
    );
  }

  /**
   * Clear expectsReply flags whose owning session is no longer open.
   *
   * Sessions and pending asks are memory-only, but the question markers
   * persist on disk. After a server restart (or a session GC'd past
   * terminal retention) a marker can carry expectsReply:true with a dead
   * sessionId forever: it never surfaces in the UI (selectAgentAsks
   * filters by live session) and the agent that asked is gone, so the
   * honest on-disk state is "asked, no answer." Fired on file read and
   * best-effort: a failure is logged and never fails the read. A read with
   * nothing to clear is not delayed. One that has something waits for the
   * rewrite and answers with the cleared content, since the page opens its
   * watch connection only after the read, so a broadcast of the rewrite
   * would reach no one and the page would keep the stale flag.
   *
   * Also clears a question whose session is still open but whose ask a
   * restore closed because its file was outside the trusted folders then
   * (#273): the server could not write the file at the time, and the agent
   * already has its answer.
   *
   * A session this server never had may be open in another server on this
   * machine, whose agent is still waiting (#333). `ownedElsewhere` holds the
   * ids those servers saved as open, and their questions are left alone.
   */
  function isStrandedAskMarker(
    filePath: string,
    sessionId: unknown,
    commentId: unknown,
    ownedElsewhere: ReadonlySet<string>,
  ): boolean {
    const session =
      typeof sessionId === 'string' ? reviewSessions.getSession(sessionId) : undefined;
    if (!session) return typeof sessionId !== 'string' || !ownedElsewhere.has(sessionId);
    if (session.status !== 'open') return true;
    if (typeof commentId !== 'string') return false;
    // A newer question on the same thread is live: its flag is its own, even
    // when a restore closed an older ask there.
    if (reviewSessions.isThreadAsked(filePath, commentId)) return false;
    return reviewSessions.isQuestionClosed(session.id, commentId);
  }

  /** Which of these sessions this server does not know another one has open.
   *  `running`: see sessionsOpenElsewhere. */
  function openElsewhere(
    sessionIds: readonly unknown[],
    running = false,
  ): Promise<ReadonlySet<string>> {
    const unknown = sessionIds.filter(
      (id): id is string => typeof id === 'string' && !reviewSessions.getSession(id),
    );
    return sessionsOpenElsewhere(homeDir, [...new Set(unknown)], new Date(), { running });
  }

  async function sweepStrandedAskMarkers(
    resolved: string,
    content: string,
  ): Promise<{ content: string; mtime: number; rev: string; seq: number } | null> {
    let asked: MdComment[];
    try {
      asked = parseComments(content).comments.filter((cm) => cm.expectsReply === true);
    } catch {
      return null; // unparseable content — leave it alone
    }
    const strandedBy = (elsewhere: ReadonlySet<string>) =>
      asked.filter((cm) => isStrandedAskMarker(resolved, cm.sessionId, cm.id, elsewhere));
    // The other servers' files are read only when something looks stranded.
    if (strandedBy(new Set()).length === 0) return null;
    const ownedElsewhere = await openElsewhere(asked.map((cm) => cm.sessionId));
    const stranded = strandedBy(ownedElsewhere);
    if (stranded.length === 0) return null;
    return withWriteLock(resolved, async () => {
      // The content and mtime a read answers with must come from one version
      // of the file (one descriptor, as the plain GET does): the page saves
      // against that mtime, so a pair from two versions could let its next
      // save overwrite a change it never saw.
      const readVersion = async () => {
        const fd = await open(resolved, 'r');
        try {
          const { mtimeMs } = await fd.stat();
          const bytes = await fd.readFile();
          return {
            content: bytes.toString('utf-8'),
            mtime: mtimeMs,
            rev: revOf(bytes),
            seq: versionClock.next(),
          };
        } finally {
          await fd.close();
        }
      };
      // Re-read under the lock: the content we sniffed may be stale by now,
      // for instance already cleared by another sweep or the boot cleanup.
      // Either way the read answers with this version, not the sniffed one.
      const current = await readVersion();
      const updated = transformCommentMarkers(current.content, (cm) => {
        if (!cm?.expectsReply) return { type: 'keep' };
        // One that landed since the sessions were read may have an owner they
        // don't show yet.
        if (!stranded.some((s) => s.id === cm.id && s.sessionId === cm.sessionId)) {
          return { type: 'keep' };
        }
        if (!isStrandedAskMarker(resolved, cm.sessionId, cm.id, ownedElsewhere)) {
          return { type: 'keep' };
        }
        const cleared = { ...cm };
        delete cleared.expectsReply;
        return { type: 'replace', comment: cleared };
      });
      if (updated === current.content) return current;
      // A writer outside the server (an agent) can change the file while
      // this rewrite is staged: then the rewrite is dropped rather than put
      // over that change, and the read answers with the file as it is now.
      // The marker is cleared on a later read.
      try {
        await atomicWriteFile(resolved, updated, {
          beforeRename: async () => {
            const now = await fsPromises.readFile(resolved);
            if (revOf(now) !== current.rev) throw new VersionConflict(null);
            assertAllowed(resolved);
          },
        });
      } catch (err) {
        if (err instanceof VersionConflict) return readVersion();
        throw err;
      }
      notifyFileChanged(resolved);
      console.log(`[review-session] cleared stranded expectsReply marker(s) in ${resolved}`);
      // Read back rather than pairing `updated` with a stat: a write from
      // outside the server can land between the rename and the stat.
      return readVersion();
    }).catch((err) => {
      console.warn(`[review-session] stranded-marker sweep failed for ${resolved}:`, err);
      return null;
    });
  }

  // Combined read-modify-write under the per-file lock. `transform` may
  // return null to signal "no write needed" (apply detected a failure
  // condition the caller will handle). If `transform` throws (e.g. parser
  // corruption on a malformed marker), wrap with the path so the route sees
  // a typed error rather than a generic 500 with no context. Shared by every
  // route registration below so there is one write path to reason about.
  // A session's file may sit outside the folders this server trusts now
  // (#255), so every write checks it first and works on the real path.
  //
  // A writer outside the server (an agent) can change the file while the
  // rewrite is staged: the rewrite is then worked out again on the new text
  // rather than put over it, so `transform` may run more than once and must
  // reset anything it records on each run. After TRANSFORM_ATTEMPTS refusals
  // it fails with VersionConflict and nothing is written.
  const transformFile = async (
    resolved: string,
    transform: (current: string) => string | null | Promise<string | null>,
  ) => {
    const real = await checkSessionFile(resolved);
    return withWriteLock(real, async () => {
      for (let attempt = 1; ; attempt++) {
        const beforeMs = (await stat(real)).mtimeMs;
        const bytes = await readFile(real);
        const original = bytes.toString('utf8');
        const readRev = revOf(bytes);
        let updated: string | null;
        try {
          updated = await transform(original);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`transformFile callback failed for ${resolved}: ${msg}`);
        }
        if (updated === null || updated === original) return { original, updated };
        try {
          await atomicWriteFile(real, updated, {
            beforeRename: async () => {
              if (revOf(await readFile(real)) !== readRev) {
                throw new VersionConflict(null);
              }
              assertAllowed(real);
            },
          });
        } catch (err) {
          if (err instanceof VersionConflict && attempt < TRANSFORM_ATTEMPTS) continue;
          throw err;
        }
        // An editor holding the version before must see this one as newer.
        await ensureMtimeMoved(real, beforeMs);
        return { original, updated };
      }
    });
  };

  // While the saved reviews are still coming back, a request about one would
  // find none and be told it is gone. It waits instead, except for what the page
  // asks every few seconds: a browser has six connections to a server, and
  // those would soon use them up.
  app.use('/api/review-sessions/*', async (c, next) => {
    if (reviewsComingBack) {
      const busy = () =>
        c.json({ error: 'Open reviews are still coming back. Try again in a moment.' }, 503);
      const asked = `${c.req.method} ${c.req.path}`;
      if (/^(GET \/api\/review-sessions|POST .*\/heartbeat|GET .*\/asks)$/.test(asked))
        return busy();
      // Taken before the wait: only then does it hear of a dropped connection.
      const signal: AbortSignal | undefined = c.req.raw.signal;
      await reviewsComingBack;
      // Whoever asked has given up, and will have been told it did not happen.
      if (signal?.aborted) return busy();
    }
    await next();
  });

  registerReviewSessionRoutes(app, reviewSessions, {
    resolveAndValidate,
    isFileActionPending: (p) => fileActions.isBusy(p),
    trashName: trashNameFor(platformName),
    fileActionClock: () => fileActions.clock(),
    fileActionGeneration: (p) => fileActions.generation(p),
    openElsewhere: (sessionIds) => openElsewhere(sessionIds, true),
    // The reader's saved setting, so an agent that does not name a mode is
    // instructed in the one the reader is actually looking at. Falls back to
    // the shipped default if preferences cannot be read; a session still has
    // to open.
    getDefaultEnableResolve: async () => {
      try {
        const prefs = await readPreferences(homeDir);
        const configured = prefs.settings?.enableResolve;
        return typeof configured === 'boolean' ? configured : DEFAULT_ENABLE_RESOLVE;
      } catch {
        return DEFAULT_ENABLE_RESOLVE;
      }
    },
    transformFile,
    // Used by the reply-cleanup path which is best-effort and racing-tolerant.
    readFileText: readSessionFile,
    writeFileText: async (p, content) => {
      const real = await checkSessionFile(p);
      await withWriteLock(real, () => atomicWriteFile(real, content));
    },
    notifyFileChanged,
  });

  registerBaselineRoutes(app, baselines, {
    resolveAndValidate,
    isTrustedPath: isAllowed,
  });
  registerCommentDraftRoutes(app, { homeDir, resolveAndValidate, isAllowed });
  registerFavoriteFileRoutes(app, { homeDir, resolveAndValidate });

  registerFileActionRoutes(app, {
    resolveAndValidate,
    assertAllowed,
    rawPath: (p) => resolve(cwd, expandHomePath(p, homeDir)),
    withFileLock: withWriteLock,
    lockKey,
    isEditingEnabled: async () =>
      (await readPreferences(homeDir)).settings?.enableEditMode === true,
    isInOpenReview: (p) =>
      beforeRestore?.files.has(lockKey(p)) ||
      reviewSessions
        .listOpenSessions()
        .some((s) => s.filePaths.some((f) => lockKey(f) === lockKey(p))),
    tracker: fileActions,
    baselines,
    homeDir,
    trash:
      options.fileActionSeams?.trash ??
      ((p) =>
        trashFile(p, {
          execFileImpl,
          platformName,
          exists: async (target) => {
            try {
              await lstat(target);
              return true;
            } catch {
              return false;
            }
          },
          testTrashDir: options.testTrashDir,
        })),
    linkImpl: options.fileActionSeams?.linkImpl,
    trashName: trashNameFor(platformName),
  });

  registerFocusRoutes(app, reviewSessions, {
    resolveAndValidate,
    readFileText: readSessionFile,
    transformFile,
    notifyFileChanged,
    isFocusEnabled: async () => (await readPreferences(homeDir)).settings?.enableFocus === true,
    maxFileBytes,
  });

  app.get('/api/config', (c) => {
    return c.json({ initialFile, initialDir, homeDir });
  });

  app.get('/api/version', (c) => {
    const latest = getLatestVersion?.() ?? null;
    const updateCheckPending = isUpdateCheckPending?.() ?? false;
    return c.json({
      version: APP_VERSION,
      ...(latest ? { latest } : {}),
      ...(updateCheckPending ? { updateCheckPending: true } : {}),
    });
  });

  app.post('/api/shutdown', (c) => {
    setImmediate(() => process.exit(0));
    return c.json({ ok: true });
  });

  app.post('/api/grant-access', async (c) => {
    let body: { path?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    const inputPath = body?.path;
    if (!inputPath || typeof inputPath !== 'string') {
      return c.json({ error: 'Missing path' }, 400);
    }
    const expanded = expandHomePath(inputPath, homeDir);
    const resolved = resolve(cwd, expanded);
    let real: string;
    try {
      real = await realpath(resolved);
    } catch {
      try {
        real = await realpath(dirname(resolved));
      } catch {
        return c.json({ error: 'Path does not exist' }, 404);
      }
    }
    const canon = canonicalize(real);
    // Only allow granting access to paths within existing allowed roots.
    // This prevents a cross-origin attacker from escalating to arbitrary
    // filesystem paths via a rogue localhost process.
    if (!isAllowed(canon)) {
      return c.json({ error: 'Cannot grant access outside allowed directories' }, 403);
    }
    return c.json({ granted: canon });
  });

  app.get('/api/preferences', async (c) => {
    return c.json(await readPreferences(homeDir));
  });

  app.put('/api/preferences', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'Body must be a JSON object' }, 400);
    }
    // updateCheck is the server-owned registry cache; clients cannot write it.
    delete body.updateCheck;
    // trustedRoots is the filesystem access boundary and is only ever widened
    // through an explicit local consent flow (/api/pick-file, /api/pick-folder),
    // and narrowed by /api/trusted-folders/remove. A bulk preferences write must
    // never touch it: the next launch trusts what it finds there,
    // so accepting it here would let any client that can reach this endpoint
    // grant itself arbitrary roots and read them back after a restart. Whether
    // anything other than this machine can reach the endpoint is a property of
    // how the server is deployed, not something this handler should rely on.
    delete body.trustedRoots;
    try {
      const merged = await writePreferences(homeDir, body);
      return c.json(merged);
    } catch (err) {
      console.error('PUT /api/preferences failed:', err);
      return c.json({ error: 'Failed to save preferences' }, 500);
    }
  });

  /** The folders the reader allowed, for Settings (#412). */
  app.get('/api/trusted-folders', async (c) => {
    return c.json({ folders: await trustedFolders.list() });
  });

  app.post('/api/trusted-folders/remove', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { path?: unknown } | null;
    if (typeof body?.path !== 'string') return c.json({ error: 'Missing path' }, 400);
    try {
      await trustedFolders.remove(body.path);
    } catch (err) {
      console.error('POST /api/trusted-folders/remove failed:', err);
      return c.json({ error: 'Could not remove the folder' }, 500);
    }
    return c.json({ folders: await trustedFolders.list() });
  });

  app.get('/api/file', async (c) => {
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path query parameter is required' }, 400);

    // A page calls off a read that takes long and asks again later (ReadTurns).
    const signal: AbortSignal | undefined = c.req.raw.signal;
    try {
      const resolved = await resolveAndValidate(path, signal);
      if (!isMdFile(resolved)) {
        return c.json({ error: 'Only markdown files (.md, .markdown) are supported' }, 400);
      }
      // Use a file descriptor so content and mtime are read from the
      // same inode, preventing a TOCTOU race where an external write
      // between readFile and stat yields mismatched content/mtime. Read
      // under the file's lock so the version stamp orders it against saves
      // and watcher frames (see createVersionClock).
      const readThroughDescriptor = async () => {
        const fd = await open(resolved, 'r');
        try {
          const fileStat = await fd.stat();
          if (fileStat.size > maxFileBytes) return { tooLarge: fileStat.size } as const;
          const bytes = await fd.readFile();
          return {
            content: bytes.toString('utf-8'),
            mtime: fileStat.mtimeMs,
            rev: revOf(bytes),
            seq: versionClock.next(),
          };
        } finally {
          await fd.close();
        }
      };
      const read = await withFileLock(resolved, async () => {
        signal?.throwIfAborted();
        assertAllowed(resolved);
        const version = await readThroughDescriptor();
        // An open descriptor goes on reading a file that was deleted
        // meanwhile, and that text would be stamped newer than the watcher's
        // word that the file is gone. So look for it once more after the
        // stamp: a deletion noticed from here on is stamped later. Any other
        // failure says nothing about the file, which was just read.
        await stat(resolved).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') throw err;
        });
        return version;
      });
      if ('tooLarge' in read) {
        return c.json(
          { error: `File too large to open (${read.tooLarge} bytes; limit ${maxFileBytes})` },
          413,
        );
      }
      const { content, mtime, rev, seq } = read;
      const boot = versionClock.boot;
      // A tab reads the file when it suspects it missed a change (window
      // focus, a dropped connection). If the watcher it relies on is still
      // bound to a file an atomic save replaced, reattach it now so later
      // changes reach it. The read itself catches the tab up; no broadcast,
      // which would reach a tab holding unsaved edits the read leaves alone.
      fileWatchers.get(resolved)?.followed.ensureCurrent();
      // Restart recovery: clear pending-question flags whose session no
      // longer exists, or whose ask a restore closed (#273), and answer with
      // the cleared content when there was something to clear. After the
      // descriptor is closed: Windows refuses to replace a file that is open.
      // Not while the reviews are still coming back: every session would look
      // gone. This read answers as is, and the flags are looked at after.
      if (reviewsComingBack && content.includes('"expectsReply"')) {
        void reviewsComingBack
          .then(async () => {
            // The path can lead somewhere else by now.
            if ((await resolveAndValidate(resolved)) !== resolved) return;
            await sweepStrandedAskMarkers(resolved, content);
          })
          .catch((err) => console.warn('[review-session] stranded-marker sweep failed:', err));
      }
      const swept = reviewsComingBack ? null : await sweepStrandedAskMarkers(resolved, content);
      // The tab now holds text the watcher may not have sent; see noteServed.
      fileWatchers.get(resolved)?.noteServed(swept ? swept.content : content);
      assertAllowed(resolved);
      if (swept) return c.json({ ...swept, path: resolved, boot });
      return c.json({ content, path: resolved, mtime, rev, seq, boot });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Access denied')) {
        return c.json({ error: err.message }, 403);
      }
      // A missing folder is an ordinary 404 (a tab left on a deleted
      // folder reloads on every focus), not a failure worth a stack trace.
      if (!(err instanceof PathMissingError) && !signal?.aborted) {
        console.error('GET /api/file failed:', err);
      }
      const drive = DriveError.from(err);
      if (drive) return c.json({ error: drive.message }, 503);
      return c.json({ error: 'File not found or not readable' }, 404);
    }
  });

  app.put('/api/file', async (c) => {
    let body: {
      path: string;
      content: string;
      expectedMtime?: number;
      expectedRev?: string;
      expectedAbsent?: boolean;
    };
    try {
      body = await c.req.json<{
        path: string;
        content: string;
        expectedMtime?: number;
        expectedRev?: string;
        expectedAbsent?: boolean;
      }>();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (!body.path || body.content === undefined) {
      return c.json({ error: 'path and content are required' }, 400);
    }

    try {
      const resolved = await resolveAndValidate(body.path);
      if (!isMdFile(resolved)) {
        return c.json({ error: 'Only markdown files (.md, .markdown) are supported' }, 400);
      }
      // Not before the reviews have read it: see sendsToSettle.
      if (sendsToSettle.has(lockKey(resolved))) {
        await reviewsComingBack;
        await settledLate.get(lockKey(resolved));
      }
      // Serialize writes to the same path to prevent concurrent write races
      const commentCount = (body.content.match(/@comment\{/g) ?? []).length;
      let conflictResponse: Response | null = null;
      let writtenMtime = 0;
      let writtenSeq = 0;
      // What this save replaced, read by the version check: null for a file
      // that was gone, undefined when nothing was read or nothing changed.
      let replaced: string | null | undefined;
      const writtenRev = revOf(body.content);
      await withWriteLock(resolved, async () => {
        // Conflict detection: if the client sent an expectedMtime, verify the
        // file hasn't been modified externally since the client last loaded it.
        // The older check, by mtime, for a client that sends no version.
        if (body.expectedMtime != null && body.expectedRev == null && !body.expectedAbsent) {
          try {
            const currentStat = await stat(resolved);
            if (Math.abs(currentStat.mtimeMs - body.expectedMtime) > 1) {
              const currentBytes = await readFile(resolved);
              conflictResponse = c.json(
                {
                  error: 'File was modified externally. Reload to see the latest version.',
                  code: 'CONFLICT',
                  currentContent: currentBytes.toString('utf-8'),
                  mtime: currentStat.mtimeMs,
                  rev: revOf(currentBytes),
                  seq: versionClock.next(),
                  boot: versionClock.boot,
                },
                409,
              );
              return;
            }
          } catch {
            // File may have been deleted — proceed with write to recreate it
          }
        }

        // The version check, when the client sent one: the file must still
        // hold the text the client's was built on. Made after the new text
        // is staged and again before any rename retry, so the gap a writer
        // outside the server could land in is only the check and the
        // rename. A file already holding this exact text passes too (a
        // retry after a rename that landed, or the same edit made twice).
        // `expectedAbsent` is the version check for recreating a deleted
        // file: it must still be missing, not created by someone else.
        const expectedRev = typeof body.expectedRev === 'string' ? body.expectedRev : null;
        const expectAbsent = expectedRev == null && body.expectedAbsent === true;
        const beforeRename = async () => {
          await checkVersion();
          assertAllowed(resolved);
        };
        const checkVersion = async () => {
          if (expectedRev == null && !expectAbsent) return;
          let bytes: Buffer;
          let mtime: number;
          try {
            const fd = await open(resolved, 'r');
            try {
              mtime = (await fd.stat()).mtimeMs;
              bytes = await fd.readFile();
            } finally {
              await fd.close();
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
              if (expectAbsent) {
                replaced = null;
                return;
              }
              throw new VersionConflict(null);
            }
            throw err;
          }
          const rev = revOf(bytes);
          // Already this text, so this save changes nothing. On a retry
          // someone else wrote it while the rename bounced (one that
          // landed never gets back here), so it is no edit of the reader's.
          if (rev === writtenRev) {
            replaced = undefined;
            return;
          }
          if (!expectAbsent && rev === expectedRev) {
            replaced = bytes.toString('utf-8');
            return;
          }
          throw new VersionConflict({ content: bytes.toString('utf-8'), rev, mtime });
        };
        try {
          await atomicWriteFile(resolved, body.content, { beforeRename });
        } catch (err) {
          if (!(err instanceof VersionConflict)) throw err;
          // The refusal hands the tab the file's text, or that it is gone:
          // see noteServed.
          fileWatchers.get(resolved)?.noteServed(err.current?.content);
          const seq = versionClock.next();
          conflictResponse = c.json(
            err.current
              ? {
                  error: err.message,
                  code: 'CONFLICT',
                  currentContent: err.current.content,
                  mtime: err.current.mtime,
                  rev: err.current.rev,
                  seq,
                  boot: versionClock.boot,
                }
              : {
                  error: 'File was deleted or moved on disk.',
                  code: 'CONFLICT',
                  gone: true,
                  seq,
                  boot: versionClock.boot,
                },
            409,
          );
          return;
        }
        // Read and stamped inside the lock, before anything else can write
        // the file, so the version this answer names is this save's own.
        writtenMtime = (await stat(resolved)).mtimeMs;
        writtenSeq = versionClock.next();
        // A tab now holds this text, which the watcher never sent.
        fileWatchers.get(resolved)?.noteServed(body.content);
        // Only the page saves here, so what changed is the reader's doing,
        // and the agents reviewing this file have to be told to read it again.
        if (replaced !== undefined) {
          noteReaderEdit(resolved, replaced, body.content);
        }
        console.log(
          `[SAVE OK] ${resolved} — ${commentCount} comment(s), ${body.content.length} bytes`,
        );
      });
      if (conflictResponse) {
        assertAllowed(resolved);
        return conflictResponse;
      }
      await deliverRepliesIn(new Map([[resolved, body.content]]));
      return c.json({
        success: true,
        path: resolved,
        mtime: writtenMtime,
        rev: writtenRev,
        seq: writtenSeq,
        boot: versionClock.boot,
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Access denied')) {
        return c.json({ error: err.message }, 403);
      }
      if (err instanceof PathMissingError) {
        return c.json({ error: 'Folder not found' }, 404);
      }
      console.error('PUT /api/file failed:', err);
      const drive = DriveError.from(err);
      if (drive) return c.json({ error: drive.message }, 503);
      return c.json({ error: 'Failed to write file' }, 500);
    }
  });

  app.get('/api/asset', async (c) => {
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path query parameter is required' }, 400);

    try {
      const resolved = await resolveAndValidate(path);
      const ext = extname(resolved).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(ext)) {
        return c.json({ error: 'Unsupported asset type' }, 400);
      }
      const assetStat = await stat(resolved);
      if (assetStat.size > maxFileBytes) {
        return c.json(
          { error: `Asset too large (${assetStat.size} bytes; limit ${maxFileBytes})` },
          413,
        );
      }
      const headers: Record<string, string> = {
        'Content-Type': IMAGE_MIME_TYPES[ext],
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      };
      // SVG safety: when loaded via <img src>, browsers block embedded
      // scripts. But if the user opens the SVG directly in a new tab
      // (middle-click, crafted target="_blank"), scripts execute on our
      // origin. The CSP sandbox + script-src 'none' prevent this.
      if (ext === '.svg') {
        headers['Content-Security-Policy'] =
          "default-src 'none'; style-src 'unsafe-inline'; sandbox";
      }
      if (ext === '.svg') {
        // For SVGs that have a viewBox but no explicit width/height, inject
        // dimensions derived from the viewBox so the browser renders them
        // at their natural pixel size instead of stretching to fill the
        // container.
        const content = injectSvgDimensions(await readFile(resolved));
        assertAllowed(resolved);
        return new Response(content, { headers });
      }
      const content = await readFile(resolved);
      assertAllowed(resolved);
      return new Response(content, { headers });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Access denied')) {
        return c.json({ error: err.message }, 403);
      }
      // A missing folder is an ordinary 404 (a tab left on a deleted
      // folder reloads on every focus), not a failure worth a stack trace.
      if (!(err instanceof PathMissingError)) console.error('GET /api/asset failed:', err);
      return c.json({ error: 'File not found or not readable' }, 404);
    }
  });

  app.get('/api/files', async (c) => {
    const dir = c.req.query('dir') || cwd;

    try {
      const resolved = await resolveAndValidate(dir);
      const entries = await readdir(resolved, { withFileTypes: true });
      assertAllowed(resolved);
      const files = entries
        .filter((entry) => entry.isFile() && isMdFile(entry.name))
        .map((entry) => join(resolved, entry.name));
      files.sort((a, b) => a.localeCompare(b));
      return c.json({ files, dir: resolved });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Access denied')) {
        return c.json({ error: err.message }, 403);
      }
      // A missing folder is an ordinary 404 (a tab left on a deleted
      // folder reloads on every focus), not a failure worth a stack trace.
      if (!(err instanceof PathMissingError)) console.error('GET /api/files failed:', err);
      const drive = DriveError.from(err);
      if (drive) return c.json({ error: drive.message }, 503);
      return c.json({ error: 'Directory not found' }, 404);
    }
  });

  app.get('/api/browse', async (c) => {
    const requested = c.req.query('dir');
    const dir = requested || cwd;
    // The folder asked for, once resolved: only its own absence is quiet below.
    let target: string | undefined;

    try {
      const resolved = await resolveAndValidate(dir);
      target = resolved;
      // Before the entries: a change while they are read moves it on.
      const stats = await stat(resolved, { bigint: true });
      if (!stats.isDirectory()) {
        return c.json({ error: 'Not a directory' }, 400);
      }
      const stamp = listingStamp(stats, trustedFolders.accessKey());

      const entries = await readdir(resolved, { withFileTypes: true });

      const directories = entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => ({ name: entry.name, path: join(resolved, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));

      const files = entries
        .filter((entry) => entry.isFile() && isMdFile(entry.name))
        .map((entry) => ({ name: entry.name, path: join(resolved, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));

      // Everything else the explorer can show but never open: visible
      // non-markdown files, listed so the user can reveal or copy them.
      const otherFiles = entries
        .filter(
          (entry) =>
            entry.isFile() &&
            !entry.name.startsWith('.') &&
            !OS_JUNK_FILES.has(entry.name.toLowerCase()) &&
            !isMdFile(entry.name),
        )
        .map((entry) => ({ name: entry.name, path: join(resolved, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));

      // The folders above this one the explorer may go to, outermost first,
      // for its clickable path. Stops at the first one outside the allowed
      // roots (or the filesystem root).
      const ancestors: string[] = [];
      for (let child = resolved, up = dirname(resolved); up !== child; ) {
        try {
          await resolveAndValidate(up);
        } catch {
          break; /* outside allowed roots */
        }
        ancestors.unshift(up);
        child = up;
        up = dirname(up);
      }

      assertAllowed(resolved);
      return c.json({
        dir: resolved,
        parent: ancestors.at(-1) ?? null,
        ancestors,
        directories,
        files,
        otherFiles,
        stamp,
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Access denied')) {
        // With no folder asked for, the refused one is the server's start
        // folder, which the client cannot know. Name it so the explorer can
        // offer to trust it instead of showing a bare error.
        return c.json(
          requested ? { error: err.message } : { error: err.message, dir: canonicalize(cwd) },
          403,
        );
      }
      // A missing folder is an ordinary 404 (a tab left on a deleted
      // folder reloads on every focus, and the explorer lists the folders on
      // screen every few seconds), not a failure worth a stack trace. A
      // folder whose parent is still there resolves and fails at the stat.
      // An entry inside it vanishing mid-read is still logged.
      const code = (err as NodeJS.ErrnoException)?.code;
      const missing =
        err instanceof PathMissingError ||
        (code === 'ENOENT' && (err as NodeJS.ErrnoException).path === target);
      if (!missing) console.error('GET /api/browse failed:', err);
      const drive = DriveError.from(err);
      if (drive) return c.json({ error: drive.message }, 503);
      // `missing` tells a folder that is gone from one that can't be read now.
      return c.json(
        { error: 'Directory not found or not accessible', ...(missing ? { missing } : {}) },
        404,
      );
    }
  });

  /**
   * The stamps of the folders the explorer shows, for it to list again only the
   * ones that changed (#445). Null for a folder that is gone, refused or
   * another one by now.
   */
  const readStamps = createStampReader(async (dir) => {
    if ((await resolveAndValidate(dir)) !== dir) return null;
    const stats = await stat(dir, { bigint: true });
    return stats.isDirectory() ? folderStamp(stats, trustedFolders.accessKey()) : null;
  }, STAMP_WAIT_MS);
  app.post('/api/browse/stamps', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { dirs?: unknown } | null;
    const dirs = body?.dirs;
    if (
      !Array.isArray(dirs) ||
      dirs.length > MAX_STAMPED_DIRS ||
      !dirs.every((d): d is string => typeof d === 'string')
    ) {
      return c.json({ error: 'dirs must be a list of paths' }, 400);
    }
    return c.json({ stamps: await readStamps(dirs) });
  });

  app.post('/api/pick-file', async (c) => {
    const defaultPath = c.req.query('defaultPath') ?? '';
    try {
      const path = await new Promise<string>((promiseResolve, reject) => {
        if (platformName === 'darwin') {
          execFileImpl(
            'osascript',
            macPickerArgs('file', 'Choose a markdown file', defaultPath),
            (err, stdout, stderr) => {
              if (err) return reject(Object.assign(err, { pickerStderr: String(stderr ?? '') }));
              promiseResolve(stripPickerTerminator(stdout));
            },
          );
        } else if (platformName === 'linux') {
          // zenity --filename takes a separate argv, no shell interpolation needed.
          const args = [
            '--file-selection',
            '--title=Choose a markdown file',
            '--file-filter=Markdown files | *.[mM][dD] *.[mM][aA][rR][kK][dD][oO][wW][nN]',
          ];
          if (defaultPath) args.push(`--filename=${defaultPath}`);
          execFileImpl('zenity', args, (err, stdout) => {
            if (err) return reject(err);
            promiseResolve(stripPickerTerminator(stdout));
          });
        } else if (platformName === 'win32') {
          // The script is a fixed string: the default path travels in the
          // child's environment so no quote character can break out of it.
          const initialClause = `$p = $env:MDR_PICK_DEFAULT_PATH; if ($p) { $dialog.FileName = $p; $dialog.InitialDirectory = (Split-Path -Parent $p) }; `;
          execFileImpl(
            windowsPowerShell(),
            [
              '-NoProfile',
              '-STA',
              '-Command',
              `${PS_UTF8_OUTPUT}${WIN_PICKER_OWNER}$dialog = New-Object System.Windows.Forms.OpenFileDialog; $dialog.Filter = "Markdown files (*.md;*.markdown)|*.md;*.markdown|All files (*.*)|*.*"; ${initialClause}if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.FileName }`,
            ],
            { env: windowsPowerShellEnv({ MDR_PICK_DEFAULT_PATH: defaultPath }) },
            (err, stdout) => {
              if (err) return reject(err);
              promiseResolve(stripPickerTerminator(stdout));
            },
          );
        } else {
          reject(new Error('Unsupported platform'));
        }
      });
      // An empty pick is a cancel: Windows PowerShell prints nothing when the
      // dialog is closed, where macOS and Linux exit non-zero.
      if (!path) return c.json({ cancelled: true });
      // Validate the picked path (OS picker returns an absolute path)
      if (!isMdFile(path)) {
        return c.json({ error: 'Only markdown files (.md, .markdown) are supported' }, 400);
      }
      // Grant access to the file's directory so subsequent API calls work,
      // and persist the grant so it survives server restarts.
      const pickedDir = dirname(resolve(path));
      let grantDir: string;
      try {
        grantDir = canonicalize(pickedDir);
      } catch {
        // Can't canonicalize: grant the raw resolved dir.
        grantDir = pickedDir;
      }
      const granted = await trustedFolders.grant(grantDir);
      if (granted === 'full') return c.json({ error: TRUSTED_FULL }, 409);
      return c.json({ path, ...(granted === 'unsaved' ? { saved: false } : {}) });
    } catch (err) {
      // A picker that never started (missing zenity or PowerShell, no
      // permission, unsupported platform) is a failure the user must see, and
      // so is a macOS script that failed for any reason but Cancel. Otherwise
      // a picker that ran and exited non-zero is the user pressing Cancel.
      const code = (err as { code?: unknown } | null)?.code;
      if (
        code === 'ENOENT' ||
        code === 'EACCES' ||
        (err instanceof Error && err.message === 'Unsupported platform') ||
        (platformName === 'darwin' && !isMacPickerCancel(err))
      ) {
        return c.json({ error: 'Could not open the system file picker' }, 500);
      }
      return c.json({ cancelled: true });
    }
  });

  app.post('/api/pick-folder', async (c) => {
    const defaultPath = nearestExistingDir(c.req.query('defaultPath') ?? '');
    const title = c.req.query('purpose') === 'open' ? OPEN_FOLDER_TITLE : ALLOW_FOLDER_TITLE;
    try {
      const path = await new Promise<string>((promiseResolve, reject) => {
        if (platformName === 'darwin') {
          execFileImpl(
            'osascript',
            macPickerArgs('folder', title, defaultPath),
            (err, stdout, stderr) => {
              if (err) return reject(Object.assign(err, { pickerStderr: String(stderr ?? '') }));
              promiseResolve(stripPickerTerminator(stdout));
            },
          );
        } else if (platformName === 'linux') {
          // zenity --directory + --filename takes separate argv, no shell interpolation needed.
          const args = ['--file-selection', '--directory', `--title=${title}`];
          if (defaultPath) args.push(`--filename=${defaultPath}/`);
          execFileImpl('zenity', args, (err, stdout) => {
            if (err) return reject(err);
            promiseResolve(stripPickerTerminator(stdout));
          });
        } else if (platformName === 'win32') {
          // Fixed script; the default folder travels in the environment.
          const initialClause = `$p = $env:MDR_PICK_DEFAULT_PATH; if ($p) { $dialog.SelectedPath = $p }; `;
          execFileImpl(
            windowsPowerShell(),
            [
              '-NoProfile',
              '-STA',
              '-Command',
              `${PS_UTF8_OUTPUT}${WIN_PICKER_OWNER}$dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = "${title}"; ${initialClause}if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }`,
            ],
            { env: windowsPowerShellEnv({ MDR_PICK_DEFAULT_PATH: defaultPath }) },
            (err, stdout) => {
              if (err) return reject(err);
              promiseResolve(stripPickerTerminator(stdout));
            },
          );
        } else {
          reject(new Error('Unsupported platform'));
        }
      });
      // A closed Windows dialog exits 0 with nothing printed.
      if (!path && platformName === 'win32') return c.json({ cancelled: true });
      if (!path) return c.json({ error: 'No folder selected' }, 400);

      // Resolve and validate that it's actually a directory.
      const resolved = resolve(path);
      let realDir: string;
      try {
        realDir = canonicalize(resolved);
      } catch {
        realDir = resolved;
      }
      try {
        const dirStat = statSync(realDir);
        if (!dirStat.isDirectory()) {
          return c.json({ error: 'Picked path is not a directory' }, 400);
        }
      } catch {
        return c.json({ error: 'Picked path does not exist' }, 400);
      }

      const granted = await trustedFolders.grant(realDir);
      if (granted === 'full') return c.json({ error: TRUSTED_FULL }, 409);
      return c.json({ path: realDir, ...(granted === 'unsaved' ? { saved: false } : {}) });
    } catch (err) {
      const e = err as { code?: unknown } | null;
      if (platformName === 'darwin') {
        if (isMacPickerCancel(err)) return c.json({ cancelled: true });
      } else if (platformName === 'linux' && e?.code === 1) {
        return c.json({ cancelled: true });
      }
      return c.json({ error: 'Could not open the folder picker' }, 500);
    }
  });

  /**
   * Starts watching one file for every stream that subscribes to it, or
   * returns null when there is nothing to watch (the file is missing).
   */
  function createWatcher(resolved: string): WatchEntry | null {
    const clients = new Set<WritableStreamDefaultWriter>();
    let lastBroadcast: string | null = null;
    // A GET or PUT handed a tab the file's text since the last frame.
    let servedSince = false;
    // That text, so the watcher does not log a save's own echo as an
    // outside change.
    let lastServed: string | null = null;
    // Set once this watcher is cleaned up. A read it started before then
    // can answer after a new watcher for the same path took its place,
    // and must not act on that one's state.
    let disposed = false;

    // The file's text and the mtime of that same version. The tab saves
    // against this mtime, so a pair from two versions would let its next
    // save overwrite a version it never saw (#267). One descriptor keeps
    // an atomic replace from splitting them. A second fstat after the read
    // catches a write that landed during it: then the read is not settled,
    // and the caller sends nothing, since that write's own event reads the
    // file again. ctime and size count as well as mtime, since a write
    // within one mtime tick (or one that restores the mtime) still moves
    // them. Content is null when the file is too large to load. The
    // descriptor is closed before anything else runs: Windows refuses to
    // replace an open file.
    const readWatchedVersion = async (): Promise<{
      content: string | null;
      mtime: number;
      rev: string;
      settled: boolean;
    }> => {
      const fd = await open(resolved, 'r');
      try {
        const before = await fd.stat();
        if (before.size > maxFileBytes) {
          return { content: null, mtime: before.mtimeMs, rev: '', settled: true };
        }
        const bytes = await fd.readFile();
        const after = await fd.stat();
        const settled =
          after.mtimeMs === before.mtimeMs &&
          after.ctimeMs === before.ctimeMs &&
          after.size === before.size;
        return {
          content: bytes.toString('utf-8'),
          mtime: before.mtimeMs,
          rev: revOf(bytes),
          settled,
        };
      } finally {
        // The content is already read; a failed close is no reason to
        // tell every tab the file is gone.
        await fd.close().catch(() => {});
      }
    };

    const broadcastChange = async (opts?: { internal?: boolean; readEmpty?: boolean }) => {
      if (disposed) return;
      try {
        // Under the file's lock, stamped there: see createVersionClock.
        const { content, mtime, rev, settled, seq } = await withFileLock(resolved, async () => {
          // The path may lead out of the trusted folders by now, through a
          // folder put back as a link.
          if (!isAllowed(await realpath(resolved))) throw new Error(OUTSIDE_TRUSTED);
          return { ...(await readWatchedVersion()), seq: versionClock.next() };
        });
        if (disposed) return;
        if (content === null) {
          // Don't load gigabyte-scale files into memory on every fs
          // event. Say so on the "file_gone" channel instead: the tab keeps
          // its text and shows that the reload failed.
          noteWatch(resolved, 'too-large');
          // The next version that fits is news to that tab even when it is
          // the text sent last: it is what takes the notice down.
          servedSince = true;
          const frame = sseFrame(
            'error',
            JSON.stringify({ path: resolved, reason: 'too_large', seq, boot: versionClock.boot }),
          );
          for (const client of clients) {
            client.write(frame).catch(() => {
              clients.delete(client);
            });
          }
          return;
        }
        if (!settled) {
          // That write's own event normally reads the file again, but not
          // every mount reports one, so read again after the same pause
          // the watcher's debounce takes. Nothing changed means no frame.
          noteWatch(resolved, 'skip', 'written during the read');
          setTimeout(() => void broadcastChange(opts), UNSETTLED_REREAD_MS);
          return;
        }
        // A plain write empties the file before it writes the text, and a
        // read can land in between. A tab told the file is empty drops its
        // comments, closes a critique drawn from them and loses its place,
        // only to get the text a moment later. So an empty file is believed
        // on the second look.
        if (content === '' && !opts?.readEmpty) {
          noteWatch(resolved, 'skip', 'empty, looking again');
          setTimeout(() => void broadcastChange({ ...opts, readEmpty: true }), UNSETTLED_REREAD_MS);
          return;
        }
        // Nothing new to any tab: the watcher sent this text last, and no
        // read or save has handed a tab other text since. After one has,
        // the frame goes out even when it repeats the last one (the tab
        // may hold what that read or save gave it), and a tab ignores a
        // version it already has.
        if (content === lastBroadcast && !servedSince) {
          noteWatch(resolved, 'skip', 'unchanged');
          return;
        }
        // Suppress the EXTERNAL CHANGE warn log when the broadcast came
        // from an internal write (notifyFileChanged after agent-comments
        // writes). The browser still receives the SSE frame — the log
        // is only meant to surface out-of-band editor edits.
        if (!opts?.internal && content !== lastServed) {
          const extComments = (content.match(/@comment\{/g) ?? []).length;
          const prevComments = (lastBroadcast?.match(/@comment\{/g) ?? []).length;
          console.warn(
            `[EXTERNAL CHANGE] ${resolved} — ${extComments} comment(s) (was ${prevComments})`,
          );
        }
        lastBroadcast = content;
        servedSince = false;
        noteWatch(resolved, 'broadcast', `${clients.size} client(s)`);
        const frame = sseFrame(
          'change',
          JSON.stringify({ content, path: resolved, mtime, rev, seq, boot: versionClock.boot }),
        );
        for (const client of clients) {
          client.write(frame).catch(() => {
            clients.delete(client);
          });
        }
      } catch {
        if (!disposed) fileGone();
      }
    };

    // Tell every tab the file is gone, then stop watching it. Also what
    // the watcher reports when it cannot reattach, so its subscribers get
    // the same error rather than a bare disconnect.
    let goneReported = false;
    const fileGone = () => {
      if (goneReported || disposed) return;
      goneReported = true;
      noteWatch(resolved, 'file-gone');
      void (async () => {
        // Stamped like a change only when the file really is missing, so
        // a tab can place the deletion in order. A watcher that failed
        // for another reason (a read error, a failed reattach) sends the
        // bare error: the file may still be there.
        let missing = false;
        try {
          await stat(resolved);
        } catch (err) {
          missing = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
        }
        const frame = sseFrame(
          'error',
          JSON.stringify({
            path: resolved,
            reason: 'file_gone',
            ...(missing ? { seq: versionClock.next(), boot: versionClock.boot } : {}),
          }),
        );
        for (const client of clients) {
          client.write(frame).catch(() => {
            clients.delete(client);
          });
        }
        cleanUpWatcher();
      })();
    };

    const cleanUpWatcher = () => {
      if (disposed) return;
      disposed = true;
      // Each stream stays open and watches for the file to come back (see
      // rewatchers): one stream can watch several files (the background
      // tabs'), and a deleted file can be written again.
      for (const client of clients) {
        const rewatch = rewatchers.get(client);
        if (rewatch) rewatch(resolved);
        else client.close().catch(() => {});
      }
      clients.clear();
      followed.close();
      // Only this watcher's own entry: a newer one may hold the path now.
      if (fileWatchers.get(resolved)?.followed === followed) {
        fileWatchers.delete(resolved);
      }
    };

    let followed: FollowedFile;
    try {
      followed = followFile(
        resolved,
        { onSettled: () => broadcastChange(), onGone: fileGone },
        { log: logWatch },
      );
    } catch {
      // Nothing to watch (the file is missing, say).
      return null;
    }

    const entry: WatchEntry = {
      followed,
      clients,
      cleanup: cleanUpWatcher,
      broadcast: broadcastChange,
      noteServed: (content?: string) => {
        servedSince = true;
        if (content !== undefined) lastServed = content;
      },
    };
    fileWatchers.set(resolved, entry);
    return entry;
  }

  /**
   * Each open watch stream, by its writer, with what it does when a file it
   * watched stops being watchable: wait for the file to come back. See the
   * /api/watch route.
   */
  const rewatchers = new Map<WritableStreamDefaultWriter, (resolved: string) => void>();

  app.get('/api/watch', async (c) => {
    // Taken before any await: a disconnect during the path checks below
    // aborts it before a listener could be added (see teardown).
    const signal = c.req.raw.signal;
    // Accept one or many paths: ?path=a&path=b (single SSE for all)
    const paths = c.req.queries('path') ?? [];
    if (paths.length === 0) return c.json({ error: 'path query parameter is required' }, 400);

    const stream = new TransformStream();
    const writer = stream.writable.getWriter();
    let closed = false;
    const say = (frame: Uint8Array) => writer.write(frame).catch(() => {});

    const subscribe = (resolved: string): boolean => {
      // A reconnecting tab joins the watcher it left behind. If that watcher
      // lost track of the file, this is a moment to notice. A repair that
      // fails removes the watcher, and a fresh one is made here.
      fileWatchers.get(resolved)?.followed.ensureCurrent();
      const entry = fileWatchers.get(resolved) ?? createWatcher(resolved);
      if (!entry) return false;
      entry.clients.add(writer);
      noteWatch(resolved, 'subscribe', `${entry.clients.size} client(s)`);
      return true;
    };

    // A file this stream watched is gone (or its watcher failed): look for
    // it again every so often, and once it is there, watch it again and say
    // "connected", which has the tab read it. Ends with the stream.
    const waiting = new Set<string>();
    const refusedOnce = new Set<string>();
    // `named`: the page's own name for a file it was refused, which may be a link's.
    // `untold`: its drive gave an error, so where that leads is not known, and the
    // page has been told nothing of it.
    const rewatch = (path: string, named = path, untold = false) => {
      if (closed || waiting.has(named)) return;
      waiting.add(named);
      let real = path;
      const byLink = named !== path || untold;
      const later = () => void setTimeout(() => void look(), REWATCH_POLL_MS).unref?.();
      const connected = () => say(sseFrame('connected', JSON.stringify({ path: named })));
      // Not this file, or not allowed, for now: it may still come back as itself, so
      // the looking goes on (logged once).
      const elsewhere = () => {
        if (!refusedOnce.has(named)) noteWatch(named, 'rewatch-refused');
        refusedOnce.add(named);
        later();
      };
      const look = async () => {
        if (closed) return;
        // Not a look at the disk while its folder is not allowed.
        if (!isAllowed(real)) return later();
        // Checked again as a read would be: the path may now lead outside the
        // allowed roots (a folder put back as a symlink), or to another file.
        let again: string;
        try {
          again = await resolveAndValidate(named);
          await stat(named);
        } catch (err) {
          if (byLink && err instanceof OutsideTrustedError) {
            real = err.realPath;
            // The page reads it, and asks for its folder.
            if (untold) connected();
            untold = false;
          }
          if (untold && isMissing(err)) {
            untold = false;
            sayGone(named, true);
          }
          const denied = err instanceof Error && err.message.startsWith('Access denied');
          return denied ? elsewhere() : later();
        }
        if (closed) return;
        // Its folder may have been removed during the look.
        if (!isAllowed(again)) return later();
        // Known to the page by a link's name, it is watched once the page has read it:
        // the tab goes by the file's own name from then on.
        if (again !== named && !byLink) return elsewhere();
        if (again === named && !subscribe(named)) return later();
        waiting.delete(named);
        noteWatch(named, 'rewatch');
        connected();
      };
      later();
    };
    rewatchers.set(writer, rewatch);

    const refuse = (named: string, real: string) => {
      say(refusedFrame(named));
      rewatch(real, named);
    };
    const isMissing = (err: unknown) =>
      err instanceof PathMissingError || (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
    // Stamped only when the file is confirmed missing, as fileGone does.
    const sayGone = (named: string, confirmed: boolean) => {
      const stamp = confirmed ? { seq: versionClock.next(), boot: versionClock.boot } : {};
      say(sseFrame('error', JSON.stringify({ path: named, reason: 'file_gone', ...stamp })));
    };
    // Not there to be watched: reported gone, and looked for from then on. `named` is
    // the page's name for it, `real` where it would be.
    const reportGone = async (named: string, real = named) => {
      const why = await stat(named).then(
        () => null,
        (err: NodeJS.ErrnoException) => err,
      );
      // Not gone, for all its drive says.
      if (DriveError.from(why)) return rewatch(real, named, true);
      sayGone(named, isMissing(why));
      rewatch(real, named);
    };

    /** Looks one of the page's files up and has the stream follow it. Throws the
     *  answer to a request that names nothing else, when it is not one to follow. */
    const takeOn = async (path: string): Promise<void> => {
      const named = resolve(cwd, expandHomePath(path, homeDir));
      let resolved: string;
      try {
        resolved = await resolveAndValidate(path);
      } catch (err) {
        // Under an allowed root but with its folder gone: watched for coming
        // back, like a missing file.
        if (err instanceof PathMissingError && isMdFile(err.path)) {
          return void reportGone(err.path, err.canonicalPath);
        }
        // Its drive fails: looked for until it does not. The page hears of it then.
        if (err instanceof DriveError && isMdFile(named)) {
          return rewatch(err.path ?? named, named, true);
        }
        // In no trusted folder: the page is told, and hears of it again once its
        // folder is allowed, here or in another window.
        if (err instanceof Error && err.message.startsWith('Access denied') && isMdFile(named)) {
          return refuse(named, err instanceof OutsideTrustedError ? err.realPath : named);
        }
        throw new NotFollowed('File not found', 404);
      }
      if (!isMdFile(resolved)) {
        throw new NotFollowed('Only markdown files (.md, .markdown) are supported', 400);
      }
      if (closed) return;
      // Its folder may have been removed since the check above.
      if (!isAllowed(resolved)) return refuse(resolved, resolved);
      // Nothing to watch (the file is missing, say): the stream goes on for the others.
      if (!subscribe(resolved)) return void reportGone(named, resolved);
      // By the page's own name: a tab that never got its file goes by the one it
      // was opened with, which may be a link's.
      say(sseFrame('connected', JSON.stringify({ path })));
    };

    // One way out, however the stream ends: the request aborted (also before
    // this point), or the response body cancelled or failed.
    const teardown = () => {
      if (closed) return;
      closed = true;
      rewatchers.delete(writer);
      // Every file this stream watches now, which includes any it picked up
      // again after they came back.
      for (const [resolved, entry] of [...fileWatchers.entries()]) {
        if (!entry.clients.delete(writer)) continue;
        noteWatch(resolved, 'unsubscribe', `${entry.clients.size} client(s)`);
        if (entry.clients.size === 0) {
          entry.cleanup();
        }
      }
      writer.close().catch(() => {});
    };
    if (signal.aborted) teardown();
    else signal.addEventListener('abort', teardown, { once: true });
    writer.closed.then(teardown, teardown);

    // The stream opens with the first file it can follow, and the others join it as
    // they are found: one on a drive that does not answer holds up none of them (#571).
    try {
      await Promise.any(paths.map(takeOn));
    } catch (err) {
      teardown();
      const [only] = (err as AggregateError).errors as NotFollowed[];
      if (paths.length === 1) return c.json({ error: only.message }, only.status);
      return c.json({ error: 'No valid markdown files to watch' }, 400);
    }

    return new Response(stream.readable, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        // nginx buffers proxied responses by default, which holds SSE frames
        // until the buffer fills and makes live file updates look broken
        // behind a reverse proxy. Ignored by proxies that do not need it.
        'X-Accel-Buffering': 'no',
      },
    });
  });

  // What the file watchers are doing, for diagnosing a tab that missed an
  // agent's edit: each watched file's subscriber count and whether its
  // watcher is still bound to the file the path names, plus the recent
  // event log. Paths only, no content.
  app.get('/api/diagnostics/watch', (c) => {
    const watchers = [...fileWatchers.entries()].map(([path, entry]) => {
      let diskInode: number | null = null;
      try {
        diskInode = statSync(path).ino;
      } catch {
        // gone
      }
      return {
        path,
        clients: entry.clients.size,
        watchedInode: entry.followed.watchedInode(),
        diskInode,
      };
    });
    return c.json({ watchers, log: watchLog }, 200, { 'Cache-Control': 'no-store' });
  });

  app.get('/api/platform', (c) => {
    // The systems trashFile knows. The e2e trash folder works anywhere.
    const testTrash = Boolean(options.testTrashDir);
    const canTrash = testTrash || ['darwin', 'linux', 'win32'].includes(platformName);
    return c.json({ platform: platformName, canTrash, ...(testTrash ? { testTrash: true } : {}) });
  });

  app.post('/api/reveal', async (c) => {
    let body: { path: string };
    try {
      body = await c.req.json<{ path: string }>();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (!body.path) return c.json({ error: 'path is required' }, 400);

    try {
      const resolved = await resolveAndValidate(body.path);
      let targetIsDirectory = false;
      try {
        const st = await stat(resolved);
        if (!st.isFile() && !st.isDirectory()) return c.json({ error: 'Not found' }, 404);
        targetIsDirectory = st.isDirectory();
      } catch (statErr) {
        const statCode = (statErr as NodeJS.ErrnoException).code;
        if (statCode === 'ENOENT' || statCode === 'ENOTDIR') {
          return c.json({ error: 'Not found' }, 404);
        }
        throw statErr;
      }
      await new Promise<void>((promiseResolve, reject) => {
        if (platformName === 'darwin') {
          // Use 'on run argv' to pass the path as an argument instead of
          // interpolating it into AppleScript source, eliminating any
          // injection surface from exotic path characters.
          execFileImpl(
            'osascript',
            [
              '-e',
              'on run argv',
              '-e',
              'tell application "Finder" to reveal (POSIX file (item 1 of argv) as alias)',
              '-e',
              'tell application "Finder" to activate',
              '-e',
              'end run',
              resolved,
            ],
            (err) => {
              if (err) return reject(err);
              promiseResolve();
            },
          );
        } else if (platformName === 'linux') {
          // Ask the file manager to select the item. A folder is selected in
          // its parent. xdg-open only ever receives a directory.
          execFileImpl(
            'dbus-send',
            [
              '--session',
              '--print-reply',
              '--reply-timeout=5000',
              '--dest=org.freedesktop.FileManager1',
              '--type=method_call',
              '/org/freedesktop/FileManager1',
              'org.freedesktop.FileManager1.ShowItems',
              'array:string:' + toFileUri(resolved),
              'string:',
            ],
            { timeout: 7000 },
            (err) => {
              if (!err) return promiseResolve();
              // Every failure, including a slow file manager (NoReply or the
              // exec timeout), falls back to the folder. The error is never
              // classified: its message carries user-controlled filenames.
              const folder = targetIsDirectory ? resolved : dirname(resolved);
              stat(folder)
                .then((st) => {
                  if (!st.isDirectory()) throw new Error('Reveal target is not a folder');
                  // The trailing '/.' is literal string concatenation (path.join
                  // would drop it). If the folder is swapped for a file after
                  // the check above, '<file>/.' fails with ENOTDIR in any
                  // opener, so a file is never opened.
                  return new Promise<void>((openResolve, openReject) => {
                    execFileImpl('xdg-open', [`${folder}/.`], { timeout: 5000 }, (openErr) => {
                      if (openErr) return openReject(openErr);
                      openResolve();
                    });
                  });
                })
                .then(promiseResolve, reject);
            },
          );
        } else if (platformName === 'win32') {
          execFileImpl(windowsExplorer(), ['/select,', resolved], (err) => {
            // explorer.exe commonly exits with code 1 even when the window
            // opened. Any other exit code or a spawn failure is an error.
            if (err && (err as { code?: unknown }).code !== 1) {
              return reject(err);
            }
            promiseResolve();
          });
        } else {
          reject(new Error('Unsupported platform'));
        }
      });
      return c.json({ success: true });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Access denied')) {
        return c.json({ error: err.message }, 403);
      }
      if (err instanceof PathMissingError) {
        return c.json({ error: 'Not found' }, 404);
      }
      console.error('POST /api/reveal failed:', err);
      const drive = DriveError.from(err);
      if (drive) return c.json({ error: drive.message }, 503);
      return c.json({ error: 'Failed to reveal file' }, 500);
    }
  });

  // Production static file serving — MUST be last, the GET * wildcard shadows later GET routes
  const staticDir = options.staticDir;
  if (staticDir) {
    const resolvedStaticDir = resolve(staticDir);
    const indexPath = join(resolvedStaticDir, 'index.html');

    app.get('/__mdr__', (c) => c.text('mdr'));

    app.get('*', async (c) => {
      const urlPath = c.req.path;
      if (urlPath.startsWith('/api/')) {
        return c.json({ error: 'Not Found' }, 404);
      }
      const filePath = resolve(
        join(resolvedStaticDir, urlPath === '/' ? 'index.html' : urlPath.slice(1)),
      );
      if (!filePath.startsWith(resolvedStaticDir)) {
        return new Response('Not Found', { status: 404 });
      }
      const CSP_HTML =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'";
      try {
        const content = await readFile(filePath);
        const ext = extname(filePath);
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        return new Response(content, {
          headers: {
            'Content-Type': mime,
            ...(ext === '.html'
              ? { 'Content-Security-Policy': CSP_HTML }
              : { 'Cache-Control': 'public, max-age=31536000, immutable' }),
          },
        });
      } catch {
        // SPA fallback
        const html = await readFile(indexPath);
        return new Response(html, {
          headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': CSP_HTML },
        });
      }
    });
  }

  /**
   * After a restore: deliver answers already in the files, which a save before
   * the restart, or an edit while the server was down, left there with nobody
   * told. A follow-up's thread goes back to its prior owner.
   */
  const sweepRestoredReplies = (waitFor = endless) => sweepReplies(waitFor);

  /**
   * Restore saved review sessions (#116) against the folders this server
   * trusts now, not the ones it trusted when it saved them (#255): the
   * trusted folders can shrink across a restart (a server started from
   * another folder, or a desktop-app server in restricted mode). Each saved
   * path gets the same check as /api/file, and restoreState leaves out what
   * fails it.
   *
   * Returns once the sessions are in place. Clearing the flags of the asks
   * that closed (a read and possibly a write of each of their files) runs
   * after that, so a slow file never holds the requests waiting for the
   * restore; `markersCleared` settles when it is done.
   *
   * A path that `waitFor` gives up on counts as one that is not there now.
   */
  async function restoreReviewSessions(
    state: PersistedStoreState,
    opts: { now: Date; savedAt: number; waitFor?: Patience },
  ): Promise<{ markersCleared: Promise<void> }> {
    const { now, savedAt, waitFor = endless } = opts;
    const startedAt = Date.now();
    beforeRestore = {
      files: new Set(
        state.sessions.flatMap((s) => (s.status === 'open' ? s.filePaths.map(lockKey) : [])),
      ),
      edits: [],
    };
    sendsToSettle = new Set(
      state.pendingAsks.flatMap((ask) =>
        ask.sendResult ? ask.questions.map((q) => lockKey(q.filePath)) : [],
      ),
    );
    const paths = new Set<string>();
    for (const s of state.sessions) {
      for (const p of s.filePaths) paths.add(p);
      for (const p of s.originalFilePaths) paths.add(p);
      for (const p of Object.keys(s.fileAddedAt ?? {})) paths.add(p);
      for (const [p] of s.queuedBatch?.commentCountsByPath ?? []) paths.add(p);
      for (const q of s.closedQuestions ?? []) paths.add(q.filePath);
    }
    for (const ask of state.pendingAsks) {
      for (const q of ask.questions) paths.add(q.filePath);
    }
    // A path outside the roots is refused. One that cannot be resolved right
    // now (its folder missing, a volume not mounted yet, a drive that does not
    // answer) is judged by where it was: kept if it still sits under a trusted
    // folder, since it may come back and checkSessionFile still guards every
    // read and write, refused if not. Saved paths are the canonical ones the
    // check returned when they joined the session, so comparing them as
    // written is sound.
    const refused = new Set<string>();
    const found = new Map<string, string>();
    await Promise.all(
      [...paths].map(async (p) => {
        try {
          found.set(p, await waitFor(checkSessionFile(p)));
        } catch (err) {
          const unresolvable =
            err instanceof NoAnswerError ||
            err instanceof DriveError ||
            err instanceof PathMissingError ||
            (err instanceof Error && err.message.includes('cannot resolve path'));
          if (!unresolvable) refused.add(p);
        }
      }),
    );
    // The reader can have taken a folder off the trusted ones meanwhile.
    for (const p of paths) if (!isAllowed(found.get(p) ?? p)) refused.add(p);
    if (refused.size > 0) {
      console.warn(
        `[sessions] not restoring ${refused.size} file(s) from saved review sessions: ` +
          'they are outside the folders this server trusts',
      );
    }
    let untrustedAsks: PendingAsk[];
    try {
      ({ untrustedAsks } = reviewSessions.restoreState(state, {
        // The lookups can take a while, and that is downtime too: nobody could
        // reach a review meanwhile.
        now: new Date(now.getTime() + (Date.now() - startedAt)),
        savedAt,
        isPathAllowed: (p) => !refused.has(p),
      }));
    } finally {
      storeIsFilled();
    }
    // Those asks are closed now, so their questions in files the server still
    // trusts must stop reading as pending, as when any other ask closes. The
    // refused files are left alone.
    // Questions an earlier restore closed whose files are trusted again (#273)
    // get the same cleanup, so their flags go even if nobody opens the file.
    // Both go through releaseAskMarkers, so a question asked on an existing
    // thread also gives the thread back to its owner.
    const markerDeps = { reviewSessions, transformFile, notifyFileChanged };
    const markersCleared = Promise.all([
      releaseAskMarkers(
        markerDeps,
        untrustedAsks
          .map((ask) => ({
            ...ask,
            questions: ask.questions.filter((q) => !refused.has(q.filePath)),
          }))
          .filter((ask) => ask.questions.length > 0),
      ),
      releaseAskMarkers(
        markerDeps,
        state.sessions
          .map((s) => ({
            sessionId: s.id,
            questions: (s.closedQuestions ?? []).filter((q) => !refused.has(q.filePath)),
          }))
          .filter((closed) => closed.questions.length > 0),
      ),
    ]).then(() => undefined);
    return { markersCleared };
  }

  return {
    app,
    reviewSessions,
    baselines,
    sweepRestoredReplies,
    settleRestoredSends,
    restoreReviewSessions,
    holdReviewsUntil,
    bringBackForNextStart,
  };
}

/**
 * The closest folder at or above `path` that exists, for a folder picker's
 * starting location; '' when there is none to offer. macOS `choose folder`
 * fails outright (-1700) when its default location is missing, so a refused
 * folder that has since been deleted made the Allow button do nothing.
 */
function nearestExistingDir(path: string): string {
  if (!path || !isAbsolute(path)) return '';
  let current = resolve(path);
  for (;;) {
    try {
      if (statSync(current).isDirectory()) return current;
    } catch {
      // Missing or unreadable: try the parent.
    }
    const parent = dirname(current);
    if (parent === current) return '';
    current = parent;
  }
}

function toFileUri(absPath: string): string {
  return 'file://' + absPath.split('/').map(encodeURIComponent).join('/');
}

export function createApp(options: CreateAppOptions = {}) {
  return createAppFull(options).app;
}

// Auto-detect production mode: if index.html exists next to this file, serve it
function detectStaticDir(): string | undefined {
  const serverDir = dirname(fileURLToPath(import.meta.url));
  const candidatePath = join(serverDir, 'index.html');
  try {
    statSync(candidatePath);
    return serverDir;
  } catch {
    return undefined;
  }
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
const updatesEnabled = isMainModule && !isUpdateCheckDisabled();

const updateChecker = createUpdateChecker({
  currentVersion: APP_VERSION,
  packageName: PACKAGE_NAME,
});

// createAppFull rather than createApp: the isMainModule boot path below needs
// the same reviewSessions and baselines instances the routes are wired to, to
// restore them from disk and to save them back. Every unit test still goes through
// createApp/createAppFull directly (never through this module-scope call, and
// never through the isMainModule block that follows), so persistence stays
// opt-in to a real server process.
const {
  app,
  reviewSessions,
  baselines,
  sweepRestoredReplies,
  settleRestoredSends,
  restoreReviewSessions,
  holdReviewsUntil,
  bringBackForNextStart,
} = createAppFull({
  staticDir: detectStaticDir(),
  defaultTrustHome: true,
  followTrustedFolders: isMainModule,
  trustCwd: process.env.MD_REDLINE_INTERNAL_NO_CWD_TRUST !== '1',
  testTrashDir: process.env.MD_REDLINE_INTERNAL_TEST_TRASH_DIR || undefined,
  getLatestVersion: updatesEnabled ? updateChecker.getLatest : undefined,
  isUpdateCheckPending: updatesEnabled ? updateChecker.isPending : undefined,
});
export { app };

const DEFAULT_PORT = resolveApiPort();
// A port MD_REDLINE_PORT names is bound exactly or not at all: drifting to the
// next free one would start a server the CLI, which only looks on that port,
// never finds (#58). Otherwise, including a bare PORT, the next free port.
const MAX_PORT_ATTEMPTS = resolveStrictApiPort() === null ? 10 : 1;
const PORT_FILE = join(tmpdir(), 'md-redline.port');

/**
 * Delete the shared port file only if it still holds this server's port.
 * Multiple servers can be alive at once (e.g. an orphan from a failed
 * launch plus the live one); an exiting server must not clobber the file
 * a sibling wrote for the CLI's fast-path lookup.
 */
export function removePortFileIfOwned(portFile: string, port: number): void {
  try {
    if (readFileSync(portFile, 'utf8').trim() === String(port)) {
      unlinkSync(portFile);
    }
  } catch {
    /* missing or unreadable file — nothing to clean up */
  }
}

/**
 * Record the listening port for the CLI's fast-path lookup.
 *
 * Best effort by design. The file is a hint: when it is missing or stale the
 * CLI scans the port range instead and finds the server anyway. It used to be
 * written with an unretried O_EXCL open whose only error path was the boot
 * handler's `process.exit(1)`, which turned one bounced syscall in
 * `os.tmpdir()`, among the most heavily scanned directories on Windows, into a
 * server that never starts, before the user reaches a document at all.
 *
 * atomicWriteFile brings the retry and keeps the symlink safety the O_EXCL was
 * there for: the temp file is created with O_EXCL and the rename replaces
 * whatever sits at the destination rather than writing through it.
 */
export async function writePortFile(portFile: string, port: number): Promise<boolean> {
  try {
    await atomicWriteFile(portFile, String(port));
    return true;
  } catch (err) {
    // Remove whatever is still there before falling back, because the fallback
    // only works if the file is gone. The CLI reads this file FIRST and takes
    // the port it names as soon as that port answers, scanning only when it
    // does not. A stale entry naming a still-live orphan server from an
    // earlier launch would therefore send the user's document to the orphan,
    // which has its own trusted roots and its own watcher. The old boot path
    // unlinked before rewriting and never left that window open.
    await unlink(portFile).catch(() => {});
    console.error(
      `Could not record the port at ${portFile}; ` +
        'the CLI will fall back to scanning for this server:',
      err,
    );
    return false;
  }
}

function tryListen(appFetch: typeof app.fetch, port: number): Promise<number> {
  return new Promise((res, rej) => {
    const server = serve({ fetch: appFetch, port, hostname: '127.0.0.1' }, () => res(port));
    server.on('error', (err: NodeJS.ErrnoException) => {
      rej(err);
    });
  });
}

async function findAvailablePort(appFetch: typeof app.fetch): Promise<number> {
  for (let p = DEFAULT_PORT; p < DEFAULT_PORT + MAX_PORT_ATTEMPTS; p++) {
    try {
      return await tryListen(appFetch, p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    }
  }
  throw new Error(
    `No available port found (tried ${DEFAULT_PORT}-${DEFAULT_PORT + MAX_PORT_ATTEMPTS - 1})`,
  );
}

// MD_REDLINE_PERSIST_SESSIONS=0 turns persistence off entirely, for review
// sessions and agent before copies alike: no read at boot, no write ever. Used by playwright.config.ts's dev-server env and
// meant for anyone who wants a server that never remembers a review across
// a restart.
const persistSessions = process.env.MD_REDLINE_PERSIST_SESSIONS !== '0';

if (isMainModule) {
  // Requests wait for the restore below: see holdRequestsUntilOpen.
  const gate = holdRequestsUntilOpen(app.fetch);
  findAvailablePort(gate.fetch)
    .then(async (port) => {
      // Only set once persistence is actually wired up below, so cleanup()
      // (which runs on every exit, including a plain process.exit(0) from
      // /api/shutdown; see the 'exit' listener below) has nothing to flush
      // if persistence is off or restore hasn't gotten this far yet: the
      // saved file then stays as it is, for the next start.
      let saver: ReturnType<typeof createSessionSaver> | null = null;
      let periodicSave: ReturnType<typeof startPeriodicSave> | null = null;
      let baselinePersister: BaselinePersister | null = null;
      // Set until the saver is there.
      let saveUnrestored: (() => void) | null = null;

      // Registered before anything is waited for: before the request gate
      // opens and before writePortFile advertises this server, so a Ctrl-C
      // from here on flushes whatever saver exists and removes the port file
      // this process owns.
      let cleanedUp = false;
      const cleanup = () => {
        // Idempotent: SIGINT's handler below calls this and then
        // process.exit, which itself re-enters the 'exit' listener. Without
        // the flag, a plain Ctrl-C would flush the saved state twice.
        if (cleanedUp) return;
        cleanedUp = true;
        periodicSave?.stop();
        removePortFileIfOwned(PORT_FILE, port);
        // flushSync is genuinely synchronous (see session-persistence.ts),
        // which is required here: Node only runs synchronous code in an
        // 'exit' listener. /api/shutdown's process.exit(0) reaches this same
        // listener, so this one call also covers a graceful HTTP shutdown;
        // there is no separate wiring for that route.
        if (saver) saver.flushSync();
        else saveUnrestored?.();
        baselinePersister?.flushSync();
      };
      process.on('exit', cleanup);
      process.on('SIGINT', () => {
        cleanup();
        process.exit(0);
      });
      process.on('SIGTERM', () => {
        cleanup();
        process.exit(0);
      });

      if (persistSessions) {
        const homeDir = resolveHomeDir();
        const sessionsPath = sessionsFilePath(homeDir, port);
        // A temp file a write created but never got to rename into place
        // (the process died mid-save) is otherwise silent debris; clear it
        // out before anything else touches this port's saved state.
        await cleanStaleTempFiles(homeDir, port);
        const loaded = await loadPersistedState(sessionsPath, new Date());
        // Agent before copies (#138), restored under the same window. The
        // listener goes on before restore so a copy restore drops (expired, or
        // past the entry cap) loses its file.
        const baselinesDir = baselinesDirPath(homeDir, port);
        const savedBaselines = await loadPersistedBaselines(baselinesDir, new Date());
        baselinePersister = createBaselinePersister({ dir: baselinesDir });
        baselines.setListener(baselinePersister);
        baselines.restore(savedBaselines);
        // The restored copies' save time is refreshed now, then every minute
        // while any are held (touch does nothing otherwise), so a crash
        // still restores them. flushSync stops the timer at exit.
        baselinePersister.touch();
        baselinePersister.startTouching();

        const createSaver = () =>
          createSessionSaver({
            path: sessionsPath,
            getState: () => reviewSessions.exportState(),
          });
        if (loaded) {
          saveUnrestored = () => {
            if (bringBackForNextStart(loaded.state, loaded.savedAt)) createSaver().flushSync();
          };
        }

        const giveUpAt = Date.now() + DRIVE_PATIENCE_MS;
        const waitFor = patienceOf(() => {
          const left = giveUpAt - Date.now();
          return left > 0 ? left : left + DRIVE_LATE_MS;
        });
        const bringBackReviews = async () => {
          let restored = false;
          if (loaded) {
            try {
              await restoreReviewSessions(loaded.state, {
                now: new Date(),
                savedAt: loaded.savedAt,
                waitFor,
              });
              restored = true;
              // A deck send cut short by the restart: settled if its markers were
              // written, pending again if not.
              await settleRestoredSends(waitFor);
              // A reply may have landed while the server was down, or just
              // before it stopped, when no sweep could see it.
              await sweepRestoredReplies(waitFor);
            } catch (err) {
              // A file that passed the shape check but still can't be
              // restored must not keep the server from starting.
              console.warn('[sessions] could not restore saved review sessions', err);
            }
          }

          // Not before the reviews are back: a save would put the empty store
          // over the ones on disk.
          saver = createSaver();
          reviewSessions.setOnChange(saver.schedule);
          reviewSessions.setPersistNow(saver.flushDurable);
          if (restored) {
            // Heartbeats are now part of what gets saved, and restoreState
            // just shifted every session's clock by the downtime; writing
            // that shift to disk now means a crash before anything else
            // changes still restores correctly next time, instead of losing
            // the shift and treating the sessions as freshly seen again.
            saver.schedule();
          }
          // onChange only fires on a state mutation, so an idle review's
          // savedAt would otherwise go stale forever; this refreshes it on a
          // fixed cadence regardless of whether anything else changed (see
          // startPeriodicSave's own doc comment).
          periodicSave = startPeriodicSave({
            saver,
            hasSessions: () => reviewSessions.hasSessions(),
          });
        };

        // The reviews are back before writePortFile advertises this server: the
        // port file (and the CLI's port-scan fallback) is how a client finds a
        // server to talk to, so nobody can observe this process without them
        // (#116). Unless one has a file on a drive that is slow to answer: then
        // the rest opens, and only what is about reviews goes on waiting (#559).
        await settledWithin(OPEN_WITHOUT_REVIEWS_MS, holdReviewsUntil(bringBackReviews()));
      }

      gate.open();

      await writePortFile(PORT_FILE, port);
      if (updatesEnabled) void updateChecker.start();
      console.log(`md-redline server running on http://127.0.0.1:${port}`);
      const initialArg = process.argv[2] ? resolve(process.cwd(), process.argv[2]) : '';
      if (initialArg) {
        console.log(`Initial path: ${initialArg}`);
      }
    })
    .catch((err) => {
      gate.open();
      console.error(err.message);
      process.exit(1);
    });
}
