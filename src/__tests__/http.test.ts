/**
 * Tests for the HTTP transport layer (src/http.ts).
 *
 * These tests isolate Express middleware and legacy session management.
 * protocols.e2e.test.ts covers both protocols using real SDK clients.
 */

import crypto from 'node:crypto';

import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/server';
import request from 'supertest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  app,
  mcpLimiter,
  sessions,
  VERSION,
  SESSION_IDLE_TIMEOUT_MS,
  MAX_SESSIONS,
  sweepIdleSessions,
  registerSession,
  createNetworkWindows,
} from '../http.js';
import { registerToolsOn } from '../tools/index.js';

// ---------------------------------------------------------------------------
// Mocks — vi.mock calls are hoisted by vitest above all imports
// ---------------------------------------------------------------------------

const mockHandleRequest = vi.fn();
const mockTransportClose = vi.fn();
let capturedOnClose: (() => void) | undefined;

vi.mock(import('@modelcontextprotocol/server'), async (importOriginal) => ({
  ...(await importOriginal()),
  McpServer: vi.fn().mockImplementation(function () {
    return { connect: vi.fn().mockResolvedValue(undefined), registerTool: vi.fn() };
  }),
}));

vi.mock(import('@modelcontextprotocol/node'), async (importOriginal) => ({
  ...(await importOriginal()),
  NodeStreamableHTTPServerTransport: vi.fn().mockImplementation(function () {
    const transport = {
      handleRequest: mockHandleRequest,
      close: mockTransportClose,
      sessionId: 'test-session-id',
      onclose: undefined as (() => void) | undefined,
    };
    // Capture the onclose callback when it gets assigned
    Object.defineProperty(transport, 'onclose', {
      get() {
        return capturedOnClose;
      },
      set(fn: (() => void) | undefined) {
        capturedOnClose = fn;
      },
      enumerable: true,
      configurable: true,
    });
    return transport;
  }),
}));

vi.mock('../tools/index.js', () => ({
  registerToolsOn: vi.fn(),
}));

// =============================================================================
// Test Suite
// =============================================================================

