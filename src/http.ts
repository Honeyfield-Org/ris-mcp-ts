/**
 * HTTP transport entry point for the RIS MCP Server.
 *
 * Provides an Express-based HTTP server with Streamable HTTP transport
 * for deployment on cloud platforms (e.g., AWS Lightsail).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, isLegacyRequest } from '@modelcontextprotocol/server';
import type { Express, NextFunction, Request, Response } from 'express';
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { SessionRateLimitError } from './client.js';
import { createDocumentCache, DocumentCacheBudget } from './document-cache.js';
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

// A hosted client can route many readers through one anonymous egress IP.
// Allow four session equivalents per network, with the original aggregate
// document ceiling across *both* protocols. Client-supplied IDs are untrusted.
const NETWORK_CAPACITY = 4;
const SESSION_LIMIT = 60;
const NETWORK_LIMIT = SESSION_LIMIT * NETWORK_CAPACITY;
const FETCH_WINDOW_MS = 60_000;
const documentBudget = new DocumentCacheBudget(100_000_000);

// Hard bound on the networks whose rolling fetch window is held at once. A
// window outlives its registration on purpose, so the registration cap of 100
// does not bound it: without a cap of its own the map grew with every address
// that fetched once. Allow 100 times the registration capacity. At most
// 10,000 × 240 timestamps occupy about 20 MB before array and map overhead.
const MAX_NETWORK_WINDOWS = 10_000;

/** Drop the timestamps that have left the rolling window; true if `limit` is reached. */
function windowFull(starts: number[], now: number, limit: number): boolean {
  while (starts.length && starts[0] <= now - FETCH_WINDOW_MS) starts.shift();
  return starts.length >= limit;
}

/**
 * Rolling per-network fetch windows with a hard bound on how many are held.
 *
 * The map is ordered by last charge, oldest first, so the fully expired windows
 * sit at its head and every charge clears them in passing — no window waits for
 * the five-minute sweep. A window that still holds a timestamp is never removed
 * or reset, whatever happens to the registration that charged it.
 *
 * At capacity a network without a window is charged to one shared overflow
 * window of the same `limit`: late networks keep working, together, at one
 * network's rate. When a slot opens, carry over the network's outstanding
 * charges. Keep them in the shared window too until they expire so opening
 * a slot cannot replenish either allowance early.
 */
export function createNetworkWindows(
  limit: number,
  maxNetworks: number,
): {
  charge(network: string, now: number): boolean;
  prune(now: number): void;
  readonly size: number;
} {
  const windows = new Map<string, number[]>();
  const overflow: { network: string; at: number }[] = [];

  function prune(now: number): void {
    while (overflow.length && overflow[0].at <= now - FETCH_WINDOW_MS) overflow.shift();
    for (const [key, starts] of windows) {
      if (starts[starts.length - 1] > now - FETCH_WINDOW_MS) break;
      windows.delete(key);
    }
  }

  return {
    charge(network, now): boolean {
      prune(now);
      const own = windows.get(network);
      if (own === undefined && windows.size >= maxNetworks) {
        if (overflow.length >= limit) return false;
        overflow.push({ network, at: now });
        return true;
      }
      const starts =
        own ?? overflow.filter((item) => item.network === network).map((item) => item.at);
      // A refused charge leaves the window where it is: its last timestamp, and
      // with it its place in the expiry order, has not changed.
      if (windowFull(starts, now, limit)) return false;
      starts.push(now);
      windows.delete(network);
      windows.set(network, starts);
      return true;
    },
    prune,
    get size(): number {
      return windows.size;
    },
  };
}

const networkWindows = createNetworkWindows(NETWORK_LIMIT, MAX_NETWORK_WINDOWS);

// A single batch can trigger ten direct loads, ten fallback searches and ten
// content downloads, plus retries and redirects. Charge each fetch at dispatch,
// after the cache and SingleFlight. Look up the network's rolling window at
// dispatch so even a retired registration charges the same quota as its successor.
function createLimitedFetch(network?: string): FetchLike {
  const sessionStarts: number[] = [];
  // Reject synchronously before risFetch counts a dispatched request.
  return (url, init) => {
    init.signal?.throwIfAborted();
    const now = Date.now();
    if (network !== undefined) {
      if (!networkWindows.charge(network, now)) throw new SessionRateLimitError(NETWORK_LIMIT);
    } else {
      if (windowFull(sessionStarts, now, SESSION_LIMIT)) {
        throw new SessionRateLimitError(SESSION_LIMIT);
      }
      sessionStarts.push(now);
    }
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
    // The parsed body is passed separately. Avoid serializing up to 1 MiB
    // twice or parsing a client-supplied Host before the rate limiter.
    const headers = new Headers();
    for (const name of ['mcp-protocol-version', 'mcp-method', 'mcp-name']) {
      const value = req.get(name);
      if (value !== undefined) headers.set(name, value);
    }
    const probe = new globalThis.Request('http://localhost/mcp', { method: 'POST', headers });
    res.locals.modern = !(await isLegacyRequest(probe, req.body));
  }
  next();
});

