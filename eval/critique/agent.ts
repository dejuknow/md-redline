import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTriagePrompt } from '../../src/lib/agent-prompts.js';
import { CAPTURE_ENV, EXTRA_GUIDANCE_ENV, withExtraGuidance } from './capture-core.js';
import { runClaudeCommand } from './claude.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
export const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
export const CAPTURE_SERVER = join(HERE, 'capture-server.ts');

export const ALLOWED_TOOLS = 'Read,mcp__mdr__mdr_critique';

/** The MCP config registering the capture server as `mdr`. */
export function buildMcpConfig(capturePath: string, extraGuidance?: string) {
  return {
    mcpServers: {
      mdr: {
        command: TSX_BIN,
        args: [CAPTURE_SERVER],
        env: {
          [CAPTURE_ENV]: capturePath,
          ...(extraGuidance?.trim() ? { [EXTRA_GUIDANCE_ENV]: extraGuidance } : {}),
        },
      },
    },
  };
}

/**
 * The prompt the Critique button copies, plus the `--extra-guidance` paragraph
 * when an A/B run gives one.
 */
export function buildAgentPrompt(filePath: string, extraGuidance?: string): string {
  return withExtraGuidance(buildTriagePrompt({ filePath }), extraGuidance);
}

export function buildAgentArgs(prompt: string, model: string, mcpConfigPath: string): string[] {
  return [
    '-p',
    prompt,
    '--model',
    model,
    '--strict-mcp-config',
    '--mcp-config',
    mcpConfigPath,
    '--allowedTools',
    ALLOWED_TOOLS,
  ];
}

/**
 * Run the agent on `inputPath` (inside `tempDir`) and resolve with its stdout.
 * Calls land in `capturePath` via the capture server.
 */
export async function runCritiqueAgent(opts: {
  tempDir: string;
  inputPath: string;
  capturePath: string;
  model: string;
  extraGuidance?: string;
}): Promise<string> {
  const mcpConfigPath = join(opts.tempDir, 'mcp-config.json');
  await writeFile(
    mcpConfigPath,
    JSON.stringify(buildMcpConfig(opts.capturePath, opts.extraGuidance), null, 2),
  );
  const args = buildAgentArgs(
    buildAgentPrompt(opts.inputPath, opts.extraGuidance),
    opts.model,
    mcpConfigPath,
  );
  return runClaudeCommand(args, opts.tempDir);
}
