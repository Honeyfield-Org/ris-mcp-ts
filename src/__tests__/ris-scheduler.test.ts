import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { getDocumentContent, searchBundesrecht } from '../client.js';
import { loadDocument } from '../document-loader.js';
import { createFetchContext, fetchContext } from '../fetch-context.js';
import { risErrorKind } from '../helpers.js';

vi.hoisted(() => {
  vi.stubEnv('RIS_REQUEST_INTERVAL_MS', '2000');
  vi.stubEnv('RIS_MAX_CONCURRENCY', '1');
});
vi.unmock('../ris-scheduler.js');

const url = 'https://ris.bka.gv.at/doc.html';
const advance = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

describe('shared RIS provider limit', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    // Advance past any remaining cooldown on the real singleton.
    await advance(61_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('serializes registrations and bare client calls until two seconds after the last byte', async () => {
    let finish!: () => void;
    const a = createFetchContext(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              finish = () => controller.close();
            },
          }),
        ),
    );
    const b = createFetchContext(
      async () => new Response('{}', { headers: { 'cache-control': 'max-age=60' } }),
    );
    const bare = vi.fn(async () => new Response('body'));
    vi.stubGlobal('fetch', bare);

    const first = fetchContext.run(a, () => getDocumentContent(url));
    const second = fetchContext.run(b, () => searchBundesrecht({}));
    const third = getDocumentContent(url);
    await advance(5_000);
    expect(a.stats.upstreamRequests).toBe(1);
    expect(b.stats.upstreamRequests).toBe(0);
    expect(bare).not.toHaveBeenCalled();
    finish();
    await first;
    await advance(1_999);
    expect(b.stats.upstreamRequests).toBe(0);
    await advance(1);
    await second;
    expect(b.stats.upstreamRequests).toBe(1);
    await fetchContext.run(b, () => searchBundesrecht({}));
    expect(b.stats.searchHits).toBe(1);
    await advance(1_999);
    expect(bare).not.toHaveBeenCalled();
    await advance(1);
    await expect(third).resolves.toBe('body');
  });

  it('paces each redirect and search retry and prevents automatic hops', async () => {
    const starts: number[] = [];
    const replies = [
      new Response(null, { status: 302, headers: { location: '/next.html' } }),
      new Response('doc'),
      new Response('busy', { status: 503 }),
      new Response('{}'),
    ];
    const start = performance.now();
    const context = createFetchContext(async (_url, init) => {
      expect(init.redirect).toBe('manual');
      expect(new Headers(init.headers).get('connection')).toBe('close');
      expect(new Headers(init.headers).get('user-agent')).toContain('ris-mcp-ts/');
      starts.push(performance.now() - start);
      const reply = replies.shift();
      if (!reply) throw new Error('Unexpected request');
      return reply;
    });
    const pending = fetchContext.run(context, async () => {
      await getDocumentContent(url);
      await searchBundesrecht({});
    });
    await advance(6_000);
    await pending;
    expect(starts).toEqual([0, 2_000, 4_000, 6_000]);
    expect(context.stats.upstreamRequests).toBe(4);
  });

  it('paces search redirects and keeps validators and freshness with the original URL', async () => {
    const headers: Headers[] = [];
    const context = createFetchContext(async (_url, init) => {
      headers.push(new Headers(init.headers));
      if (headers.length === 1) return new Response('{}', { headers: { etag: '"original"' } });
      if (headers.length === 2)
        return new Response(null, { status: 301, headers: { location: '/new' } });
      return new Response('{}', { headers: { 'cache-control': 'max-age=60' } });
    });
    const load = fetchContext.run(context, async () => {
      await searchBundesrecht({});
      await searchBundesrecht({});
      await searchBundesrecht({});
    });
    await advance(3_999);
    expect(headers).toHaveLength(2);
    await advance(2_001);
    await load;
    expect(headers.map((h) => h.get('if-none-match'))).toEqual([null, '"original"', null, null]);
  });

  it('removes cancelled waiters both in the queue and during the pause without spending a slot', async () => {
    const context = createFetchContext(async () => new Response('ok'));
    const controllers = [new AbortController(), new AbortController()];
    await fetchContext.run(context, async () => {
      await getDocumentContent(url);
      const rejected = controllers.map(({ signal }) =>
        expect(getDocumentContent(url, undefined, signal)).rejects.toMatchObject({
          name: 'AbortError',
        }),
      );
      const last = getDocumentContent(url);
      await advance(500);
      controllers[1].abort();
      controllers[0].abort();
      await Promise.all(rejected);
      await advance(1_499);
      expect(context.stats.upstreamRequests).toBe(1);
      await advance(1);
      await expect(last).resolves.toBe('ok');
      expect(context.stats.upstreamRequests).toBe(2);
    });
  });

  it('keeps the gap after a failed transfer and bounds the queue', async () => {
    const context = createFetchContext(
      vi
        .fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockImplementation(async () => new Response('ok')),
    );
    await fetchContext.run(context, async () => {
      await expect(getDocumentContent(url)).rejects.toThrow('offline');
      const pending = Array.from({ length: 13 }, () => getDocumentContent(url));
      await expect(getDocumentContent(url)).rejects.toMatchObject({ statusCode: 429 });
      await advance(1_999);
      expect(context.stats.upstreamRequests).toBe(1);
      await advance(24_001);
      expect(await Promise.all(pending)).toHaveLength(13);
      expect(context.stats.upstreamRequests).toBe(14);
    });
  });

  it('preserves a 503 with Retry-After for the caller and reports the outage across registrations', async () => {
    const first = createFetchContext(
      async () =>
        new Response('maintenance detail', { status: 503, headers: { 'Retry-After': '8' } }),
    );
    const other = createFetchContext(async () => new Response('{}'));
    const original = fetchContext
      .run(first, () => searchBundesrecht({}))
      .catch((error: unknown) => error);
    const queued = fetchContext
      .run(other, () => getDocumentContent(url))
      .catch((error: unknown) => error);
    await advance(500);
    const error = await original;
    expect(error).toMatchObject({
      statusCode: 503,
      message: expect.stringContaining('maintenance detail'),
    });
    expect(risErrorKind(error)).toBe('upstream');
    const blocked = await queued;
    expect(blocked).toMatchObject({
      statusCode: 503,
      message: expect.not.stringContaining('maintenance detail'),
    });
    expect(risErrorKind(blocked)).toBe('upstream');
    await expect(fetchContext.run(other, () => searchBundesrecht({}))).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(first.stats.upstreamRequests).toBe(1);
    expect(other.stats.upstreamRequests).toBe(0);
    await advance(7_500);
    await fetchContext.run(other, () => searchBundesrecht({}));
    expect(other.stats.upstreamRequests).toBe(1);
  });

  it.each(['seconds', 'date', 'absent'])(
    'honors a 429 across clients without a fallback search (%s)',
    async (mode) => {
      const seconds = mode === 'absent' ? 60 : 8;
      const retry =
        mode === 'seconds' ? String(seconds) : new Date(Date.now() + seconds * 1_000).toUTCString();
      const headers = mode === 'absent' ? undefined : { 'retry-after': retry };
      const first = createFetchContext(async () => new Response('busy', { status: 429, headers }));
      const other = createFetchContext(async () => new Response('{}'));
      const load = fetchContext.run(first, () =>
        loadDocument(
          { dokumentnummer: 'NOR40000001', responseFormat: 'markdown' },
          new AbortController().signal,
        ),
      );
      const queued = fetchContext.run(other, () => searchBundesrecht({}));
      await expect(load).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining('Abruflimit'),
      });
      await expect(queued).rejects.toMatchObject({ statusCode: 429 });
      expect(first.stats.upstreamRequests).toBe(1);
      expect(other.stats.upstreamRequests).toBe(0);
      await advance(seconds * 1_000 - (mode === 'date' ? Date.now() % 1000 : 0) - 1);
      await expect(fetchContext.run(other, () => searchBundesrecht({}))).rejects.toMatchObject({
        statusCode: 429,
      });
      await advance(1);
      await fetchContext.run(other, () => searchBundesrecht({}));
      expect(other.stats.upstreamRequests).toBe(1);
    },
  );
});
