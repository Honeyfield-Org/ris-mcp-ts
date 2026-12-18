/**
 * HTTP transport entry point for the RIS MCP Server.
 *
 * Provides an Express-based HTTP server with Streamable HTTP transport
 * for deployment on cloud platforms (e.g., AWS Lightsail).
 */

import crypto from 'node:crypto';

import {
  type NodeMcpRequestHandler,
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node';
import { createMcpHandler, isLegacyRequest } from '@modelcontextprotocol/server';
import type { Express, NextFunction, Request, Response } from 'express';
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { SessionRateLimitError } from './client.js';
import type { FetchLike } from './fetch-context.js';
import { createRisToolRegistration } from './library.js';
import { createServer } from './server.js';
import { VERSION } from './version.js';

// Re-exported for backward compatibility: VERSION now lives in version.js
// (shared with server.ts), but the HTTP server still surfaces it as part of
// its module API.
export { VERSION };

// Session lifecycle limits (H1 — prevent unbounded growth of the session map).
export const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // evict after 30 min idle
export const SESSION_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // check every 5 min
export const MAX_SESSIONS = 100; // hard upper bound

interface SessionEntry {
  transport: NodeStreamableHTTPServerTransport;
  lastActivity: number;
}

export const app: Express = express();
export const sessions = new Map<string, SessionEntry>();

// Behind the Lightsail load balancer exactly one proxy hop sits in front of us,
// so req.ip reflects the real client instead of the LB address (M3 — otherwise
// the rate limit below would apply globally rather than per client).
app.set('trust proxy', 1);

// Explicit body-size limit (N7) — reject oversized payloads early.
app.use(express.json({ limit: '1mb' }));

// Browser origins permitted to talk to /mcp, comma-separated. Read once at
// module load, same as PORT below. Unset or empty means: no browser origin is
// allowed, which is the correct default for a server-to-server MCP endpoint.
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0),
);

/**
 * Origin validation — protects the unauthenticated /mcp endpoint against
 * cross-site requests and DNS rebinding. The SDK's own `allowedOrigins` /
 * `enableDnsRebindingProtection` transport options are deprecated in favour of
 * exactly this: external middleware.
 *
 * A missing Origin header passes: only browsers send one, and every non-browser
 * MCP client (stdio bridge, curl, server-to-server) would otherwise break. This
 * is not a hole — an attacker's page cannot suppress the header, the browser
 * sets it. A present Origin must match the allowlist exactly.
 */
export function validateOrigin(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;

  if (origin === undefined || ALLOWED_ORIGINS.has(origin)) {
    next();
    return;
  }

  res.status(403).json({ error: 'Origin nicht erlaubt.' });
}

// Ordered before the rate limiter: a cross-origin request is rejected on a
// header check alone, so it should neither consume the limiter's budget for the
// client IP nor create an entry in its store.
app.use('/mcp', validateOrigin);

// A single batch can trigger ten direct loads, ten fallback searches and ten
// content downloads, plus retries and redirects. Charge each fetch at dispatch,
// after the cache and SingleFlight. Each HTTP registration owns its own window.
function createLimitedFetch(): FetchLike {
  const starts: number[] = [];
  // Reject synchronously before risFetch counts a dispatched request.
  return (url, init) => {
    init.signal?.throwIfAborted();
    const now = Date.now();
    while (starts.length && starts[0] <= now - 60_000) starts.shift();
    if (starts.length >= 60) throw new SessionRateLimitError();
    starts.push(now);
    return fetch(url, init);
  };
}

function networkKey(req: Request): string {
  return req.ip ? ipKeyGenerator(req.ip) : 'unknown';
}

// Let the SDK classify the envelope, including malformed claims and header
// mismatches. Legacy session IDs must never select the budget of a modern call.
// Skip unparsed bodies so the transport can still reject their media type.
app.post('/mcp', async (req, res, next) => {
  if (req.body !== undefined) {
    const probe = await toWebRequest(req, req.body);
    res.locals.modern = !(await isLegacyRequest(probe, req.body));
  }
  next();
});

