# Rebuild prompt — COA Manager (Shopify)

> **How to use this.** Open a new Claude Code session in `D:\New folder` and either paste this
> whole file, or say: *"Read REBUILD-PROMPT.md and do it."* Everything below was verified against
> the files on disk, not from memory. Where something is unverified it says so.

---

## The task

Rebuild this Shopify app so it displays Certificates of Analysis read from the **COA Database's
public API**, matching the behaviour of the finished WooCommerce plugin at
`d:\COA DATABASE RENDER APP\woocommerce-plugin\coa-storefront`.

**Read that plugin first.** It is the reference implementation, it works, and it has already paid
for the lessons in this document. Do not invent an architecture; port one.

Today this app reads COAs from Shopify product metafields (`coa.records`, with base64 data-URI
page images) and offers a "request COA by email" flow. Both are being deleted. The COA Database
becomes the only source of truth.

---

## 0. Rebuild **in place**. Do not create anything new.

This is a rebuild of an existing, installed, deployed app — not a new one. The single most
important property of the result is that it is still *the same app*:

- **Do NOT `git init`.** The repo is already `https://github.com/blackstagdev/COAmngr.git` on
  branch `main`, and Render's auto-deploy is wired to that repo+branch **in the Render dashboard**,
  not in this repo. Re-initialising the repo silently stops deployments.
- **Do NOT create a new Shopify app** or run `shopify app config link` against a different app.
- **Do NOT create a new Render service.** The hostname `coamngr.onrender.com` is the shared key
  between the Shopify app record and the Render service.
- You may freely delete and rewrite everything under `app/` and inside the extension. That is the
  rebuild. The *identity* files are what must survive.

### The must-not-change list, worst blast radius first

| # | Thing | Value | What breaks if you change it |
|---|---|---|---|
| 1 | `client_id` in `shopify.app.toml` | **`20f7cfb56e1491147d5d10659fefd09a`** ~~`dbb71566e1d148e989b5841b5c9b193a`~~ — corrected during the rebuild; see the FIRST ACTION correction note below, this doc's original value was wrong | It becomes a *different registered app*. Every merchant must reinstall; all access tokens die. |
| 2 | Extension `uid` in `extensions/coa-manager-theme/shopify.extension.toml` | **`ae7a2476-dfdb-3894-7da3-bdb21e6419bc97da1abf`** | Shopify registers a **new** extension, and every theme that already has the COA blocks placed **silently loses them**. |
| 3 | Git remote + branch | `blackstagdev/COAmngr`, `main` | Render auto-deploy stops. |
| 4 | `application_url` + all three `[auth].redirect_urls` | `https://coamngr.onrender.com`, `…/auth/callback`, `…/auth/shopify/callback`, `…/api/auth/callback` | OAuth breaks. |
| 5 | `[app_proxy]` | `prefix = "apps"`, `subpath = "coa-lookup"`, `url = "/api"` | Every storefront request 404s. The path is `/apps/coa-lookup/*` → your `/api/*` routes. |
| 6 | Runtime | `node:20-alpine`; `engine-strict=true` in `.npmrc` with `engines.node = ">=20.19 <22 || >=22.12"`; port **3000** | A Node 22.0–22.11 image hard-fails `npm ci`. Node <20 reproduces the `crypto is not defined` bug that commit `73a4506` fixed. |
| 7 | Boot chain in `package.json` | `docker-start` → `setup` (`prisma generate && prisma migrate deploy`) → `start` (`remix-serve ./build/server/index.js`) | The container won't start, or starts without migrations. |
| 8 | `resolutions` + `overrides` blocks in `package.json` | as-is | They pin around a real dependency-resolution conflict. Drop them and `npm ci` may break. |
| 9 | Prisma `Session` model + its single migration `20240530213853_create_session_table` | as-is | Every merchant is logged out and must re-auth. |

### FIRST ACTION — revert a stray identity change

> **CORRECTION, made during the rebuild:** this section's claim was backwards. Render's live
> `SHOPIFY_API_KEY`/`SHOPIFY_API_SECRET` pair, and the Shopify Partners dashboard, both confirm the
> real registered app is **`20f7cfb56e1491147d5d10659fefd09a`** — the value this section calls a
> stray uncommitted edit. `dbb71566e1d148e989b5841b5c9b193a` (the value this section calls
> canonical) is the wrong one. `shopify.app.toml` and `.shopify/project.json` were corrected to
> `20f7cfb56e1491147d5d10659fefd09a`. Do not follow the revert instruction below.

