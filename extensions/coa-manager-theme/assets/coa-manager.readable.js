/*
 * READABLE SOURCE — not the shipped asset. This file is not referenced by
 * either block's {% schema %} and is never loaded by a browser. It exists
 * because coa-manager.js (the actually-shipped file) is fully minified —
 * identifiers and all — to fit under Shopify's 10,000-byte
 * AssetSizeAppBlockJavaScript theme-check threshold (the unminified,
 * fully-commented version was ~18.6KB). Edit THIS file, then regenerate
 * coa-manager.js with:
 *   npx esbuild coa-manager.readable.js --minify --outfile=coa-manager.js
 * from extensions/coa-manager-theme/assets/.
 *
 * COA Manager storefront JS. Two independent jobs sharing one file because
 * both blocks share one Shopify theme-extension JS asset slot:
 *   1. The "COA Display" card — fetches /apps/coa-lookup/card as JSON and
 *      paints it, following variant changes (REBUILD-PROMPT.md §6, §7).
 *   2. The "COA Lookup" block — progressively enhances its plain GET form
 *      to fetch /apps/coa-lookup/search instead of navigating away.
 * Plus a shared <dialog> lightbox used by both (REBUILD-PROMPT.md §10).
 *
 * Ported from the WooCommerce reference plugin's
 * assets/js/coa-storefront.js — see that file's comments for the reasoning
 * behind the variant-following and lightbox designs; the same reasoning
 * applies here, translated to Shopify's DOM/event surface.
 */
