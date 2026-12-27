function setting(name: string, min: number, max: number): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

// Node timers cannot represent delays above a signed 32-bit integer.
const PAUSE_MS = setting('RIS_REQUEST_INTERVAL_MS', 0, 2_147_483_647) ?? 0;
const concurrency = setting('RIS_MAX_CONCURRENCY', 1, Number.MAX_SAFE_INTEGER);
// v1.10 limited document loads per registration only. An explicit setting
// also caps network requests across all registrations, including searches.
export const documentConcurrency = concurrency ?? 4;
const MAX_ACTIVE = concurrency ?? (PAUSE_MS > 0 ? 1 : Infinity);
// With the gateway's two-second pause, twelve waiting calls need at least 24s.
const MAX_WAITING = 12;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, Math.ceil(ms));
    function cancel(): void {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

class RisScheduler {
  private active = 0;
  // Only the oldest waiting request may run the pause timer. Transfers can overlap.
  private starting = false;
  private readonly queue = new Set<() => void>();
  private nextStart = 0;
  // Share the status, never an upstream body belonging to another caller.
  private cooldown?: { until: number; status: number };

  get cooldownStatus(): number | undefined {
    return this.cooldown && performance.now() < this.cooldown.until
      ? this.cooldown.status
      : undefined;
  }

  /** Apply a provider cooldown to queued calls as well as future callers. */
  observe(response: Response): void {
    const header = response.headers?.get('retry-after')?.trim();
    // A 429 without usable timing information gets a conservative one-minute pause.
    let ms = response.status === 429 ? 60_000 : 0;
    if (header) {
      const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
      if (Number.isFinite(delay) && delay >= 0) ms = delay;
    }
    const until = performance.now() + ms;
    if (ms > 0 && (!this.cooldown || until > this.cooldown.until)) {
      this.cooldown = { until, status: response.status };
    }
  }

  private wakeNext(): void {
    if (this.starting || this.active >= MAX_ACTIVE) return;
    const next = this.queue.values().next().value;
    if (!next) return;
    this.queue.delete(next);
    // Reserve the turn before resolving the promise so new calls cannot pass it.
    this.starting = true;
    next();
  }

  /** Undefined means backpressure. Never dispatch or charge a refused call. */
  async run<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T | undefined> {
    signal.throwIfAborted();
    const admitted = this.active + Number(this.starting) + this.queue.size;
    if (admitted >= MAX_ACTIVE + MAX_WAITING || this.cooldownStatus !== undefined) return;
    if (this.starting || this.active >= MAX_ACTIVE) {
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          signal.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = (): void => {
          this.queue.delete(wake);
          reject(signal.reason);
        };
        this.queue.add(wake);
        signal.addEventListener('abort', cancel, { once: true });
      });
    } else {
      this.starting = true;
    }
    try {
      signal.throwIfAborted();
      if (this.cooldownStatus !== undefined) return;
      // Recheck the monotonic deadline: timers can fire slightly early.
      while (performance.now() < this.nextStart) {
        await wait(this.nextStart - performance.now(), signal);
        signal.throwIfAborted();
        if (this.cooldownStatus !== undefined) return;
      }
      // Stagger starts even with multiple slots. Each completed transfer also
      // starts a fresh pause, including failures and redirects.
      this.nextStart = performance.now() + PAUSE_MS;
      this.active++;
    } finally {
      this.starting = false;
      this.wakeNext();
    }

    try {
      return await send();
    } finally {
      // The entire response body (or its cancellation) is part of the slot.
      this.nextStart = performance.now() + PAUSE_MS;
      this.active--;
      this.wakeNext();
    }
  }
}

export const risScheduler = new RisScheduler();
