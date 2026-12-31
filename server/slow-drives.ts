/** What was asked of a drive that had not answered in time. */
export class NoAnswerError extends Error {
  constructor() {
    super('no answer from the drive in time');
    this.name = 'NoAnswerError';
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
