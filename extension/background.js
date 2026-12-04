// Permission Guard — Background Service Worker (Phase 4)
// Layer 1 (behavioral) + Layer 2 (heuristic category + matrix) + Layer 3 (Gemini backend).

"use strict";

const MAX_EVENTS_PER_TAB = 50;
const CATEGORY_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const LLM_API_URL = "http://localhost:4000/api/classify";
const LLM_TIMEOUT_MS = 4000;

// Local hostnames to skip for caching (testing environments)
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

// In-memory matrix cache (reset each service-worker wake cycle)
let matrixCache = null;

// ── Matrix Loader ──────────────────────────────────────────────────────

async function loadMatrix() {
  if (matrixCache) return matrixCache;
  try {
    const url = chrome.runtime.getURL("rules/matrix.json");
    const res = await fetch(url);
    matrixCache = await res.json();
    return matrixCache;
  } catch (err) {
    console.error("[PermissionGuard:BG] Failed to load matrix.json:", err);
    return {};
  }
}

// ── Domain & URL Helpers ───────────────────────────────────────────────

/**
 * Extract the registrable domain (eTLD+1) from a hostname.
 * e.g. "cdn.example.com" → "example.com", "localhost" → "localhost"
 */
function registrableDomain(hostname) {
  if (!hostname) return "";
  hostname = hostname.replace(/\.$/, "").toLowerCase();
  if (LOCAL_HOSTS.has(hostname)) return hostname;
  const parts = hostname.split(".");
  if (parts.length >= 2) return parts.slice(-2).join(".");
  return hostname;
}

function safeHostname(urlStr) {
  try {
    return new URL(urlStr).hostname;
  } catch (_) {
    return "";
  }
}

function safePathname(urlStr) {
  try {
    return new URL(urlStr).pathname || "/";
  } catch (_) {
    return "/";
  }
}

function isLocalHost(hostname) {
  return LOCAL_HOSTS.has((hostname || "").toLowerCase());
}

// ── Layer 2: Keyword Categorizer ──────────────────────────────────────

const CATEGORY_KEYWORDS = [
  {
    category: "Communication",
    keywords: ["meet", "call", "chat", "conference", "video call", "voip",
               "messaging", "teams", "slack", "zoom", "skype", "discord",
               "hangouts", "webex"]
  },
  {
    category: "Maps/Delivery",
    keywords: ["map", "maps", "directions", "navigate", "navigation",
               "delivery", "deliver", "track order", "tracking", "courier",
               "route", "uber", "lyft", "doordash", "zomato", "swiggy"]
  },
  {
    category: "E-Commerce",
    keywords: ["shop", "store", "cart", "checkout", "buy", "purchase",
               "product", "order", "amazon", "ebay", "flipkart", "mall",
               "marketplace", "deals", "offer"]
  },
  {
    category: "News/Blog",
    keywords: ["news", "blog", "article", "daily", "press", "editorial",
               "headline", "breaking", "journal", "post", "media",
               "gazette", "tribune", "times", "reporter"]
  },
  {
    category: "Social Media",
    keywords: ["social", "feed", "followers", "profile", "timeline",
               "twitter", "facebook", "instagram", "tiktok", "reddit",
               "linkedin", "community", "network", "hashtag"]
  },
  {
    category: "Entertainment",
    keywords: ["watch", "movie", "stream", "music", "play", "game",
               "video", "youtube", "netflix", "spotify", "twitch",
               "entertainment", "fun", "meme", "clip"]
  },
  {
    category: "Finance/Banking",
    keywords: ["bank", "finance", "invest", "stock", "trading", "wallet",
               "payment", "transfer", "account", "insurance", "loan",
               "mortgage", "crypto", "portfolio", "paypal", "stripe"]
  },
  {
    category: "Productivity",
    keywords: ["docs", "document", "sheet", "calendar", "task", "todo",
               "note", "project", "work", "office", "drive", "notion",
               "trello", "jira", "confluence", "asana", "productivity"]
  },
  {
    category: "Developer/Tools",
    keywords: ["github", "gitlab", "code", "developer", "api", "debug",
               "localhost", "terminal", "console", "dashboard", "admin",
               "devtools", "deploy", "ci", "build", "npm", "package"]
  }
];

