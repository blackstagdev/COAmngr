// App proxy route: /apps/coa-lookup/search → /api/search (see [app_proxy] in
// shopify.app.toml). Always returns rendered markup (never JSON) via
// `Content-Type: application/liquid`, so the "COA Lookup" block works with
// no JavaScript (REBUILD-PROMPT.md §5, §6, §9):
//
//   - A plain GET form submit navigates the browser here directly. No
//     `?ajax=1` param, no `{% layout none %}` — Shopify wraps this in the
//     theme's normal layout, so it reads as a real page (header/footer and
//     all), just not the same URL the visitor started on. That's an honest
//     adaptation, not true same-page parity: Liquid cannot call this app's
//     API, so there is no way to re-render results in place without JS.
//   - The JS-enhanced path calls the same route with `?ajax=1` and gets
//     back `{% layout none %}` + only the results fragment, which it
//     inserts into the existing results container. One render function
//     (renderResultsFragment) is shared by both paths.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import * as client from "../lib/coa/client.server";
import * as view from "../lib/coa/view.server";
import * as requestGuard from "../lib/coa/request-guard.server";
import { escapeHtml, escapeAttr, jsonForAttr } from "../lib/coa/html.server";
import type { CoaView } from "../lib/coa/view.server";

function pageDescriptors(coa: CoaView): Array<{ u: string; a: string }> {
  return coa.pages.map((p) => ({ u: p.imageUrl, a: `Page ${p.position} of ${coa.pageCount}` }));
}

function renderResultRow(coa: CoaView): string {
  const title = coa.productName || (coa.lotText ? `Lot ${coa.lotText}` : "Certificate");
  const facts = `
    <dl class="coa-facts">
      <div class="coa-facts__cell">
        <dt class="coa-facts__label">Analyzed</dt>
        <dd class="coa-facts__value">${coa.dateIso ? `<time datetime="${escapeAttr(coa.dateIso)}">${escapeHtml(coa.dateDisplay)}</time>` : "Not recorded"}</dd>
      </div>
      <div class="coa-facts__cell">
        <dt class="coa-facts__label">Batch/Lot</dt>
        <dd class="coa-facts__value">${coa.lotText ? escapeHtml(coa.lotText) : "Not recorded"}</dd>
      </div>
    </dl>`;
  const action = coa.hasImages
    ? `<a class="coa-view coa-view--link" href="${escapeAttr(coa.pages[0].imageUrl)}" target="_blank" rel="noopener noreferrer" data-coa-open data-coa-title="${escapeAttr(`Certificate of analysis — ${title}`)}" data-coa-pages="${jsonForAttr(pageDescriptors(coa))}">View COA<span class="screen-reader-text"> (opens in a dialog)</span></a>`
    : `<p class="coa-result__note">Document images are being processed and will appear here shortly.</p>`;

  return `
    <article class="coa-result">
      <h3 class="coa-result__title">${escapeHtml(title)}</h3>
      ${facts}
      ${action}
    </article>`;
}

interface ResultsState {
  status: "idle" | "short" | "busy" | "error" | "none" | "results";
  query: string;
  coas?: CoaView[];
  total?: number;
}

const MESSAGES: Record<string, string> = {
  short: "Please enter at least 2 characters.",
  busy: "Too many searches at once right now. Please try again in a moment.",
  error: "Search is temporarily unavailable. Please try again shortly.",
  none: "No certificates match that lot number or product name.",
};

function renderResultsFragment(state: ResultsState): string {
  if (state.status === "idle") return "";
  if (state.status === "results" && state.coas?.length) {
    const shown = state.coas.length;
    const total = state.total ?? shown;
    const heading = `<h3 class="coa-lookup__count">${shown} certificate${shown === 1 ? "" : "s"} for &ldquo;${escapeHtml(state.query)}&rdquo;</h3>`;
    const truncationNote =
      total > shown
        ? `<p class="coa-lookup__note">Showing the ${shown} most recent of ${total} matches. Try a more specific lot number.</p>`
        : "";
    const rows = state.coas.map((coa) => `<li class="coa-lookup__item">${renderResultRow(coa)}</li>`).join("");
    return `${heading}${truncationNote}<ul class="coa-lookup__list" role="list">${rows}</ul>`;
  }
  const message = MESSAGES[state.status] ?? MESSAGES.error;
  return `<p class="coa-lookup__message coa-lookup__message--${state.status}">${escapeHtml(message)}</p>`;
}

function renderForm(query: string): string {
  return `
    <form class="coa-lookup__form" method="get" action="/apps/coa-lookup/search" role="search">
      <label class="coa-lookup__label" for="coa-lookup-input">Search by lot number or product name</label>
      <div class="coa-lookup__controls">
        <input class="coa-lookup__input" type="search" id="coa-lookup-input" name="q" value="${escapeAttr(query)}"
               minlength="2" autocomplete="off" spellcheck="false" placeholder="e.g. 2X+15N071525">
        <button class="coa-lookup__submit" type="submit">Search</button>
      </div>
      <p class="coa-lookup__hint">The lot number is printed on the product label.</p>
    </form>`;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.public.appProxy(request);
  const url = new URL(request.url);
  const query = (url.searchParams.get("q") ?? "").trim();
  const isAjax = url.searchParams.get("ajax") === "1";

  let state: ResultsState;

  if (!session) {
    state = { status: "error", query };
  } else if (!query) {
    state = { status: "idle", query };
  } else if (query.length < 2) {
    state = { status: "short", query };
  } else if (!client.isFreshSearch(query) && !requestGuard.allowMiss(session.shop)) {
    state = { status: "busy", query };
  } else {
    const result = await client.search(query);
    if (result.status === client.STATUS_ERROR) {
      state = { status: "error", query };
    } else if (result.status === client.STATUS_EMPTY || !result.payload) {
      state = { status: query.length < 2 ? "short" : "none", query };
    } else {
      const { coas, total } = view.searchResultsFromPayload(result.payload);
      state = coas.length ? { status: "results", query, coas, total } : { status: "none", query };
    }
  }

  const resultsHtml = `<div class="coa-lookup__results" role="region" aria-live="polite">${renderResultsFragment(state)}</div>`;
  const body = isAjax ? resultsHtml : `<div class="coa-lookup">${renderForm(query)}${resultsHtml}</div>`;
  const liquid = isAjax ? `{% layout none %}\n${body}` : body;

  return new Response(liquid, {
    status: 200,
    headers: {
      "Content-Type": "application/liquid",
      // Safe to cache publicly — this route never reads
      // logged_in_customer_id or any other per-customer state.
      "Cache-Control": "public, max-age=300",
    },
  });
};
