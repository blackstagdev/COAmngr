// Hourly, process-local index of "does this SKU have any certificates at
// all," ported from includes/api/class-sku-index.php. Used purely as a
// negative filter to skip a full /coas round trip for the long tail of
// products with no certificates — never used to positively confirm one
// exists.

import * as client from "./client.server";

let map: Map<string, true> | null = null;
let truncated = false;
let available = false;
let loadedAt = 0;
const RELOAD_MS = 60 * 60 * 1000;

function fold(value: string): string {
  return value.trim().toLowerCase();
}

async function load(): Promise<void> {
  if (map !== null && Date.now() - loadedAt < RELOAD_MS) return;
  const result = await client.skuIndex();
  if (result.status !== client.STATUS_OK || !result.payload) {
    available = false;
    map = new Map();
    loadedAt = Date.now();
    return;
  }
  const next = new Map<string, true>();
  for (const row of result.payload.skus ?? []) {
    if (row && typeof row.sku === "string" && row.sku.trim()) {
      next.set(fold(row.sku), true);
    }
  }
  map = next;
  truncated = Boolean(result.payload.truncated);
  available = true;
  loadedAt = Date.now();
}

export async function hasCoas(sku: string): Promise<boolean> {
  const trimmed = sku.trim();
  if (!trimmed) return false;
  await load();
  // Cannot rule it out, so do not: an unavailable or truncated index must
  // never be used to hide a product that might actually have certificates.
  if (!available || truncated) return true;
  return map?.has(fold(trimmed)) ?? true;
}

export async function isAuthoritative(): Promise<boolean> {
  await load();
  return available && !truncated;
}

export function reset(): void {
  map = null;
  truncated = false;
  available = false;
  loadedAt = 0;
}
