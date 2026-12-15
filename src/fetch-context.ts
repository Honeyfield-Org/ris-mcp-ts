/** A registration owns its fetch hook, metrics and pending searches. */
import { AsyncLocalStorage } from 'node:async_hooks';

import { SearchCache } from './http-cache.js';
import { SingleFlight } from './singleflight.js';
import type { NormalizedSearchResults } from './types.js';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface RisStats {
  upstreamRequests: number;
  searchHits: number;
  documentHits: number;
  documentMisses: number;
  revalidated: number;
  joined: number;
}

export function createRisStats(): RisStats {
  return {
    upstreamRequests: 0,
    searchHits: 0,
    documentHits: 0,
    documentMisses: 0,
    revalidated: 0,
    joined: 0,
  };
}

interface FetchContext {
  fetchImpl?: FetchLike;
  stats: RisStats;
  pages: SearchCache;
  searches: SingleFlight<NormalizedSearchResults>;
}

export function createFetchContext(fetchImpl?: FetchLike, stats = createRisStats()): FetchContext {
  const searches = new SingleFlight<NormalizedSearchResults>(() => stats.joined++);
  return { fetchImpl, stats, searches, pages: new SearchCache() };
}

export const fetchContext = new AsyncLocalStorage<FetchContext>();

export function risFetch(url: string, init: RequestInit): Promise<Response> {
  const context = fetchContext.getStore();
  const pending = (context?.fetchImpl ?? fetch)(url, init);
  if (context) context.stats.upstreamRequests++;
  return pending;
}
