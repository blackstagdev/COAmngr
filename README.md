# COA Manager (Shopify)

A Shopify app that displays Certificates of Analysis (COAs) on the storefront, sourced live from
the COA Database's public API. Ported from the working WooCommerce plugin at
`woocommerce-plugin/coa-storefront` — see `REBUILD-PROMPT.md` for the full rebuild rationale and
the frozen API contract this depends on.

## What this app is

- **"COA Display" theme block** — an app block for the product template. Shows the latest
  certificate ("Quality Documents" card: analysis date, batch/lot, a "View Latest COA" button) plus
  an expandable history of older certificates. Follows variant selection on the product page.
- **"COA Lookup" theme block** — a search box a merchant can drop on any page. A visitor searches by
  lot number or product name and gets matching certificates back, with full no-JavaScript fallback.
- **Embedded admin (Polaris)** — per product and per variant: a SKU override (when the COA
  Database's SKU doesn't match Shopify's) and a "Mark as latest" pin, picked from that SKU's actual
  certificates rather than typed in blind.
- **A health report** (the app's home page) — connection status to the COA Database, the last
  upstream error a real storefront request hit, and deep links into the theme editor to place the
  blocks.

The API key is never sent to the browser. All upstream calls happen server-side, behind Shopify's
app proxy (`/apps/coa-lookup/*` → this app's `/api/*` routes).

## Architecture

`app/lib/coa/` is pure, framework-agnostic port of the WooCommerce plugin's `includes/` layer —
see the parity map in `REBUILD-PROMPT.md` §4:

| File | Ported from | Responsibility |
|---|---|---|
| `client.server.ts` | `class-client.php` | The only module that calls the COA Database API. Content-type-based JSON/HTML-404 detection, 429 backoff, error classification. |
| `cache.server.ts` | `class-cache.php` | In-process fresh/stale/negative cache tiers. |
| `sku-index.server.ts` | `class-sku-index.php` | Hourly "does this SKU have any certs" negative filter. |
| `resolver.ts` | `class-resolver.php` | SKU + pin resolution order. Pure — no Shopify calls — so it's shared by the server routes and the admin UI's client-side picker. |
| `view.server.ts` | `class-repository.php` + `class-coa.php` | Payload → view model. Every null-collapse, date-construction, and page-count decision lives here. |
| `metafields.server.ts` | `class-product-meta.php` + `class-pin-ajax.php` | Reads/writes the `coa_sku_override` / `coa_pinned_id` app metafields; the shop-level last-error banner. |
| `request-guard.server.ts` | `class-request-guard.php` (partially) | Per-shop upstream-miss budget — a different protection from Woo's per-IP limiter, see below. |

## Environment variables

| Variable | Required | Notes |
|---|---|---|
| `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET` | yes | Must match `client_id` in `shopify.app.toml` (`20f7cfb56e1491147d5d10659fefd09a` — confirmed against the Shopify Partners dashboard; `REBUILD-PROMPT.md`'s claim that `dbb71566e1d148e989b5841b5c9b193a` was canonical was wrong). |
| `SHOPIFY_APP_URL` | yes | `https://coamngr.onrender.com` |
| `SCOPES` | **yes** | `read_products,write_products`. This was missing on Render throughout most of this rebuild and turned out to matter: with it unset, `authenticate.public.appProxy` (used by both storefront routes) failed to resolve a session/admin client, so the storefront blocks showed a generic retryable error. Confirmed fixed once this was added and the service redeployed. |
| `DATABASE_URL` | yes | Points at the SQLite file on Render's persistent disk. Session storage only. |
| `COA_API_BASE_URL` | yes | `https://coa-database.onrender.com/api/public/v1` — new in this rebuild, not previously configured. Not secret; committed as a plain value in `render.yaml`. |
| `COA_API_KEY` | yes | One key per brand — new in this rebuild. Secret; set directly in the Render dashboard, never committed. |
| `COA_FEED_SECRET` | no | Enables `GET /internal/products`, the read-only published-catalogue feed the COA Database's Missing-COA dashboard syncs from. A long random string; the same value goes into the COA Database's store connection. Unset = the route answers 503. Secret; set in the Render dashboard, never committed. |
| `COA_CACHE_TTL_SECONDS` | no | Default 300, clamped `[60, 86400]`. |
| `SHOP_CUSTOM_DOMAIN` | no | Only if a merchant uses a custom domain. |
| `PORT` | no | Defaults to 3000 (`Dockerfile` exposes 3000). |

`render.yaml` documents the shape of the Render service (names, not values) — see its header
comment for what's confirmed vs. inferred.

## Known parity gaps (stated plainly, not hidden)

Ported from `REBUILD-PROMPT.md` §11:

1. **No no-JS product card.** Liquid cannot call this app's API, so unlike WooCommerce the card
   requires JavaScript. The Lookup block keeps full no-JS parity.
2. **No pre-paint "does this exist" check.** The card renders hidden and reveals on a successful
   fetch — one request per product view for products with no certificates.
3. **No automatic placement.** A merchant must drag each block into the theme editor; there's no
   way to place it programmatically, and a vintage (non-Online-Store-2.0) theme can't use app
   blocks at all. The health report's deep links open the theme editor with the block ready to add.
4. **No theme template overrides.** Use the CSS custom properties in `coa-manager.css`
   (`--coa-surface`, `--coa-raised`, `--coa-border`, `--coa-text`, `--coa-label`, `--coa-radius`,
   `--coa-card-pad`) instead.
5. **No canonical variant-change event.** Shopify has no `found_variation` equivalent; the storefront
   JS reconciles from the cart form, the URL, and a 500ms poll. Worst-case lag on a theme that
   dispatches nothing: ~500ms. This is a deliberate, documented trade-off, not an oversight.
6. **The per-shop miss budget is not the same protection as an IP limiter.** App proxy requests all
   arrive from Shopify's infrastructure, not the visitor's IP, so `request-guard.server.ts` bounds
   upstream calls per shop, not per visitor.
7. **Metafields survive uninstall.** They're the merchant's configuration; leaving them makes a
   reinstall seamless. There's no "remove all COA configuration" button yet.
8. **The admin health page is the only error surface.** A merchant who never opens the app will not
   learn their API key was revoked until they do.
9. **This app cannot detect whether a block is actually placed** in the current theme — doing so
   would require `read_themes`, which the deliberately minimal scope set
   (`read_products,write_products`) excludes.

## What has been verified (updated after a real deploy)

- `app/lib/coa/*`'s logic, by hand-written test payloads covering nulls, an unsupported
  `schema_version`, truncated pages, and pin float/inheritance rules, plus a live run against the
  real COA Database (`testConnection`, `skuIndex`, `coasForSku` on a real SKU with `total` genuinely
  exceeding `count`, an unknown SKU correctly returning `empty` not an error, cache-hit timing).
- `npm run build`, `tsc --noEmit`, and `eslint` are clean (aside from one pre-existing, unrelated
  type conflict between two nested `@shopify/shopify-api` versions — present before this rebuild,
  invisible at runtime).
- `shopify app deploy` has been run successfully against the real registered app (`coa-manager-6`).
- **The COA Display block renders live on a real product page**, fetching from the app proxy and
  showing real certificate data.
- **The COA Lookup block works live** on a real page.

## What has not been verified

- Variant-following on a real multi-variant product on the Refresh theme (§7's poll/event
  reconciliation logic hasn't been exercised against real theme markup yet).
- The `<dialog>` lightbox in a real browser.
- The no-JS fallback path for the Lookup block (JS disabled).
- The admin UI (`app/routes/app.products.$id.tsx`) — SKU override and pin-picker round-trips.
- The failure-path checklist in `REBUILD-PROMPT.md` §13 (wrong base URL, revoked key, a truncated
  `page_count`, rapid variant flipping).

Two real deploy-time env var issues were caught only by actually trying this in production, not by
anything checkable from a dev environment — worth remembering before assuming static checks are
sufficient: `SCOPES` being unset broke `authenticate.public.appProxy` silently (§ env vars table),
and the GDPR webhook topics were declared in the wrong TOML table entirely.
