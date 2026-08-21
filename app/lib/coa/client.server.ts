// The only module that talks to the COA Database's public API. Ported from
// the WooCommerce reference plugin's includes/api/class-client.php — see
// REBUILD-PROMPT.md §2 for the frozen contract this must honour, and §4 for
// why this file must stay the sole thing that makes the network call.

import * as cache from "./cache.server";
import type { RawCoasPayload, RawSkuIndexPayload } from "./types.server";

const TIMEOUT_MS = 3000;
const DEFAULT_LIMIT_COAS = 20;
const DEFAULT_LIMIT_SEARCH = 20;
const MAX_LIMIT_COAS = 100;
const MAX_LIMIT_SEARCH = 50;
const DEFAULT_TTL_SECONDS = 300;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 60 * 60 * 24;
const INDEX_TTL_SECONDS = 60 * 60;

export const STATUS_OK = "ok" as const;
export const STATUS_EMPTY = "empty" as const;
export const STATUS_ERROR = "error" as const;

export interface ClientResult<T> {
  status: typeof STATUS_OK | typeof STATUS_EMPTY | typeof STATUS_ERROR;
  payload: T | null;
  reason: string;
  stale: boolean;
  retryable: boolean;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function config() {
  const baseUrl = (process.env.COA_API_BASE_URL || "").replace(/\/+$/, "");
  const apiKey = process.env.COA_API_KEY || "";
  const ttl = clamp(
    Number(process.env.COA_CACHE_TTL_SECONDS) || DEFAULT_TTL_SECONDS,
    MIN_TTL_SECONDS,
    MAX_TTL_SECONDS,
  );
  return { baseUrl, apiKey, ttl };
}

export function isConfigured(): boolean {
  const { baseUrl, apiKey } = config();
  return baseUrl !== "" && apiKey !== "";
}

function keyPrefix(apiKey: string): string {
  return apiKey.slice(0, 15);
}

// Distinguishes a real JSON payload from an SPA-fallback HTML 404 — a wrong
// base URL/path can still answer 200 or 404 with index.html, so the
// content-type header is checked FIRST, not "did JSON.parse fail."
async function decode(res: Response): Promise<Record<string, unknown> | null> {
  const type = (res.headers.get("content-type") || "").toLowerCase();
  if (!type.includes("application/json")) return null;
  try {
    const body: unknown = await res.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function fetchJson<T>(
  path: string,
  params: Record<string, string | number>,
  cacheKey: string,
  ttlSecondsOverride?: number,
): Promise<ClientResult<T>> {
  const { baseUrl, apiKey, ttl: defaultTtl } = config();
  const ttlSeconds = ttlSecondsOverride ?? defaultTtl;

  if (!baseUrl || !apiKey) {
    return { status: STATUS_ERROR, payload: null, reason: "not_configured", stale: false, retryable: false };
  }

  const freshEntry = cache.getFresh(cacheKey);
  if (freshEntry) {
    return { status: STATUS_OK, payload: freshEntry.payload as T, reason: "", stale: false, retryable: false };
  }
  const staleEntry = cache.getStale(cacheKey);

  const fallback = (reason: string, retryable: boolean): ClientResult<T> => {
    if (staleEntry) {
      return { status: STATUS_OK, payload: staleEntry.payload as T, reason, stale: true, retryable: false };
    }
    return { status: STATUS_ERROR, payload: null, reason, stale: false, retryable };
  };

  // Everything below assumes we're allowed to (or need to) actually reach
  // the network — these short-circuits must come first.
  if (cache.isBackoffActive()) return fallback("backoff", true);
  const negativeReason = cache.failure(cacheKey);
  if (negativeReason) return fallback(negativeReason, false);

  const url = new URL(`${baseUrl}/${path.replace(/^\/+/, "")}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));

  const headers: Record<string, string> = { "X-API-Key": apiKey, Accept: "application/json" };
  if (staleEntry?.etag) headers["If-None-Match"] = staleEntry.etag;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url.toString(), { headers, signal: controller.signal });
  } catch {
    return fallback("transport", true);
  } finally {
    clearTimeout(timeout);
  }

  if (res.status === 304 && staleEntry) {
    cache.touch(cacheKey, ttlSeconds);
    return { status: STATUS_OK, payload: staleEntry.payload as T, reason: "", stale: false, retryable: false };
  }

  if (res.status === 200) {
    const decoded = await decode(res);
    if (decoded === null) {
      cache.markFailure(cacheKey, "malformed");
      return fallback("malformed", false);
    }
    const etag = res.headers.get("etag") || "";
    cache.put(cacheKey, decoded, etag, ttlSeconds);
    return { status: STATUS_OK, payload: decoded as T, reason: "", stale: false, retryable: false };
  }

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("retry-after")) || 1;
    cache.setBackoff(retryAfter);
    return fallback("rate_limited", true);
  }

  if (res.status === 401 || res.status === 403 || res.status === 503) {
    cache.markFailure(cacheKey, String(res.status));
    return fallback(String(res.status), false);
  }

  // 422 ("the API rejected our parameters — a bug on our side") and
  // anything else (including the wrong-base-URL HTML-404 case) both
  // negative-cache and fail non-retryably.
  cache.markFailure(cacheKey, String(res.status));
  return fallback(String(res.status), false);
}

export async function coasForSku(
  sku: string,
  limit = DEFAULT_LIMIT_COAS,
): Promise<ClientResult<RawCoasPayload>> {
  const trimmed = sku.trim();
  if (!trimmed) {
    return { status: STATUS_EMPTY, payload: null, reason: "blank_sku", stale: false, retryable: false };
  }
  const boundedLimit = clamp(limit, 1, MAX_LIMIT_COAS);
  const { baseUrl, apiKey } = config();
  const key = cache.keyForSku(baseUrl, keyPrefix(apiKey), trimmed, boundedLimit);
  return fetchJson<RawCoasPayload>("coas", { sku: trimmed, limit: boundedLimit }, key);
}

export async function search(
  query: string,
  limit = DEFAULT_LIMIT_SEARCH,
): Promise<ClientResult<RawCoasPayload>> {
  const trimmed = query.trim().replace(/\s+/g, " ");
  if (trimmed.length < 2) {
    return { status: STATUS_EMPTY, payload: null, reason: "too_short", stale: false, retryable: false };
  }
  const boundedLimit = clamp(limit, 1, MAX_LIMIT_SEARCH);
  const { baseUrl, apiKey } = config();
  const key = cache.keyForSearch(baseUrl, keyPrefix(apiKey), trimmed, boundedLimit);
  return fetchJson<RawCoasPayload>("search", { q: trimmed, limit: boundedLimit }, key);
}

// Forced 1h TTL regardless of the configured cache TTL — this index only
// needs to be "roughly current."
export async function skuIndex(): Promise<ClientResult<RawSkuIndexPayload>> {
  const { baseUrl, apiKey } = config();
  const key = cache.keyForIndex(baseUrl, keyPrefix(apiKey));
  return fetchJson<RawSkuIndexPayload>("skus", {}, key, INDEX_TTL_SECONDS);
}

// Bypasses cache and backoff entirely so "test connection" always reflects
// live state — used only by the admin health report, never the storefront.
export async function testConnection(): Promise<
  { ok: true; brand: { name: string; slug: string } } | { ok: false; reason: string }
> {
  const { baseUrl, apiKey } = config();
  if (!baseUrl || !apiKey) return { ok: false, reason: "not_configured" };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/me`, {
      headers: { "X-API-Key": apiKey, Accept: "application/json" },
      signal: controller.signal,
    });
    const decoded = await decode(res);
    const brand = decoded?.brand as { name: string; slug: string } | undefined;
    if (res.status === 200 && brand) return { ok: true, brand };
    return { ok: false, reason: String(res.status) };
  } catch {
    return { ok: false, reason: "transport" };
  } finally {
    clearTimeout(timeout);
  }
}

// Admin-facing only — never shown to storefront customers, and never
// includes upstream response detail beyond a known reason code.
export function humanise(reason: string): string {
  switch (reason) {
    case "401":
      return "The COA Database rejected the API key (401 Unauthorized).";
    case "403":
      return "The API key does not have access to this brand (403 Forbidden).";
    case "429":
    case "rate_limited":
      return "The COA Database is rate-limiting this API key right now.";
    case "503":
      return "The COA Database is temporarily unavailable (503).";
    case "malformed":
      return "The COA Database returned an unexpected (non-JSON) response — check the configured base URL.";
    case "backoff":
      return "Backing off after a recent rate-limit response.";
    case "not_configured":
      return "COA_API_BASE_URL and/or COA_API_KEY are not configured.";
    case "transport":
      return "Could not reach the COA Database.";
    default:
      return `The COA Database returned an unexpected error (HTTP ${reason}).`;
  }
}

// Peek-only cache checks — used by request-guard.server.ts callers to
// decide whether a request would be a cache HIT (always allowed) or a MISS
// (subject to the per-shop miss budget) before deciding whether to call
// coasForSku()/search() at all, exactly like the reference plugin's
// Rest::handle() checks Cache::get_fresh() before consulting its guard.
export function isFreshSku(sku: string, limit = DEFAULT_LIMIT_COAS): boolean {
  const trimmed = sku.trim();
  if (!trimmed) return false;
  const { baseUrl, apiKey } = config();
  return cache.getFresh(cache.keyForSku(baseUrl, keyPrefix(apiKey), trimmed, clamp(limit, 1, MAX_LIMIT_COAS))) !== null;
}

export function isFreshSearch(query: string, limit = DEFAULT_LIMIT_SEARCH): boolean {
  const trimmed = query.trim().replace(/\s+/g, " ");
  if (trimmed.length < 2) return false;
  const { baseUrl, apiKey } = config();
  return (
    cache.getFresh(cache.keyForSearch(baseUrl, keyPrefix(apiKey), trimmed, clamp(limit, 1, MAX_LIMIT_SEARCH))) !== null
  );
}

export function forgetSku(sku: string, limit = DEFAULT_LIMIT_COAS): void {
  const trimmed = sku.trim();
  if (!trimmed) return;
  const { baseUrl, apiKey } = config();
  cache.forget(cache.keyForSku(baseUrl, keyPrefix(apiKey), trimmed, clamp(limit, 1, MAX_LIMIT_COAS)));
}
