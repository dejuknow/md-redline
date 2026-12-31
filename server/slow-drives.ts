/** What was asked of a drive that had not answered in time. */
export class NoAnswerError extends Error {
  constructor() {
    super('no answer from the drive in time');
    this.name = 'NoAnswerError';
  }
}

/**
 * What a drive that fails answers with: a share that dropped, a disk that went
 * bad, a cloud service that is not running. Node has no name for some of these
 * (a stale network handle), and Windows for more. Says nothing of the file: not
 * that it is gone, and not that it may not be read.
 */
const FAULT =
  /^(?:EIO|ENXIO|ENODEV|EREMOTEIO|ETIMEDOUT|ENOTCONN|EHOSTDOWN|EHOSTUNREACH|ENETDOWN|ENETUNREACH|ECONNRESET|ECONNABORTED|ECONNREFUSED|UNKNOWN|Unknown system error .*)$/;

/** The drive's answer to a call on it was an error. The page tells it by the words
 *  before the full stop (`isDriveError` in src/hooks/useTabs.ts). */
export class DriveError extends Error {
  /** Where the file would be, as far as is known: what it was allowed by. */
  path?: string;
  constructor(cause: unknown) {
    super('The drive gave an error. Check that it is connected, then try again.', { cause });
    this.name = 'DriveError';
  }

  /** `err` as one of these, or null when it is about something else. */
  static from(err: unknown): DriveError | null {
    if (err instanceof DriveError) return err;
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return typeof code === 'string' && FAULT.test(code) ? new DriveError(err) : null;
  }
}

/** Where drives and shares are mounted, and what a cloud service keeps its files in on macOS. */
const DRIVE =
  /^(?:[A-Za-z]:|[\\/]{2}[^\\/]+[\\/][^\\/]+|\/Volumes\/[^/]+|\/(?:mnt|net)\/[^/]+|(?:\/run)?\/media\/[^/]+\/[^/]+|.*?\/Library\/(?:CloudStorage\/[^/]+|Mobile Documents))(?=[\\/]|$)/;

/**
 * The drive `path` is on, going by its name: asking the system would wait for
 * the drive. The path itself when its name does not say.
 */
export const driveOf = (path: string): string => DRIVE.exec(path)?.[0] ?? path;

/**
 * Has what first touches a path on disk take turns. A drive can be asleep,
 * unplugged or off the network, and a call the system is stuck on cannot be
 * taken back: it keeps one of the four threads all file reads of this process
 * share. So a drive gets one call at a time, and there are never more than
 * `atOnce` in all (#559). What is called off (`signal`) before its turn leaves
 * the line.
 */
export function createTurns(atOnce: number) {
  const waiting: { drive: string; start: () => Promise<void> }[] = [];
  const busy = new Set<string>();

  function startNext(): void {
    for (const next of [...waiting]) {
      if (busy.size >= atOnce) return;
      if (busy.has(next.drive)) continue;
      waiting.splice(waiting.indexOf(next), 1);
      busy.add(next.drive);
      void next.start().then(() => {
        busy.delete(next.drive);
        startNext();
      });
    }
  }

  return <T>(path: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const leave = () => {
        waiting.splice(waiting.indexOf(entry), 1);
        reject(signal!.reason);
      };
      const start = () => {
        signal?.removeEventListener('abort', leave);
        return work().then(resolve, reject);
      };
      const entry = { drive: driveOf(path), start };
      signal?.addEventListener('abort', leave, { once: true });
      waiting.push(entry);
      startNext();
    });
}

/** Waits for `work` for a while, then fails with a NoAnswerError; `work` goes on. */
export type Patience = <T>(work: Promise<T>) => Promise<T>;

/** Waits for as long as it takes. */
export const endless: Patience = (work) => work;

/** Waits `msLeft()` at most. */
export const patienceOf =
  (msLeft: () => number): Patience =>
  (work) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new NoAnswerError()), Math.max(msLeft(), 0));
      void work.then(resolve, reject).then(() => clearTimeout(timer));
    });

/** Resolves once `work` is done, or after `ms` with it still going on. */
export async function settledWithin(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const enough = new Promise((done) => {
    timer = setTimeout(done, ms);
  });
  await Promise.race([work, enough]);
  clearTimeout(timer);
}
