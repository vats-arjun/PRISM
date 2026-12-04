/**
 * terms-content.js
 * ISOLATED world content script (top-level frame only) that discovers
 * Terms & Conditions / Privacy Policy text and links, supports same-origin
 * HTML fetching, and renders an isolated bottom-right Shadow DOM Terms Card
 * (non-overlapping with Permission Guard's top-right warning banner).
 */

(() => {
  "use strict";

  const TERMS_HOST_ID = "permguard-terms-overlay-host";

  const POLICY_LINK_KEYWORDS = [
    { type: "privacy", regex: /\b(privacy\s*(policy|notice|statement)?|your privacy|data\s*(policy|protection))\b/i, priority: 3 },
    { type: "terms", regex: /\b(terms\s*(of\s*(service|use)|&\s*conditions|and\s*conditions)?|user agreement|tos)\b/i, priority: 2 },
    { type: "cookies", regex: /\b(cookie\s*(policy|notice))\b/i, priority: 1 }
  ];

  const INLINE_SELECTORS = [
    "[data-scopeguard-policy]",
    ".terms-content",
    ".privacy-policy",
    ".legal-text",
    "#terms",
    "#privacy",
    '[role="dialog"]',
    "main",
    "article"
  ];

  const LEGAL_DENSITY_TERMS = [
    /\bcollect(?:s|ed|ing)?\b/i,
    /\bshare(?:s|d|ing)?\b/i,
    /\bthird[- ]part(?:y|ies)\b/i,
    /\bretain(?:s|ed)?\b|\bretention\b/i,
    /\bcookies?\b/i,
    /\bpersonal\s+(?:data|information)\b/i,
    /\blocation\b|\bgeolocation\b/i,
    /\badvertis(?:ing|ers?|ements?)\b/i,
    /\btrack(?:ing|ed)?\b/i,
    /\bdisclos(?:e|ed|ing)\b/i,
    /\bdelet(?:e|ion)\b|\bterminat(?:e|ion)\b/i
  ];

  function looksLikeActualPolicyText(text, hasExplicitMarker = false) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return false;
    if (hasExplicitMarker && clean.length >= 40) return true;
    if (clean.length < 260) return false;

    let hits = 0;
    for (const rx of LEGAL_DENSITY_TERMS) {
      if (rx.test(clean)) hits += 1;
    }
    return hits >= 3;
  }

  function getSiteContext() {
    const meta = document.querySelector('meta[name="description"], meta[property="og:description"]');
    const h1 = document.querySelector("h1");
    return {
      url: window.location.href,
      origin: window.location.origin,
      hostname: window.location.hostname,
      title: (document.title || "").trim().slice(0, 150),
      description: (meta?.getAttribute("content") || "").trim().slice(0, 300),
      heading: (h1?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 150)
    };
  }

  function scanPageForPolicy() {
    const titleAndUrl = `${document.title || ""} ${window.location.href}`;
    const isPolicyPage = /\b(privacy|terms|conditions|legal|policy|tos)\b/i.test(titleAndUrl);

    let inlineText = "";
    for (const selector of INLINE_SELECTORS) {
      const el = document.querySelector(selector);
      if (!el) continue;
      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      const hasExplicitMarker = selector === "[data-scopeguard-policy]";
      if (looksLikeActualPolicyText(text, hasExplicitMarker)) {
        inlineText = (el.innerText || el.textContent || "").trim();
        break;
      }
    }

    if (!inlineText && isPolicyPage && document.body) {
      const bodyText = (document.body.innerText || document.body.textContent || "").trim();
      if (looksLikeActualPolicyText(bodyText, false)) {
        inlineText = bodyText;
      }
    }

    const links = Array.from(document.querySelectorAll("a[href]"));
    const policyLinks = [];
    const seen = new Set();

    for (const anchor of links) {
      const label = (anchor.textContent || anchor.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      const rawHref = anchor.getAttribute("href") || "";
      if (!rawHref || rawHref.startsWith("javascript:") || rawHref === "#") continue;

      let resolvedUrl = rawHref;
      try {
        resolvedUrl = new URL(rawHref, window.location.href).href;
      } catch {
        continue;
      }

      if (resolvedUrl === window.location.href) continue;

      const match = POLICY_LINK_KEYWORDS.find((kw) => kw.regex.test(label) || kw.regex.test(rawHref));
      if (!match || seen.has(resolvedUrl)) continue;
      seen.add(resolvedUrl);

      const nearForm = Boolean(anchor.closest('form, [role="dialog"], .signup, .login, .auth, .consent'));
      policyLinks.push({
        url: resolvedUrl,
        label: label || match.type,
        type: match.type,
        nearForm,
        priority: match.priority + (nearForm ? 3 : 0)
      });
    }

    policyLinks.sort((a, b) => b.priority - a.priority);

    return {
      siteContext: getSiteContext(),
      inlineText,
      isPolicyPage,
      policyLinks: policyLinks.slice(0, 6)
    };
  }

  async function fetchSameOriginHtml(url) {
    const resp = await fetch(url, { credentials: "include", redirect: "follow" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.text();
  }

  async function showOnPageModal(resultPayload, onContinueCallback) {
    if (!chrome.runtime?.id) return;

    const existing = document.getElementById(TERMS_HOST_ID);
    if (existing) existing.remove();

    // Positioned at bottom-right so it never overlaps Permission Guard's top-right banner
    const host = document.createElement("div");
    host.id = TERMS_HOST_ID;
    host.style.position = "fixed";
    host.style.bottom = "16px";
    host.style.right = "16px";
    host.style.zIndex = "2147483646";
    host.style.pointerEvents = "none";
    host.style.maxWidth = "min(400px, calc(100vw - 32px))";

    const shadow = host.attachShadow({ mode: "open" });
    const cssUrl = chrome.runtime.getURL("terms-analyzer/termsCard.css");
    const cardUrl = chrome.runtime.getURL("terms-analyzer/termsCard.js");

    const resetStyle = document.createElement("style");
    resetStyle.textContent = `
      :host { all: initial; }
      .pg-terms-mount {
        width: 392px;
        max-width: calc(100vw - 32px);
        max-height: calc(100vh - 180px);
        overflow-y: auto;
        pointer-events: auto;
        border-radius: 12px;
        box-shadow: 0 14px 36px rgba(15, 23, 42, 0.22);
      }
    `;

    const linkEl = document.createElement("link");
    linkEl.rel = "stylesheet";
    linkEl.href = cssUrl;

    const mount = document.createElement("div");
    mount.className = "pg-terms-mount";

    shadow.appendChild(resetStyle);
    shadow.appendChild(linkEl);
    shadow.appendChild(mount);
    (document.documentElement || document.body).appendChild(host);

    const { renderTermsCard } = await import(cardUrl);
    renderTermsCard(mount, resultPayload.analysis, {
      siteLabel: resultPayload.siteContext?.hostname || resultPayload.siteContext?.title,
      policyUrl: resultPayload.policyUrl,
      fromCache: Boolean(resultPayload.fromCache),
      onContinue: () => {
        host.remove();
        if (typeof onContinueCallback === "function") onContinueCallback();
      },
      onGoBack: () => {
        host.remove();
      },
      onRefresh: () => {
        if (!chrome.runtime?.id) return;
        const scan = scanPageForPolicy();
        chrome.runtime.sendMessage(
          { type: "TERMS_ANALYZE_SCAN_PAYLOAD", payload: { ...scan, forceRefresh: true } },
          (resp) => {
            if (resp?.ok && resp.data) {
              showOnPageModal(resp.data, onContinueCallback);
            }
          }
        );
      }
    });
  }

  // Optional consent-checkbox trigger when user enables auto-prompt in settings
  document.addEventListener(
    "change",
    async (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || target.type !== "checkbox" || !target.checked) return;

      const labelText = (target.closest("label")?.textContent || target.parentElement?.textContent || "").toLowerCase();
      if (!/\b(agree|accept|terms|privacy|conditions|policy)\b/i.test(labelText)) return;
      if (!chrome.runtime?.id) return;

      try {
        const settings = await chrome.storage.local.get(["scopeguard_auto_prompt"]);
        if (!settings.scopeguard_auto_prompt) return;

        target.checked = false;
        const scan = scanPageForPolicy();
        chrome.runtime.sendMessage({ type: "TERMS_ANALYZE_SCAN_PAYLOAD", payload: scan }, (resp) => {
          if (resp?.ok && resp.data) {
            showOnPageModal(resp.data, () => {
              target.checked = true;
            });
          }
        });
      } catch (_) {}
    },
    true
  );

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === "TERMS_SCAN_PAGE_POLICY") {
      sendResponse({ ok: true, data: scanPageForPolicy() });
      return false;
    }

    if (message.type === "TERMS_FETCH_SAME_ORIGIN_HTML") {
      fetchSameOriginHtml(message.url)
        .then((html) => sendResponse({ ok: true, html }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || "Fetch failed" }));
      return true;
    }

    if (message.type === "TERMS_SHOW_MODAL") {
      showOnPageModal(message.payload)
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err?.message }));
      return true;
    }

    if (message.type === "TERMS_GO_BACK_TAB") {
      if (window.history.length > 1) {
        window.history.back();
      } else {
        window.close();
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();