function classifyPage(hostname, title, description, headings) {
  const corpus = [
    hostname || "",
    title || "",
    description || "",
    ...(headings || [])
  ].join(" ").toLowerCase();

  for (const { category, keywords } of CATEGORY_KEYWORDS) {
    for (const kw of keywords) {
      const re = new RegExp(`(?:^|[^a-z0-9])${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^a-z0-9]|$)`);
      if (re.test(corpus)) return category;
    }
  }
  return "Unknown";
}

// ── Category & LLM Caches (chrome.storage.local, 7-day TTL) ───────────

async function getCachedCategory(hostname) {
  if (isLocalHost(hostname)) return null;
  try {
    const key = `cat_${hostname}`;
    const result = await chrome.storage.local.get(key);
    const entry = result[key];
    if (entry && Date.now() - entry.ts < CATEGORY_CACHE_TTL_MS) {
      return entry.category;
    }
  } catch (_) {}
  return null;
}

async function setCachedCategory(hostname, category) {
  if (isLocalHost(hostname)) return;
  try {
    const key = `cat_${hostname}`;
    await chrome.storage.local.set({ [key]: { category, ts: Date.now() } });
  } catch (_) {}
}

async function getCachedLlmVerdict(hostname, path, normalizedApi) {
  if (isLocalHost(hostname)) return null;
  try {
    const key = `llmCache_${hostname}_${path}_${normalizedApi}`;
    const result = await chrome.storage.local.get(key);
    const entry = result[key];
    if (entry && Date.now() - entry.ts < CATEGORY_CACHE_TTL_MS) {
      return entry.data;
    }
  } catch (_) {}
  return null;
}

async function setCachedLlmVerdict(hostname, path, normalizedApi, data) {
  if (isLocalHost(hostname)) return;
  try {
    const key = `llmCache_${hostname}_${path}_${normalizedApi}`;
    await chrome.storage.local.set({ [key]: { data, ts: Date.now() } });
  } catch (_) {}
}

// ── API → Matrix Key Normalizer ────────────────────────────────────────

function normalizeApi(event) {
  const { api, details } = event;
  switch (api) {
    case "mediaDevices.getUserMedia": {
      const keys = [];
      if (details?.video) keys.push({ permKey: "camera",     details });
      if (details?.audio) keys.push({ permKey: "microphone", details });
      return keys.length ? keys : [{ permKey: "camera", details }];
    }
    case "geolocation.getCurrentPosition":
    case "geolocation.watchPosition":
      return [{ permKey: "geolocation", details }];
    case "Notification.requestPermission":
      return [{ permKey: "notifications", details }];
    case "clipboard.readText":
    case "clipboard.read":
      return [{ permKey: "clipboard", details }];
    case "permissions.query":
      return [{ permKey: "permissions_query", details }];
    default:
      return [{ permKey: "unknown", details }];
  }
}

// ── Layer 1 & 2 Scoring ────────────────────────────────────────────────

const BASE_SCORES  = { Expected: 0, Conditional: 25, Excessive: 60 };
const SEVERITY_MAP = [
  { max: 30,  label: "Safe",      color: "#16a34a" },
  { max: 65,  label: "Caution",   color: "#d97706" },
  { max: 100, label: "Excessive", color: "#dc2626" }
];
const HIGH_SENSITIVITY_KEYS = new Set(["camera", "microphone", "clipboard"]);

function getSeverity(score) {
  for (const { max, label, color } of SEVERITY_MAP) {
    if (score <= max) return { label, color };
  }
  return { label: "Excessive", color: "#dc2626" };
}

function computeScoreFromVerdict({
  verdict,
  baseReason,
  permKey,
  noUserGesture,
  isThirdParty,
  initiatorHostname
}) {
  const isHighSensitivity = HIGH_SENSITIVITY_KEYS.has(permKey);
  const baseScore         = BASE_SCORES[verdict] ?? 25;
  const gesturePenalty    = (noUserGesture && permKey !== "permissions_query") ? 20 : 0;
  const originPenalty     = isThirdParty ? 30 : 0;
  const sensitivityBonus  = (isHighSensitivity && baseScore > 0) ? 15 : 0;
  const score             = Math.min(100, baseScore + gesturePenalty + originPenalty + sensitivityBonus);

  const reasons = [baseReason];
  if (gesturePenalty > 0)   reasons.push(`No user click/gesture detected (+${gesturePenalty})`);
  if (originPenalty > 0)    reasons.push(`Initiated by 3rd-party script: ${initiatorHostname} (+${originPenalty})`);
  if (sensitivityBonus > 0) reasons.push(`High-sensitivity API (+${sensitivityBonus})`);

  const { label: severity, color: severityColor } = getSeverity(score);
  return { score, severity, severityColor, reasons };
}

