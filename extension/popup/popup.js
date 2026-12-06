// Permission Guard — Unified 2-Tab Popup Dashboard (Permissions + Terms & Policy)
import { renderTermsCard } from "../terms-analyzer/termsCard.js";

const STORAGE_KEY_AUTO_PROMPT = "scopeguard_auto_prompt";

document.addEventListener("DOMContentLoaded", async () => {
  // ── Tab Navigation Elements ──────────────────────────────────
  const tabBtnPerm       = document.getElementById("tab-btn-permissions");
  const tabBtnTerms      = document.getElementById("tab-btn-terms");
  const tabBtnHygiene    = document.getElementById("tab-btn-hygiene");
  const panelPerm        = document.getElementById("panel-permissions");
  const panelTerms       = document.getElementById("panel-terms");
  const panelHygiene     = document.getElementById("panel-hygiene");
  const tabPermBadge     = document.getElementById("tab-perm-badge");
  const tabHygieneBadge  = document.getElementById("tab-hygiene-badge");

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

  // ── Tab 3: Site Hygiene Elements ─────────────────────────────
  const hygieneDaysSelect     = document.getElementById("hygiene-stale-days");
  const hygieneNotifToggle    = document.getElementById("hygiene-notifications-toggle");
  const hygieneStaleListEl    = document.getElementById("hygiene-stale-list");
  const hygieneActiveListEl   = document.getElementById("hygiene-active-list");
  const testStaleBtn          = document.getElementById("btn-test-stale");

  let activeTabObj = null;
  let tabId = null;
  let tabUrl = "";
  let tabDomain = "";
  let isTrusted = false;
  let termsInitialized = false;

  // ── Tab Switching ────────────────────────────────────────────

  function switchTab(target) {
    const isPerm = target === "permissions";
    const isTerms = target === "terms";
    const isHygiene = target === "hygiene";

    tabBtnPerm.classList.toggle("active", isPerm);
    tabBtnTerms.classList.toggle("active", isTerms);
    tabBtnHygiene.classList.toggle("active", isHygiene);

    tabBtnPerm.setAttribute("aria-selected", String(isPerm));
    tabBtnTerms.setAttribute("aria-selected", String(isTerms));
    tabBtnHygiene.setAttribute("aria-selected", String(isHygiene));

    panelPerm.classList.toggle("hidden", !isPerm);
    panelTerms.classList.toggle("hidden", !isTerms);
    panelHygiene.classList.toggle("hidden", !isHygiene);

    if (isTerms && !termsInitialized) {
      termsInitialized = true;
      analyzeActiveTabTerms();
    }
    if (isHygiene) {
      loadHygieneState({ scanActiveTab: true });
    }
  }

  tabBtnPerm.addEventListener("click", () => switchTab("permissions"));
  tabBtnTerms.addEventListener("click", () => switchTab("terms"));
  tabBtnHygiene.addEventListener("click", () => switchTab("hygiene"));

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

  // ── Tab 3: Site Hygiene Logic (DOM-safe via createElement/textContent) ──

  const DAY_MS = 86400000;
  const PERMISSION_LABELS = {
    camera: "Camera",
    microphone: "Microphone",
    geolocation: "Location",
    notifications: "Notifications",
    clipboard: "Clipboard",
    logged_in: "Logged In"
  };

  function makeHygienePill(perm) {
    const cls = perm === "logged_in" ? "hygiene-perm-pill hygiene-perm-pill--login" : "hygiene-perm-pill";
    return createEl("span", cls, PERMISSION_LABELS[perm] || perm);
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function formatDaysAgo(lastVisited, now) {
    const days = Math.floor(Math.max(0, now - (lastVisited || now)) / DAY_MS);
    if (days === 0) return "today";
    if (days === 1) return "1d ago";
    return `${days}d ago`;
  }

  function renderHygieneState({ trackedSites = {}, hygieneSettings = {}, staleCount = 0 } = {}) {
    const staleDays = Number(hygieneSettings.staleDays) || 30;
    const notificationsEnabled = hygieneSettings.notificationsEnabled !== false;

    hygieneDaysSelect.value = String(staleDays);
    hygieneNotifToggle.checked = notificationsEnabled;

    if (staleCount > 0) {
      tabHygieneBadge.textContent = String(staleCount);
      tabHygieneBadge.className = "tab-badge tab-badge--caution";
    } else {
      tabHygieneBadge.className = "tab-badge tab-badge--caution hidden";
    }

    const now = Date.now();
    const thresholdMs = staleDays * DAY_MS;
    const staleSites = [];
    const activeSites = [];

    for (const site of Object.values(trackedSites || {})) {
      if (!site || typeof site !== "object" || !site.origin) continue;
      const isStale =
        now - (site.lastVisited || 0) >= thresholdMs &&
        now >= (site.snoozedUntil || 0);
      if (isStale) {
        staleSites.push(site);
      } else {
        activeSites.push(site);
      }
    }

    staleSites.sort((a, b) => (a.lastVisited || 0) - (b.lastVisited || 0));
    activeSites.sort((a, b) => (b.lastVisited || 0) - (a.lastVisited || 0));

    // Render Stale Sites
    hygieneStaleListEl.replaceChildren();
    if (staleSites.length === 0) {
      hygieneStaleListEl.appendChild(
        createEl("p", "hygiene-empty", "No unused sites holding permissions right now.")
      );
    } else {
      for (const site of staleSites) {
        const card = createEl("div", "hygiene-card hygiene-card--stale");

        const top = createEl("div", "hygiene-card-top");
        top.appendChild(createEl("span", "hygiene-host", site.hostname || site.origin));
        const daysUnused = Math.max(1, Math.floor((now - (site.lastVisited || 0)) / DAY_MS));
        top.appendChild(createEl("span", "hygiene-age-pill", `Unused for ${daysUnused} days`));
        card.appendChild(top);

        const permsRow = createEl("div", "hygiene-perms");
        for (const perm of site.permissions || []) {
          permsRow.appendChild(makeHygienePill(perm));
        }
        card.appendChild(permsRow);

        card.appendChild(
          createEl("p", "hygiene-tip", "Revoke permissions or clear site data to log out.")
        );

        const actions = createEl("div", "hygiene-actions");

        const revokeBtn = createEl("button", "hdr-btn hdr-btn--danger", "Revoke / Log Out");
        revokeBtn.type = "button";
        revokeBtn.addEventListener("click", async () => {
          await sendMessageAsync({
            type: "PERM_GUARD_OPEN_SITE_SETTINGS",
            origin: site.origin
          });
        });

        const keepBtn = createEl("button", "hdr-btn", "Keep Active");
        keepBtn.type = "button";
        keepBtn.addEventListener("click", async () => {
          const resp = await sendMessageAsync({
            type: "PERM_GUARD_SNOOZE_SITE",
            origin: site.origin
          });
          if (resp?.ok) renderHygieneState(resp);
        });

        const removeBtn = createEl("button", "hdr-btn hdr-btn--ghost", "Remove");
        removeBtn.type = "button";
        removeBtn.addEventListener("click", async () => {
          const resp = await sendMessageAsync({
            type: "PERM_GUARD_REMOVE_TRACKED_SITE",
            origin: site.origin
          });
          if (resp?.ok) renderHygieneState(resp);
        });

        actions.appendChild(revokeBtn);
        actions.appendChild(keepBtn);
        actions.appendChild(removeBtn);
        card.appendChild(actions);

        hygieneStaleListEl.appendChild(card);
      }
    }

    // Render Active Tracked Sites
    hygieneActiveListEl.replaceChildren();
    if (activeSites.length === 0) {
      hygieneActiveListEl.appendChild(
        createEl("p", "hygiene-empty", "No logged-in or permission-holding sites tracked yet.")
      );
    } else {
      for (const site of activeSites) {
        const card = createEl("div", "hygiene-card");

        const top = createEl("div", "hygiene-card-top");
        top.appendChild(createEl("span", "hygiene-host", site.hostname || site.origin));
        top.appendChild(
          createEl("span", "hygiene-last-used", `Last used ${formatDaysAgo(site.lastVisited, now)}`)
        );
        card.appendChild(top);

        const bottom = createEl("div", "hygiene-active-bottom");
        const permsRow = createEl("div", "hygiene-perms");
        for (const perm of site.permissions || []) {
          permsRow.appendChild(makeHygienePill(perm));
        }
        bottom.appendChild(permsRow);

        const miniActions = createEl("div", "hygiene-mini-actions");
        const reviewBtn = createEl("button", "hdr-btn hdr-btn--ghost", "Review");
        reviewBtn.type = "button";
        reviewBtn.addEventListener("click", async () => {
          await sendMessageAsync({
            type: "PERM_GUARD_OPEN_SITE_SETTINGS",
            origin: site.origin
          });
        });

        const delBtn = createEl("button", "hdr-btn hdr-btn--ghost", "Remove");
        delBtn.type = "button";
        delBtn.addEventListener("click", async () => {
          const resp = await sendMessageAsync({
            type: "PERM_GUARD_REMOVE_TRACKED_SITE",
            origin: site.origin
          });
          if (resp?.ok) renderHygieneState(resp);
        });

        miniActions.appendChild(reviewBtn);
        miniActions.appendChild(delBtn);
        bottom.appendChild(miniActions);
        card.appendChild(bottom);

        hygieneActiveListEl.appendChild(card);
      }
    }
  }

  async function loadHygieneState({ scanActiveTab = false } = {}) {
    if (scanActiveTab && tabId != null && /^https?:\/\//i.test(tabUrl)) {
      await sendMessageAsync({
        type: "PERM_GUARD_SCAN_ACTIVE_HYGIENE",
        tabId,
        url: tabUrl
      });
    }
    const resp = await sendMessageAsync({ type: "PERM_GUARD_GET_HYGIENE" });
    if (resp?.ok) {
      renderHygieneState(resp);
    }
  }

  hygieneDaysSelect.addEventListener("change", async () => {
    const resp = await sendMessageAsync({
      type: "PERM_GUARD_UPDATE_HYGIENE_SETTINGS",
      staleDays: Number(hygieneDaysSelect.value)
    });
    if (resp?.ok) {
      await loadHygieneState();
    }
  });

  hygieneNotifToggle.addEventListener("change", async () => {
    await sendMessageAsync({
      type: "PERM_GUARD_UPDATE_HYGIENE_SETTINGS",
      notificationsEnabled: hygieneNotifToggle.checked
    });
  });

  testStaleBtn.addEventListener("click", async () => {
    testStaleBtn.disabled = true;
    try {
      const resp = await sendMessageAsync({ type: "PERM_GUARD_SIMULATE_STALE" });
      if (resp?.ok) {
        renderHygieneState(resp);
      }
    } finally {
      testStaleBtn.disabled = false;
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
    loadHygieneState();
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
    if (area === "local" && (changes.trackedSites || changes.hygieneSettings)) {
      loadHygieneState();
    }
  });
});
