interface Job<T> {
  controller: AbortController;
  promise: Promise<T>;
  waiters: number;
}

/** One operation per key. A caller owns its wait, never another caller's work. */
export class SingleFlight<T> {
  private readonly jobs = new Map<string, Job<T>>();

  constructor(private readonly onJoin: () => void) {}

  async run(
    key: string,
    signal: AbortSignal | undefined,
    start: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    let job = this.jobs.get(key);
    if (!job) {
      const controller = new AbortController();
      const promise = start(controller.signal).finally(() => {
        if (this.jobs.get(key)?.controller === controller) this.jobs.delete(key);
      });
      job = { controller, promise, waiters: 0 };
      this.jobs.set(key, job);
    } else {
      this.onJoin();
    }
    const current = job;
    current.waiters++;
    let abort: (() => void) | undefined;
    try {
      if (!signal) return await current.promise;
      return await new Promise<T>((resolve, reject) => {
        abort = (): void => reject(signal.reason);
        current.promise.then(resolve, reject);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
      if (--current.waiters === 0 && this.jobs.get(key) === current) {
        this.jobs.delete(key);
        current.controller.abort();
      }
    }
  }
}
