// Wire types for the COA Database's public API (frozen contract — see
// REBUILD-PROMPT.md §2). These mirror the JSON exactly (snake_case,
// nullable fields as documented) — nothing here should be "cleaned up,"
// that happens once, in view.server.ts.

export interface RawCoaPage {
  position?: number;
  image_url: string | null;
}

export interface RawCoa {
  id: string;
  lot_batch: string | null;
  analysis_date: string | null;
  lab: string | null;
  page_count: number;
  pages: RawCoaPage[];
  updated_at: string;
  // Nullable, and only populated per-entry by /search (which spans
  // products); /coas carries the query SKU/product name at the top level
  // instead.
  sku?: string | null;
  product_name?: string | null;
}

export interface RawCoasPayload {
  schema_version: number;
  brand: { name: string; slug: string };
  sku?: string;
  query?: string;
  product_name?: string | null;
  count: number;
  total: number;
  coas: RawCoa[];
}

export interface RawSkuIndexRow {
  sku: string;
}

export interface RawSkuIndexPayload {
  schema_version?: number;
  skus: RawSkuIndexRow[];
  truncated?: boolean;
}

export interface RawMePayload {
  schema_version: number;
  brand: { name: string; slug: string };
}
