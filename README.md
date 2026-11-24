# <img src="public/favicon.svg" width="30" align="center" /> md-redline

[![npm version](https://img.shields.io/npm/v/md-redline)](https://www.npmjs.com/package/md-redline)

Inline review comments for markdown specs, prompts, and design docs.

Highlight text in a rendered document, leave comments, and your AI agent can read and address them directly. Comments are stored as invisible HTML markers in the `.md` file itself. No sidecar files, no database, no external service. The markdown file stays the source of truth.

With the built-in MCP server, review runs in both directions. Your agent can request your review mid-task and pause until you send your feedback, or review a doc you wrote and leave anchored comments for you. Either way: no copy-paste, no context switching.

![md-redline screenshot](https://raw.githubusercontent.com/dejuknow/md-redline/main/public/screenshot.png)

**See the full review workflow in about 30 seconds:**

https://github.com/user-attachments/assets/8b9b3546-a895-42e1-b3cc-5ee5b2c00398

Works with [Claude Code](https://claude.com/claude-code), Claude Desktop, [Codex CLI](https://github.com/openai/codex), [Gemini CLI](https://github.com/google-gemini/gemini-cli), and any other MCP client that supports stdio servers. As Sean Grove argues in [specs are the new code](https://www.youtube.com/watch?v=8rABwKRsec4), specs are becoming the primary unit of work in agentic development. `mdr` gives that workflow review tooling closer to code review.

## Quick start

Prerequisite: Node 20 or newer.

```bash
npx md-redline /path/to/spec.md
```

This starts the local app if needed and opens it in your browser.

Or install globally:

```bash
npm install -g md-redline
mdr /path/to/spec.md        # Open a file
mdr /path/to/dir             # Open a directory
mdr --stop                   # Stop the running server
mdr sessions                 # List open review sessions (--kill ID ends one)
```

`md-redline` also works as an alias for `mdr`.

That gives you the viewer and commenting. The agent integration (reviews in both directions, anchored questions) comes from the MCP server, registered in the next section.

## Updating

mdr checks npm once a day (from its local server, never blocking anything)
and shows a small notice in the viewer and the terminal when a new version
is out. Upgrading is one command:

```bash
npm install -g md-redline@latest
```

The running server restarts itself on the next `mdr` invocation after an
upgrade. To disable update checks entirely, set `NO_UPDATE_NOTIFIER=1` (or
run in CI, which is auto-detected). Note this is a presence check, following
the ecosystem convention: any value, even `0` or empty, disables the checks.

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

The `--scope user` flag is important. Gemini defaults to per-project scope, which only registers mdr for the current directory.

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

After installing, restart your MCP client; most clients only discover new servers at launch. To verify, ask your agent "what mdr tools do you have?" and it should list `mdr_request_review`, `mdr_comment`, `mdr_ask`, `mdr_wait`, `mdr_baseline`, and `mdr_add_files`. (`mdr_comment` was called `mdr_review` before 0.9; the old name still works if you have it saved in a prompt, but agents are no longer offered it.)

## Review workflow

With MCP registered, review runs in both directions. Pick by who is giving the feedback:

|                | You review the agent's doc                                                          | The agent reviews your doc                            |
| -------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Typical moment | The agent just drafted or edited a spec; you want to mark it up before it continues | You wrote a PRD (or received one) and want a critique |
| What you say   | "Let me review specs/feature-x.md in mdr before you continue."                      | "Use mdr to review prd.md and leave comments."        |
| Who comments   | You                                                                                 | The agent                                             |
| How it ends    | You click **Send & finish**                                                         | You click **End review**                              |

### 1. You review the agent's doc

The common flow right after an agent drafts a document. Tell the agent:

> "Let me review docs/specs/feature-x.md in mdr before you continue."

The agent calls `mdr_request_review` and pauses. mdr opens the file, you highlight text and leave comments, then click **Send N comments**. The agent receives your feedback as a structured prompt and starts addressing your comments. You can keep sending follow-up batches while it works; **Send N & finish** sends the last batch and closes the loop. The review is opt-in per request. The agent only pauses when you ask for it. If the agent edits the document before asking you to review it, it calls `mdr_baseline` first, so the diff shows its changes on the first round.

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

It acts only on markdown files. It keeps the first copy it takes of a file rather than replacing it on every edit, so the diff covers the whole editing session. It starts mdr if nothing is running. Add `--no-start` to the command if you would rather it skip the capture than start one, for when you do not want a markdown edit anywhere on your machine to boot mdr. Either way it never blocks an edit: every failure gets out of the way quietly.

### 2. The agent reviews your doc

The reverse direction, for docs the agent did not just write: your own draft, a teammate's PRD, a spec from another repo. Tell the agent:

> "Use mdr to review prd.md and leave comments."

The agent calls `mdr_comment`. Its findings land as inline comments anchored to the exact text, and the browser opens so you can read them as they arrive. The agent then waits (via `mdr_wait`) while you work through the feedback: reply on any card, edit the doc, delete comments you disagree with. When you are done, click **End review** in the banner. That click is the signal for the agent to re-read the file and pick up your replies and edits, so the session stays open until you press it. The agent is not stuck; it is listening.

https://github.com/user-attachments/assets/a695017d-ed59-4fe8-8a29-e5306dab788c

### Either direction: the agent can ask you questions

Inside any active session, the agent can hit a fork where your answer changes what it should do next. Rather than guessing, it can call `mdr_ask` to post anchored questions into the doc and block until you answer:

- You get a toast with a **View** button, a banner chip ("N questions awaiting your reply"), and a "(N questions)" tab title, so you notice even from another window.
- Each question is a normal comment card anchored to the sentence it is about. Reply right on the card.
- The moment every question has an answer, the agent unblocks with your reply text. No **End review** needed.

This shines during hand-offs. Leave a comment like "this conflicts with what we decided, fix it," and instead of guessing, the agent asks "which decision: per-seat or flat-rate?" anchored where it matters. You can also request the pattern directly:

> "Review prd.md with mdr. For your top 2 open questions, use mdr_ask and incorporate my answers before summarizing."

Questions and reviews survive in the file as ordinary comment markers, so nothing is lost if a session ends early: the agent is always told to re-read the file.

### Optional: critique (beta)

For "what do I need to decide here?" rather than a line-by-line review, turn on **Critique (beta)** in Settings, then restart your agent so it picks up the `mdr_critique` tool. Ask it to critique a document, or use the **Critique** button, and it finds the gaps, contradictions and open questions and hands you the decisions to make, one card at a time:

- Each card has a question, why it matters, two to four options, and often a suggestion along with what would make that suggestion the wrong call.
- Pick an option, **Write my own answer** when none of them fit, or **Ask before deciding** to get the agent's answer first. **Decide later** moves a card to the end, and **Clear answer** takes an answer back.
- Nothing reaches the agent until you press **Review and send**. Answers you pick sit in the file as drafts until then.
- After you send, picked options and your own answers turn into resolved threads in the file, and an Ask before deciding stays open so the agent can answer it on the same thread.

The setting is off by default. A deck you already have always opens and sends, whatever the setting says.

### Without MCP

1. Open a markdown file with `mdr /path/to/spec.md`.
2. Highlight text and leave inline comments.
3. Copy the hand-off prompt.
4. Paste the prompt into your AI agent.
5. The agent edits the file, addresses the feedback, and removes the comment markers it handled.
6. Review the result in diff view.

### Optional: resolve workflow

Enable resolve mode in Settings for human review with explicit `open` and `resolved` states.

## Who this is for

- **People writing specs, prompts, or design docs locally** with file-based AI agents
- **Teams reviewing docs before they are committed** or sent out for wider review
- **Anyone in a human + agent editing loop** who wants structured inline feedback in plain files

### Non-goals

- Not a collaborative multi-user editing tool.
- Not a replacement for GitHub PR reviews (use those once the file is in git).
- Not designed for untrusted content. This is a local dev tool for your own files.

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

## Features

### Review and commenting

- Inline comments anchored to rendered text, including overlapping comments
- Two-way agent review over MCP: agents request your review, review your docs, and ask anchored questions
- Threaded replies and optional `open` / `resolved` review states
- Adjustable anchors with drag handles
- Touch and pen commenting: select with the native handles, then tap the floating **Comment** button when done (nothing pops up while you adjust)
- Rendered, raw, and diff views
- Hand-off prompt copying for one or multiple files

### Navigation and editing

- Multi-tab editing with session persistence and tab context menus
- File explorer, recent files, and native OS file picker
- Find in document (`Cmd+F`) with match navigation
- Table of contents with scroll spy
- Command palette (`Cmd+K`), keyboard shortcuts, and settings panel (`Cmd+,`)
- Resizable panels and right-click context menus

### Rendering and integrations

- Real-time reload via SSE when files change externally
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

## Permissions

By default, md-redline can read any markdown file in your home directory. The first time you run `mdr` (or the first time after upgrading from a version without the trusted-roots feature), your home folder is added to a trusted-roots list at `~/.md-redline.json`. Files outside your home directory (`/tmp`, mounted volumes, system paths) require an explicit permission grant via the OS folder picker the first time you open them. Granted folders are remembered across restarts.

To use the strict per-folder model instead, run `mdr --restrict` once after install. This creates a `~/.md-redline.json` with no default trust, and you'll grant each folder explicitly the first time you open a file in it.

File saves use atomic write-then-rename and mtime-based conflict detection to prevent data loss from concurrent edits. Mermaid SVG output is sanitized via DOMPurify before rendering. Only run md-redline in environments you trust.

## Configuration

All of these environment variables are optional.

| Variable                      | Default                             | Purpose                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MD_REDLINE_BROWSER`          | OS default browser                  | Command used to open the review URL. Set it to a specific browser binary (for example `MD_REDLINE_BROWSER=firefox`); it is spawned with the URL as its argument. The older `MDR_BROWSER` still works: it is used whenever this one is unset or blank.                                                                                                                                                                |
| `MD_REDLINE_PORT` (or `PORT`) | `6373`                              | Port for the API server. Unset, it scans up to 10 ports upward from 6373 if that one is taken. Set through `MD_REDLINE_PORT`, it means that instance only: `mdr` uses or starts a server on exactly that port, and `mdr --stop` stops only that one. `PORT` also sets it but stays lenient, since other apps export it too. `MD_REDLINE_PORT` wins when both are set; a blank one defers to `PORT`.                  |
| `MD_REDLINE_VITE_PORT`        | `5188`                              | Port for the Vite dev client (development only).                                                                                                                                                                                                                                                                                                                                                                     |
| `MD_REDLINE_HOME`             | your OS home directory              | Base directory for md-redline's preferences file (`.md-redline.json`, which stores trusted roots and the update-check cache).                                                                                                                                                                                                                                                                                        |
| `MD_REDLINE_CLIENT_ID`        | a new ID for each `mdr mcp` process | Identifies one agent session to `mdr mcp`. Set it once per agent session when a tool starts a fresh `mdr mcp` for every call (for example [mcp2cli](https://github.com/nilslice/mcp2cli) or a shell loop), so reopening the same files reuses that agent's review instead of starting another. Don't set it machine-wide (in a shell profile, say): every agent would then share one review. At most 256 characters. |
| `MD_REDLINE_REGISTRY_URL`     | public npm registry                 | Registry base URL used for the background update check.                                                                                                                                                                                                                                                                                                                                                              |
| `MD_REDLINE_ALLOWED_HOSTS`    | unset                               | Comma-separated extra hostnames accepted by the Host-header check, so the loopback-bound server can sit behind a trusted reverse proxy. Read [Reaching md-redline from another device](#reaching-md-redline-from-another-device) before setting it.                                                                                                                                                                  |
| `NO_UPDATE_NOTIFIER` or `CI`  | unset                               | If either is present (any value, including empty), the background update check is disabled.                                                                                                                                                                                                                                                                                                                          |

### Reaching md-redline from another device

md-redline binds to `127.0.0.1` and has **no authentication of any kind**. That is
safe today because only your own machine can reach it.

`MD_REDLINE_ALLOWED_HOSTS` lets you put a reverse proxy in front of it
(`tailscale serve`, nginx, Caddy) and review from a tablet. It does not change the
bind address, so the proxy still runs on the same machine. It does change the
security boundary, from "my machine" to "anything that can reach the proxy".

Whatever reaches the proxy can read and write every markdown file under your
trusted roots, browse those directories, see their absolute paths and your recent
files, open native file pickers and reveal files in Finder **on your machine**,
answer agent review sessions, and shut the server down. There is no login.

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

A reachable client **cannot** widen its own filesystem access: trusted roots grow
only when you pick a file or folder in the native dialog, so the readable set
stays whatever you approved locally.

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

**Why a hostile page cannot drive these endpoints.** Every endpoint that changes
something is a `POST` or a `PUT` requiring a JSON content type, which a web page
cannot send to another origin without the browser asking this server for
permission first. That is what stops a page you visit, a link in a chat message,
or an image embedded in a markdown file you are reviewing from quietly triggering
an endpoint here. md-redline additionally rejects requests a browser labels
cross-site, but only as a second layer: clients that send no such metadata, like
the CLI and the MCP server, are deliberately unaffected.

**The full surface**, if you want to audit it: `GET`/`PUT /api/file`,
`GET /api/browse`, `GET /api/files`, `GET /api/asset`, `GET`/`PUT /api/preferences`,
`GET /api/config`, `GET /api/version`, `GET /api/platform`,
`POST /api/pick-file`, `POST /api/pick-folder`, `POST /api/reveal`,
`GET /api/watch`, `POST /api/shutdown`, and `/api/review-sessions/*`.
`POST /api/grant-access` only re-checks a path against roots you already approved
rather than adding new ones.

</details>

## Troubleshooting

- **The agent says it has no mdr tools.** Restart your MCP client after `mdr mcp install`; most clients only discover new servers at launch. For non-Claude clients, confirm `mdr` is on the `PATH` the client actually uses (see MCP setup above).
- **The browser opened but the page will not load.** A stale server may be holding the port. Run `mdr --stop`, then reopen your file.
- **A review banner is stuck on screen.** Click **End review** (agent reviews) or **Cancel review** (your reviews). A session survives a server restart that comes back within a few minutes; comments always survive, since they live in the file.
- **Something went wrong mid-session.** The file is always the source of truth. Comments and agent questions live in the markdown itself as `<!-- @comment{...} -->` markers, so you can read, edit, or delete them in any editor, and the agent is always told to re-read the file when a session ends unexpectedly.

## Development

### From source

```bash
git clone https://github.com/dejuknow/md-redline.git
cd md-redline
npm install
npm run dev
```

Open the local URL printed by Vite (usually `http://localhost:5188`).

### Scripts

```bash
npm run dev          # Start dev server
npm run lint         # Lint
npm test             # Production build + unit tests
npm run test:e2e     # Playwright E2E tests
npm run build        # Production build
```

### Agent eval

The eval harness tests whether AI agents correctly read, address, and remove inline comments.

- `npm run eval:dry` validates eval fixtures
- `npm run eval` runs the full eval harness
- See [eval/README.md](./eval/README.md) for details

## Architecture

```text
bin/md-redline             CLI entry point (invoked as `mdr` or `md-redline`)
bin/cli.js                 CLI implementation behind that entry point
server/index.ts            Hono server for file I/O, browsing, SSE, and local integrations
src/App.tsx                Main application shell
src/components/            Viewer, sidebar, raw view, diff view, TOC, explorer, settings, etc.
src/hooks/                 State, persistence, selection, file watching, drag handles, tabs
src/lib/comment-parser.ts  Inline comment parsing and mutation helpers
src/markdown/pipeline.ts   Markdown rendering pipeline
eval/                      Eval harness for agent behavior against inline comments
e2e/                       Playwright end-to-end coverage
```

## License

[MIT](./LICENSE)
