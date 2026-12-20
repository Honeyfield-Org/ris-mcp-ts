/**
 * HTTP client for the Austrian RIS (Rechtsinformationssystem) API v2.6.
 *
 * This module provides a client for querying the Austrian legal information
 * system API, which includes federal law, state law, case law, and other legal
 * documents.
 *
 * API Documentation: https://data.bka.gv.at/ris/api/v2.6/
 */

import { fetchContext, risFetch } from './fetch-context.js';
import { cachePolicy, type CachePolicy } from './http-cache.js';
import { risScheduler } from './ris-scheduler.js';
import type {
  NormalizedSearchResults,
  RawApiResponse,
  RawDocumentReference,
  RawHitsInfo,
} from './types.js';
import { VERSION } from './version.js';

// =============================================================================
// Custom Errors
// =============================================================================

/**
 * Base exception for RIS API errors.
 */
export class RISAPIError extends Error {
  public readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'RISAPIError';
    this.statusCode = statusCode;
  }
}

/** Local HTTP fetch budget exhausted. No fallback or retry can help. */
export class SessionRateLimitError extends RISAPIError {
  constructor(limit = 60) {
    super(
      `Das Limit von ${limit} RIS-Abrufen in 60 Sekunden ist erreicht. Bitte später erneut versuchen.`,
      429,
    );
    this.name = 'SessionRateLimitError';
  }
}

export function requestErrorKind(error: RISAPIError): 'timeout' | 'client' | 'upstream' {
  if (error instanceof RISTimeoutError) return 'timeout';
  const status = error.statusCode;
  return status !== undefined && status >= 400 && status < 500 ? 'client' : 'upstream';
}

/**
 * Raised when a request to the RIS API times out.
 */
export class RISTimeoutError extends RISAPIError {
  constructor(message = 'Request to RIS API timed out') {
    super(message);
    this.name = 'RISTimeoutError';
  }
}

/**
 * Raised when JSON parsing fails.
 */
export class RISParsingError extends RISAPIError {
  public readonly originalError?: Error;

  constructor(message: string, originalError?: Error) {
    super(message);
    this.name = 'RISParsingError';
    this.originalError = originalError;
  }
}

// =============================================================================
// RIS Client
// =============================================================================

const BASE_URL = 'https://data.bka.gv.at/ris/api/v2.6/';
const DEFAULT_TIMEOUT = 30000; // 30 seconds in milliseconds

/** HTTP status codes treated as transient and worth a single retry. */
const TRANSIENT_STATUS_CODES = new Set([502, 503, 504]);
/** HTTP status codes that carry a redirect `Location` header. */
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
/** Maximum redirect hops followed per RIS request. */
const MAX_REDIRECTS = 5;
/** Delay before the single retry of a transient failure. */
const RETRY_DELAY_MS = 500;

/**
 * Resolve after the given number of milliseconds, or reject as soon as the
 * caller cancels — a cancelled request should not sit out the retry backoff.
 */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    const timeoutId = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timeoutId);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/**
 * Combine the per-request timeout with the caller's cancellation signal so the
 * fetch aborts on whichever fires first.
 */
function withTimeoutSignal(timeoutSignal: AbortSignal, callerSignal?: AbortSignal): AbortSignal {
  return callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
}

/**
 * Determine whether an error is transient (a gateway error or timeout) and
 * therefore worth retrying once.
 */
function isTransientError(error: unknown): boolean {
  if (error instanceof RISTimeoutError) {
    return true;
  }
  if (error instanceof RISAPIError && error.statusCode !== undefined) {
    return TRANSIENT_STATUS_CODES.has(error.statusCode);
  }
  return false;
}

/**
 * Allowed hostnames for document content fetching (SSRF protection).
 */
export const ALLOWED_DOCUMENT_HOSTNAMES: readonly string[] = Object.freeze([
  'data.bka.gv.at',
  'www.ris.bka.gv.at',
  'ris.bka.gv.at',
  'ogd.ris.bka.gv.at',
]);