// The incoming limit also covers calls served entirely from the viewer cache.
export const mcpLimiter = rateLimit({
  windowMs: 60_000,
  limit: (_req, res) => (res.locals.modern ? NETWORK_LIMIT : SESSION_LIMIT),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // Key on the session id only if it belongs to an established session —
  // otherwise a client would get a fresh bucket per request simply by sending a
  // random id. Everything else falls back to the client IP; ipKeyGenerator
  // buckets IPv6 addresses by subnet so those cannot be rotated either.
  keyGenerator: (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (res.locals.modern) return 'modern:' + networkKey(req);
    if (sessionId && sessions.has(sessionId)) {
      return sessionId;
    }
    return networkKey(req);
  },
  message: { error: 'Zu viele Anfragen. Bitte später erneut versuchen.' },
});
app.use('/mcp', mcpLimiter);

// Both Node adapters build a URL from Host. Treat invalid authorities as
// client errors, including credentials and delimiters that would change the URL.
app.use('/mcp', (req, res, next) => {
  const host = req.headers.host;
  if (host !== undefined && (/[\s\\/?#@]/.test(host) || !URL.canParse('http://' + host + '/'))) {
    res.status(400).json({ error: 'Ungültiger Host-Header.' });
    return;
  }
  next();
});

interface ModernRegistration {
  register: ReturnType<typeof createRisToolRegistration>;
  dispose: () => void;
  lastActivity: number;
}

const modernRegistrations = new Map<string, ModernRegistration>();

function retireRegistration(key: string): void {
  modernRegistrations.get(key)?.dispose();
  modernRegistrations.delete(key);
}

function registrationFor(key: string): ModernRegistration {
  let entry = modernRegistrations.get(key);
  if (entry) {
    modernRegistrations.delete(key);
    entry.lastActivity = Date.now();
  } else {
    if (modernRegistrations.size >= MAX_SESSIONS) {
      const oldest = modernRegistrations.keys().next().value;
      if (oldest !== undefined) retireRegistration(oldest);
    }
    const documentCache = createDocumentCache({
      budget: documentBudget,
      maxEntries: 10 * NETWORK_CAPACITY,
      maxChars: 1_000_000 * NETWORK_CAPACITY,
    });
    entry = {
      register: createRisToolRegistration({
        fetch: createLimitedFetch(key),
        viewerKeys: 'exact',
        documentCache,
      }),
      dispose: documentCache.dispose,
      lastActivity: Date.now(),
    };
  }
  modernRegistrations.set(key, entry);
  return entry;
}

// Only the SDK factory runs after envelope and standard-header validation.
// One handler owns active exchanges. Eviction can retire cached state without
// closing unrelated HTTP requests. Only shutdown closes the handler.
interface ModernRequest {
  key: string;
  res: Response;
  seen: WeakSet<Error>;
  pending: Error[];
}
const modernRequest = new AsyncLocalStorage<ModernRequest>();
const MAX_PENDING_ERRORS = 8;

// SDK errors can quote entire requests, including credentials. Keep diagnostics
// to the response status, error type and stack locations, even for non-JSON input.
function logModernError(error: Error, status?: number): void {
  const name = /^[A-Za-z]{0,40}Error$/.test(error.name) ? error.name : 'Error';
  const frames = (error.stack ?? '')
    .split('\n')
    .slice(error.message.split('\n').length)
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 8);
  console.error('RIS MCP HTTP:', [`${status ?? 'SDK'} ${name}`, ...frames].join('\n'));
}

// Rejections also reach onerror. Wait for the HTTP status before logging them.
// A JSON-RPC failure or a stream that has already started can still have HTTP 200.
function reportModernError(error: Error, context = modernRequest.getStore()): void {
  if (!context) {
    logModernError(error);
    return;
  }
  if (context.seen.has(error)) return;
  context.seen.add(error);
  if (!context.res.headersSent) {
    if (context.pending.length < MAX_PENDING_ERRORS) context.pending.push(error);
  } else if (!isClientRejection(context.res)) logModernError(error, context.res.statusCode);
}

function isClientRejection(res: Response): boolean {
  return res.statusCode >= 400 && res.statusCode < 500;
}

const modernHandler = createMcpHandler(
  () => {
    const context = modernRequest.getStore();
    if (!context) throw new Error('Missing HTTP request context');
    const server = createServer(registrationFor(context.key).register);
    // Failures after the response has started — a result that cannot be encoded
    // or written to the stream — reach only the per-request server's onerror.
    server.server.onerror = (error) => reportModernError(error, context);
    return server;
  },
  { legacy: 'reject', onerror: reportModernError },
);
const handleModern = toNodeHandler(modernHandler, { onerror: reportModernError });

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
  networkWindows.prune(now);
  for (const [key, entry] of modernRegistrations) {
    if (now - entry.lastActivity > SESSION_IDLE_TIMEOUT_MS) retireRegistration(key);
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
    const context: ModernRequest = { key: networkKey(req), res, pending: [], seen: new WeakSet() };
    try {
      await modernRequest.run(context, () => handleModern(req, res, req.body));
    } finally {
      // The status is final now. Anything reported once the headers were out
      // has already been judged in reportModernError.
      const reported = context.pending.splice(0);
      if (!isClientRejection(res)) {
        for (const error of reported) logModernError(error, res.statusCode);
      }
    }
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
  const documentCache = createDocumentCache({ budget: documentBudget });
  const server = createServer(
    createRisToolRegistration({ fetch: createLimitedFetch(), documentCache }),
  );

  transport.onclose = (): void => {
    documentCache.dispose();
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
    void modernHandler.close();
    for (const key of modernRegistrations.keys()) retireRegistration(key);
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
