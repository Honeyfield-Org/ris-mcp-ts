/**
 * One queue for all RIS hosts, transports and registrations in this process.
 * https://www.ris.bka.gv.at/UI/Ogd.aspx — Technische Rahmenbedingungen
 */
const PAUSE_MS = 2_000;
// Twelve waiters already need at least 24s with a busy upstream. Leave some
// room for actual transfers within the client's default 30s attempt timeout.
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
  private active = false;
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
    if (ms > 0) this.cooldown = { until: performance.now() + ms, status: response.status };
  }

  /** Undefined means backpressure. Never dispatch or charge a refused call. */
  async run<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T | undefined> {
    signal.throwIfAborted();
    if (this.queue.size >= MAX_WAITING || this.cooldownStatus !== undefined) return;
    if (this.active) {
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
    }
    this.active = true;
    try {
      signal.throwIfAborted();
      if (this.cooldownStatus !== undefined) return;
      // Recheck the monotonic deadline: timers can fire slightly early.
      while (performance.now() < this.nextStart) {
        await wait(this.nextStart - performance.now(), signal);
        signal.throwIfAborted();
      }
      try {
        return await send();
      } finally {
        // The entire response body (or its cancellation) is part of the slot.
        this.nextStart = performance.now() + PAUSE_MS;
      }
    } finally {
      const next = this.queue.values().next().value;
      if (next) {
        this.queue.delete(next);
        next();
      } else {
        this.active = false;
      }
    }
  }
}

export const risScheduler = new RisScheduler();