/**
 * Validate that a URL points to an allowed RIS domain (HTTPS, default port,
 * no embedded credentials).
 */
export function isAllowedUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      ALLOWED_DOCUMENT_HOSTNAMES.includes(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Resolve and validate a redirect `Location` header against the SSRF allowlist.
 *
 * Legacy RIS Landesrecht routes (e.g. `/Dokumente/LrStmk/...`) reply with a
 * 301 to `http://ris.bka.gv.at/Dokumente/Landesnormen/...`, which immediately
 * redirects back to HTTPS (RIS hosts serve HSTS with `includeSubDomains`).
 * Upgrading a default-port `http:` redirect on an already-allowlisted RIS host
 * to `https:` mirrors browser HSTS behavior so we never emit plaintext HTTP
 * while keeping direct Landesrecht fetches working.
 */
function resolveAllowedRedirectUrl(location: string, baseUrl: string, status: number): string {
  let resolved: URL;
  try {
    resolved = new URL(location, baseUrl);
  } catch {
    throw new RISAPIError('Redirect target URL is invalid', status);
  }

  if (
    resolved.protocol === 'http:' &&
    resolved.port === '' &&
    resolved.username === '' &&
    resolved.password === '' &&
    ALLOWED_DOCUMENT_HOSTNAMES.includes(resolved.hostname)
  ) {
    resolved.protocol = 'https:';
  }

  if (!isAllowedUrl(resolved.href)) {
    throw new RISAPIError('Redirect target URL is not allowed', status);
  }

  return resolved.href;
}

/**
 * Build query parameters for API request.
 * Converts all values to strings and filters out undefined/null values.
 */
function buildParams(params: Record<string, unknown>): URLSearchParams {
  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      searchParams.set(key, String(value));
    }
  }
  return searchParams;
}

/**
 * Parse JSON response from the RIS API.
 */
function parseJsonResponse(jsonContent: string): RawApiResponse {
  try {
    return JSON.parse(jsonContent) as RawApiResponse;
  } catch (e) {
    throw new RISParsingError(
      `Failed to parse JSON response: ${e instanceof Error ? e.message : String(e)}`,
      e instanceof Error ? e : undefined,
    );
  }
}

/**
 * Extract and normalize search results from parsed API response.
 */
function extractSearchResults(parsedResponse: RawApiResponse): NormalizedSearchResults {
  const searchResult = parsedResponse.OgdSearchResult ?? {};
  const documentResults = searchResult.OgdDocumentResults ?? {};

  // Extract pagination info from Hits element
  const hitsInfo = documentResults.Hits;

  let totalHits = 0;
  let pageNumber = 1;
  let pageSize = 10;

  if (typeof hitsInfo === 'object' && hitsInfo !== null) {
    const hitsObj = hitsInfo as RawHitsInfo;
    totalHits = Number(hitsObj['#text'] ?? 0);
    pageNumber = Number(hitsObj['@pageNumber'] ?? 1);
    pageSize = Number(hitsObj['@pageSize'] ?? 10);
  } else if (hitsInfo !== undefined && hitsInfo !== null) {
    totalHits = Number(hitsInfo);
  }

  // Extract document references
  let docRefs = documentResults.OgdDocumentReference;

  // Ensure docRefs is always an array
  if (docRefs === undefined || docRefs === null) {
    docRefs = [];
  } else if (!Array.isArray(docRefs)) {
    docRefs = [docRefs];
  }

  return {
    hits: totalHits,
    page_number: pageNumber,
    page_size: pageSize,
    documents: docRefs as RawDocumentReference[],
  };
}

