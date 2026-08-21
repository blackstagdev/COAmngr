// SKU + pin resolution, ported verbatim from includes/data/class-resolver.php
// (see REBUILD-PROMPT.md §5). Deliberately pure — no Shopify/GraphQL calls —
// callers fetch the raw metafield + SKU values (app/lib/coa/metafields.server.ts)
// and pass them in as plain data.

export interface ResolverProduct {
  /** The product/variant's own real Shopify SKU, '' if none. */
  sku: string;
  /** The `coa_sku_override` metafield value, '' if not set. */
  skuOverride: string;
  /** The `coa_pinned_id` metafield value — a UUID, the literal 'auto', or ''. */
  pinnedId: string;
}

export interface ResolverInput extends ResolverProduct {
  isVariant: boolean;
  /** Present only when isVariant is true. */
  parent?: ResolverProduct;
}

export function fold(value: string): string {
  return value.trim().toLowerCase();
}

function skuForProduct(p: ResolverProduct): string {
  return p.skuOverride.trim() || p.sku.trim();
}

// Resolution order for a variant: variant override → parent override →
// variant's own SKU → parent SKU. For a simple/parent product: its own
// override → its own SKU.
export function skuFor(input: ResolverInput): string {
  if (!input.isVariant) return skuForProduct(input);

  if (input.skuOverride.trim()) return input.skuOverride.trim();
  if (input.parent?.skuOverride.trim()) return input.parent.skuOverride.trim();
  if (input.sku.trim()) return input.sku.trim();
  return input.parent?.sku.trim() ?? "";
}

// A pinned id belongs to one SKU's certificate set; blindly inheriting it
// when the variant resolves to a *different* SKU would pin an id that
// doesn't exist there and silently fall back to date order, differently per
// variant. So pin inheritance is deliberately stricter than SKU
// inheritance: only when both resolve to the same SKU.
export function sharesSkuWithParent(input: ResolverInput): boolean {
  if (!input.isVariant || !input.parent) return false;
  const own = fold(skuFor(input));
  const parentResolved = fold(skuForProduct(input.parent));
  return own !== "" && own === parentResolved;
}

function normalizePin(value: string): string {
  return value.trim();
}

export function pinFor(input: ResolverInput): string {
  const own = normalizePin(input.pinnedId);
  if (own === "auto") return "";
  if (own) return own;

  if (!input.isVariant || !input.parent) return "";
  if (!sharesSkuWithParent(input)) return "";

  const parentPin = normalizePin(input.parent.pinnedId);
  return parentPin === "auto" ? "" : parentPin;
}
