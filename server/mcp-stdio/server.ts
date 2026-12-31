import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { createMdrClient } from './client';
import {
  handleAskToolCall,
  handleAddFilesToolCall,
  handleBaselineToolCall,
  handleFocusToolCall,
  handleRequestReviewToolCall,
  handleReviewToolCall,
  handleWaitToolCall,
} from './handler';
import { readPreferencesSync } from '../preferences';
import { resolveHomeDir } from '../env';
import type { RunMcpServerOptions } from './types';
import {
  validateAskInput,
  validateAddFilesInput,
  validateBaselineInput,
  validateFocusInput,
  validateRequestReviewInput,
  validateReviewInput,
  validateWaitInput,
} from './validate';

/**
 * The advertised tool inventory. Module scope rather than inline in the
 * ListTools handler so the descriptions can be asserted directly: they are
 * the only thing that decides which tool an agent reaches for, and a
 * subprocess round trip is a heavy way to read a string.
 */
export const MDR_TOOLS = [
  {
    name: 'mdr_request_review',
    description:
      'Open markdown files in mdr (md-redline) so the USER can review them and ' +
      'leave comments for you to address, or continue an existing review ' +
      'session. Use this whenever the user wants to read, review, or comment on ' +
      'a doc themselves, including phrasings like "I want to review X in mdr", ' +
      '"open X so I can comment", or "let me look at X". The user is the ' +
      'reviewer here; you wait and then address what they write. ' +
      'To start a new review, pass filePaths. ' +
      'If you are about to edit or create files the user will review, call mdr_baseline ' +
      'before touching them so the user can see a diff of your changes. Calling it ' +
      'after you have edited does not help: the copy would already include your edits. ' +
      'To continue after addressing a batch of comments, or to re-poll while ' +
      'the user is still reviewing, pass the sessionId from the previous result ' +
      '(without filePaths). If the result says the user has not finished yet, ' +
      'call again with the same sessionId to keep waiting. ' +
      'IMPORTANT: while this tool is waiting (no "batch" or "done" result has ' +
      'arrived yet, or you are between batches), you do not have permission to ' +
      'read, open, edit, or otherwise act on the files under review using ' +
      'other tools. The user is actively writing @comment markers into those ' +
      'files; reading them yourself will surface unsubmitted markers you must ' +
      'not address. Once a "batch" or "done" result arrives you may read/edit ' +
      'the files, but only to address the comments listed in that result — ' +
      'ignore any other @comment markers you encounter in the file.',
    inputSchema: {
      type: 'object',
      properties: {
        filePaths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Absolute paths to markdown files to review (for new sessions).',
        },
        enableResolve: {
          type: 'boolean',
          description: 'Whether to use the resolve workflow (open/resolved states).',
        },
        sessionId: {
          type: 'string',
          description:
            'Session ID from a previous batch result. Pass this (without filePaths) ' +
            'to wait for the next batch of comments after addressing the previous batch.',
        },
      },
    },
  },
  {
    name: 'mdr_ask',
    description:
      'Ask the user one or more questions anchored to specific text in a file ' +
      'inside an active review session. Each question becomes an inline marker the user ' +
      'sees and can reply to in the md-redline UI. Returns with the reply text as soon ' +
      'as the user has answered every question, or with whatever partial replies exist ' +
      'when they end the review (End review), or empty-handed if the ' +
      'session ends another way. Replies also land in the marker threads on disk, so ' +
      'when this tool returns without reply text you should re-read the file(s) before ' +
      'concluding the user did not answer. Use this when a comment is unclear, or when ' +
      'you hit a planning fork while editing. Prefer asking over guessing when the right ' +
      'answer would meaningfully change your edit.\n\n' +
      'To ask on a thread that already exists (e.g. to answer a Discuss verdict from ' +
      'mdr_critique), give its `commentId` instead of `anchor`: your question is added to ' +
      'that thread as your reply, and the reply the user writes after it comes back here.\n\n' +
      'Only one mdr_ask can be pending per session at a time. If this returns ' +
      '"a previous mdr_ask is still pending", post a reply to the prior question ' +
      'via mdr_comment — pass this same `sessionId` plus a `replies:` payload ' +
      'targeting that commentId, which resolves the pending ask in-place without ' +
      'opening a second session — and then retry mdr_ask with your new questions.',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'questions'],
      properties: {
        sessionId: {
          type: 'string',
          description:
            'Session ID from a previous mdr_comment call, or the sessionId of an ' +
            'active mdr_request_review handoff, or the Session ID returned by mdr_critique. All work: asking a clarifying ' +
            'question about a comment the user left during their own review is ' +
            'the primary use case.',
        },
        questions: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['filePath', 'text'],
            properties: {
              filePath: {
                type: 'string',
                description: 'Absolute path to a file in the session.',
              },
              anchor: {
                type: 'string',
                description:
                  'Exact text in the file the question refers to. Give this or commentId, not both.',
              },
              commentId: {
                type: 'string',
                description:
                  'Ask on an existing comment thread, e.g. to answer a Discuss verdict from mdr_critique.',
              },
              text: { type: 'string', description: 'Your question.' },
              author: {
                type: 'string',
                description:
                  'Your agent name (e.g. "Claude"). Shown in the mdr UI so users running multiple agents can tell who asked.',
              },
              contextBefore: { type: 'string' },
              contextAfter: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'mdr_comment',
    description:
      'Post YOUR OWN comments into markdown files for the user to read. ' +
      'Use this when the user asks YOU to review a doc and leave feedback on it.\n\n' +
      'If instead the user wants to review a doc THEMSELVES and have you address ' +
      'what they write ("I want to review X in mdr", "let me review X", "open X ' +
      'so I can comment"), call mdr_request_review, NOT this tool. The word ' +
      '"review" in those requests describes what the user is about to do, not ' +
      'what you should do. This tool writes your comments into their file, which ' +
      'is the opposite of what they asked for.\n\n' +
      'Returns IMMEDIATELY after posting (never blocks). In the `filePaths` form ' +
      'the returned `sessionId` MUST be passed to mdr_wait afterward to block until ' +
      'the user clicks End review — that is a two-tool flow: mdr_comment (post) → mdr_wait ' +
      '(block). This does NOT apply to the `sessionId` form below, which posts into ' +
      'a session you did not open; mdr_wait rejects user-origin sessions. Skipping ' +
      "mdr_wait leaves the review open on the user's screen until they end it; you " +
      'will not see their replies or edits before continuing, and any user feedback ' +
      'will be invisible to you for this turn.\n\n' +
      'The comments appear as inline markers anchored to specific text, which ' +
      'the user can then address.\n\n' +
      'Comments are anchored to exact text in the rendered document (not the ' +
      'raw markdown). For text inside Mermaid diagrams or markdown-formatted ' +
      'spans, the renderer will fall back to label/stripped matching.\n\n' +
      'Include `author` on each comment/reply identifying yourself (e.g. ' +
      "'Claude', 'Codex', 'Gemini'). This appears in the mdr UI so the user " +
      'knows which agent left the feedback.\n\n' +
      'To reply inside a review the user already has open — the session from an ' +
      'mdr_request_review handoff, or one this tool returned earlier — pass ' +
      '`sessionId` instead of `filePaths`. The batch lands in that session and no ' +
      'second tab or banner appears. Use it whenever you are replying as you work ' +
      'rather than posting a fresh review; the filePaths form always opens its own ' +
      'session.',
    inputSchema: {
      type: 'object',
      properties: {
        filePaths: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description:
            'Absolute paths to markdown files to review. Opens a new session. ' +
            'Omit when passing sessionId.',
        },
        sessionId: {
          type: 'string',
          description:
            'Post into this existing session instead of opening a new one. ' +
            'Accepts the sessionId of an active mdr_request_review handoff or of a ' +
            'previous mdr_comment call. Mutually exclusive with filePaths.',
        },
        comments: {
          type: 'array',
          items: {
            type: 'object',
            required: ['filePath', 'anchor', 'text'],
            properties: {
              filePath: { type: 'string' },
              anchor: {
                type: 'string',
                description: 'Exact text in the file the comment refers to.',
              },
              text: { type: 'string', description: 'The feedback.' },
              author: {
                type: 'string',
                description: 'Your agent name (e.g. "Claude"). Shown in the mdr UI.',
              },
              contextBefore: { type: 'string' },
              contextAfter: { type: 'string' },
            },
          },
        },
        replies: {
          type: 'array',
          items: {
            type: 'object',
            required: ['filePath', 'commentId', 'text'],
            properties: {
              filePath: { type: 'string' },
              commentId: {
                type: 'string',
                description: 'ID of an existing top-level comment.',
              },
              text: { type: 'string' },
              author: {
                type: 'string',
                description: 'Your agent name (e.g. "Claude"). Shown in the mdr UI.',
              },
            },
          },
        },
        enableResolve: { type: 'boolean' },
      },
    },
  },
  {
    name: 'mdr_wait',
    description:
      'Block until the user has finished engaging with an mdr_comment session. ' +
      'Call this once after you have posted all your feedback batches via mdr_comment. ' +
      'Returns when the user clicks End review in the mdr UI. ' +
      'If the wait times out (90s), returns {status:"pending"} — call mdr_wait again ' +
      'with the same sessionId to keep waiting. ' +
      'After this returns {status:"done"}, read the file(s) to see the user\'s ' +
      'replies, deletions, and resolutions.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: {
          type: 'string',
          description: 'Session ID returned by mdr_comment.',
        },
      },
    },
  },
  {
    name: 'mdr_add_files',
    description:
      'Add markdown files to a review session that is already open in mdr ' +
      '(md-redline), without starting a new one. Use it when the reviewer asks ' +
      'for another file mid-review, or when you need to comment on a file the ' +
      'session does not cover yet. Works for sessions from mdr_request_review and ' +
      "mdr_comment alike. The reviewer's mdr tab opens the new files. Returns " +
      'immediately; carry on with the same sessionId as before. A session that ' +
      'has ended cannot take more files: start a new review instead.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'The open session to add the files to.',
        },
        filePaths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 64,
          description:
            'Absolute paths to the markdown files to add. Files the session already covers are skipped.',
        },
      },
      required: ['sessionId', 'filePaths'],
    },
  },
  {
    name: 'mdr_baseline',
    description:
      'Call this BEFORE you edit markdown files the user will later review in mdr ' +
      '(md-redline). It saves a copy of each file as it is right now so the ' +
      "reviewer's diff can show exactly what you changed. Returns immediately. " +
      'Include files you are about to create (their folder need not exist yet); ' +
      'they are saved as empty. Do not call ' +
      'it after you have already edited a file: the copy would already contain your ' +
      'changes. Workflow: mdr_baseline (before editing) -> edit the files -> ' +
      'mdr_request_review. At most 64 files per call. If the reviewer already has a ' +
      'before point for a file from an earlier handoff or review, that one is kept.',
    inputSchema: {
      type: 'object',
      properties: {
        filePaths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 64,
          description: 'Absolute paths to the markdown files you are about to edit.',
        },
        agentName: {
          type: 'string',
          description:
            'Your agent name (e.g. "Claude"). Shown in the diff label; longer than 64 characters is cut.',
        },
      },
      required: ['filePaths'],
    },
  },
  {
    name: 'mdr_critique',
    description:
      'Hand the user a deck of DECISIONS about one markdown file and block until they send ' +
      'their verdicts. Use this when the user asks you to triage a long document or find the decisions they need to make ' +
      '(a PRD, a spec, a plan) so they can decide without reading ' +
      'every sentence. Read the file first, then post one decision per card: a question a reader ' +
      'can answer without reading the whole document, 2 to 4 options that are genuinely different ' +
      '(when the document already states the current behavior and keeping it is a real choice, make ' +
      '"Keep current behavior" one of them), ' +
      "a suggested option only when you have a reason (put the reason in that option's detail), a " +
      '"why" written for someone who has not read the section, and honest stakes (most decisions ' +
      'are not "blocks"). Set each decision\'s anchor to the exact text it is about; "cites" may name other ' +
      'passages it rests on (at most 5). A suggested option also needs "unless": what would make it the wrong call. ' +
      'Post only decisions that would change what gets built: leave out questions the document already answers, ' +
      'duplicates, and choices it has settled, unless you can name a concrete conflict or consequence it leaves ' +
      'unresolved. Stop when you run out; 30 decisions per deck is the hard limit, not a target. If none ' +
      'qualify, do not call this tool: tell the user so instead. The user sees the cards one at a time in ' +
      'md-redline and sends the whole deck at once; the result lists each verdict (an option, an own ' +
      "answer in the reader's words, Discuss with a note, or skipped). Only one deck or mdr_ask can be " +
      'pending per session. Picked options and own answers are resolved in the file; Discuss threads stay open; skipped decisions stay for the user to decide later, so leave them alone. An own answer is final: apply ' +
      'it as written. Answer each Discuss verdict after this call with mdr_ask, ' +
      "passing that decision's commentId and the returned Session ID.\n\n" +
      'When the decisions come up in a session that is already open with the user, pass its `sessionId`: ' +
      'the deck goes into that session instead of a second one beside it, the answers still come back ' +
      'from this call, and the session stays open afterward, so go on with it as the result says.',
    inputSchema: {
      type: 'object',
      required: ['filePath', 'decisions'],
      properties: {
        filePath: { type: 'string', description: 'Absolute path to the markdown file.' },
        sessionId: {
          type: 'string',
          description:
            'Post the deck into this open session instead of a new one. Accepts the sessionId of ' +
            'an active mdr_request_review handoff or of a previous mdr_comment call, or the Session ' +
            'ID this tool returned. filePath must be one of its files (mdr_add_files adds one).',
        },
        author: {
          type: 'string',
          description: 'Your agent name (e.g. "Claude"), shown on every card.',
        },
        decisions: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          items: {
            type: 'object',
            required: ['anchor', 'question', 'why', 'stakes', 'options'],
            properties: {
              anchor: {
                type: 'string',
                description: 'Exact text in the file this decision is about.',
              },
              contextBefore: { type: 'string' },
              contextAfter: { type: 'string' },
              question: {
                type: 'string',
                description: 'One sentence the user answers by picking an option.',
              },
              why: {
                type: 'string',
                description: '2-3 sentences: what is at stake, what it conflicts with.',
              },
              stakes: { type: 'string', enum: ['blocks', 'shapes', 'minor'] },
              options: {
                type: 'array',
                minItems: 2,
                maxItems: 4,
                items: {
                  type: 'object',
                  required: ['label'],
                  properties: { label: { type: 'string' }, detail: { type: 'string' } },
                },
              },
              suggested: {
                type: 'integer',
                description: 'Index of the option you recommend, if any.',
              },
              unless: {
                type: 'string',
                description: 'Required with suggested: what would make the suggestion wrong.',
              },
              cites: {
                type: 'array',
                maxItems: 5,
                items: {
                  type: 'object',
                  required: ['anchor'],
                  properties: { anchor: { type: 'string' }, note: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
  },
];

const FOCUS_TOOL = 'mdr_critique';

/**
 * The tools this agent may see right now. Reads the reader's saved preference
 * straight from disk on every call: no server start, no HTTP, no writes. The
 * beta tool is advertised only while "Critique (beta)" is on.
 */
export function listTools(homeDir: string): typeof MDR_TOOLS {
  const on = readPreferencesSync(homeDir).settings?.enableFocus === true;
  return on ? MDR_TOOLS : MDR_TOOLS.filter((t) => t.name !== FOCUS_TOOL);
}

/**
 * Wire the MCP SDK Server with stdio transport and register the
 * `mdr_request_review` tool. This is the only module that imports
 * from `@modelcontextprotocol/sdk`; the handler and client stay
 * SDK-agnostic for testability.
 */
export async function runMcpServer(opts: RunMcpServerOptions): Promise<void> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const server = new Server(
    { name: 'md-redline', version: '0.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools(homeDir) }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    await opts.ensureServerRunning();
    const baseUrl = opts.getBaseUrl();

    const progressToken = request.params._meta?.progressToken;
    let progressCounter = 0;
    const sendProgress =
      progressToken !== undefined
        ? (message: string) => {
            progressCounter += 1;
            void server
              .notification({
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress: progressCounter,
                  message,
                },
              })
              .catch(() => {
                // Notification failures are non-fatal.
              });
          }
        : undefined;

    const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
    const client = createMdrClient(baseUrl);

    if (request.params.name === 'mdr_request_review') {
      const validation = validateRequestReviewInput(request.params.arguments);
      if (!validation.ok) throw new Error(`Invalid input: ${validation.error}`);
      const result = await handleRequestReviewToolCall(validation.value, {
        client,
        openInBrowser: opts.openInBrowser,
        baseUrl,
        sendProgress,
        signal,
      });
      return result as CallToolResult;
    }

    if (request.params.name === 'mdr_ask') {
      const validation = validateAskInput(request.params.arguments);
      if (!validation.ok) throw new Error(`Invalid input: ${validation.error}`);
      const result = await handleAskToolCall(validation.value, { client, sendProgress, signal });
      return result as CallToolResult;
    }

    // `mdr_review` is the old name, accepted but not advertised. A saved
    // prompt or a pinned agent config naming it still works; nothing in
    // tools/list offers it, so it cannot compete with mdr_request_review for
    // "I want to review X in mdr", which is why the tool was renamed.
    //
    // The result text says `mdr_comment:` either way, deliberately. It names
    // the tool that ran, and a caller reaching it through the old name is
    // running this one; seeing the canonical name is the only migration hint
    // a client on a stale config ever gets.
    if (request.params.name === 'mdr_comment' || request.params.name === 'mdr_review') {
      const validation = validateReviewInput(request.params.arguments);
      if (!validation.ok) throw new Error(`Invalid input: ${validation.error}`);
      const result = await handleReviewToolCall(validation.value, {
        client,
        openInBrowser: opts.openInBrowser,
        baseUrl,
        sendProgress,
        signal,
      });
      return result as CallToolResult;
    }

    if (request.params.name === 'mdr_wait') {
      const validation = validateWaitInput(request.params.arguments);
      if (!validation.ok) throw new Error(`Invalid input: ${validation.error}`);
      const result = await handleWaitToolCall(validation.value, { client, sendProgress, signal });
      return result as CallToolResult;
    }

    if (request.params.name === 'mdr_add_files') {
      const validation = validateAddFilesInput(request.params.arguments);
      if (!validation.ok) throw new Error(`Invalid input: ${validation.error}`);
      const result = await handleAddFilesToolCall(validation.value, { client });
      return result as CallToolResult;
    }

    if (request.params.name === 'mdr_baseline') {
      const validation = validateBaselineInput(request.params.arguments);
      if (!validation.ok) throw new Error(`Invalid input: ${validation.error}`);
      const result = await handleBaselineToolCall(validation.value, { client });
      return result as CallToolResult;
    }

    if (request.params.name === 'mdr_critique') {
      const v = validateFocusInput(request.params.arguments);
      if (!v.ok)
        return {
          isError: true,
          content: [{ type: 'text', text: `mdr_critique: ${v.error}` }],
        } as CallToolResult;
      return (await handleFocusToolCall(v.value, {
        client,
        openInBrowser: opts.openInBrowser,
        baseUrl,
        sendProgress,
        signal,
        focusEnabled: () => readPreferencesSync(homeDir).settings?.enableFocus === true,
      })) as CallToolResult;
    }

    throw new Error(`Unknown tool: ${request.params.name}`);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
