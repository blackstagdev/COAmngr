// App-owned metafield storage for merchant configuration (SKU override +
// pin) and the last-upstream-error banner. REBUILD-PROMPT.md §8 is explicit
// that this data belongs in Shopify metafields, not Prisma — Prisma here is
// SQLite on a Render disk and keeps sessions and nothing else.
//
// Three blank-value traps this file exists to avoid (§8):
//   1. A metafield with no metafieldDefinitionCreate is indistinguishable
//      from "not set" — ensureMetafieldDefinitions() must run once per shop.
//   2. metafieldsSet returns HTTP 200 with populated userErrors — every
//      call here checks userErrors explicitly.
//   3. "" is a stored value, not "inherit" — save() deletes the metafield
//      instead of storing an empty string.
//
// Adaptation note: WooCommerce's Resolver assumes a "parent SKU" that can
// exist independently of any variation. Shopify has no such field — every
// product's SKU lives on its variants. Where REBUILD-PROMPT.md's resolver
// asks for a parent-level SKU fallback, this file uses the product's SKU
// only when the product has exactly one variant (the common "simple
// product" case, where that single variant's SKU stands in for the
// WooCommerce parent SKU); a genuinely multi-variant product has no
// product-level SKU to fall back to, so that step resolves to ''.

import type { ResolverProduct } from "./resolver";

const NAMESPACE = "$app";
const KEY_SKU_OVERRIDE = "coa_sku_override";
const KEY_PINNED_ID = "coa_pinned_id";
const KEY_LAST_ERROR = "coa_last_error";

// Deliberately a plain structural type rather than
// `AdminApiContext["graphql"]` — extracting that generic member type
// triggers a spurious circular-inference error (TS7022) at every call
// site. `admin.graphql` from either authenticate.admin or
// authenticate.public.appProxy satisfies this shape.
type Admin = (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;

interface UserError {
  field?: string[] | null;
  message: string;
  code?: string | null;
}

async function graphqlJson<T>(admin: Admin, query: string, variables?: Record<string, unknown>): Promise<T> {
  const response = await admin(query, variables ? { variables } : undefined);
  return (await response.json()) as T;
}

// --- Definitions -----------------------------------------------------------

const DEFINITION_MUTATION = `#graphql
  mutation CoaMetafieldDefinitionCreate($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id }
      userErrors { field message code }
    }
  }
`;

async function createDefinition(
  admin: Admin,
  ownerType: "PRODUCT" | "PRODUCTVARIANT" | "SHOP",
  key: string,
  name: string,
  adminAccess: "MERCHANT_READ_WRITE" | "MERCHANT_READ",
): Promise<void> {
  const result = await graphqlJson<{
    data?: { metafieldDefinitionCreate: { userErrors: UserError[] } };
  }>(admin, DEFINITION_MUTATION, {
    definition: {
      name,
      namespace: NAMESPACE,
      key,
      type: "single_line_text_field",
      ownerType,
      access: { admin: adminAccess, storefront: "NONE" },
    },
  });
  const errors = result.data?.metafieldDefinitionCreate.userErrors ?? [];
  const fatal = errors.filter((e) => e.code !== "TAKEN");
  if (fatal.length) {
    // Never fail the install over this — log and move on; the admin UI's
    // save path will surface a definition problem loudly if it's real.
    console.error(`[coa] metafieldDefinitionCreate(${ownerType}.${key}) failed:`, fatal);
  }
}

// Call from the afterAuth hook. Idempotent — TAKEN is treated as success.
export async function ensureMetafieldDefinitions(admin: Admin): Promise<void> {
  await Promise.all([
    createDefinition(admin, "PRODUCT", KEY_SKU_OVERRIDE, "COA SKU override", "MERCHANT_READ_WRITE"),
    createDefinition(admin, "PRODUCT", KEY_PINNED_ID, "COA pinned certificate", "MERCHANT_READ_WRITE"),
    createDefinition(admin, "PRODUCTVARIANT", KEY_SKU_OVERRIDE, "COA SKU override", "MERCHANT_READ_WRITE"),
    createDefinition(admin, "PRODUCTVARIANT", KEY_PINNED_ID, "COA pinned certificate", "MERCHANT_READ_WRITE"),
    createDefinition(admin, "SHOP", KEY_LAST_ERROR, "COA last upstream error", "MERCHANT_READ"),
  ]);
}

// --- Reads -------------------------------------------------------------

const PRODUCT_CONFIG_QUERY = `#graphql
  query CoaProductConfig($id: ID!, $cursor: String) {
    product(id: $id) {
      id
      title
      skuOverride: metafield(namespace: "$app", key: "coa_sku_override") { value }
      pinnedId: metafield(namespace: "$app", key: "coa_pinned_id") { value }
      variants(first: 250, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          title
          sku
          skuOverride: metafield(namespace: "$app", key: "coa_sku_override") { value }
          pinnedId: metafield(namespace: "$app", key: "coa_pinned_id") { value }
        }
      }
    }
  }
`;

export interface VariantConfig extends ResolverProduct {
  id: string;
  title: string;
}

export interface ProductConfig {
  id: string;
  title: string;
  skuOverride: string;
  pinnedId: string;
  /** '' if this product has more than one variant — see file header note. */
  parentSku: string;
  variants: VariantConfig[];
  /** True if variants(first:250) was truncated — surfaced, never hidden. */
  variantsTruncated: boolean;
}

interface ProductConfigQueryMetafield {
  value: string;
}

interface ProductConfigQueryVariantNode {
  id: string;
  title: string;
  sku: string | null;
  skuOverride: ProductConfigQueryMetafield | null;
  pinnedId: ProductConfigQueryMetafield | null;
}

interface ProductConfigQueryProduct {
  id: string;
  title: string;
  skuOverride: ProductConfigQueryMetafield | null;
  pinnedId: ProductConfigQueryMetafield | null;
  variants: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: ProductConfigQueryVariantNode[];
  };
}

