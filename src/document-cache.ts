/**
 * In-memory cache for documents the viewer pages through.
 *
 * The chunk tool addresses a document by character offset, so it has to keep
 * reading the *same* string the first response was cut from — a re-fetch can
 * produce a different metadata header and shift every offset. The cache is what
 * makes that string outlive a single tool call.
 *
 * One registration owns this cache. HTTP registrations belong to a legacy
 * session or a network bucket, and stdio registrations to a connection.
 * Bound characters as well as entry count since RIS documents vary widely
 * in size and the HTTP server keeps multiple registrations alive.
 */

import type { OutlineEntry } from './formatting.js';

/** A document as the viewer consumes it: rendered text plus its jump targets. */
export interface CachedDocument {
  /** Markdown rendering, exactly as ris_dokument produced it — before truncation. */
  text: string;
  outline: OutlineEntry[];
  /** URL the HTML came from. */
  sourceUrl: string;
}

export interface DocumentCache {
  /** Looks up `key` directly, then as an alias. */
  get(key: string): CachedDocument | undefined;
  /** `alias` is the resolved content URL; ignored when equal to `key`. */
  set(key: string, value: CachedDocument, alias?: string): void;
  /** Optional low-priority storage. Batch reads alone must never evict a viewer. */
  setBatch?(key: string, value: CachedDocument, alias?: string): void;
  /** Invalidate an old rendering when the upstream switches to no-store. */
  delete?(key: string): void;
  /** Live entries — for tests and diagnostics. */
  readonly size: number;
  /** Characters currently held — the bound that actually matters. */
  readonly chars: number;
}

export interface DocumentCacheOptions {
  maxEntries?: number;
  maxChars?: number;
  /** Optional process-wide ceiling across otherwise isolated caches. */
  budget?: DocumentCacheBudget;
  ttlMs?: number;
  /** Injectable clock; tests drive TTL expiry without timers. */
  now?: () => number;
}

interface CacheEntry {
  value: CachedDocument;
  storedAt: number;
  batch: boolean;
}

/** Global LRU for HTTP document text. Only the owning cache knows its keys and aliases. */
export class DocumentCacheBudget {
  private readonly batches = new Map<CacheEntry, () => void>();
  private readonly viewers = new Map<CacheEntry, () => void>();
  private chars = 0;

  constructor(private readonly maxChars: number) {}

  remove(entry: CacheEntry): void {
    const queue = entry.batch ? this.batches : this.viewers;
    if (queue.delete(entry)) this.chars -= entry.value.text.length;
  }

  track(entry: CacheEntry, evict: () => void): void {
    this.remove(entry);
    if (entry.value.text.length > this.maxChars) {
      evict();
      return;
    }
    const queue = entry.batch ? this.batches : this.viewers;
    queue.set(entry, evict);
    this.chars += entry.value.text.length;
    while (this.chars > this.maxChars) {
      // The newest batch entry is itself a candidate before any viewer.
      const oldest = this.batches.values().next().value ?? this.viewers.values().next().value;
      if (!oldest) break;
      oldest(); // drop() also releases the budget and aliases
    }
  }
}

const DEFAULT_MAX_ENTRIES = 10;
const DEFAULT_MAX_CHARS = 1_000_000;
const DEFAULT_TTL_MS = 600_000;

/**
 * Create a bounded, least-recently-used document cache.
 *
 * A document is reachable under two keys: its Dokumentnummer and its resolved
 * content URL. `ris_dokument` and the chunk tool may each be called with either
 * one, and nothing guarantees the viewer holds the same identifier the document
 * was opened with — a single key would miss on exactly that crossing and turn
 * every chunk into a fetch, which looks correct and is merely slow.
 */