async function scoreEvent(event, matrix) {
  const pageHostname = safeHostname(event.pageUrl);
  let category = await getCachedCategory(pageHostname);

  if (!category) {
    category = classifyPage(
      pageHostname,
      event.title,
      event.description,
      event.headings
    );
    await setCachedCategory(pageHostname, category);
  }

  const perms = normalizeApi(event);
  let highestResult = null;

  for (const { permKey } of perms) {
    const categoryMatrix    = matrix[category] || matrix["Unknown"] || {};
    const matrixVerdict     = categoryMatrix[permKey] || "Conditional";
    const initiatorHostname = safeHostname(event.initiatorUrl);
    const isThirdParty      = Boolean(
      initiatorHostname &&
      pageHostname &&
      !isLocalHost(initiatorHostname) &&
      !isLocalHost(pageHostname) &&
      registrableDomain(initiatorHostname) !== registrableDomain(pageHostname)
    );
    const noUserGesture = !event.hasUserGesture;
    const baseScore     = BASE_SCORES[matrixVerdict] ?? 25;
    const baseReason    = baseScore === 0
      ? `Expected permission for ${category} site`
      : `${category} site requesting ${permKey} (+${baseScore})`;

    const computed = computeScoreFromVerdict({
      verdict: matrixVerdict,
      baseReason,
      permKey,
      noUserGesture,
      isThirdParty,
      initiatorHostname
    });

    const needsLlmVerification = category === "Unknown" || matrixVerdict === "Conditional";

    const result = {
      permKey,
      category,
      matrixVerdict,
      score: computed.score,
      severity: computed.severity,
      severityColor: computed.severityColor,
      reasons: computed.reasons,
      isThirdParty,
      needsLlmVerification,
      llmStatus: needsLlmVerification ? "pending" : null
    };

    if (!highestResult || result.score > highestResult.score) {
      highestResult = result;
    }
  }

  return highestResult;
}

// ── Layer 3: Semantic LLM Verification ─────────────────────────────────

