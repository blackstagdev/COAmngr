// App proxy route: /apps/coa-lookup/card → /api/card (see the [app_proxy]
// block in shopify.app.toml). Returns JSON; the theme extension's JS
// (extensions/coa-manager-theme/assets/coa-manager.js) is the single
// render function that paints the "Quality Documents" card from it, on
// first load and on every subsequent variant change (REBUILD-PROMPT.md §6).
//
// Accepts only a Shopify product/variant id — never a SKU. The SKU is
// resolved server-side and never appears anywhere in this response.
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import { fetchProductConfig, recordShopError, clearShopLastErrorIfNeeded } from "../lib/coa/metafields.server";
import * as resolver from "../lib/coa/resolver";
import * as client from "../lib/coa/client.server";
import * as skuIndex from "../lib/coa/sku-index.server";
import * as view from "../lib/coa/view.server";
import * as requestGuard from "../lib/coa/request-guard.server";

function numericId(raw: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  return /^[0-9]{1,20}$/.test(trimmed) ? trimmed : "";
}

// Safe to cache publicly ONLY because this route never reads
// logged_in_customer_id or any other per-customer state. If that ever
// changes, this must become `private, no-store`.
const CACHE_HEADERS: HeadersInit = { "Cache-Control": "public, max-age=300" };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.public.appProxy(request);
  if (!session || !admin) {
    return json(view.errorSection(true), { status: 200, headers: CACHE_HEADERS });
  }

  const url = new URL(request.url);
  const productNumericId = numericId(url.searchParams.get("productId"));
  const variantNumericId = numericId(url.searchParams.get("variantId"));

  if (!productNumericId) {
    return json(view.emptySection(), { status: 200, headers: CACHE_HEADERS });
  }

  const productId = `gid://shopify/Product/${productNumericId}`;
  const config = await fetchProductConfig(admin.graphql, productId);
  if (!config) {
    return json(view.emptySection(), { status: 200, headers: CACHE_HEADERS });
  }

  let resolverInput: resolver.ResolverInput;
  if (variantNumericId) {
    const variantId = `gid://shopify/ProductVariant/${variantNumericId}`;
    const variant = config.variants.find((v) => v.id === variantId);
    if (!variant) {
      return json(view.emptySection(config.title), { status: 200, headers: CACHE_HEADERS });
    }
    resolverInput = {
      isVariant: true,
      sku: variant.sku,
      skuOverride: variant.skuOverride,
      pinnedId: variant.pinnedId,
      parent: { sku: config.parentSku, skuOverride: config.skuOverride, pinnedId: config.pinnedId },
    };
  } else if (config.variants.length === 1) {
    const variant = config.variants[0];
    resolverInput = {
      isVariant: true,
      sku: variant.sku,
      skuOverride: variant.skuOverride,
      pinnedId: variant.pinnedId,
      parent: { sku: config.parentSku, skuOverride: config.skuOverride, pinnedId: config.pinnedId },
    };
  } else {
    // Multiple variants and the storefront JS hasn't identified one yet.
    // Shopify always eventually resolves a default variant (unlike
    // WooCommerce's genuine "no selection made" state), so this is
    // transient — the JS's initial priming read replaces it almost
    // immediately (§7).
    return json(view.promptSection(), { status: 200, headers: CACHE_HEADERS });
  }

  const sku = resolver.skuFor(resolverInput);
  if (!sku) {
    return json(view.emptySection(config.title), { status: 200, headers: CACHE_HEADERS });
  }

  if (!(await skuIndex.hasCoas(sku))) {
    return json(view.emptySection(config.title), { status: 200, headers: CACHE_HEADERS });
  }

  // Never propagate the miss-budget limit to the customer as an error —
  // they did nothing wrong and cannot act on it; degrade to a retryable
  // error state exactly like a transient upstream failure would.
  if (!client.isFreshSku(sku) && !requestGuard.allowMiss(session.shop)) {
    return json(view.errorSection(true, config.title), { status: 200, headers: CACHE_HEADERS });
  }

  const result = await client.coasForSku(sku);

  if (result.status === client.STATUS_ERROR) {
    if (!result.retryable) {
      await recordShopError(admin.graphql, session.shop, result.reason, client.humanise(result.reason));
    }
    return json(view.errorSection(result.retryable, config.title), { status: 200, headers: CACHE_HEADERS });
  }
  if (result.status === client.STATUS_EMPTY || !result.payload) {
    return json(view.emptySection(config.title), { status: 200, headers: CACHE_HEADERS });
  }

  await clearShopLastErrorIfNeeded(admin.graphql, session.shop);
  const pin = resolver.pinFor(resolverInput);
  const section = view.sectionFromPayload(result.payload, pin);
  return json(section, { status: 200, headers: CACHE_HEADERS });
};