describe('HTTP transport (http.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessions.clear();
    capturedOnClose = undefined;
    mcpLimiter.resetKey('::ffff:127.0.0.1');
    // ipKeyGenerator normalizes the IPv4-mapped loopback address to plain IPv4
    mcpLimiter.resetKey('127.0.0.1');
    mcpLimiter.resetKey('unknown');
  });

  // ---------------------------------------------------------------------------
  // GET /health
  // ---------------------------------------------------------------------------

  describe('GET /health', () => {
    it('should return 200 with correct shape', async () => {
      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'ok',
        service: 'ris-mcp',
        activeSessions: 0,
      });
    });

    it('should return activeSessions count matching sessions map size', async () => {
      // Manually add fake sessions to the map
      sessions.set('session-1', {} as never);
      sessions.set('session-2', {} as never);

      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.body.activeSessions).toBe(2);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /mcp — new session
  // ---------------------------------------------------------------------------

  describe('POST /mcp (new session)', () => {
    it('should create a new McpServer and transport', async () => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      await request(app).post('/mcp').send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      expect(McpServer).toHaveBeenCalled();
      expect(NodeStreamableHTTPServerTransport).toHaveBeenCalled();
    });

    it('should call registerToolsOn with the new server', async () => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      await request(app).post('/mcp').send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      expect(registerToolsOn).toHaveBeenCalled();
    });

    it('should store the session in the sessions map', async () => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      await request(app).post('/mcp').send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      expect(sessions.size).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /mcp — existing session
  // ---------------------------------------------------------------------------

  describe('POST /mcp (existing session)', () => {
    it('should reuse transport for valid mcp-session-id header', async () => {
      const mockTransport = {
        handleRequest: mockHandleRequest,
        sessionId: 'existing-session',
      };
      sessions.set('existing-session', {
        transport: mockTransport,
        lastActivity: Date.now(),
      } as never);

      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      await request(app)
        .post('/mcp')
        .set('mcp-session-id', 'existing-session')
        .send({ jsonrpc: '2.0', method: 'ping', id: 2 });

      // Should reuse existing transport, not create a new one
      expect(mockHandleRequest).toHaveBeenCalled();
      // Should NOT create a new McpServer since session already exists
      expect(McpServer).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // GET /mcp — without valid session
  // ---------------------------------------------------------------------------

  describe('GET /mcp (no valid session)', () => {
    it('should return 400 with German error message', async () => {
      const res = await request(app).get('/mcp');

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: 'Keine gültige Session. Starte mit POST /mcp.',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // DELETE /mcp — without valid session
  // ---------------------------------------------------------------------------

  describe('DELETE /mcp (no valid session)', () => {
    it('should return 400 with German error message', async () => {
      const res = await request(app).delete('/mcp');

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: 'Keine gültige Session. Starte mit POST /mcp.',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // POST/GET/DELETE /mcp — transport rejects (floating promise regression)
  // ---------------------------------------------------------------------------

  describe('POST/GET/DELETE /mcp (transport failure)', () => {
    const registerFailingSession = (sessionId: string): void => {
      sessions.set(sessionId, {
        transport: { handleRequest: mockHandleRequest },
        lastActivity: Date.now(),
      } as never);
      mockHandleRequest.mockRejectedValueOnce(new Error('transport exploded'));
    };

    it('answers 500 with a German error body when the transport rejects on POST', async () => {
      registerFailingSession('failing-post-session');

      const res = await request(app)
        .post('/mcp')
        .set('mcp-session-id', 'failing-post-session')
        .send({ jsonrpc: '2.0', method: 'ping', id: 1 });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: 'Interner Serverfehler. Bitte später erneut versuchen.',
      });
    });

    it('answers 500 with a German error body when the transport rejects on GET', async () => {
      registerFailingSession('failing-get-session');

      const res = await request(app).get('/mcp').set('mcp-session-id', 'failing-get-session');

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: 'Interner Serverfehler. Bitte später erneut versuchen.',
      });
    });

    it('answers 500 with a German error body when the transport rejects on DELETE', async () => {
      registerFailingSession('failing-delete-session');

      const res = await request(app).delete('/mcp').set('mcp-session-id', 'failing-delete-session');

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: 'Interner Serverfehler. Bitte später erneut versuchen.',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Origin validation (cross-origin / DNS-rebinding protection)
  // ---------------------------------------------------------------------------

  describe('Origin validation on /mcp', () => {
    const forbidden = { error: 'Origin nicht erlaubt.' };

    const respondOk = (): void => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );
    };

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    it('rejects POST /mcp with an Origin that is not allowlisted', async () => {
      respondOk();

      const res = await request(app)
        .post('/mcp')
        .set('Origin', 'https://evil.example')
        .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      expect(res.status).toBe(403);
      expect(res.body).toEqual(forbidden);
      // The request must be rejected before any session work happens.
      expect(McpServer).not.toHaveBeenCalled();
      expect(sessions.size).toBe(0);
    });

    it('rejects GET /mcp with an Origin that is not allowlisted', async () => {
      const res = await request(app).get('/mcp').set('Origin', 'https://evil.example');

      expect(res.status).toBe(403);
      expect(res.body).toEqual(forbidden);
    });

    it('rejects DELETE /mcp with an Origin that is not allowlisted', async () => {
      const res = await request(app).delete('/mcp').set('Origin', 'https://evil.example');

      expect(res.status).toBe(403);
      expect(res.body).toEqual(forbidden);
    });

    it('rejects an established session when the Origin is not allowlisted', async () => {
      sessions.set('origin-session', {
        transport: { handleRequest: mockHandleRequest },
        lastActivity: Date.now(),
      } as never);

      const res = await request(app)
        .post('/mcp')
        .set('mcp-session-id', 'origin-session')
        .set('Origin', 'https://evil.example')
        .send({ jsonrpc: '2.0', method: 'ping', id: 1 });

      expect(res.status).toBe(403);
      expect(mockHandleRequest).not.toHaveBeenCalled();
    });

    it('allows requests without an Origin header (non-browser MCP clients)', async () => {
      respondOk();

      const res = await request(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      expect(res.status).toBe(200);
      expect(sessions.size).toBe(1);
    });

    it('keeps /health reachable from any Origin', async () => {
      const res = await request(app).get('/health').set('Origin', 'https://evil.example');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
    });

    it('allows an Origin listed in ALLOWED_ORIGINS and still rejects others', async () => {
      // ALLOWED_ORIGINS is read once at module load (like PORT), so the module
      // has to be re-imported with the env var in place.
      vi.stubEnv('ALLOWED_ORIGINS', ' https://app.example.com , https://second.example.com ');
      vi.resetModules();
      const fresh = await import('../http.js');
      respondOk();

      try {
        for (const origin of ['https://app.example.com', 'https://second.example.com']) {
          const res = await request(fresh.app)
            .post('/mcp')
            .set('Origin', origin)
            .set('mcp-session-id', 'test-session-id')
            .send({ jsonrpc: '2.0', method: 'ping', id: 1 });

          expect(res.status).not.toBe(403);
        }

        const rejected = await request(fresh.app)
          .post('/mcp')
          .set('Origin', 'https://app.example.com.evil.test')
          .send({ jsonrpc: '2.0', method: 'initialize', id: 2 });

        expect(rejected.status).toBe(403);
        expect(rejected.body).toEqual(forbidden);
      } finally {
        fresh.sessions.clear();
      }
    });

    it('treats an empty ALLOWED_ORIGINS as an empty allowlist', async () => {
      vi.stubEnv('ALLOWED_ORIGINS', '  ,  ');
      vi.resetModules();
      const fresh = await import('../http.js');
      respondOk();

      try {
        const res = await request(fresh.app)
          .post('/mcp')
          .set('Origin', 'https://app.example.com')
          .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

        expect(res.status).toBe(403);
      } finally {
        fresh.sessions.clear();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Rate Limiting
  // ---------------------------------------------------------------------------

  describe('Rate limiting', () => {
    it('should return 429 on /mcp after exceeding MCP rate limit', async () => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      // Fire requests exceeding the MCP limit (60/min)
      const results = [];
      for (let i = 0; i < 65; i++) {
        results.push(
          request(app).post('/mcp').send({ jsonrpc: '2.0', method: 'initialize', id: i }),
        );
      }
      const responses = await Promise.all(results);

      const rateLimited = responses.some((res) => res.status === 429);
      expect(rateLimited).toBe(true);
    });

    it('should not rate-limit /health at the MCP rate', async () => {
      // Health endpoint should tolerate many rapid requests
      const results = [];
      for (let i = 0; i < 10; i++) {
        results.push(request(app).get('/health'));
      }
      const responses = await Promise.all(results);

      const allOk = responses.every((res) => res.status === 200);
      expect(allOk).toBe(true);
    });

    it('should include standard rate limit headers in /mcp responses', async () => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      const res = await request(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      // Standard draft-7 combined header: "limit=N, remaining=N, reset=N"
      expect(res.headers).toHaveProperty('ratelimit');
      expect(res.headers).toHaveProperty('ratelimit-policy');
      expect(res.headers['ratelimit']).toMatch(/limit=\d+, remaining=\d+, reset=\d+/);
    });

    it('should return JSON error body on 429', async () => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      // Exhaust the limit (60/min)
      const results = [];
      for (let i = 0; i < 65; i++) {
        results.push(
          request(app).post('/mcp').send({ jsonrpc: '2.0', method: 'initialize', id: i }),
        );
      }
      const responses = await Promise.all(results);

      const limited = responses.find((res) => res.status === 429);
      expect(limited).toBeDefined();
      expect(limited?.body).toHaveProperty('error');
    });

    it('still limits a client that sends a fresh random session id per request', async () => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      // A client-supplied session id that was never established must not open a
      // new bucket — otherwise the limit is trivially bypassed.
      const results = [];
      for (let i = 0; i < 65; i++) {
        results.push(
          request(app)
            .post('/mcp')
            .set('mcp-session-id', crypto.randomUUID())
            .send({ jsonrpc: '2.0', method: 'initialize', id: i }),
        );
      }
      const responses = await Promise.all(results);

      const rateLimited = responses.some((res) => res.status === 429);
      expect(rateLimited).toBe(true);
    });

    it('keeps separate buckets for two established sessions', async () => {
      mcpLimiter.resetKey('bucket-a');
      mcpLimiter.resetKey('bucket-b');
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      for (const id of ['bucket-a', 'bucket-b']) {
        sessions.set(id, {
          transport: { handleRequest: mockHandleRequest },
          lastActivity: Date.now(),
        } as never);
      }

      const results = [];
      for (let i = 0; i < 65; i++) {
        results.push(
          request(app)
            .post('/mcp')
            .set('mcp-session-id', 'bucket-a')
            .send({ jsonrpc: '2.0', method: 'ping', id: i }),
        );
      }
      const responses = await Promise.all(results);
      expect(responses.some((res) => res.status === 429)).toBe(true);

      const untouched = await request(app)
        .post('/mcp')
        .set('mcp-session-id', 'bucket-b')
        .send({ jsonrpc: '2.0', method: 'ping', id: 99 });

      expect(untouched.status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------
  // Session cleanup via transport.onclose
  // ---------------------------------------------------------------------------

  describe('Session cleanup', () => {
    it('should remove session from map when transport.onclose fires', async () => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      // Create a session via POST /mcp
      await request(app).post('/mcp').send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      expect(sessions.size).toBe(1);

      // Simulate transport closing
      expect(capturedOnClose).toBeDefined();
      if (capturedOnClose) capturedOnClose();

      expect(sessions.size).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Version (M4 — no more hardcoded drift)
  // ---------------------------------------------------------------------------

  describe('Server version', () => {
    it('exposes the package.json version, not the stale 1.0.0', () => {
      expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
      expect(VERSION).not.toBe('1.0.0');
    });

    it('creates each per-session McpServer with the package version', async () => {
      mockHandleRequest.mockImplementation(
        (_req: unknown, res: { writeHead: (code: number) => void; end: () => void }) => {
          res.writeHead(200);
          res.end();
        },
      );

      await request(app).post('/mcp').send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      expect(McpServer).toHaveBeenCalledWith(
        { name: 'ris-mcp', version: VERSION },
        { capabilities: { tools: { listChanged: false }, resources: { listChanged: false } } },
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Proxy / body-size hardening (M3, N7)
  // ---------------------------------------------------------------------------

  describe('Express hardening', () => {
    it('trusts exactly one proxy hop (M3)', () => {
      expect(app.get('trust proxy')).toBe(1);
    });

    it('rejects request bodies larger than the JSON limit with 413 (N7)', async () => {
      const oversized = { blob: 'a'.repeat(2 * 1024 * 1024) };

      const res = await request(app).post('/mcp').send(oversized);

      expect(res.status).toBe(413);
    });
  });

  // ---------------------------------------------------------------------------
  // Session TTL / eviction (H1 — memory-leak fix)
  // ---------------------------------------------------------------------------

  describe('Session TTL sweep', () => {
    const makeEntry = (
      lastActivity: number,
    ): { transport: { close: () => void }; lastActivity: number } => ({
      transport: { close: vi.fn() },
      lastActivity,
    });

    it('evicts sessions idle beyond the timeout and keeps fresh ones', () => {
      const now = 5_000_000;
      const stale = makeEntry(now - SESSION_IDLE_TIMEOUT_MS - 1);
      const fresh = makeEntry(now);
      sessions.set('stale', stale as never);
      sessions.set('fresh', fresh as never);

      const evicted = sweepIdleSessions(now);

      expect(evicted).toBe(1);
      expect(sessions.has('stale')).toBe(false);
      expect(sessions.has('fresh')).toBe(true);
      expect(stale.transport.close).toHaveBeenCalledTimes(1);
      expect(fresh.transport.close).not.toHaveBeenCalled();
    });

    it('keeps a session exactly at the timeout boundary', () => {
      const now = 5_000_000;
      sessions.set('boundary', makeEntry(now - SESSION_IDLE_TIMEOUT_MS) as never);

      const evicted = sweepIdleSessions(now);

      expect(evicted).toBe(0);
      expect(sessions.has('boundary')).toBe(true);
    });

    it('uses the current clock by default (vi.useFakeTimers)', () => {
      vi.useFakeTimers();
      try {
        const entry = makeEntry(Date.now());
        sessions.set('stale', entry as never);

        vi.advanceTimersByTime(SESSION_IDLE_TIMEOUT_MS + 1);
        sweepIdleSessions();

        expect(sessions.has('stale')).toBe(false);
        expect(entry.transport.close).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Session cap (H1 — hard upper bound)
  // ---------------------------------------------------------------------------

  describe('Session cap', () => {
    it('evicts the oldest session once MAX_SESSIONS is reached', () => {
      for (let i = 0; i < MAX_SESSIONS; i++) {
        // lastActivity ascending → s0 is the oldest
        sessions.set(`s${i}`, { transport: { close: vi.fn() }, lastActivity: 1000 + i } as never);
      }
      expect(sessions.size).toBe(MAX_SESSIONS);

      const incoming = { close: vi.fn(), sessionId: 'incoming' };
      registerSession('incoming', incoming as never);

      expect(sessions.size).toBe(MAX_SESSIONS);
      expect(sessions.has('s0')).toBe(false);
      expect(sessions.has('incoming')).toBe(true);
    });

    it('does not evict when re-registering an existing session id at the cap', () => {
      for (let i = 0; i < MAX_SESSIONS; i++) {
        sessions.set(`s${i}`, { transport: { close: vi.fn() }, lastActivity: 1000 + i } as never);
      }

      registerSession('s0', { close: vi.fn(), sessionId: 's0' } as never);

      expect(sessions.size).toBe(MAX_SESSIONS);
      expect(sessions.has('s0')).toBe(true);
    });
  });
});

describe('rolling network fetch windows', () => {
  const T = 1_000_000;

  it('refuses the charge over the limit and admits it again once the window has rolled', () => {
    const windows = createNetworkWindows(2, 10);
    expect(windows.charge('a', T)).toBe(true);
    expect(windows.charge('a', T + 30_000)).toBe(true);
    expect(windows.charge('a', T + 59_999)).toBe(false);
    // Rolling, not fixed: only the first timestamp has left the window.
    expect(windows.charge('a', T + 60_000)).toBe(true);
    expect(windows.charge('a', T + 60_001)).toBe(false);
  });

  it('drops expired windows on the next charge of any network, without a sweep', () => {
    const windows = createNetworkWindows(2, 10);
    for (let i = 0; i < 5; i++) windows.charge('net' + i, T + i);
    expect(windows.size).toBe(5);
    // 'net4' was charged at T + 4 and is still inside the window at T + 60_003.
    windows.charge('late', T + 60_003);
    expect(windows.size).toBe(2);
    windows.prune(Infinity);
    expect(windows.size).toBe(0);
  });

  it('never holds more windows than the cap and never resets a live quota to make room', () => {
    const windows = createNetworkWindows(2, 3);
    windows.charge('full', T);
    windows.charge('full', T);
    windows.charge('b', T);
    windows.charge('c', T);

    // At capacity: every further network shares one overflow window of the same limit.
    expect(windows.charge('d', T + 1)).toBe(true);
    expect(windows.charge('e', T + 1)).toBe(true);
    expect(windows.charge('f', T + 1)).toBe(false);
    for (let i = 0; i < 1_000; i++) windows.charge('flood' + i, T + 2);
    expect(windows.size).toBe(3);

    // The pressure neither freed 'full' nor cost 'b' its remaining charge.
    expect(windows.charge('full', T + 3)).toBe(false);
    expect(windows.charge('b', T + 3)).toBe(true);
    expect(windows.charge('b', T + 3)).toBe(false);

    // d carries one charge over from the shared window. The other belongs to e.
    expect(windows.charge('d', T + 60_000)).toBe(true);
    expect(windows.charge('d', T + 60_000)).toBe(false);
    expect(windows.size).toBe(2);
    expect(windows.charge('d', T + 60_001)).toBe(true);
  });

  it('does not grant a second allowance when a network leaves the overflow window', () => {
    const windows = createNetworkWindows(2, 1);
    expect(windows.charge('a', T)).toBe(true);
    expect(windows.charge('b', T + 10_000)).toBe(true);
    expect(windows.charge('b', T + 11_000)).toBe(true);
    expect(windows.charge('b', T + 60_000)).toBe(false);
    expect(windows.charge('b', T + 70_000)).toBe(true);
    expect(windows.charge('b', T + 70_000)).toBe(false);
    expect(windows.charge('c', T + 70_000)).toBe(true);
    expect(windows.charge('c', T + 70_000)).toBe(false);
    windows.prune(Infinity);
    expect(windows.charge('c', T + 70_000)).toBe(true);
    expect(windows.charge('c', T + 70_000)).toBe(true);
  });
});