interface ProductConfigQueryResponse {
  data?: { product: ProductConfigQueryProduct | null };
}

export async function fetchProductConfig(admin: Admin, productId: string): Promise<ProductConfig | null> {
  const variants: VariantConfig[] = [];
  let cursor: string | null = null;
  let title = "";
  let skuOverride = "";
  let pinnedId = "";
  let truncated = false;

  // variants(first: 250) truncates silently past that page — page through
  // it explicitly rather than assuming 250 is always enough.
  for (let guard = 0; guard < 40; guard++) {
    const result: ProductConfigQueryResponse = await graphqlJson<ProductConfigQueryResponse>(
      admin,
      PRODUCT_CONFIG_QUERY,
      { id: productId, cursor },
    );

    const product: ProductConfigQueryProduct | null = result.data?.product ?? null;
    if (!product) return null;

    title = product.title;
    skuOverride = product.skuOverride?.value ?? "";
    pinnedId = product.pinnedId?.value ?? "";
    for (const v of product.variants.nodes) {
      variants.push({
        id: v.id,
        title: v.title,
        sku: v.sku ?? "",
        skuOverride: v.skuOverride?.value ?? "",
        pinnedId: v.pinnedId?.value ?? "",
      });
    }
    if (!product.variants.pageInfo.hasNextPage) break;
    cursor = product.variants.pageInfo.endCursor;
    truncated = guard === 39; // safety-valve guard tripped, not a real API truncation signal
  }

  const parentSku = variants.length === 1 ? variants[0].sku : "";

  return { id: productId, title, skuOverride, pinnedId, parentSku, variants, variantsTruncated: truncated };
}

// --- Writes --------------------------------------------------------------

const METAFIELDS_SET_MUTATION = `#graphql
  mutation CoaMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      userErrors { field message code }
    }
  }
`;

const METAFIELDS_DELETE_MUTATION = `#graphql
  mutation CoaMetafieldsDelete($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) {
      userErrors { field message }
    }
  }
`;

export interface SaveResult {
  ok: boolean;
  errors: string[];
}

