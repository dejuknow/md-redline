# md-redline desktop app

An optional macOS app around the same local `mdr` server. Instead of every
`mdr foo.md` opening another browser tab you can lose among dozens, docs open
in one app window that comes forward on demand.

Download the signed, notarized app from the
[md-redline for macOS release](https://github.com/dejuknow/md-redline/releases/tag/app-v1.0.0): open the dmg
and drag md-redline to Applications. The npm package stays the way to install
md-redline, and the app needs it: it does not bundle a server, and it is not
part of the npm package. To build the app yourself, see "Build and run" below.

## What it is (and isn't)

The app is a pure client. It finds the running `mdr` server (the same port
file, port scan and `/api/config` home check the CLI uses) and points one
window at `http://127.0.0.1:PORT`. If nothing is running it starts the stack
by running `mdr --no-open`.

All product logic lives in the web app. This crate only handles the window,
the `mdr://` link, the markdown file association, sending external links to
the system browser, and delivering the agent notifications the web app
words.

## Prerequisites

- macOS. Windows and Linux are not supported yet.
- `mdr` on your `PATH`, from npm (`npm install -g md-redline`) or linked from
  this checkout (`npm link`), at version 0.16.0 or later, with Node.js 20 or
  later. The app starts the server through an interactive login shell
  (`$SHELL -lic`), so `mdr` must resolve in a normal terminal; a `PATH` set up
  in `~/.zshrc`, as nvm does, is picked up.
- A Rust toolchain (`rustup default stable`). Built and tested with Rust 1.97
  and Tauri 2.11.
- The repo's npm dependencies (`npm ci`), which include the Tauri CLI.

## Build and run

From the repo root:

```bash
npm run app:dev            # tauri dev: the app with a live-reloading shell
npm run app:build          # optimized release .app bundle
npx tauri build --debug    # faster debug .app bundle
```

The debug bundle lands at `src-tauri/target/debug/bundle/macos/md-redline.app`, the
release bundle at `src-tauri/target/release/bundle/macos/md-redline.app` (under
`$CARGO_TARGET_DIR` instead when that is set). To install, copy the bundle to
`/Applications`, which also makes it visible to Spotlight and Raycast. Earlier
builds were named `mdr.app`: quit and delete that copy first, since both
share the `com.dejuknow.mdr` identifier and macOS may open either one.

Launch the built app once so macOS registers its `mdr://` scheme and markdown
file association:

```bash
open src-tauri/target/debug/bundle/macos/md-redline.app
```

To make it the default app for Markdown files, use Finder: Get Info on any
`.md` file, choose md-redline under "Open with", then "Change All...".

Rust tests: `cargo test` in this directory.

Icons are generated from the web app's favicon:

```bash
npx tauri icon icon-1024.png   # a red squircle composite of public/favicon.svg
```

## Opening documents

Once the app is installed, the CLI prefers it:

```bash
mdr foo.md          # opens (or focuses) the app on foo.md
mdr ~/notes         # shows a folder in the app's file explorer
mdr                 # brings the existing window forward
```

`mdr` tries the `mdr://` link first and falls back to the browser when the app
is not installed. Opens land on top of what you already have open: a file adds
or activates a tab, a folder is shown in the explorer, existing tabs stay. A
bare `mdr` or a Dock click never navigates away from an open doc.

The CLI keeps the browser when the app might not find the same server: with
`MD_REDLINE_BROWSER` or `MDR_BROWSER` set, with `MD_REDLINE_HOME` pointing at
another home, or with a port named by `MD_REDLINE_PORT` or `PORT`.

Finder "Open With md-redline" (and double-clicking `.md` or `.markdown` files once md-redline is the
default) opens files the same way, without going through the CLI.

## CLI options

These live in `bin/cli.js` and work whether or not the app is installed:

| Flag | Effect |
| --- | --- |
| `--browser` | Open in the default browser even when the app is installed. Goes before or after the target (`mdr --browser foo.md` or `mdr foo.md --browser`). |
| `--no-open` | Start the server without opening anything. The app uses it to start the stack. |

Use `--` before a filename that starts with `-`. Unknown options are reported
rather than taken for a filename.

## Behavior notes

- **External links** in rendered markdown open in the system browser, not the
  app window, and so do links to other local services (a dev server on
  `localhost:3000`, say). Only md-redline's own pages and internal schemes
  (`tauri://`, `about:blank`) load in the app.
- **Tabs**: Cmd-T opens a file in a new tab, Cmd-W closes the active tab and
  Shift-Cmd-T reopens the last closed one (File menu). Cmd-W with no tab open
  hides the window, and Shift-Cmd-T brings it back with the reopened tab.
  Ctrl-Tab and Ctrl-Shift-Tab move to the next and previous tab, Cmd-1 to
  Cmd-8 go to that tab and Cmd-9 to the last one (Go menu).
- **Menus**: View toggles the explorer, outline, comments and focus mode with
  the same keys as in the browser; Go also has Next and Previous Comment;
  Settings is in the app menu (Cmd-,); Help has the keyboard shortcuts and
  links to GitHub, issues and release notes; File > Show in Finder reveals
  the active tab's file.
- **Window**: closing the window hides it and the app stays in the Dock;
  clicking the Dock icon brings it back, Cmd-Q quits. Its size and position
  are kept across restarts; a window saved on a monitor that is gone comes
  back on the main screen.
- **Zoom**: View > Zoom In (Cmd-=) and Zoom Out (Cmd--) step from 80% to 200%;
  Actual Size (Cmd-0) returns to 125%, the size the app is drawn for. The
  level is kept across restarts.
- **Drag and drop**: drop markdown files (`.md`, `.markdown`) on the window to open them as tabs (the
  first one dropped is shown), or a folder to show it in the explorer. Other
  files are ignored.
- **Agent notifications**: turn on Settings > General > Agent notifications
  to get a system notification when an agent replies to a thread, asks a
  question or finishes a review while the window is in the background (off
  by default; macOS asks for permission the first time). Clicking one brings
  the window forward at that thread or review. Several arrivals within a few
  seconds become one notification per file or review.
- **MCP reviews**: agent-triggered reviews also prefer the app, through
  `mdr://open?review=<id>` (browser fallback as usual).
- **Start log**: when the app starts the server, the output goes to
  `~/Library/Logs/mdr/server-start.log`. The server it starts runs from your
  home folder but does not trust it for that reason alone, so restricted mode
  (`mdr --restrict`) holds; it trusts the folders you have allowed, which by
  default include your home. This needs an `mdr` at least as new as the app:
  an older one ignores the app's request and trusts the home folder.
- **Version**: the app has its own version number (About md-redline), 1.0.0, on
  its own track and separate from the npm package's. It needs md-redline 0.16.0
  or later on Node.js 20 or later, and macOS 11 or later (the build floor).

## If the app can't start

When the server does not come up, the loading window says why instead of
spinning. A failed start is noticed as soon as `mdr --no-open` exits with an
error, not after a long wait. Then the app asks your login shell what it can
find. One of four messages appears, each with a Retry button:

- **md-redline needs its command-line tool**: `mdr` is not on your shell's `PATH`. Install it with
  `npm install -g md-redline`.
- **Update md-redline to use the app**: `mdr` is older than 0.16.0. Update it with
  `npm install -g md-redline@latest`.
- **md-redline needs Node.js**: `mdr` is there but `node` is not found.
- **md-redline could not start**: everything is installed but the server still failed.
  Check `~/Library/Logs/mdr/server-start.log`.

Fix the cause in a terminal and click Retry. Files you opened from Finder in
the meantime are kept and open once the start works.

## Releasing

Maintainers build the signed, notarized dmg with `npm run app:release`
(`scripts/release-app.sh`; `--help` lists the flags). It never runs in CI.
It builds with the Tauri CLI that `package-lock.json` pins
(`node_modules/.bin/tauri`, so run `npm ci` first; a missing or different
version stops it) into `dist-app/.build`, and one run builds at a time: a
second run stops while `dist-app/.build.lock` exists. Only a lock left by a
crashed run needs removing by hand (`rmdir dist-app/.build.lock`). Inherited
`APPLE_*` variables are ignored; the script sets the build's own.

| Mode | What it does |
| --- | --- |
| default (candidate) | Clean tree, any commit. Writes `dist-app/candidate/<short-sha>/`. Use it for a signed run before a merge. |
| `--draft` | HEAD must be on origin/main, npm must already have the minimum md-redline version, and the `app-v<version>` tag must not exist on dejuknow/md-redline (any lookup error stops). Creates a draft release that is not marked Latest from the staged dmg and checksum, checks it is a draft on the right commit, downloads both back and checks their hashes, and only then writes them to `dist-app/` (checksum first). A failed check writes nothing and leaves the draft for you to inspect. |
| `--skip-notarize` | Local signed build in `dist-app/local/`. Never drafts. |

Notarization credentials live in `~/.config/md-redline/notary.env` (override
with `MDR_NOTARY_ENV`), which sets `MDR_NOTARY_KEY_PATH`, `MDR_NOTARY_KEY_ID`
and `MDR_NOTARY_ISSUER`. `MDR_SIGN_IDENTITY` picks the signing identity when
the keychain holds more than one.

Order: merge the app code, release md-redline to npm, run
`npm run app:release -- --draft`, review the draft, publish it, then switch
the download links. The app release is never marked Latest.

## Dev-mode gotcha

When the app has to start the server it runs the `mdr` on your `PATH`, which
picks production vs dev solely by whether `dist/server.js` exists. A stale
`dist/` (for example, left by `npm test`, which builds first) makes
`npm run app:dev` silently boot the production server with no HMR. Fix:
`mdr --stop`, then start `npm run dev` yourself before relying on the app's
auto-start.

## Where things live

| Path | Purpose |
| --- | --- |
| `src/main.rs` | The shell: server discovery, window lifecycle and placement, menus, zoom, link, file-association and drop handling, external-link routing. |
| `src/startup.rs` | Start diagnosis: the shell probe, the four error states, the minimum `mdr` version, and the queue that keeps opens while a start is failing. |
| `src/notify.rs` | Agent notifications: takes what the web app worded and posts it (UNUserNotificationCenter), routes clicks back, keeps a hidden page from being suspended while they are on. |
| `scripts/tab-keys.js` | Tab keys injected into the page: Ctrl+Tab everywhere, plus Ctrl+T, Ctrl+W, Ctrl+Shift+T and Ctrl+1 to Ctrl+9 on Windows and Linux (macOS uses its menus). |
| `tauri.conf.json` | Bundle config, identifier (`com.dejuknow.mdr`), file association. The main window is built in code, not declared here, because init scripts and navigation handlers are builder-only. |
| `Info.plist` | Registers the `mdr://` URL scheme. |
| `loading/index.html` | The spinner shown at launch while the server is found, and the error panels. |
| `loading/start.js` | Renders the start state on the loading page and wires Retry. |
| `scripts/release-app.sh` | Signed, notarized dmg release (`npm run app:release`). |
| `permissions/` | Generated permission for the `retry_start` command. |
| `capabilities/default.json` | Baseline permissions for the loading window, plus Retry (the only place `allow-retry-start` is granted). |
| `capabilities/window-drag.json` | Lets the loopback md-redline page drag and zoom its own window (the overlay title bar), nothing else. |
| `icons/` | App icon set (committed). |

For the agent-facing version of this documentation, see the "Desktop app"
section of `AGENTS.md`.
