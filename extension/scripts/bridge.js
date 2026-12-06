// Permission Guard - ISOLATED World Bridge (Phase 6 Hardened)
// Receives postMessage events from MAIN world, throttles floods, enriches
// with truncated live page context, and forwards to the background service worker.

(function () {
  "use strict";

  console.log("[PermissionGuard:ISOLATED] Loaded");

  const DEDUP_WINDOW_MS = 1500;
  const MAX_EVENTS_PER_PAGE = 100;

  let lastClick = null;
  let forwardedCount = 0;
  const recentEvents = new Map(); // `${api}|${initiatorUrl}` -> lastSentTimestamp

  // ── Click Tracking (capture phase) ─────────────────────────────────

  document.addEventListener(
    "click",
    (e) => {
      const el = e.target;
      if (!el || typeof el.getAttribute !== "function") return;
      const rawText = (el.innerText || el.getAttribute("aria-label") || "").trim();
      lastClick = {
        text: rawText.slice(0, 60),
        tag: el.tagName || "UNKNOWN",
        timestamp: Date.now()
      };
    },
    true
  );

  // ── Helpers ────────────────────────────────────────────────────────

  function getLastClickContext() {
    if (lastClick && Date.now() - lastClick.timestamp <= 5000) {
      return {
        text: String(lastClick.text || "").slice(0, 60),
        tag: lastClick.tag,
        msAgo: Date.now() - lastClick.timestamp
      };
    }
    return null;
  }

  function shouldThrottle(payload) {
    if (forwardedCount >= MAX_EVENTS_PER_PAGE) {
      return true;
    }

    const now = Date.now();
    const dedupKey = `${payload.api || "unknown"}|${payload.initiatorUrl || ""}`;
    const prevTs = recentEvents.get(dedupKey);

    if (prevTs !== undefined && now - prevTs < DEDUP_WINDOW_MS) {
      return true;
    }

    if (recentEvents.size > 200) {
      recentEvents.clear();
    }

    recentEvents.set(dedupKey, now);
    forwardedCount += 1;
    return false;
  }

  // ── Message Listener ───────────────────────────────────────────────

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;

    // Phase 1 keepalive ping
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

    // Phase 2+ permission events
    if (event.data?.source === "PERM_GUARD_EVENT") {
      const payload = event.data.payload;
      if (!payload) return;

      // Guard: skip if extension context was invalidated (no console.warn to keep error card clean)
      if (!chrome.runtime?.id) {
        return;
      }

      if (shouldThrottle(payload)) {
        return;
      }

      // Live DOM scrape at event time with strict truncation limits
      let context = {};
      try {
        const descMeta = document.querySelector('meta[name="description"]');
        const headingEls = document.querySelectorAll("h1, h2");
        const headings = [];
        for (let i = 0; i < headingEls.length && headings.length < 3; i++) {
          const txt = (headingEls[i].innerText || headingEls[i].textContent || "")
            .trim()
            .slice(0, 100);
          if (txt) headings.push(txt);
        }

        const rawDesc = descMeta
          ? (descMeta.getAttribute("content") || descMeta.content || "")
          : "";

        context = {
          title: String(document.title || "").trim().slice(0, 150),
          description: String(rawDesc).trim().slice(0, 300),
          headings: headings,
          lastClicked: getLastClickContext()
        };
      } catch (_) {
        // DOM may not be accessible on restricted/special pages
      }

      let enriched;
      try {
        enriched = Object.assign({}, payload, context);
      } catch (_) {
        enriched = Object.assign({}, payload);
      }

      try {
        chrome.runtime
          .sendMessage({ type: "PERM_GUARD_EVENT", data: enriched })
          .catch(() => {});
      } catch (_) {}
    }
  });

  // ── Passive Granted-Permission Snapshot (Site Hygiene) ──────────────

  async function reportGrantedPermissions() {
    let isTopFrame = false;
    try {
      isTopFrame = window.self === window.top;
    } catch (_) {
      isTopFrame = false;
    }
    if (!isTopFrame) return;

    const proto = window.location.protocol;
    if (proto !== "http:" && proto !== "https:") return;
    if (!navigator.permissions || typeof navigator.permissions.query !== "function") return;
    if (!chrome.runtime?.id) return;

    const permsToCheck = ["geolocation", "notifications", "camera", "microphone"];
    const grantedPermissions = [];

    for (const name of permsToCheck) {
      try {
        const status = await navigator.permissions.query({ name });
        if (status?.state === "granted") {
          grantedPermissions.push(name);
        }
      } catch (_) {
        // Unsupported permission name on this browser/origin — skip quietly
      }
    }

    if (grantedPermissions.length > 0 && chrome.runtime?.id) {
      try {
        chrome.runtime
          .sendMessage({
            type: "PERM_GUARD_GRANTED_SNAPSHOT",
            origin: window.location.origin,
            hostname: window.location.hostname,
            grantedPermissions
          })
          .catch(() => {});
      } catch (_) {}
    }
  }

  if (document.readyState === "complete") {
    setTimeout(reportGrantedPermissions, 150);
  } else {
    window.addEventListener("load", () => setTimeout(reportGrantedPermissions, 150), { once: true });
  }
})();