/** Keep the slot until the body finishes. Automatic redirects would bypass it. */
async function fetchHop(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<{ response: Response; text: string }> {
  const result = await risScheduler.run(signal, async () => {
    const response = await risFetch(url, { method: 'GET', headers, redirect: 'manual', signal });
    risScheduler.observe(response);
    if (REDIRECT_STATUS_CODES.has(response.status) || response.status === 304) {
      await response.body?.cancel();
      return { response, text: '' };
    }
    return { response, text: await response.text() };
  });
  if (!result) {
    const status = risScheduler.cooldownStatus;
    if (status !== undefined && status >= 500) {
      throw new RISAPIError(
        'Das RIS ist vorübergehend nicht verfügbar. Bitte später erneut versuchen.',
        status,
      );
    }
    throw new RISAPIError('Das RIS-Abruflimit ist erreicht. Bitte später erneut versuchen.', 429);
  }
  return result;
}

/** Charge each hop separately. Never forward a validator to a redirect target. */
async function fetchText(
  url: string,
  signal: AbortSignal,
  kind: 'search' | 'document',
  validator?: string,
): Promise<{ response: Response; text: string; redirected: boolean }> {
  let current = url;
  for (let hops = 0; ; hops++) {
    const headers: Record<string, string> = {
      // Avoid idle keep-alive connections to multiple RIS hosts.
      Connection: 'close',
      'User-Agent': `ris-mcp-ts/${VERSION} (+https://github.com/Honeyfield-Org/ris-mcp-ts)`,
    };
    if (kind === 'search') headers.Accept = 'application/json';
    if (!hops && validator) headers['If-None-Match'] = validator;
    const { response, text } = await fetchHop(current, signal, headers);
    if (!REDIRECT_STATUS_CODES.has(response.status)) {
      return { response, text, redirected: hops > 0 || response.redirected };
    }
    if (hops >= MAX_REDIRECTS) {
      throw new RISAPIError(
        `Too many redirects fetching ${kind} (max ${MAX_REDIRECTS})`,
        response.status,
      );
    }
    const location = response.headers?.get('location')?.trim();
    if (!location) {
      throw new RISAPIError(
        `HTTP error ${response.status} fetching ${kind}: redirect without Location header`,
        response.status,
      );
    }
    current = resolveAllowedRedirectUrl(location, current, response.status);
  }
}

/** Perform a single request attempt against the RIS API. */
async function requestOnce(
  url: string,
  endpoint: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  signal?.throwIfAborted();
  const context = fetchContext.getStore();
  const previous = context?.pages.get(url);
  if (context && previous && previous.policy.freshUntil > Date.now()) {
    context.stats.searchHits++;
    return extractSearchResults(parseJsonResponse(previous.body));
  }
  const validator = previous?.policy.etag;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const { response, text, redirected } = await fetchText(
      url,
      withTimeoutSignal(controller.signal, signal),
      'search',
      validator,
    );

    if (response.status === 304 && previous && validator && context && !redirected) {
      const tag = response.headers.get('etag');
      if (tag && tag !== validator) throw new RISAPIError('Unexpected ETag on 304', 304);
      context.pages.update(url, previous.body, response, previous.policy);
      context.stats.revalidated++;
      return extractSearchResults(parseJsonResponse(previous.body));
    }

    if (!response.ok) {
      throw new RISAPIError(
        `HTTP error ${response.status} for ${endpoint}: ${text}`,
        response.status,
      );
    }

    const parsed = parseJsonResponse(text);
    const result = extractSearchResults(parsed);
    signal?.throwIfAborted();
    if (redirected) context?.pages.delete(url);
    else context?.pages.update(url, text, response);
    return result;
  } catch (e) {
    // The combined signal makes a timeout and a caller cancellation look alike
    // to fetch, so the signals decide: a cancelled request is not an upstream
    // failure and must not be dressed up as one.
    if (signal?.aborted) {
      throw e;
    }

    if (e instanceof RISAPIError || e instanceof RISParsingError) {
      throw e;
    }

    if (e instanceof Error) {
      if (e.name === 'AbortError') {
        throw new RISTimeoutError(`Request to ${endpoint} timed out after ${timeout}ms`);
      }
      throw new RISAPIError(`Request failed for ${endpoint}: ${e.message}`);
    }

    throw new RISAPIError(`Request failed for ${endpoint}: ${String(e)}`);
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Make a request to the RIS API, retrying once on transient failures
 * (HTTP 502/503/504 and timeouts) after a short delay.
 */
async function request(
  endpoint: string,
  params: Record<string, unknown>,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  const url = new URL(endpoint, BASE_URL);
  url.search = buildParams(params).toString();
  const urlString = url.toString();
  const pending = fetchContext.getStore()?.searches;
  return pending
    ? pending.run(JSON.stringify([urlString, timeout]), signal, (shared) =>
        searchWithRetry(urlString, endpoint, timeout, shared),
      )
    : searchWithRetry(urlString, endpoint, timeout, signal);
}

async function searchWithRetry(
  urlString: string,
  endpoint: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  try {
    return await requestOnce(urlString, endpoint, timeout, signal);
  } catch (e) {
    // Keep the original upstream error if the provider has suspended retries.
    if (!isTransientError(e) || risScheduler.cooldownStatus !== undefined) {
      throw e;
    }
    // A cancelled request is not a transient upstream error: `delay` rejects
    // straight away if the caller has cancelled, or as soon as it does, so the
    // second attempt never starts.
    await delay(RETRY_DELAY_MS, signal);
    return requestOnce(urlString, endpoint, timeout, signal);
  }
}

/**
 * Search federal law (Bundesrecht).
 */
export async function searchBundesrecht(
  params: Record<string, unknown>,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  return request('Bundesrecht', params, timeout, signal);
}

/**
 * Search state/provincial law (Landesrecht).
 */
export async function searchLandesrecht(
  params: Record<string, unknown>,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  return request('Landesrecht', params, timeout, signal);
}

/**
 * Search case law/jurisprudence (Judikatur).
 */
export async function searchJudikatur(
  params: Record<string, unknown>,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  return request('Judikatur', params, timeout, signal);
}

/**
 * Search district administrative authorities (Bezirke).
 */
export async function searchBezirke(
  params: Record<string, unknown>,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  return request('Bezirke', params, timeout, signal);
}

/**
 * Search municipal law (Gemeinden).
 */
export async function searchGemeinden(
  params: Record<string, unknown>,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  return request('Gemeinden', params, timeout, signal);
}

/**
 * Search miscellaneous legal collections (Sonstige).
 */
export async function searchSonstige(
  params: Record<string, unknown>,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  return request('Sonstige', params, timeout, signal);
}

/**
 * Search document change history (History).
 */
export async function searchHistory(
  params: Record<string, unknown>,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<NormalizedSearchResults> {
  return request('History', params, timeout, signal);
}

/**
 * Fetch HTML content from a document URL.
 *
 * Enforces {@link isAllowedUrl} on the initial URL and on every redirect hop
 * (manual redirect handling, max {@link MAX_REDIRECTS} hops).
 */
export async function getDocumentContent(
  url: string,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<string> {
  const result = await fetchDocument(url, timeout, signal);
  if (result.html === null) throw new RISAPIError('Unexpected 304 without a cached document', 304);
  return result.html;
}

export interface DocumentResponse {
  /** A validated 304 reuses the already rendered document. */
  html: string | null;
  policy: CachePolicy;
}

export async function fetchDocument(
  url: string,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
  previous?: CachePolicy,
): Promise<DocumentResponse> {
  if (!isAllowedUrl(url)) {
    throw new RISAPIError('Document URL is not allowed');
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  const combinedSignal = withTimeoutSignal(controller.signal, signal);

  try {
    const validator = previous?.etag;
    const { response, text, redirected } = await fetchText(
      url,
      combinedSignal,
      'document',
      validator,
    );
    if (response.status === 304 && validator && !redirected) {
      const tag = response.headers.get('etag');
      if (tag && tag !== validator) throw new RISAPIError('Unexpected ETag on 304', 304);
      return { html: null, policy: cachePolicy(response.headers, previous) };
    }

    if (!response.ok) {
      throw new RISAPIError(
        `HTTP error ${response.status} fetching document: ${text}`,
        response.status,
      );
    }

    const policy = cachePolicy(response.headers);
    // The final representation cannot establish freshness of the redirect chain.
    if (redirected || response.status !== 200)
      return { html: text, policy: { noStore: policy.noStore, freshUntil: 0 } };
    return { html: text, policy };
  } catch (e) {
    // See requestOnce: only the signals distinguish a cancellation from a timeout.
    if (signal?.aborted) {
      throw e;
    }

    if (e instanceof RISAPIError) {
      throw e;
    }

    if (e instanceof Error) {
      if (e.name === 'AbortError') {
        throw new RISTimeoutError(`Request to document URL timed out after ${timeout}ms`);
      }
      throw new RISAPIError(`Request failed fetching document: ${e.message}`);
    }

    throw new RISAPIError(`Request failed fetching document: ${String(e)}`);
  } finally {
    clearTimeout(timeoutId);
  }
}

// =============================================================================
// Direct Document URL Construction
// =============================================================================

/**
 * Validate dokumentnummer contains only safe characters.
 * Defense-in-depth check in addition to Zod schema.
 *
 * Valid dokumentnummern:
 * - Start with uppercase letter
 * - Contain only uppercase letters, digits, and underscores
 * - Length between 5 and 50 characters
 *
 * Examples: NOR40052761, BVWG_W123_2000000_1_00
 */
export function isValidDokumentnummer(dokumentnummer: string): boolean {
  if (dokumentnummer.length < 5 || dokumentnummer.length > 50) {
    return false;
  }
  // Only uppercase letters, digits, underscores allowed
  // Must start with uppercase letter
  return /^[A-Z][A-Z0-9_]+$/.test(dokumentnummer);
}

/**
 * RIS search endpoint used for the fallback search when direct URL fetch fails.
 */
export type DocumentEndpoint = 'Bundesrecht' | 'Landesrecht' | 'Judikatur' | 'Sonstige' | 'Bezirke';

/**
 * Routing information for a Dokumentnummer prefix.
 */
export interface DocumentRoute {
  /** Folder segment in the ris.bka.gv.at/Dokumente/<folder>/ direct URL. */
  urlFolder: string;
  /** Search endpoint used for the fallback search. */
  endpoint: DocumentEndpoint;
  /** `Applikation` API parameter for the fallback search. */
  applikation: string;
}

/**
 * Single source of truth mapping Dokumentnummer prefixes to their direct-URL
 * folder and fallback-search routing. Used by both {@link constructDocumentUrl}
 * (direct URL) and the ris_dokument fallback search (via {@link getDocumentRoute}).
 * Prefixes are matched longest-first.
 *
 * The Judikatur document-ID scheme is `J<court><R|T>` where R = Rechtssatz and
 * T = Entscheidungstext: JJ = Justiz, JW = VwGH, JF = VfGH, JU = UVS.
 *
 * Folder segments and endpoints verified against RIS API v2.6
 * (data.bka.gv.at / ris.bka.gv.at) on 2026-07-03.
 */
const DOCUMENT_ROUTES: Record<string, DocumentRoute> = {
  // --- Bundesrecht (Federal Law) ---
  NOR: { urlFolder: 'Bundesnormen', endpoint: 'Bundesrecht', applikation: 'BrKons' },
  BGBLPDF: { urlFolder: 'BgblPdf', endpoint: 'Bundesrecht', applikation: 'BgblPdf' },
  BGBLA: { urlFolder: 'BgblAuth', endpoint: 'Bundesrecht', applikation: 'BgblAuth' },
  BGBL: { urlFolder: 'BgblAlt', endpoint: 'Bundesrecht', applikation: 'BgblAlt' },
  REGV: { urlFolder: 'RegV', endpoint: 'Bundesrecht', applikation: 'RegV' },

  // --- Landesrecht (State Law) — one prefix per state ---
  LBG: { urlFolder: 'LrBgld', endpoint: 'Landesrecht', applikation: 'LrKons' },
  LKT: { urlFolder: 'LrK', endpoint: 'Landesrecht', applikation: 'LrKons' },
  LNO: { urlFolder: 'LrNO', endpoint: 'Landesrecht', applikation: 'LrKons' },
  LOO: { urlFolder: 'LrOO', endpoint: 'Landesrecht', applikation: 'LrKons' },
  LSB: { urlFolder: 'LrSbg', endpoint: 'Landesrecht', applikation: 'LrKons' },
  LST: { urlFolder: 'LrStmk', endpoint: 'Landesrecht', applikation: 'LrKons' },
  LTI: { urlFolder: 'LrT', endpoint: 'Landesrecht', applikation: 'LrKons' },
  LVB: { urlFolder: 'LrVbg', endpoint: 'Landesrecht', applikation: 'LrKons' },
  LWI: { urlFolder: 'LrW', endpoint: 'Landesrecht', applikation: 'LrKons' },
  VBL: { urlFolder: 'Vbl', endpoint: 'Landesrecht', applikation: 'Vbl' },

  // --- Judikatur (Case Law) ---
  JWR: { urlFolder: 'Vwgh', endpoint: 'Judikatur', applikation: 'Vwgh' },
  JWT: { urlFolder: 'Vwgh', endpoint: 'Judikatur', applikation: 'Vwgh' },
  JFR: { urlFolder: 'Vfgh', endpoint: 'Judikatur', applikation: 'Vfgh' },
  JFT: { urlFolder: 'Vfgh', endpoint: 'Judikatur', applikation: 'Vfgh' },
  JJR: { urlFolder: 'Justiz', endpoint: 'Judikatur', applikation: 'Justiz' },
  JJT: { urlFolder: 'Justiz', endpoint: 'Judikatur', applikation: 'Justiz' },
  BVWG: { urlFolder: 'Bvwg', endpoint: 'Judikatur', applikation: 'Bvwg' },
  LVWG: { urlFolder: 'Lvwg', endpoint: 'Judikatur', applikation: 'Lvwg' },
  DSB: { urlFolder: 'Dsk', endpoint: 'Judikatur', applikation: 'Dsk' },
  PDK: { urlFolder: 'Dsk', endpoint: 'Judikatur', applikation: 'Dsk' },
  GBK: { urlFolder: 'Gbk', endpoint: 'Judikatur', applikation: 'Gbk' },
  PVAB: { urlFolder: 'Pvak', endpoint: 'Judikatur', applikation: 'Pvak' },
  DKT: { urlFolder: 'Dok', endpoint: 'Judikatur', applikation: 'Dok' },
  VERG: { urlFolder: 'Verg', endpoint: 'Judikatur', applikation: 'Verg' },
  JUR: { urlFolder: 'Uvs', endpoint: 'Judikatur', applikation: 'Uvs' },
  JUT: { urlFolder: 'Uvs', endpoint: 'Judikatur', applikation: 'Uvs' },
  UBAS: { urlFolder: 'Ubas', endpoint: 'Judikatur', applikation: 'Ubas' },
  UMSE: { urlFolder: 'Umse', endpoint: 'Judikatur', applikation: 'Umse' },
  BKS: { urlFolder: 'Bks', endpoint: 'Judikatur', applikation: 'Bks' },
  ASYLGH: { urlFolder: 'AsylGH', endpoint: 'Judikatur', applikation: 'AsylGH' },
  NL: { urlFolder: 'Normenliste', endpoint: 'Judikatur', applikation: 'Normenliste' },

  // --- Sonstige (Miscellaneous) ---
  MRP: { urlFolder: 'Mrp', endpoint: 'Sonstige', applikation: 'Mrp' },
  ERL: { urlFolder: 'Erlaesse', endpoint: 'Sonstige', applikation: 'Erlaesse' },
  PRUEF: { urlFolder: 'PruefGewO', endpoint: 'Sonstige', applikation: 'PruefGewO' },
  AVSV: { urlFolder: 'Avsv', endpoint: 'Sonstige', applikation: 'Avsv' },
  SPG: { urlFolder: 'Spg', endpoint: 'Sonstige', applikation: 'Spg' },
  KMGER: { urlFolder: 'KmGer', endpoint: 'Sonstige', applikation: 'KmGer' },

  // --- Bezirke (District Administrative Authorities) ---
  BVB: { urlFolder: 'Bvb', endpoint: 'Bezirke', applikation: 'Bvb' },
};

/** Prefixes sorted longest-first so specific prefixes win over shorter ones. */
const DOCUMENT_ROUTE_PREFIXES = Object.keys(DOCUMENT_ROUTES).sort((a, b) => b.length - a.length);

/**
 * Look up the routing information for a Dokumentnummer by its prefix.
 *
 * @param dokumentnummer - The RIS document number (e.g., "NOR12019037")
 * @returns The matching route, or null if the prefix is unknown
 */
export function getDocumentRoute(dokumentnummer: string): DocumentRoute | null {
  for (const prefix of DOCUMENT_ROUTE_PREFIXES) {
    if (dokumentnummer.startsWith(prefix)) {
      return DOCUMENT_ROUTES[prefix];
    }
  }
  return null;
}

/**
 * Construct a direct document URL based on the Dokumentnummer prefix.
 *
 * @param dokumentnummer - The RIS document number (e.g., "NOR12019037")
 * @returns The constructed URL or null if prefix is unknown or dokumentnummer is invalid
 */
export function constructDocumentUrl(dokumentnummer: string): string | null {
  // Validate before URL construction (defense-in-depth)
  if (!isValidDokumentnummer(dokumentnummer)) {
    return null;
  }

  const route = getDocumentRoute(dokumentnummer);
  if (!route) {
    return null;
  }

  return `https://ris.bka.gv.at/Dokumente/${route.urlFolder}/${dokumentnummer}/${dokumentnummer}.html`;
}

/**
 * Result type for direct document fetch.
 */
export type DirectDocumentResult =
  | ({ success: true; url: string } & DocumentResponse)
  | {
      success: false;
      error: string;
      statusCode?: number;
      kind: ReturnType<typeof requestErrorKind>;
    };

/**
 * Attempt to fetch a document directly by its Dokumentnummer using URL construction.
 *
 * This bypasses the search API and fetches the document directly if the
 * Dokumentnummer prefix is known.
 *
 * @param dokumentnummer - The RIS document number (e.g., "NOR12019037")
 * @param timeout - Request timeout in milliseconds
 * @param signal - Caller's cancellation signal; a cancellation is thrown rather
 *   than reported as an unsuccessful fetch, so callers do not fall back to a search
 * @returns Result object with HTML content on success, or error details on failure
 */
export async function getDocumentByNumber(
  dokumentnummer: string,
  timeout = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
  previous?: CachePolicy,
): Promise<DirectDocumentResult> {
  // Validate dokumentnummer before any URL operations
  if (!isValidDokumentnummer(dokumentnummer)) {
    return {
      success: false,
      kind: 'client',
      error: `Ungueltige Dokumentnummer: "${dokumentnummer}". Nur Grossbuchstaben, Ziffern und Unterstriche erlaubt (5-50 Zeichen, muss mit Buchstabe beginnen).`,
    };
  }

  const url = constructDocumentUrl(dokumentnummer);

  if (!url) {
    return {
      success: false,
      kind: 'client',
      error: `Unbekanntes Dokumentnummer-Prefix: ${dokumentnummer.slice(0, 4)}`,
    };
  }

  try {
    const result = await fetchDocument(url, timeout, signal, previous);
    return { success: true, ...result, url };
  } catch (e) {
    // Reporting a cancellation as a failed direct fetch would send the caller
    // into its fallback search — a second round-trip nobody is waiting for.
    if (signal?.aborted || e instanceof SessionRateLimitError) {
      throw e;
    }

    if (e instanceof RISAPIError) {
      return {
        success: false,
        kind: requestErrorKind(e),
        error: e.message,
        statusCode: e.statusCode,
      };
    }
    return {
      success: false,
      kind: 'upstream',
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