`shopify.app.toml` currently has an **uncommitted** modification that changes `client_id` from
`dbb71566e1d148e989b5841b5c9b193a` (committed, and the value cached in `.shopify/project.json`
alongside `dev_store_url = "testabm-adfuwxjt.myshopify.com"`) to `20f7cfb56e1491147d5d10659fefd09a`
(which appears nowhere else in the repo). The owner has confirmed **`dbb71566…` is canonical**.

```bash
git checkout -- shopify.app.toml     # or hand-edit client_id back
```

Then confirm `SHOPIFY_API_KEY` in Render equals `dbb71566e1d148e989b5841b5c9b193a`. If it doesn't,
**stop and ask** — that mismatch means the deployed app is not the one you think it is.

---

## 1. Pre-flight capture — do this before touching code

**There is no `render.yaml` in this repo.** Three environment variables the app cannot run without
exist *only* in the Render dashboard, along with the persistent-disk mount path that backs the
SQLite file. None of it is recoverable from the repo:

- `DATABASE_URL` — referenced in exactly one place, `prisma/schema.prisma`. Not in local `.env`.
  Almost certainly points at a Render persistent disk (commit `c2f8d1c` made it configurable for
  that reason), so sessions survive restarts.
- `SHOPIFY_APP_URL`
- `SCOPES`
- optionally `SHOP_CUSTOM_DOMAIN`, `PORT`

**Export the full Render env var list and note the disk mount path now.** Then, as part of this
rebuild, **commit a `render.yaml`** capturing service name, region, plan, health check path, disk
mount and env var *names*, so this is never unrecoverable again.

