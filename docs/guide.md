# md-redline user guide

The [README](../README.md) gets you from install to your first review. This guide is the reference for everything after that: every CLI command, the full review workflow, configuration, permissions, and putting md-redline behind a proxy.

- [CLI](#cli)
- [Updating](#updating)
- [MCP setup](#mcp-setup)
- [Review workflow](#review-workflow)
- [How comments are stored](#how-comments-are-stored)
- [Features](#features)
- [Supported platforms](#supported-platforms)
- [Permissions](#permissions)
- [Configuration](#configuration)
- [Reaching md-redline from another device](#reaching-md-redline-from-another-device)
- [Troubleshooting](#troubleshooting)

## CLI

```bash
mdr /path/to/spec.md        # Open a file
mdr /path/to/dir             # Open a directory
mdr --stop                   # Stop the running server
mdr --restrict               # Switch to per-folder permissions (see Permissions)
mdr --browser FILE           # Open in the browser even if the desktop app is installed
mdr sessions                 # List open review sessions (--kill ID ends one)
mdr mcp install              # Register the MCP server (see MCP setup)
mdr baseline PATHS           # Save a before copy so the diff view has something to compare
```

`mdr --help` lists every option. `md-redline` also works as an alias for `mdr`. `npx md-redline /path/to/spec.md` runs it without installing, but the MCP server needs `mdr` on your `PATH`, so install globally if you want the agent integration.

## Updating

md-redline checks npm once a day (from its local server, never blocking anything) and shows a small notice in the viewer and the terminal when a new version is out. Upgrading is one command:

```bash
npm install -g md-redline@latest
```

The running server restarts itself on the next `mdr` invocation after an upgrade. To disable update checks entirely, set `NO_UPDATE_NOTIFIER=1` (or run in CI, which is auto-detected). Note this is a presence check, following the ecosystem convention: any value, even `0` or empty, disables the checks.

## MCP setup

Register the MCP server with your agent so it can request reviews mid-task.

### Claude Code or Claude Desktop

```bash
mdr mcp install                   # register with both clients (default)
mdr mcp install --claude-code     # just Claude Code (via `claude mcp add`)
mdr mcp install --claude-desktop  # just Claude Desktop (JSON config file)
```

### Codex CLI

```bash
codex mcp add md-redline -- mdr mcp
```

### Gemini CLI

```bash
gemini mcp add --scope user md-redline mdr mcp
```

The `--scope user` flag is important. Gemini defaults to per-project scope, which only registers md-redline for the current directory.

### Other MCP clients

Add this server entry to your client's MCP config file:

```json
{
  "mcpServers": {
    "md-redline": {
      "command": "mdr",
      "args": ["mcp"]
    }
  }
}
```

Prerequisite: `mdr` must be on your `PATH` (e.g. via `npm install -g md-redline`). If your client spawns subprocesses without inheriting your shell's `PATH`, use the absolute path from `which mdr` as the `command` value.

### Checking it worked

Restart your MCP client after installing; most clients only discover new servers at launch. Then ask your agent "what mdr tools do you have?" and it should list `mdr_request_review`, `mdr_comment`, `mdr_ask`, `mdr_wait`, `mdr_baseline`, and `mdr_add_files`, plus `mdr_critique` when **Critique (beta)** is on in Settings (restart the agent after turning it on). (`mdr_comment` was called `mdr_review` before 0.9; the old name still works if you have it saved in a prompt, but agents are no longer offered it.)

## Review workflow

With MCP registered, review runs in both directions: you review a doc the agent wrote, or the agent reviews a doc you wrote. The [README](https://github.com/dejuknow/md-redline#review-workflow) has the short version of each; this is the detail.

### You review the agent's doc

The common flow right after an agent drafts a document. Tell the agent:

> "Let me review docs/specs/feature-x.md in mdr before you continue."

The agent calls `mdr_request_review` and pauses. md-redline opens the file, you highlight text and leave comments, then click **Send N comments**. The agent receives your feedback as a structured prompt and starts addressing your comments. You can keep sending follow-up batches while it works, or send one comment by itself with **Send now**, behind the arrow beside **Comment** (Cmd+Shift+Enter). **End review** closes the loop. If you still have comments that did not go out, it asks whether to send them first. The review is opt-in per request. The agent only pauses when you ask for it. If the agent edits the document before asking you to review it, it calls `mdr_baseline` first, so the diff shows its changes on the first round.

**Whose turn it is.** While a review is open, the bar at the bottom of the page says so. **Your turn.** (on red) means the agent is waiting for you. **Claude's turn.** (plain) means it has what you sent, and says when you sent it. The app cannot see whether an agent is working, only whether it has come back. Each comment that went out is marked **Sent** (or **Handed off**, if you used **Hand off**) until the agent replies.

**A review of several files.** The bar at the bottom of the page names the review's files with how many open comments each has. Click one to go to it. When they don't fit, they fold into a **Review files** menu. With the comments shown as a list, the list ends with **Elsewhere in this review**: the other files that still have open comments, and how many. Click one to go to its first open comment.

**Automatic before copies.** A capable agent calls `mdr_baseline` on its own, but a smaller or hurried one skips it, and then the diff button is greyed out on the round you most want it. A hook makes it automatic. Add this to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit",
        "hooks": [{ "type": "command", "command": "mdr baseline --hook --agent Claude" }]
      }
    ]
  }
}
```

It acts only on markdown files. It keeps the first copy it takes of a file rather than replacing it on every edit, so the diff covers the whole editing session. It starts md-redline if nothing is running. Add `--no-start` to the command if you would rather it skip the capture than start one, for when you do not want a markdown edit anywhere on your machine to boot md-redline. Either way it never blocks an edit: every failure gets out of the way quietly.

### The agent reviews your doc

The reverse direction, for docs the agent did not just write: your own draft, a teammate's PRD, a spec from another repo. Tell the agent:

> "Use mdr to review prd.md and leave comments."

The agent calls `mdr_comment`. Its findings land as inline comments anchored to the exact text, and the browser opens so you can read them as they arrive. The agent then waits (via `mdr_wait`) while you work through the feedback: reply on any card, edit the doc, delete comments you disagree with. When you are done, click **End review** in the banner. That click is the signal for the agent to re-read the file and pick up your replies and edits, so the session stays open until you press it. The agent is not stuck; it is listening.

https://github.com/user-attachments/assets/a08027f5-124b-49e9-a873-034541d6c4cb

### Either direction: the agent can ask you questions

Inside any active session, the agent can hit a fork where your answer changes what it should do next. Rather than guessing, it can call `mdr_ask` to post anchored questions into the doc and block until you answer:

- You get a toast with a **View** button, a **Go to question** button in the bar at the bottom, and a "(N questions)" tab title, so you notice even from another window.
- Each question is a normal comment card anchored to the sentence it is about. Reply right on the card.
- The moment every question has an answer, the agent unblocks with your reply text. No **End review** needed.

This shines during hand-offs. Leave a comment like "this conflicts with what we decided, fix it," and instead of guessing, the agent asks "which decision: per-seat or flat-rate?" anchored where it matters. You can also request the pattern directly:

> "Review prd.md with mdr. For your top 2 open questions, use mdr_ask and incorporate my answers before summarizing."

Questions and reviews survive in the file as ordinary comment markers, so nothing is lost if a session ends early: the agent is always told to re-read the file.

### Optional: critique (beta)

For "what do I need to decide here?" rather than a line-by-line review, turn on **Critique (beta)** in Settings, then restart your agent so it picks up the `mdr_critique` tool. Ask it to critique a document, or use the **Critique** button (joined to **Hand off**, on its left), and it finds the gaps, contradictions and open questions and hands you the decisions to make, one card at a time:

- Each card has a question, why it matters, two to four options, and often a suggestion along with what would make that suggestion the wrong call.
- Pick an option, **Write my own answer** when none of them fit, or **Ask before deciding** to get the agent's answer first. **Decide later** (the button beside Prev until you answer, when it turns into **Next**) moves a card to the end, and picking your answer again takes it back.
- Nothing reaches the agent until you send. **Go to summary** shows all your answers, and **Send N decisions** there delivers them. Answers you pick sit in the file as drafts until then.
- After you send, picked options and your own answers turn into resolved threads in the file, and an Ask before deciding stays open so the agent can answer it on the same thread. Once it has, the thread is marked **Your call** and offers the card's options under **Decide now**: one click sends your pick.
- Cards you left unanswered stay in the file for later. The **Critique** button picks them back up (it shows how many), as does **Resume critique** on any one of them. It only asks your agent for a new critique when the file has none waiting.
- If the review ended before you sent (the agent stopped waiting, say), a resumed deck offers **Copy N decisions for an agent** instead of sending: paste it to any agent and it applies your answers by editing the file.

The setting is off by default. Turning it off stops new critiques (the button, the command and the `mdr_critique` tool go away), but a deck you already have always opens and sends, whatever the setting says.

### Without MCP

1. Open a markdown file (`.md` or `.markdown`) with `mdr /path/to/spec.md`.
2. Highlight text and leave inline comments.
3. Click **Hand off** to copy instructions for the file (its arrow menu adds other open files). The number on it counts the comments you haven't handed off yet, and the copy covers every open one.
4. Paste them into your AI agent. If you edited the text yourself, the instructions say so, and with no new comments **Hand off** copies a short note about your edits.
5. The agent edits the file and replies on each comment. With resolve mode on (the default), it marks the comments it acted on as resolved; with resolve mode off, it removes their markers. Comments that only needed an answer stay open with the reply.
6. Review the result in diff view.

### Resolve mode

Resolve mode (on by default, toggled in Settings) keeps handled comments in the file with explicit `open` and `resolved` states instead of deleting them.

## How comments are stored

Comments are stored as invisible HTML markers directly in the markdown, immediately before the text they refer to, so both humans and agents can work from the same file.

```markdown
Some text <!-- @comment{
  "id":"uuid",
  "anchor":"highlighted text",
  "text":"Rewrite this section to be clearer.",
  "author":"User",
  "timestamp":"2026-03-26T12:00:00.000Z",
  "replies":[]
} -->highlighted text continues here.
```

This makes feedback:

- visible to AI agents via a plain file read
- portable with the markdown file
- invisible in normal renderers (GitHub, VS Code preview)

If you edit a marker by hand, write `-->` as `--\u003e`, `--!>` as `--!\u003e` and `|` as `\u007c` inside its JSON. A bare `-->` or `--!>` ends the marker early, and a bare `|` splits the row when the marker sits in a table. md-redline writes markers this way itself, and reads the escapes back as the original characters.

Critique (beta) cards are the same markers with a `decision` object added: why the card matters, its stakes, its options, any suggestion, and the passages it cites. An answer you pick is saved on the marker as a reply, so it stays in the file as a draft until you send. Sending turns picked options and your own answers into resolved threads with a short record of what you decided; an Ask before deciding stays open for the agent's answer, and cards you skipped keep their full marker so you can pick them up later. Like any comment, a card disappears from the file when its marker is removed.

## Features

### Review and commenting

- Inline comments anchored to rendered text, including overlapping comments
- Two-way agent review over MCP: agents request your review, review your docs, and ask anchored questions
- Threaded replies and optional `open` / `resolved` review states
- Adjustable anchors with drag handles
- Touch and pen commenting: select with the native handles, then tap the floating **Comment** button when done (nothing pops up while you adjust)
- Rendered, raw, and diff views, switched from the **View** menu in the toolbar (the button shows the current view's icon)
- Copy document: the copy button beside Find copies the file without its comment markers
- Hand-off prompt copying for one or multiple files

### Navigation and editing

- Multi-tab editing with session persistence and tab context menus
- File explorer, recent files, and native OS file picker
- Other files in the explorer: images, CSVs and anything else that is not markdown stay hidden behind a quiet **Show N other files** line below the folder's markdown files. Click the line to show them (it then reads **Hide N other files**); md-redline remembers whether you left them shown. Clicking one shows it in Finder (or File Explorer, or your file manager) instead of opening it. When you use md-redline from another device, clicking one opens a menu with Copy Path, Copy File Name and the reveal on the host machine. A link to a non-markdown file in a doc does the same.
- Edit mode (beta): turn on **Editing (beta)** in Settings, then click **Edit** in the toolbar (or press `Cmd+Shift+E`) to edit the document where you read it. It looks the same as reading; the markdown shows only where your cursor is. Tables stay tables: click a cell to type in it, Tab and Enter move between cells (Enter in the last row adds one), and the grip or a right-click on a cell adds, removes or aligns rows and columns. Pick **Edit as markdown** from that menu to edit a table's pipes directly. Drag across text, in a table too, to comment on it. Changes save as you type.
- File actions (beta, with the same **Editing (beta)** setting): in the file explorer, right-click a file for **Rename…**, **Duplicate** and **Move to Trash**, or click the **New file** button at the end of the folder path (also **New File…** on a folder's menu). The name is typed in the list itself: Enter saves, Escape cancels, and `.md` is added if you leave it off. A new file opens ready to type in. **Duplicate** makes `spec copy.md`, then `spec copy 2.md`, and shows the copy without opening it. **Rename** keeps the tab, your place, your edits and any unsent comment drafts, and works from the tab's right-click menu and the command palette too (`Cmd+K`). **Move to Trash** (**Move to Recycle Bin** on Windows) asks first, closes the tab and puts the file in your system Trash, so you can restore it from there; md-redline never deletes a file for good. Where Windows has no Recycle Bin, such as a network drive, the file stays where it is. On a focused file in the explorer, press `F2` to rename or `Delete` to move it to the Trash. A file that is part of an open review cannot be renamed or trashed until the review ends. There is no moving files between folders and no folder actions.
- Find in document (`Cmd+F`) with match navigation
- Table of contents with scroll spy
- Command palette (`Cmd+K`), keyboard shortcuts, and settings panel (`Cmd+,`)
- Resizable panels and right-click context menus

### Rendering and integrations

- Real-time reload via SSE when files change externally
- Quiet colors in code blocks that name their language (` ```ts `, ` ```yaml `), in reading and editing alike. A block with no language, or ` ```text `, stays plain
- A copy button on code blocks: point at a block and click the icon in its top-right corner to copy the code
- Mermaid diagram rendering with commentable text
- YAML and TOML frontmatter rendered as commentable content, not hidden
- HTML comments rendered muted and monospaced in the rendered view (with visible `<!--`/`-->`), not dropped
- Local image embeds and clickable links between markdown files
- Customizable comment templates
- 8 themes: Light, Dark, Sepia, Nord, Solarized, GitHub, Rosé Pine, Catppuccin

## Supported platforms

- **macOS**: supported
- **Linux**: supported; system file picker requires `zenity`
- **Windows**: supported; system file picker uses PowerShell
- **Touch browsers** (iPad Safari and similar): supported for reviewing and commenting; selections made by touch or pen use the floating **Comment** button flow
- **macOS desktop app** (optional, [download from Releases](https://github.com/dejuknow/md-redline/releases/tag/app-v1.1.0)): opens your docs in one app window instead of a browser tab per `mdr` call. With Agent notifications on (Settings), it also tells you when an agent replies, asks a question or finishes a review while the window is in the background. It runs against the same `mdr` server, so you still install the npm package. See [src-tauri/README.md](../src-tauri/README.md)

## Permissions

By default, md-redline can read any markdown file in your home directory. The first time you run `mdr` (or the first time after upgrading from a version without the trusted-roots feature), your home folder is added to a trusted-roots list at `~/.md-redline.json`. Files outside your home directory (`/tmp`, mounted volumes, system paths) require an explicit permission grant via the OS folder picker the first time you open them. Granted folders are remembered across restarts.

**Settings > General > Trusted folders** lists them. Remove one with its × and md-redline asks again before it opens anything there, right away and without a restart. Other folders in the list are not affected, even one inside the folder you remove or one that contains it. Your home folder is in the list too: remove it to go folder by folder from then on. md-redline always trusts the folder you started it from, and the folder of any file or directory you named on the command line, until it stops; those are not in the list. If you run several md-redline servers on different ports, the others follow a change within a few seconds.

To use the strict per-folder model instead, run `mdr --restrict` before your first `mdr`. This creates a `~/.md-redline.json` with no default trust, and you'll grant each folder explicitly the first time you open a file in it.

If you have already run `mdr`, the file exists and `mdr --restrict` refuses to overwrite it, since it holds your trust settings. Remove the folders in Settings instead.

File saves use atomic write-then-rename and mtime-based conflict detection to prevent data loss from concurrent edits. Mermaid SVG output is sanitized via DOMPurify before rendering. Only run md-redline in environments you trust.

## Configuration

All of these environment variables are optional.

| Variable                      | Default                             | Purpose                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MD_REDLINE_BROWSER`          | OS default browser                  | Command used to open the review URL. Set it to a specific browser binary (for example `MD_REDLINE_BROWSER=firefox`); it is spawned with the URL as its argument. The older `MDR_BROWSER` still works: it is used whenever this one is unset or blank.                                                                                                                                                                |
| `MD_REDLINE_PORT` (or `PORT`) | `6373`                              | Port for the API server. Unset, it takes the first free port from 6373 through 6382. Set through `MD_REDLINE_PORT`, it means that instance only: `mdr` uses or starts a server on exactly that port, and `mdr --stop` stops only that one. `PORT` also sets it but stays lenient, since other apps export it too. `MD_REDLINE_PORT` wins when both are set; a blank one defers to `PORT`.                            |
| `MD_REDLINE_VITE_PORT`        | `5188`                              | Port for the Vite dev client (development only).                                                                                                                                                                                                                                                                                                                                                                     |
| `MD_REDLINE_HOME`             | your OS home directory              | Base directory for md-redline's preferences file (`.md-redline.json`, which stores trusted roots and the update-check cache).                                                                                                                                                                                                                                                                                        |
| `MD_REDLINE_CLIENT_ID`        | a new ID for each `mdr mcp` process | Identifies one agent session to `mdr mcp`. Set it once per agent session when a tool starts a fresh `mdr mcp` for every call (for example [mcp2cli](https://github.com/nilslice/mcp2cli) or a shell loop), so reopening the same files reuses that agent's review instead of starting another. Don't set it machine-wide (in a shell profile, say): every agent would then share one review. At most 256 characters. |
| `MD_REDLINE_REGISTRY_URL`     | public npm registry                 | Registry base URL used for the background update check.                                                                                                                                                                                                                                                                                                                                                              |
| `MD_REDLINE_ALLOWED_HOSTS`    | unset                               | Comma-separated extra hostnames accepted by the Host-header check, so the loopback-bound server can sit behind a trusted reverse proxy. Read [Reaching md-redline from another device](#reaching-md-redline-from-another-device) before setting it.                                                                                                                                                                  |
| `NO_UPDATE_NOTIFIER` or `CI`  | unset                               | If either is present (any value, including empty), the background update check is disabled.                                                                                                                                                                                                                                                                                                                          |

## Reaching md-redline from another device

md-redline binds to `127.0.0.1` and has **no authentication of any kind**. Binding
to loopback keeps other machines on your network from reaching it directly. It is
not a login: any program running on your machine can still talk to it.

`MD_REDLINE_ALLOWED_HOSTS` lets you put a reverse proxy in front of it
(`tailscale serve`, nginx, Caddy) and review from a tablet. It does not change the
bind address, so the proxy still runs on the same machine. It does change the
security boundary, from "my machine" to "anything that can reach the proxy".

Whatever reaches the proxy can read and write every markdown file under your
trusted roots, browse those directories, see their absolute paths and your recent
files, read the images those files embed, the before copies saved for the diff
view and your unsent comment drafts, open native file pickers and reveal files in
Finder **on your machine**, answer agent review sessions, and shut the server down.
There is no login.

So if you set it:

- Prefer `tailscale serve`, reachable only from your own tailnet. Do **not** use
  `tailscale funnel`, which publishes to the open internet.
- With nginx or Caddy, terminate TLS and put authentication in front of md-redline
  yourself. It will not do it for you.
- Only list hostnames you actually control. The DNS-rebinding defense still holds
  for everything else, because an attacker's rebinding domain never matches a
  hostname you listed explicitly.
- Serve it over HTTPS if you can. The clipboard API the hand-off prompt copy needs
  only works in a secure context, so over plain HTTP that button fails on the very
  tablet you set this up for.

A reachable client **cannot** widen its own filesystem access: trusted folders are
added only when you pick a file or folder in the native dialog, so the readable set
never grows past what you approved locally. It can see the list and remove folders
from it.

<details>
<summary>Proxy configuration details and how the request checks work</summary>

**Whether you need the variable at all depends on your proxy.** `tailscale serve`
and Caddy preserve the original `Host`, so you must list the public hostname.
nginx's default `proxy_set_header Host $proxy_host` rewrites it to
`127.0.0.1:6373`, which already passes, so you only need the variable if you
forward the original host (`proxy_set_header Host $host`).

**Turn off response buffering for `/api/watch`.** Live file updates arrive over
Server-Sent Events. md-redline sends `X-Accel-Buffering: no`, which nginx honours;
if your proxy ignores it, disable buffering for that path or edits will not appear
until a buffer fills.

**Why a hostile page cannot drive these endpoints.** Every endpoint that makes a
change you ask for is a `POST` or a `PUT` requiring a JSON content type, which a
web page cannot send to another origin without the browser asking this server for
permission first. That is what stops a page you visit, a link in a chat message,
or an image embedded in a markdown file you are reviewing from quietly triggering
an endpoint here. md-redline additionally rejects requests a browser labels
cross-site, but only as a second layer: clients that send no such metadata, like
the CLI and the MCP server, are deliberately unaffected. One read has a side
effect of its own: `GET /api/file` clears agent-question flags left behind by a
review session that no longer exists, and saves the file. It removes only those
stale flags and leaves the rest of the file untouched.

**The full surface.** Every route is listed, with what it accepts and returns, in
the [API endpoints](https://github.com/dejuknow/md-redline/blob/main/AGENTS.md#api-endpoints)
section of `AGENTS.md`, which is kept in step with the server.
`POST /api/grant-access` only re-checks a path against roots you already approved
rather than adding new ones.

</details>

## Troubleshooting

- **The agent says it has no mdr tools.** Restart your MCP client after `mdr mcp install`; most clients only discover new servers at launch. For non-Claude clients, confirm `mdr` is on the `PATH` the client actually uses (see [MCP setup](#mcp-setup)).
- **The browser opened but the page will not load.** A stale server may be holding the port. Run `mdr --stop`, then reopen your file.
- **A review banner is stuck on screen.** Click **End review**. It asks first if you have comments or answers that did not go out. A session survives a server restart that comes back within a few minutes; comments always survive, since they live in the file.
- **Something went wrong mid-session.** The file is always the source of truth. Comments and agent questions live in the markdown itself as `<!-- @comment{...} -->` markers, so you can read, edit, or delete them in any editor, and the agent is always told to re-read the file when a session ends unexpectedly.
