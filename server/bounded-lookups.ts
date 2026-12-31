import { dirname } from 'path';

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
 * the drive. For a name that does not say, the file's folder.
 */
export const driveOf = (path: string): string => DRIVE.exec(path)?.[0] ?? dirname(path);

/**
 * Runs `work`, which reads or writes the file at `path`, in its turn. A caller
 * told NoAnswerError has stopped waiting, but the work is still done once the
 * drive answers.
 */
export type Lookup = <T>(path: string, work: () => Promise<T>) => Promise<T>;

/** Runs `work` at once, for as long as it takes. */
export const lookupNow: Lookup = (_path, work) => work();

/**
 * Work on many files that a drive that does not answer (asleep, unplugged, off
 * the network) can hold up only for its own files, and not for long (#559).
 *
 * A call the system is stuck on cannot be taken back, and it keeps one of the
 * few threads every file read in this process shares. So a drive gets one at a
 * time, and there are never more than `atOnce` in all, stuck ones included.
 *
 * What has no answer after `patienceMs`, counted from now for everything
 * together, fails with a NoAnswerError. What is asked later gets what is left
 * of `lateMs` more, and fails at once when its drive is still stuck. Its work
 * keeps its place either way, and is done when its turn comes.
 */
export function createBoundedLookups(opts: {
  atOnce: number;
  patienceMs: number;
  lateMs: number;
}): Lookup {
  const giveUpAt = Date.now() + opts.patienceMs;
  const waiting: { drive: string; start: () => Promise<void> }[] = [];
  /** The drives with a call going, and those among them given up on. */
  const busy = new Set<string>();
  const stuck = new Set<string>();

  function startNext(): void {
    for (const job of [...waiting]) {
      if (busy.size >= opts.atOnce) return;
      if (busy.has(job.drive)) continue;
      waiting.splice(waiting.indexOf(job), 1);
      busy.add(job.drive);
      void job.start().then(() => {
        busy.delete(job.drive);
        stuck.delete(job.drive);
        startNext();
      });
    }
  }

  return <T>(path: string, work: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      const drive = driveOf(path);
      const noAnswer = () => {
        if (!waiting.includes(job)) stuck.add(drive);
        reject(new NoAnswerError());
      };
      const job = {
        drive,
        start: async () => {
          try {
            resolve(await work());
          } catch (err) {
            reject(err);
          }
          clearTimeout(timer);
        },
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const early = giveUpAt - Date.now();
      const left = early > 0 ? early : early + opts.lateMs;
      waiting.push(job);
      if (left <= 0 || stuck.has(drive) || stuck.size >= opts.atOnce) noAnswer();
      else timer = setTimeout(noAnswer, left);
      startNext();
    });
}

/** Resolves once `work` is done, or after `ms` with it still going on. */
export async function settledWithin(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const enough = new Promise((done) => {
    timer = setTimeout(done, ms);
  });
  await Promise.race([work, enough]);
  clearTimeout(timer);
}
