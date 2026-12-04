// Permission Guard - ISOLATED World Bridge (Phase 2)
// Receives postMessage events from MAIN world, enriches them with page
// context and click tracking, and forwards to the background service worker.

(function () {
  "use strict";

  console.log("[PermissionGuard:ISOLATED] Loaded");

  // ── Click Tracking (capture phase) ─────────────────────────────────

  let lastClick = null;

  document.addEventListener(
    "click",
    (e) => {
      const el = e.target;
      const rawText = (el.innerText || el.getAttribute("aria-label") || "").trim();
      lastClick = {
        text: rawText.slice(0, 60),
        tag: el.tagName || "UNKNOWN",
        timestamp: Date.now()
      };
    },
    true // capture phase
  );

  // ── Page Context Helpers ───────────────────────────────────────────

  function getPageContext() {
    const descMeta = document.querySelector('meta[name="description"]');
    const headingEls = document.querySelectorAll("h1, h2");
    const headings = [];
    for (let i = 0; i < headingEls.length && headings.length < 3; i++) {
      const txt = (headingEls[i].textContent || "").trim().slice(0, 100);
      if (txt) headings.push(txt);
    }

    let lastClickInfo = null;
    if (lastClick && Date.now() - lastClick.timestamp <= 5000) {
      lastClickInfo = {
        text: lastClick.text,
        tag: lastClick.tag,
        msAgo: Date.now() - lastClick.timestamp
      };
    }

    return {
      title: document.title || "",
      description: descMeta ? (descMeta.content || "") : "",
      headings: headings,
      lastClicked: lastClickInfo
    };
  }

  // ── Message Listener ───────────────────────────────────────────────

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;

    // Phase 1 keepalive ping — forward as before
    if (event.data?.source === "PERM_GUARD_PING") {
      if (!chrome.runtime?.id) return;
      try {
        chrome.runtime
          .sendMessage({
            type: "PERM_GUARD_PING",
            url: event.data.url,
            timestamp: Date.now()
          })
          .catch(() => {});
      } catch (_) {}
      return;
    }

    // Phase 2 permission events
    if (event.data?.source === "PERM_GUARD_EVENT") {
      const payload = event.data.payload;
      if (!payload) return;

      // Guard: skip if the extension context was invalidated (e.g. after reload)
      if (!chrome.runtime?.id) return;

      let context = {};
      try {
        context = getPageContext();
      } catch (ctxErr) {
        // DOM may not be accessible on special pages (chrome://, about:, etc.)
        console.warn("[PermissionGuard:ISOLATED] getPageContext failed:", ctxErr);
      }

      let enriched;
      try {
        enriched = Object.assign({}, payload, context);
      } catch (assignErr) {
        // Fallback: send the raw payload without context enrichment
        enriched = Object.assign({}, payload);
      }

      try {
        chrome.runtime
          .sendMessage({ type: "PERM_GUARD_EVENT", data: enriched })
          .catch(() => {
            // Ignore transient errors (service worker not ready, port closed, etc.)
          });
      } catch (_) {
        // Extension context may have been synchronously invalidated.
      }
    }
  });
})();
