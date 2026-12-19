/**
 * InMemoryTransport speaks only the initialize protocol. Exercise the actual
 * entry points and pin the new revision so fallback can't turn a failure green.
 */
import { once } from 'node:events';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { app, MAX_SESSIONS, sessions, sweepIdleSessions, VERSION } from '../http.js';
import { RIS_ERROR_META_KEY, RIS_TOOL_NAMES } from '../library.js';
import * as servers from '../server.js';
import { SEARCH_WIDGET_RESOURCE_URI, VIEWER_WIDGET_RESOURCE_URI } from '../widgets.js';

const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';
const clientInfo = { name: 'test', version: '1' };
const discovery = {
  jsonrpc: '2.0',
  id: 2,
  method: 'server/discover',
  params: {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientInfo': clientInfo,
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  },
} as const;
const networkFetch = globalThis.fetch;
let http: Server;
let url: URL;

beforeAll(async () => {
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Missing local TCP address');
  url = new URL(`http://127.0.0.1:${address.port}/mcp`);
});

afterEach(() => {
  vi.restoreAllMocks();
  sweepIdleSessions(Infinity);
});

afterAll(async () => {
  http.close();
  await once(http, 'close');
});

function clientFor(revision: string): Client {
  return new Client(
    { name: 'ris-test', version: '1' },
    { versionNegotiation: { mode: revision === MODERN ? { pin: MODERN } : 'legacy' } },
  );
}

function httpTransport(ip: string): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(url, {
    // RIS fetches are mocked separately from the real loopback transport.
    fetch: networkFetch,
    requestInit: { headers: { 'x-forwarded-for': ip } },
  });
}

describe.each([LEGACY, MODERN])('MCP %s', (revision) => {
  it.each(['stdio', 'http'])(
    'serves all tools and both widgets over %s',
    async (kind) => {
      const client = clientFor(revision);
      const transport =
        kind === 'http'
          ? httpTransport('192.0.2.1')
          : new StdioClientTransport({
              command: process.execPath,
              args: ['--import', 'tsx', fileURLToPath(new URL('../index.ts', import.meta.url))],
            });
      try {
        await client.connect(transport);
        expect(client.getNegotiatedProtocolVersion()).toBe(revision);
        expect(client.getServerVersion()).toEqual({ name: 'ris-mcp', version: VERSION });
        // Static lists: nothing to subscribe to, on either protocol or transport.
        expect(client.getServerCapabilities()).toMatchObject({
          tools: { listChanged: false },
          resources: { listChanged: false },
        });
        expect(client.getServerCapabilities()?.resources?.subscribe).toBeUndefined();
        expect(client.getServerCapabilities()?.prompts).toBeUndefined();
        if (transport instanceof StreamableHTTPClientTransport) {
          expect(Boolean(transport.sessionId)).toBe(revision === LEGACY);
          expect(sessions.size).toBe(revision === LEGACY ? 1 : 0);
        }

        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name).sort()).toEqual([...RIS_TOOL_NAMES].sort());
        expect(tools.find((tool) => tool.name === 'ris_dokument_abschnitt')?._meta?.ui).toEqual({
          visibility: ['app'],
        });
        const { resources } = await client.listResources();
        expect(resources.map((item) => item.uri).sort()).toEqual([
          SEARCH_WIDGET_RESOURCE_URI,
          VIEWER_WIDGET_RESOURCE_URI,
        ]);
        for (const { uri } of resources) {
          const { contents } = await client.readResource({ uri });
          expect(contents[0]).toMatchObject({ text: expect.stringContaining('nojs-marker') });
        }
        const invalid = await client.callTool({ name: 'ris_dokument', arguments: {} });
        expect(invalid.isError).toBe(true);
        expect(invalid._meta?.[RIS_ERROR_META_KEY]).toBe('validation');
      } finally {
        if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
          await transport.terminateSession();
        }
        await client.close();
      }
    },
    15_000,
  );
});