// '' deletes the metafield instead of storing an empty string — "" is a
// stored value, not "inherit."
export async function saveMetafield(
  admin: Admin,
  ownerId: string,
  key: string,
  value: string,
): Promise<SaveResult> {
  if (value.trim() === "") {
    const result = await graphqlJson<{ data?: { metafieldsDelete: { userErrors: UserError[] } } }>(
      admin,
      METAFIELDS_DELETE_MUTATION,
      { metafields: [{ ownerId, namespace: NAMESPACE, key }] },
    );
    const errors = result.data?.metafieldsDelete.userErrors ?? [];
    return { ok: errors.length === 0, errors: errors.map((e) => e.message) };
  }

  const result = await graphqlJson<{ data?: { metafieldsSet: { userErrors: UserError[] } } }>(
    admin,
    METAFIELDS_SET_MUTATION,
    { metafields: [{ ownerId, namespace: NAMESPACE, key, type: "single_line_text_field", value }] },
  );
  // metafieldsSet returns HTTP 200 with populated userErrors on failure —
  // `response.ok` alone would report success here.
  const errors = result.data?.metafieldsSet.userErrors ?? [];
  return { ok: errors.length === 0, errors: errors.map((e) => e.message) };
}

export async function saveSkuOverride(admin: Admin, ownerId: string, value: string): Promise<SaveResult> {
  return saveMetafield(admin, ownerId, KEY_SKU_OVERRIDE, value);
}

export async function savePinnedId(admin: Admin, ownerId: string, value: string): Promise<SaveResult> {
  return saveMetafield(admin, ownerId, KEY_PINNED_ID, value);
}

// --- Shop-level last-upstream-error banner --------------------------------

export interface LastError {
  code: string;
  message: string;
  time: string; // ISO 8601
}

const SHOP_LAST_ERROR_QUERY = `#graphql
  query CoaShopLastError {
    shop {
      id
      lastError: metafield(namespace: "$app", key: "coa_last_error") { value }
    }
  }
`;

export async function getShopLastError(admin: Admin): Promise<LastError | null> {
  const result = await graphqlJson<{
    data?: { shop: { id: string; lastError: { value: string } | null } };
  }>(admin, SHOP_LAST_ERROR_QUERY);
  const raw = result.data?.shop.lastError?.value;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as LastError;
    return parsed.code && parsed.message && parsed.time ? parsed : null;
  } catch {
    return null;
  }
}

// Tracks, per shop domain, whether we've actually written an error banner —
// so a successful storefront request only pays for a clear-metafield write
// when there's a real chance one is set, instead of on every single
// request. Best-effort: reset on container restart, which just means the
// next real failure/success cycle re-syncs it — the health report's own
// live testConnection() never depends on this.
const shopsWithRecordedError = new Set<string>();

export async function recordShopError(admin: Admin, shop: string, code: string, message: string): Promise<void> {
  shopsWithRecordedError.add(shop);
  const result = await graphqlJson<{ data?: { shop: { id: string } } }>(
    admin,
    `#graphql query CoaShopId { shop { id } }`,
  );
  const shopId = result.data?.shop.id;
  if (!shopId) return;
  const value: LastError = { code, message, time: new Date().toISOString() };
  await saveMetafield(admin, shopId, KEY_LAST_ERROR, JSON.stringify(value));
}

export async function clearShopLastError(admin: Admin): Promise<void> {
  const result = await graphqlJson<{ data?: { shop: { id: string } } }>(
    admin,
    `#graphql query CoaShopId { shop { id } }`,
  );
  const shopId = result.data?.shop.id;
  if (!shopId) return;
  await saveMetafield(admin, shopId, KEY_LAST_ERROR, "");
}

// Cheap no-op unless recordShopError has actually fired for this shop —
// call this on every successful storefront resolution.
export async function clearShopLastErrorIfNeeded(admin: Admin, shop: string): Promise<void> {
  if (!shopsWithRecordedError.has(shop)) return;
  shopsWithRecordedError.delete(shop);
  await clearShopLastError(admin);
}
