// Permission Guard — In-Page Shadow DOM Warning Banner (Phase 5)
// Runs in ISOLATED world on the top-level frame only (all_frames: false).
// Uses document.createElement + textContent exclusively (never innerHTML with event data).

(function () {
  "use strict";

  const HOST_ID = "permission-guard-overlay-host";
  const AUTO_DISMISS_MS = 15000;

  let shadowRoot = null;
  let containerEl = null;
  let currentEventId = null;
  let dismissTimer = null;
  let timerStartedAt = 0;
  let remainingMs = AUTO_DISMISS_MS;
  let isHovered = false;
  const userDismissedIds = new Set();

  const OVERLAY_CSS = `
    :host {
      all: initial;
    }

    .pg-wrap {
      width: 356px;
      max-width: calc(100vw - 32px);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      color: #0f172a;
      pointer-events: auto;
    }

    .pg-card {
      background: #ffffff;
      border: 1px solid #fecaca;
      border-left: 4px solid #dc2626;
      border-radius: 10px;
      box-shadow: 0 12px 30px rgba(15, 23, 42, 0.18), 0 2px 8px rgba(220, 38, 38, 0.12);
      padding: 13px 14px;
      transform: translateX(calc(100% + 28px));
      opacity: 0;
      transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease;
    }

    .pg-card.pg-visible {
      transform: translateX(0);
      opacity: 1;
    }

    .pg-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
    }

    .pg-title-group {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }

    .pg-shield {
      font-size: 16px;
      line-height: 1;
      flex-shrink: 0;
    }

    .pg-title {
      font-size: 13px;
      font-weight: 700;
      color: #991b1b;
      line-height: 1.25;
    }

    .pg-score-badge {
      flex-shrink: 0;
      padding: 2px 8px;
      border-radius: 999px;
      background: #dc2626;
      color: #ffffff;
      font-size: 11px;
      font-weight: 700;
      white-space: nowrap;
    }

    .pg-subtitle {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      margin-bottom: 9px;
    }

    .pg-api {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      font-weight: 600;
      color: #1e40af;
      background: #eff6ff;
      border: 1px solid #dbeafe;
      padding: 2px 6px;
      border-radius: 5px;
      word-break: break-all;
    }

    .pg-pill {
      font-size: 10px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      white-space: nowrap;
    }

    .pg-pill--cat {
      background: #e0f2fe;
      color: #0369a1;
    }

    .pg-pill--ai-verified {
      background: #ede9fe;
      color: #5b21b6;
    }

    .pg-pill--ai-pending {
      background: #fef3c7;
      color: #92400e;
    }

    .pg-pill--local {
      background: #f1f5f9;
      color: #475569;
    }

    .pg-reasons {
      margin: 0 0 11px 0;
      padding-left: 17px;
      font-size: 12px;
      line-height: 1.5;
      color: #334155;
    }

    .pg-reasons li {
      margin-bottom: 2px;
    }

    .pg-footer {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
    }

    .pg-btn {
      font-family: inherit;
      font-size: 11px;
      font-weight: 600;
      padding: 6px 11px;
      border-radius: 6px;
      cursor: pointer;
      border: 1px solid transparent;
      transition: background-color 0.15s, border-color 0.15s;
    }

    .pg-btn--dismiss {
      background: #f8fafc;
      border-color: #cbd5e1;
      color: #334155;
    }

    .pg-btn--dismiss:hover {
      background: #e2e8f0;
    }

    .pg-btn--trust {
      background: #f0fdf4;
      border-color: #bbf7d0;
      color: #166534;
    }

    .pg-btn--trust:hover {
      background: #dcfce7;
    }
  `;

  function ensureShadowHost() {
    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
      host.style.position = "fixed";
      host.style.top = "16px";
      host.style.right = "16px";
      host.style.zIndex = "2147483647";
      host.style.pointerEvents = "none";

      const mountTarget = document.documentElement || document.body;
      if (!mountTarget) return null;
      mountTarget.appendChild(host);
    }

    if (!shadowRoot) {
      shadowRoot = host.shadowRoot || host.attachShadow({ mode: "open" });

      const styleEl = document.createElement("style");
      styleEl.textContent = OVERLAY_CSS;
      shadowRoot.appendChild(styleEl);

      containerEl = document.createElement("div");
      containerEl.className = "pg-wrap";
      shadowRoot.appendChild(containerEl);
    }

    return containerEl;
  }

  function clearDismissTimer() {
    if (dismissTimer !== null) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
  }

  function startDismissTimer(delayMs) {
    clearDismissTimer();
    remainingMs = Math.max(0, delayMs);
    if (isHovered || !currentEventId) return;

    timerStartedAt = Date.now();
    dismissTimer = setTimeout(() => {
      removeBanner();
    }, remainingMs);
  }

  function removeBanner() {
    clearDismissTimer();
    currentEventId = null;
    isHovered = false;
    remainingMs = AUTO_DISMISS_MS;
    if (containerEl) {
      while (containerEl.firstChild) {
        containerEl.removeChild(containerEl.firstChild);
      }
    }
  }

  function getStatusMeta(llmStatus) {
    switch (llmStatus) {
      case "verified":
        return { label: "AI Verified", cls: "pg-pill--ai-verified" };
      case "pending":
        return { label: "AI Checking...", cls: "pg-pill--ai-pending" };
      case "fallback":
        return { label: "Local Rules (AI Offline)", cls: "pg-pill--local" };
      default:
        return { label: "Local Rules", cls: "pg-pill--local" };
    }
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function showBanner(event) {
    if (!event) return;
    if (event.id && userDismissedIds.has(event.id)) {
      return;
    }

    const wrap = ensureShadowHost();
    if (!wrap) return;

    // Replace any existing banner cleanly instead of stacking
    clearDismissTimer();
    while (wrap.firstChild) {
      wrap.removeChild(wrap.firstChild);
    }

    currentEventId = event.id || "__active__";
    isHovered = false;

    const card = createEl("div", "pg-card");

    // Pause / resume auto-dismiss on hover
    card.addEventListener("mouseenter", () => {
      isHovered = true;
      if (dismissTimer !== null) {
        const elapsed = Date.now() - timerStartedAt;
        remainingMs = Math.max(500, remainingMs - elapsed);
        clearDismissTimer();
      }
    });

    card.addEventListener("mouseleave", () => {
      isHovered = false;
      if (currentEventId) {
        startDismissTimer(remainingMs);
      }
    });

    // Header
    const header = createEl("div", "pg-header");
    const titleGroup = createEl("div", "pg-title-group");
    const shield = createEl("span", "pg-shield", "🛡️");
    const title = createEl("span", "pg-title", "Excessive Permission Detected");
    titleGroup.appendChild(shield);
    titleGroup.appendChild(title);

    const scoreText = `${event.score ?? 0} • ${event.severity || "Excessive"}`;
    const scoreBadge = createEl("span", "pg-score-badge", scoreText);

    header.appendChild(titleGroup);
    header.appendChild(scoreBadge);
    card.appendChild(header);

    // Subtitle
    const subtitle = createEl("div", "pg-subtitle");
    subtitle.appendChild(createEl("span", "pg-api", event.api || "unknown"));
    subtitle.appendChild(
      createEl("span", "pg-pill pg-pill--cat", event.category || "Unknown")
    );

    const statusMeta = getStatusMeta(event.llmStatus);
    subtitle.appendChild(
      createEl("span", `pg-pill ${statusMeta.cls}`, statusMeta.label)
    );
    card.appendChild(subtitle);

    // Reasons list
    const reasons = Array.isArray(event.reasons) ? event.reasons : [];
    if (reasons.length > 0) {
      const list = createEl("ul", "pg-reasons");
      for (const reason of reasons) {
        list.appendChild(createEl("li", null, String(reason)));
      }
      card.appendChild(list);
    }

    // Footer buttons
    const footer = createEl("div", "pg-footer");

    const dismissBtn = createEl("button", "pg-btn pg-btn--dismiss", "Dismiss");
    dismissBtn.type = "button";
    dismissBtn.addEventListener("click", () => {
      if (event.id) userDismissedIds.add(event.id);
      removeBanner();
    });

    const trustBtn = createEl("button", "pg-btn pg-btn--trust", "Trust this site");
    trustBtn.type = "button";
    trustBtn.addEventListener("click", () => {
      if (event.id) userDismissedIds.add(event.id);
      const domain = window.location.hostname;
      if (chrome.runtime?.id && domain) {
        try {
          chrome.runtime
            .sendMessage({
              type: "PERM_GUARD_TRUST_DOMAIN",
              domain: domain
            })
            .catch(() => {});
        } catch (_) {}
      }
      removeBanner();
    });

    footer.appendChild(dismissBtn);
    footer.appendChild(trustBtn);
    card.appendChild(footer);

    wrap.appendChild(card);

    // Trigger slide-in transition on the next frame
    requestAnimationFrame(() => {
      card.classList.add("pg-visible");
    });

    startDismissTimer(AUTO_DISMISS_MS);
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "PERM_GUARD_SHOW_BANNER") {
      showBanner(message.event);
      return false;
    }

    if (message?.type === "PERM_GUARD_DISMISS_BANNER") {
      if (!message.eventId || message.eventId === currentEventId) {
        removeBanner();
      }
      return false;
    }
  });
})();