// The incoming limit also covers calls served entirely from the viewer cache.
export const mcpLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // Key on the session id only if it belongs to an established session —
  // otherwise a client would get a fresh bucket per request simply by sending a
  // random id. Everything else falls back to the client IP; ipKeyGenerator
  // buckets IPv6 addresses by subnet so those cannot be rotated either.
  keyGenerator: (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!res.locals.modern && sessionId && sessions.has(sessionId)) {
      return sessionId;
    }
    return networkKey(req);
  },
  message: { error: 'Zu viele Anfragen. Bitte später erneut versuchen.' },
});
app.use('/mcp', mcpLimiter);

// 2026 HTTP has no session. Use the same network key as the inbound
// limiter for public RIS data and outbound quotas. Keep only the registration
// between requests: createMcpHandler requires a new server on every call.
interface ModernEndpoint {
  handle: NodeMcpRequestHandler;
  close: () => Promise<void>;
  lastActivity: number;
}

function createModernEndpoint(): ModernEndpoint {
  const register = createRisToolRegistration({ fetch: createLimitedFetch(), viewerKeys: 'exact' });
  const handler = createMcpHandler(() => createServer(register), { legacy: 'reject' });
  return { handle: toNodeHandler(handler), close: handler.close, lastActivity: Date.now() };
}

const modernEndpoints = new Map<string, ModernEndpoint>();

function modernEndpoint(key: string): ModernEndpoint {
  let endpoint = modernEndpoints.get(key);
  if (endpoint) {
    modernEndpoints.delete(key);
    endpoint.lastActivity = Date.now();
  } else {
    if (modernEndpoints.size >= MAX_SESSIONS) {
      const oldest = modernEndpoints.keys().next().value;
      if (oldest !== undefined) closeModernEndpoint(oldest);
    }
    endpoint = createModernEndpoint();
  }
  modernEndpoints.set(key, endpoint);
  return endpoint;
}

function closeModernEndpoint(key: string): void {
  const endpoint = modernEndpoints.get(key);
  modernEndpoints.delete(key);
  void endpoint?.close();
}

/**
 * Close a transport and drop it from the session map. Idempotent: the
 * transport's own `onclose` handler also deletes the entry, so calling this
 * during a sweep or shutdown is safe.
 */
function closeSession(sessionId: string, entry: SessionEntry): void {
  entry.transport.close();
  sessions.delete(sessionId);
}

/**
 * Evict the single least-recently-active session. Used when the map is at
 * capacity and a new session needs to be admitted.
 */
function evictOldestSession(): void {
  let oldestId: string | undefined;
  let oldestActivity = Infinity;
  for (const [id, entry] of sessions) {
    if (entry.lastActivity < oldestActivity) {
      oldestActivity = entry.lastActivity;
      oldestId = id;
    }
  }
  if (oldestId !== undefined) {
    const entry = sessions.get(oldestId);
    if (entry) {
      closeSession(oldestId, entry);
    }
  }
}

/**
 * Store a session, enforcing the MAX_SESSIONS cap. If the map is full and the
 * id is new, the oldest session is evicted first (H1).
 */
export function registerSession(
  sessionId: string,
  transport: NodeStreamableHTTPServerTransport,
): void {
  if (!sessions.has(sessionId) && sessions.size >= MAX_SESSIONS) {
    evictOldestSession();
  }
  sessions.set(sessionId, { transport, lastActivity: Date.now() });
}

/**
 * Remove every session idle for longer than SESSION_IDLE_TIMEOUT_MS.
 * Returns the number of evicted sessions. Exported for testability.
 */
export function sweepIdleSessions(now: number = Date.now()): number {
  for (const [key, endpoint] of modernEndpoints) {
    if (now - endpoint.lastActivity > SESSION_IDLE_TIMEOUT_MS) closeModernEndpoint(key);
  }
  let evicted = 0;
  for (const [id, entry] of sessions) {
    if (now - entry.lastActivity > SESSION_IDLE_TIMEOUT_MS) {
      closeSession(id, entry);
      evicted += 1;
    }
  }
  return evicted;
}

