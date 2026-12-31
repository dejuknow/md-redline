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

/** Runs `work`, which reads or writes the file at `path`, in its turn. */
export type Lookup = <T>(path: string, work: () => Promise<T>) => Promise<T>;

/** Runs `work` at once, for as long as it takes. */
export const lookupNow: Lookup = (_path, work) => work();

interface Job {
  start: () => Promise<void>;
  refuse: () => void;
}

/**
 * Work on many files that a drive that does not answer (asleep, unplugged, off
 * the network) can hold up only for its own files, and not for long (#559).
 *
 * A call the system is stuck on cannot be taken back, and it keeps one of the
 * few threads every file read in this process shares. So a drive gets one at a
 * time, and there are `atOnce` in all. A drive that has kept its files waiting
 * for `patienceMs` in total is given up on: what was asked of it, and whatever
 * is asked of it later, fails with a NoAnswerError.
 */
export function createBoundedLookups(opts: { atOnce: number; patienceMs: number }): Lookup {
  const drives = new Map<string, { busy: boolean; leftMs: number; waiting: Job[] }>();
  let going = 0;

  function startNext(): void {
    for (const drive of drives.values()) {
      if (going >= opts.atOnce) return;
      const job = drive.busy ? undefined : drive.waiting.shift();
      if (!job) continue;
      drive.busy = true;
      going++;
      const startedAt = Date.now();
      const giveUp = setTimeout(() => {
        drive.leftMs = 0;
        // Its thread is lost, but the other drives still get their turn.
        going--;
        for (const { refuse } of [job, ...drive.waiting.splice(0)]) refuse();
        startNext();
      }, drive.leftMs);
      void job.start().then(() => {
        drive.busy = false;
        if (drive.leftMs === 0) return;
        clearTimeout(giveUp);
        drive.leftMs = Math.max(1, drive.leftMs - (Date.now() - startedAt));
        going--;
        startNext();
      });
    }
  }

  return <T>(path: string, work: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      const name = driveOf(path);
      const drive = drives.get(name) ?? { busy: false, leftMs: opts.patienceMs, waiting: [] };
      drives.set(name, drive);
      const refuse = () => reject(new NoAnswerError());
      if (drive.leftMs === 0) return refuse();
      drive.waiting.push({ start: () => work().then(resolve, reject), refuse });
      startNext();
    });
}
