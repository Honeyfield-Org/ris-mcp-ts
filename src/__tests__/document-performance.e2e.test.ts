import { setTimeout as delay } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { constructDocumentUrl } from '../client.js';
import { CHARACTER_LIMIT } from '../formatting.js';
import {
  createDocumentCache,
  createRisStats,
  RIS_ERROR_META_KEY,
  registerRisTools,
  type FetchLike,
  type RisStats,
} from '../library.js';

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function session(
  fetch: FetchLike,
  documentCache = createDocumentCache(),
): Promise<{ client: Client; stats: RisStats }> {
  const stats = createRisStats();
  const server = new McpServer({ name: 'performance', version: '1' });
  registerRisTools(server, { fetch, documentCache, stats });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'tests', version: '1' });
  clients.push(client);
  await server.connect(b);
  await client.connect(a);
  await client.listTools();
  return { client, stats };
}

const id = 'NOR12019037';
const url = String(constructDocumentUrl(id));
const open = { name: 'ris_dokument', arguments: { dokumentnummer: id } };
const byUrl = { name: 'ris_dokument', arguments: { url } };
const chunk = { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: id } };
const batch = (
  ...dokumentnummern: string[]
): { name: string; arguments: { dokumentnummern: string[] } } => ({
  name: 'ris_dokumente',
  arguments: { dokumentnummern },
});
const html = '<h1>Titel</h1><p>Absatz eins</p>';
function fresh(body = html): Response {
  return new Response(body, { headers: { 'Cache-Control': 'public, max-age=600', etag: '"v1"' } });
}

