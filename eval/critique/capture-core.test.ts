import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateFocusInput } from '../../server/mcp-stdio/validate.js';
import {
  ALLOWED_TOOLS,
  buildAgentArgs,
  buildAgentPrompt,
  buildMcpConfig,
  CAPTURE_SERVER,
  TSX_BIN,
} from './agent.js';
import {
  CAPTURE_ENV,
  EXTRA_GUIDANCE_ENV,
  appendCaptureFile,
  critiqueTools,
  handleCaptureCall,
  readCaptureFile,
  skippedAllText,
} from './capture-core.js';
import type { CaptureCall } from './types.js';

const VALID = {
  filePath: '/tmp/input.md',
  author: 'Claude',
  decisions: [
    {
      anchor: 'Up to 3',
      question: 'How many seats?',
      why: 'Sections disagree.',
      stakes: 'shapes',
      options: [{ label: '3' }, { label: '5' }],
    },
    {
      anchor: 'Taxwise',
      question: 'Move the date?',
      why: 'Contract unsigned.',
      stakes: 'blocks',
      options: [{ label: 'Move' }, { label: 'Keep' }],
    },
  ],
};

function harness() {
  const calls: CaptureCall[] = [];
  const deps = { append: (c: CaptureCall) => calls.push(c), now: () => new Date(0) };
  return { calls, deps };
}

describe('critiqueTools', () => {
  it('advertises exactly the real mdr_critique entry', () => {
    const tools = critiqueTools();
    expect(tools.map((t) => t.name)).toEqual(['mdr_critique']);
    expect(tools[0].description).toContain('DECISIONS');
  });
});

describe('handleCaptureCall', () => {
  it('records a valid call and returns the all-skipped text', () => {
    const { calls, deps } = harness();
    const result = handleCaptureCall('mdr_critique', VALID, deps);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe(
      'mdr_critique: user decided 0 of 2 decision(s). All 2 skipped; they stay in the file for later. Stop here.',
    );
    expect(result.content[0].text).toBe(skippedAllText(2));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ valid: true, at: new Date(0).toISOString() });
    expect(calls[0].input?.decisions).toHaveLength(2);
  });

  it('records an invalid call and returns the real validator error as isError', () => {
    const { calls, deps } = harness();
    const bad = { ...VALID, decisions: [{ ...VALID.decisions[0], options: [{ label: 'only' }] }] };
    const expected = validateFocusInput(bad);
    expect(expected.ok).toBe(false);
    const result = handleCaptureCall('mdr_critique', bad, deps);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(`mdr_critique: ${expected.ok ? '' : expected.error}`);
    expect(calls).toEqual([
      expect.objectContaining({ valid: false, error: expected.ok ? '' : expected.error }),
    ]);
  });

  it('rejects a suggestion without unless, as the real server does', () => {
    const { deps } = harness();
    const bad = { ...VALID, decisions: [{ ...VALID.decisions[0], suggested: 0 }] };
    expect(handleCaptureCall('mdr_critique', bad, deps).content[0].text).toMatch(
      /unless is required/,
    );
  });

  it('throws on an unknown tool without recording it', () => {
    const { calls, deps } = harness();
    expect(() => handleCaptureCall('mdr_ask', {}, deps)).toThrow(/Unknown tool: mdr_ask/);
    expect(calls).toHaveLength(0);
  });
});

describe('capture file', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('reads as empty before the first call and appends in order', () => {
    dir = mkdtempSync(join(tmpdir(), 'capture-test-'));
    const path = join(dir, 'capture.json');
    expect(readCaptureFile(path)).toEqual({ calls: [] });
    appendCaptureFile(path, { at: 'a', valid: false, error: 'x', arguments: {} });
    appendCaptureFile(path, { at: 'b', valid: true, arguments: {} });
    expect(readCaptureFile(path).calls.map((c) => c.at)).toEqual(['a', 'b']);
  });
});

describe('agent invocation', () => {
  it('registers only the capture server as mdr, with the capture path in env', () => {
    const cfg = buildMcpConfig('/tmp/cap.json');
    expect(Object.keys(cfg.mcpServers)).toEqual(['mdr']);
    expect(cfg.mcpServers.mdr).toEqual({
      command: TSX_BIN,
      args: [CAPTURE_SERVER],
      env: { [CAPTURE_ENV]: '/tmp/cap.json' },
    });
    expect(TSX_BIN).toMatch(/node_modules[\\/]\.bin[\\/]tsx$/);
  });
  it('pins the model, uses a strict MCP config, and allows only Read and mdr_critique', () => {
    const args = buildAgentArgs('the prompt', 'some-model', '/tmp/mcp.json');
    expect(args.slice(0, 2)).toEqual(['-p', 'the prompt']);
    expect(args[args.indexOf('--model') + 1]).toBe('some-model');
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--mcp-config') + 1]).toBe('/tmp/mcp.json');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(ALLOWED_TOOLS);
    expect(ALLOWED_TOOLS).toBe('Read,mcp__mdr__mdr_critique');
  });
  it('adds --extra-guidance to both the prompt and the tool description, and nothing without it', () => {
    const extra = 'Aim for about 10 decisions.';
    expect(buildAgentPrompt('/tmp/x.md', extra).endsWith(`\n\n${extra}`)).toBe(true);
    expect(buildAgentPrompt('/tmp/x.md')).not.toContain(extra);
    expect(critiqueTools(extra)[0].description.endsWith(`\n\n${extra}`)).toBe(true);
    expect(critiqueTools()[0].description).not.toContain(extra);
    expect(buildMcpConfig('/tmp/cap.json', extra).mcpServers.mdr.env).toEqual({
      [CAPTURE_ENV]: '/tmp/cap.json',
      [EXTRA_GUIDANCE_ENV]: extra,
    });
  });
});
