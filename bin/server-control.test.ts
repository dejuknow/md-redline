import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  buildKillCommand,
  checkServer,
  gracefulShutdown,
  killPort,
  serverMayBeUp,
  serverProbeOrder,
  stopServerOnPort,
} from './server-control.js';

describe('buildKillCommand', () => {
  it('scopes lsof to loopback LISTEN sockets on macOS/Linux', () => {
    // Must be scoped to 127.0.0.1: mdr binds IPv4 loopback only, and another
    // app (e.g. a Nest server on IPv6 *:PORT) can share the port number.
    // An unscoped lsof would SIGTERM that innocent process too.
    const cmd = buildKillCommand(3001, 'darwin');
    expect(cmd).toContain('lsof -iTCP@127.0.0.1:3001 -sTCP:LISTEN -t');
    expect(cmd).toContain('xargs kill');
  });

  it('lists the TCP sockets on Windows, for killPort to pick from', () => {
    expect(buildKillCommand(3001, 'win32')).toBe('netstat -ano -p TCP');
  });

  it('returns null for non-integer, zero, negative, or out-of-range ports', () => {
    expect(buildKillCommand(0, 'darwin')).toBeNull();
    expect(buildKillCommand(-1, 'darwin')).toBeNull();
    expect(buildKillCommand(65_536, 'darwin')).toBeNull();
    expect(buildKillCommand(3.5 as unknown as number, 'darwin')).toBeNull();
  });
});

describe('killPort', () => {
  it('invokes the loopback-scoped lsof command on macOS', () => {
    const exec = vi.fn();
    const ok = killPort(3001, { platform: 'darwin', exec });
    expect(ok).toBe(true);
    expect(exec).toHaveBeenCalledWith(
      expect.stringContaining('lsof -iTCP@127.0.0.1:3001 -sTCP:LISTEN -t'),
      expect.anything(),
    );
  });

  it('returns false for invalid ports without shelling out', () => {
    const exec = vi.fn();
    expect(killPort(0, { platform: 'darwin', exec })).toBe(false);
    expect(exec).not.toHaveBeenCalled();
  });

  it('returns false when exec throws and swallows the error', () => {
    const exec = vi.fn(() => {
      throw new Error('boom');
    });
    expect(killPort(3001, { platform: 'darwin', exec })).toBe(false);
  });

  it('on Windows parses netstat output and invokes taskkill per PID', () => {
    const netstatOutput = [
      '  TCP    127.0.0.1:3001         0.0.0.0:0              LISTENING       4242',
      '  TCP    127.0.0.1:3001         0.0.0.0:0              LISTENING       4242',
      '  TCP    127.0.0.1:3001         0.0.0.0:0              LISTENING       4243',
    ].join('\n');
    const exec = vi.fn((cmd: string) => {
      if (cmd.startsWith('netstat')) return netstatOutput;
      return '';
    });
    const ok = killPort(3001, { platform: 'win32', exec });
    expect(ok).toBe(true);
    const taskkillCalls = exec.mock.calls
      .map((c) => String(c[0]))
      .filter((c) => c.startsWith('taskkill'));
    expect(taskkillCalls).toEqual(
      expect.arrayContaining(['taskkill /PID 4242 /F', 'taskkill /PID 4243 /F']),
    );
    // Deduped — only two unique PIDs despite three lines.
    expect(taskkillCalls).toHaveLength(2);
  });

  it('on Windows stops only the listener on exactly that address and port', () => {
    const killed = (port: number, rows: string[]) => {
      const head = ['', 'Active Connections', '', '  Proto  Local Address  Foreign Address  State'];
      const exec = vi.fn((cmd: string) =>
        cmd.startsWith('netstat') ? [...head, ...rows, ''].join('\r\n') : '',
      );
      const ok = killPort(port, { platform: 'win32', exec });
      const pids = exec.mock.calls.flatMap(
        ([cmd]) => cmd.match(/^taskkill \/PID (\d+)/)?.[1] ?? [],
      );
      expect(ok).toBe(pids.length > 0);
      return pids;
    };
    const rows = [
      '  TCP    127.0.0.1:6373         0.0.0.0:0              LISTENING       101',
      '  TCP    127.0.0.1:63730        0.0.0.0:0              LISTENING       102',
      '  TCP    0.0.0.0:6373           0.0.0.0:0              LISTENING       103',
      '  TCP    127.0.0.1:50000        127.0.0.1:6373         ESTABLISHED     104',
      '  TCP    127.0.0.1:6373         127.0.0.1:50000        ESTABLISHED     101',
      '  TCP    127.0.0.1:6373         127.0.0.1:50001        TIME_WAIT       0',
    ];
    expect(killed(6373, rows)).toEqual(['101']);
    expect(killed(63730, rows)).toEqual(['102']);
    expect(killed(637, rows)).toEqual([]);
    // Windows writes the state in its own language.
    expect(
      killed(
        6373,
        rows.map((r) => r.replace('LISTENING', 'ABHÖREN  ')),
      ),
    ).toEqual(['101']);
  });
});

