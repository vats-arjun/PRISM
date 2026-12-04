// Permission Guard — Unified 2-Tab Popup Dashboard (Permissions + Terms & Policy)
import { renderTermsCard } from "../terms-analyzer/termsCard.js";

const STORAGE_KEY_AUTO_PROMPT = "scopeguard_auto_prompt";

document.addEventListener("DOMContentLoaded", async () => {
  // ── Tab Navigation Elements ──────────────────────────────────
  const tabBtnPerm   = document.getElementById("tab-btn-permissions");
  const tabBtnTerms  = document.getElementById("tab-btn-terms");
  const panelPerm    = document.getElementById("panel-permissions");
  const panelTerms   = document.getElementById("panel-terms");
  const tabPermBadge = document.getElementById("tab-perm-badge");

  // ── Tab 1: Permissions Elements ──────────────────────────────
  const listEl         = document.getElementById("event-list");
  const domainEl       = document.getElementById("hdr-domain");
  const categoryEl     = document.getElementById("hdr-category");
  const scorePillEl    = document.getElementById("hdr-score-pill");
  const trustedPillEl  = document.getElementById("hdr-trusted-pill");
  const trustToggleBtn = document.getElementById("btn-trust-toggle");
  const clearLogBtn    = document.getElementById("btn-clear-log");

  // ── Tab 2: Terms & Policy Elements ───────────────────────────
  const cardRoot         = document.getElementById("card-root");
  const settingsPanel    = document.getElementById("settings-panel");
  const pastePanel       = document.getElementById("paste-panel");
  const autoPromptToggle = document.getElementById("auto-prompt-toggle");
  const settingsStatus   = document.getElementById("settings-status");
  const termsAnalyzeBtn  = document.getElementById("terms-analyze-btn");

  let activeTabObj = null;
  let tabId = null;
  let tabUrl = "";
  let tabDomain = "";
  let isTrusted = false;
  let termsInitialized = false;

  // ── Tab Switching ────────────────────────────────────────────

  function switchTab(target) {
    const isPerm = target === "permissions";
    tabBtnPerm.classList.toggle("active", isPerm);
    tabBtnTerms.classList.toggle("active", !isPerm);
    tabBtnPerm.setAttribute("aria-selected", String(isPerm));
    tabBtnTerms.setAttribute("aria-selected", String(!isPerm));
    panelPerm.classList.toggle("hidden", !isPerm);
    panelTerms.classList.toggle("hidden", isPerm);

    if (!isPerm && !termsInitialized) {
      termsInitialized = true;
      analyzeActiveTabTerms();
    }
  }

  tabBtnPerm.addEventListener("click", () => switchTab("permissions"));
  tabBtnTerms.addEventListener("click", () => switchTab("terms"));

  // ── Identify Active Tab ──────────────────────────────────────

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      activeTabObj = tab;
      tabId = tab.id;
      tabUrl = tab.url || "";
    }
  } catch (_) {}

  if (tabId == null) {
    listEl.innerHTML = '<p class="empty-state">No active tab found.</p>';
    trustToggleBtn.disabled = true;
    clearLogBtn.disabled = true;
    return;
  }

  try {
    tabDomain = new URL(tabUrl).hostname.toLowerCase();
    domainEl.textContent = tabDomain || tabUrl;
  } catch (_) {
    domainEl.textContent = tabUrl;
  }

  if (!tabDomain) {
    trustToggleBtn.disabled = true;
  }

  // ── Tab 1 Helpers & Rendering ────────────────────────────────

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

  function renderTrustedState(trustedDomains) {
    const list = Array.isArray(trustedDomains) ? trustedDomains : [];
    isTrusted = Boolean(tabDomain && list.includes(tabDomain));

    if (isTrusted) {
      trustToggleBtn.textContent = "Trusted ✓";
      trustToggleBtn.className   = "hdr-btn hdr-btn--trust hdr-btn--trusted";
      trustedPillEl.className    = "trusted-pill";
    } else {
      trustToggleBtn.textContent = "Trust Site";
      trustToggleBtn.className   = "hdr-btn hdr-btn--trust";
      trustedPillEl.className    = "trusted-pill hidden";
    }
  }

  function renderHeader(events) {
    if (!events || events.length === 0) {
      scorePillEl.className = "score-pill score-pill--safe hidden";
      categoryEl.className  = "category-pill hidden";
      tabPermBadge.className = "tab-badge hidden";
      return;
    }

    const best = events.reduce((a, b) => ((b.score ?? 0) > (a.score ?? 0) ? b : a), events[0]);

    const catEvent = events.find((e) => e.category);
    if (catEvent?.category) {
      categoryEl.textContent = catEvent.category;
      categoryEl.className   = "category-pill";
    }

    const cls = severityClass(best.severity);
    scorePillEl.textContent = `${best.score ?? 0} · ${best.severity ?? "Safe"}`;
    scorePillEl.className   = `score-pill score-pill--${cls}`;

    tabPermBadge.textContent = String(events.length);
    tabPermBadge.className   = `tab-badge tab-badge--${cls}`;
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
      listEl.innerHTML = '<p class="empty-state">No permission requests detected on this page yet.</p>';
      return;
    }

    listEl.innerHTML = "";
    const sorted = events.slice().reverse();

    for (const evt of sorted) {
      const card = document.createElement("div");
      card.className = "event-card";

      const cls        = severityClass(evt.severity);
      const score      = evt.score ?? "—";
      const severity   = evt.severity ?? "—";
      const time       = new Date(evt.timestamp).toLocaleTimeString();
      const aiChipHtml = renderLlmChip(evt.llmStatus);

      const reasonsHtml = Array.isArray(evt.reasons) && evt.reasons.length
        ? `<ul class="reasons-list">${evt.reasons.map((r) => `<li>${escHtml(r)}</li>`).join("")}</ul>`
        : "";

      const initiatorHtml = evt.isThirdParty
        ? `<span class="badge-third-party">3rd-Party</span> ${escHtml(truncate(evt.initiatorUrl, 55))}`
        : escHtml(truncate(evt.initiatorUrl, 65));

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

  // ── Tab 1 Actions ────────────────────────────────────────────

  trustToggleBtn.addEventListener("click", async () => {
    if (!tabDomain) return;
    trustToggleBtn.disabled = true;
    try {
      const msgType = isTrusted
        ? "PERM_GUARD_UNTRUST_DOMAIN"
        : "PERM_GUARD_TRUST_DOMAIN";
      const resp = await chrome.runtime.sendMessage({
        type: msgType,
        domain: tabDomain
      });
      if (resp?.ok) {
        renderTrustedState(resp.trustedDomains);
      }
    } catch (err) {
      console.error("[PermissionGuard:Popup] Trust toggle error:", err);
    } finally {
      trustToggleBtn.disabled = false;
    }
  });

  clearLogBtn.addEventListener("click", async () => {
    clearLogBtn.disabled = true;
    try {
      await chrome.runtime.sendMessage({
        type: "PERM_GUARD_CLEAR_TAB",
        tabId
      });
      renderEvents([]);
    } catch (err) {
      console.error("[PermissionGuard:Popup] Clear log error:", err);
    } finally {
      clearLogBtn.disabled = false;
    }
  });

  // ── Tab 2: Terms & Policy Analyzer Logic ─────────────────────

  function sendMessageAsync(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        resolve(response || { ok: false, error: chrome.runtime.lastError?.message || "No response" });
      });
    });
  }

  function sendTabMessageAsync(targetTabId, message) {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(targetTabId, message, (response) => {
        resolve(response || { ok: false, error: chrome.runtime.lastError?.message || "Unable to inspect this tab" });
      });
    });
  }

  function renderTermsResult(result) {
    renderTermsCard(cardRoot, result.analysis, {
      siteLabel: result.siteContext?.hostname || result.siteContext?.title || "Current website",
      policyUrl: result.policyUrl,
      fromCache: Boolean(result.fromCache),
      onContinue: () => window.close(),
      onGoBack: async () => {
        if (tabId) {
          await sendTabMessageAsync(tabId, { type: "TERMS_GO_BACK_TAB" });
        }
        window.close();
      },
      onRefresh: () => analyzeActiveTabTerms({ forceRefresh: true })
    });
  }

  async function analyzeActiveTabTerms({ forceRefresh = false } = {}) {
    cardRoot.innerHTML = `<div class="sg-loading">${
      forceRefresh ? "Refreshing policy analysis…" : "Reading terms &amp; privacy policy…"
    }</div>`;

    if (!activeTabObj?.id) {
      renderTermsCard(cardRoot, {
        status: "unavailable",
        conditions: [],
        what_should_you_know: [],
        missing_or_unclear: ["No active browser tab was detected."]
      });
      return;
    }

    let scanResponse = await sendTabMessageAsync(activeTabObj.id, { type: "TERMS_SCAN_PAGE_POLICY" });

    // Inject scripts/terms-content.js dynamically if the tab was open before extension reload
    if (!scanResponse.ok) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: activeTabObj.id },
          files: ["scripts/terms-content.js"]
        });
        scanResponse = await sendTabMessageAsync(activeTabObj.id, { type: "TERMS_SCAN_PAGE_POLICY" });
      } catch {
        // Restricted pages (chrome://, Chrome Web Store) cannot be scripted
      }
    }

    if (!scanResponse.ok) {
      renderTermsCard(
        cardRoot,
        {
          status: "unavailable",
          site_purpose: activeTabObj.title || "Current page",
          conditions: [],
          what_should_you_know: [],
          missing_or_unclear: ["This page blocks extension access. Paste policy text above to analyze it."]
        },
        {
          onContinue: () => window.close(),
          onGoBack: () => window.close(),
          onRefresh: () => analyzeActiveTabTerms({ forceRefresh: true })
        }
      );
      return;
    }

    const bgResponse = await sendMessageAsync({
      type: "TERMS_ANALYZE_SCAN_PAYLOAD",
      payload: {
        ...scanResponse.data,
        tabId: activeTabObj.id,
        forceRefresh
      }
    });

    if (bgResponse.ok && bgResponse.data) {
      renderTermsResult(bgResponse.data);
    } else {
      renderTermsCard(
        cardRoot,
        {
          status: "unavailable",
          conditions: [],
          what_should_you_know: [],
          missing_or_unclear: [bgResponse.error || "Could not analyze the page policy."]
        },
        {
          onContinue: () => window.close(),
          onGoBack: () => window.close(),
          onRefresh: () => analyzeActiveTabTerms({ forceRefresh: true })
        }
      );
    }
  }

  termsAnalyzeBtn.addEventListener("click", () => {
    termsInitialized = true;
    analyzeActiveTabTerms({ forceRefresh: true });
  });

  document.getElementById("toggle-settings-btn").addEventListener("click", () => {
    settingsPanel.classList.toggle("hidden");
    pastePanel.classList.add("hidden");
  });

  document.getElementById("paste-toggle-btn").addEventListener("click", () => {
    pastePanel.classList.toggle("hidden");
    settingsPanel.classList.add("hidden");
  });

  document.getElementById("save-settings-btn").addEventListener("click", async () => {
    await chrome.storage.local.set({
      [STORAGE_KEY_AUTO_PROMPT]: autoPromptToggle.checked
    });
    await sendMessageAsync({ type: "TERMS_CLEAR_CACHE" });
    settingsStatus.textContent = "Saved";
    setTimeout(() => {
      settingsStatus.textContent = "";
    }, 1800);
    termsInitialized = true;
    await analyzeActiveTabTerms({ forceRefresh: true });
  });

  document.getElementById("analyze-manual-btn").addEventListener("click", async () => {
    const text = document.getElementById("manual-policy-text").value.trim();
    const response = await sendMessageAsync({
      type: "TERMS_ANALYZE_RAW_TEXT",
      payload: {
        text,
        siteContext: {
          title: activeTabObj?.title || "Pasted policy",
          url: activeTabObj?.url || ""
        }
      }
    });
    if (response.ok && response.data) {
      renderTermsCard(cardRoot, response.data.analysis, {
        siteLabel: activeTabObj?.title || "Pasted policy",
        onContinue: () => window.close(),
        onGoBack: () => window.close()
      });
    }
  });

  // ── Initial Load & Live Listeners ────────────────────────────

  const key = `tabEvents_${tabId}`;

  try {
    const [sessionData, localData] = await Promise.all([
      chrome.storage.session.get(key),
      chrome.storage.local.get(["trustedDomains", STORAGE_KEY_AUTO_PROMPT])
    ]);
    renderTrustedState(localData.trustedDomains);
    renderEvents(sessionData[key] || []);
    autoPromptToggle.checked = Boolean(localData[STORAGE_KEY_AUTO_PROMPT]);
  } catch (err) {
    console.error("[PermissionGuard:Popup]", err);
    listEl.innerHTML = '<p class="empty-state">Error loading events.</p>';
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes[key]) {
      renderEvents(changes[key].newValue || []);
    }
    if (area === "local" && changes.trustedDomains) {
      renderTrustedState(changes.trustedDomains.newValue);
    }
    if (area === "local" && changes[STORAGE_KEY_AUTO_PROMPT]) {
      autoPromptToggle.checked = Boolean(changes[STORAGE_KEY_AUTO_PROMPT].newValue);
    }
  });
});
