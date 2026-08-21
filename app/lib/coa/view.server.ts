// Payload → view model. Every defensive decision from the API contract
// lives here, ported from the WooCommerce reference plugin's
// includes/data/class-repository.php + class-coa.php (REBUILD-PROMPT.md §2,
// §5). This is the only place that null-checks the upstream fields —
// nothing downstream (routes, Liquid, JS) should ever need to.
//
// The view model deliberately never carries the resolved SKU: it is a
// server-side detail and must not reach the JSON sent to the browser.

import type { RawCoa, RawCoasPayload } from "./types.server";

const SUPPORTED_SCHEMA_VERSION = 1;

export type SectionState = "ok" | "empty" | "error" | "prompt";

export interface CoaPageView {
  position: number;
  imageUrl: string;
}

export interface CoaView {
  id: string;
  lotText: string;
  dateIso: string;
  dateDisplay: string;
  lab: string;
  pages: CoaPageView[];
  pageCount: number;
  hasImages: boolean;
  isPinned: boolean;
  hasHiddenPages: boolean;
  hiddenPagesNote: string;
  /** Only meaningful on /search results, which span products; '' otherwise. */
  productName: string;
  updatedAt: string;
}

export interface SectionView {
  state: SectionState;
  message: string;
  retryable: boolean;
  productName: string;
  brandName: string;
  latest: CoaView | null;
  archive: CoaView[];
  /** Matching total upstream — CAN exceed archive.length + (latest?1:0). */
  total: number;
}

const MESSAGES = {
  empty: "No Certificate of Analysis has been published for this product yet.",
  error: "Certificates could not be loaded right now.",
  prompt: "Choose an option above to see its Certificate of Analysis.",
  unsupportedSchema: "Certificates are temporarily unavailable.",
};

function text(value: string | null | undefined): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

// Anchor at local noon so no timezone offset can ever shift the *displayed*
// day — midnight ± offset can roll to the previous/next calendar date, noon
// never does for any real-world UTC offset.
function buildDate(isoDate: string): { iso: string; display: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return { iso: "", display: "" };
  const [, y, m, d] = match;
  const noon = new Date(Number(y), Number(m) - 1, Number(d), 12, 0, 0);
  if (Number.isNaN(noon.getTime())) return { iso: "", display: "" };
  const display = noon.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
  return { iso: `${y}-${m}-${d}`, display };
}

function buildPages(raw: RawCoa): CoaPageView[] {
  const pages: CoaPageView[] = [];
  let position = 1;
  for (const page of raw.pages ?? []) {
    const url = text(page?.image_url);
    if (!url || !/^https?:\/\//i.test(url)) continue;
    pages.push({ position: position++, imageUrl: url });
  }
  return pages;
}

function coaFromEntry(raw: RawCoa, pinnedId: string): CoaView | null {
  const id = text(raw.id);
  if (!id) return null;

  const { iso, display } = buildDate(text(raw.analysis_date));
  const pages = buildPages(raw);
  const reportedCount = Number(raw.page_count) || 0;
  // Floored at what we can actually render — never below the renderable
  // count, since the reported number can exceed it (a page's image_url can
  // be null and gets dropped).
  const pageCount = Math.max(reportedCount, pages.length);
  const hasHiddenPages = pageCount > pages.length;
  const missing = Math.max(0, pageCount - pages.length);

  return {
    id,
    lotText: text(raw.lot_batch),
    dateIso: iso,
    dateDisplay: display,
    lab: text(raw.lab),
    pages,
    pageCount,
    hasImages: pages.length > 0,
    isPinned: pinnedId !== "" && id === pinnedId,
    hasHiddenPages,
    hiddenPagesNote: hasHiddenPages
      ? `${missing} further page${missing === 1 ? "" : "s"} ${missing === 1 ? "is" : "are"} still being processed.`
      : "",
    productName: text(raw.product_name),
    updatedAt: text(raw.updated_at),
  };
}

// Splice the pinned entry to the front, preserving everyone else's relative
// (API-supplied, already date-sorted) order — a float, never a re-sort. A
// pin matching nothing (deleted COA, or pushed past the limit window) has
// no effect — never an error.
function floatPinned(raw: RawCoa[], pinnedId: string): RawCoa[] {
  if (!pinnedId) return raw;
  const index = raw.findIndex((entry) => text(entry.id) === pinnedId);
  if (index <= 0) return raw;
  const copy = raw.slice();
  const [pinned] = copy.splice(index, 1);
  copy.unshift(pinned);
  return copy;
}

export function emptySection(productName = "", brandName = ""): SectionView {
  return {
    state: "empty",
    message: MESSAGES.empty,
    retryable: false,
    productName,
    brandName,
    latest: null,
    archive: [],
    total: 0,
  };
}

export function errorSection(retryable: boolean, productName = "", brandName = ""): SectionView {
  return {
    state: "error",
    message: MESSAGES.error,
    retryable,
    productName,
    brandName,
    latest: null,
    archive: [],
    total: 0,
  };
}

// Shopify always resolves a default variation (there is no WooCommerce
// "variable product, no selection made yet" state), so this is used only
// while the storefront JS hasn't yet learned which variant is selected.
export function promptSection(): SectionView {
  return {
    state: "prompt",
    message: MESSAGES.prompt,
    retryable: false,
    productName: "",
    brandName: "",
    latest: null,
    archive: [],
    total: 0,
  };
}

export interface SearchResults {
  coas: CoaView[];
  total: number;
}

// /search spans products, so unlike sectionFromPayload there's no
// latest/archive split — every match is returned flat, each carrying its
// own productName. No pin concept applies here.
export function searchResultsFromPayload(payload: RawCoasPayload): SearchResults {
  if (typeof payload.schema_version === "number" && payload.schema_version > SUPPORTED_SCHEMA_VERSION) {
    return { coas: [], total: 0 };
  }
  const raw = payload.coas ?? [];
  const total = typeof payload.total === "number" ? payload.total : raw.length;
  const coas = raw.map((entry) => coaFromEntry(entry, "")).filter((coa): coa is CoaView => coa !== null);
  return { coas, total };
}

export function sectionFromPayload(payload: RawCoasPayload, pinnedId: string): SectionView {
  // Fail closed and quiet on a schema version we don't understand — never
  // half-render a payload shaped in a way we don't recognize.
  if (typeof payload.schema_version === "number" && payload.schema_version > SUPPORTED_SCHEMA_VERSION) {
    return { ...emptySection(), message: MESSAGES.unsupportedSchema };
  }

  const productName = text(payload.product_name);
  const brandName = text(payload.brand?.name);
  const raw = payload.coas ?? [];
  const total = typeof payload.total === "number" ? payload.total : raw.length;

  if (!raw.length) return emptySection(productName, brandName);

  const ordered = floatPinned(raw, pinnedId);
  const coas = ordered
    .map((entry) => coaFromEntry(entry, pinnedId))
    .filter((coa): coa is CoaView => coa !== null);

  if (!coas.length) return emptySection(productName, brandName);

  const [latest, ...archive] = coas;
  return {
    state: "ok",
    message: "",
    retryable: false,
    productName,
    brandName,
    latest,
    archive,
    total,
  };
}
