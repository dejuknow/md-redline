import { execFile } from 'node:child_process';

/** Agent and judge runs both get five minutes. */
export const CLAUDE_TIMEOUT_MS = 5 * 60_000;

/** Run `claude` with the given args and resolve with stdout. */
export function runClaudeCommand(
  args: string[],
  cwd: string,
  timeout = CLAUDE_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'claude',
      args,
      { cwd, timeout, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const e = new Error(`claude failed: ${error.message}\nstderr: ${stderr}`) as Error & {
            stdout?: string;
          };
          e.stdout = stdout;
          reject(e);
          return;
        }
        resolve(stdout);
      },
    );
  });
}
