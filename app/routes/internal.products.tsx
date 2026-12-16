// GET /internal/products — read-only product feed for the COA Database's
// "Missing COA" dashboard.
//
// Why this exists: the COA Database needs this store's PUBLISHED catalogue (at
// variant level, with SKUs) to list products that have no certificate. Since
// January 2026 Shopify no longer issues static admin tokens for new
// store-created apps, and this app's own offline token is short-lived
// (expiringOfflineAccessTokens) and refreshed by the Shopify library. So
// rather than handing the COA Database any Shopify credential, this app —
// already installed, already holding a session — answers the question itself.
//
// Security:
//   - Bearer secret in COA_FEED_SECRET, compared in constant time. Unset → 503,
//     so the route is inert until it is deliberately configured.
//   - Deliberately NOT under /api: [app_proxy] forwards /apps/coa-lookup/* to
//     /api/*, and this must never be reachable through the storefront proxy.
//   - Queries only. No mutation is ever sent from this route.
//
// Paging: one Shopify page (up to 250 variants) per request, so each call is
// short and small; the caller loops on `next_cursor`.
import { timingSafeEqual } from "node:crypto";
import type { LoaderFunctionArgs } from "@remix-run/node";
import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";

const PAGE_SIZE = 250;

const QUERY = `#graphql
  query CoaFeedVariants($first: Int!, $cursor: String) {
    productVariants(first: $first, after: $cursor, query: "product_status:active") {
      pageInfo { hasNextPage endCursor }
      nodes {
        legacyResourceId
        title
        sku
        product { legacyResourceId title handle status publishedAt onlineStoreUrl }
      }
    }
  }
`;

interface VariantNode {
  legacyResourceId: string;
  title: string | null;
  sku: string | null;
  product: {
    legacyResourceId: string;
    title: string;
    handle: string | null;
    status: string;
    publishedAt: string | null;
    onlineStoreUrl: string | null;
  } | null;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function authorized(request: Request, secret: string): boolean {
  const header = request.headers.get("Authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function resolveShop(requested: string | null): Promise<{ shop?: string; error?: string }> {
  const rows = await prisma.session.findMany({
    where: { isOnline: false },
    select: { shop: true },
    distinct: ["shop"],
  });
  const shops = rows.map((r) => r.shop);
  if (requested) {
    const want = requested.trim().toLowerCase();
    return shops.includes(want) ? { shop: want } : { error: `This app is not installed on ${want}.` };
  }
  if (shops.length === 1) return { shop: shops[0] };
  if (shops.length === 0) return { error: "This app is not installed on any shop yet." };
  return { error: "This app is installed on several shops — pass ?shop=<name>.myshopify.com." };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const secret = process.env.COA_FEED_SECRET ?? "";
  if (!secret) return json({ error: "Product feed is not configured (COA_FEED_SECRET unset)." }, 503);
  if (!authorized(request, secret)) return json({ error: "Unauthorized" }, 401);

  const url = new URL(request.url);
  const { shop, error } = await resolveShop(url.searchParams.get("shop"));
  if (!shop) return json({ error }, 404);

  let admin;
  try {
    ({ admin } = await unauthenticated.admin(shop));
  } catch (err) {
    console.error(`[coa-feed] no usable session for ${shop}:`, err);
    return json({ error: "No usable Shopify session — open the app once in the Shopify admin." }, 409);
  }

  let response: Response;
  try {
    response = await admin.graphql(QUERY, {
      variables: { first: PAGE_SIZE, cursor: url.searchParams.get("cursor") || null },
    });
  } catch (err) {
    // The library throws on GraphQL errors (including THROTTLED); the caller retries.
    console.error(`[coa-feed] GraphQL request failed for ${shop}:`, err);
    return json({ error: "Shopify rejected or throttled the product query; try again shortly." }, 502, {
      "Retry-After": "5",
    });
  }
  const body = (await response.json()) as {
    data?: { productVariants: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: VariantNode[] } };
    errors?: unknown;
  };
  const conn = body.data?.productVariants;
  if (!conn) {
    console.error(`[coa-feed] GraphQL error for ${shop}:`, JSON.stringify(body.errors));
    return json({ error: "Shopify returned an error for the product query." }, 502);
  }

  // Only ACTIVE products published to the online store count; the search
  // filter above is an optimisation, this is the guarantee.
  const items = conn.nodes
    .filter((v) => v.product && v.product.status === "ACTIVE" && v.product.publishedAt)
    .map((v) => {
      const p = v.product!;
      return {
        external_id: `v${v.legacyResourceId}`,
        parent_external_id: String(p.legacyResourceId),
        name: p.title,
        variant_name: !v.title || v.title === "Default Title" ? null : v.title,
        sku: v.sku || null,
        permalink: p.onlineStoreUrl || (p.handle ? `https://${shop}/products/${p.handle}` : null),
        admin_url: `https://admin.shopify.com/store/${shop.replace(/\.myshopify\.com$/, "")}/products/${p.legacyResourceId}`,
      };
    });

  return json({
    shop,
    items,
    scanned: conn.nodes.length,
    next_cursor: conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null,
  });
};
