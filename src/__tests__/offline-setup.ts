import { vi } from 'vitest';

// Mocked transports in the offline suite exercise caching and concurrency
// without wall-clock pauses. The scheduler suite opts back in using fake time.
// The separate live integration configuration always uses the real scheduler.
vi.mock('../ris-scheduler.js', () => ({
  documentConcurrency: 4,
  risScheduler: {
    run: (_signal: AbortSignal, send: () => Promise<unknown>) => send(),
    observe: () => undefined,
  },
}));
