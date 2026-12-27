import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('../ris-scheduler.js');

async function settings(interval?: string, concurrency?: string) {
  vi.stubEnv('RIS_REQUEST_INTERVAL_MS', interval);
  vi.stubEnv('RIS_MAX_CONCURRENCY', concurrency);
  vi.resetModules();
  return import('../ris-scheduler.js');
}

const signal = new AbortController().signal;
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('RIS request settings', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('defaults to four document loads and no shared ceiling or delay on searches', async () => {
    const { risScheduler, documentConcurrency } = await settings();
    const send = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
    const requests = Array.from({ length: 16 }, () => risScheduler.run(signal, send));
    await advance(0);
    expect(send).toHaveBeenCalledTimes(16);
    expect(documentConcurrency).toBe(4);
    await advance(10);
    await Promise.all(requests);
  });

  it('limits concurrent requests across the process and reuses a released slot immediately', async () => {
    const { risScheduler, documentConcurrency } = await settings(undefined, '2');
    const send = vi.fn(() => new Promise<number>((resolve) => setTimeout(() => resolve(1), 50)));
    const requests = Array.from({ length: 5 }, () => risScheduler.run(signal, send));
    await advance(49);
    expect(send).toHaveBeenCalledTimes(2);
    expect(documentConcurrency).toBe(2);
    await advance(1);
    expect(send).toHaveBeenCalledTimes(4);
    await advance(100);
    expect(await Promise.all(requests)).toEqual([1, 1, 1, 1, 1]);
  });

  it('uses a single slot if only a positive pause is configured', async () => {
    const { risScheduler } = await settings('250');
    const send = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    const first = risScheduler.run(signal, send);
    const second = risScheduler.run(signal, send);
    await advance(299);
    expect(send).toHaveBeenCalledTimes(1);
    await advance(51);
    await Promise.all([first, second]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([2, 8])('admits %i document loads per registration', async (limit) => {
    await settings('0', String(limit));
    const { DocumentService } = await import('../document-service.js');
    const { createDocumentCache } = await import('../document-cache.js');
    const { createFetchContext, fetchContext } = await import('../fetch-context.js');
    const context = createFetchContext(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      return new Response('<p>Text</p>');
    });
    const documents = new DocumentService(createDocumentCache(), context.stats);
    const loads = fetchContext.run(context, () =>
      Array.from({ length: 10 }, (_, i) =>
        documents.load({ dokumentnummer: `NOR1201903${i}`, responseFormat: 'markdown' }, signal),
      ),
    );
    await advance(0);
    // Count admissions before the process-wide fetch limit can mask a wrong document limit.
    expect(context.stats.documentMisses).toBe(limit);
    await advance(50);
    expect((await Promise.all(loads)).every((result) => result.success)).toBe(true);
  });

  it('staggers parallel starts and waits again after each transfer', async () => {
    const { risScheduler } = await settings('100', '2');
    const starts: number[] = [];
    const send = () => {
      starts.push(performance.now());
      return new Promise<void>((resolve) => setTimeout(resolve, 250));
    };
    const requests = Array.from({ length: 3 }, () => risScheduler.run(signal, send));
    await advance(700);
    await Promise.all(requests);
    expect(starts).toEqual([0, 100, 450]);
  });

  it('starts short transfers in FIFO order when a slot opens during the pause', async () => {
    const { risScheduler } = await settings('50', '2');
    const starts: number[] = [];
    const requests = [0, 1, 2, 3].map((id) =>
      risScheduler.run(signal, () => {
        starts.push(id);
        return new Promise<void>((resolve) => setTimeout(resolve, 5));
      }),
    );
    await vi.runAllTimersAsync();
    await Promise.all(requests);
    expect(starts).toEqual([0, 1, 2, 3]);
  });

  it('rejects overflow immediately when the pause leaves parallel slots idle', async () => {
    const { risScheduler } = await settings('2000', '4');
    const send = vi.fn(() => new Promise<number>((resolve) => setTimeout(() => resolve(1), 5)));
    const requests = Array.from({ length: 16 }, async () => {
      const result = await risScheduler.run(signal, send);
      return result === undefined ? { rejectedAt: performance.now() } : result;
    });
    await vi.runAllTimersAsync();
    // One transfer is active, one owns the pause timer and twelve can queue.
    expect(await Promise.all(requests)).toEqual([
      ...Array(14).fill(1),
      { rejectedAt: 0 },
      { rejectedAt: 0 },
    ]);
    expect(send).toHaveBeenCalledTimes(14);
  });

  it('rechecks provider cooldowns during a wait', async () => {
    const { risScheduler } = await settings('100', '2');
    const send = vi.fn(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('ok'), 500)),
    );
    const first = risScheduler.run(signal, send);
    const second = risScheduler.run(signal, send);
    const queued = risScheduler.run(signal, send);
    await advance(99);
    expect(send).toHaveBeenCalledTimes(1);
    risScheduler.observe(new Response(null, { status: 429 }));
    await advance(401);
    expect(await first).toBe('ok');
    expect(await second).toBeUndefined();
    expect(await queued).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('passes a cancelled turn to the next waiter without delaying it', async () => {
    const { risScheduler } = await settings('100', '2');
    const controller = new AbortController();
    const first = risScheduler.run(
      signal,
      () => new Promise<void>((resolve) => setTimeout(resolve, 200)),
    );
    const cancelled = risScheduler.run(controller.signal, async () => 'cancelled');
    const next = risScheduler.run(signal, async () => performance.now());
    await advance(50);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await advance(150);
    await expect(next).resolves.toBe(100);
    await first;
  });

  it('keeps the longest provider pause when concurrent responses arrive out of order', async () => {
    const { risScheduler } = await settings();
    risScheduler.observe(new Response(null, { status: 429 }));
    risScheduler.observe(new Response(null, { status: 503, headers: { 'Retry-After': '1' } }));
    await advance(59_999);
    expect(risScheduler.cooldownStatus).toBe(429);
    await advance(1);
    expect(risScheduler.cooldownStatus).toBeUndefined();
  });

  it.each(['-1', '1.5', '20ms', '', '2147483648'])('rejects invalid interval %j', async (value) => {
    await expect(settings(value)).rejects.toThrow('RIS_REQUEST_INTERVAL_MS');
  });

  it.each(['-1', '0', 'NaN', '1.5', '', '9007199254740992'])(
    'rejects invalid concurrency %j',
    async (value) => {
      await expect(settings(undefined, value)).rejects.toThrow('RIS_MAX_CONCURRENCY');
    },
  );
});
