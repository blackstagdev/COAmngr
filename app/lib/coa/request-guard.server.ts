// Per-shop upstream-miss budget. This is a DIFFERENT protection from the
// WooCommerce reference plugin's per-IP limiter (includes/frontend/class-
// request-guard.php) — app proxy requests all arrive from Shopify's own
// infrastructure, not the visitor's IP, so IP-based limiting is meaningless
// here (REBUILD-PROMPT.md §8). This instead bounds how many real upstream
// calls one shop's storefront can trigger per minute, protecting the
// shared API key's rate limit — it does nothing to single out which
// visitor caused those misses, unlike Woo's version.
const MISS_LIMIT = 30;
const MISS_WINDOW_MS = 60_000;

const counters = new Map<string, { count: number; windowStart: number }>();

export function allowMiss(shop: string): boolean {
  const now = Date.now();
  const entry = counters.get(shop);
  if (!entry || now - entry.windowStart >= MISS_WINDOW_MS) {
    counters.set(shop, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= MISS_LIMIT) return false;
  entry.count++;
  return true;
}