export function createDocumentCache(
  options: DocumentCacheOptions = {},
): DocumentCache & { dispose(): void } {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const budget = options.budget;
  let disposed = false;

  /** Insertion order doubles as LRU order: oldest first. */
  const entries = new Map<string, CacheEntry>();
  /** alias → primary key. Holds no copy of the text, so it costs no budget. */
  const aliases = new Map<string, string>();
  let chars = 0;

  function drop(key: string): void {
    const entry = entries.get(key);
    if (!entry) {
      return;
    }
    entries.delete(key);
    budget?.remove(entry);
    chars -= entry.value.text.length;
    for (const [alias, primary] of aliases) {
      if (primary === key) {
        aliases.delete(alias);
      }
    }
  }

  function store(
    key: string,
    value: CachedDocument,
    alias: string | undefined,
    batch: boolean,
  ): void {
    // An in-flight HTTP call may finish after its registration was retired.
    if (disposed) return;
    const hasAlias = alias !== undefined && alias !== key;

    const storedAt = now();
    // An expired viewer no longer reserves space. A live one owns both names,
    // even if a batch has just fetched a newer version of the same document.
    for (const [primary, entry] of entries) {
      if (storedAt - entry.storedAt > ttlMs) drop(primary);
    }
    if (batch) {
      let viewerChars = 0;
      for (const [primary, entry] of entries) {
        if (entry.batch) continue;
        if (
          primary === (aliases.get(key) ?? key) ||
          (hasAlias && primary === (aliases.get(alias) ?? alias))
        )
          return;
        viewerChars += entry.value.text.length;
      }
      if (viewerChars + value.text.length > maxChars) return;
    }

    // Every previous copy of this document goes first, under either name —
    // before the oversize check below, which stores nothing in its place.
    // Dropping afterwards would leave a document that has grown past the
    // budget being served from its old, shorter text while ris_dokument
    // renders the new one, and the viewer would page against stale offsets.
    // The alias may also have been a primary key of its own (the document was
    // opened by URL and now arrives by Dokumentnummer), which is the same
    // document under a second copy.
    drop(key);
    aliases.delete(key);
    if (hasAlias) {
      drop(alias);
      aliases.delete(alias);
    }

    // Caching a document larger than the whole budget would evict everything
    // else and still overshoot, so it is not cached at all. The chunk path
    // stays correct, it just re-fetches per call.
    if (value.text.length > maxChars) {
      return;
    }

    const stored = { value, storedAt, batch };
    entries.set(key, stored);
    chars += value.text.length;

    if (hasAlias) {
      aliases.set(alias, key);
    }

    while (entries.size > maxEntries || chars > maxChars) {
      const oldest =
        Array.from(entries).find(([, entry]) => entry.batch)?.[0] ?? entries.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      drop(oldest);
    }
    if (entries.has(key)) budget?.track(stored, () => drop(key));
  }

  return {
    get(key: string): CachedDocument | undefined {
      const primary = entries.has(key) ? key : aliases.get(key);
      if (primary === undefined) {
        return undefined;
      }

      const entry = entries.get(primary);
      if (!entry) {
        // A dangling alias — its entry was evicted. Nothing else refers to it.
        aliases.delete(key);
        return undefined;
      }

      // TTL is checked on read rather than on a timer: a timer would keep the
      // process alive and buy nothing, since an unread entry costs only memory
      // the eviction below reclaims anyway.
      if (now() - entry.storedAt > ttlMs) {
        drop(primary);
        return undefined;
      }

      // Re-insert to move the entry to the young end of the map.
      entries.delete(primary);
      entries.set(primary, entry);
      budget?.track(entry, () => drop(primary));
      return entry.value;
    },

    set(key, value, alias): void {
      store(key, value, alias, false);
    },

    setBatch(key, value, alias): void {
      store(key, value, alias, true);
    },

    delete(key: string): void {
      drop(aliases.get(key) ?? key);
    },

    dispose(): void {
      disposed = true;
      for (const key of entries.keys()) drop(key);
    },

    get size(): number {
      return entries.size;
    },

    get chars(): number {
      return chars;
    },
  };
}