describe('document cache and validators', () => {
  it('reuses the exact rendering across batch and single calls until eviction', async () => {
    let time = 0;
    const cache = createDocumentCache({ now: () => time, ttlMs: 100 });
    const { client, stats } = await session(async () => fresh(), cache);
    const first = await client.callTool(open);
    expect(await client.callTool(open)).toEqual(first);
    await client.callTool(batch(id));
    expect(stats).toMatchObject({ documentHits: 2, documentMisses: 1, upstreamRequests: 1 });
    time = 101;
    await client.callTool(open);
    expect(stats.upstreamRequests).toBe(2);
  });

  it('renews the paging window only when reopening a fresh document', async () => {
    let time = 0;
    const cache = createDocumentCache({ now: () => time, ttlMs: 100 });
    const { client, stats } = await session(async () => fresh(), cache);
    await client.callTool(open);
    time = 90;
    await client.callTool(open);
    time = 101;
    await client.callTool(chunk);
    await client.callTool(batch(id));
    expect(stats.upstreamRequests).toBe(1);
    time = 191;
    expect(cache.get(id)).toBeUndefined();
  });

  it('never extends HTTP freshness when renewing the viewer window', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const { client, stats } = await session(async () => fresh());
      await client.callTool(open);
      clock.mockReturnValue(590_000);
      await client.callTool(open);
      expect(stats.upstreamRequests).toBe(1);
      clock.mockReturnValue(601_000);
      await client.callTool(open);
      expect(stats.upstreamRequests).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([{ maxEntries: 2 }, { maxChars: 3000 }])(
    'keeps viewers ahead of batch entries under pressure (%j)',
    async (options) => {
      const cache = createDocumentCache(options);
      const { client, stats } = await session(async () => fresh('x'.repeat(1000)), cache);
      await client.callTool(open);
      await client.callTool(batch(...ids.filter((n) => n !== id), 'NOR12019040'));
      expect(cache.get(url)).toBeDefined();
      await client.callTool(chunk);
      await client.callTool(batch('NOR12019040'));
      expect(stats.upstreamRequests).toBe(11);
      expect(cache.size).toBe(2);
    },
  );

  it('protects the original viewer offsets when a batch finds a newer version by number', async () => {
    const fetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response('Original'))
      .mockResolvedValueOnce(fresh('Neue Fassung'));
    const { client } = await session(fetch);
    await client.callTool(byUrl);
    expect((await client.callTool(batch(id))).structuredContent).toMatchObject({
      documents: [{ text: expect.stringContaining('Neue Fassung') }],
    });
    expect(
      (await client.callTool({ ...chunk, arguments: { url } })).structuredContent,
    ).toMatchObject({
      text: expect.stringContaining('Original'),
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps only the open viewer snapshot when a batch receives no-store', async () => {
    const fetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response('Original', { headers: { ETag: '"old"' } }))
      .mockResolvedValueOnce(
        new Response('Nur im Batch', { headers: { 'Cache-Control': 'no-store' } }),
      )
      .mockResolvedValueOnce(fresh('Neu geöffnet'));
    const { client } = await session(fetch);
    await client.callTool(open);
    expect((await client.callTool(batch(id))).structuredContent).toMatchObject({
      documents: [{ text: expect.stringContaining('Nur im Batch') }],
    });
    expect(
      (await client.callTool({ ...chunk, arguments: { url } })).structuredContent,
    ).toMatchObject({
      text: expect.stringContaining('Original'),
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await client.callTool(open)).structuredContent).toMatchObject({
      text: expect.stringContaining('Neu geöffnet'),
    });
    expect(new Headers(fetch.mock.calls[2][1].headers).has('if-none-match')).toBe(false);
  });

  it('promotes a batch load when a viewer joins in flight', async () => {
    const cache = createDocumentCache({ maxEntries: 1 });
    const { client, stats } = await session(async () => {
      await delay(5);
      return fresh();
    }, cache);
    await Promise.all([client.callTool(batch(id)), client.callTool(open)]);
    await client.callTool(batch(ids[0]));
    await client.callTool(chunk);
    expect(stats).toMatchObject({ joined: 1, upstreamRequests: 2 });
  });

  it('separates URL, number, JSON, and mixed inputs but allows viewer aliases', async () => {
    const { client, stats } = await session(async () => fresh());
    const first = await client.callTool(open);
    await client.callTool({ ...chunk, arguments: { url } });
    expect(stats.upstreamRequests).toBe(1);
    const second = await client.callTool(byUrl);
    expect(second.structuredContent).not.toEqual(first.structuredContent);
    await client.callTool({ ...open, arguments: { dokumentnummer: id, url } });
    await client.callTool({ ...open, arguments: { dokumentnummer: id, response_format: 'json' } });
    expect(stats.upstreamRequests).toBe(4);
    const invalid = await client.callTool({
      ...chunk,
      arguments: { dokumentnummer: id, url: 'https://example.org/' },
    });
    expect(invalid.isError).toBe(true);
    expect(stats.upstreamRequests).toBe(4);
  });

  it.each([
    { 'Cache-Control': 'no-cache, max-age=600' },
    { 'Cache-Control': 'max-age=0' },
    { 'Cache-Control': 'max-age=50', Age: '51' },
    { 'Cache-Control': 'max-age=60, max-age=90' },
    { 'Cache-Control': 'max-age=120', Date: 'Thu, 01 Jan 1970 00:00:00 GMT' },
    {},
  ])('revalidates stale entries and refreshes the policy on 304 (%j)', async (headers) => {
    const validator = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response(html, { headers: { ...headers, ETag: '"original"' } }))
      .mockResolvedValueOnce(
        new Response(null, { status: 304, headers: { 'Cache-Control': 'max-age=60' } }),
      );
    const { client, stats } = await session(validator);
    const first = await client.callTool(open);
    expect(await client.callTool(open)).toEqual(first);
    expect(new Headers(validator.mock.calls[1][1].headers).get('if-none-match')).toBe('"original"');
    expect(await client.callTool(open)).toEqual(first);
    expect(stats).toMatchObject({ revalidated: 1, upstreamRequests: 2, documentHits: 1 });
  });

  it('replaces changed content and invalidates the old viewer snapshot on no-store', async () => {
    const cache = createDocumentCache();
    const fetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response(html, { headers: { ETag: '"old"' } }))
      .mockResolvedValueOnce(
        new Response('Neu', { headers: { 'Cache-Control': 'no-store, max-age=600' } }),
      )
      .mockResolvedValueOnce(fresh('Dritte Fassung'));
    const { client } = await session(fetch, cache);
    await client.callTool(open);
    expect(cache.size).toBe(1);
    expect((await client.callTool(open)).structuredContent).toMatchObject({
      text: expect.stringContaining('Neu'),
    });
    expect(cache.size).toBe(0);
    expect((await client.callTool(chunk)).structuredContent).toMatchObject({
      text: expect.stringContaining('Dritte Fassung'),
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not forward a validator on a redirect or cache the chain as fresh', async () => {
    const fetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response(html, { headers: { ETag: '"old"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/new' } }))
      .mockResolvedValueOnce(fresh('Neu'))
      .mockResolvedValueOnce(fresh('Aktuell'));
    const { client } = await session(fetch);
    await client.callTool(byUrl);
    await client.callTool(byUrl);
    expect(fetch.mock.calls[1][1].headers).toEqual({ 'If-None-Match': '"old"' });
    expect(fetch.mock.calls[2][1].headers).toBeUndefined();
    await client.callTool(byUrl);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('never retains errors or transfers a validator to another server', async () => {
    const cache = createDocumentCache();
    const a = await session(async () => fresh(), cache);
    await a.client.callTool(byUrl);
    const fetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(fresh('Server B'));
    const b = await session(fetch, cache);
    expect((await b.client.callTool(byUrl)).isError).toBe(true);
    expect(fetch.mock.calls[0][1].headers).toBeUndefined();
    expect((await b.client.callTool(byUrl)).structuredContent).toMatchObject({
      text: expect.stringContaining('Server B'),
    });
  });
});

describe('concurrent calls', () => {
  it('shares a cold document across sections and opens without sharing the offset', async () => {
    const { client, stats } = await session(async () => {
      await delay(5);
      return fresh();
    });
    const [full, first, second] = await Promise.all([
      client.callTool(open),
      client.callTool(chunk),
      client.callTool({ ...chunk, arguments: { dokumentnummer: id, offset: 10 } }),
    ]);
    expect(stats).toMatchObject({ joined: 2, upstreamRequests: 1 });
    const { text } = full.structuredContent as { text: string };
    expect(first.structuredContent).toMatchObject({ text });
    expect(second.structuredContent).toMatchObject({ text: text.slice(10) });
  });

  it('detaches a cancelled reader while another reader still needs the result', async () => {
    let finish: () => void = () => {
      throw new Error('not started');
    };
    const fetch = vi.fn<FetchLike>(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(fresh());
        }),
    );
    const { client, stats } = await session(fetch);
    const controller = new AbortController();
    const first = client.callTool(open, undefined, { signal: controller.signal });
    const second = client.callTool(open);
    await vi.waitFor(() => expect(stats.joined).toBe(1));
    controller.abort();
    await expect(first).rejects.toThrow();
    await delay(5);
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(false);
    finish();
    expect((await second).isError).toBeFalsy();
    expect(stats.upstreamRequests).toBe(1);
  });

  it('cancels the four active loads and removes the remaining jobs from the queue', async () => {
    const fetch = vi.fn<FetchLike>(
      (_, init) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const { client } = await session(fetch);
    const controller = new AbortController();
    const pending = client.callTool(batch(...ids), undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() =>
      expect(fetch.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true),
    );
    fetch.mockResolvedValueOnce(fresh());
    expect((await client.callTool(open)).isError).toBeFalsy();
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});

const ids = Array.from({ length: 10 }, (_, i) => 'NOR1201903' + String(i));
describe('ris_dokumente', () => {
  it('limits overlapping batches to four loads and keeps order and duplicates', async () => {
    let active = 0,
      peak = 0;
    const { client, stats } = await session(async (url) => {
      peak = Math.max(peak, ++active);
      await delay(url.includes(ids[0]) ? 20 : 3);
      active--;
      return fresh(url);
    });
    const requested = [...ids.slice(0, 5), ids[0]];
    const [a, b] = await Promise.all([
      client.callTool(batch(...requested)),
      client.callTool(batch(...ids.slice(5))),
    ]);
    expect(peak).toBe(4);
    expect(stats.upstreamRequests).toBe(10);
    expect(a.structuredContent).toMatchObject({
      documents: requested.map((dokumentnummer) => ({
        dokumentnummer,
        success: true,
        truncated: false,
      })),
      attribution: { license: 'CC BY 4.0' },
    });
    expect(b.isError).toBeFalsy();
  });

  it('retains the successful items, flagging the tool only if every lookup fails', async () => {
    const { client } = await session(async (url) =>
      url.includes(id) ? fresh() : new Response('missing', { status: 404 }),
    );
    const mixed = await client.callTool(batch(id, ids[0]));
    expect(mixed.isError).toBeFalsy();
    expect(mixed.structuredContent).toMatchObject({
      documents: [{ success: true }, { success: false, kind: 'client' }],
    });
    const failed = await client.callTool(batch(ids[0]));
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toMatchObject({ documents: [{ success: false }] });
  });

  it('respects the shared budget in the attributed text and serialized payload', async () => {
    const { client } = await session(async () => fresh('<p>' + '§ "😀"'.repeat(10000) + '</p>'));
    const result = await client.callTool(batch(...ids));
    expect(result.isError).toBeFalsy();
    const [{ text }] = result.content as { text: string }[];
    expect(text.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
    expect(JSON.stringify(result.structuredContent).length).toBeLessThanOrEqual(CHARACTER_LIMIT);
    expect(result.structuredContent).toMatchObject({
      documents: ids.map((dokumentnummer) => ({ dokumentnummer, truncated: true })),
    });
  });

  it('rejects invalid batches before starting any requests', async () => {
    const { client, stats } = await session(async () => fresh());
    for (const input of [[], [...ids, id], ['bad']]) {
      expect((await client.callTool(batch(...input))).isError).toBe(true);
    }
    expect(stats.upstreamRequests).toBe(0);
  });
});

it.each([
  { 'Cache-Control': 'private, max-age=60' },
  { 'Cache-Control': 'max-age=60', Vary: 'Authorization' },
  { 'Cache-Control': 'max-age=60', 'Set-Cookie': 'session=test' },
])('does not reuse validators on personalized responses (%j)', async (headers) => {
  const fetch = vi.fn<FetchLike>(
    async () => new Response(html, { headers: { ...headers, ETag: '"private"' } }),
  );
  const { client } = await session(fetch);
  await client.callTool(open);
  await client.callTool(open);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][1].headers).toBeUndefined();
});

it('preserves ordered lookup errors when the fallback returns no matching records', async () => {
  const { client } = await session(async (url) =>
    url.includes('/Dokumente/')
      ? new Response('missing', { status: 404 })
      : new Response('{"OgdSearchResult":{}}'),
  );
  const failed = await client.callTool(batch(ids[0], ids[1]));
  expect(failed.isError).toBe(true);
  expect(failed.structuredContent).toMatchObject({
    documents: ids
      .slice(0, 2)
      .map((dokumentnummer) => ({ dokumentnummer, success: false, kind: 'client' })),
  });
});

it.each([
  { status: 503, mismatch: false, kind: 'upstream' },
  { status: 500, mismatch: true, kind: 'upstream' },
  { status: 404, mismatch: true, kind: 'client' },
  { status: 'network', mismatch: false, kind: 'upstream' },
  { status: 'timeout', mismatch: false, kind: 'timeout' },
])(
  'preserves direct error kind after an unsuccessful search ($status, mismatch=$mismatch)',
  async ({ status, mismatch, kind }) => {
    const { client } = await session(async (url) => {
      if (url.includes('/Dokumente/')) {
        if (status === 'timeout') throw new DOMException('Timeout', 'AbortError');
        if (typeof status !== 'number') throw new TypeError('Network failure');
        return new Response('', { status });
      }
      const other = { Data: { Metadaten: { Technisch: { ID: ids[0] } } } };
      return Response.json({
        OgdSearchResult: {
          OgdDocumentResults: {
            OgdDocumentReference: mismatch ? [other] : [],
          },
        },
      });
    });
    const result = await client.callTool(open);
    expect(result._meta?.[RIS_ERROR_META_KEY]).toBe(kind);
    expect(result.content).toMatchObject([
      { text: expect.stringContaining(mismatch ? 'aber keines' : 'Keine Ergebnisse') },
    ]);
  },
);

it('joins concurrent no-cache searches without reusing a result with no ETag', async () => {
  const { client, stats } = await session(async () => {
    await delay(5);
    return Response.json(
      { OgdSearchResult: {} },
      {
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
      },
    );
  });
  const query = { name: 'ris_bundesrecht', arguments: { suchworte: 'Miete' } };
  const searches = await Promise.all([client.callTool(query), client.callTool(query)]);
  expect(searches[0].isError).toBeFalsy();
  await client.callTool(query);
  expect(stats).toMatchObject({ joined: 1, searchHits: 0, upstreamRequests: 2 });
});
