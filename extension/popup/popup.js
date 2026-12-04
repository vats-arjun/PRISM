// Permission Guard — Popup (Phase 3 Audit Dashboard)
"use strict";

document.addEventListener("DOMContentLoaded", async () => {
  const listEl        = document.getElementById("event-list");
  const domainEl      = document.getElementById("hdr-domain");
  const categoryEl    = document.getElementById("hdr-category");
  const scorePillEl   = document.getElementById("hdr-score-pill");

  // ── Identify active tab ──────────────────────────────────────

  let tabId = null;
  let tabUrl = "";

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      tabId  = tab.id;
      tabUrl = tab.url || "";
    }
  } catch (_) {}

  if (tabId == null) {
    listEl.innerHTML = '<p class="empty-state">No active tab found.</p>';
    return;
  }

  try {
    domainEl.textContent = new URL(tabUrl).hostname || tabUrl;
  } catch (_) {
    domainEl.textContent = tabUrl;
  }

  // ── Helpers ──────────────────────────────────────────────────

  function escHtml(str) {
    const d = document.createElement("span");
    d.textContent = String(str ?? "");
    return d.innerHTML;
  }

  function truncate(str, max) {
    const s = String(str ?? "");
    return s.length > max ? s.slice(0, max) + "…" : s;
  }

  function severityClass(severity) {
    if (!severity) return "safe";
    switch (severity.toLowerCase()) {
      case "excessive": return "excessive";
      case "caution":   return "caution";
      default:          return "safe";
    }
  }

  function renderHeader(events) {
    if (!events || events.length === 0) {
      scorePillEl.className = "score-pill score-pill--safe hidden";
      categoryEl.className  = "category-pill hidden";
      return;
    }

    // Highest risk event
    const best = events.reduce((a, b) => ((b.score ?? 0) > (a.score ?? 0) ? b : a), events[0]);

    // Category pill — use first event that has one
    const catEvent = events.find(e => e.category);
    if (catEvent?.category) {
      categoryEl.textContent = catEvent.category;
      categoryEl.className   = "category-pill";
    }

    // Top score pill
    const cls = severityClass(best.severity);
    scorePillEl.textContent = `${best.score ?? 0} · ${best.severity ?? "Safe"}`;
    scorePillEl.className   = `score-pill score-pill--${cls}`;
  }

  function renderLlmChip(llmStatus) {
    switch (llmStatus) {
      case "pending":
        return '<span class="ai-chip ai-chip--pending">AI Checking...</span>';
      case "verified":
        return '<span class="ai-chip ai-chip--verified">AI Verified</span>';
      case "fallback":
        return '<span class="ai-chip ai-chip--fallback">Local Rules (AI Offline)</span>';
      default:
        return "";
    }
  }

  function renderEvents(events) {
    renderHeader(events);

    if (!events || events.length === 0) {
      listEl.innerHTML = '<p class="empty-state">No permission events yet.</p>';
      return;
    }

    listEl.innerHTML = "";
    const sorted = events.slice().reverse(); // newest first

    for (const evt of sorted) {
      const card = document.createElement("div");
      card.className = "event-card";

      const cls        = severityClass(evt.severity);
      const score      = evt.score ?? "—";
      const severity   = evt.severity ?? "—";
      const time       = new Date(evt.timestamp).toLocaleTimeString();
      const aiChipHtml = renderLlmChip(evt.llmStatus);

      // Reasons list
      const reasonsHtml = Array.isArray(evt.reasons) && evt.reasons.length
        ? `<ul class="reasons-list">${evt.reasons.map(r => `<li>${escHtml(r)}</li>`).join("")}</ul>`
        : "";

      // Initiator with 3rd-party badge
      const initiatorHtml = evt.isThirdParty
        ? `<span class="badge-third-party">3rd-Party</span> ${escHtml(truncate(evt.initiatorUrl, 55))}`
        : escHtml(truncate(evt.initiatorUrl, 65));

      // Last click
      const clickHtml = evt.lastClicked
        ? `"${escHtml(evt.lastClicked.text)}" &lt;${escHtml(evt.lastClicked.tag)}&gt; ${evt.lastClicked.msAgo}ms ago`
        : "<em>none</em>";

      card.innerHTML = `
        <div class="event-header">
          <span class="event-api">${escHtml(evt.api)}</span>
          <div class="event-badges">
            ${aiChipHtml}
            <span class="score-pill score-pill--${cls}">${escHtml(String(score))} · ${escHtml(severity)}</span>
          </div>
        </div>
        ${reasonsHtml}
        <div class="meta-grid">
          <span class="meta-label">Gesture</span>
          <span class="meta-val ${evt.hasUserGesture ? "" : "meta-warn"}">${evt.hasUserGesture ? "Yes" : "No"}</span>
          <span class="meta-label">Initiator</span>
          <span class="meta-val">${initiatorHtml}</span>
          <span class="meta-label">Last click</span>
          <span class="meta-val">${clickHtml}</span>
          <span class="meta-label">Time</span>
          <span class="meta-val">${escHtml(time)}</span>
        </div>
      `;

      listEl.appendChild(card);
    }
  }

  // ── Load & watch ─────────────────────────────────────────────

  const key = `tabEvents_${tabId}`;

  try {
    const result = await chrome.storage.session.get(key);
    renderEvents(result[key] || []);
  } catch (err) {
    console.error("[PermissionGuard:Popup]", err);
    listEl.innerHTML = '<p class="empty-state">Error loading events.</p>';
  }

  // Live update while popup is open
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes[key]) {
      renderEvents(changes[key].newValue || []);
    }
  });
});