function mkResponse(
  ok: boolean,
  status = ok ? 200 : 500,
  json: unknown = { homeDir: '/Users/test' },
): Response {
  return {
    ok,
    status,
    json: async () => {
      if (json instanceof Error) throw json;
      return json;
    },
  } as unknown as Response;
}

describe('checkServer', () => {
  it('returns true on 2xx with mdr-shaped JSON', async () => {
    const fetchFn = vi.fn(async () => mkResponse(true));
    await expect(checkServer(3001, { fetchFn })).resolves.toBe(true);
    // Probe 127.0.0.1, never `localhost`: the server binds IPv4 loopback,
    // but `localhost` resolves to ::1 first, so with an IPv6 listener from
    // another app on the same port the probe would hit that app instead
    // and the CLI would go blind to its own healthy server.
    expect(fetchFn).toHaveBeenCalledWith(
      'http://127.0.0.1:3001/api/config',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('returns false on non-2xx', async () => {
    const fetchFn = vi.fn(async () => mkResponse(false, 500));
    await expect(checkServer(3001, { fetchFn })).resolves.toBe(false);
  });

  it('returns false when fetch rejects', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(checkServer(3001, { fetchFn })).resolves.toBe(false);
  });

  it('returns false when response is 200 but not JSON (e.g. Next.js dev server)', async () => {
    // Other dev servers (Next.js, etc.) return 200 with HTML for unknown
    // paths. Without shape validation, port scanning would mistake them for
    // mdr and the browser open would hit a 404 on the wrong app.
    const fetchFn = vi.fn(async () => mkResponse(true, 200, new Error('not JSON')));
    await expect(checkServer(3001, { fetchFn })).resolves.toBe(false);
  });

  it('returns false when JSON lacks mdr-specific fields', async () => {
    const fetchFn = vi.fn(async () => mkResponse(true, 200, { foo: 'bar' }));
    await expect(checkServer(3001, { fetchFn })).resolves.toBe(false);
  });

  it('accepts only a server serving the given home when one is given', async () => {
    const fetchFn = vi.fn(async () => mkResponse(true, 200, { homeDir: '/Users/test' }));
    await expect(checkServer(3001, { fetchFn, homeDir: '/Users/test' })).resolves.toBe(true);
    await expect(checkServer(3001, { fetchFn, homeDir: '/tmp/e2e-home' })).resolves.toBe(false);
    // Omitted, any mdr counts: gracefulShutdown waits on one particular server.
    await expect(checkServer(3001, { fetchFn })).resolves.toBe(true);
  });

  it.runIf(process.platform === 'darwin' || process.platform === 'win32')(
    'takes a case variant of the home for the same home on a case-insensitive volume',
    async () => {
      const real = mkdtempSync(join(tmpdir(), 'mdr-Home-'));
      try {
        const fetchFn = vi.fn(async () => mkResponse(true, 200, { homeDir: real }));
        await expect(
          checkServer(3001, { fetchFn, homeDir: real.replace('mdr-Home-', 'mdr-home-') }),
        ).resolves.toBe(true);
      } finally {
        rmSync(real, { recursive: true, force: true });
      }
    },
  );

  it('takes a symlinked spelling of the home for the same home', async () => {
    const real = mkdtempSync(join(tmpdir(), 'mdr-home-'));
    const link = `${real}-link`;
    // 'junction' needs no admin rights on Windows; other platforms ignore it.
    symlinkSync(real, link, 'junction');
    try {
      const fetchFn = vi.fn(async () => mkResponse(true, 200, { homeDir: real }));
      await expect(checkServer(3001, { fetchFn, homeDir: link })).resolves.toBe(true);
    } finally {
      rmSync(link, { force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });
});

describe('gracefulShutdown', () => {
  it('returns true when the server stops responding after /api/shutdown', async () => {
    const fetchFn = vi.fn(async () => mkResponse(true));
    const checkServerFn = vi.fn(async () => false);
    const now = vi.fn(() => 0);
    const delay = vi.fn(async () => {});
    const result = await gracefulShutdown(3001, {
      fetchFn,
      checkServerFn,
      now,
      delay,
    });
    expect(result).toBe(true);
    expect(fetchFn).toHaveBeenCalledWith(
      'http://127.0.0.1:3001/api/shutdown',
      expect.objectContaining({
        method: 'POST',
        // Server middleware 415s POSTs without this header.
        headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
      }),
    );
    expect(checkServerFn).toHaveBeenCalledTimes(1);
  });

  it('treats a fetch rejection as a possible success and polls for server exit', async () => {
    // Reproduces the upgrade race: server responds to /api/shutdown, calls
    // setImmediate(process.exit), socket is cut before fetch fully resolves.
    // gracefulShutdown must NOT return false here — otherwise the caller
    // falls back to killPort while the server is still momentarily alive.
    const fetchFn = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });
    let ticks = 0;
    const checkServerFn = vi.fn(async () => {
      ticks += 1;
      return ticks < 2; // alive once, gone on second poll
    });
    const now = vi.fn(() => 0);
    const delay = vi.fn(async () => {});
    const result = await gracefulShutdown(3001, {
      fetchFn,
      checkServerFn,
      now,
      delay,
    });
    expect(result).toBe(true);
    expect(checkServerFn).toHaveBeenCalledTimes(2);
  });

  it('returns false when the server acknowledges but never actually stops within deadline', async () => {
    const fetchFn = vi.fn(async () => mkResponse(true));
    const checkServerFn = vi.fn(async () => true); // still alive forever
    let clock = 0;
    const now = vi.fn(() => clock);
    const delay = vi.fn(async () => {
      clock += 250;
    });
    const result = await gracefulShutdown(3001, {
      fetchFn,
      checkServerFn,
      deadlineMs: 1_000,
      pollMs: 250,
      now,
      delay,
    });
    expect(result).toBe(false);
    expect(checkServerFn.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('returns false on non-2xx response (e.g. old server without /api/shutdown)', async () => {
    const fetchFn = vi.fn(async () => mkResponse(false, 404));
    const checkServerFn = vi.fn(async () => false);
    const result = await gracefulShutdown(3001, {
      fetchFn,
      checkServerFn,
      now: () => 0,
      delay: async () => {},
    });
    expect(result).toBe(false);
    // Shouldn't have polled — we bailed early on explicit failure.
    expect(checkServerFn).not.toHaveBeenCalled();
  });
});

describe('serverMayBeUp', () => {
  const answer = (body: unknown, ok = true) =>
    vi.fn(async () => ({ ok, json: async () => body }) as Response);
  const failure = (error: unknown) =>
    vi.fn(async () => {
      throw error;
    });

  it('says yes while mdr answers, and no once nothing does', async () => {
    expect(await serverMayBeUp(3001, { fetchFn: answer({ homeDir: '/home/me' }) })).toBe(true);
    expect(await serverMayBeUp(3001, { fetchFn: failure(new TypeError('fetch failed')) })).toBe(
      false,
    );
  });

  it('says yes to a server that takes the request and never answers', async () => {
    // A frozen process: checkServer calls this "not running".
    const fetchFn = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof fetch;
    const keepAlive = setTimeout(() => {}, 5_000);
    try {
      expect(await serverMayBeUp(3001, { fetchFn, timeoutMs: 20 })).toBe(true);
      expect(await checkServer(3001, { fetchFn, timeoutMs: 20 })).toBe(false);
    } finally {
      clearTimeout(keepAlive);
    }
  });

  it('says no when another app answers on the port mdr has left', async () => {
    expect(await serverMayBeUp(3001, { fetchFn: answer({ hello: 'nest' }) })).toBe(false);
    expect(await serverMayBeUp(3001, { fetchFn: answer({}, false) })).toBe(false);
    const html = vi.fn(
      async () =>
        ({
          ok: true,
          json: async () => {
            throw new SyntaxError('Unexpected token <');
          },
        }) as unknown as Response,
    );
    expect(await serverMayBeUp(3001, { fetchFn: html })).toBe(false);
  });
});

describe('stopServerOnPort', () => {
  /** A clock that only moves while the code under test waits. */
  function fakeClock() {
    let clock = 0;
    return {
      now: () => clock,
      delay: async (ms: number) => {
        clock += ms;
      },
    };
  }

  it('asks the server to exit, and kills nothing once it is gone', async () => {
    const mayBeUpFn = vi.fn(async () => false);
    const shutdownFn = vi.fn(async () => true);
    const killFn = vi.fn();
    expect(await stopServerOnPort(3001, { mayBeUpFn, shutdownFn, killFn, ...fakeClock() })).toBe(
      true,
    );
    expect(shutdownFn).toHaveBeenCalledWith(
      3001,
      expect.objectContaining({ checkServerFn: mayBeUpFn }),
    );
    expect(killFn).not.toHaveBeenCalled();
  });

  it('kills a server that would not exit, and waits until it is gone', async () => {
    const order: string[] = [];
    let probes = 0;
    const result = await stopServerOnPort(3001, {
      shutdownFn: async () => {
        order.push('ask');
        return false;
      },
      killFn: () => order.push('kill'),
      mayBeUpFn: async () => {
        probes += 1;
        return probes < 3;
      },
      ...fakeClock(),
    });
    expect(result).toBe(true);
    expect(order).toEqual(['ask', 'kill']);
    expect(probes).toBe(3);
  });

  it('says so when the server is still there after the kill, whatever the kill reported', async () => {
    // Without lsof, `lsof ... | xargs kill` finds nothing to kill and killPort
    // can still answer true.
    const result = await stopServerOnPort(3001, {
      shutdownFn: async () => false,
      killFn: () => true,
      mayBeUpFn: async () => true,
      ...fakeClock(),
    });
    expect(result).toBe(false);
  });
});

describe('serverProbeOrder', () => {
  const scan = { scanBases: [6373, 3001], scanCount: 3 };

  it('probes a named port before the recorded one', () => {
    // The bug: two servers up, the port file naming the one that started last.
    // `MD_REDLINE_PORT=7441 mdr --stop` reported success and stopped 7440.
    const order = serverProbeOrder({ namedPort: 7441, portFilePort: 7440, ...scan });

    expect(order[0]).toBe(7441);
    expect(order.indexOf(7441)).toBeLessThan(order.indexOf(7440));
  });

  it('still probes the recorded port when nothing was named', () => {
    // Not a fallback worth losing: it is the only way to find a server that
    // scanned upward past a busy default.
    const order = serverProbeOrder({ namedPort: null, portFilePort: 6380, ...scan });

    expect(order[0]).toBe(6380);
  });

  it('scans both ranges in order after the specific candidates', () => {
    const order = serverProbeOrder({ namedPort: null, portFilePort: null, ...scan });

    expect(order).toEqual([6373, 6374, 6375, 3001, 3002, 3003]);
  });

  it('probes a port once, however many ways it was reached', () => {
    // The named port is usually inside the scan range, since resolveApiPort
    // makes the range start there.
    const order = serverProbeOrder({ namedPort: 6373, portFilePort: 6374, ...scan });

    expect(order).toEqual([6373, 6374, 6375, 3001, 3002, 3003]);
    expect(new Set(order).size).toBe(order.length);
  });

  it('keeps the recorded port ahead of the scan even when the scan would reach it', () => {
    const order = serverProbeOrder({ namedPort: null, portFilePort: 6375, ...scan });

    expect(order).toEqual([6375, 6373, 6374, 3001, 3002, 3003]);
  });

  it('is just the scan when there is nothing else to go on', () => {
    expect(
      serverProbeOrder({ namedPort: null, portFilePort: null, scanBases: [6373], scanCount: 1 }),
    ).toEqual([6373]);
  });
});
