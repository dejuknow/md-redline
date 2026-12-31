/** A lookup that had not answered by the time its answer was needed. */
export class NoAnswerError extends Error {
  constructor() {
    super('no answer from the drive in time');
    this.name = 'NoAnswerError';
  }
}

export type Lookup = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Asks the disk for things without letting a drive that does not answer
 * (asleep, unplugged, off the network) take the rest of the server with it.
 *
 * No more than `atOnce` go at a time: a call the system is stuck on cannot be
 * taken back, and each one keeps one of the few threads every file read in this
 * process shares. From `giveUpAt` (ms since the epoch) on, whatever has not
 * answered fails with a NoAnswerError, and nothing new is started.
 */
export function createBoundedLookups(opts: { atOnce: number; giveUpAt: number }): Lookup {
  const waiting: (() => void)[] = [];
  let going = 0;
  const startNext = () => {
    while (going < opts.atOnce && waiting.length > 0) waiting.shift()!();
  };
  return <T>(work: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new NoAnswerError()),
        Math.max(0, opts.giveUpAt - Date.now()),
      );
      waiting.push(() => {
        if (Date.now() >= opts.giveUpAt) {
          reject(new NoAnswerError());
          clearTimeout(timer);
          return;
        }
        going++;
        // The slot is given back when the work is over, not when its answer
        // stopped being waited for: until then it still has its thread.
        void work()
          .then(resolve, reject)
          .finally(() => {
            clearTimeout(timer);
            going--;
            startNext();
          });
      });
      startNext();
    });
}