it('allows a stdio discovery probe followed by a legacy initialize', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('../index.ts', import.meta.url))],
  });
  const replies: unknown[] = [];
  transport.onmessage = (message) => replies.push(message);
  try {
    await transport.start();
    await transport.send(discovery);
    await transport.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: { protocolVersion: LEGACY, capabilities: {}, clientInfo },
    });
    await vi.waitFor(() => expect(replies).toHaveLength(2), { timeout: 10_000 });
    expect(replies).toMatchObject([
      { id: 2, result: { supportedVersions: expect.arrayContaining([MODERN]) } },
      { id: 3, result: { protocolVersion: LEGACY, serverInfo: { name: 'ris-mcp' } } },
    ]);
  } finally {
    await transport.close();
  }
}, 15_000);

const args = { dokumentnummer: 'NOR12019037' };
const open = { name: 'ris_dokument', arguments: args };
const section = { name: 'ris_dokument_abschnitt', arguments: args };

describe('stateless HTTP', () => {
  async function fillRegistrations(valid: boolean): Promise<void> {
    for (let i = 1; i <= MAX_SESSIONS; i++) {
      const post = request(app)
        .post('/mcp')
        .set('X-Forwarded-For', '198.51.100.' + i)
        .set('Accept', 'application/json, text/event-stream')
        .set('MCP-Protocol-Version', MODERN)
        .set('Mcp-Method', 'server/discover');
      await post.send(valid ? discovery : {}).expect(valid ? 200 : 400);
    }
  }

  it('rejects a malformed Host as JSON after charging the inbound limit', async () => {
    const response = await request(app)
      .post('/mcp')
      .set('Host', 'bad host')
      .set('X-Forwarded-For', '192.0.2.10')
      .send(discovery);
    expect(response.status).toBe(400);
    expect(response.type).toBe('application/json');
    expect(response.headers.ratelimit).toBeDefined();
  });

  it('logs a failed server factory but keeps rejected envelopes out of the error log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('test factory failed');
    const factory = vi.spyOn(servers, 'createServer').mockImplementationOnce(() => {
      throw failure;
    });
    const post = () =>
      request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('MCP-Protocol-Version', MODERN)
        .set('Mcp-Method', 'server/discover');
    await post().send({}).expect(400);
    expect(factory).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    await post().send(discovery).expect(500);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('RIS MCP HTTP:', expect.stringContaining('500 Error'));
  });

  const listen = {
    jsonrpc: '2.0',
    id: 7,
    method: 'subscriptions/listen',
    params: {
      notifications: {
        toolsListChanged: true,
        promptsListChanged: true,
        resourcesListChanged: true,
        resourceSubscriptions: [VIEWER_WIDGET_RESOURCE_URI],
      },
      _meta: discovery.params._meta,
    },
  } as const;
  const postListen = () =>
    request(app)
      .post('/mcp')
      .set('X-Forwarded-For', '192.0.2.20')
      .set('Accept', 'application/json, text/event-stream')
      .set('MCP-Protocol-Version', MODERN)
      .set('Mcp-Method', 'subscriptions/listen')
      .send(listen);

  it('completes a subscriptions/listen at once instead of holding a stream open', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // supertest resolves only when the response has ended: a held subscription
    // would run into the test timeout here.
    for (let i = 0; i < 30; i++) {
      const response = await postListen().expect(200);
      expect(response.type).toBe('text/event-stream');
      const frames = response.text
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
      expect(frames).toMatchObject([
        { method: 'notifications/subscriptions/acknowledged', params: { notifications: {} } },
        { id: 7, result: { resultType: 'complete' } },
      ]);
      expect(Object.keys((frames[0].params as { notifications: object }).notifications)).toEqual(
        [],
      );
    }
    expect(log).not.toHaveBeenCalled();
  });

  it('logs an SDK error answered with HTTP 200 exactly once and without its payload', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('close failed {"authorization":"Bearer geheim"}');
    const createServer = servers.createServer;
    vi.spyOn(servers, 'createServer').mockImplementationOnce((register) => {
      const server = createServer(register);
      // The listen branch closes its per-request server while the response is
      // already on its way out as 200 — the SDK reports the failure, the status
      // never shows it.
      server.close = () => Promise.reject(failure);
      return server;
    });
    await postListen().expect(200);
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(log).toHaveBeenCalledWith('RIS MCP HTTP:', expect.stringContaining('200 Error'));
    expect(JSON.stringify(log.mock.calls)).not.toContain('geheim');

    // An ordinary listen afterwards adds nothing.
    await postListen().expect(200);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('logs late stream errors once per request, even when the SDK reuses an error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new TypeError('write failed: Bearer private-token');
    const createServer = servers.createServer;
    const callbacks: (() => void)[] = [];
    vi.spyOn(servers, 'createServer').mockImplementation((register) => {
      const server = createServer(register);
      callbacks.push(() => server.server.onerror?.(failure));
      return server;
    });
    await postListen().expect(200);
    await postListen().expect(200);
    expect(callbacks).toHaveLength(2);
    for (const notify of callbacks) {
      notify();
      notify();
    }
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('RIS MCP HTTP:', expect.stringContaining('200 TypeError'));
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-token');
  });

  it('keeps the viewer cache when rejected requests come from new networks', async () => {
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('<p>Text</p>'));
    const client = clientFor(MODERN);
    try {
      await client.connect(httpTransport('192.0.2.11'));
      await client.callTool(open);
      await fillRegistrations(false);
      expect((await client.callTool(section)).isError).toBeFalsy();
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });

  it('lets an in-flight call finish when its registration is evicted', async () => {
    let finish: (() => void) | undefined;
    let signal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener('abort', () => reject(signal?.reason));
          finish = () => resolve(new Response('<p>Erledigt</p>'));
        }),
    );
    const client = clientFor(MODERN);
    try {
      await client.connect(httpTransport('192.0.2.12'));
      const pending = client.callTool(open).catch((error: unknown) => error);
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));
      await fillRegistrations(true);
      finish?.();
      expect(await pending).toMatchObject({
        structuredContent: { text: expect.stringContaining('Erledigt') },
      });
      expect(signal?.aborted).toBe(false);
    } finally {
      finish?.();
      await client.close();
    }
  }, 15_000);

  it('shares viewer state across requests, isolated by network and cleared on expiry', async () => {
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected RIS fetch'))
      .mockResolvedValueOnce(new Response('<p>Original</p>'))
      .mockResolvedValueOnce(new Response('<p>Andere IP</p>'))
      .mockResolvedValueOnce(new Response('<p>Neu</p>'));
    const a = clientFor(MODERN);
    const b = clientFor(MODERN);
    try {
      await a.connect(httpTransport('192.0.2.2'));
      await b.connect(httpTransport('192.0.2.3'));
      await a.listTools();
      const doc = await a.callTool(open);
      expect(doc.structuredContent).toMatchObject({
        text: expect.stringContaining('Original'),
        attribution: expect.any(Object),
      });
      expect((await b.callTool(section)).structuredContent).toMatchObject({
        text: expect.stringContaining('Andere IP'),
      });
      expect((await a.callTool(section)).structuredContent).toMatchObject({
        text: expect.stringContaining('Original'),
      });
      expect(upstream).toHaveBeenCalledTimes(2);
      sweepIdleSessions(Infinity);
      expect((await a.callTool(section)).structuredContent).toMatchObject({
        text: expect.stringContaining('Neu'),
      });
      expect(upstream).toHaveBeenCalledTimes(3);
      expect(sessions.size).toBe(0);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it('keeps number and explicit URL snapshots apart behind the same proxy', async () => {
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected RIS fetch'))
      .mockResolvedValueOnce(new Response('<p>Nach Nummer</p>'))
      .mockResolvedValueOnce(new Response('<p>Nach URL</p>'));
    const a = clientFor(MODERN);
    const b = clientFor(MODERN);
    const mixed = { ...args, url: 'https://www.ris.bka.gv.at/Dokumente/other.html' };
    try {
      await a.connect(httpTransport('192.0.2.6'));
      await b.connect(httpTransport('192.0.2.6'));
      await a.callTool(open);
      const doc = await b.callTool({ ...open, arguments: mixed });
      expect(doc.structuredContent).toMatchObject({ via_url: true, source_url: mixed.url });
      expect((await a.callTool(section)).structuredContent).toMatchObject({
        text: expect.stringContaining('Nach Nummer'),
      });
      expect((await b.callTool({ ...section, arguments: mixed })).structuredContent).toMatchObject({
        text: expect.stringContaining('Nach URL'),
      });
      expect(upstream).toHaveBeenCalledTimes(2);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it('allows multiple readers per network and keeps the rolling fetch limit across eviction', async () => {
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () => new Response('<p>Text</p>', { headers: { 'cache-control': 'no-store' } }),
      );
    const client = clientFor(MODERN);
    const second = clientFor(MODERN);
    try {
      await client.connect(httpTransport('192.0.2.4'));
      await second.connect(httpTransport('192.0.2.4'));
      const batch = {
        name: 'ris_dokumente',
        arguments: { dokumentnummern: Array.from({ length: 10 }, (_, i) => 'NOR1201903' + i) },
      };
      for (let i = 0; i < 24; i++) {
        const reader = i < 6 ? client : second;
        expect((await reader.callTool(batch)).isError).toBeFalsy();
      }
      await fillRegistrations(true);
      const limited = await client.callTool(open);
      expect(limited.isError).toBe(true);
      expect(limited._meta?.[RIS_ERROR_META_KEY]).toBe('client');
      expect(upstream).toHaveBeenCalledTimes(240);
      expect(limited.content).toMatchObject([{ text: expect.stringContaining('240 RIS-Abrufen') }]);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      expect((await second.callTool(open)).isError).toBeFalsy();
      expect(upstream).toHaveBeenCalledTimes(241);
    } finally {
      await Promise.all([client.close(), second.close()]);
    }
  }, 15_000);

  it('cancels the upstream fetch when the HTTP client disconnects', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let signal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener('abort', () => reject(signal?.reason));
        }),
    );
    const client = clientFor(MODERN);
    try {
      await client.connect(httpTransport('192.0.2.5'));
      const controller = new AbortController();
      const pending = client.callTool(open, { signal: controller.signal });
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));
      controller.abort();
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      expect(log).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('charges discovery to the network even when a legacy session ID is present', async () => {
    const post = () =>
      request(app)
        .post('/mcp')
        .set('X-Forwarded-For', '192.0.2.7')
        .set('Accept', 'application/json, text/event-stream');
    const init = await post().send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: LEGACY, capabilities: {}, clientInfo },
    });
    const id = init.headers['mcp-session-id'] as string;
    expect(sessions.has(id)).toBe(true);
    expect(init.headers.ratelimit).toContain('remaining=59,');
    const response = await post()
      .set('Mcp-Session-Id', id)
      .set('Mcp-Method', 'server/discover')
      .set('MCP-Protocol-Version', MODERN)
      .send(discovery);
    expect(response.status).toBe(200);
    expect(response.headers.ratelimit).toContain('limit=240, remaining=239,');
    expect(response.headers['mcp-session-id']).toBeUndefined();
    expect(response.body.result.supportedVersions).toContain(MODERN);
  });

  it('keeps malformed modern requests out of the session transport', async () => {
    const response = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('MCP-Protocol-Version', MODERN)
      .set('Mcp-Method', 'tools/list')
      .set('Mcp-Session-Id', 'unknown')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe(-32602);
    expect(sessions.size).toBe(0);
  });
});