async function fetchLlmVerdict(payload) {
  const controller = new AbortController();
  const timeoutId  = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);

  try {
    const res = await fetch(LLM_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    if (!res.ok) {
      throw new Error(`Backend HTTP ${res.status}`);
    }

    return await res.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

async function updateStoredEvent(tabId, eventId, updater) {
  const key = `tabEvents_${tabId}`;
  const result = await chrome.storage.session.get(key);
  const events = result[key] || [];
  const idx = events.findIndex((ev) => ev.id === eventId);
  if (idx === -1) return false;

  events[idx] = updater(events[idx]);
  await chrome.storage.session.set({ [key]: events });
  await updateBadge(tabId);
  return true;
}

async function runLayer3Verification(tabId, eventId, event, scoreResult) {
  const pageHostname = safeHostname(event.pageUrl);
  const pagePath     = safePathname(event.pageUrl);
  const normalizedApi = scoreResult.permKey || event.api;

  try {
    let llmResult = await getCachedLlmVerdict(pageHostname, pagePath, normalizedApi);

    if (!llmResult) {
      llmResult = await fetchLlmVerdict({
        domain: pageHostname,
        path: pagePath,
        title: event.title || "",
        description: event.description || "",
        headings: event.headings || [],
        lastClickedText: event.lastClicked?.text || "",
        requestedApi: event.api,
        isThirdParty: scoreResult.isThirdParty,
        hasUserGesture: Boolean(event.hasUserGesture)
      });

      await setCachedLlmVerdict(pageHostname, pagePath, normalizedApi, llmResult);
    }

    const initiatorHostname = safeHostname(event.initiatorUrl);
    const noUserGesture     = !event.hasUserGesture;

    const recomputed = computeScoreFromVerdict({
      verdict: llmResult.verdict,
      baseReason: llmResult.reason || `AI verdict: ${llmResult.verdict}`,
      permKey: scoreResult.permKey,
      noUserGesture,
      isThirdParty: scoreResult.isThirdParty,
      initiatorHostname
    });

    await updateStoredEvent(tabId, eventId, (existing) => ({
      ...existing,
      category: existing.category === "Unknown" && llmResult.category
        ? llmResult.category
        : existing.category,
      matrixVerdict: llmResult.verdict,
      score: recomputed.score,
      severity: recomputed.severity,
      severityColor: recomputed.severityColor,
      reasons: recomputed.reasons,
      llmStatus: "verified",
      llmReason: llmResult.reason,
      llmConfidence: llmResult.confidence
    }));

    console.log(
      `[PermissionGuard:BG] Layer 3 verified tab=${tabId} api=${event.api}`,
      `verdict=${llmResult.verdict} score=${recomputed.score}`
    );
  } catch (err) {
    console.warn("[PermissionGuard:BG] Layer 3 fallback (backend offline/error):", err?.message || err);
    await updateStoredEvent(tabId, eventId, (existing) => ({
      ...existing,
      llmStatus: "fallback"
    })).catch(() => {});
  }
}

// ── Badge Updater ──────────────────────────────────────────────────────

async function updateBadge(tabId) {
  const key = `tabEvents_${tabId}`;
  try {
    const result = await chrome.storage.session.get(key);
    const events = result[key] || [];

    if (events.length === 0) {
      await chrome.action.setBadgeText({ text: "", tabId });
      return;
    }

    const maxScore = events.reduce((best, ev) => {
      const s = ev.score ?? 0;
      return s > best ? s : best;
    }, 0);

    const { label, color } = getSeverity(maxScore);

    let badgeText;
    if (label === "Safe")         badgeText = "OK";
    else if (label === "Caution") badgeText = `${maxScore}`;
    else                          badgeText = "HIGH";

    await chrome.action.setBadgeText({ text: badgeText, tabId });
    await chrome.action.setBadgeBackgroundColor({ color, tabId });
  } catch (err) {
    console.error("[PermissionGuard:BG] Badge update error:", err);
  }
}

// ── Message Handler ────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Phase 1 keepalive ping
  if (message?.type === "PERM_GUARD_PING") {
    const tabId = sender.tab?.id ?? "unknown";
    console.log(`[PermissionGuard:BG] Ping from tab ${tabId}:`, message.url);
    chrome.storage.session
      .set({
        lastPingTimestamp: message.timestamp || Date.now(),
        lastPingUrl: message.url || null,
        lastPingTabId: sender.tab?.id ?? null
      })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  // Phase 2 / 3 / 4 permission events
  if (message?.type === "PERM_GUARD_EVENT") {
    const tabId = sender.tab?.id;
    if (tabId == null) return false;

    const event = message.data;
    const eventId = crypto.randomUUID();

    // Async pipeline — fire-and-forget (return false closes port immediately)
    (async () => {
      try {
        const matrix        = await loadMatrix();
        const scoreResult   = await scoreEvent(event, matrix);
        const enrichedEvent = Object.assign({ id: eventId }, event, scoreResult);

        console.log(
          `[PermissionGuard:BG] tab=${tabId} api=${event.api}`,
          `score=${enrichedEvent.score} severity=${enrichedEvent.severity}`,
          `category=${enrichedEvent.category} 3rd=${enrichedEvent.isThirdParty}`,
          `needsLlm=${enrichedEvent.needsLlmVerification}`
        );

        const key = `tabEvents_${tabId}`;
        const result = await chrome.storage.session.get(key);
        const events = result[key] || [];
        events.push(enrichedEvent);
        if (events.length > MAX_EVENTS_PER_TAB) {
          events.splice(0, events.length - MAX_EVENTS_PER_TAB);
        }
        await chrome.storage.session.set({ [key]: events });
        await updateBadge(tabId);

        // Kick off Layer 3 semantic verification asynchronously if needed
        if (scoreResult.needsLlmVerification) {
          runLayer3Verification(tabId, eventId, event, scoreResult);
        }
      } catch (err) {
        console.error("[PermissionGuard:BG] Scoring pipeline error:", err);
      }
    })();

    return false;
  }
});

// ── Tab Lifecycle Cleanup ──────────────────────────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(`tabEvents_${tabId}`).catch(() => {});
  chrome.action.setBadgeText({ text: "", tabId }).catch(() => {});
  console.log(`[PermissionGuard:BG] Cleared events for closed tab ${tabId}`);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    chrome.storage.session.remove(`tabEvents_${tabId}`).catch(() => {});
    chrome.action.setBadgeText({ text: "", tabId }).catch(() => {});
    console.log(`[PermissionGuard:BG] Cleared events for navigating tab ${tabId}`);
  }
});
