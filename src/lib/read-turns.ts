/** How many files are read at once. A browser opens six connections to one server
 *  in all, for every window of it: live updates keep one, saves need some. */
const AT_ONCE = 3;
/** How long a read keeps its turn while a file waits that was never read. Twice as
 *  long for each time that one was: it is likely no better off, and a read that is
 *  only slow gets the time it needs. */
const GIVE_WAY_MS = 5000;
const GIVE_WAY_AT_MOST_MS = 40_000;

export interface HowToRead {
  /** Ends the read when aborted. */
  signal?: AbortSignal;
  /** Of no use once no tab has the file open under this name (see `closed`). */
  whileOpen?: boolean;
}

interface Caller<T> {
  onSend: () => void;
  whileOpen: boolean;
  resolve: (answer: T) => void;
  reject: (err: unknown) => void;
}

interface Read<T> {
  path: string;
  callers: Caller<T>[];
  /** How often it has been sent. */
  times: number;
  sentAt: number;
  /** When it was last asked for and last sent, by `count`; 0 if never sent. */
  asked: number;
  sent: number;
  request: AbortController;
}

const calledOff = () => new DOMException('Aborted', 'AbortError');

/**
 * Has the reads of files take turns, so that files on a drive that does not
 * answer (asleep, unplugged, off the network) leave room for the others (#573).
 * The file on screen is read at once. A read that takes long makes room for the
 * next one and is sent again in its turn, until its drive answers.
 */
export class ReadTurns<T> {
  /** One read a file: whoever asks for it before it is sent gets its answer. */
  private waiting: Read<T>[] = [];
  /** In the order sent. */
  private out: Read<T>[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private count = 0;
  private readonly isShown: (path: string) => boolean;
  private readonly request: (path: string, signal: AbortSignal) => Promise<T>;

  constructor(
    isShown: (path: string) => boolean,
    request: (path: string, signal: AbortSignal) => Promise<T>,
  ) {
    this.isShown = isShown;
    this.request = request;
  }

  /**
   * Reads `path`. `onSend` runs as the request goes out, and again if it had to
   * make room and is sent once more: whatever the answer is judged by (when it
   * was asked, what was being written then) is to be noted there.
   */
  read(
    path: string,
    onSend: () => void,
    { signal, whileOpen = false }: HowToRead = {},
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(calledOff());
      const caller = { onSend, whileOpen, resolve, reject };
      signal?.addEventListener('abort', () => this.callOff((_, c) => c === caller), { once: true });
      this.wait({
        path,
        callers: [caller],
        times: 0,
        sentAt: 0,
        asked: ++this.count,
        sent: 0,
        request: new AbortController(),
      });
      this.next();
    });
  }

  /** Ends the reads of `path` that are of no use now that no tab has it open. */
  closed(path: string): void {
    this.callOff((read, caller) => read.path === path && caller.whileOpen);
  }

  /** Sends what can go out now. Also to be called when another file is shown. */
  next(): void {
    clearTimeout(this.timer);
    // Then those never sent, then the one sent longest ago.
    const rank = (read: Read<T>) => (this.isUrgent(read) ? -1 : read.sent);
    this.waiting.sort((a, b) => rank(a) - rank(b));
    while (this.waiting.length > 0 && this.out.length < AT_ONCE) this.send(this.waiting.shift()!);
    const [first] = this.waiting;
    if (!first) return;
    const urgent = this.isUrgent(first);
    // The newest read of the file on screen keeps its turn, unless it is that
    // file someone asks for again.
    const keeps = this.out.findLast((read) => this.isShown(read.path));
    const gives =
      (urgent && this.out.find((read) => read.path === first.path)) ||
      this.out.find((read) => read !== keeps)!;
    const turn = urgent ? 0 : Math.min(GIVE_WAY_MS * 2 ** first.times, GIVE_WAY_AT_MOST_MS);
    const left = gives.sentAt + turn - performance.now();
    if (left <= 0) gives.request.abort();
    else this.timer = setTimeout(() => this.next(), left);
  }

  /** Whether it is of the file on screen, and was asked for after the newest read of
   *  that one went out. One that made room for others does not push back in. */
  private isUrgent(read: Read<T>): boolean {
    return (
      this.isShown(read.path) &&
      !this.out.some((other) => other.path === read.path && other.sent > read.asked)
    );
  }

  private wait(read: Read<T>): void {
    const same = this.waiting.find((other) => other.path === read.path);
    if (!same) {
      this.waiting.push(read);
      return;
    }
    same.callers.push(...read.callers);
    same.times = Math.max(same.times, read.times);
    same.asked = Math.max(same.asked, read.asked);
    same.sent = Math.max(same.sent, read.sent);
  }

  private send(read: Read<T>): void {
    const request = (read.request = new AbortController());
    read.sentAt = performance.now();
    read.sent = ++this.count;
    read.times += 1;
    this.out.push(read);
    for (const caller of read.callers) caller.onSend();
    const settle = (act: () => void) => {
      this.out = this.out.filter((other) => other !== read);
      act();
      this.next();
    };
    void this.request(read.path, request.signal).then(
      (answer) => settle(() => read.callers.forEach((caller) => caller.resolve(answer))),
      (err) =>
        settle(() => {
          if (!request.signal.aborted) read.callers.forEach((caller) => caller.reject(err));
          else if (read.callers.length > 0) this.wait(read);
        }),
    );
  }

  private callOff(which: (read: Read<T>, caller: Caller<T>) => boolean): void {
    for (const read of [...this.waiting, ...this.out]) {
      const [gone, stay] = [[], []] as [Caller<T>[], Caller<T>[]];
      for (const caller of read.callers) (which(read, caller) ? gone : stay).push(caller);
      read.callers = stay;
      if (stay.length === 0) read.request.abort();
      for (const caller of gone) caller.reject(calledOff());
    }
    this.waiting = this.waiting.filter((read) => read.callers.length > 0);
  }
}
