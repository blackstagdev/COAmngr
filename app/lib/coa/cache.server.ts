// In-process cache, ported from the WooCommerce reference plugin's
// includes/api/class-cache.php (see REBUILD-PROMPT.md §8). Three tiers per
// cache key:
//   - fresh:    served without any network call
//   - stale:    served on any upstream failure, up to 24h old
//   - negative: a short-lived "this key is currently failing" marker so a
//               revoked API key doesn't cost every page view a round trip
// Disposable by definition — a container restart just refills it. Bounded
// so a large catalogue can't grow it without limit.

const STALE_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 5000;

export interface CacheEntry {
  payload: unknown;
  etag: string;
  time: number; // ms epoch this entry was (re)stamped
}

const fresh = new Map<string, { entry: CacheEntry; expiresAt: number }>();
const stale = new Map<string, { entry: CacheEntry; expiresAt: number }>();
const negative = new Map<string, { reason: string; expiresAt: number }>();

// Global 429 backoff — short-circuits ALL upstream calls, not just the key
// that got the 429, because a 429 means the whole API key is throttled.
let backoffUntil = 0;

function evictIfFull(map: Map<string, unknown>): void {
  if (map.size < MAX_ENTRIES) return;
  const oldestKey = map.keys().next().value;
  if (oldestKey !== undefined) map.delete(oldestKey);
}

export function getFresh(key: string): CacheEntry | null {
  const hit = fresh.get(key);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    fresh.delete(key);
    return null;
  }
  return hit.entry;
}

export function getStale(key: string): CacheEntry | null {
  const hit = stale.get(key);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    stale.delete(key);
    return null;
  }
  return hit.entry;
}

export function put(key: string, payload: unknown, etag: string, ttlSeconds: number): void {
  const now = Date.now();
  const entry: CacheEntry = { payload, etag, time: now };
  evictIfFull(fresh);
  evictIfFull(stale);
  fresh.set(key, { entry, expiresAt: now + ttlSeconds * 1000 });
  stale.set(key, { entry, expiresAt: now + STALE_TTL_MS });
  negative.delete(key);
}

// On a 304, re-arm the fresh window without re-parsing anything.
export function touch(key: string, ttlSeconds: number): void {
  const now = Date.now();
  const hit = stale.get(key);
  if (!hit) return;
  hit.entry.time = now;
  hit.expiresAt = now + STALE_TTL_MS;
  fresh.set(key, { entry: hit.entry, expiresAt: now + ttlSeconds * 1000 });
}

export function markFailure(key: string, reason: string): void {
  evictIfFull(negative);
  negative.set(key, { reason, expiresAt: Date.now() + NEGATIVE_TTL_MS });
}

export function failure(key: string): string {
  const hit = negative.get(key);
  if (!hit) return "";
  if (hit.expiresAt < Date.now()) {
    negative.delete(key);
    return "";
  }
  return hit.reason;
}

export function forget(key: string): void {
  fresh.delete(key);
  stale.delete(key);
  negative.delete(key);
}

export function isBackoffActive(): boolean {
  return backoffUntil > Date.now();
}

// Client's 429 handler: duration = retryAfterSeconds * 30, clamped
// [30, 900] — the API's own Retry-After (often 1s) is far too aggressive to
// obey literally.
export function setBackoff(retryAfterSeconds: number): void {
  const seconds = Math.max(30, Math.min(900, retryAfterSeconds * 30));
  backoffUntil = Date.now() + seconds * 1000;
}

export function flushAll(): void {
  fresh.clear();
  stale.clear();
  negative.clear();
  backoffUntil = 0;
}

// --- Cache key composition ----------------------------------------------
// Mixed with the base URL + key prefix so rotating the API key or changing
// the base URL invalidates everything instead of serving stale data forever.

export function fold(value: string): string {
  return value.trim().toLowerCase();
}

export function keyForSku(baseUrl: string, keyPrefix: string, sku: string, limit: number): string {
  return `sku|${baseUrl}|${keyPrefix}|${fold(sku)}|${limit}`;
}

export function keyForSearch(baseUrl: string, keyPrefix: string, query: string, limit: number): string {
  return `search|${baseUrl}|${keyPrefix}|${fold(query)}|${limit}`;
}

export function keyForIndex(baseUrl: string, keyPrefix: string): string {
  return `index|${baseUrl}|${keyPrefix}`;
}
