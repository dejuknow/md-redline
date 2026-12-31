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
 * next one and is sent again in its turn, until its drive answers.
 */
export class ReadTurns {
  private readonly waiting: Read[] = [];
  private readonly out = new Set<Read>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly isShown: (path: string) => boolean;

  constructor(isShown: (path: string) => boolean) {
    this.isShown = isShown;
  }

  /** `read` is given the signal its request goes by, and may be called again. */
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
    const rank = (read: Read) => (this.isShown(read.path) ? -1 : read.times);
    this.waiting.sort((a, b) => rank(a) - rank(b));
    while (this.waiting.length > 0 && this.out.size < AT_ONCE) this.send(this.waiting.shift()!);
    const [first] = this.waiting;
    const longest = [...this.out].find((read) => !this.isShown(read.path));
    if (!first || !longest) return;
    const stays = this.isShown(first.path) ? 0 : GIVE_WAY_MS * 2 ** Math.min(first.times, 6);
    const left = longest.sentAt + stays - performance.now();
    if (left <= 0) longest.giveWay();
    else this.timer = setTimeout(() => this.next(), left);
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
