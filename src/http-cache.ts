/** Conservative subset for GETs to public RIS resources with fixed request headers. */
export interface CachePolicy {
  freshUntil: number;
  etag?: string;
  noStore: boolean;
}

export function cachePolicy(headers?: Headers, previous?: CachePolicy): CachePolicy {
  const control = headers?.get('cache-control') ?? '';
  const vary = headers?.get('vary');
  const directives = control
    .toLowerCase()
    .split(',')
    .map((d) => d.trim());
  const noStore = directives.includes('no-store');
  const ignore =
    noStore ||
    directives.some((d) => /^private\b/.test(d)) ||
    headers?.has('set-cookie') ||
    (vary && vary.toLowerCase().trim() !== 'accept-encoding');
  if (ignore) return { noStore, freshUntil: 0 };

  // No heuristic lifetime. Missing or ambiguous freshness always requires validation.
  const ages = directives.filter((d) => /^max-age\b/.test(d));
  const seconds = ages.length === 1 ? Number(/^max-age=(\d+)$/.exec(ages[0])?.[1]) : NaN;
  const date = Date.parse(headers?.get('date') ?? '');
  const now = Date.now();
  const age = Math.max(
    Number(headers?.get('age') ?? 0) * 1000,
    Number.isFinite(date) ? now - date : 0,
    0,
  );
  const fresh =
    Number.isSafeInteger(seconds) &&
    Number.isFinite(age) &&
    !directives.some((d) => /^no-cache\b/.test(d)) &&
    headers?.get('pragma') !== 'no-cache';
  return {
    noStore,
    freshUntil: fresh ? now + seconds * 1000 - age : 0,
    etag: headers?.get('etag') ?? previous?.etag,
  };
}

/** Only small, successfully parsed search pages are retained. The serialized
 * copy bounds memory and avoids mutation across consumers of the raw result. */
export class SearchCache {
  private readonly pages = new Map<string, { body: string; policy: CachePolicy }>();

  get(url: string): { body: string; policy: CachePolicy } | undefined {
    return this.pages.get(url);
  }

  delete(url: string): void {
    this.pages.delete(url);
  }

  update(url: string, body: string, response: Response, previous?: CachePolicy): void {
    this.pages.delete(url);
    if (
      response.redirected ||
      (response.status !== 200 && response.status !== 304) ||
      body.length + url.length > 50_000
    )
      return;
    const policy = cachePolicy(response.headers, previous);
    if (policy.noStore || (!policy.etag && policy.freshUntil <= Date.now())) return;
    // Search results change more frequently than document versions.
    policy.freshUntil = Math.min(policy.freshUntil, Date.now() + 60_000);
    this.pages.set(url, { body, policy });
    if (this.pages.size > 5) {
      const oldest = this.pages.keys().next().value;
      if (oldest !== undefined) this.pages.delete(oldest);
    }
  }
}