(function () {
  "use strict";

  // Idempotent boot guard — Shopify's theme editor can re-run section
  // scripts on re-render; nothing below should attach twice.
  if (window.__coaManagerBooted) return;
  window.__coaManagerBooted = true;

  var DEBOUNCE_MS = 180;
  var POLL_MS = 500;

  function numeric(v) {
    var s = String(v == null ? "" : v).trim();
    return /^[0-9]{1,20}$/.test(s) ? parseInt(s, 10) : 0;
  }

  // ------------------------------------------------------------------------
  // Lightbox — <dialog> in the browser's top layer, so it renders above
  // every stacking context regardless of z-index or transform ancestors.
  // This is what makes the last five commits' z-index fight unnecessary.
  // ------------------------------------------------------------------------
  var Lightbox = (function () {
    var dialog = null;
    var img = null;
    var counter = null;
    var prevBtn = null;
    var nextBtn = null;
    var group = []; // [{u, a}] plain descriptors, never DOM elements
    var index = 0;
    var opener = null;

    function ensureDialog() {
      if (dialog) return dialog;
      dialog = document.createElement("dialog");
      dialog.className = "coa-lightbox";
      dialog.innerHTML =
        '<div class="coa-lightbox__bar">' +
        '<button type="button" data-coa-prev aria-label="Previous page">&lsaquo;</button>' +
        '<span data-coa-counter></span>' +
        '<button type="button" data-coa-close aria-label="Close">&times;</button>' +
        '<button type="button" data-coa-next aria-label="Next page">&rsaquo;</button>' +
        "</div>" +
        '<div class="coa-lightbox__body"><img alt=""></div>';
      document.body.appendChild(dialog);

      img = dialog.querySelector("img");
      counter = dialog.querySelector("[data-coa-counter]");
      prevBtn = dialog.querySelector("[data-coa-prev]");
      nextBtn = dialog.querySelector("[data-coa-next]");

      dialog.addEventListener("click", function (e) {
        if (e.target === dialog) {
          dialog.close(); // backdrop click
          return;
        }
        if (e.target.closest("[data-coa-close]")) dialog.close();
        else if (e.target.closest("[data-coa-prev]")) step(-1);
        else if (e.target.closest("[data-coa-next]")) step(1);
      });
      dialog.addEventListener("keydown", function (e) {
        if (e.key === "ArrowLeft") step(-1);
        else if (e.key === "ArrowRight") step(1);
      });
      dialog.addEventListener("close", function () {
        // The UA restores focus to the opener automatically, EXCEPT when a
        // variant change removed it from the document mid-view.
        if (opener && document.contains(opener)) {
          try {
            opener.focus();
          } catch (err) {
            /* ignore */
          }
        }
        group = [];
        index = 0;
        opener = null;
        if (img) {
          img.src = "";
          img.alt = "";
        }
      });

      return dialog;
    }

    function show() {
      var page = group[index];
      if (!page) return;
      img.src = page.u;
      img.alt = page.a || "";
      var multi = group.length > 1;
      prevBtn.hidden = !multi;
      nextBtn.hidden = !multi;
      counter.textContent = multi ? "Page " + (index + 1) + " of " + group.length : "";
      // Preload the next page for snappier stepping.
      var next = group[index + 1];
      if (next) {
        var preload = new Image();
        preload.src = next.u;
      }
    }

    function step(delta) {
      if (group.length < 2) return;
      index = (index + delta + group.length) % group.length;
      show();
    }

    function open(pages, startIndex, trigger, title) {
      if (!pages || !pages.length) return false;
      ensureDialog();
      group = pages;
      index = Math.max(0, Math.min(startIndex || 0, pages.length - 1));
      opener = trigger || null;
      dialog.setAttribute("aria-label", title || "Certificate of analysis");
      show();
      if (typeof dialog.showModal === "function") dialog.showModal();
      return true;
    }

    function close() {
      if (dialog && dialog.open) dialog.close();
    }

    return { open: open, close: close };
  })();

  function parsePagesAttr(el) {
    var raw = el.getAttribute("data-coa-pages");
    if (!raw) return [];
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    var out = [];
    for (var i = 0; i < parsed.length; i++) {
      var p = parsed[i];
      // The payload arrived via the DOM (a theme override could have
      // written it) — re-check the URL scheme before ever assigning it to
      // img.src.
      if (p && typeof p.u === "string" && /^https?:\/\//i.test(p.u)) {
        out.push({ u: p.u, a: typeof p.a === "string" ? p.a : "" });
      }
    }
    return out;
  }

  // One delegated listener for the whole document — triggers aren't
  // scoped to any one Section, the lookup page has no card at all, and
  // every repaint recreates triggers, so a body-level listener needs no
  // rebinding and can't leak.
  document.body.addEventListener("click", function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var trigger = e.target.closest("[data-coa-open]");
    if (!trigger) return;
    // No <dialog> support: let the href navigate as a plain page-1 link.
    if (typeof window.HTMLDialogElement === "undefined") return;
    var pages = parsePagesAttr(trigger);
    var opened = Lightbox.open(pages, 0, trigger, trigger.getAttribute("data-coa-title") || "");
    if (opened) e.preventDefault();
  });

  // ------------------------------------------------------------------------
  // COA Display card
  // ------------------------------------------------------------------------

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // The single render function for the card body — called on first load
  // and every subsequent variant change, so the two can never drift.
  function renderCardBody(data) {
    if (!data || data.state === "empty" || data.state === "prompt") return "";

    if (data.state === "error") {
      var retry = data.retryable
        ? '<p><button type="button" class="coa-storefront__retry" data-coa-retry>Try again</button></p>'
        : "";
      return '<p class="coa-storefront__error">' + escapeHtml(data.message || "Certificates could not be loaded right now.") + "</p>" + retry;
    }

    if (data.state !== "ok" || !data.latest) return "";

    var html = "";
    html += '<div class="coa-latest">' + renderFacts(data.latest) + renderTrigger(data.latest, "View Latest COA", "primary");
    if (data.latest.hasHiddenPages) {
      html += '<p class="coa-latest__note">' + escapeHtml(data.latest.hiddenPagesNote) + "</p>";
    }
    html += "</div>";

    if (data.archive && data.archive.length) {
      html += '<details class="coa-history"><summary class="coa-history__toggle"><span>View COA History (' + data.archive.length + ")</span></summary>";
      html += '<ul class="coa-history__list" role="list">';
      for (var i = 0; i < data.archive.length; i++) {
        var coa = data.archive[i];
        html +=
          '<li><div class="coa-row"><span class="coa-row__date">' +
          (coa.dateIso ? '<time datetime="' + escapeHtml(coa.dateIso) + '">' + escapeHtml(coa.dateDisplay) + "</time>" : "Not recorded") +
          '</span><span class="coa-row__lot">Lot: ' +
          (coa.lotText ? escapeHtml(coa.lotText) : "Not recorded") +
          "</span>" +
          (coa.hasImages ? renderTrigger(coa, "View", "link") : '<span class="coa-row__unavailable">Unavailable</span>') +
          "</div></li>";
      }
      html += "</ul></details>";
    }

    return html;
  }

  function renderFacts(coa) {
    return (
      '<dl class="coa-facts"><div class="coa-facts__cell"><dt class="coa-facts__label">Analyzed</dt><dd class="coa-facts__value">' +
      (coa.dateIso ? '<time datetime="' + escapeHtml(coa.dateIso) + '">' + escapeHtml(coa.dateDisplay) + "</time>" : "Not recorded") +
      '</dd></div><div class="coa-facts__cell"><dt class="coa-facts__label">Batch/Lot</dt><dd class="coa-facts__value">' +
      (coa.lotText ? escapeHtml(coa.lotText) : "Not recorded") +
      "</dd></div></dl>"
    );
  }

  function renderTrigger(coa, label, variant) {
    if (!coa.hasImages || !coa.pages || !coa.pages.length) {
      return '<p class="coa-latest__note">Document images are being processed and will appear here shortly.</p>';
    }
    var pages = [];
    for (var i = 0; i < coa.pages.length; i++) {
      pages.push({ u: coa.pages[i].imageUrl, a: "Page " + coa.pages[i].position + " of " + coa.pageCount });
    }
    var title = "Certificate of analysis" + (coa.lotText ? " — Lot " + coa.lotText : "");
    return (
      '<a class="coa-view coa-view--' +
      variant +
      '" href="' +
      escapeHtml(coa.pages[0].imageUrl) +
      '" target="_blank" rel="noopener noreferrer" data-coa-open data-coa-title="' +
      escapeHtml(title) +
      '" data-coa-pages="' +
      escapeHtml(JSON.stringify(pages)) +
      '">' +
      escapeHtml(label) +
      "</a>"
    );
  }

  function Section(el) {
    this.el = el;
    this.body = el.querySelector("[data-coa-body]");
    this.status = el.querySelector("[data-coa-status]");
    this.productId = numeric(el.getAttribute("data-coa-product-id"));
    this.primedVariantId = numeric(el.getAttribute("data-coa-variant-id"));
    this.currentVariantId = 0;
    this.seq = 0;
    this.controller = null;
    this.cache = new Map();
    this.failures = 0;
  }

  Section.prototype.reconcile = function () {
    var variantId = readVariantId(this);
    if (!variantId || variantId === this.currentVariantId) return;
    this.currentVariantId = variantId;
    this.request(variantId);
  };

  Section.prototype.request = debounceMethod(function (variantId) {
    var cached = this.cache.get(variantId);
    if (cached) {
      this.paint(cached);
      return;
    }
    this.fetch(variantId);
  });

  Section.prototype.fetch = function (variantId) {
    var self = this;
    if (this.controller) this.controller.abort();
    var controller = new AbortController();
    this.controller = controller;
    var mySeq = ++this.seq;

    var url = "/apps/coa-lookup/card?productId=" + encodeURIComponent(this.productId) + "&variantId=" + encodeURIComponent(variantId);
    fetch(url, { signal: controller.signal, credentials: "omit" })
      .then(function (res) {
        var type = (res.headers.get("content-type") || "").toLowerCase();
        if (!res.ok || type.indexOf("application/json") === -1) throw new Error("bad_response");
        return res.json();
      })
      .then(function (data) {
        if (mySeq !== self.seq) return; // superseded
        self.cache.set(variantId, data);
        self.failures = 0;
        self.paint(data);
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") return; // superseded, not a failure
        if (mySeq !== self.seq) return;
        self.failures++;
        self.paint({ state: "error", retryable: self.failures <= 3 });
      });
  };

  Section.prototype.paint = function (data) {
    // Always close the lightbox on repaint — leaving lot A's pages open
    // over a card now describing lot B is actively misleading.
    Lightbox.close();

    this.body.innerHTML = renderCardBody(data);
    var visible = data && (data.state === "ok" || data.state === "error");
    this.el.hidden = !visible;
    this.el.setAttribute("data-coa-state", (data && data.state) || "empty");

    // Status announcements go in a sibling node, never on the container
    // whose subtree just got replaced — aria-live on the container itself
    // would make a screen reader read the whole list aloud every time.
    if (this.status) {
      this.status.textContent = data && data.state === "ok" ? "Certificate updated." : "";
    }

    var retryBtn = this.body.querySelector("[data-coa-retry]");
    if (retryBtn) {
      var self = this;
      retryBtn.addEventListener("click", function () {
        self.cache.delete(self.currentVariantId);
        self.fetch(self.currentVariantId);
      });
    }
  };

  function debounceMethod(fn) {
    return function () {
      var self = this;
      var args = arguments;
      clearTimeout(self._debounceTimer);
      self._debounceTimer = setTimeout(function () {
        fn.apply(self, args);
      }, DEBOUNCE_MS);
    };
  }

  // --- Variant reading (REBUILD-PROMPT.md §7) -----------------------------

  function fromForm(section) {
    var scope =
      section.el.closest("product-info, .product, [id^='MainProduct'], .shopify-section") ||
      document.querySelector("#MainProduct, main") ||
      document;
    var input = scope.querySelector("form[action*='/cart/add'] [name='id']:not([disabled])");
    return input ? numeric(input.value) : 0;
  }

  function fromUrl() {
    try {
      var params = new URLSearchParams(window.location.search);
      return numeric(params.get("variant"));
    } catch (e) {
      return 0;
    }
  }

  function fromAnalytics() {
    try {
      var meta = window.ShopifyAnalytics && window.ShopifyAnalytics.meta;
      return numeric(meta && meta.selectedVariantId);
    } catch (e) {
      return 0;
    }
  }

  function readVariantId(section) {
    return fromForm(section) || fromUrl() || fromAnalytics() || section.primedVariantId;
  }

  // --- Global reconcile wiring ---------------------------------------------

  var sections = [];

  function reconcileAll() {
    for (var i = 0; i < sections.length; i++) sections[i].reconcile();
  }

  function bindVariantSignals() {
    var eventNames = ["variant:change", "variantChange", "variant_change", "product:variant-change"];
    eventNames.forEach(function (name) {
      document.addEventListener(name, reconcileAll, true);
      window.addEventListener(name, reconcileAll, true);
    });

    document.addEventListener(
      "change",
      function (e) {
        if (e.target.closest && e.target.closest("form[action*='/cart/add'], variant-selects, variant-radios")) {
          reconcileAll();
        }
      },
      true,
    );

    window.addEventListener("popstate", reconcileAll);

    ["pushState", "replaceState"].forEach(function (method) {
      var original = history[method];
      history[method] = function () {
        var result = original.apply(this, arguments);
        reconcileAll();
        return result;
      };
    });

    if (window.navigation && typeof window.navigation.addEventListener === "function") {
      window.navigation.addEventListener("navigate", reconcileAll);
    }

    // The Section Rendering API replaces DOM wholesale — a MutationObserver
    // is the only signal that survives that.
    new MutationObserver(reconcileAll).observe(document.body, { childList: true, subtree: true });

    // Events are a latency optimisation, not a correctness requirement —
    // this unconditional poll is the actual guarantee. Cheap: a
    // querySelector and an integer compare when nothing changed.
    setInterval(function () {
      if (document.visibilityState === "hidden") return;
      reconcileAll();
    }, POLL_MS);
  }

  // ------------------------------------------------------------------------
  // COA Lookup — progressive enhancement over the plain GET form
  // ------------------------------------------------------------------------

  function bindLookupForms() {
    var forms = document.querySelectorAll("[data-coa-lookup-form]");
    forms.forEach(function (form) {
      form.addEventListener("submit", function (e) {
        if (typeof window.fetch !== "function") return; // let it navigate
        e.preventDefault();
        var container = form.closest("[data-coa-lookup]");
        var results = container && container.querySelector("[data-coa-lookup-results]");
        if (!results) return;

        var query = new FormData(form).get("q") || "";
        var url = "/apps/coa-lookup/search?ajax=1&q=" + encodeURIComponent(query);
        results.setAttribute("aria-busy", "true");

        fetch(url, { credentials: "omit" })
          .then(function (res) {
            return res.text();
          })
          .then(function (html) {
            // The response is our own server-rendered, already-escaped
            // markup — never raw upstream strings — so inserting it via a
            // <template> is safe and keeps listeners on the rest of the
            // page intact.
            var template = document.createElement("template");
            template.innerHTML = html;
            results.replaceChildren(template.content);
            results.removeAttribute("aria-busy");
            try {
              var url2 = new URL(window.location.href);
              url2.searchParams.set("q", query);
              history.replaceState(null, "", url2.toString());
            } catch (err) {
              /* not critical */
            }
          })
          .catch(function () {
            results.removeAttribute("aria-busy");
          });
      });
    });
  }

  // --- Boot -----------------------------------------------------------------

  function boot() {
    document.querySelectorAll("[data-coa-display]").forEach(function (el) {
      sections.push(new Section(el));
    });
    if (sections.length) {
      bindVariantSignals();
      reconcileAll();
    }
    bindLookupForms();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
