import { readFileSync, writeFileSync } from 'node:fs';
import { MDR_TOOLS } from '../../server/mcp-stdio/server.js';
import { validateFocusInput } from '../../server/mcp-stdio/validate.js';
import type { CaptureCall, CaptureFile } from './types.js';

export const CRITIQUE_TOOL = 'mdr_critique';

/** Env var that tells the capture server where to append calls. */
export const CAPTURE_ENV = 'MDR_CRITIQUE_CAPTURE';

/** Env var with an A/B sentence added to the tool description (`--extra-guidance`). */
export const EXTRA_GUIDANCE_ENV = 'MDR_CRITIQUE_EXTRA_GUIDANCE';

/** Text with an extra paragraph of guidance, or the text unchanged. */
export function withExtraGuidance(text: string, extra?: string): string {
  const e = extra?.trim();
  return e ? `${text}\n\n${e}` : text;
}

/**
 * The tools the capture server advertises: exactly the real `mdr_critique`
 * entry, so a change to its description or schema reaches the eval unchanged.
 */
export function critiqueTools(extraGuidance?: string): (typeof MDR_TOOLS)[number][] {
  const tools = MDR_TOOLS.filter((t) => t.name === CRITIQUE_TOOL);
  if (tools.length !== 1) {
    throw new Error(
      `expected exactly one ${CRITIQUE_TOOL} entry in MDR_TOOLS, found ${tools.length}`,
    );
  }
  if (!extraGuidance?.trim()) return tools;
  return tools.map((t) => ({ ...t, description: withExtraGuidance(t.description, extraGuidance) }));
}

/** What the real server says when the user skips every card. */
export function skippedAllText(n: number): string {
  return `mdr_critique: user decided 0 of ${n} decision(s). All ${n} skipped; they stay in the file for later. Stop here.`;
}

export interface ToolResult {
  isError?: boolean;
  content: { type: 'text'; text: string }[];
}

export interface CaptureDeps {
  append(call: CaptureCall): void;
  now?: () => Date;
}

/**
 * Handle one tools/call request. Pure apart from `deps.append`, so it can be
 * tested without stdio. Every `mdr_critique` call is recorded, valid or not,
 * so the scorer can count retries. An invalid call gets the real server's
 * isError text so the agent can fix it and try again; an unknown tool throws,
 * as the real server does.
 */
export function handleCaptureCall(name: string, args: unknown, deps: CaptureDeps): ToolResult {
  if (name !== CRITIQUE_TOOL) throw new Error(`Unknown tool: ${name}`);
  const at = (deps.now?.() ?? new Date()).toISOString();
  const v = validateFocusInput(args);
  if (!v.ok) {
    deps.append({ at, valid: false, error: v.error, arguments: args });
    return { isError: true, content: [{ type: 'text', text: `mdr_critique: ${v.error}` }] };
  }
  deps.append({ at, valid: true, arguments: args, input: v.value });
  return { content: [{ type: 'text', text: skippedAllText(v.value.decisions.length) }] };
}

export function readCaptureFile(path: string): CaptureFile {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    return { calls: [] };
  }
  const parsed = JSON.parse(raw) as CaptureFile;
  return { calls: Array.isArray(parsed.calls) ? parsed.calls : [] };
}

/** Append one call to the capture file, creating it on first use. */
export function appendCaptureFile(path: string, call: CaptureCall): void {
  const file = readCaptureFile(path);
  file.calls.push(call);
  writeFileSync(path, JSON.stringify(file, null, 2));
}
