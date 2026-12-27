import { isAllowedUrl } from './client.js';
import type { CachedDocument, DocumentCache } from './document-cache.js';
import { loadDocument, type LoadDocumentArgs, type LoadDocumentResult } from './document-loader.js';
import type { RisStats } from './fetch-context.js';
import type { CachePolicy } from './http-cache.js';
import { documentConcurrency } from './ris-scheduler.js';
import { SingleFlight } from './singleflight.js';

/** Per registration. Never share pending requests or HTTP validators across hosts. */
export class DocumentService {
  private readonly pending = new SingleFlight<LoadDocumentResult>(() => this.stats.joined++);
  private readonly policies = new WeakMap<CachedDocument, { key: string; policy: CachePolicy }>();

  // Overlapping batches and individual calls share these slots.
  private active = 0;
  private readonly queue = new Set<() => void>();

  private async acquire(signal: AbortSignal): Promise<void> {
    if (this.active < documentConcurrency) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        signal.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = (): void => {
        this.queue.delete(wake);
        reject(signal.reason);
      };
      this.queue.add(wake);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  private release(): void {
    const next = this.queue.values().next().value;
    if (next) {
      this.queue.delete(next);
      next();
    } else this.active--;
  }

  constructor(
    private readonly cache: DocumentCache,
    private readonly stats: RisStats,
    private readonly viewerKeys: 'exact' | 'aliases' = 'aliases',
  ) {}

  async load(
    args: LoadDocumentArgs,
    signal: AbortSignal,
    mode: 'open' | 'section' | 'batch' = 'open',
  ): Promise<LoadDocumentResult> {
    signal.throwIfAborted();
    const { dokumentnummer, url, responseFormat } = args;
    const identifier = dokumentnummer || url;
    if (!identifier || (url && !isAllowedUrl(url))) return loadDocument(args, signal);
    const key = JSON.stringify([dokumentnummer, url, responseFormat]);
    // A caller can pair any number with an unrelated RIS URL. In a shared
    // cache that pairing must never replace another reader's number-only view.
    const cacheKey = this.viewerKeys === 'exact' ? key : identifier;
    let cached: CachedDocument | undefined;
    if (responseFormat === 'markdown') {
      try {
        cached = this.cache.get(cacheKey);
      } catch (error) {
        console.error('Dokument-Cache konnte nicht gelesen werden:', error);
      }
    }
    const match = cached && this.policies.get(cached);
    const previous =
      cached && match?.key === key ? { document: cached, policy: match.policy } : undefined;
    if (
      cached &&
      ((mode === 'section' && (!url || cached.sourceUrl === url)) ||
        (previous && previous.policy.freshUntil > Date.now()))
    ) {
      this.stats.documentHits++;
      // A new viewer gets a full paging window. HTTP freshness stays absolute.
      if (mode === 'open') this.store(cacheKey, cached, false);
      return { success: true, document: cached };
    }
    const loaded = await this.pending.run(key, signal, async (shared) => {
      await this.acquire(shared);
      let result: LoadDocumentResult;
      try {
        shared.throwIfAborted();
        this.stats.documentMisses++;
        result = await loadDocument(args, shared, previous);
      } finally {
        this.release();
      }
      shared.throwIfAborted();
      if (result.success && result.document === previous?.document) this.stats.revalidated++;
      return result;
    });

    // A viewer may have joined a batch in flight. Apply each reader's priority
    // independently so the order in which they arrived cannot demote a viewer.
    if (loaded.success && responseFormat === 'markdown') {
      const { document, policy } = loaded;
      if (mode === 'batch' && policy?.noStore) {
        // Preserve the viewer's original text for paging only. Drop the old
        // validator so the next open must fetch a new representation.
        if (previous) this.policies.delete(previous.document);
        return loaded;
      }
      if (policy) this.policies.set(document, { key, policy });
      this.store(cacheKey, document, mode === 'batch', policy?.noStore);
    }
    return loaded;
  }

  private store(cacheKey: string, document: CachedDocument, batch: boolean, noStore = false): void {
    const alias = this.viewerKeys === 'aliases' ? document.sourceUrl : undefined;
    try {
      if (noStore) {
        this.cache.delete?.(cacheKey);
        if (alias) this.cache.delete?.(alias);
      } else if (batch) {
        this.cache.setBatch?.(cacheKey, document, alias);
      } else {
        this.cache.set(cacheKey, document, alias);
      }
    } catch (error) {
      // A broken host cache must not lose a successfully rendered document.
      console.error('Dokument-Cache konnte nicht befuellt werden:', error);
    }
  }
}
