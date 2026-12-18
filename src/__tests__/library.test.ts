/**
 * Tests for the library entry point (`ris-mcp-ts/library`): tool registration on
 * a caller-owned server, the per-server fetch hook, the handler wrapper, the
 * machine-readable error kind and the CC BY 4.0 attribution.
 */

import { readFileSync } from 'node:fs';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ATTRIBUTION_LICENSE,
  ATTRIBUTION_TEXT,
  LEGAL_NOTICE,
  RIS_ERROR_META_KEY,
  RIS_TOOL_NAMES,
  UNCOUNTED_TOOLS,
  createDocumentCache,
  createRisStats,
  createRisToolRegistration,
  registerRisTools,
  type RisToolOptions,
} from '../library.js';

const judikaturBody = readFileSync(
  new URL('./fixtures/judikatur-search-raw.json', import.meta.url),
  'utf8',
);

type Fetch = NonNullable<RisToolOptions['fetch']>;

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

async function connect(options: RisToolOptions = {}): Promise<Client> {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerRisTools(server, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const SEARCH = { name: 'ris_judikatur', arguments: { suchworte: 'Gewährleistung' } };

afterEach(() => {
  vi.unstubAllGlobals();
});

it('reuses a registration across HTTP servers while passing each request context to the wrapper', async () => {
  const stats = createRisStats();
  const documentCache = createDocumentCache();
  const fetch = vi.fn<Fetch>(async () => new Response('<p>Text</p>'));
  const contexts: { name: string; clientId?: string; signal: AbortSignal }[] = [];
  const register = createRisToolRegistration({
    fetch,
    stats,
    documentCache,
    viewerKeys: 'exact',
    wrapHandler: (name, handler) => async (args, ctx) => {
      contexts.push({ name, clientId: ctx.http?.authInfo?.clientId, signal: ctx.mcpReq.signal });
      return handler(args, ctx);
    },
  });
  const factory = vi.fn(() => {
    const server = new McpServer({ name: 'host', version: '1' });
    register(server);
    return server;
  });
  const http = createMcpHandler(factory, { legacy: 'reject' });
  const version = '2026-07-28';
  const number = { dokumentnummer: 'NOR12019037' };
  const mixed = { ...number, url: 'https://www.ris.bka.gv.at/Dokumente/other.html' };
  async function call(id: number, name: string, args: Record<string, string>): Promise<void> {
    const clientId = 'client-' + id;
    const request = new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Method': 'tools/call',
        'Mcp-Name': name,
        'MCP-Protocol-Version': version,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    const response = await http.fetch(request, {
      authInfo: { token: 'test', clientId, scopes: [] },
    });
    expect(await response.json()).toMatchObject({
      id,
      result: { structuredContent: { text: expect.stringContaining('Text') } },
    });
  }
  try {
    await call(1, 'ris_dokument', mixed);
    await call(2, 'ris_dokument_abschnitt', mixed);
    await call(3, 'ris_dokument_abschnitt', number);
    expect(factory).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(documentCache.size).toBe(2);
    expect(stats).toMatchObject({ upstreamRequests: 2, documentHits: 1, documentMisses: 2 });
    expect(contexts).toEqual([
      { name: 'ris_dokument', clientId: 'client-1', signal: expect.any(AbortSignal) },
      { name: 'ris_dokument_abschnitt', clientId: 'client-2', signal: expect.any(AbortSignal) },
      { name: 'ris_dokument_abschnitt', clientId: 'client-3', signal: expect.any(AbortSignal) },
    ]);
    expect(new Set(contexts.map((ctx) => ctx.signal)).size).toBe(3);
  } finally {
    await http.close();
  }
});

describe('registerRisTools', () => {
  it('exposes the library entry in package.json exports', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(pkg.exports['./library']).toMatchObject({
      import: './dist/library.js',
      types: './dist/library.d.ts',
    });
  });

  it('registers all 14 tools with title, readOnlyHint and the legal notice', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...RIS_TOOL_NAMES].sort());
    expect(RIS_TOOL_NAMES).toHaveLength(14);
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.description, tool.name).toContain(LEGAL_NOTICE);
    }
    expect(UNCOUNTED_TOOLS).toEqual(['ris_dokument_abschnitt']);
  });

  it('routes RIS requests through the injected fetch instead of the global one', async () => {
    const globalFetch = vi.fn<Fetch>();
    vi.stubGlobal('fetch', globalFetch);
    const injected = vi.fn<Fetch>(async () => jsonResponse(judikaturBody));
    const client = await connect({ fetch: injected });
    const result = await client.callTool(SEARCH);
    expect(result.isError).toBeFalsy();
    expect(injected).toHaveBeenCalledTimes(1);
    expect(String(injected.mock.calls[0]?.[0])).toMatch(/^https:\/\/data\.bka\.gv\.at\//);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('keeps the fetch hooks of two servers apart under concurrency', async () => {
    const a = vi.fn<Fetch>(async () => jsonResponse(judikaturBody));
    const b = vi.fn<Fetch>(async () => jsonResponse(judikaturBody));
    const [clientA, clientB] = await Promise.all([connect({ fetch: a }), connect({ fetch: b })]);
    await Promise.all([
      clientA.callTool(SEARCH),
      clientB.callTool(SEARCH),
      clientA.callTool(SEARCH),
    ]);
    // The two calls on A share work. B still uses its own fetch.
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('wraps every handler once with its tool name and returns the wrapper result', async () => {
    const names: string[] = [];
    const client = await connect({
      fetch: async () => jsonResponse(judikaturBody),
      wrapHandler: (name, handler) => {
        names.push(name);
        return async (args, extra) => {
          const result = await handler(args, extra);
          return { ...result, _meta: { ...result._meta, wrapped: name } };
        };
      },
    });
    expect(names.sort()).toEqual([...RIS_TOOL_NAMES].sort());
    const result = await client.callTool(SEARCH);
    expect(result._meta?.wrapped).toBe('ris_judikatur');
  });

  it('attaches the CC BY 4.0 attribution to text and structured content', async () => {
    const client = await connect({ fetch: async () => jsonResponse(judikaturBody) });
    const result = await client.callTool(SEARCH);
    const texts = (result.content as { type: string; text?: string }[])
      .map((c) => c.text ?? '')
      .join('\n');
    expect(texts).toContain(ATTRIBUTION_TEXT);
    expect(texts).toContain('https://www.ris.bka.gv.at');
    expect(
      (result.structuredContent as { attribution?: unknown } | undefined)?.attribution,
    ).toEqual({
      text: ATTRIBUTION_TEXT,
      license: ATTRIBUTION_LICENSE,
      source_url: 'https://www.ris.bka.gv.at',
    });
  });

  it.each([
    [503, 'upstream'],
    [500, 'upstream'],
    [404, 'client'],
  ])('marks an RIS HTTP %i as error kind %s', async (status, kind) => {
    const client = await connect({ fetch: async () => jsonResponse('{}', status) });
    const result = await client.callTool(SEARCH);
    expect(result.isError).toBe(true);
    expect(result._meta?.[RIS_ERROR_META_KEY]).toBe(kind);
    const text = (result.content as { text: string }[])[0]?.text ?? '';
    expect(text).not.toContain(ATTRIBUTION_TEXT);
  });

  it('marks an unparseable RIS answer as error kind parsing', async () => {
    const client = await connect({ fetch: async () => jsonResponse('not json') });
    const result = await client.callTool(SEARCH);
    expect(result._meta?.[RIS_ERROR_META_KEY]).toBe('parsing');
  });

  it('marks a missing-argument error as validation, without RIS call', async () => {
    const injected = vi.fn<Fetch>();
    const client = await connect({ fetch: injected });
    const result = await client.callTool({ name: 'ris_judikatur', arguments: {} });
    expect(result.isError).toBe(true);
    expect(result._meta?.[RIS_ERROR_META_KEY]).toBe('validation');
    expect(injected).not.toHaveBeenCalled();
  });
});

describe('HTTP search caching', () => {
  it('only reuses a no-cache result after validation, including a change of freshness on 304', async () => {
    const fetch = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(
        new Response(judikaturBody, { headers: { ETag: '"result"', 'Cache-Control': 'no-cache' } }),
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 304, headers: { 'Cache-Control': 'max-age=120' } }),
      )
      .mockResolvedValueOnce(jsonResponse(judikaturBody));
    const client = await connect({ fetch });
    const first = await client.callTool(SEARCH);
    expect(await client.callTool(SEARCH)).toEqual(first);
    expect(fetch.mock.calls[1][1].headers).toMatchObject({ 'If-None-Match': '"result"' });
    expect(await client.callTool(SEARCH)).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(2);
    await client.callTool({ ...SEARCH, arguments: { suchworte: 'Mietrecht' } });
    expect(fetch).toHaveBeenCalledTimes(3);
    await client.close();
  });

  it('does not store an invalid search body or a response marked no-store', async () => {
    const headers = { 'Cache-Control': 'max-age=30' };
    const fetch = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(new Response('broken', { headers }))
      .mockResolvedValueOnce(
        new Response(judikaturBody, { headers: { 'Cache-Control': 'no-store, max-age=60' } }),
      )
      .mockResolvedValueOnce(new Response(judikaturBody, { headers }));
    const client = await connect({ fetch });
    expect((await client.callTool(SEARCH)).isError).toBe(true);
    for (let i = 0; i < 3; i++) expect((await client.callTool(SEARCH)).isError).toBeFalsy();
    expect(fetch).toHaveBeenCalledTimes(3);
    await client.close();
  });
});

it('bounds cached searches by entry count and response length', async () => {
  const fetch = vi.fn<Fetch>(
    async (url) =>
      new Response(judikaturBody + (url.includes('large') ? ' '.repeat(50_000) : ''), {
        headers: { 'Cache-Control': 'max-age=120' },
      }),
  );
  const client = await connect({ fetch });
  for (const suchworte of ['a', 'b', 'c', 'd', 'e', 'f', 'f', 'a', 'large', 'large']) {
    await client.callTool({ ...SEARCH, arguments: { suchworte } });
  }
  expect(fetch).toHaveBeenCalledTimes(9);
  await client.close();
});
