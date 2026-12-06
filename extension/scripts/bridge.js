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

  // ── Passive Granted-Permission & Login-State Snapshot (Site Hygiene) ──

  const LOGOUT_TEXT_RE = /^(?:log\s*out|sign\s*out|logout|signout)$/i;
  const LOGOUT_HREF_RE = /\/(?:logout|signout|log-out|sign-out)(?:[/?#]|$)/i;
  const ACCOUNT_ARIA_RE = /^(?:account|user\s*profile|profile)$|\b(?:account menu|user menu|profile menu|my account|signed in as|account settings)\b/i;
  const AUTH_URL_RE = /^(?:account|accounts|login|signin|auth|sso)\.|\/(?:login|signin|sign-in|log-in|oauth|authorize)(?:[/?#]|$)/i;
  const STORAGE_IGNORE_PREFIX_RE = /^(?:_ga|_gid|mp_|ajs_|amplitude|mixpanel|intercom|hubspot|sentry|debug|theme|lang|locale|i18next|csrf|xsrf|cookie|consent|optanon)/i;
  const STORAGE_AUTH_KEY_RE = /^(?:auth|logged_?in|access_?token|id_?token|refresh_?token|auth_?token|user_?session|session_?token|jwt)$|(?:access|id|refresh|auth|session)token|firebase:authUser|supabase\.auth\.token|auth0spajs|cognitoIdentityServiceProvider|oidc\.user/i;

  function isTopHttpFrame() {
    try {
      if (window.self !== window.top) return false;
    } catch (_) {
      return false;
    }
    const proto = window.location.protocol;
    return proto === "http:" || proto === "https:";
  }

  function hasStorageAuthKeys(storageObj) {
    try {
      if (!storageObj) return false;
      const len = Math.min(storageObj.length || 0, 120);
      for (let i = 0; i < len; i++) {
        const key = storageObj.key(i);
        if (!key || STORAGE_IGNORE_PREFIX_RE.test(key)) continue;
        if (STORAGE_AUTH_KEY_RE.test(key)) return true;
      }
    } catch (_) {}
    return false;
  }

  function collectLoginSignals() {
    let hasPasswordField = false;
    let hasLogoutControl = false;
    let hasAccountUi = false;

    try {
      hasPasswordField = Boolean(document.querySelector('input[type="password"]'));
    } catch (_) {}

    try {
      const candidates = document.querySelectorAll('a, button, [role="menuitem"], [role="button"]');
      const limit = Math.min(candidates.length, 250);
      for (let i = 0; i < limit; i++) {
        const el = candidates[i];
        const aria = (el.getAttribute("aria-label") || "").trim();
        const text = (el.innerText || el.textContent || "").trim().slice(0, 40);
        const href = el.getAttribute("href") || "";

        if (LOGOUT_TEXT_RE.test(text) || LOGOUT_TEXT_RE.test(aria) || LOGOUT_HREF_RE.test(href)) {
          hasLogoutControl = true;
          break;
        }
        if (aria && ACCOUNT_ARIA_RE.test(aria)) {
          hasAccountUi = true;
        }
      }
    } catch (_) {}

    const hostAndPath = `${window.location.hostname}${window.location.pathname}`;
    const isAuthPage = AUTH_URL_RE.test(hostAndPath);
    const hasStorageAuthKey =
      hasStorageAuthKeys(window.localStorage) || hasStorageAuthKeys(window.sessionStorage);

    return {
      hasPasswordField,
      isAuthPage,
      hasLogoutControl,
      hasAccountUi,
      hasStorageAuthKey
    };
  }

  function notifyLoginAttempt() {
    if (!isTopHttpFrame() || !chrome.runtime?.id) return;
    try {
      chrome.runtime
        .sendMessage({
          type: "PERM_GUARD_LOGIN_ATTEMPT",
          origin: window.location.origin,
          hostname: window.location.hostname,
          url: window.location.href
        })
        .catch(() => {});
    } catch (_) {}
  }

  // Detect explicit password form submissions (without ever reading password values)
  document.addEventListener(
    "submit",
    (e) => {
      const form = e.target;
      if (!form || typeof form.querySelector !== "function") return;
      if (form.querySelector('input[type="password"]')) {
        notifyLoginAttempt();
      }
    },
    true
  );

  document.addEventListener(
    "click",
    (e) => {
      const target = e.target;
      if (!target || typeof target.closest !== "function") return;
      const btn = target.closest('button, input[type="submit"], [role="button"]');
      if (!btn) return;
      const form = btn.closest("form");
      const pw = form ? form.querySelector('input[type="password"]') : document.querySelector('input[type="password"]');
      if (pw && typeof pw.value === "string" && pw.value.length > 0) {
        notifyLoginAttempt();
      }
    },
    true
  );

  let hygieneRetryScheduled = false;

  async function reportGrantedPermissions({ allowFollowUp = true } = {}) {
    if (!isTopHttpFrame() || !chrome.runtime?.id) return null;

    const grantedPermissions = [];
    if (navigator.permissions && typeof navigator.permissions.query === "function") {
      const permsToCheck = ["geolocation", "notifications", "camera", "microphone"];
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
    }

    const loginSignals = collectLoginSignals();

    let result = null;
    if (chrome.runtime?.id) {
      try {
        result = await chrome.runtime
          .sendMessage({
            type: "PERM_GUARD_GRANTED_SNAPSHOT",
            origin: window.location.origin,
            hostname: window.location.hostname,
            url: window.location.href,
            grantedPermissions,
            loginSignals
          })
          .catch(() => null);
      } catch (_) {}
    }

    // Re-check once after SPA hydration if initial check found nothing yet
    if (allowFollowUp && !hygieneRetryScheduled && !result?.entry) {
      hygieneRetryScheduled = true;
      setTimeout(() => {
        reportGrantedPermissions({ allowFollowUp: false });
      }, 1800);
    }

    return result;
  }

  chrome.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
    if (message?.type === "PERM_GUARD_REQUEST_HYGIENE_SNAPSHOT") {
      reportGrantedPermissions({ allowFollowUp: false })
        .then((res) => sendResponse({ ok: true, res }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    return false;
  });

  if (document.readyState === "complete") {
    setTimeout(() => reportGrantedPermissions(), 150);
  } else {
    window.addEventListener("load", () => setTimeout(() => reportGrantedPermissions(), 150), { once: true });
  }
})();