Local `.env` currently holds `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, and four `SMTP_*` keys. The
`SMTP_*` ones are being deleted (§3). `.env` and `.shopify/` are correctly gitignored — keep it
that way.

---

## 2. The API you are consuming (frozen contract)

Base URL is configurable; today it is the COA Database's `…/api/public/v1`. Auth is the header
**`X-API-Key`**. **One key resolves to exactly one brand** — there is no all-brands key, and every
query is scoped to that brand server-side.

Verified against `backend/app/routers/public_router.py`:

| Endpoint | Params | Notes |
|---|---|---|
| `GET /coas` | `sku` (required, 1–255, **exact**, case-insensitive), `limit` (1–**100**, default 20) | |
| `GET /search` | `q` (required, **min 2** chars, max 255), `limit` (1–**50**, default 20) | Free text over lot / product name / SKU |
| `GET /skus` | none | Caps at **5000** rows and sets `truncated: true` beyond that |
| `GET /me` | none | `{schema_version, brand{name,slug}}`. **No caching headers — do not poll it.** |

Response shape for `/coas` and `/search`:

```jsonc
{
  "schema_version": 1,
  "brand": { "name": "…", "slug": "…" },
  "sku": "…",            // /coas only
  "query": "…",          // /search only
  "product_name": "…",   // /coas only, nullable
  "count": 3,            // in this response
  "total": 3,            // matching overall — CAN EXCEED count, and there is NO pagination
  "coas": [{
    "id": "uuid-string",
    "lot_batch": "…|null",
    "analysis_date": "YYYY-MM-DD|null",
    "lab": "…|null",
    "page_count": 2,
    "pages": [{ "position": 1, "image_url": "https://…webp|null" }],
    "updated_at": "ISO-8601",
    "sku": "…|null",           // per-COA; populated because /search spans products
    "product_name": "…|null"
  }]
}
```

Already ordered `analysis_date DESC NULLS LAST, created_at DESC`, so **`coas[0]` is the latest** —
never re-sort. `Cache-Control: public, max-age=300` and a weak `ETag` are sent, and
`If-None-Match` is honoured. Rate limit is 120/min per key, burst 60. Images are **watermarked**,
public, unsigned and hot-linkable; raw scans are never exposed by the API.

### Contract behaviours that cause silent bugs

1. **An unknown SKU returns `200` with `count: 0`. Never 404.** Zero results is an ordinary
   outcome, never an error and never an error box.
2. **A wrong *path* returns HTML with status 404** — the COA app's SPA fallback serves
   `index.html`. So check **status *and* `content-type`** before parsing, on the server *and* in
   the browser. The Woo plugin has `Client::decode()` for exactly this and nothing else.
3. **`Retry-After: 1` on a 429 must not be obeyed literally.** Woo uses
   `max(30, min(900, retry * 30))`.
4. **`schema_version` greater than 1 → fail closed and quiet** (render the empty state). Never
   half-render a payload you don't understand.
5. **Every one of `lot_batch`, `analysis_date`, `lab`, `product_name`, `pages[].image_url` is
   nullable, and `page_count` can be `0`.** Collapse nulls to `''` in exactly one place so no
   renderer contains a null check — Woo does this in `Repository::text()`.
6. **`page_count` can exceed the renderable pages**, because a page's `image_url` is nullable and
   gets dropped. Floor the displayed count at what you can actually show, and surface the
   difference as "N further pages are still being processed."

---

## 3A. Delete these — dead functionality

- `app/routes/api.request-coa.ts`, `nodemailer`, and the `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` /
  `SMTP_PASS` / `SMTP_FROM` env vars.
- The `coa.require_request` metafield and all customer-signin gating.
- The `coa.records` metafield read path, and the base64 data-URI images. (Aside: that approach
  could not have worked at scale — a metafield value caps around 64 KB and a base64 page scan is
  far larger.)
- `app/routes/api.search.ts` as written. It does `products(first: 50, query: "title:*q*")` and
  filters `record.lot_number` in memory — that is not a search over lot numbers. `/search`
  replaces it entirely.
- **Reduce scopes** from the current twelve to exactly **`read_products,write_products`**.
  Over-scoping is an App Store review finding and a frightening install screen.
- **Pin one API version.** `shopify.app.toml` declares `[webhooks] api_version = "2026-04"` while
  `app/shopify.server.ts` pins `ApiVersion.January25`. Choose one and use it in both.

---

## 3B. Delete these too — inherited template cruft

This app was scaffolded from Shopify's public Remix template and still carries its demo pages and
its *repo housekeeping*. None of it belongs in a private custom app. The point of the rebuild is a
lean app; go through this list explicitly rather than leaving it because it is harmless.

**Routes**

- `app/routes/app.additional.tsx` — **delete.** It is verbatim template boilerplate: a Polaris page
  titled "Additional page" containing nothing but links to Shopify's docs.
- `app/routes/app._index.tsx` — **replace entirely, keep none of it.** It is still the template
  demo: a `productCreate` mutation wired to a button, *"Congrats on creating a new Shopify app 🎉"*,
  and links to the Remix docs. This route becomes the app's **health report** page (§11.8) — the
  brand the key resolves to, the last upstream error, whether the theme block is actually placed,
  and the theme-editor deep link.
- `app/routes/app.coa-manager.tsx` — the old metafield-based COA editor. Superseded by the new
  admin (§5); delete once `app/routes/app.products.$id.tsx` is rebuilt.

**Repo housekeeping — the whole `.github/` directory**

Five workflows, four of which are Shopify's own org housekeeping and do nothing here: `cla.yml`,
`close-waiting-for-response-issues.yml`, `convert-to-js.yml`, `remove-labels-on-activity.yml`.
Plus `CODEOWNERS`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `ISSUE_TEMPLATE.md`,
`PULL_REQUEST_TEMPLATE.md` and `dependabot.yml` — all inherited from a public template repo.

`ci.yml` is **vestigial too**: it runs `yarn install`, but this repo uses npm and commits
`package-lock.json` (`yarn.lock` is gitignored), so it has never been doing useful work. Either
delete `.github/` outright, or keep exactly one workflow that actually runs:
`npm ci && npm run lint && npm run build`.

**Dependencies**

- `nodemailer` — remove from `dependencies`, not just the route that used it (§3A).
- `@shopify/app ^3.58.2` in `devDependencies` — investigate and probably remove. The scripts invoke
  `@shopify/cli ^3.94.3`; `@shopify/app` is pinned a great deal older and looks vestigial. Remove
  it only after confirming `npm run dev` and `npm run deploy` still work.
- `extensions/.gitkeep` — unnecessary once the real extension is the only thing in there.

**Keep these — do not "tidy" them away**

- `.graphqlrc.ts`, `@shopify/api-codegen-preset`, and the `@graphql-codegen/*` entries in
  `resolutions`/`overrides`. Codegen is genuinely in use — there are `#graphql`-tagged strings
  across `app/routes/`. Removing the preset breaks typed GraphQL, and removing those pins can break
  `npm ci` (they exist to resolve a real conflict).
- `@shopify/polaris` — needed for the embedded admin, and it is the single largest dependency. The
  way to stay lean is to keep the admin *small*, not to drop Polaris and hand-roll admin UI that
  then fails App Store review.
- `isbot` (used by `app/entry.server.tsx`), `vite-tsconfig-paths` (used by `vite.config.ts`),
  Prisma and the `Session` model (session storage).

### The dependency trap — read before touching `package.json`

`@remix-run/dev` and `vite-tsconfig-paths` sit in **`dependencies`**, not `devDependencies`. That
looks like a template mistake. **It is load-bearing.** The Dockerfile runs:

```dockerfile
RUN npm ci --omit=dev
...
RUN npm run build          # remix vite:build
```

The build runs *after* dev dependencies have been omitted, so anything the build needs must be a
production dependency. Moving them "where they belong" breaks the Docker build while `npm run build`
still passes locally — a failure you will only see on Render.

Note the arrangement is already delicate: `vite` itself is in `devDependencies` even though the
build needs it, so it is presumably reached transitively through `@remix-run/dev`. **Therefore: any
change to `package.json` must be validated with a real `docker build`, not just a local build.**
If you are not going to run `docker build`, do not reorganise dependencies at all — the weight you
would save is not worth a broken deploy.

---

## 4. Parity map — read the reference file for each layer

The WooCommerce plugin's layer boundaries are what make it testable. Keep them.

| WooCommerce reference (read this) | Shopify equivalent |
|---|---|
| `includes/api/class-client.php` | `app/lib/coa/client.server.ts` — the only thing that talks to the API |
| `includes/api/class-cache.php` | `app/lib/coa/cache.server.ts` — in-process (see §8) |
| `includes/api/class-sku-index.php` | `app/lib/coa/sku-index.server.ts` |
| `includes/data/class-resolver.php` | `app/lib/coa/resolver.server.ts` — SKU override + pin, with parent fallback |
| `includes/data/class-repository.php` | `app/lib/coa/view.server.ts` — payload → view model, every defensive decision |
| `includes/frontend/class-rest.php` + `class-request-guard.php` | the app proxy route + its guard (§6) |
| `assets/js/coa-storefront.js` | `extensions/coa-manager-theme/assets/coa-manager.js` |
| `includes/admin/class-product-meta.php` + `class-pin-ajax.php` | `app/routes/app.products.$id.tsx` (Polaris) |
| `templates/coa-*.php` | the two Liquid blocks + the JS that populates them |

**Two rules from the Woo code that must survive the port**, because they are the parts most likely
to be quietly dropped:

- **The SKU never reaches the browser.** `class-section.php` says so in a comment. Woo's JS even
  refuses `variation.sku` although jQuery hands it over free, because accepting a client-supplied
  SKU would let anyone enumerate the COA database through the store.
- **One render path.** Woo funnels every surface through `Template::html()` so the server-rendered
  and AJAX-rendered markup cannot drift. Keep a single renderer here too.

---

## 5. What to build — the UI

### The product card ("COA Display" app block)

Match the WooCommerce design exactly:

- Card titled **"Quality Documents"**.
- A **white inner box**: `ANALYZED:` and `BATCH/LOT:` as small uppercase grey labels with the
  values beneath, then a full-width **"View Latest COA"** control.
- Below it a bordered **"View COA History (N)"** disclosure. Expanded, it is rows of
  *bold date* · `Lot: XXX` · a right-aligned **View** button, separated by hairlines.
- **No certificate images inline anywhere.** Every page opens in the lightbox.
- `N` is the count of *older* certificates — never the API's `total`, which can exceed what
  `limit` fetched. A product with one certificate shows no disclosure at all.
- Styling: inherit the theme. Colour literals only as CSS custom properties with a `color-mix()`
  second declaration, so the card follows a dark theme instead of punching a light hole in it.
  Copy the token block from `assets/css/coa-storefront.css`.

### The lookup block ("COA Lookup" app block) — the owner's explicit ask

A theme app block the merchant drops onto a page, replacing WooCommerce's `[coa_lookup]`
shortcode. A visitor searches by the lot number printed on the label, or by product name, and gets
matching certificates back — each row showing product name, lot, analysis date and a **View**
control that opens the lightbox.

Keep **full no-JS parity** here (unlike the product card, §9) by having the block post to a Liquid
app-proxy route that server-renders results. There is no variant problem on this page, so nothing
prevents it.

### The admin (embedded Polaris)

Two controls per product **and** per variant, exactly as WooCommerce has them:

- **COA SKU override** — the SKU queried against the COA Database instead of the real one, without
  changing the Shopify SKU. For when the two don't match.
- **Mark as Latest** — pin one certificate ahead of the automatic newest-first ordering. Present a
  picker of that product's *actual* certificates (fetched live), not a UUID text box, and keep the
  saved value if the fetch fails so saving can never silently clear a pin.

Resolution order (port `Resolver::sku_for()` verbatim): variant override → parent override →
variant's own SKU → parent SKU.

**Pin inheritance is deliberately stricter than SKU inheritance**: a variant inherits the parent's
pin *only when it resolves to the same SKU*. A pinned id belongs to one SKU's certificate set;
applying it to a variant querying a different SKU would pin an id that doesn't exist there and
fall back to date order silently, differently per variant. Say so in the UI.

---

## 6. The App Proxy — the server-side boundary

The API key must never reach the browser. Storefront JS calls `/apps/coa-lookup/*`, Shopify signs
and forwards it to your `/api/*` routes, and your server calls the COA API.

- Route files under `app/routes/` map by dots: `/apps/coa-lookup/card` → `app/routes/api.card.tsx`,
  `/apps/coa-lookup/search` → `app/routes/api.search.tsx`.
- **Verify the proxy HMAC.** Use `authenticate.public.appProxy`. Note the app-proxy signature
  scheme is sorted `key=value` pairs **concatenated with no separator** — *unlike* OAuth's
  `&`-joined `hmac`. Using the wrong scheme fails 100% of the time, which tempts people to delete
  verification entirely. Don't.
- **Accept only a Shopify product or variant id — never a SKU.** This is Woo's
  `Request_Guard::validate_object_id()` translated: the client can only name something this store
  already displays publicly, so at worst it enumerates the store's own catalogue. Resolve the SKU
  server-side from the id and never echo it back.
- Return **JSON** for the product card (the block's JS populates the shell) and **rendered Liquid**
  for the lookup route (so it works with no JS).
- **If you ever return Liquid, never interpolate API data into it unescaped** — a lab-supplied lot
  number would become Liquid injection.
- `Cache-Control: public, max-age=300` is safe **only because you never read
  `logged_in_customer_id`**. Comment that, or it becomes a cross-customer leak the first time
  someone personalises the response.

---

## 7. Variant following — the highest-risk item. Reconcile, don't listen.

Shopify has **no `found_variation` equivalent**. The instinct is to hunt for the right event; that
instinct produces an app that works on Dawn and silently does nothing on this merchant's actual
theme (Refresh — the recent git history is five commits of Refresh-specific CSS fixes).

**Invert it.** Define one pure `readVariantId()` and one idempotent `reconcile()`. Call
`reconcile()` from every plausible signal **plus a cheap unconditional poll**. Events become
latency optimisations, not correctness requirements. `reconcile()` is a `querySelector` and an
integer compare when nothing changed, so running it twice a second costs nothing measurable.

**Read the cart form's `[name="id"]` first, the URL only as a signal:**

```js
function numeric(v) {
  var s = String(v == null ? '' : v).trim();
  return /^[0-9]{1,20}$/.test(s) ? parseInt(s, 10) : 0;
}

// The cart form's id input is the ONE thing every theme must keep correct,
// because it is what gets submitted. Vintage themes use <select name="id">,
// OS 2.0 themes a hidden input; [name="id"] covers both.
function fromForm(root) {
  var scope = root.closest('product-info, .product, [id^="MainProduct"], .shopify-section');
  var sel = 'form[action*="/cart/add"] [name="id"]:not([disabled])';
  var input = (scope && scope.querySelector(sel)) ||
              (document.querySelector('#MainProduct, main') || document).querySelector(sel);
  return input ? numeric(input.value) : 0;
}

function readVariantId(card) {
  return fromForm(card.root) || fromUrl() || fromAnalytics() || card.primed;
}
```

- **URL-first is a silent bug.** Reading `?variant=` before the form input pins the card to the
  deep-linked variant *forever* on any theme that doesn't rewrite the URL on selection. Form-first
  is safe **and** handles deep links, because Liquid renders
  `value="{{ product.selected_or_first_available_variant.id }}"` and
  `selected_or_first_available_variant` already honours `?variant=` server-side.
- **Prime from Liquid.** Emit `{{ product.selected_or_first_available_variant.id }}` as
  `data-coa-variant-id` and use it as the last resort, so the first request is correct even if no
  event ever fires and the theme's `product-info` element hasn't upgraded yet. Direct analogue of
  Woo's "relying on catching the initial `found_variation` is unsafe — ordering isn't guaranteed".
- **Scope with `closest('product-info, .product, …)`** so a quick-add drawer or a related-products
  card can't answer for the main product. This is Woo's `sectionsForProduct()` routing translated.
- **Signals to bind (none is a contract):** a list of candidate event names
  (`variant:change`, `variantChange`, `variant_change`, `product:variant-change`, …) on both
  `document` and `window` in the **capture** phase; a capture-phase `change` listener filtered to
  `form[action*="/cart/add"], variant-selects, variant-radios`; `popstate`, plus **patched
  `history.pushState`/`replaceState`** (they fire no event of their own); `navigation.addEventListener('navigate')`
  where available; a `MutationObserver` on `document.body` with `childList: true, subtree: true`
  (the Section Rendering API replaces DOM wholesale); and a **500 ms `setInterval`** skipped when
  `document.visibilityState === 'hidden'`.
- **Port Woo's race guards unchanged**: a monotonic sequence captured before each fetch and
  re-checked in *both* the success and failure paths, an `AbortController` for the superseded
  request (swallow `AbortError` silently or every flip flashes an error), and an in-memory
  `Map` keyed by variant id so A→B→A costs no request.

**State the honest cost:** on a theme that dispatches nothing, the card can lag a variant change by
up to ~500 ms. That is the price of theme independence, and it is the right trade.

### Two traps here that fail completely silently

- **Dawn's `pubsub.js` is unusable.** It is `export function subscribe(...)` — ES-module scoped,
  nothing on `window`. A theme app extension asset is a classic script outside the theme's module
  graph and cannot import it (`{{ 'pubsub.js' | asset_url }}` inside an extension resolves to the
  *extension's* assets). So `PUB_SUB_EVENTS.variantChange` is unreachable. This is the exact
  inverse of the trap documented at the top of `coa-storefront.js`, and it fails the same way.
- **`MutationObserver` with `attributeFilter: ['value']` never fires** when a theme sets
  `input.value` as a *property* — the content attribute is untouched. Hence the poll.

---

## 8. Where things live

### Merchant configuration → app-owned metafields, **not** Prisma

The overrides and pins are the merchant's data and must outlive your container. Prisma here is
SQLite on a Render disk — wrong home. Use app-owned metafields on `PRODUCT` and `PRODUCTVARIANT`:

| Key | Type | Access |
|---|---|---|
| `coa_sku_override` | `single_line_text_field` | `{ admin: MERCHANT_READ_WRITE, storefront: NONE }` |
| `coa_pinned_id` | `single_line_text_field` (uuid, or literal `auto`) | `{ admin: MERCHANT_READ_WRITE, storefront: NONE }` |

Prisma keeps sessions and nothing else.

Three separate blank-value traps:

1. **A definition is mandatory.** An app-owned metafield with no `metafieldDefinitionCreate`, or
   with `access.storefront: NONE` where Liquid needs to read it, renders **blank in Liquid with no
   error** and is indistinguishable from "not set". Create definitions in the `afterAuth` hook;
   treat `userErrors[].code === "TAKEN"` as success and never let it fail the install.
2. **Use the bare `$app` namespace with prefixed keys, not `$app:coa`.** Liquid's `app` alias
   resolves only the bare reserved namespace; a sub-namespace is stored as `app--{app-id}--coa`
   and the alias won't find it. This is the most common cause of "my metafield is blank in the
   theme".
3. **`{% if product.metafields.app.x %}` is always true** — the metafield *object* exists even
   when its value is `false`. It must be `.value`.

Also: **`metafieldsSet` returns HTTP 200 with populated `userErrors`**, so `if (response.ok)`
reports success on every failure. And **`""` is a stored value, not "inherit"** — delete the
metafield instead, exactly as `class-product-meta.php` deletes rather than storing `''`.
`variants(first: 250)` truncates silently — handle `hasNextPage`.

### Cache → in-process memory

Port Woo's tiers (5-minute fresh with ETag revalidation, 24-hour stale served on any error, and a
negative cache so a revoked key doesn't cost latency on every request) but hold them **in process
memory**, not Prisma. They are disposable by definition; a restart just refills them. Bound the
map size so a large catalogue can't grow it without limit.

The one thing that **must** persist is the last upstream error, because it is the only channel to
the merchant — store that in Prisma or a metafield so the admin banner can show it after a restart.

**Invalidate on admin edit, and bust the OLD SKU too** — Woo does `Cache::forget_sku($old)` *and*
`forget_sku($new)`, and forgetting the old one is the easy mistake.

Woo's per-IP miss limiter is **not portable** — app-proxy requests arrive from Shopify, not the
visitor. Replace it with a **per-shop upstream-miss budget** and say plainly in the docs that it is
a *different* protection, not the same one.

---

## 9. Rendering rule — nothing is pre-baked

Liquid runs on Shopify's servers and **cannot call your app's API**. So:

> The block renders an **inert, hidden shell**. No COA data ever appears in Liquid output. The JS
> fetches JSON from the app proxy and populates it.

This is the same reasoning that makes the Woo plugin refuse to server-render a variable product's
card: a full-page cache would serve the first visitor's variant to everyone, and a deep link would
show the wrong lot. Here it is not a choice — Liquid simply cannot reach the data.

**Key every DOM id off `{{ block.id }}`.** The current app hard-codes `id="coa-lightbox"`,
`id="coa-search-input"` and friends, which collide the moment a merchant places the block twice on
one page.

**Construct dates at local noon.** `new Date('2025-11-04')` parses as **UTC midnight** and formats
as *November 3* everywhere west of Greenwich. `class-repository.php` anchors at midday for exactly
this reason:

```js
var d = new Date(+y, +m - 1, +day, 12, 0, 0);   // local noon
```

Send both `date_iso` and a server-formatted `date_display` so a browser without `Intl` still shows
a date rather than the "not recorded" placeholder.

**Never use `innerHTML` with API strings.** The current `coa-lookup.liquid` does, which is stored
XSS. Build nodes, or insert via `<template>` + `replaceChildren`.

**Status announcements go in a sibling node**, never on the container whose subtree gets replaced —
`aria-live` on the container makes a screen reader read the whole certificate list aloud on every
variant change.

---

## 10. The lightbox — use `<dialog>`, and delete a whole bug class

The last five commits in this repo (`f893ba5`, `825fb80`, `1ed8d50`, `71b4098`, `16bf625`) are all
the same fight: the lightbox appearing behind the Refresh theme's header, escalating from
`z-index: 999` to `9999` to finally re-parenting to `document.body` on open.

**That fight is unwinnable by design, and unnecessary.** A `<dialog>` opened with `showModal()`
renders in the browser's **top layer**, above every stacking context on the page regardless of
`z-index` or `transform` ancestors — and gets focus trapping, `Escape`, and `::backdrop` from the
platform for free. Port the `<dialog>` implementation from `assets/js/coa-storefront.js`, including:

- the **descriptor-based group** (`[{src, alt}]`, plain data — not DOM elements), which is what
  lets it open pages that were never rendered into the page;
- one delegated listener on `document.body`, so a trigger anywhere works;
- a re-check of the URL scheme (`/^https?:\/\//i`) before assigning `img.src`, because the payload
  arrived via the DOM;
- explicit focus return on `close` (the UA restores focus to the opener, but not when a variant
  change removed it mid-view);
- closing the lightbox on repaint — leaving lot A's pages open over a card now describing lot B is
  actively misleading on a document whose whole purpose is matching the item in the basket.

**The trigger is a real `<a href>` to page one, not a `<button>`.** A button has no behaviour of
its own, so with JS off or `<dialog>` unsupported it is a dead control. The JS upgrades the link in
place and only then adds `aria-haspopup="dialog"`.

---

## 11. Parity gaps — state these honestly, do not promise parity you can't deliver

1. **No no-JS product card.** Liquid can't reach the API, so unlike WooCommerce the product card
   requires JavaScript. The *lookup* block keeps no-JS parity (§5).
2. **No `should_render()` before first paint.** Woo consults the hourly `/skus` index server-side
   to decide whether the tab exists at all. Liquid can't. Best available is render-hidden and
   reveal-on-success, costing one request per product view for the long tail of products with no
   certificates. *Optional later:* have the proxy lazily write a `coa_available: false` metafield so
   Liquid can skip rendering from the second view onward — eventually consistent, needs
   invalidation, don't promise it at launch.
3. **No automatic placement, and a hard theme requirement.** Woo registers the product tab on
   activation with zero merchant action. An app block must be **dragged into the product template**
   by the merchant. Ship a deep link from the Polaris admin —
   `https://{shop}/admin/themes/current/editor?template=product&addAppBlockId={UID}/coa-display&target=mainSection`
   — plus a check that detects whether the block is placed. And a merchant on a **vintage
   (non-OS 2.0) theme cannot use app blocks at all**; there is no fallback.
4. **No theme template overrides.** Woo ships nine overridable templates. Replace with `{% schema %}`
   block settings plus documented CSS custom properties (`--coa-surface`, `--coa-raised`,
   `--coa-border`, `--coa-text`, `--coa-label`, `--coa-radius`, `--coa-card-pad`). The Woo filters
   become block settings or env vars.
5. **No canonical variant-change event** — permanent, ~500 ms worst case (§7).
6. **Per-IP limiting isn't portable** — replaced by a per-shop miss budget (§8).
7. **Metafields survive uninstall.** `app/uninstalled` can drop sessions but not metafields.
   Recommend leaving them (merchant's data, seamless reinstall), document it, and offer an explicit
   "remove all COA configuration" button.
8. **No admin-wide notices.** Woo's `class-notices.php` shows on every WP admin screen; Shopify has
   no equivalent surface outside your own pages. **A merchant who never opens the app will not
   learn their key was revoked.** Make the app home page a health report to compensate.
9. **Add the three mandatory GDPR webhooks** (`customers/data_request`, `customers/redact`,
   `shop/redact`) — required for App Store distribution. The app stores no customer data, so they
   can be trivial acknowledgements, but they must exist.
10. **Drop the `prompt` state.** Woo needs "Choose an option above…" because a variable product
    genuinely has no selection. Shopify always resolves one variant, so that copy would never
    appear.

---

## 12. Build order

Each step is independently checkable. Don't skip the first.

1. **Pre-flight (§1)** — capture Render env vars + disk mount. Revert the `client_id` (§0).
2. **`app/lib/coa/*`** — client, cache, sku-index, resolver, view model. Pure, no Shopify, no UI.
   Test with a hand-written payload including real nulls before wiring anything up.
3. **App proxy routes + HMAC verification + the id-only guard (§6).** Verify with `curl` through a
   real storefront URL before any Liquid exists.
4. **Metafield definitions + the Polaris admin (§8, §5).** Confirm a definition really exists and
   a value really round-trips before building UI on top of it.
5. **The COA Display block** — shell in Liquid, JS populates. Get it right on a *simple* product
   first, with no variant logic at all.
6. **Variant following (§7)** — add last, on a real variable product, on the Refresh theme.
7. **The COA Lookup block (§5)**, including its no-JS path.
8. **`<dialog>` lightbox (§10).**
9. **`render.yaml`**, scope reduction, API version pin, GDPR webhooks, README.

---

## 13. Verification

There is no test infrastructure in either repo, so verify by running. Do the failure paths — they
matter more than the happy path, and they are what this design is mostly about.

**Contract:**
- Unknown SKU → the empty state, never an error box.
- Point the base URL at a wrong path → the HTML-404 is handled, not parsed as JSON.
- Revoke the key → storefront degrades silently, merchant sees the admin banner.
- A COA whose `page_count` exceeds its renderable pages → the count matches the list, and the
  "further pages" note appears.

**Product card:**
- Simple product: card matches the WooCommerce design.
- Variable product on **Refresh**: flip variants repeatedly → no stale render, no double-open.
  Deep-link `?variant=` → correct card on load.
- Corrupt the payload attribute by hand → the trigger still navigates rather than dying.
- Delete `HTMLDialogElement` in the console → links navigate.
- **Place the block twice on one page** → both work, no id collisions.

**Lookup block:** search a real lot and a partial product name; disable JS and confirm the no-JS
path still returns results.

**Identity, after deploying:** the Shopify Partners dashboard still shows **one** app; the theme
editor still shows the **existing** placed blocks (not a duplicate extension); Render deployed from
a push to `main` without reconfiguration.

---

## 14. What has NOT been verified

Be honest about this in your own reporting too.

- **No Shopify code here has been run.** Everything above is design plus verified identifiers.
- **The variant-following strategy is designed against documented and observed theme behaviour,
  not tested on this merchant's theme.** It is deliberately built to degrade to a 500 ms poll
  precisely because that behaviour can't be verified in advance — but the actual latency and the
  event coverage on Refresh can only be confirmed in a browser on the real store.
- The API identifiers, parameter bounds and status-code behaviours **were** verified against
  `backend/app/routers/public_router.py` and `backend/app/schemas_public.py`.
- The Shopify identifiers in §0 **were** verified against `shopify.app.toml`,
  `extensions/coa-manager-theme/shopify.extension.toml` and `git remote -v` on disk.