/**
 * Hand a request to an established session's transport. The promise has to be
 * awaited: a rejection escaping a non-async route handler bypasses Express'
 * async error forwarding entirely and leaves the client waiting forever.
 */
async function handleWithTransport(
  entry: SessionEntry,
  req: Request,
  res: Response,
): Promise<void> {
  try {
    await entry.transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('Fehler bei der Session-Verarbeitung:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Interner Serverfehler. Bitte später erneut versuchen.' });
    }
  }
}

// Health check endpoint
app.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    service: 'ris-mcp',
    activeSessions: sessions.size,
  });
});

// Modern requests use only POST. Session creation, reuse, GET and DELETE are legacy.
app.post('/mcp', async (req: Request, res: Response) => {
  if (res.locals.modern) {
    await modernEndpoint(networkKey(req)).handle(req, res, req.body);
    return;
  }

  const sessionId = req.headers['mcp-session-id'] as string | undefined;

  // Reuse existing session
  if (sessionId) {
    const existing = sessions.get(sessionId);
    if (existing) {
      existing.lastActivity = Date.now();
      await handleWithTransport(existing, req, res);
      return;
    }
    // Session expired or server restarted — client must reinitialize
    res.status(404).json({ error: 'Session nicht gefunden. Bitte neu verbinden.' });
    return;
  }

  // Create new session
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: (): string => crypto.randomUUID(),
  });
  const server = createServer(createRisToolRegistration({ fetch: createLimitedFetch() }));

  transport.onclose = (): void => {
    if (transport.sessionId) {
      sessions.delete(transport.sessionId);
    }
  };

  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);

  // Store session AFTER handleRequest so the sessionId is available
  // (the SDK generates the sessionId during initialize handling)
  if (transport.sessionId && !sessions.has(transport.sessionId)) {
    registerSession(transport.sessionId, transport);
  }
});

app.get('/mcp', async (req: Request, res: Response) => {
  const sessionId = req.headers['mcp-session-id'] as string | undefined;

  if (sessionId) {
    const entry = sessions.get(sessionId);
    if (entry) {
      entry.lastActivity = Date.now();
      await handleWithTransport(entry, req, res);
      return;
    }
  }

  res.status(400).json({ error: 'Keine gültige Session. Starte mit POST /mcp.' });
});

app.delete('/mcp', async (req: Request, res: Response) => {
  const sessionId = req.headers['mcp-session-id'] as string | undefined;

  if (sessionId) {
    const entry = sessions.get(sessionId);
    if (entry) {
      entry.lastActivity = Date.now();
      await handleWithTransport(entry, req, res);
      return;
    }
  }

  res.status(400).json({ error: 'Keine gültige Session. Starte mit POST /mcp.' });
});

// Start server only when not in test mode
const PORT = process.env.PORT ?? 3000;

if (process.env.NODE_ENV !== 'test') {
  // Periodic idle-session sweep (H1). unref() so it never keeps the process alive.
  const sweepTimer = setInterval(() => {
    sweepIdleSessions();
  }, SESSION_SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  const httpServer = app.listen(PORT, () => {
    console.log(`RIS MCP HTTP server listening on port ${PORT}`);
  });

  // Graceful shutdown (N4) — Node runs as PID 1 in the container, so we must
  // handle the signals ourselves: stop accepting connections, close all active
  // session transports, then exit.
  const shutdown = (signal: string): void => {
    console.log(`${signal} empfangen — Server wird heruntergefahren…`);
    clearInterval(sweepTimer);
    for (const key of modernEndpoints.keys()) closeModernEndpoint(key);
    for (const [id, entry] of sessions) {
      closeSession(id, entry);
    }
    httpServer.close(() => {
      process.exit(0);
    });
    // Fail-safe: force exit if connections do not drain in time.
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
