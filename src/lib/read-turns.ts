/** How many files are read at once. A browser opens six connections to one server
 *  in all, for every window of it: live updates keep one, saves need some. */
const AT_ONCE = 3;
/** How long a read keeps its place while one waits that was never sent. Twice as
 *  long for each time that one was: it is likely no better off. */
const GIVE_WAY_MS = 5000;

interface Read {
  path: string;
  /** Sends the request, which is over once this settles. */
  send: () => Promise<void>;
  /** Ends the request, for it to be sent again later. */
  giveWay: () => void;
  sentAt: number;
  /** How often it has been sent. */
  times: number;
}

/**
 * Has the reads of files take turns, so that files on a drive that does not
 * answer (asleep, unplugged, off the network) leave room for the others (#573).
 * The file on screen is read at once. A read that takes long makes room for the
 * next one and is sent again in its turn, until its drive answers. Only one read
 * of the file on screen never does, or several could take all turns.
 */
export class ReadTurns {
  private readonly waiting: Read[] = [];
  private readonly out = new Set<Read>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly isShown: (path: string) => boolean;

  constructor(isShown: (path: string) => boolean) {
    this.isShown = isShown;
  }

  /** `read` sends the request, by the signal it is given. It is called when the turn
   *  comes, and again when the request had to make room: whatever has to be known
   *  as of the sending is to be noted there. */
  take<T>(
    path: string,
    read: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let request = new AbortController();
      const entry: Read = {
        path,
        sentAt: 0,
        times: 0,
        giveWay: () => request.abort(),
        send: async () => {
          const mine = (request = new AbortController());
          try {
            resolve(await read(mine.signal));
          } catch (err) {
            if (!mine.signal.aborted || signal?.aborted) return reject(err);
            this.waiting.push(entry);
          }
        },
      };
      const cancel = () => {
        const at = this.waiting.indexOf(entry);
        if (at !== -1) this.waiting.splice(at, 1);
        request.abort();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      if (signal?.aborted) return cancel();
      signal?.addEventListener('abort', cancel, { once: true });
      this.waiting.push(entry);
      this.next();
    });
  }

  /** Sends what can go out now. Also to be called when another file is shown. */
  next(): void {
    clearTimeout(this.timer);
    let first = this.first();
    while (first && this.out.size < AT_ONCE) {
      this.waiting.splice(this.waiting.indexOf(first), 1);
      this.send(first);
      first = this.first();
    }
    const stays = this.shownOut();
    const longest = [...this.out].find((read) => read !== stays);
    if (!first || !longest) return;
    const wait = this.isUrgent(first) ? 0 : GIVE_WAY_MS * 2 ** Math.min(first.times, 6);
    const left = longest.sentAt + wait - performance.now();
    if (left <= 0) longest.giveWay();
    else this.timer = setTimeout(() => this.next(), left);
  }

  /** The newest read out of the file on screen. An older one may be stuck. */
  private shownOut(): Read | undefined {
    return [...this.out].findLast((read) => this.isShown(read.path));
  }

  private isUrgent(read: Read): boolean {
    return this.isShown(read.path) && !this.shownOut();
  }

  private first(): Read | undefined {
    const rank = (read: Read) => (this.isUrgent(read) ? -1 : read.times);
    return this.waiting.sort((a, b) => rank(a) - rank(b))[0];
  }

  private send(read: Read): void {
    read.sentAt = performance.now();
    read.times += 1;
    this.out.add(read);
    void read.send().then(() => {
      this.out.delete(read);
      this.next();
    });
  }
}
