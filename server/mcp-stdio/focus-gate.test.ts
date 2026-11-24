import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { listTools, MDR_TOOLS } from './server';
import { handleFocusToolCall } from './handler';
import type { MdrClient } from './types';

const homes: string[] = [];
function home(settings?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'mdr-focus-gate-'));
  homes.push(dir);
  if (settings) writeFileSync(join(dir, '.md-redline.json'), JSON.stringify({ settings }));
  return dir;
}
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

const names = (tools: ReadonlyArray<{ name: string }>) => tools.map((t) => t.name);

describe('ListTools focus gate', () => {
  it('omits mdr_request_decisions when no preferences exist', () => {
    expect(names(listTools(home()))).not.toContain('mdr_request_decisions');
  });

  it('omits mdr_request_decisions when the setting is off', () => {
    expect(names(listTools(home({ enableFocus: false })))).not.toContain('mdr_request_decisions');
  });

  it('lists mdr_request_decisions when the setting is on', () => {
    expect(names(listTools(home({ enableFocus: true })))).toContain('mdr_request_decisions');
  });

  it('keeps every other tool either way', () => {
    const others = names(MDR_TOOLS).filter((n) => n !== 'mdr_request_decisions');
    expect(names(listTools(home()))).toEqual(others);
  });

  it('has no side effects: writes nothing to the home directory', () => {
    const h = home();
    listTools(h);
    expect(readdirSync(h)).toEqual([]);
  });
});

describe('handleFocusToolCall focus gate', () => {
  it('returns the off message and touches nothing when the setting is off', async () => {
    const client = {
      grantAccess: vi.fn(),
      createSession: vi.fn(),
      postFocus: vi.fn(),
    } as unknown as MdrClient;
    const openInBrowser = vi.fn();
    const result = await handleFocusToolCall(
      {
        filePath: '/abs/spec.md',
        decisions: [
          {
            anchor: 'a',
            question: 'q',
            why: 'w',
            stakes: 'blocks',
            options: [{ label: 'A' }, { label: 'B' }],
          },
        ],
      },
      { client, openInBrowser, baseUrl: 'http://x', focusEnabled: () => false },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]).toEqual({
      type: 'text',
      text: 'Decision cards are off. Turn on "Decision cards (beta)" in md-redline settings.',
    });
    expect(client.grantAccess).not.toHaveBeenCalled();
    expect(client.createSession).not.toHaveBeenCalled();
    expect(client.postFocus).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
  });
});
