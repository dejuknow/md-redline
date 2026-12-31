// One live-update stream carries every file a page has open, so one of them on a
// drive that does not answer must not hold up the others (#571).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createAppFull } from './index';

/** Looking up what is under a folder named "asleep" waits for `awake`. */
const drive = vi.hoisted(() => ({ awake: Promise.resolve(), lookups: [] as string[] }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    realpath: async (path: string) => {
      if (path.includes('asleep')) {
        drive.lookups.push(path);
        await drive.awake;
      }
      return actual.realpath(path);
    },
  };
});

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-watch-')));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  // Named the way a cloud folder is, so the server knows them for one drive.
  const slow = join('Library', 'CloudStorage', 'asleep');
  await mkdir(join(dir, slow), { recursive: true });
  const [awake, first, second] = ['awake.md', join(slow, 'a.md'), join(slow, 'b.md')].map((f) =>
    join(dir, f),
  );
  for (const file of [awake, first, second]) await writeFile(file, 'v0\n');
  const { app, reviewSessions } = createAppFull({
    cwd: dir,
    homeDir: dir,
    platformName: 'linux',
  });
  cleanups.push(() => reviewSessions.dispose());
  drive.lookups = [];
  let wake!: () => void;
  drive.awake = new Promise((r) => (wake = r));
  cleanups.push(() => wake());

  /** Opens a stream; `text` is what has come in so far. */
  const watch = async (...files: string[]) => {
    const page = new AbortController();
    cleanups.push(() => page.abort());
    const query = files.map((f) => `path=${encodeURIComponent(f)}`).join('&');
    const response = await app.request(
      new Request(`http://localhost/api/watch?${query}`, { signal: page.signal }),
    );
    const seen = { status: response.status, text: '', leave: () => page.abort() };
    void response
      .body!.pipeTo(
        new WritableStream({
          write(chunk) {
            seen.text += new TextDecoder().decode(chunk);
          },
        }),
      )
      .catch(() => {});
    return seen;
  };
  return { awake, first, second, watch, wake };
}

const connected = (file: string) => `event: connected\ndata: ${JSON.stringify({ path: file })}`;

describe('a stream with a file on a drive that does not answer', () => {
  it('follows the others at once, and that one from when its drive answers', async () => {
    const { awake, first, watch, wake } = await setup();
    const page = await watch(first, awake);
    expect(page.status).toBe(200);
    await vi.waitFor(() => expect(page.text).toContain(connected(awake)));
    await writeFile(awake, 'v1\n');
    await vi.waitFor(() => expect(page.text).toContain('"content":"v1\\n"'), 4000);
    expect(page.text).not.toContain(first);

    wake();
    await vi.waitFor(() => expect(page.text).toContain(connected(first)));
    await writeFile(first, 'v2\n');
    await vi.waitFor(() => expect(page.text).toContain('"content":"v2\\n"'), 4000);
  });

  it('asks that drive one thing at a time, whatever pages there are', async () => {
    const { awake, first, second, watch, wake } = await setup();
    const left = await watch(first, second, awake);
    left.leave();
    const page = await watch(second, awake, first);
    await vi.waitFor(() => expect(page.text).toContain(connected(awake)));
    expect(drive.lookups).toEqual([first]);
    wake();
    await vi.waitFor(() => {
      expect(page.text).toContain(connected(first));
      expect(page.text).toContain(connected(second));
    });
    expect(left.text).not.toContain(first);
  });
});
